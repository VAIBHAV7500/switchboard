#!/usr/bin/env bun
/**
 * Questions answered from the dashboard, end to end with REAL Claude (spends tokens, about $0.30 a run).
 * A Switchboard server runs in-process on a temp SWITCHBOARD_HOME with web approvals on; Claude runs in a
 * private tmux server with the real sb-approve hook; Claude asks two questions (one multi-select); the
 * answers go through POST /api/approvals/:id like the dashboard's, one of them typed ("Other").
 *
 * Claude runs with SWITCHBOARD_HOME pointing at an empty folder, so an installed sb plugin's own hook exits at
 * once: Claude holds a hook's decision while another PermissionRequest hook is still waiting.
 *
 *   bun scripts/e2e-questions.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approval } from "../src/core/types";
import { runServer } from "../src/server/main";

const REPO = join(import.meta.dir, "..");
const HOOK = join(REPO, "plugin-marketplace", "sb", "scripts", "sb-approve.ts");
const SPOOL_HOOK = join(REPO, "plugin-marketplace", "sb", "scripts", "sb-hook.ts");
const TYPED = "Teal, typed from Switchboard";
const PROMPT =
  "Call the AskUserQuestion tool exactly once with two questions: Q1 'Which colors do you like?' multiSelect with options Red, Green, Blue; Q2 'Pick a size' single-select with options Small, Large. Then reply with the raw tool result, verbatim, and nothing else.";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `\n     ${detail}` : ""}`);
}

async function until<T>(what: string, fn: () => T | undefined | Promise<T | undefined>, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v !== undefined) return v;
    await Bun.sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function main(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sb-e2e-q-")));
  const appHome = join(root, "home");
  const work = join(root, "work");
  mkdirSync(appHome, { recursive: true });
  mkdirSync(work);
  writeFileSync(join(appHome, "config.json"), JSON.stringify({ webApprovals: true }));
  const sock = `sbq${process.pid}`;
  const tmux = (...args: string[]) => Bun.spawnSync(["tmux", "-L", sock, ...args], { stdout: "pipe", stderr: "pipe" });
  const pane = () => tmux("capture-pane", "-p", "-t", "q", "-S", "-80").stdout.toString();
  const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const token = (JSON.parse(await Bun.file(join(appHome, "config.json")).text()) as { token: string }).token;
    const headers = { Authorization: `Bearer ${token}`, Origin: base, "Content-Type": "application/json" };
    const cmd = (script: string) => `SWITCHBOARD_HOME=${appHome} bun ${script}`;
    const settings = {
      hooks: {
        PermissionRequest: [{ hooks: [{ type: "command", command: cmd(SPOOL_HOOK), async: true, timeout: 10 }, { type: "command", command: cmd(HOOK), timeout: 630 }] }],
      },
    };
    writeFileSync(join(work, "settings.json"), JSON.stringify(settings));
    tmux("new-session", "-d", "-s", "q", "-x", "200", "-y", "50", "-c", work, `SWITCHBOARD_HOME=${join(root, "no-home")} claude --settings ${join(work, "settings.json")}`);
    await until("the trust prompt", () => (pane().includes("trust this folder") ? true : undefined), 30_000);
    // Separately: if Down is lost, Enter picks the default, "No, exit".
    await Bun.sleep(1000);
    tmux("send-keys", "-t", "q", "Down");
    await until("Yes selected", () => (/❯\s*(\d\.\s*)?Yes/.test(pane()) ? true : undefined), 10_000);
    tmux("send-keys", "-t", "q", "Enter");
    await Bun.sleep(7000);
    tmux("send-keys", "-t", "q", "-l", PROMPT);
    await Bun.sleep(500);
    tmux("send-keys", "-t", "q", "Enter");

    const approval = await until("the question on the dashboard", async () => {
      const list = ((await (await fetch(`${base}/api/approvals`, { headers })).json()) as { approvals: Approval[] }).approvals;
      return list.find((a) => a.toolName === "AskUserQuestion");
    });
    check("the question reaches the dashboard as a pending request", true);
    const questions = (approval.input as { questions: Array<{ question: string; multiSelect?: boolean }> }).questions;
    check("both questions are readable, the first multi-select", questions.length === 2 && questions[0]?.multiSelect === true, JSON.stringify(questions));
    check("the terminal dialog is showing meanwhile", /Submit|Type something/.test(pane()));

    const plain = await fetch(`${base}/api/approvals/${approval.id}`, { method: "POST", headers, body: JSON.stringify({ decision: "allow" }) });
    check("a plain Approve is refused (a question needs answers)", plain.status === 400);
    const res = await fetch(`${base}/api/approvals/${approval.id}`, { method: "POST", headers, body: JSON.stringify({ decision: "answer", answers: ["Red, Blue", TYPED] }) });
    const body = (await res.json()) as { approval?: Approval; error?: string };
    check("the answers are accepted", res.status === 200 && body.approval?.outcome === "answered", JSON.stringify(body));

    const screen = await until("Claude's reply", () => {
      const text = pane().replace(/\s+/g, " ");
      return text.includes("Answered Claude's questions") && text.includes(TYPED) ? text : undefined;
    }, 60_000);
    check("Claude received the multi-select answer", screen.includes("Which colors do you like? → Red, Blue"), screen.slice(-800));
    check("Claude received the typed answer", screen.includes(`Pick a size → ${TYPED}`), screen.slice(-800));
    check("the hook's answer was used", screen.includes("Allowed by PermissionRequest hook"), screen.slice(-800));
    check("the terminal dialog closed", !/Enter to select/.test(pane()));
    const pending = ((await (await fetch(`${base}/api/approvals`, { headers })).json()) as { approvals: Approval[] }).approvals;
    check("nothing is left pending", pending.length === 0, JSON.stringify(pending));
  } catch (e) {
    console.log(`--- tmux pane ---\n${pane()}\n---`);
    for (const f of readdirSync(join(appHome, "spool"))) for (const l of readFileSync(join(appHome, "spool", f), "utf8").split("\n")) if (l.includes('"approval"')) console.log(l.slice(0, 300));
    console.log("approvals dir:", readdirSync(join(appHome, "approvals")));
    throw e;
  } finally {
    tmux("kill-server");
    server.stop();
    rmSync(root, { recursive: true, force: true });
  }
  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();
