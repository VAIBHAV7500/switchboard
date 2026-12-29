import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { envVar, type Env } from "./env";
import { isRecord } from "./json";
import { DEFAULT_HARNESS, HARNESS_IDS, isHarnessId, type HarnessId } from "./harnesses";
import { DEFAULT_NOTIFY_ON } from "./status";
export { DEFAULT_NOTIFY_ON } from "./status";
import { CHANNEL_KINDS, CHANNEL_LABELS, SESSION_STATUSES, type ChannelKind, type SessionStatus } from "./types";

import { version } from "../../package.json";

export const VERSION = version;
export const DEFAULT_PORT = 7430;
const TOKEN_RE = /^[0-9a-f]{64}$/;

export interface AppConfig {
  port: number;
  token: string;
  /** Statuses that trigger a notification (config.json `notifyOn`). */
  notifyOn: SessionStatus[];
  /** Native macOS notifications when no dashboard is open (config.json `macNotifications`; SWITCHBOARD_NOTIFY=off disables). */
  macNotifications: boolean;
  /** Permission prompts can be answered from the dashboard (config.json `webApprovals`; off unless exactly true). */
  webApprovals: boolean;
}

const KNOWN_STATUSES: readonly SessionStatus[] = SESSION_STATUSES;
/** What AFK mode can message you about: the statuses that block a session on you, plus Ended and Idle (Working, Running in background and Compacting never need you). */
export const AFK_NOTIFY_STATUSES: SessionStatus[] = ["needs_approval", "waiting_for_input", "error", "ended", "idle"];
export const DEFAULT_AFK_NOTIFY_ON: SessionStatus[] = ["needs_approval", "waiting_for_input", "error"];

function parseAfkNotifyOn(value: unknown): SessionStatus[] {
  if (!Array.isArray(value)) return DEFAULT_AFK_NOTIFY_ON;
  const valid = AFK_NOTIFY_STATUSES.filter((s) => value.includes(s));
  return valid.length > 0 ? valid : DEFAULT_AFK_NOTIFY_ON;
}

function parseNotifyOn(value: unknown): SessionStatus[] {
  if (!Array.isArray(value)) return DEFAULT_NOTIFY_ON;
  const valid = value.filter((s): s is SessionStatus => KNOWN_STATUSES.includes(s as SessionStatus));
  return valid.length > 0 ? valid : DEFAULT_NOTIFY_ON;
}

export class InvalidConfigError extends Error {}

function readStored(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch (error) {
    if (error instanceof SyntaxError) throw new InvalidConfigError(`invalid config JSON: ${path}`, { cause: error });
    throw error;
  }
  if (!isRecord(parsed)) throw new InvalidConfigError(`invalid config object: ${path}`);
  return parsed;
}

function envPort(env: Env): number | undefined {
  const value = envVar(env, "PORT");
  if (value === undefined) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined;
}

/** Load {port, token}; create the file (mode 0600) with a fresh 256-bit token if missing or invalid. */
export function loadOrCreateConfig(path: string, env: Env = process.env, recover = true): AppConfig {
  let stored: Record<string, unknown>;
  if (!recover && !existsSync(path)) throw new Error(`config missing: ${path}`);
  try {
    stored = readStored(path);
  } catch (e) {
    if (!recover) throw e;
    const backup = `${path}.bad`;
    renameSync(path, backup);
    chmodSync(backup, 0o600);
    console.error(`sb: invalid config moved to ${backup}: ${e}`);
    stored = {};
  }
  const validToken = typeof stored.token === "string" && TOKEN_RE.test(stored.token);
  const validPort = typeof stored.port === "number" && Number.isInteger(stored.port) && stored.port >= 0 && stored.port <= 65535;
  if (!recover && !validToken) throw new Error(`invalid token: ${path}`);
  const token = validToken ? stored.token as string : randomBytes(32).toString("hex");
  const port = validPort ? stored.port as number : DEFAULT_PORT;
  if (recover && (!validToken || !validPort)) {
    if (existsSync(path)) {
      if (!validToken) console.error(`sb: replaced invalid or missing config token: ${path}`);
      if (!validPort) console.error(`sb: replaced invalid or missing config port: ${path}`);
    }
    writeConfig(path, { ...stored, port, token });
  }
  return {
    token,
    port: envPort(env) ?? port,
    notifyOn: parseNotifyOn(stored.notifyOn),
    macNotifications: stored.macNotifications !== false && envVar(env, "NOTIFY") !== "off",
    webApprovals: stored.webApprovals === true,
  };
}

function writeConfig(path: string, next: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.sb-${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/** Turn web approvals on or off, keeping every other key (AFK mode needs them, so off turns it off too); written atomically, mode 0600. */
export function setWebApprovals(path: string, on: boolean): void {
  const stored = readStored(path);
  writeConfig(path, { ...stored, webApprovals: on, ...(!on && stored.afk === true ? { afk: false } : {}) });
}

/** The preferences the dashboard's Settings page can change (the rest of config.json is not a preference). */
export interface Settings {
  defaultHarness: HarnessId;
  updateCheck: boolean;
  notifyOn: SessionStatus[];
  macNotifications: boolean;
  webApprovals: boolean;
  /** AFK mode: permission requests also go to `afkChannel` (config.json `afk`; only ever on together with web approvals). */
  afk: boolean;
  /** Where AFK mode sends requests; null until one is chosen. */
  afkChannel: ChannelKind | null;
  /** The statuses AFK mode messages you about (config.json `afkNotifyOn`); Needs approval covers the requests themselves. */
  afkNotifyOn: SessionStatus[];
  /** Allow paired users to type replies into sessions while AFK mode is on. */
  afkReplies: boolean;
}

const isChannel = (value: unknown): value is ChannelKind => CHANNEL_KINDS.includes(value as ChannelKind);

/** Settings as stored, plus whether SWITCHBOARD_NOTIFY=off overrides `macNotifications`. */
export function readSettings(path: string, env: Env = process.env): Settings & { macNotificationsForcedOff: boolean } {
  const stored = readStored(path);
  return {
    defaultHarness: isHarnessId(stored.defaultHarness) ? stored.defaultHarness : DEFAULT_HARNESS,
    updateCheck: stored.updateCheck !== false,
    notifyOn: parseNotifyOn(stored.notifyOn),
    macNotifications: stored.macNotifications !== false,
    webApprovals: stored.webApprovals === true,
    // The approval hook waits only with web approvals on, so AFK mode without them could deliver nothing.
    afk: stored.afk === true && stored.webApprovals === true,
    afkChannel: isChannel(stored.afkChannel) ? stored.afkChannel : null,
    afkNotifyOn: parseAfkNotifyOn(stored.afkNotifyOn),
    afkReplies: stored.afkReplies === true,
    macNotificationsForcedOff: envVar(env, "NOTIFY") === "off",
  };
}

/**
 * AFK mode's rules, applied to an update that touches it: it needs a connected channel (the chosen one, else the
 * first connected) and web approvals, which it turns on; turning web approvals off turns it off. Returns an error message.
 */
function applyAfkRules(stored: Record<string, unknown>, next: Record<string, unknown>, connected: readonly ChannelKind[]): string | undefined {
  if (next.webApprovals === false) {
    if (next.afk === true) return "AFK mode needs web approvals";
    next.afk = false;
  }
  if (isChannel(next.afkChannel) && !connected.includes(next.afkChannel)) return `connect ${CHANNEL_LABELS[next.afkChannel]} first`;
  if (next.afk !== true) return undefined;
  const chosen = next.afkChannel ?? stored.afkChannel;
  const channel = isChannel(chosen) && connected.includes(chosen) ? chosen : connected[0];
  if (!channel) return "connect Slack or Telegram first";
  next.afkChannel = channel;
  next.webApprovals = true;
  return undefined;
}

/**
 * Validates a partial update and writes it, keeping every other key. `connected` lists the channels AFK mode can use.
 * Returns the new settings, or an error message.
 */
export function updateSettings(path: string, patch: unknown, env: Env = process.env, connected: readonly ChannelKind[] = []): ReturnType<typeof readSettings> | string {
  if (!isRecord(patch)) return "settings must be an object";
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === "macNotifications" || key === "webApprovals" || key === "afk" || key === "afkReplies" || key === "updateCheck") {
      if (typeof value !== "boolean") return `${key} must be true or false`;
      next[key] = value;
    } else if (key === "defaultHarness") {
      if (!isHarnessId(value)) return `defaultHarness must be one of ${HARNESS_IDS.join(", ")}`;
      next[key] = value;
    } else if (key === "afkChannel") {
      if (!isChannel(value)) return `afkChannel must be one of ${CHANNEL_KINDS.join(", ")}`;
      next[key] = value;
    } else if (key === "notifyOn") {
      if (!Array.isArray(value) || !value.every((s) => KNOWN_STATUSES.includes(s as SessionStatus))) return "notifyOn must list known statuses";
      // An empty list would read back as the defaults; turning notifications off is macNotifications.
      if (value.length === 0) return "pick at least one status";
      next[key] = [...new Set(value)];
    } else if (key === "afkNotifyOn") {
      if (!Array.isArray(value) || !value.every((s) => AFK_NOTIFY_STATUSES.includes(s as SessionStatus))) return `afkNotifyOn must list some of ${AFK_NOTIFY_STATUSES.join(", ")}`;
      // An empty list would read back as the defaults; turning AFK messages off is AFK mode's own switch.
      if (value.length === 0) return "pick at least one status";
      next[key] = AFK_NOTIFY_STATUSES.filter((s) => value.includes(s));
    } else {
      return `unknown setting: ${key}`;
    }
  }
  const stored = readStored(path);
  const error = applyAfkRules(stored, next, connected);
  if (error) return error;
  writeConfig(path, { ...stored, ...next });
  return readSettings(path, env);
}

/** Replaces the token (every program and sign-in using the old one stops working); returns the new one. */
export function rotateToken(path: string): string {
  const stored = readStored(path);
  const token = randomBytes(32).toString("hex");
  const port = typeof stored.port === "number" && Number.isInteger(stored.port) ? stored.port : DEFAULT_PORT;
  writeConfig(path, { ...stored, port, token });
  return token;
}

