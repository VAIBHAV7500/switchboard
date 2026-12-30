#!/usr/bin/env bun
/**
 * Switchboard hook shim: appends one JSON line per hook event to
 * $SWITCHBOARD_HOME/spool/<UTC date>.jsonl (default SWITCHBOARD_HOME: ~/.switchboard).
 *
 * Self-contained (node:* only) because Claude Code copies the plugin into its plugin cache.
 * NEVER writes stdout (stdout is the hook protocol). Always exits 0. No network.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

type Env = Record<string, string | undefined>;

export const MAX_STRING = 2000;
export const MAX_LINE_BYTES = 64 * 1024;
const FALLBACK_KEYS = ["session_id", "hook_event_name", "cwd", "tool_name", "notification_type", "reason", "source", "tool_use_id", "prompt_id", "turn_id", "agent_id", "agent_type", "transcript_path", "model", "conversationId", "rootConversationId", "hookEventName", "invocationNum", "terminationReason", "modelName", "lastUserInput"];

export interface TmuxInfo {
  socket: string;
  pane: string;
}

export interface LineContext {
  ts: string;
  pid: number;
  env: Env;
  harness?: string;
  readParentCommand?: ParentCommandReader;
}

export type ParentCommandReader = (pid: number) => string | undefined;
export const readParentCommand: ParentCommandReader = (pid) => {
  try {
    const result = spawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 500 });
    return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : undefined;
  } catch { return undefined; }
};

export function trustedParent(harness: string | undefined, pid: number, read: ParentCommandReader = readParentCommand): boolean {
  if (harness !== "codex") return true;
  try {
    const command = read(pid);
    if (!command?.trim()) return false;
    const beforeServer = command.match(/^(.*?)\s+app-server(?:\s|$)/)?.[1];
    return !(beforeServer && beforeServer.includes("codex"));
  } catch { return false; }
}

export function harnessArg(args: string[]): string {
  const index = args.indexOf("--harness");
  if (index === -1) return "claude";
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error("--harness requires an id");
  return value;
}

/** Use the configured data folder or the default Switchboard folder. */
export function homeOf(env: Env = process.env, userHome: string = homedir()): string {
  return env.SWITCHBOARD_HOME || join(userHome, ".switchboard");
}

export function spoolDir(env: Env = process.env): string {
  return join(homeOf(env), "spool");
}

export function spoolFile(dir: string, now: Date): string {
  return join(dir, `${now.toISOString().slice(0, 10)}.jsonl`);
}

export function tmuxInfo(env: Env): TmuxInfo | undefined {
  const tmux = env.TMUX;
  const pane = env.TMUX_PANE;
  if (!tmux || !pane) return undefined;
  return { socket: tmux.split(",")[0] ?? tmux, pane };
}

export function truncateStrings(value: unknown, max = MAX_STRING): unknown {
  if (typeof value === "string") {
    return value.length > max ? `${value.slice(0, max)}…[+${value.length - max} chars]` : value;
  }
  if (Array.isArray(value)) return value.map((item) => truncateStrings(item, max));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncateStrings(item, max)]));
  }
  return value;
}

function fallbackPayload(payload: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { truncated: true };
  if (!payload || typeof payload !== "object") return out;
  for (const key of FALLBACK_KEYS) {
    const value = (payload as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = truncateStrings(value);
  }
  const call = (payload as Record<string, unknown>).toolCall;
  if (call && typeof call === "object" && !Array.isArray(call)) {
    const { id, name } = call as Record<string, unknown>;
    out.toolCall = truncateStrings({ id, name });
  }
  return out;
}

/** Build one spool line (newline-terminated). Oversized lines keep only identifying fields. */
export function buildLine(payload: unknown, ctx: LineContext, parseError?: string): string {
  const trusted = trustedParent(ctx.harness, ctx.pid, ctx.readParentCommand);
  const tmux = trusted ? tmuxInfo(ctx.env) : undefined;
  const base = { v: 1, ts: ctx.ts, ...(trusted ? { pid: ctx.pid } : {}), ...(ctx.harness && ctx.harness !== "claude" ? { harness: ctx.harness } : {}), ...(tmux ? { tmux } : {}), ...(parseError ? { parseError } : {}) };
  const line = JSON.stringify({ ...base, payload: truncateStrings(payload) }) + "\n";
  if (Buffer.byteLength(line) <= MAX_LINE_BYTES) return line;
  return JSON.stringify({ ...base, payload: fallbackPayload(payload) }) + "\n";
}

export function parsePayload(raw: string): { payload: unknown; parseError?: string } {
  if (raw.trim() === "") return { payload: null, parseError: "empty" };
  try {
    return { payload: JSON.parse(raw) };
  } catch (e) {
    return { payload: null, parseError: String(e) };
  }
}

async function main(): Promise<void> {
  const now = new Date();
  const raw = await Bun.stdin.text().catch(() => "");
  const { payload, parseError } = parsePayload(raw);
  const dir = spoolDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const line = buildLine(payload, { ts: now.toISOString(), pid: process.ppid, env: process.env, harness: harnessArg(process.argv.slice(2)) }, parseError);
  appendFileSync(spoolFile(dir, now), line, { mode: 0o600 });
}

if (import.meta.main) {
  await main().catch((e) => console.error(`sb-hook: ${e}`));
  process.exit(0);
}
