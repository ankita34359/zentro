import type { LogLevel } from "../lib/logger.js";

export interface Config {
  sessionSecret: string;
  encryptionKey: string;
  appUrl: string | undefined;
  logLevel: LogLevel;
  trustProxy: number;
  nodeEnv: string;
  registration: Registration;
  /** Owner password recovery: only when the person running the server sets OWNER_RECOVERY_TOKEN (at least 32 characters). Unset or too short means OFF. */
  ownerRecoveryToken?: string | undefined;
  /** OWNER_RECOVERY_TOKEN was set but is too short, so recovery stays off (only a fact, never the value). */
  ownerRecoveryTooShort?: boolean;
  /** The three viaSocket settings, only when all are present. Only the server reads them; nothing ever prints or returns them. */
  viasocket?: { orgId: string; projectId: string; secret: string } | undefined;
}

/**
 * Who may create an account. FAIL CLOSED: anything but a complete, valid setting means "closed". A missing or wrong
 * setting here never puts the server into holding mode (only SESSION_SECRET and ENCRYPTION_KEY do that); existing
 * logins keep working and only new registrations are refused.
 */
export type Registration =
  | { mode: "closed"; code?: undefined }
  | { mode: "code"; code: string }
  | { mode: "open"; code?: undefined };

/** The registration code must be at least this long, so a trivial one cannot be guessed. */
export const MIN_REGISTRATION_CODE_LENGTH = 8;

/** Exported for tests. `REGISTRATION_MODE`: `code` (needs REGISTRATION_CODE), `open`; anything else is closed. */
export function parseRegistration(env: NodeJS.ProcessEnv): Registration {
  const mode = (env.REGISTRATION_MODE ?? "").trim().toLowerCase();
  if (mode === "open") return { mode: "open" };
  if (mode === "code") {
    const code = env.REGISTRATION_CODE ?? "";
    if (code.trim().length >= MIN_REGISTRATION_CODE_LENGTH) return { mode: "code", code: code.trim() };
  }
  return { mode: "closed" };
}

/** The recovery token must be at least this long: it is typed once by a person but must be impossible to guess. */
export const MIN_OWNER_RECOVERY_TOKEN_LENGTH = 32;

/** Exported for tests. A missing or too-short token is simply OFF (never an error that would stop the server). */
export function parseOwnerRecovery(env: NodeJS.ProcessEnv): { token: string | undefined; tooShort: boolean } {
  const t = (env.OWNER_RECOVERY_TOKEN ?? "").trim();
  if (t === "") return { token: undefined, tooShort: false };
  if (t.length < MIN_OWNER_RECOVERY_TOKEN_LENGTH) return { token: undefined, tooShort: true };
  return { token: t, tooShort: false };
}

/** All three settings or nothing: a half-set integration is simply off. Never an error that would stop the server, never a value in any message. */
export function parseViaSocket(env: NodeJS.ProcessEnv): { orgId: string; projectId: string; secret: string } | undefined {
  const orgId = (env.VIASOCKET_ORG_ID ?? "").trim();
  const projectId = (env.VIASOCKET_PROJECT_ID ?? "").trim();
  const secret = (env.VIASOCKET_EMBED_SECRET ?? "").trim();
  return orgId && projectId && secret ? { orgId, projectId, secret } : undefined;
}

export type ConfigResult =
  | { ok: true; config: Config }
  | { ok: false; missing: string[]; invalid: { name: string; reason: string }[] };

/** Settings the server cannot run without. The owner types these on Embarko's App setup page. */
export const REQUIRED_SETTINGS = ["SESSION_SECRET", "ENCRYPTION_KEY"] as const;

const MIN_SECRET_LENGTH = 32;
const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

/**
 * Reads and checks the environment. Only NAMES and fixed reasons are ever reported: a value
 * (even a wrong one) is never copied into a message, a log line or a page.
 */
export function loadConfig(env: NodeJS.ProcessEnv): ConfigResult {
  const missing: string[] = [];
  const invalid: { name: string; reason: string }[] = [];

  for (const name of REQUIRED_SETTINGS) {
    const v = env[name];
    if (v === undefined || v.trim() === "") missing.push(name);
    else if (v.length < MIN_SECRET_LENGTH) invalid.push({ name, reason: `must be at least ${MIN_SECRET_LENGTH} characters` });
  }
  const sessionSecret = env.SESSION_SECRET ?? "";
  const encryptionKey = env.ENCRYPTION_KEY ?? "";
  if (sessionSecret && encryptionKey && sessionSecret === encryptionKey) {
    invalid.push({ name: "ENCRYPTION_KEY", reason: "must differ from SESSION_SECRET" });
  }

  let appUrl: string | undefined;
  if (env.APP_URL && env.APP_URL.trim() !== "") {
    try {
      const u = new URL(env.APP_URL.trim());
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("scheme");
      appUrl = u.origin; // drops any trailing slash or path
    } catch {
      invalid.push({ name: "APP_URL", reason: "must be a full web address such as https://zentro.embarko.app" });
    }
  }

  let logLevel: LogLevel = "info";
  if (env.LOG_LEVEL && env.LOG_LEVEL.trim() !== "") {
    const l = env.LOG_LEVEL.trim().toLowerCase() as LogLevel;
    if (LEVELS.includes(l)) logLevel = l;
    else invalid.push({ name: "LOG_LEVEL", reason: "must be debug, info, warn or error" });
  }

  let trustProxy = 1;
  if (env.TRUST_PROXY && env.TRUST_PROXY.trim() !== "") {
    const n = Number(env.TRUST_PROXY);
    if (Number.isInteger(n) && n >= 0 && n <= 10) trustProxy = n;
    else invalid.push({ name: "TRUST_PROXY", reason: "must be a whole number from 0 to 10" });
  }

  if (missing.length > 0 || invalid.length > 0) return { ok: false, missing, invalid };
  const recovery = parseOwnerRecovery(env);
  return {
    ok: true,
    config: {
      sessionSecret,
      encryptionKey,
      appUrl,
      logLevel,
      trustProxy,
      nodeEnv: env.NODE_ENV ?? "development",
      registration: parseRegistration(env),
      ownerRecoveryToken: recovery.token,
      ownerRecoveryTooShort: recovery.tooShort,
      viasocket: parseViaSocket(env),
    },
  };
}

/** The sentence shown on the holding page and in the 503 answer. Names only. */
export function describeProblem(r: Extract<ConfigResult, { ok: false }>): string {
  const parts: string[] = [];
  if (r.missing.length > 0) parts.push(`Server is missing: ${r.missing.join(", ")}`);
  if (r.invalid.length > 0) {
    parts.push(`Server has invalid settings: ${r.invalid.map((i) => `${i.name} (${i.reason})`).join(", ")}`);
  }
  return parts.join(". ");
}
