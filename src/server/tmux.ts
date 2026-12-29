/**
 * tmux plumbing for the browser terminal and the launcher: input validation and exact argv
 * (never a shell string). One browser tab = one grouped tmux session, so the native client's
 * size, window and active pane stay untouched (verified in the browser terminal research).
 */
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";

import type { Env } from "../core/env";
export type { Env } from "../core/env";

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs `tmux <args>`; args never include the binary name. */
export type TmuxRun = (args: string[], input?: string) => CmdResult;

/** Variables a sb-launched or sb-attached tmux client must not inherit from the Switchboard server's own environment. */
export const SCRUBBED_ENV = [
  "TMUX",
  "TMUX_PANE",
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
  "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_TOOL_CALL_ID", "CODEX_PERMISSION_PROFILE",
  "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "OPENCODE", "OPENCODE_SESSION_ID",
];

const PANE_RE = /^%\d+$/;
const SIZE_MIN = 2;
const SIZE_MAX = 1000;

export const isPaneId = (value: unknown): value is string => typeof value === "string" && PANE_RE.test(value);

export type SocketCheck = { ok: true } | { ok: false; reason: "not-absolute" | "missing" | "not-a-socket" | "not-owner" };

/** The socket must be an absolute path to a unix socket owned by this user (lstat: no symlink tricks). */
export function checkSocket(path: string, uid: number = process.getuid?.() ?? -1): SocketCheck {
  if (!path.startsWith("/")) return { ok: false, reason: "not-absolute" };
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!st.isSocket()) return { ok: false, reason: "not-a-socket" };
  if (st.uid !== uid) return { ok: false, reason: "not-owner" };
  return { ok: true };
}

/** Child environment for tmux: defined values only, session/tmux markers removed, a known TERM. */
export function terminalEnv(base: Env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !SCRUBBED_ENV.includes(key)) env[key] = value;
  }
  env.TERM = "xterm-256color";
  return env;
}

export const TMUX_TIMEOUT_MS = 5000;

/**
 * Synchronous tmux runner. A wedged tmux server would block the Switchboard server's event loop, so every
 * call is bounded; a missing binary is reported like a failed command instead of throwing.
 */
export function tmuxRunner(env: Env = process.env, timeoutMs = TMUX_TIMEOUT_MS): TmuxRun {
  const childEnv = terminalEnv(env);
  return (args, input) => {
    let r: ReturnType<typeof Bun.spawnSync>;
    try {
      r = Bun.spawnSync(["tmux", ...args], { stdout: "pipe", stderr: "pipe", ...(input !== undefined ? { stdin: Buffer.from(input) } : {}), env: childEnv, timeout: timeoutMs, killSignal: "SIGKILL" });
    } catch {
      return { code: 127, stdout: "", stderr: "tmux is not installed or not on PATH; install it with `brew install tmux` (or run `sb install`)" };
    }
    if (r.exitedDueToTimeout) return { code: 124, stdout: "", stderr: `tmux did not answer within ${timeoutMs} ms` };
    return { code: r.exitCode ?? 1, stdout: r.stdout?.toString() ?? "", stderr: r.stderr?.toString() ?? "" };
  };
}

/** tmux splits an argv element that ends in `;` into a command separator; `\;` keeps a literal `;`. */
export const argLiteral = (s: string): string => (s.endsWith(";") ? `${s.slice(0, -1)}\\;` : s);

/** For arguments tmux expands as formats (e.g. `new-session -c`): `##` is a literal `#`, so `#(cmd)` can't run. */
export const formatLiteral = (s: string): string => s.replaceAll("#", "##");

/** `-L <name>` selects a private tmux server (tests); otherwise tmux's default server. */
export const serverArgs = (socketName: string | undefined): string[] => (socketName ? ["-L", socketName] : []);

export interface PaneLocation {
  session: string;
  windowId: string;
}

export function paneLocation(run: TmuxRun, sock: string, pane: string): PaneLocation {
  const r = run(["-S", sock, "display-message", "-p", "-t", pane, "#{session_name}\t#{window_id}"]);
  const [session, windowId] = r.stdout.trim().split("\t");
  if (r.code !== 0 || !session || !windowId?.startsWith("@")) throw new Error(`tmux pane ${pane} not found${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}`);
  return { session, windowId };
}

/** The tmux sessions Switchboard starts (`sb new`, New session, Resume) are named `sb-*` (src/server/launcher.ts). */
export const SESSION_PREFIX = "sb-";
export const WEB_PREFIX = "sbweb-";
export const webSessionName = (): string => `${WEB_PREFIX}${randomBytes(4).toString("hex")}`;

/**
 * The tmux sessions to kill when a session closes: the `sb-*` one holding `pane`, and the browser terminals grouped
 * with it (grouped sessions share windows, so Claude would outlive the `sb-*` session alone). None when the pane is
 * in a session Switchboard didn't start, or no longer runs `pid` (tmux reuses pane ids after a server restart).
 */
export function ownedSessions(run: TmuxRun, sock: string, pane: string, pid: number, parentPid?: (pid: number) => number | undefined): string[] {
  const r = run(["-S", sock, "list-panes", "-a", "-F", "#{pane_id}\t#{pane_pid}\t#{session_name}"]);
  if (r.code !== 0) return [];
  const rows = r.stdout.split("\n").map((line) => line.split("\t")).filter(([id]) => id === pane);
  const belongs = (panePid: string | undefined): boolean => {
    const target = Number(panePid);
    if (!Number.isInteger(target) || target <= 1) return false;
    let current = pid;
    for (let hop = 0; hop <= 3; hop++) {
      if (current === target) return true;
      if (!parentPid || current <= 1) break;
      try { current = parentPid(current) ?? 0; } catch { return false; }
    }
    return false;
  };
  const ours = rows.some(([, panePid, name]) => belongs(panePid) && name?.startsWith(SESSION_PREFIX));
  if (!ours) return [];
  const names = rows.map(([, , name]) => name ?? "").filter((name) => name.startsWith(SESSION_PREFIX) || name.startsWith(WEB_PREFIX));
  return [...new Set(names)];
}

export const killSessionCommand = (sock: string, session: string): string[] => ["-S", sock, "kill-session", "-t", argLiteral(`=${session}`)];

export interface AttachTarget extends PaneLocation {
  sock: string;
  pane: string;
  web: string;
}

/**
 * Each browser connection gets a grouped session without ignore-size, so tmux's window-size
 * option decides sizing (by default, latest lets the last-used terminal set the window size).
 * The browser fills its area while used, and the native terminal takes over when typed in.
 * active-pane preserves the native client's active pane; destroy-unattached cleans up on detach.
 * `attach -t %N` is never used because it moves the native client's view.
 */
export function attachArgs(t: AttachTarget): string[] {
  return [
    "-S", t.sock, // a global option, not a command argument: tmux never unescapes it
    "new-session", "-t", argLiteral(`=${t.session}`), "-s", t.web, "-f", "active-pane",
    ";", "set-option", "-t", t.web, "destroy-unattached", "on",
    ";", "select-window", "-t", `${t.web}:${t.windowId}`,
    ";", "select-pane", "-t", t.pane,
  ];
}

/** Terminal columns/rows from untrusted input: integers clamped to 2..1000, otherwise the fallback. */
export function clampSize(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(n) ? Math.min(SIZE_MAX, Math.max(SIZE_MIN, n)) : fallback;
}

/** Longest message the dashboard may type into a session (characters). */
export const MAX_INPUT_CHARS = 16_000;

/** Drops control characters except tab and newline, so a message can't end bracketed paste early or send escape sequences. */
export function cleanInput(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** A file saved for a message: images become Claude's own image attachments, other files are `@` mentions. */
export interface InputAttachment {
  path: string;
  image: boolean;
}

/** Claude Code's file mention; quoted when the path has a space. */
export const mention = (path: string): string => (/\s/.test(path) ? `@"${path}"` : `@${path}`);

const newBuffer = () => `sb-input-${randomBytes(4).toString("hex")}`;

/**
 * Each part is a bracketed paste through a one-off buffer. [Image #k] places the k-th image attachment
 * (1-based, counting images only) at that position; unmatched and duplicate tokens remain literal, and images
 * without a token follow the text. Non-image files become @ mentions on the last text part.
 *
 * With attachments, text before an image or at the end gets a trailing space: a mention cannot leave Claude's file
 * menu open to take Enter, and an image path cannot run into text. Enter is not included: callers send enterCommand,
 * and typeMessage waits until the images show before doing so.
 */
export function promptInputCommands(sock: string, pane: string, text: string, attachments: InputAttachment[] = [], buffer = newBuffer): { args: string[]; input?: string }[] {
  const images = attachments.filter((a) => a.image);
  const used = new Set<number>();
  const parts: { text: string; image: boolean }[] = [];
  let last = 0;
  for (const match of text.matchAll(/\[Image #(\d+)\]/g)) {
    const index = Number(match[1]) - 1;
    if (!images[index] || used.has(index)) continue;
    const segment = text.slice(last, match.index);
    if (segment) parts.push({ text: segment, image: false });
    parts.push({ text: images[index]!.path, image: true });
    used.add(index);
    last = match.index! + match[0].length;
  }
  if (text.slice(last)) parts.push({ text: text.slice(last), image: false });
  const mentions = attachments.filter((a) => !a.image).map((a) => mention(a.path)).join(" ");
  if (mentions) {
    const lastText = parts.findLast((part) => !part.image);
    if (lastText) lastText.text += `${lastText.text && !/\s$/.test(lastText.text) ? " " : ""}${mentions}`;
    else parts.push({ text: mentions, image: false });
  }
  images.forEach((image, index) => { if (!used.has(index)) parts.push({ text: image.path, image: true }); });
  return parts.flatMap((part, index) => {
    const value = attachments.length && !part.image && (index === parts.length - 1 || parts[index + 1]?.image) && !/\s$/.test(part.text) ? `${part.text} ` : part.text;
    const b = buffer();
    return [
      { args: ["-S", sock, "load-buffer", "-b", b, "-"], input: value },
      { args: ["-S", sock, "paste-buffer", "-p", "-d", "-b", b, "-t", pane] },
    ];
  });
}

/** Submit the current prompt. */
export const enterCommand = (sock: string, pane: string): string[] => ["-S", sock, "send-keys", "-t", pane, "Enter"];

/** Count image references only within the last visible input box. */
export function imagesInInputBox(screen: string): number | undefined {
  const lines = screen.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;]*m/g, "").split("\n").slice(-40);
  const rules = lines.flatMap((line, index) => /^─{10,}(?: .+ ─+)?$/.test(line.trim()) ? [index] : []);
  if (rules.length < 2) return undefined;
  return [...lines.slice(rules[rules.length - 2]! + 1, rules[rules.length - 1]).join("\n").matchAll(/\[Image #\d+\]/g)].length;
}

/** Shift+Tab: Claude's own key for cycling the permission mode. */
export const cycleModeCommand = (sock: string, pane: string): string[] => ["-S", sock, "send-keys", "-t", pane, "BTab"];

/** The pane's visible text, for reading Claude's mode footer back. */
export const captureCommand = (sock: string, pane: string): string[] => ["-S", sock, "capture-pane", "-p", "-t", pane];

const MODE_FOOTERS: [RegExp, string][] = [
  [/plan mode on/i, "plan"],
  [/accept edits on/i, "acceptEdits"],
  [/bypass permissions on/i, "bypassPermissions"],
  [/auto mode on/i, "auto"],
];

/** The permission mode Claude's footer shows; no mode footer means the default mode. Only the last lines are read, so a transcript can't fake it. */
export function modeFromScreen(screen: string): string {
  const footer = screen.trimEnd().split("\n").slice(-6).join("\n");
  return MODE_FOOTERS.find(([re]) => re.test(footer))?.[1] ?? "default";
}

/** Captures the pane with terminal styling preserved. */
export const captureStyledCommand = (sock: string, pane: string): string[] => ["-S", sock, "capture-pane", "-p", "-e", "-t", pane];

/** Maximum length of a suggested message. */
export const SUGGESTION_MAX = 300;

/** Finds the current input box, including the named border Claude draws above it. */
function inputBox(screen: string): { rest: string; bottom: boolean } | undefined {
  const lines = screen.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").split("\n").slice(-20);
  const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
  const rule = (line: string) => /^─{10,}(?: .+ ─+)?$/.test(plain(line).trim());
  for (let i = lines.length - 1; i > 0; i--) {
    const line = lines[i]!;
    if (!/^❯[ \u00a0]/.test(plain(line)) || !rule(lines[i - 1]!)) continue;
    const prompt = /^(?:\x1b\[[0-9;]*m)*❯[ \u00a0]/.exec(line);
    return { rest: prompt ? line.slice(prompt[0].length) : "\x1b", bottom: i + 1 < lines.length && rule(lines[i + 1]!) };
  }
  return undefined;
}

/** Returns the dim text and whether any non-dim text or unrecognised escape appeared. */
function inputText(rest: string): { text: string; draft: boolean } {
  let dim = false;
  let text = "";
  for (let pos = 0; pos < rest.length;) {
    if (rest[pos] === "\x1b") {
      const code = /^\x1b\[([0-9;]*)m/.exec(rest.slice(pos));
      if (!code) return { text, draft: true };
      const params = code[1]!.split(";");
      for (let i = 0; i < params.length; i++) {
        const param = params[i];
        // Extended color arguments can themselves contain 2 or 22; they aren't style changes.
        if (param === "38" || param === "48" || param === "58") {
          const count = params[i + 1] === "2" ? 4 : params[i + 1] === "5" ? 2 : 0;
          if (!count || i + count >= params.length || params.slice(i + 2, i + count + 1).some((p) => !/^\d+$/.test(p))) return { text, draft: true };
          i += count;
        } else if (param === "2") dim = true;
        else if (param === "" || param === "0" || param === "22") dim = false;
      }
      pos += code[0].length;
    } else {
      const char = rest[pos++]!;
      if (!dim && !/\s/.test(char)) return { text, draft: true };
      if (dim) text += char;
    }
  }
  return { text, draft: false };
}

/** Extracts only dim ghost text inside Claude's bordered input box. */
export function suggestionFromScreen(screen: string): string | undefined {
  const box = inputBox(screen);
  if (!box?.bottom) return undefined;
  const { text, draft } = inputText(box.rest);
  const suggestion = text.replace(/\s+/g, " ").trim();
  return !draft && suggestion && suggestion.length <= SUGGESTION_MAX ? suggestion : undefined;
}

/** Refuses to type over an unsent draft or unrecognised terminal styling. */
export function draftFromScreen(screen: string): boolean {
  const box = inputBox(screen);
  return box ? inputText(box.rest).draft : false;
}
