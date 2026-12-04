/**
 * Orchestration helpers for spike scenarios: an isolated tmux server (-L sbspike), claude
 * session lifecycle, event-log queries, waits, result construction and sanitising.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type { Subprocess } from "bun";
import { getString, shellQuote } from "./plugin/scripts/lib";
import type { Variant } from "./gen-settings";
import type { CapturedEvent, Check, Item, ScenarioResult, Verdict } from "./types";

export { shellQuote };

export const SPIKE_DIR = import.meta.dir;
export const PLUGIN_DIR = join(SPIKE_DIR, "plugin");
export const SCRIPTS_DIR = join(PLUGIN_DIR, "scripts");
export const SANDBOX_ROOT = join(SPIKE_DIR, "sandbox");
export const FLAG_DIR = "/tmp/sbspike";
export const SOCKET = "sbspike";
export const SESSION_PREFIX = "sbspike-";
/** Variables that tie a process to the *parent* Claude Code session; leaking them makes spike sessions act as children. */
export const SCRUB_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_VERSION",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "TMUX",
  "TMUX_PANE",
] as const;
export const OK_PROMPT = "Reply with just the word ok.";

const TRUST_RE = /trust this folder|do you trust|one you trust/i;
/** The trust dialog defaults to "No, exit" (2.1.326), so Enter alone would quit claude. */
const TRUST_YES_SELECTED_RE = /❯\s*(\d+\.\s*)?Yes, I trust/i;
const PASTE_SETTLE_MS = 600;

export interface ScenarioContext {
  runDir: string;
  settings: Record<Variant, string>;
  sinkPort: number;
  deadPort: number;
  claudeVersion: string;
}

export interface Session {
  id: string;
  name: string;
  sandbox: string;
  runDir: string;
  startedAt: number;
}

export interface ClaudeOptions {
  id: string;
  runDir: string;
  settingsFile?: string;
  pluginDir?: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  readyTimeoutMs?: number;
  /** Start claude without TMUX/TMUX_PANE, so hooks see a session outside tmux (it still runs in a tmux pane for driving). */
  scrubTmux?: boolean;
}

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

// ---------- process + tmux ----------

export function childEnv(
  extra: Record<string, string> = {},
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const scrub = new Set<string>(SCRUB_ENV);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !scrub.has(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

export function run(cmd: string[], env: Record<string, string> = childEnv()): CmdResult {
  const r = Bun.spawnSync(cmd, { env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

export function tmux(...args: string[]): CmdResult {
  return run(["tmux", "-L", SOCKET, "-f", "/dev/null", ...args]);
}

const children = new Set<Subprocess>();

export function trackChild<T extends Subprocess>(proc: T): T {
  children.add(proc);
  proc.exited.finally(() => children.delete(proc));
  return proc;
}

export function killChildren(): void {
  for (const proc of children) proc.kill();
  children.clear();
}

export function killAll(): void {
  killChildren();
  tmux("kill-server");
}

export function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

export function claudeVersion(): string {
  const out = run(["claude", "--version"]).stdout;
  return out.match(/(\d+\.\d+\.\d+)/)?.[1] ?? "unknown";
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function psArgs(pid: number): string {
  return run(["ps", "-o", "args=", "-p", String(pid)]).stdout.trim();
}

// ---------- claude sessions ----------

export function sessionName(id: string): string {
  return `${SESSION_PREFIX}${id}`;
}

export function sandboxDir(id: string): string {
  const dir = join(SANDBOX_ROOT, id);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

export function claudeCommand(o: ClaudeOptions): string {
  const args = ["claude", "--model", process.env.SBSPIKE_MODEL ?? "haiku", "--permission-mode", "default"];
  args.push("-n", sessionName(o.id));
  if (o.settingsFile) args.push("--settings", o.settingsFile);
  if (o.pluginDir) args.push("--plugin-dir", o.pluginDir);
  args.push(...(o.extraArgs ?? []));
  return [...(o.scrubTmux ? ["env", "-u", "TMUX", "-u", "TMUX_PANE"] : []), ...args].map(shellQuote).join(" ");
}

function envArgs(vars: Record<string, string>): string[] {
  return Object.entries(vars).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
}

/** Launch claude in a detached tmux session; resolves once SessionStart is recorded and the pane is idle. */
export async function startClaude(o: ClaudeOptions): Promise<Session> {
  const sandbox = sandboxDir(o.id);
  const name = sessionName(o.id);
  tmux("kill-session", "-t", name);
  const vars = { SBSPIKE_OUT: o.runDir, SBSPIKE_SCENARIO: o.id, ...o.env };
  const res = tmux("new-session", "-d", "-s", name, "-x", "200", "-y", "50", "-c", sandbox, ...envArgs(vars), claudeCommand(o));
  if (res.code !== 0) throw new Error(`tmux new-session ${name} failed: ${res.stderr.trim()}`);
  tmux("set-option", "-g", "remain-on-exit", "on");
  const session: Session = { id: o.id, name, sandbox, runDir: o.runDir, startedAt: Date.now() };
  await waitReady(session, o.readyTimeoutMs ?? 45_000);
  return session;
}

/** Move the selection to "Yes, I trust this folder" and confirm only once it is highlighted. */
async function acceptTrust(s: Session): Promise<void> {
  for (let i = 0; i < 3 && !TRUST_YES_SELECTED_RE.test(paneText(s)); i++) {
    sendKey(s, "Down");
    await Bun.sleep(300);
  }
  if (TRUST_YES_SELECTED_RE.test(paneText(s))) sendKey(s, "Enter");
}

export async function waitReady(s: Session, timeoutMs: number): Promise<void> {
  let lastPane = "";
  let stableSince = Date.now();
  let lastTrustKey = 0;
  const ready = await waitFor(async () => {
    const pane = paneText(s);
    if (TRUST_RE.test(pane) && Date.now() - lastTrustKey > 3000) {
      await acceptTrust(s);
      lastTrustKey = Date.now();
      return undefined;
    }
    if (pane !== lastPane) {
      lastPane = pane;
      stableSince = Date.now();
      return undefined;
    }
    const started = eventsFor(s).some((e) => e.event === "SessionStart");
    return started && Date.now() - stableSince >= 1500 ? true : undefined;
  }, { timeoutMs, intervalMs: 300 });
  if (!ready) {
    capture(s, "not-ready");
    throw new Error(`session ${s.name} not ready after ${timeoutMs}ms (pane: ${panePath(s, "not-ready")})`);
  }
}

export function killSession(s: Session): void {
  tmux("kill-session", "-t", s.name);
}

export function paneId(s: Session): string {
  return tmux("display-message", "-p", "-t", s.name, "#{pane_id}").stdout.trim();
}

export function paneText(s: Session): string {
  return tmux("capture-pane", "-p", "-J", "-t", s.name, "-S", "-200").stdout;
}

/** Capture the pane to <runDir>/panes/<id>-<label>.txt and return its text. */
export function capture(s: Session, label: string): string {
  const text = paneText(s);
  const dir = join(s.runDir, "panes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${s.id}-${label}.txt`), text);
  return text;
}

export function panePath(s: Session, label: string): string {
  return join("panes", `${s.id}-${label}.txt`);
}

export function sendLiteral(s: Session, text: string): void {
  tmux("send-keys", "-t", s.name, "-l", "--", text);
}

export function sendKey(s: Session, ...keys: string[]): void {
  tmux("send-keys", "-t", s.name, ...keys);
}

/** Type a prompt then press Enter after a pause, so the TUI does not treat Enter as part of a paste. */
export async function submitPrompt(s: Session, text: string): Promise<number> {
  sendLiteral(s, text);
  await Bun.sleep(PASTE_SETTLE_MS);
  sendKey(s, "Enter");
  return Date.now();
}

// ---------- event log ----------

export function readEvents(runDir: string, file = "events.jsonl"): CapturedEvent[] {
  const path = join(runDir, file);
  if (!existsSync(path)) return [];
  const events: CapturedEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as CapturedEvent);
    } catch {
      // partial line from a concurrent writer; skip
    }
  }
  return events;
}

export function eventsFor(s: Session, file = "events.jsonl"): CapturedEvent[] {
  return readEvents(s.runDir, file).filter((e) => getString(e.payload, ["cwd"]) === s.sandbox);
}

export async function waitFor<T>(
  fn: () => T | undefined | Promise<T | undefined>,
  o: { timeoutMs: number; intervalMs?: number },
): Promise<T | undefined> {
  const deadline = Date.now() + o.timeoutMs;
  while (Date.now() <= deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await Bun.sleep(o.intervalMs ?? 250);
  }
  return undefined;
}

export function waitForEvent(
  s: Session,
  predicate: (e: CapturedEvent) => boolean,
  timeoutMs: number,
  file = "events.jsonl",
): Promise<CapturedEvent | undefined> {
  return waitFor(() => eventsFor(s, file).find(predicate), { timeoutMs });
}

export function countEvents(s: Session, name: string, file = "events.jsonl"): number {
  return eventsFor(s, file).filter((e) => e.event === name).length;
}

export async function sleepUntil(t0: number, offsetMs: number): Promise<void> {
  await Bun.sleep(Math.max(0, t0 + offsetMs - Date.now()));
}

/** Atomically write a decision file for permission-hook poll mode. */
export function writeDecision(runDir: string, sessionId: string, decision: object): void {
  const dir = join(runDir, "decisions");
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${sessionId}.tmp`);
  writeFileSync(tmp, JSON.stringify(decision));
  renameSync(tmp, join(dir, `${sessionId}.json`));
}

// ---------- results ----------

export function check(id: string, question: string, passed: boolean | null, observed: string, evidence?: string[]): Check {
  return { id, question, passed, observed, ...(evidence ? { evidence } : {}) };
}

export function verdictFrom(required: Check[]): Verdict {
  if (required.some((c) => c.passed === false)) return "NO_GO";
  if (required.some((c) => c.passed === null)) return "INCONCLUSIVE";
  return "GO";
}

export function buildResult(
  ctx: ScenarioContext,
  item: Item,
  title: string,
  started: number,
  checks: Check[],
  requiredIds: string[],
  decision: string,
): ScenarioResult {
  const required = checks.filter((c) => requiredIds.includes(c.id));
  return {
    item,
    title,
    verdict: verdictFrom(required),
    decision,
    checks,
    claudeVersion: ctx.claudeVersion,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
  };
}

// ---------- sanitising ----------

export function encodeProjectPath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Strip the home directory (raw and ~/.claude/projects-encoded) and the account name from text. */
export function sanitize(text: string, home = homedir()): string {
  const user = basename(home);
  return text
    .split(home).join("~")
    .split(encodeProjectPath(home)).join("-HOME")
    .split(user).join("USER")
    .split(encodeProjectPath(user)).join("USER");
}
