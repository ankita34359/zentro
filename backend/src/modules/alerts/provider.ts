/**
 * The alert provider interface (M91). Zentro talks to an alert service only through this, so the service can change, and tests use a fake one and
 * never touch the network. The M91 send URL is a SECRET: it is read from the server setting M91_SEND_URL at the moment of a call, never stored,
 * logged, returned or put in an error.
 */
export interface AlertOption { key: string; label: string }
export interface AlertRequest {
  title: string;
  description: string;
  /** Where the alert leads back into Zentro (an absolute address). */
  link: string;
  options: AlertOption[];
  /** Where the service answers (an absolute address with the alert's one-time token); null when this app's public address is not known yet. */
  callbackUrl: string | null;
  /** Our own id for the alert, so an answer can be matched to it. */
  reference: string;
  timeoutMs: number;
}
export interface SendResult { externalId: string | null; status: number }
export interface StatusResult { decision: string | null; decidedBy: string | null }

/** A failure with a short, fixed word, safe to show: never a reply body or an address. `retryable` is true only for a failure to SEND (network, timeout, 408, 429, 5xx). */
export class AlertProviderError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly status: number | null = null) { super(code); }
}

export interface AlertProvider {
  readonly name: string;
  /** Whether the provider could be used at all (for M91: the setting is present). Never reveals the setting. */
  isConfigured(): boolean;
  send(req: AlertRequest): Promise<SendResult>;
  /** "Test the connection": a request WITHOUT a title, which the service treats as a connection test and sends no alert to anyone's phone. */
  testConnection(timeoutMs: number): Promise<{ ok: boolean; status: number | null }>;
  /** Reads the decision from the service, when it can be read; null when there is none yet. Providers that cannot read it say so by returning "unsupported". */
  readStatus(externalId: string, timeoutMs: number): Promise<StatusResult | null | "unsupported">;
}

const retryable = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/**
 * M91 (Walkover's alert app). WHAT IS KNOWN: Zentro calls a send URL with a title; a request without a title only tests the connection and sends nothing;
 * a person answers on the phone; the answer is read from M91 or arrives at a callback address.
 * WHAT IS ASSUMED (not in the repository or its docs, to be confirmed with M91 and changed in this one file): the body is JSON with the fields
 * below, any 2xx is success, the reply may carry an id (`id`, `alertId` or `request_id`), and the send URL needs no other credential. Reading a status
 * is not implemented because no status address is known: answers arrive at the callback address.
 */
export class M91Provider implements AlertProvider {
  readonly name = "m91";
  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private readonly fetchImpl: typeof fetch = fetch) {}

  isConfigured(): boolean { return (this.env.M91_SEND_URL ?? "").trim() !== ""; }

  private async post(body: Record<string, unknown>, timeoutMs: number): Promise<{ status: number; json: unknown }> {
    const url = (this.env.M91_SEND_URL ?? "").trim();
    if (!url) throw new AlertProviderError("not_connected", false);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Zentro-Alerts/1" }, body: JSON.stringify(body), redirect: "manual", signal: ctl.signal });
      let json: unknown = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, json };
    } catch (e) {
      throw new AlertProviderError((e as { name?: string })?.name === "AbortError" ? "timeout" : "network", true);
    } finally {
      clearTimeout(timer);
    }
  }

  async send(req: AlertRequest): Promise<SendResult> {
    const { status, json } = await this.post({
      title: req.title, description: req.description, link: req.link, reference: req.reference,
      options: req.options.map((o) => o.label), option_keys: req.options.map((o) => o.key),
      ...(req.callbackUrl ? { callback_url: req.callbackUrl } : {}),
    }, req.timeoutMs);
    if (status < 200 || status >= 300) throw new AlertProviderError(`http_${status}`, retryable(status), status);
    const j = (json ?? {}) as Record<string, unknown>;
    const id = j.id ?? j.alertId ?? j.request_id;
    return { externalId: typeof id === "string" || typeof id === "number" ? String(id).slice(0, 120) : null, status };
  }

  async testConnection(timeoutMs: number): Promise<{ ok: boolean; status: number | null }> {
    try {
      const { status } = await this.post({}, timeoutMs); // no title: nothing is sent to anyone
      return { ok: status >= 200 && status < 300, status };
    } catch (e) {
      if (e instanceof AlertProviderError && e.code === "not_connected") throw e;
      return { ok: false, status: null };
    }
  }

  async readStatus(): Promise<"unsupported"> { return "unsupported"; }
}
