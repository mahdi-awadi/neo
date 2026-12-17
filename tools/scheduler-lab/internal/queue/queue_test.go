package queue

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"testing"
	"time"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func denied(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, ErrDenied) {
		t.Fatalf("want refusal, got %v", err)
	}
}
func setup(t *testing.T) Queue {
	t.Helper()
	db, e := Open()
	must(t, e)
	t.Cleanup(func() { db.Close() })
	must(t, Migrate(db))
	must(t, Migrate(db))
	q, e := New(db, "go")
	must(t, e)
	return q
}
func simple(key, p string) Job { return Job{Key: key, Project: p, Max: 3} }
func take(t *testing.T, q Queue) Lease {
	t.Helper()
	l, e := q.Claim("worker", time.Minute)
	must(t, e)
	return l
}
func depth(t *testing.T, q Queue, status string) int {
	t.Helper()
	var n int
	must(t, q.db.QueryRow("SELECT COUNT(*) FROM lab.jobs WHERE run=$1 AND state=$2", q.Run, status).Scan(&n))
	return n
}
func expire(t *testing.T, q Queue) {
	t.Helper()
	_, err := q.db.Exec("UPDATE lab.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE run=$1 AND lease_until IS NOT NULL", q.Run)
	must(t, err)
}

func TestReplayAndPoison(t *testing.T) {
	q := setup(t)
	a := simple("a", "P01")
	must(t, q.Submit(a))
	must(t, q.Submit(a))
	denied(t, q.Submit(simple("a", "P02")))
	if depth(t, q, "queued") != 1 {
		t.Fatal("duplicate")
	}
	for i := 1; i <= 3; i++ {
		l := take(t, q)
		if l.Epoch != int64(i) {
			t.Fatal("bad lease epoch")
		}
		must(t, q.Fail(l, 0))
		denied(t, q.Complete(l))
	}
	if depth(t, q, "failed") != 1 {
		t.Fatal("poison not bounded")
	}
	var states int
	must(t, q.db.QueryRow("SELECT count(*) FROM lab.outbox WHERE run=$1", q.Run).Scan(&states))
	if states != 7 {
		t.Fatalf("expected 7 durable transitions, got %d", states)
	}
}

func TestFenceAndFairness(t *testing.T) {
	q := setup(t)
	for _, j := range []Job{simple("a", "P01"), simple("b", "P01"), simple("c", "P02")} {
		must(t, q.Submit(j))
	}
	a := take(t, q)
	if a.Key != "a" {
		t.Fatal("FIFO")
	}
	stolen := a
	stolen.Worker = "foreign"
	denied(t, begin(q, stolen))
	denied(t, q.Renew(stolen, time.Minute))
	altered := a
	altered.Project = "P02"
	denied(t, q.Complete(altered))
	must(t, q.Renew(a, time.Minute))
	must(t, q.Complete(a))
	c := take(t, q)
	if c.Key != "c" {
		t.Fatal("hot project monopolized")
	}
	must(t, q.Complete(c))
	b := take(t, q)
	expire(t, q)
	denied(t, q.Renew(b, time.Minute))
	denied(t, begin(q, b))
	denied(t, q.Complete(b))
	must(t, q.Expire())
	fresh := take(t, q)
	if fresh.Epoch <= b.Epoch {
		t.Fatal("epoch reused")
	}
	denied(t, q.Complete(b))
	denied(t, q.Cancel(b.Key, b.Epoch))
	must(t, q.Cancel(fresh.Key, fresh.Epoch))
	denied(t, q.Complete(fresh))
}

func TestParallelClaims(t *testing.T) {
	q := setup(t)
	for i := 0; i < 32; i++ {
		must(t, q.Submit(simple(fmt.Sprint(i), fmt.Sprintf("P%02d", i%4+1))))
	}
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Go(func() {
			_, e := q.Claim(fmt.Sprint(i), time.Minute)
			if e != nil && !errors.Is(e, sql.ErrNoRows) {
				t.Error(e)
			}
		})
	}
	wg.Wait()
	if depth(t, q, "running") != 4 {
		t.Fatal("one active writer per project required")
	}
}

func TestConsumerCrash(t *testing.T) {
	// A separate OS process dies without deferred cleanup or acknowledgement.
	if phase := os.Getenv("LAB_KILL_POINT"); phase != "" {
		db, err := Open()
		must(t, err)
		q := Queue{db: db, Run: os.Getenv("LAB_KILL_RUN"), Owner: "go", Generation: 1}
		if phase != "before" {
			l := take(t, q)
			if phase == "intent" || phase == "effect" {
				must(t, begin(q, l))
			}
			if phase == "effect" {
				must(t, q.SimulateReceipt(l))
			}
		}
		must(t, syscall.Kill(os.Getpid(), syscall.SIGKILL))
		return
	}
	for _, phase := range []string{"before", "claimed", "intent", "effect"} {
		t.Run(phase, func(t *testing.T) {
			q := setup(t)
			must(t, q.Submit(simple("a", "P01")))
			cmd := exec.Command(os.Args[0], "-test.run=^TestConsumerCrash$")
			cmd.Env = []string{"NEO_LAB_SOCKET=" + os.Getenv("NEO_LAB_SOCKET"), "LAB_KILL_RUN=" + q.Run, "LAB_KILL_POINT=" + phase}
			out, err := cmd.CombinedOutput()
			if x, ok := err.(*exec.ExitError); !ok || x.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
				t.Fatalf("consumer survived: %v %s", err, out)
			}
			expire(t, q)
			must(t, q.Expire())
			if phase == "intent" || phase == "effect" {
				if depth(t, q, "reconcile") != 1 {
					t.Fatal("uncertain effect replayed")
				}
				if _, err = q.Claim("next", time.Minute); !errors.Is(err, sql.ErrNoRows) {
					t.Fatal("reclaimed ambiguous effect")
				}
				if phase == "intent" {
					denied(t, q.Reconcile("a"))
					return
				}
				must(t, q.Reconcile("a"))
				denied(t, q.Reconcile("a"))
			} else {
				l := take(t, q)
				must(t, begin(q, l))
				must(t, q.SimulateReceipt(l))
				must(t, q.SimulateReceipt(l))
				must(t, q.Confirm(l))
			}
			var n int
			must(t, q.db.QueryRow("SELECT COUNT(*) FROM lab.receipts WHERE run=$1", q.Run).Scan(&n))
			if n != 1 || depth(t, q, "done") != 1 {
				t.Fatal("effect lost or repeated")
			}
		})
	}
}

func TestOneUseDevGrant(t *testing.T) {
	q := setup(t)
	must(t, q.Submit(simple("a", "P01")))
	l := take(t, q)
	if _, err := q.Authorize(l, "prod", time.Minute); !errors.Is(err, ErrDenied) {
		t.Fatal("issued production grant")
	}
	token, err := q.Authorize(l, "dev", time.Minute)
	must(t, err)
	foreign := l
	foreign.Project = "P02"
	denied(t, q.BeginEffect(foreign, "dev", token))
	denied(t, q.BeginEffect(l, "prod", token))
	denied(t, q.BeginEffect(l, "dev", "forged"))
	must(t, q.Fail(l, 0))
	l = take(t, q)
	denied(t, q.BeginEffect(l, "dev", token))
	token, err = q.Authorize(l, "dev", time.Minute)
	must(t, err)
	must(t, q.BeginEffect(l, "dev", token))
	denied(t, q.BeginEffect(l, "dev", token))
	denied(t, q.Confirm(l))
	must(t, q.SimulateReceipt(l))
	must(t, q.Confirm(l))
	denied(t, q.Confirm(l))
}

func TestStreamAndTransfer(t *testing.T) {
	q := setup(t)
	for _, key := range []string{"a", "b", "c", "d"} {
		must(t, q.Submit(simple(key, "P01")))
	}
	must(t, q.Submit(Job{Key: "decision", Project: "P02", Hold: "approval", Max: 2}))
	must(t, q.Fail(take(t, q), time.Minute))
	must(t, q.Cancel("c", 0))
	s, e := q.Snapshot()
	must(t, e)
	must(t, q.Import("legacy", s, 0))
	must(t, q.Import("legacy", s, 0))
	bad := s
	bad.Events = append([]Event(nil), s.Events...)
	bad.Events[0], bad.Events[1] = bad.Events[1], bad.Events[0]
	denied(t, q.Import("legacy", bad, s.Cursor))
	if s.Active != 1 || s.Depth["retry"] != 1 || s.Depth["held"] != 1 || s.Depth["cancelled"] != 1 {
		t.Fatal("state drift")
	}
	l := take(t, q)
	denied(t, q.Freeze())
	must(t, q.Complete(l))
	must(t, q.Freeze())
	if _, e = q.Claim("old", time.Second); !errors.Is(e, ErrDenied) {
		t.Fatal("claim during freeze")
	}
	if _, e = q.Transfer("legacy", s.Hash(), true, true); !errors.Is(e, ErrDenied) {
		t.Fatal("stale copy")
	}
	delta, e := q.Snapshot()
	must(t, e)
	denied(t, q.Import("legacy", delta, s.Cursor+1))
	must(t, q.Import("legacy", delta, s.Cursor))
	denied(t, q.Import("legacy", s, delta.Cursor))
	for _, proof := range [][2]bool{{false, true}, {true, false}} {
		if _, e = q.Transfer("legacy", delta.Hash(), proof[0], proof[1]); !errors.Is(e, ErrDenied) {
			t.Fatal("missing backup or approval")
		}
	}
	next, e := q.Transfer("legacy", delta.Hash(), true, true)
	must(t, e)
	denied(t, q.Submit(simple("old", "P01")))
	if _, e = q.Transfer("legacy", delta.Hash(), true, true); !errors.Is(e, ErrDenied) {
		t.Fatal("repeated transfer")
	}
	must(t, next.Complete(take(t, next)))
}
func TestFrozenAmbiguity(t *testing.T) {
	q := setup(t)
	must(t, q.Submit(simple("a", "P01")))
	l := take(t, q)
	must(t, begin(q, l))
	must(t, q.Cancel(l.Key, l.Epoch))
	must(t, q.Freeze())
	s, e := q.Snapshot()
	must(t, e)
	must(t, q.Import("legacy", s, 0))
	if _, e = q.Transfer("legacy", s.Hash(), true, true); !errors.Is(e, ErrDenied) {
		t.Fatal("transfer during uncertainty")
	}
	denied(t, q.Reconcile(l.Key))
	if s.Active != 0 || s.Depth["reconcile"] != 1 {
		t.Fatal("not frozen")
	}
}

func TestShadowCannotWriteEffects(t *testing.T) {
	q := setup(t)
	s, e := New(q.db, "shadow")
	must(t, e)
	must(t, s.Submit(simple("x", "P01")))
	l := take(t, s)
	denied(t, begin(s, l))
	denied(t, s.SimulateReceipt(l))
}
func begin(q Queue, l Lease) error {
	token, e := q.Authorize(l, "dev", time.Minute)
	if e != nil {
		return e
	}
	return q.BeginEffect(l, "dev", token)
}

func TestRoundTrip(t *testing.T) {
	setup(t)
	for _, projects := range []int{1, 3, 10} {
		r, e := Drill(projects)
		must(t, e)
		if r.Generation != 3 || r.Receipts != projects || r.Completed != projects*3 || r.Uncertain != 0 || r.Writers != 1 || !r.OldOwnerRejected || !r.BlockedDuringUncertainty {
			t.Fatal("incomplete reversal")
		}
	}
}
func TestShadowSnapshot(t *testing.T) {
	s := Source{V: 1, Cursor: 7, Rows: []SourceRow{
		{Seq: 2, ID: 1, Project: "P01", State: "queued"},
		{Seq: 3, ID: 2, Project: "P01", State: "waiting", Hold: "approval"},
		{Seq: 5, ID: 3, Project: "P02", State: "retry", Attempts: 1, RetryAt: 4102444800000},
		{Seq: 7, ID: 4, Project: "P03", State: "cancelled"},
	}}
	q := setup(t)
	shadow, e := New(q.db, "shadow")
	must(t, e)
	denied(t, q.Load(s))
	for range 2 {
		must(t, shadow.Load(s))
	}
	if depth(t, shadow, "queued") != 1 || depth(t, shadow, "held") != 1 || depth(t, shadow, "retry") != 1 || depth(t, shadow, "cancelled") != 1 {
		t.Fatal("state drift")
	}
	s.Rows[0], s.Rows[1] = s.Rows[1], s.Rows[0]
	denied(t, shadow.Load(s))
	fresh, e := New(q.db, "shadow")
	must(t, e)
	denied(t, fresh.Load(s))
	if depth(t, fresh, "queued") != 0 {
		t.Fatal("partial import")
	}
}
func TestShadowReplay(t *testing.T) {
	setup(t)
	var input []Input
	for i := 0; i < 24; i++ {
		input = append(input, Input{Project: fmt.Sprintf("P%02d", i%3+1), Rank: uint32(i), Approval: i == 0})
	}
	for _, restart := range []bool{true, false} {
		r, e := Replay(input, restart)
		must(t, e)
		if r.Completed != 24 || r.Effects != 0 || r.Events[0].Released <= 0 || len(r.Events[0].Starts) != 1 {
			t.Fatal("incorrect replay")
		}
	}
}

func TestMigrationReplay(t *testing.T) {
	q := setup(t)
	denied(t, migrate(q.db, 1))
	if _, e := OpenNamed("anything_else"); !errors.Is(e, ErrDenied) {
		t.Fatal("arbitrary database accepted")
	}
}

func TestBatchClaims(t *testing.T) {
	q := setup(t)
	for i := 0; i < 12; i++ {
		must(t, q.Submit(simple(fmt.Sprint(i), fmt.Sprintf("P%02d", i%4+1))))
	}
	for _, n := range []int{-1, 0, 11} {
		_, err := q.ClaimBatch("w", time.Minute, n)
		denied(t, err)
	}
	wave, err := q.ClaimBatch("w", time.Minute, 2)
	must(t, err)
	if len(wave) != 2 || wave[0].Key != "0" || wave[1].Key != "1" {
		t.Fatal("limit or FIFO order changed")
	}
	must(t, q.Complete(wave[0]))
	wave, err = q.ClaimBatch("w", time.Minute, 10)
	must(t, err)
	if len(wave) != 3 || wave[0].Key != "2" || wave[1].Key != "3" || wave[2].Key != "4" {
		t.Fatal("project priority or writer constraint failed")
	}
	more, err := q.ClaimBatch("w", time.Minute, 10)
	must(t, err)
	if len(more) > 0 {
		t.Fatal("lease already held")
	}
}

func TestShadowRefusesIncompleteSnapshots(t *testing.T) {
	q := setup(t)
	for _, row := range []SourceRow{
		{ID: 1, Seq: 1, Project: "P01", State: "running"},
		{ID: 1, Seq: 1, Project: "P01", State: "waiting"},
		{ID: 1, Seq: 1, Project: "P01", State: "waiting", Hold: "unverified"},
		{ID: 1, Seq: 1, Project: "P01", State: "queued", Hold: "approval"},
		{ID: 1, Seq: 1, Project: "P01", State: "queued", RetryAt: 123},
	} {
		shadow, e := New(q.db, "shadow")
		must(t, e)
		denied(t, shadow.Load(Source{V: 1, Cursor: 1, Rows: []SourceRow{row}}))
	}
}

func TestHoldVocabulary(t *testing.T) {
	q := setup(t)
	for _, hold := range []string{"approval", "pause", "capability", "budget", "quota", "dependency", "workspace", "recovery", "verification", "handoff"} {
		must(t, q.Submit(Job{Key: hold, Project: "P01", Hold: hold, Max: 3}))
		denied(t, q.Release(hold, "wrong"))
		if _, e := q.Claim("w", time.Minute); !errors.Is(e, sql.ErrNoRows) {
			t.Fatal("held job became runnable")
		}
		must(t, q.Release(hold, hold))
		denied(t, q.Release(hold, hold))
		must(t, q.Complete(take(t, q)))
	}
	denied(t, q.Submit(Job{Key: "bad", Project: "P01", Hold: "unknown", Max: 3}))
}
func TestExpiredGrant(t *testing.T) {
	q := setup(t)
	must(t, q.Submit(simple("x", "P01")))
	l := take(t, q)
	token, e := q.Authorize(l, "dev", time.Minute)
	must(t, e)
	_, e = q.db.Exec("UPDATE lab.grants SET expires_at=clock_timestamp()-interval '1 second' WHERE run=$1", q.Run)
	must(t, e)
	denied(t, q.BeginEffect(l, "dev", token))
	if depth(t, q, "running") != 1 {
		t.Fatal("failed authorization left an execution intent")
	}
}

func TestReplayObservesCommittedResult(t *testing.T) {
	setup(t)
	for _, restart := range []bool{false, true} {
		input := []Input{{"P01", true, 2}, {"P02", false, 7}, {"P01", false, 1}, {"P01", false, 9}}
		replay, err := Replay(input, restart)
		must(t, err)
		if replay.Events[1].Result != "2538fa61c7ebd612fa70c5d3b95187efc58d8726f8d3b912d1047beee35bdaa4" {
			t.Fatal("missing committed shadow result")
		}
		if (replay.ReconnectMs > 0) != restart || replay.ReconnectMs > replay.Elapsed {
			t.Fatal("reconnect cost lost")
		}
		for _, e := range replay.Events {
			if e.Done < e.Starts[0] || len(e.Result) != 64 {
				t.Fatal("missing terminal result")
			}
		}
	}
}

func TestReconnectNeverInheritsTransferredOwnership(t *testing.T) {
	q := setup(t)
	must(t, q.Freeze())
	snapshot, e := q.Snapshot()
	must(t, e)
	must(t, q.Import("legacy", snapshot, 0))
	_, e = q.Transfer("legacy", snapshot.Hash(), true, true)
	must(t, e)
	stale, e := reopen(q)
	defer stale.db.Close()
	denied(t, e)
	denied(t, stale.Submit(simple("stolen", "P01")))
}
