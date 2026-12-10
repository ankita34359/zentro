# What is built and what is not

A plain status list, kept honest. "Built" means it works in the live app and is covered by tests. Last updated for Batch N.

## Built

| Area | What works |
| --- | --- |
| Accounts and security | Sign-up with a code, sign-in, password reset, invitations, sessions, per-role permissions, strict separation between companies, audit log, rate limits, security headers |
| People and structure | People, departments, teams, designations, reporting lines, organization chart |
| OKRs | Objectives, key results, progress history, tree and gaps views, health, links to tasks |
| KPIs | Definitions, thresholds, measurements, trends, status |
| Tasks and My Work | Tasks, assignments, dependencies, comments, updates, outcomes, daily update, notifications, reminders, "what to do first" |
| Evidence | Links, notes, small files; verification; withdrawing unverified evidence |
| Scoring | Role-based models, scorecards from real data, history and recalculation, peer/department comparison, mentorship, leadership accountability, reviews, "how was this calculated?" |
| Dashboards | Overview, Team Performance (with date range), Leadership |
| Demo data | Load and remove demo company, "view as" a demo person; real data is never removed |
| Backups and recovery | Daily database backup, System page, recovery guide |
| Export | Export all data as a zip of CSV files |
| viaSocket (outgoing) | Signed webhook with retries and a delivery log, test event |
| viaSocket (connected apps) | Connect Google Sheets and Gmail with viaSocket's popup; add a row or send an email for chosen events, with a log, retries that never write twice, expiry handling and disconnect |
| viaSocket (incoming) | Endpoints with a secret token (stored hashed) to create items from viaSocket |
| Housekeeping | Daily clean-up of old job logs, sessions, finished webhook deliveries and alerts, old business events and long-withdrawn evidence (90 days) |
| Deploys | Scripted deploy that waits for twelve consecutive new-version health checks; scripted rollback |

## Partly built

| Area | What exists | What is missing |
| --- | --- | --- |
| M91 alerts | Everything on Zentro's side: alert rules, daily limits, de-duplication, snooze, reply handling, test button, history | The real connection. It waits for M91's documentation, so nothing is sent today |
| AI | Provider layer, Ask AI, AI Intelligence, per-company switch, usage record, limits | Off until a key is set on the server **and** an administrator switches it on. Never calculates scores |
| Large companies | Pages stay fast up to a few thousand tasks | See "Limits" below |

## Planned, not built

| Area | Notes |
| --- | --- |
| viaSocket flow builder | Building flows inside Zentro. Today flows are built in viaSocket and connected through the webhook and endpoints |
| Off-server backups | Copies kept somewhere other than the server's disk |
| Email and chat notifications | Notifications are in the app only |
| Single sign-on | Not built |
| Mobile app | The website works on phones; there is no separate app |

## Limits you should know about

- **Backups are on the same disk as the data.** They protect against mistakes and bad updates. If that disk is lost, the data and its backups are lost together.
- **AI is off** until a key is set and an administrator turns it on.
- **M91 is waiting** for its documentation; no alerts leave Zentro today.
- **Everything runs in one app with one SQLite database.** Several pages load a company's tasks into memory for each request. With about 5,000 tasks the slowest pages answer in roughly 100 to 300 ms; far beyond that, a deeper change (database-side filtering) would be needed.
- **A rollback does not roll the database back.**
- **Rate limits are kept in memory** and are forgotten on restart; they never grow beyond a fixed size, so there is nothing to clean up.
- **Evidence files** are stored inside the database, so files are limited to 2 MB each and 100 MB per company.
- More detail: [known limitations](known-limitations.md).
