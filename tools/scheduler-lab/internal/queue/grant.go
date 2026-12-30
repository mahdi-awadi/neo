package queue

import (
	"crypto/rand"
	"database/sql"
	"time"
)

// The synthetic reviewer authorizes a single development effect. There is no
// production scope or credential in this lab. Only the digest is persisted.
func (q Queue) Authorize(l Lease, env string, ttl time.Duration) (string, error) {
	if q.Owner == "shadow" || l.Run != q.Run || q.Generation != l.Generation || env != "dev" || ttl.Milliseconds() < 1 {
		return "", ErrDenied
	}
	token := rand.Text()
	err := q.write(func(tx *sql.Tx) error {
		return once(tx.Exec(`INSERT INTO lab.grants(run,key,project,epoch,generation,token_hash,environment,expires_at)
   SELECT run,key,project,epoch,$6,$7,'dev',least(lease_until,clock_timestamp()+$8*interval '1 millisecond')
   FROM lab.jobs WHERE run=$1 AND key=$2 AND project=$3 AND worker=$4 AND epoch=$5 AND state='running' AND lease_until>clock_timestamp()
   FOR UPDATE ON CONFLICT DO NOTHING`, l.Run, l.Key, l.Project, l.Worker, l.Epoch, l.Generation, hash([]byte(token)), ttl.Milliseconds()))
	})
	if err != nil {
		return "", err
	}
	return token, nil
}
func (q Queue) BeginEffect(l Lease, env, token string) error {
	if q.Owner == "shadow" || l.Run != q.Run || q.Generation != l.Generation || env != "dev" {
		return ErrDenied
	}
	return q.write(func(tx *sql.Tx) error {
		if err := once(tx.Exec(`UPDATE lab.jobs SET state='executing' WHERE run=$1 AND key=$2 AND project=$3 AND worker=$4 AND epoch=$5
   AND state='running' AND lease_until>clock_timestamp()`, l.Run, l.Key, l.Project, l.Worker, l.Epoch)); err != nil {
			return err
		}
		// Failure rolls back both the intent and the outbox entry.
		return once(tx.Exec(`UPDATE lab.grants SET used_at=clock_timestamp()
   WHERE run=$1 AND key=$2 AND project=$3 AND epoch=$4 AND generation=$5 AND token_hash=$6 AND environment='dev'
   AND used_at IS NULL AND expires_at>clock_timestamp()`, l.Run, l.Key, l.Project, l.Epoch, l.Generation, hash([]byte(token))))
	})
}
