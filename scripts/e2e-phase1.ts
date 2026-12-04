#!/usr/bin/env bun
/**
 * Session tracking end-to-end: real Claude Code sessions (two in tmux, one plain headless) with the sb
 * plugin loaded via --plugin-dir, ingested and swept with NO Switchboard server running.
 * Reuses spike/harness.ts (env scrubbing, trust dialog, readiness via spike capture hooks).
 *   bun run e2e
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSettings } from "../spike/gen-settings";
import {
  capture, childEnv, killAll, OK_PROMPT, sandboxDir, SCRIPTS_DIR, sendKey, startClaude, submitPrompt, trackChild, type Session,
} from "../spike/harness";
import type { SessionState } from "../src/core/types";
import { createStore, migrate, openDb, type Store } from "../src/server/db";
import { ingestOnce } from "../src/server/ingest";
import { realProbe, sweep } from "../src/server/liveness";
import { reconcile } from "../src/server/reconcile";

const REPO = join(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO, "plugin-marketplace", "sb");
const FLAG_DIR = "/tmp/sb-e2e";
const NOISE_RE = /hook[^\n]{0,40}(failed|error)|sb-hook/i;

interface Assertion {
  name: string;
  passed: boolean;
  detail: string;
}

interface Ctx {
  store: Store;
  spool: string;
  runDir: string;
  settingsFile: string;
  appHome: string;
  results: Assertion[];
}

function record(ctx: Ctx, name: string, passed: boolean, detail: string): void {
  ctx.results.push({ name, passed, detail });
  console.log(`${passed ? "✓" : "✗"} ${name}: ${detail}`);
}

function refresh(ctx: Ctx): void {
  ingestOnce(ctx.store, ctx.spool);
  sweep(ctx.store, realProbe, new Date().toISOString());
  reconcile(ctx.store);
}

async function waitState(ctx: Ctx, sandbox: string, predicate: (s: SessionState) => boolean, timeoutMs: number): Promise<SessionState | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    refresh(ctx);
    const match = ctx.store.listSessions({ all: true }).find((s) => s.cwd === sandbox && predicate(s));
    if (match) return match;
    await Bun.sleep(500);
  }
  return undefined;
}

const describe = (s: SessionState | undefined) => (s ? `status=${s.status} pane=${s.tmuxPane ?? "-"} pid=${s.pid ?? "-"} end=${s.endReason ?? "-"}` : "no matching state");

function launch(ctx: Ctx, id: string): Promise<Session> {
  return startClaude({ id, runDir: ctx.runDir, settingsFile: ctx.settingsFile, pluginDir: PLUGIN_DIR, env: { SWITCHBOARD_HOME: ctx.appHome } });
}

async function tmuxOkSession(ctx: Ctx): Promise<{ s: Session; state?: SessionState }> {
  const s = await launch(ctx, "p1-ok");
  await submitPrompt(s, OK_PROMPT);
  const state = await waitState(ctx, s.sandbox, (x) => x.status === "waiting_for_input", 90_000);
  const alive = state?.pid !== undefined && realProbe.alive(state.pid);
  record(ctx, "tmux session reaches waiting_for_input with pane + live pid", !!state?.tmuxPane && alive, describe(state));
  return { s, state };
}

async function tmuxPermissionSession(ctx: Ctx): Promise<Session> {
  const s = await launch(ctx, "p1-perm");
  await submitPrompt(s, `Use the Bash tool to run exactly this command and nothing else: printf ok > ${FLAG_DIR}/x.flag`);
  const pending = await waitState(ctx, s.sandbox, (x) => x.status === "needs_approval", 60_000);
  record(ctx, "permission prompt → needs_approval (Bash)", pending?.pendingPermission?.toolName === "Bash", describe(pending));
  // Rejecting in the terminal fires no hook (verified 2026-11-27); reconcile() detects it
  // from the rejection marker Claude Code writes to the transcript.
  const rejectedAt = Date.now();
  sendKey(s, "Escape");
  const after = await waitState(ctx, s.sandbox, (x) => x.status !== "needs_approval", 20_000);
  const secs = Math.round((Date.now() - rejectedAt) / 1000);
  record(ctx, "a prompt rejected in the terminal is detected via the transcript (≤20 s)", after?.status === "waiting_for_input", `${describe(after)} after ${secs}s`);
  return s;
}

async function headlessSession(ctx: Ctx): Promise<void> {
  const dir = sandboxDir("p1-headless");
  const model = process.env.SBSPIKE_MODEL ?? "haiku";
  const proc = trackChild(Bun.spawn(["claude", "-p", OK_PROMPT, "--model", model, "--plugin-dir", PLUGIN_DIR], {
    cwd: dir,
    env: childEnv({ SWITCHBOARD_HOME: ctx.appHome }),
    stdout: "ignore",
    stderr: "ignore",
  }));
  await Promise.race([proc.exited, Bun.sleep(120_000)]);
  const state = await waitState(ctx, dir, (x) => x.status === "ended", 20_000);
  record(ctx, "plain (non-tmux) headless session ends via SessionEnd, no pane", !!state?.endReason && !state.tmuxPane, describe(state));
}

async function killedSession(ctx: Ctx, s: Session, state?: SessionState): Promise<void> {
  if (state?.pid === undefined) return record(ctx, "SIGKILLed claude is swept as process_exited", false, "no pid recorded");
  process.kill(state.pid, "SIGKILL");
  // By session id: hook-spawned `claude -p` runs (e.g. summarisers) can share the folder and pane.
  const ended = await waitState(ctx, s.sandbox, (x) => x.sessionId === state.sessionId && x.status === "ended", 15_000);
  record(ctx, "SIGKILLed claude is swept as process_exited", ended?.endReason === "process_exited", describe(ended));
}

function zeroImpact(ctx: Ctx, panes: string[]): void {
  const noisy = panes.flatMap((p) => p.split("\n")).filter((l) => NOISE_RE.test(l));
  record(ctx, "no hook errors visible in sessions (no server running)", noisy.length === 0, noisy.slice(0, 2).join(" | ") || "clean");
}

async function main(): Promise<number> {
  const appHome = mkdtempSync(join(tmpdir(), "sb-e2e-home-"));
  const runDir = mkdtempSync(join(tmpdir(), "sb-e2e-run-"));
  mkdirSync(FLAG_DIR, { recursive: true });
  const db = openDb(join(appHome, "switchboard.db"));
  migrate(db);
  const ctx: Ctx = { store: createStore(db), spool: join(appHome, "spool"), runDir, appHome, settingsFile: writeSettings("cmd", { scriptsDir: SCRIPTS_DIR }, runDir), results: [] };
  console.log(`sb e2e · SWITCHBOARD_HOME=${appHome} · no Switchboard server running`);
  try {
    const ok = await tmuxOkSession(ctx);
    const perm = await tmuxPermissionSession(ctx);
    await headlessSession(ctx);
    const panes = [capture(ok.s, "final"), capture(perm, "final")];
    await killedSession(ctx, ok.s, ok.state);
    zeroImpact(ctx, panes);
  } finally {
    killAll();
    db.close();
    rmSync(FLAG_DIR, { recursive: true, force: true });
  }
  const failed = ctx.results.filter((r) => !r.passed).length;
  console.log(`\n${ctx.results.length - failed}/${ctx.results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
