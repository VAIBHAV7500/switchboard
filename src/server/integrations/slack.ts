/**
 * Slack for AFK mode: the Web API to post and edit direct messages, and Socket Mode (a WebSocket this computer
 * opens) to receive button presses, so Slack never has to reach this computer. Message text is plain_text.
 */
import { isRecord } from "../../core/json";
import { errorText, sleep, type Channel, type OutMessage } from "./channel";

export const SLACK_API = "https://slack.com/api";
const CALL_TIMEOUT_MS = 10_000;
export const RETRY_MS = 5_000;
/** After Slack asks for a reconnect (it refreshes Socket Mode connections every few hours). */
export const RECONNECT_MS = 1_000;
export const BOT_TOKEN_RE = /^xoxb-[A-Za-z0-9-]{10,250}$/;
export const APP_TOKEN_RE = /^xapp-[A-Za-z0-9-]{10,250}$/;
export const MEMBER_ID_RE = /^[UW][A-Z0-9]{2,20}$/;

export { SLACK_MANIFEST } from "../../core/slack-manifest";

export interface HttpDeps {
  fetch?: typeof fetch;
  apiBase?: string;
}

export class SlackError extends Error {}

export type SlackApi = <T>(method: string, body?: Record<string, unknown>) => Promise<T>;

/** Calls one Web API method with this token; throws a SlackError with Slack's error code (e.g. `invalid_auth`). */
export function slackApi(token: string, deps: HttpDeps = {}): SlackApi {
  const doFetch = deps.fetch ?? fetch;
  const base = deps.apiBase ?? SLACK_API;
  return async <T>(method: string, body: Record<string, unknown> = {}) => {
    let res: Response;
    try {
      res = await doFetch(`${base}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch (e) {
      throw new SlackError(`couldn’t reach Slack (${errorText(e).replaceAll(token, "<token>")})`);
    }
    const data: unknown = await res.json().catch(() => undefined);
    if (!isRecord(data) || data.ok !== true) throw new SlackError(isRecord(data) && typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
    return data as T;
  };
}

export interface SlackPress {
  data: string;
  userId: string;
  channel: string;
  ts: string;
  /** Where to send a reply only the presser sees (Slack's `response_url`). */
  responseUrl?: string;
  trigger?: string;
}

export interface SlackReplySubmission { userId: string; metadata: string; text: string }

export function parseReplySubmission(payload: unknown): SlackReplySubmission | undefined {
  if (!isRecord(payload) || payload.type !== "view_submission") return undefined;
  if (!isRecord(payload.user) || typeof payload.user.id !== "string" || !isRecord(payload.view)) return undefined;
  if (payload.view.callback_id !== "sb:reply" || typeof payload.view.private_metadata !== "string") return undefined;
  if (!isRecord(payload.view.state) || !isRecord(payload.view.state.values)) return undefined;
  const block = payload.view.state.values["sb-reply"];
  if (!isRecord(block) || !isRecord(block.text) || typeof block.text.value !== "string") return undefined;
  return { userId: payload.user.id, metadata: payload.view.private_metadata, text: block.text.value };
}

export interface SlackCommand {
  text: string;
  userId: string;
  channel: string;
  responseUrl?: string;
}

/** A /sb slash command; other apps' commands are left alone. */
export function parseSlashCommand(payload: unknown): SlackCommand | undefined {
  if (!isRecord(payload) || payload.command !== "/sb" || typeof payload.text !== "string" || typeof payload.user_id !== "string" || typeof payload.channel_id !== "string") return undefined;
  return { text: payload.text, userId: payload.user_id, channel: payload.channel_id, ...(typeof payload.response_url === "string" ? { responseUrl: payload.response_url } : {}) };
}

/** Switchboard's own buttons carry `sb:` data (message.ts); anything else belongs to another program using the same app. */
export const isOurs = (data: string) => data.startsWith("sb:");

/** A button press (`block_actions`) on one of Switchboard's messages. */
export function parseInteractive(payload: unknown): SlackPress | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions" || !isRecord(payload.user) || !Array.isArray(payload.actions) || !isRecord(payload.container)) return undefined;
  const action: unknown = payload.actions[0];
  const { id: userId } = payload.user;
  const { channel_id: channel, message_ts: ts } = payload.container;
  if (!isRecord(action) || typeof action.value !== "string" || typeof userId !== "string" || typeof channel !== "string" || typeof ts !== "string") return undefined;
  return { data: action.value, userId, channel, ts, ...(typeof payload.response_url === "string" ? { responseUrl: payload.response_url } : {}), ...(typeof payload.trigger_id === "string" ? { trigger: payload.trigger_id } : {}) };
}

/** What Socket Mode needs of a WebSocket (Bun's global one by default). */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

/** What Slack's hello says: how many Socket Mode connections the app has now (this one included), and which app it is. */
export interface Hello {
  connections: number;
  appId?: string;
}

export interface SocketOptions {
  socket?: SocketFactory;
  onError(message: string): void;
  /** Slack said hello: presses will arrive. More than one connection means other programs share the app. */
  onHello?(hello: Hello): void;
  retryMs?: number;
  reconnectMs?: number;
  onCommand?(command: SlackCommand): void;
  onReply?(reply: SlackReplySubmission): void;
}

function helloOf(msg: Record<string, unknown>): Hello {
  const info = isRecord(msg.connection_info) ? msg.connection_info : {};
  return { connections: typeof msg.num_connections === "number" ? msg.num_connections : 1, ...(typeof info.app_id === "string" ? { appId: info.app_id } : {}) };
}

const defaultSocket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;

/**
 * One connection's life. Slack spreads an app's traffic across every Socket Mode connection the app has, so this one also
 * receives other programs' events when the app is shared: only Switchboard's own button presses are acknowledged (at
 * once) and handed over. The rest are left unacknowledged, so Slack can still deliver them where they belong.
 */
function runSocket(url: string, onPress: (press: SlackPress) => void, opts: SocketOptions, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = (opts.socket ?? defaultSocket)(url);
    let hello = false;
    const close = () => ws.close();
    signal.addEventListener("abort", close, { once: true });
    ws.onmessage = (event) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isRecord(msg)) return;
      if (msg.type === "hello") {
        hello = true;
        opts.onHello?.(helloOf(msg));
      } else if (msg.type === "disconnect") {
        ws.close();
      } else if (msg.type === "slash_commands") {
        if (!isRecord(msg.payload) || msg.payload.command !== "/sb") return;
        if (typeof msg.envelope_id === "string") ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
        const command = parseSlashCommand(msg.payload);
        if (!command) return;
        try {
          opts.onCommand?.(command);
        } catch (e) {
          opts.onError(`a Slack command failed: ${errorText(e)}`);
        }
      } else if (msg.type === "interactive") {
        if (isRecord(msg.payload) && msg.payload.type === "view_submission" && isRecord(msg.payload.view) && msg.payload.view.callback_id === "sb:reply") {
          if (typeof msg.envelope_id === "string") ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
          const reply = parseReplySubmission(msg.payload);
          if (reply) {
            try { opts.onReply?.(reply); } catch (e) { opts.onError(`a Slack reply failed: ${errorText(e)}`); }
          }
          return;
        }
        const press = parseInteractive(msg.payload);
        if (!press || !isOurs(press.data)) return;
        if (typeof msg.envelope_id === "string") ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
        try {
          onPress(press);
        } catch (e) {
          opts.onError(`a Slack button press failed: ${errorText(e)}`);
        }
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      signal.removeEventListener("abort", close);
      resolve(hello);
    };
  });
}

/** Keeps a Socket Mode connection open until stopped, reconnecting when Slack asks or the connection drops. */
export function startSocket(appApi: SlackApi, onPress: (press: SlackPress) => void, opts: SocketOptions): { stop(): void } {
  const abort = new AbortController();
  void (async () => {
    while (!abort.signal.aborted) {
      let healthy = false;
      try {
        const { url } = await appApi<{ url: string }>("apps.connections.open");
        healthy = await runSocket(url, onPress, opts, abort.signal);
        if (!healthy && !abort.signal.aborted) opts.onError("Slack closed the connection before it was ready");
      } catch (e) {
        if (!abort.signal.aborted) opts.onError(errorText(e));
      }
      await sleep(healthy ? (opts.reconnectMs ?? RECONNECT_MS) : (opts.retryMs ?? RETRY_MS), abort.signal);
    }
  })();
  return { stop: () => abort.abort() };
}

/**
 * How many Socket Mode connections the app has, from a connection opened only to read Slack's hello (and closed at once).
 * The count includes this probe.
 */
export async function countConnections(appApi: SlackApi, opts: { socket?: SocketFactory; timeoutMs?: number } = {}): Promise<Hello> {
  const { url } = await appApi<{ url: string }>("apps.connections.open");
  return new Promise<Hello>((resolve, reject) => {
    const ws = (opts.socket ?? defaultSocket)(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new SlackError("Slack didn’t answer the connection check"));
    }, opts.timeoutMs ?? 10_000);
    ws.onmessage = (event) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isRecord(msg) || msg.type !== "hello") return;
      clearTimeout(timer);
      ws.close();
      resolve(helloOf(msg));
    };
    ws.onerror = () => {};
    ws.onclose = () => {};
  });
}

/** Only Slack's own reply endpoint (or the API server Switchboard was pointed at, in tests) is ever posted to. */
function replyAllowed(url: string, apiBase: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" && u.hostname === "hooks.slack.com") || u.origin === new URL(apiBase).origin;
  } catch {
    return false;
  }
}

/** A reply only the presser sees, under the message they pressed (for a press that changed nothing). */
export async function replyEphemeral(responseUrl: string, text: string, deps: HttpDeps = {}): Promise<void> {
  if (!replyAllowed(responseUrl, deps.apiBase ?? SLACK_API)) return;
  await (deps.fetch ?? fetch)(responseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
}

/** Slack reads `&`, `<` and `>` in the notification text as markup (links, mentions). */
const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function slackBlocks(message: OutMessage): unknown[] {
  // Rich formatting is a follow-up; plain_text cannot be misparsed.
  return [
    { type: "section", text: { type: "plain_text", text: message.text, emoji: false } },
    ...message.rows.map((row, r) => ({
      type: "actions",
      block_id: `sb-${r}`,
      elements: row.map((b, i) => ({ type: "button", action_id: `sb-${r}-${i}`, text: { type: "plain_text", text: b.label, emoji: false }, value: b.data, ...(b.style ? { style: b.style } : {}) })),
    })),
  ];
}

/** Posts to and edits the direct-message channel between the app and the person who connected it. */
export function slackChannel(api: SlackApi, dmChannel: string): Channel {
  return {
    kind: "slack",
    async ask(prompt) {
      if (!prompt.trigger) return undefined;
      await api("views.open", { trigger_id: prompt.trigger, view: {
        type: "modal", callback_id: "sb:reply", private_metadata: prompt.metadata,
        title: { type: "plain_text", text: (prompt.title ?? "Reply to session").slice(0, 24) },
        submit: { type: "plain_text", text: "Send" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: [
          { type: "section", text: { type: "plain_text", text: prompt.text.slice(0, 3000) } },
          { type: "input", block_id: "sb-reply", label: { type: "plain_text", text: "Reply" }, element: { type: "plain_text_input", action_id: "text", multiline: true, max_length: Math.max(1, Math.min(prompt.maxLength ?? 4000, 3000)), placeholder: { type: "plain_text", text: prompt.placeholder.slice(0, 150) } } },
        ],
      } });
      return undefined;
    },
    async post(message) {
      const sent = await api<{ channel: string; ts: string }>("chat.postMessage", { channel: dmChannel, text: escapeText(message.text), blocks: slackBlocks(message) });
      return { chat: sent.channel, id: sent.ts };
    },
    async edit(ref, message) {
      await api("chat.update", { channel: ref.chat, ts: ref.id, text: escapeText(message.text), blocks: slackBlocks(message) });
    },
  };
}
