#!/usr/bin/env bun
/**
 * The message box end-to-end, with a real Claude Code: files and the / menu, from the dashboard to Claude and back.
 * A real `claude` (Haiku, hooks off) runs in a private tmux server; one hook record (the hook's own buildLine) puts it
 * on a temp Switchboard's board with its pane; headless Chrome drives the session modal:
 *   - / lists the session's skills and commands (more than the built-ins); typing narrows them; the box points at the
 *     active option; ↓ moves it; Tab completes the name; Esc closes the menu and leaves the modal open;
 *   - an image pasted, a text file dropped and one picked in the file chooser are saved under uploads/ (0600) and
 *     shown as chips, the image with a thumbnail; a removed one is gone;
 *   - Enter sends: Claude's prompt shows [Image #1], it reads both files, and its reply names the colour and both code words;
 *   - Enter on a full command name sends it, and Claude runs it (/context);
 *   - no console errors.
 * Spends a few Haiku tokens. The transcript Claude writes is removed afterwards.
 *   bun run e2e:composer
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const KEYS = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40 } as const;
const press = async (cdp: Cdp, key: keyof typeof KEYS) => {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: KEYS[key], ...(key === "Enter" ? { text: "\r" } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: KEYS[key] });
};
const typeText = (cdp: Cdp, text: string) => cdp.send("Input.insertText", { text });
const COMPOSER = `document.querySelector('[role="dialog"] [data-prompt-composer]')`;
const BOX = `${COMPOSER}.querySelector('textarea')`;
const OPTIONS = `[...document.querySelectorAll('[data-slash-menu] [role="option"]')]`;
/** React keeps the box's value; set it through the native setter so React sees the change. */
const clearBox = (cdp: Cdp) =>
  evaluate(cdp, `(() => { const t = ${BOX}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ''); t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); return true; })()`);
/** A pasted file, as the browser delivers one from the clipboard. */
const pasteFile = (cdp: Cdp, make: string, name: string, type: string) =>
  evaluate(cdp, `(async () => { const dt = new DataTransfer(); dt.items.add(new File([await (${make})], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} })); ${BOX}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true; })()`);
const BLUE_PNG = `new Promise((r) => { const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'); g.fillStyle = '#0000ff'; g.fillRect(0, 0, 64, 64); c.toBlob(r, 'image/png'); })`;
/** Claude Code's projects folder for a cwd: every character but a letter or digit becomes "-". */
const projectDir = (cwd: string) => join(homedir(), ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));

async function attachments(cdp: Cdp, root: string, appHome: string): Promise<void> {
  await clearBox(cdp);
  await pasteFile(cdp, BLUE_PNG, "image.png", "image/png");
  await evaluate(
    cdp,
    `(() => { const dt = new DataTransfer(); dt.items.add(new File(['The first code word is kumquat.\\n'], 'notes.txt', { type: 'text/plain' })); const f = ${COMPOSER}; f.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true })); f.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); return true; })()`,
  );
  const picked = join(root, "plan.md");
  writeFileSync(picked, "The second code word is quince.\n");
  await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
  const chooser = new Promise<number>((resolve) => cdp.on("Page.fileChooserOpened", (p) => resolve(p.backendNodeId as number)));
  await cdp.send("Runtime.evaluate", { expression: `${COMPOSER}.querySelector('[data-attach]').click()`, userGesture: true });
  const node = await Promise.race([chooser, Bun.sleep(3000).then(() => undefined)]);
  if (node !== undefined) await cdp.send("DOM.setFileInputFiles", { files: [picked], backendNodeId: node });
  record("Attach files opens the file chooser", node !== undefined, node !== undefined ? "chooser opened, plan.md picked" : "no chooser");
  await pasteFile(cdp, "'oops'", "junk.txt", "text/plain");
  const states = `${COMPOSER}.querySelectorAll('[data-attachment]')`;
  const four = await waitForValue<string>(cdp, `(() => { const s = [...${states}].map((c) => c.dataset.attachment); return s.length === 4 && s.every((x) => x === 'ready') && s.join(','); })()`, 8000);
  // Loaded, not just present: a Content-Security-Policy without blob: leaves a broken image.
  const thumb = !!(await waitForValue<boolean>(cdp, `(() => { const i = ${COMPOSER}.querySelector('[data-attachment] img[src^="blob:"]'); return !!i && i.complete && i.naturalWidth > 0; })()`, 3000));
  record("a pasted image, a dropped file and a picked one are attached, the image with a thumbnail", !!four && thumb, `${four?.value ?? "not all ready"}; thumbnail ${thumb}`);
  await evaluate(cdp, `${COMPOSER}.querySelector('[aria-label="Remove junk.txt"]').click(), true`);
  const left = await waitForValue<string>(cdp, `(() => { const n = [...${COMPOSER}.querySelectorAll('[data-attachment] [title]')].map((t) => t.title); return n.length === 3 && n.join(','); })()`, 2000);
  record("Remove takes a file off the message", left?.value === "image.png,notes.txt,plan.md", left?.value ?? "still 4");
  const uploads = join(appHome, "uploads");
  const files = existsSync(uploads) ? readdirSync(uploads).flatMap((d) => readdirSync(join(uploads, d)).map((f) => join(uploads, d, f))) : [];
  record("the server saved each one under uploads/, readable only by you", files.length === 4 && files.every((f) => (statSync(f).mode & 0o777) === 0o600), `${files.length} file(s)`);
}

async function slashMenu(cdp: Cdp): Promise<void> {
  await clearBox(cdp);
  await typeText(cdp, "/");
  const all = await waitForValue<number>(cdp, `${OPTIONS}.length`, 8000);
  record("/ lists the session's skills and commands, more than the 8 built-ins", (all?.value ?? 0) > 8, `${all?.value ?? 0} commands`);
  await typeText(cdp, "comp");
  const comp = await waitForValue<string>(cdp, `(() => { const o = ${OPTIONS}.map((o) => o.dataset.skill); return o[0] && o.includes('compact') && o.slice(0, 5).join(','); })()`, 3000);
  record("typing narrows it: /comp offers compact", !!comp, comp?.value ?? "no compact");
  const pointed = await evaluate<boolean>(cdp, `(() => { const a = document.getElementById(${BOX}.getAttribute('aria-activedescendant')); return !!a && a === ${OPTIONS}[0] && a.getAttribute('aria-selected') === 'true'; })()`);
  record("the box points at the active option, the first", pointed, String(pointed));
  await screenshot(cdp, "/tmp/sb-e2e-composer-menu.png");
  await press(cdp, "ArrowDown");
  const second = await evaluate<string>(cdp, `${OPTIONS}[1]?.dataset.skill + '|' + ${OPTIONS}[1]?.getAttribute('aria-selected')`);
  record("↓ moves to the next option", second.endsWith("|true"), second);
  await press(cdp, "Tab");
  const completed = await evaluate<string>(cdp, `${BOX}.value + '|' + !!document.querySelector('[data-slash-menu]')`);
  record("Tab completes the active name and closes the menu", completed === `/${second.split("|")[0]} |false`, JSON.stringify(completed));
  await clearBox(cdp);
  await typeText(cdp, "/");
  await waitForValue(cdp, `!!document.querySelector('[data-slash-menu]')`, 2000);
  await press(cdp, "Escape");
  const esc = await evaluate<string>(cdp, `[!!document.querySelector('[data-slash-menu]'), !!document.querySelector('[role="dialog"][data-panel]'), ${BOX}.value].join('|')`);
  record("Esc closes the menu and leaves the modal open", esc === "false|true|/", esc);
}

async function main(): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "sb-e2e-composer-"));
  const appHome = join(root, "home");
  mkdirSync(join(appHome, "spool"), { recursive: true });
  const cwd = process.cwd();
  const sock = `sbcomp${process.pid}`;
  const tmux = (...args: string[]) => Bun.spawnSync(["tmux", "-L", sock, ...args], { stdout: "pipe", stderr: "pipe" });
  const screen = () => tmux("capture-pane", "-p", "-J", "-S", "-300", "-t", "c").stdout.toString();
  const until = async (test: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(300)) if (test()) return true;
    return false;
  };
  tmux("new-session", "-d", "-s", "c", "-x", "200", "-y", "50", "-c", cwd, `claude --model haiku --session-id ${SESSION} --settings '{"disableAllHooks":true}'`);
  let browser: Browser | undefined;
  let server: Awaited<ReturnType<typeof runServer>> | undefined;
  const errors: string[] = [];
  try {
    const up = await until(() => screen().includes("shortcuts"), 30_000);
    record("Claude Code starts in a private tmux server", up, up ? "prompt ready" : screen().slice(-300));
    if (!up) return 1;
    const [pane = "", pid = "", socket = ""] = tmux("display", "-p", "-t", "c", "#{pane_id}\t#{pane_pid}\t#{socket_path}").stdout.toString().trim().split("\t");
    const ts = new Date().toISOString();
    const payload = { hook_event_name: "SessionStart", source: "startup", session_id: SESSION, cwd, transcript_path: join(projectDir(cwd), `${SESSION}.jsonl`), permission_mode: "default" };
    writeFileSync(join(appHome, "spool", `${ts.slice(0, 10)}.jsonl`), buildLine(payload, { ts, pid: Number(pid), env: { TMUX: `${socket},1,0`, TMUX_PANE: pane } }));
    server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
    const base = `http://127.0.0.1:${server.port}`;
    console.log(`sb e2e composer · ${base} · SWITCHBOARD_HOME=${appHome} · claude in tmux -L ${sock}`);
    browser = await launchChrome(9400 + (process.pid % 100));
    const { cdp } = browser;
    cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
    cdp.on("Runtime.consoleAPICalled", (p) => void (p.type === "error" && errors.push(JSON.stringify(p.args).slice(0, 200))));
    // CSP violations and failed loads arrive as log entries, not console calls.
    cdp.on("Log.entryAdded", (p) => {
      const entry = p.entry as { level?: string; text?: string };
      if (entry.level === "error") errors.push(String(entry.text).slice(0, 200));
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    const card = await waitForValue<boolean>(cdp, `!!document.querySelector('[data-session-id="${SESSION}"]')`, 15_000);
    await evaluate(cdp, `document.querySelector('[data-session-id="${SESSION}"]')?.click(), true`);
    const box = await waitForValue<boolean>(cdp, `!!${BOX}`, 5000);
    record("the session's modal has the message box", !!card && !!box, `card ${!!card}, box ${!!box}`);
    if (!box) return 1;

    await slashMenu(cdp);
    await attachments(cdp, root, appHome);
    await screenshot(cdp, "/tmp/sb-e2e-composer-files.png");

    await evaluate(cdp, `${BOX}.focus(), true`);
    await typeText(cdp, "What colour is the image, and what are the two code words? Answer in under 15 words.");
    await press(cdp, "Enter");
    const sent = await waitForValue<string>(cdp, `(() => { const f = ${COMPOSER}; return f.textContent.includes('Sent. Waiting for Claude to start.') && [f.querySelectorAll('[data-attachment]').length, f.querySelector('textarea').value].join('|'); })()`, 8000);
    record("Enter sends, and the box and its files are cleared", sent?.value === "0|", sent?.value ?? "not sent");
    const replied = await until(() => /quince/i.test(screen().slice(screen().lastIndexOf("⏺"))), 120_000);
    const s = screen();
    record("Claude's prompt has [Image #1], and it reads both files", s.includes("[Image #1]") && /Read .*notes\.txt/.test(s) && /Read .*plan\.md/.test(s), s.match(/❯ What colour[^\n]*/)?.[0]?.slice(0, 160) ?? "prompt not found");
    const reply = s.slice(s.lastIndexOf("⏺")).split("\n")[0] ?? "";
    record("Claude's reply names the colour and both code words", replied && /blue/i.test(reply) && /kumquat/i.test(reply) && /quince/i.test(reply), reply.trim().slice(0, 160));

    await typeText(cdp, "/context");
    await waitForValue(cdp, `${OPTIONS}[0]?.dataset.skill === 'context'`, 3000);
    await press(cdp, "Enter");
    const ran = await until(() => screen().includes("Context Usage"), 20_000);
    record("Enter on a full command name sends it, and Claude runs it (/context)", ran, ran ? "Context Usage shown" : "not run");
    record("no console errors", errors.length === 0, errors.join(" | ") || "none");
  } finally {
    browser?.kill();
    server?.stop();
    tmux("kill-server");
    rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid?.() ?? ""}`, sock), { force: true });
    rmSync(root, { recursive: true, force: true });
    // Only this run's own transcript (its random session id), so it never shows in `claude --resume`.
    const transcript = join(projectDir(cwd), `${SESSION}.jsonl`);
    if (existsSync(transcript)) rmSync(transcript);
    rmSync(join(projectDir(cwd), SESSION), { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
