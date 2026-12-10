# viaSocket plan: connected apps (Batch O)

Approved by the owner before any code was written. Follows viaSocket's working order (`viasocket.com/docs/skill/working.md`).

**Goal.** An administrator connects their own Google account once on the Integrations page, then picks which Zentro events add a row to a Google Sheet or send an email. Zentro asks viaSocket to run the action directly (`runAction`). Nobody builds a flow. The signed outgoing webhook and the incoming endpoints are unchanged.

**Feature (viaSocket's map):** `app-integrations`. SDK: `viasocket-apps` 0.21 or newer (installed: 0.21.3). Every call goes through `backend/src/modules/integrations/apps/client.ts`.

## The actions (copied from viaSocket's pages, never invented)

| App | slug | Action | Key | Version | `action_id` |
| --- | --- | --- | --- | --- | --- |
| Google Sheets | `google-sheets` | Add New Row to Sheet | `Add_New_Row_to_Sheet` | `v73` | `rowxsuumuqrt` |
| Gmail | `gmail` | Send Email | `Send_Email` | `v57` | `rowogelpy0h6` |

## Every input, who gives it, and when

| Input | Who gives it | When |
| --- | --- | --- |
| Google sign-in and consent (Allow) | The administrator, in viaSocket's Connect popup | Once per app; again only on expiry (reconnected in place with the same `auth_id`) |
| `auth_id` | viaSocket returns it to the popup; the server saves it only after `listConnections()` shows it for this organization and this app; stored encrypted | At Connect |
| `script_id` (the saved run id) | The server: `findEnabled(slug)` first, `enable` only if there is none; stored encrypted | First use |
| Sheets `spreadsheet_Id`, `grid_Id` | The administrator picks from `listOptions` dropdowns (never typed, never defaulted) | Once, right after Connect |
| Sheets `column_selected`, `column_name` | Zentro: the headings Time, Event, Entity name, Entity id, Detail (matched against row 1 of the tab when it is chosen) and the values from the event | Per run |
| Sheets `column_key` | Zentro: always `true` | Per run |
| Gmail `to` | The administrator types up to 10 addresses | Once, right after Connect |
| Gmail `subject` | Zentro: the administrator's prefix + the event description + the entity name | Per run |
| Gmail `messageBody` | Zentro, plain text, from the whitelisted facts | Per run |
| Gmail `cc`, `bcc`, `from`, `fromName`, `replyTo`, `attachments`, `labelIds` | Not used | Never |
| Embed token (browser Connect popup) | Made on the server for the signed-in administrator; fetched when the page opens so the popup opens straight on the click; never stored or logged | Page load |

## What may leave Zentro

Only the whitelisted facts in `backend/src/modules/integrations/apps/facts.ts`: event type and time, the entity's id and name or title, numbers (KPI value, rating), dates, status words, yes/no flags. Never private notes, evidence contents, review text, member emails or any secret. Unknown keys in an event are dropped by name.

## Where it runs

All viaSocket calls run on the server. Each `script_id` and `auth_id` is used only for its own organization (the viaSocket user is the organization id, derived on the server). The browser holds only the embed token and, for an expired connection, the `auth_id` it needs to reconnect in place.

## No double writes

One run row per (organization, app, event) by a unique index. A call that failed before it went out (could not make the run id, rate limited, paused flow) is repeated with backoff. A call whose outcome is unknown (no answer, a 5xx after it went out) is marked "unconfirmed" and is NEVER repeated by itself; an administrator may send it again.

## Testing

Zentro's server holds the three viaSocket settings only inside Embarko, and nobody here reads them. So:

1. Automated tests use a fake viaSocket client (no network).
2. After deploy, the administrator clicks Connect and Allow with a test Google account, picks a test spreadsheet, and uses "Send a test row" / "Send a test email". Those real calls (`listConnections`, `listOptions`, `enable`, `runAction`) are the real-connection test. Anything not proven that way is reported UNTESTED.

Progress notes to viaSocket: the owner did not say "no notes". Only `unknown` ids can be used (the org id lives only in Embarko), so none are sent that carry one.
