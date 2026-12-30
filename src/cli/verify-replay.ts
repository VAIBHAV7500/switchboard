import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../core/json";
import { isManifestHarness, reloadRegistry } from "../harness/registry";
import { createStore, migrate, openDb } from "../server/db";
import { ingestOnce, parseRecord } from "../server/ingest";
import { lastTurns, type TimelineEvent } from "../server/timeline";
import { verifyChecks } from "./verify-checks";

/** Replay an existing spool without reading or mutating the user's database or spool. */
export async function replayVerify(id: string, home: string, file: string, print: (line: string) => void): Promise<number> {
  let dir: string | undefined;
  let db: ReturnType<typeof openDb> | undefined;
  try {
    if (!isManifestHarness(id)) throw new Error(`Invalid custom harness: ${id}`);
    const fixture = readFileSync(file, "utf8");
    const lines = fixture.split("\n");
    if (lines.pop() !== "") throw new Error("Fixture has an incomplete trailing line");
    const records = lines.filter(line => line.trim()).map(line => parseRecord(line));
    if (!records.length || records.some(record => !record)) throw new Error("Fixture contains invalid spool records");
    const prompt = records.find(record => record?.harness === id && isRecord(record.payload) && record.payload.hook_event_name === "UserPromptSubmit" && typeof record.payload.prompt === "string" && /run `echo (\S+)`/.test(record.payload.prompt));
    const payload = prompt && isRecord(prompt.payload) ? prompt.payload : undefined;
    const nativeId = typeof payload?.session_id === "string" ? payload.session_id : undefined;
    const nonce = typeof payload?.prompt === "string" ? /run `echo (\S+)`/.exec(payload.prompt)?.[1] : undefined;
    if (!nativeId || !nonce) throw new Error("Fixture has no verification prompt for this harness");
    dir = mkdtempSync(join(tmpdir(), "sb-verify-"));
    const harnesses = join(dir, "harnesses"), spool = join(dir, "spool");
    mkdirSync(harnesses); mkdirSync(spool);
    copyFileSync(join(home, "harnesses", `${id}.json`), join(harnesses, `${id}.json`));
    const errors = reloadRegistry(dir);
    if (errors.length) throw new Error(`Invalid manifest: ${errors[0]!.errors.join(", ")}`);
    db = openDb(join(dir, "switchboard.db")); migrate(db);
    const store = createStore(db), spoolFile = join(spool, "fixture.jsonl"), sessionId = `${id}:${nativeId}`;
    writeFileSync(spoolFile, "");
    const waitingPromptIds = new Set<string>();
    for (const line of lines) {
      appendFileSync(spoolFile, `${line}\n`);
      ingestOnce(store, spool, { gitBranch: () => undefined });
      const record = parseRecord(line);
      if (record?.harness === id && isRecord(record.payload) && record.payload.session_id === nativeId && record.payload.hook_event_name === "Stop" && store.getSession(sessionId)?.status === "waiting_for_input") {
        const stop = store.eventsFor(sessionId, 1)[0];
        if (stop?.event === "Stop" && isRecord(stop.payload) && typeof stop.payload.prompt_id === "string") waitingPromptIds.add(stop.payload.prompt_id);
      }
    }
    const session = store.getSession(sessionId);
    const all = store.eventsFor(sessionId, 100000).reverse().filter((event): event is typeof event & { payload: Record<string, unknown> } => isRecord(event.payload));
    const promptEvent = all.find(event => event.event === "UserPromptSubmit" && typeof event.payload.prompt === "string" && /run `echo (\S+)`/.exec(event.payload.prompt)?.[1] === nonce);
    const promptId = typeof promptEvent?.payload.prompt_id === "string" ? promptEvent.payload.prompt_id : undefined;
    const turnCount = new Set(all.map(event => event.payload.prompt_id).filter(id => typeof id === "string")).size;
    const turn = lastTurns(all, turnCount).events.filter(event => event.payload.prompt_id === promptId);
    const ids = new Set(turn.map(event => event.id));
    const waitingObserved = promptId !== undefined && waitingPromptIds.has(promptId);
    const events: TimelineEvent[] = all.filter(event => ids.has(event.id) || event.event === "SessionStart" || event.event === "SessionEnd");
    const checks = verifyChecks({ session, events, harness: id, startedAt: session?.startedAt ?? "", nonce, waitingObserved });
    print(`Fixture check: ${file}`);
    print("Replay does not check launch, resume, or PID detection.");
    for (const check of checks) print(`${check.ok ? "✓" : "✗"} ${check.label}${check.ok ? "" : ` — ${check.hint}`}`);
    return checks.every(check => check.ok) ? 0 : 1;
  } catch (error) {
    print(`Replay failed: ${(error as Error).message}`);
    return 1;
  } finally {
    db?.close();
    reloadRegistry(home);
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
