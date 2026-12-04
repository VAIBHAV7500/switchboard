/**
 * Who may use the API. Nothing is ambient: browsers send cookies to every port on 127.0.0.1 (cookies
 * don't isolate ports, RFC 6265 §8.5), and a non-browser client can forge Host and Origin, so a cookie
 * seen by another local server could be replayed. Instead:
 * - programs send the master token (`config.json`) as `Authorization: Bearer`;
 * - the dashboard holds a per-sign-in secret in localStorage (scoped to this exact origin, port
 *   included) and sends it as `Authorization: Bearer`, or, for WebSockets (no custom headers in
 *   browsers), as the subprotocol `sb.auth.<secret>` next to `sb`;
 * - `sb open` passes a one-time ticket (60 s) in the URL fragment, swapped at `POST /api/login` for a
 *   sign-in: the master token never reaches the browser.
 * Sign-ins are stored as hashes, expire after 7 idle days (30 at most), and `sb logout` revokes them.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "./db";

export const IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** last_seen is refreshed at most this often, so a busy dashboard doesn't write on every request. */
export const TOUCH_MS = 5 * 60 * 1000;
export const TICKET_MS = 60 * 1000;
/** The dashboard's WebSocket subprotocol; the server echoes it to accept. */
export const WS_PROTOCOL = "sb";
export const AUTH_PROTOCOL_PREFIX = "sb.auth.";
const SECRET_RE = /^[0-9a-f]{64}$/;

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export const hashSecret = (secret: string): string => createHash("sha256").update(secret).digest("hex");
const newSecret = () => randomBytes(32).toString("hex");

/** Starts a sign-in; returns the secret for the dashboard (only its hash is stored). */
export function newSession(store: Store, nowMs: number): string {
  const secret = newSecret();
  store.createWebSession(hashSecret(secret), new Date(nowMs).toISOString());
  return secret;
}

/** A one-time sign-in ticket for `sb open` (only its hash is stored). */
export function issueTicket(store: Store, nowMs: number): string {
  const ticket = newSecret();
  store.createLoginTicket(hashSecret(ticket), new Date(nowMs + TICKET_MS).toISOString());
  return ticket;
}

/** Uses up a ticket; true if it existed and hadn't expired. */
export function redeemTicket(store: Store, ticket: unknown, nowMs: number): boolean {
  if (typeof ticket !== "string" || !SECRET_RE.test(ticket)) return false;
  const expires = store.takeLoginTicket(hashSecret(ticket));
  return expires !== undefined && nowMs <= Date.parse(expires);
}

export function sessionUsable(s: { createdAt: string; lastSeen: string }, nowMs: number): boolean {
  return nowMs - Date.parse(s.lastSeen) <= IDLE_MS && nowMs - Date.parse(s.createdAt) <= MAX_AGE_MS;
}

/** What a request authenticated with; kept on WebSockets so they can be re-checked later. */
export type Credential = { kind: "token"; token: string } | { kind: "sign-in"; id: string };

export interface AuthDeps {
  token: string;
  store: Store;
  nowMs: number;
}

function signIn(store: Store, secret: string, nowMs: number): Credential | undefined {
  if (!SECRET_RE.test(secret)) return undefined;
  const id = hashSecret(secret);
  const session = store.webSession(id);
  if (!session || !sessionUsable(session, nowMs)) return undefined;
  if (nowMs - Date.parse(session.lastSeen) > TOUCH_MS) store.touchWebSession(id, new Date(nowMs).toISOString());
  return { kind: "sign-in", id };
}

const offeredProtocols = (req: Request): string[] =>
  (req.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

/** Whether a WebSocket client asked for the Switchboard subprotocol (the server must then echo it). */
export const offersAppProtocol = (req: Request): boolean => offeredProtocols(req).includes(WS_PROTOCOL);

export function authenticate(req: Request, deps: AuthDeps): Credential | undefined {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const value = auth.slice("Bearer ".length);
    return safeEqual(value, deps.token) ? { kind: "token", token: value } : signIn(deps.store, value, deps.nowMs);
  }
  const fromProtocol = offeredProtocols(req).find((p) => p.startsWith(AUTH_PROTOCOL_PREFIX));
  return fromProtocol ? signIn(deps.store, fromProtocol.slice(AUTH_PROTOCOL_PREFIX.length), deps.nowMs) : undefined;
}

/** Is a credential still good (sign-in not revoked or expired; token not rotated)? */
export function stillValid(c: Credential, deps: AuthDeps): boolean {
  if (c.kind === "token") return safeEqual(c.token, deps.token);
  const session = deps.store.webSession(c.id);
  return !!session && sessionUsable(session, deps.nowMs);
}
