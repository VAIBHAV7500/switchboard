#!/usr/bin/env bun
/**
 * Switchboard statusline: appends one compact cost/context/quota sample to the Switchboard spool (the
 * file the hook shim writes, `kind: "status"`) and prints a one-line status for Claude Code's footer.
 * If `sb install` wrapped your own statusline, that command's output is printed instead.
 *
 * Self-contained (node:* + the sibling hook shim). Always prints something and exits 0. Claude Code
 * cancels an in-flight run when a newer update arrives, so the sample is written first, in one append.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homeOf, parsePayload, spoolDir, spoolFile, tmuxInfo } from "./sb-hook";

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

export const WRAP_TIMEOUT_MS = 1000;
const RATE_WINDOWS = ["five_hour", "seven_day", "spend_limit"];

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const at = (o: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o);
const num = (v: unknown, max = Infinity): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined);
const text = (v: unknown, max = 200): string | undefined => (typeof v === "string" && v !== "" ? v.slice(0, max) : undefined);

function defined(o: Json): Json | undefined {
  const entries = Object.entries(o).filter(([, v]) => v !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Only the fields Switchboard uses, type-checked; everything else in Claude's payload is dropped. */
export function compactStatus(raw: unknown): Json {
  if (!isObj(raw)) return {};
  const limits: Json = {};
  for (const w of RATE_WINDOWS) {
    const window = defined({
      used_percentage: num(at(raw, "rate_limits", w, "used_percentage")),
      resets_at: num(at(raw, "rate_limits", w, "resets_at")),
      used_usd: num(at(raw, "rate_limits", w, "used_usd")),
      limit_usd: num(at(raw, "rate_limits", w, "limit_usd")),
      period: text(at(raw, "rate_limits", w, "period"), 20),
    });
    if (window?.used_percentage !== undefined) limits[w] = window;
  }
  return (
    defined({
      session_id: text(raw.session_id),
      cwd: text(at(raw, "workspace", "current_dir"), 1000) ?? text(raw.cwd, 1000),
      version: text(raw.version, 40),
      effort: defined({ level: text(at(raw, "effort", "level"), 20) }),
      model: defined({ id: text(at(raw, "model", "id")), display_name: text(at(raw, "model", "display_name")) }),
      cost: defined({
        total_cost_usd: num(at(raw, "cost", "total_cost_usd")),
        total_duration_ms: num(at(raw, "cost", "total_duration_ms")),
        total_api_duration_ms: num(at(raw, "cost", "total_api_duration_ms")),
      }),
      context_window: defined({
        total_input_tokens: num(at(raw, "context_window", "total_input_tokens")),
        total_output_tokens: num(at(raw, "context_window", "total_output_tokens")),
        context_window_size: num(at(raw, "context_window", "context_window_size")),
        used_percentage: num(at(raw, "context_window", "used_percentage"), 100),
      }),
      rate_limits: Object.keys(limits).length ? limits : undefined,
    }) ?? {}
  );
}

/** Same rule as src/core/usage.ts formatCost (kept here so the script stays self-contained). */
export function money(usd: number): string {
  if (!(usd > 0)) return "$0.00";
  return usd < 0.01 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

/** `Opus 5.5 · ctx 37% · $0.42 · 5h 41%` — each part only when known; `sb` when nothing is. */
export function formatStatusLine(c: Json): string {
  const parts: string[] = [];
  const model = text(at(c, "model", "display_name")) ?? text(at(c, "model", "id"));
  const pct = num(at(c, "context_window", "used_percentage"));
  const cost = num(at(c, "cost", "total_cost_usd"));
  const fiveHour = num(at(c, "rate_limits", "five_hour", "used_percentage"));
  if (model) parts.push(model);
  if (pct !== undefined) parts.push(`ctx ${Math.round(pct)}%`);
  if (cost !== undefined) parts.push(money(cost));
  if (fiveHour !== undefined) parts.push(`5h ${Math.round(fiveHour)}%`);
  return parts.length ? parts.join(" · ") : "sb";
}

export interface StatusContext {
  ts: string;
  pid: number;
  env: Env;
}

/** One spool line (newline-terminated), or undefined when the payload has no session to attribute to. */
export function buildStatusLine(payload: unknown, ctx: StatusContext): string | undefined {
  const compact = compactStatus(payload);
  if (typeof compact.session_id !== "string") return undefined;
  const tmux = tmuxInfo(ctx.env);
  return `${JSON.stringify({ v: 1, ts: ctx.ts, pid: ctx.pid, ...(tmux ? { tmux } : {}), kind: "status", payload: compact })}\n`;
}

/** The statusline command `sb install` replaced and wraps, if any (from $SWITCHBOARD_HOME/install.json). */
export function wrappedCommand(env: Env): string | undefined {
  try {
    const home = homeOf(env);
    const record: unknown = JSON.parse(readFileSync(join(home, "install.json"), "utf8"));
    const command = at(record, "wrappedStatusLine", "command");
    return typeof command === "string" && command.trim() ? command : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the wrapped statusline with the same input; undefined if it times out or prints nothing. */
export function runWrapped(command: string, input: string, env: Env, timeoutMs = WRAP_TIMEOUT_MS): string | undefined {
  try {
    const r = Bun.spawnSync(["sh", "-c", command], { stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "ignore", env, timeout: timeoutMs, killSignal: "SIGKILL" });
    if (r.exitedDueToTimeout) return undefined;
    const out = r.stdout?.toString().replace(/\n+$/, "") ?? "";
    return out ? out : undefined;
  } catch {
    return undefined;
  }
}

export async function main(): Promise<void> {
  const now = new Date();
  const raw = await Bun.stdin.text().catch(() => "");
  const { payload } = parsePayload(raw);
  try {
    const line = buildStatusLine(payload, { ts: now.toISOString(), pid: process.ppid, env: process.env });
    if (line) {
      const dir = spoolDir();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(spoolFile(dir, now), line, { mode: 0o600 });
    }
  } catch {
    // An unwritable spool must not cost the user their statusline.
  }
  const wrapped = wrappedCommand(process.env);
  const own = wrapped ? runWrapped(wrapped, raw, process.env) : undefined;
  console.log(own ?? formatStatusLine(compactStatus(payload)));
}

if (import.meta.main) {
  await main().catch(() => console.log("sb"));
  process.exit(0);
}
