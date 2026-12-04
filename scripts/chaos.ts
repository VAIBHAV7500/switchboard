#!/usr/bin/env bun
/**
 * Chaos test (target: 0 broken sessions when the server is down). A real Claude
 * session (haiku, Switchboard plugin via --plugin-dir) while the Switchboard server is SIGKILLed mid-turn, the spool
 * gets garbage lines, and the spool folder is briefly unwritable; then the server restarts (twice).
 * Checks: no hook noise in the session, every valid spool line is in the database exactly once,
 * the bad lines are skipped, the lost writes simply never appear, and the state converges.
 *   bun run chaos
 */
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSettings } from "../spike/gen-settings";
import { eventsFor, freePort, killAll, OK_PROMPT, paneText, SCRIPTS_DIR, startClaude, submitPrompt, type Session } from "../spike/harness";

const REPO = join(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO, "plugin-marketplace", "sb");
const NOISE_RE = /hook (failed|error)|PermissionRequest hook|sb-hook:|EACCES|ECONNREFUSED/i;
const LOST_PROMPT = "Reply with just the word lost.";

interface Assertion {
  name: string;
  passed: boolean;
  detail: string;
}
const results: Assertion[] = [];
function record(name: string, passed: boolean, detail: string): void {
  results.push({ name, passed, detail });
  console.log(`${passed ? "✓" : "✗"} ${name}: ${detail}`);
}

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs: number, intervalMs = 250): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(intervalMs);
  }
  return undefined;
}

const stops = (s: Session) => eventsFor(s).filter((e) => e.event === "Stop").length;
const sessionIdOf = (s: Session) => (eventsFor(s).find((e) => e.event === "SessionStart")?.payload as { session_id?: string } | undefined)?.session_id;

interface Line {
  v?: unknown;
  ts?: unknown;
  kind?: unknown;
  payload?: { session_id?: unknown; hook_event_name?: unknown; prompt?: unknown };
}

/** Hook-event lines for a session, as written to the spool (status samples and other kinds excluded). */
function spoolEvents(spoolDir: string, sessionId: string): Line[] {
  return readdirSync(spoolDir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(spoolDir, f), "utf8").split("\n"))
    .flatMap((l) => {
      try {
        const rec = JSON.parse(l) as Line;
        return rec.v === 1 && typeof rec.ts === "string" && rec.kind === undefined && rec.payload?.session_id === sessionId ? [rec] : [];
      } catch {
        return [];
      }
    });
}

function dbState(appHome: string, sessionId: string): { events: number; status?: string } {
  const db = new Database(join(appHome, "switchboard.db"), { readonly: true });
  try {
    const events = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM events WHERE session_id = ?").get(sessionId)?.n ?? 0;
    const status = db.query<{ status: string }, [string]>("SELECT status FROM sessions WHERE session_id = ?").get(sessionId)?.status;
    return { events, ...(status ? { status } : {}) };
  } finally {
    db.close();
  }
}

class ServerProcess {
  private proc?: ReturnType<typeof Bun.spawn>;
  constructor(
    private readonly appHome: string,
    readonly port: number,
  ) {}
  async start(): Promise<boolean> {
    this.proc = Bun.spawn(["bun", join(REPO, "src", "server", "main.ts")], {
      env: { ...process.env, SWITCHBOARD_HOME: this.appHome, SWITCHBOARD_PORT: String(this.port), SWITCHBOARD_NOTIFY: "off" },
      stdout: "ignore",
      stderr: "ignore",
    });
    return !!(await until(async () => (await fetch(`http://127.0.0.1:${this.port}/api/health`).catch(() => undefined))?.ok, 20_000));
  }
  kill(signal: "SIGKILL" | "SIGTERM"): void {
    this.proc?.kill(signal);
  }
  async stopped(): Promise<void> {
    await this.proc?.exited;
  }
}

async function main(): Promise<number> {
  const appHome = mkdtempSync(join(tmpdir(), "sb-chaos-home-"));
  const runDir = mkdtempSync(join(tmpdir(), "sb-chaos-run-"));
  const spoolDir = join(appHome, "spool");
  const server = new ServerProcess(appHome, freePort());
  const settingsFile = writeSettings("cmd", { scriptsDir: SCRIPTS_DIR }, runDir);
  const panes: string[] = [];
  console.log(`sb chaos · SWITCHBOARD_HOME=${appHome}`);
  try {
    if (!(await server.start())) throw new Error("server did not start");
    const s = await startClaude({ id: "chaos", runDir, settingsFile, pluginDir: PLUGIN_DIR, env: { SWITCHBOARD_HOME: appHome } });
    const sid = sessionIdOf(s);
    if (!sid) throw new Error("session did not start");

    // 1. A normal turn.
    await submitPrompt(s, OK_PROMPT);
    await until(() => stops(s) >= 1, 60_000);
    panes.push(paneText(s));

    // 2. SIGKILL the server as the next turn starts; the turn must finish normally.
    await submitPrompt(s, "Count from 1 to 5, one number per line.");
    await until(() => eventsFor(s).filter((e) => e.event === "UserPromptSubmit").length >= 2, 30_000);
    server.kill("SIGKILL");
    await server.stopped();
    const turned = await until(() => stops(s) >= 2, 60_000);
    panes.push(paneText(s));
    record("SIGKILL mid-turn: the turn completes, no hook noise", !!turned && !NOISE_RE.test(panes.join("\n")), turned ? "Stop recorded" : "turn did not finish");

    // 3. Garbage in the spool while the server is down.
    const today = readdirSync(spoolDir).filter((f) => f.endsWith(".jsonl")).sort().at(-1) ?? `${new Date().toISOString().slice(0, 10)}.jsonl`;
    appendFileSync(join(spoolDir, today), 'not json at all\n{"v":1,"ts":"2026-\n{"v":2,"ts":"x","payload":{}}\n');

    // 4. Spool unwritable for one turn (the folder and today's file): hooks fail open, silently.
    const todayFile = join(spoolDir, today);
    chmodSync(todayFile, 0o400);
    chmodSync(spoolDir, 0o500);
    await submitPrompt(s, LOST_PROMPT);
    const lostTurn = await until(() => stops(s) >= 3, 60_000);
    chmodSync(spoolDir, 0o700);
    chmodSync(todayFile, 0o600);
    panes.push(paneText(s));
    record("unwritable spool: the turn completes, no hook noise", !!lostTurn && !NOISE_RE.test(panes.join("\n")), lostTurn ? "Stop recorded" : "turn did not finish");

    // 5. One more turn with the server still down.
    await submitPrompt(s, OK_PROMPT);
    await until(() => stops(s) >= 4, 60_000);
    panes.push(paneText(s));

    // 6. Restart: everything written while it was dead is ingested once; the bad lines are skipped.
    if (!(await server.start())) throw new Error("server did not restart");
    const valid = spoolEvents(spoolDir, sid).length;
    const settled = await until(() => {
      const st = dbState(appHome, sid);
      return st.events === valid && st.status === "waiting_for_input" ? st : undefined;
    }, 20_000);
    const now = dbState(appHome, sid);
    record("after restart: every valid spool line ingested exactly once; state converges", !!settled, `db ${now.events} events, spool ${valid} valid lines, status ${now.status ?? "?"}`);
    const lost = spoolEvents(spoolDir, sid).some((l) => typeof l.payload?.prompt === "string" && l.payload.prompt.includes("lost."));
    const capturedLost = eventsFor(s).some((e) => e.event === "UserPromptSubmit" && String((e.payload as { prompt?: unknown }).prompt ?? "").includes("lost."));
    record("events from the unwritable window are simply missing (fail open), not retried or corrupted", capturedLost && !lost, `spike capture saw it: ${capturedLost}; Switchboard spool has it: ${lost}`);

    // 7. A second restart re-ingests nothing.
    server.kill("SIGTERM");
    await server.stopped();
    if (!(await server.start())) throw new Error("server did not restart twice");
    // The idle session keeps writing (e.g. an idle notification), so compare with the spool as it is now.
    const matched = await until(() => {
      const st = dbState(appHome, sid);
      return st.events === spoolEvents(spoolDir, sid).length ? st : undefined;
    }, 10_000);
    const again = dbState(appHome, sid);
    const lines = spoolEvents(spoolDir, sid);
    const kinds = lines.slice(valid).map((l) => String(l.payload?.hook_event_name));
    record("a second restart re-ingests nothing (database = spool, line for line)", !!matched, `db ${again.events} events, spool ${lines.length} valid lines${kinds.length ? ` (new since: ${kinds.join(", ")})` : ""}`);
    record("no hook noise in the session at any point", !NOISE_RE.test(panes.join("\n") + paneText(s)), "pane captures checked");
  } finally {
    chmodSync(spoolDir, 0o700);
    for (const f of readdirSync(spoolDir)) chmodSync(join(spoolDir, f), 0o600);
    killAll();
    server.kill("SIGTERM");
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
