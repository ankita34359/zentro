import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, PlugZap } from "lucide-react";
import { Link } from "react-router";
import { FormAlert, FormNotice } from "@/components/common/FormField";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/contexts/AuthContext";
import { problemText } from "@/lib/authForm";
import { getAlertHistory, getAlerts, saveAlerts, sendTestAlert, testAlertConnection } from "@/services/alerts";

const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : "");
const STATUS_VARIANT: Record<string, "onTrack" | "atRisk" | "offTrack" | "dashed" | "info"> = { answered: "onTrack", sent: "info", queued: "dashed", retrying: "atRisk", failed: "offTrack", suppressed: "dashed", capped: "dashed", demo: "dashed" };

/** M91 alerts: connected yes/no (never the address), one switch per alert event (off by default), the two tests, and the history of alerts and the decisions. */
export function M91Card() {
  const { can } = useAuth();
  const manage = can("integrations.manage");
  const qc = useQueryClient();
  const view = useQuery({ queryKey: ["alerts", "view"], queryFn: getAlerts, retry: false });
  const history = useQuery({ queryKey: ["alerts", "history"], queryFn: getAlertHistory, retry: false });
  const refresh = () => { void qc.invalidateQueries({ queryKey: ["alerts"] }); void qc.invalidateQueries({ queryKey: ["integrations"] }); };
  const save = useMutation({ mutationFn: saveAlerts, onSuccess: refresh });
  const test = useMutation({ mutationFn: sendTestAlert, onSettled: refresh });
  const conn = useMutation({ mutationFn: testAlertConnection });
  const v = view.data;
  return (
    <Card aria-label="M91 alerts">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2"><BellRing aria-hidden="true" className="size-5" /> M91 alerts {v && <Badge variant={v.connected ? "onTrack" : "dashed"}>{v.connected ? "Connected" : "Not connected"}</Badge>}</CardTitle>
        <CardDescription>Zentro asks M91 to alert people's phones when something important happens, and shows the answer next to the record. Alerts carry only ids, names and numbers your organization owns, with a link back here.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!v ? <p className="text-caption text-muted-foreground">{view.isError ? problemText(view.error) : "Loading…"}</p> : (
          <>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-label">
              <dt className="text-muted-foreground">M91 send address</dt>
              <dd>{v.setting.set ? <><Badge variant="onTrack">Set</Badge> <span className="text-caption text-muted-foreground">(kept as a secret in the server setting {v.setting.name}; never shown)</span></> : <><Badge variant="dashed">Not set</Badge> <span className="text-caption text-muted-foreground">M91 is not connected. Whoever runs the server adds {v.setting.name}.</span></>}</dd>
              <dt className="text-muted-foreground">Answers can come back</dt>
              <dd>{v.callbackReady ? "Yes" : "Not yet: it is learned the first time an administrator saves a switch or sends a test alert"}</dd>
              <dt className="text-muted-foreground">Sent today</dt><dd>{v.sentToday} of {v.limits.dailyMax}</dd>
            </dl>
            {!v.connected && <p role="status" className="rounded-lg border border-dashed bg-muted/30 p-3 text-label font-medium">M91 is not connected.</p>}
            <fieldset className="space-y-1" disabled={!manage || !v.connected}>
              <legend className="text-label font-semibold">Alert events (all off until you switch them on)</legend>
              {v.events.map((e) => (
                <label key={e.key} className="flex items-start gap-2 text-label"><input type="checkbox" className="mt-1" checked={e.enabled} onChange={(ev) => save.mutate({ [e.key]: ev.target.checked })} /> <span>{e.label} <span className="text-muted-foreground">{e.description}</span></span></label>
              ))}
            </fieldset>
            <p className="text-caption text-muted-foreground">The answers on offer: {v.options.map((o) => o.label).join(", ")}. The same thing is not alerted twice within {v.limits.dedupeHours} hours, at most {v.limits.dailyMax} alerts are sent a day, a send waits {v.limits.timeoutSeconds} seconds at most and is tried up to {v.limits.maxAttempts} times if it cannot be sent. Snooze pauses that alert for {v.limits.snoozeHours} hours. Only what happens after a switch is turned on is alerted.</p>
            {manage && (
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={!v.connected || conn.isPending} onClick={() => conn.mutate()}><PlugZap aria-hidden="true" /> Test the connection</Button>
                <Button variant="outline" disabled={!v.connected || test.isPending} onClick={() => test.mutate()}><BellRing aria-hidden="true" /> Send test alert</Button>
              </div>
            )}
            {conn.isSuccess && <FormNotice>{conn.data.ok ? `M91 answered${conn.data.status ? ` (${conn.data.status})` : ""}. Nothing was sent to anyone's phone.` : "M91 did not answer well. Nothing was sent to anyone's phone."}</FormNotice>}
            {conn.isError && <FormAlert>{problemText(conn.error)}</FormAlert>}
            {test.isSuccess && <FormNotice>{test.data.status === "sent" ? "A real test alert was sent. It is marked [TEST]." : `The test alert could not be sent (${test.data.note ?? test.data.statusLabel}).`}</FormNotice>}
            {test.isError && <FormAlert>{problemText(test.error)}</FormAlert>}
            {save.isError && <FormAlert>{problemText(save.error)}</FormAlert>}
          </>
        )}
        <div>
          <h3 className="mb-1 text-label font-semibold">Alert history</h3>
          {history.isPending ? <p className="text-caption text-muted-foreground">Loading…</p> : history.isError ? <FormAlert>{problemText(history.error)}</FormAlert> : history.data.length === 0 ? <p className="text-label text-muted-foreground">No alert has been raised yet.</p> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-label">
                <caption className="sr-only">Alert history</caption>
                <thead><tr className="text-left text-caption text-muted-foreground"><th scope="col" className="py-1 font-medium">Time</th><th scope="col" className="py-1 font-medium">Event</th><th scope="col" className="py-1 font-medium">Record</th><th scope="col" className="py-1 font-medium">Status</th><th scope="col" className="py-1 font-medium">Decision</th></tr></thead>
                <tbody>{history.data.map((h) => (
                  <tr key={h.id} className="border-t align-top">
                    <td className="py-1.5">{when(h.at)}</td>
                    <td className="py-1.5">{h.eventLabel}</td>
                    <td className="py-1.5">{h.link ? <Link className="text-primary-ink underline" to={h.link}>{h.title}</Link> : h.title}</td>
                    <td className="py-1.5"><Badge variant={STATUS_VARIANT[h.status] ?? "dashed"}>{h.statusLabel}</Badge>{h.note && <span className="ml-1 text-caption text-muted-foreground">{h.note}</span>}</td>
                    <td className="py-1.5">{h.decision ? <>{h.decision}{h.decidedBy ? ` (${h.decidedBy})` : ""}<span className="block text-caption text-muted-foreground">{when(h.decidedAt)}{h.snoozedUntil ? `; paused until ${when(h.snoozedUntil)}` : ""}</span></> : <span className="text-muted-foreground">none</span>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
