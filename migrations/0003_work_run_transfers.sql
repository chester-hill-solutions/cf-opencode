-- Durable one-time offers for transferring a completed Work run.
-- The recipient is represented only by a SHA-256 digest; source identity is
-- descriptive metadata and is never used as authorization for the source run.
CREATE TABLE IF NOT EXISTS work_run_transfers (
  id                    TEXT PRIMARY KEY NOT NULL,
  request_id            TEXT NOT NULL UNIQUE,
  source_conversation   TEXT NOT NULL,
  recipient_sha256      TEXT NOT NULL,
  expires_at            INTEGER NOT NULL,
  source_turn_id        TEXT NOT NULL,
  source_finished_at    INTEGER NOT NULL,
  source_reply_sha256   TEXT NOT NULL,
  reply                 TEXT,
  claimed_at            INTEGER,
  claimed_tenant_id     TEXT,
  claimed_user_id       TEXT,
  CHECK (length(id) BETWEEN 1 AND 128),
  CHECK (length(request_id) BETWEEN 1 AND 256),
  CHECK (length(source_conversation) BETWEEN 1 AND 256),
  CHECK (length(recipient_sha256) = 64 AND recipient_sha256 NOT GLOB '*[^0-9a-f]*'),
  CHECK (expires_at > 0),
  CHECK (length(source_turn_id) BETWEEN 1 AND 256),
  CHECK (source_finished_at > 0),
  CHECK (length(source_reply_sha256) = 64 AND source_reply_sha256 NOT GLOB '*[^0-9a-f]*'),
  CHECK (reply IS NULL OR length(CAST(reply AS BLOB)) <= 65536),
  CHECK (
    (claimed_at IS NULL AND claimed_tenant_id IS NULL AND claimed_user_id IS NULL)
    OR
    (claimed_at IS NOT NULL AND claimed_tenant_id IS NOT NULL AND claimed_user_id IS NOT NULL AND reply IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS work_run_transfers_expiry
  ON work_run_transfers (expires_at);

CREATE INDEX IF NOT EXISTS work_run_transfers_owner
  ON work_run_transfers (claimed_user_id, claimed_tenant_id, claimed_at DESC, id)
  WHERE claimed_at IS NOT NULL;
