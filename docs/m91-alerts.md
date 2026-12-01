# M91 alerts (human-in-the-loop)

Walkover's M91 alerts people's phones. Zentro asks M91 to alert when something important happens, a person picks a response, and the answer comes back and is shown on the record.

## What Zentro does

- **Three alert events**, each off until an administrator switches it on (Integrations, M91 alerts): a KPI goes **critical**, an objective becomes **at risk**, a task is **overdue**. They come from the background jobs that already compute these (the business-event log), so nothing is calculated twice. Only what happens **after** a switch is turned on is alerted.
- **Content**: a title (for example `Task overdue: Send the Acme contract`), a short description with only ids, names and numbers the organization owns, a link back into Zentro, and the answers on offer: **Acknowledge, Needs help, Snooze 24h**. Never private review notes, restricted evidence or secrets.
- **Guard rails**: the same condition is not alerted twice within 24 hours; at most 20 alerts a day per organization (the rest are listed as "not sent" with the reason); a send waits 8 seconds at most; a failure to **send** (network, timeout, 408, 429, 5xx) is retried after 1, 5 and 30 minutes (four tries), any other answer is final. **Demo data never sends an alert**, and demo alert rows are removed with the demo.
- **Answers** arrive at a callback address, `POST /api/alerts/callback/<alert id>?token=<token>` with `{"decision": "Needs help", "responder": "Priya"}`. The token is made per alert, stored only as a SHA-256 hash, and is **spent by the first decision** (a second call is 401). The alert's own row decides the organization, so a token cannot touch another organization. The decision is stored, shown on the objective, KPI or task, written to the audit log (with the responder's name when M91 gives it), and **Snooze pauses that same alert for 24 hours counted from the answer**. Where a provider can be asked for the answer (reading the status), the background job reads it and handles it exactly like a callback.
- **Tests**: "Test the connection" sends a request with **no title** (M91 only checks the connection and alerts nobody). "Send test alert" sends a real alert titled `[TEST] Zentro test alert`, one attempt, not counted toward the daily limit.

## The secret

The M91 send address is a secret. Zentro reads it from the server setting **`M91_SEND_URL`** at the moment of a call. It is never stored in the database, logged, returned or shown: the page says only whether it is set (yes or no). With no setting, everything M91 is off and the page says "M91 is not connected".

## What is assumed about M91 (not in the repository or its docs)

Everything M91-specific lives in one file, `backend/src/modules/alerts/provider.ts` (`M91Provider`). Until M91's own documentation is checked against it, treat these as **assumptions**:

1. The send address needs no other credential (the address itself is the secret).
2. It accepts a JSON `POST` with the fields `title`, `description`, `link`, `reference` (our alert id), `options` (the three labels), `option_keys` and `callback_url`; any 2xx answer is success, and the reply may carry the alert's id as `id`, `alertId` or `request_id`.
3. A `POST` with an empty body (`{}`, no title) is only a connection test and sends nothing to phones.
4. M91 answers by calling `callback_url` with a JSON body holding the chosen option (`decision`: its label or key) and optionally the person's name (`responder`).
5. Reading a status from M91 is **not implemented** (no status address is known): `readStatus` is part of the provider interface and the dispatcher already uses it, so adding it later is a change in that one file.

## What is needed to finish it

See the final message of batch M in PROGRESS.md: M91's field names for the send request and the callback, whether the send address needs a header or key, the shape of the reply (the alert id), how to read a status (address and fields) if the callback is not used, how the responder is identified, and whether M91 can sign its callback.
