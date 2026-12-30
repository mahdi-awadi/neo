CREATE TABLE lab.grants (
 run text, key text, project text NOT NULL, epoch bigint NOT NULL,
 generation bigint NOT NULL, token_hash text NOT NULL UNIQUE,
 environment text NOT NULL CHECK(environment='dev'),
 expires_at timestamptz NOT NULL, used_at timestamptz,
 PRIMARY KEY(run,key,epoch), FOREIGN KEY(run,key) REFERENCES lab.jobs
);
CREATE TABLE lab.copies (
 run text REFERENCES lab.authority, target text CHECK(target IN ('go','legacy','shadow')),
 cursor bigint NOT NULL, digest text NOT NULL, payload bytea NOT NULL,
 PRIMARY KEY(run,target)
);
CREATE TABLE lab.transfers (
 run text REFERENCES lab.authority, generation bigint, owner text NOT NULL,
 digest text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(run,generation)
);
