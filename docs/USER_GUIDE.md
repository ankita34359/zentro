# Zentro user guide

For someone using Zentro for the first time. No technical knowledge needed.

## What Zentro is

Zentro connects what your company wants to achieve with the work people do every day, and turns it into performance scores you can **explain**. The chain is:

**Objectives and key results (OKRs)** → **KPIs** (numbers you track) → **tasks** (daily work) → **evidence** (proof the work happened) → **scores**.

Every score can be opened to see exactly which numbers it came from. Zentro never invents a score: when there is not enough data it says "Not enough data to score" instead of guessing.

## Who can do what (roles)

Your role decides what you see. Nobody sees more than their role allows, and a person never sees another company's data.

| Role | What it is for |
| --- | --- |
| **Owner** | Runs the company account. Can do everything: people, roles, settings, backups, demo data, integrations. |
| **CEO** and **Senior management** | See the whole organization and its performance. |
| **Department head** | Sees and manages their department. |
| **Manager** and **Team lead** | See and manage their team and the people reporting to them. |
| **Mentor** | Guides assigned people and sees their mentorship progress. |
| **Employee** and **Intern** | See their own work, their own scores and the goals they contribute to. |

An administrator can change what each role may do under **Settings → Roles**.

## A 10-minute tour

Use the menu on the left (on a phone, the menu button at the top).

1. **Overview** (1 min): the front page. Counts of people, open and overdue tasks, and what needs attention. Click any card to go to the detail.
2. **Organization** (1 min): the company chart, top to bottom. The **People** tab lists everyone; open a person to see their role, team and manager.
3. **OKRs** (2 min): company goals and the key results that measure them. Switch between **List**, **Tree** (how goals connect) and **Gaps** (goals nobody is working towards). Click a goal to see progress and linked tasks.
4. **KPIs** (1 min): numbers tracked over time (for example "qualified leads per month"). Each shows a trend and a status (on track, at risk, critical).
5. **My Work** (2 min): your day. **Today** shows what to do first and why (overdue, due today, blocked). **All tasks** is the full list you may see, with search and filters. Open a task to update progress, comment, or attach evidence.
6. **Performance** (1 min): **Scorecards** for people and teams, **Periods** (the time windows scores are for), **Compare** (side by side) and **Mentorship**. Open a score and press **How was this calculated?**
7. **Team Performance** and **Leadership** (1 min): roll-ups for managers and executives.
8. **Integrations** (30 s): connect other tools (see below).
9. **Settings** (30 s): users, roles, structure, scoring, audit log, demo data, notifications, your profile, **System** (backups and health) and **Export all data**.

## How scores are calculated, in plain words

A score is built from a few parts, each a number from 0 to 100:

- **Objectives**: how far the key results you contribute to have got towards their targets.
- **KPIs**: how your tracked numbers compare with their targets.
- **Tasks**: how much of your work was finished on time. More important tasks count more. Doing 100 easy tasks does **not** beat doing 20 well: it is the *rate* that counts, not the quantity.
- **Evidence and outcomes** (where used): reviewers can rate how good a finished task's result was.

Each part has a **weight**; the weights add up to 100 and an administrator can change them under **Settings → Scoring** (a preview shows the effect before you save). Different roles use different mixes.

Three honest rules:

1. **Missing data does not count as zero.** A part with too little data is left out and the rest is re-balanced. If too much is missing the score says **Not enough data**.
2. **Evidence changes confidence, not the number.** Work backed by verified evidence makes the score more trustworthy; work without it still counts.
3. **A score is "final" only when the period has closed** and all parts have data. Until then it is "provisional".

## Evidence, and taking it back

Evidence is proof that work happened: a link, a note or a small file attached to a task, goal or KPI value. Open the item and use **Attach evidence**. A manager can mark it **verified** or **rejected**.

If you attached something by mistake and it has **not been verified yet**, you can **Withdraw** it. It disappears from lists and counts straight away. Zentro keeps who withdrew it and when in the audit log, and removes the withdrawn item itself after 90 days.

## Demo data

Want to look around with a lively company? Go to **Settings → Demo data → Load demo data**. You get about 60 made-up people, goals, KPIs, tasks and scores. Demo items are clearly marked.

- **View as**: pick a demo person to see Zentro exactly as their role would. Press **Stop viewing** to come back.
- **Remove demo data** deletes only the demo items. **Your own data is never deleted.** If something of yours still points at demo data (for example a real task assigned to a demo person), removal stops, changes nothing and tells you exactly what to move first.

## Connecting viaSocket

Zentro talks to viaSocket in two directions. Both are under **Integrations**.

**Zentro → viaSocket (outgoing webhook).** Zentro sends a signed message to a web address you give it whenever chosen things happen (a task is created, a goal is at risk...). In viaSocket create a flow that starts from a **webhook**, paste its address into Zentro's **Webhook address** box and press **Save address**, choose which events to send under **Send events** and switch it on. Use **Send test event** to check. The secret used to sign messages is shown once; keep it where your flow can verify it. Failed sends are retried a few times, and the **Delivery log** shows what happened.

**viaSocket → Zentro (incoming endpoints).** Press **New endpoint** under **Incoming endpoints** (for example one that creates a task), copy its address and its secret token into a viaSocket step that sends a web request. The token is shown once; Zentro stores only a scrambled copy. You can turn an endpoint off or delete it at any time.

**Google Sheets and email, without building a flow (Connected apps).** Under **Integrations → Connected apps** press **Connect Google Sheets** (or **Connect Email (Gmail)**). A Google window opens: pick the Google account and click **Allow**. Then choose where things go: for Sheets pick the spreadsheet and the sheet (row 1 of the sheet needs the headings **Time, Event, Entity name, Entity id, Detail**); for email type up to 10 addresses. Tick the events that should add a row or send an email, press **Switch … on**, and use **Send a test row / Send a test email** to check. Only events that happen after you switch it on are sent, and only ids, names and numbers, never private notes, evidence or review text. The **Connected apps log** shows every row and email with its result. If it says **Not sure**, Zentro could not tell whether the row or email went out, so it did not send it again by itself; check the sheet or the inbox and press **Send again** if needed. If a card says **Needs reconnecting**, press **Reconnect** and click Allow again. **Disconnect** stops everything for that app. Only administrators can change these settings.

A visual flow builder inside Zentro is **planned, not built yet**.

## M91 alerts (what will happen once it is connected)

M91 will carry important alerts to people (a KPI turned critical, a goal slipped to at risk, a task is overdue) and bring their answer back. Zentro is ready for it, but the final connection waits for M91's documentation. Until then the M91 alerts card on Integrations says **M91 is not connected** and nothing is sent.

Once connected: an alert is sent at most once per item per day, no more than 20 a day for the company, a person can **snooze** one, and their reply (for example "acknowledged") appears next to the alert in Zentro.

## AI (what will happen once it is connected)

The AI assistant is **off** until an administrator both adds a key to the server **and** switches AI on under **Settings → AI**. Today it is off. Once on:

- **Ask AI** answers questions about the data you are allowed to see, and **AI Intelligence** writes short insights.
- AI **explains**; it never calculates a score and never changes data.
- Zentro records that a request happened (who, when, how it ended) but not your question or the answer.

## Short FAQ

**I forgot the Owner password and nobody else can sign in.** See "If the Owner cannot sign in" in [RECOVERY.md](RECOVERY.md). Anyone else forgetting a password asks an administrator for a reset link (**Settings → Users**).

**I can't see a page my colleague can.** Your role does not include it. Ask an administrator.

**A score says "Not enough data".** Too little has been recorded for the period. The score page lists what is missing.

**I changed something and the score did not move.** Scores are recalculated automatically about once a day; an administrator can recalculate sooner under Performance.

**Can I get my data out?** Yes: **Settings → Export all data** gives a zip of spreadsheet-style files.

**Are there backups?** Yes, daily. They live on the same disk as the data (see the README), so they protect against mistakes, not against losing the whole server.

**Something looks broken.** Reload the page. If the message shows a reference code, give it to your administrator: it finds the exact problem in the logs.
