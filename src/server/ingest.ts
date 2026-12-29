/**
 * Exactly-once spool tailer: reads complete lines past the stored byte offset of each
 * spool file, applies them to session state, and commits events + state + offset in one transaction.
 */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { str, isRecord } from "../core/json";
import { closeTasks, expireTasks, settleStatus } from "../core/background";
import { applyEvent } from "../core/state";
import { stopRunning } from "../core/subagents";
import type { Approval, SessionState, SpoolRecord } from "../core/types";
import { applyApprovalRecord } from "./approvals";
import type { Store } from "./db";
import { realEnrich, type Enricher } from "./enrich";
import { adapterFor, adapterForRecord } from "../harness/registry";
import { applyStatusRecord } from "./usage";

export interface IngestResult {
  lines: number;
  applied: number;
  skipped: number;
  changed: string[];
  /** A statusline sample changed cost, context or quota figures. */
  usageChanged: boolean;
  /** Permission requests a hook started or stopped waiting on. */
  approvals: Approval[];
  hookEvents: number;
}

export interface Chunk {
  text: string;
  start: number;
  nextOffset: number;
}

const NEWLINE = 0x0a;
/** Events that may move a session to another folder: its git branch and repository are looked up again. */
const GIT_EVENTS = new Set(["SessionStart", "CwdChanged"]);

interface GitInfo {
  branch?: string;
  repo?: string;
}

/** Read complete lines from `offset` (reset to 0 if the file shrank). A trailing partial line is left. */
export function readChunk(path: string, offset: number): Chunk {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = size < offset ? 0 : offset;
    const length = size - start;
    if (length <= 0) return { text: "", start, nextOffset: start };
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, start);
    const lastNewline = buf.lastIndexOf(NEWLINE);
    if (lastNewline < 0) return { text: "", start, nextOffset: start };
    return { text: buf.subarray(0, lastNewline + 1).toString("utf8"), start, nextOffset: start + lastNewline + 1 };
  } finally {
    closeSync(fd);
  }
}

export function parseRecord(line: string): SpoolRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.ts !== "string") return undefined;
    return parsed as unknown as SpoolRecord;
  } catch {
    return undefined;
  }
}

function parseLines(text: string): { records: SpoolRecord[]; lines: number; skipped: number } {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const records = lines.map(parseRecord).filter((r): r is SpoolRecord => r !== undefined);
  return { records, lines: lines.length, skipped: lines.length - records.length };
}

function spoolFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
}

function safe(lookup: () => string | undefined): string | undefined {
  try {
    return lookup();
  } catch {
    return undefined;
  }
}

function gitInfo(cwd: string, enrich: Enricher): GitInfo {
  return { branch: safe(() => enrich.gitBranch(cwd)), repo: safe(() => enrich.gitRepo?.(cwd)) };
}

function lookupGit(records: SpoolRecord[], enrich: Enricher): Map<string, GitInfo> {
  const found = new Map<string, GitInfo>();
  for (const rec of records) {
    const cwd = str(rec.payload, ["cwd"]);
    const event = str(rec.payload, ["hook_event_name"]) ?? "";
    if (!cwd || !GIT_EVENTS.has(event) || found.has(cwd)) continue;
    found.set(cwd, gitInfo(cwd, enrich));
  }
  return found;
}

/**
 * Sessions stored before repositories were recorded get theirs once at server start, one lookup per folder.
 * Only sessions the dashboard can show (live, or ended since `endedSinceIso`). Returns the ids that changed.
 */
export function backfillRepos(store: Store, enrich: Enricher, endedSinceIso: string): string[] {
  if (!enrich.gitRepo) return [];
  const repos = new Map<string, string | undefined>();
  const changed: string[] = [];
  for (const s of store.listSessions({ endedSinceIso })) {
    if (s.repoRoot || !s.cwd) continue;
    if (!repos.has(s.cwd)) repos.set(s.cwd, safe(() => enrich.gitRepo?.(s.cwd)));
    const repo = repos.get(s.cwd);
    if (!repo) continue;
    store.putSession({ ...s, repoRoot: repo });
    changed.push(s.sessionId);
  }
  return changed;
}

/** End every other live session of the same claude process; link the newest one as previous. */
function supersede(store: Store, next: SessionState, rec: SpoolRecord, changed: Set<string>): SessionState {
  if (next.pid === undefined || adapterFor(next).identity !== "pid") return next;
  const source = str(rec.payload, ["source"]) ?? "startup";
  let previousSessionId = next.previousSessionId;
  for (const other of store.liveByPid(next.pid)) {
    if (other.sessionId === next.sessionId || adapterFor(other).identity !== "pid") continue;
    store.putSession({
      ...stopRunning(other, rec.ts),
      status: "ended",
      statusTs: rec.ts,
      endedAt: rec.ts,
      endReason: `superseded:${source}`,
      pendingPermission: undefined,
      currentActivity: undefined,
    });
    changed.add(other.sessionId);
    previousSessionId = other.sessionId;
  }
  if (!previousSessionId && source === "clear") {
    const start = Date.parse(rec.ts);
    const recent = store.listSessions({ all: true }).filter((s) => s.sessionId !== next.sessionId && adapterFor(s).identity === "pid" && s.pid === next.pid && s.endReason === "clear" && s.endedAt && start - Date.parse(s.endedAt) >= 0 && start - Date.parse(s.endedAt) <= 10_000)
      .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))[0];
    previousSessionId = recent?.sessionId;
  }
  // A /clear in the same process continues the same work: it stays in the group it was moved to.
  if (previousSessionId && previousSessionId !== next.previousSessionId) store.inheritGroup(previousSessionId, next.sessionId);
  return previousSessionId ? { ...next, previousSessionId } : next;
}

/** How far up the process tree to look for a parent session (claude → shell → wrapper → … → claude). */
export const PARENT_HOPS = 8;

/** An agent that runs `claude` (Bash, a wrapper script, a hook) makes a child session: its nearest ancestor claude with a live session. */
function findParent(store: Store, s: SessionState, enrich: Enricher): string | undefined {
  if (s.pid === undefined || adapterFor(s).identity !== "pid" || !enrich.parentPid) return undefined;
  let pid = s.pid;
  for (let hop = 0; hop < PARENT_HOPS; hop++) {
    let up: number | undefined;
    try {
      up = enrich.parentPid(pid);
    } catch {
      return undefined;
    }
    if (up === undefined || up <= 1 || up === pid) return undefined;
    const owner = store.liveByPid(up).find((o) => o.sessionId !== s.sessionId && adapterFor(o).identity === "pid");
    if (owner) return owner.sessionId;
    pid = up;
  }
  return undefined;
}

/** Statusline samples feed the cost tables only: no events row, no state-machine step, never a new session. */
function applyStatus(store: Store, rec: SpoolRecord, changed: Set<string>, acc: IngestResult): boolean {
  const applied = applyStatusRecord(store, rec);
  if (!applied) return false;
  acc.usageChanged = true;
  if (store.getSession(applied.sessionId)) changed.add(applied.sessionId);
  return true;
}

/** The Activity tab shows a tool's output; only this much of it is kept. */
export const TOOL_OUTPUT_MAX = 4000;

/**
 * A file edit's response (Edit, MultiEdit, Write) as a unified diff: its hunks, or a new file's content as added lines.
 * The rest (the whole old file, the old and new strings already in the input) is left out.
 */
function patchText(response: Record<string, unknown>): string {
  const hunks = (response.structuredPatch as unknown[]).filter(isRecord);
  if (hunks.length) {
    const lines = (h: Record<string, unknown>) => (Array.isArray(h.lines) ? h.lines.filter((l) => typeof l === "string") : []);
    return hunks.map((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...lines(h)].join("\n")).join("\n");
  }
  const content = response.type === "create" && typeof response.content === "string" ? response.content.replace(/\n$/, "") : "";
  const added = content ? content.split("\n") : [];
  return added.length ? [`@@ -0,0 +1,${added.length} @@`, ...added.map((l) => `+${l}`)].join("\n") : "";
}

/** A tool's response as text: Bash's stdout and stderr, MCP's text blocks, a file edit's patch, a plain string; undefined for any other shape. */
function outputText(response: unknown): string | undefined {
  if (typeof response === "string") return response;
  if (Array.isArray(response) && response.every((b) => typeof str(b, ["text"]) === "string")) return response.map((b) => str(b, ["text"])).join("\n");
  if (isRecord(response) && (typeof response.stdout === "string" || typeof response.stderr === "string")) {
    return [response.stdout, response.stderr].filter((t) => typeof t === "string" && t).join("\n");
  }
  if (isRecord(response) && Array.isArray(response.structuredPatch)) return patchText(response);
  return undefined;
}

/** Strings past `chars` and arrays past `items` cut short, each saying how much went: "…[+N chars]" (as the hook does), "…[+N items]". */
function shortened(value: unknown, chars: number, items: number): unknown {
  if (typeof value === "string") return value.length > chars ? `${value.slice(0, chars)}…[+${value.length - chars} chars]` : value;
  if (Array.isArray(value)) {
    const kept = value.slice(0, items).map((v) => shortened(v, chars, items));
    return value.length > items ? [...kept, `…[+${value.length - items} items]`] : kept;
  }
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shortened(v, chars, items)]));
  return value;
}

/** The largest n in lo..hi that fits, searching as if fitting only gets harder as n grows; only an n that was tried and fit is returned. */
function largestFitting(lo: number, hi: number, fits: (n: number) => boolean): number | undefined {
  if (!fits(lo)) return undefined;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Strings up to this long (paths, URLs, titles) stay whole until arrays have been shortened. */
const KEEP_CHARS = 200;

/**
 * A structured response as JSON of at most `max` characters that still parses, so the Activity tab can read its fields:
 * the longest strings are shortened first, then long arrays. Undefined when even that doesn't fit.
 */
export function fittedJson(value: unknown, max: number): string | undefined {
  const json = (chars: number, items: number) => JSON.stringify(shortened(value, chars, items)) ?? "";
  const whole = json(Infinity, Infinity);
  if (whole.length <= max) return whole;
  const chars = largestFitting(KEEP_CHARS, max, (n) => json(n, Infinity).length <= max);
  if (chars !== undefined) return json(chars, Infinity);
  const items = largestFitting(1, max, (n) => json(KEEP_CHARS, n).length <= max);
  return items === undefined ? undefined : json(KEEP_CHARS, items);
}

const capped = (text: string) => (text.length > TOOL_OUTPUT_MAX ? `${text.slice(0, TOOL_OUTPUT_MAX)}\n… (cut at ${TOOL_OUTPUT_MAX} characters)` : text);

/**
 * The full tool response (whole files, long command output) is replaced by a capped excerpt, `tool_output`: text for
 * the shapes above, else JSON that fits the cap and still parses (or, when nothing fits, indented JSON cut at the cap).
 */
export function withToolOutputExcerpt(payload: unknown): unknown {
  if (!isRecord(payload) || !("tool_response" in payload)) return payload;
  const { tool_response, ...rest } = payload;
  const text = outputText(tool_response);
  if (text !== undefined) return { ...rest, tool_output: capped(text) };
  return { ...rest, tool_output: fittedJson(tool_response, TOOL_OUTPUT_MAX) ?? capped(JSON.stringify(tool_response, null, 2) ?? "") };
}

/** Correlate OpenCode replies with the exact request currently represented in state.
 * Keep the original request in the event log so this also works after a restart.
 * A bounded search deliberately fails closed when the request cannot be found. */
function correlatePermissionReply(store: Store, session: SessionState | undefined, rec: SpoolRecord): SpoolRecord | undefined {
  const requestId = str(rec.payload, ["request_id"]);
  const pending = session?.pendingPermission;
  if (!requestId || !pending || session?.status !== "needs_approval" || !isRecord(rec.payload)) return undefined;
  const request = store.eventsFor(session.sessionId, 1000).find((event) => event.event === "PermissionRequest" && event.ts === pending.since);
  if (!request || str(request.payload, ["request_id"]) !== requestId || str(request.payload, ["tool_name"]) !== pending.toolName || str(request.payload, ["tool_use_id"]) !== pending.toolUseId || str(request.payload, ["agent_id"]) !== pending.agentId) return undefined;
  return { ...rec, payload: { ...rec.payload, hook_event_name: "PermissionDenied", tool_name: pending.toolName, ...(pending.toolUseId ? { tool_use_id: pending.toolUseId } : {}), ...(pending.agentId ? { agent_id: pending.agentId } : {}) } };
}

function applyRecord(store: Store, rec: SpoolRecord, git: Map<string, GitInfo>, changed: Set<string>, enrich: Enricher): boolean {
  const sessionId = str(rec.payload, ["session_id"]);
  if (!sessionId) return false;
  const event = str(rec.payload, ["hook_event_name"]) ?? "unknown";
  store.insertEvent(sessionId, rec.ts, event, withToolOutputExcerpt(rec.payload));
  const prev = store.getSession(sessionId);
  const stateRecord = rec.harness === "opencode" && (event === "PermissionDenied" || event === "PermissionResolved") ? correlatePermissionReply(store, prev, rec) : rec;
  if (!stateRecord) return true;
  let next = applyEvent(prev, stateRecord);
  if (!next) return false;
  const info = GIT_EVENTS.has(event) ? git.get(next.cwd) : undefined;
  // A lookup that finds nothing for the same folder (a git timeout, a moment the folder is missing) keeps the known repository.
  const keep = !info?.repo && prev?.cwd === next.cwd ? prev.repoRoot : undefined;
  if (info) next = { ...next, gitBranch: info.branch, repoRoot: info.repo ?? keep };
  if (event === "SessionStart") next = supersede(store, next, rec, changed);
  if (event === "SessionStart" && !next.parentSessionId) {
    const parent = findParent(store, next, enrich);
    if (parent) next = { ...next, parentSessionId: parent };
  }
  store.putSession(next);
  changed.add(sessionId);
  if (next.harness === "opencode") refreshBinding(store, sessionId, changed);
  return true;
}

type Binding = { sessionId: string; tuiId: string; generation: number; pid?: number; tmux?: { socket: string; pane: string }; active: boolean };
// The spool is the source of truth. A new server requires a fresh TUI show before
// granting terminal access; unknown pre-start shows remain here until SessionStart.
const bindings = new WeakMap<Store, Map<string, Binding>>();
function bindingMap(store: Store): Map<string, Binding> {
  let map = bindings.get(store);
  if (!map) { map = new Map(); bindings.set(store, map); }
  return map;
}
export function invalidateBinding(store: Store, session: SessionState): void {
  const b = session.binding && bindingMap(store).get(session.binding.tuiId);
  if (b && b.generation === session.binding?.generation) b.active = false;
}
export function currentBinding(store: Store, session: SessionState): boolean {
  const b = session.binding && bindingMap(store).get(session.binding.tuiId);
  return !!b && b.active && b.sessionId === session.sessionId && b.generation === session.binding?.generation && b.pid === session.pid && b.tmux?.socket === session.tmuxSocket && b.tmux?.pane === session.tmuxPane;
}
function refreshBinding(store: Store, id: string, changed: Set<string>): void {
  const s = store.getSession(id);
  if (!s || s.harness !== "opencode") return;
  const active = [...bindingMap(store).values()].filter((b) => b.active && b.sessionId === id && b.pid);
  const candidate = active.length === 1 ? active[0] : undefined;
  const b = candidate && (!candidate.tmux || [...bindingMap(store).values()].filter((other) => other.active && other.tmux?.socket === candidate.tmux?.socket && other.tmux?.pane === candidate.tmux?.pane).length === 1) ? candidate : undefined;
  const next = { ...s, pid: b?.pid, pidStartedAt: b && s.binding?.tuiId === b.tuiId && s.binding.generation === b.generation ? s.pidStartedAt : undefined, tmuxSocket: b?.tmux?.socket, tmuxPane: b?.tmux?.pane, binding: b ? { tuiId: b.tuiId, generation: b.generation } : undefined };
  if (JSON.stringify(s) !== JSON.stringify(next)) { store.putSession(next); changed.add(id); }
}
function applyBinding(store: Store, rec: SpoolRecord, changed: Set<string>): boolean {
  if (rec.harness !== "opencode" || !isRecord(rec.payload)) return false;
  const { event, session_id: suppliedSessionId, tui_id: tuiId, generation } = rec.payload;
  const sessionId = typeof suppliedSessionId === "string" ? suppliedSessionId : typeof tuiId === "string" ? bindingMap(store).get(tuiId)?.sessionId ?? "" : "";
  if ((event !== "show" && event !== "detach") || (event === "show" && !sessionId) || typeof tuiId !== "string" || !tuiId || !Number.isSafeInteger(generation) || (generation as number) < 0) return false;
  if (event === "show" && (!Number.isSafeInteger(rec.pid) || (rec.pid ?? 0) <= 1 || (rec.tmux !== undefined && (typeof rec.tmux.socket !== "string" || typeof rec.tmux.pane !== "string")))) return false;
  const map = bindingMap(store), old = map.get(tuiId);
  if (old && (generation as number) < old.generation) return true;
  if (old && generation === old.generation) {
    if (event === "show") {
      // An equal generation is idempotent only for the same show. A detach is a tombstone.
      if (!old.active || (old.sessionId === sessionId && old.pid === rec.pid && old.tmux?.socket === rec.tmux?.socket && old.tmux?.pane === rec.tmux?.pane)) return true;
      map.set(tuiId, { ...old, active: false });
      refreshBinding(store, old.sessionId, changed);
      return true;
    }
    if (!old.active) return true;
  }
  map.set(tuiId, { sessionId, tuiId, generation: generation as number, pid: rec.pid, tmux: rec.tmux, active: event === "show" });
  for (const id of new Set([...map.values()].map((b) => b.sessionId).concat(old ? [old.sessionId] : []))) refreshBinding(store, id, changed);
  return true;
}

interface Context {
  store: Store;
  enrich: Enricher;
  acc: IngestResult;
  changed: Set<string>;
}

/** Hook events have no kind; statusline samples and approvals feed their own tables; other kinds are skipped. */
function applyAny(ctx: Context, rec: SpoolRecord, git: Map<string, GitInfo>): boolean {
  if (rec.kind === undefined) {
    const applied = applyRecord(ctx.store, rec, git, ctx.changed, ctx.enrich);
    if (applied) ctx.acc.hookEvents++;
    return applied;
  }
  if (rec.kind === "binding") return applyBinding(ctx.store, rec, ctx.changed);
  if (rec.kind === "status") return applyStatus(ctx.store, rec, ctx.changed, ctx.acc);
  if (rec.kind === "approval") {
    const approval = applyApprovalRecord(ctx.store, rec);
    if (approval) ctx.acc.approvals.push(approval);
    return !!approval;
  }
  return false;
}

function ingestFile(ctx: Context, dir: string, name: string): void {
  const { store, acc } = ctx;
  const offset = store.getOffset(name);
  const chunk = readChunk(join(dir, name), offset);
  if (chunk.nextOffset === offset) return;
  const parsed = parseLines(chunk.text);
  const sorted = parsed.records.map((r, i) => ({ r, i })).sort((a, b) => (a.r.ts < b.r.ts ? -1 : a.r.ts > b.r.ts ? 1 : a.i - b.i)).map((x) => x.r);
  const records = sorted.flatMap((rec) => {
    const adapter = adapterForRecord(rec);
    if (adapter) return adapter.normalize(rec);
    acc.skipped++;
    return [];
  });
  const git = lookupGit(records, ctx.enrich);
  acc.lines += parsed.lines;
  acc.skipped += parsed.skipped;
  store.tx(() => {
    for (const rec of records) if (applyAny(ctx, rec, git)) acc.applied++;
    store.setOffset(name, chunk.nextOffset);
  });
}

export function ingestOnce(store: Store, spoolDir: string, enrich: Enricher = realEnrich): IngestResult {
  const acc: IngestResult = { lines: 0, applied: 0, skipped: 0, changed: [], usageChanged: false, approvals: [], hookEvents: 0 };
  const ctx: Context = { store, enrich, acc, changed: new Set<string>() };
  for (const name of spoolFiles(spoolDir)) ingestFile(ctx, spoolDir, name);
  for (const id of ctx.changed) {
    applyTranscript(store, id);
    const session = store.getSession(id);
    if (session && refreshAdapterUsage(store, session, new Date().toISOString())) acc.usageChanged = true;
  }
  return { ...acc, changed: [...ctx.changed] };
}

/** Avoid rewriting unchanged cumulative samples on every background tick. */
const adapterSamples = new WeakMap<Store, Map<string, string>>();

function refreshAdapterUsage(store: Store, session: SessionState, nowIso: string): boolean {
  try {
    const sample = adapterFor(session).usage?.read(session);
    if (!sample) return false;
    let seen = adapterSamples.get(store);
    if (!seen) { seen = new Map(); adapterSamples.set(store, seen); }
    const fingerprint = JSON.stringify(sample);
    if (seen.get(session.sessionId) === fingerprint) return false;
    const applied = applyStatusRecord(store, { v: 1, ts: nowIso, harness: session.harness, kind: "status", payload: { ...sample, session_id: session.sessionId } });
    if (!applied) return false;
    seen.set(session.sessionId, fingerprint);
    return true;
  } catch {
    return false;
  }
}

/** Byte offset read so far in each live session's transcript (keyed by path). In memory: after a restart the tail is read again. */
const transcriptOffsets = new Map<string, number>();

/** Merge transcript titles and narration, and close jobs stopped in Claude Code's task dialog (whose killed notifications only appear in the transcript). Called after hooks, by settleBackground for quiet sessions, and by the rename route. */
export function applyTranscript(store: Store, sessionId: string): boolean {
  const s = store.getSession(sessionId);
  const path = s?.transcriptPath;
  if (!s || !path) return false;
  if (s.status === "ended") {
    transcriptOffsets.delete(path);
    return false;
  }
  const transcript = adapterFor(s).transcript;
  if (!transcript) return false;
  const scan = transcript.scan(path, transcriptOffsets.get(path));
  transcriptOffsets.set(path, scan.offset);
  // Narration only describes a turn in progress; a prompt or Stop clears it (core/state).
  const working = s.status === "working";
  const narration =
    working && scan.narration
      ? { narration: scan.narration, narrationTs: scan.narrationTs, narrationToolsAgo: scan.toolsSince }
      : working && s.narration && scan.toolsSince
        ? { narrationToolsAgo: (s.narrationToolsAgo ?? 0) + scan.toolsSince }
        : {};
  let next: SessionState = {
    ...s,
    ...(scan.aiTitle ? { aiTitle: scan.aiTitle } : {}),
    ...(scan.customTitle ? { customTitle: scan.customTitle } : {}),
    ...narration,
  };
  if (scan.killedTasks.length) {
    const killTs = scan.killedTasks.map((task) => task.ts).filter((ts): ts is string => !!ts).sort().at(-1) ?? new Date().toISOString();
    const closed = closeTasks(next, scan.killedTasks.map((task) => task.id), killTs);
    if (closed !== next) next = settleStatus(closed, killTs);
  }
  if (JSON.stringify(next) === JSON.stringify(s)) return false;
  store.putSession(next);
  return true;
}

/** Settle background sessions even when no further hook arrives. */
export function settleBackground(store: Store, nowIso: string): string[] {
  const changed: string[] = [];
  for (const session of store.liveSessions()) {
    let saved = refreshAdapterUsage(store, session, nowIso);
    if (session.status !== "background") {
      if (saved) changed.push(session.sessionId);
      continue;
    }
    saved = applyTranscript(store, session.sessionId) || saved;
    const current = store.getSession(session.sessionId);
    if (current?.status === "background") {
      const expired = expireTasks(current, nowIso);
      if (expired !== current) {
        const lastExpiry = current.backgroundTasks?.map((task) => task.expiresAt).filter((ts): ts is string => !!ts && ts <= nowIso).sort().at(-1) ?? nowIso;
        store.putSession(settleStatus(expired, lastExpiry));
        saved = true;
      }
    }
    if (saved) changed.push(session.sessionId);
  }
  return changed;
}
