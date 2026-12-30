package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"neo.local/scheduler-lab/internal/queue"
	"neo.local/scheduler-lab/internal/worker"
)

func decode(src io.Reader, v any) error {
	const max = 1 << 20
	b, e := io.ReadAll(io.LimitReader(src, max+1))
	if e != nil || len(b) > max {
		return queue.ErrDenied
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		return queue.ErrDenied
	}
	return nil
}

type replayRequest struct {
	Input, Warm []queue.Input
	Restart     bool
}

func drill() (any, error) {
	var source queue.Source
	if e := decode(os.Stdin, &source); e != nil || len(source.Rows) < 2 {
		return nil, queue.ErrDenied
	}
	db, e := queue.Open()
	if e != nil {
		return nil, e
	}
	defer db.Close()
	q, e := queue.New(db, "shadow")
	if e != nil {
		return nil, e
	}
	for range 2 {
		if e = q.Load(source); e != nil {
			return nil, e
		}
	}
	snapshot, e := q.Snapshot()
	if e != nil {
		return nil, e
	}
	if len(snapshot.Rows) != len(source.Rows) {
		return nil, queue.ErrDenied
	}
	for _, r := range snapshot.Rows {
		if r.Receipt {
			return nil, queue.ErrDenied
		}
	}
	source.Rows[0], source.Rows[1] = source.Rows[1], source.Rows[0]
	fresh, e := queue.New(db, "shadow")
	if e != nil {
		return nil, e
	}
	if !errors.Is(fresh.Load(source), queue.ErrDenied) {
		return nil, queue.ErrDenied
	}
	denied, e := fresh.Snapshot()
	if e != nil || len(denied.Rows) != 0 {
		return nil, queue.ErrDenied
	}
	var drills []queue.Reversal
	for _, projects := range []int{1, 3, 10} {
		r, e := queue.Drill(projects)
		if e != nil {
			return nil, e
		}
		drills = append(drills, r)
	}
	return map[string]any{
		"snapshot": map[string]any{"rows": snapshot.Rows, "depth": snapshot.Depth, "cursor": source.Cursor, "sha256": snapshot.Hash(), "idempotent": true, "unorderedRejected": true},
		"reversal": drills,
	}, nil
}

func run() (any, error) {
	if len(os.Args) != 2 {
		return nil, queue.ErrDenied
	}
	switch os.Args[1] {
	case "validate":
		if worker.Validate(os.Stdin) {
			return map[string]bool{"ok": true}, nil
		}
	case "seed-v1":
		return queue.SeedV1()
	case "restore-check":
		return queue.RestoreProof()
	case "replay":
		var data replayRequest
		if e := decode(os.Stdin, &data); e != nil {
			return nil, e
		}
		if _, e := queue.Replay(data.Warm, false); e != nil {
			return nil, e
		}
		return queue.Replay(data.Input, data.Restart)
	case "drill":
		return drill()
	}
	return nil, queue.ErrDenied
}
func main() {
	result, e := run()
	if e != nil {
		fmt.Println(`{"ok":false}`)
		os.Exit(1)
	}
	if json.NewEncoder(os.Stdout).Encode(result) != nil {
		os.Exit(1)
	}
}
