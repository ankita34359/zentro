import type { Request, Response } from "express";
import { z } from "zod";
import { sendData } from "../../http/envelope.js";
import type { RouteRegistry } from "../../http/registry.js";
import { unauthenticated } from "../../lib/errors.js";
import { authOf } from "../auth/guards.js";
import type { PermissionService } from "../permissions/service.js";
import type { AlertService } from "./service.js";

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid }).strict();

/** The address this app was reached at (for the callback address), only from an administrator's own request: https/http, a host name, an optional port. */
function publicBase(req: Request): string | null {
  const host = req.get("host") ?? "";
  const base = `${req.protocol}://${host}`;
  return /^https?:\/\/[A-Za-z0-9.-]{1,120}(:\d{1,5})?$/.test(base) ? base : null;
}

/** M91 alerts: the settings and history (administrators), the alert decision shown on a record, and the public callback (a one-time token). */
export function registerAlertRoutes(registry: RouteRegistry, deps: { permissions: PermissionService; alerts: AlertService }): void {
  const { permissions, alerts } = deps;
  const me = (res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const a = authOf(res);
    if (!a) throw unauthenticated();
    return { a, r: String(res.locals.requestId ?? ""), c: permissions.capsOf(res, a) };
  };
  registry.add({
    method: "get", path: "/api/integrations/alerts", access: { kind: "permission", key: "integrations.view" },
    summary: "The M91 alert settings: whether M91 is connected (the server setting is present: yes or no, never its value), the three alert events and their switches (off by default), the limits and whether the callback address is known",
    handler: (_req, res) => { const { a, r } = me(res); sendData(res, alerts.get(a, r)); },
  });
  registry.add({
    method: "put", path: "/api/integrations/alerts", access: { kind: "permission", key: "integrations.manage" },
    summary: "Switch alert events on or off: `{events: {kpi_critical?, objective_at_risk?, task_overdue?: bool}}`. Switching on needs M91 connected (409 m91_not_connected); only what happens after the switch is alerted. Audited",
    schema: { body: z.object({ events: z.record(z.string().max(40), z.boolean()).refine((o) => Object.keys(o).length <= 10, "Too many events").optional() }).strict() },
    handler: (req, res, v) => { const { a, r, c } = me(res); sendData(res, alerts.save(a, r, c, v.body as { events?: Record<string, boolean> }, publicBase(req))); },
  });
  registry.add({
    method: "post", path: "/api/integrations/alerts/test", access: { kind: "permission", key: "integrations.manage" },
    summary: "Send a REAL test alert with a clearly marked title (\"[TEST] Zentro test alert\"): one attempt. 5 in 10 minutes. Audited",
    handler: async (req, res) => { const { a, r, c } = me(res); sendData(res, await alerts.sendTest(a, r, c, publicBase(req))); },
  });
  registry.add({
    method: "post", path: "/api/integrations/alerts/test-connection", access: { kind: "permission", key: "integrations.manage" },
    summary: "Test the connection to M91 with a request that has NO title: nothing is sent to anyone's phone. Audited",
    handler: async (_req, res) => { const { a, r, c } = me(res); sendData(res, await alerts.testConnection(a, r, c)); },
  });
  registry.add({
    method: "get", path: "/api/integrations/alerts/history", access: { kind: "permission", key: "integrations.view" },
    summary: "The alert history, newest first (`?limit` up to 200): time, event, record, status, decision. Alerts that were looked at but not sent say why. Never an address or a token",
    schema: { query: z.object({ limit: z.string().max(3).regex(/^\d{1,3}$/).optional() }).strict() },
    handler: (_req, res, v) => { const { a, r } = me(res); sendData(res, alerts.history(a, r, Number((v.query as { limit?: string }).limit ?? 50))); },
  });
  registry.add({
    method: "get", path: "/api/alerts/for/:type/:id", access: { kind: "baseline" }, takesEntityId: true,
    summary: "The M91 alerts sent for one record (an objective, a KPI or a task) and the decision on each. Shown to anyone who may see the record; 404 otherwise",
    schema: { params: z.object({ type: z.enum(["objective", "kpi", "task"]), id: uuid }).strict() },
    handler: (_req, res, v) => { const { a, r, c } = me(res); const p = v.params as { type: string; id: string }; sendData(res, alerts.forRecord(a, r, c, p.type, p.id)); },
  });
  registry.add({
    method: "post", path: "/api/alerts/callback/:id",
    access: { kind: "public", why: "called by M91 with the alert's one-time token (?token=, Authorization: Bearer or X-Zentro-Token); the token, not a session, authenticates it, it is spent by the first decision, and the alert's own row decides the organization" },
    summary: "M91's answer to one alert: `{decision: Acknowledge|Needs help|Snooze 24h, responder?}`. 401 for a wrong or already used token, 400 for another decision, 429 beyond a few a minute. Audited without the token. Snooze pauses the same alert for 24 hours",
    schema: { params: idParams, query: z.object({ token: z.string().max(100).optional() }).strict(), body: z.record(z.string().max(40), z.union([z.string().max(200), z.number().min(-1e12).max(1e12), z.boolean(), z.null()])).refine((o) => Object.keys(o).length <= 10, "Too many fields") },
    handler: (req: Request, res: Response, v) => {
      res.setHeader("Cache-Control", "no-store");
      const header = req.headers.authorization;
      const token = (v.query as { token?: string }).token ?? (header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : typeof req.headers["x-zentro-token"] === "string" ? req.headers["x-zentro-token"] : undefined);
      sendData(res, alerts.callback((v.params as { id: string }).id, token, req.ip ?? "unknown", String(res.locals.requestId ?? ""), v.body as { decision?: unknown; responder?: unknown }), 200);
    },
  });
}
