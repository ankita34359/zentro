import type Database from "better-sqlite3";

export interface AlertLookup { id: string; organization_id: string; token_hash: string; status: string }

/**
 * Platform-level lookup for the public callback: the caller has no session, so the organization is not known yet. The ALERT's own row says which
 * organization it belongs to; nothing the caller sends can choose another one.
 */
export function findAlertForCallback(db: Database.Database, id: string): AlertLookup | undefined {
  return db.prepare("SELECT id, organization_id, token_hash, status FROM alerts WHERE id = ?").get(id) as AlertLookup | undefined;
}
