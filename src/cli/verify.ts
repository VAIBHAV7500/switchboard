import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isBuiltinHarness, isValidHarnessId } from "../core/harnesses";
import { loadOrCreateConfig } from "../core/config";
import { appPaths } from "../core/paths";
import type { SessionState } from "../core/types";
import { loadRegistry } from "../harness/registry";
import { parseManifest } from "../harness/manifest/schema";
import type { LaunchResult } from "../server/launcher";
import type { TimelineEvent } from "../server/timeline";
import { verifyChecks } from "./verify-checks";
import { replayVerify } from "./verify-replay";

export interface VerifyDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  print: (line: string) => void;
  tmuxAvailable: () => boolean;
  config: () => { port: number; token: string };
  nonce: () => string;
  cwd: () => string;
}

export function realVerifyDeps(): VerifyDeps {
  return {
    fetch, sleep: ms => Bun.sleep(ms), now: Date.now, print: console.log,
    tmuxAvailable: () => !!Bun.which("tmux"),
    config: () => loadOrCreateConfig(appPaths().config, process.env, false),
    nonce: () => randomBytes(4).toString("hex"), cwd: process.cwd,
  };
}

export async function verifyCommand(args: string[], home: string, deps: VerifyDeps = realVerifyDeps()): Promise<number> {
  const [id, ...options] = args;
  let timeout = 300, replay: string | undefined;
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (option === "--timeout" && options[i + 1] !== undefined) timeout = Number(options[++i]);
    else if (option === "--replay" && options[i + 1] !== undefined) replay = options[++i];
    else { deps.print("Usage: sb harness verify <id> [--timeout <seconds> | --replay <file>]"); return 2; }
  }
  if (!id || !isValidHarnessId(id) || !Number.isFinite(timeout) || timeout <= 0 || (replay && options.includes("--timeout"))) {
    deps.print("Usage: sb harness verify <id> [--timeout <seconds> | --replay <file>]"); return 2;
  }
  if (isBuiltinHarness(id)) { deps.print(`${id} is built in.`); return 0; }
  const adapter = loadRegistry(home).adapters[id];
  if (!adapter) { deps.print(`Unknown harness: ${id}`); return 2; }
  if (replay) return replayVerify(id, home, replay, deps.print);
  const parsed = parseManifest(readFileSync(join(home, "harnesses", `${id}.json`), "utf8"));
  if (!parsed.ok) { deps.print(`Invalid manifest: ${id}`); return 1; }
  const manifest = parsed.manifest;
  let config: { port: number; token: string };
  try { config = deps.config(); } catch { deps.print("Switchboard server is not healthy; start it with `sb start`."); return 1; }
  const base = `http://127.0.0.1:${config.port}`;
  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await deps.fetch(base + path, { ...init, headers: { Authorization: `Bearer ${config.token}`, Origin: base, ...(init.body ? { "Content-Type": "application/json" } : {}) }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json() as T;
  };
  try {
    const health = await request<{ ok?: boolean; version?: unknown }>("/api/health");
    if (health.ok !== true || typeof health.version !== "string") throw new Error("unhealthy");
  } catch { deps.print("Switchboard server is not healthy; start it with `sb start`."); return 1; }
  if (manifest.launch && !deps.tmuxAvailable()) {
    deps.print("✗ launch: not verified — install tmux and try again");
    deps.print("✗ resume: not verified — install tmux and try again");
    return 1;
  }
  const nonce = deps.nonce();
  const startedAt = new Date(deps.now()).toISOString();
  const deadline = deps.now() + timeout * 1000;
  let launch: LaunchResult | undefined;
  const attach = (result: LaunchResult) => deps.print(`tmux -S ${result.socket} attach -t ${result.session}`);
  try {
    if (manifest.launch) {
      launch = await request<LaunchResult>("/api/sessions", { method: "POST", body: JSON.stringify({ name: `verify-${nonce}`, dir: deps.cwd(), harness: id }) });
      deps.print("✓ launch"); attach(launch);
    } else deps.print(`start ${manifest.label} yourself`);
    deps.print(`Send this prompt: run \`echo ${nonce}\` then reply ${nonce}-DONE`);
    deps.print("Send it, wait for the reply, then exit the harness.");
    let session: SessionState | undefined;
    let events: TimelineEvent[] = [];
    let waitingObserved = false;
    // Liveness drops the pid once the process exits after SessionEnd, so remember that it was seen.
    let pidSeen = false;
    const printed = new Set<string>();
    let checks = verifyChecks({ session, events, harness: id, startedAt, nonce, waitingObserved });
    while (deps.now() < deadline) {
      const snapshot = await request<{ sessions: SessionState[] }>("/api/sessions?all=1");
      const candidates = snapshot.sessions.filter(s => s.harness === id && s.startedAt >= startedAt);
      candidates.sort((a, b) => Number(!!launch && b.tmuxPane === launch.pane && b.tmuxSocket === launch.socket) - Number(!!launch && a.tmuxPane === launch.pane && a.tmuxSocket === launch.socket));
      let selected: { session: SessionState; events: TimelineEvent[] } | undefined;
      for (const candidate of candidates) {
        const candidateEvents = (await request<{ events: TimelineEvent[] }>(`/api/sessions/${encodeURIComponent(candidate.sessionId)}/timeline?limit=500`)).events.slice().sort((a, b) => a.ts.localeCompare(b.ts) || a.id - b.id);
        const choice = { session: candidate, events: candidateEvents };
        selected ??= choice;
        if (candidateEvents.some(event => event.event === "UserPromptSubmit" && typeof event.payload.prompt === "string" && event.payload.prompt.includes(nonce))) { selected = choice; break; }
      }
      if (selected) {
        if (session?.sessionId !== selected.session.sessionId) { waitingObserved = false; pidSeen = false; }
        session = selected.session;
        pidSeen ||= !!session.pid;
        events = selected.events;
        if (session.status === "waiting_for_input" && verifyChecks({ session, events, harness: id, startedAt, nonce, waitingObserved: true }).find(check => check.id === "reply")?.ok) waitingObserved = true;
      }
      checks = verifyChecks({ session, events, harness: id, startedAt, nonce, waitingObserved });
      for (const check of checks) if (check.ok && !printed.has(check.id)) { deps.print(`✓ ${check.label}`); printed.add(check.id); }
      if (checks.every(check => check.ok) && (!launch || pidSeen)) break;
      await deps.sleep(1000);
    }
    const failed = checks.filter(check => !check.ok);
    const missingPid = !!launch && !pidSeen;
    if (missingPid) deps.print("✗ process identity: check that the launched process identity reaches the server");
    else if (launch) deps.print("✓ process identity");
    else deps.print("! no process identity (sessions started outside Switchboard end on SessionEnd or go stale)");
    if (failed.length || missingPid) {
      for (const check of failed) deps.print(`✗ ${check.label}: ${check.hint}`);
      deps.print(`timed out waiting for ${checks.find(check => !check.ok)?.label ?? "process identity"}`);
      return 1;
    }
    if (manifest.launch?.resumeArgs) {
      const existingEventIds = new Set(events.map(event => event.id));
      const resumeStartedAt = new Date(deps.now()).toISOString();
      const resumed = await request<LaunchResult>(`/api/sessions/${encodeURIComponent(session!.sessionId)}/resume`, { method: "POST" });
      attach(resumed);
      let active = false, ended = false;
      while (deps.now() < deadline) {
        const result = await request<{ session: SessionState }>(`/api/sessions/${encodeURIComponent(session!.sessionId)}`);
        const timeline = await request<{ events: TimelineEvent[] }>(`/api/sessions/${encodeURIComponent(session!.sessionId)}/timeline?limit=500`);
        const hasStart = timeline.events.some(event => event.event === "SessionStart" && !existingEventIds.has(event.id) && event.ts >= resumeStartedAt);
        if (result.session.sessionId === session!.sessionId && result.session.status !== "ended" && hasStart) {
          if (!active) deps.print("✓ resumed same session; exit the harness again.");
          active = true;
        } else if (active && result.session.sessionId === session!.sessionId && result.session.status === "ended") { ended = true; break; }
        await deps.sleep(1000);
      }
      if (!ended) { deps.print(`✗ resume: ${active ? "send SessionEnd when the resumed session closes" : "send SessionStart for the same session id"}`); deps.print(`timed out waiting for ${active ? "resumed session to end" : "resumed session start"}`); return 1; }
      deps.print("✓ resumed session ended");
    } else deps.print("! resume: not declared");
    deps.print(`${manifest.label} is onboarded.`);
    return 0;
  } catch (error) { deps.print(`✗ verification failed: ${error instanceof Error ? error.message : String(error)}; check the server and try again`); return 1; }
}
