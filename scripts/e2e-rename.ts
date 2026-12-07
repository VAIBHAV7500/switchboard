#!/usr/bin/env bun
/**
 * Rename a real Claude Code session from the dashboard, without spending tokens.
 * Uses a private tmux server and removes only this run's transcript afterwards.
 *   bun run e2e:rename
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildLine } from "../plugin-marketplace/sb/scripts/sb-hook";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { evaluate, launchChrome, screenshot, waitForValue, type Browser, type Cdp } from "./lib/cdp";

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
const SESSION = randomUUID();
const NAME = `Rename e2e ${SESSION.slice(0, 8)} @ test`;
const DRAFT = "half typed draft";
const MODAL = `document.querySelector('[role="dialog"][data-panel]')`;
const PENCIL = `${MODAL}.querySelector('[data-rename-session]')`;
const INPUT = `${MODAL}.querySelector('[data-rename-input]')`;
const projectDir = (cwd: string) => join(homedir(), ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
const typeText = (cdp: Cdp, text: string) => cdp.send("Input.insertText", { text });
const press = async (cdp: Cdp, key: "Enter" | "Escape") => {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: key === "Enter" ? 13 : 27, ...(key === "Enter" ? { text: "\r" } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: key === "Enter" ? 13 : 27 });
};
/** Use the native setter so React sees the input change. */
const setInput = (cdp: Cdp, value: string) => evaluate(cdp, `(() => { const i = ${INPUT}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.focus(); return true; })()`);

async function main(): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "sb-e2e-rename-"));
  const appHome = join(root, "home");
  mkdirSync(join(appHome, "spool"), { recursive: true });
  const cwd = process.cwd();
  const transcript = join(projectDir(cwd), `${SESSION}.jsonl`);
  const sock = `sbrename${process.pid}`;
  // Claude must emit dim styling so its ghost suggestion is distinguishable from a draft.
  const { NO_COLOR: _noColor, ...tmuxEnv } = process.env;
  const tmux = (...args: string[]) => Bun.spawnSync(["tmux", "-L", sock, ...args], { env: tmuxEnv, stdout: "pipe", stderr: "pipe" });
  const screen = () => tmux("capture-pane", "-p", "-J", "-S", "-300", "-t", "c").stdout.toString();
  const titles = () => {
    if (!existsSync(transcript)) return [];
    return readFileSync(transcript, "utf8").split("\n").flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row.type === "custom-title" ? [row.customTitle] : [];
      } catch {
        return [];
      }
    });
  };
  const until = async (test: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(300)) if (test()) return true;
    return false;
  };
  tmux("new-session", "-d", "-s", "c", "-x", "200", "-y", "50", "-c", cwd, `claude --model haiku --session-id ${SESSION} --settings '{"disableAllHooks":true}'`);
  let browser: Browser | undefined;
  let server: Awaited<ReturnType<typeof runServer>> | undefined;
  const errors: string[] = [];
  let expectDraftConflict = false;
  try {
    const up = await until(() => screen().includes("shortcuts"), 30_000);
    record("Claude Code starts in a private tmux server", up, up ? "prompt ready" : screen().slice(-300));
    if (!up) return 1;
    const [pane = "", pid = "", socket = ""] = tmux("display", "-p", "-t", "c", "#{pane_id}\t#{pane_pid}\t#{socket_path}").stdout.toString().trim().split("\t");
    const ts = new Date().toISOString();
    const payload = { hook_event_name: "SessionStart", source: "startup", session_id: SESSION, cwd, transcript_path: transcript, permission_mode: "default" };
    writeFileSync(join(appHome, "spool", `${ts.slice(0, 10)}.jsonl`), buildLine(payload, { ts, pid: Number(pid), env: { TMUX: `${socket},1,0`, TMUX_PANE: pane } }));
    server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
    const base = `http://127.0.0.1:${server.port}`;
    console.log(`sb e2e rename · ${base} · SWITCHBOARD_HOME=${appHome} · claude in tmux -L ${sock}`);
    browser = await launchChrome(9400 + (process.pid % 100));
    const { cdp } = browser;
    cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
    cdp.on("Runtime.consoleAPICalled", (p) => void (p.type === "error" && errors.push(JSON.stringify(p.args).slice(0, 200))));
    cdp.on("Log.entryAdded", (p) => {
      const entry = p.entry as { source?: string; level?: string; text?: string; url?: string };
      // The initial update probe precedes login; the draft test deliberately receives a 409.
      const expected = entry.source === "network" && ((entry.url === `${base}/api/update` && entry.text?.includes("status of 401")) || (expectDraftConflict && entry.url === `${base}/api/sessions/${SESSION}/rename` && entry.text?.includes("status of 409")));
      if (entry.level === "error" && !expected) errors.push(String(entry.text).slice(0, 200));
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    const card = await waitForValue<boolean>(cdp, `!!document.querySelector('[data-session-id="${SESSION}"]')`, 15_000);
    await evaluate(cdp, `document.querySelector('[data-session-id="${SESSION}"]')?.click(), true`);
    const pencil = await waitForValue<string>(cdp, `${MODAL}?.querySelector('[data-rename-session]')?.getAttribute('aria-label')`, 5000);
    record("the modal header has a named rename pencil", !!card && !!pencil?.value?.startsWith("Rename session: "), pencil?.value ?? "not found");
    if (!pencil) return 1;
    await evaluate(cdp, `${PENCIL}.click(), true`);
    const selected = await waitForValue<boolean>(cdp, `(() => { const i = ${INPUT}; return !!i && document.activeElement === i && i.selectionStart === 0 && i.selectionEnd === i.value.length; })()`, 3000);
    record("opening the editor focuses and selects the input", !!selected, String(!!selected));
    await press(cdp, "Escape");
    const escaped = await waitForValue<boolean>(cdp, `!!${MODAL} && !${MODAL}.querySelector('[data-rename-input]') && document.activeElement === ${PENCIL}`, 3000);
    record("Esc closes the editor, keeps the modal open and focuses the pencil", !!escaped, String(!!escaped));
    await evaluate(cdp, `${PENCIL}.click(), true`);
    await waitForValue(cdp, `!!${INPUT}`, 3000);
    await screenshot(cdp, "/tmp/sb-e2e-rename-editing.png");
    const beforeEmpty = screen();
    const beforeTitles = titles().length;
    await setInput(cdp, "   ");
    await press(cdp, "Enter");
    const empty = await waitForValue<boolean>(cdp, `${MODAL}.textContent.includes('Enter a name for the session.')`, 3000);
    record("an empty name shows an error and types nothing into the pane", !!empty && screen() === beforeEmpty && titles().length === beforeTitles, `error ${!!empty}`);
    await setInput(cdp, NAME);
    await press(cdp, "Enter");
    const saved = await until(() => titles().includes(NAME), 8000);
    const shown = await waitForValue<boolean>(cdp, `(() => { const m = ${MODAL}; const card = document.querySelector('[data-session-id="${SESSION}"] [data-story-title]'); return !!m && m.querySelector('#panel-title')?.textContent === ${JSON.stringify(NAME)} && card?.textContent === ${JSON.stringify(NAME)} && document.activeElement === m.querySelector('[data-rename-session]'); })()`, 8000);
    record("the transcript, modal and board show the new name, with focus on the pencil", saved && !!shown, `transcript ${saved}, dashboard ${!!shown}`);
    await screenshot(cdp, "/tmp/sb-e2e-rename-modal.png");
    tmux("send-keys", "-t", "c", "-l", DRAFT);
    const draftVisible = await until(() => screen().includes(DRAFT), 3000);
    const beforeDraftTitles = titles().length;
    await evaluate(cdp, `${PENCIL}.click(), true`);
    await waitForValue(cdp, `!!${INPUT}`, 3000);
    await setInput(cdp, `${NAME} rejected`);
    expectDraftConflict = true;
    await press(cdp, "Enter");
    const blocked = await waitForValue<boolean>(cdp, `!!${INPUT} && ${MODAL}.textContent.includes('unsent text')`, 5000);
    expectDraftConflict = false;
    record("an unsent pane draft blocks rename and stays intact", draftVisible && !!blocked && screen().includes(DRAFT) && titles().length === beforeDraftTitles, `draft ${draftVisible}, error ${!!blocked}`);
    tmux("send-keys", "-t", "c", "C-u");
    await press(cdp, "Escape");
    await evaluate(cdp, `location.hash = '#/sessions/${SESSION}', true`);
    const page = await waitForValue<boolean>(cdp, `(() => { const h = document.querySelector('h1#session-page-title'); const p = document.querySelector('[data-rename-session]'); return !!h && !!p && h.parentElement === p.parentElement && h.textContent === ${JSON.stringify(NAME)}; })()`, 5000);
    record("the session page has the pencil beside its h1", !!page, String(!!page));
    await screenshot(cdp, "/tmp/sb-e2e-rename-page.png");
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await evaluate(cdp, `document.querySelector('[data-theme-toggle][aria-pressed="true"]')?.click(), true`);
    await screenshot(cdp, "/tmp/sb-e2e-rename-page-light.png");
    record("no console errors", errors.length === 0, errors.join(" | ") || "none");
  } finally {
    browser?.kill();
    server?.stop();
    tmux("kill-server");
    rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid?.() ?? ""}`, sock), { force: true });
    rmSync(root, { recursive: true, force: true });
    if (existsSync(transcript)) rmSync(transcript);
    rmSync(join(projectDir(cwd), SESSION), { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
