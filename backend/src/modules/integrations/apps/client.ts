import { ViaSocket, ViaSocketError } from "viasocket-apps";

/** What went wrong with a viaSocket call: the HTTP status (null when no answer came) and viaSocket's own message. */
export class AppsError extends Error {
  constructor(message: string, readonly status: number | null) { super(message); }
}
export interface AppConnection { authId: string; serviceId: string; label: string | null; expired: boolean }
export interface AppOption { label: string; value: string }
export interface OptionsResult { options: AppOption[]; hasMore: boolean; paginate: unknown; message?: string }

/**
 * Every viaSocket call Zentro makes, in one place. `userId` is the organization id (one viaSocket "user" per organization: an administrator connects
 * the company's account once and the company uses it). Production uses `ViaSocketAppsClient`; tests give the service a fake and never touch the network.
 * Nothing here is ever logged: tokens, auth ids and script ids are credentials.
 */
export interface AppsClient {
  /** Whether the three server settings exist. Says nothing about their values. */
  readonly configured: boolean;
  serviceId(slug: string): Promise<string>;
  embedToken(userId: string): Promise<string>;
  connections(userId: string): Promise<AppConnection[]>;
  options(userId: string, slug: string, actionKey: string, p: { version: string; fieldKey: string; authId: string; existingFields?: Record<string, unknown>; search?: string; paginate?: unknown }): Promise<OptionsResult>;
  /** The saved flow for this app if there is one, otherwise a new one (never two for one app). */
  scriptFor(userId: string, slug: string, authId: string): Promise<string>;
  run(scriptId: string, actionKey: string, version: string, input: Record<string, unknown>): Promise<unknown>;
  resume(userId: string, scriptId: string): Promise<void>;
  removeFlow(userId: string, scriptId: string): Promise<void>;
  revoke(userId: string, authId: string): Promise<void>;
}

export interface ViaSocketSettings { orgId: string; projectId: string; secret: string }

/** The label viaSocket gives a connection is often a JSON text like {"Email":"someone@example.com"}: show the first value. */
export function accountLabel(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const o = JSON.parse(raw) as unknown;
    if (o && typeof o === "object") { const v = Object.values(o as Record<string, unknown>).find((x) => typeof x === "string" && x.trim() !== ""); if (typeof v === "string") return v.slice(0, 80); }
  } catch { /* plain text */ }
  return raw.slice(0, 80);
}

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) {
    if (e instanceof ViaSocketError) throw new AppsError(e.message, e.status);
    throw new AppsError(e instanceof Error ? e.message : "viaSocket call failed", null);
  }
};

export class ViaSocketAppsClient implements AppsClient {
  readonly configured: boolean;
  private client: ViaSocket | null = null;
  constructor(private readonly s: ViaSocketSettings | undefined) { this.configured = Boolean(s?.orgId && s.projectId && s.secret); }
  private vs(): ViaSocket {
    if (!this.s || !this.configured) throw new AppsError("viaSocket is not set up on this server", null);
    this.client ??= new ViaSocket({ orgId: this.s.orgId, projectId: this.s.projectId, secret: this.s.secret });
    return this.client;
  }
  serviceId(slug: string): Promise<string> { return wrap(() => this.vs().catalog.serviceIdFor(slug)); }
  embedToken(userId: string): Promise<string> { return wrap(() => this.vs().user(userId).token()); }
  connections(userId: string): Promise<AppConnection[]> {
    return wrap(async () => (await this.vs().user(userId).listConnections()).flatMap((c) => {
      const authId = typeof c.identifier === "string" ? c.identifier : typeof c["id"] === "string" ? (c["id"] as string) : "";
      return authId ? [{ authId, serviceId: String(c.service_id ?? ""), label: accountLabel(c.connection_label), expired: c.isExpired === true }] : [];
    }));
  }
  options(userId: string, slug: string, actionKey: string, p: { version: string; fieldKey: string; authId: string; existingFields?: Record<string, unknown>; search?: string; paginate?: unknown }): Promise<OptionsResult> {
    return wrap(async () => {
      const r = await this.vs().user(userId).listOptions(slug, actionKey, { fieldKey: p.fieldKey, authId: p.authId, version: p.version, ...(p.existingFields ? { existingFields: p.existingFields } : {}), ...(p.search ? { search: p.search } : {}), ...(p.paginate !== undefined && p.paginate !== null ? { paginate: p.paginate } : {}) });
      return { options: r.options.map((o) => ({ label: String(o.label), value: String(o.value) })), hasMore: r.hasMore, paginate: r.paginate, ...(r.message ? { message: r.message } : {}) };
    });
  }
  scriptFor(userId: string, slug: string, authId: string): Promise<string> {
    return wrap(async () => {
      const u = this.vs().user(userId);
      return (await u.findEnabled(slug)) ?? (await u.enable(slug, authId)).scriptId;
    });
  }
  run(scriptId: string, actionKey: string, version: string, input: Record<string, unknown>): Promise<unknown> {
    return wrap(() => this.vs().runAction(scriptId, actionKey, input, { version }));
  }
  async resume(userId: string, scriptId: string): Promise<void> { await wrap(() => this.vs().user(userId).enableFlow(scriptId)); }
  async removeFlow(userId: string, scriptId: string): Promise<void> { await wrap(() => this.vs().user(userId).setFlowStatus(scriptId, 0)); }
  revoke(userId: string, authId: string): Promise<void> { return wrap(() => this.vs().user(userId).revokeConnection(authId)); }
}
