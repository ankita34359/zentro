import { api } from "./api";

export type AppKey = "sheets" | "gmail";
export interface AppView {
  app: AppKey; name: string; connected: boolean; status: "connected" | "expired" | "not_connected"; accountLabel: string | null; enabled: boolean; targetReady: boolean;
  target: { spreadsheetName?: string; tabName?: string; recipientCount?: number; recipients?: string[]; subjectPrefix?: string } | null;
  events: { type: string; description: string; enabled: boolean }[];
}
export interface AppsOverview {
  viaSocketConfigured: boolean; columns: string[]; apps: AppView[];
  limits: { sheetsPerHour: number; emailsPerDay: number; maxAttempts: number; retryMinutes: number[]; maxRecipients: number };
}
export interface RunView { id: string; at: string; app: AppKey; eventType: string; status: string; attempts: number; error: string | null; detail: string | null; isTest: boolean; nextAttemptAt: string | null }
export interface ConnectStart { embedToken: string; serviceId: string; actionId: string; authId?: string }
export interface OptionList { options: { label: string; value: string }[]; hasMore: boolean; paginate: string | null; message?: string }

export const getApps = () => api<AppsOverview>("/api/integrations/apps");
export const listAppRuns = () => api<RunView[]>("/api/integrations/apps/runs?limit=50");
export const startConnect = (app: AppKey) => api<ConnectStart>("/api/integrations/apps/connect", { method: "POST", body: { app } });
export const saveConnection = (app: AppKey, authId: string) => api<AppView>("/api/integrations/apps/connection", { method: "PUT", body: { app, authId } });
export const disconnectApp = (app: AppKey) => api<{ disconnected: true }>(`/api/integrations/apps/connection?app=${app}`, { method: "DELETE" });
export const appOptions = (app: AppKey, q: { field: "spreadsheet" | "tab"; spreadsheetId?: string; search?: string }) => {
  const p = new URLSearchParams({ app, field: q.field });
  if (q.spreadsheetId) p.set("spreadsheetId", q.spreadsheetId);
  if (q.search) p.set("search", q.search);
  return api<OptionList>(`/api/integrations/apps/options?${p.toString()}`);
};
export const saveTarget = (app: AppKey, b: { spreadsheetId?: string; spreadsheetName?: string; tabId?: string; recipients?: string[]; subjectPrefix?: string }) => api<AppView>("/api/integrations/apps/target", { method: "PUT", body: { app, ...b } });
export const saveRules = (app: AppKey, b: { enabled?: boolean; events?: Record<string, boolean> }) => api<AppView>("/api/integrations/apps/rules", { method: "PUT", body: { app, ...b } });
export const testApp = (app: AppKey) => api<RunView>("/api/integrations/apps/test", { method: "POST", body: { app } });
export const retryRun = (id: string) => api<RunView>(`/api/integrations/apps/runs/${id}/retry`, { method: "POST" });
