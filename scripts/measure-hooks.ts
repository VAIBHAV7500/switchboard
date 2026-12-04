#!/usr/bin/env bun
/**
 * Hook overhead (target: p95 < 50 ms per hook). Runs each script Switchboard registers the way Claude Code
 * does (through a shell, with hooks.json's `bun --no-env-file --config=…` flags, payload on stdin) in a
 * temp SWITCHBOARD_HOME, and reports wall-clock time from spawn to exit. Async hooks run beside Claude; the
 * synchronous ones are what a turn waits for.
 *   bun run measure:hooks [--runs N]
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const SCRIPTS = join(REPO, "plugin-marketplace", "sb", "scripts");
const FIXTURES = join(REPO, "fixtures", "claude-code", "2.1.326");
const TARGET_P95_MS = 50;
const WARMUP = 3;

interface Case {
  hook: string;
  when: string;
  script: string;
  fixture: string;
}

const CASES: Case[] = [
  { hook: "sb-hook (async events)", when: "every event, beside Claude", script: "sb-hook.ts", fixture: "SessionStart" },
  { hook: "sb-hook (SessionEnd)", when: "session end, synchronous", script: "sb-hook.ts", fixture: "SessionEnd" },
  { hook: "sb-approve (approvals off)", when: "permission prompt, synchronous", script: "sb-approve.ts", fixture: "PermissionRequest" },
  { hook: "sb-statusline", when: "after each message (footer)", script: "sb-statusline.ts", fixture: "statusline" },
];

function runsArg(argv: string[]): number {
  const i = argv.indexOf("--runs");
  const n = i >= 0 ? Number(argv[i + 1]) : 40;
  return Number.isInteger(n) && n > 0 ? n : 40;
}

const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;

function measure(c: Case, runs: number, home: string): number[] {
  const input = new TextEncoder().encode(readFileSync(join(FIXTURES, `${c.fixture}.json`), "utf8").replaceAll("~", home));
  const env = { ...process.env, SWITCHBOARD_HOME: home } as Record<string, string>;
  const times: number[] = [];
  for (let i = 0; i < WARMUP + runs; i++) {
    const started = performance.now();
    Bun.spawnSync(["sh", "-c", `bun --no-env-file --config="${join(SCRIPTS, "..", "bunfig.toml")}" "${join(SCRIPTS, c.script)}"`], { stdin: input, stdout: "ignore", stderr: "ignore", env });
    if (i >= WARMUP) times.push(performance.now() - started);
  }
  return times.sort((a, b) => a - b);
}

function main(): number {
  const runs = runsArg(process.argv.slice(2));
  const home = mkdtempSync(join(tmpdir(), "sb-hooks-"));
  const rows = CASES.map((c) => {
    const t = measure(c, runs, home);
    return { c, p50: percentile(t, 0.5), p95: percentile(t, 0.95), max: t.at(-1) ?? 0 };
  });
  const header = ["HOOK", "RUNS WHEN", "P50", "P95", "MAX", `P95 < ${TARGET_P95_MS} ms`];
  const body = rows.map((r) => [r.c.hook, r.c.when, `${r.p50.toFixed(1)} ms`, `${r.p95.toFixed(1)} ms`, `${r.max.toFixed(1)} ms`, r.p95 < TARGET_P95_MS ? "✓" : "✗"]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((b) => (b[i] ?? "").length)));
  console.log(`Hook overhead: ${runs} runs each (after ${WARMUP} warm-up), bun ${Bun.version}, through sh like Claude Code\n`);
  for (const row of [header, ...body]) console.log(row.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd());
  return rows.every((r) => r.p95 < TARGET_P95_MS) ? 0 : 1;
}

process.exit(main());
