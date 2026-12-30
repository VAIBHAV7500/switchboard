import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { descriptorFor } from "../../src/core/harnesses";
import { isRecord } from "../../src/core/json";
import { reloadRegistry } from "../../src/harness/registry";
import { createStore, migrate, openDb } from "../../src/server/db";
import { ingestOnce } from "../../src/server/ingest";
import { lastTurns } from "../../src/server/timeline";

const repo = resolve(import.meta.dir, "../..");
const cli = join(repo, "src/cli/sb.ts");
const toy = join(repo, "fixtures/toy-harness/toy.ts");
const translator = join(repo, "skills/switchboard-onboard/examples/toy-translate.ts");
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

test("onboards the toy harness through real hooks, emit, ingestion and replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "sb-toy-e2e-"));
  const home = join(root, "switchboard"), toyHome = join(root, "toy"), work = join(root, "work");
  const spool = join(home, "spool"), replaySpool = join(root, "incremental");
  for (const dir of [home, toyHome, work, replaySpool]) mkdirSync(dir);
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !["TMUX", "TOY_", "SWITCHBOARD_"].some(prefix => entry[0].startsWith(prefix))));
  Object.assign(env, { SWITCHBOARD_HOME: home, TOY_HOME: toyHome, HOME: root });
  async function run(argv: string[], input = "", cwd = work) {
    const proc = Bun.spawn(argv, { cwd, env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), 20_000);
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { stdout, stderr, code };
    } finally { clearTimeout(timer); }
  }
  const wrapper = join(root, "sb");
  writeFileSync(wrapper, `#!/bin/sh\nexport SWITCHBOARD_HOME=${quote(home)}\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, { mode: 0o755 });
  const manifest = join(root, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ protocol: 1, id: "toy", label: "Toy Agent" }));
  const hooks = ["session.begin", "turn.start", "action.before", "action.after", "turn.end", "session.finish"];
  writeFileSync(join(toyHome, "hooks.json"), JSON.stringify(Object.fromEntries(hooks.map(event => [event, [process.execPath, translator, event, wrapper, "toy"]]))));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    const added = await run([process.execPath, cli, "harness", "add", manifest]);
    expect(added.code).toBe(0);
    expect(existsSync(join(home, "harnesses/toy.json"))).toBe(true);
    const first = await run([process.execPath, toy, "-p", "run `echo NONCE1234` then reply NONCE1234-DONE"]);
    expect(first.code).toBe(0);
    const native = /session (toy-[a-f0-9]{12})/.exec(first.stdout)?.[1];
    expect(native).toBeDefined();
    const id = `toy:${native}`;
    const spoolText = () => readdirSync(spool).sort().map(file => readFileSync(join(spool, file), "utf8")).join("");
    const captured = spoolText();
    const source = join(root, "captured.jsonl");
    writeFileSync(source, captured);
    const lines = captured.trimEnd().split("\n");
    expect(lines).toHaveLength(6);
    expect(lines.every(line => !JSON.parse(line).tmux)).toBe(true);
    expect(reloadRegistry(home)).toEqual([]);
    db = openDb(join(root, "test.db")); migrate(db);
    const store = createStore(db), incremental = join(replaySpool, "fixture.jsonl");
    writeFileSync(incremental, "");
    const statuses: (string | undefined)[] = [];
    for (const line of lines) {
      appendFileSync(incremental, `${line}\n`);
      expect(ingestOnce(store, replaySpool).applied).toBe(1);
      statuses.push(store.getSession(id)?.status);
    }
    expect(statuses).toEqual(["idle", "working", "working", "working", "waiting_for_input", "ended"]);
    const sessions = store.listSessions({ all: true });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionId: id, harness: "toy", cwd: realpathSync(work), status: "ended" });
    expect(descriptorFor("toy").label).toBe("Toy Agent");
    const events = store.eventsFor(id, 100).reverse().map(event => {
      if (!isRecord(event.payload)) throw new Error("Expected event payload object");
      return { ...event, payload: event.payload };
    });
    expect(events.map(event => event.event)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]);
    const [, prompt, pre, post, stop] = events;
    expect(prompt!.payload.prompt).toContain("NONCE1234");
    expect(prompt!.payload.prompt_id).toBeTruthy();
    expect(pre!.payload).toMatchObject({ tool_name: "Bash", tool_input: { command: "echo NONCE1234" }, prompt_id: prompt!.payload.prompt_id });
    expect(pre!.payload.tool_use_id).toBeTruthy();
    expect(post!.payload).toMatchObject({ tool_name: "Bash", tool_use_id: pre!.payload.tool_use_id, prompt_id: prompt!.payload.prompt_id });
    expect(post!.payload.tool_output).toContain("NONCE1234");
    expect(stop!.payload).toMatchObject({ prompt_id: prompt!.payload.prompt_id, last_assistant_message: "NONCE1234-DONE" });
    const turn = lastTurns(events, 1);
    expect(turn.promptIds).toHaveLength(1);
    const promptId = prompt!.payload.prompt_id;
    if (typeof promptId !== "string") throw new Error("Expected prompt id");
    expect(turn.promptIds[0]).toBe(promptId);
    expect(turn.events.map(event => event.event)).toEqual(["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]);
    const replay = await run([process.execPath, cli, "harness", "verify", "toy", "--replay", source]);
    expect(replay.code).toBe(0);
    expect(replay.stdout).toContain("Fixture check");
    expect(replay.stdout).not.toContain("onboarded");
    const bad = join(root, "missing-stop.jsonl");
    writeFileSync(bad, lines.filter(line => JSON.parse(line).payload.hook_event_name !== "Stop").join("\n") + "\n");
    const negative = await run([process.execPath, cli, "harness", "verify", "toy", "--replay", bad]);
    expect(negative.code).toBe(1);
    expect(negative.stdout).toContain("Reply and waiting status captured");
    const resumed = await run([process.execPath, toy, "--resume", native!, "-p", "reply SECOND-DONE"]);
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain(`session ${native}`);
    const resumedLines = spoolText().trimEnd().split("\n").slice(lines.length);
    expect(resumedLines).toHaveLength(4);
    for (const line of resumedLines) { appendFileSync(incremental, `${line}\n`); expect(ingestOnce(store, replaySpool).applied).toBe(1); }
    expect(store.listSessions({ all: true })).toHaveLength(1);
    const all = store.eventsFor(id, 100).reverse().map(event => {
      if (!isRecord(event.payload)) throw new Error("Expected event payload object");
      return { ...event, payload: event.payload };
    });
    expect(all.filter(event => event.event === "SessionStart").map(event => event.payload.source)).toEqual(["startup", "resume"]);
    expect(lastTurns(all, 2).promptIds).toHaveLength(2);
    expect(all.at(-2)?.payload.last_assistant_message).toBe("SECOND-DONE");
    const before = spoolText();
    for (const [event, input] of [["unknown", JSON.stringify({ sessionId: native })], ["turn.start", "not json"]]) {
      const result = await run([process.execPath, translator, event!, wrapper, "toy"], input);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
    }
    expect(spoolText()).toBe(before);
  } finally {
    db?.close();
    reloadRegistry(join(root, "empty-registry"));
    rmSync(root, { recursive: true, force: true });
  }
}, { timeout: 60_000 });
