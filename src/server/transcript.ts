/**
 * Transcript tailer: reads new lines of a Claude Code transcript (append-only JSONL) for the session's
 * title (`ai-title`, `/rename`'s `custom-title`) and Claude's latest sentence to the user (its narration).
 * The format is Claude Code's own: anything unrecognised is skipped and leaves the field unset.
 */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { SESSION_NAME_MAX } from "../core/story";
import { getPath, isRecord, str } from "../core/json";
import { notificationEnds } from "../core/background";
import { clip, oneLine } from "../core/text";
import type { SaidText, TurnDetails } from "../core/types";
import { plainText } from "../core/presentation";

/** One read never takes more than this; a first read of a big transcript starts this far from the end. */
export const TRANSCRIPT_READ_MAX = 256 * 1024;
export const NARRATION_MAX = 200;
export const TITLE_MAX = SESSION_NAME_MAX;

export interface TranscriptScan {
  offset: number;
  aiTitle?: string;
  customTitle?: string;
  narration?: string;
  narrationTs?: string;
  /** Main-thread tool calls after the narration in this scan (or in the whole scan, when it found no narration). */
  toolsSince: number;
  killedTasks: Array<{ id: string; ts?: string }>;
}

const NEWLINE = 0x0a;

/** Complete lines from `offset`, at most `max` bytes. A file that shrank is read from 0; a first read of a big file drops its first partial line. */
function readLines(path: string, offset: number | undefined, max: number): { text: string; offset: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const from = offset === undefined ? Math.max(0, size - max) : offset > size ? 0 : offset;
    const length = Math.min(size - from, max);
    if (length <= 0) return { text: "", offset: from };
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, from);
    const end = buf.lastIndexOf(NEWLINE);
    // A single line longer than the cap is skipped rather than read forever.
    if (end < 0) return { text: "", offset: length === max ? from + length : from };
    const begin = offset === undefined && from > 0 ? buf.indexOf(NEWLINE) + 1 : 0;
    return { text: buf.subarray(begin, end + 1).toString("utf8"), offset: from + end + 1 };
  } finally {
    closeSync(fd);
  }
}

/** A sentence ends at . ! or ? followed by whitespace. A first sentence too short to say much keeps going to the next. */
const SENTENCE_END = /[.!?]\s/g;
export const SENTENCE_MIN = 40;

export function firstSentence(text: string): string {
  for (const m of text.matchAll(SENTENCE_END)) {
    const end = (m.index ?? 0) + 1;
    if (end >= SENTENCE_MIN) return text.slice(0, end);
  }
  return text;
}

/** Text blocks and non-empty thinking updates are visible to the user. */
function visibleText(rec: Record<string, unknown>, block: unknown): string | undefined {
  if (str(block, ["type"]) === "text") return str(block, ["text"]) ?? "";
  if (str(block, ["type"]) !== "thinking" || rec.thinkingDisplay !== "updates") return undefined;
  const text = str(block, ["thinking"]);
  return text?.trim() ? text : undefined;
}

/** The last non-empty visible block of an assistant message. */
function assistantText(rec: Record<string, unknown>): string | undefined {
  const content = getPath(rec, ["message", "content"]);
  if (!Array.isArray(content)) return undefined;
  for (let i = content.length - 1; i >= 0; i--) {
    const block: unknown = content[i];
    const visible = visibleText(rec, block);
    if (visible === undefined) continue;
    // Plain words before the cut, while line breaks still show where a heading or list item ends.
    const flat = oneLine(plainText(visible), Number.MAX_SAFE_INTEGER, true);
    const text = flat && oneLine(firstSentence(flat), NARRATION_MAX, true);
    if (text) return text;
  }
  return undefined;
}

function toolCalls(rec: Record<string, unknown>): number {
  const content = getPath(rec, ["message", "content"]);
  return Array.isArray(content) ? content.filter((b: unknown) => str(b, ["type"]) === "tool_use").length : 0;
}

function applyLine(scan: TranscriptScan, line: string): void {
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(rec) || rec.isSidechain === true) return;
  if (rec.type === "queue-operation" && rec.operation === "enqueue") {
    const content = str(rec, ["content"]);
    const ts = str(rec, ["timestamp"]);
    // Completed and failed notifications also reach the hook; consuming them here could alert before it arrives.
    if (content && (!ts || Number.isFinite(Date.parse(ts)))) for (const end of notificationEnds(content)) if (end.status === "killed") scan.killedTasks.push({ id: end.id, ts });
  }
  if (rec.type === "ai-title") scan.aiTitle = oneLine(str(rec, ["aiTitle"]), TITLE_MAX, true) ?? scan.aiTitle;
  else if (rec.type === "custom-title") scan.customTitle = oneLine(str(rec, ["customTitle"]), TITLE_MAX, true) ?? scan.customTitle;
  else if (rec.type === "assistant") {
    const text = assistantText(rec);
    if (text) Object.assign(scan, { narration: text, narrationTs: str(rec, ["timestamp"]), toolsSince: 0 });
    scan.toolsSince += toolCalls(rec);
  }
}

/** Scan new lines past `offset` (undefined: a first scan, which reads the tail). Missing file: nothing found. */
export function scanTranscript(path: string, offset?: number, max = TRANSCRIPT_READ_MAX): TranscriptScan {
  if (!existsSync(path)) return { offset: offset ?? 0, toolsSince: 0, killedTasks: [] };
  const { text, offset: next } = readLines(path, offset, max);
  const scan: TranscriptScan = { offset: next, toolsSince: 0, killedTasks: [] };
  for (const line of text.split("\n")) if (line.trim()) applyLine(scan, line);
  return scan;
}

/**
 * How much of the transcript's tail the per-turn details read, and how much of each text and tool error is kept.
 * Texts are kept whole: the Activity tab's Read more shows them in full, and the hook's copy is cut at 2,000 chars.
 * REPLY_MAX only guards against a runaway message (Claude's longest, 32K output tokens, is about 128K chars).
 */
export const REPLIES_READ_MAX = 4 * 1024 * 1024;
export const REPLY_MAX = 128 * 1024;
export const TOOL_ERROR_MAX = 2000;

/** The complete lines of the file's last `max` bytes. */
export function readTail(path: string, max: number): string {
  return readLines(path, undefined, max).text;
}

/** Every visible block of an assistant message, joined. */
function fullText(rec: Record<string, unknown>): string | undefined {
  const content = getPath(rec, ["message", "content"]);
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((b: unknown) => visibleText(rec, b))
    .filter((text): text is string => text !== undefined)
    .join("\n")
    .trim();
  return text || undefined;
}


function parseRecord(line: string): Record<string, unknown> | undefined {
  if (!line.trim()) return undefined;
  try {
    const rec: unknown = JSON.parse(line);
    return isRecord(rec) ? rec : undefined;
  } catch {
    return undefined;
  }
}

function blocksOf(rec: Record<string, unknown>, type: string): unknown[] {
  const content = getPath(rec, ["message", "content"]);
  return Array.isArray(content) ? content.filter((b: unknown) => str(b, ["type"]) === type) : [];
}

/** A tool result's text: a plain string, or its text blocks joined. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((b: unknown) => str(b, ["text"]) ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** Tool results that were errors, by tool_use id. A `toolDenialKind` on the record means a hook or permission rule blocked the call. */
function addErrors(errors: TurnDetails["errors"], rec: Record<string, unknown>): void {
  const blocked = typeof rec.toolDenialKind === "string";
  for (const b of blocksOf(rec, "tool_result")) {
    const id = str(b, ["tool_use_id"]);
    const text = getPath(b, ["is_error"]) === true ? resultText(getPath(b, ["content"])) : "";
    if (id && text) errors[id] = { text: clip(text, TOOL_ERROR_MAX), blocked };
  }
}

const SUBAGENT_META = /^agent-([\w-]{1,200})\.meta\.json$/;
const TOOL_USE_ID = /^[\w-]{1,200}$/;

function metaToolUseId(path: string): string | undefined {
  try {
    const id = str(JSON.parse(readFileSync(path, "utf8")), ["toolUseId"]);
    return id && TOOL_USE_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Agent call (tool_use id) that started each subagent, by agent id. Claude Code writes
 * `<session>/subagents/agent-<id>.meta.json` beside the transcript with the call's `toolUseId`; no folder, no links.
 */
export function subagentCalls(transcriptPath: string): Record<string, string> {
  const dir = join(transcriptPath.replace(/\.jsonl$/, ""), "subagents");
  const calls: Record<string, string> = {};
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return calls;
  }
  for (const name of names) {
    const agentId = SUBAGENT_META.exec(name)?.[1];
    const toolUseId = agentId ? metaToolUseId(join(dir, name)) : undefined;
    if (agentId && toolUseId) calls[agentId] = toolUseId;
  }
  return calls;
}

/** Mutable state for the shared per-record details reducer. */
export interface DetailsState {
  details: TurnDetails;
  promptId?: string;
  waiting: SaidText[];
}

/** Start collecting transcript details. */
export function createDetailsState(): DetailsState {
  return { details: { replies: {}, said: {}, errors: {}, agents: {} }, waiting: [] };
}

/** Apply one parsed transcript record to the turn details. */
export function applyDetailsRecord(state: DetailsState, rec: Record<string, unknown>): void {
  if (rec.isSidechain === true) return;
  if (rec.type === "user") {
    const id = str(rec, ["promptId"]);
    if (id && id !== state.promptId) state.waiting = [];
    state.promptId = id ?? state.promptId;
    addErrors(state.details.errors, rec);
    return;
  }
  if (rec.type !== "assistant" || !state.promptId) return;
  const text = fullText(rec);
  if (text) {
    const said: SaidText = { text: clip(text, REPLY_MAX) };
    state.details.replies[state.promptId] = said.text;
    (state.details.said[state.promptId] ??= []).push(said);
    state.waiting.push(said);
  }
  const call = blocksOf(rec, "tool_use").map((b) => str(b, ["id"])).find(Boolean);
  if (!call) return;
  for (const s of state.waiting) s.before = call;
  state.waiting = [];
}

/**
 * Read the transcript tail for what it adds to each turn: Claude's last reply and everything it wrote (each text tied
 * to the tool call it led into), keyed by prompt id; tool errors by tool_use id; and the Agent call behind each
 * subagent. User records (prompts and tool results) carry `promptId`; the assistant records after one belong to that
 * turn. Subagent (sidechain) lines are skipped.
 */
export function turnDetails(path: string, max = REPLIES_READ_MAX): TurnDetails {
  const state = createDetailsState();
  if (!existsSync(path)) return state.details;
  for (const line of readLines(path, undefined, max).text.split("\n")) {
    const rec = parseRecord(line);
    if (rec) applyDetailsRecord(state, rec);
  }
  state.details.agents = subagentCalls(path);
  return state.details;
}
