-- Batch O (additive): apps connected through viaSocket (Google Sheets "add a row", Gmail "send an email"), run directly, no flows built by a person.
-- viaSocket holds the OAuth client and the Google tokens. We keep only the connection id (auth_id) and the run id (script_id), ENCRYPTED, and never return them from any API.

-- One connection per app per organization. status: connected, expired (reconnect in place keeps the same auth_id).
-- target_json: for sheets {spreadsheetId, spreadsheetName, tabId, tabName, columns}; for gmail {recipients, subjectPrefix}. Chosen once, after connecting.
CREATE TABLE connected_apps (
  organization_id          TEXT NOT NULL REFERENCES organizations(id),
  app                      TEXT NOT NULL,            -- sheets, gmail
  auth_id_enc              TEXT NOT NULL,
  script_id_enc            TEXT,                     -- made on first use (found again, never made twice)
  account_label            TEXT,                     -- the connected Google account as viaSocket labels it (shown to administrators only)
  status                   TEXT NOT NULL DEFAULT 'connected',
  target_json              TEXT NOT NULL DEFAULT '{}',
  enabled                  INTEGER NOT NULL DEFAULT 0,
  connected_by_membership_id TEXT NOT NULL REFERENCES organization_memberships(id),
  connected_at             TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  PRIMARY KEY (organization_id, app)
);

-- Which event goes to which app. The value is the moment the switch was turned on: what happened before is never sent.
CREATE TABLE connected_app_rules (
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  app              TEXT NOT NULL,
  event_type       TEXT NOT NULL,
  enabled_since    TEXT NOT NULL,
  PRIMARY KEY (organization_id, app, event_type)
);

-- One row per event per app (a test has no event_id). payload_json holds exactly what is sent: whitelisted ids, names and numbers, never a secret.
-- status: pending, succeeded, retrying, failed, unconfirmed (the call may or may not have run: never repeated by itself, so a row or an email is never written twice).
CREATE TABLE connected_app_runs (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  app              TEXT NOT NULL,
  event_id         TEXT,
  event_type       TEXT NOT NULL,
  status           TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT,
  last_attempt_at  TEXT,
  error            TEXT,                             -- a short fixed word (connection_lost, rate_limited, ...)
  error_detail     TEXT,                             -- the provider's message, shortened and with anything id-like removed
  payload_json     TEXT NOT NULL,
  is_test          INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  completed_at     TEXT
);
CREATE UNIQUE INDEX uq_connected_app_runs_event ON connected_app_runs (organization_id, app, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX idx_connected_app_runs_due ON connected_app_runs (organization_id, status, next_attempt_at);
CREATE INDEX idx_connected_app_runs_created ON connected_app_runs (organization_id, created_at);
