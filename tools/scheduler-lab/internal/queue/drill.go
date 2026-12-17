package queue

import (
	"errors"
	"fmt"
	"time"
)

type Milestone struct {
	At         time.Time
	Owner      string
	Generation int64
	Writers    int
	Cursor     int64
	Hash       string
}
type Reversal struct {
	FrozenProof, TerminalProof                        Snapshot
	Projects, Completed, Receipts, Uncertain, Writers int
	Generation                                        int64
	OldOwnerRejected, BlockedDuringUncertainty        bool
	Milestones                                        []Milestone
}

func (r *Reversal) record(s Snapshot) {
	r.Milestones = append(r.Milestones, Milestone{time.Now().UTC(), s.Owner, s.Generation, s.Active, s.Cursor, s.Hash()})
}

// Both legacy and Go are disposable identities in the isolated database. This
// rehearses the handoff protocol without any switch in Neo's active scheduler.
func Drill(projects int) (Reversal, error) {
	r := Reversal{Projects: projects}
	if projects != 1 && projects != 3 && projects != 10 {
		return r, ErrDenied
	}
	db, e := Open()
	if e != nil {
		return r, e
	}
	q, e := New(db, "legacy")
	if e != nil {
		db.Close()
		return r, e
	}
	defer func() { q.db.Close() }()
	for i := 0; i < projects; i++ {
		for j := 0; j < 3; j++ {
			e = q.Submit(Job{Key: fmt.Sprintf("job-%d-%d", i, j), Project: fmt.Sprintf("P%02d", i+1), Max: 3})
			if e != nil {
				return r, e
			}
		}
	}
	base, e := q.Snapshot()
	if e != nil {
		return r, e
	}
	r.record(base)
	if e = q.Import("go", base, 0); e != nil {
		return r, e
	}
	completeWave := func() error {
		for i := 0; i < projects; i++ {
			l, err := q.Claim("consumer", time.Minute)
			if err != nil {
				return err
			}
			if err = q.Complete(l); err != nil {
				return err
			}
		}
		return nil
	}
	if e = completeWave(); e != nil {
		return r, e
	}
	if e = q.Freeze(); e != nil {
		return r, e
	}
	// Lose every in-process handle right before the transfer.
	q, e = reopen(q)
	if e != nil {
		return r, e
	}
	delta, e := q.Snapshot()
	if e != nil {
		return r, e
	}
	r.record(delta)
	if e = q.Import("go", delta, base.Cursor); e != nil {
		return r, e
	}
	old := q
	next, e := q.Transfer("go", delta.Hash(), true, true)
	if e != nil {
		return r, e
	}
	// And right after it. Recovery must discover the one durable owner.
	q, e = reopen(next)
	if e != nil {
		return r, e
	}
	old.db = q.db
	r.OldOwnerRejected = errors.Is(old.Submit(Job{Key: "stale", Project: "P01", Max: 3}), ErrDenied)
	if !r.OldOwnerRejected || q.Owner != "go" {
		return r, ErrDenied
	}
	post, e := q.Snapshot()
	if e != nil {
		return r, e
	}
	r.record(post)
	var partial Lease
	for i := 0; i < projects; i++ {
		l, err := q.Claim("consumer", time.Minute)
		if err != nil {
			return r, err
		}
		token, err := q.Authorize(l, "dev", time.Minute)
		if err != nil {
			return r, err
		}
		if e = q.BeginEffect(l, "dev", token); e != nil {
			return r, e
		}
		if e = q.SimulateReceipt(l); e != nil {
			return r, e
		}
		if i == 0 {
			partial = l
			e = q.Cancel(l.Key, l.Epoch)
		} else {
			e = q.Confirm(l)
		}
		if e != nil {
			return r, e
		}
	}
	if e = q.Freeze(); e != nil {
		return r, e
	}
	uncertain, e := q.Snapshot()
	if e != nil {
		return r, e
	}
	r.record(uncertain)
	if e = q.Import("legacy", uncertain, 0); e != nil {
		return r, e
	}
	_, e = q.Transfer("legacy", uncertain.Hash(), true, true)
	r.BlockedDuringUncertainty = errors.Is(e, ErrDenied) && uncertain.Active == 0 && uncertain.Depth["reconcile"] == 1
	if !r.BlockedDuringUncertainty {
		return r, ErrDenied
	}
	if e = q.Reconcile(partial.Key); e != nil {
		return r, e
	}
	final, e := q.Snapshot()
	if e != nil {
		return r, e
	}
	r.record(final)
	r.FrozenProof = final
	if e = q.Import("legacy", final, uncertain.Cursor); e != nil {
		return r, e
	}
	before := q
	q, e = q.Transfer("legacy", final.Hash(), true, true)
	if e != nil {
		q = before
		return r, e
	}
	if e = before.Complete(partial); !errors.Is(e, ErrDenied) {
		return r, ErrDenied
	}
	if e = completeWave(); e != nil {
		return r, e
	}
	s, e := q.Snapshot()
	if e != nil {
		return r, e
	}
	r.record(s)
	r.TerminalProof = s
	r.Completed = s.Depth["done"]
	r.Uncertain = s.Depth["reconcile"]
	r.Generation = s.Generation
	r.Writers = s.Active
	for _, row := range s.Rows {
		if row.Receipt {
			r.Receipts++
		}
	}
	if s.Owner != "legacy" || r.Writers != 1 || r.Completed != 3*projects || r.Uncertain != 0 || r.Receipts != projects || !s.consistent() {
		return r, ErrDenied
	}
	return r, nil
}
