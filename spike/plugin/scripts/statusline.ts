#!/usr/bin/env bun
/**
 * Spike statusline: records the statusline JSON and prints exactly one line.
 * This is the only spike script whose stdout is user-visible by design.
 */
import { appendRecord, getPath, pickEnv, readStdinPayload } from "./lib";

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function formatLine(payload: unknown): string {
  const cost = asNumber(getPath(payload, ["cost", "total_cost_usd"]));
  const pct = asNumber(getPath(payload, ["context_window", "used_percentage"]));
  const costText = cost === undefined ? "?" : cost.toFixed(2);
  const pctText = pct === undefined ? "?" : String(Math.round(pct));
  return `sbspike $${costText} ctx ${pctText}%`;
}

async function main(): Promise<void> {
  const { payload, parseError } = await readStdinPayload();
  appendRecord("statusline.jsonl", {
    ts: new Date().toISOString(),
    source: "statusline",
    event: "statusline",
    argv: process.argv.slice(2),
    env: pickEnv(),
    ancestry: [],
    payload,
    ...(parseError ? { parseError } : {}),
  });
  console.log(parseError ? "sbspike statusline: no data" : formatLine(payload));
}

if (import.meta.main) {
  await main().catch((e) => {
    console.error(`sbspike statusline: ${e}`);
    console.log("sbspike statusline: error");
  });
  process.exit(0);
}
