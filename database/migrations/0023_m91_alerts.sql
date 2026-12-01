-- Batch M (additive): M91 alerts (human-in-the-loop). The M91 send URL is a SECRET kept only in the server setting M91_SEND_URL: it is never stored here.

-- Which alert events an organization has switched on (each holds the moment it was switched on, or false: nothing that happened before is ever alerted),
-- and the public address of this app as an administrator reached it (not a secret), used to build the callback address M91 answers to.
CREATE TABLE alert_settings (
  organization_id          TEXT PRIMARY KEY REFERENCES organizations(id),
  events_json              TEXT NOT NULL DEFAULT '{}',
  base_url                 TEXT,
  updated_by_membership_id TEXT REFERENCES organization_memberships(id),
  updated_at               TEXT NOT NULL
);

-- One row per alert (or per event that was looked at and NOT alerted, with the reason as its status). The title and description hold only ids, names and numbers the
-- organization owns. The callback token is stored as a SHA-256 hash and is emptied once a decision has used it.
CREATE TABLE alerts (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  alert_event      TEXT NOT NULL,            -- kpi_critical, objective_at_risk, task_overdue, test
  event_id         TEXT,                     -- the business event it came from (unique per organization)
  entity_type      TEXT,                     -- kpi, objective, task
  entity_id        TEXT,
  dedupe_key       TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT NOT NULL,
  link_path        TEXT NOT NULL,
  options_json     TEXT NOT NULL,
  status           TEXT NOT NULL,            -- queued, retrying, sent, answered, failed, suppressed, capped, demo
  status_note      TEXT,                     -- a plain word for why it was not sent
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT,
  response_code    INTEGER,
  error            TEXT,                     -- a short fixed word, never a reply body or an address
  external_id      TEXT,
  token_hash       TEXT NOT NULL DEFAULT '',
  decision         TEXT,
  decision_label   TEXT,
  decided_at       TEXT,
  decided_by       TEXT,                     -- as M91 names the person, when it does
  snoozed_until    TEXT,
  is_test          INTEGER NOT NULL DEFAULT 0,
  is_demo          INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  sent_at          TEXT
);
CREATE UNIQUE INDEX uq_alerts_event ON alerts (organization_id, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX idx_alerts_org_created ON alerts (organization_id, created_at);
CREATE INDEX idx_alerts_dedupe ON alerts (organization_id, dedupe_key, created_at);
CREATE INDEX idx_alerts_entity ON alerts (organization_id, entity_type, entity_id);
CREATE INDEX idx_alerts_due ON alerts (organization_id, status, next_attempt_at);
