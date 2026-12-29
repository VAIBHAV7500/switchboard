import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isRecord } from "../../core/json";
import type { RateLimitName, SessionState, StatusSample } from "../../core/types";

type Cursor = { offset: number; sample: StatusSample; lastRead: number; discarding?: boolean };
const cursors = new Map<string, Cursor>();
const cursorTtl = 60 * 60 * 1000;
const number = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const useful = (sample: StatusSample): boolean => !!(sample.model || sample.effort || (sample.context_window && Object.keys(sample.context_window).length) || (sample.rate_limits && Object.keys(sample.rate_limits).length));

/** Read only complete lines, leaving any partial line for the next poll. */
function readCompleteLines(path: string, offset: number, size: number, discarding = false): { lines: string[]; offset: number; discarding: boolean } {
  const limit = 4 * 1024 * 1024;
  const buf = Buffer.alloc(Math.min(size - offset, limit));
  const fd = openSync(path, "r");
  let bytes: number;
  try {
    bytes = readSync(fd, buf, 0, buf.length, offset);
  } finally {
    closeSync(fd);
  }
  const chunk = buf.subarray(0, bytes);
  let start = 0;
  if (discarding) {
    const newline = chunk.indexOf(10);
    if (newline < 0) return { lines: [], offset: offset + bytes, discarding: true };
    start = newline + 1;
    discarding = false;
  }
  const end = chunk.lastIndexOf(10);
  if (end < start) {
    if (start === 0 && bytes === limit) return { lines: [], offset: offset + bytes, discarding: true };
    return { lines: [], offset: offset + start, discarding };
  }
  return { lines: chunk.subarray(start, end).toString("utf8").split("\n"), offset: offset + end + 1, discarding };
}

function applyTurnContext(sample: StatusSample, payload: Record<string, unknown>): StatusSample {
  return { ...sample, ...(typeof payload.model === "string" ? { model: { id: payload.model } } : {}), ...(typeof payload.effort === "string" ? { effort: { level: payload.effort } } : {}) };
}

function windowName(minutes: number | undefined): RateLimitName | undefined {
  return minutes !== undefined && minutes >= 240 && minutes <= 360 ? "five_hour" : minutes !== undefined && minutes >= 9000 && minutes <= 11000 ? "seven_day" : undefined;
}

function applyTokenCount(sample: StatusSample, payload: Record<string, unknown>): StatusSample {
  const info = isRecord(payload.info) ? payload.info : {};
  const total = isRecord(info.total_token_usage) ? info.total_token_usage : {};
  const last = isRecord(info.last_token_usage) ? info.last_token_usage : {};
  const input = number(total.input_tokens);
  const output = number(total.output_tokens);
  const window = number(info.model_context_window);
  const occupancy = number(last.input_tokens);
  const cw = { ...sample.context_window, ...(input !== undefined ? { total_input_tokens: input } : {}), ...(output !== undefined ? { total_output_tokens: output } : {}), ...(window !== undefined ? { context_window_size: window } : {}), ...(window && occupancy !== undefined ? { used_percentage: occupancy / window * 100 } : {}) };
  const limits = isRecord(payload.rate_limits) ? payload.rate_limits : {};
  const rateLimits = { ...sample.rate_limits };
  for (const key of ["primary", "secondary"]) {
    const value = limits[key];
    if (!isRecord(value)) continue;
    const name = windowName(number(value.window_minutes));
    const used = number(value.used_percent);
    const resets = number(value.resets_at);
    if (name && used !== undefined) rateLimits[name] = { used_percentage: used, ...(resets !== undefined ? { resets_at: resets } : {}) };
  }
  return { ...sample, context_window: cw, rate_limits: rateLimits };
}

function applyLine(sample: StatusSample, line: string): StatusSample {
  try {
    const item: unknown = JSON.parse(line);
    if (!isRecord(item) || !isRecord(item.payload)) return sample;
    let next: StatusSample;
    if (item.type === "turn_context") next = applyTurnContext(sample, item.payload);
    else if (item.type === "event_msg" && item.payload.type === "token_count") next = applyTokenCount(sample, item.payload);
    else return sample;
    const time = typeof item.timestamp === "string" ? Date.parse(item.timestamp) : NaN;
    const timestamp = Number.isFinite(time) ? new Date(time).toISOString() : undefined;
    const hasLimits = item.type === "event_msg" && isRecord(item.payload.rate_limits);
    return { ...next, timestamp, ...(hasLimits ? { rate_limits_timestamp: timestamp } : {}) };
  } catch {
    // A malformed rollout line is ignored; later lines remain usable.
  }
  return sample;
}

/** Read complete rollout lines only. Counters in token_count are cumulative, so replay after restart is safe. */
export function readCodexUsage(session: SessionState): StatusSample | undefined {
  const now = Date.now();
  for (const [key, cursor] of cursors) if (now - cursor.lastRead >= cursorTtl) cursors.delete(key);
  const path = session.nativeTranscriptPath;
  if (!path) return undefined;
  try {
    const size = statSync(path).size;
    let cursor = cursors.get(path);
    if (!cursor || cursor.offset > size) cursor = { offset: 0, sample: { session_id: session.sessionId }, lastRead: now };
    cursor.lastRead = now;
    if (size === cursor.offset) return useful(cursor.sample) ? cursor.sample : undefined;
    const read = readCompleteLines(path, cursor.offset, size, cursor.discarding);
    const sample = read.lines.reduce(applyLine, cursor.sample);
    cursors.set(path, { offset: read.offset, sample, lastRead: now, discarding: read.discarding });
    return useful(sample) ? sample : undefined;
  } catch {
    const sample = cursors.get(path)?.sample;
    return sample && useful(sample) ? sample : undefined;
  }
}
