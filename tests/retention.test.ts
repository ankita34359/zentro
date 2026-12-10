import { afterEach, describe, expect, it } from "vitest";
import { pruneHistory } from "../backend/src/db/retention.js";
import { makeTestApp, type TestApp } from "./helpers/app.js";

let t: TestApp;
afterEach(() => t?.cleanup());
const NOW = new Date("2027-01-01T00:00:00.000Z");
const OLD = "2026-08-01T00:00:00.000Z"; // more than 90 days before NOW
const FRESH = "2026-12-20T00:00:00.000Z";
const ids = (sql: string) => (t.db.prepare(sql).all() as { id: string }[]).map((r) => r.id).sort();

describe("daily history clean-up", () => {
  it("removes old finished history together with its event, and never waiting or recent rows", () => {
    t = makeTestApp();
    t.db.pragma("foreign_keys = OFF");
    const delivery = (id: string, status: string, at: string) => t.db.prepare("INSERT INTO webhook_deliveries (id, organization_id, event_type, status, payload_json, created_at) VALUES (?, 'o1', 'task.created', ?, '{}', ?)").run(id, status, at);
    delivery("d-old-ok", "delivered", OLD); delivery("d-old-dead", "dead", OLD); delivery("d-old-wait", "retrying", OLD); delivery("d-old-pending", "pending", OLD); delivery("d-new-ok", "delivered", FRESH);
    const alert = (id: string, status: string, at: string, snoozed: string | null = null) => t.db.prepare("INSERT INTO alerts (id, organization_id, alert_event, dedupe_key, title, description, link_path, options_json, status, snoozed_until, created_at) VALUES (?, 'o1', 'task_overdue', ?, 't', 'd', '/x', '[]', ?, ?, ?)").run(id, id, status, snoozed, at);
    alert("a-old-sent", "sent", OLD); alert("a-old-queued", "queued", OLD); alert("a-old-retry", "retrying", OLD); alert("a-old-snoozed", "answered", OLD, "2027-02-01T00:00:00.000Z"); alert("a-new-sent", "sent", FRESH);
    const event = (id: string, at: string) => t.db.prepare("INSERT INTO automation_events (id, organization_id, event_type, entity_type, entity_id, payload_json, dedupe_key, occurred_at) VALUES (?, 'o1', 'task.created', 'task', 'x', '{}', ?, ?)").run(id, id, at);
    event("e-old", OLD); event("e-new", FRESH);
    const evidence = (id: string, withdrawnAt: string | null) => t.db.prepare("INSERT INTO evidence (id, organization_id, evidence_type, title, source, occurred_on, submitted_by_membership_id, verification_status, withdrawn_at, created_at, updated_at) VALUES (?, 'o1', 'note', 't', 'manual', '2026-07-01', 'm1', ?, ?, ?, ?)").run(id, withdrawnAt ? "withdrawn" : "unverified", withdrawnAt, OLD, OLD);
    evidence("v-old-withdrawn", OLD); evidence("v-new-withdrawn", FRESH); evidence("v-old-live", null);
    t.db.prepare("INSERT INTO evidence_links (id, organization_id, evidence_id, target_type, target_id, created_at) VALUES ('l1', 'o1', 'v-old-withdrawn', 'task', 'x', ?)").run(OLD);
    t.db.prepare("INSERT INTO evidence_files (id, organization_id, evidence_id, filename, content_type, size_bytes, sha256, data, created_at) VALUES ('f1', 'o1', 'v-old-withdrawn', 'a.txt', 'text/plain', 1, 'x', x'00', ?)").run(OLD);

    const r = pruneHistory(t.db, NOW);
    expect(r).toEqual({ webhookDeliveries: 2, appRuns: 0, alerts: 1, automationEvents: 1, withdrawnEvidence: 1 });
    expect(ids("SELECT id FROM webhook_deliveries")).toEqual(["d-new-ok", "d-old-pending", "d-old-wait"]);
    expect(ids("SELECT id FROM alerts")).toEqual(["a-new-sent", "a-old-queued", "a-old-retry", "a-old-snoozed"]);
    expect(ids("SELECT id FROM automation_events")).toEqual(["e-new"]);
    expect(ids("SELECT id FROM evidence")).toEqual(["v-new-withdrawn", "v-old-live"]);
    expect(ids("SELECT id FROM evidence_links")).toEqual([]);
    expect(ids("SELECT id FROM evidence_files")).toEqual([]);
    expect(pruneHistory(t.db, NOW)).toEqual({ webhookDeliveries: 0, appRuns: 0, alerts: 0, automationEvents: 0, withdrawnEvidence: 0 });
  });

  it("runs from the daily housekeeping job", async () => {
    t = makeTestApp();
    t.db.pragma("foreign_keys = OFF");
    t.db.prepare("INSERT INTO webhook_deliveries (id, organization_id, event_type, status, payload_json, created_at) VALUES ('ancient', 'o1', 'task.created', 'delivered', '{}', '2020-01-01T00:00:00.000Z')").run();
    await t.tick.run();
    expect(t.db.prepare("SELECT 1 AS x FROM webhook_deliveries WHERE id = 'ancient'").get()).toBeUndefined();
  });
});
