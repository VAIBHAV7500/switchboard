/**
 * The native macOS folder dialog behind New session's "Browse…". A browser can't read an absolute path
 * from its own pickers, but this server runs on the same Mac, so it opens the dialog instead. osascript
 * gets an argv array (no shell), and the start folder is a script argument, never spliced into the script.
 */
import { validateDir } from "./launcher";

/** A dialog left open this long is closed, so a forgotten one can't hold the picker forever. */
export const PICK_TIMEOUT_MS = 10 * 60_000;

export type PickResult = { dir: string } | { cancelled: true };

export interface FolderPicker {
  pick(start?: string): Promise<PickResult>;
}

/** One dialog at a time: a second Browse… while one is open is refused, not stacked. */
export class PickerBusyError extends Error {
  constructor() {
    super("A folder picker is already open. Choose a folder there, or cancel it.");
  }
}

interface RunResult {
  /** null when the process was killed by a signal (the timeout). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}
type Run = (argv: string[]) => Promise<RunResult>;

// `activate` lifts the dialog above other windows; it has no keyboard focus until clicked.
const SCRIPT = [
  "on run argv",
  "activate",
  'set p to "Choose a folder for the new session"',
  "if (count of argv) is 0 then return POSIX path of (choose folder with prompt p)",
  "return POSIX path of (choose folder with prompt p default location (POSIX file (item 1 of argv)))",
  "end run",
];

/** `start` must be absolute (it can't then be read as an osascript option). */
export function pickerArgs(start?: string): string[] {
  return ["osascript", ...SCRIPT.flatMap((line) => ["-e", line]), ...(start ? [start] : [])];
}

/** osascript prints the folder with a trailing slash; Cancel exits 1 with "User canceled. (-128)". */
export function parsePick({ exitCode, stdout, stderr }: RunResult): PickResult {
  if (exitCode === null || /\(-128\)/.test(stderr)) return { cancelled: true };
  const path = stdout.replace(/\n$/, "");
  if (exitCode === 0 && path.startsWith("/")) return { dir: path.length > 1 ? path.replace(/\/$/, "") : path };
  throw new Error(stderr.trim() || `osascript exited with code ${exitCode}`);
}

/** Paths under home are shown as ~/…, which the launcher expands; they read far better in the form. */
export function tildify(dir: string, home: string): string {
  if (dir === home) return "~";
  return dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir;
}

/** The dialog opens at the folder already typed in, when that is a real folder; otherwise wherever macOS last was. */
function startFolder(start: string | undefined, home: string): string | undefined {
  if (!start?.trim()) return undefined;
  try {
    return validateDir(start, home);
  } catch {
    return undefined;
  }
}

async function runOsascript(argv: string[]): Promise<RunResult> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", timeout: PICK_TIMEOUT_MS, killSignal: "SIGKILL" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  return { exitCode: proc.signalCode ? null : proc.exitCode, stdout, stderr };
}

export function createFolderPicker(opts: { home: string; run?: Run }): FolderPicker {
  const run = opts.run ?? runOsascript;
  let open = false;
  return {
    async pick(start) {
      if (open) throw new PickerBusyError();
      open = true;
      try {
        const result = parsePick(await run(pickerArgs(startFolder(start, opts.home))));
        return "dir" in result ? { dir: tildify(result.dir, opts.home) } : result;
      } finally {
        open = false;
      }
    },
  };
}
