package queue

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"syscall"
	"time"
)

type Source struct {
	V      int
	Cursor int64
	Rows   []SourceRow
}
type SourceRow struct {
	ID, Seq, RetryAt, Attempts int64
	Project, State, Hold       string
}

var syntheticProject = regexp.MustCompile(`^P(0[1-9]|10)$`)

// Snapshot rows are the only input. Go never opens the source SQLite database.
// In-flight jobs and unknown decision types cannot be silently made runnable.
func (q Queue) Load(s Source) error {
	if q.Owner != "shadow" || s.V != 1 || len(s.Rows) == 0 || len(s.Rows) > 1000 {
		return ErrDenied
	}
	data, _ := json.Marshal(s)
	digest := hash(data)
	return transact(q.db, func(tx *sql.Tx) error {
		existing, e := q.locked(tx)
		if e != nil {
			return e
		}
		var previous string
		e = tx.QueryRow("SELECT digest FROM lab.source_snapshots WHERE run=$1", q.Run).Scan(&previous)
		if e == nil {
			if previous != digest {
				return ErrDenied
			}
			return nil
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		if len(existing.Rows) != 0 || existing.Active != 1 {
			return ErrDenied
		}
		var cursor int64
		ids := map[int64]bool{}
		for _, r := range s.Rows {
			if r.ID <= 0 || ids[r.ID] || r.Seq <= cursor || !syntheticProject.MatchString(r.Project) || r.Attempts < 0 || r.Attempts >= 3 {
				return ErrDenied
			}
			ids[r.ID] = true
			cursor = r.Seq
			state, reason := r.State, ""
			if state != "waiting" && r.Hold != "" || state != "retry" && r.RetryAt != 0 {
				return ErrDenied
			}
			switch state {
			case "waiting":
				if r.Hold != "approval" {
					return ErrDenied
				}
				state = "held"
				reason = "approval"
			case "cancelled":
				reason = "cancel_requested"
			case "retry":
				if r.RetryAt <= 0 || r.Attempts == 0 {
					return ErrDenied
				}
				reason = "worker_error"
			case "queued":
			default:
				return ErrDenied
			}
			if _, e = tx.Exec("INSERT INTO lab.projects(run,project) VALUES($1,$2) ON CONFLICT DO NOTHING", q.Run, r.Project); e != nil {
				return e
			}
			if _, e = tx.Exec(`INSERT INTO lab.jobs(run,key,project,spec,max_attempts,state,reason,epoch,ready_at) VALUES($1,$2,$3,$4,3,$5,$6,$7,to_timestamp($8::double precision/1000))`, q.Run, fmt.Sprint(r.ID), r.Project, digest, state, reason, r.Attempts, r.RetryAt); e != nil {
				return e
			}
		}
		if cursor != s.Cursor {
			return ErrDenied
		}
		_, e = tx.Exec("INSERT INTO lab.source_snapshots(run,cursor,digest) VALUES($1,$2,$3)", q.Run, cursor, digest)
		return e
	})
}

type Input struct {
	Project  string
	Approval bool
	Rank     uint32
}
type Timing struct {
	ID       int       `json:"id"`
	Project  string    `json:"project"`
	Released float64   `json:"released"`
	Starts   []float64 `json:"starts"`
	Done     float64   `json:"done"`
	Result   string    `json:"result"`
}
type Metrics struct {
	Events      []Timing `json:"events"`
	Completed   int      `json:"completed"`
	ReconnectMs float64  `json:"reconnectMs"`
	Effects     int      `json:"effects"`
	Elapsed     float64  `json:"elapsedMs"`
	CPU         float64  `json:"cpuMs"`
	Peak        int64    `json:"peakRssKiB"`
}

func usage() (float64, int64) {
	var u syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &u)
	return float64(u.Utime.Nano()+u.Stime.Nano()) / 1e6, u.Maxrss
}

func reopen(q Queue) (Queue, error) {
	if e := q.db.Close(); e != nil {
		return q, e
	}
	db, e := Open()
	if e != nil {
		return q, e
	}
	q.db = db
	// Never inherit another scheduler's authority just by reconnecting.
	var owner string
	var generation int64
	e = db.QueryRow("SELECT owner,generation FROM lab.authority WHERE run=$1", q.Run).Scan(&owner, &generation)
	if e == nil && (owner != q.Owner || generation != q.Generation) {
		return q, ErrDenied
	}
	return q, e
}

// Replay uses the N12 fixture's batched completions. Each start here is a
// committed lease decision, without invoking a worker, a repository or an SDK.
func Replay(input []Input, restart bool) (Metrics, error) {
	var m Metrics
	if len(input) < 3 || len(input) > 100 || !input[0].Approval {
		return m, ErrDenied
	}
	db, e := Open()
	if e != nil {
		return m, e
	}
	q, e := New(db, "shadow")
	if e != nil {
		db.Close()
		return m, e
	}
	defer func() { q.db.Close() }()
	for i, j := range input {
		if !syntheticProject.MatchString(j.Project) || j.Approval != (i == 0) {
			return m, ErrDenied
		}
		job := Job{Key: strconv.Itoa(i + 1), Project: j.Project, Max: 3}
		if j.Approval {
			job.Hold = "approval"
		}
		if e = q.Submit(job); e != nil {
			return m, e
		}
		m.Events = append(m.Events, Timing{ID: i + 1, Project: j.Project})
	}
	cpu, _ := usage()
	start := time.Now()
	elapsed := func() float64 { return float64(time.Since(start)) / 1e6 }
	pending := []Lease{}
	index := func(l Lease) int { n, _ := strconv.Atoi(l.Key); return n - 1 }
	fill := func() error {
		// The fixture has at most ten projects and permits one writer each.
		wave, err := q.ClaimBatch("shadow", time.Minute, 10)
		if err != nil {
			return err
		}
		at := elapsed()
		for _, lease := range wave {
			pending = append(pending, lease)
			row := &m.Events[index(lease)]
			row.Starts = append(row.Starts, at)
		}
		return nil
	}
	if e = fill(); e != nil {
		return m, e
	}
	for m.Completed < len(input) {
		if m.Events[0].Released == 0 && m.Completed*2 >= len(input) {
			m.Events[0].Released = elapsed()
			if e = q.Release("1", "approval"); e != nil {
				return m, e
			}
			if e = fill(); e != nil {
				return m, e
			}
		}
		if len(pending) == 0 {
			return m, ErrDenied
		}
		sort.SliceStable(pending, func(i, j int) bool { return input[index(pending[i])].Rank < input[index(pending[j])].Rank })
		for _, l := range pending {
			// Compute the same scripted response as the TypeScript fixture,
			// commit it with the state change, then observe both after commit.
			result := hash([]byte(fmt.Sprintf("job-v1:%s:%s:%d", l.Key, l.Project, input[index(l)].Rank)))
			if e = q.leased(l, "running", "state='done',result_sha256=$7,"+clearLease, result); e != nil {
				return m, e
			}
			row := &m.Events[index(l)]
			if e = q.db.QueryRow("SELECT result_sha256 FROM lab.jobs WHERE run=$1 AND key=$2 AND project=$3 AND state='done' AND epoch=$4", q.Run, l.Key, row.Project, l.Epoch).Scan(&row.Result); e != nil {
				return m, e
			}
			row.Done = elapsed()
			if row.Result != result {
				return m, ErrDenied
			}
			m.Completed++
		}
		pending = pending[:0]
		if restart && m.Completed*3 >= len(input) {
			before := elapsed()
			q, e = reopen(q)
			if e != nil {
				return m, e
			}
			m.ReconnectMs = elapsed() - before
			restart = false
		}
		if e = fill(); e != nil {
			return m, e
		}
	}
	m.Elapsed = elapsed()
	m.CPU, m.Peak = usage()
	m.CPU -= cpu
	s, e := q.Snapshot()
	if e != nil {
		return m, e
	}
	if !s.consistent() || s.Depth["done"] != len(input) {
		return m, ErrDenied
	}
	for _, r := range s.Rows {
		if r.Receipt {
			m.Effects++
		}
	}
	return m, nil
}
