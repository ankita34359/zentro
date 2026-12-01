import { useQuery } from "@tanstack/react-query";
import { BellRing } from "lucide-react";
import { getRecordAlerts } from "@/services/alerts";

/** The M91 alerts that were sent for one record and what people decided, shown on the record's own page. Nothing is drawn when there is none. */
export function AlertDecisions({ type, id }: { type: "objective" | "kpi" | "task"; id: string }) {
  const q = useQuery({ queryKey: ["alerts", "record", type, id], queryFn: () => getRecordAlerts(type, id), retry: false });
  if (!q.data || q.data.length === 0) return null;
  const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : "");
  return (
    <section aria-label="M91 alerts" className="space-y-1">
      <h3 className="flex items-center gap-2 text-label font-semibold"><BellRing aria-hidden="true" className="size-4" /> M91 alerts</h3>
      <ul className="space-y-1 text-label">
        {q.data.map((a) => (
          <li key={a.id}>
            <span className="font-medium">{a.title}</span>{" "}
            {a.decision ? <>: <strong>{a.decision}</strong>{a.decidedBy ? ` by ${a.decidedBy}` : ""} <span className="text-caption text-muted-foreground">({when(a.decidedAt)}{a.snoozedUntil ? `; paused until ${when(a.snoozedUntil)}` : ""})</span></> : <span className="text-muted-foreground">{a.status === "failed" ? "(could not be sent)" : `(sent ${when(a.at)}, no answer yet)`}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
