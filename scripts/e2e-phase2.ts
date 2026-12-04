#!/usr/bin/env bun
/**
 * Permission prompt end-to-end: a permission prompt in a real Claude session shows up
 * on the dashboard and raises a notification within 2 s. Real server, real tmux session (sb plugin
 * via --plugin-dir), headless Chrome. The browser's Notification is stubbed and the page reports
 * itself unfocused, so the app's real notification path runs deterministically.
 *   bun run e2e:phase2
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSettings } from "../spike/gen-settings";
import { killAll, SCRIPTS_DIR, sendKey, startClaude, submitPrompt, type Session } from "../spike/harness";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { evaluate, launchChrome, screenshot, waitForValue, type Cdp } from "./lib/cdp";

const REPO = join(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO, "plugin-marketplace", "sb");
const FLAG_DIR = "/tmp/sb-e2e2";
const TARGET_MS = 2000;
const INIT_SCRIPT = `
  window.__sbNotes = [];
  window.Notification = class {
    constructor(title, opts) { window.__sbNotes.push({ title, body: opts && opts.body, t: Date.now() }); }
    static get permission() { return "granted"; }
    static requestPermission() { return Promise.resolve("granted"); }
  };
  document.hasFocus = () => false;
`;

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

/** Epoch ms of the first PermissionRequest hook record in the spool. */
async function hookTime(spoolDir: string, timeoutMs: number): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const file of readdirSync(spoolDir).filter((f) => f.endsWith(".jsonl"))) {
      for (const line of readFileSync(join(spoolDir, file), "utf8").split("\n")) {
        if (line.includes('"hook_event_name":"PermissionRequest"')) return Date.parse((JSON.parse(line) as { ts: string }).ts);
      }
    }
    await Bun.sleep(50);
  }
  return undefined;
}

async function signIn(cdp: Cdp, base: string, ticket: string): Promise<void> {
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });
  await cdp.send("Page.navigate", { url: `${base}/#ticket=${ticket}` });
  const live = await waitForValue<boolean>(cdp, `document.querySelector('[data-connection]')?.dataset.connection === 'live'`, 10_000);
  const hash = await evaluate<string>(cdp, "location.hash");
  record("dashboard signs in and goes live; token removed from the URL", !!live && hash === "", `live=${!!live} hash=${JSON.stringify(hash)}`);
  await evaluate(cdp, `document.querySelector('[data-alerts-toggle]')?.click(), true`);
  const on = await waitForValue<boolean>(cdp, `document.querySelector('[data-alerts-toggle]')?.getAttribute('aria-pressed') === 'true'`, 3000);
  record("alerts toggle turns on (aria-pressed)", !!on, `aria-pressed=${!!on}`);
}

async function promptLatency(cdp: Cdp, s: Session, spoolDir: string): Promise<string | undefined> {
  await waitForValue<boolean>(cdp, `!!document.querySelector('[data-session-id]')`, 20_000);
  await submitPrompt(s, `Use the Bash tool to run exactly this command and nothing else: printf ok > ${FLAG_DIR}/x.flag`);
  const [hook, card, note] = await Promise.all([
    hookTime(spoolDir, 60_000),
    waitForValue<string>(cdp, `document.querySelector('[data-status="needs_approval"]')?.dataset.sessionId`, 60_000),
    waitForValue<number>(cdp, `window.__sbNotes.find((n) => n.title.includes('Needs approval'))?.t`, 60_000),
  ]);
  if (hook === undefined) {
    record("PermissionRequest hook fired", false, "no PermissionRequest in the spool");
    return undefined;
  }
  const cardMs = card ? card.at - hook : undefined;
  const noteMs = note ? note.value - hook : undefined;
  record(`card shows needs_approval ≤${TARGET_MS} ms after the hook`, cardMs !== undefined && cardMs <= TARGET_MS, `${cardMs ?? "never"} ms`);
  record(`notification raised ≤${TARGET_MS} ms after the hook`, noteMs !== undefined && noteMs <= TARGET_MS, `${noteMs ?? "never"} ms`);
  const title = await evaluate<string>(cdp, "document.title");
  record("tab title counts sessions that need you", title.startsWith("(1)"), JSON.stringify(title));
  return card?.value;
}

async function panelAndKeyboard(cdp: Cdp, sessionId: string, runDir: string): Promise<void> {
  await evaluate(cdp, `document.querySelector('[data-session-id="${sessionId}"]')?.click(), true`);
  const events = await waitForValue<number>(cdp, `document.querySelectorAll('[data-turn]').length`, 8000);
  await screenshot(cdp, join(runDir, "dashboard-panel.png"));
  record("panel opens as a dialog with the turns", !!events && (await evaluate<boolean>(cdp, `!!document.querySelector('[role="dialog"][aria-modal="true"]')`)), `${events?.value ?? 0} turns listed`);
  await evaluate(cdp, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true`);
  const closed = await waitForValue<boolean>(cdp, `!document.querySelector('[data-panel]') && document.activeElement?.dataset?.sessionId === '${sessionId}'`, 3000);
  record("Esc closes the panel and returns focus to the card", !!closed, `closed+focused=${!!closed}`);
}

async function main(): Promise<number> {
  const appHome = mkdtempSync(join(tmpdir(), "sb-e2e2-home-"));
  const runDir = mkdtempSync(join(tmpdir(), "sb-e2e2-run-"));
  mkdirSync(FLAG_DIR, { recursive: true });
  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  const base = `http://127.0.0.1:${server.port}`;
  const browser = await launchChrome();
  const errors: string[] = [];
  browser.cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  browser.cdp.on("Runtime.consoleAPICalled", (p) => p.type === "error" && errors.push(JSON.stringify(p.args).slice(0, 200)));
  await browser.cdp.send("Runtime.enable");
  console.log(`sb e2e phase 2 · ${base} · SWITCHBOARD_HOME=${appHome}`);
  try {
    await signIn(browser.cdp, base, issueLoginTicket({ SWITCHBOARD_HOME: appHome }) ?? "");
    const settingsFile = writeSettings("cmd", { scriptsDir: SCRIPTS_DIR }, runDir);
    const s = await startClaude({ id: "p2-perm", runDir, settingsFile, pluginDir: PLUGIN_DIR, env: { SWITCHBOARD_HOME: appHome } });
    const sessionId = await promptLatency(browser.cdp, s, join(appHome, "spool"));
    await screenshot(browser.cdp, join(runDir, "dashboard-needs-you.png"));
    if (sessionId) {
      await panelAndKeyboard(browser.cdp, sessionId, runDir);
      sendKey(s, "Escape");
      const cleared = await waitForValue<boolean>(browser.cdp, `!document.querySelector('[data-status="needs_approval"]')`, 20_000);
      record("rejecting in the terminal clears the card (reconcile)", !!cleared, `cleared=${!!cleared}`);
    }
    record("no console errors in the dashboard", errors.length === 0, errors.slice(0, 2).join(" | ") || "none");
  } finally {
    browser.kill();
    killAll();
    server.stop();
    rmSync(FLAG_DIR, { recursive: true, force: true });
  }
  console.log(`screenshots: ${runDir}`);
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
