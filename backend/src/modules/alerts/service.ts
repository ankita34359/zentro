import crypto from "node:crypto";
import type { AlertLookup } from "../../db/alertLookup.js";
import type { TenantCtx, TenantDb } from "../../db/tenant.js";
import { HttpError } from "../../lib/errors.js";
import { newId } from "../../lib/ids.js";
import { RateLimiter } from "../../lib/rateLimit.js";
import type { AuditService } from "../audit/service.js";
import type { AuthStore } from "../auth/repositories/store.js";
import type { AuthContext, AuthService } from "../auth/service.js";
import type { Capabilities } from "../permissions/service.js";
import { AlertProviderError, type AlertOption, type AlertProvider } from "./provider.js";
import type { AlertRow, EventRow } from "./repositories/alerts.js";

export const ALERT_EVENTS = [
  { key: "kpi_critical", label: "A KPI goes critical", description: "A KPI series crosses its critical threshold." },
  { key: "objective_at_risk", label: "An objective becomes at risk", description: "An objective falls behind its pace and is rated at risk or delayed." },
  { key: "task_overdue", label: "A task is overdue", description: "An open task passes its due date." },
] as const;
const EVENT_KEYS = new Set<string>(ALERT_EVENTS.map((e) => e.key));
export const ALERT_OPTIONS: AlertOption[] = [{ key: "acknowledge", label: "Acknowledge" }, { key: "needs_help", label: "Needs help" }, { key: "snooze", label: "Snooze 24h" }];
export const ALERT_LIMITS = { dailyMax: 20, dedupeHours: 24, snoozeHours: 24, timeoutMs: 8_000, maxAttempts: 4, backoffMinutes: [1, 5, 30] as const, perTick: 20 } as const;
const HOUR = 3_600_000;

/** Plain text for a phone: whitespace collapsed, no control characters or angle brackets, cut to length. */
const clean = (s: unknown, max: number): string => String(s ?? "").replace(/[\u0000-\u001f\u007f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const hashToken = (t: string): string => crypto.createHash("sha256").update(t).digest("hex");
const same = (a: string, b: string): boolean => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const DECOY = hashToken("decoy-alert-token");
const startOfUtcDay = (iso: string): string => `${iso.slice(0, 10)}T00:00:00.000Z`;

export interface AlertsView {
  connected: boolean;
  /** The server setting is present: yes or no, never its value. */
  setting: { name: "M91_SEND_URL"; set: boolean };
  events: { key: string; label: string; description: string; enabled: boolean }[];
  options: AlertOption[];
  limits: { dailyMax: number; dedupeHours: number; snoozeHours: number; timeoutSeconds: number; maxAttempts: number };
  /** Without the app's own public address the callback cannot be built, so answers could not come back. */
  callbackReady: boolean;
  sentToday: number;
}
export interface AlertHistoryRow { id: string; at: string; event: string; eventLabel: string; title: string; link: string | null; status: string; statusLabel: string; note: string | null; attempts: number; decision: string | null; decidedBy: string | null; decidedAt: string | null; snoozedUntil: string | null; isTest: boolean }
export interface RecordAlert { id: string; at: string; title: string; status: string; decision: string | null; decidedBy: string | null; decidedAt: string | null; snoozedUntil: string | null }

const STATUS_LABEL: Record<string, string> = { queued: "Waiting to be sent", retrying: "Will try again", sent: "Sent, no answer yet", answered: "Answered", failed: "Could not be sent", suppressed: "Not sent", capped: "Not sent", demo: "Not sent" };

export class AlertService {
  private readonly tests = new RateLimiter({ max: 5, windowMs: 10 * 60_000, blockMs: 10 * 60_000, maxBlockMs: 60 * 60_000 });
  private readonly badByIp = new RateLimiter({ max: 20, windowMs: 15 * 60_000, blockMs: 15 * 60_000, maxBlockMs: 240 * 60_000 });
  private readonly callbacksByAlert = new RateLimiter({ max: 10, windowMs: 60_000, blockMs: 60_000, maxBlockMs: 10 * 60_000 });
  constructor(private readonly o: {
    store: AuthStore; auth: AuthService; audit: AuditService; provider: AlertProvider; appUrl?: string;
    lookup: (id: string) => AlertLookup | undefined;
    /** Throws 404 unless the person may see the record (the same checks the pages use). */
    canSee: (auth: AuthContext, requestId: string, caps: Capabilities, type: string, id: string) => void;
    clock?: () => number;
  }) {}
  private now = (): number => (this.o.clock ?? Date.now)();
  private iso = (t = this.now()): string => new Date(t).toISOString();
  private ctx(auth: AuthContext, requestId: string): TenantCtx { return this.o.auth.tenantCtx(auth, requestId); }
  private base(stored: string | null): string | null { return (this.o.appUrl ? this.o.appUrl.replace(/\/$/, "") : stored) || null; }

  // ----- the settings page -----
  private view(tdb: TenantDb): AlertsView {
    const repo = this.o.store.alerts(tdb);
    const s = repo.settings();
    const sw = s ? (JSON.parse(s.events_json) as Record<string, string | false>) : {};
    const connected = this.o.provider.isConfigured();
    return {
      connected, setting: { name: "M91_SEND_URL", set: connected },
      events: ALERT_EVENTS.map((e) => ({ ...e, enabled: connected && Boolean(sw[e.key]) })),
      options: ALERT_OPTIONS,
      limits: { dailyMax: ALERT_LIMITS.dailyMax, dedupeHours: ALERT_LIMITS.dedupeHours, snoozeHours: ALERT_LIMITS.snoozeHours, timeoutSeconds: ALERT_LIMITS.timeoutMs / 1000, maxAttempts: ALERT_LIMITS.maxAttempts },
      callbackReady: this.base(s?.base_url ?? null) !== null,
      sentToday: repo.raisedSince(startOfUtcDay(this.iso())),
    };
  }
  get(auth: AuthContext, requestId: string): AlertsView { return this.view(this.o.store.tenant(this.ctx(auth, requestId))); }

  /** Switch alert events on or off. Switching ON needs M91 to be connected; what happened before the switch is never alerted. */
  save(auth: AuthContext, requestId: string, caps: Capabilities, input: { events?: Record<string, boolean> }, publicBase: string | null): AlertsView {
    if (!caps.has("integrations.manage")) throw new HttpError(403, "permission_denied", "Only an administrator can change the alert settings.");
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.alerts(tdb);
    const cur = repo.settings();
    const sw = cur ? (JSON.parse(cur.events_json) as Record<string, string | false>) : {};
    const now = this.iso();
    for (const [key, on] of Object.entries(input.events ?? {})) {
      if (!EVENT_KEYS.has(key)) throw new HttpError(400, "invalid_event", `"${key}" is not an alert you can switch.`);
      if (on && !this.o.provider.isConfigured()) throw new HttpError(409, "m91_not_connected", "M91 is not connected.");
      sw[key] = on === true ? (typeof sw[key] === "string" ? (sw[key] as string) : now) : false;
    }
    const baseUrl = publicBase ?? cur?.base_url ?? null;
    this.o.store.transaction(() => {
      repo.saveSettings({ eventsJson: JSON.stringify(sw), baseUrl, by: ctx.membershipId, now });
      this.o.audit.record(tdb, ctx, { action: "integration.alerts.save", entityType: "organization", entityId: ctx.organizationId, summary: "Changed which M91 alerts are switched on", after: { on: Object.entries(sw).filter(([, v]) => Boolean(v)).map(([k]) => k) } });
    });
    return this.view(tdb);
  }

  // ----- tests -----
  async testConnection(auth: AuthContext, requestId: string, caps: Capabilities): Promise<{ ok: boolean; status: number | null }> {
    if (!caps.has("integrations.manage")) throw new HttpError(403, "permission_denied", "Only an administrator can change the alert settings.");
    if (!this.o.provider.isConfigured()) throw new HttpError(409, "m91_not_connected", "M91 is not connected.");
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const wait = this.tests.retryAfterMs(ctx.organizationId);
    if (wait > 0) throw this.o.auth.tooMany(wait);
    this.tests.fail(ctx.organizationId);
    const r = await this.o.provider.testConnection(ALERT_LIMITS.timeoutMs);
    this.o.store.transaction(() => this.o.audit.record(tdb, ctx, { action: "integration.alerts.connection_test", entityType: "organization", entityId: ctx.organizationId, summary: `Tested the connection to M91 (${r.ok ? "answered" : "no good answer"}${r.status ? `, ${r.status}` : ""}); nothing was sent to anyone's phone` }));
    return r;
  }

  /** "Send test alert": a REAL alert with a clearly marked title, one attempt, never counted toward the daily limit or the same-condition rule. */
  async sendTest(auth: AuthContext, requestId: string, caps: Capabilities, publicBase: string | null): Promise<AlertHistoryRow> {
    if (!caps.has("integrations.manage")) throw new HttpError(403, "permission_denied", "Only an administrator can change the alert settings.");
    if (!this.o.provider.isConfigured()) throw new HttpError(409, "m91_not_connected", "M91 is not connected.");
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.alerts(tdb);
    const wait = this.tests.retryAfterMs(ctx.organizationId);
    if (wait > 0) throw this.o.auth.tooMany(wait);
    this.tests.fail(ctx.organizationId);
    const cur = repo.settings();
    if (publicBase && publicBase !== cur?.base_url) repo.saveSettings({ eventsJson: cur?.events_json ?? "{}", baseUrl: publicBase, by: ctx.membershipId, now: this.iso() });
    const id = newId();
    const now = this.iso();
    repo.insert({ id, alertEvent: "test", eventId: null, entityType: null, entityId: null, dedupeKey: `test:${id}`, title: "[TEST] Zentro test alert", description: "This is only a test of the Zentro alert connection. No action is needed.", linkPath: "/integrations", optionsJson: JSON.stringify(ALERT_OPTIONS), status: "queued", statusNote: null, nextAttemptAt: now, isTest: true, isDemo: false, now });
    const done = await this.attempt(tdb, repo.one(id)!, true);
    this.o.store.transaction(() => this.o.audit.record(tdb, ctx, { action: "integration.alerts.test", entityType: "alert", entityId: id, summary: `Sent a test alert to M91 (${done.status})` }));
    return this.row(done, repo.settings()?.base_url ?? null);
  }

  history(auth: AuthContext, requestId: string, limit = 50): AlertHistoryRow[] {
    const tdb = this.o.store.tenant(this.ctx(auth, requestId));
    const repo = this.o.store.alerts(tdb);
    const base = repo.settings()?.base_url ?? null;
    return repo.recent(Math.max(1, Math.min(200, limit))).map((a) => this.row(a, base));
  }
  private row(a: AlertRow, base: string | null): AlertHistoryRow {
    return {
      id: a.id, at: a.created_at, event: a.alert_event, eventLabel: a.alert_event === "test" ? "Test alert" : ALERT_EVENTS.find((e) => e.key === a.alert_event)?.label ?? a.alert_event,
      title: a.title, link: a.entity_id ? a.link_path : null, status: a.status, statusLabel: STATUS_LABEL[a.status] ?? a.status, note: a.status_note ?? (a.error ? a.error : null), attempts: a.attempts,
      decision: a.decision_label, decidedBy: a.decided_by, decidedAt: a.decided_at, snoozedUntil: a.snoozed_until, isTest: a.is_test === 1,
    };
  }

  /** The alerts that were sent for one record, shown on that record's page to anyone who may see the record. */
  forRecord(auth: AuthContext, requestId: string, caps: Capabilities, type: string, id: string): RecordAlert[] {
    this.o.canSee(auth, requestId, caps, type, id);
    const tdb = this.o.store.tenant(this.ctx(auth, requestId));
    return this.o.store.alerts(tdb).forEntity(type, id, 5).map((a) => ({ id: a.id, at: a.created_at, title: a.title, status: a.status, decision: a.decision_label, decidedBy: a.decided_by, decidedAt: a.decided_at, snoozedUntil: a.snoozed_until }));
  }

  // ----- turning events into alerts, and sending -----
  private contentFor(repo: ReturnType<AuthStore["alerts"]>, e: EventRow): { event: string; dedupeKey: string; title: string; description: string; path: string } | null {
    let p: Record<string, unknown> = {};
    try { p = JSON.parse(e.payload_json) as Record<string, unknown>; } catch { return null; }
    if (e.event_type === "kpi.threshold") {
      const name = clean(repo.kpiName(e.entity_id) ?? "a KPI", 80);
      const value = typeof p.value === "number" ? String(p.value) : "no value";
      return { event: "kpi_critical", dedupeKey: `kpi_critical:${e.entity_id}:${clean(p.subject, 60)}`, title: `Critical KPI: ${name}`, description: clean(`${name} is critical for the period starting ${clean(p.period, 12)}: value ${value}.`, 300), path: `/kpis?kpi=${e.entity_id}` };
    }
    if (e.event_type === "objective.at_risk") {
      const title = clean(p.title, 100);
      return { event: "objective_at_risk", dedupeKey: `objective_at_risk:${e.entity_id}`, title: `Objective at risk: ${title}`, description: clean(`Rated ${clean(p.health, 20)}. ${clean(p.reason, 200)}`, 300), path: `/okrs?objective=${e.entity_id}` };
    }
    if (e.event_type === "task.overdue") {
      const title = clean(p.title, 100);
      return { event: "task_overdue", dedupeKey: `task_overdue:${e.entity_id}`, title: `Task overdue: ${title}`, description: clean(`This task was due on ${clean(p.dueAt, 12)} and is still open.`, 300), path: `/my-work/tasks?task=${e.entity_id}` };
    }
    return null;
  }

  /** For one organization: look at new events of the switched-on kinds and decide (alert, or note why not), send what is due, ask for decisions that can be read. */
  async dispatchFor(tdb: TenantDb, orgId: string): Promise<{ queued: number; skipped: number; sent: number; failed: number }> {
    const out = { queued: 0, skipped: 0, sent: 0, failed: 0 };
    if (!this.o.provider.isConfigured()) return out;
    const repo = this.o.store.alerts(tdb);
    const s = repo.settings();
    if (!s) return out;
    const sw = JSON.parse(s.events_json) as Record<string, string | false>;
    const wanted = Object.entries(sw).filter(([k, v]) => typeof v === "string" && EVENT_KEYS.has(k)).map(([event, since]) => ({ event, since: since as string }));
    const nowMs = this.now();
    const now = this.iso(nowMs);
    for (const e of repo.candidates(wanted, ALERT_LIMITS.perTick * 3)) {
      const c = this.contentFor(repo, e);
      if (!c) continue;
      const base = { id: newId(), alertEvent: c.event, eventId: e.id, entityType: e.entity_type, entityId: e.entity_id, dedupeKey: c.dedupeKey, title: c.title, description: c.description, linkPath: c.path, optionsJson: JSON.stringify(ALERT_OPTIONS), isTest: false, now };
      const skip = (status: string, note: string, demo = false): void => { repo.insert({ ...base, status, statusNote: note, nextAttemptAt: null, isDemo: demo }); out.skipped += 1; };
      if (repo.isDemoEntity(e.entity_type, e.entity_id)) { skip("demo", "Demo data never sends alerts.", true); continue; }
      const last = repo.lastRaised(c.dedupeKey);
      if (last && (Date.parse(last.created_at) > nowMs - ALERT_LIMITS.dedupeHours * HOUR || (last.snoozed_until && Date.parse(last.snoozed_until) > nowMs))) {
        skip("suppressed", last.snoozed_until && Date.parse(last.snoozed_until) > nowMs ? `Snoozed until ${last.snoozed_until.slice(0, 16).replace("T", " ")} UTC.` : "Already alerted for this in the last 24 hours."); continue;
      }
      if (repo.raisedSince(startOfUtcDay(now)) >= ALERT_LIMITS.dailyMax) { skip("capped", `The daily limit of ${ALERT_LIMITS.dailyMax} alerts was reached.`); continue; }
      if (repo.insert({ ...base, status: "queued", statusNote: null, nextAttemptAt: now, isDemo: false })) out.queued += 1;
    }
    for (const a of repo.due(now, ALERT_LIMITS.perTick)) {
      const r = await this.attempt(tdb, a, false);
      if (r.status === "sent") out.sent += 1; else if (r.status === "failed" || r.status === "retrying") out.failed += 1;
    }
    for (const a of repo.awaitingAnswer(ALERT_LIMITS.perTick)) {
      let st: Awaited<ReturnType<AlertProvider["readStatus"]>>;
      try { st = await this.o.provider.readStatus(a.external_id!, ALERT_LIMITS.timeoutMs); } catch { continue; }
      if (st === "unsupported") break;
      if (st?.decision) this.applyDecision(tdb, orgId, a, st.decision, st.decidedBy, `status:${a.id}`);
    }
    repo.prune(new Date(nowMs - 90 * 24 * HOUR).toISOString());
    return out;
  }

  /** One attempt to send. A failure to SEND (network, timeout, 408, 429, 5xx) is retried with a growing wait; any other answer is final. The token is made here and kept only as a hash. */
  private async attempt(tdb: TenantDb, a: AlertRow, final: boolean): Promise<AlertRow> {
    const repo = this.o.store.alerts(tdb);
    const base = this.base(repo.settings()?.base_url ?? null);
    const token = crypto.randomBytes(32).toString("base64url");
    repo.setToken(a.id, hashToken(token));
    const callbackUrl = base ? `${base}/api/alerts/callback/${a.id}?token=${token}` : null;
    const now = this.iso();
    try {
      const r = await this.o.provider.send({
        title: a.title, description: a.description, link: `${base ?? ""}${a.link_path}`, options: JSON.parse(a.options_json) as AlertOption[], callbackUrl, reference: a.id, timeoutMs: ALERT_LIMITS.timeoutMs,
      });
      repo.recordAttempt(a.id, { status: "sent", attempts: a.attempts + 1, nextAttemptAt: null, responseCode: r.status, error: null, externalId: r.externalId, now, sent: true });
    } catch (e) {
      const err = e instanceof AlertProviderError ? e : new AlertProviderError("network", true);
      const attempts = a.attempts + 1;
      const again = err.retryable && !final && attempts < ALERT_LIMITS.maxAttempts;
      const next = again ? this.iso(this.now() + ALERT_LIMITS.backoffMinutes[Math.min(attempts - 1, ALERT_LIMITS.backoffMinutes.length - 1)]! * 60_000) : null;
      repo.setToken(a.id, ""); // nothing was delivered: this token is worthless
      repo.recordAttempt(a.id, { status: again ? "retrying" : "failed", attempts, nextAttemptAt: next, responseCode: err.status, error: err.code, externalId: null, now, sent: false });
    }
    return repo.one(a.id)!;
  }

  // ----- decisions -----
  private applyDecision(tdb: TenantDb, orgId: string, a: AlertRow, raw: string, by: string | null, requestId: string): { label: string } {
    const norm = clean(raw, 40).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const opts = JSON.parse(a.options_json) as AlertOption[];
    const opt = opts.find((o) => o.key === norm || o.label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") === norm) ?? (norm.startsWith("snooze") ? opts.find((o) => o.key === "snooze") : undefined);
    if (!opt) throw new HttpError(400, "invalid_decision", `The decision must be one of: ${opts.map((o) => o.label).join(", ")}.`);
    const repo = this.o.store.alerts(tdb);
    const nowMs = this.now();
    const snoozed = opt.key === "snooze" ? this.iso(nowMs + ALERT_LIMITS.snoozeHours * HOUR) : null;
    const who = by ? clean(by, 80) || null : null;
    const ctx: TenantCtx = { userId: "", membershipId: "", organizationId: orgId, sessionId: "alert-callback", requestId };
    let ok = false;
    this.o.store.transaction(() => {
      ok = repo.decide(a.id, { decision: opt.key, label: opt.label, decidedBy: who, snoozedUntil: snoozed, now: this.iso(nowMs) });
      if (ok) this.o.audit.record(tdb, ctx, { action: "alert.decision", entityType: a.entity_type ?? "alert", entityId: a.entity_id ?? a.id, summary: `The M91 alert "${a.title}" was answered: ${opt.label}${who ? ` (by ${who})` : ""}${snoozed ? `; paused until ${snoozed.slice(0, 16).replace("T", " ")} UTC` : ""}`, after: { alertId: a.id, decision: opt.key, answeredBy: who, snoozedUntil: snoozed }, system: true });
    });
    if (!ok) throw new HttpError(409, "already_answered", "This alert was already answered.");
    return { label: opt.label };
  }

  /** The public callback. Authenticated ONLY by the alert's one-time token; the organization comes from the alert's own row. */
  callback(alertId: string, token: string | undefined, ip: string, requestId: string, body: { decision?: unknown; responder?: unknown }): { decision: string } {
    const wait = this.badByIp.retryAfterMs(ip);
    if (wait > 0) throw this.o.auth.tooMany(wait);
    const row = /^[0-9a-f-]{36}$/i.test(alertId) ? this.o.lookup(alertId) : undefined;
    const ok = same(hashToken(token ?? ""), row && row.token_hash ? row.token_hash : DECOY) && row !== undefined && row.token_hash !== "" && token !== undefined && token !== "";
    if (!ok || !row) { this.badByIp.fail(ip); throw new HttpError(401, "unauthenticated", "The token is missing, wrong, or has already been used."); }
    const limited = this.callbacksByAlert.retryAfterMs(row.id);
    if (limited > 0) throw this.o.auth.tooMany(limited);
    this.callbacksByAlert.fail(row.id);
    if (typeof body.decision !== "string" || body.decision.trim() === "" || body.decision.length > 40) throw new HttpError(400, "validation_failed", "Send {\"decision\": \"Acknowledge\"} (or Needs help, Snooze 24h).");
    if (body.responder !== undefined && (typeof body.responder !== "string" || body.responder.length > 80)) throw new HttpError(400, "validation_failed", "The responder name is at most 80 characters.");
    const tdb = this.o.store.tenant({ userId: "", membershipId: "", organizationId: row.organization_id, sessionId: "alert-callback", requestId });
    const a = this.o.store.alerts(tdb).one(row.id);
    if (!a) throw new HttpError(401, "unauthenticated", "The token is missing, wrong, or has already been used.");
    const r = this.applyDecision(tdb, row.organization_id, a, body.decision, typeof body.responder === "string" ? body.responder : null, requestId);
    return { decision: r.label };
  }
}
