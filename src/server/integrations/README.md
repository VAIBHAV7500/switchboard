# integrations

Slack and Telegram for **AFK mode**: while it is on, each waiting permission request and each of Claude's questions is sent to the chosen app with buttons, and a press answers it exactly as the dashboard's buttons do. User-facing docs: the root `README.md` ("AFK mode: answer from Slack or Telegram"). Why it is built this way: [`DESIGN.md`](DESIGN.md).

## Files

| File | What it does |
|---|---|
| `channel.ts` | The contract every app implements (`Channel`: post, edit, optional text prompt; `Press`: a button press from the paired person), message formatting marks and helpers |
| `reply.ts` | Routes opted-in replies to the originating session while AFK mode is on and keeps a bounded, in-memory message registry |
| `commands.ts` | On-demand session list, details, terminal screen and opt-in reply commands for the paired person |
| `message.ts` | What is sent, independent of the app: a request or question as plain text plus button rows, the button data codec (`sb:<id>:<action>`, ≤64 bytes), and the one-question-at-a-time state machine (`step`) |
| `preview.ts` | Tool-aware previews and generic input fields |
| `wire.ts` | Routes paired text and presses to commands, sessions or approvals |
| `../session-input.ts` | Shared session target resolution, guarded typing and screen capture |
| `../../core/approval.ts`, `plan.ts`, `chat-commands.ts` | Shared approval limits, plan presentation and command definitions |
| `telegram.ts` | Bot API client, long polling (`getUpdates`), update parsing, and the Telegram `Channel` |
| `slack.ts` | Web API client, Socket Mode connection (acknowledges only owned interactions, reconnects), Block Kit rendering, the Slack `Channel`, and the app manifest |
| `credentials.ts` | `integrations.json` (mode 0600): read, validate, write |
| `manager.ts` | Checking credentials without saving them (`check`, the same checks Connect runs), connecting (Telegram pairing link), receivers' lifecycle, test messages, disconnecting, and each app's status without its tokens |
| `afk.ts` | The relay: sends pending requests while AFK mode is on (and Needs approval is chosen), turns presses into `decideApproval` calls, and edits each message once its request is settled anywhere |
| `notify.ts` | Status messages: a session entering a chosen status (`afkNotifyOn`: Your turn, Error, Ended, Idle, or a Needs approval with no request to relay) gets one message, edited when the session moves on; one summary when AFK mode is turned on |

## Wiring

`src/server/main.ts` creates the manager, the relay and the status notifier, feeds every session update to the notifier (where the macOS notifier is fed), wires commands and replies to the guarded session-input path, calls `sync()` on both after every relevant ingest and on the 5-second sweep, exposes the manager through `/api/integrations` (`src/server/http.ts`), and broadcasts the settings (`{type: "settings"}`, with `afkChannels`) whenever AFK mode or the connected apps change, so the board's header toggle (`web/components/AfkToggle.tsx`) stays in step. AFK mode itself is a preference in `config.json` (`afk`, `afkChannel`; rules in `src/core/config.ts`), switched from Settings → Integrations or `sb afk`.

## Tests

`test/unit/integrations-*.test.ts(x)` and `test/unit/afk-settings.test.ts`; end to end, against a local fake of both APIs and the real approval hook: `bun run e2e:afk`.
