package queue

import (
	"database/sql"
)

func SeedV1() (string, error) {
	db, e := Open()
	if e != nil {
		return "", e
	}
	defer db.Close()
	if e = migrate(db, 1); e != nil {
		return "", e
	}
	q, e := New(db, "legacy")
	if e != nil {
		return "", e
	}
	if e = q.Submit(Job{Key: "roundtrip", Project: "P01", Max: 3}); e != nil {
		return "", e
	}
	return verify(db)
}

// The fixture hash includes the original run ID, timestamps, queue and outbox.
// Recreating the fixture instead of restoring the dump would fail this check.
func verify(db *sql.DB) (string, error) {
	q := Queue{db: db, Owner: "legacy", Generation: 1}
	if e := db.QueryRow("SELECT run FROM lab.jobs WHERE key='roundtrip'").Scan(&q.Run); e != nil {
		return "", e
	}
	s, e := q.Snapshot()
	if e != nil {
		return "", e
	}
	if !s.consistent() || len(s.Rows) != 1 || s.Depth["queued"] != 1 {
		return "", ErrDenied
	}
	return s.Hash(), nil
}

func RestoreProof() (string, error) {
	var digest string
	for _, name := range []string{"neo_scheduler_lab", "neo_scheduler_restore"} {
		db, e := OpenNamed(name)
		if e != nil {
			return "", e
		}
		defer db.Close()
		for step := 0; step <= 2; step++ {
			if step > 0 {
				if e = Migrate(db); e != nil {
					return "", e
				}
			}
			var version int
			if e = db.QueryRow("SELECT max(version) FROM lab.versions").Scan(&version); e != nil {
				return "", e
			}
			if step == 0 && version != 1 || step > 0 && version != len(migrations()) {
				return "", ErrDenied
			}
			h, e := verify(db)
			if e != nil {
				return "", e
			}
			if digest != "" && digest != h {
				return "", ErrDenied
			}
			digest = h
		}
	}
	return digest, nil
}
