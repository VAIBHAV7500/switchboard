/** Scenario (g): can hooks and the statusline ship as a Claude Code plugin? */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  buildResult, check, eventsFor, killSession, OK_PROMPT, PLUGIN_DIR, startClaude, submitPrompt, waitFor,
  waitForEvent, type ScenarioContext,
} from "../harness";
import type { Check, ScenarioResult } from "../types";

const TITLE = "Packaging: plugin vs settings merge";
const PLUGIN_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"];

export async function run(ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  let session;
  try {
    session = await startClaude({ id: "g", runDir: ctx.runDir, pluginDir: PLUGIN_DIR });
  } catch (e) {
    const checks: Check[] = [
      check("g1", "Plugin hooks fire with CLAUDE_PLUGIN_ROOT set (--plugin-dir, no --settings)", false, `session never became ready: ${e}`),
      check("g2", "Plugin settings.json can contribute a statusLine", null, "not reached"),
      check("g3", "User plugins (session-tracker) still run alongside", null, "not reached"),
    ];
    const result = buildResult(ctx, "g", TITLE, started, checks, ["g1"], "");
    result.decision = "Hooks packaging: settings-merge (plugin hooks did not load)";
    return result;
  }
  const s = session;
  try {
    await submitPrompt(s, OK_PROMPT);
    await waitForEvent(s, (e) => e.event === "Stop", 90_000);
    await Bun.sleep(1500);
    const events = eventsFor(s);
    const got = PLUGIN_EVENTS.filter((n) => events.some((e) => e.event === n && e.env.CLAUDE_PLUGIN_ROOT));
    const statusRecords = eventsFor(s, "statusline.jsonl").length;
    const summary = await waitFor(() => (existsSync(join(s.sandbox, "SESSION_SUMMARIES.md")) ? true : undefined), { timeoutMs: 90_000 });
    const checks: Check[] = [
      check("g1", "Plugin hooks fire with CLAUDE_PLUGIN_ROOT set (--plugin-dir, no --settings)", got.length === PLUGIN_EVENTS.length,
        `events with CLAUDE_PLUGIN_ROOT: ${got.join(", ") || "none"}`),
      check("g2", "Plugin settings.json can contribute a statusLine", statusRecords > 0,
        statusRecords > 0 ? `SUPPORTED (${statusRecords} records)` : "UNSUPPORTED (no statusline records)"),
      check("g3", "User plugins (session-tracker) still run alongside", summary === true ? true : null,
        `SESSION_SUMMARIES.md written=${summary === true}`),
    ];
    const result = buildResult(ctx, "g", TITLE, started, checks, ["g1"], "");
    const statusPkg = statusRecords > 0 ? "plugin" : "settings-merge (installer edits ~/.claude/settings.json additively, with backup)";
    result.decision = `Hooks packaging: ${checks[0]?.passed ? "plugin" : "settings-merge"}; statusline packaging: ${statusPkg}`;
    return result;
  } finally {
    killSession(s);
  }
}
