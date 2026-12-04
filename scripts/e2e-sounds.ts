#!/usr/bin/env bun
/**
 * Session sounds end-to-end, with no Claude, no tmux and no tokens: two synthetic sessions are written to a temp spool
 * as hook records, the Switchboard server runs in-process on a temp SWITCHBOARD_HOME, and headless Chrome drives the
 * dashboard. Every tone the page starts is recorded (OscillatorNode.start is wrapped before the page loads):
 *   - before you click or type in the tab, a session that needs you makes no sound (browsers would block it anyway);
 *   - after a real click the tab holds the sb.sound lock (the one tab that plays); a finished turn plays the Ping and
 *     a permission request the Chime;
 *   - Settings → Notifications → Sounds shows the switch on and each status's saved sound; Play previews one; a new
 *     choice is saved in this browser and is what the next change plays;
 *   - with sounds switched off, a change makes no sound;
 *   - no console errors.
 *   bun run e2e:sounds
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { SOUND_GAP_MS, SOUNDS, type SoundName } from "../web/lib/sound";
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

const ALPHA = "e2e-sound-alpha";
const BETA = "e2e-sound-beta";

/** Records each tone as its rounded frequency, so a sound reads as e.g. "659,988". */
const TONE_RECORDER = `
  window.__tones = [];
  const start = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function (...args) { window.__tones.push(Math.round(this.frequency.value)); return start.apply(this, args); };
`;
const tonesOf = (name: SoundName) => SOUNDS[name].notes.map((n) => Math.round(n.freq)).join(",");
const tones = (cdp: Cdp) => evaluate<number[]>(cdp, "window.__tones");
/** Tones heard since `from` tones had been recorded. */
const heardSince = async (cdp: Cdp, from: number) => (await tones(cdp)).slice(from).join(",");

/** A real (trusted) click at an element's centre, or at a point: the kind of gesture that lets a page make sound. */
async function realClick(cdp: Cdp, target: string | { x: number; y: number }): Promise<void> {
  const point =
    typeof target === "string"
      ? await evaluate<{ x: number; y: number }>(cdp, `(() => { const r = document.querySelector(${JSON.stringify(target)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`)
      : target;
  for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}

async function main(): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "sb-e2e-sounds-"));
  const appHome = join(root, "home");
  const spool = join(appHome, "spool");
  mkdirSync(spool, { recursive: true });
  for (const folder of ["alpha", "beta"]) mkdirSync(join(root, folder));
  // Stand-ins for the two Claude processes, alive for the run so the liveness sweep keeps both sessions live.
  const processes = [Bun.spawn(["sleep", "600"]), Bun.spawn(["sleep", "600"])];
  const pids: Record<string, number> = { [ALPHA]: processes[0]?.pid ?? 0, [BETA]: processes[1]?.pid ?? 0 };
  const emit = (id: string, payload: Record<string, unknown>) =>
    appendFileSync(
      join(spool, `${new Date().toISOString().slice(0, 10)}.jsonl`),
      `${JSON.stringify({ v: 1, ts: new Date().toISOString(), pid: pids[id], payload: { session_id: id, cwd: join(root, id === ALPHA ? "alpha" : "beta"), permission_mode: "default", ...payload } })}\n`,
    );
  for (const id of [ALPHA, BETA]) {
    emit(id, { hook_event_name: "SessionStart", source: "startup", model: "claude-haiku-5-5" });
    emit(id, { hook_event_name: "UserPromptSubmit", prompt: `Work in ${id}` });
  }

  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  const base = `http://127.0.0.1:${server.port}`;
  console.log(`sb e2e sounds · ${base} · SWITCHBOARD_HOME=${appHome}`);
  const browser = await launchChrome(9343);
  const { cdp } = browser;
  const errors: string[] = [];
  cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  cdp.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") errors.push(JSON.stringify(p.args).slice(0, 200));
  });
  const statusOf = (id: string, status: string) => waitForValue<boolean>(cdp, `document.querySelector('[data-session-id="${id}"]')?.dataset.status === "${status}"`, 10_000);
  /** Lets the dashboard react to a change and play (or not) before checking. */
  const settle = () => Bun.sleep(800);
  /** Past the gap that keeps a burst of changes to one sound. */
  const pastGap = () => Bun.sleep(SOUND_GAP_MS + 200);

  try {
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: TONE_RECORDER });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    const cards = await waitForValue<number>(cdp, `document.querySelectorAll('[data-session-id="${ALPHA}"], [data-session-id="${BETA}"]').length === 2 && 2`, 15_000);
    record("both synthetic sessions are on the board", cards?.value === 2, `${cards?.value ?? 0} card(s)`);

    // 1. Before any click or key press.
    emit(ALPHA, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    const asked = await statusOf(ALPHA, "needs_approval");
    await settle();
    const silent = await heardSince(cdp, 0);
    record("before you click or type in the tab, a session that needs approval makes no sound", !!asked && silent === "", `status ${asked ? "needs_approval" : "unchanged"}, tones [${silent}]`);

    // 2. A real click wakes the audio and makes this the tab that plays.
    await realClick(cdp, { x: 1400, y: 880 });
    const lock = await waitForValue<string>(cdp, `navigator.locks.query().then((q) => q.held.some((l) => l.name === "sb.sound") && "held")`, 3000);
    record("a real click makes this tab the one that plays (it holds the sb.sound lock)", lock?.value === "held", lock?.value ?? "not held");

    let from = (await tones(cdp)).length;
    emit(BETA, { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done." });
    await statusOf(BETA, "waiting_for_input");
    await settle();
    const ping = await heardSince(cdp, from);
    record("a finished turn (Your turn) plays the Ping", ping === tonesOf("ping"), `[${ping}]`);

    await pastGap();
    from = (await tones(cdp)).length;
    emit(ALPHA, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    await statusOf(ALPHA, "working");
    emit(ALPHA, { hook_event_name: "PermissionRequest", tool_name: "Edit", tool_input: { file_path: "auth.ts" } });
    await statusOf(ALPHA, "needs_approval");
    await settle();
    const chime = await heardSince(cdp, from);
    record("a permission request plays the Chime (going back to work plays nothing)", chime === tonesOf("chime"), `[${chime}]`);

    // 3. Settings → Notifications → Sounds.
    await evaluate(cdp, `(location.hash = "#/settings/notifications", true)`);
    const shown = await waitForValue<string>(
      cdp,
      `(() => { const sw = document.querySelector('[data-setting="sounds"]'); if (!sw) return ""; const v = (s) => document.querySelector('[data-setting="sound.' + s + '"]').value; return [sw.getAttribute("aria-checked"), ...["needs_approval", "error", "waiting_for_input", "idle", "ended"].map(v)].join(","); })()`,
      5000,
    );
    record("Settings shows sounds on, and each status's sound: Chime, Alert, Ping, none, none", shown?.value === "true,chime,alert,ping,none,none", shown?.value ?? "no Sounds card");
    await screenshot(cdp, join(tmpdir(), "sb-e2e-sounds-settings.png"));

    from = (await tones(cdp)).length;
    await realClick(cdp, '[data-setting="soundPreview.error"]');
    await settle();
    const preview = await heardSince(cdp, from);
    record("Play previews a status's sound (Error: Alert)", preview === tonesOf("alert"), `[${preview}]`);

    await evaluate(cdp, `(() => { const s = document.querySelector('[data-setting="sound.waiting_for_input"]'); s.value = "bell"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    const saved = await waitForValue<string>(cdp, `JSON.parse(localStorage.getItem("sb.sounds") ?? "{}").sounds?.waiting_for_input`, 2000);
    record("choosing Bell for Your turn is saved in this browser", saved?.value === "bell", saved?.value ?? "not saved");

    await evaluate(cdp, `(location.hash = "#/", true)`);
    await pastGap();
    from = (await tones(cdp)).length;
    emit(ALPHA, { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Edited." });
    await statusOf(ALPHA, "waiting_for_input");
    await settle();
    const bell = await heardSince(cdp, from);
    record("the next finished turn plays the newly chosen Bell", bell === tonesOf("bell"), `[${bell}]`);

    // 4. Sounds off.
    await evaluate(cdp, `(location.hash = "#/settings/notifications", true)`);
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-setting="sounds"]')`, 5000);
    await realClick(cdp, '[data-setting="sounds"]');
    const off = await waitForValue<string>(cdp, `document.querySelector('[data-setting="sounds"]').getAttribute("aria-checked") === "false" && JSON.parse(localStorage.getItem("sb.sounds")).enabled === false && "off"`, 2000);
    record("the Sounds switch turns them off, and that's saved", off?.value === "off", off?.value ?? "still on");
    await evaluate(cdp, `(location.hash = "#/", true)`);
    await pastGap();
    from = (await tones(cdp)).length;
    emit(BETA, { hook_event_name: "UserPromptSubmit", prompt: "One more thing" });
    await statusOf(BETA, "working");
    emit(BETA, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "git push" } });
    await statusOf(BETA, "needs_approval");
    await settle();
    const quiet = await heardSince(cdp, from);
    record("with sounds off, a permission request makes no sound", quiet === "", `[${quiet}]`);

    record("no console errors in the dashboard", errors.length === 0, errors.length ? errors.join(" | ") : "none");
  } finally {
    browser.kill();
    server.stop();
    for (const p of processes) p.kill();
    rmSync(root, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
