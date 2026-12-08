/**
 * The connected chat apps: connecting (and, for Telegram, pairing), receiving button presses, sending test
 * messages, disconnecting. Credentials live in integrations.json; what the dashboard sees (`status`) never includes them.
 * Only presses from the person who connected an app reach `onPress`.
 */
import { randomBytes } from "node:crypto";
import { isRecord } from "../../core/json";
import type { ChannelKind } from "../../core/types";
import { errorText, type Channel, type MessageRef, type Press } from "./channel";
import type { ReplyTarget } from "./reply";
import { connectedKinds, readCredentials, writeCredentials, type Credentials, type SlackCredentials, type TelegramCredentials } from "./credentials";
import { APP_TOKEN_RE, BOT_TOKEN_RE, countConnections, MEMBER_ID_RE, replyEphemeral, slackApi, slackChannel, startSocket, type SlackPress, type SocketFactory } from "./slack";
import { startPolling, telegramApi, telegramChannel, TOKEN_RE, type TelegramApi, type TelegramEvent } from "./telegram";

/** How long a Telegram pairing link works. */
export const PAIRING_MS = 10 * 60 * 1000;
export const CONNECTED_TEXT = "Switchboard is connected. While AFK mode is on, permission requests and Claude’s questions arrive here.";
export const TEST_TEXT = "Switchboard test message: AFK mode can reach you here.";
export const NOT_YOURS = "Only the person who connected Switchboard can answer.";
export const PAIRING_EXPIRED = "The pairing link expired. Connect again to get a new one.";
export const telegramCheckedText = (username: string) => `The token works: it belongs to @${username}. Press Connect, then Start in Telegram; after that you can send a test message.`;
/**
 * Slack hands each button press to one of the app's Socket Mode connections at random, so an app other programs also
 * connect to loses most presses: nothing happens, or the button keeps loading.
 */
export const sharedSlackText = (others: number) =>
  `This Slack app has ${others} other connection${others === 1 ? "" : "s"}: other programs use it too. Slack hands each button press to one connection at random, so most presses never reach SwitchBoard (nothing happens, or the button keeps loading). Create a new Slack app just for SwitchBoard (Copy manifest → Create New App) and connect that one instead.`;
export const slackCheckedText = (team: string) => `Both tokens work: a test message was sent to your direct messages in ${team}. Press Connect to use them.`;

export interface IntegrationStatus {
  kind: ChannelKind;
  state: "disconnected" | "pairing" | "connected";
  /** "@my_bot" (Telegram) or the workspace's name (Slack). */
  account?: string;
  /** Telegram, while pairing: the link that sends the bot `/start <code>`. */
  pairLink?: string;
  pairExpiresAt?: string;
  /** The last failure to reach the app, or a pairing link that ran out; cleared by the next success. */
  error?: string;
  /** Something that works but undermines AFK mode (a Slack app shared with other programs). */
  warning?: string;
}

export type Failure = { ok: false; status: number; error: string };
const fail = (status: number, error: string): Failure => ({ ok: false, status, error });

export interface IntegrationsDeps {
  /** integrations.json */
  path: string;
  onPress(kind: ChannelKind, press: Press): void;
  onText?(kind: ChannelKind, text: string, context?: { replyTo?: MessageRef }): void;
  onReplySubmit?(kind: ChannelKind, target: ReplyTarget, text: string): void;
  fetch?: typeof fetch;
  telegramApiBase?: string;
  slackApiBase?: string;
  socket?: SocketFactory;
  /** Retry delay after a failed poll or connection (tests shorten it). */
  retryMs?: number;
  /** How long a pairing link works (PAIRING_MS). */
  pairingMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export interface Integrations {
  status(): IntegrationStatus[];
  connected(): ChannelKind[];
  /** Sends through a connected app; failures are recorded in its status. */
  channel(kind: ChannelKind): Channel | undefined;
  connect(kind: string, body: unknown): Promise<{ ok: true } | Failure>;
  /** Tests credentials without saving them (Slack also sends a test message; Telegram can't before pairing). */
  check(kind: string, body: unknown): Promise<{ ok: true; detail: string; warning?: string } | Failure>;
  disconnect(kind: string): { ok: true } | Failure;
  test(kind: string): Promise<{ ok: true } | Failure>;
  /** Starts receiving for the apps already connected. */
  start(): void;
  stop(): void;
}

interface Pairing {
  token: string;
  username: string;
  code: string;
  expiresAt: number;
  api: TelegramApi;
}

const isKind = (kind: string): kind is ChannelKind => kind === "slack" || kind === "telegram";
const field = (body: unknown, key: string): string => (isRecord(body) && typeof body[key] === "string" ? body[key].trim() : "");

export function createIntegrations(deps: IntegrationsDeps): Integrations {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const http = (base: string | undefined) => ({ ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(base ? { apiBase: base } : {}) });
  const tgApi = (token: string) => telegramApi(token, http(deps.telegramApiBase));
  const skApi = (token: string) => slackApi(token, http(deps.slackApiBase));
  let creds: Credentials = readCredentials(deps.path);
  const receivers: Partial<Record<ChannelKind, { stop(): void }>> = {};
  const errors: Partial<Record<ChannelKind, string>> = {};
  const warnings: Partial<Record<ChannelKind, string>> = {};
  /** The Slack app Switchboard's own connection belongs to (from its hello), so a check of that app can leave it out of the count. */
  let liveSlackApp: string | undefined;
  let pairing: Pairing | undefined;
  let pairingTimer: ReturnType<typeof setTimeout> | undefined;

  const noteError = (kind: ChannelKind, message: string) => {
    if (errors[kind] !== message) log(`sb: ${kind}: ${message}`);
    errors[kind] = message;
  };
  const save = (next: Credentials) => {
    creds = next;
    writeCredentials(deps.path, next);
  };
  const stopReceiver = (kind: ChannelKind) => {
    receivers[kind]?.stop();
    delete receivers[kind];
  };
  const endPairing = () => {
    clearTimeout(pairingTimer);
    pairing = undefined;
  };

  function onTelegram(api: TelegramApi, event: TelegramEvent): void {
    if (event.kind === "start") {
      if (pairing && event.isPrivate && event.code === pairing.code && now() < pairing.expiresAt) completePairing(pairing, event);
      return;
    }
    if (event.kind === "text") {
      const c = creds.telegram;
      if (c && event.isPrivate && event.userId === c.userId && event.chatId === c.chatId) deps.onText?.("telegram", event.text, event.replyTo !== undefined ? { replyTo: { chat: String(event.chatId), id: String(event.replyTo) } } : undefined);
      return;
    }
    let answered = false;
    const answer = (text?: string) => {
      if (answered) return;
      answered = true;
      api("answerCallbackQuery", { callback_query_id: event.queryId, ...(text ? { text } : {}) }).catch(() => {});
    };
    const c = creds.telegram;
    if (!c || event.userId !== c.userId || event.chatId !== c.chatId) return answer(NOT_YOURS);
    deps.onPress("telegram", { data: event.data, ref: { chat: String(event.chatId), id: String(event.messageId) }, done: answer });
  }

  function startTelegram(token: string): void {
    stopReceiver("telegram");
    const api = tgApi(token);
    if (creds.telegram) setTelegramCommands(api);
    receivers.telegram = startPolling(api, (event) => onTelegram(api, event), {
      onError: (message) => noteError("telegram", message),
      onOk: () => delete errors.telegram,
      ...(deps.retryMs !== undefined ? { retryMs: deps.retryMs, minEmptyPollMs: deps.retryMs } : {}),
    });
  }

  function setTelegramCommands(api: TelegramApi): void {
    const commands = [
      { command: "list", description: "List sessions" },
      { command: "status", description: "Show session status" },
      { command: "screen", description: "Show session screen" },
      { command: "afk", description: "Control AFK mode" },
      { command: "help", description: "Show commands" },
    ];
    api("setMyCommands", { commands }).catch((e: unknown) => log(`sb: telegram: couldn’t set commands: ${errorText(e)}`));
  }

  function completePairing(p: Pairing, event: Extract<TelegramEvent, { kind: "start" }>): void {
    endPairing();
    const telegram: TelegramCredentials = { botToken: p.token, botUsername: p.username, chatId: event.chatId, userId: event.userId };
    save({ ...creds, telegram });
    setTelegramCommands(p.api);
    log(`sb: Telegram paired with @${p.username}`);
    p.api("sendMessage", { chat_id: event.chatId, text: CONNECTED_TEXT }).catch((e: unknown) => noteError("telegram", errorText(e)));
  }

  /** How many connections other than Switchboard's the Slack app has: a warning when any, logged when it changes. */
  function noteShared(others: number): void {
    const warning = others > 0 ? sharedSlackText(others) : undefined;
    if (warning === warnings.slack) return;
    if (warning) {
      warnings.slack = warning;
      log(`sb: slack: the app has ${others} other Socket Mode connection(s); button presses are split between them`);
    } else {
      delete warnings.slack;
    }
  }

  /** A press that changed nothing gets a reply only the presser sees; a settled one is already shown by the message itself. */
  function slackDone(press: SlackPress): (note?: string, quiet?: boolean) => void {
    return (note, quiet) => {
      if (!note || quiet || !press.responseUrl) return;
      replyEphemeral(press.responseUrl, note, http(deps.slackApiBase)).catch((e: unknown) => log(`sb: slack: couldn’t reply to a button press: ${errorText(e)}`));
    };
  }

  function startSlack(c: SlackCredentials): void {
    stopReceiver("slack");
    receivers.slack = startSocket(
      skApi(c.appToken),
      (press) => {
        // Only the connected member's direct messages carry these buttons; anything else is ignored.
        if (press.userId !== creds.slack?.userId) return;
        deps.onPress("slack", { data: press.data, ref: { chat: press.channel, id: press.ts }, ...(press.trigger ? { trigger: press.trigger } : {}), done: slackDone(press) });
      },
      {
        onError: (message) => noteError("slack", message),
        onReply: (reply) => {
          if (!creds.slack || reply.userId !== creds.slack.userId) return;
          const separator = reply.metadata.indexOf("|");
          if (separator <= 0 || separator === reply.metadata.length - 1) return;
          deps.onReplySubmit?.("slack", { sessionId: reply.metadata.slice(0, separator), statusTs: reply.metadata.slice(separator + 1) }, reply.text);
        },
        onCommand: (command) => {
          const c = creds.slack;
          if (!c) return;
          const reply = (text: string) => {
            if (command.responseUrl) replyEphemeral(command.responseUrl, text, http(deps.slackApiBase)).catch((e: unknown) => log(`sb: slack: couldn’t reply to a command: ${errorText(e)}`));
          };
          if (command.userId !== c.userId) return reply(NOT_YOURS);
          deps.onText?.("slack", command.text);
          if (command.channel !== c.dmChannel) reply("Switchboard answered in your direct messages with it.");
        },
        onHello: (hello) => {
          delete errors.slack;
          liveSlackApp = hello.appId;
          noteShared(hello.connections - 1);
        },
        ...(deps.socket ? { socket: deps.socket } : {}),
        ...(deps.retryMs !== undefined ? { retryMs: deps.retryMs, reconnectMs: deps.retryMs } : {}),
      },
    );
  }

  /** The token's format, then Telegram's word on it: the bot's username. Nothing is saved or started. */
  async function checkTelegram(body: unknown): Promise<{ ok: true; token: string; username: string; api: TelegramApi } | Failure> {
    const token = field(body, "botToken");
    if (!TOKEN_RE.test(token)) return fail(400, "That doesn’t look like a bot token. @BotFather’s looks like 123456789:AAH…");
    const api = tgApi(token);
    let me: { username?: unknown };
    try {
      me = await api<{ username?: unknown }>("getMe");
    } catch (e) {
      return fail(502, `Telegram refused the token: ${errorText(e)}`);
    }
    if (typeof me.username !== "string" || me.username === "") return fail(502, "Telegram didn’t say what the bot is called");
    return { ok: true, token, username: me.username, api };
  }

  async function connectTelegram(body: unknown): Promise<{ ok: true } | Failure> {
    if (creds.telegram) return fail(409, "Telegram is already connected; disconnect it first");
    const checked = await checkTelegram(body);
    if (!checked.ok) return checked;
    endPairing();
    delete errors.telegram;
    const pairingMs = deps.pairingMs ?? PAIRING_MS;
    pairing = { token: checked.token, username: checked.username, code: randomBytes(16).toString("hex"), expiresAt: now() + pairingMs, api: checked.api };
    startTelegram(checked.token);
    pairingTimer = setTimeout(() => {
      if (creds.telegram) return;
      endPairing();
      stopReceiver("telegram");
      errors.telegram = PAIRING_EXPIRED;
    }, pairingMs);
    return { ok: true };
  }

  /**
   * Every Slack credential: their formats, then the bot token (auth.test), the app-level token (opening a Socket Mode
   * URL) and the member (opening a direct message), and finally a message there. Nothing is saved or started.
   */
  async function checkSlack(body: unknown, text: string): Promise<{ ok: true; slack: SlackCredentials } | Failure> {
    const botToken = field(body, "botToken");
    const appToken = field(body, "appToken");
    const userId = field(body, "userId").toUpperCase();
    if (!BOT_TOKEN_RE.test(botToken)) return fail(400, "The bot token starts with xoxb-. Find it under OAuth & Permissions.");
    if (!APP_TOKEN_RE.test(appToken)) return fail(400, "The app-level token starts with xapp-. Create it under Basic Information → App-Level Tokens.");
    if (!MEMBER_ID_RE.test(userId)) return fail(400, "A member ID looks like U0123ABCD. In Slack: your profile → ⋮ → Copy member ID.");
    const bot = skApi(botToken);
    try {
      const auth = await bot<{ team?: string }>("auth.test");
      await skApi(appToken)("apps.connections.open");
      const dm = await bot<{ channel?: { id?: string } }>("conversations.open", { users: userId });
      const dmChannel = dm.channel?.id;
      if (!dmChannel) return fail(502, "Slack didn’t open a direct message with you");
      const slack: SlackCredentials = { botToken, appToken, userId, dmChannel, team: auth.team || "Slack" };
      await slackChannel(bot, dmChannel).post({ text, rows: [] });
      return { ok: true, slack };
    } catch (e) {
      return fail(502, `Slack refused: ${errorText(e)}`);
    }
  }

  /** Other programs' Socket Mode connections to this app (a probe connection, not counted); undefined if Slack didn't say. */
  async function otherConnections(appToken: string): Promise<number | undefined> {
    try {
      const hello = await countConnections(skApi(appToken), { ...(deps.socket ? { socket: deps.socket } : {}) });
      const ours = hello.appId !== undefined && hello.appId === liveSlackApp && receivers.slack ? 1 : 0;
      return Math.max(0, hello.connections - 1 - ours);
    } catch {
      return undefined;
    }
  }

  async function connectSlack(body: unknown): Promise<{ ok: true } | Failure> {
    if (creds.slack) return fail(409, "Slack is already connected; disconnect it first");
    const checked = await checkSlack(body, CONNECTED_TEXT);
    if (!checked.ok) return checked;
    // Counted before Switchboard's own connection opens, so the warning shows with the answer; its hello confirms it.
    const others = await otherConnections(checked.slack.appToken);
    save({ ...creds, slack: checked.slack });
    delete errors.slack;
    if (others !== undefined) noteShared(others);
    startSlack(checked.slack);
    log(`sb: Slack connected (${checked.slack.team})`);
    return { ok: true };
  }

  /** Tests credentials before they are saved; answers what was checked. */
  async function check(kind: ChannelKind, body: unknown): Promise<{ ok: true; detail: string; warning?: string } | Failure> {
    if (kind === "telegram") {
      const checked = await checkTelegram(body);
      return checked.ok ? { ok: true, detail: telegramCheckedText(checked.username) } : checked;
    }
    const checked = await checkSlack(body, TEST_TEXT);
    if (!checked.ok) return checked;
    const others = await otherConnections(checked.slack.appToken);
    return { ok: true, detail: slackCheckedText(checked.slack.team), ...(others ? { warning: sharedSlackText(others) } : {}) };
  }

  function rawChannel(kind: ChannelKind): Channel | undefined {
    if (kind === "telegram") return creds.telegram ? telegramChannel(tgApi(creds.telegram.botToken), creds.telegram.chatId) : undefined;
    return creds.slack ? slackChannel(skApi(creds.slack.botToken), creds.slack.dmChannel) : undefined;
  }

  /** Records whether the app can be reached, so the dashboard can say when it can't. */
  function tracked(channel: Channel): Channel {
    const track = async <T>(call: Promise<T>): Promise<T> => {
      try {
        const result = await call;
        delete errors[channel.kind];
        return result;
      } catch (e) {
        noteError(channel.kind, errorText(e));
        throw e;
      }
    };
    return { kind: channel.kind, post: (message) => track(channel.post(message)), edit: (ref, message) => track(channel.edit(ref, message)), ...(channel.ask ? { ask: (prompt) => track(channel.ask!(prompt)) } : {}) };
  }

  function statusOf(kind: ChannelKind): IntegrationStatus {
    const error = { ...(errors[kind] ? { error: errors[kind] } : {}), ...(warnings[kind] ? { warning: warnings[kind] } : {}) };
    if (kind === "telegram" && creds.telegram) return { kind, state: "connected", account: `@${creds.telegram.botUsername}`, ...error };
    if (kind === "slack" && creds.slack) return { kind, state: "connected", account: creds.slack.team, ...error };
    if (kind === "telegram" && pairing) {
      return { kind, state: "pairing", account: `@${pairing.username}`, pairLink: `https://t.me/${pairing.username}?start=${pairing.code}`, pairExpiresAt: new Date(pairing.expiresAt).toISOString(), ...error };
    }
    return { kind, state: "disconnected", ...error };
  }

  const channel = (kind: ChannelKind): Channel | undefined => {
    const raw = rawChannel(kind);
    return raw && tracked(raw);
  };

  return {
    status: () => (["slack", "telegram"] as const).map(statusOf),
    connected: () => connectedKinds(creds),
    channel,
    connect(kind, body) {
      if (!isKind(kind)) return Promise.resolve(fail(404, "unknown integration"));
      return kind === "telegram" ? connectTelegram(body) : connectSlack(body);
    },
    check(kind, body) {
      return isKind(kind) ? check(kind, body) : Promise.resolve(fail(404, "unknown integration"));
    },
    disconnect(kind) {
      if (!isKind(kind)) return fail(404, "unknown integration");
      stopReceiver(kind);
      if (kind === "telegram") endPairing();
      delete errors[kind];
      delete warnings[kind];
      if (kind === "slack") liveSlackApp = undefined;
      if (creds[kind]) {
        const { [kind]: _gone, ...rest } = creds;
        save(rest);
        log(`sb: ${kind} disconnected`);
      }
      return { ok: true };
    },
    async test(kind) {
      if (!isKind(kind)) return fail(404, "unknown integration");
      const target = channel(kind);
      if (!target) return fail(409, "not connected");
      try {
        await target.post({ text: TEST_TEXT, rows: [] });
        return { ok: true };
      } catch (e) {
        return fail(502, `couldn’t send it: ${errorText(e)}`);
      }
    },
    start() {
      if (creds.telegram) startTelegram(creds.telegram.botToken);
      if (creds.slack) startSlack(creds.slack);
    },
    stop() {
      endPairing();
      stopReceiver("telegram");
      stopReceiver("slack");
    },
  };
}
