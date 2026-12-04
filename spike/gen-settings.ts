/**
 * Builds the `--settings` JSON variants used by spike sessions. Hooks given via --settings
 * MERGE with the user's own hooks, so the user's global settings are never edited.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "./plugin/scripts/lib";

export const CAPTURE_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionDenied",
  "Notification",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "TaskCreated",
  "TaskCompleted",
  "PreCompact",
  "PostCompact",
  "SessionEnd",
] as const;

export const HTTP_EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop"] as const;

export const VARIANTS = ["cmd", "perm-timeout", "http", "http-slow", "http-dead", "sync-sleep", "async-sleep"] as const;
export type Variant = (typeof VARIANTS)[number];

export interface SettingsOptions {
  scriptsDir: string;
  sinkPort?: number;
  deadPort?: number;
}

export interface HookEntry {
  type: "command" | "http";
  command?: string;
  url?: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  timeout?: number;
  async?: boolean;
}

export interface MatcherGroup {
  matcher?: string;
  hooks: HookEntry[];
}

export type HookMap = Record<string, MatcherGroup[]>;

export interface SpikeSettings {
  hooks: HookMap;
  statusLine?: { type: "command"; command: string };
}

const SLOW_PROMPT_DELAY_MS = 3000;
const PERM_TIMEOUT_S = 5;
const SLEEP_HOOK_MS = 3000;

export function bunCommand(scriptsDir: string, script: string, args: string[] = []): string {
  return ["bun", shellQuote(join(scriptsDir, script)), ...args].join(" ");
}

function commandHook(o: SettingsOptions, script: string, extra: Partial<HookEntry> = {}, args: string[] = []): HookEntry {
  return { type: "command", command: bunCommand(o.scriptsDir, script, args), ...extra };
}

function httpHook(port: number, path: string): HookEntry {
  return {
    type: "http",
    url: `http://127.0.0.1:${port}${path}`,
    headers: { "X-Tmux-Pane": "$TMUX_PANE", "X-Sbspike": "$SBSPIKE_SCENARIO" },
    allowedEnvVars: ["TMUX_PANE", "SBSPIKE_SCENARIO"],
    timeout: 10,
  };
}

function requirePort(port: number | undefined, name: string): number {
  if (port === undefined) throw new Error(`buildSettings: ${name} is required for this variant`);
  return port;
}

function captureAll(o: SettingsOptions, permExtra: Partial<HookEntry> = {}): HookMap {
  const hooks: HookMap = {};
  for (const event of CAPTURE_EVENTS) hooks[event] = [{ hooks: [commandHook(o, "capture-hook.ts")] }];
  hooks.PermissionRequest = [{ hooks: [commandHook(o, "permission-hook.ts", permExtra)] }];
  return hooks;
}

function statusLine(o: SettingsOptions): SpikeSettings["statusLine"] {
  return { type: "command", command: bunCommand(o.scriptsDir, "statusline.ts") };
}

/** SessionStart cannot be an http hook, so it (and Stop, as a turn-end marker) stay command captures. */
function httpHooks(o: SettingsOptions, port: number, slowPrompt = false): HookMap {
  const hooks: HookMap = {
    SessionStart: [{ hooks: [commandHook(o, "capture-hook.ts")] }],
    Stop: [{ hooks: [commandHook(o, "capture-hook.ts")] }],
  };
  for (const event of HTTP_EVENTS) {
    const slow = slowPrompt && event === "UserPromptSubmit";
    const path = slow ? `/delay/${SLOW_PROMPT_DELAY_MS}/${event}` : `/hook/${event}`;
    const groups = hooks[event] ?? [{ hooks: [] }];
    groups[0]?.hooks.push(httpHook(port, path));
    hooks[event] = groups;
  }
  return hooks;
}

function withSleepHook(o: SettingsOptions, isAsync: boolean): SpikeSettings {
  const hooks = captureAll(o);
  const extra: Partial<HookEntry> = isAsync ? { async: true } : {};
  hooks.PreToolUse?.[0]?.hooks.push(commandHook(o, "capture-hook.ts", extra, [`--sleep=${SLEEP_HOOK_MS}`]));
  return { hooks, statusLine: statusLine(o) };
}

export function buildSettings(variant: Variant, o: SettingsOptions): SpikeSettings {
  switch (variant) {
    case "cmd":
      return { hooks: captureAll(o), statusLine: statusLine(o) };
    case "perm-timeout":
      return { hooks: captureAll(o, { timeout: PERM_TIMEOUT_S }), statusLine: statusLine(o) };
    case "http":
      return { hooks: httpHooks(o, requirePort(o.sinkPort, "sinkPort")) };
    case "http-slow":
      return { hooks: httpHooks(o, requirePort(o.sinkPort, "sinkPort"), true) };
    case "http-dead":
      return { hooks: httpHooks(o, requirePort(o.deadPort, "deadPort")) };
    case "sync-sleep":
      return withSleepHook(o, false);
    case "async-sleep":
      return withSleepHook(o, true);
  }
}

export function writeSettings(variant: Variant, o: SettingsOptions, runDir: string): string {
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, `settings.${variant}.json`);
  writeFileSync(path, JSON.stringify(buildSettings(variant, o), null, 2) + "\n");
  return path;
}
