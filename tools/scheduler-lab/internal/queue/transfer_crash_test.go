package queue

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"testing"
)

// Kill an actual child on both sides of each transaction. The parent must
// discover durable state independently, without assuming whether the child
// committed. The only endpoint available to either side is the lab socket.
func TestTransferCrash(t *testing.T) {
	if point := os.Getenv("LAB_TRANSFER_POINT"); point != "" {
		db, err := Open()
		must(t, err)
		q := Queue{db: db, Run: os.Getenv("LAB_TRANSFER_RUN"), Owner: "legacy", Generation: 1}
		target := "go"
		if os.Getenv("LAB_TRANSFER_DIRECTION") == "reverse" {
			q.Owner, q.Generation, target = "go", 2, "legacy"
		}
		snap, err := q.Snapshot()
		must(t, err)
		if snap.Active != 0 || !snap.consistent() {
			t.Fatal("expected drained checkpoint")
		}
		if point == "after" {
			_, err = q.Transfer(target, snap.Hash(), true, true)
			must(t, err)
		}
		must(t, syscall.Kill(os.Getpid(), syscall.SIGKILL))
		return
	}
	for _, projects := range []int{1, 3, 10} {
		t.Run(fmt.Sprintf("%d-projects", projects), func(t *testing.T) {
			q, err := New(setup(t).db, "legacy")
			must(t, err)
			initial := q
			for i := 1; i <= projects; i++ {
				project := fmt.Sprintf("P%02d", i)
				for j := 1; j <= 3; j++ {
					must(t, q.Submit(simple(fmt.Sprintf("%s-%d", project, j), project)))
				}
			}
			complete := func() {
				for range projects {
					must(t, q.Complete(take(t, q)))
				}
			}
			for _, direction := range []string{"forward", "reverse"} {
				complete()
				target := "go"
				if direction == "reverse" {
					target = "legacy"
				}
				must(t, q.Freeze())
				checkpoint, err := q.Snapshot()
				must(t, err)
				must(t, q.Import(target, checkpoint, 0))
				for _, point := range []string{"before", "after"} {
					t.Run(direction+"-"+point, func(t *testing.T) {
						cmd := exec.Command(os.Args[0], "-test.run=^TestTransferCrash$")
						cmd.Env = []string{"NEO_LAB_SOCKET=" + os.Getenv("NEO_LAB_SOCKET"), "LAB_TRANSFER_RUN=" + q.Run, "LAB_TRANSFER_DIRECTION=" + direction, "LAB_TRANSFER_POINT=" + point}
						out, err := cmd.CombinedOutput()
						if x, ok := err.(*exec.ExitError); !ok || x.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
							t.Fatalf("transfer helper did not reach kill point: %v %s", err, out)
						}
						denied(t, q.Submit(simple("stale", "P01")))
						if point == "before" {
							current, err := q.Snapshot()
							must(t, err)
							if current.Active != 0 || current.Hash() != checkpoint.Hash() {
								t.Fatal("freeze lost")
							}
							return
						}
						old := q
						q.Owner = target
						q.Generation++
						current, err := q.Snapshot()
						must(t, err)
						if current.Active != 1 || !current.consistent() || current.Cursor != checkpoint.Cursor {
							t.Fatal("incorrect ownership after transfer")
						}
						var digest string
						must(t, q.db.QueryRow("SELECT digest FROM lab.transfers WHERE run=$1 AND generation=$2 AND owner=$3", q.Run, q.Generation, q.Owner).Scan(&digest))
						if digest != checkpoint.Hash() {
							t.Fatal("committed different snapshot")
						}
						_, err = old.Transfer(target, checkpoint.Hash(), true, true)
						denied(t, err)
					})
				}
			}
			denied(t, initial.Submit(simple("stale", "P01"))) // same owner name, wrong generation
			complete()
			final, err := q.Snapshot()
			must(t, err)
			if final.Active != 1 || !final.consistent() || final.Depth["done"] != projects*3 || len(final.Rows) != projects*3 {
				t.Fatal("terminal state lost during reversal")
			}
		})
	}
}
