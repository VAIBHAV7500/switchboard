#!/usr/bin/env bun
/**
 * Session groups end-to-end: the real server (temp SWITCHBOARD_HOME) and the real dashboard in headless Chrome.
 * Sessions are hook events written to the spool, as the plugin's hook would (groups don't touch the hook path),
 * each "claude" a live `sleep` process so the liveness sweep keeps it. Checks the Phase A acceptance criteria:
 *   - a group made in the dialog claims two repositories: one lane holds both sessions, their lanes go;
 *   - a session started later in a claimed repository joins with no action;
 *   - moving one session out (its header) puts it in its repository lane, and /clear keeps it there;
 *   - groups survive a reload and a server restart; stage counts don't change; deleting returns every session.
 *   bun run e2e:groups
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Group, SessionState } from "../src/core/types";
import { issueLoginTicket } from "../src/cli/open";
import { runServer, type RunningServer } from "../src/server/main";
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

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=sb-e2e", "-c", "user.email=sb-e2e@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function repoIn(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

/** A live stand-in for a claude process: the liveness sweep keeps a session whose pid runs. */
const sleeper = () => Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });

const js = (v: unknown) => JSON.stringify(v);
/** The lane a session's card is in ("" when not on the board). */
const laneOf = (id: string) => `(document.querySelector('[data-session-id="${id}"]')?.closest('[data-epic]')?.dataset.epic ?? '')`;
const click = (cdp: Cdp, selector: string) => evaluate<boolean>(cdp, `(() => { const el = document.querySelector(${js(selector)}); if (!el) return false; el.click(); return true; })()`);
const stageTotals = `[...document.querySelectorAll('[data-stage-header] span')].map((s) => s.textContent).join(' | ')`;

async function main(): Promise<number> {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "sb-e2e-groups-")));
  const api = repoIn(sandbox, "api");
  const sdk = repoIn(sandbox, "sdk");
  const docs = join(sandbox, "docs");
  mkdirSync(docs);
  const appHome = mkdtempSync(join(tmpdir(), "sb-e2e-groups-home-"));
  const env = { ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" };
  const sleepers = [sleeper(), sleeper(), sleeper(), sleeper()];
  const [pApi, pSdk, pDocs, pApi2] = sleepers.map((s) => s.pid);
  let server: RunningServer = await runServer(env);
  let base = `http://127.0.0.1:${server.port}`;
  const token = (JSON.parse(readFileSync(join(appHome, "config.json"), "utf8")) as { token: string }).token;
  const get = async <T>(path: string): Promise<T> => (await (await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json()) as T;
  const spool = join(appHome, "spool", `${new Date().toISOString().slice(0, 10)}.jsonl`);
  const hook = (pid: number | undefined, payload: Record<string, unknown>) => appendFileSync(spool, `${js({ v: 1, ts: new Date().toISOString(), pid, payload })}\n`, { mode: 0o600 });
  const start = (id: string, cwd: string, pid: number | undefined, extra: Record<string, unknown> = {}) => hook(pid, { session_id: id, hook_event_name: "SessionStart", cwd, source: "startup", ...extra });

  const browser = await launchChrome();
  const cdp = browser.cdp;
  const errors: string[] = [];
  cdp.on("Runtime.exceptionThrown", (p) => errors.push(js(p).slice(0, 200)));
  cdp.on("Runtime.consoleAPICalled", (p) => p.type === "error" && errors.push(js(p.args).slice(0, 200)));
  const signIn = async () => {
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    await waitForValue<boolean>(cdp, `document.querySelector('[data-connection]')?.dataset.connection === 'live'`, 15_000);
  };
  console.log(`sb e2e groups · ${base} · SWITCHBOARD_HOME=${appHome}`);
  try {
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await signIn();

    start("api-1", api, pApi);
    hook(pApi, { session_id: "api-1", hook_event_name: "UserPromptSubmit", cwd: api, prompt: "Add agent token scopes" });
    start("sdk-1", sdk, pSdk);
    start("docs-1", docs, pDocs);
    const ids = ["api-1", "sdk-1", "docs-1"];
    const lanes0 = await waitForValue<string>(cdp, `(() => { const l = [${ids.map(laneOf).join(", ")}]; return l.every(Boolean) ? l.join(' ; ') : undefined; })()`, 20_000);
    const sessions = (await get<{ sessions: SessionState[] }>("/api/sessions")).sessions;
    const repoOf = (id: string) => {
      const s = sessions.find((x) => x.sessionId === id);
      return s ? (s.repoRoot ?? s.cwd) : "";
    };
    const [apiKey, sdkKey, docsKey] = ids.map(repoOf);
    record("three sessions start in three repository lanes (precondition)", lanes0?.value === [apiKey, sdkKey, docsKey].join(" ; "), lanes0?.value ?? "not shown");
    const totalsBefore = await evaluate<string>(cdp, stageTotals);

    // Create the group through the dialog, as a user would.
    await click(cdp, "[data-new-group]");
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-group-dialog]') && document.activeElement?.id === 'group-name'`, 5000);
    await cdp.send("Input.insertText", { text: "Agent identity" });
    for (const name of ["api", "sdk"]) {
      await evaluate<boolean>(
        cdp,
        `(() => { const labels = document.querySelector('[data-group-dialog] fieldset')?.querySelectorAll('label') ?? []; const hit = [...labels].find((x) => x.querySelector('span span')?.textContent === ${js(name)}); hit?.click(); return !!hit; })()`,
      );
    }
    await screenshot(cdp, join(appHome, "1-dialog.png"));
    await click(cdp, "[data-save-group]");
    const gone = await waitForValue<boolean>(cdp, `!document.querySelector('[data-group-dialog]')`, 5000);
    const groups = (await get<{ groups: Group[] }>("/api/groups")).groups;
    const g = groups[0];
    record("the dialog creates the group, claiming the two ticked repositories", !!gone && groups.length === 1 && g?.name === "Agent identity" && js([...(g?.repos ?? [])].sort()) === js([apiKey, sdkKey].sort()), js(groups));
    const groupLane = `group:${g?.id}`;
    const together = await waitForValue<string>(cdp, `(() => { const l = [${laneOf("api-1")}, ${laneOf("sdk-1")}, ${laneOf("docs-1")}]; return l[0] === ${js(groupLane)} && l[1] === ${js(groupLane)} ? l.join(' ; ') : undefined; })()`, 5000);
    const oldLanes = await evaluate<number>(cdp, `[${js(apiKey)}, ${js(sdkKey)}].filter((k) => document.querySelector('[data-epic="' + k + '"]')).length`);
    record("one lane holds both sessions; their repository lanes are gone; the third keeps its own", !!together && oldLanes === 0 && together.value.endsWith(docsKey), together?.value ?? "not together");
    const firstLane = await evaluate<string>(cdp, `document.querySelector('[data-epic]')?.dataset.epic ?? ''`);
    record("the group lane comes first", firstLane === groupLane, firstLane);
    const facts = await evaluate<string>(cdp, `document.querySelector('[data-session-id="sdk-1"] [data-card-facts]')?.textContent ?? ''`);
    record("its cards name their repository", facts.startsWith("sdk"), js(facts));
    const totalsAfter = await evaluate<string>(cdp, stageTotals);
    record("stage counts are the same with the group (each session shown once)", totalsAfter === totalsBefore, `${totalsBefore} → ${totalsAfter}`);
    await screenshot(cdp, join(appHome, "2-group.png"));

    // A session started later in a claimed repository joins by itself.
    start("api-2", api, pApi2);
    const joined = await waitForValue<boolean>(cdp, `${laneOf("api-2")} === ${js(groupLane)}`, 10_000);
    record("a new session in a claimed repository lands in the group with no action", !!joined, joined ? "in the group" : await evaluate<string>(cdp, laneOf("api-2")));

    // Move it out from its header.
    await click(cdp, `[data-session-id="api-2"]`);
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-panel] [data-group-select]')`, 5000);
    await evaluate<void>(
      cdp,
      `(() => { const s = document.querySelector('[data-panel] [data-group-select]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ''); s.dispatchEvent(new Event('change', { bubbles: true })); })()`,
    );
    const outStored = await waitForValue<boolean>(cdp, `document.querySelector('[data-panel] [data-group-select]')?.value === '' && !document.querySelector('[data-panel] [data-group-select]')?.disabled`, 5000);
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    const out = await waitForValue<boolean>(cdp, `${laneOf("api-2")} === ${js(apiKey)} && ${laneOf("api-1")} === ${js(groupLane)}`, 5000);
    record("moving one session out puts it in its repository lane; the rest of its repository stays in the group", !!outStored && !!out, await evaluate<string>(cdp, `${laneOf("api-2")} + ' / ' + ${laneOf("api-1")}`));

    // /clear in the same process: the successor stays out.
    start("api-3", api, pApi2, { source: "clear" });
    const cleared = await waitForValue<boolean>(cdp, `${laneOf("api-3")} === ${js(apiKey)}`, 10_000);
    const api3 = (await get<{ session: SessionState }>("/api/sessions/api-3")).session;
    record("after /clear the successor is still out of the group", !!cleared && api3.assignedGroup === null && api3.previousSessionId === "api-2", `lane ${await evaluate<string>(cdp, laneOf("api-3"))}, move ${js(api3.assignedGroup)}`);

    // Reload, then restart the server on the same home.
    await cdp.send("Page.reload");
    const afterReload = await waitForValue<boolean>(cdp, `${laneOf("api-1")} === ${js(groupLane)} && ${laneOf("api-3")} === ${js(apiKey)}`, 15_000);
    record("the group and the move survive a reload", !!afterReload, afterReload ? "same lanes" : "changed");
    server.stop();
    server = await runServer(env);
    base = `http://127.0.0.1:${server.port}`;
    await signIn();
    const afterRestart = await waitForValue<boolean>(cdp, `${laneOf("sdk-1")} === ${js(groupLane)} && ${laneOf("api-3")} === ${js(apiKey)}`, 15_000);
    record("they survive a server restart", !!afterRestart, afterRestart ? "same lanes" : await evaluate<string>(cdp, `${laneOf("sdk-1")} + ' / ' + ${laneOf("api-3")}`));

    // Delete: every session goes back to its repository lane.
    await click(cdp, `[data-edit-group="${g?.id}"]`);
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-delete-group]')`, 5000);
    await click(cdp, "[data-delete-group]");
    await waitForValue<boolean>(cdp, `!!document.querySelector('[data-confirm-delete]')`, 5000);
    await click(cdp, "[data-confirm-delete]");
    const back = await waitForValue<boolean>(
      cdp,
      `!document.querySelector('[data-epic^="group:"]') && ${laneOf("api-1")} === ${js(apiKey)} && ${laneOf("sdk-1")} === ${js(sdkKey)} && ${laneOf("docs-1")} === ${js(docsKey)}`,
      10_000,
    );
    const focus = await waitForValue<boolean>(cdp, `document.activeElement?.hasAttribute('data-new-group') === true`, 3000);
    record("deleting the group returns its sessions to their repository lanes", !!back, back ? "all back" : "still grouped");
    record("focus lands on New group after the delete", !!focus, await evaluate<string>(cdp, `document.activeElement?.outerHTML.slice(0, 60) ?? ''`));
    await screenshot(cdp, join(appHome, "3-deleted.png"));
    record("no console errors in the dashboard", errors.length === 0, errors.slice(0, 2).join(" | ") || "none");
  } finally {
    browser.kill();
    server.stop();
    for (const s of sleepers) s.kill();
    rmSync(sandbox, { recursive: true, force: true });
  }
  console.log(`screenshots: ${appHome}`);
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
