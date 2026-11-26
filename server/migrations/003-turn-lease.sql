ALTER TABLE sessions ADD COLUMN claim_text text;
ALTER TABLE sessions ADD COLUMN turn_lease uuid;
ALTER TABLE sessions ADD COLUMN lease_until timestamptz;
