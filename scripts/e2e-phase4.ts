#!/usr/bin/env bun
/**
 * Browser terminal end-to-end: start a real Claude session from the dashboard, type into
 * it from the browser terminal while a native tmux client is attached, and check the native client
 * is never resized or re-focused; Esc reaches Claude; Ctrl+] leaves the terminal; closing cleans up;
 * unauthenticated access is refused; an ended session resumes in tmux.
 * Real server (in-process), private tmux server, real Claude (haiku, Switchboard plugin via --plugin-dir), headless Chrome.
 *   bun run e2e:phase4
 */
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxDir } from "../spike/harness";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { tmuxRunner } from "../src/server/tmux";
import { evaluate, launchChrome, screenshot, waitForValue, type Cdp } from "./lib/cdp";

const REPO = join(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO, "plugin-marketplace", "sb");
const SOCK = "sbp4";
const OUTER = "sbp4-outer";
const NAME = "p4demo";
const PROMPT = "What is 6 times 7? Reply with the digits only.";
const LONG_PROMPT = "Write the numbers from 1 to 1000, one per line, as plain text. No code, no tools.";
const TRUST_RE = /trust this folder|do you trust|one you trust/i;
const TRUST_YES_SELECTED_RE = /❯\s*(\d+\.\s*)?Yes, I trust/i;

const run = tmuxRunner(process.env);
const tmux = (...args: string[]) => run(["-L", SOCK, ...args]);
const outer = (...args: string[]) => run(["-L", OUTER, "-f", "/dev/null", ...args]);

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

interface SpoolLine {
  ts: string;
  pid?: number;
  tmux?: { socket: string; pane: string };
  payload: Record<string, unknown>;
}
function spool(dir: string): SpoolLine[] {
  const lines: SpoolLine[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      try {
        if (line) lines.push(JSON.parse(line) as SpoolLine);
      } catch {
        // partial line being written
      }
    }
  }
  return lines;
}
const event = (l: SpoolLine) => l.payload.hook_event_name;

async function until<T>(fn: () => T | undefined | false, timeoutMs: number, intervalMs = 200): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(intervalMs);
  }
  return undefined;
}

// ---------- browser input (CDP) ----------

interface Key {
  key: string;
  code: string;
  keyCode: number;
  modifiers?: number;
}
const ENTER: Key = { key: "Enter", code: "Enter", keyCode: 13 };
const ESC: Key = { key: "Escape", code: "Escape", keyCode: 27 };
const DOWN: Key = { key: "ArrowDown", code: "ArrowDown", keyCode: 40 };
const CTRL_RIGHT_BRACKET: Key = { key: "]", code: "BracketRight", keyCode: 221, modifiers: 2 };

async function press(cdp: Cdp, k: Key): Promise<void> {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers ?? 0 };
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}
const focus = (cdp: Cdp, selector: string) => evaluate(cdp, `(document.querySelector(${JSON.stringify(selector)})?.focus(), true)`);
async function typeInto(cdp: Cdp, selector: string, text: string): Promise<void> {
  await focus(cdp, selector);
  await cdp.send("Input.insertText", { text });
}
/** Type into the browser terminal, pausing before Enter so Claude doesn't treat Enter as part of a paste. */
async function submitInTerminal(cdp: Cdp, text: string): Promise<void> {
  await typeInto(cdp, "[data-terminal] textarea", text);
  await Bun.sleep(700);
  await press(cdp, ENTER);
}
const terminalText = (cdp: Cdp) => evaluate<string>(cdp, `document.querySelector('[data-terminal] .xterm-rows')?.textContent ?? ''`);

// ---------- tmux views ----------

const paneText = (target: string) => tmux("capture-pane", "-p", "-J", "-t", target, "-S", "-200").stdout;
/** Last `❯` line (the input box once a turn ends); Claude separates ❯ from the text with a no-break space. */
const lastPromptLine = (text: string) => text.replaceAll(" ", " ").split("\n").filter((l) => l.startsWith("❯")).at(-1)?.trim() ?? "";
const nativeView = () => tmux("display-message", "-p", "-t", `=sb-${NAME}:`, "#{window_width}x#{window_height} active=#{pane_id}").stdout.trim();
const webSessions = () => tmux("list-sessions", "-F", "#{session_name}").stdout.split("\n").filter((n) => n.startsWith("sbweb-"));

function claudeWrapper(dir: string): string {
  const claude = Bun.which("claude");
  if (!claude) throw new Error("claude not found on PATH");
  const path = join(dir, "claude-e2e");
  writeFileSync(path, `#!/bin/sh\nexec '${claude}' --plugin-dir '${PLUGIN_DIR}' --model haiku --permission-mode default "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

async function signIn(cdp: Cdp, base: string, ticket: string): Promise<void> {
  await cdp.send("Page.enable");
  await cdp.send("Page.navigate", { url: `${base}/#ticket=${ticket}` });
  const live = await waitForValue<boolean>(cdp, `document.querySelector('[data-connection]')?.dataset.connection === 'live'`, 10_000);
  record("dashboard signs in and goes live", !!live, `live=${!!live}`);
}

/** Flow 1: New session → launch terminal (answers the trust prompt through the browser if shown) → session panel. */
async function launchFromDashboard(cdp: Cdp, folder: string, spoolDir: string, runDir: string): Promise<{ sessionId: string; pane: string } | undefined> {
  await evaluate(cdp, `(document.querySelector('[data-new-session]')?.click(), true)`);
  await waitForValue<boolean>(cdp, `!!document.querySelector('[data-new-session-dialog]')`, 3000);
  await typeInto(cdp, "#new-name", NAME);
  await typeInto(cdp, "#new-dir", folder);
  await evaluate(cdp, `(document.querySelector('[data-start-session]')?.click(), true)`);
  const connected = await waitForValue<boolean>(cdp, `!!document.querySelector('[data-launch-panel]') && document.querySelector('[data-terminal-status]')?.dataset.terminalStatus === 'connected'`, 10_000);
  const [pane = "", pidText] = tmux("display-message", "-p", "-t", `=sb-${NAME}:`, "#{pane_id}\t#{pane_pid}").stdout.trim().split("\t");
  const panePid = Number(pidText);
  record("New session starts claude in tmux and opens its terminal before the first hook", !!connected && /^%\d+$/.test(pane), `launch terminal connected=${!!connected}, pane=${pane || "none"}`);
  await screenshot(cdp, join(runDir, "1-launch-panel.png"));

  let trustAnswered = false;
  const started = await until(() => {
    const text = paneText(pane);
    if (TRUST_RE.test(text) && !trustAnswered) return "trust";
    return spool(spoolDir).find((l) => event(l) === "SessionStart" && l.tmux?.pane === pane && l.pid === panePid) ? "started" : undefined;
  }, 30_000);
  if (started === "trust") {
    for (let i = 0; i < 3 && !TRUST_YES_SELECTED_RE.test(paneText(pane)); i++) {
      await focus(cdp, "[data-terminal] textarea");
      await press(cdp, DOWN);
      await Bun.sleep(300);
    }
    await focus(cdp, "[data-terminal] textarea");
    await press(cdp, ENTER);
    trustAnswered = true;
  }
  const start = await until(() => spool(spoolDir).find((l) => event(l) === "SessionStart" && l.tmux?.pane === pane && l.pid === panePid), 45_000);
  const sessionId = start?.payload.session_id as string | undefined;
  const switched = await waitForValue<boolean>(
    cdp,
    `document.querySelector('[data-terminal-section="open"]') && document.querySelector('[data-terminal-status]')?.dataset.terminalStatus === 'connected' && !document.querySelector('[data-launch-panel]')`,
    15_000,
  );
  record(
    "the panel switches to the session (terminal open) once its first hook arrives",
    !!sessionId && !!switched,
    `trust prompt ${trustAnswered ? "answered in the browser terminal" : "not shown (folder already trusted)"}; session ${sessionId?.slice(0, 8) ?? "none"}; switched=${!!switched}`,
  );
  return sessionId ? { sessionId, pane } : undefined;
}

/**
 * Flow 2: type a prompt while the browser is the only client (it then sizes the window, so the whole
 * reply is visible); attach a native client; type again while both are attached and interrupt with
 * Esc; the native view never changes; Ctrl+] then Esc closes the panel.
 */
async function typeFromBrowser(cdp: Cdp, s: { sessionId: string; pane: string }, spoolDir: string, runDir: string): Promise<void> {
  await submitInTerminal(cdp, PROMPT);
  const submitted = await until(() => spool(spoolDir).find((l) => event(l) === "UserPromptSubmit" && l.payload.session_id === s.sessionId), 20_000);
  record("keystrokes typed in the browser reach Claude (UserPromptSubmit has the exact prompt)", submitted?.payload.prompt === PROMPT, JSON.stringify(submitted?.payload.prompt ?? null));
  const stopped = await until(() => spool(spoolDir).find((l) => event(l) === "Stop" && l.payload.session_id === s.sessionId), 60_000);
  await Bun.sleep(800);
  const reply = (paneText(s.pane).split(PROMPT)[1] ?? "").match(/⏺\s*(\S+)/)?.[1];
  const browserHasReply = /⏺\s*42/.test(await terminalText(cdp));
  record("Claude's reply appears in the pane and in the browser terminal", !!stopped && reply === "42" && browserHasReply, `reply=${reply ?? "none"}, browser shows it=${browserHasReply}`);
  await screenshot(cdp, join(runDir, "2-session-terminal.png"));

  outer("new-session", "-d", "-x", "200", "-y", "50", `env -u TMUX -u TMUX_PANE tmux -L ${SOCK} attach-session -t '=sb-${NAME}'`);
  const nativeClient = await until(() => tmux("list-clients", "-F", "#{client_session} #{client_width}x#{client_height}").stdout.split("\n").find((l) => l.startsWith(`sb-${NAME} `)), 5000);
  await Bun.sleep(800);
  const before = nativeView();
  const width = (text: string | undefined) => text?.match(/(\d+)x\d+/)?.[1];
  // Absolute, not just "unchanged": with the native client attached, the window takes its width (ignore-size on the browser).
  record("a native tmux client attaches alongside the browser and sizes the window", !!nativeClient && width(nativeClient) === width(before), `${nativeClient ?? "none"}; window ${before}`);
  // The browser then mirrors the native grid: the whole window (header and earlier reply) shows, with no tmux fill dots.
  const mirrored = await waitForValue<boolean>(cdp, `document.querySelector('[data-terminal]')?.dataset.terminalMode === 'mirror'`, 5000);
  await Bun.sleep(500);
  const shown = await terminalText(cdp);
  const whole = shown.includes("Claude Code") && /⏺\s*42/.test(shown) && !shown.includes("·".repeat(8));
  await screenshot(cdp, join(runDir, "2b-mirrored.png"));
  record("the browser mirrors the native window: all of it visible, no fill dots", !!mirrored && whole, `mode=${mirrored ? "mirror" : "fit"}, header+reply visible=${shown.includes("Claude Code") && /⏺\s*42/.test(shown)}, dots=${shown.includes("·".repeat(8))}`);

  await submitInTerminal(cdp, LONG_PROMPT);
  const long = await until(() => spool(spoolDir).find((l) => event(l) === "UserPromptSubmit" && l.payload.prompt === LONG_PROMPT), 20_000);
  record("typing from the browser works while the native client is attached", !!long, long ? "UserPromptSubmit matched" : "no UserPromptSubmit");
  await Bun.sleep(1500);
  await focus(cdp, "[data-terminal] textarea");
  await press(cdp, ESC);
  // Interrupted mid-reply, Claude prints "Interrupted"; before any output it cancels and puts the prompt back in the input box.
  const interrupted = await until(() => {
    const text = paneText(s.pane);
    if (/interrupted/i.test(text.split(LONG_PROMPT).at(-1) ?? "")) return "mid-reply";
    return lastPromptLine(text) === `❯ ${LONG_PROMPT}` ? "prompt restored" : undefined;
  }, 15_000);
  writeFileSync(join(runDir, "pane-after-esc.txt"), paneText(s.pane));
  const panelOpen = await evaluate<boolean>(cdp, `!!document.querySelector('[data-panel]')`);
  record("Esc in the browser terminal interrupts Claude, and the panel stays open", !!interrupted && panelOpen, `interrupted=${interrupted ?? "no"}, panel open=${panelOpen}`);
  await Bun.sleep(6000);
  const status = await evaluate<string>(cdp, `document.querySelector('[data-session-id="${s.sessionId}"]')?.dataset.status ?? 'none'`);
  console.log(`  (info) dashboard status 6 s after the interrupt: ${status}`);
  record("the native client's window size and active pane never changed", nativeView() === before, `before ${before}, after ${nativeView()}`);

  await focus(cdp, "[data-terminal] textarea");
  await press(cdp, CTRL_RIGHT_BRACKET);
  const left = await waitForValue<boolean>(cdp, `document.activeElement?.hasAttribute('data-close') === true`, 3000);
  await press(cdp, ESC);
  const closed = await waitForValue<boolean>(cdp, `!document.querySelector('[data-panel]')`, 3000);
  record("Ctrl+] leaves the terminal, then Esc closes the panel", !!left && !!closed, `focus on close=${!!left}, closed=${!!closed}`);
  const cleaned = await until(() => webSessions().length === 0, 5000);
  record("closing the panel removes the browser's grouped tmux session", !!cleaned, `sbweb sessions left: ${webSessions().length}`);
}

async function refusals(base: string, token: string, sessionId: string): Promise<void> {
  const url = `${base}/api/sessions/${sessionId}/terminal`;
  const statuses = [
    (await fetch(url, { headers: { Origin: base } })).status,
    (await fetch(`${url}?token=${token}`, { headers: { Origin: base } })).status,
    (await fetch(url, { headers: { Origin: "http://evil.example", Authorization: `Bearer ${token}` } })).status,
    (await fetch(`${base}/api/sessions`, { method: "POST", headers: { Origin: base }, body: JSON.stringify({ name: "x", dir: "/tmp" }) })).status,
  ];
  record("unauthenticated terminal and launch requests are refused", statuses.join(",") === "401,401,403,401", `no cookie / ?token= / foreign Origin / launch without cookie → ${statuses.join(", ")}`);
}

/** Flow 3: end the session, then Resume in tmux from its panel. */
async function resume(cdp: Cdp, sessionId: string, spoolDir: string, runDir: string): Promise<void> {
  tmux("kill-session", "-t", `=sb-${NAME}`);
  const ended = await waitForValue<boolean>(cdp, `document.querySelector('[data-session-id="${sessionId}"]')?.dataset.status === 'ended'`, 20_000);
  await evaluate(cdp, `(document.querySelector('[data-session-id="${sessionId}"]')?.click(), true)`);
  const offered = await waitForValue<boolean>(cdp, `!!document.querySelector('[data-resume]')`, 3000);
  const before = spool(spoolDir).length;
  await evaluate(cdp, `(document.querySelector('[data-resume]')?.click(), true)`);
  const start = await until(() => spool(spoolDir).slice(before).find((l) => event(l) === "SessionStart" && l.payload.source === "resume"), 45_000);
  const reopened = await waitForValue<boolean>(cdp, `document.querySelector('[data-terminal-section="open"]') && document.querySelector('[data-terminal-status]')?.dataset.terminalStatus === 'connected'`, 15_000);
  await screenshot(cdp, join(runDir, "3-resumed.png"));
  const sameId = start?.payload.session_id === sessionId;
  const panelShowsIt = await evaluate<boolean>(cdp, `!!document.querySelector('[data-panel]')?.textContent?.includes(${JSON.stringify(sessionId)})`);
  record(
    "an ended session resumes in tmux from its panel (same session id, SessionStart source=resume) and its terminal opens",
    !!ended && !!offered && !!start && sameId && panelShowsIt && !!reopened,
    `ended=${!!ended}, offered=${!!offered}, resume start=${!!start} (${sameId ? "same session id" : `new id ${String(start?.payload.session_id ?? "").slice(0, 8)}`}), panel shows it=${panelShowsIt}, terminal=${!!reopened}`,
  );
}

async function main(): Promise<number> {
  const appHome = mkdtempSync(join(tmpdir(), "sb-e2e4-home-"));
  const runDir = mkdtempSync(join(tmpdir(), "sb-e2e4-run-"));
  tmux("kill-server");
  outer("kill-server");
  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off", SWITCHBOARD_TMUX_SOCKET: SOCK, SWITCHBOARD_CLAUDE_BIN: claudeWrapper(runDir) });
  const base = `http://127.0.0.1:${server.port}`;
  const token = (JSON.parse(readFileSync(join(appHome, "config.json"), "utf8")) as { token: string }).token;
  const spoolDir = join(appHome, "spool");
  const browser = await launchChrome();
  const errors: string[] = [];
  browser.cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  browser.cdp.on("Runtime.consoleAPICalled", (p) => p.type === "error" && errors.push(JSON.stringify(p.args).slice(0, 200)));
  await browser.cdp.send("Runtime.enable");
  console.log(`sb e2e phase 4 · ${base} · SWITCHBOARD_HOME=${appHome} · tmux -L ${SOCK}`);
  try {
    await signIn(browser.cdp, base, issueLoginTicket({ SWITCHBOARD_HOME: appHome }) ?? "");
    const s = await launchFromDashboard(browser.cdp, sandboxDir("p4-launch"), spoolDir, runDir);
    if (s) {
      await typeFromBrowser(browser.cdp, s, spoolDir, runDir);
      await refusals(base, token, s.sessionId);
      await resume(browser.cdp, s.sessionId, spoolDir, runDir);
    }
    record("no console errors in the dashboard", errors.length === 0, errors.slice(0, 2).join(" | ") || "none");
  } finally {
    browser.kill();
    server.stop();
    outer("kill-server");
    tmux("kill-server");
  }
  console.log(`screenshots: ${runDir}`);
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
