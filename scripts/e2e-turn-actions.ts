#!/usr/bin/env bun
/**
 * Copy and Retry on a turn's output, end-to-end with no Claude and no tokens: a private tmux server runs `cat` as the
 * session's pane, one synthetic session is written to a temp spool as hook records (its pane and pid taken from
 * tmux), the server runs in-process on a temp SWITCHBOARD_HOME, and headless Chrome opens the session's page:
 *   - the reply's heading row has Copy and Retry, at the right end of "Claude replied";
 *   - Copy writes the reply exactly; its icon turns into a check;
 *   - Retry types the prompt (reminders left out) into the session's pane, and says it sent;
 *   - no CSP violations and no console errors (beyond the sign-in 401 that e2e:copy-code also sees on main).
 * Screenshots go to /tmp/sb-e2e-turn-actions-*.png.
 *   bun run e2e:turn-actions
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLine } from "../plugin-marketplace/sb/scripts/sb-hook";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { evaluate, launchChrome, screenshot, waitForValue, type Cdp } from "./lib/cdp";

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

const ID = "e2e-turn-actions-0001";
const PROMPT = "List the release steps";
const REPLY = "1. Tag\n2. Build\n3. **Ship**";
/** The sign-in 401 seen on main too (e2e:copy-code); not from this feature. */
const KNOWN = /status of 401/;

/** Runs `expression` as a user action (a click that counts as a gesture, as the clipboard requires). */
const act = (cdp: Cdp, expression: string) => cdp.send("Runtime.evaluate", { expression, userGesture: true, awaitPromise: true, returnByValue: true });
const TURN = `document.querySelector('[data-turn="p1"]')`;

async function main(): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "sb-e2e-turn-actions-"));
  const appHome = join(root, "home");
  const cwd = join(root, "proj");
  mkdirSync(join(appHome, "spool"), { recursive: true });
  mkdirSync(cwd);
  const sock = `sbturn${process.pid}`;
  const tmux = (...args: string[]) => Bun.spawnSync(["tmux", "-L", sock, ...args], { stdout: "pipe", stderr: "pipe" });
  const screen = () => tmux("capture-pane", "-p", "-J", "-t", "c").stdout.toString();
  tmux("new-session", "-d", "-s", "c", "-x", "160", "-y", "40", "-c", cwd, "cat");
  const [pane = "", pid = "", socket = ""] = tmux("display", "-p", "-t", "c", "#{pane_id}\t#{pane_pid}\t#{socket_path}").stdout.toString().trim().split("\t");
  const start = Date.now() - 60_000;
  const line = (s: number, payload: Record<string, unknown>) =>
    buildLine(
      { session_id: ID, cwd, transcript_path: join(root, `${ID}.jsonl`), permission_mode: "default", ...payload },
      { ts: new Date(start + s * 1000).toISOString(), pid: Number(pid), env: { TMUX: `${socket},1,0`, TMUX_PANE: pane } },
    ).trimEnd();
  const lines = [
    line(0, { hook_event_name: "SessionStart", source: "startup", model: "claude-haiku-5-5" }),
    line(1, { hook_event_name: "UserPromptSubmit", prompt: `<system-reminder>internal note</system-reminder>${PROMPT}`, prompt_id: "p1" }),
    line(2, { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: REPLY, prompt_id: "p1" }),
  ];
  writeFileSync(join(appHome, "spool", `${new Date().toISOString().slice(0, 10)}.jsonl`), `${lines.join("\n")}\n`);
  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  const base = `http://127.0.0.1:${server.port}`;
  console.log(`sb e2e turn actions · ${base} · tmux -L ${sock}`);
  // A fresh debugging port each run: an old Chrome on a reused port would be driven instead.
  const browser = await launchChrome(9300 + (process.pid % 300));
  const { cdp } = browser;
  const errors: string[] = [];
  cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  cdp.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") errors.push(JSON.stringify(p.args).slice(0, 200));
  });
  cdp.on("Log.entryAdded", (p) => {
    const entry = p.entry as { level?: string; text?: string };
    if (entry.level === "error") errors.push(String(entry.text).slice(0, 200));
  });
  try {
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    const card = await waitForValue<boolean>(cdp, `!!document.querySelector('[data-session-id="${ID}"]')`, 15_000);
    record("the synthetic session is on the board", !!card, card ? "card shown" : "no card");
    await cdp.send("Browser.grantPermissions", { origin: base, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    await evaluate(
      cdp,
      `(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => __csp.push(e.violatedDirective));
        const real = navigator.clipboard.writeText.bind(navigator.clipboard); window.__copied = [];
        navigator.clipboard.writeText = (t) => { __copied.push(t); return real(t); }; return true; })()`,
    );
    await evaluate(cdp, `(location.hash = '#/sessions/${ID}', true)`);

    const shown = await waitForValue<boolean>(cdp, `!!${TURN}?.querySelector('[data-retry-turn]')`, 15_000);
    const row = shown
      ? await evaluate<string>(cdp, `[...${TURN}.querySelector('[data-turn-reply-actions]').children].map((e) => e.tagName === 'H4' ? e.textContent : e.getAttribute('aria-label') ?? '').filter(Boolean).join(' | ')`)
      : await evaluate<string>(cdp, `${TURN}?.outerHTML.slice(0, 300) ?? 'no turn'`);
    record("the heading row: the label, then Copy and Retry", row === "Claude replied | Copy the reply | Send this prompt again", row);
    if (!shown) return 1;
    const right = await evaluate<boolean>(
      cdp,
      `(() => { const r = ${TURN}.querySelector('[data-turn-reply-actions]'); const h = r.querySelector('h4').getBoundingClientRect(); const b = r.querySelector('[data-retry-turn]').getBoundingClientRect(); return Math.abs(b.right - r.getBoundingClientRect().right) < 2 && b.left > h.right + 100; })()`,
    );
    record("the buttons sit at the row's right end", right, String(right));
    await evaluate(cdp, `(${TURN}.querySelector('[data-turn-reply-actions]').scrollIntoView({ block: 'center' }), true)`);
    await screenshot(cdp, "/tmp/sb-e2e-turn-actions-row.png");

    await act(cdp, `${TURN}.querySelector('[data-copy-button="reply"]').click()`);
    const check = await waitForValue<boolean>(cdp, `${TURN}.querySelector('[data-copy-button="reply"] .lucide-check').classList.contains('opacity-100')`, 2000);
    const wrote = await evaluate<string>(cdp, `window.__copied.at(-1) ?? ''`);
    record("Copy writes the reply exactly and shows the check", wrote === REPLY && !!check, JSON.stringify(wrote));

    await act(cdp, `${TURN}.querySelector('[data-retry-turn]').click()`);
    const said = `${TURN}.querySelector('[data-retry-turn]').previousElementSibling.textContent`;
    const status = await waitForValue<string>(cdp, `(() => { const t = ${said}; return t && t !== 'Sending the prompt again…' ? t : false; })()`, 8000);
    record("Retry says it sent", status?.value === "Sent the prompt again.", String(status?.value ?? (await evaluate<string>(cdp, said))));
    let typed = "";
    for (let i = 0; i < 30 && !typed.includes(PROMPT); i++) {
      await Bun.sleep(100);
      typed = screen();
    }
    record("Retry typed the prompt, without the reminder, into the session's pane", typed.includes(PROMPT) && !typed.includes("internal note"), JSON.stringify(typed.trim().slice(0, 120)));
    await screenshot(cdp, "/tmp/sb-e2e-turn-actions-sent.png");

    const csp = await evaluate<string[]>(cdp, `window.__csp`);
    record("no CSP violations", csp.length === 0, csp.join(", ") || "none");
    const real = errors.filter((e) => !KNOWN.test(e));
    record("no console errors (beyond the known sign-in 401)", real.length === 0, real.join(" | ") || "none");
  } finally {
    browser.kill();
    server.stop();
    tmux("kill-server");
    rmSync(root, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
