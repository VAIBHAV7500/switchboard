import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isRecord } from "../../core/json";
import type { SessionState, StatusSample } from "../../core/types";

type Cursor = { offset: number; sample: StatusSample };
const cursors = new Map<string, Cursor>();
const number = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const useful = (sample: StatusSample): boolean => !!(sample.model || sample.effort || (sample.context_window && Object.keys(sample.context_window).length) || (sample.rate_limits && Object.keys(sample.rate_limits).length));

/** Read complete rollout lines only. Counters in token_count are cumulative, so replay after restart is safe. */
export function readCodexUsage(session: SessionState): StatusSample | undefined {
  const path = (session as SessionState & { nativeTranscriptPath?: string }).nativeTranscriptPath;
  if (!path) return undefined;
  try {
    const size = statSync(path).size;
    let cursor = cursors.get(path);
    if (!cursor || cursor.offset > size) cursor = { offset: 0, sample: { session_id: session.sessionId } };
    if (size === cursor.offset) return useful(cursor.sample) ? cursor.sample : undefined;
    const buf = Buffer.alloc(size - cursor.offset);
    const fd = openSync(path, "r");
    let bytes: number;
    try { bytes = readSync(fd, buf, 0, buf.length, cursor.offset); } finally { closeSync(fd); }
    const end = buf.subarray(0, bytes).lastIndexOf(10);
    if (end < 0) return useful(cursor.sample) ? cursor.sample : undefined;
    let sample = cursor.sample;
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
      try {
        const item: unknown = JSON.parse(line);
        if (!isRecord(item) || !isRecord(item.payload)) continue;
        const p = item.payload;
        if (item.type === "turn_context") {
          sample = { ...sample, ...(typeof p.model === "string" ? { model: { id: p.model } } : {}), ...(typeof p.effort === "string" ? { effort: { level: p.effort } } : {}) };
        } else if (item.type === "event_msg" && p.type === "token_count") {
          const info = isRecord(p.info) ? p.info : {};
          const total = isRecord(info.total_token_usage) ? info.total_token_usage : {};
          const last = isRecord(info.last_token_usage) ? info.last_token_usage : {};
          const input = number(total.input_tokens), output = number(total.output_tokens), window = number(info.model_context_window), occupancy = number(last.input_tokens);
          const cw = { ...sample.context_window, ...(input !== undefined ? { total_input_tokens: input } : {}), ...(output !== undefined ? { total_output_tokens: output } : {}), ...(window !== undefined ? { context_window_size: window } : {}), ...(window && occupancy !== undefined ? { used_percentage: occupancy / window * 100 } : {}) };
          const limits = isRecord(p.rate_limits) ? p.rate_limits : {};
          const rateLimits = { ...sample.rate_limits };
          for (const key of ["primary", "secondary"]) {
            const value = limits[key];
            if (!isRecord(value)) continue;
            const minutes = number(value.window_minutes), used = number(value.used_percent), resets = number(value.resets_at);
            const name = minutes !== undefined && minutes >= 240 && minutes <= 360 ? "five_hour" : minutes !== undefined && minutes >= 9000 && minutes <= 11000 ? "seven_day" : undefined;
            if (name && used !== undefined) rateLimits[name] = { used_percentage: used, ...(resets !== undefined ? { resets_at: resets } : {}) };
          }
          sample = { ...sample, context_window: cw, rate_limits: rateLimits };
        }
      } catch { /* A malformed rollout line is ignored; later lines remain usable. */ }
    }
    cursors.set(path, { offset: cursor.offset + end + 1, sample });
    return useful(sample) ? sample : undefined;
  } catch { const sample = cursors.get(path)?.sample; return sample && useful(sample) ? sample : undefined; }
}
