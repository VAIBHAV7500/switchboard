import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const homes: string[] = [];
const events = ["session.begin", "turn.start", "action.before", "action.after", "turn.end", "session.finish"];
const toy = join(import.meta.dir, "../../fixtures/toy-harness/toy.ts");

function home(withHooks = true): string {
  const dir = mkdtempSync(join(tmpdir(), "toy-harness-test-"));
  homes.push(dir);
  if (withHooks) {
    const recorder = join(dir, "recorder.ts");
    writeFileSync(recorder, `import { appendFileSync } from "node:fs";\nconst input = await Bun.stdin.text();\nappendFileSync(process.argv[2]!, JSON.stringify({ event: process.argv[3], payload: JSON.parse(input) }) + "\\n");\n`);
    writeFileSync(join(dir, "hooks.json"), JSON.stringify(Object.fromEntries(events.map(event => [event, [process.execPath, recorder, join(dir, "events.jsonl"), event]]))));
  }
  return dir;
}
async function run(dir: string, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, toy, ...args], { env: { ...process.env, TOY_HOME: dir }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}
function recorded(dir: string): Array<{event: string; payload: Record<string, unknown>}> {
  return readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}
afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("records native events for a command and resumes the same session", async () => {
  const dir = home();
  const result = await run(dir, "-p", "run `echo abc` then reply DONE");
  expect(result.code).toBe(0);
  const id = result.stdout.match(/session (toy-[0-9a-f]{12})/)?.[1];
  expect(id).toBeDefined();
  expect(result.stdout).toContain("DONE");
  const first = recorded(dir);
  expect(first.map(x => x.event)).toEqual(events);
  const turnId = first[1]!.payload.turnId;
  const callId = first[2]!.payload.callId;
  expect(typeof turnId).toBe("string");
  expect(typeof callId).toBe("string");
  expect(first.map(x => x.payload)).toEqual([
    { sessionId: id, workdir: process.cwd(), resumed: false },
    { sessionId: id, turnId, text: "run `echo abc` then reply DONE" },
    { sessionId: id, turnId, callId, action: "sh", command: "echo abc" },
    { sessionId: id, turnId, callId, action: "sh", command: "echo abc", output: "abc\n", exitCode: 0 },
    { sessionId: id, turnId, reply: "DONE" },
    { sessionId: id },
  ]);
  const resumed = await run(dir, "--resume", id!, "-p", "hello");
  expect(resumed.code).toBe(0);
  expect(resumed.stdout).toContain(`session ${id}`);
  const rest = recorded(dir).slice(first.length);
  expect(rest.map(x => x.event)).toEqual(["session.begin", "turn.start", "turn.end", "session.finish"]);
  const resumedTurn = rest[1]!.payload.turnId;
  expect(resumedTurn).not.toBe(turnId);
  expect(rest.map(x => x.payload)).toEqual([
    { sessionId: id, workdir: process.cwd(), resumed: true },
    { sessionId: id, turnId: resumedTurn, text: "hello" },
    { sessionId: id, turnId: resumedTurn, reply: "ok" },
    { sessionId: id },
  ]);
});

test("ordinary prompt emits no action and defaults to ok", async () => {
  const dir = home();
  const result = await run(dir, "-p", "hello");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("ok");
  const rows = recorded(dir);
  expect(rows.map(x => x.event)).toEqual(["session.begin", "turn.start", "turn.end", "session.finish"]);
  expect(rows[2]!.payload.reply).toBe("ok");
});

test("unknown resume exits 2 with an error", async () => {
  const result = await run(home(), "--resume", "toy-000000000000", "-p", "hello");
  expect(result.code).toBe(2);
  expect(result.stderr.length).toBeGreaterThan(0);
});

test("runs without a hooks file", async () => {
  const result = await run(home(false), "-p", "hello");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("ok");
});

test("replies with a hyphenated word exactly, as verify's nonce reply needs", async () => {
  const dir = home();
  const result = await run(dir, "-p", "run `echo n0nce42` then reply n0nce42-DONE");
  expect(result.code).toBe(0);
  const end = recorded(dir).find((x) => x.event === "turn.end");
  expect(end?.payload.reply).toBe("n0nce42-DONE");
});


test("times out a command and its descendants, captures output, and finishes hooks", async () => {
  const dir = home();
  const proc = Bun.spawn([process.execPath, toy, "-p", "run `printf started; sleep 30 & wait` then reply DONE"], {
    env: { ...process.env, TOY_HOME: dir, TOY_COMMAND_TIMEOUT_MS: "100" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(code).toBe(0);
  expect(stdout).toContain("DONE");
  const rows = recorded(dir);
  expect(rows.map(x => x.event)).toEqual(events);
  expect(rows[3]!.payload.output).toBe("started");
  expect(rows[3]!.payload.exitCode).toBe(124);
}, 5000);
