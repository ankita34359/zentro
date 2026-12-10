import type { TenantCtx, TenantDb } from "../../../db/tenant.js";
import { decryptField, deriveKey, encryptField } from "../../../lib/crypto.js";
import { HttpError } from "../../../lib/errors.js";
import { newId } from "../../../lib/ids.js";
import { RateLimiter } from "../../../lib/rateLimit.js";
import type { AuditService } from "../../audit/service.js";
import type { AuthStore } from "../../auth/repositories/store.js";
import type { AuthContext, AuthService } from "../../auth/service.js";
import type { Capabilities } from "../../permissions/service.js";
import type { AppRunRow, ConnectedAppRow } from "../repositories/connectedApps.js";
import { BACKOFF_MINUTES, WEBHOOK_EVENTS } from "../webhooks.js";
import { AppsError, type AppsClient, type AppConnection } from "./client.js";
import { APPS, APP_LIMITS, MAX_RECIPIENTS, SHEET_COLUMNS, type AppDef, type AppKey } from "./definitions.js";
import { cleanText, eventFacts, mailBody, mailSubject, sheetValues, testFacts, type EventFacts } from "./facts.js";

const EVENT_TYPES = new Set(WEBHOOK_EVENTS.map((e) => e.type));
const denied = () => new HttpError(403, "permission_denied", "Only an administrator can change the connected apps.");
const EMAIL = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']{2,}$/;

export interface SheetsTarget { spreadsheetId: string; spreadsheetName: string; tabId: string; tabName: string; columns: Record<string, string> }
export interface GmailTarget { recipients: string[]; subjectPrefix: string }

export interface AppView {
  app: AppKey; name: string; connected: boolean;
  /** connected, expired (reconnect) or not_connected. */
  status: "connected" | "expired" | "not_connected";
  accountLabel: string | null; enabled: boolean; targetReady: boolean;
  /** What the administrator chose, in words (names and counts only: never an id and never an address). */
  target: { spreadsheetName?: string; tabName?: string; recipientCount?: number; recipients?: string[]; subjectPrefix?: string } | null;
  events: { type: string; description: string; enabled: boolean }[];
}
export interface AppsOverview { viaSocketConfigured: boolean; columns: readonly string[]; apps: AppView[]; limits: { sheetsPerHour: number; emailsPerDay: number; maxAttempts: number; retryMinutes: readonly number[]; maxRecipients: number } }
export interface RunView { id: string; at: string; app: AppKey; eventType: string; status: string; attempts: number; error: string | null; detail: string | null; isTest: boolean; nextAttemptAt: string | null }

export interface ConnectStart { embedToken: string; serviceId: string; actionId: string; authId?: string }

/** Pre-run failures (nothing reached the app) may be repeated; a failure after the call went out may not (it could have written). */
type Outcome =
  | { kind: "ok" }
  | { kind: "retry"; error: string; detail: string | null }
  | { kind: "failed"; error: string; detail: string | null; expired?: boolean; forgetScript?: boolean }
  | { kind: "unconfirmed"; error: string; detail: string | null };

/** viaSocket's message, shortened, with anything that looks like an id or a key removed and every known secret cut out. */
export function safeDetail(message: string, secrets: string[]): string | null {
  let t = message;
  for (const s of secrets) if (s) t = t.split(s).join("…");
  t = t.replace(/[A-Za-z0-9_\-+/=.]{20,}/g, "…");
  t = cleanText(t, 200);
  return t === "" ? null : t;
}

export function classify(e: unknown): { kind: "retry" | "failed" | "unconfirmed"; error: string; expired?: boolean; resume?: boolean } {
  const err = e instanceof AppsError ? e : new AppsError("unknown", null);
  const m = err.message.toLowerCase();
  if (m.includes("auth data not found") || m.includes("invalid authentication selected")) return { kind: "failed", error: "connection_lost", expired: true };
  if (m.includes("currently paused")) return { kind: "retry", error: "flow_paused", resume: true };
  const s = err.status;
  if (s === 402) return { kind: "failed", error: "plan_credits" };
  if (s === 429) return { kind: "retry", error: "rate_limited" };
  if (s === 401 || s === 403) return { kind: "failed", error: "refused" };
  if (s !== null && s >= 200 && s < 500) return { kind: "failed", error: "rejected" };
  return { kind: "unconfirmed", error: s === null ? "no_answer" : `http_${s}` };
}

/** Google Sheets rows and Gmail emails, run directly through viaSocket (no flows). The organization is the viaSocket user: an administrator connects once. */
export class ConnectedAppsService {
  private readonly key: Buffer;
  private readonly tokens = new RateLimiter({ max: 60, windowMs: 10 * 60_000, blockMs: 5 * 60_000, maxBlockMs: 30 * 60_000 });
  private readonly tests = new RateLimiter({ max: 10, windowMs: 10 * 60_000, blockMs: 5 * 60_000, maxBlockMs: 30 * 60_000 });
  private readonly synced = new Map<string, number>();
  constructor(private readonly o: { store: AuthStore; auth: AuthService; audit: AuditService; encryptionKey: string; client: AppsClient; clock?: () => number }) {
    this.key = deriveKey(o.encryptionKey);
  }
  private now = (): number => (this.o.clock ?? Date.now)();
  private iso = (): string => new Date(this.now()).toISOString();
  private ctx(auth: AuthContext, requestId: string): TenantCtx { return this.o.auth.tenantCtx(auth, requestId); }
  private need(caps: Capabilities): void { if (!caps.has("integrations.manage")) throw denied(); }
  private def(app: string): AppDef {
    const d = (APPS as Record<string, AppDef | undefined>)[app];
    if (!d) throw new HttpError(404, "not_found", "That app is not available.");
    return d;
  }
  private dec(v: string): string { return decryptField(this.key, v); }
  private enc(v: string): string { return encryptField(this.key, v); }
  private requireConfigured(): void {
    if (!this.o.client.configured) throw new HttpError(409, "not_configured", "viaSocket is not set up on this server yet. The server owner has to add the three viaSocket settings first.");
  }
  private secretsOf(row: ConnectedAppRow | undefined): string[] {
    if (!row) return [];
    const out: string[] = [];
    try { out.push(this.dec(row.auth_id_enc)); } catch { /* unreadable */ }
    try { if (row.script_id_enc) out.push(this.dec(row.script_id_enc)); } catch { /* unreadable */ }
    return out;
  }

  // ----- reading -----
  private targetOf(row: ConnectedAppRow): SheetsTarget | GmailTarget | null {
    try { const t = JSON.parse(row.target_json) as Record<string, unknown>; return Object.keys(t).length ? (t as unknown as SheetsTarget | GmailTarget) : null; } catch { return null; }
  }
  private ready(app: AppKey, row: ConnectedAppRow): boolean {
    const t = this.targetOf(row);
    if (!t) return false;
    if (app === "sheets") { const s = t as SheetsTarget; return Boolean(s.spreadsheetId && s.tabId && s.columns && SHEET_COLUMNS.every((c) => s.columns[c])); }
    return ((t as GmailTarget).recipients ?? []).length > 0;
  }
  private appView(tdb: TenantDb, d: AppDef, row: ConnectedAppRow | undefined): AppView {
    const rules = new Set(this.o.store.connectedApps(tdb).rules(d.key).map((r) => r.event_type));
    const events = WEBHOOK_EVENTS.map((e) => ({ ...e, enabled: rules.has(e.type) }));
    if (!row) return { app: d.key, name: d.name, connected: false, status: "not_connected", accountLabel: null, enabled: false, targetReady: false, target: null, events };
    const t = this.targetOf(row);
    let target: AppView["target"] = null;
    if (t && d.key === "sheets") { const s = t as SheetsTarget; target = { spreadsheetName: s.spreadsheetName, tabName: s.tabName }; }
    if (t && d.key === "gmail") { const g = t as GmailTarget; target = { recipientCount: g.recipients.length, recipients: g.recipients, subjectPrefix: g.subjectPrefix }; }
    return { app: d.key, name: d.name, connected: true, status: row.status === "expired" ? "expired" : "connected", accountLabel: row.account_label, enabled: row.enabled === 1, targetReady: this.ready(d.key, row), target, events };
  }

  /** The settings page. Also asks viaSocket (at most every 30 seconds) whether a connection expired or was removed there. Never any id, token or secret. */
  async overview(auth: AuthContext, requestId: string): Promise<AppsOverview> {
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    await this.syncExpiry(tdb, ctx.organizationId);
    const repo = this.o.store.connectedApps(tdb);
    const rows = new Map(repo.apps().map((r) => [r.app, r]));
    return {
      viaSocketConfigured: this.o.client.configured,
      columns: SHEET_COLUMNS,
      apps: (Object.values(APPS)).map((d) => this.appView(tdb, d, rows.get(d.key))),
      limits: { sheetsPerHour: APP_LIMITS.sheetsPerHour, emailsPerDay: APP_LIMITS.emailsPerDay, maxAttempts: APP_LIMITS.maxAttempts, retryMinutes: BACKOFF_MINUTES, maxRecipients: MAX_RECIPIENTS },
    };
  }

  private async syncExpiry(tdb: TenantDb, orgId: string): Promise<void> {
    if (!this.o.client.configured) return;
    const repo = this.o.store.connectedApps(tdb);
    const rows = repo.apps();
    if (rows.length === 0) return;
    const last = this.synced.get(orgId) ?? 0;
    if (this.now() - last < 30_000) return;
    this.synced.set(orgId, this.now());
    let conns: AppConnection[];
    try { conns = await this.o.client.connections(orgId); } catch { return; } // viaSocket unreachable: keep what we know
    for (const row of rows) {
      let authId = "";
      try { authId = this.dec(row.auth_id_enc); } catch { continue; }
      const c = conns.find((x) => x.authId === authId);
      const status = !c || c.expired ? "expired" : "connected";
      if (status !== row.status) repo.setStatus(row.app, status, undefined, this.iso());
      else if (c && c.label && c.label !== row.account_label) repo.setStatus(row.app, status, c.label, this.iso());
    }
  }

  // ----- connect / disconnect -----
  /** The token for the browser's Connect popup. Made on the server for the signed-in administrator; never stored or logged. */
  async connectStart(auth: AuthContext, requestId: string, caps: Capabilities, app: string): Promise<ConnectStart> {
    this.need(caps);
    const d = this.def(app);
    this.requireConfigured();
    const ctx = this.ctx(auth, requestId);
    const wait = this.tokens.retryAfterMs(ctx.organizationId);
    if (wait > 0) throw this.o.auth.tooMany(wait);
    this.tokens.fail(ctx.organizationId);
    const tdb = this.o.store.tenant(ctx);
    const row = this.o.store.connectedApps(tdb).appRow(d.key);
    if (row && row.status !== "expired") throw new HttpError(409, "already_connected", `${d.name} is already connected. Disconnect it first to use another account.`);
    let embedToken: string; let serviceId: string;
    try { [embedToken, serviceId] = await Promise.all([this.o.client.embedToken(ctx.organizationId), this.o.client.serviceId(d.slug)]); } catch (e) { throw this.unavailable(e); }
    return { embedToken, serviceId, actionId: d.actionId, ...(row ? { authId: this.dec(row.auth_id_enc) } : {}) };
  }

  private unavailable(e: unknown): HttpError {
    const status = e instanceof AppsError ? e.status : null;
    return new HttpError(502, "viasocket_unavailable", status === 401 || status === 403 ? "viaSocket refused the server's settings. The server owner should check them." : "viaSocket could not be reached. Try again in a minute.");
  }

  /** After the popup: viaSocket hands the browser a connection id. It is saved only if it is really one of this organization's connections to this app. */
  async saveConnection(auth: AuthContext, requestId: string, caps: Capabilities, app: string, authId: string): Promise<AppView> {
    this.need(caps);
    const d = this.def(app);
    this.requireConfigured();
    const ctx = this.ctx(auth, requestId);
    let conns: AppConnection[]; let serviceId: string;
    try { [conns, serviceId] = await Promise.all([this.o.client.connections(ctx.organizationId), this.o.client.serviceId(d.slug)]); } catch (e) { throw this.unavailable(e); }
    const c = conns.find((x) => x.authId === authId && x.serviceId === serviceId);
    if (!c) throw new HttpError(400, "connection_not_found", `viaSocket does not show that ${d.name} connection for your organization. Click Connect again.`);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.connectedApps(tdb);
    const cur = repo.appRow(d.key);
    const now = this.iso();
    if (cur && this.dec(cur.auth_id_enc) !== authId) throw new HttpError(409, "already_connected", `${d.name} is already connected to another account. Disconnect it first.`);
    this.o.store.transaction(() => {
      if (cur) repo.setStatus(d.key, c.expired ? "expired" : "connected", c.label, now);
      else repo.insertApp({ app: d.key, authIdEnc: this.enc(authId), accountLabel: c.label, by: ctx.membershipId, now });
      this.o.audit.record(tdb, ctx, { action: "integration.app.connect", entityType: "organization", entityId: ctx.organizationId, summary: `${cur ? "Reconnected" : "Connected"} ${d.name}`, after: { app: d.key, expired: c.expired } });
    });
    this.synced.delete(ctx.organizationId);
    return this.appView(tdb, d, repo.appRow(d.key));
  }

  async disconnect(auth: AuthContext, requestId: string, caps: Capabilities, app: string): Promise<{ disconnected: true }> {
    this.need(caps);
    const d = this.def(app);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.connectedApps(tdb);
    const row = repo.appRow(d.key);
    if (!row) throw new HttpError(404, "not_found", `${d.name} is not connected.`);
    if (this.o.client.configured) {
      // viaSocket's order: switch off every flow that uses the connection first, then remove the connection
      const gone = (e: unknown) => e instanceof AppsError && (e.status === 404 || /not found|does not exist/i.test(e.message));
      try {
        if (row.script_id_enc) { try { await this.o.client.removeFlow(ctx.organizationId, this.dec(row.script_id_enc)); } catch (e) { if (!gone(e)) throw e; } }
        try { await this.o.client.revoke(ctx.organizationId, this.dec(row.auth_id_enc)); } catch (e) { if (!gone(e)) throw e; }
      } catch { throw new HttpError(502, "viasocket_unavailable", `viaSocket did not confirm removing the connection, so nothing was changed. Try again in a minute.`); }
    }
    this.o.store.transaction(() => {
      repo.deleteApp(d.key);
      this.o.audit.record(tdb, ctx, { action: "integration.app.disconnect", entityType: "organization", entityId: ctx.organizationId, summary: `Disconnected ${d.name}`, before: { app: d.key } });
    });
    this.synced.delete(ctx.organizationId);
    return { disconnected: true };
  }

  // ----- choosing the target -----
  /** The dropdowns viaSocket offers (spreadsheets, tabs). The administrator picks; nothing is chosen for them. */
  async options(auth: AuthContext, requestId: string, caps: Capabilities, app: string, q: { field: string; spreadsheetId?: string | undefined; search?: string | undefined; paginate?: string | undefined }): Promise<{ options: { label: string; value: string }[]; hasMore: boolean; paginate: string | null; message?: string }> {
    this.need(caps);
    const d = this.def(app);
    if (d.key !== "sheets") throw new HttpError(400, "no_options", "This app has nothing to choose from a list.");
    const row = this.connectedRow(auth, requestId, d);
    let existing: Record<string, unknown>; let fieldKey: string;
    if (q.field === "spreadsheet") { fieldKey = "spreadsheet_Id"; existing = {}; }
    else if (q.field === "tab") {
      if (!q.spreadsheetId) throw new HttpError(400, "spreadsheet_required", "Choose a spreadsheet first.");
      fieldKey = "grid_Id"; existing = { spreadsheet_Id: q.spreadsheetId };
    } else throw new HttpError(400, "invalid_field", "Unknown list.");
    let paginate: unknown;
    if (q.paginate) { try { paginate = JSON.parse(q.paginate); } catch { throw new HttpError(400, "invalid_page", "Invalid page marker."); } }
    try {
      const r = await this.o.client.options(this.ctx(auth, requestId).organizationId, d.slug, d.actionKey, { version: d.version, fieldKey, authId: this.dec(row.auth_id_enc), existingFields: existing, ...(q.search ? { search: q.search.slice(0, 100) } : {}), ...(paginate !== undefined ? { paginate } : {}) });
      return { options: r.options.slice(0, 200), hasMore: r.hasMore, paginate: r.paginate === null || r.paginate === undefined ? null : JSON.stringify(r.paginate), ...(r.message ? { message: cleanText(r.message, 200) } : {}) };
    } catch (e) { throw this.fromCall(e, d); }
  }

  private connectedRow(auth: AuthContext, requestId: string, d: AppDef): ConnectedAppRow {
    this.requireConfigured();
    const row = this.o.store.connectedApps(this.o.store.tenant(this.ctx(auth, requestId))).appRow(d.key);
    if (!row) throw new HttpError(409, "not_connected", `Connect ${d.name} first.`);
    if (row.status === "expired") throw new HttpError(409, "expired", `The ${d.name} connection expired. Click Reconnect.`);
    return row;
  }
  private fromCall(e: unknown, d: AppDef): HttpError {
    if (e instanceof HttpError) return e;
    const c = classify(e);
    if (c.error === "connection_lost") return new HttpError(409, "expired", `The ${d.name} connection is no longer valid. Click Reconnect.`);
    return new HttpError(502, "viasocket_unavailable", c.error === "rejected" ? `viaSocket refused the request (${safeDetail(e instanceof Error ? e.message : "", []) ?? "no reason given"}).` : "viaSocket could not be reached. Try again in a minute.");
  }

  async saveTarget(auth: AuthContext, requestId: string, caps: Capabilities, app: string, input: { spreadsheetId?: string; spreadsheetName?: string; tabId?: string; recipients?: string[]; subjectPrefix?: string }): Promise<AppView> {
    this.need(caps);
    const d = this.def(app);
    const row = this.connectedRow(auth, requestId, d);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.connectedApps(tdb);
    let target: SheetsTarget | GmailTarget; let summary: string; let after: Record<string, unknown>;
    if (d.key === "sheets") {
      if (!input.spreadsheetId || !input.tabId) throw new HttpError(400, "target_required", "Choose a spreadsheet and a sheet.");
      const authId = this.dec(row.auth_id_enc);
      let tabName = ""; const columns: Record<string, string> = {};
      try {
        const tabs = await this.o.client.options(ctx.organizationId, d.slug, d.actionKey, { version: d.version, fieldKey: "grid_Id", authId, existingFields: { spreadsheet_Id: input.spreadsheetId } });
        const tab = tabs.options.find((t) => t.value === input.tabId);
        if (!tab) throw new HttpError(400, "invalid_target", "That sheet is not in the chosen spreadsheet.");
        tabName = tab.label;
        const cols = await this.o.client.options(ctx.organizationId, d.slug, d.actionKey, { version: d.version, fieldKey: "column_selected", authId, existingFields: { spreadsheet_Id: input.spreadsheetId, grid_Id: input.tabId, column_key: true } });
        const norm = (s: string) => s.trim().toLowerCase();
        const missing: string[] = [];
        for (const name of SHEET_COLUMNS) {
          const hit = cols.options.find((o) => norm(o.label) === norm(name) || norm(o.value) === norm(name));
          if (hit) columns[name] = hit.value; else missing.push(name);
        }
        if (missing.length) throw new HttpError(400, "headings_missing", `Row 1 of that sheet must contain these headings: ${SHEET_COLUMNS.join(", ")}. Missing: ${missing.join(", ")}.`);
      } catch (e) { throw this.fromCall(e, d); }
      const spreadsheetName = cleanText(input.spreadsheetName ?? "", 120) || "Spreadsheet";
      target = { spreadsheetId: input.spreadsheetId, spreadsheetName, tabId: input.tabId, tabName: cleanText(tabName, 80), columns };
      summary = `Chose the Google Sheet "${spreadsheetName}", sheet "${tabName}"`;
      after = { spreadsheetName, tabName };
    } else {
      const list = [...new Set((input.recipients ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean))];
      if (list.length === 0) throw new HttpError(400, "recipients_required", "Add at least one email address.");
      if (list.length > MAX_RECIPIENTS) throw new HttpError(400, "too_many_recipients", `At most ${MAX_RECIPIENTS} addresses.`);
      const bad = list.find((r) => !EMAIL.test(r) || r.length > 120);
      if (bad) throw new HttpError(400, "invalid_email", "One of the email addresses is not valid.");
      const prefix = cleanText(input.subjectPrefix ?? "", 40);
      target = { recipients: list, subjectPrefix: prefix };
      summary = `Chose ${list.length} email recipient${list.length === 1 ? "" : "s"}`;
      after = { recipientCount: list.length };
    }
    this.o.store.transaction(() => {
      repo.setTarget(d.key, JSON.stringify(target), this.iso());
      this.o.audit.record(tdb, ctx, { action: "integration.app.target", entityType: "organization", entityId: ctx.organizationId, summary, after: { app: d.key, ...after } });
    });
    return this.appView(tdb, d, repo.appRow(d.key));
  }

  /** The on/off switch and the per-event switches. A switch holds the moment it was turned on; turning the app on again restarts them all. */
  saveRules(auth: AuthContext, requestId: string, caps: Capabilities, app: string, input: { enabled?: boolean; events?: Record<string, boolean> }): AppView {
    this.need(caps);
    const d = this.def(app);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.connectedApps(tdb);
    const row = repo.appRow(d.key);
    if (!row) throw new HttpError(409, "not_connected", `Connect ${d.name} first.`);
    for (const type of Object.keys(input.events ?? {})) if (!EVENT_TYPES.has(type)) throw new HttpError(400, "invalid_event", `"${type}" is not an event you can switch.`);
    const enabled = input.enabled ?? row.enabled === 1;
    if (enabled && !this.ready(d.key, row)) throw new HttpError(409, "target_required", d.key === "sheets" ? "Choose the spreadsheet and sheet first." : "Add the email addresses first.");
    if (enabled && row.status === "expired") throw new HttpError(409, "expired", "Reconnect first.");
    const now = this.iso();
    this.o.store.transaction(() => {
      if (enabled && row.enabled !== 1) repo.touchRules(d.key, now);
      repo.setEnabled(d.key, enabled, now);
      for (const [type, on] of Object.entries(input.events ?? {})) { if (on) repo.addRule(d.key, type, now); else repo.removeRule(d.key, type); }
      this.o.audit.record(tdb, ctx, {
        action: "integration.app.rules", entityType: "organization", entityId: ctx.organizationId,
        summary: `Changed what ${d.name} receives (${enabled ? "on" : "off"}${input.events ? ", event switches changed" : ""})`,
        before: { app: d.key, enabled: row.enabled === 1 }, after: { app: d.key, enabled, events: repo.rules(d.key).map((r) => r.event_type) },
      });
    });
    return this.appView(tdb, d, repo.appRow(d.key));
  }

  // ----- running -----
  private payload(eventType: string, entityType: string, entityId: string, facts: EventFacts): string {
    return JSON.stringify({ eventType, entityType, entityId, facts });
  }

  private build(d: AppDef, target: SheetsTarget | GmailTarget, facts: EventFacts): Record<string, unknown> {
    if (d.key === "sheets") {
      const t = target as SheetsTarget;
      const values = sheetValues(facts);
      const names = SHEET_COLUMNS.map((c) => t.columns[c]!);
      return { spreadsheet_Id: t.spreadsheetId, grid_Id: t.tabId, column_key: true, column_selected: names, column_name: Object.fromEntries(SHEET_COLUMNS.map((c) => [t.columns[c]!, values[c]!])) };
    }
    const t = target as GmailTarget;
    return { to: t.recipients.join(", "), subject: mailSubject(t.subjectPrefix, facts), messageBody: mailBody(facts) };
  }

  /** One call. Records what happened on the run row. Only a failure that happened BEFORE the call went out may be repeated. */
  private async attempt(tdb: TenantDb, orgId: string, run: AppRunRow, final: boolean): Promise<AppRunRow> {
    const repo = this.o.store.connectedApps(tdb);
    const d = (APPS as Record<string, AppDef | undefined>)[run.app];
    const row = repo.appRow(run.app);
    const secrets = this.secretsOf(row);
    const attempts = run.attempts + 1;
    const now = this.iso();
    const settle = (o: Outcome): AppRunRow => {
      if (o.kind === "ok") repo.recordRun(run.id, { status: "succeeded", attempts, nextAttemptAt: null, error: null, errorDetail: null, now });
      else if (o.kind === "retry" && !final && attempts < APP_LIMITS.maxAttempts) {
        const next = new Date(this.now() + BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]! * 60_000).toISOString();
        repo.recordRun(run.id, { status: "retrying", attempts, nextAttemptAt: next, error: o.error, errorDetail: o.detail, now });
      } else repo.recordRun(run.id, { status: o.kind === "unconfirmed" ? "unconfirmed" : "failed", attempts, nextAttemptAt: null, error: o.error, errorDetail: o.detail, now });
      return repo.run(run.id)!;
    };
    if (!d || !row) return settle({ kind: "failed", error: "not_connected", detail: null });
    if (row.status === "expired") return settle({ kind: "failed", error: "connection_lost", detail: null });
    const target = this.targetOf(row);
    if (!target || !this.ready(d.key, row)) return settle({ kind: "failed", error: "target_missing", detail: null });
    let facts: EventFacts;
    try { facts = (JSON.parse(run.payload_json) as { facts: EventFacts }).facts; } catch { return settle({ kind: "failed", error: "bad_payload", detail: null }); }
    let authId: string;
    try { authId = this.dec(row.auth_id_enc); } catch { return settle({ kind: "failed", error: "not_connected", detail: null }); }
    let scriptId: string | null = null;
    try { scriptId = row.script_id_enc ? this.dec(row.script_id_enc) : null; } catch { scriptId = null; }
    const fail = (e: unknown, preRun: boolean): AppRunRow => {
      const c = classify(e);
      const detail = safeDetail(e instanceof Error ? e.message : "", secrets);
      if (c.expired) repo.setStatus(d.key, "expired", undefined, now);
      // before the call went out nothing can have been written: those failures may be repeated, an unknown outcome may not
      const kind = c.kind === "unconfirmed" && preRun ? "retry" : c.kind;
      return settle({ kind, error: c.error, detail, ...(c.expired ? { expired: true } : {}) } as Outcome);
    };
    try {
      if (!scriptId) {
        scriptId = await this.o.client.scriptFor(orgId, d.slug, authId);
        repo.setScript(d.key, this.enc(scriptId), now);
      }
    } catch (e) { return fail(e, true); }
    try {
      const reply = await this.o.client.run(scriptId, d.actionKey, d.version, this.build(d, target, facts));
      const r = reply as Record<string, unknown> | null;
      const good = d.key === "sheets" ? Boolean(r && typeof r === "object" && (r.success === true || r.data)) : Boolean(r && typeof r === "object" && typeof r.id === "string");
      if (good) return settle({ kind: "ok" });
      // "Flow Queued" with nothing run: the saved run id no longer exists. Forget it, so the next try finds or makes a fresh one.
      repo.setScript(d.key, null, now);
      return settle({ kind: "failed", error: "unexpected_reply", detail: null });
    } catch (e) {
      const c = classify(e);
      if (c.resume) { try { await this.o.client.resume(orgId, scriptId); } catch { /* the next try reports it */ } }
      return fail(e, false);
    }
  }

  /** "Send test": one real call now, no retries, recorded in the log (labelled TEST in the sheet or the mail). */
  async test(auth: AuthContext, requestId: string, caps: Capabilities, app: string): Promise<RunView> {
    this.need(caps);
    const d = this.def(app);
    const row = this.connectedRow(auth, requestId, d);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.connectedApps(tdb);
    if (!this.ready(d.key, row)) throw new HttpError(409, "target_required", d.key === "sheets" ? "Choose the spreadsheet and sheet first." : "Add the email addresses first.");
    const wait = this.tests.retryAfterMs(ctx.organizationId);
    if (wait > 0) throw this.o.auth.tooMany(wait);
    this.tests.fail(ctx.organizationId);
    const id = newId();
    const now = this.iso();
    repo.insertRun({ id, app: d.key, eventId: null, eventType: "test.ping", payloadJson: this.payload("test.ping", "organization", ctx.organizationId, testFacts(now)), isTest: true, status: "pending", nextAttemptAt: now, now });
    const done = await this.attempt(tdb, ctx.organizationId, repo.run(id)!, true);
    this.o.store.transaction(() => this.o.audit.record(tdb, ctx, { action: "integration.app.test", entityType: "organization", entityId: ctx.organizationId, summary: `Sent a test to ${d.name} (${done.status}${done.error ? `, ${done.error}` : ""})` }));
    return toView(done);
  }

  runs(auth: AuthContext, requestId: string, limit = 50): RunView[] {
    const ctx = this.ctx(auth, requestId);
    return this.o.store.connectedApps(this.o.store.tenant(ctx)).recent(Math.max(1, Math.min(200, limit))).map(toView);
  }

  /** A failed or unconfirmed run goes again on the next tick, because a person decided it should. */
  retry(auth: AuthContext, requestId: string, caps: Capabilities, id: string): RunView {
    this.need(caps);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.connectedApps(tdb);
    const cur = repo.run(id);
    if (!cur) throw new HttpError(404, "not_found", "Run not found.");
    if (!repo.requeue(id, this.iso())) throw new HttpError(409, "not_retryable", "Only a failed or unconfirmed run can be sent again.");
    this.o.store.transaction(() => this.o.audit.record(tdb, ctx, { action: "integration.app.retry", entityType: "organization", entityId: ctx.organizationId, summary: `Asked to send a ${APPS[cur.app as AppKey]?.name ?? cur.app} run again` }));
    return toView(repo.run(id)!);
  }

  // ----- the dispatcher (called by the tick for every organization) -----
  async dispatchFor(tdb: TenantDb, orgId: string): Promise<{ queued: number; sent: number; failed: number }> {
    const out = { queued: 0, sent: 0, failed: 0 };
    if (!this.o.client.configured) return out;
    const repo = this.o.store.connectedApps(tdb);
    const rows = repo.apps();
    if (rows.length === 0) return out;
    const now = this.iso();
    for (const row of rows) {
      const d = (APPS as Record<string, AppDef | undefined>)[row.app];
      if (!d || row.enabled !== 1 || row.status !== "connected" || !this.ready(d.key, row)) continue;
      for (const rule of repo.rules(d.key)) {
        if (!EVENT_TYPES.has(rule.event_type)) continue;
        for (const e of repo.eventsWithoutRun(d.key, rule.enabled_since, rule.event_type, APP_LIMITS.perTick)) {
          const facts = eventFacts({ eventType: e.event_type, entityType: e.entity_type, entityId: e.entity_id, occurredAt: e.occurred_at, payloadJson: e.payload_json });
          if (repo.insertRun({ id: newId(), app: d.key, eventId: e.id, eventType: e.event_type, payloadJson: this.payload(e.event_type, e.entity_type, e.entity_id, facts), isTest: false, status: "pending", nextAttemptAt: now, now })) out.queued += 1;
        }
      }
    }
    const hourAgo = new Date(this.now() - 3_600_000).toISOString();
    const dayAgo = new Date(this.now() - 86_400_000).toISOString();
    const used: Record<string, number> = { sheets: repo.attemptsSince("sheets", hourAgo), gmail: repo.attemptsSince("gmail", dayAgo) };
    const cap: Record<string, number> = { sheets: APP_LIMITS.sheetsPerHour, gmail: APP_LIMITS.emailsPerDay };
    for (const run of repo.dueRuns(now, APP_LIMITS.perTick)) {
      if (!run.is_test && (used[run.app] ?? 0) >= (cap[run.app] ?? 0)) continue; // over the ceiling: it waits, nothing is dropped
      used[run.app] = (used[run.app] ?? 0) + 1;
      const r = await this.attempt(tdb, orgId, run, false);
      if (r.status === "succeeded") out.sent += 1; else if (r.status === "failed" || r.status === "unconfirmed") out.failed += 1;
    }
    return out;
  }
}

const toView = (r: AppRunRow): RunView => ({ id: r.id, at: r.created_at, app: r.app as AppKey, eventType: r.event_type, status: r.status, attempts: r.attempts, error: r.error, detail: r.error_detail, isTest: r.is_test === 1, nextAttemptAt: r.next_attempt_at });
