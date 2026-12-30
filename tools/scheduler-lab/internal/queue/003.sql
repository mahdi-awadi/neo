CREATE TABLE lab.source_snapshots (
 run text PRIMARY KEY REFERENCES lab.authority,
 cursor bigint NOT NULL,
 digest text NOT NULL
);
