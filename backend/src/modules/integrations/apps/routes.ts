import { z } from "zod";
import { sendData } from "../../../http/envelope.js";
import type { RouteRegistry } from "../../../http/registry.js";
import { unauthenticated } from "../../../lib/errors.js";
import { authOf } from "../../auth/guards.js";
import type { PermissionService } from "../../permissions/service.js";
import type { Response } from "express";
import type { ConnectedAppsService } from "./service.js";

const app = z.enum(["sheets", "gmail"]);
const uuid = z.string().uuid();

/** Connected apps (Google Sheets, Gmail) run through viaSocket: connect, choose, switch events on, test, the run log. Administrators change; viewers read. */
export function registerConnectedAppRoutes(registry: RouteRegistry, deps: { permissions: PermissionService; apps: ConnectedAppsService }): void {
  const { permissions, apps } = deps;
  const me = (res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const a = authOf(res);
    if (!a) throw unauthenticated();
    return { a, r: String(res.locals.requestId ?? ""), c: permissions.capsOf(res, a) };
  };
  registry.add({
    method: "get", path: "/api/integrations/apps", access: { kind: "permission", key: "integrations.view" },
    summary: "Connected apps: whether viaSocket is set up on the server (yes or no only), and for Google Sheets and Gmail whether connected, the account name, what was chosen (names only, never an id), the event switches. Never a token, a connection id or a run id",
    handler: async (_req, res) => { const { a, r } = me(res); sendData(res, await apps.overview(a, r)); },
  });
  registry.add({
    method: "get", path: "/api/integrations/apps/runs", access: { kind: "permission", key: "integrations.view" },
    summary: "The run log of connected apps, newest first (`?limit` up to 200): time, app, event, result, attempts, a short reason. Never what was sent or any id",
    schema: { query: z.object({ limit: z.string().max(3).regex(/^\d{1,3}$/).optional() }).strict() },
    handler: (_req, res, v) => { const { a, r } = me(res); sendData(res, apps.runs(a, r, Number((v.query as { limit?: string }).limit ?? 50))); },
  });
  registry.add({
    method: "post", path: "/api/integrations/apps/runs/:id/retry", access: { kind: "permission", key: "integrations.manage" }, takesEntityId: true,
    summary: "Send a failed or unconfirmed run again (only because a person decided so). Audited",
    schema: { params: z.object({ id: uuid }).strict() },
    handler: (_req, res, v) => { const { a, r, c } = me(res); sendData(res, apps.retry(a, r, c, (v.params as { id: string }).id)); },
  });
  registry.add({
    method: "post", path: "/api/integrations/apps/connect", access: { kind: "permission", key: "integrations.manage" },
    summary: "Start connecting an app: returns the short token and the app's service id for viaSocket's Connect popup (and the connection id only when an expired connection is to be reconnected in place). 60 in 10 minutes at most (the page asks once per app when it opens, so the popup can open straight on the click)",
    schema: { body: z.object({ app }).strict() },
    handler: async (_req, res, v) => { const { a, r, c } = me(res); sendData(res, await apps.connectStart(a, r, c, (v.body as { app: string }).app)); },
  });
  registry.add({
    method: "put", path: "/api/integrations/apps/connection", access: { kind: "permission", key: "integrations.manage" },
    summary: "After the popup: `{app, authId}`. Saved (encrypted) only if viaSocket lists it as this organization's connection to this app. Audited",
    schema: { body: z.object({ app, authId: z.string().min(3).max(200) }).strict() },
    handler: async (_req, res, v) => { const { a, r, c } = me(res); const b = v.body as { app: string; authId: string }; sendData(res, await apps.saveConnection(a, r, c, b.app, b.authId)); },
  });
  registry.add({
    method: "delete", path: "/api/integrations/apps/connection", access: { kind: "permission", key: "integrations.manage" },
    summary: "Disconnect an app (`?app=sheets|gmail`): its flow is switched off and the connection removed at viaSocket first, then it is forgotten here. Audited",
    schema: { query: z.object({ app }).strict() },
    handler: async (_req, res, v) => { const { a, r, c } = me(res); sendData(res, await apps.disconnect(a, r, c, (v.query as { app: string }).app)); },
  });
  registry.add({
    method: "get", path: "/api/integrations/apps/options", access: { kind: "permission", key: "integrations.manage" },
    summary: "The lists viaSocket offers for Google Sheets: `?app=sheets&field=spreadsheet` or `?app=sheets&field=tab&spreadsheetId=…`, with optional `search` and `paginate`",
    schema: { query: z.object({ app, field: z.enum(["spreadsheet", "tab"]), spreadsheetId: z.string().max(200).optional(), search: z.string().max(100).optional(), paginate: z.string().max(2000).optional() }).strict() },
    handler: async (_req, res, v) => { const { a, r, c } = me(res); const q = v.query as { app: string; field: string; spreadsheetId?: string; search?: string; paginate?: string }; sendData(res, await apps.options(a, r, c, q.app, q)); },
  });
  registry.add({
    method: "put", path: "/api/integrations/apps/target", access: { kind: "permission", key: "integrations.manage" },
    summary: "Choose where things go, once after connecting. Sheets: `{app: sheets, spreadsheetId, spreadsheetName?, tabId}` (row 1 of the sheet needs the headings Time, Event, Entity name, Entity id, Detail). Gmail: `{app: gmail, recipients: up to 10 addresses, subjectPrefix?}`. Audited without ids or addresses",
    schema: { body: z.object({ app, spreadsheetId: z.string().min(3).max(200).optional(), spreadsheetName: z.string().max(200).optional(), tabId: z.string().min(1).max(200).optional(), recipients: z.array(z.string().max(200)).max(20).optional(), subjectPrefix: z.string().max(80).optional() }).strict() },
    handler: async (_req, res, v) => { const { a, r, c } = me(res); const b = v.body as { app: string; spreadsheetId?: string; spreadsheetName?: string; tabId?: string; recipients?: string[]; subjectPrefix?: string }; sendData(res, await apps.saveTarget(a, r, c, b.app, b)); },
  });
  registry.add({
    method: "put", path: "/api/integrations/apps/rules", access: { kind: "permission", key: "integrations.manage" },
    summary: "Switch the app on or off and choose events: `{app, enabled?, events?: {type: bool}}`. Only events after a switch is turned on are sent. Audited",
    schema: { body: z.object({ app, enabled: z.boolean().optional(), events: z.record(z.string().max(60), z.boolean()).refine((o) => Object.keys(o).length <= 40, "Too many events").optional() }).strict() },
    handler: (_req, res, v) => { const { a, r, c } = me(res); const b = v.body as { app: string; enabled?: boolean; events?: Record<string, boolean> }; sendData(res, apps.saveRules(a, r, c, b.app, b)); },
  });
  registry.add({
    method: "post", path: "/api/integrations/apps/test", access: { kind: "permission", key: "integrations.manage" },
    summary: "Send a test now (one row labelled as a test, or one email): one attempt, no retries, in the log. 10 in 10 minutes at most. Audited",
    schema: { body: z.object({ app }).strict() },
    handler: async (_req, res, v) => { const { a, r, c } = me(res); sendData(res, await apps.test(a, r, c, (v.body as { app: string }).app)); },
  });
}
