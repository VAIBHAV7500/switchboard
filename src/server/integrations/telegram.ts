/**
 * Telegram for AFK mode: the Bot API over HTTPS, with button presses fetched by long polling (getUpdates), so
 * nothing outside this computer ever connects to it. Messages are plain text plus server-computed entities (never parse_mode),
 * with inline keyboards.
 */
import { isRecord } from "../../core/json";
import { errorText, sleep, type Button, type Channel, type OutMessage } from "./channel";

export const TELEGRAM_API = "https://api.telegram.org";
/** Seconds Telegram holds a getUpdates request open when there is nothing to deliver. */
export const POLL_TIMEOUT_S = 30;
const CALL_TIMEOUT_MS = 10_000;
export const RETRY_MS = 5_000;
/** An empty answer sooner than this means the server isn't holding polls open: wait out the rest instead of asking again at once. */
export const MIN_EMPTY_POLL_MS = 1_000;
export const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;

export interface HttpDeps {
  fetch?: typeof fetch;
  /** Another Bot API server (tests, or a self-hosted one). */
  apiBase?: string;
}

export class TelegramError extends Error {}

export type TelegramApi = <T>(method: string, body?: Record<string, unknown>, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<T>;

/** Calls one Bot API method; throws a TelegramError with Telegram's own description. The token never appears in an error. */
export function telegramApi(token: string, deps: HttpDeps = {}): TelegramApi {
  const doFetch = deps.fetch ?? fetch;
  const base = deps.apiBase ?? TELEGRAM_API;
  const scrub = (text: string) => text.replaceAll(token, "<token>");
  return async <T>(method: string, body: Record<string, unknown> = {}, opts: { timeoutMs?: number; signal?: AbortSignal } = {}) => {
    const signals = [AbortSignal.timeout(opts.timeoutMs ?? CALL_TIMEOUT_MS), ...(opts.signal ? [opts.signal] : [])];
    let res: Response;
    try {
      res = await doFetch(`${base}/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.any(signals) });
    } catch (e) {
      throw new TelegramError(`couldn’t reach Telegram (${scrub(errorText(e))})`);
    }
    const data: unknown = await res.json().catch(() => undefined);
    if (!isRecord(data) || data.ok !== true) throw new TelegramError(scrub(isRecord(data) && typeof data.description === "string" ? data.description : `HTTP ${res.status}`));
    return data.result as T;
  };
}

export type TelegramEvent =
  /** `/start <code>`, sent by the pairing link. */
  | { kind: "start"; code: string; chatId: number; userId: number; isPrivate: boolean }
  | { kind: "text"; text: string; chatId: number; userId: number; isPrivate: boolean; replyTo?: number; sentAt?: number }
  | { kind: "press"; queryId: string; data: string; chatId: number; userId: number; messageId: number };

const START_RE = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{1,64})$/;
const num = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

export function parseUpdate(update: unknown): TelegramEvent | undefined {
  if (!isRecord(update)) return undefined;
  const { message, callback_query: query } = update;
  if (isRecord(message) && typeof message.text === "string" && isRecord(message.from) && isRecord(message.chat)) {
    const code = message.text.trim().match(START_RE)?.[1];
    const { id: userId } = message.from;
    const { id: chatId, type } = message.chat;
    if (!num(userId) || !num(chatId)) return undefined;
    if (code) return { kind: "start", code, chatId, userId, isPrivate: type === "private" };
    const replyTo = isRecord(message.reply_to_message) && num(message.reply_to_message.message_id) ? message.reply_to_message.message_id : undefined;
    return type === "private" ? { kind: "text", text: message.text, chatId, userId, isPrivate: true, ...(num(message.date) ? { sentAt: message.date * 1000 } : {}), ...(replyTo !== undefined ? { replyTo } : {}) } : undefined;
  }
  if (isRecord(query) && typeof query.id === "string" && typeof query.data === "string" && isRecord(query.from) && isRecord(query.message) && isRecord(query.message.chat)) {
    const { id: userId } = query.from;
    const { message_id: messageId } = query.message;
    const { id: chatId } = query.message.chat;
    return num(userId) && num(chatId) && num(messageId) ? { kind: "press", queryId: query.id, data: query.data, chatId, userId, messageId } : undefined;
  }
  return undefined;
}

export interface PollOptions {
  /** A failed poll (Telegram unreachable, a bad token, another program polling this bot…); polling retries after RETRY_MS. */
  onError(message: string): void;
  /** A poll that worked. */
  onOk?(): void;
  retryMs?: number;
  minEmptyPollMs?: number;
}

/** Long-polls for messages and button presses until stopped. Each update is confirmed (by offset) once handled. */
export function startPolling(api: TelegramApi, onEvent: (event: TelegramEvent) => void, opts: PollOptions): { stop(): void } {
  const abort = new AbortController();
  let offset = 0;
  void (async () => {
    while (!abort.signal.aborted) {
      try {
        const started = Date.now();
        const answer = await api<unknown[]>("getUpdates", { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ["message", "callback_query"] }, { timeoutMs: (POLL_TIMEOUT_S + 10) * 1000, signal: abort.signal });
        const updates = Array.isArray(answer) ? answer : [];
        opts.onOk?.();
        for (const update of updates) {
          if (isRecord(update) && num(update.update_id)) offset = Math.max(offset, update.update_id + 1);
          const event = parseUpdate(update);
          try {
            if (event) onEvent(event);
          } catch (e) {
            opts.onError(`a Telegram update failed: ${errorText(e)}`);
          }
        }
        const early = (opts.minEmptyPollMs ?? MIN_EMPTY_POLL_MS) - (Date.now() - started);
        if (updates.length === 0 && early > 0) await sleep(early, abort.signal);
      } catch (e) {
        if (abort.signal.aborted) break;
        opts.onError(errorText(e));
        await sleep(opts.retryMs ?? RETRY_MS, abort.signal);
      }
    }
  })();
  return { stop: () => abort.abort() };
}

const keyboard = (rows: Button[][]) => ({ inline_keyboard: rows.map((row) => row.map((b) => ({ text: b.label, callback_data: b.data }))) });
const entities = (message: OutMessage) => message.marks?.map((mark) => ({
  type: mark.kind === "code" && message.text.slice(mark.offset, mark.offset + mark.length).includes("\n") ? "pre" : mark.kind,
  offset: mark.offset,
  length: mark.length,
}));

/** Posts to and edits messages in the paired private chat. */
export function telegramChannel(api: TelegramApi, chatId: number): Channel {
  return {
    kind: "telegram",
    async ask(prompt) {
      const sent = await api<{ message_id: number }>("sendMessage", { chat_id: chatId, text: prompt.text, reply_markup: { force_reply: true, input_field_placeholder: prompt.placeholder.slice(0, 64) } });
      return { chat: String(chatId), id: String(sent.message_id) };
    },
    async post(message) {
      const sent = await api<{ message_id: number }>("sendMessage", { chat_id: chatId, text: message.text, ...(message.marks?.length ? { entities: entities(message) } : {}), ...(message.silent ? { disable_notification: true } : {}), ...(message.rows.length ? { reply_markup: keyboard(message.rows) } : {}) });
      return { chat: String(chatId), id: String(sent.message_id) };
    },
    async edit(ref, message) {
      try {
        await api("editMessageText", { chat_id: Number(ref.chat), message_id: Number(ref.id), text: message.text, ...(message.marks?.length ? { entities: entities(message) } : {}), reply_markup: keyboard(message.rows) });
      } catch (e) {
        // Editing a message into what it already says is an error to Telegram, and harmless.
        if (!/message is not modified/i.test(errorText(e))) throw e;
      }
    },
  };
}
