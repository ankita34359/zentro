import { pruneRuns } from "../../db/jobRuns.js";
import { pruneHistory } from "../../db/retention.js";
import { AuthTokensRepository } from "../../modules/auth/repositories/authTokens.js";
import { SessionsRepository } from "../../modules/auth/repositories/sessions.js";
import type { JobDef } from "../registry.js";

const KEEP_DAYS = 30;

/** Daily: drop tick bookkeeping older than 30 days, sessions past their hard expiry, and history older than 90 days (finished webhook deliveries and alerts, business events, long-withdrawn evidence). */
export const housekeepingJob: JobDef = {
  name: "platform.housekeeping",
  minIntervalSeconds: 23 * 60 * 60,
  run: ({ db, now }) => ({
    prunedJobRuns: pruneRuns(db, new Date(now.getTime() - KEEP_DAYS * 86_400_000)),
    ...pruneHistory(db, now),
    purgedSessions: new SessionsRepository(db).purgeExpired(now.toISOString()),
    purgedResetTokens: new AuthTokensRepository(db).purgeExpired(new Date(now.getTime() - 86_400_000).toISOString()),
  }),
};
