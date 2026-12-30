-- A digest is observed only in the offline replay. It is not an effect receipt.
ALTER TABLE lab.jobs ADD COLUMN result_sha256 text
  CHECK (result_sha256 IS NULL OR (state='done' AND result_sha256 ~ '^[0-9a-f]{64}$'));
