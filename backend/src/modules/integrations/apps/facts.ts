import { WEBHOOK_EVENTS } from "../webhooks.js";

/**
 * What may leave Zentro for Google: ONLY these facts of an event, each a short text, a number or a yes/no. Ids, names and numbers that this
 * organization owns. Anything else in an event (and anything that is a note, evidence content, review text or a secret) is dropped here,
 * by name, even if a future event started carrying it.
 */
const ALLOWED_KEYS = [
  "taskId", "title", "priority", "dueAt", "assigneeId", "from", "to", "quality", "value", "kpiId", "subject", "period", "periodId", "correction", "level",
  "evidenceId", "status", "reviewId", "subjectId", "objectiveId", "health", "date",
] as const;
const ALLOWED = new Set<string>(ALLOWED_KEYS);

export interface EventFacts { time: string; event: string; entityName: string; entityId: string; detail: string }

/** One line of plain text: no control characters, no angle brackets (so a mail body is never read as HTML), shortened. */
export function cleanText(v: string, max = 160): string {
  // eslint-disable-next-line no-control-regex
  const t = v.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
/** A spreadsheet reads a value starting with = + - or @ as a formula: a leading apostrophe makes it plain text. */
export const safeCell = (v: string): string => (/^[=+\-@]/.test(v) ? `'${v}` : v);

const label = (type: string): string => WEBHOOK_EVENTS.find((e) => e.type === type)?.description.replace(/\.$/, "") ?? type;
export const eventLabel = label;

export function eventFacts(e: { eventType: string; entityType: string; entityId: string; occurredAt: string; payloadJson: string }): EventFacts {
  let data: Record<string, unknown> = {};
  try { const p = JSON.parse(e.payloadJson) as unknown; if (p && typeof p === "object" && !Array.isArray(p)) data = p as Record<string, unknown>; } catch { data = {}; }
  const parts: string[] = [];
  for (const k of ALLOWED_KEYS) {
    const v = data[k];
    if (v === undefined || v === null) continue;
    if (typeof v === "string") { const c = cleanText(v, 120); if (c) parts.push(`${k}: ${c}`); }
    else if (typeof v === "number" && Number.isFinite(v)) parts.push(`${k}: ${v}`);
    else if (typeof v === "boolean") parts.push(`${k}: ${v ? "yes" : "no"}`);
  }
  const title = typeof data.title === "string" ? cleanText(data.title, 120) : "";
  return {
    time: e.occurredAt,
    event: label(e.eventType),
    entityName: title || e.entityType,
    entityId: cleanText(e.entityId, 80),
    detail: parts.filter((p) => !p.startsWith("title: ")).join("; ").slice(0, 300),
  };
}

export function testFacts(now: string): EventFacts {
  return { time: now, event: "Test from Zentro", entityName: "Test", entityId: "test", detail: "This is a test. You can delete this." };
}

/** The values sent to viaSocket (only these fields, built from the facts above). */
export const sheetValues = (f: EventFacts): Record<string, string> => ({
  Time: f.time, Event: safeCell(f.event), "Entity name": safeCell(f.entityName), "Entity id": safeCell(f.entityId), Detail: safeCell(f.detail),
});
export const mailSubject = (prefix: string, f: EventFacts): string => cleanText(`${prefix ? `${prefix} ` : ""}${f.event}: ${f.entityName}`, 150);
export const mailBody = (f: EventFacts): string => `${f.event}\n\nName: ${f.entityName}\nTime: ${f.time}\nReference: ${f.entityId}${f.detail ? `\nDetails: ${f.detail}` : ""}\n\nSent by Zentro.`;
