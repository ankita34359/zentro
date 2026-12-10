import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleDashed, Mail, Send, FileSpreadsheet, Unplug } from "lucide-react";
import { useEffect, useState } from "react";
import { connect, loadConnectScript, ViaSocketConnectError } from "viasocket-apps/browser";
import { FormAlert, FormField, FormNotice } from "@/components/common/FormField";
import { SelectField } from "@/components/common/SelectField";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/contexts/AuthContext";
import { problemText } from "@/lib/authForm";
import { appOptions, disconnectApp, getApps, listAppRuns, retryRun, saveConnection, saveRules, saveTarget, startConnect, testApp, type AppKey, type AppView, type RunView } from "@/services/apps";

const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : "never");
const RESULT: Record<string, { label: string; variant: "onTrack" | "atRisk" | "offTrack" | "dashed" }> = {
  succeeded: { label: "Done", variant: "onTrack" }, pending: { label: "Waiting", variant: "dashed" }, retrying: { label: "Will retry", variant: "atRisk" },
  failed: { label: "Failed", variant: "offTrack" }, unconfirmed: { label: "Not sure", variant: "atRisk" },
};
/** Plain words for the short reasons the server records. */
const REASON: Record<string, string> = {
  connection_lost: "The Google connection is no longer valid. Reconnect it.", rate_limited: "Google or viaSocket asked us to slow down.", flow_paused: "viaSocket had paused it. It was resumed.",
  plan_credits: "The viaSocket plan has no credits left.", refused: "viaSocket refused the request.", rejected: "The app refused the data. Check the sheet's headings.",
  no_answer: "No answer came back, so it may or may not have been written. Check, then send it again if needed.", unexpected_reply: "viaSocket gave an unexpected answer. It will look the connection up again.",
  not_connected: "The app was disconnected.", target_missing: "No sheet or addresses were chosen.", bad_payload: "The saved message was unreadable.",
};
const reasonOf = (r: RunView): string => (r.error ? `${REASON[r.error] ?? (r.error.startsWith("http_") ? `The app answered ${r.error.slice(5)}, so it may or may not have been written.` : r.error)}${r.detail ? ` (${r.detail})` : ""}` : "");

/**
 * Connect Google Sheets and Gmail through viaSocket's own Connect popup. The server asks viaSocket to run each action; nobody builds a flow.
 * The browser holds only a short token for the popup. Connection ids, run ids and keys never reach this page.
 */
export function ConnectedApps() {
  const { can } = useAuth();
  const manage = can("integrations.manage");
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["apps"], queryFn: getApps, retry: false });
  const runs = useQuery({ queryKey: ["apps", "runs"], queryFn: listAppRuns, retry: false });
  const refresh = () => { void qc.invalidateQueries({ queryKey: ["apps"] }); };
  const retry = useMutation({ mutationFn: retryRun, onSuccess: refresh });
  const o = q.data;
  return (
    <section aria-label="Connected apps" className="space-y-4">
      <div>
        <h2 className="text-heading font-semibold">Connected apps</h2>
        <p className="text-caption text-muted-foreground">Connect your Google account once. Zentro then adds a row to a Google Sheet or sends an email when the events you pick happen. You never build a flow. Only ids, names and numbers are sent, never private notes, evidence or review text.</p>
      </div>
      {!o ? <p className="text-caption text-muted-foreground">{q.isError ? problemText(q.error) : "Loading…"}</p> : (
        <>
          {!o.viaSocketConfigured && <FormAlert>viaSocket is not set up on this server yet, so nothing can be connected. The person who runs the server has to add the three viaSocket settings (the status card above shows which are missing).</FormAlert>}
          <div className="grid gap-6 lg:grid-cols-2">{o.apps.map((a) => <AppCard key={a.app} view={a} manage={manage} configured={o.viaSocketConfigured} columns={o.columns} maxRecipients={o.limits.maxRecipients} onChange={refresh} />)}</div>
          <p className="text-caption text-muted-foreground">Limits: up to {o.limits.sheetsPerHour} rows an hour and {o.limits.emailsPerDay} emails a day. A call that failed before it left Zentro is tried again (up to {o.limits.maxAttempts} times, after {o.limits.retryMinutes.join(", ")} minutes). A call that may already have been written is never repeated by itself, so you never get a row or an email twice; you can send it again by hand.</p>
        </>
      )}
      <Card aria-label="Connected apps log">
        <CardHeader><CardTitle>Connected apps log</CardTitle><CardDescription>The last 50 rows and emails: when, which app and event, and what happened. What was sent is not shown here.</CardDescription></CardHeader>
        <CardContent>
          {runs.isPending ? <p className="text-caption text-muted-foreground">Loading…</p> : runs.isError ? <FormAlert>{problemText(runs.error)}</FormAlert> : runs.data.length === 0 ? <p className="text-label text-muted-foreground">Nothing has been sent to a connected app yet.</p> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[38rem] text-label">
                <caption className="sr-only">Connected apps log</caption>
                <thead><tr className="text-left text-caption text-muted-foreground"><th scope="col" className="py-1 font-medium">Time</th><th scope="col" className="py-1 font-medium">App</th><th scope="col" className="py-1 font-medium">Event</th><th scope="col" className="py-1 font-medium">Result</th><th scope="col" className="py-1 font-medium">Why</th><th scope="col" className="py-1 font-medium">Tries</th></tr></thead>
                <tbody>{runs.data.map((r) => (
                  <tr key={r.id} className="border-t align-top">
                    <td className="py-1.5">{when(r.at)}</td><td className="py-1.5">{r.app === "sheets" ? "Google Sheets" : "Email"}</td><td className="py-1.5"><code>{r.eventType}</code>{r.isTest ? " (test)" : ""}</td>
                    <td className="py-1.5"><Badge variant={RESULT[r.status]?.variant ?? "dashed"}>{RESULT[r.status]?.label ?? r.status}</Badge></td>
                    <td className="py-1.5 text-caption">{reasonOf(r)}{manage && (r.status === "failed" || r.status === "unconfirmed") && <Button size="sm" variant="ghost" className="ml-1" disabled={retry.isPending} onClick={() => retry.mutate(r.id)}>Send again</Button>}</td>
                    <td className="py-1.5 tabular-nums">{r.attempts}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
          {retry.isError && <FormAlert>{problemText(retry.error)}</FormAlert>}
        </CardContent>
      </Card>
    </section>
  );
}

function AppCard({ view, manage, configured, columns, maxRecipients, onChange }: { view: AppView; manage: boolean; configured: boolean; columns: string[]; maxRecipients: number; onChange: () => void }) {
  const app = view.app;
  const needsConnect = view.status !== "connected";
  // fetched when the card appears, so the popup can open straight on the click (a browser blocks a popup opened after a wait)
  const prep = useQuery({ queryKey: ["apps-connect", app], queryFn: () => startConnect(app), enabled: manage && configured && needsConnect, staleTime: Infinity, gcTime: 0, retry: false });
  useEffect(() => { if (prep.data) void loadConnectScript().catch(() => undefined); }, [prep.data]);
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const saved = useMutation({ mutationFn: (authId: string) => saveConnection(app, authId), onSuccess: () => { setNote(`${view.name} is connected.`); setProblem(null); onChange(); }, onError: (e) => setProblem(problemText(e)) });
  const dis = useMutation({ mutationFn: () => disconnectApp(app), onSuccess: () => { setConfirm(false); setNote(`${view.name} was disconnected.`); onChange(); }, onError: (e) => setProblem(problemText(e)) });
  const rules = useMutation({ mutationFn: (b: { enabled?: boolean; events?: Record<string, boolean> }) => saveRules(app, b), onSuccess: () => { setProblem(null); onChange(); }, onError: (e) => setProblem(problemText(e)) });
  const test = useMutation({ mutationFn: () => testApp(app), onSuccess: (r) => { setProblem(null); setNote(r.status === "succeeded" ? `Test sent. Check ${app === "sheets" ? "the sheet for a row marked as a test" : "the inbox"}.` : `The test did not go through (${RESULT[r.status]?.label ?? r.status}). See the log below.`); onChange(); }, onError: (e) => setProblem(problemText(e)) });

  const click = async () => {
    const p = prep.data;
    if (!p) return;
    setNote(null); setProblem(null);
    try {
      const r = await connect({ embedToken: p.embedToken, serviceId: p.serviceId, actions: [p.actionId], skipActionSelection: true, ...(p.authId ? { authId: p.authId } : {}), onLateSuccess: (res) => saved.mutate(res.authId) });
      saved.mutate(r.authId);
    } catch (e) {
      if (e instanceof ViaSocketConnectError && e.code === "closed") setNote("The sign-in window was closed before it finished. Click Connect to try again.");
      else setProblem(e instanceof ViaSocketConnectError ? `viaSocket could not connect (${e.code}). Try again.` : problemText(e));
    }
  };

  return (
    <Card aria-label={view.name}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">{app === "sheets" ? <FileSpreadsheet aria-hidden="true" className="size-5" /> : <Mail aria-hidden="true" className="size-5" />}{view.name}
          {view.status === "connected" ? <Badge variant="onTrack">Connected</Badge> : view.status === "expired" ? <Badge variant="atRisk">Needs reconnecting</Badge> : <Badge variant="dashed">Not connected</Badge>}
        </CardTitle>
        <CardDescription>{app === "sheets" ? "Adds one row to a Google Sheet for each event you switch on." : "Sends one email to the addresses you choose for each event you switch on."}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {view.accountLabel && <p className="text-label">Account: <strong>{view.accountLabel}</strong></p>}
        {note && <FormNotice>{note}</FormNotice>}
        {problem && <FormAlert>{problem}</FormAlert>}
        {needsConnect ? (
          manage ? (
            <div className="space-y-2">
              <Button disabled={!configured || !prep.data || saved.isPending} onClick={() => void click()}>{view.status === "expired" ? `Reconnect ${view.name}` : `Connect ${view.name}`}</Button>
              <p className="text-caption text-muted-foreground">{app === "sheets" ? "A Google sign-in window opens. Choose the Google account whose spreadsheets Zentro may add rows to, then click Allow." : "A Google sign-in window opens. Choose the Gmail account the emails are sent from, then click Allow."}</p>
              {prep.isError && <FormAlert>{problemText(prep.error)}</FormAlert>}
              {view.status === "expired" && view.connected && <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}><Unplug aria-hidden="true" /> Disconnect instead</Button>}
            </div>
          ) : <p className="text-label text-muted-foreground">An administrator can connect this app.</p>
        ) : (
          <>
            {manage && (app === "sheets" ? <SheetsTarget view={view} onSaved={onChange} /> : <MailTarget view={view} max={maxRecipients} onSaved={onChange} />)}
            {!manage && view.target && <p className="text-label">{view.target.spreadsheetName ? `Rows go to "${view.target.spreadsheetName}", sheet "${view.target.tabName}".` : `Emails go to ${view.target.recipientCount} address${view.target.recipientCount === 1 ? "" : "es"}.`}</p>}
            {app === "sheets" && <p className="text-caption text-muted-foreground">Row 1 of the sheet needs these headings (any order): {columns.join(", ")}.</p>}
            <fieldset className="space-y-1" disabled={!manage || !view.targetReady}>
              <legend className="text-label font-semibold">Events that {app === "sheets" ? "add a row" : "send an email"}</legend>
              {view.events.map((e) => (
                <label key={e.type} className="flex items-start gap-2 text-label"><input type="checkbox" className="mt-1" checked={e.enabled} onChange={(ev) => rules.mutate({ events: { [e.type]: ev.target.checked } })} /> <span><code>{e.type}</code> <span className="text-muted-foreground">{e.description}</span></span></label>
              ))}
            </fieldset>
            {!view.targetReady && manage && <p className="text-caption text-muted-foreground">Choose {app === "sheets" ? "the spreadsheet and the sheet" : "who gets the emails"} above, then you can pick events.</p>}
            {manage && (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant={view.enabled ? "outline" : "default"} disabled={rules.isPending || !view.targetReady} onClick={() => rules.mutate({ enabled: !view.enabled })}>{view.enabled ? `Switch ${view.name} off` : `Switch ${view.name} on`}</Button>
                <Button variant="outline" disabled={test.isPending || !view.targetReady} onClick={() => test.mutate()}><Send aria-hidden="true" /> {app === "sheets" ? "Send a test row" : "Send a test email"}</Button>
                {view.enabled ? <Badge variant="onTrack"><CheckCircle2 aria-hidden="true" className="mr-1 size-3" />On</Badge> : <Badge variant="dashed"><CircleDashed aria-hidden="true" className="mr-1 size-3" />Off</Badge>}
                <Button variant="ghost" className="ml-auto" onClick={() => setConfirm(true)}><Unplug aria-hidden="true" /> Disconnect</Button>
              </div>
            )}
          </>
        )}
        {confirm && manage && (
          <div role="group" aria-label={`Disconnect ${view.name}`} className="flex flex-wrap items-center gap-2 rounded-lg border p-2 text-label">
            <span>Disconnect {view.name}? Nothing more is sent. You can connect again later.</span>
            <Button size="sm" variant="outline" disabled={dis.isPending} onClick={() => dis.mutate()}>Yes, disconnect</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>Keep it</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function SheetsTarget({ view, onSaved }: { view: AppView; onSaved: () => void }) {
  const [editing, setEditing] = useState(!view.targetReady);
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => { const h = setTimeout(() => setTerm(search.trim()), 300); return () => clearTimeout(h); }, [search]);
  const [sheetId, setSheetId] = useState("");
  const [tabId, setTabId] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const sheets = useQuery({ queryKey: ["apps", "sheets", "spreadsheets", term], queryFn: () => appOptions("sheets", { field: "spreadsheet", ...(term ? { search: term } : {}) }), enabled: editing, retry: false });
  const tabs = useQuery({ queryKey: ["apps", "sheets", "tabs", sheetId], queryFn: () => appOptions("sheets", { field: "tab", spreadsheetId: sheetId }), enabled: editing && sheetId !== "", retry: false });
  const save = useMutation({
    mutationFn: () => saveTarget("sheets", { spreadsheetId: sheetId, spreadsheetName: sheets.data?.options.find((o) => o.value === sheetId)?.label ?? "", tabId }),
    onSuccess: () => { setEditing(false); setProblem(null); onSaved(); }, onError: (e) => setProblem(problemText(e)),
  });
  if (!editing) {
    return (
      <div className="space-y-1">
        <p className="text-label">Rows go to <strong>{view.target?.spreadsheetName}</strong>, sheet <strong>{view.target?.tabName}</strong>.</p>
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Change spreadsheet or sheet</Button>
      </div>
    );
  }
  return (
    <form aria-label="Choose the spreadsheet" className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (sheetId && tabId) save.mutate(); }}>
      <FormField label="Find a spreadsheet" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Type part of its name" autoComplete="off" />
      <SelectField label="Spreadsheet" value={sheetId} onChange={(e) => { setSheetId(e.target.value); setTabId(""); }} disabled={sheets.isPending}>
        <option value="">{sheets.isPending ? "Loading…" : "Choose a spreadsheet…"}</option>
        {(sheets.data?.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </SelectField>
      {sheets.isError && <FormAlert>{problemText(sheets.error)}</FormAlert>}
      {sheets.data?.hasMore && <p className="text-caption text-muted-foreground">Only the first spreadsheets are listed. Type in the box above to narrow the list.</p>}
      {sheets.data && sheets.data.options.length === 0 && <p className="text-caption text-muted-foreground">{sheets.data.message ?? "No spreadsheet found in this Google account."}</p>}
      {sheetId && (
        <SelectField label="Sheet (tab)" value={tabId} onChange={(e) => setTabId(e.target.value)} disabled={tabs.isPending}>
          <option value="">{tabs.isPending ? "Loading…" : "Choose a sheet…"}</option>
          {(tabs.data?.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </SelectField>
      )}
      {tabs.isError && <FormAlert>{problemText(tabs.error)}</FormAlert>}
      {problem && <FormAlert>{problem}</FormAlert>}
      <div className="flex gap-2">
        <Button type="submit" disabled={!sheetId || !tabId || save.isPending}>Use this sheet</Button>
        {view.targetReady && <Button type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>}
      </div>
    </form>
  );
}

function MailTarget({ view, max, onSaved }: { view: AppView; max: number; onSaved: () => void }) {
  const [editing, setEditing] = useState(!view.targetReady);
  const [list, setList] = useState((view.target?.recipients ?? []).join(", "));
  const [prefix, setPrefix] = useState(view.target?.subjectPrefix ?? "[Zentro]");
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => saveTarget("gmail", { recipients: list.split(/[\s,;]+/).filter(Boolean), subjectPrefix: prefix }),
    onSuccess: () => { setEditing(false); setProblem(null); onSaved(); }, onError: (e) => setProblem(problemText(e)),
  });
  if (!editing) {
    return (
      <div className="space-y-1">
        <p className="text-label">Emails go to {view.target?.recipients?.join(", ")}.</p>
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Change who gets the emails</Button>
      </div>
    );
  }
  return (
    <form aria-label="Choose who gets the emails" className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <FormField label="Send emails to" value={list} onChange={(e) => setList(e.target.value)} placeholder="name@company.com, other@company.com" hint={`Up to ${max} addresses, separated by commas.`} autoComplete="off" />
      <FormField label="Start of the subject" value={prefix} onChange={(e) => setPrefix(e.target.value)} maxLength={40} />
      {problem && <FormAlert>{problem}</FormAlert>}
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending || list.trim() === ""}>Save addresses</Button>
        {view.targetReady && <Button type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>}
      </div>
    </form>
  );
}
