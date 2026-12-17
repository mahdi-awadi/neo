package queue

import (
	"database/sql"
	"time"
)

// No table or predicate names come from the wire. Every worker mutation rechecks both
// the scheduler generation and the lease epoch against PostgreSQL's clock.
func (q Queue) leased(l Lease, from, patch string, extra ...any) error {
	if l.Run != q.Run || l.Generation != q.Generation {
		return ErrDenied
	}
	return q.write(func(tx *sql.Tx) error {
		args := []any{q.Run, l.Key, l.Project, l.Worker, l.Epoch, from}
		fromPredicate := ""
		if from == "executing" {
			fromPredicate = " AND " + receipt
		}
		return once(tx.Exec(`UPDATE lab.jobs j SET `+patch+` WHERE run=$1 AND key=$2 AND project=$3 AND worker=$4 AND epoch=$5 AND state=$6 AND lease_until>clock_timestamp()`+fromPredicate, append(args, extra...)...))
	})
}
func (q Queue) Renew(l Lease, ttl time.Duration) error {
	if ttl.Milliseconds() < 1 {
		return ErrDenied
	}
	return q.leased(l, "running", "lease_until=clock_timestamp()+$7*interval '1 millisecond'", ttl.Milliseconds())
}

const clearLease = "worker=NULL,lease_until=NULL"

func (q Queue) Complete(l Lease) error { return q.leased(l, "running", "state='done',"+clearLease) }
func (q Queue) Fail(l Lease, delay time.Duration) error {
	if delay < 0 {
		return ErrDenied
	}
	return q.leased(l, "running", `state=CASE WHEN epoch>=max_attempts THEN 'failed' ELSE 'retry' END,
 reason='worker_error',ready_at=clock_timestamp()+$7*interval '1 millisecond',`+clearLease, delay.Milliseconds())
}

// Separate transaction simulates an external service honoring the same idempotency
// key. Its durable receipt survives loss of the worker before Confirm.
func (q Queue) SimulateReceipt(l Lease) error {
	if q.Owner == "shadow" || q.Run != l.Run || l.Generation != q.Generation {
		return ErrDenied
	}
	return q.write(func(tx *sql.Tx) error {
		return once(tx.Exec(`INSERT INTO lab.receipts (run,key,epoch)
   SELECT run,key,epoch FROM lab.jobs WHERE run=$1 AND key=$2 AND project=$3 AND worker=$4
   AND epoch=$5 AND state='executing' AND lease_until>clock_timestamp() FOR UPDATE
   ON CONFLICT(run,key) DO UPDATE SET epoch=EXCLUDED.epoch WHERE lab.receipts.epoch=EXCLUDED.epoch`, q.Run, l.Key, l.Project, l.Worker, l.Epoch))
	})
}

const receipt = `EXISTS(SELECT 1 FROM lab.receipts r WHERE r.run=j.run AND r.key=j.key AND r.epoch=j.epoch)`

func (q Queue) Confirm(l Lease) error {
	if q.Owner == "shadow" {
		return ErrDenied
	}
	return q.leased(l, "executing", "state='done',"+clearLease)
}
func (q Queue) Reconcile(key string) error {
	return q.owned(true, func(tx *sql.Tx) error {
		return once(tx.Exec("UPDATE lab.jobs j SET state='done',reason='receipt_confirmed' WHERE j.run=$1 AND j.key=$2 AND j.state='reconcile' AND "+receipt, q.Run, key))
	})
}
func (q Queue) Expire() error {
	return q.write(func(tx *sql.Tx) error {
		_, e := tx.Exec(`UPDATE lab.jobs SET state=CASE WHEN state='executing' THEN 'reconcile'
   WHEN epoch>=max_attempts THEN 'failed' ELSE 'retry' END, reason='lease_expired',
   lease_until=NULL,worker=NULL WHERE run=$1 AND state IN ('running','executing') AND lease_until<=clock_timestamp()`, q.Run)
		return e
	})
}
func (q Queue) Cancel(key string, epoch int64) error {
	return q.write(func(tx *sql.Tx) error {
		return once(tx.Exec(`UPDATE lab.jobs SET state=CASE WHEN state='executing' THEN 'reconcile' ELSE 'cancelled' END,
   reason='cancel_requested',lease_until=NULL,worker=NULL
   WHERE run=$1 AND key=$2 AND epoch=$3 AND state IN ('queued','held','retry','running','executing')`, q.Run, key, epoch))
	})
}
