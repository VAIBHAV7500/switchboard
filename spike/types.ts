export const ENV_KEYS = [
  "TMUX",
  "TMUX_PANE",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "SBSPIKE_SCENARIO",
  "SBSPIKE_PERM_MODE",
  "SBSPIKE_OUT",
] as const;

export type EnvKey = (typeof ENV_KEYS)[number];
export type Verdict = "GO" | "NO_GO" | "INCONCLUSIVE";
export type Item = "a" | "b" | "c" | "d" | "e" | "f" | "g";
export type EventSource = "command" | "http" | "statusline" | "permission-hook";

export interface Ancestor {
  pid: number;
  ppid: number;
  comm: string;
}

/** One recorded observation: a hook invocation, an http hook request, or a statusline run. */
export interface CapturedEvent {
  ts: string;
  source: EventSource;
  event: string;
  argv: string[];
  env: Partial<Record<EnvKey, string>>;
  ancestry: Ancestor[];
  payload: unknown;
  headers?: Record<string, string>;
  parseError?: string;
  meta?: Record<string, unknown>;
}

export interface Check {
  id: string;
  question: string;
  passed: boolean | null;
  observed: string;
  evidence?: string[];
}

export interface ScenarioResult {
  item: Item;
  title: string;
  verdict: Verdict;
  decision: string;
  checks: Check[];
  claudeVersion: string;
  startedAt: string;
  durationMs: number;
}
