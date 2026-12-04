/** Scenario (c): which hook transport is silent, fast and env-aware? Is `async` viable? What does a shim cost? */
import { join } from "node:path";
import { getString } from "../plugin/scripts/lib";
import { startSink } from "../http-sink";
import type { Variant } from "../gen-settings";
import {
  buildResult, capture, check, childEnv, eventsFor, killSession, OK_PROMPT, paneId, panePath, SCRIPTS_DIR,
  startClaude, submitPrompt, waitFor, waitForEvent, type ScenarioContext, type Session,
} from "../harness";
import type { CapturedEvent, Check, ScenarioResult } from "../types";

const TITLE = "Hook transport: http vs command, async, shim cost";
const NOISE_RE = /ECONNREFUSED|hook[^\n]{0,40}(error|fail)|(error|fail)[^\n]{0,40}hook|fetch failed/i;
const GLOB_PROMPT = "Use the Glob tool to list *.md files here, then reply done.";
const BENCH_RUNS = 30;
const SLEEPER_MS = 3000; // matches gen-settings SLEEP_HOOK_MS

interface Turn {
  s: Session;
  sentAt: number;
  stop?: CapturedEvent;
  durationMs?: number;
}

async function turn(ctx: ScenarioContext, id: string, variant: Variant): Promise<Turn> {
  const s = await startClaude({ id, runDir: ctx.runDir, settingsFile: ctx.settings[variant] });
  const sentAt = await submitPrompt(s, OK_PROMPT);
  const stop = await waitForEvent(s, (e) => e.event === "Stop", 90_000);
  return { s, sentAt, stop, durationMs: stop ? Date.parse(stop.ts) - sentAt : undefined };
}

function checkLive(live: Turn): Check {
  const pane = paneId(live.s);
  const http = eventsFor(live.s, "http.jsonl");
  const ups = http.find((e) => e.event === "UserPromptSubmit");
  const stop = http.find((e) => e.event === "Stop");
  const header = ups?.headers?.["x-tmux-pane"];
  const passed = !!ups && !!stop && header === pane && !!getString(ups.payload, ["session_id"]);
  const names = [...new Set(http.map((e) => e.event))].join(", ");
  return check("c1", "http hooks deliver payloads with TMUX_PANE interpolated into a header", passed,
    `http events: ${names || "none"}; x-tmux-pane=${JSON.stringify(header)} (pane ${pane}); x-sbspike=${JSON.stringify(ups?.headers?.["x-sbspike"])}`);
}

function checkDead(dead: Turn, live: Turn): Check {
  const text = capture(dead.s, "after-stop");
  const noise = text.split("\n").filter((l) => NOISE_RE.test(l));
  return check("c2", "Unreachable http hook endpoint is silent and non-blocking", dead.stop ? noise.length === 0 : null,
    `turn ${dead.durationMs ?? "n/a"} ms (live ${live.durationMs ?? "n/a"} ms); noisy lines: ${noise.slice(0, 3).join(" | ") || "none"}`,
    [panePath(dead.s, "after-stop")]);
}

function checkSlow(slow: Turn, live: Turn): Check {
  const delta = slow.durationMs !== undefined && live.durationMs !== undefined ? slow.durationMs - live.durationMs : undefined;
  const passed = delta === undefined ? null : delta >= 2000 ? true : delta < 1000 ? false : null;
  return check("c3", "A slow http endpoint blocks the turn for its duration (3 s)", passed,
    `slow turn ${slow.durationMs ?? "n/a"} ms vs live ${live.durationMs ?? "n/a"} ms (Δ ${delta ?? "n/a"} ms)`);
}

async function toolGap(ctx: ScenarioContext, id: string, variant: Variant): Promise<{ gap?: number; delayed: boolean }> {
  const s = await startClaude({ id, runDir: ctx.runDir, settingsFile: ctx.settings[variant] });
  try {
    await submitPrompt(s, GLOB_PROMPT);
    const post = await waitForEvent(s, (e) => e.event === "PostToolUse", 90_000);
    const isSleeper = (e: CapturedEvent) => e.event === "PreToolUse" && e.argv.some((a) => a.startsWith("--sleep="));
    const pre = eventsFor(s).find((e) => e.event === "PreToolUse" && !isSleeper(e));
    const delayed = await waitFor(() => (eventsFor(s).some(isSleeper) ? true : undefined), { timeoutMs: 10_000 });
    return { gap: pre && post ? Date.parse(post.ts) - Date.parse(pre.ts) : undefined, delayed: delayed === true };
  } finally {
    killSession(s);
  }
}

async function checkAsync(ctx: ScenarioContext): Promise<Check> {
  const sync = await toolGap(ctx, "c4-sync", "sync-sleep");
  const asyncRun = await toolGap(ctx, "c4-async", "async-sleep");
  // Hooks for one event run in parallel: gap = max(hook durations) + tool time. A blocking sleeper forces
  // gap ≥ sleeper; a non-blocking one cannot. (Other user hooks add a variable baseline, so no deltas.)
  const threshold = SLEEPER_MS * 0.95;
  const measured = sync.gap !== undefined && asyncRun.gap !== undefined;
  const passed = measured ? sync.gap! >= threshold && asyncRun.gap! < threshold && asyncRun.delayed : null;
  return check("c4", "`async: true` command hooks do not block the tool (3 s sleeper)", passed,
    `PreToolUse→PostToolUse gap: sync ${sync.gap ?? "n/a"} ms (blocks if ≥${threshold}), async ${asyncRun.gap ?? "n/a"} ms; async sleeper still recorded=${asyncRun.delayed}`);
}

async function timeRuns(n: number, fn: () => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn();
    out.push(performance.now() - t);
  }
  return out;
}

export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? NaN;
}

async function checkShimCost(ctx: ScenarioContext): Promise<Check> {
  const fixture = JSON.stringify({ hook_event_name: "Stop", session_id: "bench", cwd: "/tmp" });
  const env = childEnv({ SBSPIKE_OUT: join(ctx.runDir, "bench") });
  const hook = await timeRuns(BENCH_RUNS, () =>
    Bun.spawn(["bun", join(SCRIPTS_DIR, "capture-hook.ts"), "--no-ancestry"], { stdin: new Blob([fixture]), env, stdout: "ignore", stderr: "ignore" }).exited);
  const url = `http://127.0.0.1:${ctx.sinkPort}/hook/Bench`;
  const curl = await timeRuns(BENCH_RUNS, () =>
    Bun.spawn(["curl", "-s", "-o", "/dev/null", "-X", "POST", "--data", fixture, url], { stdout: "ignore", stderr: "ignore" }).exited);
  const fmt = (v: number[]) => `p50 ${percentile(v, 0.5).toFixed(0)} / p95 ${percentile(v, 0.95).toFixed(0)} ms`;
  return check("c5", "Cost of a hook shim (bun command vs curl→http)", true, `bun capture-hook: ${fmt(hook)}; curl→sink: ${fmt(curl)}`);
}

export async function run(ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  const sink = startSink({ port: ctx.sinkPort, outFile: join(ctx.runDir, "http.jsonl") });
  try {
    const live = await turn(ctx, "c1", "http");
    const c1 = checkLive(live);
    const commandWorks = eventsFor(live.s).some((e) => e.event === "SessionStart" && e.source === "command");
    killSession(live.s);
    const dead = await turn(ctx, "c2", "http-dead");
    const c2 = checkDead(dead, live);
    killSession(dead.s);
    const slow = await turn(ctx, "c3", "http-slow");
    const c3 = checkSlow(slow, live);
    killSession(slow.s);
    const checks = [c1, c2, c3, await checkAsync(ctx), await checkShimCost(ctx)];
    const httpOk = c1.passed === true && c2.passed === true;
    const result = buildResult(ctx, "c", TITLE, started, checks, [], "");
    result.verdict = httpOk || commandWorks ? "GO" : "NO_GO";
    const asyncNote = checks[3]?.passed === true ? "async command hooks viable for non-decision events" : "do not rely on async";
    result.decision = `Transport: ${httpOk ? "http (silent when dashboard is down)" : "command shim"}; ${asyncNote}.`;
    return result;
  } finally {
    sink.stop(true);
  }
}
