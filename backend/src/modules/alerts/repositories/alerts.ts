import type { TenantDb } from "../../../db/tenant.js";

export interface AlertRow {
  id: string; alert_event: string; event_id: string | null; entity_type: string | null; entity_id: string | null; dedupe_key: string; title: string; description: string; link_path: string;
  options_json: string; status: string; status_note: string | null; attempts: number; next_attempt_at: string | null; response_code: number | null; error: string | null; external_id: string | null;
  token_hash: string; decision: string | null; decision_label: string | null; decided_at: string | null; decided_by: string | null; snoozed_until: string | null; is_test: number; is_demo: number; created_at: string; sent_at: string | null;
}
const COLS = "id, alert_event, event_id, entity_type, entity_id, dedupe_key, title, description, link_path, options_json, status, status_note, attempts, next_attempt_at, response_code, error, external_id, token_hash, decision, decision_label, decided_at, decided_by, snoozed_until, is_test, is_demo, created_at, sent_at";
export interface EventRow { id: string; event_type: string; entity_type: string; entity_id: string; payload_json: string; occurred_at: string }

/** Alert settings, the alert history and the business events that may become alerts, for ONE organization. */
export class AlertsRepository {
  constructor(private readonly tdb: TenantDb) {}

  // ----- settings -----
  settings(): { events_json: string; base_url: string | null } | undefined {
    return this.tdb.get<{ events_json: string; base_url: string | null }>("SELECT events_json, base_url FROM alert_settings WHERE organization_id = @organization_id");
  }
  saveSettings(s: { eventsJson: string; baseUrl: string | null; by: string; now: string }): void {
    this.tdb.run("INSERT INTO alert_settings (organization_id, events_json, base_url, updated_by_membership_id, updated_at) VALUES (@organization_id, @eventsJson, @baseUrl, @by, @now) ON CONFLICT (organization_id) DO UPDATE SET events_json = @eventsJson, base_url = @baseUrl, updated_by_membership_id = @by, updated_at = @now", s);
  }

  // ----- finding events to alert on -----
  /** Business events of the three kinds an alert can come from, from `since`, that have no alert row yet. The KPI kind counts only the CRITICAL crossings. */
  candidates(wanted: { event: string; since: string }[], limit: number): EventRow[] {
    const parts: string[] = [];
    const params: Record<string, string | number> = { limit };
    wanted.forEach((w, i) => {
      params[`s${i}`] = w.since;
      if (w.event === "kpi_critical") parts.push(`(e.event_type = 'kpi.threshold' AND json_extract(e.payload_json, '$.level') = 'critical' AND e.occurred_at >= @s${i})`);
      else if (w.event === "objective_at_risk") parts.push(`(e.event_type = 'objective.at_risk' AND e.occurred_at >= @s${i})`);
      else if (w.event === "task_overdue") parts.push(`(e.event_type = 'task.overdue' AND e.occurred_at >= @s${i})`);
    });
    if (parts.length === 0) return [];
    return this.tdb.all<EventRow>(
      `SELECT e.id, e.event_type, e.entity_type, e.entity_id, e.payload_json, e.occurred_at FROM automation_events e WHERE e.organization_id = @organization_id AND (${parts.join(" OR ")}) AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.organization_id = @organization_id AND a.event_id = e.id) ORDER BY e.occurred_at, e.id LIMIT @limit`,
      params,
    );
  }
  isDemoEntity(type: string, id: string): boolean {
    const table = type === "task" ? "tasks" : type === "objective" ? "objectives" : type === "kpi" ? "kpis" : null;
    if (!table) return false;
    return (this.tdb.get<{ d: number }>(`SELECT is_demo AS d FROM ${table} WHERE organization_id = @organization_id AND id = @id`, { id })?.d ?? 0) === 1;
  }
  kpiName(id: string): string | null {
    return this.tdb.get<{ name: string }>("SELECT name FROM kpis WHERE organization_id = @organization_id AND id = @id", { id })?.name ?? null;
  }

  // ----- suppression -----
  /** The newest non-test alert for this condition that was actually raised (not itself suppressed). */
  lastRaised(dedupeKey: string): { created_at: string; snoozed_until: string | null } | undefined {
    return this.tdb.get<{ created_at: string; snoozed_until: string | null }>(
      "SELECT created_at, snoozed_until FROM alerts WHERE organization_id = @organization_id AND dedupe_key = @dedupeKey AND is_test = 0 AND status IN ('queued', 'retrying', 'sent', 'answered', 'failed') ORDER BY created_at DESC, rowid DESC LIMIT 1",
      { dedupeKey },
    );
  }
  raisedSince(since: string): number {
    return this.tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM alerts WHERE organization_id = @organization_id AND is_test = 0 AND created_at >= @since AND status IN ('queued', 'retrying', 'sent', 'answered', 'failed')", { since })?.n ?? 0;
  }

  // ----- alerts -----
  insert(a: { id: string; alertEvent: string; eventId: string | null; entityType: string | null; entityId: string | null; dedupeKey: string; title: string; description: string; linkPath: string; optionsJson: string; status: string; statusNote: string | null; nextAttemptAt: string | null; isTest: boolean; isDemo: boolean; now: string }): boolean {
    return this.tdb.run(
      "INSERT OR IGNORE INTO alerts (id, organization_id, alert_event, event_id, entity_type, entity_id, dedupe_key, title, description, link_path, options_json, status, status_note, next_attempt_at, is_test, is_demo, created_at) VALUES (@id, @organization_id, @alertEvent, @eventId, @entityType, @entityId, @dedupeKey, @title, @description, @linkPath, @optionsJson, @status, @statusNote, @nextAttemptAt, @isTest, @isDemo, @now)",
      { ...a, isTest: a.isTest ? 1 : 0, isDemo: a.isDemo ? 1 : 0 },
    ).changes === 1;
  }
  one(id: string): AlertRow | undefined {
    return this.tdb.get<AlertRow>(`SELECT ${COLS} FROM alerts WHERE organization_id = @organization_id AND id = @id`, { id });
  }
  due(now: string, limit: number): AlertRow[] {
    return this.tdb.all<AlertRow>(`SELECT ${COLS} FROM alerts WHERE organization_id = @organization_id AND status IN ('queued', 'retrying') AND next_attempt_at <= @now ORDER BY next_attempt_at, id LIMIT @limit`, { now, limit });
  }
  awaitingAnswer(limit: number): AlertRow[] {
    return this.tdb.all<AlertRow>(`SELECT ${COLS} FROM alerts WHERE organization_id = @organization_id AND status = 'sent' AND external_id IS NOT NULL AND is_test = 0 ORDER BY sent_at LIMIT @limit`, { limit });
  }
  setToken(id: string, tokenHash: string): void {
    this.tdb.run("UPDATE alerts SET token_hash = @tokenHash WHERE organization_id = @organization_id AND id = @id", { id, tokenHash });
  }
  recordAttempt(id: string, r: { status: string; attempts: number; nextAttemptAt: string | null; responseCode: number | null; error: string | null; externalId: string | null; now: string; sent: boolean }): void {
    this.tdb.run(
      "UPDATE alerts SET status = @status, attempts = @attempts, next_attempt_at = @nextAttemptAt, response_code = @responseCode, error = @error, external_id = COALESCE(@externalId, external_id), sent_at = CASE WHEN @sent = 1 THEN @now ELSE sent_at END WHERE organization_id = @organization_id AND id = @id",
      { id, status: r.status, attempts: r.attempts, nextAttemptAt: r.nextAttemptAt, responseCode: r.responseCode, error: r.error, externalId: r.externalId, now: r.now, sent: r.sent ? 1 : 0 },
    );
  }
  /** Writes the decision. Only an alert that has not been answered yet takes one, and the token is spent. */
  decide(id: string, d: { decision: string; label: string; decidedBy: string | null; snoozedUntil: string | null; now: string }): boolean {
    return this.tdb.run(
      "UPDATE alerts SET status = 'answered', decision = @decision, decision_label = @label, decided_by = @decidedBy, decided_at = @now, snoozed_until = @snoozedUntil, token_hash = '' WHERE organization_id = @organization_id AND id = @id AND decision IS NULL AND status IN ('sent', 'retrying', 'queued')",
      { id, decision: d.decision, label: d.label, decidedBy: d.decidedBy, snoozedUntil: d.snoozedUntil, now: d.now },
    ).changes === 1;
  }
  recent(limit: number): AlertRow[] {
    return this.tdb.all<AlertRow>(`SELECT ${COLS} FROM alerts WHERE organization_id = @organization_id ORDER BY created_at DESC, rowid DESC LIMIT @limit`, { limit });
  }
  forEntity(type: string, id: string, limit: number): AlertRow[] {
    return this.tdb.all<AlertRow>(`SELECT ${COLS} FROM alerts WHERE organization_id = @organization_id AND entity_type = @type AND entity_id = @id AND status IN ('sent', 'answered', 'failed') ORDER BY created_at DESC, rowid DESC LIMIT @limit`, { type, id, limit });
  }
  prune(before: string): number {
    return this.tdb.run("DELETE FROM alerts WHERE organization_id = @organization_id AND created_at < @before", { before }).changes;
  }
}
