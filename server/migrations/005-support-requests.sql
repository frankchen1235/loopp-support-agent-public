CREATE TABLE support_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL UNIQUE REFERENCES sessions,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','REFERRED','IN_REVIEW','WAITING_FOR_CUSTOMER','RESOLVED')),
  resume_hash text UNIQUE,
  legacy_access_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE request_access (
  token_hash text PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES support_requests,
  expires_at timestamptz NOT NULL
);
CREATE INDEX request_access_expiry ON request_access (request_id, expires_at);

CREATE TABLE request_status_history (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES support_requests,
  status text NOT NULL,
  actor text NOT NULL CHECK (actor IN ('customer','assistant','staff','migration')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX request_history_order ON request_status_history (request_id, position);

ALTER TABLE messages
  ALTER COLUMN turn_id DROP NOT NULL,
  DROP CONSTRAINT messages_role_check,
  ADD CONSTRAINT messages_role_check CHECK (role IN ('user','assistant','staff')),
  ADD COLUMN staff_action_id uuid UNIQUE,
  ADD CONSTRAINT messages_staff_action CHECK (
    (role = 'staff') = (turn_id IS NULL) AND (role = 'staff') = (staff_action_id IS NOT NULL)
  );

INSERT INTO support_requests (session_id,status,legacy_access_until,updated_at)
SELECT s.id,
  CASE WHEN EXISTS (SELECT 1 FROM tickets WHERE session_id=s.id) THEN 'REFERRED' ELSE 'OPEN' END,
  s.created_at + interval '24 hours',
  COALESCE((SELECT max(started_at) FROM turns WHERE session_id=s.id),s.created_at)
FROM sessions s;

INSERT INTO request_status_history (request_id,status,actor,created_at)
SELECT r.id,'OPEN','customer',s.created_at FROM support_requests r JOIN sessions s ON s.id=r.session_id;

INSERT INTO request_status_history (request_id,status,actor,created_at)
SELECT r.id,r.status,'migration',r.updated_at FROM support_requests r WHERE r.status='REFERRED';
