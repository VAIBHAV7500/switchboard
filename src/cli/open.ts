/**
 * `sb open`: open the dashboard signed in. The URL fragment (never sent over the network) carries a
 * one-time ticket valid for 60 s, not the access token: the page swaps it for its own sign-in, so even
 * a program squatting on the port while Switchboard is stopped gets nothing reusable.
 */
import { existsSync } from "node:fs";
import { loadOrCreateConfig } from "../core/config";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";
import { issueTicket } from "../server/auth";
import { createStore, migrate, openDb } from "../server/db";
import { PLATFORM_WARNING } from "./install";

export interface OpenDeps {
  env: Env;
  fetchHealth(port: number): Promise<boolean>;
  openUrl(url: string): void;
  print(line: string): void;
  platform?: NodeJS.Platform;
}

export function dashboardUrl(port: number, ticket: string): string {
  return `http://127.0.0.1:${port}/#ticket=${ticket}`;
}

/** Records a one-time sign-in ticket in the Switchboard database (the server redeems it); undefined if there is no database yet. */
export function issueLoginTicket(env: Env, nowMs: number = Date.now()): string | undefined {
  const path = appPaths(env).db;
  if (!existsSync(path)) return undefined;
  const db = openDb(path);
  try {
    migrate(db);
    return issueTicket(createStore(db), nowMs);
  } finally {
    db.close();
  }
}

export async function openDashboard(deps: OpenDeps, opts: { printOnly?: boolean } = {}): Promise<number> {
  if ((deps.platform ?? process.platform) !== "darwin") deps.print(PLATFORM_WARNING);
  const { port } = loadOrCreateConfig(appPaths(deps.env).config, deps.env);
  const ticket = (await deps.fetchHealth(port)) ? issueLoginTicket(deps.env) : undefined;
  if (!ticket) {
    deps.print("The Switchboard server is not running. Start it with: sb start");
    return 1;
  }
  const url = dashboardUrl(port, ticket);
  if (opts.printOnly) {
    deps.print(url);
    return 0;
  }
  try {
    deps.openUrl(url);
  } catch {
    deps.print("Could not open a browser; open this URL manually:");
    deps.print(url);
    return 0;
  }
  deps.print(`Opened the dashboard at http://127.0.0.1:${port}/`);
  return 0;
}

export function realOpenDeps(env: Env = process.env): OpenDeps {
  return {
    env,
    fetchHealth: async (port) => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
      } catch {
        return false;
      }
    },
    openUrl: (url) => {
      Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
    },
    print: (line) => console.log(line),
  };
}
