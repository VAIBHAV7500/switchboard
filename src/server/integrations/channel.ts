/**
 * What a chat app must do for AFK mode: post a message with rows of buttons, edit it later, and hand over
 * presses from the person who connected it. Slack (slack.ts) and Telegram (telegram.ts) implement it.
 */
import type { ChannelKind } from "../../core/types";

export interface Button {
  label: string;
  /** Sent back on a press: see encodeAction. */
  data: string;
  style?: "primary" | "danger";
}

export interface OutMessage {
  text: string;
  /** Rows of buttons; none once a request is settled. */
  rows: Button[][];
}

/** A sent message, to edit later: the chat (or channel) and the message's id (or Slack timestamp). */
export interface MessageRef {
  chat: string;
  id: string;
}

/**
 * A button press from the paired person. `done` must be called once: Telegram shows `note` briefly; Slack shows it to the
 * presser only, unless `quiet` (the press settled the request, and the edited message already says so).
 */
export interface Press {
  data: string;
  ref: MessageRef;
  done(note?: string, quiet?: boolean): void;
}

export interface Channel {
  readonly kind: ChannelKind;
  post(message: OutMessage): Promise<MessageRef>;
  edit(ref: MessageRef, message: OutMessage): Promise<void>;
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Resolves after `ms`, or at once when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
