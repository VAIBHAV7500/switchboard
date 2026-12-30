#!/usr/bin/env bun
/**
 * Worked example: translate a harness's native hook payloads into Switchboard protocol v1 and pipe them to `sb emit`.
 *
 * Target: the toy harness (fixtures/toy-harness), whose hooks.json maps a native event to an argv and passes the
 * native payload on stdin, without the event name. So each hook entry names its event:
 *
 *   { "session.begin": ["bun", "/Users/me/.switchboard/glue/toy/translate.ts", "session.begin", "/abs/path/to/sb"],
 *     "turn.start":    ["bun", "/Users/me/.switchboard/glue/toy/translate.ts", "turn.start",    "/abs/path/to/sb"], ... }
 *
 * Usage: translate.ts <native-event> <absolute sb path> [harness id, default "toy"]
 * Never breaks the harness: no stdout, always exits 0.
 */
import { spawnSync } from "node:child_process";

type Native = Record<string, unknown>;
type Canonical = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** One native event to one canonical payload, or undefined to skip it. */
export function translate(event: string, p: Native): Canonical | undefined {
  const session_id = str(p.sessionId);
  if (!session_id) return undefined;
  const prompt_id = str(p.turnId);
  switch (event) {
    case "session.begin":
      return { hook_event_name: "SessionStart", session_id, cwd: str(p.workdir), source: p.resumed ? "resume" : "startup" };
    case "turn.start":
      return { hook_event_name: "UserPromptSubmit", session_id, prompt: str(p.text) ?? "", prompt_id };
    case "action.before":
      return { hook_event_name: "PreToolUse", session_id, prompt_id, ...tool(p) };
    case "action.after": {
      const output = str(p.output) ?? "";
      return p.exitCode === 0
        ? { hook_event_name: "PostToolUse", session_id, prompt_id, ...tool(p), tool_response: { stdout: output } }
        : { hook_event_name: "PostToolUseFailure", session_id, prompt_id, ...tool(p), error: `exit ${String(p.exitCode)}${output ? `: ${output}` : ""}` };
    }
    case "turn.end":
      return { hook_event_name: "Stop", session_id, prompt_id, last_assistant_message: str(p.reply) ?? "" };
    case "session.finish":
      return { hook_event_name: "SessionEnd", session_id, reason: "exit" };
    default:
      return undefined;
  }
}

/** The toy's shell action becomes a canonical Bash call, so the board shows the command. */
function tool(p: Native): Canonical {
  const shell = p.action === "sh";
  return { tool_name: shell ? "Bash" : str(p.action) ?? "tool", tool_use_id: str(p.callId), tool_input: { command: str(p.command) } };
}

async function main(): Promise<void> {
  const [event, sb, harness = "toy"] = process.argv.slice(2);
  if (!event || !sb) return;
  const raw = await new Response(Bun.stdin.stream()).text();
  const payload = translate(event, JSON.parse(raw) as Native);
  if (!payload) return;
  spawnSync(sb, ["emit", "--harness", harness], { input: JSON.stringify(payload), stdio: ["pipe", "ignore", "ignore"], timeout: 3000 });
}

if (import.meta.main) {
  await main().catch(() => {});
  process.exit(0);
}
