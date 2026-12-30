# Glue examples: canonical command hooks, and a JS/TS plugin

Replace `acme`, `/abs/path/to/sb` and the native names with the harness's own. Show the user the diff before applying.

## A. Command hooks whose payload is already canonical

Some harnesses copy Claude Code's hook format: a config maps event names to commands, and each command receives a
JSON payload on stdin with `hook_event_name`, `session_id`, `cwd`, `prompt`, `tool_name`, `tool_use_id`,
`last_assistant_message` and so on. Then no translator is needed:

```jsonc
// ~/.acme/hooks.json  (marker: "switchboard" in each command's comment or id field, if the format has one)
{
  "hooks": {
    "SessionStart":     [{ "command": "/abs/path/to/sb emit --harness acme", "id": "switchboard" }],
    "UserPromptSubmit": [{ "command": "/abs/path/to/sb emit --harness acme", "id": "switchboard" }],
    "PreToolUse":       [{ "command": "/abs/path/to/sb emit --harness acme", "id": "switchboard" }],
    "PostToolUse":      [{ "command": "/abs/path/to/sb emit --harness acme", "id": "switchboard" }],
    "Stop":             [{ "command": "/abs/path/to/sb emit --harness acme", "id": "switchboard" }],
    "SessionEnd":       [{ "command": "/abs/path/to/sb emit --harness acme", "id": "switchboard" }]
  }
}
```

Check before trusting the match: capture one real payload per event with a temporary hook (approved like any other
config change, removed afterwards) that writes each payload on its own line, e.g.
`sh -c 'cat >> /tmp/acme-payloads.jsonl; echo >> /tmp/acme-payloads.jsonl'`, then run each line through
`sb emit --harness acme --check` (after `sb harness add`). Field names that are close but different
(`sessionId`, `turn_id`, `final_message`) mean you need a translator after all.

If the harness asks the user to trust or approve new hooks, the user does that in the harness. Never edit its trust
state yourself.

## B. A JS/TS plugin

For harnesses that load plugins from a directory and call them with events. Two things go wrong in practice:

- **The plugin is loaded more than once** (for example one instance per project) and every instance sees every
  event. Deduplicate with state on `globalThis`, keyed by the event's own id. That only covers instances in the same
  process; if the harness runs plugins in separate processes or workers, use whatever it offers to run one instance
  only, or emit from just one of them.
- **A plugin error can break the harness.** Wrap the whole event handler, not just the emit, and skip events whose
  shape you don't recognise.
- **Tool and stop events don't carry the prompt.** Remember the current prompt id per session and stamp it on them.

```ts
// ~/.acme/plugins/switchboard.ts   (marker: this file)
import { spawnSync } from "node:child_process";

const SB = "/abs/path/to/sb";
const HARNESS = "acme";
type State = { seen: Set<string>; prompt: Map<string, string> };
const state: State = ((globalThis as any).__switchboardAcme ??= { seen: new Set(), prompt: new Map() });

function emit(payload: Record<string, unknown>): void {
  try {
    spawnSync(SB, ["emit", "--harness", HARNESS], { input: JSON.stringify(payload), stdio: ["pipe", "ignore", "ignore"], timeout: 3000 });
  } catch {
    // Switchboard must never break the harness.
  }
}

/** True the first time an event id is seen by any instance; keeps the set bounded. */
function first(id: string): boolean {
  if (state.seen.has(id)) return false;
  state.seen.add(id);
  if (state.seen.size > 2000) state.seen.delete(state.seen.values().next().value!);
  return true;
}

export default function plugin(api: AcmePluginApi) {
  api.on("event", (e: AcmeEvent) => {
    try {
      handle(e);
    } catch {
      // Never let Switchboard glue throw into the harness.
    }
  });
}

function handle(e: AcmeEvent): void {
  if (typeof e?.id !== "string" || typeof e.session?.id !== "string" || !first(e.id)) return;
  const session_id = e.session.id;
  switch (e.type) {
    case "session.created":
      return emit({ hook_event_name: "SessionStart", session_id, cwd: e.session.directory, source: "startup" });
    case "message.user": {
      state.prompt.set(session_id, e.message.id);
      return emit({ hook_event_name: "UserPromptSubmit", session_id, prompt: e.message.text, prompt_id: e.message.id });
    }
    case "tool.start":
      return emit({ hook_event_name: "PreToolUse", session_id, prompt_id: state.prompt.get(session_id),
        tool_name: e.tool === "shell" ? "Bash" : e.tool, tool_use_id: e.callId, tool_input: e.args });
    case "tool.end":
      return emit({ hook_event_name: e.error ? "PostToolUseFailure" : "PostToolUse", session_id,
        prompt_id: state.prompt.get(session_id), tool_name: e.tool === "shell" ? "Bash" : e.tool,
        tool_use_id: e.callId, ...(e.error ? { error: String(e.error) } : { tool_response: e.output }) });
    case "permission.asked":
      return emit({ hook_event_name: "PermissionRequest", session_id, tool_name: e.tool, tool_use_id: e.callId, tool_input: e.args });
    case "session.idle":
      return emit({ hook_event_name: "Stop", session_id, prompt_id: state.prompt.get(session_id),
        last_assistant_message: e.lastAssistantText ?? "" });
    case "session.deleted":
      return emit({ hook_event_name: "SessionEnd", session_id, reason: "exit" });
  }
}
```

`AcmePluginApi`, `AcmeEvent` and the event names are placeholders for the harness's real plugin API. Read its docs and
types, then map each event you need. If the harness has no "turn finished" event with the final assistant text, build
the reply from the last assistant message you saw for that session, and emit `Stop` when the session goes idle.
