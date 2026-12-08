# integrations: design

## Goal and non-goals

- **Goal:** answer Claude Code's permission requests and questions from a phone while away, without making Switchboard reachable from the network.
- **Also:** tell you when a session is otherwise blocked on you (its turn ended, it failed), without flooding the chat.
- **Not here:** WhatsApp (its Cloud API delivers replies only to a public HTTPS webhook, which would need a tunnel: the local-only network exposure policy rules that out); Jira (no interactive messages); typed "Other" answers; reaching the dashboard or terminal remotely.

## Flow

```
sb-approve hook ──spool "waiting"──▶ ingest ──▶ approvals table
                                                  │ relay.sync() (after ingest, every 5 s)
                                                  ▼
                       AFK on? ──▶ Channel.post(renderRequest) ──▶ Slack DM / Telegram chat
                                                  │
 Telegram getUpdates / Slack Socket Mode ──▶ manager (paired person only) ──▶ relay.handlePress
                                                  │ decideApproval(…, via = "slack" | "telegram")
                                                  ▼
                       approvals/<id>.json ──▶ hook prints allow / deny (+ answers)
 settled anywhere (dashboard, terminal, expiry, session end) ──▶ relay.sync() edits the message
```

## Decisions

| Decision | Why |
|---|---|
| Commands are pull-only, check the paired identity, and always answer in the private chat or DM | Session information is sent only when the paired person requests it, even when a Slack command is issued elsewhere |
| Replies require an explicit dashboard opt-in and AFK mode to be on | Typing into a session is a separate capability from reading its screen or receiving notifications |
| Only the paired person can reply; messages beginning with `!`, `/` or `#` are refused | Identity and prefix checks prevent accidental commands and ambiguous chat messages from reaching a session |
| Replies use the dashboard’s existing session typing path and reject stale message references | The same session checks apply and an old notification must not direct text to an unintended session |
| The reply message registry is kept in memory and lost on restart | Old messages cannot retain a potentially stale route into a session after restart |
| Foreign Slack slash commands are left unacknowledged | Another connection using the shared app can receive them |
| Presses go through `decideApproval`, the dashboard's own path | The hook needs nothing new (no reinstall), and every check (still waiting, not too large, before the deadline, answers well formed) applies unchanged |
| Outbound only: Telegram long polling, Slack Socket Mode | Nothing on the internet connects to this computer; the server still binds 127.0.0.1 |
| AFK mode requires (and turns on) web approvals; web approvals off turns it off | The hook waits for a decision only when web approvals are on |
| Disconnecting the app AFK mode uses turns AFK mode off | Moving requests to another app unasked would be a surprise |
| Telegram pairs through a deep link (`/start <128-bit code>`, 10 minutes, private chat only) | The bot's username is public; the code proves the presser is the person at the dashboard |
| Slack: presses count only from the member who connected | Socket Mode delivers every interaction for the app |
| Slack: only Switchboard's own button presses (`sb:` data) are acknowledged; other envelopes are left alone | Slack spreads an app's traffic across all its Socket Mode connections; acknowledging another program's events would swallow them |
| Slack: a shared app is detected (hello's `num_connections`, and a one-second probe at Test tokens / Connect) and warned about | Each press goes to one connection at random, so a shared app loses most presses (found live: 4 other connections, presses needed ~3 tries) |
| Slack: a press that changed nothing gets an ephemeral reply via `response_url`; a settled one is shown by the edited message only | A press must always visibly do something, without echoing what the message already says |
| Server-computed formatting marks (Telegram entities without `parse_mode`, Slack `plain_text`) | Message content can't supply its own formatting, links or mentions |
| Tool-aware previews show every input field | Commands and diffs are readable without hiding what Claude will run |
| Ended, Idle and summary messages are silent on Telegram | Informational updates do not demand immediate attention |
| Message state (which message, question progress) is kept in memory | Requests live 10 minutes at most; after a restart, a press on an old message still works (the button carries the request id), and unsent ones are sent again |
| Failed sends retry every 30 s until the request stops waiting | Bounded by the hook's own deadline; logged once |
| An empty poll answered in under 1 s waits out the rest | A server that doesn't hold polls open would otherwise be hammered |
| Status messages only for statuses that block a session on you by default (Needs approval, Your turn, Error); Ended and Idle opt-in; Working and Compacting never | Each phone message costs attention; only these change what you do |
| One `afkNotifyOn` list governs requests too, and is separate from the macOS/browser alert statuses | One control for "what reaches me while away"; at the desk and away are different situations |
| A Needs approval waits 3 s for the hook's request before sending "waiting in the terminal" | The request message is the notification; a status message too would say it twice |
| At most one status message per session per 30 s; a state that passed meanwhile is dropped; a newer message closes out the older | A session flips working ↔ your turn often; the chat must stay readable and truthful |
| Fresh transitions only (within a minute) | A restart's backfill must not replay old states |
| A summary when AFK mode is turned on, none on a server restart | You learn what already waits as you leave, without a message per restart |

## Invariants

- Tokens never leave the server: `status()` has no credentials, errors scrub the Telegram token (it is in the URL), and `integrations.json` is 0600.
- `Press.done` is called exactly once per press, even when handling fails.
- `sync()` calls never overlap, so a request is never sent twice.
- Every status message is closed out (edited, buttons gone) once its session leaves that status, even after AFK mode is turned off.
