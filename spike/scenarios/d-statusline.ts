/** Scenario (d): what cost/context/quota data does the statusline expose, and at what scope? */
import { getPath, getString } from "../plugin/scripts/lib";
import {
  buildResult, capture, check, countEvents, eventsFor, killSession, OK_PROMPT, panePath, startClaude,
  submitPrompt, waitFor, waitForEvent, type ScenarioContext, type Session,
} from "../harness";
import type { CapturedEvent, Check, ScenarioResult } from "../types";

const TITLE = "Statusline: cost, context window, rate limits";
const DEBOUNCE_SETTLE_MS = 1500;

const latest = (s: Session): CapturedEvent | undefined => eventsFor(s, "statusline.jsonl").at(-1);
const num = (p: unknown, keys: string[]) => {
  const v = getPath(p, keys);
  return typeof v === "number" ? v : undefined;
};

function checkFields(l1?: CapturedEvent, l2?: CapturedEvent): Check[] {
  const ids = [getString(l1?.payload, ["session_id"]), getString(l2?.payload, ["session_id"])];
  const cost = num(l1?.payload, ["cost", "total_cost_usd"]);
  const pct = num(l1?.payload, ["context_window", "used_percentage"]);
  return [
    check("d1", "Statusline records arrive for both concurrent sessions", !!ids[0] && !!ids[1] && ids[0] !== ids[1],
      `session ids: ${ids.map((i) => i ?? "∅").join(", ")}`),
    check("d2", "cost.total_cost_usd and context_window.used_percentage are present", cost !== undefined && pct !== undefined,
      `cost=${cost ?? "∅"}; used_percentage=${pct ?? "∅"}`),
  ];
}

function checkRateLimits(l1?: CapturedEvent, l2?: CapturedEvent): { check: Check; summary: string } {
  const r1 = getPath(l1?.payload, ["rate_limits"]);
  if (r1 === undefined) {
    return { check: check("d3", "rate_limits available, and account- or session-scoped", null, "rate_limits ABSENT"), summary: "ABSENT" };
  }
  const pick = (l?: CapturedEvent) => [num(l?.payload, ["rate_limits", "five_hour", "used_percentage"]), num(l?.payload, ["rate_limits", "seven_day", "used_percentage"])];
  const [a5, a7] = pick(l1);
  const [b5, b7] = pick(l2);
  const equal = a5 === b5 && a7 === b7;
  const scope = equal ? "account-level (equal across sessions)" : "differs across sessions";
  return {
    check: check("d3", "rate_limits available, and account- or session-scoped", true,
      `AVAILABLE; d1 5h=${a5} 7d=${a7}; d2 5h=${b5} 7d=${b7}; ${scope}; keys=${Object.keys(r1 as object).join(",")}`),
    summary: `AVAILABLE, ${scope}`,
  };
}

async function checkClear(d1: Session): Promise<Check> {
  const before = latest(d1);
  const costBefore = num(before?.payload, ["cost", "total_cost_usd"]);
  const sidBefore = getString(before?.payload, ["session_id"]);
  await submitPrompt(d1, "/clear");
  await Bun.sleep(3000);
  const stops = countEvents(d1, "Stop");
  await submitPrompt(d1, OK_PROMPT);
  await waitFor(() => (countEvents(d1, "Stop") > stops ? true : undefined), { timeoutMs: 90_000 });
  await Bun.sleep(DEBOUNCE_SETTLE_MS);
  const after = latest(d1);
  const costAfter = num(after?.payload, ["cost", "total_cost_usd"]);
  const sidAfter = getString(after?.payload, ["session_id"]);
  const reset = costBefore !== undefined && costAfter !== undefined ? costAfter < costBefore : null;
  return check("d4", "Does cost reset on /clear (and does session_id change)?", reset === null ? null : true,
    `before $${costBefore ?? "?"} (${sidBefore ?? "∅"}) → after $${costAfter ?? "?"} (${sidAfter ?? "∅"}); reset=${reset}; sessionIdChanged=${sidBefore !== sidAfter}`);
}

export async function run(ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  const [d1, d2] = await Promise.all(["d1", "d2"].map((id) => startClaude({ id, runDir: ctx.runDir, settingsFile: ctx.settings.cmd })));
  if (!d1 || !d2) throw new Error("failed to start both statusline sessions");
  try {
    await Promise.all([submitPrompt(d1, OK_PROMPT), submitPrompt(d2, OK_PROMPT)]);
    await Promise.all([d1, d2].map((s) => waitForEvent(s, (e) => e.event === "Stop", 90_000)));
    await Bun.sleep(DEBOUNCE_SETTLE_MS);
    const l1 = latest(d1);
    const l2 = latest(d2);
    const rate = checkRateLimits(l1, l2);
    const checks = [...checkFields(l1, l2), rate.check, await checkClear(d1)];
    const shown = capture(d1, "final").includes("sbspike $");
    checks.push(check("d5", "Statusline output is rendered in the pane", shown, `pane contains 'sbspike $': ${shown}`, [panePath(d1, "final")]));
    const result = buildResult(ctx, "d", TITLE, started, checks, ["d1", "d2"], "");
    result.decision = `Per-session cost/context from statusline: ${result.verdict}; rate_limits ${rate.summary}; ${checks[3]?.observed ?? ""}`;
    return result;
  } finally {
    killSession(d1);
    killSession(d2);
  }
}
