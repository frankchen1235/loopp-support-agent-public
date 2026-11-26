CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE customers (
  id text PRIMARY KEY, name text NOT NULL, tier text NOT NULL CHECK (tier IN ('Standard','Plus')),
  membership_ends date
);
CREATE TABLE order_lines (
  id text PRIMARY KEY, order_id text NOT NULL, owner_id text NOT NULL REFERENCES customers,
  product_type text NOT NULL, product_name text NOT NULL, seller_type text NOT NULL CHECK (seller_type IN ('direct','marketplace')),
  seller_id text NOT NULL, delivered_on date NOT NULL, paid_cents integer NOT NULL CHECK (paid_cents > 0),
  currency text NOT NULL, refund_status text NOT NULL CHECK (refund_status IN ('none','succeeded')), refund_reference text UNIQUE,
  CHECK ((refund_status = 'succeeded') = (refund_reference IS NOT NULL))
);
CREATE INDEX order_owner ON order_lines (owner_id, order_id);
CREATE TABLE policies (
  id text NOT NULL, version text NOT NULL, title text NOT NULL, topic text NOT NULL,
  tiers text[] NOT NULL, sellers text[] NOT NULL, seller_id text, active boolean NOT NULL, rules jsonb NOT NULL,
  content_hash text NOT NULL, PRIMARY KEY (id, version)
);
CREATE TABLE policy_chunks (
  policy_id text NOT NULL, version text NOT NULL, section_id text NOT NULL, text text NOT NULL,
  content_hash text NOT NULL, embedding_model text NOT NULL, embedding vector NOT NULL,
  PRIMARY KEY (policy_id, version, section_id),
  FOREIGN KEY (policy_id, version) REFERENCES policies ON DELETE CASCADE
);
CREATE TABLE sessions (
  id uuid PRIMARY KEY, owner_id text NOT NULL REFERENCES customers,
  active_line text REFERENCES order_lines, pending_quote jsonb, fault text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE turns (
  session_id uuid NOT NULL REFERENCES sessions, id uuid NOT NULL, mode text NOT NULL CHECK (mode IN ('chat','voice')),
  input text NOT NULL, outcome text NOT NULL DEFAULT 'running', started_at timestamptz NOT NULL DEFAULT now(), metrics jsonb,
  PRIMARY KEY (session_id, id)
);
CREATE TABLE messages (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, session_id uuid NOT NULL, turn_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('user','assistant')), text text NOT NULL,
  UNIQUE (session_id, turn_id, role), FOREIGN KEY (session_id, turn_id) REFERENCES turns
);
CREATE TABLE tool_runs (
  session_id uuid NOT NULL, turn_id uuid NOT NULL, step integer NOT NULL, tool text NOT NULL,
  status text NOT NULL, detail jsonb, elapsed_ms integer,
  PRIMARY KEY (session_id, turn_id, step), FOREIGN KEY (session_id, turn_id) REFERENCES turns
);
CREATE TABLE refunds (
  session_id uuid NOT NULL REFERENCES sessions, line_id text NOT NULL REFERENCES order_lines,
  paid_cents integer NOT NULL CHECK (paid_cents > 0), currency text NOT NULL, policy_versions jsonb NOT NULL,
  reference text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (session_id, line_id)
);
CREATE TABLE tickets (
  reference text PRIMARY KEY, session_id uuid NOT NULL, turn_id uuid NOT NULL, line_id text REFERENCES order_lines,
  reason text NOT NULL, citations jsonb NOT NULL, failed_step text,
  UNIQUE (session_id, turn_id), FOREIGN KEY (session_id, turn_id) REFERENCES turns
);
