# <img src="web/favicon.svg" alt="" width="32" height="32" align="absmiddle"> Switchboard (`sb`)

One place to see every coding-agent session on this machine (Claude Code, Codex, OpenCode and Antigravity): what each is doing, which one needs you, and when one has ended. You can answer its permission prompts, open its terminal in the browser, and see what it costs. It works for sessions in tmux and in plain terminals. It is local-only, and it does nothing to your sessions when it isn't running.

![The Switchboard Kanban board in dark mode: five columns (Working, Needs approval, Your turn, Idle, Done) and one swimlane per repository. Each session card shows its status and wait time, task, branch, subagents, cost and context ring; cards that need you have an amber border.](docs/images/kanban-board.png)

<sub>Illustration of the board; the sessions are made up.</sub>

### Watch the launch video (1:37)
[![SwitchBoard launch video: Stop checking tabs. Start shipping.](docs/media/switchboard-launch-poster.jpg)](docs/media/switchboard-launch.mp4)

## Requirements
- macOS (built and tested on macOS only; off macOS, `sb open --print` prints the sign-in URL)
- [Bun](https://bun.sh) ≥ 1.4
- tmux ≥ 3.3 (for the browser terminal, `sb new`; `sb install` offers to install it with Homebrew)
- One or more supported agents; Claude is the default.

| Agent | Verified version | Integration |
|---|---|---|
| Claude Code | ≥ 2.1.326 (verified 2.1.326) | Plugin and statusline |
| Codex CLI | 0.180.x | Config hooks; trust them with `/hooks` |
| OpenCode | 2.5–2.6 | Server and TUI plugins |
| Antigravity (`agy`) | 1.6.x | User-level hooks |

## Install
```bash
bun install
bun link        # links `sb` into Bun's bin folder (~/.bun/bin)
sb install      # installs integrations for detected agents and checks tmux
sb start        # starts the local server in the background (http://127.0.0.1:7430)
sb open         # opens the dashboard in your browser, signed in
```
By default, install always attempts Claude and also installs integrations for detected Codex, OpenCode and Antigravity binaries. Claude installs its plugin and statusline and snapshots `~/.claude/settings.json`; Codex adds hooks to `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) and saves a snapshot under `~/.switchboard/backups`; OpenCode installs server and TUI loaders under its config directory’s `plugins/switchboard`, which re-export `harness-plugins/opencode/`. Restart an existing OpenCode service and TUI after installation or update so they load the plugin.

Antigravity requires `agy` 1.6.x and Bun. Switchboard installs hooks in `~/.gemini/config/hooks.json`, preserving other named hooks and restoring the original when safe. Launches use `--no-server`; shared-server sessions are unsupported. Antigravity supports input and resume, but has no permission hook, web approvals, transcript integration, or SessionEnd event (PID liveness detects exit).

Install a single integration with `sb install --harness claude`, `--harness codex`, `--harness opencode`, or `--harness antigravity`. After installing Codex hooks, open Codex and run `/hooks` to trust the Switchboard hooks. Switchboard never writes Codex trust state. Run `sb doctor` to inspect each integration.

If your shell then says `sb: command not found`, Bun's bin folder isn't on your PATH (Homebrew's Bun doesn't add it; the bun.sh installer does). `bun install` prints the fix for your shell when it's missing. For zsh:
```bash
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```
Run `sb update` to update the clone, refresh Claude's plugin cache, and restart the server if it was running. Run `sb update --check` to check without updating. Reload the dashboard tab after an update. If you update manually, run `sb install` and restart the server; `sb doctor` identifies stale files.

A foreground server must be stopped and restarted manually; the dashboard blocks its one-click update until it is stopped.

### Update checks
Automatic checks are on by default: the server sends one git fetch to your clone's own remote every 6 h, nothing else. Turn them off in Settings or set `updateCheck` to `false` in `~/.switchboard/config.json`; you can still check manually.

## Daily use
| Command | What it does |
|---|---|
| `sb open` | Opens the dashboard, signed in |
| `sb new [name] [dir] [--detach] [--harness <id>] [-- agent args]` | Starts the default coding agent in tmux (session `sb-<name>`, a random name if omitted) and attaches; `--harness` overrides the default, and arguments after `--` go to the selected agent |
| `sb status [--all]` | The same sessions in the terminal, most urgent first |
| `sb approvals on\|off\|status` | Lets the dashboard answer permission prompts too (off by default) |
| `sb afk on [slack\|telegram]\|off\|status` | AFK mode: permission prompts and Claude's questions also go to Slack or Telegram, answerable there (connect one in Settings → Integrations first) |
| `sb stats [--days N]` | How long sessions waited for you |
| `sb report [--baseline A..B] [--compare C..D]` | The success metrics, one window against another |
| `sb logout` | Signs out every dashboard and replaces the access token |
| `sb harness add\|list\|show\|remove\|guide\|verify` | Manages custom harnesses |
| `sb emit --harness <id> [--check]` | Sends or checks a harness event |
| `sb doctor` | Checks plugin, statusline, spool, server and coverage |
| `sb update [--check]` | Updates the clone, or checks for updates without applying them |
| `sb stop`, `sb uninstall` | Stops the server; removes Switchboard |

Commands write errors to stderr and exit non-zero.

## Supported coding agents

Sessions share the board and activity. Select an agent when creating a session in the dashboard; existing sessions carry their agent identity. Availability depends on a live terminal binding and the request type.

| Capability | Claude Code | Codex | OpenCode | Antigravity |
|---|---|---|---|---|
| Status and activity | Yes | Hooks | Plugin events | Hooks |
| Launch and resume | Yes | Yes | Yes | Yes |
| Browser terminal | tmux | tmux; shared-daemon sessions have no terminal | tmux with current TUI binding | tmux; no shared-server binding |
| Dashboard approvals | Supported requests | Supported requests, AFK mode required | Supported requests | No |
| Rename | Yes | No | No | No |
| Live model | Yes | Yes | No | No |
| Live effort | Yes | Yes | No | No |
| Permission mode | Yes | No | No | No |
| Dollar cost | Yes | No | When reported | No |
| Tokens and context | Yes | Yes | When reported | No |
| Quota windows | Yes | 5 h and weekly | No | No |
| Transcript artifacts and replies | Yes | No | No | No |
| Slash-command menu | Yes | No | No | No |

- Claude Code uses its plugin hooks and statusline.
- Codex uses hooks; the approval hook runs before its terminal prompt, so web approvals require AFK mode.
- OpenCode uses a server plugin for events and a TUI plugin for terminal bindings.
- The board shows a badge for non-Claude sessions; use the agent filter to narrow the board.
- Daily dollar totals cover only agents that report cost.

### Custom harnesses

A custom harness connects through protocol v1 without changing Switchboard code. `sb install` copies the `switchboard-onboard` skill into the agent homes it finds. Ask your agent to use the skill to onboard the harness, or follow the [harness protocol](docs/harness-protocol.md). Run `sb install` again after adding an agent home.

Use `sb harness add`, `list`, `show`, `remove`, `guide`, and `verify` to manage and check a harness. Its hooks send events with `sb emit`. See [what v1 does not do](docs/harness-protocol.md#what-v1-does-not-do-for-custom-harnesses). To undo an integration, run `sb harness remove <id>`; it prints the harness-side glue to delete.

## Features

### Dashboard and alerts
- **A Kanban board:**
  - Five columns: **Working · Needs approval · Your turn · Idle · Done** (sessions that ended in the board's window: the last 24 h by default, or 3 or 7 days; an error counts as your turn).
  - A **Last 24 hours / 3 days / 7 days** select above the filters picks the window and shows its session count and estimated cost.
  - Sessions **Running in background** stay in Working: Claude finished its turn, but background jobs or subagents it started still run, and it will carry on by itself. The card lists each job with how long it has run; sessions move to Your turn when the work finishes.
  - One swimlane per git repository, with its worktrees and branches together. Folders outside git get a lane each.
  - Lanes collapse, and your browser remembers which. Lanes with work or a wait for you come first, then idle lanes, then finished lanes, by name within each. Lanes whose sessions have all ended fold into a collapsed **Finished** section at the bottom and return when a session starts there. Finished lanes show normally while filtering or when no lane is open. The pin beside a lane’s name keeps it open and first, even after its sessions end; your browser remembers pins.
  - When a session changes stage, its card slides to the new column. It doesn't animate if your system asks for reduced motion.
- **Each card is one session:**
  - its status and how long it has waited, its name or latest prompt, its branch (and worktree folder), and what it's doing or waiting on;
  - its **subagents as tasks**, with the running ones named;
  - its todo progress, cost, context used (a ring that turns amber at 80%; hover it, or Tab to the card, to see the %), tmux pane, and permission mode. A session running with `bypassPermissions` is flagged.
  - **Done** is history, so each ended session there is one line: its name and when it ended. Its panel says how it ended (exited, cleared with /clear, process exited…).
  - A live card's tick, or **Close session** in its details, moves it to Done and ends it: Switchboard kills the `sb-*` tmux session it started the session in (with any browser terminals on it), which stops Claude. A Claude you started in your own tmux session keeps running; only its card moves.
- **A session's details:** click a card (or Tab to it and press Enter) to open it in a **modal** over the board. **Open page** takes it to its own **page** (`#/sessions/<id>`), which you can bookmark, reload or open in a new tab, even after the session has left the board.
  - Always in view: its status, what it was asked, where it runs, the one action that fits (**Open terminal** or **Resume in tmux**) and, while one waits, the permission request.
  - The ✎ beside a running tmux session’s name renames it: Switchboard types `/rename <name>` into the session, so Claude Code saves the name (and shows it in `claude --resume` too). The header and card show it once Claude saves it. Rename waits while a prompt is showing and will not type over unsent text in the session’s prompt. For ended sessions or sessions outside tmux, use `/rename` in their terminal.
  - Five sections: **Activity** (what it's doing, tasks, subagents, and one slab per turn: what you asked, Claude's reply, and when opened, every tool call with its input and output in its tool's own form (a command under Claude's description of it, then what it printed; a file read as numbered lines; Grep's matches highlighted and Glob's files listed under the folder they share; a fetched page's answer; search results as links; a subagent's prompt and report; questions with the answer picked; MCP and other tools as fields rather than JSON; a file edit as a diff of the lines it changed, numbered in the file), Claude's text between the calls, each subagent's calls inside the Agent call that started it, and why a blocked call didn't run; every code block, command, output and file excerpt has **Copy**, and a `mermaid` block is drawn as its diagram, with **Show code** to read its source and **Full screen** to see it large (fit to the screen, zoom up to 6×, Esc to leave); mermaid loads only when a diagram is shown), **Terminal**, **Usage** (cost, context used, tokens), **Artifacts** (PRs, Slack, Jira and other links, plans and documents found in the session, each copyable) and **Details** (folders, tmux, process, IDs to copy).
  - The modal shows them as tabs. 1280px wide or more (modal or page), Activity, Terminal, Artifacts and Details are tabs and a sidebar beside them keeps Artifacts and Usage one glance away; click the sidebar's **Artifacts** heading to open the full list in its tab. The terminal fills the space it's given.
  - Activity reads turns from Claude Code’s transcript, including slash commands and their output, recaps and background-task notices. Pasted text appears as `[Pasted text +N lines]` and can be opened. **Show older** loads 20 more turns. Turns appear oldest to newest like Claude Code’s terminal, with the newest turn open. The Now line and message box stay at the bottom while you scroll; **Read more** beside Now takes you to Claude's full reply in the turn. Activity follows new work while you're at the bottom; use **Jump to latest** to return.
  - Esc closes the modal (Ctrl+] first, from inside the terminal). The page's **Board** link, or Back, returns to the board. The modal grows in; with reduced motion it only fades.
  - **Message the agent** (in Activity's sticky footer, while the session runs in tmux): Enter sends, Shift+Enter starts a new line. Sending returns Activity to the latest turn. When Claude Code suggests your next message (grey text in the terminal), **Suggested** appears above the box; click it to fill the box for editing or sending.
    - **Files:** paste, drop or **Attach** them (up to 10 per message, 20 MB each). An image reaches Claude as its own `[Image #N]`, the way Ctrl+V in Claude's terminal does; any other file as an `@` mention, which Claude reads with the message. They're saved under `~/.switchboard/uploads` (readable only by you) and removed after a week.
    - **/** at the start lists the session's skills and commands, as Claude Code's own menu does: those Claude lists in the session's transcript (yours, the project's, plugins' and Claude's bundled ones), skills only you can run (`disable-model-invocation`), and the built-ins that work from a typed line (`/clear`, `/compact`, `/context`, `/model`, `/effort`, `/add-dir`, `/rename`, `/fast`). ↑ ↓ choose, Tab or Enter completes the name so arguments can follow, Enter on a full name sends it, Esc closes the menu.
- **Alerts:**
  - Turn on **Alerts** in the header. While the tab is in the background, the browser notifies you when a session needs approval, needs your next message, or errors. The tab title also shows a count, e.g. `(2) SwitchBoard`.
  - **Sounds** (on by default): the dashboard plays a sound when a session needs approval (Chime), errors (Alert) or finishes its turn (Ping), so you hear it from another tab or app. In Settings → Notifications → **Sounds** you can switch them off, give each status its own sound (Idle and Ended can have one too) and press Play to hear one. Browsers stay silent until you've clicked or typed in a dashboard tab once. With several dashboard tabs open, only one plays. Saved in this browser.
  - When no dashboard is open, the server sends native macOS notifications instead.
  - To change this, set `"notifyOn"` or `"macNotifications": false` in `~/.switchboard/config.json`, or set `SWITCHBOARD_NOTIFY=off`.
- New sessions are picked up automatically. Sessions that were already running appear on their next event. The **+** beside a project starts a new session in its folder.
- **Theme:** dark by default, whatever your system uses. The moon button in the header switches to light (and back), and your browser remembers the choice.

### Session groups: one lane for work across repositories
When one piece of work changes several repositories (an API, its SDK, its docs), put them in a **group**: the board shows it as one lane, above the repository lanes, with its sessions, what needs you and its cost together.
- **New group** (beside Collapse all) asks for a name, the **repositories** it claims and, optionally, sessions from other repositories to include.
  - Every session in a claimed repository is in the group, **including sessions started later**: nothing to assign each time. Worktrees count as their repository.
  - A repository belongs to one group at a time; claiming it for another moves it (the dialog says so).
- **One session at a time:** the **Group** picker in a session's header moves it into a group, or to **No group** (its repository's lane). Its repository's other sessions stay where they are, and a `/clear` keeps the choice. **New group…** there starts a group with that session in it.
- **The lane:** its name, **+** (one repository: starts a session there; several: pick one), **✎** to rename, change repositories or delete it, then the repositories it claims. Its cards name their repository. An empty group stays as a header so you can start a session in it; it is hidden while a filter is active.
- Each session is in one lane only, so the stage and "need you" counts don't change. **Delete group** puts its sessions back in their repository lanes; nothing else is touched.
- Groups are kept by the server (`~/.switchboard`), so they survive restarts and every browser sees them. No hook changes: nothing to reinstall.

### Answering permission prompts from the dashboard
Off by default. Turn it on with `sb approvals on` (off again with `sb approvals off`). It takes effect for the next prompt; no restart needed.
- **What you get:** the session's modal or page shows the tool, its input, and **Approve** / **Deny** when it can be answered here, whichever section is open.
  - Approve lets that one call run.
  - Deny tells Claude "Denied from Switchboard by the user." and it stops.
  - Works for sessions in tmux and in plain terminals.
- **The terminal dialog still works the whole time.** Whichever answer comes first wins. Answering in the terminal removes the buttons within a few seconds, and a late click is refused.
- **Claude's questions** (`AskUserQuestion`) show as a form under **Claude is asking**: one group per question, its options (checkboxes when you can pick several), and **Other** to type your own answer. **Send answers** is enabled once every question has an answer; **Decline** tells Claude you didn't answer. Claude gets the answers exactly as if you had picked them in the terminal.
- **Plan reviews** (`ExitPlanMode`) can be reviewed on the dashboard with an updated hook. Run `sb install`, then restart existing sessions to use it. Requests too large to show in full must be answered in the terminal.
- **Safe when Switchboard isn't there:**
  - If the server is down when the prompt appears, nothing waits: the terminal dialog is the only way, exactly as without Switchboard.
  - If the server stops mid-wait, the hook lets go within about 15 s, and the dialog is still there.
  - After 10 minutes the dashboard stops offering the buttons.
- **Long values** (over 2,000 characters, e.g. a big file write) are shortened by the hook and marked in the panel. Answer these requests in the terminal, including when using AFK mode.

### AFK mode: answer from Slack or Telegram
Away from your desk, AFK mode messages you on Slack or Telegram whenever a session needs you: permission requests and Claude's questions come with buttons to answer them there, and a session that finishes its turn or fails tells you so. Off by default; set it up in **Settings → Integrations**.
- **Connect an app** (once):
  - **Telegram:** create a bot with `@BotFather` (`/newbot`), paste its token and press **Connect**, then open the link Switchboard shows and press **Start**. That pairs the bot with you: from then on, presses from anyone else are refused.
  - **Slack:** create a **new** app just for Switchboard (an app other programs also connect to loses most presses: Slack hands each one to a single connection at random) from the manifest Switchboard shows (**Copy manifest**, then Create New App → From a manifest), install it, and paste its bot token (`xoxb-…`), an app-level token with `connections:write` (`xapp-…`) and your member ID. Requests go to your direct messages with the app, and only your presses count. A shared app disables typed replies and answers while another connection is detected.
  - **Test token** (Telegram) / **Test tokens** (Slack), beside Connect, checks what you typed without saving it: Telegram says which bot the token belongs to; Slack checks both tokens and your member ID and sends you a test message. Once connected, **Send test message** checks it still works. **Disconnect** forgets the tokens (delete the bot or app yourself if you want it gone).
- **Turn on AFK mode** with the **AFK** button in the board's header (it shows **AFK on · Telegram** while on) or `sb afk on`; both stay in step. With no app connected yet, the header shows **Set up AFK**, which opens Settings → Integrations. It turns web approvals on too, since it uses the same answer path. With both apps connected, choose where requests go in Settings → Integrations (or `sb afk on slack`). `sb afk off` (or the button) when you're back.
- **What you hear about** (chips in Settings → Integrations, **Message me when a session is**; default Needs approval, Your turn and Error, kept apart from the macOS and browser alerts):
  - **Needs approval:** the requests and questions below, with buttons. A request only the terminal can answer arrives as "Waiting in the terminal". Unchoose it and requests aren't sent at all.
  - **Your turn:** Claude finished and waits for your next message: the result comes first, followed by what you asked and available tasks, cost and context. Reply in its terminal, on the dashboard or, if enabled, from your chat app. Ended and Idle updates arrive silently on Telegram.
  - **Error** (an API error or rate limit stopped it), **Ended** and **Idle** (started, nothing asked yet) say just that. Working, Running in background and Compacting never message you.
  - **Each message is updated once it's over**, so nothing stale looks actionable: "✓ Back to work", "→ Now: Error", "⏹ The session ended". At most one message per session every 30 s; a state that passes before then isn't sent. Turning AFK mode on sends one summary of what already waits for you.
- **What you get for a request:** each request shows the session and tool, a readable command or diff with every input field (shortened; invisible characters are shown as `⟨U+…⟩`), why Claude is asking and the folder and branch when available, and **Approve** / **Deny**. A question shows its options as buttons, one question at a time; with several picks allowed, tap them and then **Done**. **Decline** tells Claude you didn't answer. With reply opt-in enabled, **Other** lets you type an answer. You can also deny a request with a note. Plan reviews offer approval or keeping planning; a plan is approvable in chat only when shown in full. Plan reviews and notes require the updated hook: run `sb install` and restart existing sessions. When Claude offers an **Always** permission, the full rule is shown before its button; it applies only to this session, enforced by both server and hook.
- **Commands from your phone:** whenever Slack or Telegram is connected (AFK mode needn't be on), the paired person can send `list`, `status <n|name>`, `screen <n|name>`, `afk off` and `help`. In Telegram they are `/list` etc. and also appear in its command menu; in Slack they are `/sb list` etc. Answers always arrive in your direct messages with the app. These commands read session information; the optional reply command can also type into a session. For an existing Slack app, copy the updated manifest from Settings → Integrations and reinstall the app to enable `/sb`; existing buttons continue to work without it.
- **Reply to a session** (optional): turn on **Let me reply to sessions from Slack or Telegram** in Settings → Integrations. This opt-in also enables typed answers and notes on approval requests. While AFK mode is on, the paired person can use `reply <n|id> <text>`, reply to a session message in Telegram, or use its Reply button. The text is typed into the session as if you typed it yourself. Replies are limited to 4,000 characters (3,000 in a Slack Reply dialog), refused if the first non-whitespace character is `!`, `/` or `#`, and accepted only when the session is waiting for input, in error, or idle. Session numbers refer to the most recent list in that app for 15 minutes and are rejected if the session has moved on. Telegram text older than two minutes is rejected. Old messages may no longer accept replies, including after a Switchboard restart.
- **The terminal and the dashboard keep working.** Whichever answers first wins, and the message in Slack or Telegram is updated to say how the request ended (answered here, on the dashboard, in the terminal, timed out, session ended).
- **Limits:** requests wait 10 minutes (as on the dashboard); after that only the terminal can answer. Switchboard must be running. Requests with input over 1,200 characters are sent without buttons; questions are exempt. Requests with a value shortened by the hook cannot be approved here. Plans over 2,400 characters are shortened in chat and cannot be approved there; review them on the dashboard or in the terminal.
- **Protect your chat account:** Someone who gains access to your paired account can approve requests and, when replies are enabled, instruct sessions. Enable Telegram two-step verification or Slack two-factor authentication. Telegram bot chats are not end-to-end encrypted. Screen commands can expose secrets. The typing guard checks session liveness on a five-second sweep but does not verify that Claude still occupies the pane.
- **How it connects:** Telegram is read by long polling and Slack through Socket Mode, so both connections go out from this computer: nothing on the internet can reach Switchboard. **WhatsApp** isn't offered because its API only delivers replies to a public web address, and **Jira** has no message buttons to answer with.

### Terminal in the dashboard
Any session running in tmux can be opened as a live terminal in its Terminal section (in the modal, or full height on its page). Type into it from the browser and from your own terminal at the same time.
- **Open terminal** attaches to that session's tmux pane.
  - Each browser tab gets its own grouped tmux session (`sbweb-…`), so your own terminal's active pane doesn't change. The window takes the size of whichever terminal you used last (tmux's `window-size latest`), so the browser fills its area while you use it and your own terminal snaps back when you type there.
  - Closing the panel or the tab removes it.
- **Keys:** while the terminal has focus, every key goes to Claude, including Esc (interrupt) and Tab. **Ctrl+]** moves focus out of the terminal; Esc then closes the panel.
- **New session** (header) or `sb new` starts an agent in tmux on your default tmux server, so `tmux ls` and `tmux attach -t '=sb-<name>'` work as usual. Choose the default coding agent in Settings; Claude is the default until changed. The dialog can override it, as can `sb new --harness claude`, `--harness codex`, or `--harness opencode`. The selected agent must be installed and available on `PATH`.
  - In the dashboard, search recent folders from Switchboard sessions and Claude Code transcripts, or type a path.
  - In the dashboard the name is optional: leave it empty and the session gets a random one, like `sb-3f2a1c9e`.
  - **Browse…** beside the folder opens the macOS folder dialog (starting at the folder you typed, if it exists) and fills in your choice, as `~/…` when it's under your home folder. Only one dialog opens at a time; it shows above the browser and takes keyboard focus once you click it.
  - The **+** beside a project on the board starts a session in that project's folder at once, with a random name, and opens its terminal. If it can't (the folder is gone, `claude` isn't found…), New session opens with the folder filled in and the reason.
- **Resume in tmux** (panel of an ended session) runs `claude --resume <id>` in the session's folder, inside tmux.
- **If Claude exits with an error at once** (a bad flag, a conversation that can't be resumed), its pane stays open showing the error instead of vanishing. Launching the same name again replaces it.
- **Not in tmux:** a session started in a plain terminal can't be opened (nothing outside its own terminal can reach it). The panel says so.

### Cost, context and quota
`sb install` adds a statusline to Claude Code. It's the one setting a plugin can't provide, so Switchboard writes `statusLine` into `~/.claude/settings.json` directly.
- **In each session:** a footer line such as `Opus 5.5 · ctx 37% · $0.42`. If you already had a statusline, Switchboard **wraps** it: your own line keeps showing, and Switchboard still records the numbers. Uninstall puts your original back.
- **On the dashboard:** each card's spend and how full its context is (flagged at 80%), a **Usage** section in the panel, **Today's** spend in the header, and COST and CTX columns in `sb status`.
- **How spend is counted:** Claude Code reports a running total per process that can reset (`/clear`) or be restored (`claude --resume`, `/resume`); Switchboard counts its increases within a session, attributed to the session and day. A process's first reading and its first after switching session are starting points, not spend, so resumes, `/clear` and sessions already running at install never double count.
- **Quota bars (5-hour, 7-day, spend limit)** appear only when Claude Code provides them: Pro/Max/Ultra subscribers, or a gateway spend limit.

### Artifacts
- **Found automatically:** each session's **Artifacts** tab lists what the session was handed or produced, read from its Claude Code transcript. Nothing to run.
  - **Links in your prompts and Claude's replies:** all of them. PRs, issues, merge requests, Slack, Jira, Confluence, Google Docs and Notion are labelled (`acme/api#42`, `PAY-212`); other links show as **Link**, listed last.
  - **One row per PR, issue, Jira issue or Confluence page:** links to its comments, reviews, file views or with a query or `#fragment` fold into it, and the row opens the item itself. A Confluence page is named by the title in its address, or else `Page <id> in <SPACE>` until a link that carries the title turns up.
  - **Links in shell and MCP output:** only the recognised kinds above (so `gh pr create`'s PR is caught, search results are not).
  - **Documents:** plan files and documents Claude writes (`.md`, `.txt`, `.html`, `.pdf`, …); code files are left out.
  - **Read documents here:** click a plan or document (Markdown, text, CSV, HTML as source) to read it in the Artifacts tab, Markdown rendered with its code blocks and diagrams; **Artifacts** returns to the list. It shows the file as it is now (with when it was last modified), up to 1 MB. Images aren't shown and relative links aren't followed. PDFs and code files can only be copied.
  - Never scanned: Read/Grep/web-search output, failed tool calls, subagent lines and text the system injects.
- **Hover** a row to read a label the sidebar cuts short (`acme/api#323`). **Copy** puts the URL or the absolute path on the clipboard, to paste into another session. Clicking anywhere on a link's row (or Tab to it and Enter) opens it in a new tab; ⌘/middle-click and right-click → Copy Link Address work as on any link.
- **Filter by source:** when a session's artifacts come from more than one place, the tab shows a chip per source with its count (**Your prompts**, **Claude's replies**, **Tool output**, **Files Claude wrote**); press one or several to narrow the list, **Clear** to see it all again. Each artifact counts under where it was first seen, so a PR Claude opened with `gh` stays under Tool output even after you paste it back. The sidebar always lists everything.
- **Brand marks:** links to GitHub, GitLab, Slack, Jira, Confluence, Google Docs/Sheets/Slides/Drive, Notion, Figma, Linear, Postman and Sentry show that service's mark before the badge, drawn in the text colour. The mark comes from the URL's host (a subdomain counts; look-alikes such as `github.com.evil.io` don't), so a plain repository link gets one too. Self-hosted GitLab, Jira and Confluence count when the host is named after the product (`gitlab.acme.io`).
- **Nothing is stored:** the list is rebuilt from the transcript's last 4 MB whenever the tab refreshes, so it goes away with the transcript. Try it with `bun run demo:artifacts`.

### Measuring whether it helps
`sb report` shows the project's success metrics for a baseline window against a comparison window (local dates, end inclusive):
- median wait for approvals and for your turn;
- workdays without a wait over 5 minutes;
- the share of prompts answered from the dashboard;
- the share of new sessions started in tmux.

By default the baseline is the first 7 days of data and the comparison is the last 7 complete days. Each figure shows how many waits it is based on.

## Security model
Switchboard is a local tool for one user. The browser terminal is shell access as you, so everything is built around keeping other web pages and other local services out. The last review and its findings: [`docs/security-review.md`](docs/security-review.md).
- **Loopback only.** The server binds `127.0.0.1`, and every request's `Host` must be `127.0.0.1:<port>` or `localhost:<port>`, which blocks DNS rebinding.
- **Nothing ambient, nothing in URLs:**
  - **Programs** use the access token in `~/.switchboard/config.json` (mode 0600) as `Authorization: Bearer`.
  - **`sb open`** puts a **one-time ticket** (valid 60 s) in the URL fragment, which is never sent over the network. The page swaps it for its own sign-in and removes it from the address bar. The access token never reaches the browser.
  - **The sign-in** is kept in `localStorage`, which only this exact origin (port included) can read. It is sent as `Authorization: Bearer`, and for WebSockets as the subprotocol `sb.auth.<secret>`.
  - **No cookies**, so other servers on 127.0.0.1 (dev servers, Docker-published ports) never see a credential: browsers send cookies to every port on a host.
  - **Lifetime:** sign-ins are stored as hashes and expire after 7 idle days (30 days at most).
  - **`sb logout`** revokes them all *and* replaces the access token. If `config.json` cannot be read, it still revokes every sign-in and reports that the token was not replaced. Open feeds and terminals close within 5 s.
- **Cross-site requests:**
  - Every WebSocket and every non-GET request must carry a same-origin `Origin`.
  - The page can't be framed (`frame-ancestors 'none'`), loads only its own scripts (CSP), and API data is `no-store`.
- **The terminal** attaches only to a pane whose tmux socket you own, and builds every tmux command as an argument list, never a shell string.
- **Session data is never trusted:**
  - Prompts, tool inputs, file names and detected artifacts are shown as text (React-escaped), never as HTML.
  - Invisible and direction-changing characters in a request are shown as `⟨U+…⟩`.
  - `sb status` strips escape sequences.
  - Artifacts are read only from the session's own `.jsonl` transcript; links open with `rel="noopener noreferrer"`.
  - A document is opened only if the session's transcript shows Claude wrote it (or it is its plan), it is a regular file (not a symlink) of a readable type, and only its first 1 MB is read; Markdown is rendered without raw HTML or images.
  - A dashboard decision is a file named by a random id that only the hook waiting for it reads. Requests too large to show can't be approved from the dashboard.
- **Hooks fail open, and a project can't hijack them:**
  - Hooks never write to stdout (except the approval hook's own decision), always exit 0, and never touch the network.
  - Hooks run with `bun --no-env-file --config=<Switchboard's empty bunfig>`. The `sb` CLI and server use `--no-env-file --config=/dev/null`, and the daemon runs the server from the data folder. A project's own `bunfig.toml` (which can preload code) or `.env` is not loaded.
- **AFK mode (off unless you connect an app and turn it on):**
  - Connections only go out (Telegram long polling, Slack Socket Mode); the server still listens on 127.0.0.1 only.
  - Tokens are kept in `~/.switchboard/integrations.json` (mode 0600) and never sent to the dashboard, which only sees whether each app is connected.
  - A button press counts only from the person who paired the Telegram bot (its user and private chat) or the Slack member who connected the app. Each press goes through the same checks as the dashboard's buttons (still waiting, not too large, before the deadline).
  - Message text is sent as plain text; no Markdown or markup is interpreted. Slack and Telegram may still make plain URLs tappable.
- **Not defended against:** other programs running as you, including a Claude session you've given Bash permission. They can read `~/.switchboard` directly.

## Data and privacy
Everything stays on this machine; Switchboard makes no network requests (except the optional `scripts/compare-ccusage.ts`, and AFK mode once you connect Slack or Telegram and turn it on: then each waiting request's session name, tool, shortened input, reason and available folder and branch go to that app, and, for the statuses you choose, the session's name, its prompt, Claude's last message or the error text; separately, while Slack or Telegram is connected, a session list, a session's details and its terminal screen are sent to that app when you ask for them with a command). Data lives in `~/.switchboard/` (`SWITCHBOARD_HOME` overrides it). The folder is mode 0700 and its files 0600. Hook events include shortened tool responses in the spool; the server stores an excerpt in the database and serves it through the events API.

| What | Where | Kept |
|---|---|---|
| Hook events (prompts, tool names and inputs, messages and tool responses; spool strings shortened after 2,000 characters, database tool output excerpt capped at 4,000 characters) | `spool/<date>.jsonl` → `switchboard.db` | Spool files: 7 days after they are fully read. Events: 30 days |
| Session state, wait-time transitions, cost totals, approvals | `switchboard.db` | Until you delete it |
| Dashboard sign-ins and `sb open` tickets (hashed) | `switchboard.db` | Sign-ins: 7 idle days / 30 days. Tickets: 60 s, one use |
| Slack and Telegram tokens, the paired Telegram chat, the Slack member and direct-message channel (AFK mode) | `integrations.json` | Until you disconnect the app |
| Server log | `server.log` (rotated to `server.log.1` at 5 MB) | One rotation |

## Uninstall
`sb stop && sb uninstall` removes the installed integrations. Use `sb uninstall --harness <claude|codex|opencode|antigravity>` to remove one. Claude settings and Codex hooks are restored from snapshots when safe; OpenCode restores its previous plugin directory. If an integration has changed in a way that prevents safe removal, uninstall reports it and retains the snapshot for manual recovery. Delete `~/.switchboard` if you want the data gone too.

## Troubleshooting
| Symptom | Fix |
|---|---|
| The dashboard says you're signed out | Run `sb open` (sign-ins expire after 7 idle days; `sb logout` also signs you out) |
| "Switchboard was updated. Reload…" banner, or a garbled terminal after an update | Reload the tab: it is still running the previous dashboard |
| Update is blocked | Commit or discard tracked changes, and use a branch with an upstream; `sb update --check` reports the reason |
| The header stays on "Connecting…" / "Reconnecting…" for half a minute (Firefox-based browsers such as Zen) | Reload or close older dashboard tabs. Firefox delays new WebSockets to an address after failed ones (up to a minute); the current dashboard only reconnects once the server answers, so it adds no failures, but tabs still running an older one do |
| No footer line in sessions, or approvals missing | `sb install`, then start a new session; `sb doctor` shows what is stale |
| Sessions started from the Dock or an IDE don't appear | Hooks run `bun` from PATH. Make sure the app's PATH includes Bun |
| Moving or deleting the clone | Hooks and the statusline point into the clone. Run `sb uninstall` before moving or deleting it, then `sb install` after moving it |
| Sessions don't appear | `sb doctor` (plugin enabled? server healthy? spool writable?) |
| Slack buttons need several presses, keep loading, or do nothing | The Slack app is shared with other programs (Settings → Integrations says so, and how many): Slack hands each press to one of the app's connections at random. Create a new app just for Switchboard and connect it instead |
| AFK mode: nothing arrives in Slack or Telegram | Settings → Integrations shows the app's last error; **Send test message** checks the connection. AFK mode also needs Switchboard running. A Telegram bot that already has a webhook (or is polled by another program) can't be used: create one just for Switchboard |
| Something else | `~/.switchboard/server.log` |

## How it works
![Claude Code session to hooks (async, silent; statusline and approvals) to an append-only JSONL spool, tailed exactly once by the Switchboard server (Bun, 127.0.0.1 only; SQLite, state machine, liveness and reconcile), which serves the React dashboard over JSON and WebSocket, types into the session's tmux pane (browser terminal, send keys) and, in optional AFK mode, relays to Slack or Telegram.](docs/images/how-it-works.png)
- **Agent integrations** write native events to the spool. The server normalizes them through the registered adapter before applying session state. Claude uses `plugin-marketplace/sb/scripts/sb-hook.ts` and `sb-approve.ts`; Codex installs commands to those same scripts with `--harness codex`. OpenCode uses `harness-plugins/opencode/switchboard.ts` and `switchboard-tui.ts` for server events and TUI bindings. Missing harness identifiers on older records mean Claude.
- **Claude hooks** (`plugin-marketplace/sb/`):
  - `sb-hook.ts` appends one line per event and records the tmux pane and the claude PID;
  - `sb-approve.ts` waits for dashboard decisions when approvals are on (AFK mode answers through the same decisions);
  - `sb-statusline.ts` records cost and context.
- **Server** (`src/server/`):
  - derives each session's status: `idle`, `working`, `background`, `needs_approval`, `waiting_for_input`, `compacting`, `error` or `ended`;
  - marks crashed sessions `ended` within ~5 s;
  - detects prompts rejected in the terminal (which fire no hook) from the transcript.

| Endpoint | Returns |
|---|---|
| `GET /` | the dashboard (static assets, no data; built from `web/` when the server starts) |
| `GET /api/health` | `{ok, version, ui}` (no auth; `ui` is the dashboard bundle, for the reload banner) |
| `POST /api/login` `{ticket}` | swaps a one-time `sb open` ticket for a sign-in → `{token}` (sent as `Authorization: Bearer`) |
| `GET /api/metrics?days=` | wait-time metrics per status (1–90 days) |
| `GET /api/sessions[?days=1\|3\|7][&all=1]` | live sessions plus those ended in the last `days` days (1 by default; or all) |
| `GET /api/sessions/:id` · `/events?limit=` | one `SessionState` (`src/core/types.ts`) · its recent hook events (≤500) |
| `GET /api/groups` · `POST /api/groups` · `POST /api/groups/:id` · `POST /api/groups/:id/delete` | list, create, update and delete groups |
| `GET /api/settings` · `POST /api/settings` | read and update settings |
| `GET /api/update[?refresh=1]` · `POST /api/update` | update status and manual check · start an update |
| `POST /api/sessions/:id/close` · `/input` · `/attachments` · `/mode` · `/rename` `{name}` · `/group` | close a session, send a message, save an attachment, change its mode, name or group. Input, mode and rename answer 409 while a prompt is shown or the pane is in copy mode |
| `GET /api/sessions/:id/replies` · `/skills` | transcript replies and available skills |
| `GET /api/usage?days=` | `{today, todayUsd, days, rateLimits}` (1–90 days, local dates) |
| `WS /api/stream` | `{type: "session" \| "usage" \| "approval" \| "settings", …}` live updates (`settings` when AFK mode or the connected apps change, from any tab or `sb afk`) |
| `GET /api/sessions/:id/artifacts` | links and documents detected in the session's transcript `{artifacts: [{value, kind, label, origin, count, firstSeen?, lastSeen?}]}` |
| `GET /api/sessions/:id/document?path=<abs>` | the text of a plan or document the session wrote `{path, name, format, text, size, mtime, truncated}`; only paths in its artifacts, no symlinks, first 1 MB |
| `GET /api/approvals` · `POST /api/approvals/:id` `{decision}` | waiting permission requests · answer one (`allow`/`deny`; 409 if already answered) |
| `GET /api/harnesses` | `{harnesses: [{id, installed}]}` for each registered agent |
| `POST /api/sessions` `{name, dir, harness?, model?, effort?}` · `/:id/resume` | start the selected agent in tmux (defaults to Claude) · resume an ended session with its agent |
| `GET /api/integrations` · `POST /api/integrations/:kind` `{…credentials}` · `/:kind/check` `{…credentials}` · `/:kind/disconnect` · `/:kind/test` | Slack and Telegram for AFK mode: each one's state (never its tokens) · connect (Telegram then waits for its pairing link) · test credentials without saving them → `{detail}` · forget · send a test message. The others answer the new states |
| `POST /api/pick-folder` `{start?}` | opens the macOS folder dialog; once it closes → `{dir}` or `{cancelled: true}` (409 if one is already open, 501 off macOS) |
| `WS /api/sessions/:id/terminal` · `/api/launches/:name/terminal` | the browser terminal (sign-in + same Origin, ≤8 open) |

## Known limitations
- **Codex cost** is not reported in dollars; tokens, context and quota windows are shown instead.
- **OpenCode tools** that are allowed and run for a long time stay in Needs approval until they finish.
- **Codex approvals** require AFK mode as well as web approvals; questions and plan reviews remain terminal-only.
- **OpenCode bindings** refresh about every 30 seconds; terminal access may disappear after a stale or ambiguous binding until a fresh one arrives. Restart its service and TUI after changing the plugin.
- **OpenCode resume** restores a closed or stale session when its TUI starts or navigates to it; periodic binding refreshes alone do not reopen closed sessions.
- **Codex hook trust:** run `/hooks` in Codex after installation. Codex runs a shared daemon by default. Sessions started outside Switchboard show status but have no terminal or PID liveness; start them from the dashboard or `sb new`, or run `codex --no-daemon`. `sb doctor` warns about the daemon and migrated duplicate hooks.
- **OpenCode terminal access** requires a current, unambiguous TUI binding; losing it does not end the session.
- **Downgrading to a server without harness support** can interpret newer agent records as Claude. Unknown harness records on a newer server are skipped and counted, not replayed.
- **Shared Slack app detection** runs at connect or reconnect. Another program joining later is detected at the next reconnect.
- **Telegram message age checks** need a roughly correct clock on this computer; mutating messages over two minutes old are refused.
- **Chat session numbers** refer to your latest list for that app, for 15 minutes.
- **Typing into a session**, from chat or the dashboard composer, does not verify that Claude is the pane’s foreground process (it could be suspended). The five-second liveness sweep closes this window when the session ends.
- **The message box and permission-mode select** are disabled while a session shows Needs approval. The server also refuses them while a dialog is on screen or the pane is in copy mode. A terminal rejection Switchboard missed keeps them disabled until your next message in the terminal.
- **An unsent message is lost** when you close the session panel (Esc or a backdrop click) or the window crosses 1280 px wide.
- **Browsers:** tested in Chromium and Firefox-based browsers; Safari is untested.
- **Cost is Claude Code's estimate** at list price; it can differ from your bill. Headless `claude -p` runs (including ones your own hooks start) never run a statusline, so they aren't counted.
- **Quota bars need a subscription** (or a gateway spend limit).
- **A session already running when you install** counts all of its spend so far on its first new reply.
- **Detecting rejected prompts depends on Claude Code's transcript wording.** If that changes, a rejected prompt stays "needs approval" until your next message; it is never cleared wrongly.
- **Esc-interrupting a turn fires no hook,** so the card keeps saying "Working" until the session's next event.
- **The browser shows the pane's whole tmux window at your own terminal's size** while that's attached (a smaller font for a wide terminal).
- **Background `claude -p` runs started by your own hooks** (e.g. a session summariser) appear as extra short sessions on the same pane, and in the same lane on the board; the dashboard never opens them by mistake.
- **A subagent's description is matched to it by type.** Claude Code doesn't link an Agent call to the subagent it starts, so two subagents of the same type launched together may show each other's descriptions. Their status and results are exact.
- **An interrupted subagent may keep showing as running** until its session ends, if Claude Code sends no stop for it.

## Development
```bash
bun run typecheck
bun test                  # unit tests (src + spike)
bun run test:integration  # real `claude plugin` CLI and real tmux
bun run e2e               # real sessions (tmux + plain), no server running; costs money
bun run e2e:phase2        # dashboard: card and notification within 2 s; real Claude, costs money
bun run e2e:phase3        # cost via the statusline; /clear never double counts; real Claude, costs money
bun run e2e:phase4        # browser terminal, native client untouched, resume; real Claude, costs money
bun run e2e:phase5        # web approvals: off by default, approve/deny, terminal wins, server dies mid-wait; real Claude, costs money
bun run demo:artifacts    # a scripted session fills its Artifacts tab (--check verifies and exits)
bun run e2e:phase8        # Kanban: repository lanes, animated moves, subagents as tasks; real Claude, costs money
bun run e2e:questions     # real Claude, costs money: two questions answered from the dashboard, one typed
bun run e2e:composer      # real Claude (Haiku), costs money: an image and files sent from the message box, and its / menu
bun run e2e:rename        # real Claude (Haiku), no tokens spent: rename from the session header; Esc, empty name, unsent-draft guard
bun run e2e:sounds        # session sounds: silent until a click, one per change, Settings choices, switched off
bun run e2e:copy-code     # Copy on code, commands and output; mermaid drawn (lazy-loaded, sanitised, themed), broken ones as code; full screen + zoom
bun run chaos             # SIGKILL mid-turn, garbage and unwritable spool: no hook noise, exactly-once; real Claude, costs money
bun run measure:hooks     # hook overhead p50/p95 (target p95 < 50 ms)
bun scripts/compare-ccusage.ts  # per-session cost vs ccusage (runs ccusage with its telemetry disabled)
bun spike/run.ts all      # re-verify the Claude Code hook contract after upgrades; real Claude, costs money (see docs/spike-report.md)
```
Env overrides: `SWITCHBOARD_HOME`, `SWITCHBOARD_PORT`, `SWITCHBOARD_NOTIFY`, `SWITCHBOARD_TELEGRAM_API`, `SWITCHBOARD_SLACK_API`, `CLAUDE_CONFIG_DIR`; for tests, `SWITCHBOARD_TMUX_SOCKET` (a private `tmux -L` server) and `SWITCHBOARD_CLAUDE_BIN` (the claude binary to launch).

## Contributing
See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security
See [SECURITY.md](SECURITY.md) to report a vulnerability.

## License
MIT. See LICENSE.
