import { isRecord } from "../../core/json";
import { modelAlias } from "../../core/model";
import { descriptorFor } from "../../core/harnesses";
import { adapterFor } from "../../harness/registry";
import { SESSION_NAME_MAX, sessionName } from "../../core/story";
import type { SessionState } from "../../core/types";
import { attachmentName, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, saveAttachment, savedAttachment } from "../attachments";
import type { Store } from "../db";
import { resolveSessionTarget, typeMessage, typingProblem } from "../session-input";
import { bindingProblem } from "../bindings";
import { applyTranscript } from "../ingest";
import { ended, realProbe } from "../liveness";
import { captureCommand, captureStyledCommand, suggestionFromScreen, draftFromScreen, checkSocket, cleanInput, cycleModeCommand, enterCommand, isPaneId, killSessionCommand, MAX_INPUT_CHARS, modeFromScreen, ownedSessions, promptInputCommands, type InputAttachment } from "../tmux";
import type { Ctx, TermTarget } from "../http";
import { json, notFound, readCapped, readJson } from "./shared";

/**
 * Ends a session: the card moves to Done, and the `sb-*` tmux session Switchboard started it in is killed, which ends
 * Claude. A session in a tmux session of the user's own keeps running. Saved as ended first, so the SessionEnd the
 * kill may trigger can't replace "closed".
 */
export function closeRoute(ctx: Ctx, id: string): Response {
  const s = ctx.deps.store.getSession(id);
  if (!s) return notFound();
  if (s.status === "ended") return json({ error: "the session has ended" }, 409);
  const next = ended(s, new Date().toISOString(), "closed");
  ctx.deps.store.putSession(next);
  ctx.publish?.(JSON.stringify({ type: "session", session: next }));
  killOwnedTmux(ctx, s);
  return json({ session: next });
}

/** A tmux failure is logged; the session stays closed on the board. */
function killOwnedTmux(ctx: Ctx, s: SessionState): void {
  const t = ctx.deps.terminal;
  const { tmuxSocket: sock, tmuxPane: pane, pid } = s;
  if (!t || !sock || !isPaneId(pane) || pid === undefined || !checkSocket(sock, t.uid).ok) return;
  if (bindingProblem(ctx.deps.store, s, { sock, pane }, ctx.deps.probe ?? realProbe)) return;
  const parentPid = adapterFor(s).identity === "binding" ? t.parentPid : undefined;
  for (const name of ownedSessions(t.run, sock, pane, pid, parentPid)) {
    const r = t.run(killSessionCommand(sock, name));
    ctx.launches.delete(name);
    ctx.deps.log?.(r.code === 0 ? `sb: killed tmux session ${name} (closed ${s.sessionId})` : `sb: could not kill tmux session ${name}: ${r.stderr.trim() || `tmux exit ${r.code}`}`);
  }
}

/** Room for MAX_INPUT_CHARS of any text once JSON-escaped, plus the attachments' paths. */
const INPUT_BODY_BYTES = 128 * 1024;

/** The message's attachments: paths the attachments route answered, each still a saved file; a string says what's wrong. */
function inputAttachments(dir: string | undefined, raw: unknown): InputAttachment[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return "attachments must be a list";
  if (raw.length > MAX_ATTACHMENTS) return `at most ${MAX_ATTACHMENTS} attachments`;
  if (!raw.length) return [];
  if (!dir) return "attachments are not available";
  const found = raw.map((path) => savedAttachment(dir, path));
  return found.every((a) => a !== undefined) ? found : "an attachment was not found; attach it again";
}

function inputCapability(ctx: Ctx, id: string): Response | undefined {
  const session = ctx.deps.store.getSession(id);
  if (!session) return undefined;
  const descriptor = descriptorFor(session);
  if (!descriptor.caps.input) return json({ error: `${descriptor.label} sessions do not accept input from Switchboard` }, 409);
}

/** POST /api/sessions/:id/input {text, attachments?}: types a message (and its attachments) into the session's prompt and submits it. */
export async function inputRoute(req: Request, ctx: Ctx, id: string): Promise<Response> {
  const capability = inputCapability(ctx, id);
  if (capability) return capability;
  const t = ctx.deps.terminal;
  if (!t) return json({ error: "the terminal is not available" }, 501);
  const body = await readJson(req, INPUT_BODY_BYTES);
  if (body instanceof Response) return body;
  const raw = isRecord(body) ? body.text : undefined;
  if (typeof raw !== "string") return json({ error: "text is required" }, 400);
  const attachments = inputAttachments(ctx.deps.uploadsDir, isRecord(body) ? body.attachments : undefined);
  if (typeof attachments === "string") return json({ error: attachments }, 400);
  const cleaned = cleanInput(raw);
  const text = cleaned.trim() ? cleaned : "";
  if (!text && !attachments.length) return json({ error: "text is empty" }, 400);
  if (text.length > MAX_INPUT_CHARS) return json({ error: `text is longer than ${MAX_INPUT_CHARS} characters` }, 413);
  const result = await typeMessage({ store: ctx.deps.store, terminal: t, probe: ctx.deps.probe ?? realProbe }, id, text, attachments);
  if (!result.ok) return json({ error: result.error }, result.status);
  const extra = attachments.length ? ` with ${attachments.length} attachment(s)` : "";
  ctx.deps.log?.(`sb: sent a message to ${id} from the dashboard${extra}`);
  return json({ sent: true });
}

/** How long a rename waits for Claude to save the new name to its transcript; tests shorten it (deps.renameWaitMs). */
export const RENAME_WAIT_MS = 3000;
const RENAME_POLL_MS = 100;

function draftGuard(ctx: Ctx, target: TermTarget): Response | undefined {
  const result = ctx.deps.terminal!.run(captureStyledCommand(target.sock, target.pane));
  if (result.code !== 0) return json({ error: "tmux could not read the pane" }, 502);
  if (draftFromScreen(result.stdout)) return json({ error: "the session's prompt has unsent text; send or clear it first" }, 409);
}

async function readBackName(ctx: Ctx, id: string, name: string): Promise<Response> {
  const deadline = Date.now() + (ctx.deps.renameWaitMs ?? RENAME_WAIT_MS);
  do {
    const changed = applyTranscript(ctx.deps.store, id);
    const session = ctx.deps.store.getSession(id);
    if (changed && session) ctx.publish?.(JSON.stringify({ type: "session", session }));
    if (session?.customTitle === name) {
      ctx.deps.log?.(`sb: renamed ${id} from the dashboard`);
      return json({ session });
    }
    if (Date.now() >= deadline) break;
    await Bun.sleep(Math.min(RENAME_POLL_MS, Math.max(0, deadline - Date.now())));
  } while (true);
  ctx.deps.log?.(`sb: sent /rename to ${id}; Claude hasn't saved the name yet`);
  return json({ pending: true }, 202);
}

/** POST /api/sessions/:id/rename {name}: asks Claude to save a name and reads it back from the transcript. */
export async function renameRoute(req: Request, ctx: Ctx, id: string): Promise<Response> {
  const t = ctx.deps.terminal;
  if (!t) return json({ error: "the terminal is not available" }, 501);
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const raw = isRecord(body) ? body.name : undefined;
  if (typeof raw !== "string") return json({ error: "name is required" }, 400);
  const name = sessionName(raw);
  if (!name) return json({ error: "name is empty" }, 400);
  if (name.length > SESSION_NAME_MAX) return json({ error: `name is longer than ${SESSION_NAME_MAX} characters` }, 413);
  const target = sessionTarget(ctx.deps.store, id);
  if (target instanceof Response) return target;
  const session = ctx.deps.store.getSession(id);
  if (!session) return notFound();
  const rename = adapterFor(session).controls?.rename;
  const descriptor = descriptorFor(session);
  if (!descriptor.caps.rename || !rename) return json({ error: `renaming isn't supported for ${descriptor.label} sessions` }, 409);
  if (session.customTitle === name) return json({ session });
  if (!isPaneId(target.pane)) return json({ error: "invalid tmux pane" }, 400);
  const sock = checkSocket(target.sock, t.uid);
  if (!sock.ok) return json({ error: `tmux socket rejected (${sock.reason})` }, 409);
  const guard = typingGuard(ctx, id, target) ?? draftGuard(ctx, target);
  if (guard) return guard;
  for (const command of promptInputCommands(target.sock, target.pane, rename(name), [])) {
    const r = t.run(command.args, command.input);
    if (r.code !== 0) return json({ error: `could not type into the session (${r.stderr.trim() || `tmux exit ${r.code}`})` }, 502);
  }
  const enter = t.run(enterCommand(target.sock, target.pane));
  if (enter.code !== 0) return json({ error: `could not type into the session (${enter.stderr.trim() || `tmux exit ${enter.code}`})` }, 502);
  return readBackName(ctx, id, name);
}

/** How long a setting waits for a statusline confirmation. */
export const SETTING_WAIT_MS = 3000;
const SETTING_POLL_MS = 100;
type Setting = "model" | "effort";

/** Reads the current setting from the session's latest status. */
function currentSetting(session: SessionState, setting: Setting): string | undefined {
  return setting === "model" ? modelAlias(session.usage?.model ?? session.model) : session.usage?.effort;
}

/** Waits for the statusline to confirm a requested setting. */
async function readBackSetting(ctx: Ctx, id: string, setting: Setting, want: string): Promise<Response> {
  const deadline = Date.now() + (ctx.deps.settingWaitMs ?? SETTING_WAIT_MS);
  do {
    const session = ctx.deps.store.getSession(id);
    if (session && currentSetting(session, setting) === want) return json({ session });
    if (Date.now() >= deadline) break;
    await Bun.sleep(Math.min(SETTING_POLL_MS, Math.max(0, deadline - Date.now())));
  } while (true);
  return json({ pending: true }, 202);
}

/** Sends a setting command and waits for the statusline to report it. */
export async function setSettingRoute(req: Request, ctx: Ctx, id: string, setting: Setting): Promise<Response> {
  const t = ctx.deps.terminal;
  if (!t) return json({ error: "the terminal is not available" }, 501);
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const want = isRecord(body) ? body[setting] : undefined;
  const session = ctx.deps.store.getSession(id);
  const descriptor = descriptorFor(session);
  const options = setting === "model" ? descriptor.models : descriptor.efforts;
  if (typeof want !== "string" || !options.includes(want)) return json({ error: `${setting} must be one of ${options.join(", ")}` }, 400);
  const target = sessionTarget(ctx.deps.store, id);
  if (target instanceof Response) return target;
  const settingCommand = adapterFor(session).controls?.setting;
  if (!(setting === "model" ? descriptor.caps.liveModel : descriptor.caps.liveEffort) || !settingCommand) return json({ error: `changing ${setting} isn't supported for ${descriptor.label} sessions` }, 409);
  if (session && currentSetting(session, setting) === want) return json({ session });
  if (!isPaneId(target.pane)) return json({ error: "invalid tmux pane" }, 400);
  const sock = checkSocket(target.sock, t.uid);
  if (!sock.ok) return json({ error: `tmux socket rejected (${sock.reason})` }, 409);
  if (ctx.modeChanges.has(id)) return json({ error: "another change to this session is running" }, 409);
  ctx.modeChanges.add(id);
  try {
    const guard = typingGuard(ctx, id, target) ?? draftGuard(ctx, target);
    if (guard) return guard;
    for (const command of promptInputCommands(target.sock, target.pane, settingCommand(setting, want, session?.usage?.model ?? session?.model), [])) {
      const result = t.run(command.args, command.input);
      if (result.code !== 0) return json({ error: `could not type into the session (${result.stderr.trim() || `tmux exit ${result.code}`})` }, 502);
    }
    const enter = t.run(enterCommand(target.sock, target.pane));
    if (enter.code !== 0) return json({ error: `could not type into the session (${enter.stderr.trim() || `tmux exit ${enter.code}`})` }, 502);
    ctx.deps.log?.(`sb: set ${id} ${setting} to ${want} from the dashboard`);
    return await readBackSetting(ctx, id, setting, want);
  } finally {
    ctx.modeChanges.delete(id);
  }
}

/** POST /api/sessions/:id/attachments?name=…, the file as the body: saves it for the session's next message and answers its path. */
export async function attachmentRoute(req: Request, url: URL, ctx: Ctx, id: string): Promise<Response> {
  const capability = inputCapability(ctx, id);
  if (capability) return capability;
  const dir = ctx.deps.uploadsDir;
  if (!dir) return json({ error: "attachments are not available" }, 501);
  const target = sessionTarget(ctx.deps.store, id);
  if (target instanceof Response) return target;
  const bytes = await readCapped(req, MAX_ATTACHMENT_BYTES);
  if (!bytes) return json({ error: `the file is over ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB` }, 413);
  if (!bytes.byteLength) return json({ error: "the file is empty" }, 400);
  try {
    return json({ attachment: saveAttachment(dir, attachmentName(url.searchParams.get("name"), req.headers.get("content-type")), bytes) }, 201);
  } catch (e) {
    return json({ error: `could not save the file (${e instanceof Error ? e.message : String(e)})` }, 500);
  }
}

/** How long Claude gets to redraw its footer after Shift+Tab before the pane is read. */
export const MODE_REDRAW_MS = 250;
/** Modes the dashboard can ask for; which of them a session's Shift+Tab cycle includes depends on its settings. */
export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const;
/** More presses than any cycle is long, so a missing mode can't loop forever. */
const MAX_MODE_PRESSES = PERMISSION_MODES.length + 1;

/**
 * POST /api/sessions/:id/mode {mode}: presses Shift+Tab (Claude's only way to change mode) until the footer
 * shows `mode`. Coming back round to the starting mode means this session's cycle doesn't include it.
 * Shift+Tab fires no hook, so the mode read off the footer is stored and broadcast here.
 */
export async function setModeRoute(req: Request, ctx: Ctx, id: string): Promise<Response> {
  const t = ctx.deps.terminal;
  if (!t) return json({ error: "the terminal is not available" }, 501);
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const want = isRecord(body) ? body.mode : undefined;
  if (!PERMISSION_MODES.includes(want as never)) return json({ error: `mode must be one of ${PERMISSION_MODES.join(", ")}` }, 400);
  const target = sessionTarget(ctx.deps.store, id);
  if (target instanceof Response) return target;
  const descriptor = descriptorFor(ctx.deps.store.getSession(id));
  if (!descriptor.caps.mode) return json({ error: `changing mode isn't supported for ${descriptor.label} sessions` }, 409);
  if (!isPaneId(target.pane)) return json({ error: "invalid tmux pane" }, 400);
  const sock = checkSocket(target.sock, t.uid);
  if (!sock.ok) return json({ error: `tmux socket rejected (${sock.reason})` }, 409);
  if (ctx.modeChanges.has(id)) return json({ error: "a mode change is already running" }, 409);
  ctx.modeChanges.add(id);
  try {
  const read = (): string | undefined => {
    const r = t.run(captureCommand(target.sock, target.pane));
    return r.code === 0 ? modeFromScreen(r.stdout) : undefined;
  };
  const start = read();
  if (start === undefined) return json({ error: "could not read the session's screen" }, 502);
  let mode = start;
  for (let i = 0; mode !== want && i < MAX_MODE_PRESSES; i++) {
    const guard = typingGuard(ctx, id, target);
    if (guard) return guard;
    const r = t.run(cycleModeCommand(target.sock, target.pane));
    if (r.code !== 0) return json({ error: `could not change the mode (${r.stderr.trim() || `tmux exit ${r.code}`})` }, 502);
    await Bun.sleep(ctx.deps.modeRedrawMs ?? MODE_REDRAW_MS);
    const now = read();
    if (now === undefined) return json({ error: "could not read the session's screen" }, 502);
    mode = now;
    if (mode === start) break;
  }
  const s = ctx.deps.store.getSession(id);
  if (s && s.permissionMode !== mode) {
    const next = { ...s, permissionMode: mode };
    ctx.deps.store.putSession(next);
    ctx.publish?.(JSON.stringify({ type: "session", session: next }));
  }
  if (mode !== want) return json({ error: `this session's Shift+Tab cycle has no ${want} mode`, mode }, 409);
  ctx.deps.log?.(`sb: switched ${id} to ${mode} mode from the dashboard`);
  return json({ mode });
  } finally {
    ctx.modeChanges.delete(id);
  }
}

function typingGuard(ctx: Ctx, id: string, target: TermTarget): Response | undefined {
  const problem = typingProblem({ store: ctx.deps.store, terminal: ctx.deps.terminal!, probe: ctx.deps.probe ?? realProbe }, id, target);
  return problem ? json({ error: problem.error }, problem.status) : undefined;
}

export function sessionTarget(store: Store, id: string): TermTarget | Response {
  const result = resolveSessionTarget(store.getSession(id), id);
  return result.ok ? result.target : json({ error: result.error }, result.status);
}

/** Reads Claude's suggested next message when the session is waiting. */
export function suggestionRoute(ctx: Ctx, id: string): Response {
  const t = ctx.deps.terminal;
  if (!t) return json({ error: "the terminal is not available" }, 501);
  const target = sessionTarget(ctx.deps.store, id);
  if (target instanceof Response) return target;
  if (ctx.deps.store.getSession(id)?.status !== "waiting_for_input") return json({ suggestion: null });
  if (!isPaneId(target.pane)) return json({ error: "invalid tmux pane" }, 400);
  const sock = checkSocket(target.sock, t.uid);
  if (!sock.ok) return json({ error: `tmux socket rejected (${sock.reason})` }, 409);
  const result = t.run(captureStyledCommand(target.sock, target.pane));
  if (result.code !== 0) return json({ error: "tmux could not read the pane" }, 502);
  return json({ suggestion: suggestionFromScreen(result.stdout) ?? null });
}
