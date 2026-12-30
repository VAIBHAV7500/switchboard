# Harness adapters

Switchboard registers adapters in-repo; it does not load third-party adapters at runtime. `src/core/harnesses.ts` contains serializable IDs, labels, options and capabilities shared with the web UI. `registry.ts` maps IDs to server-side adapters implementing `types.ts`. The types and implementation are authoritative when this guide and code differ.

Writers append native records to the shared spool with a `harness` ID. Ingest selects the adapter and calls `normalize` before applying canonical events. A missing ID means Claude for compatibility with old hooks; unknown IDs are skipped and counted. Do not infer an agent from the payload. Records with a `kind` can carry integration-specific data such as usage, approvals or OpenCode TUI bindings.

## Canonical events

A normalized hook payload identifies the session with `session_id` and names the event with `hook_event_name`. Session start and directory changes need `cwd`. Tool events use `tool_name` and `tool_use_id`; matching pre/post events must share the ID. Preserve turn correlation in `prompt_id` where available, so Activity can group events. Optional fields include prompts, agent identity, model, permission mode, tool input and response, and stop reason.

Core recognizes `Bash` with `tool_input.command`, `Edit` and `Write` with `file_path`, `Agent` with `description`, `AskUserQuestion`, and `ExitPlanMode`. Other tool names remain native and render generically. Preserve relevant structured background-task and subagent fields. An adapter without the transcript capability must not expose a Claude `transcript_path`; native paths needed by that adapter belong in private metadata. Permission identity and tool-call identity need not be the same: avoid guessing when correlation is ambiguous. A terminal denial should emit `PermissionDenied` with the native `request_id` matching the pending request. Writers that emit an approval `waiting` record must also emit an `ended` record for its Switchboard request ID, with an outcome of `allow`, `deny`, `resolved`, `timeout`, `no-server`, or `cancelled` as applicable.

## Adapter contract

- `descriptor` points to the shared descriptor. Declare only capabilities actually supported: rename, live model/effort, permission mode, USD cost, transcript and menu.
- `normalize(record)` returns zero or more canonical records. Drop malformed or unsupported events safely.
- `identity` chooses process-based (`pid`) or TUI binding-based (`binding`) session identity. Binding records must not assume a shared service PID identifies a terminal.
- `approvalSettle` selects whether a state transition or the hook's ended record settles a waiting approval. Terminal answers and late decisions must be handled safely.
- `launch` specifies binary lookup, launch arguments, session ID validation and resume arguments.
- `terminal.dialogRe` guards typing into dialogs.
- `controls` supplies supported live commands.
- `setup` detects, installs, uninstalls and diagnoses the integration. Preserve user configuration and retain backups when safe restoration is uncertain.
- Optional `usage.read` supplies usage.
- Optional `transcript` supplies transcript readers and reconciliation. Do not claim a capability just to reuse a Claude parser.

Generic code should dispatch through adapter members and descriptor capabilities, not compare harness IDs to choose behavior. For stdin hook integrations, add an appropriate approval profile to `plugin-marketplace/sb/scripts/sb-approve.ts`: its capabilities, terminal-only tools and enablement conditions must reflect the native hook contract.

## Adding a harness

1. Verify the native event, process, terminal, approval and launch contracts against the target version. Record limitations and use fixtures from that version under `fixtures/<harness>/<version>/` (for example `fixtures/codex/0.180.0/` and `fixtures/opencode/2.5.1/`).
2. Add an ID and descriptor in `src/core/harnesses.ts`, implement an adapter under `src/harness/<id>/`, and register it in `registry.ts`. Keep the adapter's capabilities aligned with actual behavior.
3. Implement the writer and normalization, including lifecycle, turn and tool correlation, terminal answers to approvals, and safe handling of absent or malformed fields. Provide process or binding identity appropriate to the agent.
4. Add reversible installation and diagnostics, including any user trust step. Implement launch and resume with validated IDs and argument arrays.
5. Extend `test/unit/harness-conformance.test.ts` and add fixtures and tests for lifecycle and tool pairing, approvals, identity, launch/resume, unsupported capabilities, installation and restoration, and version skew. Verify that other agents' transcript readers never consume its native format.
6. Run the relevant tests and typecheck, and update the user-facing requirements, capabilities and limitations in the root README.

Codex defaults to a shared daemon whose hooks inherit the daemon’s environment. Switchboard launches Codex with `--no-daemon`; sessions started outside Switchboard with the shared daemon show status but have no terminal binding or PID liveness. Start them from the dashboard or `sb new`, or run `codex --no-daemon`.

Antigravity uses user-level `~/.gemini/config/hooks.json` and launches with `--no-server`. It has no permission hook, SessionEnd hook, or transcript reader; shared-server sessions are unsupported.
