import { api } from "./api";

export interface AlertsView {
  connected: boolean;
  setting: { name: "M91_SEND_URL"; set: boolean };
  events: { key: string; label: string; description: string; enabled: boolean }[];
  options: { key: string; label: string }[];
  limits: { dailyMax: number; dedupeHours: number; snoozeHours: number; timeoutSeconds: number; maxAttempts: number };
  callbackReady: boolean;
  sentToday: number;
}
export interface AlertHistoryRow { id: string; at: string; event: string; eventLabel: string; title: string; link: string | null; status: string; statusLabel: string; note: string | null; attempts: number; decision: string | null; decidedBy: string | null; decidedAt: string | null; snoozedUntil: string | null; isTest: boolean }
export interface RecordAlert { id: string; at: string; title: string; status: string; decision: string | null; decidedBy: string | null; decidedAt: string | null; snoozedUntil: string | null }

export const getAlerts = () => api<AlertsView>("/api/integrations/alerts");
export const saveAlerts = (events: Record<string, boolean>) => api<AlertsView>("/api/integrations/alerts", { method: "PUT", body: { events } });
export const sendTestAlert = () => api<AlertHistoryRow>("/api/integrations/alerts/test", { method: "POST" });
export const testAlertConnection = () => api<{ ok: boolean; status: number | null }>("/api/integrations/alerts/test-connection", { method: "POST" });
export const getAlertHistory = () => api<AlertHistoryRow[]>("/api/integrations/alerts/history?limit=50");
export const getRecordAlerts = (type: "objective" | "kpi" | "task", id: string) => api<RecordAlert[]>(`/api/alerts/for/${type}/${id}`);
