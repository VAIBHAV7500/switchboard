import type { SessionState, SessionStatus } from "./types";
import { oneLine } from "./text";
import { STATUS_DATA } from "./status";
import { descriptorFor } from "./harnesses";

export const LINE_MAX = 160;
/** Maximum readable plan length that may be approved from chat. */
export const PLAN_CHAT_MAX = 2400;
export const NOTIFY_FRESH_MS = 60_000;

/** Holds a code span's text aside while the markdown around it is stripped, so code keeps every character. */
const STASH = "\u0000";
const STASHED = /\u0000(\d+)\u0000/g;
/** Restore nested code placeholders as well as the outer span. */
function unstash(text: string, code: string[]): string {
  return text.replace(STASHED, (_, i: string) => unstash(code[Number(i)] ?? "", code));
}
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;
const TABLE_ROW = /^\s*\|(.*)\|\s*$/;
/** A thematic break (`---`, `* * *`) or a table's `|---|:--:|` rule: syntax with no words in it. */
const RULE = /^[\s|:]*(?:[-*_][\s|:]*){3,}$/;
/** Bold markers touch a word inside and a space or punctuation outside, so `2**8` and `src/**` keep theirs. */
const BOLD_OPEN = /(^|[\s([{"'])\*\*(?=[^\s*])/g;
const BOLD_CLOSE = /(?<=[^\s*])\*\*(?=$|[\s)\]}"'.,;:!?…])/g;
/** Already ends like a sentence or a lead-in, so the next line needs no full stop before it. */
const ENDS = /[.!?:;,…]["')\]]?$/;

interface Block {
  text: string;
  kind: "heading" | "item" | "text";
}

function block(line: string): Block {
  if (RULE.test(line)) return { text: "", kind: "text" };
  // Avoid pathological backtracking on unbounded transcript lines.
  const heading = line.length <= 1000 ? HEADING.exec(line) : null;
  if (heading) return { text: heading[1] ?? "", kind: "heading" };
  const row = TABLE_ROW.exec(line);
  if (row) return { text: (row[1] ?? "").split("|").map((cell) => cell.trim()).filter(Boolean).join(" · "), kind: "item" };
  const item = LIST_ITEM.exec(line);
  if (item) return { text: item[1] ?? "", kind: "item" };
  return { text: line.replace(/^\s*>\s?/, ""), kind: "text" };
}

/** Links and images keep their text; bold and stray backticks (a cut can leave one) go. Single `*` and `_` stay: `a * b`, snake_case. */
function inline(text: string, keepLinks = false): string {
  // Link text excludes `[`, so a run of unmatched brackets is scanned once, not once per bracket.
  return text.replace(/!?\[([^\[\]]*)\]\(([^)\s\[]{0,2048})\)/g, (_, label: string, url: string) => keepLinks ? `${label}${label ? " " : ""}(${url})` : label).replace(BOLD_OPEN, "$1").replace(BOLD_CLOSE, "").replaceAll("`", "").trim();
}

/** How a line runs into the next once its line break is gone: items stay a list, and a bare heading or last item ends a sentence. */
function joint(line: Block, next: Block | undefined): string {
  if (!next) return "";
  if (line.kind === "text" || ENDS.test(line.text)) return " ";
  return line.kind === "item" && next.kind === "item" ? " · " : ". ";
}

/**
 * Claude's markdown as plain words, for text that can't render it: a card's line, its accessible name, the
 * notification and other short excerpts. Strip before clipping, so markers never use up the line or get cut in half.
 */
export function plainText(markdown: string | undefined): string {
  const code: string[] = [];
  const stash = (body: string) => `${STASH}${code.push(body.replace(/\s+/g, " ").trim()) - 1}${STASH}`;
  const source = (markdown ?? "")
    .replaceAll(STASH, "")
    .replace(/```[^\n`]*\n?([\s\S]*?)(?:```|$)/g, (_, body: string) => stash(body))
    .replace(/`([^`\n]+)`/g, (_, body: string) => stash(body));
  const blocks = source
    .split("\n")
    .map(block)
    .map((b) => ({ ...b, text: inline(b.text) }))
    .filter((b) => b.text);
  const joined = blocks.map((b, i) => b.text + joint(b, blocks[i + 1])).join("");
  return unstash(joined, code).replace(/\s+/g, " ").trim();
}

/** Markdown as readable multiline text for chat messages. Code keeps its contents verbatim. */
export function readableText(markdown: string | undefined, options: { keepLinks?: boolean } = {}): string {
  const code: string[] = [];
  const stash = (body: string) => `${STASH}${code.push(body) - 1}${STASH}`;
  const source = (markdown ?? "")
    .replaceAll(STASH, "")
    .replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, (_, info: string, body: string) => stash([options.keepLinks ? info : "", body.replace(/\n$/, "")].filter(Boolean).join("\n")))
    .replace(/`([^`\n]+)`/g, (_, body: string) => stash(body));
  const lines = source.split("\n").map((line) => {
    if (RULE.test(line)) return "";
    const item = LIST_ITEM.exec(line);
    if (item) {
      const number = /^\s*(\d{1,3}[.)])\s+/.exec(line)?.[1];
      return `${number ?? "•"} ${inline(item[1] ?? "", options.keepLinks)}`;
    }
    return inline(block(line).text, options.keepLinks);
  });
  return unstash(lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), code);
}

/**
 * How a session ended, in words. Reasons come from Claude's SessionEnd hook, the server's liveness
 * check and `superseded:<source>` (a /clear or resume in the same process). Unknown codes stay hidden.
 */
const ENDED_TEXT: Record<string, string> = {
  prompt_input_exit: "Exited",
  clear: "Cleared with /clear",
  "superseded:clear": "Cleared with /clear",
  "superseded:resume": "Resumed in a new session",
  logout: "Logged out",
  process_exited: "Process exited",
  pid_reused: "Process exited",
  stale: "Stopped reporting",
  closed: "Closed from the dashboard",
};

export function endedText(reason: string | undefined): string {
  if (!reason) return "Ended";
  return ENDED_TEXT[reason] ?? (reason.startsWith("superseded:") ? "Continued in a new session" : "Ended");
}

/** The one line a card shows under the status badge. */
export function cardLine(s: SessionState): string {
  switch (s.status) {
    case "needs_approval":
      return oneLine(s.pendingPermission?.summary ?? "Approval needed");
    case "error":
      return oneLine(plainText(s.lastMessage) || "The last turn failed");
    case "waiting_for_input": {
      const said = plainText(s.lastMessage);
      return said ? `Done: ${oneLine(said, LINE_MAX - 6)}` : "Waiting for your next message";
    }
    case "background":
      return oneLine(plainText(s.lastMessage) || `${descriptorFor(s).shortLabel} continues when its background work finishes`);
    case "working":
      return oneLine(s.narration ?? s.currentActivity ?? s.currentPrompt ?? "Working");
    case "compacting":
      return "Compacting context";
    case "ended":
      return endedText(s.endReason);
    default:
      return oneLine(s.title ?? "Ready");
  }
}

/** Shared notification rule: entered a watched status, recently (so a restart's backfill is ignored). */
export function isFreshTransition(prev: SessionStatus | undefined, next: SessionState, notifyOn: SessionStatus[], nowMs: number): boolean {
  if (prev === next.status || !notifyOn.includes(next.status)) return false;
  return nowMs - Date.parse(next.statusTs) <= NOTIFY_FRESH_MS;
}

export function notificationText(s: SessionState): { title: string; body: string } {
  return { title: `${s.project || `${descriptorFor(s).shortLabel} session`} · ${STATUS_DATA[s.status].label}`, body: oneLine(cardLine(s), 200) };
}

/** A tool's input as readable text: strings as they are, anything else as indented JSON. */
export function inputText(input: unknown): string {
  if (typeof input === "string") return input;
  return JSON.stringify(input, null, 2) ?? "";
}

/** Zero-width and direction-changing characters: they can make the shown command differ from the real one. */
export const INVISIBLE_RE = /[\p{Cf}\u{E0000}-\u{E007F}\u115F\u1160\u3164\uFFA0]/gu;


/** Shows invisible and direction-changing characters as visible ⟨U+XXXX⟩ markers. */
export function revealInvisible(text: string): string {
  return text.replace(INVISIBLE_RE, (c) => `⟨U+${c.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

/** Detect characters that are visually hidden or change text direction. */
export const hasInvisible = (text: string): boolean => new RegExp(INVISIBLE_RE.source, "u").test(text);
