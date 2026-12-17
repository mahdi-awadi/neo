CREATE TABLE lab.authority (
 run text PRIMARY KEY,
 owner text NOT NULL CHECK (owner IN ('go','legacy','shadow')),
 generation bigint NOT NULL DEFAULT 1 CHECK (generation>0),
 frozen boolean NOT NULL DEFAULT false
);
CREATE SEQUENCE lab.turn;
CREATE TABLE lab.projects (
 run text REFERENCES lab.authority, project text,
 position bigint GENERATED ALWAYS AS IDENTITY,
 last_turn bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(run,project)
);
CREATE TABLE lab.jobs (
 run text, key text, project text NOT NULL,
 position bigint GENERATED ALWAYS AS IDENTITY,
 spec text NOT NULL, max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
 state text NOT NULL CHECK (state IN ('queued','held','retry','running','executing','reconcile','cancelled','failed','done')),
 reason text NOT NULL DEFAULT '',
 epoch bigint NOT NULL DEFAULT 0 CHECK (epoch>=0 AND epoch<=max_attempts),
 worker text, lease_until timestamptz, ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(run,key),
 FOREIGN KEY(run,project) REFERENCES lab.projects,
 CHECK ((state IN ('running','executing'))=(worker IS NOT NULL AND lease_until IS NOT NULL)),
 CHECK ((worker IS NULL)=(lease_until IS NULL))
);
CREATE UNIQUE INDEX one_writer ON lab.jobs(run,project) WHERE state IN ('running','executing','reconcile');
CREATE INDEX job_head ON lab.jobs(run,project,position) WHERE state IN ('queued','retry');
CREATE TABLE lab.receipts (
 run text, key text, epoch bigint NOT NULL,
 PRIMARY KEY(run,key), FOREIGN KEY(run,key) REFERENCES lab.jobs
);
-- The shadow transport never publishes these rows. Consumers deduplicate by (run,seq).
CREATE TABLE lab.outbox (
 seq bigint GENERATED ALWAYS AS IDENTITY,
 run text, key text, project text NOT NULL,
 v integer NOT NULL DEFAULT 1, state text NOT NULL, epoch bigint NOT NULL, reason text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(run,seq), FOREIGN KEY(run,key) REFERENCES lab.jobs
);
CREATE FUNCTION lab.append_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO lab.outbox(run,key,project,state,epoch,reason)
 VALUES (NEW.run,NEW.key,NEW.project,NEW.state,NEW.epoch,NEW.reason);
 RETURN NEW;
END;
$$;
CREATE TRIGGER append_event AFTER INSERT OR UPDATE OF state ON lab.jobs
FOR EACH ROW EXECUTE FUNCTION lab.append_event();
