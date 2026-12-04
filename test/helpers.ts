import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionState, SpoolRecord } from "../src/core/types";
import { newSession } from "../src/server/auth";
import type { Store } from "../src/server/db";

export const REPO = join(import.meta.dir, "..");
export const FIXTURES = join(REPO, "fixtures", "claude-code", "2.1.326");

/** Load a captured hook payload; "~" (sanitised home) is replaced by `home`. */
export function fixture(name: string, home = "/home/test"): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8").replaceAll("~", home)) as Record<string, unknown>;
}

export function rec(payload: unknown, ts: string, extra: Partial<SpoolRecord> = {}): SpoolRecord {
  return { v: 1, ts, payload, ...extra };
}

export const tmp = (prefix = "sbt-") => mkdtempSync(join(tmpdir(), prefix));

/** Bun's WebSocket accepts {headers, protocols}; the DOM lib typing (needed by web/) hides that overload. */
type BunWebSocketCtor = new (url: string, options: { headers?: Record<string, string>; protocols?: string[] }) => WebSocket;
export const BunWebSocket = WebSocket as unknown as BunWebSocketCtor;

export const at = (seconds: number) => new Date(Date.UTC(2026, 10, 27, 10, 0, seconds)).toISOString();

export function session(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-0001",
    status: "idle",
    statusTs: at(0),
    cwd: "/work/repo-a",
    project: "repo-a",
    tasks: [],
    startedAt: at(0),
    updatedAt: at(0),
    eventCount: 1,
    ...overrides,
  };
}

/** A dashboard sign-in secret, created directly in the store (send it as `Authorization: Bearer`). */
export const signedIn = (store: Store): string => newSession(store, Date.now());
