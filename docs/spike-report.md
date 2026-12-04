# Integration Spike — Report

- **Generated**: 2026-11-27T11:51:19.785Z
- **Claude Code**: 2.1.326 · **tmux**: tmux 3.6a · **ttyd**: ttyd version 1.7.7-unknown · **bun**: 1.4.5
- **Run dir** (gitignored): `spike/out/run-2026-11-27T11-47-51-681Z`

## Results

| Item | Question | Verdict | Key observations | Evidence |
|---|---|---|---|---|
| a | Can hooks map session_id ↔ tmux pane ↔ claude PID? | **GO** | a1 ✓ 1218 ms after launch<br>a2 ✓ pane %0; SessionStart=%0, UserPromptSubmit=%0, Stop=%0<br>a3 ✓ claude at ancestry level 0 (pid 28389, alive=true); chain 28389:claude → 28388:tmux<br>a4 ✓ SBSPIKE_SCENARIO=a<br>a5 ✓ {"SessionStart":["cwd","hook_event_name","model","session_id","session_title","source","transcript_path"],"UserPromptSubmit":["cwd","hook_event_name","permission_mode","prompt","prompt_id","session_id","session_title","transcript_path"],"Stop":["background_tasks","cwd","effort","hook_event_name","last_assistant_message","permission_mode","prompt_id","session_crons","session_id","stop_hook_active","transcript_path"]}; permission_mode present on: UserPromptSubmit, Stop<br>a7 ✓ reason="prompt_input_exit"; session_end_reason=undefined<br>a6 ✓ 4 events (SessionStart, UserPromptSubmit, Stop, SessionEnd); 0 with TMUX_PANE; exit=0 | `spike/out/run-2026-11-27T11-47-51-681Z/panes/a-after-stop.txt` |
| b | Can an external UI answer PermissionRequest, and how does the dialog behave? | **GO** | b2 ✓ flag=true; PostToolUse=true; dialog at t0+2s=false<br>b3 ✓ flag=false; events after decision: Stop, SubagentStop<br>b4 ✓ flag=true; decision→PostToolUse latency=1433 ms (target <2000)<br>b1 ✓ dialogWhilePending=true; dialogAfterNoDecision=true<br>b6 ✓ 6018 ms<br>b1r ✓ dialogVisibleAt3s=true; flag after terminal Enter=5038 ms; perm_hook_end at 20003 ms<br>b5 ✓ outcome=dialog-shown | `spike/out/run-2026-11-27T11-47-51-681Z/panes/b-allow-t2.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/b-deny-final.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/b-wait-t3.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/b-wait-t10.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/b-wait-t24.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/b-race-t3.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/b-timeout-t8.txt` |
| c | Which hook transport (http/command) is silent, fast and env-aware? | **GO** | c1 ✓ http events: UserPromptSubmit, Stop; x-tmux-pane="%0" (pane %0); x-sbspike="c1"<br>c2 ✗ turn 1965 ms (live 2706 ms); noisy lines:   ⎿  UserPromptSubmit hook failed \|      connect ECONNREFUSED 127.0.0.1:62328<br>c3 ? slow turn 4659 ms vs live 2706 ms (Δ 1953 ms)<br>c4 ✓ PreToolUse→PostToolUse gap: sync 3068 ms (blocks if ≥2850), async 2150 ms; async sleeper still recorded=true<br>c5 ✓ bun capture-hook: p50 9 / p95 14 ms; curl→sink: p50 11 / p95 20 ms | `spike/out/run-2026-11-27T11-47-51-681Z/panes/c2-after-stop.txt` |
| d | What cost/context/quota data does the statusline expose, at what scope? | **GO** | d1 ✓ session ids: 161b6d43-84c7-4d5b-a626-207a30ee04db, 3e3e3dd5-db41-4bf0-a21d-6bfe642f7428<br>d2 ✓ cost=0.00462892; used_percentage=6<br>d3 ? rate_limits ABSENT<br>d4 ✓ before $0.00462892 (161b6d43-84c7-4d5b-a626-207a30ee04db) → after $0.0006506 (c71f394f-f0ac-4e81-88be-a3c84db53f45); reset=true; sessionIdChanged=true<br>d5 ✓ pane contains 'sbspike $': true | `spike/out/run-2026-11-27T11-47-51-681Z/panes/d1-final.txt` |
| e | Can send-keys paste literal text and artifact references safely? | **GO** | e1 ✓ visibleVerbatim=true; autoSubmitted=false<br>e2 ✓ submitted prompt="@/tmp/sbspike/artifact.md please summarise"; Enter presses needed=1<br>e3 ✓ queued prompt submitted=true | `spike/out/run-2026-11-27T11-47-51-681Z/panes/e-e1-typed.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/e-e2-typed.txt` `spike/out/run-2026-11-27T11-47-51-681Z/panes/e-e3-final.txt` |
| f | Is ttyd + tmux loopback-only, writable, origin-checked and size-safe? | **GO** | f1 ✓ iface=127.0.0.1; listening on 127.0.0.1:63894<br>f2 ✓ status 200; text/html<br>f3 ✓ opened=true; echo executed=true; output bytes=1427<br>f4 ✓ opened=false; echo executed=false; error=error<br>f5 ✓ native client attached=true; native size 200x49; with ignore-size browser 200x49; control without flag 120x39 | `spike/out/run-2026-11-27T11-47-51-681Z/panes/f-shell-f3.txt` |
| g | Can hooks and the statusline ship as a plugin? | **GO** | g1 ✓ events with CLAUDE_PLUGIN_ROOT: SessionStart, UserPromptSubmit, Stop<br>g2 ✗ UNSUPPORTED (no statusline records)<br>g3 ✓ SESSION_SUMMARIES.md written=true | — |

## Implementation decisions

- **(a) Env propagation: session ↔ tmux pane ↔ claude PID**: Map session→pane via TMUX_PANE in hook env; claude PID = hook ancestry level 0
- **(b) PermissionRequest: remote decisions, dialog timing, timeout**: Web approvals via PermissionRequest: GO. UX mode: race (dialog visible while hook pending; dashboard and terminal can both answer). Hook timeout: dialog-shown.
- **(c) Hook transport: http vs command, async, shim cost**: Transport: command shim; async command hooks viable for non-decision events.
- **(d) Statusline: cost, context window, rate limits**: Per-session cost/context from statusline: GO; rate_limits ABSENT; before $0.00462892 (161b6d43-84c7-4d5b-a626-207a30ee04db) → after $0.0006506 (c71f394f-f0ac-4e81-88be-a3c84db53f45); reset=true; sessionIdChanged=true
- **(e) send-keys into the Claude input box**: send-to-session via 'send-keys -l' (no Enter; user confirms): GO; a single Enter submits; never embed newlines.
- **(f) Browser terminal: ttyd + tmux attach**: ttyd flags: -i 127.0.0.1; -W -O -b <base> + 'tmux attach -f ignore-size': GO
- **(g) Packaging: plugin vs settings merge**: Hooks packaging: plugin; statusline packaging: settings-merge (installer edits ~/.claude/settings.json additively, with backup)

## Open questions and outcomes

- [ ] Open question "Is TMUX_PANE (and the parent PID) visible to command hooks?" → GO: Map session→pane via TMUX_PANE in hook env; claude PID = hook ancestry level 0
- [ ] Open question "Does the terminal permission dialog render while a PermissionRequest hook is pending; what happens on timeout?" → GO: Web approvals via PermissionRequest: GO. UX mode: race (dialog visible while hook pending; dashboard and terminal can both answer). Hook timeout: dialog-shown.
- [ ] Open question "Does an unreachable HTTP hook surface error noise? (HTTP vs command shim)" → GO: Transport: command shim; async command hooks viable for non-decision events.
- [ ] Open question "Are statusline rate_limits account-wide or per-session, and present on this plan?" → GO: Per-session cost/context from statusline: GO; rate_limits ABSENT; before $0.00462892 (161b6d43-84c7-4d5b-a626-207a30ee04db) → after $0.0006506 (c71f394f-f0ac-4e81-88be-a3c84db53f45); reset=true; sessionIdChanged=true
- [ ] Open question "Should send-to-session paste only, or also press Enter?" → GO: send-to-session via 'send-keys -l' (no Enter; user confirms): GO; a single Enter submits; never embed newlines.
- [ ] Open question "Risk: browser attach resizes the native tmux client / localhost attack surface" → GO: ttyd flags: -i 127.0.0.1; -W -O -b <base> + 'tmux attach -f ignore-size': GO
- [ ] Open question "Can hooks + /share ship as a plugin; can a plugin provide the statusline?" → GO: Hooks packaging: plugin; statusline packaging: settings-merge (installer edits ~/.claude/settings.json additively, with backup)

## Fixtures written

- `fixtures/claude-code/2.1.326/SessionStart.json`
- `fixtures/claude-code/2.1.326/UserPromptSubmit.json`
- `fixtures/claude-code/2.1.326/Stop.json`
- `fixtures/claude-code/2.1.326/SessionEnd.json`
- `fixtures/claude-code/2.1.326/PreToolUse.json`
- `fixtures/claude-code/2.1.326/PostToolUse.json`
- `fixtures/claude-code/2.1.326/SubagentStop.json`
- `fixtures/claude-code/2.1.326/Notification.json`
- `fixtures/claude-code/2.1.326/PermissionRequest.json`
- `fixtures/claude-code/2.1.326/statusline.json`
- `fixtures/claude-code/2.1.326/http-headers.json`
- `fixtures/claude-code/2.1.326/permission-allow.stdout.json`

## Manual checks

- [x] **Browser check of ttyd against a Claude session** (`bun spike/run.ts f-manual`).
  - Headless Chrome was driven over CDP because the DevTools MCP profile was locked.
  - The Claude TUI rendered correctly: logo, colours, prompt box, statusline, and the tmux status bar.
  - A prompt typed in the browser was recorded as `UserPromptSubmit` (exact text) and answered, with `Stop` recorded.
- [x] **Reviewed `panes/b-wait-t3.txt` and `panes/b-timeout-t8.txt`.**
  - The real dialog was visible at those moments: `Do you want to proceed? ❯ 1. Yes / 2. … always allow / 3. … auto mode / 4. No`.
  - The automated flags are correct.
- [x] **`~/.claude/settings.json` is byte-identical before and after** (shasum `e483536…`).
- [x] **No leftovers:** no spike tmux server, no ttyd process, no `/tmp/sbspike`.
- [x] **Fixtures and report checked for PII:** no username or home path.

## Conclusions

Every item is GO. The run corrected several assumptions that informed the implementation.

1. **Capture events with command hooks, not HTTP hooks (c).**
   - **HTTP hooks are not silent when the dashboard is down.** The session shows `⎿ UserPromptSubmit hook failed … connect ECONNREFUSED`. The docs only promise that nothing is shown *to Claude*; the user still sees it. That breaks the goal of zero impact when the server is down.
   - **A Bun command shim is cheap.** It cost p50 9 ms and p95 14–18 ms, against the 50 ms target.
   - **`async: true` makes the shim free.** It doesn't block the tool: sync took 3068 ms vs async 2150 ms against a 3000 ms sleeper. Use it for every non-decision event.
   - **HTTP hooks block for as long as the endpoint takes:** about +2.5 s in one run, inconclusive at +1.95 s in another.
2. **Correlating a session to its tmux pane and process needs no registry (a).**
   - `TMUX_PANE` reaches every hook.
   - The hook's direct parent (`process.ppid`) is the `claude` process, so liveness can be checked with `kill -0 <ppid>`.
   - Sessions outside tmux, including headless `-p`, are still captured; they just have no pane.
3. **Payload facts for the hook parsers (a).**
   - SessionEnd uses `reason` (e.g. `prompt_input_exit`). Session-tracker's `session_end_reason` is stale.
   - `permission_mode` is missing on SessionStart.
   - `Stop.last_assistant_message` gives the "what's done" text.
   - Fixtures for 12 payload shapes are in `fixtures/claude-code/2.1.326/`.
4. **Web approvals work, and the UX is a race: first responder wins (b).**
   - Allow, deny and an externally written decision all apply. The external decision took effect 1.25–2.1 s later across runs, with polling every 200 ms.
   - The terminal dialog stays usable while the hook waits. A terminal answer ran the command 5 s in, while the hook kept waiting until 20 s.
   - On hook timeout, the dialog remains, which fails safe.
   - **Implications for web approvals:**
     - The hook can long-poll the dashboard for minutes at no UX cost.
     - The dashboard must close a pending prompt when the terminal answers it first. Detect that through PostToolUse or PermissionDenied for the same session and tool.
5. **Alerts must come from PermissionRequest, not Notification (b6).** `Notification(permission_prompt)` arrived about 6.0 s after PermissionRequest every time.
6. **Quota bars are not possible for this user (d).**
   - The account is on **API Usage Billing**, per the Claude banner. Claude Code only supplies `rate_limits` to Pro, Max and Ultra subscribers.
   - Per-session cost and context % are available.
   - **After `/clear` the session_id changes, but cost reset in only 1 of 3 runs.** Treat cost as a per-process cumulative counter that may reset: key it by claude PID or pane and detect drops. Never simply sum session_ids.
7. **send-to-session (e).**
   - `tmux send-keys -l` delivers text verbatim and never auto-submits.
   - An `@path` survives a single Enter.
   - Text sent while Claude is busy is queued.
   - Never embed newlines.
8. **Browser terminal (f).**
   - Run `ttyd -i 127.0.0.1 -W -O -b <base> tmux attach -t <s> -f ignore-size`.
   - **`ignore-size` is required.** Without it, the browser shrank the native 200×49 window to 120×39.
   - `-O` rejects cross-origin WebSockets.
   - Token authentication is needed in front of ttyd.
9. **Packaging (g).**
   - Hooks ship as a user-scope **plugin**. They coexist with the user's plugins: session-tracker still ran.
   - **A plugin cannot provide the statusline.** The installer must add `statusLine` to `~/.claude/settings.json` additively, with a backup and an uninstall path.

**Side effects to know about:**
- **Trust dialog.** It defaults to "No, exit", so the harness selects "Yes". Claude Code therefore recorded `spike/sandbox/*` as trusted in `~/.claude.json`, as it would for any folder the user trusts.
- **Existing hook overhead.** About 1.5–2 s between PreToolUse and PostToolUse on a trivial Glob, most likely the user's existing hook stack. The spike's shim adds about 10–20 ms.
