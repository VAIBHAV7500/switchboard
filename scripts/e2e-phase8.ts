#!/usr/bin/env bun
/**
 * End-to-end: the Kanban board. Three real Claude sessions (haiku, Switchboard plugin via --plugin-dir)
 * in tmux, the Switchboard server in-process with a temp SWITCHBOARD_HOME, and headless Chrome on the dashboard:
 *   - repo-k (its own git repository) and a worktree of it share one swimlane; a plain folder gets its own;
 *   - a prompt moves repo-k's card Working → Your turn, animated by a view transition;
 *   - a subagent the worktree session launches becomes its card's task and is listed in its panel;
 *   - a collapsed lane hides its cards, shows its counts, and stays collapsed after a reload;
 *   - with reduced motion, cards move without a transition.
 * The sandboxes sit inside this repository, so the server's git lookups need GIT_CEILING_DIRECTORIES
 * at the sandbox root (the plain folder is then really outside git). Bun's child processes don't see
 * process.env changes made at run time, so the script re-runs itself once with it set.
 *   bun run e2e:phase8
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSettings } from "../spike/gen-settings";
import { eventsFor, killAll, SANDBOX_ROOT, sandboxDir, SCRIPTS_DIR, startClaude, submitPrompt, type Session } from "../spike/harness";
import type { SessionState } from "../src/core/types";
import { issueLoginTicket } from "../src/cli/open";
import { runServer } from "../src/server/main";
import { evaluate, launchChrome, screenshot, waitForValue, type Cdp } from "./lib/cdp";

const REPO = join(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO, "plugin-marketplace", "sb");
const OK_PROMPT = "Reply with just the word ok.";
const AGENT_DESCRIPTION = "Ping check";
const AGENT_PROMPT = `Use the Agent tool exactly once: subagent_type "general-purpose", description "${AGENT_DESCRIPTION}", prompt "Reply with just the word pong." When it has finished, reply with just the word done.`;
/** Counts view transitions the dashboard starts (installed before the page's own scripts). */
const COUNT_TRANSITIONS = `
  window.__sbTransitions = 0;
  const original = Document.prototype.startViewTransition;
  if (original) Document.prototype.startViewTransition = function (...args) { window.__sbTransitions++; return original.apply(this, args); };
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

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs: number, intervalMs = 300): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(intervalMs);
  }
  return undefined;
}

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=sb-e2e", "-c", "user.email=sb-e2e@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

/** A fresh repository with one commit, and a worktree of it on its own branch, both as harness sandboxes. */
function makeRepoWithWorktree(): { repo: string; worktree: string } {
  for (const id of ["p8-repo-k-wt", "p8-repo-k", "p8-solo"]) rmSync(join(SANDBOX_ROOT, id), { recursive: true, force: true });
  const repo = sandboxDir("p8-repo-k");
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const worktreePath = join(SANDBOX_ROOT, "p8-repo-k-wt");
  git(repo, "worktree", "add", "-q", "-b", "feat/k", worktreePath);
  return { repo, worktree: sandboxDir("p8-repo-k-wt") };
}

const sessionIdOf = (s: Session) => (eventsFor(s).find((e) => e.event === "SessionStart")?.payload as { session_id?: string } | undefined)?.session_id;
const stops = (s: Session) => eventsFor(s).filter((e) => e.event === "Stop").length;
const click = (cdp: Cdp, selector: string) => evaluate<boolean>(cdp, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
/** Where a session's card is on the board: "<epic>|<stage>", or "" when it isn't shown. */
const slotJs = (id: string) =>
  `(() => { const c = document.querySelector('[data-session-id="${id}"]'); if (!c) return ''; return (c.closest('[data-epic]')?.dataset.epic ?? '?') + '|' + (c.closest('[data-stage]')?.dataset.stage ?? '?'); })()`;
const transitions = (cdp: Cdp) => evaluate<number>(cdp, "window.__sbTransitions ?? -1");

async function main(): Promise<number> {
  const { repo, worktree } = makeRepoWithWorktree();
  const solo = sandboxDir("p8-solo");
  const appHome = mkdtempSync(join(tmpdir(), "sb-e2e8-"));
  const runDir = mkdtempSync(join(tmpdir(), "sb-e2e8-run-"));
  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  const base = `http://127.0.0.1:${server.port}`;
  const token = (JSON.parse(readFileSync(join(appHome, "config.json"), "utf8")) as { token: string }).token;
  const api = async <T>(path: string): Promise<T> => (await (await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json()) as T;
  const sessionById = async (id: string) => (await api<{ sessions: SessionState[] }>("/api/sessions")).sessions.find((s) => s.sessionId === id);
  const settingsFile = writeSettings("cmd", { scriptsDir: SCRIPTS_DIR }, runDir);

  const browser = await launchChrome();
  const cdp: Cdp = browser.cdp;
  const errors: string[] = [];
  cdp.on("Runtime.exceptionThrown", (p) => errors.push(JSON.stringify(p).slice(0, 200)));
  cdp.on("Runtime.consoleAPICalled", (p) => p.type === "error" && errors.push(JSON.stringify(p.args).slice(0, 200)));
  await cdp.send("Runtime.enable");
  console.log(`sb e2e phase 8 · ${base} · SWITCHBOARD_HOME=${appHome}`);
  try {
    await cdp.send("Page.enable");
    // Headless Chrome has no focused window, so it dispatches no focus events unless focus is emulated.
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: COUNT_TRANSITIONS });
    await cdp.send("Page.navigate", { url: `${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })}` });
    await waitForValue<boolean>(cdp, `document.querySelector('[data-connection]')?.dataset.connection === 'live'`, 10_000);
    const hasApi = await evaluate<boolean>(cdp, "typeof document.startViewTransition === 'function' && document.visibilityState === 'visible'");
    record("the browser supports view transitions and the tab is visible (precondition)", hasApi, String(hasApi));

    const env = { SWITCHBOARD_HOME: appHome };
    const k = await startClaude({ id: "p8-repo-k", runDir, settingsFile, pluginDir: PLUGIN_DIR, env });
    const kw = await startClaude({ id: "p8-repo-k-wt", runDir, settingsFile, pluginDir: PLUGIN_DIR, env });
    const s = await startClaude({ id: "p8-solo", runDir, settingsFile, pluginDir: PLUGIN_DIR, env });
    const [kId, kwId, soloId] = [sessionIdOf(k), sessionIdOf(kw), sessionIdOf(s)];
    if (!kId || !kwId || !soloId) throw new Error("sessions did not start");

    // 1. Epics: the repository and its worktree share a lane; the plain folder has its own.
    const lanes = await waitForValue<string>(
      cdp,
      `(() => { const s = ${JSON.stringify([kId, kwId, soloId])}.map((id) => document.querySelector('[data-session-id="' + id + '"]')?.closest('[data-epic]')?.dataset.epic ?? ''); return s.every(Boolean) ? s.join(' ; ') : undefined; })()`,
      30_000,
    );
    const [kLane, kwLane, soloLane] = lanes?.value.split(" ; ") ?? [];
    record("repo-k and its worktree share one swimlane (the repository)", kLane === repo && kwLane === repo, `repo-k → ${kLane}, worktree → ${kwLane}`);
    record("a folder outside git gets its own swimlane", soloLane === solo, `solo → ${soloLane}`);
    const laneName = await evaluate<string>(cdp, `document.querySelector('[data-epic="${repo}"] [data-epic-toggle]')?.textContent ?? ''`);
    const wtCard = await evaluate<string>(cdp, `document.querySelector('[data-session-id="${kwId}"]')?.textContent ?? ''`);
    record("the lane is named after the repository; the worktree card shows its branch and folder", laneName === "p8-repo-k" && wtCard.includes("feat/k · p8-repo-k-wt"), `${laneName} · ${JSON.stringify(wtCard.slice(0, 80))}`);
    await screenshot(cdp, join(runDir, "1-lanes.png"));

    // 2. Movement: a prompt moves repo-k's card Working → Your turn, with a view transition; keyboard focus follows it.
    const focusEvents = await evaluate<number>(
      cdp,
      `(() => { let n = 0; document.addEventListener('focusin', () => n++, { once: true }); document.querySelector('[data-session-id="${kId}"]').focus(); return n; })()`,
    );
    record("focusing a card dispatches focus events (precondition)", focusEvents === 1, `${focusEvents} focusin`);
    const before = await transitions(cdp);
    await submitPrompt(k, OK_PROMPT);
    const working = await waitForValue<boolean>(cdp, `${slotJs(kId)} === ${JSON.stringify(`${repo}|working`)}`, 30_000, 50);
    const yourTurn = await waitForValue<boolean>(cdp, `${slotJs(kId)} === ${JSON.stringify(`${repo}|your-turn`)}`, 90_000);
    const after = await transitions(cdp);
    record("a prompt moves the card into Working, then Your turn when Claude finishes", !!working && !!yourTurn, `working ${working ? "seen" : "missed"}, your turn ${yourTurn ? "seen" : "missed"}`);
    record("each move between columns is a view transition", after - before >= 2, `${after - before} transition(s)`);
    const focusedId = await evaluate<string>(cdp, "document.activeElement?.dataset?.sessionId ?? document.activeElement?.tagName ?? ''");
    record("a focused card keeps keyboard focus after it moves column", focusedId === kId, focusedId);
    await screenshot(cdp, join(runDir, "2-moved.png"));

    // 3. Tasks: the worktree session's subagent appears on its card and in its panel.
    const stopsBefore = stops(kw);
    await submitPrompt(kw, AGENT_PROMPT);
    const runningSeen = await until(async () => (await sessionById(kwId))?.subagents?.some((a) => a.status === "running"), 90_000, 200);
    await until(() => stops(kw) > stopsBefore, 120_000);
    const agentState = await until(async () => (await sessionById(kwId))?.subagents?.find((a) => a.status === "done"), 20_000);
    record(
      "a launched subagent is recorded as the session's task, with its description, and done at the end",
      !!runningSeen && agentState?.description === AGENT_DESCRIPTION,
      agentState ? `${agentState.type ?? "?"} · ${agentState.description ?? "no description"} · ${agentState.status} · ${JSON.stringify(agentState.lastMessage ?? "")}` : "no finished subagent",
    );
    const cardTask = await waitForValue<string>(cdp, `document.querySelector('[data-session-id="${kwId}"] [data-subagents]')?.textContent || undefined`, 10_000);
    record("the card lists it as a task", !!cardTask?.value.includes("1 subagent: 1 done"), JSON.stringify(cardTask?.value ?? "no task block"));
    await click(cdp, `[data-session-id="${kwId}"]`);
    const panelTask = await waitForValue<string>(cdp, `document.querySelector('[data-subagents-section] [data-subagent-status="done"]')?.textContent || undefined`, 10_000);
    record("its panel lists the subagent as done", !!panelTask?.value.includes(AGENT_DESCRIPTION), JSON.stringify(panelTask?.value.slice(0, 120) ?? "none"));
    await screenshot(cdp, join(runDir, "3-subagent.png"));
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await waitForValue<boolean>(cdp, `!document.querySelector('[data-panel]')`, 5000);

    // 4. Collapse: the solo lane hides its cards, keeps its counts, and stays collapsed after a reload.
    await click(cdp, `[data-epic="${solo}"] [data-epic-toggle]`);
    const collapsed = await waitForValue<string>(
      cdp,
      `(() => { const l = document.querySelector('[data-epic="${solo}"]'); if (!l || l.querySelector('[data-session-id]')) return undefined; return l.querySelector('[data-epic-toggle]').getAttribute('aria-expanded') + ' · ' + (l.querySelector('[data-epic-counts]')?.textContent ?? ''); })()`,
      5000,
    );
    record("collapsing a lane hides its cards and shows its counts", collapsed?.value === "false · 1 idle", JSON.stringify(collapsed?.value ?? "still expanded"));
    await cdp.send("Page.reload");
    const still = await waitForValue<boolean>(
      cdp,
      `!!document.querySelector('[data-session-id="${kId}"]') && document.querySelector('[data-epic="${solo}"] [data-epic-toggle]')?.getAttribute('aria-expanded') === 'false'`,
      15_000,
    );
    record("the lane stays collapsed after a reload (this browser remembers it)", !!still, still ? "collapsed" : "expanded again");

    // 5. Reduced motion: the card still moves, with no transition.
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    const reducedBefore = await transitions(cdp);
    const kStops = stops(k);
    await submitPrompt(k, OK_PROMPT);
    await until(() => stops(k) > kStops, 90_000);
    const moved = await waitForValue<boolean>(cdp, `${slotJs(kId)} === ${JSON.stringify(`${repo}|your-turn`)}`, 15_000);
    const reducedAfter = await transitions(cdp);
    record("with reduced motion, cards move without a transition", !!moved && reducedAfter === reducedBefore, `${reducedAfter - reducedBefore} transition(s)`);

    record("no console errors in the dashboard", errors.length === 0, errors.slice(0, 2).join(" | ") || "none");
  } finally {
    browser.kill();
    killAll();
    server.stop();
    try {
      git(repo, "worktree", "remove", "--force", worktree);
    } catch (e) {
      console.log(`cleanup: ${e}`);
    }
  }
  console.log(`screenshots: ${runDir}`);
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} assertions passed`);
  return failed === 0 ? 0 : 1;
}

if (process.env.GIT_CEILING_DIRECTORIES !== SANDBOX_ROOT) {
  const child = Bun.spawnSync([process.execPath, import.meta.path], { env: { ...process.env, GIT_CEILING_DIRECTORIES: SANDBOX_ROOT }, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(child.exitCode ?? 1);
}
process.exit(await main());
