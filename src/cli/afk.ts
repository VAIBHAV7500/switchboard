/**
 * `sb afk [on [slack|telegram]|off|status]`: AFK mode, which also sends permission requests and Claude's questions to
 * Slack or Telegram (connected in the dashboard's Settings → Integrations). A running server picks it up within seconds.
 */
import { loadOrCreateConfig, readSettings, updateSettings } from "../core/config";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";
import { CHANNEL_KINDS, CHANNEL_LABELS, type ChannelKind, type SessionStatus } from "../core/types";
import { STATUS_DATA } from "../core/status";
import { connectedKinds, readCredentials } from "../server/integrations/credentials";

export const AFK_USAGE = "Usage: sb afk [on [slack|telegram]|off|status]";
export const OFF_TEXT = "AFK mode off: permission requests are answered on this computer (dashboard or terminal).";
export const onText = (kind: ChannelKind, notifyOn: readonly SessionStatus[]) =>
  `AFK mode on: messages go to ${CHANNEL_LABELS[kind]} while Switchboard is running, when a session is ${notifyOn.map((s) => STATUS_DATA[s].label).join(", ")} (requests with buttons to answer them; web approvals are on too). The terminal and dashboard still work. Change what you hear about in Settings → Integrations.`;

const isChannel = (value: string | undefined): value is ChannelKind => CHANNEL_KINDS.includes(value as ChannelKind);

export function afkCommand(argv: string[], env: Env): { text: string; code: number } {
  const [action = "status", channel, ...rest] = argv;
  const validChannel = channel === undefined || (action === "on" && isChannel(channel));
  if (rest.length > 0 || !["on", "off", "status"].includes(action) || !validChannel) return { text: AFK_USAGE, code: 2 };
  const paths = appPaths(env);
  // Creates the token first: a config without one is rewritten later, which would drop the switch.
  loadOrCreateConfig(paths.config, env);
  const describe = (s: { afk: boolean; afkChannel: ChannelKind | null; afkNotifyOn: SessionStatus[] }) => (s.afk && s.afkChannel ? onText(s.afkChannel, s.afkNotifyOn) : OFF_TEXT);
  if (action === "status") return { text: describe(readSettings(paths.config, env)), code: 0 };
  const patch = action === "on" ? { afk: true, ...(isChannel(channel) ? { afkChannel: channel } : {}) } : { afk: false };
  const result = updateSettings(paths.config, patch, env, connectedKinds(readCredentials(paths.integrations)));
  if (typeof result === "string") return { text: `sb afk: ${result} (in the dashboard: Settings → Integrations)`, code: 1 };
  return { text: describe(result), code: 0 };
}
