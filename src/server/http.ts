import type { DecideOptions } from "../core/approval";
/**
 * Loopback-only JSON + WebSocket API. Every /api route except /api/health and /api/login needs a credential
 * (see ./auth.ts): the master token or a dashboard sign-in, as `Authorization: Bearer`, or for browser
 * WebSockets the `sb.auth.<secret>` subprotocol. No cookies, no tokens in URLs. Host is checked against
 * DNS rebinding; Origin is checked for every WebSocket and any non-GET request. WebSockets remember
 * their credential and are closed when it is revoked, expires or the token is rotated.
 */
import type { Server, ServerWebSocket } from "bun";
import { existsSync } from "node:fs";
import { InvalidConfigError } from "../core/config";
import { parseWindowDays, windowMs } from "../core/window";
import { isRecord } from "../core/json";
import type { Approval, ApprovalOutcome, SessionState, UsageSummary } from "../core/types";
import { decideApproval } from "./approvals";
import { MAX_ATTACHMENT_BYTES } from "./attachments";
import { authenticate, newSession, offersAppProtocol, redeemTicket, safeEqual, stillValid, WS_PROTOCOL, type Credential } from "./auth";
import type { Store } from "./db";
import { realProbe, type ProcessProbe } from "./liveness";
import { bindingProblem } from "./bindings";
import type { RecentFolder } from "./recent-folders";
import { LaunchError, missingBinaryMessage, randomSessionName, resumeArgs, resumeName, type LaunchErrorCode, type LaunchRequest, type LaunchResult } from "./launcher";
import type { OpenTerminal, TerminalHandle } from "./terminal";
import { attachArgs, checkSocket, clampSize, isPaneId, paneLocation, webSessionName, type TmuxRun } from "./tmux";
import { detectArtifacts } from "./detect-artifacts";
import { readDocument } from "./document";
import { PickerBusyError, type FolderPicker } from "./folder-picker";
import { DEFAULT_HARNESS, descriptorFor, harnessOf, type HarnessId } from "../core/harnesses";
import { adapterFor, isRegisteredHarness, registeredHarnessIds } from "../harness/registry";
import { lastTurns } from "./timeline";
import { sessionSkills } from "./skills";
import { serveUi } from "./ui";
import { API_HEADERS, json, methodNotAllowed, notFound, readJson, safeDecode } from "./routes/shared";
export { MAX_BODY_BYTES } from "./routes/shared";
import { groupsRoute, sessionGroupRoute } from "./routes/groups";
import { attachmentRoute, closeRoute, inputRoute, renameRoute, sessionTarget, setModeRoute, setSettingRoute, suggestionRoute } from "./routes/session-actions";
export { MODE_REDRAW_MS, PERMISSION_MODES } from "./routes/session-actions";

export interface TerminalDeps {
  run: TmuxRun;
  open: OpenTerminal;
  env: Record<string, string>;
  /** Owner the tmux socket must have; defaults to the current user. */
  uid?: number;
  parentPid?: (pid: number) => number | undefined;
}

export interface HttpDeps {
  store: Store;
  token: string;
  port: number;
  version: string;
  uiDir?: string;
  /** The built dashboard's script file; a tab running an older one is offered a reload. */
  uiBundle?: string;
  uiError?: string;
  metrics?: (days: number) => unknown;
  /** Today's spend, daily totals and open quota windows for the last `days` days. */
  usage?: (days: number) => UsageSummary;
  launch?: (req: LaunchRequest) => LaunchResult;
  bins?: Partial<Record<HarnessId, string>>;
  /** Where dashboard decisions for waiting permission hooks go ($SWITCHBOARD_HOME/approvals); without it the approval routes answer 501. */
  approvalsDir?: string;
  terminal?: TerminalDeps;
  /** Wait between Shift+Tab and reading the footer back; tests set 0. */
  modeRedrawMs?: number;
  probe?: ProcessProbe;
  /** How long rename waits for Claude to save the name (tests shorten it). */
  renameWaitMs?: number;
  /** How long setting changes wait for statusline confirmation (tests shorten it). */
  settingWaitMs?: number;
  /** Open terminals; pass one in to close them all on shutdown. */
  terminals?: Set<TerminalHandle>;
  log?: (message: string) => void;
  /** Preferences in config.json; `update` returns the new settings or an error message. Without it /api/settings answers 501. */
  settings?: { read(): unknown; update(patch: unknown): unknown };
  /** The native folder dialog for New session (macOS only); without it /api/pick-folder answers 501. */
  pickFolder?: FolderPicker;
  /** Recent folders for New session; without it the list is empty. */
  recentFolders?: () => Promise<RecentFolder[]>;
  /** Slack and Telegram for AFK mode (src/server/integrations); without it /api/integrations answers 501. */
  integrations?: IntegrationsDeps;
  /** Where files attached to a message are saved ($SWITCHBOARD_HOME/uploads); without it attaching answers 501. */
  uploadsDir?: string;
  /** Update status and the detached update runner; absent when updates are unavailable. */
  update?: {
    info(): unknown;
    check(): Promise<unknown>;
    start(): { ok: true; run: unknown } | { ok: false; error: string };
    now?: () => number;
  };
}

type Outcome = { ok: true } | { ok: false; status: number; error: string };

export interface IntegrationsDeps {
  /** Each app's state, without credentials. */
  status(): unknown;
  connect(kind: string, body: unknown): Promise<Outcome>;
  /** Tests credentials without saving them; answers what was checked. */
  check(kind: string, body: unknown): Promise<{ ok: true; detail: string; warning?: string } | { ok: false; status: number; error: string }>;
  disconnect(kind: string): Outcome;
  test(kind: string): Promise<Outcome>;
}

export interface TermTarget {
  sock: string;
  pane: string;
  label: string;
}
type TermData = {
  kind: "term";
  credential: Credential;
  target: TermTarget;
  cols: number;
  rows: number;
  readOnly: boolean;
  /** A launch terminal whose session hasn't been seen yet: re-check its harness at most every PANE_RECHECK_MS. */
  launch: boolean;
  checkedAt?: number;
  handle?: TerminalHandle;
};
export type WsData = { kind: "stream"; credential: Credential } | TermData;

export interface Ctx {
  deps: HttpDeps;
  terminals: Set<TerminalHandle>;
  /** Sessions this server launched, by tmux session name, so their terminal opens before Claude's first hook. */
  launches: Map<string, LaunchResult>;
  /** Sends a message to every dashboard; set once the server is listening. */
  publish?: (message: string) => void;
  /** Lifts the idle timeout for one request that waits on the user; set once the server is listening. */
  holdOpen?: (req: Request) => void;
  /** Open WebSockets, re-checked by `revalidateSockets`. */
  sockets: Set<ServerWebSocket<WsData>>;
  modeChanges: Set<string>;
  updateCheckedAt?: number;
  updateCheck?: Promise<unknown>;
}

/** Each server's context, for the sweep's re-checks (token rotation, revoked sign-ins). */
const contexts = new WeakMap<object, Ctx>();

export const MAX_TERMINALS = 8;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const LAUNCHES_KEPT = 32;
const TERMINAL_RE = /^\/api\/(sessions|launches)\/([^/]+)\/terminal$/;
const APPROVAL_RE = /^\/api\/approvals\/([0-9a-f]{16})$/;
const INTEGRATION_RE = /^\/api\/integrations\/([a-z]+)(?:\/(disconnect|test|check))?$/;
const LAUNCH_STATUS: Record<LaunchErrorCode, number> = {
  "invalid-name": 400,
  "invalid-dir": 400,
  "invalid-session": 400,
  exists: 409,
  "no-binary": 500,
  "tmux-failed": 500,
};

export function clampDays(raw: string | null): number {
  const n = Number(raw ?? 7);
  return Number.isFinite(n) ? Math.min(90, Math.max(1, Math.floor(n))) : 7;
}

/** Dashboard assets are public (they contain no data); only GETs outside /api/. */
function uiRoute(req: Request, url: URL, deps: HttpDeps): Response | undefined {
  if (req.method !== "GET" || url.pathname.startsWith("/api/")) return undefined;
  if (deps.uiError) {
    return new Response(`The SwitchBoard dashboard failed to build:\n\n${deps.uiError}\n`, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (!deps.uiDir) return undefined;
  return serveUi(deps.uiDir, url.pathname) ?? new Response("not found", { status: 404 });
}

/** Swap a one-time `sb open` ticket for a sign-in secret. */
async function loginRoute(req: Request, deps: HttpDeps): Promise<Response> {
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const now = Date.now();
  if (!redeemTicket(deps.store, isRecord(body) ? body.ticket : undefined, now)) return json({ error: "this sign-in link was already used or has expired; run sb open again" }, 401);
  const headers = new Headers(API_HEADERS);
  return Response.json({ token: newSession(deps.store, now) }, { headers });
}

export const TOPIC = "sessions";
export { safeEqual };

export function allowedHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`];
}

export function hostAllowed(req: Request, port: number): boolean {
  return allowedHosts(port).includes(req.headers.get("host") ?? "");
}

export function originAllowed(req: Request, port: number, required: boolean): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return !required;
  return allowedHosts(port).some((host) => origin === `http://${host}`);
}

export function clampLimit(raw: string | null): number {
  const n = Number(raw ?? 100);
  return Number.isFinite(n) ? Math.min(500, Math.max(1, Math.floor(n))) : 100;
}

function sessionsRoute(url: URL, store: Store): Response {
  if (url.searchParams.get("all") === "1") return json({ sessions: store.listSessions({ all: true }), groups: store.listGroups() });
  const since = new Date(Date.now() - windowMs(parseWindowDays(url.searchParams.get("days")))).toISOString();
  return json({ sessions: store.listSessions({ endedSinceIso: since }), groups: store.listGroups() });
}

// ---------- launching ----------

function remember(launches: Map<string, LaunchResult>, result: LaunchResult): void {
  launches.delete(result.session);
  launches.set(result.session, result);
  const oldest = launches.keys().next().value;
  if (launches.size > LAUNCHES_KEPT && oldest !== undefined) launches.delete(oldest);
}

function launchResponse(ctx: Ctx, req: LaunchRequest): Response {
  if (!ctx.deps.launch) return json({ error: "launching is not available" }, 501);
  try {
    const result = ctx.deps.launch(req);
    remember(ctx.launches, result);
    ctx.deps.log?.(`sb: launched ${result.session} (${result.pane}) in ${result.dir}`);
    return json(result, 201);
  } catch (e) {
    if (e instanceof LaunchError) return json({ error: e.message, code: e.code }, LAUNCH_STATUS[e.code]);
    return json({ error: `launch failed: ${String(e)}` }, 500);
  }
}

function resumeRoute(ctx: Ctx, id: string): Response {
  const session = ctx.deps.store.getSession(id);
  if (!session) return notFound();
  if (session.status !== "ended") return json({ error: "the session is still running" }, 409);
  let args: string[];
  try {
    args = resumeArgs(id, harnessOf(session));
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
  return launchResponse(ctx, { name: resumeName(id, harnessOf(session)), dir: session.cwd, args, harness: harnessOf(session) });
}

async function postRoute(req: Request, url: URL, ctx: Ctx): Promise<Response> {
  if (url.pathname === "/api/sessions") {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    const name = isRecord(body) ? body.name : undefined;
    const dir = isRecord(body) ? body.dir : undefined;
    if (typeof dir !== "string") return json({ error: "dir is required" }, 400);
    if (name !== undefined && typeof name !== "string") return json({ error: "name must be text" }, 400);
    const requestedHarness = isRecord(body) ? body.harness : undefined;
    if (requestedHarness !== undefined && !isRegisteredHarness(requestedHarness)) return json({ error: "unknown harness" }, 400);
    const settings = requestedHarness === undefined ? ctx.deps.settings?.read() : undefined;
    const configuredHarness = isRecord(settings) ? settings.defaultHarness : undefined;
    const preferred = isRegisteredHarness(configuredHarness) && adapterFor(configuredHarness).launch ? configuredHarness : DEFAULT_HARNESS;
    const harness = requestedHarness ?? (ctx.deps.bins && !ctx.deps.bins[preferred] ? DEFAULT_HARNESS : preferred);
    const launch = adapterFor(harness).launch;
    if (!launch) return json({ error: `${adapterFor(harness).descriptor.label} sessions cannot be launched from Switchboard` }, 400);
    if (ctx.deps.bins && !ctx.deps.bins[harness]) return json({ error: missingBinaryMessage(launch.binName) }, 400);
    const model = isRecord(body) ? body.model : undefined;
    const effort = isRecord(body) ? body.effort : undefined;
    const descriptor = adapterFor(harness).descriptor;
    if (model !== undefined && (typeof model !== "string" || !descriptor.models.includes(model))) return json({ error: "invalid model" }, 400);
    if (effort !== undefined && (typeof effort !== "string" || !descriptor.efforts.includes(effort))) return json({ error: "invalid effort" }, 400);
    // The name is optional: without one (or with only spaces) the session gets a random one.
    return launchResponse(ctx, { name: name?.trim() ? name : randomSessionName(), dir, harness, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) });
  }
  return notFound();
}

// ---------- approvals ----------

const DECIDED_VERB: Record<ApprovalOutcome, string> = { allow: "approved", deny: "denied", answered: "answered" };

async function decideRoute(req: Request, ctx: Ctx, id: string, dir: string): Promise<Response> {
  const body = await readJson(req);
  if (body instanceof Response) return body;
  if (isRecord(body) && (
    (body.message !== undefined && typeof body.message !== "string") ||
    (body.suggestion !== undefined && (typeof body.suggestion !== "number" || !Number.isInteger(body.suggestion))) ||
    (body.mode !== undefined && body.mode !== "default" && body.mode !== "acceptEdits")
  )) return json({ error: "invalid approval options" }, 400);
  const options: DecideOptions = isRecord(body) ? { ...(typeof body.message === "string" ? { message: body.message } : {}), ...(typeof body.suggestion === "number" ? { suggestion: body.suggestion } : {}), ...(body.mode === "default" || body.mode === "acceptEdits" ? { mode: body.mode } : {}) } : {};
  const result = decideApproval({ store: ctx.deps.store, dir, nowMs: Date.now() }, id, isRecord(body) ? body.decision : undefined, isRecord(body) ? body.answers : undefined, "web", options);
  if (!result.ok) return json({ error: result.error }, result.status);
  const { approval } = result;
  ctx.deps.log?.(`sb: ${DECIDED_VERB[approval.outcome ?? "allow"]} "${approval.summary}" for ${approval.sessionId} from the dashboard`);
  ctx.publish?.(approvalMessage(approval));
  return json({ approval });
}

/** GET /api/approvals (pending), POST /api/approvals/:id {decision: "allow" | "deny"} or {decision: "answer", answers: string[]} for a question. */
function approvalsRoute(req: Request, url: URL, ctx: Ctx): Response | Promise<Response> {
  const dir = ctx.deps.approvalsDir;
  if (!dir) return json({ error: "approvals are not available" }, 501);
  if (url.pathname === "/api/approvals") return req.method === "GET" ? json({ approvals: ctx.deps.store.pendingApprovals() }) : methodNotAllowed();
  const id = url.pathname.match(APPROVAL_RE)?.[1];
  if (!id) return notFound();
  return req.method === "POST" ? decideRoute(req, ctx, id, dir) : methodNotAllowed();
}

/** Update checks are cached and explicitly refreshed at most once per 30 seconds. */
async function updateRoute(req: Request, url: URL, ctx: Ctx): Promise<Response> {
  const update = ctx.deps.update;
  if (!update) return json({ error: "updates are not available" }, 501);
  if (req.method === "POST") {
    const result = update.start();
    return result.ok ? json({ run: result.run }, 202) : json({ error: result.error }, 409);
  }
  if (req.method !== "GET") return methodNotAllowed();
  if (url.searchParams.get("refresh") !== "1") return json(update.info());
  const now = (update.now ?? Date.now)();
  if (!ctx.updateCheck && (ctx.updateCheckedAt === undefined || now - ctx.updateCheckedAt >= 30_000)) {
    ctx.updateCheckedAt = now;
    ctx.updateCheck = update.check().finally(() => { ctx.updateCheck = undefined; });
  }
  return json(ctx.updateCheck ? await ctx.updateCheck : update.info());
}

/** GET /api/settings; POST /api/settings with a partial update. */
async function settingsRoute(req: Request, ctx: Ctx): Promise<Response> {
  const settings = ctx.deps.settings;
  if (!settings) return json({ error: "settings are not available" }, 501);
  if (req.method === "GET") return json({ settings: settings.read() });
  if (req.method !== "POST") return methodNotAllowed();
  const body = await readJson(req);
  if (body instanceof Response) return body;
  let result: unknown;
  try { result = settings.update(body); } catch (error) {
    if (error instanceof InvalidConfigError) return json({ error: "config.json is invalid: fix it and try again" }, 409);
    throw error;
  }
  return typeof result === "string" ? json({ error: result }, 400) : json({ settings: result });
}

/**
 * GET /api/integrations; POST /api/integrations/:kind {…credentials} connects, …/:kind/check {…credentials} tests them
 * without saving ({detail}), …/:kind/disconnect, …/:kind/test sends a test message. The others answer with every app's
 * status. Connecting, checking and testing wait on Slack or Telegram, so they're held open.
 */
async function integrationsRoute(req: Request, url: URL, ctx: Ctx): Promise<Response> {
  const integrations = ctx.deps.integrations;
  if (!integrations) return json({ error: "integrations are not available" }, 501);
  const list = () => json({ integrations: integrations.status() });
  if (url.pathname === "/api/integrations") return req.method === "GET" ? list() : methodNotAllowed();
  const [, kind, action] = url.pathname.match(INTEGRATION_RE) ?? [];
  if (!kind) return notFound();
  if (req.method !== "POST") return methodNotAllowed();
  let result: Outcome;
  if (action === "disconnect") {
    try { result = integrations.disconnect(kind); } catch (error) {
      if (error instanceof InvalidConfigError) return json({ error: "config.json is invalid: fix it and try again" }, 409);
      throw error;
    }
  } else if (action === "test") {
    ctx.holdOpen?.(req);
    result = await integrations.test(kind);
  } else if (action === "check") {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    ctx.holdOpen?.(req);
    const checked = await integrations.check(kind, body);
    return checked.ok ? json({ detail: checked.detail, ...(checked.warning ? { warning: checked.warning } : {}) }) : json({ error: checked.error }, checked.status);
  } else {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    ctx.holdOpen?.(req);
    result = await integrations.connect(kind, body);
  }
  return result.ok ? list() : json({ error: result.error }, result.status);
}

/** POST /api/pick-folder {start?}: opens the native folder dialog on this Mac; answers {dir} or {cancelled: true} once it closes. */
async function pickFolderRoute(req: Request, ctx: Ctx): Promise<Response> {
  const picker = ctx.deps.pickFolder;
  if (!picker) return json({ error: "The folder picker is only available on macOS. Type the path instead." }, 501);
  if (req.method !== "POST") return methodNotAllowed();
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const start = isRecord(body) ? body.start : undefined;
  if (start !== undefined && typeof start !== "string") return json({ error: "start must be text" }, 400);
  // The dialog stays up as long as the user needs it; an idle timeout would drop the request meanwhile.
  ctx.holdOpen?.(req);
  try {
    return json(await picker.pick(start));
  } catch (e) {
    if (e instanceof PickerBusyError) return json({ error: e.message }, 409);
    return json({ error: `The folder picker failed: ${(e as Error).message}` }, 500);
  }
}

/** GET /api/recent-folders: returns the current recent-folder list without caching. */
async function recentFoldersRoute(req: Request, ctx: Ctx): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed();
  const response = json({ folders: await ctx.deps.recentFolders?.() ?? [] });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

type ApiHandler = (req: Request, url: URL, ctx: Ctx, match: RegExpMatchArray) => Response | Promise<Response>;
type ApiRoute = readonly [method: string, path: RegExp, handler: ApiHandler];

// Wildcard methods retain each endpoint's existing method handling, including its 404/405 distinctions.
const API_ROUTES: readonly ApiRoute[] = [
  ["*", /^\/api\/update$/, (req, url, ctx) => updateRoute(req, url, ctx)],
  ["*", /^\/api\/settings$/, (req, _url, ctx) => settingsRoute(req, ctx)],
  ["*", /^\/api\/recent-folders$/, (req, _url, ctx) => recentFoldersRoute(req, ctx)],
  ["*", /^\/api\/pick-folder$/, (req, _url, ctx) => pickFolderRoute(req, ctx)],
  ["*", /^\/api\/integrations(?:\/.*)?$/, (req, url, ctx) => integrationsRoute(req, url, ctx)],
  ["*", /^\/api\/approvals(?:\/.*)?$/, (req, url, ctx) => approvalsRoute(req, url, ctx)],
  ["*", /^\/api\/groups(?:\/.*)?$/, (req, url, ctx) => groupsRoute(req, url, ctx)],
  ["POST", /^\/api\/sessions$/, (req, url, ctx) => postRoute(req, url, ctx)],
  ["POST", /^\/api\/sessions\/([^/]+)\/close$/, (_req, _url, ctx, match) => withId(match, (id) => closeRoute(ctx, id))],
  ["POST", /^\/api\/sessions\/([^/]+)\/input$/, (req, _url, ctx, match) => withId(match, (id) => inputRoute(req, ctx, id))],
  ["POST", /^\/api\/sessions\/([^/]+)\/attachments$/, (req, url, ctx, match) => withId(match, (id) => attachmentRoute(req, url, ctx, id))],
  ["POST", /^\/api\/sessions\/([^/]+)\/mode$/, (req, _url, ctx, match) => withId(match, (id) => setModeRoute(req, ctx, id))],
  ["POST", /^\/api\/sessions\/([^/]+)\/model$/, (req, _url, ctx, match) => withId(match, (id) => setSettingRoute(req, ctx, id, "model"))],
  ["POST", /^\/api\/sessions\/([^/]+)\/effort$/, (req, _url, ctx, match) => withId(match, (id) => setSettingRoute(req, ctx, id, "effort"))],
  ["POST", /^\/api\/sessions\/([^/]+)\/rename$/, (req, _url, ctx, match) => withId(match, (id) => renameRoute(req, ctx, id))],
  ["POST", /^\/api\/sessions\/([^/]+)\/group$/, (req, _url, ctx, match) => withId(match, (id) => sessionGroupRoute(req, ctx, id))],
  ["POST", /^\/api\/sessions\/([^/]+)\/resume$/, (_req, _url, ctx, match) => withId(match, (id) => resumeRoute(ctx, id))],
  ["GET", /^\/api\/harnesses$/, (_req, _url, ctx) => json({ harnesses: registeredHarnessIds().map((id) => ({ ...adapterFor(id).descriptor, installed: !!ctx.deps.bins?.[id], launch: !!adapterFor(id).launch, launchable: !!adapterFor(id).launch, resume: !!adapterFor(id).launch && adapterFor(id).launch?.resume !== false })) })],
  ["GET", /^\/api\/sessions$/, (_req, url, ctx) => sessionsRoute(url, ctx.deps.store)],
  ["GET", /^\/api\/metrics$/, (_req, url, ctx) => json(ctx.deps.metrics?.(clampDays(url.searchParams.get("days"))) ?? {})],
  ["GET", /^\/api\/usage$/, (_req, url, ctx) => ctx.deps.usage ? json(ctx.deps.usage(clampDays(url.searchParams.get("days")))) : json({ error: "usage is not available" }, 501)],
  ["GET", /^\/api\/sessions\/([^/]+)\/suggestion$/, (_req, _url, ctx, match) => withId(match, (id) => suggestionRoute(ctx, id))],
  ["GET", /^\/api\/sessions\/([^/]+)(\/events|\/timeline|\/replies|\/artifacts|\/skills|\/document)?$/, (_req, url, ctx, match) => sessionReadRoute(url, ctx.deps.store, match)],
];

function withId(match: RegExpMatchArray, handler: (id: string) => Response | Promise<Response>): Response | Promise<Response> {
  const id = match[1] ? safeDecode(match[1]) : undefined;
  return id ? handler(id) : notFound();
}

function apiRoute(req: Request, url: URL, ctx: Ctx): Response | Promise<Response> {
  for (const [method, path, handler] of API_ROUTES) {
    if (method !== "*" && method !== req.method) continue;
    const match = url.pathname.match(path);
    if (match) return handler(req, url, ctx, match);
  }
  return req.method === "GET" || req.method === "POST" ? notFound() : methodNotAllowed();
}

function sessionReadRoute(url: URL, store: Store, pathMatch: RegExpMatchArray): Response {
  const match = pathMatch;
  const id = match?.[1] ? safeDecode(match[1]) : undefined;
  const session = id ? store.getSession(id) : undefined;
  if (!id || !session) return notFound();
  if (!match?.[2]) return json({ session });
  // The path came from the session's own hooks; only a transcript (.jsonl) is ever read.
  const transcriptAdapter = adapterFor(session).transcript;
  const transcript = transcriptAdapter && session.transcriptPath?.endsWith(".jsonl") ? session.transcriptPath : undefined;
  if (match[2] === "/document") {
    const result = readDocument(transcript, url.searchParams.get("path") ?? "");
    return json(result.body, result.status);
  }
  if (match[2] === "/replies") return json(transcript && transcriptAdapter ? transcriptAdapter.timeline(transcript).details : { replies: {}, said: {}, errors: {}, agents: {} });
  if (match[2] === "/timeline") {
    if (!transcript || !transcriptAdapter || !existsSync(transcript)) return json({ events: store.eventsFor(id, clampLimit(url.searchParams.get("limit") ?? "500")), hasOlder: false, source: "hooks" });
    const raw = Number(url.searchParams.get("turns") ?? 20);
    const count = Number.isFinite(raw) ? Math.min(1000, Math.max(1, Math.floor(raw))) : 20;
    const win = lastTurns(transcriptAdapter.timeline(transcript).events, count);
    const ids = new Set(win.promptIds);
    const extra = store.hookExtrasSince(id, win.events[0]?.ts ?? "", 5000).filter((e) =>
      isRecord(e.payload) && typeof e.payload.prompt_id === "string" && ids.has(e.payload.prompt_id));
    const events = [...win.events, ...extra].sort((a, b) => a.ts.localeCompare(b.ts)).map((e, i) => ({ ...e, id: i + 1, sessionId: id }));
    return json({ events, hasOlder: win.hasOlder, source: "transcript" });
  }
  if (match[2] === "/artifacts") return json({ artifacts: transcript ? detectArtifacts(transcript) : [] });
  if (match[2] === "/skills") return json({ skills: transcriptAdapter ? transcriptAdapter.skills(transcript, session.cwd) : sessionSkills(undefined, session.cwd) });
  return json({ events: store.eventsFor(id, clampLimit(url.searchParams.get("limit"))) });
}

// ---------- browser terminal ----------

function launchTarget(ctx: Ctx, name: string): TermTarget | Response {
  const launch = ctx.launches.get(name);
  return launch ? { sock: launch.socket, pane: launch.pane, label: name } : notFound();
}

/** A browser that offered the Switchboard subprotocol must get it back, or it drops the connection. */
const upgradeHeaders = (req: Request) => (offersAppProtocol(req) ? { "Sec-WebSocket-Protocol": WS_PROTOCOL } : undefined);

function terminalUpgrade(req: Request, url: URL, server: Server<WsData>, ctx: Ctx, kind: string, key: string, credential: Credential): Response | undefined {
  const t = ctx.deps.terminal;
  if (!t) return json({ error: "the terminal is not available" }, 501);
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const target = kind === "sessions" ? sessionTarget(ctx.deps.store, key) : launchTarget(ctx, key);
  if (target instanceof Response) return target;
  if (kind === "sessions") {
    const problem = bindingProblem(ctx.deps.store, ctx.deps.store.getSession(key), target, ctx.deps.probe ?? realProbe);
    if (problem) return json({ error: problem.error }, problem.status);
  }
  if (!isPaneId(target.pane)) return json({ error: "invalid tmux pane" }, 400);
  const sock = checkSocket(target.sock, t.uid);
  if (!sock.ok) return json({ error: `tmux socket rejected (${sock.reason})` }, 409);
  if (ctx.terminals.size >= MAX_TERMINALS) return json({ error: "too many open terminals" }, 429);
  const session = kind === "sessions" ? ctx.deps.store.getSession(key) : undefined;
  const owner = session ?? (kind === "launches" ? paneSession(ctx, target) : undefined);
  const readOnly = owner ? !descriptorFor(owner).caps.input : false;
  const data: TermData = { kind: "term", credential, target, readOnly, launch: kind === "launches" && !owner, checkedAt: Date.now(), cols: clampSize(url.searchParams.get("cols"), 80), rows: clampSize(url.searchParams.get("rows"), 24) };
  return server.upgrade(req, { data, headers: upgradeHeaders(req) }) ? undefined : json({ error: "websocket upgrade failed" }, 400);
}

function closeQuietly(ws: ServerWebSocket<WsData>, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}

function startTerminal(ws: ServerWebSocket<WsData>, data: TermData, ctx: Ctx): void {
  const t = ctx.deps.terminal;
  if (!t) return closeQuietly(ws, 1011, "terminal not available");
  const { sock, pane, label } = data.target;
  let location: ReturnType<typeof paneLocation>;
  try {
    location = paneLocation(t.run, sock, pane);
  } catch {
    return closeQuietly(ws, 1011, "tmux pane not found");
  }
  const web = webSessionName();
  try {
    const handle = t.open({
      argv: ["tmux", ...attachArgs({ sock, pane, web, ...location })],
      env: t.env,
      cols: data.cols,
      rows: data.rows,
      onData: (bytes) => {
        if (ws.send(bytes) === -1 && ws.getBufferedAmount() > MAX_BUFFERED_BYTES) closeQuietly(ws, 1013, "client too slow");
      },
      onExit: (code) => {
        ctx.terminals.delete(handle);
        ctx.deps.log?.(`sb: terminal closed for ${label} (tmux exit ${code})`);
        closeQuietly(ws, 1000, `terminal ended (tmux exit ${code})`);
      },
    });
    data.handle = handle;
    ctx.terminals.add(handle);
    ctx.deps.log?.(`sb: terminal opened for ${label} (${pane})`);
  } catch (e) {
    ctx.deps.log?.(`sb: terminal failed for ${label}: ${String(e)}`);
    closeQuietly(ws, 1011, "could not start the terminal");
  }
}

const PANE_RECHECK_MS = 2000;

/** The live session running in this tmux pane, if any. Fails closed: one input-less session among several wins. */
function paneSession(ctx: Ctx, target: TermTarget): SessionState | undefined {
  const owners = ctx.deps.store.liveSessions().filter((s) => s.tmuxSocket === target.sock && s.tmuxPane === target.pane);
  return owners.find((s) => !descriptorFor(s).caps.input) ?? owners[0];
}

/** Once a launched pane's session appears, its harness decides for good whether keystrokes pass. */
function resolveLaunchOwner(data: TermData, ctx: Ctx): void {
  data.checkedAt = Date.now();
  const owner = paneSession(ctx, data.target);
  if (!owner) return;
  data.readOnly = !descriptorFor(owner).caps.input;
  data.launch = false;
}

/** Binary frames are keystrokes; text frames are JSON control messages ({type: "resize", cols, rows}). */
function terminalInput(data: TermData, message: string | Uint8Array, ctx: Ctx): void {
  const handle = data.handle;
  if (!handle) return;
  if (typeof message !== "string") {
    if (data.launch && Date.now() - (data.checkedAt ?? 0) >= PANE_RECHECK_MS) resolveLaunchOwner(data, ctx);
    if (!data.readOnly) handle.write(message);
    return;
  }
  let control: unknown;
  try {
    control = JSON.parse(message);
  } catch {
    return;
  }
  if (!isRecord(control) || control.type !== "resize") return;
  data.cols = clampSize(control.cols, data.cols);
  data.rows = clampSize(control.rows, data.rows);
  handle.resize(data.cols, data.rows);
}

function stopTerminal(data: TermData, ctx: Ctx): void {
  if (!data.handle) return;
  data.handle.close();
  ctx.terminals.delete(data.handle);
}

// ---------- routing ----------

function route(req: Request, server: Server<WsData>, ctx: Ctx): Response | undefined | Promise<Response> {
  const deps = ctx.deps;
  const url = new URL(req.url);
  const port = server.port ?? deps.port;
  if (!hostAllowed(req, port)) return json({ error: "forbidden host" }, 403);
  if (url.pathname === "/api/health") return json({ ok: true, version: deps.version, ...(deps.uiBundle ? { ui: deps.uiBundle } : {}) });
  const ui = uiRoute(req, url, deps);
  if (ui) return ui;
  const isStream = url.pathname === "/api/stream";
  const terminal = url.pathname.match(TERMINAL_RE);
  if (!originAllowed(req, port, isStream || !!terminal || req.method !== "GET")) return json({ error: "forbidden origin" }, 403);
  if (url.pathname === "/api/login" && req.method === "POST") return loginRoute(req, deps);
  const credential = authenticate(req, { token: deps.token, store: deps.store, nowMs: Date.now() });
  if (!credential) return json({ error: "unauthorized" }, 401);
  if (terminal?.[1] && terminal[2]) {
    const key = safeDecode(terminal[2]);
    return key ? terminalUpgrade(req, url, server, ctx, terminal[1], key, credential) : notFound();
  }
  if (!isStream) return apiRoute(req, url, ctx);
  return server.upgrade(req, { data: { kind: "stream", credential }, headers: upgradeHeaders(req) }) ? undefined : json({ error: "websocket upgrade failed" }, 400);
}

export function createServer(deps: HttpDeps) {
  const ctx: Ctx = { deps, terminals: deps.terminals ?? new Set(), launches: new Map(), sockets: new Set(), modeChanges: new Set() };
  const server = Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port: deps.port,
    development: false,
    error(error) {
      console.error("sb: HTTP request failed:", error);
      return json({ error: "internal error" }, 500);
    },
    // The largest body is an attachment (the slack lets its route say so itself). Each JSON route keeps its
    // own, smaller cap in readJson, which stops reading there, chunked bodies without Content-Length included.
    maxRequestBodySize: MAX_ATTACHMENT_BYTES + 64 * 1024,
    fetch: (req, server) => route(req, server, ctx),
    websocket: {
      open(ws) {
        ctx.sockets.add(ws);
        if (ws.data.kind === "stream") ws.subscribe(TOPIC);
        else startTerminal(ws, ws.data, ctx);
      },
      message(ws, message) {
        if (ws.data.kind === "term") terminalInput(ws.data, message, ctx);
      },
      close(ws) {
        ctx.sockets.delete(ws);
        if (ws.data.kind === "term") stopTerminal(ws.data, ctx);
      },
    },
  });
  ctx.publish = (message) => server.publish(TOPIC, message);
  ctx.holdOpen = (req) => server.timeout(req, 0);
  contexts.set(server, ctx);
  return server;
}

export type AppServer = ReturnType<typeof createServer>;

/** Adopt a rotated master token (`sb logout`, upgrade): the old one stops working at once. */
export function setServerToken(server: AppServer, token: string): void {
  const ctx = contexts.get(server);
  if (ctx) ctx.deps.token = token;
}

/** Closes WebSockets (live feeds, terminals) whose sign-in was revoked or expired, or whose token was rotated. */
export function revalidateSockets(server: AppServer, nowMs: number): number {
  const ctx = contexts.get(server);
  if (!ctx) return 0;
  let closed = 0;
  for (const ws of ctx.sockets) {
    if (stillValid(ws.data.credential, { token: ctx.deps.token, store: ctx.deps.store, nowMs })) continue;
    closeQuietly(ws, 1008, "signed out");
    closed++;
  }
  return closed;
}

const approvalMessage = (approval: Approval) => JSON.stringify({ type: "approval", approval });

export function publishApprovals(server: AppServer, approvals: Approval[]): void {
  for (const approval of approvals) server.publish(TOPIC, approvalMessage(approval));
}

export function publishSessions(server: AppServer, sessions: SessionState[]): void {
  for (const session of sessions) server.publish(TOPIC, JSON.stringify({ type: "session", session }));
}

/** Server settings changed (Settings page, `sb afk`, an app connected or disconnected): dashboards update their AFK toggle. */
export function publishSettings(server: AppServer, settings: unknown): void {
  server.publish(TOPIC, JSON.stringify({ type: "settings", settings }));
}

export function publishUsage(server: AppServer, usage: UsageSummary): void {
  server.publish(TOPIC, JSON.stringify({ type: "usage", usage }));
}

