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
export function ownedSessions(run: TmuxRun, sock: string, pane: string, pid: number): string[] {
  const r = run(["-S", sock, "list-panes", "-a", "-F", "#{pane_id}\t#{pane_pid}\t#{session_name}"]);
  if (r.code !== 0) return [];
  const rows = r.stdout.split("\n").map((line) => line.split("\t")).filter(([id]) => id === pane);
  const ours = rows.some(([, panePid, name]) => panePid === String(pid) && name?.startsWith(SESSION_PREFIX));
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
 * A grouped session per browser connection: `ignore-size` keeps the native window size,
 * `active-pane` keeps the native client's active pane, `destroy-unattached` removes it on detach.
 * `attach -t %N` is never used: it moves the native client's view.
 */
export function attachArgs(t: AttachTarget): string[] {
  return [
    "-S", t.sock, // a global option, not a command argument: tmux never unescapes it
    "new-session", "-t", argLiteral(`=${t.session}`), "-s", t.web, "-f", "ignore-size,active-pane",
    ";", "set-option", "-t", t.web, "destroy-unattached", "on",
    ";", "select-window", "-t", `${t.web}:${t.windowId}`,
    ";", "select-pane", "-t", t.pane,
  ];
}

export interface GridSize {
  cols: number;
  rows: number;
}

/** Rows taken by tmux's status line(s): the `status` option is off, on, or 2..5. */
function statusRows(status: string | undefined): number {
  if (status === "off") return 0;
  const n = Number(status);
  return Number.isInteger(n) && n >= 2 && n <= 5 ? n : 1;
}

/**
 * The grid a native (non-browser) client viewing this window has, if any: window size plus status
 * rows. Browser clients attach with ignore-size, so the window keeps the native client's size, and a
 * browser client of any other size gets panned and its spare area filled with dots. Mirroring this
 * exact grid avoids both.
 */
export function nativeGrid(run: TmuxRun, sock: string, windowId: string): GridSize | undefined {
  const r = run(["-S", sock, "list-clients", "-F", "#{client_flags}\t#{window_id}\t#{window_width}\t#{window_height}\t#{status}"]);
  if (r.code !== 0) return undefined;
  for (const line of r.stdout.split("\n")) {
    const [flags = "", win, width, height, status] = line.split("\t");
    if (win !== windowId || flags.split(",").includes("ignore-size")) continue;
    const cols = Number(width);
    const rows = Number(height) + statusRows(status);
    if (Number.isInteger(cols) && cols > 0 && Number.isInteger(rows) && rows > 0) return { cols: clampSize(cols, 80), rows: clampSize(rows, 24) };
  }
  return undefined;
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
 * tmux commands that type a message into `pane` and press Enter. Each part goes in as a bracketed paste (newlines
 * stay part of the message) through a one-off buffer: first the text with an `@` mention per file, then each image's
 * bare path on its own, which Claude Code turns into [Image #N]. With attachments the text ends in a space, so a
 * trailing mention can't leave Claude's file menu open to take the Enter, and the first image doesn't run into the text.
 */
export function promptInputCommands(sock: string, pane: string, text: string, attachments: InputAttachment[] = [], buffer = newBuffer): { args: string[]; input?: string }[] {
  const lead = [text, ...attachments.filter((a) => !a.image).map((a) => mention(a.path))].filter(Boolean).join(" ");
  const pastes = [...(lead ? [attachments.length ? `${lead} ` : lead] : []), ...attachments.filter((a) => a.image).map((a) => a.path)];
  const typed = pastes.flatMap((part) => {
    const b = buffer();
    return [
      { args: ["-S", sock, "load-buffer", "-b", b, "-"], input: part },
      { args: ["-S", sock, "paste-buffer", "-p", "-d", "-b", b, "-t", pane] },
    ];
  });
  return [...typed, { args: ["-S", sock, "send-keys", "-t", pane, "Enter"] }];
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

/** Extracts only dim ghost text inside Claude's bordered input box. */
export function suggestionFromScreen(screen: string): string | undefined {
  const lines = screen.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").split("\n").slice(-20);
  const sgr = /\x1b\[([0-9;]*)m/g;
  const plain = (line: string) => line.replace(sgr, "");
  const rule = (line: string) => /^─{10,}$/.test(plain(line).trim());
  for (let i = lines.length - 2; i > 0; i--) {
    const line = lines[i]!;
    if (!/^❯[ \u00a0]/.test(plain(line)) || !rule(lines[i - 1]!) || !rule(lines[i + 1]!)) continue;
    const prompt = /^(?:\x1b\[[0-9;]*m)*❯[ \u00a0]/.exec(line);
    if (!prompt) return undefined;
    const rest = line.slice(prompt[0].length);
    let dim = false;
    let text = "";
    for (let pos = 0; pos < rest.length;) {
      if (rest[pos] === "\x1b") {
        const code = /^\x1b\[([0-9;]*)m/.exec(rest.slice(pos));
        if (!code) return undefined;
        for (const param of code[1]!.split(";")) {
          if (param === "2") dim = true;
          else if (param === "" || param === "0" || param === "22") dim = false;
        }
        pos += code[0].length;
      } else {
        const char = rest[pos++]!;
        if (!dim && !/\s/.test(char)) return undefined;
        if (dim) text += char;
      }
    }
    text = text.replace(/\s+/g, " ").trim();
    return text && text.length <= SUGGESTION_MAX ? text : undefined;
  }
  return undefined;
}
