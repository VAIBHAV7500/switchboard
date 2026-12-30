# Switchboard harness protocol, v1

How any coding-agent harness reports its sessions to Switchboard without a change to Switchboard's code.
Claude Code, Codex and OpenCode are built in; everything else uses this protocol plus a manifest.

A custom harness needs three things:

1. **A manifest** at `~/.switchboard/harnesses/<id>.json`, registered with `sb harness add <file>`
   (label, icon, how to launch and resume it). See [Manifest](#manifest).
2. **Glue** in the harness's own hook or plugin system that pipes one JSON event per hook into
   `sb emit --harness <id>`. If the harness's native events differ, a small translator script sits in between.
3. **A passing check**: `sb harness verify <id>`.

The onboarding skill (`sb harness guide` prints it) walks an agent through all three.

## Delivery

```sh
echo '{"hook_event_name":"Stop","session_id":"abc123","last_assistant_message":"Done."}' | sb emit --harness acme
```

- One event per call, one JSON object on stdin. `sb emit` never writes to stdout and always exits 0, so it can't break
  the harness; problems go to stderr. It is best effort and does not validate the payload, so exit 0 does not mean
  the event was accepted: a payload that breaks the rules below is dropped at ingest.
- `sb emit --harness <id> --check` validates a payload instead and writes nothing. It prints `ok` or one problem per
  line to stdout and exits 1 on problems, including when `<id>` is not registered yet (run `sb harness add` first).
- `sb emit` adds the envelope: version, timestamp (when it ran), harness id, and the tmux pane when both `TMUX` and
  `TMUX_PANE` are set. The harness sends only the payload described below.
- Call it synchronously from the hook, in event order. Switchboard orders events by that timestamp; an event that
  arrives with an older timestamp than the session's current status does not change the status.
- Emit each event once. Duplicates show up twice in Activity.
- Use the absolute path of `sb` in hook configs. Hook environments often have a minimal `PATH`.

## Sessions

- `session_id` is the harness's own id. Switchboard stores it as `<harness>:<session_id>`, so ids never collide with
  other harnesses. Your glue always uses the native id.
- The native id must match `^[A-Za-z0-9._-]{1,128}$`. Events with any other `session_id` are dropped. If the
  harness's ids don't fit, map them to a stable id that does (the same native session must always map to the same id),
  and note that dashboard resume then needs the harness to accept the mapped id.
- A session is "alive" through its events. Send `SessionEnd` when it ends. Sessions started from the Switchboard
  dashboard are also tracked by process, so a crash ends them. Others end on `SessionEnd`, or can be closed from
  the card, or go stale after a day without events.
- Once a session has ended, for any of those reasons, its events are ignored until a new `SessionStart` for the same
  id. A harness that resumes a session must send `SessionStart` (with `source: "resume"`) first.

## Events

Every payload has `hook_event_name` and `session_id`. Unknown fields are dropped.

Limits: `sb emit` cuts every string value to 2000 characters (with a `…[+N chars]` suffix); if the whole line is still
over 64 KB, only the identifying fields are kept (session, event, cwd, prompt id, tool name and id, and a few others).
Ingest then keeps at most 16 levels of nesting and 1024 items per array or object. The board shows the first 500
characters of a prompt and 100 of a tool summary.

| Event | When | Fields (required **bold**) | Board status after |
|---|---|---|---|
| `SessionStart` | session opened or resumed | **`cwd`** (absolute), `source` (`startup`\|`resume`), `model`, `session_title` | idle |
| `UserPromptSubmit` | the user sent a prompt | **`prompt`**, `prompt_id` | working |
| `PreToolUse` | a tool call is about to run | **`tool_name`**, **`tool_use_id`**, `tool_input` (object), `prompt_id` | working (shows the tool) |
| `PostToolUse` | the call finished | **`tool_name`**, **`tool_use_id`**, `tool_response`, `prompt_id` | working |
| `PostToolUseFailure` | the call failed | **`tool_name`**, **`tool_use_id`**, `error`, `prompt_id` | working |
| `PermissionRequest` | the harness asks the user to allow a call | **`tool_name`**, `tool_use_id`, `tool_input` | **needs you** |
| `PermissionDenied` | the user refused it | `tool_use_id` | working |
| `Stop` | the agent finished its turn | **`last_assistant_message`**, `prompt_id` | **your turn** |
| `StopFailure` | the turn failed | **`error`** | error (Activity does not mark the turn done; send `Stop` too if the harness produced a final message) |
| `SessionEnd` | the session closed | `reason` | ended |
| `Notification` | optional nudge | `notification_type`: `idle_prompt` → your turn, `permission_prompt` → needs you | as noted |
| `CwdChanged` | optional | **`cwd`** | unchanged |
| `PreCompact` / `PostCompact` | optional context compaction | – | compacting / previous |

Rules that keep the board right:

- **Turns.** Activity groups a turn's events by `prompt_id` and leaves out events without one. If you can't send it,
  leave it out: Switchboard gives each `UserPromptSubmit` an id and stamps the tool events, `PermissionRequest`,
  `PermissionDenied`, `Stop` and `StopFailure` with the session's latest prompt. If you do send it, use the same value
  on the prompt, its tool events, and its `Stop`.
- **Reply.** The turn's reply is `Stop.last_assistant_message`, the agent's final text for that turn.
- **Tool calls** pair `PreToolUse` and `PostToolUse` by `tool_use_id`, which must be unique within the whole session,
  not just the turn.
- **Clearing "needs you".** After `PermissionRequest`, send the call's `PostToolUse` / `PostToolUseFailure` when it
  runs, or `PermissionDenied` when refused. `Stop` also clears it. Switchboard matches them by `tool_use_id` when both
  events have one, and otherwise by `tool_name`, so send the same `tool_use_id` and `tool_name` on the request and on
  the event that settles it. A tool event for a different call leaves "needs you" showing, and `StopFailure` does not
  clear it.
- Events after `SessionEnd` are ignored until the next `SessionStart`.

### Tools

Known tool names get a readable summary on the board; any other name is shown as-is.

| `tool_name` | `tool_input` field shown | Typical native names to map |
|---|---|---|
| `Bash` | `command` | shell, sh, exec, exec_command, run |
| `Read` / `Write` / `Edit` | `file_path` | read_file, write_file, apply_patch, edit |
| `Grep` / `Glob` | `pattern` | search, grep, find_files |
| `WebFetch` | `url` | fetch, http_get |
| `WebSearch` | `query` | web_search |

`tool_response` can be a string, `{stdout, stderr}`, or an array of `{text}` blocks; Activity shows its text.

### A complete turn

```jsonl
{"hook_event_name":"SessionStart","session_id":"s1","cwd":"/work/app","source":"startup"}
{"hook_event_name":"UserPromptSubmit","session_id":"s1","prompt":"list the files","prompt_id":"p1"}
{"hook_event_name":"PreToolUse","session_id":"s1","prompt_id":"p1","tool_name":"Bash","tool_use_id":"t1","tool_input":{"command":"ls"}}
{"hook_event_name":"PostToolUse","session_id":"s1","prompt_id":"p1","tool_name":"Bash","tool_use_id":"t1","tool_input":{"command":"ls"},"tool_response":{"stdout":"README.md\nsrc\n"}}
{"hook_event_name":"Stop","session_id":"s1","prompt_id":"p1","last_assistant_message":"Two entries: README.md and src."}
{"hook_event_name":"SessionEnd","session_id":"s1","reason":"exit"}
```

Board: idle → working → working (Bash: ls) → your turn ("Two entries…") → ended. Activity: one finished turn with one
Bash call and the reply.

## Manifest

`~/.switchboard/harnesses/<id>.json`, at most 16 KB. Unknown keys and control characters are rejected;
`sb harness add` prints every problem with its JSON path.

```json
{
  "protocol": 1,
  "id": "acme",
  "label": "Acme Agent",
  "shortLabel": "Acme",
  "icon": { "viewBox": "0 0 24 24", "paths": [{ "d": "M4 4h16v16H4z" }] },
  "launch": {
    "bin": "acme",
    "binEnvVar": "ACME_BIN",
    "args": [],
    "modelArgs": ["--model", "{model}"],
    "resumeArgs": ["--resume", "{sessionId}"]
  },
  "models": ["acme-large", "acme-small"],
  "glue": [{ "file": "/Users/me/.acme/hooks.json", "marker": "switchboard" }]
}
```

- `id`: lowercase letters, digits and `-`, 2–32 characters, starting with a letter. `claude`, `codex` and `opencode`
  are reserved. `label` is 1–40 characters, `shortLabel` 1–16 (defaults to `label`).
- `icon` (optional): `viewBox` of four numbers (positive width and height) and 1–4 paths drawn in the current text
  color; each `d` uses only path commands and numbers (up to 4096 characters), with optional `opacity` (0–1) and
  `fillRule`. Without one, the card shows `shortLabel`.
- `launch` (optional): without it, Switchboard shows the harness's sessions but offers no launch or resume.
  Arguments are passed as an argv array, never through a shell. The only placeholders are `{model}` in `modelArgs`,
  `{effort}` in `effortArgs` and `{sessionId}` in `resumeArgs`, each exactly once in its array; each array holds at
  most 32 items of up to 256 characters. `modelArgs` needs a nonempty `models` list and `effortArgs` a nonempty
  `efforts` list; their values (at most 64, no duplicates) use letters, digits and `._:/-`.
- `glue` (optional, at most 16): the harness-side config files onboarding changed (absolute paths) and the marker next
  to the added lines, so `sb harness remove` can list what to undo.

## What v1 does not do for custom harnesses

Typing into the session or changing its model, rename and mode from the dashboard; answering permission prompts
from the dashboard (the board shows "needs you" and you answer in the harness); cost and token usage; subagents and
background tasks; reading the harness's own transcript.

## Trust

Events reach Switchboard through files in `~/.switchboard`, which only your user can read or write. Anything that can
write there already runs as you and could change the harness's own config, so Switchboard does not authenticate
events beyond that. It does treat their contents as data: sizes are capped, fields are whitelisted, and nothing in an
event is executed.

## Versioning

The manifest's `protocol` is `1`. Changes within v1 only add optional fields or events; a breaking change will be v2,
and Switchboard will keep accepting v1.
