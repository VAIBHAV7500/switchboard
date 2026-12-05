import { statSync } from "node:fs";
import { getPath, isRecord, str } from "../core/json";
import { clip } from "../core/text";
import type { TurnDetails } from "../core/types";
import { readChunk, TOOL_OUTPUT_MAX, withToolOutputExcerpt } from "./ingest";
import { applyDetailsRecord, createDetailsState, resultText, subagentCalls, TOOL_ERROR_MAX, type DetailsState } from "./transcript";

export interface TimelineEvent {
  id: number;
  ts: string;
  event: string;
  payload: Record<string, unknown>;
}

interface Cache {
  offset: number;
  events: TimelineEvent[];
  state: DetailsState;
  prompts: Set<string>;
  stops: Set<string>;
  tools: Map<string, { name?: string; input?: unknown }>;
}

const cache = new Map<string, Cache>();
const fresh = (): Cache => ({ offset: 0, events: [], state: createDetailsState(), prompts: new Set(), stops: new Set(), tools: new Map() });

/** Forget all cached transcript data. */
export function resetTimelineCache(): void {
  cache.clear();
}

function apply(c: Cache, rec: Record<string, unknown>): void {
  if (rec.isSidechain === true) return;
  applyDetailsRecord(c.state, rec);
  const id = c.state.promptId;
  if (!id) return;
  const ts = str(rec, ["timestamp"]) ?? "";
  const emit = (event: string, payload: Record<string, unknown>) => c.events.push({ id: c.events.length + 1, ts, event, payload: { prompt_id: id, ...payload } });
  const content = getPath(rec, ["message", "content"]);
  const blocks = Array.isArray(content) ? content.filter(isRecord) : [];
  if (rec.type === "user") {
    for (const block of blocks) {
      if (block.type !== "tool_result") continue;
      const toolId = str(block, ["tool_use_id"]);
      const tool = toolId ? c.tools.get(toolId) : undefined;
      const error = block.is_error === true;
      const excerpt = withToolOutputExcerpt({ tool_response: rec.toolUseResult ?? resultText(block.content) }) as Record<string, unknown>;
      emit(error ? "PostToolUseFailure" : "PostToolUse", {
        ...(toolId ? { tool_use_id: toolId } : {}),
        ...(tool?.name ? { tool_name: tool.name } : {}),
        ...(tool?.input !== undefined ? { tool_input: tool.input } : {}),
        ...excerpt,
        ...(error ? { error: clip(resultText(block.content), TOOL_ERROR_MAX) } : {}),
        ...(typeof rec.toolDenialKind === "string" ? { blocked: true } : {}),
      });
    }
    const prompt = typeof content === "string" ? content : blocks.find((b) => b.type === "text" && typeof b.text === "string")?.text;
    const origin = isRecord(rec.origin) ? rec.origin : undefined;
    if (origin?.kind === "peer") {
      if (c.prompts.has(id)) return;
      const report = typeof origin.handbackReportText === "string" && origin.handbackReportText.length > 0 ? origin.handbackReportText : prompt;
      if (typeof report !== "string") return;
      c.prompts.add(id);
      emit("UserPromptSubmit", { prompt: report, report: true, ...(typeof origin.name === "string" ? { report_from: origin.name } : {}) });
      return;
    }
    if (rec.isMeta === true) return;
    if (typeof prompt !== "string") return;
    const stdout = prompt.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
    if (stdout) { emit("LocalCommandOutput", { output: clip(stdout[1]!.trim(), TOOL_OUTPUT_MAX) }); return; }
    if (/^\s*\[Request interrupted by user/.test(prompt)) { emit("Note", { message: "You interrupted Claude" }); return; }
    if (c.prompts.has(id)) return;
    const command = prompt.match(/<command-name>\s*([^<]+?)\s*<\/command-name>/);
    const args = prompt.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
    c.prompts.add(id);
    if (command) emit("UserPromptSubmit", { prompt: [command[1], args].filter(Boolean).join(" "), command: true });
    else emit("UserPromptSubmit", { prompt, ...(/^\s*<task-notification\b/.test(prompt) ? { notification: true } : {}) });
  } else if (rec.type === "assistant") {
    for (const block of blocks) {
      if (block.type !== "tool_use") continue;
      const toolId = str(block, ["id"]);
      const name = str(block, ["name"]);
      if (toolId) c.tools.set(toolId, { name, input: block.input });
      emit("PreToolUse", { ...(name ? { tool_name: name } : {}), ...(toolId ? { tool_use_id: toolId } : {}), ...(block.input !== undefined ? { tool_input: block.input } : {}) });
    }
  } else if (rec.type === "system") {
    if (rec.subtype === "turn_duration" && !c.stops.has(id)) {
      c.stops.add(id);
      emit("Stop", { duration_ms: rec.durationMs });
    } else if (rec.subtype === "away_summary" && typeof rec.content === "string") {
      emit("Recap", { message: rec.content.replace(/\s*\(turn off recaps in \/config\)\s*$/, "") });
    } else if (rec.subtype === "compact_boundary") emit("PreCompact", {});
  }
}

/** Incrementally parse a transcript into hook-shaped events and turn details. */
export function transcriptTimeline(path: string): { events: TimelineEvent[]; details: TurnDetails } {
  let size: number;
  try { size = statSync(path).size; } catch { cache.delete(path); return { events: [], details: createDetailsState().details }; }
  let entry = cache.get(path) ?? fresh();
  if (size < entry.offset) entry = fresh();
  cache.delete(path);
  cache.set(path, entry);
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  try {
    const chunk = readChunk(path, entry.offset);
    entry.offset = chunk.nextOffset;
    for (const line of chunk.text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const rec: unknown = JSON.parse(line);
        if (isRecord(rec)) apply(entry, rec);
      } catch { /* Ignore malformed records. */ }
    }
  } catch { cache.delete(path); return { events: [], details: createDetailsState().details }; }
  entry.state.details.agents = subagentCalls(path);
  return { events: entry.events, details: entry.state.details };
}

/** Select the most recent distinct prompt IDs and all their events. */
export function lastTurns(events: TimelineEvent[], n: number): { events: TimelineEvent[]; promptIds: string[]; hasOlder: boolean } {
  const ids = [...new Set(events.map((e) => e.payload.prompt_id).filter((id): id is string => typeof id === "string"))];
  const promptIds = n > 0 ? ids.slice(-n) : [];
  const selected = new Set(promptIds);
  return { events: events.filter((e) => selected.has(e.payload.prompt_id as string)), promptIds, hasOlder: ids.length > promptIds.length };
}
