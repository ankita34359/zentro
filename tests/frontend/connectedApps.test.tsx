// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { envelope, HEALTH_OK, json, ME_READY, renderApp, setMe, stubFetch, stubMatchMedia } from "./helpers";

const connectMock = vi.hoisted(() => vi.fn());
vi.mock("viasocket-apps/browser", () => ({
  connect: connectMock,
  loadConnectScript: () => Promise.resolve(),
  ViaSocketConnectError: class extends Error { code: string; constructor(code: string) { super(code); this.code = code; } },
}));

beforeEach(() => { stubMatchMedia(false); connectMock.mockReset(); });
const withCaps = (caps: Record<string, string[]>) => ({ ...ME_READY, roles: [{ key: "x", name: "Some Role" }], capabilities: caps });
const ADMIN = { "integrations.view": ["all_in_scope"], "integrations.manage": ["all_in_scope"] };
const EVENTS = [{ type: "task.created", description: "A task was created.", enabled: false }, { type: "kpi.threshold", description: "A KPI crossed a threshold.", enabled: false }];
const app = (over: Record<string, unknown> = {}) => ({ app: "sheets", name: "Google Sheets", connected: false, status: "not_connected", accountLabel: null, enabled: false, targetReady: false, target: null, events: EVENTS, ...over });
const mail = (over: Record<string, unknown> = {}) => app({ app: "gmail", name: "Email (Gmail)", ...over });
const OVERVIEW = (apps: unknown[], configured = true) => ({ viaSocketConfigured: configured, columns: ["Time", "Event", "Entity name", "Entity id", "Detail"], apps, limits: { sheetsPerHour: 300, emailsPerDay: 100, maxAttempts: 6, retryMinutes: [1, 5, 30, 120, 360], maxRecipients: 10 } });
const STATUS = { viaSocket: { connected: false, status: "Not connected", settings: [] }, automations: { webhook: { configured: false, enabled: false }, endpoints: 0 }, planned: [], steps: [], note: "n", events: [] };
const WEBHOOK = { configured: false, enabled: false, host: null, secretSet: false, secretCreatedAt: null, events: [], limits: { timeoutSeconds: 8, maxPayloadBytes: 16384, maxAttempts: 6, retryMinutes: [1] }, signing: { header: "h", algorithm: "a", how: "x" } };
const RUN = (over: Record<string, unknown> = {}) => ({ id: "r1", at: "2026-12-10T10:00:00.000Z", app: "sheets", eventType: "task.created", status: "succeeded", attempts: 1, error: null, detail: null, isTest: false, nextAttemptAt: null, ...over });

interface Sent { url: string; method: string; body: unknown }
function server(state: { overview: unknown; runs?: unknown[] }, extra: (url: string, init?: RequestInit) => Response | undefined = () => undefined) {
  const sent: Sent[] = [];
  stubFetch((url, init) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") sent.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const e = extra(url, init);
    if (e) return e;
    if (url === "/api/integrations/apps") return envelope(state.overview);
    if (url.startsWith("/api/integrations/apps/runs")) return envelope(state.runs ?? []);
    if (url === "/api/integrations/apps/connection" && method === "PUT") return envelope(app({ connected: true, status: "connected", accountLabel: "tester@example.com" }));
    if (url === "/api/integrations/apps/connect") return envelope({ embedToken: "tok", serviceId: "rowSVC", actionId: "rowACT" });
    if (url === "/api/integrations/status") return envelope(STATUS);
    if (url === "/api/integrations/webhooks") return envelope(WEBHOOK);
    if (url.startsWith("/api/integrations/deliveries") || url === "/api/integrations/endpoints") return envelope([]);
    if (url === "/api/notifications") return envelope({ notifications: [], unreadCount: 0, nextCursor: null });
    return json(HEALTH_OK);
  });
  return sent;
}
const card = async (name: string) => within(await screen.findByLabelText(name));

describe("Connected apps (batch O)", () => {
  it("says so plainly when the server has no viaSocket settings, and offers nothing to click", async () => {
    setMe(withCaps(ADMIN));
    server({ overview: OVERVIEW([app(), mail()], false) });
    renderApp("/integrations");
    expect(await screen.findByText(/viaSocket is not set up on this server yet/)).toBeTruthy();
    expect((await (await card("Google Sheets")).findByRole("button", { name: "Connect Google Sheets" })).hasAttribute("disabled")).toBe(true);
  });

  it("Connect opens viaSocket's popup with the token and the action, then saves only the connection id the popup returns", async () => {
    setMe(withCaps(ADMIN));
    const sent = server({ overview: OVERVIEW([app(), mail()]) });
    connectMock.mockResolvedValue({ authId: "auth-from-popup", serviceId: "rowSVC", connection: {} });
    renderApp("/integrations");
    const sheets = await card("Google Sheets");
    const btn = await sheets.findByRole("button", { name: "Connect Google Sheets" });
    await waitFor(() => expect(btn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(btn);
    await waitFor(() => expect(connectMock).toHaveBeenCalled());
    expect(connectMock.mock.calls[0]![0]).toMatchObject({ embedToken: "tok", serviceId: "rowSVC", actions: ["rowACT"], skipActionSelection: true });
    await waitFor(() => expect(sent.find((s) => s.method === "PUT")).toBeTruthy());
    expect(sent.find((s) => s.method === "PUT")).toMatchObject({ url: "/api/integrations/apps/connection", body: { app: "sheets", authId: "auth-from-popup" } });
    expect(await sheets.findByText("Google Sheets is connected.")).toBeTruthy();
  });

  it("closing the popup is not an error", async () => {
    setMe(withCaps(ADMIN));
    const sent = server({ overview: OVERVIEW([app(), mail()]) });
    const { ViaSocketConnectError } = await import("viasocket-apps/browser");
    connectMock.mockRejectedValue(new ViaSocketConnectError("closed", "x", "closed"));
    renderApp("/integrations");
    const btn = await (await card("Email (Gmail)")).findByRole("button", { name: "Connect Email (Gmail)" });
    await waitFor(() => expect(btn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(btn);
    expect(await screen.findByText(/sign-in window was closed/)).toBeTruthy();
    expect((await card("Email (Gmail)")).queryByRole("alert")).toBeNull();
    expect(sent.filter((s) => s.method === "PUT")).toHaveLength(0);
  });

  it("a connected sheet: pick the spreadsheet and the sheet from viaSocket's lists, a missing-headings answer is shown in words, then events can be switched on and a test sent", async () => {
    setMe(withCaps(ADMIN));
    let ready = false;
    const sent = server({ overview: undefined }, (url, init) => {
      if (url === "/api/integrations/apps") return envelope(OVERVIEW([app({ connected: true, status: "connected", accountLabel: "tester@example.com", targetReady: ready, target: ready ? { spreadsheetName: "Sales log", tabName: "Sheet1" } : null }), mail()]));
      if (url.startsWith("/api/integrations/apps/options?app=sheets&field=spreadsheet")) return envelope({ options: [{ label: "Sales log", value: "sid1" }], hasMore: false, paginate: null });
      if (url.startsWith("/api/integrations/apps/options?app=sheets&field=tab")) return envelope({ options: [{ label: "Sheet1", value: "0" }], hasMore: false, paginate: null });
      if (url === "/api/integrations/apps/target" && init?.method === "PUT") {
        if (!ready && !(globalThis as { __second?: boolean }).__second) { (globalThis as { __second?: boolean }).__second = true; return json({ error: { code: "headings_missing", message: "Row 1 of that sheet must contain these headings: Time, Event. Missing: Detail." } }, 400); }
        ready = true; return envelope(app({ connected: true, status: "connected", targetReady: true }));
      }
      if (url === "/api/integrations/apps/test") return envelope(RUN({ id: "t1", isTest: true, eventType: "test.ping" }));
      if (url === "/api/integrations/apps/rules") return envelope(app({ connected: true, status: "connected", targetReady: true }));
      return undefined;
    });
    renderApp("/integrations");
    const sheets = await card("Google Sheets");
    expect(await sheets.findByText("tester@example.com")).toBeTruthy();
    // nothing can be switched on before a target is chosen
    expect((await sheets.findByLabelText(/task\.created/)).matches(":disabled")).toBe(true);
    await userEvent.selectOptions(await sheets.findByLabelText("Spreadsheet"), "sid1");
    await userEvent.selectOptions(await sheets.findByLabelText("Sheet (tab)"), "0");
    await userEvent.click(sheets.getByRole("button", { name: "Use this sheet" }));
    expect(await sheets.findByText(/must contain these headings/)).toBeTruthy();
    await userEvent.click(sheets.getByRole("button", { name: "Use this sheet" }));
    expect(await sheets.findByText("Sales log")).toBeTruthy();
    expect(sent.filter((s) => s.url.endsWith("/apps/target"))[1]!.body).toEqual({ app: "sheets", spreadsheetId: "sid1", spreadsheetName: "Sales log", tabId: "0" });
    await userEvent.click(await sheets.findByLabelText(/task\.created/));
    await waitFor(() => expect(sent.find((s) => s.url.endsWith("/apps/rules"))).toBeTruthy());
    expect(sent.find((s) => s.url.endsWith("/apps/rules"))!.body).toEqual({ app: "sheets", events: { "task.created": true } });
    await userEvent.click(sheets.getByRole("button", { name: "Switch Google Sheets on" }));
    await waitFor(() => expect(sent.filter((s) => s.url.endsWith("/apps/rules"))).toHaveLength(2));
    expect(sent.filter((s) => s.url.endsWith("/apps/rules"))[1]!.body).toEqual({ app: "sheets", enabled: true });
    await userEvent.click(sheets.getByRole("button", { name: "Send a test row" }));
    expect(await sheets.findByText(/Test sent/)).toBeTruthy();
    delete (globalThis as { __second?: boolean }).__second;
  });

  it("email: addresses are split and sent; disconnect asks first", async () => {
    setMe(withCaps(ADMIN));
    const sent = server({ overview: OVERVIEW([app(), mail({ connected: true, status: "connected", accountLabel: "mailer@example.com" })]) }, (url, init) => (url === "/api/integrations/apps/target" && init?.method === "PUT" ? envelope(mail({ connected: true, status: "connected", targetReady: true, target: { recipientCount: 2, recipients: ["a@example.com", "b@example.com"], subjectPrefix: "[Zentro]" } })) : url === "/api/integrations/apps/connection?app=gmail" && init?.method === "DELETE" ? envelope({ disconnected: true }) : undefined));
    renderApp("/integrations");
    const m = await card("Email (Gmail)");
    await userEvent.type(await m.findByLabelText("Send emails to"), "a@example.com, b@example.com;");
    await userEvent.click(m.getByRole("button", { name: "Save addresses" }));
    await waitFor(() => expect(sent.find((s) => s.url.endsWith("/apps/target"))).toBeTruthy());
    expect(sent.find((s) => s.url.endsWith("/apps/target"))!.body).toEqual({ app: "gmail", recipients: ["a@example.com", "b@example.com"], subjectPrefix: "[Zentro]" });
    await userEvent.click(m.getByRole("button", { name: /Disconnect/ }));
    expect(sent.some((s) => s.method === "DELETE")).toBe(false); // asks first
    await userEvent.click(await m.findByRole("button", { name: "Yes, disconnect" }));
    await waitFor(() => expect(sent.some((s) => s.method === "DELETE" && s.url === "/api/integrations/apps/connection?app=gmail")).toBe(true));
  });

  it("an expired connection offers Reconnect; the log explains failures in words and offers 'Send again' for a run that may or may not have been written", async () => {
    setMe(withCaps(ADMIN));
    const sent = server({ overview: OVERVIEW([app({ connected: true, status: "expired", accountLabel: "tester@example.com" }), mail()]), runs: [RUN({ id: "r2", status: "unconfirmed", error: "no_answer", attempts: 2 }), RUN({ id: "r3", status: "failed", error: "connection_lost", detail: null }), RUN()] }, (url) => (url === "/api/integrations/apps/runs/r2/retry" ? envelope(RUN({ id: "r2", status: "pending" })) : undefined));
    renderApp("/integrations");
    expect(await (await card("Google Sheets")).findByRole("button", { name: "Reconnect Google Sheets" })).toBeTruthy();
    const log = within(await screen.findByRole("table", { name: "Connected apps log" }));
    expect(log.getByText(/may or may not have been written/)).toBeTruthy();
    expect(log.getByText(/no longer valid/)).toBeTruthy();
    expect(log.getByText("Done")).toBeTruthy();
    await userEvent.click(log.getAllByRole("button", { name: "Send again" })[0]!);
    await waitFor(() => expect(sent.some((s) => s.url === "/api/integrations/apps/runs/r2/retry")).toBe(true));
  });

  it("a person who may only view sees the state and the log but no button that changes anything", async () => {
    setMe(withCaps({ "integrations.view": ["all_in_scope"] }));
    server({ overview: OVERVIEW([app({ connected: true, status: "connected", accountLabel: "tester@example.com", targetReady: true, target: { spreadsheetName: "Sales log", tabName: "Sheet1" } }), mail()]), runs: [RUN({ status: "failed", error: "rejected" })] });
    renderApp("/integrations");
    const sheets = await card("Google Sheets");
    expect(await sheets.findByText(/Rows go to "Sales log"/)).toBeTruthy();
    expect(sheets.queryByRole("button", { name: /Disconnect|Switch|test/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Connect / })).toBeNull();
  });
});
