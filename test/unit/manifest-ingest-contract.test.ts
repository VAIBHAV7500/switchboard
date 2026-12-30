import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reloadRegistry } from "../../src/harness/registry";
import { createStore, migrate, openDb } from "../../src/server/db";
import { ingestOnce } from "../../src/server/ingest";
import { buildTurns } from "../../web/lib/turns";
import { at, tmp } from "../helpers";

test("manifest events are isolated, filtered, and form a complete activity turn", () => {
  const home = tmp();
  const dir = join(home, "harnesses");
  const spool = join(home, "spool");
  mkdirSync(dir);
  mkdirSync(spool);
  for (const id of ["alpha", "bravo"]) writeFileSync(join(dir, `${id}.json`), JSON.stringify({ protocol: 1, id, label: id }));
  const db = openDb(join(home, "db.sqlite"));
  try {
    expect(reloadRegistry(home)).toEqual([]);
    migrate(db);
    const store = createStore(db);
    const file = join(spool, "events.jsonl");
    const event = (harness: string, name: string, second: number, fields: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ts: at(second), harness, payload: { session_id: "same", hook_event_name: name, ...fields } }) + "\n";
    const ingest = () => ingestOnce(store, spool, { gitBranch: () => undefined });
    writeFileSync(file, event("alpha", "SessionStart", 1, { cwd: "/tmp", transcript_path: "/tmp/untrusted" }) + event("bravo", "SessionStart", 2, { cwd: "/tmp" }) + event("alpha", "InvalidEvent", 3) + event("alpha", "SessionStart", 4, { session_id: "bad id", cwd: "/tmp" }));
    ingest();
    expect(store.getSession("alpha:same")).toMatchObject({ harness: "alpha", status: "idle" });
    expect(store.getSession("bravo:same")).toMatchObject({ harness: "bravo", status: "idle" });
    expect(store.getSession("alpha:bad id")).toBeUndefined();
    expect(store.getSession("alpha:same")?.transcriptPath).toBeUndefined();
    expect(store.eventsFor("alpha:same", 20)).toHaveLength(1);
    expect(store.eventsFor("alpha:same", 20)[0]!.payload).not.toHaveProperty("transcript_path");

    appendFileSync(file, event("alpha", "UserPromptSubmit", 5, { prompt: "run echo", prompt_id: "turn-1" }));
    ingest();
    expect(store.getSession("alpha:same")?.status).toBe("working");
    appendFileSync(file, event("alpha", "PreToolUse", 6, { prompt_id: "turn-1", tool_name: "Bash", tool_use_id: "tool-1", tool_input: { command: "echo hello" } }) + event("alpha", "PostToolUse", 7, { prompt_id: "turn-1", tool_name: "Bash", tool_use_id: "tool-1", tool_response: "hello" }) + event("alpha", "Stop", 8, { prompt_id: "turn-1", last_assistant_message: "Done." }));
    ingest();
    expect(store.getSession("alpha:same")?.status).toBe("waiting_for_input");
    const turns = buildTurns(store.eventsFor("alpha:same", 20), true);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ id: "turn-1", prompt: "run echo", reply: "Done.", status: "done" });
    expect(turns[0]!.steps).toHaveLength(1);
    expect(turns[0]!.steps[0]).toMatchObject({ kind: "shell", name: "Bash", status: "ok" });
    appendFileSync(file, event("alpha", "SessionEnd", 9));
    ingest();
    expect(store.getSession("alpha:same")?.status).toBe("ended");
    expect(store.getSession("bravo:same")?.status).toBe("idle");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
    reloadRegistry(home);
  }
});
