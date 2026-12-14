#!/usr/bin/env bun
/**
 * Artifact auto-detection demo: a scripted "agent" session (no Claude, no tokens) runs step by step, writing its
 * transcript and hook events the way Claude Code does, while an in-process Switchboard serves the dashboard.
 * Open the printed URL, click the "demo-agent" card → Artifacts, and watch the list fill in; plans and documents can be read there.
 *
 * Every detection rule is exercised, plus every case that must NOT be picked up:
 *   detected  PR/Slack/Jira in the prompt · plan file (Write + ExitPlanMode) · design doc written · `gh pr create`
 *             output · MCP Slack/Jira/Confluence output · GitLab MR, GitHub issue, Google Doc, Notion, plain link in a reply
 *   ignored   system-reminder link · Read and WebSearch output · plain link in Bash output · failed Bash call ·
 *             code file written · subagent (sidechain) line
 *
 *   bun run demo:artifacts            # 1.5s per step, then keeps serving until Ctrl-C
 *   bun run demo:artifacts --check    # no delay; verify detection and document access, then exit (0 = pass)
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { issueLoginTicket } from "../src/cli/open";
import { detectArtifacts } from "../src/server/detect-artifacts";
import { runServer } from "../src/server/main";

const CHECK = process.argv.includes("--check");
const STEP_MS = CHECK ? 0 : 1500;
const SESSION = "demo-agent-0001";

const root = mkdtempSync(join(tmpdir(), "sb-demo-artifacts-"));
const appHome = join(root, "home");
const project = join(root, "demo-agent");
const transcript = join(root, `${SESSION}.jsonl`);
const spool = join(appHome, "spool", `${new Date().toISOString().slice(0, 10)}.jsonl`);
const planPath = join(root, ".claude", "plans", "demo-plan.md");
mkdirSync(join(appHome, "spool"), { recursive: true });
mkdirSync(project);
writeFileSync(transcript, "");

// A live stand-in process, so the liveness sweep keeps the session on the board.
const agentProcess = Bun.spawn(["sleep", "3600"]);

const now = () => new Date().toISOString();
const line = (o: unknown) => appendFileSync(transcript, `${JSON.stringify(o)}\n`);
const hook = (payload: Record<string, unknown>) =>
  appendFileSync(
    spool,
    `${JSON.stringify({ v: 1, ts: now(), pid: agentProcess.pid, payload: { session_id: SESSION, cwd: project, transcript_path: transcript, permission_mode: "default", ...payload } })}\n`,
  );

const PROMPT_ID = "demo-p1";
const prompt = (text: string) => line({ type: "user", timestamp: now(), promptId: PROMPT_ID, message: { role: "user", content: text } });
const say = (text: string, extra: Record<string, unknown> = {}) => line({ type: "assistant", timestamp: now(), message: { content: [{ type: "text", text }] }, ...extra });
let toolN = 0;
/** One tool call: tool_use, then its tool_result, plus the PreToolUse/PostToolUse hooks the dashboard sees. */
function tool(name: string, input: Record<string, unknown>, output: string, isError = false): void {
  const id = `toolu_demo_${++toolN}`;
  hook({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id, prompt_id: PROMPT_ID });
  line({ type: "assistant", timestamp: now(), message: { content: [{ type: "tool_use", id, name, input }] } });
  line({ type: "user", timestamp: now(), promptId: PROMPT_ID, message: { content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: isError }] } });
  hook({ hook_event_name: isError ? "PostToolUseFailure" : "PostToolUse", tool_name: name, tool_input: input, tool_use_id: id, prompt_id: PROMPT_ID, ...(isError ? { error: output } : { tool_response: output }) });
}

const PR = "https://github.com/acme/payments/pull/481";
const PLAN = [
  "# Payment retry plan",
  "",
  "## Approach",
  "Give each payment request a stable key so retries return the original result.",
  "",
  "- Generate a key before the first request.",
  "- Store the result alongside the key.",
  "- Return the stored result on a retry.",
  "",
  "| Case | Response |",
  "| --- | --- |",
  "| First request | Process payment |",
  "| Repeated key | Return saved result |",
  "",
  "## Implementation and checks",
  "```ts",
  "const key = request.headers.get('Idempotency-Key');",
  "if (key && saved.has(key)) return saved.get(key);",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  Request --> CheckKey --> Result",
  "```",
  "",
].join("\n");
function writeDocument(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  tool("Write", { file_path: path, content }, "File created");
}
const STEPS: [string, () => void][] = [
  [
    "user hands in a PR, a Slack thread and a Jira ticket (a system-reminder link is ignored)",
    () => {
      hook({ hook_event_name: "SessionStart", source: "startup", model: "claude-opus-5-5" });
      const text = `Review ${PR} — context in https://acme.slack.com/archives/C04PAY/p1764400000123 and https://acme.atlassian.net/browse/PAY-212.\n<system-reminder>Docs: https://docs.internal.example/ignored</system-reminder>`;
      hook({ hook_event_name: "UserPromptSubmit", prompt: text, prompt_id: PROMPT_ID });
      prompt(text);
    },
  ],
  [
    "Read and WebSearch output links are ignored",
    () => {
      say("I'll read the README and search for prior art.");
      tool("Read", { file_path: join(project, "README.md") }, "See https://github.com/other/repo/pull/1 for history.");
      tool("WebSearch", { query: "idempotent payment retries" }, "https://acme.atlassian.net/browse/OLD-1\nhttps://blog.example.com/retries");
    },
  ],
  ["Claude writes a plan file", () => writeDocument(planPath, PLAN)],
  ["Claude leaves plan mode (ExitPlanMode carries the plan path)", () => tool("ExitPlanMode", { plan: "# Plan", planFilePath: planPath }, "User approved the plan")],
  [
    "Claude writes a design doc (kept) and a code file (ignored)",
    () => {
      writeDocument(join(project, "docs", "IDEMPOTENCY.md"), "# Design");
      tool("Write", { file_path: join(project, "src", "retry.ts"), content: "export {}" }, "File created");
    },
  ],
  [
    "`gh pr create` output: the PR is kept, a plain link is not; a failed call is ignored",
    () => {
      tool("Bash", { command: "gh pr create --fill" }, "https://github.com/acme/payments/pull/502\nCI: https://ci.example.com/build/9");
      tool("Bash", { command: "gh pr create --draft" }, "a pull request already exists: https://github.com/acme/payments/pull/999", true);
    },
  ],
  [
    "MCP tools post to Slack, create a Jira ticket and a Confluence page",
    () => {
      tool("mcp__slack__slack_send_message", { channel: "C04PAY", text: "PR up" }, "Posted: https://acme.slack.com/archives/C04PAY/p1764400999000");
      tool("mcp__atlassian__createJiraIssue", { summary: "Follow-up" }, "Created PAY-230 https://acme.atlassian.net/browse/PAY-230");
      tool("mcp__atlassian__createConfluenceContent", { title: "Idempotency Design" }, "https://acme.atlassian.net/wiki/spaces/PAY/pages/123456/Idempotency+Design");
    },
  ],
  ["a subagent's link is ignored", () => say("Subagent found https://github.com/acme/payments/pull/777", { isSidechain: true })],
  [
    "Claude's final reply: more links, and the first PR again (merged, count 2)",
    () => {
      say(
        [
          `Done. Updated ${PR} and opened https://github.com/acme/payments/pull/502.`,
          "Mirror MR: https://gitlab.com/acme/payments-mirror/-/merge_requests/17",
          "Bug filed: https://github.com/acme/payments/issues/88",
          "Runbook: https://docs.google.com/document/d/1AbCdEf/edit, notes: https://www.notion.so/acme/Retries-abc123",
          "Spec: https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/",
        ].join("\n"),
      );
      hook({ hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done.", prompt_id: PROMPT_ID });
    },
  ],
];

/** What the Artifacts tab must list, as "kind label" (order-free; ordering is covered by the unit tests). */
const EXPECTED = [
  "pr acme/payments#481",
  "pr acme/payments#502",
  "slack Slack message in C04PAY",
  "jira PAY-212",
  "plan demo-plan.md",
  "file IDEMPOTENCY.md",
  "slack Slack message in C04PAY",
  "jira PAY-230",
  "confluence Idempotency Design",
  "pr acme/payments-mirror!17",
  "issue acme/payments#88",
  "doc docs.google.com/document/d/1AbCdEf/edit",
  "doc notion.so/acme/Retries-abc123",
  "link datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/",
].sort();

const server = await runServer({ ...process.env, SWITCHBOARD_HOME: appHome, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
const base = `http://127.0.0.1:${server.port}`;
const cleanup = () => {
  server.stop();
  agentProcess.kill();
  rmSync(root, { recursive: true, force: true });
};
process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});

console.log(`sb artifacts demo · SWITCHBOARD_HOME=${appHome}`);
if (!CHECK) console.log(`Open ${base}/#ticket=${issueLoginTicket({ SWITCHBOARD_HOME: appHome })} → card "demo-agent" → Artifacts\n`);
for (const [i, [label, run]] of STEPS.entries()) {
  run();
  console.log(`step ${i + 1}/${STEPS.length}: ${label} → ${detectArtifacts(transcript).length} artifacts`);
  await Bun.sleep(STEP_MS);
}

const found = detectArtifacts(transcript);
const got = found.map((a) => `${a.kind} ${a.label}`).sort();
const merged = found.find((a) => a.value === PR);
console.log("\nDetected (as the Artifacts tab lists them):");
for (const a of found) console.log(`  ${a.kind.padEnd(10)} ${a.origin.padEnd(6)} ×${a.count}  ${a.label}`);
const ok = JSON.stringify(got) === JSON.stringify(EXPECTED) && merged?.count === 2;
console.log(ok ? "\n✓ every expected artifact detected, nothing extra, repeats merged" : `\n✗ expected ${JSON.stringify(EXPECTED, null, 1)}\n  got ${JSON.stringify(got, null, 1)}\n  PR count ${merged?.count}`);

if (CHECK) {
  const token = (JSON.parse(readFileSync(join(appHome, "config.json"), "utf8")) as { token: string }).token;
  const headers = { Authorization: `Bearer ${token}` };
  const sessionUrl = `${base}/api/sessions/${SESSION}`;
  let sessionReady = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await fetch(sessionUrl, { headers })).ok) { sessionReady = true; break; }
    await Bun.sleep(100);
  }
  const response = await fetch(`${sessionUrl}/document?path=${encodeURIComponent(planPath)}`, { headers });
  const doc = await response.json() as { format?: string; text?: string };
  const missing = await fetch(`${sessionUrl}/document?path=${encodeURIComponent(join(root, "not-an-artifact.md"))}`, { headers });
  const documentOk = sessionReady && response.status === 200 && doc.format === "markdown" && !!doc.text?.includes("# Payment retry plan") && missing.status === 404;
  console.log(documentOk ? "✓ plan is readable and unrecorded paths are rejected" : `✗ document check: session ready ${sessionReady}, plan ${response.status}, format ${doc.format}, unrecorded ${missing.status}`);
  cleanup();
  process.exit(ok && documentOk ? 0 : 1);
}
console.log("Serving — Ctrl-C to stop.");
