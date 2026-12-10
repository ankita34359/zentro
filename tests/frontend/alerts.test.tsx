// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { envelope, HEALTH_OK, json, ME_READY, renderApp, setMe, stubFetch, stubMatchMedia } from "./helpers";

beforeEach(() => stubMatchMedia(false));
const withCaps = (caps: Record<string, string[]>) => ({ ...ME_READY, roles: [{ key: "x", name: "Some Role" }], capabilities: caps });
const ADMIN = { "integrations.view": ["all_in_scope"], "integrations.manage": ["all_in_scope"] };
const VIEW = (over: Record<string, unknown> = {}) => ({
  connected: true, setting: { name: "M91_SEND_URL", set: true },
  events: [{ key: "kpi_critical", label: "A KPI goes critical", description: "d1", enabled: false }, { key: "objective_at_risk", label: "An objective becomes at risk", description: "d2", enabled: true }, { key: "task_overdue", label: "A task is overdue", description: "d3", enabled: false }],
  options: [{ key: "acknowledge", label: "Acknowledge" }, { key: "needs_help", label: "Needs help" }, { key: "snooze", label: "Snooze 24h" }],
  limits: { dailyMax: 20, dedupeHours: 24, snoozeHours: 24, timeoutSeconds: 8, maxAttempts: 4 }, callbackReady: true, sentToday: 3, ...over,
});
const ROW = (over: Record<string, unknown> = {}) => ({ id: "a1", at: "2026-11-24T10:00:00.000Z", event: "task_overdue", eventLabel: "A task is overdue", title: "Task overdue: Send the Acme contract", link: "/my-work/tasks?task=t1", status: "answered", statusLabel: "Answered", note: null, attempts: 1, decision: "Needs help", decidedBy: "Priya", decidedAt: "2026-11-24T10:05:00.000Z", snoozedUntil: null, isTest: false, ...over });
const STATUS = { viaSocket: { connected: false, status: "Not connected", settings: [] }, automations: { webhook: { configured: false, enabled: false }, endpoints: 0 }, planned: [{ name: "Notification channels (8.5)", note: "Not built." }], steps: [], note: "n", events: [] };
const server = (view: unknown, history: unknown[], extra: (url: string, init?: RequestInit) => Response | undefined = () => undefined) => stubFetch((url, init) => {
  const e = extra(url, init);
  if (e) return e;
  const m = init?.method ?? "GET";
  if (m === "GET" && url === "/api/integrations/alerts") return envelope(view);
  if (m === "GET" && url === "/api/integrations/alerts/history?limit=50") return envelope(history);
  if (m === "GET" && url === "/api/integrations/status") return envelope(STATUS);
  if (m === "GET" && url === "/api/integrations/apps") return envelope({ viaSocketConfigured: false, apps: [], columns: [], limits: { sheetsPerHour: 300, emailsPerDay: 100, maxAttempts: 6, retryMinutes: [1, 5], maxRecipients: 10 } });
  if (m === "GET" && url === "/api/integrations/apps/runs") return envelope([]);
  if (m === "GET" && url.startsWith("/api/integrations/")) return envelope(url.endsWith("webhooks") ? { configured: false, enabled: false, host: null, secretSet: false, secretCreatedAt: null, events: [], limits: { timeoutSeconds: 8, maxPayloadBytes: 16384, maxAttempts: 6, retryMinutes: [1] }, signing: { header: "h", algorithm: "a", how: "x" } } : []);
  if (url === "/api/notifications") return envelope({ notifications: [], unreadCount: 0, nextCursor: null });
  return json(HEALTH_OK);
});

describe("M91 card (batch M)", () => {
  it("without the server setting it says 'M91 is not connected', never shows an address, and its switches and tests are disabled", async () => {
    setMe(withCaps(ADMIN));
    server(VIEW({ connected: false, setting: { name: "M91_SEND_URL", set: false }, events: VIEW().events.map((e) => ({ ...e, enabled: false })) }), []);
    renderApp("/integrations");
    const card = await screen.findByLabelText("M91 alerts");
    expect(await within(card).findByText("M91 is not connected.")).toBeTruthy();
    expect(within(card).getAllByText("Not connected").length).toBeGreaterThanOrEqual(1);
    expect(within(card).getByText("Not set")).toBeTruthy();
    for (const cb of within(card).getAllByRole("checkbox")) expect((cb as HTMLInputElement).matches(":disabled")).toBe(true); // disabled by the fieldset around the switches
    expect((within(card).getByRole("button", { name: /Send test alert/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(card).getByRole("button", { name: /Test the connection/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(card).getByText("No alert has been raised yet.")).toBeTruthy();
    expect(card.textContent).not.toMatch(/https?:\/\//);
  });

  it("connected: one switch per event (off by default), the two tests say what they do, and the history shows time, event, record, status and decision", async () => {
    setMe(withCaps(ADMIN));
    const f = server(VIEW(), [ROW(), ROW({ id: "a2", status: "suppressed", statusLabel: "Not sent", note: "Already alerted for this in the last 24 hours.", decision: null, decidedBy: null, decidedAt: null })], (url, init) => {
      if (url === "/api/integrations/alerts" && init?.method === "PUT") return envelope(VIEW());
      if (url === "/api/integrations/alerts/test-connection") return envelope({ ok: true, status: 200 });
      if (url === "/api/integrations/alerts/test") return envelope(ROW({ title: "[TEST] Zentro test alert", status: "sent", statusLabel: "Sent, no answer yet", decision: null, isTest: true }));
      return undefined;
    });
    renderApp("/integrations");
    const card = await screen.findByLabelText("M91 alerts");
    expect(await within(card).findByText("Connected")).toBeTruthy();
    await userEvent.click(within(card).getByRole("checkbox", { name: /A task is overdue/ }));
    await waitFor(() => expect(f.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === "PUT" && JSON.parse(String((c[1] as RequestInit).body)).events?.task_overdue === true)).toBe(true));
    await userEvent.click(within(card).getByRole("button", { name: /Test the connection/ }));
    expect(await within(card).findByText(/M91 answered \(200\)\. Nothing was sent to anyone's phone\./)).toBeTruthy();
    await userEvent.click(within(card).getByRole("button", { name: /Send test alert/ }));
    expect(await within(card).findByText(/A real test alert was sent\. It is marked \[TEST\]\./)).toBeTruthy();
    const table = within(card).getByRole("table", { name: "Alert history" });
    expect(within(table).getAllByText("Task overdue: Send the Acme contract")[0]!.getAttribute("href")).toBe("/my-work/tasks?task=t1");
    expect(within(table).getByText("Needs help (Priya)")).toBeTruthy();
    expect(within(table).getByText("Already alerted for this in the last 24 hours.")).toBeTruthy();
  });

  it("a person who may only view sees the history but cannot test or switch anything", async () => {
    setMe(withCaps({ "integrations.view": ["all_in_scope"] }));
    server(VIEW(), [ROW()]);
    renderApp("/integrations");
    const card = await screen.findByLabelText("M91 alerts");
    expect(await within(card).findByRole("table", { name: "Alert history" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: /Send test alert/ })).toBeNull();
    expect(within(card).queryByRole("button", { name: /Test the connection/ })).toBeNull();
    for (const cb of within(card).getAllByRole("checkbox")) expect((cb as HTMLInputElement).matches(":disabled")).toBe(true); // disabled by the fieldset around the switches
  });
});
