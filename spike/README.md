# Integration spike

Throwaway, re-runnable harness that checks the undocumented Claude Code behaviours the dashboard depends on (items a–g).

## Run

```bash
bun install
bun test spike/test               # unit tests (no claude sessions)
bun spike/run.ts all              # ~15–20 min, ~15 short Haiku sessions
bun spike/run.ts a,c              # selected items only
bun spike/run.ts f-manual         # keeps a claude session + ttyd up for a browser check
bun spike/report.ts               # docs/spike-report.md + fixtures/claude-code/<version>/
```

Optional env: `SBSPIKE_MODEL` (default `haiku`), `SBSPIKE_MANUAL_SECONDS` (default 300).

## Safety

- Never edits `~/.claude/settings.json` or installed plugins: spike hooks load via `--settings <runDir>/settings.*.json` or `--plugin-dir spike/plugin`, which merge with the user's own hooks.
- Runs on a dedicated tmux socket (`tmux -L sbspike`). `bun run spike:clean` kills it and removes `/tmp/sbspike`.
- Spike sessions run without nested-session vars (`CLAUDECODE`, …).
- ttyd binds to loopback only and is killed at the end of scenario f.
- Hook scripts record only an allowlist of env vars. Fixtures are sanitized (home dir, encoded home dir, account name).

## Layout

| Path | Role |
|---|---|
| `plugin/scripts/*.ts` | Hook and statusline scripts (fail-open, no stdout except decisions/statusline) |
| `plugin/` | Same scripts packaged as a plugin (scenario g) |
| `gen-settings.ts` | `--settings` variants (cmd, http, http-slow, http-dead, perm-timeout, sync/async-sleep) |
| `http-sink.ts` | Loopback recorder for http hooks |
| `harness.ts` | tmux/claude orchestration, waits, results, sanitising |
| `scenarios/*.ts` | One file per scenario |
| `out/run-*/` | Results, event logs, pane captures (gitignored) |
| `sandbox/<id>/` | Per-scenario working dirs (gitignored) |
