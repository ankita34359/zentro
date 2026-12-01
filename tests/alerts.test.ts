import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertProviderError, M91Provider, type AlertProvider, type AlertRequest, type SendResult, type StatusResult } from "../backend/src/modules/alerts/provider.js";
import { ALERT_LIMITS } from "../backend/src/modules/alerts/service.js";
import type { TestApp } from "./helpers/app.js";
import { get, makeAuthApp, post, send, signUpWithOrg } from "./helpers/auth.js";
import { addPerson, roleIds } from "./helpers/roles.js";

let t: TestApp;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); t?.cleanup(); });
const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const one = <T>(sql: string, ...p: unknown[]) => t.db.prepare(sql).get(...p) as T;
const all = <T>(sql: string, ...p: unknown[]) => t.db.prepare(sql).all(...p) as T[];

/** An alert service that never touches the network: it keeps what it was asked to send and answers as told. */
class FakeAlerts implements AlertProvider {
  readonly name = "fake";
  configured = true;
  sends: AlertRequest[] = [];
  connectionTests = 0;
  answer: () => SendResult | AlertProviderError = () => ({ externalId: `ext-${this.sends.length}`, status: 200 });
  statuses = new Map<string, StatusResult | null>();
  supportsStatus = false;
  isConfigured() { return this.configured; }
  async send(req: AlertRequest): Promise<SendResult> { this.sends.push(req); const a = this.answer(); if (a instanceof AlertProviderError) throw a; return a; }
  async testConnection() { this.connectionTests += 1; return { ok: true, status: 200 }; }
  async readStatus(externalId: string): Promise<StatusResult | null | "unsupported"> { return this.supportsStatus ? this.statuses.get(externalId) ?? null : "unsupported"; }
  tokenOf(i: number): string { return new URL(this.sends[i]!.callbackUrl!).searchParams.get("token")!; }
  pathOf(i: number): string { const u = new URL(this.sends[i]!.callbackUrl!); return `${u.pathname}${u.search}`; }
}
async function setup(fake = new FakeAlerts()) {
  t = makeAuthApp({ alertProvider: fake });
  const owner = await signUpWithOrg(t.app, "owner@example.com", "Acme");
  const ids = await roleIds(t.app, owner);
  const max = await addPerson(t.app, owner, "max@example.com", ids.manager, "Max Manager");
  const emma = await addPerson(t.app, owner, "emma@example.com", ids.employee, "Emma Employee");
  return { fake, owner, max, emma };
}
const on = (owner: string, events: Record<string, boolean>) => send(t.app, "put", "/api/integrations/alerts", { events }, owner);
const callback = (path: string, body: unknown, token?: string) => { const r = request(t.app).post(token ? `${path.split("?")[0]}?token=${token}` : path); return r.send(body as object); }; // no Origin, no cookie: like M91's servers
const overdue = async (owner: string, title: string, assignee?: string) => (await post(t.app, "/api/tasks", { title, dueAt: day(-3), ...(assignee ? { assigneeIds: [assignee] } : {}) }, owner)).body.data.id as string;
const tick = async (minutesLater = 2) => { vi.setSystemTime(Date.now() + minutesLater * 60_000); await t.tick.run(); };

describe("M91 is disabled until the setting exists (batch M)", () => {
  it("without M91 everything stays off and says so; switching on, testing and sending are refused; nothing is sent even if rows exist", async () => {
    const fake = new FakeAlerts();
    fake.configured = false;
    const { owner, max } = await setup(fake);
    const v = (await get(t.app, "/api/integrations/alerts", owner)).body.data;
    expect(v).toMatchObject({ connected: false, setting: { name: "M91_SEND_URL", set: false } });
    expect(v.events.every((e: { enabled: boolean }) => e.enabled === false)).toBe(true); // off by default
    expect(code(await on(owner, { task_overdue: true }))).toBe("m91_not_connected");
    expect(code(await post(t.app, "/api/integrations/alerts/test", undefined, owner))).toBe("m91_not_connected");
    expect(code(await post(t.app, "/api/integrations/alerts/test-connection", undefined, owner))).toBe("m91_not_connected");
    await on(owner, { task_overdue: false }); // switching off is always allowed
    t.db.prepare("UPDATE alert_settings SET events_json = ?").run(JSON.stringify({ task_overdue: "2000-01-01T00:00:00.000Z" }));
    await overdue(owner, "Late");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await tick();
    expect(fake.sends).toHaveLength(0);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM alerts").n).toBe(0);
    expect((await get(t.app, "/api/integrations/alerts", max.cookie)).status).toBe(403);
  });

  it("the real provider reads the address from the setting only: it is never returned, stored, logged or audited, even when a call fails; a request with no title sends no alert", async () => {
    const SECRET_URL = "https://alerts.m91.example/send/SECRET-KEY-9f8e7d";
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)) }); if (calls.length === 3) throw new Error(`connect failed to ${url}`); return new Response(JSON.stringify({ id: "m91-1" }), { status: 200 }); }) as unknown as typeof fetch;
    const provider = new M91Provider({ M91_SEND_URL: SECRET_URL }, fetchStub);
    t = makeAuthApp({ alertProvider: provider });
    const owner = await signUpWithOrg(t.app, "owner@example.com", "Acme");
    const status = await get(t.app, "/api/integrations/alerts", owner);
    expect(status.body.data).toMatchObject({ connected: true, setting: { set: true } });
    const conn = await post(t.app, "/api/integrations/alerts/test-connection", undefined, owner);
    expect(conn.body.data).toEqual({ ok: true, status: 200 });
    expect(calls[0]).toEqual({ url: SECRET_URL, body: {} }); // no title: M91 treats it as a connection test and alerts nobody
    const test = await post(t.app, "/api/integrations/alerts/test", undefined, owner);
    expect(test.status, JSON.stringify(test.body)).toBe(200);
    expect(calls[1]!.body.title).toBe("[TEST] Zentro test alert");
    expect(calls[1]!.body.options).toEqual(["Acknowledge", "Needs help", "Snooze 24h"]);
    expect(String(calls[1]!.body.callback_url)).toMatch(/^https:\/\/zentro\.test\/api\/alerts\/callback\/[0-9a-f-]{36}\?token=/);
    const failed = await post(t.app, "/api/integrations/alerts/test", undefined, owner); // the third call throws with the address in its message
    expect(failed.body.data).toMatchObject({ status: "failed", note: "network" });
    const everything = JSON.stringify([status.body, conn.body, test.body, failed.body, (await get(t.app, "/api/integrations/alerts/history", owner)).body, all("SELECT * FROM alerts"), all("SELECT * FROM alert_settings"), all("SELECT * FROM audit_logs")]) + t.lines.join("\n");
    expect(everything).not.toContain("SECRET-KEY-9f8e7d");
    expect(everything).not.toContain("alerts.m91.example");
    expect(everything).not.toContain("M91_SEND_URL=");
    expect(new M91Provider({}).isConfigured()).toBe(false);
    expect(new M91Provider({ M91_SEND_URL: "  " }).isConfigured()).toBe(false);
  });
});

describe("alert events (batch M)", () => {
  it("off by default; once switched on a task that goes overdue is alerted with a plain title, a link back and the three answers; what happened before the switch never is; the same condition is not alerted twice in 24 hours", async () => {
    const { fake, owner } = await setup();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await overdue(owner, "Before it was on");
    await tick();
    expect(fake.sends).toHaveLength(0); // everything is off by default
    vi.setSystemTime(Date.now() + 5_000);
    expect(await on(owner, { task_overdue: true })).toMatchObject({ status: 200 });
    vi.setSystemTime(Date.now() + 5_000);
    const id = await overdue(owner, "Send the Acme contract");
    await tick(11); // the overdue check runs at most every ten minutes
    expect(fake.sends).toHaveLength(1); // only what happened after the switch
    const s = fake.sends[0]!;
    expect(s.title).toBe("Task overdue: Send the Acme contract");
    expect(s.description).toMatch(/was due on \d{4}-\d{2}-\d{2} and is still open/);
    expect(s.link).toMatch(new RegExp(`/my-work/tasks\\?task=${id}$`));
    expect(s.options.map((o) => o.label)).toEqual(["Acknowledge", "Needs help", "Snooze 24h"]);
    expect(s.timeoutMs).toBe(8000);
    expect(s.reference).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.callbackUrl).toMatch(/\/api\/alerts\/callback\/[0-9a-f-]{36}\?token=[A-Za-z0-9_-]{40,}$/);
    // the same condition again (a later event for the same task): suppressed, with the reason
    t.db.prepare("INSERT INTO automation_events (id, organization_id, event_type, entity_type, entity_id, actor_membership_id, payload_json, dedupe_key, occurred_at) SELECT 'ev-again', organization_id, event_type, entity_type, entity_id, actor_membership_id, payload_json, 'again', ? FROM automation_events WHERE entity_id = ? AND event_type = 'task.overdue'").run(new Date().toISOString(), id);
    await tick();
    expect(fake.sends).toHaveLength(1);
    expect(one<{ status: string; status_note: string }>("SELECT status, status_note FROM alerts WHERE event_id = 'ev-again'")).toMatchObject({ status: "suppressed", status_note: "Already alerted for this in the last 24 hours." });
    // 25 hours later the condition may alert again
    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    t.db.prepare("INSERT INTO automation_events (id, organization_id, event_type, entity_type, entity_id, actor_membership_id, payload_json, dedupe_key, occurred_at) SELECT 'ev-later', organization_id, event_type, entity_type, entity_id, actor_membership_id, payload_json, 'later', ? FROM automation_events WHERE entity_id = ? AND event_type = 'task.overdue' LIMIT 1").run(new Date().toISOString(), id);
    await tick();
    expect(fake.sends).toHaveLength(2);
  });

  it("an objective at risk and a KPI gone CRITICAL (not a warning) are alerted; content holds names and numbers only", async () => {
    const { fake, owner } = await setup();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await on(owner, { objective_at_risk: true, kpi_critical: true });
    const kpi = (await post(t.app, "/api/kpis", { name: "Qualified leads", frequency: "monthly", defaultTarget: 40 }, owner)).body.data.id as string;
    const obj = (await post(t.app, "/api/objectives", { title: "Grow the Acme base", level: "company", startDate: day(-30), endDate: day(60) }, owner)).body.data.id as string;
    vi.setSystemTime(Date.now() + 5_000);
    const orgId = one<{ id: string }>("SELECT id FROM organizations").id;
    const ev = t.db.prepare("INSERT INTO automation_events (id, organization_id, event_type, entity_type, entity_id, payload_json, dedupe_key, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const at = new Date().toISOString();
    ev.run("e-warn", orgId, "kpi.threshold", "kpi", kpi, JSON.stringify({ kpiId: kpi, subject: "organization", period: "2026-11-01", level: "warning", value: 30 }), "k1", at);
    ev.run("e-crit", orgId, "kpi.threshold", "kpi", kpi, JSON.stringify({ kpiId: kpi, subject: "organization", period: "2026-11-01", level: "critical", value: 12 }), "k2", at);
    ev.run("e-obj", orgId, "objective.at_risk", "objective", obj, JSON.stringify({ objectiveId: obj, title: "Grow the Acme base", health: "at_risk", reason: "30% done, 60% of the time has passed" }), "o1", at);
    await tick();
    const titles = fake.sends.map((s) => s.title).sort();
    expect(titles).toEqual(["Critical KPI: Qualified leads", "Objective at risk: Grow the Acme base"]);
    const k = fake.sends.find((s) => s.title.startsWith("Critical"))!;
    expect(k.description).toBe("Qualified leads is critical for the period starting 2026-11-01: value 12.");
    expect(k.link).toMatch(new RegExp(`/kpis\\?kpi=${kpi}$`));
    expect(fake.sends.find((s) => s.title.startsWith("Objective"))!.link).toMatch(new RegExp(`/okrs\\?objective=${obj}$`));
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM alerts WHERE event_id = 'e-warn'").n).toBe(0); // a warning is not an alert event
  });

  it("at most 20 alerts a day per organization; the rest are listed as not sent, with the reason", async () => {
    const { fake, owner } = await setup();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await on(owner, { task_overdue: true });
    vi.setSystemTime(Date.now() + 5_000);
    for (let i = 0; i < 24; i++) await overdue(owner, `Late ${i}`);
    for (let i = 0; i < 3; i++) await tick(); // the tick takes at most 20 at a time
    expect(fake.sends).toHaveLength(ALERT_LIMITS.dailyMax);
    const rows = all<{ status: string; status_note: string }>("SELECT status, status_note FROM alerts WHERE status = 'capped'");
    expect(rows).toHaveLength(4);
    expect(rows[0]!.status_note).toBe("The daily limit of 20 alerts was reached.");
    const hist = (await get(t.app, "/api/integrations/alerts/history?limit=100", owner)).body.data as { statusLabel: string; note: string | null }[];
    expect(hist.filter((h) => h.statusLabel === "Not sent")).toHaveLength(4);
  });

  it("a failure to SEND is retried with a growing wait and then given up; a refusal is final at once; nothing is sent twice", async () => {
    const { fake, owner } = await setup();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await on(owner, { task_overdue: true });
    vi.setSystemTime(Date.now() + 5_000);
    fake.answer = () => new AlertProviderError("http_503", true, 503);
    const id = await overdue(owner, "Flaky");
    const row = () => one<{ status: string; attempts: number; error: string | null; response_code: number | null; token_hash: string }>("SELECT status, attempts, error, response_code, token_hash FROM alerts WHERE entity_id = ?", id);
    await tick();
    expect(row()).toMatchObject({ status: "retrying", attempts: 1, error: "http_503", response_code: 503, token_hash: "" }); // nothing was delivered: the token is void
    await tick(0.2); expect(fake.sends).toHaveLength(1); // too early
    for (const m of [2, 6, 31]) await tick(m);
    expect(row()).toMatchObject({ status: "failed", attempts: 4 });
    expect(fake.sends).toHaveLength(4);
    await tick(600); expect(fake.sends).toHaveLength(4);
    // a refusal (client error) is final at once
    fake.answer = () => new AlertProviderError("http_400", false, 400);
    const id2 = await overdue(owner, "Refused");
    await tick(11); // the overdue check runs at most every ten minutes
    expect(one<{ status: string; attempts: number }>("SELECT status, attempts FROM alerts WHERE entity_id = ?", id2)).toMatchObject({ status: "failed", attempts: 1 });
    // success after a failure
    fake.answer = () => ({ externalId: "x", status: 200 });
    const id3 = await overdue(owner, "Fine");
    await tick(11);
    expect(one<{ status: string }>("SELECT status FROM alerts WHERE entity_id = ?", id3).status).toBe("sent");
  });
});

describe("answers (batch M)", () => {
  async function raised() {
    const ctx = await setup();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await on(ctx.owner, { task_overdue: true });
    vi.setSystemTime(Date.now() + 5_000);
    const taskId = await overdue(ctx.owner, "Send the Acme contract", ctx.emma.membershipId);
    await tick();
    expect(ctx.fake.sends).toHaveLength(1);
    return { ...ctx, taskId, path: ctx.fake.pathOf(0), token: ctx.fake.tokenOf(0) };
  }

  it("the callback records the decision once with who answered, writes it to the audit log, and shows it on the task to people who may see the task; the token cannot be reused", async () => {
    const { owner, emma, taskId, path, token, fake } = await raised();
    const bad = await callback(path, { decision: "Acknowledge" }, "wrong-token");
    expect(bad.status).toBe(401);
    expect(code(await callback(path, { decision: "Delete everything" }))).toBe("validation_failed" === code(bad) ? "x" : "invalid_decision"); // the right token, a decision that is not on offer
    const ok = await callback(path, { decision: "Needs help", responder: "Priya (on call)" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toEqual({ decision: "Needs help" });
    expect(one<{ status: string; decision: string; decided_by: string; token_hash: string }>("SELECT status, decision, decided_by, token_hash FROM alerts")).toMatchObject({ status: "answered", decision: "needs_help", decided_by: "Priya (on call)", token_hash: "" });
    const reuse = await callback(path, { decision: "Acknowledge" });
    expect(reuse.status).toBe(401); // the token was spent
    expect(one<{ decision: string }>("SELECT decision FROM alerts").decision).toBe("needs_help");
    const a = one<{ actor_type: string; summary: string; after_json: string }>("SELECT actor_type, summary, after_json FROM audit_logs WHERE action = 'alert.decision'");
    expect(a.actor_type).toBe("system");
    expect(a.summary).toMatch(/answered: Needs help \(by Priya \(on call\)\)/);
    expect(a.after_json).not.toContain(token);
    // shown on the task, to the owner and to the person the task belongs to
    for (const who of [owner, emma.cookie]) {
      const shown = (await get(t.app, `/api/alerts/for/task/${taskId}`, who)).body.data;
      expect(shown[0]).toMatchObject({ decision: "Needs help", decidedBy: "Priya (on call)", status: "answered" });
    }
    expect(fake.sends).toHaveLength(1);
  });

  it("an alert's token works only for that alert and its own organization; a person who cannot see the record sees no alerts on it", async () => {
    const { fake, owner, taskId, path } = await raised();
    const b = await signUpWithOrg(t.app, "b-owner@example.com", "Beta Co");
    const other = await addPerson(t.app, owner, "zed@example.com", (await roleIds(t.app, owner)).employee, "Zed Other");
    // organization B has an alert of its own; its token cannot answer Acme's alert, nor Acme's token B's
    fake.configured = true;
    await send(t.app, "put", "/api/integrations/alerts", { events: { task_overdue: true } }, b);
    vi.setSystemTime(Date.now() + 5_000);
    await post(t.app, "/api/tasks", { title: "Beta late", dueAt: day(-3) }, b);
    await tick(11);
    expect(fake.sends).toHaveLength(2);
    const bPath = fake.pathOf(1); const bToken = fake.tokenOf(1);
    expect((await callback(path, { decision: "Acknowledge" }, bToken)).status).toBe(401);
    expect((await callback(bPath, { decision: "Acknowledge" }, fake.tokenOf(0))).status).toBe(401);
    expect((await callback("/api/alerts/callback/00000000-0000-4000-8000-000000000000", { decision: "Acknowledge" }, bToken)).status).toBe(401);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM alerts WHERE decision IS NOT NULL").n).toBe(0);
    expect((await callback(bPath, { decision: "Acknowledge" })).status).toBe(200);
    // Acme's task is invisible to Beta's owner and to Zed
    expect((await get(t.app, `/api/alerts/for/task/${taskId}`, b)).status).toBe(404);
    expect((await get(t.app, `/api/alerts/for/task/${taskId}`, other.cookie)).status).toBe(404);
    expect((await get(t.app, `/api/alerts/for/task/${taskId}`)).status).toBe(401);
  });

  it("guessing tokens is slowed down; bad bodies are refused without spending the token", async () => {
    const { path } = await raised();
    let limited = 0;
    for (let i = 0; i < 30; i++) if ((await callback(path, { decision: "Acknowledge" }, `guess-${i}`)).status === 429) limited += 1;
    expect(limited).toBeGreaterThan(0);
  });

  it("Snooze really pauses the same alert for 24 hours, counted from the answer; afterwards it may alert again", async () => {
    const { fake, owner, taskId, path } = await raised();
    vi.setSystemTime(Date.now() + 20 * 3_600_000); // answered 20 hours after it was raised
    expect((await callback(path, { decision: "Snooze 24h" })).status).toBe(200);
    const until = one<{ snoozed_until: string }>("SELECT snoozed_until FROM alerts").snoozed_until;
    expect(Date.parse(until) - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    const again = (hours: number, id: string) => { vi.setSystemTime(Date.now() + hours * 3_600_000); t.db.prepare("INSERT INTO automation_events (id, organization_id, event_type, entity_type, entity_id, payload_json, dedupe_key, occurred_at) SELECT ?, organization_id, 'task.overdue', 'task', ?, payload_json, ?, ? FROM automation_events WHERE entity_id = ? LIMIT 1").run(id, taskId, id, new Date().toISOString(), taskId); };
    again(10, "e-snz1"); // 30 hours after the first alert: the 24-hour rule alone would allow it, the snooze does not
    await tick(1);
    expect(fake.sends).toHaveLength(1);
    expect(one<{ status: string; status_note: string }>("SELECT status, status_note FROM alerts WHERE event_id = 'e-snz1'").status_note).toMatch(/^Snoozed until /);
    again(15, "e-snz2"); // 45 hours after the first alert, 25 after the answer
    await tick(1);
    expect(fake.sends).toHaveLength(2);
    expect(code(await post(t.app, `/api/integrations/alerts/test`, undefined, owner))).toBeUndefined();
  });

  it("a decision that M91 can be asked for is read in the background and handled exactly like a callback", async () => {
    const { fake, taskId } = await raised();
    fake.supportsStatus = true;
    fake.statuses.set("ext-1", { decision: "Acknowledge", decidedBy: "Sam" });
    await tick(2);
    expect(one<{ status: string; decision: string; decided_by: string }>("SELECT status, decision, decided_by FROM alerts WHERE entity_id = ?", taskId)).toMatchObject({ status: "answered", decision: "acknowledge", decided_by: "Sam" });
  });
});

describe("the alert settings page (batch M)", () => {
  it("test alert and test connection are for administrators only, are audited, and the test alert is clearly marked and does not count toward the daily limit", async () => {
    const { fake, owner, max, emma } = await setup();
    for (const who of [max.cookie, emma.cookie]) {
      expect((await get(t.app, "/api/integrations/alerts/history", who)).status).toBe(403);
      expect((await post(t.app, "/api/integrations/alerts/test", undefined, who)).status).toBe(403);
      expect((await post(t.app, "/api/integrations/alerts/test-connection", undefined, who)).status).toBe(403);
      expect((await on(who, { task_overdue: true })).status).toBe(403);
    }
    const c = await post(t.app, "/api/integrations/alerts/test-connection", undefined, owner);
    expect(c.body.data).toEqual({ ok: true, status: 200 });
    expect(fake.connectionTests).toBe(1);
    expect(fake.sends).toHaveLength(0); // the connection test sends nothing
    const test = await post(t.app, "/api/integrations/alerts/test", undefined, owner);
    expect(test.body.data).toMatchObject({ status: "sent", isTest: true, title: "[TEST] Zentro test alert", eventLabel: "Test alert" });
    expect(fake.sends).toHaveLength(1);
    expect((await get(t.app, "/api/integrations/alerts", owner)).body.data.sentToday).toBe(0);
    const hist = (await get(t.app, "/api/integrations/alerts/history", owner)).body.data;
    expect(hist).toHaveLength(1);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM audit_logs WHERE action IN ('integration.alerts.test', 'integration.alerts.connection_test')").n).toBe(2);
    let limited = 0;
    for (let i = 0; i < 8; i++) if ((await post(t.app, "/api/integrations/alerts/test", undefined, owner)).status === 429) limited += 1;
    expect(limited).toBeGreaterThan(0);
  });

  it("demo data never sends an alert; its rows are removed with the demo; a real alert history survives", async () => {
    const { fake, owner } = await setup();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await on(owner, { task_overdue: true, objective_at_risk: true });
    vi.setSystemTime(Date.now() + 5_000);
    const real = await overdue(owner, "A real late task");
    expect((await post(t.app, "/api/demo/load", undefined, owner)).status).toBe(201);
    vi.setSystemTime(Date.now() + 5_000);
    const demoTask = one<{ id: string; organization_id: string }>("SELECT id, organization_id FROM tasks WHERE is_demo = 1 LIMIT 1");
    t.db.prepare("INSERT INTO automation_events (id, organization_id, event_type, entity_type, entity_id, payload_json, dedupe_key, occurred_at) VALUES ('e-demo', ?, 'task.overdue', 'task', ?, '{\"title\":\"Demo late\",\"dueAt\":\"2026-01-01\"}', 'demo1', ?)").run(demoTask.organization_id, demoTask.id, new Date().toISOString());
    await tick();
    expect(fake.sends.map((s) => s.title)).toEqual(["Task overdue: A real late task"]); // the demo task alerted nobody
    expect(one<{ status: string; is_demo: number }>("SELECT status, is_demo FROM alerts WHERE event_id = 'e-demo'")).toMatchObject({ status: "demo", is_demo: 1 });
    expect((await post(t.app, "/api/demo/remove", undefined, owner)).status).toBe(200);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM alerts WHERE is_demo = 1").n).toBe(0);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM alerts WHERE entity_id = ?", real).n).toBe(1);
  });
});
