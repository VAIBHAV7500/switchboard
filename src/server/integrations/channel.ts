/**
 * What a chat app must do for AFK mode: post a message with rows of buttons, edit it later, and hand over
 * presses from the person who connected it. Slack (slack.ts) and Telegram (telegram.ts) implement it.
 */
import type { ChannelKind } from "../../core/types";
import { clip } from "../../core/text";

/** Slack's section text (3000 characters) is the tighter of the two apps' limits. */
export const TEXT_MAX = 2900;

export interface Mark {
  offset: number;
  length: number;
  kind: "bold" | "code";
}

export type MessageLine = string | { text: string; code?: boolean; bold?: boolean };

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
  marks?: Mark[];
  silent?: boolean;
}

/** Keep only the parts of marks that remain in the text's retained prefix. */
export function clampMarks(marks: Mark[] | undefined, retained: number): Mark[] | undefined {
  return marks?.flatMap((mark) => {
    const length = Math.min(mark.length, retained - mark.offset);
    return length > 0 ? [{ ...mark, length }] : [];
  });
}

/** Join lines and retain formatting offsets in UTF-16 units, including after truncation. */
export function buildMessage(lines: readonly MessageLine[], rows: Button[][] = []): OutMessage {
  let text = "";
  const marks: Mark[] = [];
  for (const [i, line] of lines.entries()) {
    if (i) text += "\n";
    const part = typeof line === "string" ? line : line.text;
    if (typeof line !== "string" && part.length) {
      if (line.bold) marks.push({ offset: text.length, length: part.length, kind: "bold" });
      if (line.code) marks.push({ offset: text.length, length: part.length, kind: "code" });
    }
    text += part;
  }
  const retained = text.length > TEXT_MAX ? TEXT_MAX - 1 : text.length;
  const visibleMarks = clampMarks(marks, retained);
  return { text: clip(text, TEXT_MAX), rows, ...(visibleMarks?.length ? { marks: visibleMarks } : {}) };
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
  trigger?: string;
  done(note?: string, quiet?: boolean): void;
}

export interface Channel {
  readonly kind: ChannelKind;
  post(message: OutMessage): Promise<MessageRef>;
  edit(ref: MessageRef, message: OutMessage): Promise<void>;
  ask?(prompt: { text: string; placeholder: string; metadata: string; trigger?: string; title?: string; maxLength?: number }): Promise<MessageRef | undefined>;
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
