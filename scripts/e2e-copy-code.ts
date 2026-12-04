#!/usr/bin/env bun
/**
 * Copy on code, and drawn mermaid diagrams, end-to-end with no Claude and no tokens: one synthetic session is written
 * to a temp spool as hook records (its reply has a bash block, a flowchart, a flowchart whose labels try to inject
 * markup, and a broken diagram; its turn ran a Bash command), the server runs in-process on a temp SWITCHBOARD_HOME,
 * and headless Chrome opens the session's page:
 *   - the board loads no mermaid code; the session page fetches it and draws both flowcharts;
 *   - labels can't inject markup or run script, even when the diagram's own %%{init}%% asks for HTML labels and loose
 *     security; the broken diagram stays as code, with a note;
 *   - every code block has Copy; Copy writes the source exactly (no trailing newline), even with the diagram shown;
 *   - Show code / Show diagram switches the view, and focus stays on the button;
 *   - Full screen shows the block alone at Fit, larger than in the reply; zoom (to 6×) keeps the view's middle;
 *     Exit full screen (or the browser's own exit) puts it back, focus on the button; it reopens at Fit;
 *   - the Bash call's command copies without the `$` prompt, and its output as printed;
 *   - the check turns back into the copy icon; a refused or missing clipboard says how to copy by hand;
 *   - switching to light redraws the diagrams in mermaid's light theme;
 *   - no CSP violations and no console errors.
 * Screenshots go to /tmp/sb-e2e-copy-*.png.
 *   bun run e2e:copy-code
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const ID = "e2e-copy-0001";
const BASH = "bun test test/unit\nbun run typecheck";
const FLOW = "graph TD\n  A[Start] --> B{Tests pass?}\n  B -->|yes| C[Ship]\n  B -->|no| D[Fix]";
const HOSTILE = 'graph LR\n  X["<img src=x onerror=alert(1)>"] --> Y["<script>alert(2)</script>"]';
/** The same, with the diagram trying to turn HTML labels back on and loosen security first. */
const OVERRIDE = '%%{init: {"htmlLabels": true, "securityLevel": "loose", "flowchart": {"htmlLabels": true}}}%%\ngraph LR\n  P["<img src=x onerror=alert(3)>"] --> Q';
const BROKEN = "graph TD\n  A[Start -->";
const COMMAND = "git status --short";
const STDOUT = " M web/lib/view.ts";
const REPLY = ["Run the checks:", "```bash", BASH, "```", "The flow:", "```mermaid", FLOW, "```", "Labels:", "```mermaid", HOSTILE, "```", "```mermaid", OVERRIDE, "```", "A typo:", "```mermaid", BROKEN, "```"].join("\n");
/** A <pre>'s text as shown: the code element keeps the newline the parser ends a block with. */
const shownCode = (code: string) => `${code}\n`;
/** A string from mermaid's own code (its config guard), never from the dashboard's. */
const MERMAID_CORE = "Denied attempt to modify a secure key";

function writeSpool(spoolDir: string, root: string, pid: number): void {
  const base = Date.now() - 60_000;
  const rec = (s: number, payload: Record<string, unknown>) =>
    JSON.stringify({ v: 1, ts: new Date(base + s * 1000).toISOString(), pid, payload: { session_id: ID, cwd: join(root, "proj"), transcript_path: join(root, `${ID}.jsonl`), permission_mode: "default", ...payload } });
  const lines = [
    rec(0, { hook_event_name: "SessionStart", source: "startup", model: "claude-haiku-5-5" }),
    rec(1, { hook_event_name: "UserPromptSubmit", prompt: "Show me the release flow", prompt_id: "p1" }),
    rec(2, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: COMMAND, description: "Show changed files" }, tool_use_id: "t1", prompt_id: "p1" }),
    rec(3, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: COMMAND }, tool_response: { stdout: STDOUT, stderr: "", interrupted: false }, tool_use_id: "t1", prompt_id: "p1" }),
    rec(4, { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: REPLY, prompt_id: "p1" }),
  ];
  writeFileSync(join(spoolDir, `${new Date().toISOString().slice(0, 10)}.jsonl`), `${lines.join("\n")}\n`);
}

/** Runs `expression` as a user action (a click that counts as a gesture, as the clipboard requires). */
const act = (cdp: Cdp, expression: string) => cdp.send("Runtime.evaluate", { expression, userGesture: true, awaitPromise: true, returnByValue: true });
const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
/** The n-th code block in the turn's reply. */
const block = (n: number) => `document.querySelectorAll('[data-turn-reply] [data-code-block]')[${n}]`;
/** Clicks a Copy button; returns what reached the clipboard API, the icon shown ("check" once copied) and the status. */
async function copyFrom(cdp: Cdp, button: string): Promise<{ wrote: string; state: string; status: string }> {
  await evaluate(cdp, `(window.__copied = [], true)`);
  await act(cdp, `${button}.click()`);
  const state = (await waitForValue<string>(cdp, `${button}.querySelector('.lucide-check').classList.contains('opacity-100') && 'check'`, 1000))?.value ?? "copy";
  return {
    wrote: await evaluate<string>(cdp, `window.__copied.at(-1) ?? ''`),
    state,
    status: await evaluate<string>(cdp, `${button}.previousElementSibling.textContent`),
  };
}

async function main(): Promise<number> {
  const root = mkdtempSync(join(tmpdir(), "sb-e2e-copy-"));
  const appHome = join(root, "home");
  mkdirSync(join(appHome, "spool"), { recursive: true });
  mkdirSync(join(root, "proj"));
  const claude = Bun.spawn(["sleep", "600"]); // a live stand-in, so the session isn't swept as ended
  writeSpool(join(appHome, "spool"), root, claude.pid);
  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  const base = `http://127.0.0.1:${server.port}`;
  console.log(`sb e2e copy code · ${base}`);
  // A fresh debugging port each run: an old Chrome on a reused port would be driven instead.
  const browser = await launchChrome(9600 + (process.pid % 300));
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
    const card = await waitForValue<boolean>(cdp, `!!${q(`[data-session-id="${ID}"]`)}`, 15_000);
    record("the synthetic session is on the board", !!card, card ? "card shown" : "no card");
    await cdp.send("Browser.grantPermissions", { origin: base, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    // Headless Chrome refuses full screen ("not granted"), even on a real click, unless the permission is granted.
    await cdp.send("Browser.setPermission", { permission: { name: "fullscreen", allowWithoutGesture: true }, setting: "granted", origin: base });
    // Probes, kept across the hash navigation: CSP violations, alert() from injected markup, what reaches the clipboard.
    await evaluate(
      cdp,
      `(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => __csp.push({ directive: e.violatedDirective, source: (e.sourceFile || '').split('/').pop(), at: e.lineNumber + ':' + e.columnNumber }));
        window.__alerted = 0; window.alert = () => { window.__alerted++; };
        window.__fsErrors = 0; document.addEventListener('fullscreenerror', () => window.__fsErrors++);
        const real = navigator.clipboard.writeText.bind(navigator.clipboard); window.__copied = [];
        navigator.clipboard.writeText = (t) => { __copied.push(t); return real(t); }; return true; })()`,
    );
    const chunksWithMermaid = `(async () => { const names = performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /chunk-[a-z0-9]+\\.js$/.test(n));
      const hits = []; for (const n of names) if ((await (await fetch(n)).text()).includes(${JSON.stringify(MERMAID_CORE)})) hits.push(n.split('/').pop()); return names.length + ':' + hits.join(','); })()`;
    const onBoard = await evaluate<string>(cdp, chunksWithMermaid);
    record("the board loads no mermaid code", /^\d+:$/.test(onBoard), `scripts loaded:mermaid chunks = ${onBoard}`);

    await evaluate(cdp, `(location.hash = '#/sessions/${ID}', true)`);
    const statesOf = `[...document.querySelectorAll('[data-turn-reply] [data-mermaid]')].map((b) => b.dataset.mermaid).join(',')`;
    const states = (await waitForValue<string>(cdp, `${statesOf} === 'drawn,drawn,drawn,failed' && ${statesOf}`, 20_000))?.value ?? (await evaluate<string>(cdp, statesOf));
    record("the session page draws the flowcharts; the broken one stays as code", states === "drawn,drawn,drawn,failed", states);
    const afterOpen = await evaluate<string>(cdp, chunksWithMermaid);
    record("mermaid was fetched only once a diagram needed it", /:\S+/.test(afterOpen), `scripts loaded:mermaid chunks = ${afterOpen}`);

    const flow = await evaluate<string>(cdp, `${block(1)}.querySelector('[data-mermaid-diagram] svg')?.textContent ?? ''`);
    record("the flowchart is an SVG with its labels", ["Start", "Tests pass?", "Ship", "Fix"].every((l) => flow.includes(l)), flow.slice(0, 80));
    // img/script/iframe/foreignObject elements | on* attributes | alerts, and the label text drawn.
    const injected = (n: number) =>
      evaluate<string>(
        cdp,
        `(() => { const d = ${block(n)}.querySelector('[data-mermaid-diagram]'); if (!d) return 'not drawn';
          const on = [...d.querySelectorAll('*')].flatMap((e) => [...e.attributes].map((a) => a.name)).filter((n) => n.startsWith('on'));
          return [d.querySelectorAll('img, script, iframe, foreignObject').length, on.length, window.__alerted].join('|') + ' · ' + [...d.querySelectorAll('.nodeLabel, .label text, text')].map((t) => t.textContent).join(' / '); })()`,
      );
    const hostile = await injected(2);
    record("labels can't inject markup or run script (elements | on* | alerts)", hostile.startsWith("0|0|0"), hostile);
    const override = await injected(3);
    record("nor when the diagram's %%{init}%% asks for HTML labels and loose security", override.startsWith("0|0|0"), override);
    const broken = await evaluate<string>(cdp, `[${block(4)}.querySelector('pre')?.textContent, ${block(4)}.querySelector('p')?.textContent].join('|')`);
    record("the broken diagram shows its code and says why", broken === `${shownCode(BROKEN)}|Mermaid couldn't draw this diagram, so it's shown as code.`, JSON.stringify(broken));
    const buttons = await evaluate<string>(cdp, `[...document.querySelectorAll('[data-turn-reply] [data-code-block]')].map((b) => b.querySelector('[data-copy-button]')?.getAttribute('aria-label')).join(',')`);
    record("every code block has Copy", buttons === ["Copy the bash code", ...Array(4).fill("Copy the mermaid code")].join(","), buttons);

    // Open the turn (its reply unclamped, its steps listed) and its Bash step, for the screenshots and the command.
    await evaluate(cdp, `(document.querySelector('[data-turn="p1"] > details').open = true, document.querySelector('[data-step] > details').open = true, true)`);
    const bash = await copyFrom(cdp, `${block(0)}.querySelector('[data-copy-button]')`);
    const pasted = await evaluate<string>(cdp, `navigator.clipboard.readText().catch((e) => 'read failed: ' + e.message)`);
    record("Copy on a bash block copies it exactly, with no trailing newline", bash.wrote === BASH && bash.state === "check" && pasted === BASH, `${JSON.stringify(bash)} · clipboard ${JSON.stringify(pasted)}`);
    record("its status tells screen readers it copied", bash.status === "Copied the bash code.", bash.status);
    const reset = await waitForValue<boolean>(cdp, `${block(0)}.querySelector('.lucide-copy').classList.contains('opacity-100')`, 3500);
    record("the check turns back into the copy icon", !!reset, reset ? "reset" : "still a check after 3.5s");
    const diagram = await copyFrom(cdp, `${block(1)}.querySelector('[data-copy-button]')`);
    record("Copy with the diagram shown copies the mermaid source", diagram.wrote === FLOW && diagram.state === "check", JSON.stringify(diagram));

    await evaluate(cdp, `(${block(1)}.scrollIntoView({ block: 'center' }), true)`);
    await Bun.sleep(300);
    await screenshot(cdp, "/tmp/sb-e2e-copy-dark.png");
    const toggle = `${block(1)}.querySelector('[data-mermaid-toggle]')`;
    await act(cdp, `(${toggle}.focus(), ${toggle}.click())`);
    const asCode = await waitForValue<string>(
      cdp,
      `(() => { const b = ${block(1)}; const t = ${toggle}; return !b.querySelector('[data-mermaid-diagram]') && [b.querySelector('pre')?.textContent === ${JSON.stringify(shownCode(FLOW))}, t.textContent, document.activeElement === t].join('|'); })()`,
      2000,
    );
    record("Show code shows the source, offers Show diagram, and keeps focus on the button", asCode?.value === "true|Show diagram|true", asCode?.value ?? "no change");
    await screenshot(cdp, "/tmp/sb-e2e-copy-code-view.png");
    await act(cdp, `${toggle}.click()`);
    const back = await waitForValue<string>(cdp, `${block(1)}.querySelector('[data-mermaid-diagram] svg') && ${toggle}.textContent`, 2000);
    record("Show diagram brings the drawing back", back?.value === "Show code", back?.value ?? "no diagram");

    // Full screen: the block alone on the screen, the diagram at Fit (larger than in the reply); zoom grows it around
    // the middle of the view; Exit (or Esc) brings it back, and the next time it opens at Fit again.
    const fsButton = `${block(1)}.querySelector('[data-mermaid-fullscreen]')`;
    const measure = `(() => { const b = ${block(1)}, v = b.querySelector('[data-mermaid-diagram]'), r = b.getBoundingClientRect();
      return { block: Math.round(r.width) + 'x' + Math.round(r.height), screen: innerWidth + 'x' + innerHeight, node: Math.round(v.querySelector('.node').getBoundingClientRect().width),
        midX: (v.scrollLeft + v.clientWidth / 2) / v.scrollWidth, midY: (v.scrollTop + v.clientHeight / 2) / v.scrollHeight, level: b.querySelector('[data-zoom-level]')?.textContent ?? '', focus: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '' }; })()`;
    type Measure = { block: string; screen: string; node: number; midX: number; midY: number; level: string; focus: string };
    const inline = await evaluate<Measure>(cdp, measure);
    record("a drawn diagram offers Full screen", await evaluate<boolean>(cdp, `!!${fsButton} && document.fullscreenEnabled`), `button: ${await evaluate<string>(cdp, `${fsButton}?.textContent ?? 'none'`)}`);
    await act(cdp, `(${fsButton}.focus(), ${fsButton}.click())`);
    const entered = await waitForValue<string>(cdp, `document.fullscreenElement === ${block(1)} && ${block(1)}.dataset.fullscreen && ${fsButton}.textContent`, 3000);
    await Bun.sleep(300);
    const fit = await evaluate<Measure>(cdp, measure);
    record("Full screen shows the block alone, filling the screen, with Exit full screen", entered?.value === "Exit full screen" && fit.block === fit.screen, `${entered?.value ?? "not full screen"} · block ${fit.block} on ${fit.screen}`);
    record("it opens at Fit, with the diagram larger than in the reply", fit.level === "Fit" && fit.node > inline.node * 1.2, `${fit.level}: a node is ${fit.node}px wide, ${inline.node}px in the reply`);
    await screenshot(cdp, "/tmp/sb-e2e-copy-fullscreen-fit.png");
    const zoomOut = `${block(1)}.querySelector('[data-zoom-out]')`;
    const zoomIn = `${block(1)}.querySelector('[data-zoom-in]')`;
    record("at Fit, Zoom out is marked unavailable", (await evaluate<string>(cdp, `${zoomOut}.getAttribute('aria-disabled')`)) === "true", "aria-disabled");
    await act(cdp, `(${zoomIn}.focus(), ${zoomIn}.click())`);
    await waitForValue<boolean>(cdp, `${block(1)}.querySelector('[data-zoom-level]').textContent === '1.5×'`, 2000);
    const zoomed = await evaluate<Measure>(cdp, measure);
    const centred = Math.abs(zoomed.midX - 0.5) < 0.03 && Math.abs(zoomed.midY - 0.5) < 0.03;
    record("Zoom in grows the diagram 1.5× around the middle of the view", zoomed.level === "1.5×" && Math.abs(zoomed.node / fit.node - 1.5) < 0.05 && centred, `${zoomed.level}: node ${fit.node} → ${zoomed.node}px; middle at ${zoomed.midX.toFixed(3)}, ${zoomed.midY.toFixed(3)}`);
    await screenshot(cdp, "/tmp/sb-e2e-copy-fullscreen-zoomed.png");
    for (let i = 0; i < 6; i++) await act(cdp, `${zoomIn}.click()`);
    const top = await evaluate<Measure>(cdp, measure);
    record("zoom stops at 6×, Zoom in marked unavailable, and focus stays on it", top.level === "6×" && (await evaluate<string>(cdp, `${zoomIn}.getAttribute('aria-disabled')`)) === "true" && top.focus === "Zoom in", `${top.level}, focus on ${top.focus}`);
    await act(cdp, `${fsButton}.click()`);
    const left = await waitForValue<string>(cdp, `!document.fullscreenElement && !${block(1)}.dataset.fullscreen && ${fsButton}.textContent`, 3000);
    await Bun.sleep(300);
    const after = await evaluate<Measure>(cdp, measure);
    record("Exit full screen puts it back in the reply, at its old size, focus on Full screen", left?.value === "Full screen" && after.node === inline.node && after.focus === "Full screen", `${left?.value ?? "still full screen"} · node ${after.node}px (was ${inline.node}) · focus on ${after.focus}`);
    // Headless Chrome refuses to go full screen again for ~2s after leaving (its window is still switching back), so
    // the click is repeated until it takes.
    let reopened: { value: string } | undefined;
    let tries = 0;
    for (const deadline = Date.now() + 8000; !reopened && Date.now() < deadline; tries++) {
      await act(cdp, `${fsButton}.click()`);
      reopened = await waitForValue<string>(cdp, `document.fullscreenElement === ${block(1)} && ${block(1)}.querySelector('[data-zoom-level]')?.textContent`, 1000);
    }
    record("opened again, it starts at Fit", reopened?.value === "Fit", reopened ? `${reopened.value} (click ${tries})` : `not full screen (${await evaluate<number>(cdp, "window.__fsErrors")} fullscreenerror)`);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    let escaped = await waitForValue<boolean>(cdp, `!document.fullscreenElement && !${block(1)}.dataset.fullscreen`, 2000);
    // Headless Chrome has no browser UI to take Esc; if it ignored it, leave the way the browser would.
    const viaEsc = !!escaped;
    if (!escaped) {
      await evaluate(cdp, `document.exitFullscreen()`);
      escaped = await waitForValue<boolean>(cdp, `!document.fullscreenElement && !${block(1)}.dataset.fullscreen`, 2000);
    }
    record("leaving full screen the browser's way (Esc) also puts it back", !!escaped, viaEsc ? "Esc exited" : "headless ignored Esc; document.exitFullscreen() exited and the block followed");

    const command = await copyFrom(cdp, q('[data-copy-button="command"]'));
    record("the Bash call's command copies without the $ prompt", command.wrote === COMMAND && command.state === "check", JSON.stringify(command));
    const output = await copyFrom(cdp, q('[data-copy-button="output"]'));
    const shown = await evaluate<string>(cdp, `${q('[data-copy-button="output"]')}.parentElement.nextElementSibling.textContent`);
    record("its output copies as printed", output.wrote === shown && shown.includes(STDOUT.trim()), `${JSON.stringify(output.wrote)} vs shown ${JSON.stringify(shown)}`);
    await evaluate(cdp, `(${q('[data-copy-button="command"]')}.scrollIntoView({ block: 'center' }), true)`);
    await Bun.sleep(300);
    await screenshot(cdp, "/tmp/sb-e2e-copy-command.png");

    // Light theme: the diagrams are drawn again, in mermaid's neutral theme.
    const svg = `${block(1)}.querySelector('[data-mermaid-diagram] svg')`;
    const fill = `getComputedStyle(${svg}.querySelector('.node rect, .node polygon, .node path')).fill`;
    const dark = { id: await evaluate<string>(cdp, `${svg}.id`), fill: await evaluate<string>(cdp, fill) };
    await act(cdp, `${q("[data-theme-toggle]")}.click()`);
    const redrawn = await waitForValue<string>(cdp, `document.documentElement.dataset.theme === 'light' && ${svg}?.id !== ${JSON.stringify(dark.id)} && ${svg}.id`, 5000);
    const light = await evaluate<string>(cdp, fill);
    record("switching to light redraws the diagram in the light theme", !!redrawn && light !== dark.fill, `${dark.id} ${dark.fill} → ${redrawn?.value ?? "not redrawn"} ${light}`);
    await evaluate(cdp, `(${block(1)}.scrollIntoView({ block: 'center' }), true)`);
    await Bun.sleep(300);
    await screenshot(cdp, "/tmp/sb-e2e-copy-light.png");

    // A clipboard that refuses, then none at all: the button says how to copy by hand, where everyone can read it.
    await evaluate(cdp, `(navigator.clipboard.writeText = () => Promise.reject(new Error('denied')), true)`);
    const refused = await copyFrom(cdp, `${block(0)}.querySelector('[data-copy-button]')`);
    const refusedShown = await evaluate<boolean>(cdp, `!${block(0)}.querySelector('[role="status"]').classList.contains('sr-only')`);
    record("a refused clipboard says to select the code instead, visibly", refused.status === "Couldn't copy the bash code; select it instead." && refused.state === "copy" && refusedShown, `${refused.status} · visible ${refusedShown}`);
    await evaluate(cdp, `(Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }), true)`);
    const missing = await copyFrom(cdp, q('[data-copy-button="command"]'));
    record("with no clipboard at all, it says copying isn't available", missing.status === "Copying isn't available here; select the command instead.", missing.status);

    // DOMPurify (inside mermaid) parses the hostile labels in an inert DOMParser document to clean them; Chrome reports
    // the onerror attribute it sees there as a script-src-attr violation, though nothing can run in that document.
    // Those reports are expected; any other violation, or one from any other code, fails.
    const csp = await evaluate<{ directive: string; source: string; at: string }[]>(cdp, `window.__csp`);
    const purify = new Set<string>();
    for (const source of new Set(csp.map((v) => v.source))) if (source && (await (await fetch(`${base}/${source}`)).text()).includes("DOMPurify")) purify.add(source);
    const unexpected = csp.filter((v) => v.directive !== "script-src-attr" || !purify.has(v.source));
    record("no CSP violations, apart from DOMPurify's inert parse of the hostile labels", unexpected.length === 0, `${csp.length - unexpected.length} from DOMPurify; unexpected: ${unexpected.map((v) => `${v.directive} ${v.source}:${v.at}`).join(" | ") || "none"}`);
    const others = errors.filter((e) => !e.startsWith("Executing inline event handler violates"));
    record("no console errors in the dashboard (beyond those reports)", others.length === 0, others.length ? others.join(" | ") : "none");
  } finally {
    browser.kill();
    server.stop();
    claude.kill();
    rmSync(root, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
