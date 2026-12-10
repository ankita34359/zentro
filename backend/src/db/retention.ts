import type Database from "better-sqlite3";

/** How long history is kept before the daily housekeeping removes it. */
export const HISTORY_KEEP_DAYS = 90;

export interface PrunedHistory { webhookDeliveries: number; alerts: number; automationEvents: number; withdrawnEvidence: number; appRuns: number }

/**
 * Daily clean-up of history that only grows. One cutoff (90 days) is used for events, webhook deliveries and alerts ON PURPOSE:
 * "was this event already sent?" is answered by looking for its delivery or alert, so a delivery or alert may only disappear together
 * with (or after) its event. A delivery or alert is always created after its event, so anything older than the cutoff has an event
 * that is older than the cutoff too, and both go in the same transaction.
 * - Webhook deliveries: only finished ones (delivered or dead). Waiting ones are never touched here.
 * - Connected-app runs (Sheets rows, emails): only finished ones (succeeded, failed, unconfirmed), same rule as deliveries.
 * - Alerts: only finished ones (not queued or retrying), and not while snoozed.
 * - Evidence withdrawn more than 90 days ago, with its file and links (the audit log keeps who withdrew it and when).
 * Real and demo rows are treated alike. Counts are returned for the job log.
 */
export function pruneHistory(db: Database.Database, now: Date): PrunedHistory {
  const cutoff = new Date(now.getTime() - HISTORY_KEEP_DAYS * 86_400_000).toISOString();
  return db.transaction((): PrunedHistory => {
    const webhookDeliveries = db.prepare("DELETE FROM webhook_deliveries WHERE created_at < ? AND status IN ('delivered', 'dead')").run(cutoff).changes;
    const appRuns = db.prepare("DELETE FROM connected_app_runs WHERE created_at < ? AND status IN ('succeeded', 'failed', 'unconfirmed')").run(cutoff).changes;
    const alerts = db.prepare("DELETE FROM alerts WHERE created_at < ? AND status NOT IN ('queued', 'retrying') AND (snoozed_until IS NULL OR snoozed_until < ?)").run(cutoff, now.toISOString()).changes;
    const automationEvents = db.prepare("DELETE FROM automation_events WHERE occurred_at < ?").run(cutoff).changes;
    const old = "(SELECT id FROM evidence WHERE withdrawn_at IS NOT NULL AND withdrawn_at < ?)";
    db.prepare(`DELETE FROM evidence_files WHERE evidence_id IN ${old}`).run(cutoff);
    db.prepare(`DELETE FROM evidence_links WHERE evidence_id IN ${old}`).run(cutoff);
    const withdrawnEvidence = db.prepare("DELETE FROM evidence WHERE withdrawn_at IS NOT NULL AND withdrawn_at < ?").run(cutoff).changes;
    return { webhookDeliveries, appRuns, alerts, automationEvents, withdrawnEvidence };
  })();
}
