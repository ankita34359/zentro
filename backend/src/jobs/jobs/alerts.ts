import { createTenantDb } from "../../db/tenant.js";
import { OrganizationsRepository } from "../../modules/auth/repositories/organizations.js";
import type { AlertService } from "../../modules/alerts/service.js";
import type { JobDef } from "../registry.js";

/** Every minute the tick is called: turn new events (KPI critical, objective at risk, task overdue) of the kinds an organization switched on into M91 alerts, send what is due, ask for answers that can be read. Does nothing unless M91 is connected. */
export function alertsJob(alerts: AlertService): JobDef {
  return {
    name: "alerts.dispatch",
    minIntervalSeconds: 60,
    run: async ({ db, budgetMs }) => {
      const total = { organizations: 0, queued: 0, skipped: 0, sent: 0, failed: 0 };
      for (const org of new OrganizationsRepository(db).listAll()) {
        if (budgetMs() < 15_000) break;
        const tdb = createTenantDb(db, { userId: "", membershipId: "", organizationId: org.id, sessionId: "", requestId: "job:alerts.dispatch" });
        const r = await alerts.dispatchFor(tdb, org.id);
        if (r.queued + r.skipped + r.sent + r.failed > 0) total.organizations += 1;
        total.queued += r.queued; total.skipped += r.skipped; total.sent += r.sent; total.failed += r.failed;
      }
      return total;
    },
  };
}
