#!/usr/bin/env bun
/**
 * Session modal + page end-to-end, with no Claude, no tmux and no tokens: two synthetic sessions are written to a
 * temp spool as hook records, the Switchboard server runs in-process on a temp SWITCHBOARD_HOME, and headless Chrome
 * drives the dashboard:
 *   - a card opens a large modal on Activity (last message, timeline), with the board inert behind it;
 *   - tabs: arrows move focus without opening (manual activation), Enter opens; Terminal explains it isn't in tmux;
 *   - Esc closes the modal and focus returns to the card;
 *   - Open page lands on the session's page, on the same tab, with focus on its heading and the tab title updated;
 *   - from 1280px the modal and the page have four tabs (Artifacts among them) beside an Artifacts + Usage pane; the
 *     pane's Artifacts heading opens the Artifacts tab and hands it focus; switching tabs rewrites the address in place;
 *   - a reload keeps the page and tab; below 1280px the page shows the modal's five tabs;
 *   - the breadcrumb's Board link returns to the board with focus on the card;
 *   - an unknown session's page says there's no record of it;
 *   - a project's + starts a session in its folder at once, named sb-<8 hex> (a private tmux server and a stand-in
 *     claude that only sleeps: no tokens); a failed one opens New session with the folder and the reason; New session
 *     with the name left empty gets a random name too;
 *   - at 375px the modal is a full-screen sheet;
 *   - no console errors.
 *   bun run e2e:session-view
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { evaluate, launchChrome, waitForValue, type Cdp } from "./lib/cdp";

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

const ALPHA = "e2e-alpha-0001";
const BETA = "e2e-beta-0002";
const REPLY = "The login bug was a stale token check; it's fixed in auth.ts.";

/**
 * Hook records for two sessions: alpha asked, used a tool and finished (your turn); beta is working. Each runs in its
 * own live process (a SessionStart from a process that already has a session supersedes it, like /clear does).
 */
function writeSpool(spoolDir: string, root: string, pids: { alpha: number; beta: number }): void {
  const base = Date.now() - 60_000;
  const at = (s: number) => new Date(base + s * 1000).toISOString();
  const rec = (s: number, pid: number, payload: Record<string, unknown>) => JSON.stringify({ v: 1, ts: at(s), pid, payload });
  const common = (id: string, folder: string) => ({ session_id: id, cwd: join(root, folder), transcript_path: join(root, `${id}.jsonl`), permission_mode: "default" });
  const alpha = (s: number, payload: Record<string, unknown>) => rec(s, pids.alpha, { ...common(ALPHA, "alpha"), ...payload });
  const beta = (s: number, payload: Record<string, unknown>) => rec(s, pids.beta, { ...common(BETA, "beta"), ...payload });
  const lines = [
    alpha(0, { hook_event_name: "SessionStart", source: "startup", model: "claude-haiku-5-5" }),
    alpha(1, { hook_event_name: "UserPromptSubmit", prompt: "Fix the login bug", prompt_id: "p1" }),
    alpha(2, { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "auth.ts" }, tool_use_id: "t1", prompt_id: "p1" }),
    alpha(3, { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: REPLY, prompt_id: "p1" }),
    beta(4, { hook_event_name: "SessionStart", source: "startup", model: "claude-haiku-5-5" }),
    beta(5, { hook_event_name: "UserPromptSubmit", prompt: "Write the release notes" }),
  ];
  writeFileSync(join(spoolDir, `${new Date().toISOString().slice(0, 10)}.jsonl`), `${lines.join("\n")}\n`);
}

/** A real key press: Enter carries its "\r" text, which is what activates a focused button. */
const press = async (cdp: Cdp, key: string, keyCode: number) => {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: keyCode, ...(key === "Enter" ? { text: "\r" } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: keyCode });
};
const viewport = (cdp: Cdp, width: number, height = 900) => cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
/** The tabs shown, the selected one starred: "activity*,terminal,…". */
const tabsShown = (cdp: Cdp) => evaluate<string>(cdp, `[...document.querySelectorAll('[role="tab"]')].map((t) => t.dataset.tab + (t.getAttribute('aria-selected') === 'true' ? '*' : '')).join(',')`);
const click = (cdp: Cdp, selector: string) => evaluate(cdp, `(document.querySelector(${JSON.stringify(selector)})?.click(), true)`);

async function main(): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "sb-e2e-view-"));
  const recentDir = mkdtempSync(join(homedir(), ".sb-e2e-recent-"));
  const claudeConfig = join(root, "claude-config");
  const transcriptDir = join(claudeConfig, "projects", "recent-fixture");
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(transcriptDir, "session.jsonl"), `${JSON.stringify({ cwd: recentDir })}\n`);
  const appHome = join(root, "home");
  mkdirSync(join(appHome, "spool"), { recursive: true });
  for (const folder of ["alpha", "beta"]) mkdirSync(join(root, folder));
  // Stand-ins for the two Claude processes, alive for the run so the liveness sweep keeps both sessions live.
  const processes = [Bun.spawn(["sleep", "600"]), Bun.spawn(["sleep", "600"])];
  writeSpool(join(appHome, "spool"), root, { alpha: processes[0]?.pid ?? 0, beta: processes[1]?.pid ?? 0 });
  // Launches go to a private tmux server and start a stand-in for claude that only sleeps.
  const sock = `sbview${process.pid}`;
  const tmux = (...args: string[]) => Bun.spawnSync(["tmux", "-L", sock, ...args], { stdout: "pipe", stderr: "pipe" });
  const standIn = join(root, "claude-stand-in");
  writeFileSync(standIn, "#!/bin/sh\nexec sleep 600\n");
  chmodSync(standIn, 0o755);
  const server = await runServer({
    ...process.env,
    SWITCHBOARD_HOME: appHome,
    SWITCHBOARD_PORT: "0",
    SWITCHBOARD_NOTIFY: "off",
    SWITCHBOARD_TMUX_SOCKET: sock,
    SWITCHBOARD_CLAUDE_BIN: standIn,
    CLAUDE_CONFIG_DIR: claudeConfig,
  });
  const base = `http://127.0.0.1:${server.port}`;
  console.log(`sb e2e session view · ${base} · SWITCHBOARD_HOME=${appHome}`);
  const browser = await launchChrome(9341).catch((error: unknown) => {
    server.stop();
    for (const p of processes) p.kill();
    tmux("kill-server");
    rmSync(root, { recursive: true, force: true });
    rmSync(recentDir, { recursive: true, force: true });
    throw error;
  });
  const { cdp } = browser;
  const errors: string[] = [];
  cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  cdp.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") errors.push(JSON.stringify(p.args).slice(0, 200));
  });
  try {
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await viewport(cdp, 1440);
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    const cards = await waitForValue<number>(cdp, `document.querySelectorAll('[data-session-id="${ALPHA}"], [data-session-id="${BETA}"]').length === 2 && 2`, 15_000);
    record("both synthetic sessions are on the board", cards?.value === 2, `${cards?.value ?? 0} card(s)`);

    // The modal.
    await click(cdp, `[data-session-id="${ALPHA}"]`);
    const modal = await waitForValue<string>(
      cdp,
      `(() => { const d = document.querySelector('[role="dialog"][data-panel]'); return d && [d.dataset.modalSize, document.getElementById('panel-title')?.textContent, document.querySelector('main').inert].join('|'); })()`,
      3000,
    );
    record("a card opens a large modal named by the session, with the board inert behind it", modal?.value === "lg|Fix the login bug|true", modal?.value ?? "no modal");
    // The timeline arrives with the first events fetch, a moment after the modal opens.
    const activity = (
      await waitForValue<string>(
        cdp,
        `(() => { const p = document.querySelector('[data-tab-panel="activity"]'); const r = [!p.hidden, p.textContent.includes(${JSON.stringify(REPLY)}), !!p.querySelector('[data-turn="p1"] [data-step="files"]')].join('|'); return r === 'true|true|true' && r; })()`,
        5000,
      )
    )?.value ?? (await evaluate<string>(cdp, `(() => { const p = document.querySelector('[data-tab-panel="activity"]'); return [!p.hidden, p.textContent.includes(${JSON.stringify(REPLY)}), !!p.querySelector('[data-turns]')].join('|'); })()`));
    const opening = await tabsShown(cdp);
    record("it opens on Activity: each turn as a slab, with its steps and Claude's reply", opening.startsWith("activity*") && activity === "true|true|true", `${opening} · ${activity}`);

    // Tabs from the keyboard: manual activation.
    await evaluate(cdp, `(document.querySelector('[role="tab"][aria-selected="true"]').focus(), true)`);
    await press(cdp, "ArrowRight", 39);
    const moved = await evaluate<string>(cdp, `document.activeElement.dataset.tab + '|' + document.activeElement.getAttribute('aria-selected')`);
    await press(cdp, "Enter", 13);
    const opened = await waitForValue<string>(cdp, `document.querySelector('[role="tab"][data-tab="terminal"]')?.getAttribute('aria-selected') === 'true' && document.querySelector('[data-terminal-section]')?.dataset.terminalSection`, 2000);
    record("→ moves focus to Terminal without opening it; Enter opens it, and it explains it isn't in tmux", moved === "terminal|false" && opened?.value === "not-tmux", `focus ${moved}, opened ${opened?.value ?? "no"}`);

    await press(cdp, "Escape", 27);
    const closed = await waitForValue<boolean>(cdp, `!document.querySelector('[role="dialog"][data-panel]') && document.activeElement?.dataset?.sessionId === '${ALPHA}' && !document.querySelector('main').inert`, 3000);
    record("Esc closes the modal; focus returns to the card and the board is live again", !!closed, closed ? "closed, card focused" : "still open or focus lost");

    // At 1440px the modal has room for the right pane: two tabs, and what the session made first.
    await click(cdp, `[data-session-id="${ALPHA}"]`);
    await waitForValue<boolean>(cdp, `!!document.querySelector('[role="dialog"] aside[aria-label="Session summary"]')`, 3000);
    const modalTabs = await tabsShown(cdp);
    const modalPane = await evaluate<string>(cdp, `[...document.querySelectorAll('[role="dialog"] aside [data-pane]')].map((e) => e.dataset.pane).join(',')`);
    record("at 1440px the modal shows Activity · Terminal · Artifacts · Details and a right pane: Artifacts first, then Usage", modalTabs === "activity*,terminal,artifacts,details" && /^artifacts,(progress,)?usage$/.test(modalPane), `${modalTabs} · pane ${modalPane}`);

    // The pane's Artifacts heading opens the Artifacts tab: focus moves to the tab and the pane stops repeating the list.
    await click(cdp, '[role="dialog"] aside [data-open-artifacts-tab]');
    const artifactsTab = await waitForValue<string>(
      cdp,
      `(() => { const d = document.querySelector('[role="dialog"]'), t = d?.querySelector('[role="tab"][data-tab="artifacts"]'), p = d?.querySelector('[data-tab-panel="artifacts"]'), card = d?.querySelector('aside [data-pane="artifacts"]'); return t?.getAttribute('aria-selected') === 'true' && p && !p.hidden && p.querySelector('[data-session-artifacts]') && card?.hidden && document.activeElement === t && 'tab open and focused, pane card hidden'; })()`,
      2000,
    );
    record("the pane's Artifacts heading opens the Artifacts tab, hands it focus, and the pane stops repeating the list", !!artifactsTab, artifactsTab?.value ?? `${await tabsShown(cdp)} · focus ${await evaluate<string>(cdp, `document.activeElement?.outerHTML?.slice(0, 80) ?? ''`)}`);

    // The Terminal tab is only the terminal: the pane steps aside and the terminal takes the full width.
    await click(cdp, '[role="tab"][data-tab="terminal"]');
    const modalTerminal = await waitForValue<string>(
      cdp,
      `(() => { const d = document.querySelector('[role="dialog"]'), a = d?.querySelector('aside'), t = d?.querySelector('[data-tab-panel="terminal"]'); if (!a?.hidden || !t || t.hidden) return ''; const [tw, dw] = [t.getBoundingClientRect().width, d.getBoundingClientRect().width]; return tw >= dw - 2 && Math.round(tw) + '/' + Math.round(dw); })()`,
      2000,
    );
    record("on the Terminal tab the modal is only the terminal: no pane, the full width", !!modalTerminal, modalTerminal?.value ?? "pane still shown");

    // Open page, from the Terminal tab.
    await click(cdp, "[data-open-page]");
    const page = await waitForValue<string>(
      cdp,
      `(() => { const h = document.querySelector('[data-page-heading]'); return h && !document.querySelector('[role="dialog"]') && [location.hash, h.tagName, h.textContent, document.activeElement === h].join('|'); })()`,
      3000,
    );
    record("Open page: the session's page on the same tab, with focus on its h1", page?.value === `#/sessions/${ALPHA}/terminal|H1|Fix the login bug|true`, page?.value ?? "no page");
    const title = await waitForValue<string>(cdp, `document.title === '(1) alpha — SwitchBoard' && document.title`, 2000);
    record(
      "the tab title names the session, after the needs-you count",
      !!title,
      title?.value ?? (await evaluate<string>(cdp, `document.title + ' · header: ' + (document.querySelector('header p')?.textContent ?? '')`)),
    );
    const wideTabs = await tabsShown(cdp);
    const pageTerminalOnly = await evaluate<boolean>(cdp, `!!document.querySelector('aside[aria-label="Session summary"]')?.hidden`);
    record("at 1440px the page matches the modal: Activity · Terminal · Artifacts · Details, and on Terminal no pane", wideTabs === "activity,terminal*,artifacts,details" && pageTerminalOnly, `${wideTabs} · pane hidden ${pageTerminalOnly}`);

    const historyBefore = await evaluate<number>(cdp, `history.length`);
    await click(cdp, '[role="tab"][data-tab="activity"]');
    const rewritten = await waitForValue<string>(cdp, `location.hash === '#/sessions/${ALPHA}' && location.hash + '|' + history.length`, 2000);
    record("switching tabs on the page rewrites the address without adding history", rewritten?.value === `#/sessions/${ALPHA}|${historyBefore}`, rewritten?.value ?? "address unchanged");
    const pagePane = await evaluate<string>(cdp, `(() => { const a = document.querySelector('aside[aria-label="Session summary"]'); return a && !a.hidden ? [...a.querySelectorAll('[data-pane]')].map((e) => e.dataset.pane).join(',') : 'hidden'; })()`);
    record("back on Activity the right pane returns, Artifacts first", /^artifacts,(progress,)?usage$/.test(pagePane), `pane ${pagePane}`);

    await click(cdp, '[role="tab"][data-tab="terminal"]');
    await waitForValue<boolean>(cdp, `location.hash.endsWith('/terminal')`, 2000);
    await cdp.send("Page.reload", {});
    const reloaded = await waitForValue<string>(cdp, `document.querySelector('[data-page-heading]') && document.querySelector('[role="tab"][aria-selected="true"]')?.dataset.tab`, 10_000);
    record("a reload keeps the page and its tab", reloaded?.value === "terminal", reloaded?.value ?? "not on the page");

    await viewport(cdp, 1100);
    await Bun.sleep(300);
    const narrow = await tabsShown(cdp);
    const narrowPane = await evaluate<boolean>(cdp, `!!document.querySelector('aside[aria-label="Session summary"]')`);
    record("below 1280px the page shows the modal's five tabs, keeping the open one, and no pane", narrow === "activity,terminal*,usage,artifacts,details" && !narrowPane, `${narrow} · pane ${narrowPane}`);

    await click(cdp, 'nav[aria-label="Breadcrumb"] a[data-close]');
    const back = await waitForValue<boolean>(cdp, `location.hash === '#/' && document.activeElement?.dataset?.sessionId === '${ALPHA}'`, 3000);
    record(
      "the breadcrumb's Board link returns to the board, with focus on that session's card",
      !!back,
      back ? "board, card focused" : await evaluate<string>(cdp, `location.hash + ' · ' + (document.activeElement?.outerHTML?.slice(0, 80) ?? '')`),
    );

    await evaluate(cdp, `(location.hash = '#/sessions/no-such-session', true)`);
    const missing = await waitForValue<boolean>(cdp, `!!document.querySelector('[data-session-missing]')`, 5000);
    record("an unknown session's page says there's no record of it", !!missing, missing ? "shown" : "not shown");

    // A project's +: a session in its folder, at once, with a random name.
    await evaluate(cdp, `(location.hash = '#/', true)`);
    await viewport(cdp, 1440);
    const alphaDir = join(root, "alpha");
    const betaDir = join(root, "beta");
    await waitForValue<boolean>(cdp, `!!document.querySelector(${JSON.stringify(`[data-new-session-in="${alphaDir}"]`)})`, 3000);
    await click(cdp, `[data-new-session-in="${alphaDir}"]`);
    const launched = await waitForValue<string>(
      cdp,
      `document.querySelector('[data-launch-panel]') && document.querySelector('[data-terminal-status]')?.dataset.terminalStatus === 'connected' && document.getElementById('launch-panel-title')?.textContent`,
      10_000,
    );
    const name = launched?.value ?? "";
    const panes = /^sb-[0-9a-f]{8}$/.test(name) ? tmux("list-panes", "-t", `=${name}`, "-F", "#{pane_current_path}") : undefined;
    const where = panes?.stdout.toString().trim().split("\n")[0] ?? "";
    const inFolder = !!where && realpathSync(where) === realpathSync(alphaDir);
    record(
      "a project's + starts a session in its folder at once, named sb-<8 hex>, with its terminal connected",
      inFolder,
      `${name || "no launch"} in ${where || `? (${panes?.stderr.toString().trim() ?? "not named sb-<8 hex>"})`}`,
    );
    await click(cdp, "[data-panel] [data-close]");
    const refocused = await waitForValue<boolean>(cdp, `!document.querySelector('[data-launch-panel]') && document.activeElement?.dataset?.newSessionIn === ${JSON.stringify(alphaDir)}`, 3000);
    record("closing it returns focus to that project's +", !!refocused, refocused ? "focused" : (await evaluate<string>(cdp, `document.activeElement?.outerHTML?.slice(0, 80) ?? ''`)) || "lost");

    // A + whose launch fails: New session takes over, with the folder and the reason.
    rmSync(betaDir, { recursive: true, force: true });
    await click(cdp, `[data-new-session-in="${betaDir}"]`);
    const fallback = await waitForValue<string>(
      cdp,
      `document.querySelector('[data-new-session-dialog]') && [document.getElementById('new-dir')?.value, document.querySelector('[data-new-session-error]')?.textContent ?? ''].join('|')`,
      5000,
    );
    const [filled, reason] = (fallback?.value ?? "|").split("|");
    record("a + whose launch fails opens New session with that folder filled in and the reason", filled === betaDir && !!reason, fallback?.value ?? "no dialog");
    await press(cdp, "Escape", 27);
    await waitForValue<boolean>(cdp, `!document.querySelector('[data-new-session-dialog]')`, 2000);

    // New session from the header: search the seeded recent folder and launch it with Enter.
    await click(cdp, "[data-new-session]");
    const list = await waitForValue<boolean>(cdp, `document.getElementById('new-dir')?.getAttribute('aria-expanded') === 'true' && !!document.querySelector('[role="listbox"] [role="option"]')`, 5000);
    record("New session opens the recent folder list", !!list, list ? "list visible" : "no list");
    const focused = await waitForValue<boolean>(cdp, `document.activeElement?.id === 'new-dir'`, 5000);
    record("New session puts focus on Folder", !!focused, focused ? "Folder focused" : "Folder not focused");
    const recentName = recentDir.split("/").at(-1) ?? "";
    await cdp.send("Input.insertText", { text: recentName });
    const highlighted = await waitForValue<boolean>(cdp, `(() => { const input = document.getElementById('new-dir'); const option = document.getElementById(input?.getAttribute('aria-activedescendant') ?? ''); return !!option?.textContent?.includes(${JSON.stringify(recentName)}); })()`, 3000);
    record("typing a recent folder name highlights its match", !!highlighted, highlighted ? recentName : "no highlighted match");
    await press(cdp, "Enter", 13);
    const picked = await waitForValue<boolean>(cdp, `document.getElementById('new-dir')?.value === ${JSON.stringify(`~/${relative(homedir(), recentDir)}`)} && !document.querySelector('[data-launch-panel]')`, 3000);
    record("Enter picks the recent folder without starting a session", !!picked, picked ? "folder filled" : "folder not picked");
    await press(cdp, "Enter", 13);
    const fromDialog = await waitForValue<string>(cdp, `document.querySelector('[data-launch-panel]') && document.getElementById('launch-panel-title')?.textContent`, 10_000);
    const second = fromDialog?.value ?? "";
    const recentPanes = /^sb-[0-9a-f]{8}$/.test(second) ? tmux("list-panes", "-t", `=${second}`, "-F", "#{pane_current_path}") : undefined;
    const recentWhere = recentPanes?.stdout.toString().trim().split("\n")[0] ?? "";
    record("Enter again starts a randomly named session in the selected folder", /^sb-[0-9a-f]{8}$/.test(second) && second !== name && !!recentWhere && realpathSync(recentWhere) === realpathSync(recentDir), `${second || "no launch"} in ${recentWhere || "no folder"}`);
    await click(cdp, "[data-panel] [data-close]");
    await waitForValue<boolean>(cdp, `!document.querySelector('[data-launch-panel]')`, 2000);

    await evaluate(cdp, `(location.hash = '#/', true)`);
    await viewport(cdp, 375, 740);
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-session-id="${BETA}"]')`, 3000);
    await click(cdp, `[data-session-id="${BETA}"]`);
    const sheet = await waitForValue<string>(
      cdp,
      // offsetWidth/Height: the layout size, not the 0.98 → 1 grow-in transform the bounding box would catch mid-animation.
      `(() => { const d = document.querySelector('[role="dialog"][data-panel]'); return d ? [d.offsetWidth, d.offsetHeight, document.documentElement.scrollWidth].join('x') : ''; })()`,
      3000,
    );
    record("at 375px the modal is a full-screen sheet, with no sideways scroll", sheet?.value === "375x740x375", sheet?.value ?? "no modal");

    record("no console errors in the dashboard", errors.length === 0, errors.length ? errors.join(" | ") : "none");
  } finally {
    browser.kill();
    server.stop();
    for (const p of processes) p.kill();
    tmux("kill-server");
    // tmux can leave the private server's socket file behind; it is only ever this run's.
    rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid?.() ?? ""}`, sock), { force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(recentDir, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
