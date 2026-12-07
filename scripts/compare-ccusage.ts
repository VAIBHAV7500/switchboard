#!/usr/bin/env bun
/**
 * Statusline cost check: Switchboard's statusline-based cost vs ccusage, per session (for sessions Switchboard tracked)
 * and per day (with the share of ccusage's spend Switchboard could see — headless `claude -p` runs never run a
 * statusline, so daily totals are expected to differ). Exit 1 if a matched session is off by > ±5%.
 * Switchboard books a process's first reading and its first after a session switch as a starting point, so a session first seen mid-life (already running at install or resumed from before) shows only observed spend and can be flagged against ccusage's lifetime total.
 *
 * Runs `bunx ccusage` with CCUSAGE_TELEMETRY_DISABLED=1 for its own runs only (the user's choice,
 * 2026-11-28); it does not change your global ccusage settings.
 *   bun scripts/compare-ccusage.ts [--since YYYY-MM-DD]      (default: 7 days ago; SWITCHBOARD_HOME selects the Switchboard data)
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { appPaths } from "../src/core/paths";
import { formatCost, localDay } from "../src/core/usage";

const TOLERANCE = 0.05;
type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

function sinceArg(argv: string[]): string {
  const i = argv.indexOf("--since");
  const value = i >= 0 ? argv[i + 1] : undefined;
  if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return localDay(new Date(Date.now() - 6 * 86_400_000).toISOString());
}

function ccusage(report: "daily" | "session", since: string): Json {
  const r = Bun.spawnSync(["bunx", "ccusage@latest", report, "--json", "--since", since.replaceAll("-", "")], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CCUSAGE_TELEMETRY_DISABLED: "1" },
  });
  if (r.exitCode !== 0) throw new Error(`ccusage ${report} failed: ${r.stderr.toString().slice(0, 300)}`);
  const parsed: unknown = JSON.parse(r.stdout.toString());
  return isObj(parsed) ? parsed : {};
}

const rows = (j: Json, ...keys: string[]): Json[] => {
  for (const k of keys) if (Array.isArray(j[k])) return (j[k] as unknown[]).filter(isObj);
  return [];
};
const cost = (r: Json): number => (typeof r.totalCost === "number" ? r.totalCost : typeof r.costUSD === "number" ? r.costUSD : 0);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ccusage's session JSON isn't documented; look for the session id where it plausibly lives. */
function sessionIdOf(r: Json): string | undefined {
  const candidates = [r.sessionId, r.session_id, r.period, isObj(r.metadata) ? r.metadata.sessionId : undefined];
  return candidates.find((c): c is string => typeof c === "string" && UUID.test(c));
}

const pct = (a: number, b: number) => (b === 0 ? (a === 0 ? 0 : Infinity) : (a - b) / b);
const showPct = (p: number) => (Number.isFinite(p) ? `${(p * 100).toFixed(1)}%` : "n/a");

function main(): number {
  const since = sinceArg(process.argv.slice(2));
  const dbPath = appPaths(process.env).db;
  if (!existsSync(dbPath)) {
    console.error(`no Switchboard database at ${dbPath}`);
    return 2;
  }
  const db = new Database(dbPath, { readonly: true });
  const ourDays = new Map(db.query<{ day: string; c: number }, [string]>("SELECT day, SUM(cost_usd) AS c FROM cost_daily WHERE day >= ? GROUP BY day").all(since).map((r) => [r.day, r.c]));
  const ourSessions = db.query<{ id: string; c: number }, [string]>("SELECT session_id AS id, cost_usd AS c FROM session_usage WHERE sample_ts >= ?").all(`${since}T00:00:00`);
  db.close();

  console.log(`sb vs ccusage since ${since} (ccusage telemetry disabled for these runs)\n`);
  const daily = rows(ccusage("daily", since), "daily");
  console.log("DAY         sb          ccusage     sb share of ccusage");
  for (const d of daily) {
    const day = String(d.period ?? d.date ?? "");
    const mine = ourDays.get(day) ?? 0;
    const theirs = cost(d);
    console.log(`${day.padEnd(11)} ${formatCost(mine).padEnd(11)} ${formatCost(theirs).padEnd(11)} ${theirs > 0 ? `${((mine / theirs) * 100).toFixed(1)}%` : "-"}`);
  }

  const theirSessions = new Map<string, number>();
  for (const r of rows(ccusage("session", since), "sessions", "session", "data")) {
    const id = sessionIdOf(r);
    if (id) theirSessions.set(id, (theirSessions.get(id) ?? 0) + cost(r));
  }
  if (theirSessions.size === 0) {
    console.log("\nccusage's session report had no recognisable session ids; per-session comparison not possible.");
    return 2;
  }
  console.log("\nSESSION     sb          ccusage     Δ");
  let matched = 0;
  let within = 0;
  for (const s of ourSessions) {
    const theirs = theirSessions.get(s.id);
    if (theirs === undefined) continue;
    matched++;
    const delta = pct(s.c, theirs);
    if (Math.abs(delta) <= TOLERANCE) within++;
    console.log(`${s.id.slice(0, 8).padEnd(11)} ${formatCost(s.c).padEnd(11)} ${formatCost(theirs).padEnd(11)} ${showPct(delta)}${Math.abs(delta) <= TOLERANCE ? "" : "  ✗"}`);
  }
  console.log(`\n${within}/${matched} matched sessions within ±${TOLERANCE * 100}% (${ourSessions.length - matched} Switchboard sessions not in ccusage's report)`);
  return matched > 0 && within === matched ? 0 : 1;
}

process.exit(main());
