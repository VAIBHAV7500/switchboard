import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answeredInput, DENY_MESSAGE, decisionOutput, endedLine, output, TERMINAL_ONLY_TOOLS, waitForDecision, waitingLine } from "../../plugin-marketplace/sb/scripts/sb-approve";
import { TERMINAL_ONLY_TOOLS as CORE_TERMINAL_ONLY } from "../../src/core/types";
import { APPROVALS_USAGE, approvalsCommand, OFF_TEXT, ON_TEXT } from "../../src/cli/approvals";
import { fixture, REPO, tmp } from "../helpers";

const SCRIPT = join(REPO, "plugin-marketplace", "sb", "scripts", "sb-approve.ts");
const REQUEST = fixture("PermissionRequest");
const SID = String(REQUEST.session_id);

/** A Switchboard home: config.json with the given content (or none), and a fresh server heartbeat unless alive is false. */
function home(opts: { config?: unknown; alive?: boolean } = {}): string {
  const h = tmp("sbapprove-");
  if (opts.config !== undefined) writeFileSync(join(h, "config.json"), typeof opts.config === "string" ? opts.config : JSON.stringify(opts.config));
  mkdirSync(join(h, "approvals"), { recursive: true });
  if (opts.alive !== false) writeFileSync(join(h, "approvals", ".alive"), "");
  return h;
}
const enabled = () => home({ config: { webApprovals: true } });

function records(h: string): Array<Record<string, unknown>> {
  const dir = join(h, "spool");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) =>
    readFileSync(join(dir, f), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>),
  );
}
const payloads = (h: string) => records(h).map((r) => r.payload as Record<string, unknown>);

function runSync(h: string, input: unknown = REQUEST) {
  const r = Bun.spawnSync(["bun", SCRIPT], { stdin: new TextEncoder().encode(JSON.stringify(input)), stdout: "pipe", stderr: "pipe", env: { ...process.env, SWITCHBOARD_HOME: h } as Record<string, string> });
  return { stdout: r.stdout.toString(), code: r.exitCode };
}

/** Starts the hook and resolves once it has recorded its request. */
async function start(h: string, input: unknown = REQUEST) {
  const proc = Bun.spawn(["bun", SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, SWITCHBOARD_HOME: h } as Record<string, string> });
  proc.stdin.write(JSON.stringify(input));
  proc.stdin.end();
  for (let i = 0; i < 100; i++) {
    const waiting = payloads(h).find((p) => p.event === "waiting");
    if (waiting) return { proc, id: String(waiting.request_id), waiting };
    await Bun.sleep(50);
  }
  proc.kill();
  throw new Error("the hook never recorded its request");
}

function decide(h: string, id: string, decision: unknown): void {
  const tmpPath = join(h, "approvals", `.${id}.tmp`);
  writeFileSync(tmpPath, typeof decision === "string" ? decision : JSON.stringify(decision));
  renameSync(tmpPath, join(h, "approvals", `${id}.json`));
}

async function finish(proc: Bun.Subprocess<"pipe", "pipe", "pipe">) {
  const code = await proc.exited;
  return { code, stdout: await new Response(proc.stdout).text() };
}

describe("off unless switched on, and never waiting for nobody", () => {
  test("no config, webApprovals false, non-boolean or invalid JSON: exit 0, no output, nothing recorded", () => {
    for (const config of [undefined, { webApprovals: false }, { webApprovals: "true" }, "{not json"]) {
      const h = home({ config });
      expect(runSync(h)).toEqual({ stdout: "", code: 0 });
      expect(existsSync(join(h, "spool"))).toBe(false);
    }
  });

  test("on, but no server heartbeat (missing or stale): exit 0 at once, nothing recorded", () => {
    const missing = home({ config: { webApprovals: true }, alive: false });
    const stale = enabled();
    const old = new Date(Date.now() - 20_000);
    utimesSync(join(stale, "approvals", ".alive"), old, old);
    for (const h of [missing, stale]) {
      expect(runSync(h)).toEqual({ stdout: "", code: 0 });
      expect(records(h)).toEqual([]);
    }
  });

  test("other events, unsafe session ids, empty input, and plan reviews (answered in the terminal) are ignored", () => {
    const h = enabled();
    for (const input of [{ ...REQUEST, hook_event_name: "PreToolUse" }, { ...REQUEST, session_id: "../x" }, {}, "garbage", { ...REQUEST, tool_name: "ExitPlanMode" }]) {
      expect(runSync(h, input)).toEqual({ stdout: "", code: 0 });
    }
    expect(records(h)).toEqual([]);
  });
});

describe("waiting for the dashboard", () => {
  test("records the request, prints exactly the allow decision, records the outcome and consumes the file", async () => {
    const h = enabled();
    const { proc, id, waiting } = await start(h);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(waiting).toMatchObject({ session_id: SID, tool_name: "Bash", tool_input: REQUEST.tool_input, cwd: REQUEST.cwd });
    expect(Date.parse(String(waiting.wait_until)) - Date.now()).toBeGreaterThan(590_000);
    decide(h, id, { behavior: "allow" });
    expect(await finish(proc)).toEqual({ code: 0, stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })}\n` });
    expect(payloads(h).at(-1)).toEqual({ event: "ended", request_id: id, session_id: SID, outcome: "allow" });
    expect(existsSync(join(h, "approvals", `${id}.json`))).toBe(false);
    expect(records(h).every((r) => r.kind === "approval")).toBe(true);
  });

  test("deny carries the message", async () => {
    const h = enabled();
    const { proc, id } = await start(h);
    decide(h, id, { behavior: "deny" });
    const out = await finish(proc);
    expect(JSON.parse(out.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: DENY_MESSAGE } } });
  });

  test("garbage is ignored; 'none' (settled elsewhere) ends it silently", async () => {
    const h = enabled();
    const { proc, id } = await start(h);
    decide(h, id, { behavior: "yes" });
    await Bun.sleep(400);
    expect(proc.exitCode).toBeNull();
    decide(h, id, "not json");
    await Bun.sleep(400);
    expect(proc.exitCode).toBeNull();
    decide(h, id, { behavior: "none" });
    expect(await finish(proc)).toEqual({ code: 0, stdout: "" });
    expect(payloads(h).at(-1)).toMatchObject({ event: "ended", outcome: "resolved" });
  });

  test("the server going away releases it silently", async () => {
    const h = enabled();
    const { proc } = await start(h);
    rmSync(join(h, "approvals", ".alive"));
    expect(await finish(proc)).toEqual({ code: 0, stdout: "" });
    expect(payloads(h).at(-1)).toMatchObject({ event: "ended", outcome: "no-server" });
  });

  test("cancelled by Claude (SIGTERM): records it, exits 0, prints nothing", async () => {
    const h = enabled();
    const { proc } = await start(h);
    proc.kill("SIGTERM");
    expect(await finish(proc)).toEqual({ code: 0, stdout: "" });
    expect(payloads(h).at(-1)).toMatchObject({ event: "ended", outcome: "cancelled" });
  });
});

describe("pure parts", () => {
  test("the hook's terminal-only tools match the server's and dashboard's", () => {
    expect([...TERMINAL_ONLY_TOOLS].sort()).toEqual([...CORE_TERMINAL_ONLY].sort());
  });

  test("only this request's own file counts, until the deadline", async () => {
    const h = enabled();
    decide(h, "ffffffffffffffff", { behavior: "allow" });
    expect(await waitForDecision({ home: h, id: "0000000000000001", deadlineMs: Date.now() + 600 })).toEqual({ outcome: "timeout" });
    expect(existsSync(join(h, "approvals", "ffffffffffffffff.json"))).toBe(true);
  });

  test("polls until the decision appears", async () => {
    const h = enabled();
    let polls = 0;
    const outcome = await waitForDecision({
      home: h,
      id: "0000000000000002",
      deadlineMs: Date.now() + 60_000,
      sleep: async () => {
        if (++polls === 3) decide(h, "0000000000000002", { behavior: "deny" });
      },
    });
    expect([outcome, polls]).toEqual([{ outcome: "deny" }, 3]);
  });

  test("a huge input is shortened, never splitting the line; tmux is recorded", () => {
    const w = { id: "0000000000000003", sessionId: SID, toolName: "Write", toolInput: { file_path: "/a", content: "x".repeat(100_000) }, cwd: "/work", waitUntil: "2026-11-28T10:10:00.000Z" };
    const line = waitingLine(w, "2026-11-28T10:00:00.000Z", { TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%2" });
    expect(Buffer.byteLength(line)).toBeLessThan(64 * 1024);
    const rec = JSON.parse(line) as { kind: string; tmux: unknown; payload: { tool_input: { content: string } } };
    expect(rec.kind).toBe("approval");
    expect(rec.tmux).toEqual({ socket: "/tmp/tmux-501/default", pane: "%2" });
    expect(rec.payload.tool_input.content).toContain("…[+98000 chars]");
    expect(JSON.parse(endedLine("0000000000000003", SID, "timeout", "2026-11-28T10:10:00.000Z", {}))).toEqual({
      v: 1,
      ts: "2026-11-28T10:10:00.000Z",
      kind: "approval",
      payload: { event: "ended", request_id: "0000000000000003", session_id: SID, outcome: "timeout" },
    });
    expect(decisionOutput("allow").endsWith("\n")).toBe(true);
  });
});

describe("sb approvals (CLI)", () => {
  test("status by default; on and off persist; the token is created first so the switch survives", () => {
    const env = { SWITCHBOARD_HOME: tmp("sbapprove-cli-") };
    expect(approvalsCommand([], env)).toEqual({ text: OFF_TEXT, code: 0 });
    expect(approvalsCommand(["on"], env)).toEqual({ text: ON_TEXT, code: 0 });
    const config = JSON.parse(readFileSync(join(env.SWITCHBOARD_HOME, "config.json"), "utf8")) as Record<string, unknown>;
    expect(config).toMatchObject({ webApprovals: true, token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(approvalsCommand(["status"], env)).toEqual({ text: ON_TEXT, code: 0 });
    expect(approvalsCommand(["off"], env)).toEqual({ text: OFF_TEXT, code: 0 });
    expect(approvalsCommand(["status"], env).text).toBe(OFF_TEXT);
  });

  test("unknown arguments are a usage error", () => {
    const env = { SWITCHBOARD_HOME: tmp("sbapprove-cli-") };
    expect(approvalsCommand(["yes"], env)).toEqual({ text: APPROVALS_USAGE, code: 2 });
    expect(approvalsCommand(["on", "now"], env)).toEqual({ text: APPROVALS_USAGE, code: 2 });
  });

  test("switched on by the CLI, the real hook starts waiting", async () => {
    const h = tmp("sbapprove-cli-");
    approvalsCommand(["on"], { SWITCHBOARD_HOME: h });
    mkdirSync(join(h, "approvals"), { recursive: true });
    writeFileSync(join(h, "approvals", ".alive"), "");
    const { proc, id } = await start(h);
    decide(h, id, { behavior: "none" });
    expect(await finish(proc)).toEqual({ code: 0, stdout: "" });
  });
});

describe("questions (AskUserQuestion)", () => {
  // Longer than the spool's string limit: the hook must answer with its own text, not the shortened copy.
  const LONG = `Which database? ${"x".repeat(2500)}`;
  const QUESTIONS = [
    { question: LONG, header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "SQL" }, { label: "Mongo", description: "Docs" }] },
    { question: "Features?", header: "Feat", multiSelect: true, options: [{ label: "Auth", description: "a" }, { label: "Search", description: "s" }] },
  ];
  const ASK = { ...REQUEST, tool_name: "AskUserQuestion", tool_input: { questions: QUESTIONS } };
  const answeredLine = (answers: Record<string, string>) =>
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { questions: QUESTIONS, answers } } } })}\n`;

  test("recorded for the dashboard, shortened in the spool", async () => {
    const h = enabled();
    const { proc, id, waiting } = await start(h, ASK);
    expect(String((waiting.tool_input as { questions: Array<{ question: string }> }).questions[0]?.question)).toContain("…[+");
    decide(h, id, { behavior: "none" });
    await finish(proc);
  });

  test("answers by position become updatedInput.answers keyed by the original question text, typed answers included", async () => {
    const h = enabled();
    const { proc, id } = await start(h, ASK);
    decide(h, id, { behavior: "allow", answers: ["My own DB", "Auth, Search"] });
    expect(await finish(proc)).toEqual({ code: 0, stdout: answeredLine({ [LONG]: "My own DB", "Features?": "Auth, Search" }) });
    expect(payloads(h).at(-1)).toMatchObject({ event: "ended", outcome: "allow" });
  });

  test("a plain allow, or answers that don't fit (wrong count), print nothing: the terminal dialog decides", async () => {
    for (const decision of [{ behavior: "allow" }, { behavior: "allow", answers: ["only one"] }]) {
      const h = enabled();
      const { proc, id } = await start(h, ASK);
      decide(h, id, decision);
      expect(await finish(proc)).toEqual({ code: 0, stdout: "" });
    }
  });

  test("malformed answers are ignored and it keeps waiting: on deny, empty, blank, too long, not strings", async () => {
    const h = enabled();
    const { proc, id } = await start(h, ASK);
    for (const answers of [["a", "b"], [], ["a", "  "], ["a", "x".repeat(1001)], ["a", 5]]) {
      decide(h, id, { behavior: answers.length === 2 && answers[1] === "b" ? "deny" : "allow", answers });
      await Bun.sleep(300);
      expect(proc.exitCode).toBeNull();
    }
    decide(h, id, { behavior: "deny" });
    expect(JSON.parse((await finish(proc)).stdout)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
  });

  test("pure: duplicate or missing question text doesn't fit; other tools ignore answers; deny wins", () => {
    expect(answeredInput({ questions: [{ question: "Same" }, { question: "Same" }] }, ["a", "b"])).toBeUndefined();
    expect(answeredInput({ questions: [{ header: "no text" }] }, ["a"])).toBeUndefined();
    expect(answeredInput("nope", ["a"])).toBeUndefined();
    expect(answeredInput({ questions: [{ question: "Q" }], extra: 1 }, ["a"])).toEqual({ questions: [{ question: "Q" }], extra: 1, answers: { Q: "a" } });
    expect(output("allow", "Bash", {}, ["a"])).toBe(decisionOutput("allow"));
    expect(output("deny", "AskUserQuestion", {}, undefined)).toBe(decisionOutput("deny"));
    for (const o of ["timeout", "resolved", "cancelled", "no-server"] as const) expect(output(o, "Bash", {})).toBeUndefined();
  });
});
