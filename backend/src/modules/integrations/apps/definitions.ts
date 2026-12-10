/** The two apps a person can connect. Slugs, action keys, versions and action ids are copied from viaSocket's own pages (viasocket.com/docs/<app>.md), never invented. */
export type AppKey = "sheets" | "gmail";
export const APP_KEYS: readonly AppKey[] = ["sheets", "gmail"];

export interface AppDef {
  key: AppKey;
  name: string;
  /** viaSocket's app slug. */
  slug: string;
  /** The action Zentro runs, and the version it is pinned to (code fills its inputs, so the version must not move under it). */
  actionKey: string;
  version: string;
  /** The action_id the Connect popup takes (so it asks only for what this action needs). */
  actionId: string;
}

export const APPS: Record<AppKey, AppDef> = {
  sheets: { key: "sheets", name: "Google Sheets", slug: "google-sheets", actionKey: "Add_New_Row_to_Sheet", version: "v73", actionId: "rowxsuumuqrt" },
  gmail: { key: "gmail", name: "Email (Gmail)", slug: "gmail", actionKey: "Send_Email", version: "v57", actionId: "rowogelpy0h6" },
};

/** The row's headings Zentro writes. Row 1 of the chosen tab must contain all of them (any order). */
export const SHEET_COLUMNS = ["Time", "Event", "Entity name", "Entity id", "Detail"] as const;
export type SheetColumn = (typeof SHEET_COLUMNS)[number];

export const MAX_RECIPIENTS = 10;
/** Real calls to one app, per organization: a ceiling on a runaway, far above normal use. */
export const APP_LIMITS = { sheetsPerHour: 300, emailsPerDay: 100, perTick: 40, maxAttempts: 6 } as const;
export const isAppKey = (v: string): v is AppKey => (APP_KEYS as readonly string[]).includes(v);
