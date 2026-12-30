// Package queue implements a disposable PostgreSQL trial with no Neo database access.
package queue

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/lib/pq"
)

var ErrDenied = errors.New("lab precondition refused")
var safePath = regexp.MustCompile(`^/[a-zA-Z0-9_./-]+$`)
var validID = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,64}$`)

// Only the private Compose Unix socket is accepted. Never accept an arbitrary DSN.
func Open() (*sql.DB, error) { return OpenNamed("neo_scheduler_lab") }
func OpenNamed(name string) (*sql.DB, error) {
	if name != "neo_scheduler_lab" && name != "neo_scheduler_restore" {
		return nil, ErrDenied
	}
	socket := os.Getenv("NEO_LAB_SOCKET")
	if !safePath.MatchString(socket) || filepath.Clean(socket) != socket || socket == "/" {
		return nil, ErrDenied
	}
	db, e := sql.Open("postgres", fmt.Sprintf("host=%s/socket port=5432 user=scheduler_lab dbname=%s sslmode=disable connect_timeout=4 statement_timeout=5000 lock_timeout=2500", socket, name))
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(12)
	db.SetMaxIdleConns(12)
	var safe bool
	e = db.QueryRow("SELECT current_database()=$1 AND current_user='scheduler_lab' AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''", name).Scan(&safe)
	if e != nil || !safe {
		db.Close()
		if e != nil {
			return nil, e
		}
		return nil, ErrDenied
	}
	return db, nil
}

//go:embed 001.sql
var initial string

//go:embed 002.sql
var authorization string

//go:embed 003.sql
var sourceSnapshots string

//go:embed 004.sql
var shadowResults string

func transact(db *sql.DB, fn func(*sql.Tx) error) error {
	tx, e := db.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if e = fn(tx); e != nil {
		return e
	}
	return tx.Commit()
}
func hash(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }

func Migrate(db *sql.DB) error { return migrate(db, len(migrations())) }
func migrate(db *sql.DB, version int) error {
	return transact(db, func(tx *sql.Tx) error {
		if _, e := tx.Exec(`SELECT pg_advisory_xact_lock(73490513);
   CREATE SCHEMA IF NOT EXISTS lab;
   CREATE TABLE IF NOT EXISTS lab.versions (version integer PRIMARY KEY, sha256 text NOT NULL)`); e != nil {
			return e
		}
		var newest int
		if e := tx.QueryRow("SELECT COALESCE(max(version),0) FROM lab.versions").Scan(&newest); e != nil {
			return e
		}
		if newest > version {
			return ErrDenied
		}
		for i, body := range migrations()[:version] {
			var actual string
			e := tx.QueryRow("SELECT sha256 FROM lab.versions WHERE version=$1", i+1).Scan(&actual)
			if e == nil {
				if actual != hash([]byte(body)) {
					return ErrDenied
				}
				continue
			}
			if !errors.Is(e, sql.ErrNoRows) {
				return e
			}
			if _, e = tx.Exec(body); e != nil {
				return e
			}
			if _, e = tx.Exec("INSERT INTO lab.versions VALUES ($1,$2)", i+1, hash([]byte(body))); e != nil {
				return e
			}
		}
		return nil
	})
}
func migrations() []string { return []string{initial, authorization, sourceSnapshots, shadowResults} }

type Queue struct {
	db         *sql.DB
	Run        string
	Owner      string
	Generation int64
}
type Job struct {
	Key, Project, Hold string
	Max                int
}
type Lease struct {
	Run, Key, Project, Worker string
	Epoch, Generation         int64
}

func New(db *sql.DB, owner string) (Queue, error) {
	q := Queue{db: db, Run: rand.Text(), Owner: owner, Generation: 1}
	_, e := db.Exec("INSERT INTO lab.authority(run,owner) VALUES($1,$2)", q.Run, owner)
	return q, e
}

// Lock authority for the length of each mutation. Freeze or transfer takes the exclusive lock.
func (q Queue) write(fn func(*sql.Tx) error) error { return q.owned(false, fn) }
func (q Queue) owned(allowFrozen bool, fn func(*sql.Tx) error) error {
	return transact(q.db, func(tx *sql.Tx) error {
		var allowed bool
		err := tx.QueryRow("SELECT (NOT frozen OR $4) AND owner=$2 AND generation=$3 FROM lab.authority WHERE run=$1 FOR SHARE", q.Run, q.Owner, q.Generation, allowFrozen).Scan(&allowed)
		if err != nil {
			return err
		}
		if !allowed {
			return ErrDenied
		}
		return fn(tx)
	})
}
func once(result sql.Result, e error) error {
	if e != nil {
		return e
	}
	n, e := result.RowsAffected()
	if e != nil {
		return e
	}
	if n != 1 {
		return ErrDenied
	}
	return nil
}

func (q Queue) Submit(j Job) error {
	if !validID.MatchString(j.Key) || !validID.MatchString(j.Project) || j.Max < 1 || j.Max > 10 {
		return ErrDenied
	}
	state := "queued"
	switch j.Hold {
	case "":
	case "approval", "pause", "capability", "budget", "quota", "dependency", "workspace", "recovery", "verification", "handoff":
		state = "held"
	default:
		return ErrDenied
	}
	spec := hash([]byte(fmt.Sprintf("%s/%s/%d", j.Project, j.Hold, j.Max)))
	return q.write(func(tx *sql.Tx) error {
		if _, e := tx.Exec("INSERT INTO lab.projects(run,project) VALUES($1,$2) ON CONFLICT DO NOTHING", q.Run, j.Project); e != nil {
			return e
		}
		var stored string
		_, e := tx.Exec(`INSERT INTO lab.jobs(run,key,project,spec,state,reason,max_attempts)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, q.Run, j.Key, j.Project, spec, state, j.Hold, j.Max)
		if e != nil {
			return e
		}
		if e = tx.QueryRow("SELECT spec FROM lab.jobs WHERE run=$1 AND key=$2", q.Run, j.Key).Scan(&stored); e != nil {
			return e
		}
		if stored != spec {
			return ErrDenied
		}
		return nil
	})
}

func (q Queue) Release(key, reason string) error {
	return q.write(func(tx *sql.Tx) error {
		return once(tx.Exec("UPDATE lab.jobs SET state='queued',reason='' WHERE run=$1 AND key=$2 AND state='held' AND reason=$3", q.Run, key, reason))
	})
}

func (q Queue) Claim(worker string, ttl time.Duration) (Lease, error) {
	leases, e := q.ClaimBatch(worker, ttl, 1)
	if e != nil {
		return Lease{}, e
	}
	if len(leases) == 0 {
		return Lease{}, sql.ErrNoRows
	}
	return leases[0], nil
}

// ClaimBatch reserves at most one eligible job per checkout in a single commit.
// Lock project rows first, skipping busy ones. A fresh statement snapshot then
// rechecks the writer fence before touching any job. The partial unique index
// is a final backstop. Turn order is independent of worker completion order.
func (q Queue) ClaimBatch(worker string, ttl time.Duration, slots int) ([]Lease, error) {
	if !validID.MatchString(worker) || ttl.Milliseconds() < 1 || slots < 1 || slots > 10 {
		return nil, ErrDenied
	}
	var leases []Lease
	e := q.write(func(tx *sql.Tx) error {
		var projects []string
		if err := tx.QueryRow(`SELECT ARRAY(
     SELECT project FROM lab.projects p WHERE p.run=$1
     AND NOT EXISTS(SELECT 1 FROM lab.jobs a WHERE a.run=p.run AND a.project=p.project AND a.state IN ('running','executing','reconcile'))
     AND EXISTS(SELECT 1 FROM lab.jobs j WHERE j.run=p.run AND j.project=p.project AND j.state IN ('queued','retry') AND j.ready_at<=statement_timestamp())
     ORDER BY last_turn,position LIMIT $2 FOR UPDATE OF p SKIP LOCKED)`, q.Run, slots).Scan(pq.Array(&projects)); err != nil {
			return err
		}
		if len(projects) == 0 {
			return nil
		}
		rows, err := tx.Query(`
WITH heads AS MATERIALIZED (
 SELECT p.project,head.key,nextval('lab.turn') AS turn
 FROM unnest($2::text[]) WITH ORDINALITY p(project,ord)
 JOIN LATERAL (
  SELECT j.key FROM lab.jobs j WHERE j.run=$1 AND j.project=p.project
    AND j.state IN ('queued','retry') AND j.ready_at<=statement_timestamp()
    ORDER BY position LIMIT 1 FOR UPDATE
 ) head ON true
 WHERE NOT EXISTS(SELECT 1 FROM lab.jobs a WHERE a.run=$1 AND a.project=p.project AND a.state IN ('running','executing','reconcile'))
 ORDER BY p.ord
), claimed AS (
 UPDATE lab.jobs j SET state='running',worker=$3,epoch=epoch+1,reason='',
   lease_until=clock_timestamp()+$4*interval '1 millisecond'
 FROM heads h WHERE j.run=$1 AND j.key=h.key
 RETURNING j.key,j.project,j.epoch,h.turn
), served AS (
 UPDATE lab.projects p SET last_turn=c.turn FROM claimed c
 WHERE p.run=$1 AND p.project=c.project RETURNING p.project
)
SELECT c.key,c.project,c.epoch FROM claimed c JOIN served USING(project) ORDER BY c.turn`,
			q.Run, pq.Array(projects), worker, ttl.Milliseconds())
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			l := Lease{Run: q.Run, Generation: q.Generation, Worker: worker}
			if err = rows.Scan(&l.Key, &l.Project, &l.Epoch); err != nil {
				return err
			}
			leases = append(leases, l)
		}
		return rows.Err()
	})
	if e != nil {
		return nil, e
	}
	return leases, nil
}
