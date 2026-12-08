#!/usr/bin/env bun
/**
 * AFK mode end-to-end: the real Switchboard server (temp SWITCHBOARD_HOME, random port) and the real sb-approve hook,
 * with Telegram and Slack replaced by a local fake of their APIs (the Bot API; the Web API plus a Socket Mode WebSocket):
 *   connect Telegram (pairing link → Start) → AFK mode on (web approvals follow) → a permission request arrives in
 *   Telegram → someone else's press is refused → Approve → the hook allows → the dashboard answers the next one and the
 *   Telegram message says so → connect Slack, send there → Claude's question arrives with its options → picking one
 *   answers it → disconnecting Slack turns AFK mode off. Along the way: Test checks tokens without saving them, and a
 *   dashboard's live feed hears every AFK change (from the dashboard or from `sb afk` in a terminal); turning AFK on
 *   sends a summary; a session finishing its turn arrives as "Your turn" and is closed out when it gets back to work.
 *   bun run e2e:afk
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { afkCommand } from "../src/cli/afk";
import { NOT_YOURS, TEST_TEXT } from "../src/server/integrations/manager";
import { runServer } from "../src/server/main";

const HOOK = join(import.meta.dir, "..", "plugin-marketplace", "sb", "scripts", "sb-approve.ts");
const TG_TOKEN = "123456789:FAKE_TOKEN_FOR_TESTS_ONLY_1234567890";
const ME = 777;
const SLACK = { botToken: "xoxb-1111-2222-abcdef", appToken: "xapp-1-A1-3333-abcdef", userId: "U0123ABCD" };

const results: { name: string; passed: boolean; detail: string }[] = [];
function record(name: string, passed: boolean, detail = ""): void {
  results.push({ name, passed, detail });
  console.log(`${passed ? "✓" : "✗"} ${name}${detail ? `: ${detail}` : ""}`);
}

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(50);
  }
  return undefined;
}

// ---------- the fake Telegram and Slack ----------

type Call = { method: string; body: Record<string, unknown> };
const tg = { calls: [] as Call[], updates: [] as unknown[], nextUpdate: 1, nextMessage: 100 };
/** `others`: connections other programs hold on the same app, added to the count Slack's hello reports. */
const slack = { calls: [] as Call[], sockets: new Set<ServerWebSocket<unknown>>(), acks: [] as string[], replies: [] as Record<string, unknown>[], nextTs: 1, nextEnvelope: 1, others: 0 };

const fake = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/socket") return server.upgrade(req) ? undefined : new Response("no", { status: 400 });
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const tgMatch = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
    if (tgMatch) {
      const method = tgMatch[2]!;
      if (tgMatch[1] !== TG_TOKEN) return Response.json({ ok: false, description: "Unauthorized" });
      tg.calls.push({ method, body });
      if (method === "getMe") return Response.json({ ok: true, result: { username: "sb_e2e_bot" } });
      if (method === "getUpdates") {
        await until(() => tg.updates.length > 0, 500);
        return Response.json({ ok: true, result: tg.updates.splice(0) });
      }
      if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: tg.nextMessage++ } });
      return Response.json({ ok: true, result: true });
    }
    if (url.pathname.startsWith("/respond/")) {
      slack.replies.push(body);
      return new Response("ok");
    }
    const method = url.pathname.replace(/^\/api\//, "");
    slack.calls.push({ method, body });
    if (method === "auth.test") return Response.json({ ok: true, team: "Acme" });
    if (method === "apps.connections.open") return Response.json({ ok: true, url: `ws://127.0.0.1:${server.port}/socket` });
    if (method === "conversations.open") return Response.json({ ok: true, channel: { id: "D1" } });
    if (method === "chat.postMessage") return Response.json({ ok: true, channel: "D1", ts: `${slack.nextTs++}.000` });
    return Response.json({ ok: true });
  },
  websocket: {
    open(ws) {
      slack.sockets.add(ws);
      ws.send(JSON.stringify({ type: "hello", num_connections: slack.others + slack.sockets.size, connection_info: { app_id: "AE2E" } }));
    },
    message(_ws, message) {
      const msg = JSON.parse(String(message)) as { envelope_id?: string };
      if (msg.envelope_id) slack.acks.push(msg.envelope_id);
    },
    close(ws) {
      slack.sockets.delete(ws);
    },
  },
});
const FAKE = `http://127.0.0.1:${fake.port}`;

const queueTg = (update: Record<string, unknown>) => tg.updates.push({ update_id: tg.nextUpdate++, ...update });
const tgPress = (data: string, from: number, messageId: number) => queueTg({ callback_query: { id: `cq-${from}-${messageId}`, data, from: { id: from }, message: { message_id: messageId, chat: { id: ME } } } });
function slackPress(value: string, ts: string): string {
  const envelope = `env-${slack.nextEnvelope++}`;
  const payload = { type: "block_actions", user: { id: SLACK.userId }, container: { type: "message", channel_id: "D1", message_ts: ts }, actions: [{ action_id: "sb-0-0", value }], response_url: `${FAKE}/respond/${envelope}` };
  for (const ws of slack.sockets) ws.send(JSON.stringify({ envelope_id: envelope, type: "interactive", payload }));
  return envelope;
}

// ---------- Switchboard ----------

const home = mkdtempSync(join(tmpdir(), "sb-e2e-afk-"));
const env = { ...process.env, SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off", SWITCHBOARD_TELEGRAM_API: FAKE, SWITCHBOARD_SLACK_API: `${FAKE}/api` };
const running = await runServer(env);
const BASE = `http://127.0.0.1:${running.port}`;
const token = (JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { token: string }).token;
const headers = { Authorization: `Bearer ${token}`, Origin: BASE, "Content-Type": "application/json" };
const api = async (path: string, body?: unknown) => {
  const res = await fetch(`${BASE}${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
};
type Status = { kind: string; state: string; pairLink?: string };
const integration = async (kind: string) => ((await api("/api/integrations")).data.integrations as Status[]).find((s) => s.kind === kind);

function runHook(sessionId: string, toolName: string, toolInput: unknown, permissionSuggestions?: unknown[]) {
  const payload = { session_id: sessionId, hook_event_name: "PermissionRequest", tool_name: toolName, tool_input: toolInput, cwd: home, permission_mode: "default", ...(permissionSuggestions ? { permission_suggestions: permissionSuggestions } : {}) };
  const proc = Bun.spawn(["bun", "--no-env-file", HOOK], { env: { ...process.env, SWITCHBOARD_HOME: home }, stdin: new Blob([JSON.stringify(payload)]), stdout: "pipe", stderr: "ignore" });
  return { proc, output: new Response(proc.stdout).text() };
}
const settle = (output: Promise<string>) => Promise.race([output, Bun.sleep(8000).then(() => "timeout")]);

const lastTg = (method: string, pred: (c: Call) => boolean = () => true) => [...tg.calls].reverse().find((c) => c.method === method && pred(c));
const buttons = (c: Call | undefined) => ((c?.body.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []).flat();

// A dashboard's live feed, to see the settings it is sent.
type Settings = { afk?: boolean; afkChannel?: string | null; afkChannels?: string[] };
const feed: Settings[] = [];
const stream = new (WebSocket as unknown as new (url: string, o: { headers: Record<string, string> }) => WebSocket)(`${BASE.replace("http", "ws")}/api/stream`, { headers: { Origin: BASE, Authorization: `Bearer ${token}` } });
stream.onmessage = (e) => {
  const msg = JSON.parse(String(e.data)) as { type?: string; settings?: Settings };
  if (msg.type === "settings" && msg.settings) feed.push(msg.settings);
};
await until(() => stream.readyState === WebSocket.OPEN, 5000);

try {
  // 0. Test before connecting: Telegram names the bot, and nothing is saved.
  const tgCheck = await api("/api/integrations/telegram/check", { botToken: TG_TOKEN });
  record("Test token checks it with Telegram and names the bot, without connecting", tgCheck.status === 200 && String(tgCheck.data.detail).includes("@sb_e2e_bot") && (await integration("telegram"))?.state === "disconnected", String(tgCheck.data.detail ?? tgCheck.data.error));
  const tgBad = await api("/api/integrations/telegram/check", { botToken: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
  record("a token Telegram refuses is reported", tgBad.status === 502 && String(tgBad.data.error).includes("Unauthorized"), String(tgBad.data.error));

  // 1. Connect Telegram: the pairing link, then Start.
  const connect = await api("/api/integrations/telegram", { botToken: TG_TOKEN });
  const pairing = (connect.data.integrations as Status[] | undefined)?.find((s) => s.kind === "telegram");
  record("connecting Telegram gives a pairing link", connect.status === 200 && pairing?.state === "pairing" && /start=[0-9a-f]{32}$/.test(pairing.pairLink ?? ""), pairing?.pairLink ?? JSON.stringify(connect.data));
  const code = pairing?.pairLink?.split("start=")[1] ?? "";
  queueTg({ message: { message_id: 1, text: `/start ${code}`, from: { id: ME }, chat: { id: ME, type: "private" } } });
  const paired = await until(async () => (await integration("telegram"))?.state === "connected");
  record("pressing Start pairs it, and the chat is told", !!paired && !!(await until(() => lastTg("sendMessage", (c) => String(c.body.text).startsWith("Switchboard is connected")))));
  const stored = readFileSync(join(home, "integrations.json"), "utf8");
  record("the token stays out of the dashboard's view", !JSON.stringify((await api("/api/integrations")).data).includes(TG_TOKEN) && stored.includes(TG_TOKEN));

  // 2. AFK mode on.
  const afk = await api("/api/settings", { afk: true });
  const afkSettings = afk.data.settings as { afk?: boolean; webApprovals?: boolean; afkChannel?: string };
  record("AFK mode turns on, with web approvals", afk.status === 200 && afkSettings.afk === true && afkSettings.webApprovals === true && afkSettings.afkChannel === "telegram", JSON.stringify(afkSettings));
  const summary = await until(() => lastTg("sendMessage", (c) => String(c.body.text).startsWith("🟢 AFK mode is on")));
  record("turning it on sends a summary of what you'll hear about", !!summary && String(summary.body.text).includes("Needs approval, Your turn or Error"), String(summary?.body.text ?? "").split("\n")[0]);
  record("the dashboard's live feed hears it (with the connected apps)", !!(await until(() => feed.find((f) => f.afk === true && f.afkChannels?.includes("telegram")), 3000)));
  const heard = feed.length;
  const cliOff = afkCommand(["off"], { SWITCHBOARD_HOME: home });
  const offHeard = await until(() => feed.slice(heard).find((f) => f.afk === false), 8000);
  afkCommand(["on"], { SWITCHBOARD_HOME: home });
  const onHeard = await until(() => feed.slice(heard).find((f) => f.afk === true), 8000);
  record("`sb afk off` / `on` in a terminal reach the dashboard within a sweep", cliOff.code === 0 && !!offHeard && !!onHeard);

  // 3. A permission request reaches Telegram; another person's press is refused; Approve allows it.
  const first = runHook("e2e-afk-1", "Bash", { command: "npm test", description: "Run the tests" });
  const sent = await until(() => lastTg("sendMessage", (c) => buttons(c).length > 0));
  record("the request arrives in Telegram with Approve and Deny", !!sent && String(sent.body.text).includes("Bash: npm test") && buttons(sent).map((b) => b.text).join() === "Approve,Deny", String(sent?.body.text ?? "nothing sent").split("\n")[0]);
  const approve = buttons(sent).find((b) => b.text === "Approve")?.callback_data ?? "";
  const messageId = tg.nextMessage - 1;
  tgPress(approve, 999, messageId);
  const refused = await until(() => lastTg("answerCallbackQuery", (c) => c.body.text === NOT_YOURS));
  await Bun.sleep(600);
  record("someone else's press is refused and the hook keeps waiting", !!refused && first.proc.exitCode === null);
  tgPress(approve, ME, messageId);
  const out1 = await settle(first.output);
  record("Approve in Telegram lets the call run", out1.includes('"behavior":"allow"'), out1.trim() || "(no output)");
  const edited = await until(() => lastTg("editMessageText", (c) => String(c.body.text).includes("Approved from Telegram")));
  record("the Telegram message then says it was approved, without buttons", !!edited && buttons(edited).length === 0);

  // 4. Answered on the dashboard: the Telegram message follows.
  const second = runHook("e2e-afk-2", "Write", { file_path: "/tmp/x.txt", content: "hello" });
  await until(() => lastTg("sendMessage", (c) => String(c.body.text).includes("Write")));
  const pending = await until(async () => ((await api("/api/approvals")).data.approvals as { id: string }[])[0]);
  const denied = await api(`/api/approvals/${pending?.id}`, { decision: "deny" });
  const out2 = await settle(second.output);
  record("Deny on the dashboard reaches the hook", denied.status === 200 && out2.includes('"behavior":"deny"'), out2.trim());
  const followed = await until(() => lastTg("editMessageText", (c) => String(c.body.text).includes("Denied on the dashboard")));
  record("the Telegram message says it was denied on the dashboard", !!followed);

  // A real hook advertises a reusable rule: the full rule is visible and its decision is session-scoped.
  const rule = { type: "addRules", behavior: "allow", destination: "userSettings", rules: [{ toolName: "Bash", ruleContent: "npm run e2e:afk" }] };
  const always = runHook("e2e-afk-always", "Bash", { command: "npm run e2e:afk" }, [rule]);
  const alwaysMessage = await until(() => lastTg("sendMessage", (c) => String(c.body.text).includes("Always allow for this session: Bash(npm run e2e:afk)")));
  const alwaysButton = buttons(alwaysMessage).find((b) => b.text === "Always: Bash(npm run e2e:afk)");
  record("Always allow shows the full rule and its session scope", !!alwaysMessage && !!alwaysButton);
  if (alwaysButton) tgPress(alwaysButton.callback_data, ME, tg.nextMessage - 1);
  const alwaysOutput = await settle(always.output);
  let alwaysResult: { hookSpecificOutput?: { decision?: { updatedPermissions?: unknown } } } | undefined;
  try { alwaysResult = JSON.parse(alwaysOutput); } catch { /* reported below */ }
  record("Always allow sends the full session-scoped permission to the hook", JSON.stringify(alwaysResult?.hookSpecificOutput?.decision?.updatedPermissions) === JSON.stringify([{ ...rule, destination: "session" }]), alwaysOutput.trim());

  // Short plans can be reviewed in chat; accepting edits returns both plan input and the session mode.
  const planInput = { plan: "Run the tests, then update the documentation." };
  const plan = runHook("e2e-afk-plan", "ExitPlanMode", planInput);
  const planMessage = await until(() => lastTg("sendMessage", (c) => String(c.body.text).includes(planInput.plan) && buttons(c).some((b) => b.text === "Approve, auto-accept edits")));
  const planButton = buttons(planMessage).find((b) => b.text === "Approve, auto-accept edits");
  record("a short plan arrives with its full text and auto-accept option", !!planButton);
  if (planButton) tgPress(planButton.callback_data, ME, tg.nextMessage - 1);
  const planOutput = await settle(plan.output);
  let planResult: { hookSpecificOutput?: { decision?: { updatedInput?: unknown; updatedPermissions?: unknown } } } | undefined;
  try { planResult = JSON.parse(planOutput); } catch { /* reported below */ }
  const planDecision = planResult?.hookSpecificOutput?.decision;
  record("approving a plan with auto-accept edits returns the plan and session mode", JSON.stringify(planDecision?.updatedInput) === JSON.stringify(planInput) && JSON.stringify(planDecision?.updatedPermissions) === JSON.stringify([{ type: "setMode", mode: "acceptEdits", destination: "session" }]), planOutput.trim());

  // 4b. A session finishes its turn: "Your turn" with what Claude said; its next prompt closes the message out.
  const spool = join(home, "spool");
  mkdirSync(spool, { recursive: true });
  const hookEvent = (payload: Record<string, unknown>) =>
    appendFileSync(join(spool, `${new Date().toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify({ v: 1, ts: new Date().toISOString(), payload: { session_id: "e2e-afk-turn", cwd: home, ...payload } })}\n`);
  hookEvent({ hook_event_name: "SessionStart", source: "startup" });
  hookEvent({ hook_event_name: "UserPromptSubmit", prompt: "Run the tests and fix what fails" });
  hookEvent({ hook_event_name: "Stop", last_assistant_message: "All 42 tests pass now; I fixed the flaky date test." });
  const turn = await until(() => lastTg("sendMessage", (c) => String(c.body.text).startsWith("💬 Your turn")));
  const turnText = String(turn?.body.text ?? "");
  record("a finished turn arrives as \"Your turn\", with the prompt and Claude's reply", turnText.split("\n")[0]?.endsWith(": Run the tests and fix what fails") === true && turnText.includes("\nAll 42 tests pass now; I fixed the flaky date test."), turnText.split("\n")[0] ?? "nothing sent");
  const turnId = tg.nextMessage - 1;
  const replyToTurn = (text: string) => queueTg({ message: { message_id: tg.nextUpdate + 1000, text, date: Math.floor(Date.now() / 1000), from: { id: ME }, chat: { id: ME, type: "private" }, reply_to_message: { message_id: turnId } } });
  replyToTurn("Please continue");
  const offReply = await until(() => lastTg("sendMessage", (c) => String(c.body.text).includes("Replying from chat is off")));
  record("replying is refused until enabled in settings", !!offReply);
  const enabled = await api("/api/settings", { afkReplies: true });
  replyToTurn("Please continue");
  const noTmux = await until(() => lastTg("sendMessage", (c) => String(c.body.text).includes("the session is not running in tmux")));
  record("an enabled reply reaches the dashboard tmux guard", enabled.status === 200 && !!noTmux);
  replyToTurn("!danger");
  const prefix = await until(() => lastTg("sendMessage", (c) => String(c.body.text).includes("Replies cannot start")));
  record("a reply starting with ! is refused", !!prefix);
  hookEvent({ hook_event_name: "UserPromptSubmit", prompt: "Now update the changelog" });
  const back = await until(() => lastTg("editMessageText", (c) => String(c.body.text).startsWith("💬 Your turn") && String(c.body.text).endsWith("✓ Back to work.")));
  record("its next prompt closes the message out (\"Back to work\")", !!back);

  // Commands are available to the paired Telegram user, including the session menu.
  const beforeStranger = tg.calls.filter((c) => c.method === "sendMessage").length;
  queueTg({ message: { message_id: 2, text: "/list", from: { id: 999 }, chat: { id: 999, type: "private" } } });
  await Bun.sleep(1500);
  record("a stranger's Telegram /list gets no message", tg.calls.filter((c) => c.method === "sendMessage").length === beforeStranger);
  queueTg({ message: { message_id: 3, text: "/list", from: { id: ME }, chat: { id: ME, type: "private" } } });
  const list = await until(() => lastTg("sendMessage", (c) => String(c.body.text).startsWith("📋 Sessions")));
  const sessionButton = buttons(list).find((b) => b.callback_data.includes("e2e-afk-turn"));
  record("Telegram /list shows a session menu", !!list && !!sessionButton);
  const beforeDetails = tg.calls.length;
  if (sessionButton) tgPress(sessionButton.callback_data, ME, tg.nextMessage - 1);
  const details = await until(() => tg.calls.slice(beforeDetails).find((c) => (c.method === "sendMessage" || c.method === "editMessageText") && String(c.body.text).includes("Now update the changelog")));
  record("a Telegram session button shows details", !!details);

  // 5. Slack, on an app 3 other programs also connect to: Test tokens (a test message, nothing saved, a warning about the
  //    sharing), connect, other programs' traffic left alone, send there, answer a question, a repeated press told why.
  slack.others = 3;
  const slackCheck = await api("/api/integrations/slack/check", SLACK);
  record(
    "Test tokens checks all three with Slack and sends a test message, without connecting",
    slackCheck.status === 200 && slack.calls.some((c) => c.method === "chat.postMessage" && c.body.text === TEST_TEXT) && !!(await until(() => slack.sockets.size === 0, 2000)) && (await integration("slack"))?.state === "disconnected",
    String(slackCheck.data.detail ?? slackCheck.data.error),
  );
  record("…and warns that the app is shared (Slack splits presses between its connections)", String(slackCheck.data.warning ?? "").includes("3 other connections"), String(slackCheck.data.warning ?? "no warning"));
  const slackConnect = await api("/api/integrations/slack", SLACK);
  const socketOpen = await until(() => slack.sockets.size > 0);
  record("Slack connects and opens Socket Mode", slackConnect.status === 200 && !!socketOpen && slack.calls.some((c) => c.method === "chat.postMessage" && c.body.channel === "D1"), JSON.stringify(slackConnect.data).slice(0, 120));
  const connectedSlack = (slackConnect.data.integrations as (Status & { warning?: string })[] | undefined)?.find((i) => i.kind === "slack");
  record("Settings shows the shared-app warning on the connected app", String(connectedSlack?.warning ?? "").includes("3 other connections"));
  const before = slack.acks.length;
  for (const ws of slack.sockets) {
    ws.send(JSON.stringify({ envelope_id: "theirs-event", type: "events_api", payload: { event: { type: "app_mention" } } }));
    ws.send(JSON.stringify({ envelope_id: "theirs-button", type: "interactive", payload: { type: "block_actions", user: { id: "U999" }, container: { channel_id: "C1", message_ts: "9.9" }, actions: [{ value: "deploy-42" }] } }));
  }
  await Bun.sleep(500);
  record("other programs' events and buttons aren't acknowledged (so they aren't swallowed)", slack.acks.length === before);
  const beforeSlash = slack.calls.length;
  for (const ws of slack.sockets) ws.send(JSON.stringify({ envelope_id: "sb-list", type: "slash_commands", payload: { command: "/sb", text: "list", user_id: SLACK.userId, channel_id: "C1", response_url: `${FAKE}/respond/sb-list` } }));
  const slashList = await until(() => slack.calls.slice(beforeSlash).find((c) => c.method === "chat.postMessage" && c.body.channel === "D1" && String(c.body.text).startsWith("📋 Sessions")));
  record("Slack /sb list sends the session menu to the connected member's DM", !!slashList);
  const moved = await api("/api/settings", { afkChannel: "slack" });
  record("AFK mode can send to Slack instead", (moved.data.settings as { afkChannel?: string }).afkChannel === "slack");
  const questions = [{ question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }] }];
  const third = runHook("e2e-afk-3", "AskUserQuestion", { questions });
  type Block = { type: string; elements?: { text: { text: string }; value: string }[] };
  const posted = await until(() => [...slack.calls].reverse().find((c) => c.method === "chat.postMessage" && JSON.stringify(c.body.blocks ?? []).includes("Which database?")));
  const options = ((posted?.body.blocks as Block[] | undefined) ?? []).flatMap((b) => b.elements ?? []);
  record("Claude's question arrives in Slack with its options", options.map((o) => o.text.text).join() === "Postgres,SQLite,Decline", options.map((o) => o.text.text).join());
  const repliesBeforePress = slack.replies.length;
  const envelope = slackPress(options.find((o) => o.text.text === "SQLite")?.value ?? "", `${slack.nextTs - 1}.000`);
  const out3 = await settle(third.output);
  record("picking SQLite in Slack answers the question", out3.includes('"behavior":"allow"') && out3.includes('"Which database?":"SQLite"'), out3.trim());
  record("the press was acknowledged to Slack", slack.acks.includes(envelope));
  const updated = await until(() => slack.calls.find((c) => c.method === "chat.update" && String(c.body.text).includes("Answered from Slack")));
  record("the Slack message shows the answer", !!updated && String(updated.body.text).includes("Which database? → SQLite"));
  record("a press that settles the request isn't echoed (the edited message says it)", slack.replies.length === repliesBeforePress);
  slackPress(options.find((o) => o.text.text === "Postgres")?.value ?? "", `${slack.nextTs - 1}.000`);
  const reply = await until(() => slack.replies.find((r) => r.text === "Already answered."), 5000);
  record("pressing an answered request's button again gets a reply only you see", !!reply && reply.response_type === "ephemeral" && reply.replace_original === false);

  // 6. Disconnecting the app AFK mode uses turns it off.
  await api("/api/integrations/slack/disconnect", {});
  const after = (await api("/api/settings")).data.settings as { afk?: boolean };
  record("disconnecting Slack turns AFK mode off", after.afk === false);
} catch (e) {
  record("the run finished", false, String(e));
} finally {
  stream.close();
  running.stop();
  fake.stop(true);
  rmSync(home, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.passed);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
