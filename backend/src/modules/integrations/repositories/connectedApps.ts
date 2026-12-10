import type { TenantDb } from "../../../db/tenant.js";
import type { EventRow } from "./integrations.js";

export interface ConnectedAppRow {
  app: string; auth_id_enc: string; script_id_enc: string | null; account_label: string | null; status: string; target_json: string; enabled: number;
  connected_by_membership_id: string; connected_at: string; updated_at: string;
}
export interface AppRunRow {
  id: string; app: string; event_id: string | null; event_type: string; status: string; attempts: number; next_attempt_at: string | null; last_attempt_at: string | null;
  error: string | null; error_detail: string | null; payload_json: string; is_test: number; created_at: string; completed_at: string | null;
}

const APP_COLS = "app, auth_id_enc, script_id_enc, account_label, status, target_json, enabled, connected_by_membership_id, connected_at, updated_at";
const RUN_COLS = "id, app, event_id, event_type, status, attempts, next_attempt_at, last_attempt_at, error, error_detail, payload_json, is_test, created_at, completed_at";

/** Apps connected through viaSocket, the per-event switches and the run log of ONE organization. */
export class ConnectedAppsRepository {
  constructor(private readonly tdb: TenantDb) {}

  // ----- connections -----
  apps(): ConnectedAppRow[] {
    return this.tdb.all<ConnectedAppRow>(`SELECT ${APP_COLS} FROM connected_apps WHERE organization_id = @organization_id ORDER BY app`);
  }
  appRow(app: string): ConnectedAppRow | undefined {
    return this.tdb.get<ConnectedAppRow>(`SELECT ${APP_COLS} FROM connected_apps WHERE organization_id = @organization_id AND app = @app`, { app });
  }
  insertApp(a: { app: string; authIdEnc: string; accountLabel: string | null; by: string; now: string }): void {
    this.tdb.run(
      "INSERT INTO connected_apps (organization_id, app, auth_id_enc, account_label, status, target_json, enabled, connected_by_membership_id, connected_at, updated_at) VALUES (@organization_id, @app, @authIdEnc, @accountLabel, 'connected', '{}', 0, @by, @now, @now)",
      a,
    );
  }
  setStatus(app: string, status: string, accountLabel: string | null | undefined, now: string): void {
    this.tdb.run(
      "UPDATE connected_apps SET status = @status, account_label = CASE WHEN @hasLabel = 1 THEN @accountLabel ELSE account_label END, updated_at = @now WHERE organization_id = @organization_id AND app = @app",
      { app, status, hasLabel: accountLabel === undefined ? 0 : 1, accountLabel: accountLabel ?? null, now },
    );
  }
  setScript(app: string, scriptIdEnc: string | null, now: string): void {
    this.tdb.run("UPDATE connected_apps SET script_id_enc = @scriptIdEnc, updated_at = @now WHERE organization_id = @organization_id AND app = @app", { app, scriptIdEnc, now });
  }
  /** Turning an app on again starts the clock for every switch: nothing from the time it was off is sent. */
  touchRules(app: string, now: string): void {
    this.tdb.run("UPDATE connected_app_rules SET enabled_since = @now WHERE organization_id = @organization_id AND app = @app", { app, now });
  }
  setTarget(app: string, targetJson: string, now: string): void {
    this.tdb.run("UPDATE connected_apps SET target_json = @targetJson, updated_at = @now WHERE organization_id = @organization_id AND app = @app", { app, targetJson, now });
  }
  setEnabled(app: string, enabled: boolean, now: string): void {
    this.tdb.run("UPDATE connected_apps SET enabled = @enabled, updated_at = @now WHERE organization_id = @organization_id AND app = @app", { app, enabled: enabled ? 1 : 0, now });
  }
  deleteApp(app: string): void {
    this.tdb.run("DELETE FROM connected_app_rules WHERE organization_id = @organization_id AND app = @app", { app });
    this.tdb.run("DELETE FROM connected_apps WHERE organization_id = @organization_id AND app = @app", { app });
  }

  // ----- rules -----
  rules(app: string): { event_type: string; enabled_since: string }[] {
    return this.tdb.all<{ event_type: string; enabled_since: string }>("SELECT event_type, enabled_since FROM connected_app_rules WHERE organization_id = @organization_id AND app = @app ORDER BY event_type", { app });
  }
  addRule(app: string, eventType: string, since: string): void {
    this.tdb.run("INSERT OR IGNORE INTO connected_app_rules (organization_id, app, event_type, enabled_since) VALUES (@organization_id, @app, @eventType, @since)", { app, eventType, since });
  }
  removeRule(app: string, eventType: string): void {
    this.tdb.run("DELETE FROM connected_app_rules WHERE organization_id = @organization_id AND app = @app AND event_type = @eventType", { app, eventType });
  }

  // ----- events to turn into runs -----
  /** Business events of one type since a moment that this app has not been asked to handle yet, oldest first. */
  eventsWithoutRun(app: string, since: string, type: string, limit: number): EventRow[] {
    return this.tdb.all<EventRow>(
      "SELECT e.id, e.event_type, e.entity_type, e.entity_id, e.payload_json, e.occurred_at FROM automation_events e WHERE e.organization_id = @organization_id AND e.occurred_at >= @since AND e.event_type = @type AND NOT EXISTS (SELECT 1 FROM connected_app_runs r WHERE r.organization_id = @organization_id AND r.app = @app AND r.event_id = e.id) ORDER BY e.occurred_at, e.id LIMIT @limit",
      { app, since, type, limit },
    );
  }

  // ----- runs -----
  insertRun(r: { id: string; app: string; eventId: string | null; eventType: string; payloadJson: string; isTest: boolean; status: string; nextAttemptAt: string | null; now: string }): boolean {
    return this.tdb.run(
      "INSERT OR IGNORE INTO connected_app_runs (id, organization_id, app, event_id, event_type, status, attempts, next_attempt_at, payload_json, is_test, created_at) VALUES (@id, @organization_id, @app, @eventId, @eventType, @status, 0, @nextAttemptAt, @payloadJson, @isTest, @now)",
      { id: r.id, app: r.app, eventId: r.eventId, eventType: r.eventType, status: r.status, nextAttemptAt: r.nextAttemptAt, payloadJson: r.payloadJson, isTest: r.isTest ? 1 : 0, now: r.now },
    ).changes === 1;
  }
  dueRuns(now: string, limit: number): AppRunRow[] {
    return this.tdb.all<AppRunRow>(`SELECT ${RUN_COLS} FROM connected_app_runs WHERE organization_id = @organization_id AND status IN ('pending', 'retrying') AND next_attempt_at <= @now ORDER BY next_attempt_at, id LIMIT @limit`, { now, limit });
  }
  run(id: string): AppRunRow | undefined {
    return this.tdb.get<AppRunRow>(`SELECT ${RUN_COLS} FROM connected_app_runs WHERE organization_id = @organization_id AND id = @id`, { id });
  }
  recordRun(id: string, r: { status: string; attempts: number; nextAttemptAt: string | null; error: string | null; errorDetail: string | null; now: string }): void {
    this.tdb.run(
      "UPDATE connected_app_runs SET status = @status, attempts = @attempts, next_attempt_at = @nextAttemptAt, error = @error, error_detail = @errorDetail, last_attempt_at = @now, completed_at = CASE WHEN @status IN ('succeeded', 'failed', 'unconfirmed') THEN @now ELSE NULL END WHERE organization_id = @organization_id AND id = @id",
      { id, status: r.status, attempts: r.attempts, nextAttemptAt: r.nextAttemptAt, error: r.error, errorDetail: r.errorDetail, now: r.now },
    );
  }
  /** A person asked to send a failed or unconfirmed run again. */
  requeue(id: string, now: string): boolean {
    return this.tdb.run("UPDATE connected_app_runs SET status = 'pending', next_attempt_at = @now, completed_at = NULL WHERE organization_id = @organization_id AND id = @id AND status IN ('failed', 'unconfirmed')", { id, now }).changes === 1;
  }
  recent(limit: number): AppRunRow[] {
    return this.tdb.all<AppRunRow>(`SELECT ${RUN_COLS} FROM connected_app_runs WHERE organization_id = @organization_id ORDER BY created_at DESC, rowid DESC LIMIT @limit`, { limit });
  }
  /** Real (not test) calls made to one app since a moment: the rate limit counts them. */
  attemptsSince(app: string, since: string): number {
    return this.tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM connected_app_runs WHERE organization_id = @organization_id AND app = @app AND is_test = 0 AND last_attempt_at >= @since", { app, since })?.n ?? 0;
  }
}
