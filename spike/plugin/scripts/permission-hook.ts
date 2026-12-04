#!/usr/bin/env bun
/**
 * Spike PermissionRequest hook. Behaviour comes from SBSPIKE_PERM_MODE:
 *   none | allow | deny | wait:<seconds> | poll:<seconds>
 * poll reads <outDir>/decisions/<session_id>.json = {"behavior":"allow"|"deny","message"?}.
 * Prints at most ONE decision JSON line to stdout. Always exits 0.
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { appendRecord, getString, outDir, pickEnv, readStdinPayload } from "./lib";

export type Behavior = "allow" | "deny";
export interface Decision {
  behavior: Behavior;
  message?: string;
}
export type PermMode =
  | { kind: "none" }
  | { kind: "allow" }
  | { kind: "deny" }
  | { kind: "wait"; seconds: number }
  | { kind: "poll"; seconds: number };

export interface DecisionOutput {
  hookSpecificOutput: { hookEventName: "PermissionRequest"; decision: Decision };
}

const POLL_INTERVAL_MS = 200;
const DEFAULT_DENY_MESSAGE = "Denied by sbspike";

export function parseMode(raw?: string): PermMode {
  if (raw === "allow" || raw === "deny") return { kind: raw };
  const m = raw?.match(/^(wait|poll):(\d+(?:\.\d+)?)$/);
  if (!m) return { kind: "none" };
  const seconds = Number(m[2]);
  if (!(seconds > 0)) return { kind: "none" };
  return { kind: m[1] === "wait" ? "wait" : "poll", seconds };
}

export function decisionOutput(behavior: Behavior, message?: string): DecisionOutput {
  const decision: Decision =
    behavior === "deny" ? { behavior, message: message ?? DEFAULT_DENY_MESSAGE } : { behavior };
  return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } };
}

export function decisionFile(sessionId: string): string {
  return join(outDir(), "decisions", `${sessionId}.json`);
}

/** Read and consume a decision file. Returns undefined if absent, partial or invalid. */
export function readDecision(path: string): Decision | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Decision>;
    if (parsed.behavior !== "allow" && parsed.behavior !== "deny") return undefined;
    unlinkSync(path);
    return { behavior: parsed.behavior, ...(parsed.message ? { message: parsed.message } : {}) };
  } catch {
    return undefined;
  }
}

async function pollDecision(sessionId: string, seconds: number): Promise<Decision | undefined> {
  const deadline = Date.now() + seconds * 1000;
  const path = decisionFile(sessionId);
  while (Date.now() < deadline) {
    const decision = readDecision(path);
    if (decision) return decision;
    await Bun.sleep(POLL_INTERVAL_MS);
  }
  return undefined;
}

async function resolveDecision(mode: PermMode, sessionId?: string): Promise<Decision | undefined> {
  switch (mode.kind) {
    case "allow":
    case "deny":
      return { behavior: mode.kind };
    case "wait":
      await Bun.sleep(mode.seconds * 1000);
      return undefined;
    case "poll":
      return sessionId ? pollDecision(sessionId, mode.seconds) : undefined;
    default:
      return undefined;
  }
}

function record(event: string, payload: unknown, meta: Record<string, unknown>): void {
  appendRecord("events.jsonl", {
    ts: new Date().toISOString(),
    source: "permission-hook",
    event,
    argv: process.argv.slice(2),
    env: pickEnv(),
    ancestry: [],
    payload,
    meta,
  });
}

async function main(): Promise<void> {
  const started = Date.now();
  const mode = parseMode(process.env.SBSPIKE_PERM_MODE);
  const { payload } = await readStdinPayload();
  record("perm_hook_start", payload, { mode });
  const decision = await resolveDecision(mode, getString(payload, ["session_id"]));
  if (decision) {
    process.stdout.write(JSON.stringify(decisionOutput(decision.behavior, decision.message)) + "\n");
  }
  record("perm_hook_end", payload, { mode, decision: decision?.behavior ?? null, elapsedMs: Date.now() - started });
}

if (import.meta.main) {
  await main().catch((e) => console.error(`sbspike permission-hook: ${e}`));
  process.exit(0);
}
