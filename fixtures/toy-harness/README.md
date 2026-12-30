# Toy harness
A deterministic fake coding agent for onboarding and end-to-end tests. Run with `bun fixtures/toy-harness/toy.ts`.
Use `-p "prompt"` for one turn, `--resume <id>` to resume, and `/exit` to leave the REPL.
A prompt containing `run \`command\`` executes it; `reply word` selects the reply, otherwise it replies `ok`.
State lives in `$TOY_HOME` (default `~/.toy`).
`hooks.json` maps native event names to argv arrays, e.g. `{"session.begin":["bun","hook.ts"]}`.
Each hook receives one JSON payload on stdin; hooks run without a shell and have a five-second timeout.

| Event | Payload fields |
| --- | --- |
| `session.begin` | `sessionId`, `workdir`, `resumed` |
| `turn.start` | `sessionId`, `turnId`, `text` |
| `action.before` / `action.after` | `sessionId`, `turnId`, `callId`, `action`, `command`; after also has `output`, `exitCode` |
| `turn.end` | `sessionId`, `turnId`, `reply` |
| `session.finish` | `sessionId` |
