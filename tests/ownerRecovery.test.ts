import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, parseOwnerRecovery } from "../backend/src/config/env.js";
import { FAKE_ENV, type TestApp } from "./helpers/app.js";
import { acceptNew, get, invite, makeAuthApp, PASSWORD, post, signUpWithOrg, withRegistration } from "./helpers/auth.js";

let t: TestApp;
afterEach(() => t?.cleanup());

const TOKEN = "recovery-token-for-tests-only-0123456789-abcdef"; // 46 characters; exists only in tests
const NEW_PASSWORD = "a brand new owner password";
const one = <T>(sql: string, ...p: unknown[]) => t.db.prepare(sql).get(...p) as T;
const recover = (body: Record<string, unknown>) => post(t.app, "/api/auth/owner-recovery", { email: "owner@example.com", token: TOKEN, password: NEW_PASSWORD, ...body });
const signIn = (email: string, password: string) => post(t.app, "/api/auth/login", { email, password });
const counts = () => ({
  users: one<{ n: number }>("SELECT COUNT(*) n FROM users").n,
  organizations: one<{ n: number }>("SELECT COUNT(*) n FROM organizations").n,
  memberships: one<{ n: number }>("SELECT COUNT(*) n FROM organization_memberships").n,
  roles: one<{ n: number }>("SELECT COUNT(*) n FROM user_role_assignments").n,
  tasks: one<{ n: number }>("SELECT COUNT(*) n FROM tasks").n,
});

async function setup(on = true) {
  t = makeAuthApp({ config: withRegistration(on ? { OWNER_RECOVERY_TOKEN: TOKEN } : {}) });
  const owner = await signUpWithOrg(t.app, "owner@example.com", "Acme");
  const { code } = await invite(t.app, owner, "sam@example.com", "Sam");
  const { cookie: sam } = await acceptNew(t.app, code, "sam@example.com", "Sam");
  return { owner, sam: sam! };
}

describe("owner recovery", () => {
  it("is off while the server setting is not set: every call is the same 404 and nothing changes", async () => {
    await setup(false);
    const r = await recover({});
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe("owner_recovery_unavailable");
    expect((await signIn("owner@example.com", PASSWORD)).status).toBe(200);
    expect((await signIn("owner@example.com", NEW_PASSWORD)).status).toBe(401);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM audit_logs WHERE action = 'owner_recovery.password_set'").n).toBe(0);
  });

  it("with the right setting, sets a new Owner password, ends every session of that account and writes one audit row without secrets", async () => {
    const { owner, sam } = await setup();
    const before = counts();
    const r = await recover({});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ recovered: true });
    expect(r.headers["set-cookie"]).toBeUndefined(); // it does not sign anyone in
    expect((await signIn("owner@example.com", PASSWORD)).status).toBe(401);
    expect((await signIn("owner@example.com", NEW_PASSWORD)).status).toBe(200);
    expect((await get(t.app, "/api/auth/me", owner)).status).toBe(401); // the old session is gone
    expect((await get(t.app, "/api/auth/me", sam)).status).toBe(200); // another person's session is untouched
    expect(counts()).toEqual(before); // no account, organization, role or task was created or removed
    const rows = t.db.prepare("SELECT action, actor_type, summary, before_json, after_json FROM audit_logs WHERE action = 'owner_recovery.password_set'").all() as { summary: string; before_json: string | null; after_json: string | null }[];
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    expect(JSON.stringify(rows)).not.toContain(NEW_PASSWORD);
    expect(rows[0]!.before_json).toBeNull();
    expect(rows[0]!.after_json).toBeNull();
    expect(t.db.prepare("SELECT actor_user_id, actor_membership_id FROM audit_logs WHERE action = 'owner_recovery.password_set'").get()).toMatchObject({ actor_user_id: expect.any(String), actor_membership_id: expect.any(String) });
  });

  it("a wrong token, an ordinary member and an unknown address give the identical refusal, and the password stays", async () => {
    await setup();
    const wrong = await recover({ token: TOKEN.replace(/.$/, "z") });
    const member = await recover({ email: "sam@example.com" });
    const unknown = await recover({ email: "nobody@example.com" });
    for (const r of [wrong, member, unknown]) expect(r.status).toBe(404);
    const strip = (b: { error: { requestId?: unknown } & Record<string, unknown> }) => ({ ...b.error, requestId: undefined });
    expect(strip(member.body)).toEqual(strip(wrong.body));
    expect(strip(unknown.body)).toEqual(strip(wrong.body));
    expect((await signIn("sam@example.com", PASSWORD)).status).toBe(200); // Sam's password is untouched
    expect((await signIn("owner@example.com", PASSWORD)).status).toBe(200);
  });

  it("checks the new password like any other (too short is refused, nothing changes)", async () => {
    await setup();
    const r = await recover({ password: "short" });
    expect(r.status).toBe(400);
    expect((await signIn("owner@example.com", PASSWORD)).status).toBe(200);
  });

  it("slows a guesser down: after five wrong tries even the right token is refused for a while", async () => {
    await setup();
    for (let i = 0; i < 5; i++) expect((await recover({ token: `wrong-token-number-${i}-0123456789-abcdefghijklmn` })).status).toBe(404);
    const blocked = await recover({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("rate_limited");
    expect((await signIn("owner@example.com", PASSWORD)).status).toBe(200); // still the old password
  });

});

describe("owner recovery status on /healthz", () => {
  it("shows only off, on or too_short, never the value", async () => {
    t = makeAuthApp();
    expect((await get(t.app, "/healthz")).body.ownerRecovery).toBe("off");
    t.cleanup();
    t = makeAuthApp({ config: withRegistration({ OWNER_RECOVERY_TOKEN: TOKEN }) });
    const on = await get(t.app, "/healthz");
    expect(on.body.ownerRecovery).toBe("on");
    expect(JSON.stringify(on.body)).not.toContain(TOKEN);
    t.cleanup();
    t = makeAuthApp({ config: withRegistration({ OWNER_RECOVERY_TOKEN: "too-short-value" }) });
    const short = await get(t.app, "/healthz");
    expect(short.body.ownerRecovery).toBe("too_short");
    expect(JSON.stringify(short.body)).not.toContain("too-short-value");
  });
});

describe("OWNER_RECOVERY_TOKEN setting", () => {
  it("is on only for at least 32 characters; a short or empty one is off and never stops the server or appears in a message", () => {
    expect(parseOwnerRecovery({})).toEqual({ token: undefined, tooShort: false });
    expect(parseOwnerRecovery({ OWNER_RECOVERY_TOKEN: "   " })).toEqual({ token: undefined, tooShort: false });
    expect(parseOwnerRecovery({ OWNER_RECOVERY_TOKEN: "too-short" })).toEqual({ token: undefined, tooShort: true });
    expect(parseOwnerRecovery({ OWNER_RECOVERY_TOKEN: ` ${TOKEN} ` })).toEqual({ token: TOKEN, tooShort: false });
    const r = loadConfig({ ...FAKE_ENV, OWNER_RECOVERY_TOKEN: "too-short" });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain("too-short");
  });
});
