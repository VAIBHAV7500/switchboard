/**
 * Slack and Telegram credentials for AFK mode, in $SWITCHBOARD_HOME/integrations.json (mode 0600, written
 * atomically). Kept apart from config.json, whose preferences the dashboard reads back: these never leave the server.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isRecord } from "../../core/json";
import type { ChannelKind } from "../../core/types";

export interface TelegramCredentials {
  botToken: string;
  /** Without the @. */
  botUsername: string;
  /** The private chat with the person who paired, and their user id: the only one whose button presses count. */
  chatId: number;
  userId: number;
}

export interface SlackCredentials {
  /** xoxb-…: posts and edits messages. */
  botToken: string;
  /** xapp-…: opens the Socket Mode connection that delivers button presses. */
  appToken: string;
  /** The member whose presses count; requests go to their direct messages with the app. */
  userId: string;
  dmChannel: string;
  team: string;
}

export interface Credentials {
  telegram?: TelegramCredentials;
  slack?: SlackCredentials;
}

const str = (v: unknown): v is string => typeof v === "string" && v !== "";
const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

function toTelegram(v: unknown): TelegramCredentials | undefined {
  if (!isRecord(v) || !str(v.botToken) || !str(v.botUsername) || !int(v.chatId) || !int(v.userId)) return undefined;
  return { botToken: v.botToken, botUsername: v.botUsername, chatId: v.chatId, userId: v.userId };
}

function toSlack(v: unknown): SlackCredentials | undefined {
  if (!isRecord(v) || !str(v.botToken) || !str(v.appToken) || !str(v.userId) || !str(v.dmChannel) || !str(v.team)) return undefined;
  return { botToken: v.botToken, appToken: v.appToken, userId: v.userId, dmChannel: v.dmChannel, team: v.team };
}

/** What is stored; an entry that is incomplete or malformed counts as not connected. */
export function readCredentials(path: string): Credentials {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const telegram = toTelegram(parsed.telegram);
  const slack = toSlack(parsed.slack);
  return { ...(telegram ? { telegram } : {}), ...(slack ? { slack } : {}) };
}

/** The channels with stored credentials, in a fixed order. */
export function connectedKinds(credentials: Credentials): ChannelKind[] {
  return (["slack", "telegram"] as const).filter((kind) => credentials[kind] !== undefined);
}

export function writeCredentials(path: string, credentials: Credentials): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.sb-${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}
