# Codex 0.180.0 fixtures

Synthetic hook payloads based on `codex-rs/hooks/src/schema.rs` at rust-v0.180.0. They contain no user data. `PermissionRequest` intentionally has no `tool_use_id`; `PreToolUse` and `PostToolUse` share one. Timestamps and spool envelopes are supplied by the test.

`token-count.jsonl` is a synthetic rollout event in the `event_msg` / `token_count` shape, with cumulative totals and separate rate-limit windows. Values are chosen for readable assertions.
