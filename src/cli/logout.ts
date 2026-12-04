/**
 * `sb logout`: revoke every dashboard sign-in and replace the access token. The server checks sign-ins
 * on each request and re-reads the token every few seconds, closing anything that no longer authenticates.
 */
import { existsSync } from "node:fs";
import { InvalidConfigError, rotateToken } from "../core/config";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";
import { createStore, migrate, openDb } from "../server/db";

export function logoutCommand(env: Env): { text: string; code: number } {
  const paths = appPaths(env);
  const hadConfig = existsSync(paths.config);
  let n = 0;
  const hadDb = existsSync(paths.db);
  if (hadDb) {
    const db = openDb(paths.db);
    try {
      // Migrations are idempotent; this makes sure the sign-in tables exist even before a server restart.
      migrate(db);
      const store = createStore(db);
      n = store.deleteWebSessions();
      store.deleteLoginTickets();
    } finally {
      db.close();
    }
  }
  if (hadConfig) {
    try {
      rotateToken(paths.config);
    } catch (error) {
      if (!(error instanceof InvalidConfigError)) throw error;
      return { text: `Sign-ins and login tickets were revoked, but the access token was not replaced; fix invalid config ${paths.config} and retry logout.`, code: 1 };
    }
  }
  if (!hadDb) return { text: hadConfig ? "Replaced the access token; there were no dashboard sign-ins." : "Nothing to sign out.", code: 0 };
  return { text: `Signed out ${n} dashboard sign-in${n === 1 ? "" : "s"} and replaced the access token. Run ` + "`sb open`" + ` to sign in again.`, code: 0 };
}
