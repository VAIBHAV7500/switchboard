import type { Approval, ApprovalOutcome, ChannelKind, DetectedArtifact, Group, SessionDocument, SessionState, SessionStatus, TurnDetails, UsageSummary } from "../../src/core/types";
import { descriptorFor, isBuiltinHarness, isValidHarnessId, type HarnessDescriptor, type HarnessId } from "../../src/core/harnesses";
import type { PickResult } from "../../src/server/folder-picker";
import type { IntegrationStatus } from "../../src/server/integrations/manager";
import type { LaunchResult } from "../../src/server/launcher";
import type { UpdateInfo, UpdateRun } from "../../src/core/update";
import { DEFAULT_WINDOW_DAYS } from "./board-window";

export type { IntegrationStatus, LaunchResult };
export type { UpdateInfo, UpdateRun };

export interface EventItem {
  id: number;
  sessionId: string;
  ts: string;
  event: string;
  payload: unknown;
}

export class SignedOutError extends Error {
  constructor() {
    super("signed out");
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * The dashboard's sign-in lives in localStorage: scoped to this exact origin (port included), so no
 * other local server ever receives it, unlike a cookie. It is sent as a Bearer header; no cookies.
 */
const SIGN_IN_KEY = "sb.signIn";
const SECRET_RE = /^[0-9a-f]{64}$/;
const browserStorage = (): KeyValueStore | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);

export function storedSignIn(storage = browserStorage()): string | undefined {
  const value = storage?.getItem(SIGN_IN_KEY) ?? undefined;
  return value && SECRET_RE.test(value) ? value : undefined;
}

export function forgetSignIn(storage = browserStorage()): void {
  storage?.removeItem(SIGN_IN_KEY);
}

/** `sb open` passes a one-time ticket in the URL fragment, which is never sent to the server. */
export function ticketFromHash(hash: string): string | undefined {
  return hash.match(/(?:^#|&)ticket=([0-9a-f]{64})(?:&|$)/)?.[1];
}

/** Swap the ticket for this tab's sign-in and keep it. */
export async function login(ticket: string, fetchImpl: Fetch = fetch, storage = browserStorage()): Promise<boolean> {
  const res = await fetchImpl("/api/login", { credentials: "omit", method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket }) });
  if (!res.ok) return false;
  const token = ((await res.json().catch(() => ({}))) as { token?: unknown }).token;
  if (typeof token !== "string" || !SECRET_RE.test(token)) return false;
  storage?.setItem(SIGN_IN_KEY, token);
  return true;
}

/** Request options carrying the sign-in (and never cookies). */
function authed(init: RequestInit = {}): RequestInit {
  const secret = storedSignIn();
  return { ...init, credentials: "omit", headers: { ...((init.headers as Record<string, string> | undefined) ?? {}), ...(secret ? { Authorization: `Bearer ${secret}` } : {}) } };
}

function signedOut(): never {
  forgetSignIn();
  throw new SignedOutError();
}

/** WebSocket subprotocols: browsers can't set headers on a WebSocket, so the sign-in rides as `sb.auth.<secret>`. */
export function wsProtocols(secret = storedSignIn()): string[] {
  return secret ? ["sb", `sb.auth.${secret}`] : ["sb"];
}

async function getJson<T>(path: string, fetchImpl: Fetch): Promise<T> {
  const res = await fetchImpl(path, authed());
  if (res.status === 401) signedOut();
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** The server's dashboard bundle (`ui`), to tell a tab left open across an update. */
export async function fetchHealth(fetchImpl: Fetch = fetch): Promise<{ version?: string; ui?: string }> {
  const res = await fetchImpl("/api/health", { credentials: "omit" });
  return res.ok ? ((await res.json()) as { version?: string; ui?: string }) : {};
}

/** This tab's bundle: the file name of its module script. */
export function currentBundle(doc: Pick<Document, "querySelector"> = document): string | undefined {
  const src = doc.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src");
  return src?.split("/").at(-1) || undefined;
}

/** True only when both are known and differ (an unknown bundle never nags). */
export const isStaleBundle = (mine: string | undefined, server: string | undefined): boolean => !!mine && !!server && mine !== server;

export async function fetchUsage(days = 7, fetchImpl: Fetch = fetch): Promise<UsageSummary> {
  return getJson<UsageSummary>(`/api/usage?days=${days}`, fetchImpl);
}

export interface RecentFolder { dir: string; name: string; lastUsed: string; repoRoot?: string }

export async function fetchRecentFolders(fetchImpl: Fetch = fetch): Promise<RecentFolder[]> {
  return (await getJson<{ folders: RecentFolder[] }>("/api/recent-folders", fetchImpl)).folders;
}

export async function fetchApprovals(fetchImpl: Fetch = fetch): Promise<Approval[]> {
  return (await getJson<{ approvals: Approval[] }>("/api/approvals", fetchImpl)).approvals;
}

/** One session, including ones that have left the board; undefined when this machine has no record of it. */
export async function fetchSession(sessionId: string, fetchImpl: Fetch = fetch): Promise<SessionState | undefined> {
  const res = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}`, authed());
  if (res.status === 401) signedOut();
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`session: HTTP ${res.status}`);
  return ((await res.json()) as { session: SessionState }).session;
}

export async function fetchEvents(sessionId: string, limit = 50, fetchImpl: Fetch = fetch): Promise<EventItem[]> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/events?limit=${limit}`;
  return (await getJson<{ events: EventItem[] }>(path, fetchImpl)).events;
}

/** Load complete turns from the session's transcript when available. */
export async function fetchTimeline(sessionId: string, turns: number, fetchImpl: Fetch = fetch): Promise<{ events: EventItem[]; hasOlder: boolean }> {
  return getJson(`/api/sessions/${encodeURIComponent(sessionId)}/timeline?turns=${turns}`, fetchImpl);
}

/** What the session's transcript adds to its turns: replies, Claude's text between tool calls, tool errors, subagent links. */
export async function fetchTurnDetails(sessionId: string, fetchImpl: Fetch = fetch): Promise<TurnDetails> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/replies`;
  const d = await getJson<Partial<TurnDetails>>(path, fetchImpl);
  return { replies: d.replies ?? {}, said: d.said ?? {}, errors: d.errors ?? {}, agents: d.agents ?? {} };
}

/** Links and documents auto-detected in the session's transcript, newest first. */
export async function fetchDetectedArtifacts(sessionId: string, fetchImpl: Fetch = fetch): Promise<DetectedArtifact[]> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`;
  return (await getJson<{ artifacts: DetectedArtifact[] }>(path, fetchImpl)).artifacts;
}

export type DocumentLoad =
  | { kind: "ok"; doc: SessionDocument }
  | { kind: "gone" }
  | { kind: "binary" }
  | { kind: "error"; message: string };

/** Read a detected document through the authenticated session endpoint. */
export async function fetchDocument(sessionId: string, path: string, fetchImpl: Fetch = fetch): Promise<DocumentLoad> {
  try {
    const res = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}/document?path=${encodeURIComponent(path)}`, authed());
    if (res.status === 401) signedOut();
    if (!res.ok) {
      const data = await res.json().catch(() => ({})) as { error?: string; gone?: boolean; binary?: boolean };
      if (res.status === 404 && data.gone) return { kind: "gone" };
      if (res.status === 415 && data.binary) return { kind: "binary" };
      return { kind: "error", message: data.error || `HTTP ${res.status}` };
    }
    return { kind: "ok", doc: await res.json() as SessionDocument };
  } catch (error) {
    if (error instanceof SignedOutError) throw error;
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

type Loc = { protocol: string; host: string };
const wsScheme = (loc: Loc) => (loc.protocol === "https:" ? "wss" : "ws");

export function streamUrl(loc: Loc): string {
  return `${wsScheme(loc)}://${loc.host}/api/stream`;
}

/** A live session by id, or a session Switchboard just launched (by tmux name) that hasn't sent its first hook yet. */
export type TerminalTarget = { kind: "session"; id: string } | { kind: "launch"; name: string };

/** The terminal authenticates through the WebSocket subprotocol (`wsProtocols`); nothing secret goes in this URL. */
export function terminalUrl(loc: Loc, target: TerminalTarget, cols: number, rows: number): string {
  const path = target.kind === "session" ? `sessions/${encodeURIComponent(target.id)}` : `launches/${encodeURIComponent(target.name)}`;
  return `${wsScheme(loc)}://${loc.host}/api/${path}/terminal?cols=${cols}&rows=${rows}`;
}

export class RequestFailed extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function postJson<T>(path: string, body: unknown, fetchImpl: Fetch): Promise<T> {
  const init = authed(body !== undefined ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { method: "POST" });
  const res = await fetchImpl(path, init);
  if (res.status === 401) signedOut();
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new RequestFailed(data.error ?? `HTTP ${res.status}`, res.status);
  return data as T;
}

/** The board's snapshot for a window of `days`: sessions, and the session groups (older servers send none). */
export async function fetchSnapshot(days: number = DEFAULT_WINDOW_DAYS, fetchImpl: Fetch = fetch): Promise<{ sessions: SessionState[]; groups: Group[] }> {
  const res = await getJson<{ sessions: SessionState[]; groups?: Group[] }>(`/api/sessions?days=${days}`, fetchImpl);
  return { sessions: res.sessions, groups: res.groups ?? [] };
}

export interface GroupInput {
  name: string;
  /** Repositories the group claims: their sessions, including later ones, are in it. */
  repos: string[];
  /** Sessions from other repositories to move into it. */
  sessionIds: string[];
}

/** Creates a group; answers with it and every group as now stored. */
export function createGroup(input: GroupInput, fetchImpl: Fetch = fetch): Promise<{ group: Group; groups: Group[] }> {
  return postJson("/api/groups", input, fetchImpl);
}

/** Renames a group, replaces its repositories and moves sessions into it. */
export function updateGroup(id: string, input: Partial<GroupInput>, fetchImpl: Fetch = fetch): Promise<{ group: Group; groups: Group[] }> {
  return postJson(`/api/groups/${encodeURIComponent(id)}`, input, fetchImpl);
}

/** Deletes a group: its sessions go back to their repository lanes. */
export function deleteGroup(id: string, fetchImpl: Fetch = fetch): Promise<{ groups: Group[] }> {
  return postJson(`/api/groups/${encodeURIComponent(id)}/delete`, undefined, fetchImpl);
}

/** Moves one session into a group, or out of every group (null). */
export function setSessionGroup(sessionId: string, groupId: string | null, fetchImpl: Fetch = fetch): Promise<{ session: SessionState }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/group`, { groupId }, fetchImpl);
}

export interface HarnessInfo extends HarnessDescriptor {
  installed: boolean;
  launchable: boolean;
  resume: boolean;
}

export async function fetchHarnesses(fetchImpl: Fetch = fetch): Promise<HarnessInfo[]> {
  const { harnesses } = await getJson<{ harnesses: (Partial<HarnessInfo> & { id: unknown })[] }>("/api/harnesses", fetchImpl);
  return harnesses.filter((item) => isValidHarnessId(item.id)).map((item) => {
    const id = item.id as string;
    const fallback = descriptorFor(id);
    return { ...fallback, ...item, id, installed: item.installed === true,
      launchable: item.launchable ?? isBuiltinHarness(id), resume: item.resume ?? isBuiltinHarness(id) };
  });
}

export function createSession(input: { name: string; dir: string; harness?: HarnessId; model?: string; effort?: string }, fetchImpl: Fetch = fetch): Promise<LaunchResult> {
  return postJson<LaunchResult>("/api/sessions", input, fetchImpl);
}

/** What Browse… came back with: the chosen folder, the error to show, or neither when the dialog was cancelled. */
export interface PickOutcome {
  dir?: string;
  error?: string;
}

/** New session's Browse…: opens the native folder dialog on this Mac (at `start`, if that is a real folder) and resolves once it closes. Never rejects. */
export async function pickFolder(start: string, fetchImpl: Fetch = fetch): Promise<PickOutcome> {
  const from = start.trim();
  try {
    const result = await postJson<PickResult>("/api/pick-folder", from ? { start: from } : {}, fetchImpl);
    return "dir" in result ? { dir: result.dir } : {};
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Answers a waiting permission request; the session's terminal dialog closes when Claude gets it. */
export async function decideApproval(id: string, decision: Exclude<ApprovalOutcome, "answered">, fetchImpl: Fetch = fetch): Promise<Approval> {
  return (await postJson<{ approval: Approval }>(`/api/approvals/${encodeURIComponent(id)}`, { decision }, fetchImpl)).approval;
}

/** Answers a plan review, including the permission mode or optional revision feedback. */
export async function decidePlan(id: string, decision: { decision: "allow"; mode: "default" | "acceptEdits" } | { decision: "deny"; message?: string }, fetchImpl: Fetch = fetch): Promise<Approval> {
  return (await postJson<{ approval: Approval }>(`/api/approvals/${encodeURIComponent(id)}`, decision, fetchImpl)).approval;
}

/** Answers a waiting AskUserQuestion: one answer per question, in order. */
export async function answerQuestion(id: string, answers: string[], fetchImpl: Fetch = fetch): Promise<Approval> {
  return (await postJson<{ approval: Approval }>(`/api/approvals/${encodeURIComponent(id)}`, { decision: "answer", answers }, fetchImpl)).approval;
}

export function resumeSession(sessionId: string, fetchImpl: Fetch = fetch): Promise<LaunchResult> {
  return postJson<LaunchResult>(`/api/sessions/${encodeURIComponent(sessionId)}/resume`, undefined, fetchImpl);
}

/** Moves a live session to Done; the server also kills the `sb-*` tmux session it runs in (one of the user's own is left alone). */
export function closeSession(sessionId: string, fetchImpl: Fetch = fetch): Promise<{ session: SessionState }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/close`, undefined, fetchImpl);
}

/** Renames a session: the server types /rename into it. `pending`: sent, but Claude hasn't saved the name yet. */
export function renameSession(sessionId: string, name: string, fetchImpl: Fetch = fetch): Promise<{ session?: SessionState; pending?: true }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/rename`, { name }, fetchImpl);
}

/**
 * Types a message into the session's prompt and presses Enter, as if written in its terminal. `attachments` are
 * paths `uploadAttachment` answered: images go in as Claude's own [Image #N], other files as `@` mentions.
 */
export function sendInput(sessionId: string, text: string, attachments: string[] = [], fetchImpl: Fetch = fetch): Promise<{ sent: true }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/input`, attachments.length ? { text, attachments } : { text }, fetchImpl);
}

/** A file saved on the server for the session's next message. */
export interface Attachment {
  path: string;
  name: string;
  size: number;
  image: boolean;
}

/** Largest file the server takes (it says so too, past this). */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Saves a file (or a pasted image) for the session's next message. */
export async function uploadAttachment(sessionId: string, file: File, fetchImpl: Fetch = fetch): Promise<Attachment> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/attachments?name=${encodeURIComponent(file.name)}`;
  const res = await fetchImpl(path, authed({ method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file }));
  if (res.status === 401) signedOut();
  const data = (await res.json().catch(() => ({}))) as { error?: string; attachment?: Attachment };
  if (!res.ok || !data.attachment) throw new RequestFailed(data.error ?? `HTTP ${res.status}`, res.status);
  return data.attachment;
}

/** A command the / menu offers: one of the session's skills or commands, or a Claude Code built-in. */
export interface SkillItem {
  name: string;
  description?: string;
}

export async function fetchSkills(sessionId: string, fetchImpl: Fetch = fetch): Promise<SkillItem[]> {
  return (await getJson<{ skills: SkillItem[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/skills`, fetchImpl)).skills;
}

/** Switches the session's permission mode (the server presses Shift+Tab until its footer shows it). */
export function setMode(sessionId: string, mode: string, fetchImpl: Fetch = fetch): Promise<{ mode: string }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/mode`, { mode }, fetchImpl);
}

/** Change the live session's model or effort through its terminal. */
export function setModel(sessionId: string, model: string, fetchImpl: Fetch = fetch): Promise<{ session?: SessionState; pending?: true }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/model`, { model }, fetchImpl);
}

export function setEffort(sessionId: string, effort: string, fetchImpl: Fetch = fetch): Promise<{ session?: SessionState; pending?: true }> {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/effort`, { effort }, fetchImpl);
}

/** Server-side preferences (config.json); `macNotificationsForcedOff` means SWITCHBOARD_NOTIFY=off overrides the switch. */
export interface ServerSettings {
  /** Older servers omit this; new sessions default to Claude Code. */
  defaultHarness?: HarnessId;
  /** Older servers do not send updateCheck; absent means on. */
  updateCheck?: boolean;
  notifyOn: SessionStatus[];
  macNotifications: boolean;
  webApprovals: boolean;
  /** AFK mode: requests also go to `afkChannel` (turning it on turns web approvals on). */
  afk: boolean;
  afkChannel: ChannelKind | null;
  /** The connected apps AFK mode can use (read-only). */
  afkChannels: ChannelKind[];
  /** The statuses AFK mode messages you about; Needs approval covers the requests themselves. */
  afkNotifyOn: SessionStatus[];
  /** Opt-in to typing replies into sessions while AFK; absent on older servers means off. */
  afkReplies?: boolean;
  macNotificationsForcedOff: boolean;
}

/** Read the cached update state, or explicitly check the upstream branch. */
export function fetchUpdate(refresh = false, fetchImpl: Fetch = fetch): Promise<UpdateInfo> {
  return getJson(`/api/update${refresh ? "?refresh=1" : ""}`, fetchImpl);
}

/** Start an update; conflicts and unavailable updates retain the server's reason and status. */
export function startUpdate(fetchImpl: Fetch = fetch): Promise<{ run: UpdateRun }> {
  return postJson("/api/update", undefined, fetchImpl);
}

export async function fetchSettings(fetchImpl: Fetch = fetch): Promise<ServerSettings> {
  return (await getJson<{ settings: ServerSettings }>("/api/settings", fetchImpl)).settings;
}

/** Saves a partial update; answers with every setting as now stored. */
export async function saveSettings(patch: Partial<Omit<ServerSettings, "macNotificationsForcedOff" | "afkChannels">>, fetchImpl: Fetch = fetch): Promise<ServerSettings> {
  return (await postJson<{ settings: ServerSettings }>("/api/settings", patch, fetchImpl)).settings;
}

/** Slack and Telegram (AFK mode): each one's state; credentials never come back. */
export async function fetchIntegrations(fetchImpl: Fetch = fetch): Promise<IntegrationStatus[]> {
  return (await getJson<{ integrations: IntegrationStatus[] }>("/api/integrations", fetchImpl)).integrations;
}

/** Connects an app with its credentials (Telegram then waits for the pairing link). Rejects with the server's reason. */
export async function connectIntegration(kind: ChannelKind, credentials: Record<string, string>, fetchImpl: Fetch = fetch): Promise<IntegrationStatus[]> {
  return (await postJson<{ integrations: IntegrationStatus[] }>(`/api/integrations/${kind}`, credentials, fetchImpl)).integrations;
}

/** What a credentials check found: that they work, and anything that would still get in the way (a shared Slack app). */
export interface CheckResult {
  detail: string;
  warning?: string;
}

/** Tests credentials without saving them; resolves what was checked, rejects with why they don't work. */
export async function checkIntegration(kind: ChannelKind, credentials: Record<string, string>, fetchImpl: Fetch = fetch): Promise<CheckResult> {
  return postJson<CheckResult>(`/api/integrations/${kind}/check`, credentials, fetchImpl);
}

export async function disconnectIntegration(kind: ChannelKind, fetchImpl: Fetch = fetch): Promise<IntegrationStatus[]> {
  return (await postJson<{ integrations: IntegrationStatus[] }>(`/api/integrations/${kind}/disconnect`, undefined, fetchImpl)).integrations;
}

/** Sends a test message through a connected app. */
export async function testIntegration(kind: ChannelKind, fetchImpl: Fetch = fetch): Promise<IntegrationStatus[]> {
  return (await postJson<{ integrations: IntegrationStatus[] }>(`/api/integrations/${kind}/test`, undefined, fetchImpl)).integrations;
}

/** Fetches the terminal's suggested next message, if present. */
export async function fetchSuggestion(sessionId: string, fetchImpl: Fetch = fetch): Promise<string | undefined> {
  const result = await getJson<{ suggestion: string | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/suggestion`, fetchImpl);
  return result.suggestion ?? undefined;
}
