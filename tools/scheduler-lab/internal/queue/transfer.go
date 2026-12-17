package queue

import (
	"database/sql"
	"encoding/json"
	"errors"
)

type Event struct {
	Seq, Epoch                  int64
	Key, Project, State, Reason string
}
type Row struct {
	ID                          int64
	Key, Project, State, Reason string
	Epoch, Max, ReadyAt         int64
	Receipt                     bool
}
type Snapshot struct {
	Version, Active    int
	Run, Owner         string
	Generation, Cursor int64
	Depth              map[string]int
	Rows               []Row
	Events             []Event
}

func (s Snapshot) bytes() []byte { b, _ := json.Marshal(s); return b }
func (s Snapshot) Hash() string  { return hash(s.bytes()) }

// Serializing against writers here ensures no lower outbox sequence can still
// be uncommitted when we capture the high-water mark.
func (q Queue) locked(tx *sql.Tx) (Snapshot, error) {
	s := Snapshot{Version: 1, Run: q.Run, Owner: q.Owner, Generation: q.Generation, Depth: map[string]int{}}
	var frozen bool
	e := tx.QueryRow("SELECT frozen FROM lab.authority WHERE run=$1 AND owner=$2 AND generation=$3 FOR UPDATE", q.Run, q.Owner, q.Generation).Scan(&frozen)
	if errors.Is(e, sql.ErrNoRows) {
		return s, ErrDenied
	}
	if e != nil {
		return s, e
	}
	if !frozen {
		s.Active = 1
	}
	rows, e := tx.Query(`SELECT j.position,j.key,j.project,j.state,j.reason,j.epoch,j.max_attempts,(extract(epoch FROM j.ready_at)*1000000)::bigint,`+receipt+` FROM lab.jobs j WHERE run=$1 ORDER BY j.position`, q.Run)
	if e != nil {
		return s, e
	}
	defer rows.Close()
	for rows.Next() {
		var r Row
		if e = rows.Scan(&r.ID, &r.Key, &r.Project, &r.State, &r.Reason, &r.Epoch, &r.Max, &r.ReadyAt, &r.Receipt); e != nil {
			return s, e
		}
		s.Rows = append(s.Rows, r)
		s.Depth[r.State]++
	}
	if e = rows.Err(); e != nil {
		return s, e
	}
	events, e := tx.Query("SELECT seq,key,project,state,reason,epoch FROM lab.outbox WHERE run=$1 AND v=1 ORDER BY seq", q.Run)
	if e != nil {
		return s, e
	}
	defer events.Close()
	for events.Next() {
		var x Event
		if e = events.Scan(&x.Seq, &x.Key, &x.Project, &x.State, &x.Reason, &x.Epoch); e != nil {
			return s, e
		}
		s.Events = append(s.Events, x)
		s.Cursor = x.Seq
	}
	return s, events.Err()
}
func (q Queue) Snapshot() (Snapshot, error) {
	var s Snapshot
	err := transact(q.db, func(tx *sql.Tx) error {
		var e error
		s, e = q.locked(tx)
		return e
	})
	return s, err
}

// The shadow copy has no runnable state. Independently reduce the event stream
// to check one-to-one key mapping, order, and final states before checkpointing.
func (s Snapshot) consistent() bool {
	latest := map[string]Event{}
	var cursor int64
	for _, event := range s.Events {
		if event.Seq <= cursor {
			return false
		}
		cursor = event.Seq
		latest[event.Key] = event
	}
	if cursor != s.Cursor || len(latest) != len(s.Rows) {
		return false
	}
	for _, r := range s.Rows {
		x, ok := latest[r.Key]
		if !ok || x.State != r.State || x.Project != r.Project || x.Reason != r.Reason || x.Epoch != r.Epoch {
			return false
		}
		delete(latest, r.Key)
	}
	return len(latest) == 0
}

func (q Queue) Import(target string, s Snapshot, priorCursor int64) error {
	if target == q.Owner || s.Run != q.Run || s.Owner != q.Owner || s.Generation != q.Generation || !s.consistent() {
		return ErrDenied
	}
	return transact(q.db, func(tx *sql.Tx) error {
		fresh, e := q.locked(tx)
		if e != nil {
			return e
		}
		if fresh.Hash() != s.Hash() {
			return ErrDenied
		}
		var previous int64
		var digest string
		e = tx.QueryRow("SELECT cursor,digest FROM lab.copies WHERE run=$1 AND target=$2", q.Run, target).Scan(&previous, &digest)
		if e != nil && !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		if digest == s.Hash() {
			return nil
		}
		if previous != priorCursor || s.Cursor < previous {
			return ErrDenied
		}
		return once(tx.Exec(`INSERT INTO lab.copies(run,target,cursor,digest,payload) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(run,target) DO UPDATE SET cursor=excluded.cursor,digest=excluded.digest,payload=excluded.payload`, q.Run, target, s.Cursor, s.Hash(), s.bytes()))
	})
}

// Drain every active worker first. An uncertain effect freezes both sides,
// and only receipt reconciliation remains available.
func (q Queue) Freeze() error {
	return transact(q.db, func(tx *sql.Tx) error {
		s, e := q.locked(tx)
		if e != nil {
			return e
		}
		if s.Depth["running"]+s.Depth["executing"] > 0 {
			return ErrDenied
		}
		return once(tx.Exec("UPDATE lab.authority SET frozen=true WHERE run=$1", q.Run))
	})
}

// Transfer is deliberately restricted to the two simulated scheduler identities.
// The flags are injected drill facts. This method does not grant pilot authority.
func (q Queue) Transfer(target, digest string, backupVerified, approved bool) (Queue, error) {
	if !backupVerified || !approved || !((q.Owner == "go" && target == "legacy") || (q.Owner == "legacy" && target == "go")) {
		return Queue{}, ErrDenied
	}
	next := Queue{db: q.db, Run: q.Run, Generation: q.Generation + 1, Owner: target}
	e := transact(q.db, func(tx *sql.Tx) error {
		s, e := q.locked(tx)
		if e != nil {
			return e
		}
		if s.Active != 0 || s.Depth["reconcile"] > 0 || digest != s.Hash() || !s.consistent() {
			return ErrDenied
		}
		if e = once(tx.Exec(`UPDATE lab.authority SET owner=$2,generation=generation+1,frozen=false
   WHERE run=$1 AND frozen AND EXISTS(SELECT 1 FROM lab.copies WHERE run=$1 AND target=$2 AND digest=$3 AND payload=$4)`, q.Run, target, digest, s.bytes())); e != nil {
			return e
		}
		return once(tx.Exec("INSERT INTO lab.transfers(run,generation,owner,digest) VALUES($1,$2,$3,$4)", q.Run, next.Generation, target, digest))
	})
	if e != nil {
		return Queue{}, e
	}
	return next, nil
}
