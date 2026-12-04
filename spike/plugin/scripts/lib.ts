import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ENV_KEYS, type Ancestor, type CapturedEvent } from "../../types";

export interface ParsedPayload {
  payload: unknown;
  parseError?: string;
}

/** Directory where hook scripts append their JSONL records. */
export function outDir(): string {
  return process.env.SBSPIKE_OUT ?? join(import.meta.dir, "..", "..", "out", "adhoc");
}

export function parsePayload(raw: string): ParsedPayload {
  if (raw.trim() === "") return { payload: null, parseError: "empty" };
  try {
    return { payload: JSON.parse(raw) };
  } catch (e) {
    return { payload: null, parseError: String(e) };
  }
}

export async function readStdinPayload(): Promise<ParsedPayload> {
  try {
    return parsePayload(await Bun.stdin.text());
  } catch (e) {
    return { payload: null, parseError: `stdin: ${e}` };
  }
}

/** Append one record as a single write so concurrent hooks never interleave lines. Fails open. */
export function appendRecord(file: string, rec: CapturedEvent): void {
  try {
    const dir = outDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, file), JSON.stringify(rec) + "\n");
  } catch (e) {
    console.error(`sbspike: cannot record to ${file}: ${e}`);
  }
}

export function pickEnv(env: Record<string, string | undefined> = process.env): CapturedEvent["env"] {
  const out: CapturedEvent["env"] = {};
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function parsePsLine(line: string): Ancestor | undefined {
  const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
  if (!m) return undefined;
  return { pid: Number(m[1]), ppid: Number(m[2]), comm: String(m[3]) };
}

/** Walk the process tree upwards from startPid, at most `depth` levels. */
export function ancestry(startPid: number, depth = 4): Ancestor[] {
  const chain: Ancestor[] = [];
  let pid = startPid;
  while (pid > 1 && chain.length < depth) {
    const ps = Bun.spawnSync(["ps", "-o", "pid=,ppid=,comm=", "-p", String(pid)]);
    const entry = ps.exitCode === 0 ? parsePsLine(ps.stdout.toString()) : undefined;
    if (!entry) break;
    chain.push(entry);
    pid = entry.ppid;
  }
  return chain;
}

/** Safe nested lookup into an unknown JSON value. */
export function getPath(value: unknown, keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export function getString(value: unknown, keys: string[]): string | undefined {
  const found = getPath(value, keys);
  return typeof found === "string" ? found : undefined;
}

export function eventName(payload: unknown): string {
  return getString(payload, ["hook_event_name"]) ?? "unknown";
}

/** POSIX single-quote a string for safe use in a shell command line. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
