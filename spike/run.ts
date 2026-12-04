#!/usr/bin/env bun
/**
 * Spike runner.  bun spike/run.ts <a|b|c|d|e|f|g|all|f-manual>   (comma-separated allowed, e.g. a,c)
 * Runs scenarios sequentially in an isolated tmux server (-L sbspike) and writes
 * spike/out/run-<ts>/results/<item>.json. Never edits ~/.claude: uses --settings / --plugin-dir only.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VARIANTS, writeSettings, type Variant } from "./gen-settings";
import {
  check, childEnv, claudeVersion, FLAG_DIR, freePort, killAll, SCRIPTS_DIR, SPIKE_DIR, tmux, type ScenarioContext,
} from "./harness";
import * as a from "./scenarios/a-env";
import * as b from "./scenarios/b-permission";
import * as c from "./scenarios/c-http-hooks";
import * as d from "./scenarios/d-statusline";
import * as e from "./scenarios/e-send-keys";
import * as f from "./scenarios/f-ttyd";
import * as g from "./scenarios/g-packaging";
import type { Item, ScenarioResult } from "./types";

type Runner = (ctx: ScenarioContext) => Promise<ScenarioResult>;

const SCENARIOS: Record<Item, { title: string; run: Runner }> = {
  a: { title: "env propagation", run: a.run },
  b: { title: "permission request", run: b.run },
  c: { title: "http hooks", run: c.run },
  d: { title: "statusline", run: d.run },
  e: { title: "send-keys", run: e.run },
  f: { title: "ttyd", run: f.run },
  g: { title: "packaging", run: g.run },
};
const REQUIRED_BINARIES = ["tmux", "ttyd", "claude", "bun", "lsof", "curl"];
const USAGE = "usage: bun spike/run.ts <a|b|c|d|e|f|g|all|f-manual>  (comma-separated allowed)";

function parseArgs(argv: string[]): { items: Item[]; manual: boolean } {
  const arg = argv[0] ?? "all";
  if (arg === "f-manual") return { items: [], manual: true };
  if (arg === "all") return { items: Object.keys(SCENARIOS) as Item[], manual: false };
  const items = arg.split(",").filter((x): x is Item => x in SCENARIOS);
  if (items.length === 0) throw new Error(USAGE);
  return { items, manual: false };
}

function preflight(): string {
  const missing = REQUIRED_BINARIES.filter((bin) => !Bun.which(bin));
  if (missing.length) throw new Error(`missing binaries: ${missing.join(", ")}`);
  if (tmux("ls").code === 0) throw new Error("a sbspike tmux server is already running; run `bun run spike:clean` first");
  const leftover = Object.keys(childEnv()).filter((k) => k.startsWith("CLAUDE"));
  if (leftover.length) console.log(`note: CLAUDE* env keys passed to spike sessions: ${leftover.join(", ")}`);
  return claudeVersion();
}

function createContext(version: string): ScenarioContext {
  const runDir = join(SPIKE_DIR, "out", `run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  for (const sub of ["results", "panes", "decisions"]) mkdirSync(join(runDir, sub), { recursive: true });
  mkdirSync(FLAG_DIR, { recursive: true });
  const sinkPort = freePort();
  let deadPort = freePort();
  while (deadPort === sinkPort) deadPort = freePort();
  const opts = { scriptsDir: SCRIPTS_DIR, sinkPort, deadPort };
  const settings = Object.fromEntries(VARIANTS.map((v) => [v, writeSettings(v, opts, runDir)])) as Record<Variant, string>;
  process.env.SBSPIKE_OUT = runDir;
  return { runDir, settings, sinkPort, deadPort, claudeVersion: version };
}

function failedResult(item: Item, title: string, ctx: ScenarioContext, started: number, error: unknown): ScenarioResult {
  return {
    item,
    title,
    verdict: "INCONCLUSIVE",
    decision: "Scenario errored; see check 'error'",
    checks: [check("error", "Scenario completed without throwing", null, error instanceof Error ? error.message : String(error))],
    claudeVersion: ctx.claudeVersion,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
  };
}

function cleanup(): void {
  killAll();
  rmSync(FLAG_DIR, { recursive: true, force: true });
}

async function runOne(item: Item, ctx: ScenarioContext): Promise<void> {
  const { title, run } = SCENARIOS[item];
  const started = Date.now();
  process.stdout.write(`[${item}] ${title} ... `);
  let result: ScenarioResult;
  try {
    result = await run(ctx);
  } catch (err) {
    result = failedResult(item, title, ctx, started, err);
  } finally {
    killAll();
  }
  writeFileSync(join(ctx.runDir, "results", `${item}.json`), JSON.stringify(result, null, 2) + "\n");
  console.log(`${result.verdict} (${Math.round(result.durationMs / 1000)}s): ${result.decision}`);
}

async function main(): Promise<void> {
  const { items, manual } = parseArgs(process.argv.slice(2));
  const version = preflight();
  const ctx = createContext(version);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  console.log(`claude ${version} · run dir ${ctx.runDir}`);
  try {
    if (manual) await f.manual(ctx);
    for (const item of items) await runOne(item, ctx);
  } finally {
    cleanup();
  }
  console.log(`results → ${join(ctx.runDir, "results")}`);
}

await main().catch((err) => {
  console.error(`spike: ${err instanceof Error ? err.message : err}`);
  cleanup();
  process.exit(1);
});
