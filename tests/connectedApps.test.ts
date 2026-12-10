import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pruneHistory } from "../backend/src/db/retention.js";
import { AppsError, type AppConnection, type AppsClient, type OptionsResult } from "../backend/src/modules/integrations/apps/client.js";
import { APPS, SHEET_COLUMNS } from "../backend/src/modules/integrations/apps/definitions.js";
import { eventFacts, safeCell, sheetValues } from "../backend/src/modules/integrations/apps/facts.js";
import { classify, safeDetail } from "../backend/src/modules/integrations/apps/service.js";
import { ORIGIN, type TestApp } from "./helpers/app.js";
import { get, makeAuthApp, post, send, signUpWithOrg } from "./helpers/auth.js";
import { addPerson, roleIds } from "./helpers/roles.js";

let t: TestApp;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); t?.cleanup(); });
const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code;
const one = <T>(sql: string, ...p: unknown[]) => t.db.prepare(sql).get(...p) as T;
const all = <T>(sql: string, ...p: unknown[]) => t.db.prepare(sql).all(...p) as T[];

const AUTH = "auth-SECRET-0123456789abcdefAUTH";
const AUTH_MAIL = "auth-SECRET-0123456789abcdefMAIL";
const SCRIPT = "script-SECRET-0123456789abcdefSCRIPT";
const TOKEN = "embed-token-SECRET-0123456789abcdef";
const SERVICE: Record<string, string> = { "google-sheets": "rowSHEETS", gmail: "rowGMAIL" };

/** A viaSocket that never touches the network: it keeps every call, and answers as told. */
class FakeApps implements AppsClient {
  configured = true;
  calls: { fn: string; userId?: string; extra?: unknown }[] = [];
  conns: AppConnection[] = [];
  /** viaSocket keeps connections per user (here: per organization). */
  home = "";
  tabs = [{ label: "Sheet1", value: "0" }, { label: "Archive", value: "77" }];
  headings = [...SHEET_COLUMNS, "Notes"] as string[];
  scriptsMade = 0;
  runs: { scriptId: string; key: string; version: string; input: Record<string, unknown> }[] = [];
  answer: (key: string) => unknown = (key) => (key === "Send_Email" ? { id: "m1", threadId: "m1", labelIds: ["SENT"] } : { data: { _rowNumber: 4 }, success: true });
  scriptFailure: AppsError | null = null;
  revokeFailure: AppsError | null = null;
  order: string[] = [];
  async serviceId(slug: string) { return SERVICE[slug]!; }
  async embedToken(userId: string) { this.calls.push({ fn: "token", userId }); return TOKEN; }
  async connections(userId: string) { this.calls.push({ fn: "connections", userId }); return userId === this.home ? this.conns : []; }
  async options(userId: string, _slug: string, _key: string, p: { fieldKey: string; existingFields?: Record<string, unknown> }): Promise<OptionsResult> {
    this.calls.push({ fn: "options", userId, extra: p });
    if (p.fieldKey === "spreadsheet_Id") return { options: [{ label: "Sales log", value: "sheet-id-1234567890" }], hasMore: false, paginate: null };
    if (p.fieldKey === "grid_Id") return { options: this.tabs, hasMore: false, paginate: null };
    if (p.fieldKey === "column_selected") return { options: this.headings.map((h) => ({ label: h, value: h })), hasMore: false, paginate: null };
    return { options: [], hasMore: false, paginate: null };
  }
  async scriptFor(userId: string) {
    this.calls.push({ fn: "scriptFor", userId });
    if (this.scriptFailure) throw this.scriptFailure;
    this.scriptsMade += 1; return SCRIPT;
  }
  async run(scriptId: string, key: string, version: string, input: Record<string, unknown>) {
    this.runs.push({ scriptId, key, version, input });
    const a = this.answer(key);
    if (a instanceof Error) throw a;
    return a;
  }
  async resume(userId: string) { this.calls.push({ fn: "resume", userId }); }
  async removeFlow(userId: string) { this.order.push("removeFlow"); this.calls.push({ fn: "removeFlow", userId }); }
  async revoke(userId: string) { this.order.push("revoke"); this.calls.push({ fn: "revoke", userId }); if (this.revokeFailure) throw this.revokeFailure; }
}

async function setup(fake = new FakeApps()) {
  t = makeAuthApp({ appsClient: fake });
  const owner = await signUpWithOrg(t.app, "owner@example.com", "Acme");
  const ids = await roleIds(t.app, owner);
  const max = await addPerson(t.app, owner, "max@example.com", ids.manager, "Max Manager");
  const emma = await addPerson(t.app, owner, "emma@example.com", ids.employee, "Emma Employee");
  const orgId = one<{ id: string }>("SELECT id FROM organizations").id;
  fake.home = orgId;
  return { fake, owner, max, emma, orgId };
}
const apps = (owner: string) => get(t.app, "/api/integrations/apps", owner);
const put = (owner: string, path: string, body: unknown) => send(t.app, "put", path, body, owner);
const del = (owner: string, path: string) => request(t.app).delete(path).set("Origin", ORIGIN).set("Cookie", owner);
async function connectSheets(f: FakeApps, owner: string) {
  f.conns.push({ authId: AUTH, serviceId: "rowSHEETS", label: "tester@example.com", expired: false });
  expect((await post(t.app, "/api/integrations/apps/connect", { app: "sheets" }, owner)).status).toBe(200);
  const saved = await put(owner, "/api/integrations/apps/connection", { app: "sheets", authId: AUTH });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}
const chooseSheet = (owner: string) => put(owner, "/api/integrations/apps/target", { app: "sheets", spreadsheetId: "sheet-id-1234567890", spreadsheetName: "Sales log", tabId: "0" });
async function ready(f: FakeApps, owner: string, events: string[] = ["task.created"]) {
  await connectSheets(f, owner);
  expect((await chooseSheet(owner)).status).toBe(200);
  const r = await put(owner, "/api/integrations/apps/rules", { app: "sheets", enabled: true, events: Object.fromEntries(events.map((e) => [e, true])) });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
async function connectMail(f: FakeApps, owner: string) {
  f.conns.push({ authId: AUTH_MAIL, serviceId: "rowGMAIL", label: "mailer@example.com", expired: false });
  expect((await post(t.app, "/api/integrations/apps/connect", { app: "gmail" }, owner)).status).toBe(200);
  expect((await put(owner, "/api/integrations/apps/connection", { app: "gmail", authId: AUTH_MAIL })).status).toBe(200);
}
const runs = () => all<{ status: string; attempts: number; error: string | null; app: string; is_test: number; next_attempt_at: string | null }>("SELECT status, attempts, error, app, is_test, next_attempt_at FROM connected_app_runs ORDER BY created_at, rowid");

describe("what may be sent (pure rules)", () => {
  it("keeps only whitelisted facts, drops notes, text of reviews and evidence, strips angle brackets, and defuses formulas", () => {
    const f = eventFacts({
      eventType: "task.created", entityType: "task", entityId: "t1", occurredAt: "2026-12-10T10:00:00.000Z",
      payloadJson: JSON.stringify({ taskId: "t1", title: "=HYPERLINK(\"http://x\")", priority: "high", privateNotes: "SECRET NOTE", note: "n", body: "review text", sharedSummary: "s", fileContent: "c", token: "tok", nested: { a: 1 }, value: 7, correction: false }),
    });
    const text = JSON.stringify(f);
    for (const bad of ["SECRET NOTE", "review text", "tok", "fileContent", "sharedSummary", "nested"]) expect(text).not.toContain(bad);
    expect(f.detail).toContain("priority: high");
    expect(f.detail).toContain("value: 7");
    expect(f.detail).toContain("correction: no");
    expect(sheetValues(f)["Entity name"]).toMatch(/^'=HYPERLINK/); // a spreadsheet would run it as a formula otherwise
    expect(safeCell("+1")).toBe("'+1");
    expect(safeCell("plain")).toBe("plain");
    expect(eventFacts({ eventType: "task.created", entityType: "task", entityId: "t", occurredAt: "x", payloadJson: JSON.stringify({ title: "a <b>bold</b> task" }) }).entityName).not.toMatch(/[<>]/);
    expect(eventFacts({ eventType: "task.created", entityType: "task", entityId: "t", occurredAt: "x", payloadJson: "not json" }).entityName).toBe("task");
  });

  it("classifies failures: lost connection, paused flow, credits, refusals; an unknown outcome is never repeated by itself", () => {
    expect(classify(new AppsError("Auth data not found", 400))).toMatchObject({ kind: "failed", error: "connection_lost", expired: true });
    expect(classify(new AppsError("Invalid authentication selected", 400))).toMatchObject({ kind: "failed", expired: true });
    expect(classify(new AppsError("Flow is currently paused", 400))).toMatchObject({ kind: "retry", resume: true });
    expect(classify(new AppsError("x", 402))).toMatchObject({ kind: "failed", error: "plan_credits" });
    expect(classify(new AppsError("x", 429))).toMatchObject({ kind: "retry", error: "rate_limited" });
    expect(classify(new AppsError("x", 403))).toMatchObject({ kind: "failed", error: "refused" });
    expect(classify(new AppsError("x", 400))).toMatchObject({ kind: "failed", error: "rejected" });
    expect(classify(new AppsError("x", null))).toMatchObject({ kind: "unconfirmed", error: "no_answer" });
    expect(classify(new AppsError("x", 502))).toMatchObject({ kind: "unconfirmed", error: "http_502" });
  });

  it("cuts anything that looks like an id or a known secret out of a provider message", () => {
    const d = safeDetail(`Failed for ${SCRIPT} and abcdefghijklmnopqrstuvwxyz0123456789 but "Sheet1 missing" is fine`, [SCRIPT])!;
    expect(d).not.toContain("SECRET");
    expect(d).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(d).toContain("Sheet1 missing");
  });
});

describe("connecting (batch O)", () => {
  it("without the server settings nothing can be connected, and the page says so with a yes or no only", async () => {
    const f = new FakeApps(); f.configured = false;
    const { owner } = await setup(f);
    const v = (await apps(owner)).body.data;
    expect(v.viaSocketConfigured).toBe(false);
    expect(v.apps.map((a: { app: string; status: string }) => [a.app, a.status])).toEqual([["sheets", "not_connected"], ["gmail", "not_connected"]]);
    expect(code(await post(t.app, "/api/integrations/apps/connect", { app: "sheets" }, owner))).toBe("not_configured");
    expect(f.calls).toHaveLength(0);
  });

  it("only an administrator can see or change anything; the app name is checked", async () => {
    const { owner, max, emma } = await setup();
    for (const who of [max.cookie, emma.cookie]) {
      expect((await apps(who)).status).toBe(403);
      expect((await get(t.app, "/api/integrations/apps/runs", who)).status).toBe(403);
      expect((await post(t.app, "/api/integrations/apps/connect", { app: "sheets" }, who)).status).toBe(403);
      expect((await put(who, "/api/integrations/apps/connection", { app: "sheets", authId: AUTH })).status).toBe(403);
      expect((await put(who, "/api/integrations/apps/rules", { app: "sheets", enabled: false })).status).toBe(403);
      expect((await del(who, "/api/integrations/apps/connection?app=sheets")).status).toBe(403);
      expect((await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, who)).status).toBe(403);
    }
    expect((await post(t.app, "/api/integrations/apps/connect", { app: "slack" }, owner)).status).toBe(400);
  });

  it("hands the browser a token and the app's service id, is rate limited, and saves only a connection viaSocket lists for this organization and this app", async () => {
    const { fake, owner, orgId } = await setup();
    const start = await post(t.app, "/api/integrations/apps/connect", { app: "sheets" }, owner);
    expect(start.body.data).toEqual({ embedToken: TOKEN, serviceId: "rowSHEETS", actionId: APPS.sheets.actionId });
    expect(fake.calls.find((c) => c.fn === "token")!.userId).toBe(orgId); // the organization is the viaSocket user, derived on the server
    // an id viaSocket does not list for this organization, or one for another app, is refused
    expect(code(await put(owner, "/api/integrations/apps/connection", { app: "sheets", authId: AUTH }))).toBe("connection_not_found");
    fake.conns.push({ authId: AUTH_MAIL, serviceId: "rowGMAIL", label: null, expired: false });
    expect(code(await put(owner, "/api/integrations/apps/connection", { app: "sheets", authId: AUTH_MAIL }))).toBe("connection_not_found");
    fake.conns.push({ authId: AUTH, serviceId: "rowSHEETS", label: "tester@example.com", expired: false });
    const saved = await put(owner, "/api/integrations/apps/connection", { app: "sheets", authId: AUTH });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ app: "sheets", status: "connected", accountLabel: "tester@example.com", targetReady: false });
    expect(code(await post(t.app, "/api/integrations/apps/connect", { app: "sheets" }, owner))).toBe("already_connected");
    // stored encrypted
    expect(JSON.stringify(all("SELECT * FROM connected_apps"))).not.toContain(AUTH);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM audit_logs WHERE action = 'integration.app.connect'").n).toBe(1);
    // the token endpoint is limited
    const t2 = makeAuthApp({ appsClient: new FakeApps() }); t.cleanup(); t = t2;
    const o2 = await signUpWithOrg(t.app, "o2@example.com", "Beta");
    for (let i = 0; i < 60; i++) expect((await post(t.app, "/api/integrations/apps/connect", { app: "gmail" }, o2)).status).toBe(200);
    expect((await post(t.app, "/api/integrations/apps/connect", { app: "gmail" }, o2)).status).toBe(429);
  });

  it("an expired connection is reconnected in place with the same id; the id is given to the browser only then", async () => {
    const { fake, owner } = await setup();
    await connectSheets(fake, owner);
    fake.conns[0]!.expired = true;
    t.db.prepare("UPDATE connected_apps SET updated_at = '2000-01-01T00:00:00.000Z'").run();
    const v = (await apps(owner)).body.data.apps[0];
    expect(v.status).toBe("expired");
    const again = await post(t.app, "/api/integrations/apps/connect", { app: "sheets" }, owner);
    expect(again.body.data.authId).toBe(AUTH); // reconnect in place
    fake.conns[0]!.expired = false;
    const saved = await put(owner, "/api/integrations/apps/connection", { app: "sheets", authId: AUTH });
    expect(saved.body.data.status).toBe("connected");
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM connected_apps").n).toBe(1);
    // a different account cannot replace a live connection without disconnecting
    fake.conns.push({ authId: "other-auth-0123456789abcdef", serviceId: "rowSHEETS", label: null, expired: false });
    expect(code(await put(owner, "/api/integrations/apps/connection", { app: "sheets", authId: "other-auth-0123456789abcdef" }))).toBe("already_connected");
  });

  it("a connection removed at viaSocket shows as expired on the next look", async () => {
    const { fake, owner } = await setup();
    await connectSheets(fake, owner);
    fake.conns.length = 0;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    expect((await apps(owner)).body.data.apps[0].status).toBe("expired");
  });
});

describe("choosing where things go (batch O)", () => {
  it("lists come from viaSocket, the sheet must have the five headings, and the page shows names but never an id", async () => {
    const { fake, owner } = await setup();
    await connectSheets(fake, owner);
    const sp = await get(t.app, "/api/integrations/apps/options?app=sheets&field=spreadsheet", owner);
    expect(sp.body.data.options).toEqual([{ label: "Sales log", value: "sheet-id-1234567890" }]);
    const tabs = await get(t.app, "/api/integrations/apps/options?app=sheets&field=tab&spreadsheetId=sheet-id-1234567890", owner);
    expect(tabs.body.data.options.map((o: { label: string }) => o.label)).toEqual(["Sheet1", "Archive"]);
    expect(code(await get(t.app, "/api/integrations/apps/options?app=sheets&field=tab", owner))).toBe("spreadsheet_required");
    expect(code(await put(owner, "/api/integrations/apps/target", { app: "sheets", spreadsheetId: "sheet-id-1234567890", tabId: "999" }))).toBe("invalid_target");
    fake.headings = ["Time", "Event"];
    const miss = await chooseSheet(owner);
    expect(code(miss)).toBe("headings_missing");
    expect(miss.body.error.message).toContain("Entity name");
    fake.headings = ["time", " EVENT ", "Entity name", "Entity id", "Detail"]; // case and spaces do not matter
    const ok = await chooseSheet(owner);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ targetReady: true, target: { spreadsheetName: "Sales log", tabName: "Sheet1" } });
    expect(JSON.stringify((await apps(owner)).body)).not.toMatch(/sheet-id-1234567890|SECRET/);
    expect(JSON.stringify(one("SELECT action, summary, after_json FROM audit_logs WHERE action = 'integration.app.target'"))).not.toContain("sheet-id-1234567890");
  });

  it("email: a few valid addresses and a short subject prefix; nothing else", async () => {
    const { fake, owner } = await setup();
    expect(code(await put(owner, "/api/integrations/apps/target", { app: "gmail", recipients: ["a@example.com"] }))).toBe("not_connected");
    await connectMail(fake, owner);
    expect(code(await put(owner, "/api/integrations/apps/target", { app: "gmail", recipients: [] }))).toBe("recipients_required");
    expect(code(await put(owner, "/api/integrations/apps/target", { app: "gmail", recipients: ["nope"] }))).toBe("invalid_email");
    expect(code(await put(owner, "/api/integrations/apps/target", { app: "gmail", recipients: ["a@example.com\nbcc: x@y.com"] }))).toBe("invalid_email");
    expect(code(await put(owner, "/api/integrations/apps/target", { app: "gmail", recipients: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`) }))).toBe("too_many_recipients");
    const ok = await put(owner, "/api/integrations/apps/target", { app: "gmail", recipients: ["A@Example.com", "a@example.com", "b@example.com"], subjectPrefix: "[Zentro] <b>" });
    expect(ok.body.data.target).toMatchObject({ recipientCount: 2, recipients: ["a@example.com", "b@example.com"] });
    expect(ok.body.data.target.subjectPrefix).not.toMatch(/[<>]/);
    expect(JSON.stringify(one("SELECT summary, after_json FROM audit_logs WHERE action = 'integration.app.target'"))).not.toContain("example.com");
  });

  it("an app cannot be switched on before its target is chosen, nor with an unknown event", async () => {
    const { fake, owner } = await setup();
    await connectSheets(fake, owner);
    expect(code(await put(owner, "/api/integrations/apps/rules", { app: "sheets", enabled: true }))).toBe("target_required");
    await chooseSheet(owner);
    expect(code(await put(owner, "/api/integrations/apps/rules", { app: "sheets", events: { "made.up": true } }))).toBe("invalid_event");
    expect(code(await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner))).toBeUndefined();
  });
});

describe("running (batch O)", () => {
  it("adds one row per event switched on after it was switched on, once each, with the five columns, pinned to the version; only the organization's own facts", async () => {
    const { fake, owner, emma, orgId } = await setup();
    await post(t.app, "/api/tasks", { title: "Before it was on" }, owner); // history is never sent
    await ready(fake, owner, ["task.created"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    const id = (await post(t.app, "/api/tasks", { title: "Call the Acme customers", priority: "high", assigneeIds: [emma.membershipId] }, owner)).body.data.id as string;
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    expect(fake.runs).toHaveLength(1); // task.assigned is not switched on
    const r = fake.runs[0]!;
    expect(r).toMatchObject({ scriptId: SCRIPT, key: "Add_New_Row_to_Sheet", version: "v73" });
    expect(r.input).toMatchObject({ spreadsheet_Id: "sheet-id-1234567890", grid_Id: "0", column_key: true });
    expect(r.input.column_selected).toEqual([...SHEET_COLUMNS]);
    const cols = r.input.column_name as Record<string, string>;
    expect(cols["Event"]).toBe("A task was created");
    expect(cols["Entity name"]).toBe("Call the Acme customers");
    expect(cols["Entity id"]).toBe(id);
    expect(cols["Detail"]).toContain("priority: high");
    expect(JSON.stringify(r.input)).not.toMatch(/SECRET|password|@example\.com/);
    expect(runs()).toEqual([{ status: "succeeded", attempts: 1, error: null, app: "sheets", is_test: 0, next_attempt_at: null }]);
    expect(fake.scriptsMade).toBe(1);
    expect(fake.calls.filter((c) => c.fn !== "token").every((c) => c.userId === undefined || c.userId === orgId)).toBe(true);
    // the same event is never written twice, however often the tick runs
    vi.setSystemTime(Date.now() + 120_000);
    await t.tick.run(); await t.tick.run();
    expect(fake.runs).toHaveLength(1);
    expect(fake.scriptsMade).toBe(1); // the saved run id is reused
    // switched off: nothing more
    await put(owner, "/api/integrations/apps/rules", { app: "sheets", enabled: false });
    await post(t.app, "/api/tasks", { title: "Third" }, owner);
    vi.setSystemTime(Date.now() + 120_000);
    await t.tick.run();
    expect(fake.runs).toHaveLength(1);
    // switching it on again never sends what happened while it was off
    await put(owner, "/api/integrations/apps/rules", { app: "sheets", enabled: true });
    vi.setSystemTime(Date.now() + 120_000);
    await t.tick.run();
    expect(fake.runs).toHaveLength(1);
  });

  it("sends an email with the subject prefix and a plain-text body to the chosen addresses", async () => {
    const { fake, owner } = await setup();
    await connectMail(fake, owner);
    await put(owner, "/api/integrations/apps/target", { app: "gmail", recipients: ["a@example.com", "b@example.com"], subjectPrefix: "[Zentro]" });
    await put(owner, "/api/integrations/apps/rules", { app: "gmail", enabled: true, events: { "task.created": true } });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    await post(t.app, "/api/tasks", { title: "Prepare the board pack" }, owner);
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    expect(fake.runs).toHaveLength(1);
    const m = fake.runs[0]!;
    expect(m).toMatchObject({ key: "Send_Email", version: "v57" });
    expect(m.input.to).toBe("a@example.com, b@example.com");
    expect(m.input.subject).toBe("[Zentro] A task was created: Prepare the board pack");
    expect(String(m.input.messageBody)).toContain("Prepare the board pack");
    expect(String(m.input.messageBody)).not.toMatch(/<|>/);
    expect(Object.keys(m.input).sort()).toEqual(["messageBody", "subject", "to"]);
  });

  it("a rate limit answer is retried with a growing wait; an unknown outcome is NEVER repeated by itself (no double row), but a person can send it again", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    const start = Date.now() + 2_000;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    await post(t.app, "/api/tasks", { title: "Retry me" }, owner);
    vi.setSystemTime(start + 5_000);
    fake.answer = () => new AppsError("slow down", 429);
    await t.tick.run();
    expect(runs()[0]).toMatchObject({ status: "retrying", attempts: 1, error: "rate_limited" });
    expect(Date.parse(runs()[0]!.next_attempt_at!) - Date.now()).toBeGreaterThanOrEqual(55_000);
    await t.tick.run(); // too early
    expect(fake.runs).toHaveLength(1);
    // the call goes out but no answer comes back: it may have been written
    fake.answer = () => new AppsError("socket hang up", null);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await t.tick.run();
    expect(runs()[0]).toMatchObject({ status: "unconfirmed", attempts: 2, error: "no_answer", next_attempt_at: null });
    vi.setSystemTime(Date.now() + 24 * 3_600_000);
    await t.tick.run(); await t.tick.run();
    expect(fake.runs).toHaveLength(2); // never repeated by itself
    // a person decides
    fake.answer = () => ({ data: {}, success: true });
    const id = one<{ id: string }>("SELECT id FROM connected_app_runs").id;
    const again = await post(t.app, `/api/integrations/apps/runs/${id}/retry`, undefined, owner);
    expect(again.body.data.status).toBe("pending");
    vi.setSystemTime(Date.now() + 120_000);
    await t.tick.run();
    expect(runs()[0]).toMatchObject({ status: "succeeded", attempts: 3 });
    expect(code(await post(t.app, `/api/integrations/apps/runs/${id}/retry`, undefined, owner))).toBe("not_retryable");
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM audit_logs WHERE action = 'integration.app.retry'").n).toBe(1);
  });

  it("a failure before the call went out (the run id could not be made) is repeated; a refusal is not", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    fake.scriptFailure = new AppsError("viaSocket is down", 503);
    await post(t.app, "/api/tasks", { title: "A" }, owner);
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    expect(runs()[0]).toMatchObject({ status: "retrying", attempts: 1 });
    expect(fake.runs).toHaveLength(0); // nothing reached the app
    fake.scriptFailure = null;
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await t.tick.run();
    expect(runs()[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    fake.answer = () => new AppsError("column missing", 400);
    await post(t.app, "/api/tasks", { title: "B" }, owner);
    vi.setSystemTime(Date.now() + 120_000);
    await t.tick.run();
    expect(runs()[1]).toMatchObject({ status: "failed", error: "rejected", attempts: 1 });
  });

  it("a lost connection marks the app expired, fails the run with a clear reason, and nothing after it is sent until it is reconnected", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    fake.answer = () => new AppsError("Auth data not found", 400);
    await post(t.app, "/api/tasks", { title: "A" }, owner);
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    expect(runs()[0]).toMatchObject({ status: "failed", error: "connection_lost" });
    expect(one<{ status: string }>("SELECT status FROM connected_apps").status).toBe("expired");
    fake.conns.length = 0; // viaSocket no longer lists it either
    vi.setSystemTime(Date.now() + 60_000);
    expect((await apps(owner)).body.data.apps[0].status).toBe("expired");
    await post(t.app, "/api/tasks", { title: "B" }, owner);
    vi.setSystemTime(Date.now() + 120_000);
    await t.tick.run();
    expect(fake.runs).toHaveLength(1);
  });

  it("a reply that carries nothing (the saved run id no longer exists) is a failure and the saved id is forgotten, so the next try makes a fresh one", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    fake.answer = () => "Flow Queued";
    await post(t.app, "/api/tasks", { title: "A" }, owner);
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    expect(runs()[0]).toMatchObject({ status: "failed", error: "unexpected_reply" });
    expect(one<{ script_id_enc: string | null }>("SELECT script_id_enc FROM connected_apps").script_id_enc).toBeNull();
  });

  it("a paused flow is resumed and the run is repeated (nothing ran)", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    fake.answer = () => new AppsError("Flow is currently paused", 400);
    await post(t.app, "/api/tasks", { title: "A" }, owner);
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    expect(fake.calls.some((c) => c.fn === "resume")).toBe(true);
    expect(runs()[0]).toMatchObject({ status: "retrying", error: "flow_paused" });
  });

  it("a ceiling on real calls per hour: runs over it wait, nothing is dropped; a test is exempt", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    const now = new Date().toISOString();
    const ins = t.db.prepare("INSERT INTO connected_app_runs (id, organization_id, app, event_type, status, attempts, last_attempt_at, payload_json, is_test, created_at) VALUES (?, (SELECT id FROM organizations), 'sheets', 'task.created', 'succeeded', 1, ?, '{}', 0, ?)");
    for (let i = 0; i < 300; i++) ins.run(`filler-${i}`, now, now);
    await post(t.app, "/api/tasks", { title: "Over the ceiling" }, owner);
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    expect(fake.runs).toHaveLength(0);
    expect(one<{ status: string }>("SELECT status FROM connected_app_runs WHERE event_id IS NOT NULL").status).toBe("pending");
    vi.setSystemTime(Date.now() + 3_700_000); // an hour later the ceiling has moved on
    await t.tick.run();
    expect(fake.runs).toHaveLength(1);
  });

  it("'Send test' makes one real call labelled as a test, never retries, and is limited", async () => {
    const { fake, owner } = await setup();
    await connectSheets(fake, owner);
    expect(code(await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner))).toBe("target_required");
    await chooseSheet(owner);
    const ok = await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner);
    expect(ok.body.data).toMatchObject({ status: "succeeded", isTest: true, app: "sheets", eventType: "test.ping" });
    expect((fake.runs[0]!.input.column_name as Record<string, string>)["Event"]).toBe("Test from Zentro");
    fake.answer = () => new AppsError("down", 502);
    const bad = await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner);
    expect(bad.body.data).toMatchObject({ status: "unconfirmed", attempts: 1 });
    for (let i = 0; i < 8; i++) await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner);
    expect((await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner)).status).toBe(429);
  });
});

describe("disconnecting (batch O)", () => {
  it("switches the flow off, then removes the connection at viaSocket, then forgets it here; if viaSocket does not confirm nothing changes", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner); // makes the saved run id
    fake.revokeFailure = new AppsError("boom", 500);
    const fail = await del(owner, "/api/integrations/apps/connection?app=sheets");
    expect(fail.status).toBe(502);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM connected_apps").n).toBe(1);
    fake.order.length = 0; fake.revokeFailure = null;
    const ok = await del(owner, "/api/integrations/apps/connection?app=sheets");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(fake.order).toEqual(["removeFlow", "revoke"]);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM connected_apps").n).toBe(0);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM connected_app_rules").n).toBe(0);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM audit_logs WHERE action = 'integration.app.disconnect'").n).toBe(1);
    expect(code(await del(owner, "/api/integrations/apps/connection?app=sheets"))).toBe("not_found");
    expect((await apps(owner)).body.data.apps[0].status).toBe("not_connected");
  });
});

describe("secrets and tenants (batch O)", () => {
  it("no response, log line, audit row, run row or stored column ever holds a connection id, a run id or the embed token", async () => {
    const { fake, owner } = await setup();
    const bodies: string[] = [];
    const keep = <T extends { body: unknown }>(r: T): T => { bodies.push(JSON.stringify(r.body)); return r; };
    await ready(fake, owner, ["task.created"]);
    keep(await apps(owner));
    keep(await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner));
    keep(await get(t.app, "/api/integrations/apps/options?app=sheets&field=spreadsheet", owner));
    fake.answer = () => new AppsError(`bad things for ${AUTH} and ${SCRIPT} and ${TOKEN}`, 400);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    await post(t.app, "/api/tasks", { title: "Leaky" }, owner);
    vi.setSystemTime(Date.now() + 5_000);
    await t.tick.run();
    keep(await get(t.app, "/api/integrations/apps/runs", owner));
    keep(await post(t.app, "/api/integrations/apps/connect", { app: "sheets" }, owner).then((r) => ({ body: { status: r.status } })) as never);
    const everything = [...bodies, t.lines.join("\n"), JSON.stringify(all("SELECT * FROM audit_logs")), JSON.stringify(all("SELECT * FROM connected_app_runs")), JSON.stringify(all("SELECT * FROM connected_apps")), JSON.stringify(all("SELECT * FROM connected_app_rules"))].join("\n");
    for (const s of [AUTH, SCRIPT, TOKEN, "SECRET-0123456789"]) expect(everything, s).not.toContain(s);
    const stored = one<{ auth_id_enc: string; script_id_enc: string }>("SELECT auth_id_enc, script_id_enc FROM connected_apps");
    expect(stored.auth_id_enc).not.toContain("auth-");
    expect(stored.script_id_enc).toBeTruthy();
  });

  it("organization B sees nothing of A's connection, cannot retry A's runs, and the connection is never used for B's events", async () => {
    const { fake, owner } = await setup();
    await ready(fake, owner, ["task.created"]);
    await post(t.app, "/api/integrations/apps/test", { app: "sheets" }, owner);
    const runId = one<{ id: string }>("SELECT id FROM connected_app_runs").id;
    t.db.prepare("UPDATE connected_app_runs SET status = 'failed'").run();
    const ownerB = await signUpWithOrg(t.app, "b@example.com", "Beta");
    expect((await apps(ownerB)).body.data.apps.map((a: { status: string }) => a.status)).toEqual(["not_connected", "not_connected"]);
    expect((await get(t.app, "/api/integrations/apps/runs", ownerB)).body.data).toEqual([]);
    expect((await post(t.app, `/api/integrations/apps/runs/${runId}/retry`, undefined, ownerB)).status).toBe(404);
    expect(one<{ status: string }>("SELECT status FROM connected_app_runs").status).toBe("failed");
    expect(code(await put(ownerB, "/api/integrations/apps/rules", { app: "sheets", enabled: true }))).toBe("not_connected");
    expect(code(await put(ownerB, "/api/integrations/apps/connection", { app: "sheets", authId: AUTH }))).toBe("connection_not_found");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2_000 });
    await post(t.app, "/api/tasks", { title: "Beta task" }, ownerB);
    vi.setSystemTime(Date.now() + 5_000);
    const before = fake.runs.length;
    await t.tick.run();
    expect(fake.runs.length).toBe(before); // nothing of B's reached A's sheet
  });

  it("finished runs older than 90 days go with their events; waiting ones stay", async () => {
    const { orgId: org } = await setup();
    const ins = t.db.prepare("INSERT INTO connected_app_runs (id, organization_id, app, event_type, status, payload_json, is_test, created_at) VALUES (?, ?, 'sheets', 'task.created', ?, '{}', 0, ?)");
    const old = "2026-01-01T00:00:00.000Z";
    for (const s of ["succeeded", "failed", "unconfirmed", "pending", "retrying"]) ins.run(`r-${s}`, org, s, old);
    ins.run("r-new", org, "succeeded", "2026-12-09T00:00:00.000Z");
    expect(pruneHistory(t.db, new Date("2026-12-10T00:00:00.000Z")).appRuns).toBe(3);
    expect(all<{ id: string }>("SELECT id FROM connected_app_runs ORDER BY id").map((r) => r.id)).toEqual(["r-new", "r-pending", "r-retrying"]);
  });
});
