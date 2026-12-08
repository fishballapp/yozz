-- Track server-controlled unlock generation on `vault_account` so passkey removals and mode
-- switches invalidate cached IndexedDB keys on every other browser (even if that browser later
-- obtains a session via a recovery magic link) without invalidating other browsers when adding a
-- passkey.
ALTER TABLE vault_account ADD COLUMN unlock_version INTEGER NOT NULL DEFAULT 1;

-- Cross-device QR pairing slots: one-shot DEK transfer from an unlocked browser to a new browser.
-- Rows expire after 3 minutes (or 60 seconds after approval), are deleted on redeem, cancel,
-- vault reset, password change, passkey removal, mode switch, and account deletion, and are
-- opportunistically cleaned up in bounded batches using the `cleanup_at` index.
CREATE TABLE device_pairing (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('from-unlocked', 'from-new-device')),
  status TEXT NOT NULL CHECK (status IN ('awaiting_peer', 'claimed', 'approved', 'rejected')),
  user_id TEXT REFERENCES "user" ("id") ON DELETE CASCADE,
  approver_session_id TEXT,
  approver_session_created_at TEXT,
  expected_vault_mode TEXT CHECK (expected_vault_mode IS NULL OR expected_vault_mode IN ('password', 'passkey')),
  expected_vault_created_at INTEGER,
  expected_vault_updated_at INTEGER,
  expected_vault_unlock_version INTEGER,
  device_public_key TEXT,
  poll_token_hash TEXT,
  ephemeral_public_key TEXT,
  wrapped_dek TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeem_expires_at INTEGER,
  cleanup_at INTEGER NOT NULL,
  CHECK (NOT (direction = 'from-new-device' AND status = 'awaiting_peer')),
  CHECK (
    (direction = 'from-unlocked' AND user_id IS NOT NULL AND approver_session_id IS NOT NULL)
    OR (direction = 'from-new-device' AND status = 'approved' AND user_id IS NOT NULL AND approver_session_id IS NOT NULL)
    OR (direction = 'from-new-device' AND status IN ('claimed', 'rejected') AND user_id IS NULL AND approver_session_id IS NULL)
  ),
  CHECK (
    (status = 'awaiting_peer' AND device_public_key IS NULL AND poll_token_hash IS NULL)
    OR (status <> 'awaiting_peer' AND device_public_key IS NOT NULL AND poll_token_hash IS NOT NULL)
  ),
  CHECK (
    (
      status = 'approved'
      AND approver_session_created_at IS NOT NULL
      AND expected_vault_mode IS NOT NULL
      AND expected_vault_created_at IS NOT NULL
      AND expected_vault_updated_at IS NOT NULL
      AND expected_vault_unlock_version IS NOT NULL
      AND ephemeral_public_key IS NOT NULL
      AND wrapped_dek IS NOT NULL
      AND redeem_expires_at IS NOT NULL
    )
    OR (
      status <> 'approved'
      AND approver_session_created_at IS NULL
      AND expected_vault_mode IS NULL
      AND expected_vault_created_at IS NULL
      AND expected_vault_updated_at IS NULL
      AND expected_vault_unlock_version IS NULL
      AND ephemeral_public_key IS NULL
      AND wrapped_dek IS NULL
      AND redeem_expires_at IS NULL
    )
  )
);

CREATE INDEX device_pairing_cleanup_at
  ON device_pairing (cleanup_at);

CREATE INDEX device_pairing_user_id
  ON device_pairing (user_id);
