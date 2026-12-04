#!/usr/bin/env bun
/**
 * Universal spike hook: records the hook payload, an env allowlist and the process ancestry.
 * NEVER writes stdout (stdout is the hook protocol). Always exits 0.
 *   --sleep=<ms>    delay before recording (async/sync blocking test)
 *   --no-ancestry   skip the ps walk (shim-cost benchmark)
 */
import { ancestry, appendRecord, eventName, pickEnv, readStdinPayload } from "./lib";

export function sleepMs(argv: string[]): number {
  const arg = argv.find((a) => a.startsWith("--sleep="));
  const ms = arg ? Number(arg.slice("--sleep=".length)) : 0;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const argv = process.argv.slice(2);
  const { payload, parseError } = await readStdinPayload();
  const delay = sleepMs(argv);
  if (delay > 0) await Bun.sleep(delay);
  appendRecord("events.jsonl", {
    ts: startedAt,
    source: "command",
    event: eventName(payload),
    argv,
    env: pickEnv(),
    ancestry: argv.includes("--no-ancestry") ? [] : ancestry(process.ppid),
    payload,
    ...(parseError ? { parseError } : {}),
    meta: { recordedAt: new Date().toISOString() },
  });
}

if (import.meta.main) {
  await main().catch((e) => console.error(`sbspike capture-hook: ${e}`));
  process.exit(0);
}
