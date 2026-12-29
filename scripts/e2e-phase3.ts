#!/usr/bin/env bun
/**
 * Statusline end-to-end: a real Claude session with the Switchboard statusline (+ Switchboard hooks via --plugin-dir) and a
 * temp SWITCHBOARD_HOME. Cost and context reach the card, panel, header and `sb status`; /clear keeps the old
 * session's cost and gives the new session its own; today's total equals the per-process spend
 * recomputed from the raw statusline samples (no double counting); samples never land in `events`.
 *   bun run e2e:phase3
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSettings } from "../spike/gen-settings";
import { eventsFor, killAll, OK_PROMPT, paneText, SCRIPTS_DIR, startClaude, submitPrompt, waitFor } from "../spike/harness";
import { statusLineCommand } from "../src/cli/install";
import { isIsoTimestamp } from "../src/core/time";
import type { SessionState, UsageSummary } from "../src/core/types";
import { costDelta, formatCost } from "../src/core/usage";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { evaluate, launchChrome, screenshot, waitForValue, type Cdp } from "./lib/cdp";

const REPO = join(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO, "plugin-marketplace", "sb");

interface Assertion {
  name: string;
  passed: boolean;
  detail: string;
}
const results: Assertion[] = [];
function record(name: string, passed: boolean, detail: string): void {
  results.push({ name, passed, detail });
  console.log(`${passed ? "✓" : "✗"} ${name}: ${detail}`);
}

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs: number, intervalMs = 300): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(intervalMs);
  }
  return undefined;
}

interface StatusLine {
  ts: string;
  pid?: number;
  kind?: string;
  payload: { session_id?: string; cost?: { total_cost_usd?: number } };
}
function statusSamples(spoolDir: string): StatusLine[] {
  const out: StatusLine[] = [];
  for (const f of readdirSync(spoolDir).filter((n) => n.endsWith(".jsonl")).sort()) {
    for (const line of readFileSync(join(spoolDir, f), "utf8").split("\n")) {
      if (!line.includes('"kind":"status"')) continue;
      try {
        out.push(JSON.parse(line) as StatusLine);
      } catch {
        // partial line
      }
    }
  }
  return out;
}

/**
 * Recomputes spend from raw samples using the server's rules. Since it reuses costDelta, this checks
 * wiring and double counting end to end; costDelta's own rules are covered by unit tests.
 */
function expectedSpend(samples: StatusLine[]): number {
  const counters = new Map<number, { sessionId: string; lastCost: number; lastTs: string }>();
  const sessionTs = new Map<string, string>();
  let total = 0;
  for (const s of samples) {
    const cost = s.payload.cost?.total_cost_usd;
    const sessionId = s.payload.session_id;
    if (!sessionId || s.pid === undefined || s.pid <= 1 || !isIsoTimestamp(s.ts)) continue;
    const lastTs = sessionTs.get(sessionId);
    if (lastTs !== undefined && s.ts < lastTs) continue;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
      sessionTs.set(sessionId, s.ts);
      continue;
    }
    const { delta, stale } = costDelta(counters.get(s.pid), cost, s.ts, sessionId);
    if (stale) continue;
    total += delta;
    sessionTs.set(sessionId, s.ts);
    counters.set(s.pid, { sessionId, lastCost: cost, lastTs: s.ts });
  }
  return total;
}

async function main(): Promise<number> {
  const appHome = mkdtempSync(join(tmpdir(), "sb-e2e3-home-"));
  const runDir = mkdtempSync(join(tmpdir(), "sb-e2e3-run-"));
  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  const base = `http://127.0.0.1:${server.port}`;
  const token = (JSON.parse(readFileSync(join(appHome, "config.json"), "utf8")) as { token: string }).token;
  const api = async <T>(path: string): Promise<T> => (await (await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json()) as T;
  const sessions = async () => (await api<{ sessions: SessionState[] }>("/api/sessions?all=1")).sessions;
  const spoolDir = join(appHome, "spool");

  const settingsFile = writeSettings("cmd", { scriptsDir: SCRIPTS_DIR }, runDir);
  const settings = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
  settings.statusLine = { type: "command", command: statusLineCommand(REPO) };
  writeFileSync(settingsFile, JSON.stringify(settings));

  const browser = await launchChrome();
  const cdp: Cdp = browser.cdp;
  const errors: string[] = [];
  cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  cdp.on("Runtime.consoleAPICalled", (p) => p.type === "error" && errors.push(JSON.stringify(p.args).slice(0, 200)));
  await cdp.send("Runtime.enable");
  console.log(`sb e2e phase 3 · ${base} · SWITCHBOARD_HOME=${appHome}`);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    await waitForValue<boolean>(cdp, `document.querySelector('[data-connection]')?.dataset.connection === 'live'`, 10_000);

    const s = await startClaude({ id: "p3-cost", runDir, settingsFile, pluginDir: PLUGIN_DIR, env: { SWITCHBOARD_HOME: appHome } });
    const starting = await until(async () => (await sessions()).find((x) => x.usage !== undefined), 20_000);
    record("a starting sample lands before any spend, and books nothing", starting?.usage !== undefined && starting.usage.costUsd === 0, starting?.usage ? `cost ${starting.usage.costUsd}` : "no usage");
    await submitPrompt(s, OK_PROMPT);
    await waitFor(() => eventsFor(s).find((e) => e.event === "Stop"), { timeoutMs: 60_000 });
    const first = await until(async () => (await sessions()).find((x) => (x.usage?.costUsd ?? 0) > 0), 20_000);
    record("a statusline sample gives the session a cost and context", !!first?.usage, first?.usage?.costUsd !== undefined ? `${formatCost(first.usage.costUsd)}, ctx ${first.usage.contextPct ?? "?"}%, model ${first.usage.model ?? "?"}` : "no usage");
    const statusShown = await until(() => /·\s*ctx \d+%\s*·\s*\$\d/.test(paneText(s)), 10_000);
    record("Claude's footer shows the Switchboard statusline", !!statusShown, statusShown ? "model · ctx N% · $cost" : "not found in the pane");
    if (first?.usage?.costUsd === undefined) return 1;
    const a = first.sessionId;
    const aCost = first.usage.costUsd;

    const card = await waitForValue<string>(cdp, `document.querySelector('[data-session-id="${a}"] [data-usage]')?.textContent ?? ''`, 10_000);
    record("the card shows the cost and context", !!card?.value.includes(formatCost(aCost)), JSON.stringify(card?.value ?? ""));
    const usage = await api<UsageSummary>("/api/usage?days=7");
    const today = await waitForValue<string>(cdp, `document.querySelector('[data-today]')?.textContent ?? ''`, 10_000);
    record("the header shows today's spend", today?.value === formatCost(usage.todayUsd) && Math.abs(usage.todayUsd - aCost) < 1e-9, `${today?.value ?? "none"} (today ${usage.todayUsd})`);
    await evaluate(cdp, `(document.querySelector('[data-session-id="${a}"]')?.click(), true)`);
    const panel = await waitForValue<string>(cdp, `document.querySelector('[data-usage-section]')?.textContent ?? ''`, 5000);
    record(
      "the session's Usage section (cost estimate, context, tokens)",
      !!panel?.value.includes("estimate at list price") && panel.value.includes("context used") && panel.value.includes("Tokens"),
      JSON.stringify(panel?.value.slice(0, 120) ?? ""),
    );
    await screenshot(cdp, join(runDir, "1-usage.png"));
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });

    await submitPrompt(s, "/clear");
    const cleared = await until(() => eventsFor(s).find((e) => e.event === "SessionStart" && (e.payload as { source?: string }).source === "clear"), 20_000);
    const b = (cleared?.payload as { session_id?: string } | undefined)?.session_id;
    const clearedStarting = b ? await until(async () => (await sessions()).find((x) => x.sessionId === b && x.usage !== undefined), 20_000) : undefined;
    record("after /clear a starting sample lands for the new session before its first prompt", clearedStarting?.usage !== undefined && clearedStarting.usage.costUsd === 0, clearedStarting?.usage ? `cost ${clearedStarting.usage.costUsd}` : "no usage");
    await submitPrompt(s, OK_PROMPT);
    await until(() => eventsFor(s).filter((e) => e.event === "Stop").length >= 2, 60_000);
    const second = b ? await until(async () => (await sessions()).find((x) => x.sessionId === b && (x.usage?.costUsd ?? 0) > 0), 20_000) : undefined;
    const aAfter = (await sessions()).find((x) => x.sessionId === a)?.usage?.costUsd;
    record("after /clear the old session keeps its cost and the new one gets its own", !!second?.usage && aAfter === aCost, `A ${formatCost(aCost)} → ${aAfter === undefined ? "?" : formatCost(aAfter)}; B ${second?.usage?.costUsd !== undefined ? formatCost(second.usage.costUsd) : "none"}`);

    await Bun.sleep(1500);
    const all = await sessions();
    const sumSessions = all.reduce((t, x) => t + (x.usage?.costUsd ?? 0), 0);
    const todayUsd = (await api<UsageSummary>("/api/usage?days=7")).todayUsd;
    const expected = expectedSpend(statusSamples(spoolDir));
    record(
      "today's total = sum of session costs = per-process spend recomputed from the raw samples (no double counting)",
      Math.abs(todayUsd - sumSessions) < 1e-9 && Math.abs(todayUsd - expected) < 1e-9,
      `today ${todayUsd.toFixed(6)}, sessions ${sumSessions.toFixed(6)}, raw ${expected.toFixed(6)}`,
    );

    const db = new Database(join(appHome, "switchboard.db"), { readonly: true });
    const unknown = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE event = 'unknown'").get()?.n ?? -1;
    db.close();
    record("statusline samples never land in the events table", unknown === 0, `${unknown} unknown events; ${statusSamples(spoolDir).length} samples in the spool`);

    const status = Bun.spawnSync(["bun", join(REPO, "src", "cli", "sb.ts"), "status", "--all"], { env: { ...process.env, SWITCHBOARD_HOME: appHome }, stdout: "pipe" }).stdout.toString();
    record("`sb status` shows COST and CTX", status.includes("COST") && status.includes(formatCost(aCost)), status.split("\n")[0] ?? "");
    record("no console errors in the dashboard", errors.length === 0, errors.slice(0, 2).join(" | ") || "none");
  } finally {
    browser.kill();
    killAll();
    server.stop();
  }
  console.log(`screenshots: ${runDir}`);
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
