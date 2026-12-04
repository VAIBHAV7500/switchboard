/** Scenario (a): can hooks map session_id ↔ tmux pane ↔ claude PID? */
import { getPath, getString } from "../plugin/scripts/lib";
import {
  buildResult, capture, check, childEnv, eventsFor, killSession, OK_PROMPT, paneId, panePath, pidAlive,
  psArgs, readEvents, sandboxDir, startClaude, submitPrompt, trackChild, waitForEvent, type ScenarioContext,
} from "../harness";
import type { CapturedEvent, Check, ScenarioResult } from "../types";

const TITLE = "Env propagation: session ↔ tmux pane ↔ claude PID";
const CORE_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"];
const HEADLESS_TIMEOUT_MS = 120_000;

function payloadKeys(events: CapturedEvent[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const e of events) {
    if (out[e.event] || !e.payload || typeof e.payload !== "object") continue;
    out[e.event] = Object.keys(e.payload).sort();
  }
  return out;
}

function checkStartLatency(start: CapturedEvent | undefined, launchedAt: number): Check {
  const delay = start ? Date.parse(start.ts) - launchedAt : undefined;
  return check("a1", "SessionStart recorded within 15 s of launch", delay !== undefined && delay <= 15_000,
    delay === undefined ? "no SessionStart recorded" : `${delay} ms after launch`);
}

function checkPaneMapping(events: CapturedEvent[], pane: string): Check {
  const core = CORE_EVENTS.map((name) => events.find((e) => e.event === name));
  const missing = CORE_EVENTS.filter((_, i) => !core[i]);
  const panes = core.map((e) => e?.env.TMUX_PANE ?? "∅");
  const mismatch = core.some((e) => e && e.env.TMUX_PANE !== pane);
  const passed = mismatch ? false : missing.length === 0 ? true : null;
  return check("a2", "TMUX_PANE in hook env equals the session's tmux pane id", passed,
    `pane ${pane}; ${CORE_EVENTS.map((n, i) => `${n}=${panes[i]}`).join(", ")}${missing.length ? `; missing: ${missing.join(", ")}` : ""}`);
}

function checkClaudePid(start: CapturedEvent | undefined): Check {
  const chain = start?.ancestry ?? [];
  const index = chain.findIndex((a) => /claude/i.test(a.comm));
  const ancestor = index >= 0 ? chain[index] : undefined;
  const chainText = chain.map((a) => `${a.pid}:${a.comm}`).join(" → ");
  if (!ancestor) {
    const args = chain.map((a) => `${a.pid}:${psArgs(a.pid)}`).join(" | ");
    return check("a3", "Hook ancestry contains a live claude process", false, `not found; chain ${chainText}; args ${args}`);
  }
  const alive = pidAlive(ancestor.pid);
  return check("a3", "Hook ancestry contains a live claude process", alive,
    `claude at ancestry level ${index} (pid ${ancestor.pid}, alive=${alive}); chain ${chainText}`);
}

async function checkSessionEnd(s: Awaited<ReturnType<typeof startClaude>>): Promise<Check> {
  await submitPrompt(s, "/exit");
  const end = await waitForEvent(s, (e) => e.event === "SessionEnd", 20_000);
  if (!end) return check("a7", "SessionEnd fires on /exit, and which reason field it uses", false, "no SessionEnd within 20 s");
  const reason = getPath(end.payload, ["reason"]);
  const legacy = getPath(end.payload, ["session_end_reason"]);
  return check("a7", "SessionEnd fires on /exit, and which reason field it uses", true,
    `reason=${JSON.stringify(reason)}; session_end_reason=${JSON.stringify(legacy)}`);
}

async function checkHeadless(ctx: ScenarioContext): Promise<Check> {
  const dir = sandboxDir("a-headless");
  const model = process.env.SBSPIKE_MODEL ?? "haiku";
  const proc = trackChild(Bun.spawn(["claude", "-p", OK_PROMPT, "--model", model, "--settings", ctx.settings.cmd], {
    cwd: dir,
    env: childEnv({ SBSPIKE_OUT: ctx.runDir, SBSPIKE_SCENARIO: "a-headless" }),
    stdout: "ignore",
    stderr: "ignore",
  }));
  const exited = await Promise.race([proc.exited, Bun.sleep(HEADLESS_TIMEOUT_MS).then(() => undefined)]);
  if (exited === undefined) proc.kill();
  const events = readEvents(ctx.runDir).filter((e) => getString(e.payload, ["cwd"]) === dir);
  const withPane = events.filter((e) => e.env.TMUX_PANE);
  const names = [...new Set(events.map((e) => e.event))].join(", ");
  return check("a6", "Headless session outside tmux is captured and carries no TMUX_PANE",
    events.length === 0 ? null : withPane.length === 0,
    `${events.length} events (${names || "none"}); ${withPane.length} with TMUX_PANE; exit=${exited ?? "timeout"}`);
}

export async function run(ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  const s = await startClaude({ id: "a", runDir: ctx.runDir, settingsFile: ctx.settings.cmd });
  const pane = paneId(s);
  await submitPrompt(s, OK_PROMPT);
  await waitForEvent(s, (e) => e.event === "Stop", 90_000);
  capture(s, "after-stop");
  const events = eventsFor(s);
  const start = events.find((e) => e.event === "SessionStart");
  const keys = payloadKeys(events);
  const withMode = Object.entries(keys).filter(([, k]) => k.includes("permission_mode")).map(([e]) => e);
  const checks: Check[] = [
    checkStartLatency(start, s.startedAt),
    checkPaneMapping(events, pane),
    checkClaudePid(start),
    check("a4", "Custom env (SBSPIKE_SCENARIO) reaches hooks", start ? start.env.SBSPIKE_SCENARIO === "a" : null,
      `SBSPIKE_SCENARIO=${start?.env.SBSPIKE_SCENARIO ?? "∅"}`),
    check("a5", "Payload keys per event (fixture input; permission_mode coverage)", Object.keys(keys).length > 0,
      `${JSON.stringify(keys)}; permission_mode present on: ${withMode.join(", ") || "none"}`, [panePath(s, "after-stop")]),
  ];
  checks.push(await checkSessionEnd(s));
  killSession(s);
  checks.push(await checkHeadless(ctx));
  const level = checks[2]?.observed.match(/level (\d+)/)?.[1] ?? "?";
  const decision = checks[1]?.passed && checks[2]?.passed
    ? `Map session→pane via TMUX_PANE in hook env; claude PID = hook ancestry level ${level}`
    : "Fallback needed: map claude PID → pane via `tmux list-panes -F '#{pane_pid}'` + process tree";
  return buildResult(ctx, "a", TITLE, started, checks, ["a1", "a2", "a3"], decision);
}
