import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/wait-rollout.sh");
let server: http.Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

/** A site that answers /healthz from a list of versions (the last one repeats); "502" is a bad gateway and "junk" is an answer with no version. */
async function site(answers: string[]): Promise<string> {
  let i = 0;
  server = http.createServer((req, res) => {
    const a = answers[Math.min(i++, answers.length - 1)]!;
    if (a === "502") { res.statusCode = 502; res.end("<html>Bad Gateway</html>"); return; }
    if (a === "junk") { res.end("not json"); return; }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, ready: true, version: a, migrations: { applied: 23, total: 23 } }));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const run = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const p = spawn("bash", [SCRIPT, ...args]);
  let out = ""; let err = "";
  p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (code) => resolve({ code, out, err }));
});

describe("deploy waits for the rollout (batch N)", () => {
  it("is confirmed once the new version has answered the required number of checks in a row", async () => {
    const base = await site(["new1234"]);
    const r = await run([base, "new1234", "4", "0.05", "20"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/ROLLOUT CONFIRMED: 4 checks in a row showed only version new1234/);
    expect(r.out.match(/rollout check/g)).toHaveLength(4);
  });

  it("an old answer, an error or junk in the middle starts the count again", async () => {
    const base = await site(["old0000", "new1234", "new1234", "old0000", "new1234", "502", "new1234", "new1234", "junk", "new1234", "new1234", "new1234"]);
    const r = await run([base, "new1234", "3", "0.05", "20"]);
    expect(r.code).toBe(0);
    expect(r.out.match(/rollout check/g)!.length).toBe(12); // the first run of three that is not broken is the last three
    expect(r.out).toMatch(/version old0000; 0 of 3 in a row/);
    expect(r.out).toMatch(/version no valid answer; 0 of 3 in a row/);
  });

  it("when the old version keeps answering it gives up at the limit, says so plainly, and does NOT report success", async () => {
    const base = await site(["old0000", "new1234", "old0000", "new1234"]);
    const r = await run([base, "new1234", "12", "0.1", "1.5"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/ROLLOUT NOT CONFIRMED/);
    expect(r.err).toMatch(/Do NOT treat it as done/);
    expect(r.out).not.toMatch(/ROLLOUT CONFIRMED/);
  });

  it("a site that does not answer at all is not confirmed either", async () => {
    const r = await run(["http://127.0.0.1:9", "new1234", "3", "0.1", "1"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/ROLLOUT NOT CONFIRMED/);
    expect(r.err).toMatch(/no valid answer/);
  });

  it("refuses wrong usage", async () => {
    expect((await run([])).code).not.toBe(0);
    expect((await run(["http://x", "v", "abc"])).code).toBe(2);
  });

  it("the deploy script uses it with twelve checks, 5 seconds apart and a 6 minute limit, and only says DONE after it succeeds", () => {
    const s = fs.readFileSync(path.resolve(import.meta.dirname, "../scripts/embarko-deploy.sh"), "utf8");
    expect(s).toMatch(/wait-rollout\.sh" "\$\{HEALTH_BASE:-https:\/\/\$APP\.embarko\.app\}" "\$VERSION" 12 5 360/);
    expect(s).toMatch(/if "\$\(dirname "\$0"\)\/wait-rollout\.sh"[^\n]*; then echo "DEPLOY DONE/);
    expect(s).toMatch(/DEPLOY NOT CONFIRMED[^\n]*exit 1/);
    expect(s.indexOf("DEPLOY DONE")).toBeGreaterThan(s.indexOf("wait-rollout.sh"));
    expect(s).not.toMatch(/live\)\s+echo "\$R"; exit 0/); // "live" alone is no longer the end
  });
});
