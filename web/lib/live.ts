import type { Approval, Group, SessionState, UsageSummary } from "../../src/core/types";
import type { ServerSettings } from "./api";

/** The server is on this machine: a retry costs next to nothing, while waiting keeps the board stale. */
export const MAX_BACKOFF_MS = 5_000;
/** The close code the server uses when a sign-in ends (policy violation). */
export const SIGNED_OUT_CODE = 1008;

/** 1s, 2s, 4s, then every 5s, ±10% jitter. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.9 + random() * 0.2));
}

export type LiveMessage =
  | { type: "session"; session: SessionState }
  | { type: "usage"; usage: UsageSummary }
  | { type: "approval"; approval: Approval }
  | { type: "settings"; settings: ServerSettings }
  | { type: "groups"; groups: Group[] };

export function parseMessage(data: unknown): LiveMessage | undefined {
  try {
    const msg = JSON.parse(String(data)) as { type?: string; session?: SessionState; usage?: UsageSummary; approval?: Approval; settings?: ServerSettings; groups?: Group[] };
    if (msg.type === "groups" && Array.isArray(msg.groups)) return { type: "groups", groups: msg.groups };
    if (msg.type === "session" && msg.session?.sessionId) return { type: "session", session: msg.session };
    if (msg.type === "usage" && typeof msg.usage?.today === "string" && Array.isArray(msg.usage.days)) return { type: "usage", usage: msg.usage };
    if (msg.type === "approval" && typeof msg.approval?.id === "string" && typeof msg.approval.sessionId === "string") return { type: "approval", approval: msg.approval };
    if (msg.type === "settings" && typeof msg.settings?.afk === "boolean" && Array.isArray(msg.settings.afkChannels)) return { type: "settings", settings: msg.settings };
    return undefined;
  } catch {
    return undefined;
  }
}

export interface LiveOptions {
  url: string;
  /** Subprotocols for each (re)connect: they carry the sign-in. */
  protocols?(): string[];
  /**
   * Whether the server answers, over plain HTTP and signed in. Asked before every reconnect, so no WebSocket is
   * opened while the server is down: Firefox delays every later WebSocket to an address that saw failed ones
   * (×1.5 per failure, up to a minute), which left the board on "Connecting…" for half a minute after a restart.
   * "signed-out" when the sign-in has ended.
   */
  probe?(): Promise<boolean | "signed-out">;
  /** The server closed the feed because the sign-in ended (revoked or expired): stop reconnecting. */
  onSignedOut?(): void;
  onSession(session: SessionState): void;
  onUsage?(usage: UsageSummary): void;
  onApproval?(approval: Approval): void;
  /** Server settings changed (AFK mode, connected apps). */
  onSettings?(settings: ServerSettings): void;
  /** Session groups changed (every group, as now stored). */
  onGroups?(groups: Group[]): void;
  onState(state: "live" | "reconnecting"): void;
  onReopen?(): void;
}

export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  close(): void;
}

/** The browser by default; tests pass fakes. */
export interface LiveDeps {
  createSocket(url: string, protocols: string[] | undefined): SocketLike;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  random?(): number;
}

const browserDeps = (): LiveDeps => ({
  createSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike,
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
});

export interface LiveHandle {
  close(): void;
  /** Retry now if a reconnect is waiting: the tab became visible (background timers run late) or the network came back. */
  wake(): void;
}

/** WebSocket that reconnects, once the server answers, with backoff; calls onReopen after every reconnect so callers can refetch. */
export function connectLive(opts: LiveOptions, deps: LiveDeps = browserDeps()): LiveHandle {
  let attempt = 0;
  let closed = false;
  let socket: SocketLike | undefined;
  let timer: unknown;
  let waiting = false;
  let probing = false;

  const stopSignedOut = () => {
    closed = true;
    opts.onSignedOut?.();
  };
  const schedule = () => {
    waiting = true;
    timer = deps.setTimer(() => void reconnect(), backoffMs(attempt++, deps.random));
  };
  const reconnect = async () => {
    waiting = false;
    if (closed || probing) return;
    probing = true;
    const answer = opts.probe ? await opts.probe().catch(() => false) : true;
    probing = false;
    if (closed) return;
    if (answer === "signed-out") return stopSignedOut();
    if (answer) open();
    else schedule();
  };
  const open = () => {
    const ws = deps.createSocket(opts.url, opts.protocols?.());
    socket = ws;
    ws.onopen = () => {
      if (attempt > 0) opts.onReopen?.();
      attempt = 0;
      opts.onState("live");
    };
    ws.onmessage = (event) => {
      const msg = parseMessage(event.data);
      if (msg?.type === "session") opts.onSession(msg.session);
      if (msg?.type === "usage") opts.onUsage?.(msg.usage);
      if (msg?.type === "approval") opts.onApproval?.(msg.approval);
      if (msg?.type === "settings") opts.onSettings?.(msg.settings);
      if (msg?.type === "groups") opts.onGroups?.(msg.groups);
    };
    ws.onclose = (event) => {
      if (closed) return;
      if (event.code === SIGNED_OUT_CODE) return stopSignedOut();
      opts.onState("reconnecting");
      schedule();
    };
  };

  open();
  return {
    close() {
      closed = true;
      deps.clearTimer(timer);
      socket?.close();
    },
    wake() {
      if (closed || !waiting) return;
      deps.clearTimer(timer);
      void reconnect();
    },
  };
}
