# Security review (2026-12-04, open-source release)

## Scope and method

The review covered everything that runs: `src/server`, `src/cli`, `src/core`, the plugin hooks and `web/`. Four independent reviewer agents (security; server correctness; dashboard correctness; code quality and open-source readiness) each received only the code and threat model.

Findings were checked against the code, many by probe: a hostile repository's `bunfig.toml` and `.env` through a `bun link` symlink; real tmux on a private socket; every API route with a wrong Host, hostile Origin, and missing or wrong bearer; and headless Chrome for the dashboard. Fixes went in over four rounds; after each, the same four reviewers re-checked their findings and the changed code. All four approved the final round.

## Threat model

1. A malicious web page.
2. Other servers on 127.0.0.1.
3. Hostile session data: prompts, tool input and output, transcripts, file names, cloned repositories with `bunfig.toml` or `.env`, uploaded files and skill files.
4. Anyone in Slack or Telegram other than the paired user, and forged or replayed presses.
5. Anything that approves a prompt or types into a session without the user.
6. Supply chain: postinstall, dependencies and CI.

Out of scope: same-user processes, including a prompt-injected Claude with Bash, and physical access.

## Result

**No open Critical, High or Medium findings.**

## Findings and resolutions

Test paths below are relative to `test/unit/`. A dash means no specific automated test is cited.

| # | Severity | Finding | Resolution | Tests |
|---|---|---|---|---|
| 1 | High | The CLI and server ran as plain `bun`, so a cloned repository's `bunfig.toml` preload ran code and its `.env` could redirect `SWITCHBOARD_HOME`, `SWITCHBOARD_CLAUDE_BIN` and the Slack and Telegram API bases. | The shebangs and daemon spawn use `--no-env-file --config=/dev/null`; the daemon runs from the data folder. Probed with a hostile repository through a `bun link` symlink. | `daemon-startup.test.ts`: “CLI and daemon disable Bun project configuration”; `runtime-safety.test.ts`: “CLI shebang ignores project preload and env through direct and linked paths” |
| 2 | High | The message box (`/input`) and mode switch (`/mode`) typed into the pane with no check on approval state, copy mode or an open dialog. Enter or Shift+Tab could answer a permission dialog. | A shared guard returns 409 before typing when approval is needed, the pane is in copy mode, or a dialog appears in the last 20 screen lines. Mode changes have a per-session lock; the dashboard disables both controls. | `http-terminal.test.ts`, “typing safety”: “blocks %s for input and mode”; “a second concurrent mode change is refused” |
| 3 | High | A subagent tool event cleared `needs_approval`, hiding the prompt and releasing the waiting hook. | A completion clears a pending request only when it matches by `tool_use_id`, or otherwise tool name plus agent. Unrelated subagent events never change the status; a subagent's own permission request sets Needs approval, and only its matching completion clears it. | `runtime-safety.test.ts`: “unrelated tool events cannot settle an approval”; “subagent completion matches by id or name and agent; background stays background”; `approvals-server.test.ts`: “subagent tool completion does not settle an ingested web approval” |
| 4 | Medium | Approve was offered for shortened input. The hook cuts strings at 2,000 characters; AFK messages cut input at 1,200 while claiming the dashboard showed all of it. | Hook-shortened requests are terminal-only (409, no buttons). AFK tool messages over the limit have no approval buttons; questions are exempt. Chat plan approval is offered only when the complete plan is shown, and Always buttons require the full permission rules to be visible. | `sb-hook.test.ts`: “strings over 2000 chars are truncated with a marker”; `approvals-server.test.ts`: “shortened nested input is terminal-only”; `integrations-message.test.ts`: “a request too large to show has no buttons and points to the terminal” |
| 5 | Medium | A corrupt `config.json` was overwritten with a fresh token, losing settings and signing out dashboards. Runtime reads of corrupt configuration could also throw and stall updates. | The broken file is kept and backed up when recovery must write. The running server keeps the last good settings. `sb logout` still revokes every sign-in when the config is corrupt; settings writes return 409 instead of overwriting it. | `runtime-safety.test.ts`: “invalid config is retained on reload and backed up on recovery”; `server-runtime.test.ts`: “corrupt runtime config keeps cached settings and other server work running”; “corrupt config settings update returns a safe JSON conflict”; `auth.test.ts`: “logout revokes sign-ins and tickets even when config is corrupt” |
| 6 | Low | Grep highlighting ran agent-supplied regexes during render, risking ReDoS. | Repeated groups, three or more quantifiers, two or more unbounded quantifiers, and alternation with a quantifier are not highlighted. For counting, escaped characters and character classes are ignored; bounded repeats with an upper limit of 50 or more count as unbounded. Lines over 500 characters are not highlighted. | `tool-view.test.ts`: “complex quantified patterns do not highlight or block on long lines”; “wide bounded quantifiers do not highlight or block on 500-character lines” |
| 7 | Low | Invisible and direction characters were missed, including U+061C, U+2060–2064, U+00AD, tags and Hangul fillers. | Show `\p{Cf}` characters, tags and fillers. | `web-view.test.ts`: “reveals format characters and Hangul fillers” |
| 8 | Low | The skills scan was uncapped. | Scan at most 200 folders. | `skills.test.ts`: “skill folders are read in deterministic order with a cap” |
| 9 | Low | Event and decision-file retention ran only at startup; the log never rotated while the server ran. | Hourly housekeeping and copy-truncate log rotation. | `housekeeping.test.ts`: “each run prunes expired events and stale decision files”; `runtime-safety.test.ts`: “rotation preserves a live append descriptor” |
| 10 | Low | The README understated what is stored and said AFK messages cannot link. | Corrected: spool strings of at most 2,000 characters are kept 7 days, and a database excerpt of at most 4,000 characters is kept 30 days. Slack and Telegram may make plain URLs tappable. | `ingest.test.ts`: “tool output is kept as a capped text excerpt (tool_output), never the whole response; the database files are owner-only”; `housekeeping.test.ts`: “each run prunes expired events and stale decision files” |
| 11 | Low | Uncaught server errors returned Bun's development HTML error page, exposing source paths. | `Bun.serve` runs with development off and a JSON error handler. | `auth.test.ts`: “uncaught route errors return safe JSON with security headers” |
| 12 | Low | Local working files were not ignored and CI actions were not pinned. | Added `.gitignore` entries and pinned actions to SHAs with a read-only token. | — |
| 13 | High | Permission updates could persist rules or switch to an unsafe mode. | Switchboard only adds session-scoped allow rules or sets mode to `default` / `acceptEdits`; both server and hook enforce these limits. Full rules are shown before an Always button; typed notes and question answers require reply opt-in. | `approvals-server.test.ts`: “persists validated capabilities and suggestions and restricts permissions to the session”; `sb-approve.test.ts`: “decisions validate optional fields and retain legacy behavior with unrelated fields” |

**Withdrawn:** “tmux drops the backslash in `\;`” was an artefact of the reviewer's probe. The paste buffer now loads from stdin anyway.

## Accepted (with reasons)

| Finding | Why it stays |
|---|---|
| The few milliseconds between the screen check and keystrokes | A dialog appearing in that window could still receive keys. |
| A stale Needs approval after a terminal rejection Switchboard missed | This fails closed; use the terminal. |
| A subagent permission request without `agent_id` | The card stays on Needs approval until the next main-thread event. This fails closed; nothing is approved or released wrongly. |
| Resume uses the session's last cwd | Claude Code's folder-trust prompt guards a new folder. |
| Synchronous `ps`, `git` and `tmux` calls on the event loop | Each has a timeout. |
| Hooks run `bun` from PATH | README Troubleshooting covers Claude started from the Dock or an IDE. |
| Same-user processes, including a prompt-injected Claude with Bash, can read `~/.switchboard` or call the API | Same-user processes are outside the threat model. |

## Residual risk

- Claude Code behaviour has been checked only on 2.1.326: dialog wording for the screen check, late hook decisions, and the `agent_id` and `tool_use_id` payload fields.
- Slack and Telegram clients may linkify URLs in session text.
- Private vulnerability reporting must be enabled on the GitHub repository.
