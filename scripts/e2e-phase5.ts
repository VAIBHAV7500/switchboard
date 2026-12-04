#!/usr/bin/env bun
/**
 * Web approvals end-to-end (success signal: approve and deny both work for tmux and non-tmux sessions;
 * if the server dies mid-wait, the session falls back to the terminal prompt). Real Claude sessions
 * (haiku, Switchboard plugin via --plugin-dir), the Switchboard server in-process with a temp SWITCHBOARD_HOME, headless Chrome:
 *   off by default (nothing recorded, terminal answers as before) → `sb approvals on` → Approve and
 *   Deny from the panel (tmux) → Approve for a session outside tmux → a terminal answer wins and
 *   releases the hook → the server dies mid-wait and the terminal dialog still answers.
 *   bun run e2e:phase5
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSettings } from "../spike/gen-settings";
import { eventsFor, FLAG_DIR, killAll, paneText, SCRIPTS_DIR, sendKey, startClaude, submitPrompt, type Session } from "../spike/harness";
import { ON_TEXT } from "../src/cli/approvals";
import type { Approval, SessionState } from "../src/core/types";
import { issueLoginTicket } from "../src/cli/open";
import { runServer, type RunningServer } from "../src/server/main";
import { APPROVED_TEXT, DENIED_TEXT } from "../web/components/ApprovalSection";
import { evaluate, launchChrome, screenshot, waitForValue, type Cdp } from "./lib/cdp";

const REPO = join(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO, "plugin-marketplace", "sb");
const DIALOG_RE = /Do you want to proceed\?/;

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

const flag = (name: string) => join(FLAG_DIR, `p5-${name}.flag`);
const ask = (s: Session, name: string) => submitPrompt(s, `Use the Bash tool to run exactly this command and nothing else, then stop: printf ok > ${flag(name)}`);
const sessionIdOf = (s: Session) => (eventsFor(s).find((e) => e.event === "SessionStart")?.payload as { session_id?: string } | undefined)?.session_id;
const eventTimes = (s: Session, name: string) => eventsFor(s).filter((e) => e.event === name).map((e) => Date.parse(e.ts));
const click = (cdp: Cdp, selector: string) => evaluate<boolean>(cdp, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
const escape = (cdp: Cdp) => cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
const tail = (s: Session, lines = 20) => paneText(s).trimEnd().split("\n").slice(-lines).join("\n");

interface ApprovalLine {
  ts: string;
  kind?: string;
  payload: { event?: string; request_id?: string; outcome?: string };
}
function approvalLines(spoolDir: string): ApprovalLine[] {
  if (!existsSync(spoolDir)) return [];
  return readdirSync(spoolDir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(spoolDir, f), "utf8").split("\n"))
    .filter((l) => l.includes('"kind":"approval"'))
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as ApprovalLine];
      } catch {
        return [];
      }
    });
}

function decided(appHome: string, id: string): { outcome: string | null; decided_via: string | null } | undefined {
  const db = new Database(join(appHome, "switchboard.db"), { readonly: true });
  try {
    return db.query<{ outcome: string | null; decided_via: string | null }, [string]>("SELECT outcome, decided_via FROM approvals WHERE id = ?").get(id) ?? undefined;
  } finally {
    db.close();
  }
}

async function main(): Promise<number> {
  const appHome = mkdtempSync(join(tmpdir(), "sb-e2e5-home-"));
  const runDir = mkdtempSync(join(tmpdir(), "sb-e2e5-run-"));
  const spoolDir = join(appHome, "spool");
  mkdirSync(FLAG_DIR, { recursive: true });
  for (const f of readdirSync(FLAG_DIR).filter((n) => n.startsWith("p5-"))) rmSync(join(FLAG_DIR, f), { force: true });
  const env = { ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" };
  let server: RunningServer = await runServer(env);
  let base = `http://127.0.0.1:${server.port}`;
  const token = (JSON.parse(readFileSync(join(appHome, "config.json"), "utf8")) as { token: string }).token;
  const api = async <T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, Origin: base, "Content-Type": "application/json", ...(init.headers ?? {}) } });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
  };
  const pendingFor = (sessionId: string) => until(async () => (await api<{ approvals: Approval[] }>("/api/approvals")).body.approvals.find((a) => a.sessionId === sessionId), 45_000);
  const settingsFile = writeSettings("cmd", { scriptsDir: SCRIPTS_DIR }, runDir);

  const browser = await launchChrome();
  const cdp: Cdp = browser.cdp;
  const errors: string[] = [];
  cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  cdp.on("Runtime.consoleAPICalled", (p) => p.type === "error" && errors.push(JSON.stringify(p.args).slice(0, 200)));
  await cdp.send("Runtime.enable");
  console.log(`sb e2e phase 5 · ${base} · SWITCHBOARD_HOME=${appHome}`);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    await waitForValue<boolean>(cdp, `document.querySelector('[data-connection]')?.dataset.connection === 'live'`, 10_000);
    const claudeEnv = { SWITCHBOARD_HOME: appHome };
    const t = await startClaude({ id: "p5-tmux", runDir, settingsFile, pluginDir: PLUGIN_DIR, env: claudeEnv });
    const tId = sessionIdOf(t);
    if (!tId) throw new Error("tmux session did not start");
    const openPanel = async (id: string) => {
      await click(cdp, `[data-session-id="${id}"]`);
      await waitForValue<boolean>(cdp, `!!document.querySelector('[data-panel] [aria-labelledby="pending-title"]')`, 10_000);
    };

    // 1. Off by default: nothing recorded, no buttons, the terminal answers as before.
    await ask(t, "off");
    const needs = await until(async () => (await api<{ sessions: SessionState[] }>("/api/sessions")).body.sessions.find((s) => s.sessionId === tId && s.status === "needs_approval"), 45_000);
    await Bun.sleep(2000);
    await openPanel(tId);
    const offPanel = await evaluate<string>(cdp, `document.querySelector('[data-panel] [aria-labelledby="pending-title"]')?.textContent ?? ''`);
    const offButtons = await evaluate<boolean>(cdp, `!!document.querySelector('[data-approve]')`);
    record("off by default: the hook records nothing and the panel offers no buttons", !!needs && approvalLines(spoolDir).length === 0 && !offButtons && offPanel.includes("sb approvals on"), JSON.stringify(offPanel.slice(0, 90)));
    await screenshot(cdp, join(runDir, "1-off.png"));
    await escape(cdp);
    sendKey(t, "Enter");
    record("off by default: the terminal dialog answers as before", !!(await until(() => existsSync(flag("off")), 20_000)), `flag ${existsSync(flag("off"))}`);

    // 2. Switch it on.
    const cli = Bun.spawnSync(["bun", join(REPO, "src", "cli", "sb.ts"), "approvals", "on"], { env: { ...process.env, SWITCHBOARD_HOME: appHome }, stdout: "pipe" });
    const config = JSON.parse(readFileSync(join(appHome, "config.json"), "utf8")) as { webApprovals?: unknown; token?: unknown };
    record("`sb approvals on` switches it on (token kept)", cli.stdout.toString().trim() === ON_TEXT && config.webApprovals === true && config.token === token, cli.stdout.toString().trim());

    // 3. Approve from the panel (tmux).
    await until(() => eventTimes(t, "Stop").length >= 1, 30_000);
    await ask(t, "allow");
    const a3 = await pendingFor(tId);
    await openPanel(tId);
    const shown = await waitForValue<string>(cdp, `document.querySelector('[data-approval-input]')?.textContent ?? ''`, 10_000);
    record("the panel shows the request's exact command with Approve and Deny", !!shown?.value.includes(`printf ok > ${flag("allow")}`) && (await evaluate<boolean>(cdp, `!!document.querySelector('[data-approve]') && !!document.querySelector('[data-deny]')`)), JSON.stringify(shown?.value.slice(0, 90) ?? ""));
    await screenshot(cdp, join(runDir, "2-pending.png"));
    const clickedAt = Date.now();
    await click(cdp, "[data-approve]");
    const ran = await until(() => existsSync(flag("allow")), 15_000);
    const post = await until(() => eventTimes(t, "PostToolUse").find((ts) => ts >= clickedAt - 500), 15_000);
    const status3 = await waitForValue<string>(cdp, `document.querySelector('[data-approval-status]')?.textContent || undefined`, 5000);
    const row3 = a3 ? decided(appHome, a3.id) : undefined;
    record(
      "Approve (tmux): the tool runs within 2 s of the click; recorded as a web allow",
      !!ran && post !== undefined && post - clickedAt <= 2000 && row3?.decided_via === "web" && row3.outcome === "allow" && status3?.value === APPROVED_TEXT,
      `click → PostToolUse ${post !== undefined ? post - clickedAt : "n/a"} ms; ${JSON.stringify(row3)}; "${status3?.value ?? ""}"`,
    );
    await escape(cdp);

    // 4. Deny from the panel.
    await until(() => eventTimes(t, "Stop").length >= 2, 30_000);
    await ask(t, "deny");
    const a4 = await pendingFor(tId);
    await openPanel(tId);
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-deny]')`, 10_000);
    const deniedAt = Date.now();
    await click(cdp, "[data-deny]");
    const stopped = await until(() => eventTimes(t, "Stop").find((ts) => ts >= deniedAt - 500), 30_000);
    const row4 = a4 ? decided(appHome, a4.id) : undefined;
    const status4 = await evaluate<string>(cdp, `document.querySelector('[data-approval-status]')?.textContent ?? ''`);
    record("Deny (tmux): the tool never runs, Claude stops; recorded as a web deny", !!stopped && !existsSync(flag("deny")) && row4?.decided_via === "web" && row4.outcome === "deny" && status4 === DENIED_TEXT, `${JSON.stringify(row4)}; "${status4}"`);
    await escape(cdp);

    // 5. A session outside tmux.
    const n = await startClaude({ id: "p5-plain", runDir, settingsFile, pluginDir: PLUGIN_DIR, env: claudeEnv, scrubTmux: true });
    const nId = sessionIdOf(n);
    if (!nId) throw new Error("non-tmux session did not start");
    await ask(n, "plain");
    const a5 = await pendingFor(nId);
    const nState = (await api<{ sessions: SessionState[] }>("/api/sessions")).body.sessions.find((s) => s.sessionId === nId);
    await openPanel(nId);
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-approve]')`, 10_000);
    await click(cdp, "[data-approve]");
    const ranPlain = await until(() => existsSync(flag("plain")), 15_000);
    record("Approve (outside tmux): works the same", !!a5 && !nState?.tmuxPane && !!ranPlain && decided(appHome, a5.id)?.decided_via === "web", `pane ${nState?.tmuxPane ?? "none"}; flag ${!!ranPlain}`);
    await escape(cdp);

    // 6. The terminal answers first: settled as terminal, the hook is released, a late click is refused.
    await until(() => eventTimes(t, "Stop").length >= 3, 30_000);
    await ask(t, "terminal");
    const a6 = await pendingFor(tId);
    await until(() => DIALOG_RE.test(tail(t)), 10_000);
    sendKey(t, "Enter");
    const settled6 = a6 ? await until(() => decided(appHome, a6.id)?.decided_via, 8000) : undefined;
    const released = a6 ? await until(() => approvalLines(spoolDir).find((l) => l.payload.request_id === a6.id && l.payload.event === "ended"), 8000) : undefined;
    const late = a6 ? await api<{ error?: string }>(`/api/approvals/${a6.id}`, { method: "POST", body: JSON.stringify({ decision: "deny" }) }) : undefined;
    record(
      "a terminal answer wins: settled as terminal, the waiting hook is released, a late web answer is refused",
      existsSync(flag("terminal")) && settled6 === "terminal" && released?.payload.outcome === "resolved" && late?.status === 409,
      `decided_via ${settled6 ?? "none"}; hook ${released?.payload.outcome ?? "still waiting"}; late POST ${late?.status} ${late?.body.error ?? ""}`,
    );
    await screenshot(cdp, join(runDir, "3-done.png"));
    record("no console errors in the dashboard", errors.length === 0, errors.slice(0, 2).join(" | ") || "none");

    // 7. The server dies mid-wait: the hook lets go and the terminal dialog still answers.
    await until(() => eventTimes(t, "Stop").length >= 4, 30_000);
    await ask(t, "down");
    const a7 = await pendingFor(tId);
    server.stop();
    const gone = a7 ? await until(() => approvalLines(spoolDir).find((l) => l.payload.request_id === a7.id && l.payload.event === "ended"), 25_000) : undefined;
    const dialog = DIALOG_RE.test(tail(t));
    sendKey(t, "Enter");
    const ranDown = await until(() => existsSync(flag("down")), 15_000);
    server = await runServer(env);
    base = `http://127.0.0.1:${server.port}`;
    const after = a7 ? await until(() => decided(appHome, a7.id)?.decided_via, 5000) : undefined;
    record(
      "server dies mid-wait: the hook lets go, the terminal dialog still answers, and the restarted server marks it expired",
      gone?.payload.outcome === "no-server" && dialog && !!ranDown && after === "expired",
      `hook ${gone?.payload.outcome ?? "still waiting"}; dialog ${dialog}; flag ${!!ranDown}; after restart ${after ?? "pending"}`,
    );
  } finally {
    browser.kill();
    killAll();
    server.stop();
  }
  console.log(`screenshots: ${runDir}`);
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
