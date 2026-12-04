# Contributing

Use macOS, Bun 1.4 or later and tmux 3.3 or later. The end-to-end scripts need Claude Code 2.1.326 or later.

Run `bun install`, then `bun run typecheck` and `bun test`. Run `bun run test:integration` for tests that use the real Claude plugin CLI and tmux. See the Development section of the README for the end-to-end scripts. `e2e`, `e2e:phase2`, `e2e:phase3`, `e2e:phase4`, `e2e:phase5`, `e2e:phase8`, `e2e:questions`, `e2e:composer`, `chaos` and `spike/run.ts all` launch real Claude sessions and cost money.

The dashboard wordmark is “SwitchBoard” on purpose. Prose, the CLI, the package and the Slack manifest use “Switchboard” (`sb`). Do not change either spelling.

There is no formatter config. Follow the existing prettier-like style, with lines around 200 columns, and don't reformat lines you didn't change. Add tests for behaviour changes.

Never commit personal data: spool files, `switchboard.db`, transcripts or anything from `~/.switchboard`.

Before opening a PR:

- Describe the change and why it is needed.
- Run the relevant checks and report the results.
- Check the diff for personal data and unrelated changes.
