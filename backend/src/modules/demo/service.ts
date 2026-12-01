import type { TenantCtx } from "../../db/tenant.js";
import { HttpError, notFound } from "../../lib/errors.js";
import { newId } from "../../lib/ids.js";
import type { AuditService } from "../audit/service.js";
import type { AuthStore } from "../auth/repositories/store.js";
import type { AuthContext, AuthService } from "../auth/service.js";
import { TEMPLATE_KEYS } from "../permissions/roleTemplates.js";
import type { Capabilities } from "../permissions/service.js";
import { addDays, todayIn } from "../tasks/dates.js";
import { keyResultAttainment } from "../okr/attainment.js";
import { healthOf } from "../okr/healthSweep.js";
import { periodEndOf, completedPeriods } from "../kpi/periods.js";
import { applySeriesAlerts, buildSeries, loadSeriesInput } from "../kpi/series.js";
import { Collector } from "../scoring/collector.js";
import { seedTemplates } from "../scoring/models.js";
import { scoringOrder } from "../scoring/runner.js";
import type { PerformanceService } from "../scoring/performance.js";
import { buildDemoCompany, demoEmail, type DemoTask, type RoleChoice } from "./seed.js";

const ROLE_KEY: Record<RoleChoice, string> = {
  r_ceo: TEMPLATE_KEYS.ceo,
  r_senior: TEMPLATE_KEYS.seniorManagement,
  r_dept_head: TEMPLATE_KEYS.departmentHead,
  r_manager: TEMPLATE_KEYS.manager,
  r_team_lead: TEMPLATE_KEYS.teamLead,
  r_mentor: TEMPLATE_KEYS.mentor,
  r_employee: TEMPLATE_KEYS.employee,
};

export interface DemoStatus {
  loaded: boolean;
  loadedAt: string | null;
  counts: Record<string, number>;
  /** People who are not demo people: the organization's real data, shown so it is clear it stays. */
  realPeople: number;
}
export interface Persona {
  id: string;
  name: string;
  designation: string | null;
  department: string | null;
  roles: string[];
  /** Where the person sits in the demo company's tree: the top, heads of departments, people who manage others, everyone else. */
  group: "leadership" | "heads" | "managers" | "employees";
}

const at = (day: string, hour = 9): string => `${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;

/**
 * Demo data (stage 2.8). "Load" writes a fictional company as real rows flagged `is_demo`, in one transaction; "Remove"
 * deletes exactly those rows (and what hangs off them) and refuses, with a list, when one of the organization's real rows
 * still points at a demo row. "View as" opens a short, read-only session for a demo person so one presenter can show the
 * employee, manager and CEO views. Everything is audited.
 */
export class DemoService {
  constructor(private readonly o: { store: AuthStore; auth: AuthService; audit: AuditService; performance: PerformanceService ; /** The seed of the demo company. Default: the organization's id. Tests fix it so the demo is the same every time. */ seed?: (organizationId: string) => string }) {}

  private ctx(auth: AuthContext, requestId: string): TenantCtx {
    return this.o.auth.tenantCtx(auth, requestId);
  }
  private requireManage(caps: Capabilities): void {
    if (!caps.scope("demo.manage").all) throw new HttpError(403, "permission_denied", "Not allowed");
  }

  status(auth: AuthContext, requestId: string, caps: Capabilities): DemoStatus {
    this.requireManage(caps);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.demo(tdb);
    const batch = repo.loadedBatch();
    const counts = repo.counts();
    const total = this.o.store.memberships(tdb).count();
    return { loaded: batch !== undefined, loadedAt: batch?.created_at ?? null, counts: batch ? counts : {}, realPeople: Math.max(0, total - (counts.people ?? 0)) };
  }

  // ---------- load ----------

  load(auth: AuthContext, requestId: string, caps: Capabilities): DemoStatus {
    this.requireManage(caps);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.demo(tdb);
    if (repo.loadedBatch()) throw new HttpError(409, "demo_loaded", "Demo data is already loaded. Remove it first to load it again.");
    const org = this.o.store.orgs.findById(ctx.organizationId);
    const now = this.o.auth.iso();
    const today = todayIn(org?.timezone ?? "UTC", new Date(now));
    const company = buildDemoCompany(this.o.seed ? this.o.seed(ctx.organizationId) : ctx.organizationId, today);
    const by = ctx.membershipId;

    // roles the seed hands out are the organization's own role templates; one that was archived is simply not given
    const roleIds = new Map<RoleChoice, string | undefined>(Object.keys(ROLE_KEY).map((k) => [k as RoleChoice, repo.roleId(ROLE_KEY[k as RoleChoice])]));

    // Names must be unique among active siblings. An organization that already has an "Engineering" department or a "Mentor"
    // designation keeps its own; the demo one is called "Engineering (demo)" so loading never fails or merges with real data.
    const structure = this.o.store.structure(tdb);
    const taken = {
      department: new Set(structure.departments().filter((d) => d.archived_at === null && d.parent_id === null).map((d) => d.name.toLowerCase())),
      family: new Set(structure.roleFamilies().filter((f) => f.archived_at === null).map((f) => f.name.toLowerCase())),
      designation: new Set(structure.designations().filter((d) => d.archived_at === null).map((d) => d.name.toLowerCase())),
    };
    const free = (kind: keyof typeof taken, name: string): string => (taken[kind].has(name.toLowerCase()) ? `${name} (demo)` : name);

    this.o.store.transaction(() => {
      const familyId = new Map(company.roleFamilies.map((f) => [f.key, newId()]));
      for (const f of company.roleFamilies) repo.insertRoleFamily({ id: familyId.get(f.key)!, name: free("family", f.name), now });
      const designationId = new Map(company.designations.map((d) => [d.name, newId()]));
      for (const d of company.designations) repo.insertDesignation({ id: designationId.get(d.name)!, familyId: familyId.get(d.familyKey)!, name: free("designation", d.name), now });
      const deptId = new Map(company.departments.map((d) => [d.key, newId()]));
      for (const d of company.departments) repo.insertDepartment({ id: deptId.get(d.key)!, name: free("department", d.name), description: d.description, now });
      const teamId = new Map(company.teams.map((t) => [t.key, newId()]));
      for (const t of company.teams) repo.insertTeam({ id: teamId.get(t.key)!, departmentId: deptId.get(t.deptKey)!, parentTeamId: t.parentKey ? teamId.get(t.parentKey)! : null, name: t.name, now });

      const personId = new Map<string, string>();
      company.people.forEach((p, i) => {
        const id = newId();
        personId.set(p.key, id);
        const userId = newId();
        this.o.store.users.insertDemo({ id: userId, email: demoEmail(p.name, ctx.organizationId, i + 1), name: p.name, now });
        const start = addDays(today, p.startOffsetDays);
        repo.insertPerson({ id, userId, name: p.name, designationId: designationId.get(p.designation)!, employeeCode: `D-${String(i + 1).padStart(3, "0")}`, employmentType: p.employmentType, startDate: start, now });
        repo.insertDesignationAssignment({ id: newId(), membershipId: id, designationId: designationId.get(p.designation)!, startDate: start, createdBy: by, now });
        repo.insertDeptMembership({ id: newId(), departmentId: deptId.get(p.deptKey)!, membershipId: id, type: p.deptType, startDate: start, createdBy: by, now });
        if (p.teamKey) repo.insertTeamMembership({ id: newId(), teamId: teamId.get(p.teamKey)!, membershipId: id, type: p.teamType ?? "member", startDate: start, createdBy: by, now });
        const roleId = roleIds.get(p.role);
        if (roleId) {
          const scopeId = p.roleScope === "department" ? deptId.get(p.deptKey)! : p.roleScope === "team" && p.teamKey ? teamId.get(p.teamKey)! : null;
          repo.insertRoleAssignment({ id: newId(), membershipId: id, roleId, scopeType: scopeId ? p.roleScope : "organization", scopeId, validFrom: now, grantedBy: by, now });
        }
      });
      for (const p of company.people) {
        if (p.managerKey) repo.insertReporting({ id: newId(), subordinateId: personId.get(p.key)!, managerId: personId.get(p.managerKey)!, startDate: addDays(today, p.startOffsetDays), createdBy: by, now });
      }

      // objectives with their key results and recorded values (stage 3.1), before the tasks that support them (stage 4.2)
      const objectiveId = new Map<string, string>();
      const keyResultIds = new Map<string, string[]>();
      for (const o of company.objectives) {
        const id = newId();
        objectiveId.set(o.key, id);
        const startDate = addDays(today, o.startOffset);
        repo.insertObjective({
          id, level: o.level, departmentId: o.deptKey ? deptId.get(o.deptKey)! : o.teamKey ? deptId.get(company.teams.find((t) => t.key === o.teamKey)!.deptKey)! : null, teamId: o.teamKey ? teamId.get(o.teamKey)! : null,
          ownerId: personId.get(o.ownerKey)!, title: o.title, description: o.description, objectiveType: o.objectiveType, startDate, endDate: addDays(today, o.endOffset), priority: o.priority, lifecycle: o.lifecycle,
          visibility: o.published ? "organization" : "scope", publishedAt: o.published ? at(startDate) : null, createdBy: personId.get(o.ownerKey)!, now: at(startDate),
        });
        const ids: string[] = [];
        for (const k of o.keyResults) {
          const kid = newId();
          ids.push(kid);
          const last = k.history.length > 0 ? k.history[k.history.length - 1]! : null;
          repo.insertKeyResult({ id: kid, objectiveId: id, title: k.title, unit: k.unit, direction: k.direction, method: k.method, start: k.method === "binary" ? 0 : k.method === "manual" ? 0 : k.start, target: k.method === "binary" ? 1 : k.method === "manual" ? 100 : k.target, current: last ? last.value : null, currentAsOf: last ? addDays(today, last.dayOffset) : null, weight: k.weight, ownerId: personId.get(k.ownerKey)!, now: at(startDate) });
          let previous: string | null = null;
          for (const h of k.history) {
            const hid = newId();
            const a = keyResultAttainment({ direction: k.direction, method: k.method, start: k.method === "binary" ? 0 : k.method === "manual" ? 0 : k.start, target: k.method === "binary" ? 1 : k.method === "manual" ? 100 : k.target, current: h.value, weight: k.weight }).value;
            repo.insertHistory({ id: hid, objectiveId: id, keyResultId: kid, value: h.value, attainment: a, note: h.note ?? null, by: personId.get(k.ownerKey)!, supersedesId: previous, at: at(addDays(today, h.dayOffset), 12) });
            previous = hid;
          }
        }
        keyResultIds.set(o.key, ids);
      }
      for (const o of company.objectives) {
        if (o.parentKey) repo.insertRelationship({ id: newId(), parentId: objectiveId.get(o.parentKey)!, childId: objectiveId.get(o.key)!, weight: o.parentWeight, by: personId.get(o.ownerKey)!, now: at(addDays(today, o.startOffset)) });
        for (const c of o.contributors) repo.insertObjectiveAssignment({ id: newId(), objectiveId: objectiveId.get(o.key)!, teamId: c.kind === "team" ? teamId.get(c.key)! : null, departmentId: c.kind === "department" ? deptId.get(c.key)! : null, role: c.role, startDate: addDays(today, o.startOffset), by: personId.get(o.ownerKey)!, now: at(addDays(today, o.startOffset)) });
      }
      // the stored health starts out correct, so the first hourly sweep does not announce every objective that is behind
      const okrRepo = this.o.store.okr(tdb);
      const allKrs = okrRepo.keyResults();
      for (const o of okrRepo.objectives()) if (o.is_demo === 1) {
        const h = healthOf(o, allKrs.filter((k) => k.objective_id === o.id), today);
        okrRepo.setHealth(o.id, h.health, h.reason, now);
      }

      // KPIs with their targets, thresholds and a few months of values (some months deliberately missing, one value corrected)
      const designationByName = new Map(company.designations.map((d) => [d.name, designationId.get(d.name)!]));
      for (const k of company.kpis) {
        const kid = newId();
        repo.insertKpi({ id: kid, key: `demo-${k.key}-${k.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28)}`, name: k.name, description: k.description, category: k.category, unit: k.unit, frequency: k.frequency, direction: k.direction, aggregation: k.aggregation, defaultTarget: k.defaultTarget, createdBy: by, now });
        const higher = k.direction === "higher_is_better";
        repo.insertKpiThreshold({ id: newId(), kpiId: kid, level: "warning", comparator: higher ? "lt" : "gt", value: k.warnPct, now });
        repo.insertKpiThreshold({ id: newId(), kpiId: kid, level: "critical", comparator: higher ? "lt" : "gt", value: k.critPct, now });
        const periods = completedPeriods(k.frequency, today, Math.max(0, ...k.series.map((x) => x.values.length)));
        for (const a of k.assignments) {
          repo.insertKpiAssignment({
            id: newId(), kpiId: kid, teamId: a.kind === "team" ? teamId.get(a.key)! : null, departmentId: a.kind === "department" ? deptId.get(a.key)! : null,
            designationId: a.kind === "designation" ? designationByName.get(a.key)! : null, roleFamilyId: a.kind === "role_family" ? familyId.get(a.key)! : null,
            targetValue: a.target ?? k.defaultTarget, effectiveFrom: periods[0] ?? addDays(today, -180), by, now: at(addDays(today, -190)),
          });
        }
        for (const s of k.series) {
          const subjectPerson = s.subject.kind === "person" ? personId.get(s.subject.key!)! : null;
          const subjectTeam = s.subject.kind === "team" ? teamId.get(s.subject.key!)! : null;
          const subjectDept = s.subject.kind === "department" ? deptId.get(s.subject.key!)! : null;
          const offset = periods.length - s.values.length;
          s.values.forEach((v, i) => {
            if (v === null) return;
            const start = periods[offset + i]!;
            const recordedAt = at(addDays(periodEndOf(k.frequency, start), 2), 10);
            const first = newId();
            repo.insertKpiMeasurement({ id: first, kpiId: kid, membershipId: subjectPerson, teamId: subjectTeam, departmentId: subjectDept, periodStart: start, periodEnd: periodEndOf(k.frequency, start), value: v, by: subjectPerson ?? by, note: null, supersedesId: null, now: recordedAt });
            if (s.correction && s.correction.index === i) {
              repo.insertKpiMeasurement({ id: newId(), kpiId: kid, membershipId: subjectPerson, teamId: subjectTeam, departmentId: subjectDept, periodStart: start, periodEnd: periodEndOf(k.frequency, start), value: s.correction.value, by: subjectPerson ?? by, note: s.correction.note, supersedesId: first, now: at(addDays(periodEndOf(k.frequency, start), 5), 10) });
            }
          });
        }
      }
      {
        // the alerts the hourly job would raise are raised now, once, so the first pass after loading announces nothing new
        const input = loadSeriesInput(tdb, today);
        applySeriesAlerts(tdb, input, buildSeries(input), now, { missed: true });
      }

      const taskId = new Map<string, string>();
      for (const t of company.tasks) this.insertTask(repo, t, taskId, personId, teamId, today, by, objectiveId, keyResultIds);
      for (const t of company.tasks) if (t.dependsOnKey) repo.insertDependency({ taskId: taskId.get(t.key)!, dependsOnId: taskId.get(t.dependsOnKey)!, by: personId.get(t.creatorKey) ?? by, now: at(addDays(today, t.createdOffset), 9) });
      for (const d of company.dailyUpdates) repo.insertDailyUpdate({ id: newId(), membershipId: personId.get(d.personKey)!, day: addDays(today, d.dayOffset), summary: d.summary, blockers: d.blockers, now: at(addDays(today, d.dayOffset), 17) });
      this.insertNotifications(repo, company.tasks, taskId, personId, today, now);

      // evidence behind the finished tasks (stage 4.6): most is verified by the person's manager, some is rejected, some asks for more, one item is restricted
      {
        const mgrOf = new Map(company.people.map((p) => [p.key, p.managerKey]));
        const KINDS = ["task_completion", "report", "document", "delivery_record", "customer_feedback", "meeting_outcome"] as const;
        const TITLES = ["Hand-off notes", "Review summary", "Delivery receipt", "Customer message", "Meeting notes", "Final draft"];
        let n = 0;
        for (const tk of company.tasks) {
          if (tk.status !== "completed" || !tk.outcome) continue;
          n += 1;
          if (n % 3 === 0) continue; // a third of the finished tasks have no evidence: the gap is part of the picture
          const manager = mgrOf.get(tk.assigneeKey);
          const doneOn = addDays(today, tk.completedOffset ?? -1);
          const roll = n % 10;
          const status = !manager ? "unverified" : roll < 5 ? "verified" : roll === 5 ? "rejected" : roll === 6 ? "needs_info" : "unverified";
          const evId = newId();
          repo.insertEvidence({ id: evId, type: KINDS[n % KINDS.length]!, title: `${TITLES[n % TITLES.length]}: ${tk.title}`.slice(0, 190), description: "Demo evidence: what was delivered for this task.", externalRef: `https://demo.example.com/evidence/${n}`, relatedId: personId.get(tk.assigneeKey)!, occurredOn: doneOn, by: personId.get(tk.assigneeKey)!, confidentiality: n % 17 === 0 ? "restricted" : n % 5 === 0 ? "organization" : "scope", status, verifiedBy: status === "unverified" || !manager ? null : personId.get(manager)!, verifiedAt: status === "unverified" ? null : `${addDays(doneOn, 1)}T09:00:00.000Z`, note: status === "rejected" ? "The link does not show the finished work." : status === "needs_info" ? "Which release was this part of?" : null, now });
          repo.insertEvidenceLink({ id: newId(), evidenceId: evId, type: "task", targetId: taskId.get(tk.key)!, now });
          const krs = tk.objectiveKey ? keyResultIds.get(tk.objectiveKey) : undefined;
          if (krs && tk.krIndex !== null && krs[tk.krIndex]) repo.insertEvidenceLink({ id: newId(), evidenceId: evId, type: "key_result", targetId: krs[tk.krIndex]!, now });
        }
      }

      // mentorship: who mentors whom, and what they did (stage 5.5), before the scores that read it
      for (const m of company.mentorships) {
        const aid = newId();
        repo.insertMentorship({ id: aid, mentorId: personId.get(m.mentorKey)!, menteeId: personId.get(m.menteeKey)!, startDate: addDays(today, m.startOffset), goals: m.goals, cadenceDays: m.cadenceDays, by, now });
        for (const x of m.activities) repo.insertMentorshipActivity({ id: newId(), assignmentId: aid, type: x.type, occurredOn: addDays(today, x.dayOffset), minutes: x.minutes, summary: x.summary, by: personId.get(m.mentorKey)!, now });
      }

      // (reviews are written after the periods exist, below)
      // scores: the demo's two periods (last quarter and this quarter), and a run for every demo person in each (stage 5.2)
      {
        const scoring = this.o.store.scorecards(tdb);
        const q0 = `${today.slice(0, 4)}-${String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
        const prevStart = new Date(Date.UTC(Number(q0.slice(0, 4)), Number(q0.slice(5, 7)) - 4, 1)).toISOString().slice(0, 10);
        const curEnd = new Date(Date.UTC(Number(q0.slice(0, 4)), Number(q0.slice(5, 7)) + 2, 0)).toISOString().slice(0, 10);
        const quarter = (d: string): string => `Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1} ${d.slice(0, 4)}`;
        const taken = new Set(scoring.periods().map((p) => p.name.toLowerCase()));
        const nameOf = (d: string): string => (taken.has(quarter(d).toLowerCase()) ? `${quarter(d)} (demo)` : quarter(d));
        const periods = [
          { id: newId(), name: nameOf(prevStart), start: prevStart, end: addDays(q0, -1) },
          { id: newId(), name: nameOf(q0), start: q0, end: curEnd },
        ];
        for (const p of periods) scoring.insertPeriod({ id: p.id, name: p.name, periodType: "quarter", startDate: p.start, endDate: p.end, isDemo: true, now });
        this.o.performance.ensureModels(ctx, { tdb, models: this.o.store.scoring(tdb) });
        // the standard models for the demo's leadership and mentors, as demo copies bound to the demo designations they hold: the highest role wins
        {
          const TEMPLATE_OF: Record<RoleChoice, string | null> = { r_ceo: "model_ceo", r_senior: "model_senior_management", r_dept_head: "model_department_head", r_manager: "model_manager", r_team_lead: "model_team_lead", r_mentor: "model_mentor", r_employee: null };
          const label: Record<string, string> = { model_ceo: "CEO", model_senior_management: "Senior management", model_department_head: "Department head", model_manager: "Manager", model_team_lead: "Team lead", model_mentor: "Mentor" };
          const bound = new Set<string>();
          for (const role of ["r_ceo", "r_senior", "r_dept_head", "r_manager", "r_team_lead", "r_mentor"] as const) {
            for (const person of company.people.filter((x) => x.role === role)) {
              if (bound.has(person.designation)) continue;
              // a title that people in other roles also hold (a Senior Engineer who leads next to ones who do not) stays on the default model
              if (company.people.some((x) => x.designation === person.designation && x.role !== role)) continue;
              bound.add(person.designation);
              const key = TEMPLATE_OF[role]!;
              seedTemplates(this.o.store.scoring(tdb), by, now, { isDemo: true, only: [key], designationId: designationId.get(person.designation)!, name: `${label[key]} (demo: ${person.designation})` });
            }
          }
        }
        this.o.performance.prepareDemoPeriods(tdb, ctx, periods.map((p) => p.id), today);
        // last quarter's reviews (and a few drafts for this quarter): the managers' review duty reads them
        const reviewRepo = repo;
        for (const rv of company.reviews) {
          const p = rv.quarter === "last" ? periods[0]! : periods[1]!;
          const submittedAt = rv.status === "draft" ? null : `${addDays(p.end, rv.daysAfterEnd)}T10:00:00.000Z`;
          if (submittedAt !== null && submittedAt.slice(0, 10) > today) continue;
          reviewRepo.insertReview({ id: newId(), periodId: p.id, subjectId: personId.get(rv.subjectKey)!, reviewerId: personId.get(rv.reviewerKey)!, status: rv.status, rating: rv.rating || null, sharedSummary: rv.sharedSummary, developmentFocus: rv.developmentFocus, privateNotes: rv.privateNotes, submittedAt, acknowledgedAt: rv.status === "acknowledged" ? submittedAt : null, now });
        }
        for (const p of periods) {
          const row = scoring.period(p.id)!;
          const collector = new Collector(tdb, { id: row.id, start: row.start_date, end: row.end_date, open: row.status === "open" }, today);
          for (const person of scoringOrder(company.people.map((x) => ({ ...x, id: personId.get(x.key)! })), collector)) this.o.performance.runFor(tdb, ctx, collector, row, person.id, person.name, row.status === "open" ? "scheduled" : "period_close", true);
        }
      }

      const counts = repo.counts();
      repo.insertBatch({ id: newId(), createdBy: by, countsJson: JSON.stringify(counts), now });
      this.o.audit.record(tdb, ctx, { action: "demo.load", entityType: "demo", entityId: null, summary: `Loaded demo data: ${counts.people} people, ${counts.departments} departments, ${counts.teams} teams, ${counts.tasks} tasks, ${counts.objectives} objectives, ${counts.kpis} KPIs`, after: counts });
    });
    return this.status(auth, requestId, caps);
  }

  private insertTask(repo: ReturnType<AuthStore["demo"]>, t: DemoTask, taskId: Map<string, string>, personId: Map<string, string>, teamId: Map<string, string>, today: string, by: string, objectiveId: Map<string, string>, keyResultIds: Map<string, string[]>): void {
    const id = newId();
    taskId.set(t.key, id);
    const created = addDays(today, t.createdOffset);
    const completed = t.completedOffset === null ? null : at(addDays(today, t.completedOffset), 15);
    const updated = completed ?? at(addDays(today, Math.min(0, t.createdOffset + 3)), 11);
    const assignee = personId.get(t.assigneeKey)!;
    const creator = personId.get(t.creatorKey)!;
    repo.insertTask({
      id, title: t.title, description: "", status: t.status, priority: t.priority, importance: t.importance, progressPct: t.progressPct,
      dueAt: t.dueOffset === null ? null : addDays(today, t.dueOffset), startDate: created, estimated: t.estimatedMinutes, actual: t.loggedMinutes, completedAt: completed,
      blockedReason: t.blockedReason, teamId: t.teamKey ? teamId.get(t.teamKey)! : null, createdBy: creator, createdAt: at(created), updatedAt: updated,
      objectiveId: t.objectiveKey ? objectiveId.get(t.objectiveKey) ?? null : null,
      keyResultId: t.objectiveKey && t.krIndex !== null ? keyResultIds.get(t.objectiveKey)?.[t.krIndex] ?? null : null,
      outcomeSummary: t.outcome?.summary ?? null, outcomeQuality: t.outcome?.quality ?? null, outcomeReviewedBy: t.outcome?.qualityBy ? personId.get(t.outcome.qualityBy) ?? null : null,
    });
    repo.insertTaskAssignment({ id: newId(), taskId: id, membershipId: assignee, by: creator, now: at(created) });
    const step = (type: string, from: string | null, to: string | null, day: string, hour: number, extra: { progress?: number; minutes?: number; body?: string } = {}) =>
      repo.insertTaskUpdate({ id: newId(), taskId: id, author: assignee, type, fromStatus: from, toStatus: to, progressPct: extra.progress ?? null, minutes: extra.minutes ?? null, body: extra.body ?? null, now: at(day, hour) });
    const started = addDays(created, 1);
    if (t.status !== "not_started") step("status_change", "not_started", t.status === "cancelled" ? "cancelled" : "in_progress", started, 10);
    if (t.loggedMinutes > 0) step("time_log", null, null, addDays(started, 1), 16, { minutes: t.loggedMinutes });
    if (t.status === "in_progress" || t.status === "blocked" || t.status === "under_review") step("progress", null, null, addDays(started, 2), 12, { progress: Math.min(99, t.progressPct) });
    if (t.status === "blocked") step("status_change", "in_progress", "blocked", addDays(started, 2), 14, { body: t.blockedReason ?? undefined });
    if (t.status === "under_review") step("status_change", "in_progress", "under_review", addDays(started, 3), 14);
    if (t.status === "completed" && t.completedOffset !== null) step("status_change", "in_progress", "completed", addDays(today, t.completedOffset), 15);
    if (t.comment) repo.insertTaskComment({ id: newId(), taskId: id, author: personId.get(t.comment.authorKey) ?? by, body: t.comment.body, now: at(addDays(created, 2), 13) });
  }

  /** A few real-looking notifications, so "View as" an employee shows a bell with something in it. */
  private insertNotifications(repo: ReturnType<AuthStore["demo"]>, tasks: DemoTask[], taskId: Map<string, string>, personId: Map<string, string>, today: string, now: string): void {
    for (const t of tasks) {
      if (t.status === "completed" || t.status === "cancelled" || t.dueOffset === null) continue;
      const due = addDays(today, t.dueOffset);
      const id = taskId.get(t.key)!;
      const recipient = personId.get(t.assigneeKey)!;
      if (t.dueOffset < 0) repo.insertNotification({ id: newId(), recipientId: recipient, type: "task.overdue", title: `Overdue: ${t.title}`, body: `This was due on ${due}.`, severity: "warning", taskId: id, dedupeKey: `task.overdue:${id}:${due}`, now });
      else if (t.dueOffset <= 1) repo.insertNotification({ id: newId(), recipientId: recipient, type: "task.due_soon", title: `${t.dueOffset === 0 ? "Due today" : "Due tomorrow"}: ${t.title}`, body: `Due on ${due}.`, severity: "info", taskId: id, dedupeKey: `task.due_soon:${id}:${due}`, now });
    }
  }

  // ---------- remove ----------

  remove(auth: AuthContext, requestId: string, caps: Capabilities): DemoStatus {
    this.requireManage(caps);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    const repo = this.o.store.demo(tdb);
    const batch = repo.loadedBatch();
    if (!batch) throw new HttpError(409, "demo_not_loaded", "There is no demo data to remove.");
    const blockers = repo.blockers();
    if (blockers.length > 0) {
      throw new HttpError(409, "demo_blocked", "Demo data cannot be removed yet: some of your own data still points at it. Nothing was changed.", { blockers });
    }
    const now = this.o.auth.iso();
    const counts = repo.counts();
    this.o.store.transaction(() => {
      const userIds = repo.demoUserIds();
      repo.deleteAll();
      this.o.store.sessions.deleteForUsers(userIds);
      this.o.store.users.deleteDemo(userIds);
      repo.markRemoved(batch.id, ctx.membershipId, now);
      this.o.audit.record(tdb, ctx, { action: "demo.remove", entityType: "demo", entityId: null, summary: `Removed demo data: ${counts.people} people, ${counts.departments} departments, ${counts.teams} teams, ${counts.tasks} tasks, ${counts.objectives} objectives, ${counts.kpis} KPIs`, before: counts });
    });
    return this.status(auth, requestId, caps);
  }

  // ---------- view as ----------

  personas(auth: AuthContext, requestId: string, caps: Capabilities): Persona[] {
    this.requireManage(caps);
    const tdb = this.o.store.tenant(this.ctx(auth, requestId));
    const rows = this.o.store.demo(tdb).personas();
    const managerOf = new Map(rows.map((p) => [p.id, p.manager_id]));
    const depth = (id: string): number => {
      let n = 0;
      for (let cur = managerOf.get(id) ?? null; cur && n < 20; cur = managerOf.get(cur) ?? null) n += 1;
      return n;
    };
    return rows.map((p) => {
      const d = depth(p.id);
      const group: Persona["group"] = p.manager_id === null ? "leadership" : p.direct_reports > 0 ? (d === 1 ? "heads" : "managers") : "employees";
      return { id: p.id, name: p.display_name, designation: p.designation, department: p.department, roles: p.role_names ? p.role_names.split(", ") : [], group };
    });
  }

  /** Opens the read-only session. The route sets the cookies. Another organization's person, or a real person, is 404. */
  viewAs(auth: AuthContext, requestId: string, caps: Capabilities, membershipId: string): { session: ReturnType<AuthService["openImpersonation"]>; personName: string } {
    this.requireManage(caps);
    const ctx = this.ctx(auth, requestId);
    const tdb = this.o.store.tenant(ctx);
    if (auth.impersonatedByUserId) throw new HttpError(409, "already_viewing", "Stop viewing as the current person first.");
    const p = this.o.store.demo(tdb).persona(membershipId);
    if (!p || p.is_demo !== 1) throw notFound(); // a real person can never be viewed as
    let session!: ReturnType<AuthService["openImpersonation"]>;
    this.o.store.transaction(() => {
      session = this.o.auth.openImpersonation(p.user_id, ctx.organizationId, auth.userId);
      this.o.audit.record(tdb, ctx, { action: "demo.view_as", entityType: "membership", entityId: p.id, summary: `Started viewing as the demo person ${p.display_name} (read only)` });
    });
    return { session, personName: p.display_name };
  }

  /** Ends the read-only session of the demo person the caller is viewing as. Returns who the administrator is. */
  stopViewing(auth: AuthContext, requestId: string): { adminUserId: string } {
    if (!auth.impersonatedByUserId || !auth.organizationId || !auth.membershipId) throw new HttpError(409, "not_viewing", "You are not viewing as a demo person.");
    const tdb = this.o.auth.tenantDb({ userId: auth.userId, membershipId: auth.membershipId, organizationId: auth.organizationId, sessionId: auth.sessionId, requestId });
    const admin = this.o.store.memberships(tdb).findActiveForUser(auth.impersonatedByUserId);
    const person = this.o.store.memberships(tdb).findById(auth.membershipId);
    this.o.store.transaction(() => {
      this.o.auth.logout(auth);
      if (admin) {
        const ctx: TenantCtx = { userId: auth.impersonatedByUserId!, membershipId: admin.id, organizationId: auth.organizationId!, sessionId: auth.sessionId, requestId };
        this.o.audit.record(tdb, ctx, { action: "demo.view_as_stop", entityType: "membership", entityId: auth.membershipId, summary: `Stopped viewing as the demo person ${person?.display_name ?? ""}`.trim() });
      }
    });
    return { adminUserId: auth.impersonatedByUserId };
  }
}
