import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_NAME_MAX } from "../../src/core/story";
import { MAX_ATTACHMENT_BYTES } from "../../src/server/attachments";
import { applyBinding } from "../../src/server/bindings";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { createServer, MAX_BODY_BYTES, MAX_TERMINALS, type AppServer, type HttpDeps } from "../../src/server/http";
import { LaunchError, type LaunchRequest, type LaunchResult } from "../../src/server/launcher";
import type { OpenTerminal, OpenTerminalOptions, TerminalHandle } from "../../src/server/terminal";
import { typeMessage, typingProblem } from "../../src/server/session-input";
import { MAX_INPUT_CHARS, type TmuxRun } from "../../src/server/tmux";
import { BunWebSocket, session, signedIn, tmp } from "../helpers";

const TOKEN = "d".repeat(64);
let SIGN_IN = "";
const SESSION_ID = "0f8e2c4a-1b2c-4d5e-8f90-123456789abc";
const sockPath = join(tmp("sbhttpt-"), "t.sock");
const listener = Bun.listen({ unix: sockPath, socket: { data() {} } });
afterAll(() => listener.stop(true));

interface FakeTerm {
  opts: OpenTerminalOptions;
  writes: Array<string | Uint8Array>;
  resizes: Array<[number, number]>;
  closed: boolean;
}

let server: AppServer;
let store: Store;
let terms: FakeTerm[];
let terminals: Set<TerminalHandle>;
let launches: LaunchRequest[];
let launchImpl: (req: LaunchRequest) => LaunchResult;
let runCalls: string[][];
let openFails: boolean;

const fakeOpen: OpenTerminal = (opts) => {
  if (openFails) throw new Error("spawn failed");
  const t: FakeTerm = { opts, writes: [], resizes: [], closed: false };
  terms.push(t);
  return { write: (d) => t.writes.push(d), resize: (c, r) => t.resizes.push([c, r]), close: () => void (t.closed = true) };
};
const fakeRun: TmuxRun = (args) => {
  runCalls.push(args);
  return args.includes("%3") ? { code: 0, stdout: "work\t@2\n", stderr: "" } : { code: 1, stdout: "", stderr: "can't find pane" };
};
const launched = (over: Partial<LaunchResult> = {}): LaunchResult => ({ session: "sb-demo", pane: "%3", socket: sockPath, pid: 4242, dir: "/work/repo", ...over });

function start(over: Partial<HttpDeps> = {}) {
  server = createServer({
    store,
    token: TOKEN,
    port: 0,
    version: "t",
    terminal: { run: fakeRun, open: fakeOpen, env: { TERM: "xterm-256color" } },
    terminals,
    launch: (req) => (launches.push(req), launchImpl(req)),
    ...over,
  });
}

const base = () => `http://127.0.0.1:${server.port}`;
const headers = (extra: Record<string, string> = {}) => ({ Origin: base(), Authorization: `Bearer ${SIGN_IN}`, ...extra });
const termPath = (id: string, query = "") => `/api/sessions/${encodeURIComponent(id)}/terminal${query}`;

async function until<T>(fn: () => T | undefined | false, timeoutMs = 2000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(10);
  }
  return undefined;
}

interface OpenedWs {
  ws: WebSocket;
  received: Uint8Array[];
  /** Text frames from the server (control messages). */
  texts: string[];
  closed: Promise<{ code: number; reason: string }>;
}

function openWs(path: string): Promise<OpenedWs> {
  const ws = new BunWebSocket(`ws://127.0.0.1:${server.port}${path}`, { headers: headers() });
  ws.binaryType = "arraybuffer";
  const received: Uint8Array[] = [];
  const texts: string[] = [];
  ws.onmessage = (e) => (typeof e.data === "string" ? texts.push(e.data) : received.push(new Uint8Array(e.data as ArrayBuffer)));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => (ws.onclose = (e) => resolve({ code: e.code, reason: e.reason })));
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ ws, received, texts, closed });
    ws.onerror = () => reject(new Error("ws failed"));
  });
}

beforeEach(() => {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  store = createStore(db);
  SIGN_IN = signedIn(store);
  terms = [];
  terminals = new Set();
  launches = [];
  launchImpl = () => launched();
  runCalls = [];
  openFails = false;
  store.putSession(session({ sessionId: "live", status: "working", tmuxSocket: sockPath, tmuxPane: "%3" }));
  store.putSession(session({ sessionId: "gone-pane", status: "working", tmuxSocket: sockPath, tmuxPane: "%99" }));
  store.putSession(session({ sessionId: "plain", status: "working" }));
  store.putSession(session({ sessionId: "badpane", status: "working", tmuxSocket: sockPath, tmuxPane: "%3;kill-server" }));
  store.putSession(session({ sessionId: "nosock", status: "working", tmuxSocket: "/tmp/definitely-missing.sock", tmuxPane: "%3" }));
  store.putSession(session({ sessionId: SESSION_ID, status: "ended", endedAt: new Date().toISOString(), cwd: "/work/repo", tmuxSocket: sockPath, tmuxPane: "%1" }));
  start();
});

afterEach(() => server.stop(true));

test("non-transcript harnesses cannot expose a stored Claude transcript through artifact routes", async () => {
  const path = join(tmp(), "fake.jsonl");
  writeFileSync(path, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/tmp/probe.md" } }] } }) + "\n");
  store.putSession(session({ sessionId: "codex-gate", harness: "codex", transcriptPath: path }));
  const artifacts = await fetch(`${base()}/api/sessions/codex-gate/artifacts`, { headers: headers() });
  expect(await artifacts.json()).toEqual({ artifacts: [] });
  const document = await fetch(`${base()}/api/sessions/codex-gate/document?path=${encodeURIComponent("/tmp/probe.md")}`, { headers: headers() });
  expect(document.status).toBe(404);
});

describe("terminal websocket: who may connect", () => {
  test("a stale binding cannot open a terminal", async () => {
    store.putSession(session({ sessionId: "bound", harness: "opencode", status: "working", pid: 4242, tmuxSocket: sockPath, tmuxPane: "%3", binding: { tuiId: "old", generation: 1 } }));
    const res = await fetch(`${base()}${termPath("bound")}`, { headers: headers() });
    expect(res.status).toBe(409);
    expect(runCalls).toEqual([]);
  });
  test("needs a sign-in (not ?token=) and a same-origin Origin", async () => {
    expect((await fetch(`${base()}${termPath("live")}`, { headers: { Origin: base() } })).status).toBe(401);
    expect((await fetch(`${base()}${termPath("live", `?token=${TOKEN}`)}`, { headers: { Origin: base() } })).status).toBe(401);
    expect((await fetch(`${base()}${termPath("live")}`, { headers: { Authorization: `Bearer ${SIGN_IN}` } })).status).toBe(403);
    expect((await fetch(`${base()}${termPath("live")}`, { headers: headers({ Origin: "http://evil.example" }) })).status).toBe(403);
    expect((await fetch(`${base()}${termPath("live")}`, { headers: headers({ Host: "evil.example" }) })).status).toBe(403);
  });

  test("only live tmux sessions with a valid pane and an owned socket; refusals never touch tmux", async () => {
    const refusal = async (id: string) => {
      const res = await fetch(`${base()}${termPath(id)}`, { headers: headers() });
      return `${res.status} ${((await res.json()) as { error: string }).error}`;
    };
    expect(await refusal("unknown")).toBe("404 not found");
    expect(await refusal(SESSION_ID)).toBe("409 the session has ended");
    expect(await refusal("plain")).toBe("409 the session is not running in tmux");
    expect(await refusal("badpane")).toBe("400 invalid tmux pane");
    expect(await refusal("nosock")).toBe("409 tmux socket rejected (missing)");
    expect((await fetch(`${base()}/api/sessions/%E0%A4/terminal`, { headers: headers() })).status).toBe(404);
    expect(runCalls).toEqual([]);
    expect(terms).toEqual([]);
  });

  test("a valid session without a WebSocket upgrade gets 400 'upgrade failed', not a pane error", async () => {
    const res = await fetch(`${base()}${termPath("live")}`, { headers: headers() });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("websocket upgrade failed");
  });

  test("a socket owned by someone else is refused", async () => {
    server.stop(true);
    start({ terminal: { run: fakeRun, open: fakeOpen, env: {}, uid: process.getuid!() + 1 } });
    const res = await fetch(`${base()}${termPath("live")}`, { headers: headers() });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("not-owner");
  });

  test("at most MAX_TERMINALS at once, and 501 without terminal support", async () => {
    for (let i = 0; i < MAX_TERMINALS; i++) terminals.add({ write() {}, resize() {}, close() {} });
    expect((await fetch(`${base()}${termPath("live")}`, { headers: headers() })).status).toBe(429);
    server.stop(true);
    start({ terminal: undefined });
    expect((await fetch(`${base()}${termPath("live")}`, { headers: headers() })).status).toBe(501);
  });
});

describe("launch terminal (/api/launches/:name/terminal): the same guards as a session terminal", () => {
  const LAUNCH_PATH = "/api/launches/sb-demo/terminal";
  async function launchDemo(): Promise<void> {
    const res = await fetch(`${base()}/api/sessions`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify({ name: "demo", dir: "/w" }) });
    expect(res.status).toBe(201);
  }

  test("needs a sign-in (not ?token=), a same-origin Origin and an allowed Host", async () => {
    await launchDemo();
    expect((await fetch(`${base()}${LAUNCH_PATH}`, { headers: { Origin: base() } })).status).toBe(401);
    expect((await fetch(`${base()}${LAUNCH_PATH}?token=${TOKEN}`, { headers: { Origin: base() } })).status).toBe(401);
    expect((await fetch(`${base()}${LAUNCH_PATH}`, { headers: { Authorization: `Bearer ${SIGN_IN}` } })).status).toBe(403);
    expect((await fetch(`${base()}${LAUNCH_PATH}`, { headers: headers({ Origin: "http://evil.example" }) })).status).toBe(403);
    expect((await fetch(`${base()}${LAUNCH_PATH}`, { headers: headers({ Host: "evil.example" }) })).status).toBe(403);
    expect(runCalls).toEqual([]);
  });

  test("validates the launched pane and socket owner, and counts toward the terminal cap", async () => {
    launchImpl = () => launched({ session: "sb-bad", pane: "%3;kill-server" });
    await fetch(`${base()}/api/sessions`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify({ name: "bad", dir: "/w" }) });
    const bad = await fetch(`${base()}/api/launches/sb-bad/terminal`, { headers: headers() });
    expect(`${bad.status} ${((await bad.json()) as { error: string }).error}`).toBe("400 invalid tmux pane");
    launchImpl = () => launched();
    await launchDemo();
    for (let i = 0; i < MAX_TERMINALS; i++) terminals.add({ write() {}, resize() {}, close() {} });
    expect((await fetch(`${base()}${LAUNCH_PATH}`, { headers: headers() })).status).toBe(429);
    terminals.clear();
    server.stop(true);
    start({ terminal: { run: fakeRun, open: fakeOpen, env: {}, uid: process.getuid!() + 1 } });
    await launchDemo();
    const res = await fetch(`${base()}${LAUNCH_PATH}`, { headers: headers() });
    expect(`${res.status} ${((await res.json()) as { error: string }).error}`).toBe("409 tmux socket rejected (not-owner)");
    expect(runCalls).toEqual([]);
  });

  test("a launch for a known read-only pane discards keystrokes, even beside a typeable session on the same pane", async () => {
    await launchDemo();
    store.putSession(session({ sessionId: "toy", harness: "toy", status: "working", tmuxSocket: sockPath, tmuxPane: "%3" }));
    const { ws } = await openWs(LAUNCH_PATH);
    const t = await until(() => terms[0]);
    ws.send(new TextEncoder().encode("hello"));
    ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 25 }));
    expect(await until(() => t!.resizes.length === 1)).toBe(true);
    expect(t!.writes).toEqual([]);
    ws.close();
  });

  test("a launch becomes read-only when its session is discovered (after the recheck interval)", async () => {
    store.putSession({ ...store.getSession("live")!, status: "ended" });
    await launchDemo();
    const { ws } = await openWs(LAUNCH_PATH);
    const t = await until(() => terms[0]);
    ws.send(new TextEncoder().encode("before"));
    expect(await until(() => t!.writes.length === 1)).toBe(true);
    store.putSession(session({ sessionId: "toy", harness: "toy", status: "working", tmuxSocket: sockPath, tmuxPane: "%3" }));
    setSystemTime(new Date(Date.now() + 3000));
    try {
      ws.send(new TextEncoder().encode("after"));
      ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 25 }));
      expect(await until(() => t!.resizes.length === 1)).toBe(true);
      expect(t!.writes).toHaveLength(1);
    } finally {
      setSystemTime();
    }
    ws.close();
  });
});

describe("terminal websocket: bridging", () => {
  test("unknown harness terminals discard keystrokes but accept resizes", async () => {
    store.putSession(session({ sessionId: "toy", harness: "toy", status: "working", tmuxSocket: sockPath, tmuxPane: "%3" }));
    const { ws } = await openWs(termPath("toy"));
    const t = await until(() => terms[0]);
    ws.send(new TextEncoder().encode("hello"));
    ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 25 }));
    expect(await until(() => t!.resizes.length === 1)).toBe(true);
    expect(t!.writes).toEqual([]);
    expect(t!.resizes).toEqual([[90, 25]]);
    ws.close();
  });

  test("typing checks harness capabilities before inspecting tmux", () => {
    store.putSession(session({ sessionId: "toy", harness: "toy", status: "working", tmuxSocket: sockPath, tmuxPane: "%3" }));
    const target = { sock: sockPath, pane: "%3", label: "toy" };
    const terminal = { run: () => ({ code: 0, stdout: "0", stderr: "" }) };
    expect(typingProblem({ store, terminal }, "toy", target)).toEqual({ status: 409, error: "toy (unregistered) sessions do not accept input from Switchboard" });
    expect(typingProblem({ store, terminal }, "live", target)).toBeUndefined();
  });

  test("spawns a grouped tmux client at the requested size and relays bytes both ways", async () => {
    const { ws, received } = await openWs(termPath("live", "?cols=120&rows=5000"));
    const t = await until(() => terms[0]);
    expect(t?.opts.argv.slice(0, 8)).toEqual(["tmux", "-S", sockPath, "new-session", "-t", "=work", "-s", t?.opts.argv[7] ?? ""]);
    expect(t?.opts.argv[7]).toMatch(/^sbweb-/);
    expect(t?.opts.argv).toContain("active-pane");
    expect(t?.opts.argv).not.toContain("ignore-size");
    expect([t?.opts.cols, t?.opts.rows]).toEqual([120, 1000]);
    expect(terminals.size).toBe(1);

    t?.opts.onData(new TextEncoder().encode("hello from tmux"));
    expect(await until(() => received.length > 0)).toBe(true);
    expect(new TextDecoder().decode(received[0])).toBe("hello from tmux");

    ws.send(new TextEncoder().encode("ls\r"));
    ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 25 }));
    ws.send(JSON.stringify({ type: "resize", cols: "x", rows: -1 }));
    ws.send("garbage");
    expect(await until(() => t!.writes.length === 1 && t!.resizes.length === 2)).toBe(true);
    expect(new TextDecoder().decode(t!.writes[0] as Uint8Array)).toBe("ls\r");
    expect(t!.resizes).toEqual([[90, 25], [90, 2]]);
  });

  test("defaults to 80x24 and sends no control frames or client polls", async () => {
    const { ws, texts } = await openWs(termPath("live"));
    const t = await until(() => terms[0]);
    expect([t?.opts.cols, t?.opts.rows]).toEqual([80, 24]);
    ws.send("garbage");
    ws.send(JSON.stringify({ type: "other", cols: 20, rows: 20 }));
    await Bun.sleep(100);
    expect(t?.resizes).toEqual([]);
    expect(texts).toEqual([]);
    expect(runCalls.some((call) => call.includes("list-clients"))).toBe(false);
    ws.close();
  });

  test("closing the browser detaches tmux; tmux exiting closes the browser with 1000", async () => {
    const a = await openWs(termPath("live"));
    const ta = await until(() => terms[0]);
    a.ws.close();
    expect(await until(() => ta!.closed)).toBe(true);
    expect(terminals.size).toBe(0);

    const b = await openWs(termPath("live"));
    const tb = await until(() => terms[1]);
    tb!.opts.onExit(0);
    expect(await b.closed).toEqual({ code: 1000, reason: "terminal ended (tmux exit 0)" });
  });

  test("a PTY that fails to start closes the socket with 1011 and is not counted", async () => {
    openFails = true;
    const { closed } = await openWs(termPath("live"));
    expect(await closed).toEqual({ code: 1011, reason: "could not start the terminal" });
    expect(terminals.size).toBe(0);
  });

  test("a pane that vanished closes the socket with 1011", async () => {
    const { closed } = await openWs(termPath("gone-pane"));
    expect(await closed).toEqual({ code: 1011, reason: "tmux pane not found" });
    expect(terms).toHaveLength(0);
  });
});

describe("launching", () => {
  const post = (path: string, body?: string, extra: Record<string, string> = {}) =>
    fetch(`${base()}${path}`, { method: "POST", headers: headers({ "Content-Type": "application/json", ...extra }), ...(body === undefined ? {} : { body }) });

  test("POST /api/sessions: the name is optional; missing, empty or blank gets a random 8-hex name; a given one is kept", async () => {
    for (const body of [{ dir: "~/repo" }, { name: "", dir: "~/repo" }, { name: "   ", dir: "~/repo" }]) {
      launches.length = 0;
      expect((await post("/api/sessions", JSON.stringify(body))).status).toBe(201);
      expect(launches).toHaveLength(1);
      expect(launches[0]?.name).toMatch(/^[0-9a-f]{8}$/);
      expect(launches[0]?.dir).toBe("~/repo");
    }
    launches.length = 0;
    await post("/api/sessions", JSON.stringify({ name: "demo", dir: "~/repo" }));
    expect(launches[0]?.name).toBe("demo");
  });

  test("reports installed harnesses and rejects unknown or missing binaries", async () => {
    server.stop(true);
    start({ bins: { claude: "/bin/claude" } });
    const response = await fetch(`${base()}/api/harnesses`, { headers: headers() });
    expect(await response.json()).toMatchObject({ harnesses: [
      { id: "claude", label: "Claude Code", installed: true, launch: true }, { id: "codex", label: "Codex", installed: false, launch: true }, { id: "opencode", label: "OpenCode", installed: false, launch: true }, { id: "antigravity", label: "Antigravity", installed: false, launch: true },
    ] });
    expect((await post("/api/sessions", JSON.stringify({ dir: "/w", harness: "bogus" }))).status).toBe(400);
    const missing = await post("/api/sessions", JSON.stringify({ dir: "/w", harness: "codex" }));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "The codex command was not found on PATH" });
  });

  test("uses the current default harness for launches, validation and binary checks; explicit choices win", async () => {
    server.stop(true);
    let defaultHarness = "codex";
    start({ bins: { claude: "/bin/claude", codex: "/bin/codex" }, settings: { read: () => ({ defaultHarness }), update: () => ({}) } });
    const launch = (body: object) => post("/api/sessions", JSON.stringify({ name: "demo", dir: "/w", ...body }));
    expect((await launch({ model: "gpt-5.5", effort: "xhigh" })).status).toBe(201);
    expect(launches.at(-1)).toEqual({ name: "demo", dir: "/w", harness: "codex", model: "gpt-5.5", effort: "xhigh" });
    expect((await launch({ harness: "claude", model: "gpt-5.5" })).status).toBe(400);
    expect((await launch({ harness: "claude" })).status).toBe(201);
    expect(launches.at(-1)?.harness).toBe("claude");
    defaultHarness = "opencode";
    expect((await launch({})).status).toBe(201);
    expect(launches.at(-1)?.harness).toBe("claude");
    defaultHarness = "invalid";
    expect((await launch({})).status).toBe(201);
    expect(launches.at(-1)?.harness).toBe("claude");
  });

  test("POST /api/sessions refuses a name that isn't text, and still needs a folder", async () => {
    const bad = await post("/api/sessions", JSON.stringify({ name: 42, dir: "~/repo" }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "name must be text" });
    const noDir = await post("/api/sessions", JSON.stringify({ name: "demo" }));
    expect(noDir.status).toBe(400);
    expect(await noDir.json()).toEqual({ error: "dir is required" });
  });

  test("POST /api/sessions starts a session and its terminal opens by launch name before the first hook", async () => {
    expect((await fetch(`${base()}/api/launches/sb-demo/terminal`, { headers: headers() })).status).toBe(404);
    const res = await post("/api/sessions", JSON.stringify({ name: "demo", dir: "~/repo" }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(launched());
    expect(launches).toEqual([{ name: "demo", dir: "~/repo", harness: "claude" }]);
    await openWs("/api/launches/sb-demo/terminal");
    expect((await until(() => terms[0]))?.opts.argv).toContain("=work");
  });

  test("bad requests and launch errors map to clear statuses", async () => {
    expect((await post("/api/sessions", "{nope")).status).toBe(400);
    expect((await post("/api/sessions", JSON.stringify({ name: "x" }))).status).toBe(400);
    expect((await post("/api/sessions", JSON.stringify(["x", "y"]))).status).toBe(400);
    expect((await post("/api/sessions", JSON.stringify({ name: "x", dir: "y".repeat(MAX_BODY_BYTES) }))).status).toBe(413);
    const cases: Array<[LaunchError | Error, number]> = [
      [new LaunchError("invalid-dir", "Folder not found: /nope"), 400],
      [new LaunchError("invalid-name", "bad"), 400],
      [new LaunchError("exists", "A tmux session named sb-x already exists"), 409],
      [new LaunchError("no-binary", "not found"), 500],
      [new Error("boom"), 500],
    ];
    for (const [error, expected] of cases) {
      launchImpl = () => {
        throw error;
      };
      const res = await post("/api/sessions", JSON.stringify({ name: "x", dir: "/nope" }));
      expect(res.status).toBe(expected);
      expect(((await res.json()) as { error: string }).error).toContain(error.message);
    }
    server.stop(true);
    start({ launch: undefined });
    expect((await post("/api/sessions", JSON.stringify({ name: "x", dir: "/y" }))).status).toBe(501);
  });

  test("only name and dir are taken from the body: extra keys such as args or env are ignored", async () => {
    const body = JSON.stringify({ name: "demo", dir: "/w", args: ["--dangerously-skip-permissions"], env: { X: "1" }, claude: "/bin/sh" });
    expect((await post("/api/sessions", body)).status).toBe(201);
    expect(launches).toEqual([{ name: "demo", dir: "/w", harness: "claude" }]);
  });

  test("bodies are capped at MAX_BODY_BYTES, including chunked bodies without Content-Length; just under is fine", async () => {
    const big = JSON.stringify({ name: "x", dir: `/${"y".repeat(MAX_BODY_BYTES)}` });
    const chunked = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const res = await fetch(`${base()}/api/sessions`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: chunked });
    expect(res.status).toBe(413);
    const under = JSON.stringify({ name: "x", dir: `/${"y".repeat(MAX_BODY_BYTES - 64)}` });
    expect(Buffer.byteLength(under)).toBeLessThan(MAX_BODY_BYTES);
    expect((await post("/api/sessions", under)).status).toBe(201);
    expect(launches).toHaveLength(1);
  });

  test("launching needs a sign-in and a same-origin Origin", async () => {
    const body = JSON.stringify({ name: "demo", dir: "/y" });
    expect((await fetch(`${base()}/api/sessions`, { method: "POST", headers: { Origin: base() }, body })).status).toBe(401);
    expect((await fetch(`${base()}/api/sessions`, { method: "POST", headers: { Authorization: `Bearer ${SIGN_IN}` }, body })).status).toBe(403);
    expect(launches).toEqual([]);
  });

  test("resume: ended sessions only, in their folder, with --resume <id>", async () => {
    const res = await post(`/api/sessions/${SESSION_ID}/resume`);
    expect(res.status).toBe(201);
    expect(launches).toEqual([{ name: "resume-0f8e2c4a", dir: "/work/repo", harness: "claude", args: ["--resume", SESSION_ID] }]);
    expect((await post("/api/sessions/live/resume")).status).toBe(409);
    expect((await post("/api/sessions/unknown/resume")).status).toBe(404);
    store.putSession(session({ sessionId: "not-a-uuid!", status: "ended", endedAt: new Date().toISOString() }));
    expect((await post(`/api/sessions/${encodeURIComponent("not-a-uuid!")}/resume`)).status).toBe(400);
    expect(launches).toHaveLength(1);
  });

  test("close: a live session ends on the board as 'closed'; without a pid nothing is launched or killed", async () => {
    const res = await post("/api/sessions/live/close");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { status: string; endReason: string } };
    expect(body.session).toMatchObject({ status: "ended", endReason: "closed" });
    expect(store.getSession("live")).toMatchObject({ status: "ended", endReason: "closed" });
    expect(runCalls).toEqual([]);
    expect(launches).toEqual([]);
  });

  test("close: an already-ended session is a 409, an unknown one a 404", async () => {
    expect((await post(`/api/sessions/${SESSION_ID}/close`)).status).toBe(409);
    expect((await post("/api/sessions/unknown/close")).status).toBe(404);
  });

  test("close needs sign-in and a same-origin request", async () => {
    expect((await fetch(`${base()}/api/sessions/live/close`, { method: "POST", headers: { Origin: base() } })).status).toBe(401);
    expect((await fetch(`${base()}/api/sessions/live/close`, { method: "POST", headers: { Authorization: `Bearer ${SIGN_IN}` } })).status).toBe(403);
    expect(store.getSession("live")?.status).toBe("working");
  });

  describe("close kills the sb-* tmux session running the session's Claude", () => {
    /** `list-panes -a`: Claude 4242 in sb-demo with a browser terminal grouped in, and the user's own session "work". */
    const PANES = "%3\t4242\tsb-demo\n%3\t4242\tsbweb-0a1b2c3d\n%7\t5000\twork\n";
    let logs: string[];
    let killFails: boolean;
    /** The session's stored status each time a kill ran: it must already be ended. */
    let statusAtKill: Array<string | undefined>;
    const closeRun: TmuxRun = (args) => {
      runCalls.push(args);
      if (args.includes("list-panes")) return { code: 0, stdout: PANES, stderr: "" };
      if (!args.includes("kill-session")) return { code: 1, stdout: "", stderr: "unexpected command" };
      statusAtKill.push(store.getSession("mine")?.status);
      return killFails ? { code: 1, stdout: "", stderr: "can't find session: sb-demo" } : { code: 0, stdout: "", stderr: "" };
    };
    const kills = () => runCalls.filter((args) => args.includes("kill-session"));
    const restart = (over: Partial<HttpDeps> = {}) => {
      server.stop(true);
      start({ terminal: { run: closeRun, open: fakeOpen, env: {} }, log: (m) => logs.push(m), ...over });
    };

    beforeEach(() => {
      logs = [];
      killFails = false;
      statusAtKill = [];
      store.putSession(session({ sessionId: "mine", status: "working", pid: 4242, tmuxSocket: sockPath, tmuxPane: "%3" }));
      restart();
    });

    test("the sb-* session and its browser terminal are killed, on the session's socket, after the close is saved", async () => {
      const res = await post("/api/sessions/mine/close");
      expect(res.status).toBe(200);
      expect(((await res.json()) as { session: unknown }).session).toMatchObject({ status: "ended", endReason: "closed" });
      expect(kills()).toEqual([
        ["-S", sockPath, "kill-session", "-t", "=sb-demo"],
        ["-S", sockPath, "kill-session", "-t", "=sbweb-0a1b2c3d"],
      ]);
      expect(statusAtKill).toEqual(["ended", "ended"]);
      expect(store.getSession("mine")).toMatchObject({ status: "ended", endReason: "closed" });
      expect(logs).toContain("sb: killed tmux session sb-demo (closed mine)");
    });

    test("a Claude in the user's own tmux session keeps running; its card still moves to Done", async () => {
      store.putSession(session({ sessionId: "own", status: "working", pid: 5000, tmuxSocket: sockPath, tmuxPane: "%7" }));
      expect((await post("/api/sessions/own/close")).status).toBe(200);
      expect(kills()).toEqual([]);
      expect(store.getSession("own")).toMatchObject({ status: "ended", endReason: "closed" });
    });

    test("a pane that no longer runs this Claude (another pid) is not killed", async () => {
      store.putSession(session({ sessionId: "reused", status: "working", pid: 1111, tmuxSocket: sockPath, tmuxPane: "%3" }));
      expect((await post("/api/sessions/reused/close")).status).toBe(200);
      expect(kills()).toEqual([]);
    });

    test("a Claude child does not own its parent's pane", async () => {
      store.putSession(session({ sessionId: "child", status: "working", pid: 4244, tmuxSocket: sockPath, tmuxPane: "%3" }));
      restart({ terminal: { run: closeRun, open: fakeOpen, env: {}, parentPid: (pid) => ({ 4244: 4243, 4243: 4242 })[pid] } });
      expect((await post("/api/sessions/child/close")).status).toBe(200);
      expect(kills()).toEqual([]);
    });

    test("a stale binding closes without killing its pane", async () => {
      store.putSession(session({ sessionId: "bound", harness: "opencode", status: "working", pid: 4242, tmuxSocket: sockPath, tmuxPane: "%3", binding: { tuiId: "old", generation: 1 } }));
      expect((await post("/api/sessions/bound/close")).status).toBe(200);
      expect(store.getSession("bound")?.endReason).toBe("closed");
      expect(runCalls).toEqual([]);
    });

    test("a current binding owns a pane through its npm launcher parent", async () => {
      store.putSession(session({ sessionId: "bound", harness: "opencode", status: "working" }));
      applyBinding(store, { v: 1, ts: new Date().toISOString(), harness: "opencode", kind: "binding", pid: 4244, tmux: { socket: sockPath, pane: "%3" }, payload: { event: "show", session_id: "bound", tui_id: "tui", generation: 1 } }, new Set());
      restart({ terminal: { run: closeRun, open: fakeOpen, env: {}, parentPid: (pid) => pid === 4244 ? 4242 : undefined }, probe: { alive: () => true, startTime: () => undefined } });
      expect((await post("/api/sessions/bound/close")).status).toBe(200);
      expect(kills()).toHaveLength(2);
    });

    test("a failed kill is logged and the session stays closed", async () => {
      killFails = true;
      expect((await post("/api/sessions/mine/close")).status).toBe(200);
      expect(store.getSession("mine")).toMatchObject({ status: "ended", endReason: "closed" });
      expect(logs).toContain("sb: could not kill tmux session sb-demo: can't find session: sb-demo");
    });

    test("no tmux command runs without a pid, outside tmux, with a bad pane or a foreign socket; the close still works", async () => {
      store.putSession(session({ sessionId: "plain-pid", status: "working", pid: 4242 }));
      store.putSession(session({ sessionId: "bad-pid", status: "working", pid: 4242, tmuxSocket: sockPath, tmuxPane: "%3;kill-server" }));
      for (const id of ["live", "plain-pid", "bad-pid"]) expect((await post(`/api/sessions/${id}/close`)).status).toBe(200);
      restart({ terminal: { run: closeRun, open: fakeOpen, env: {}, uid: process.getuid!() + 1 } });
      expect((await post("/api/sessions/mine/close")).status).toBe(200);
      expect(runCalls).toEqual([]);
      expect(["live", "plain-pid", "bad-pid", "mine"].map((id) => store.getSession(id)?.endReason)).toEqual(["closed", "closed", "closed", "closed"]);
    });

    test("without the terminal (no tmux support) the close still works", async () => {
      restart({ terminal: undefined });
      expect((await post("/api/sessions/mine/close")).status).toBe(200);
      expect(runCalls).toEqual([]);
    });

    test("a launch killed this way can no longer be attached to", async () => {
      const launch = await post("/api/sessions", JSON.stringify({ name: "demo", dir: "/w" }));
      expect(launch.status).toBe(201);
      const attach = () => fetch(`${base()}/api/launches/sb-demo/terminal`, { headers: headers() });
      expect((await attach()).status).toBe(400); // found; only the websocket upgrade is missing
      await post("/api/sessions/mine/close");
      expect((await attach()).status).toBe(404);
    });
  });
});

describe("POST /api/sessions/:id/input: type a message into the session", () => {
  const inputPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}/input`;
  const post = (id: string, body: unknown) =>
    fetch(`${base()}${inputPath(id)}`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  let calls: string[][];
  let failOn: string | undefined;
  const okRun: TmuxRun = (args, input) => {
    if (args.includes("display-message")) return { code: 0, stdout: "0", stderr: "" };
    if (args.includes("capture-pane")) return { code: 0, stdout: "", stderr: "" };
    calls.push(input === undefined ? args : [...args, input]);
    return failOn && args.includes(failOn) ? { code: 1, stdout: "", stderr: "no buffer" } : { code: 0, stdout: "", stderr: "" };
  };
  beforeEach(() => {
    calls = [];
    failOn = undefined;
    server.stop(true);
    start({ terminal: { run: okRun, open: fakeOpen, env: {} } });
  });

  test("direct typing uses terminal guards and the same paste sequence", async () => {
    const deps = { store, terminal: { run: okRun } };
    expect(await typeMessage(deps, "live", "hello")).toEqual({ ok: true });
    expect(calls.map((c) => c[2])).toEqual(["load-buffer", "paste-buffer", "send-keys"]);
    calls = [];
    const blocked: TmuxRun = (args) => args.includes("display-message")
      ? { code: 0, stdout: "1", stderr: "" } : okRun(args);
    expect(await typeMessage({ store, terminal: { run: blocked } }, "live", "hello")).toMatchObject({ ok: false, status: 409 });
    expect(calls).toEqual([]);
    const dialog: TmuxRun = (args) => args.includes("capture-pane")
      ? { code: 0, stdout: "Do you want to proceed?", stderr: "" } : okRun(args);
    expect(await typeMessage({ store, terminal: { run: dialog } }, "live", "hello")).toMatchObject({ ok: false, status: 409 });
    store.putSession({ ...store.getSession("live")!, status: "needs_approval" });
    expect(await typeMessage(deps, "live", "hello")).toMatchObject({ ok: false, status: 409 });
    expect(calls).toEqual([]);
  });

  test("waits for new images and falls back on timeout", async () => {
    const box = (n: number) => `────────────────────\n❯ ${Array.from({ length: n }, (_, i) => `[Image #${i + 7}]`).join(" ")}\n────────────────────`;
    for (const baseline of [0, 1]) {
      const commands: string[] = [];
      let captures = 0;
      const run: TmuxRun = (args) => {
        const command = args[2]!;
        commands.push(command);
        if (command === "display-message") return { code: 0, stdout: "0", stderr: "" };
        if (command === "capture-pane") return { code: 0, stdout: box(++captures < 4 ? baseline : baseline + 1), stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      };
      expect(await typeMessage({ store, terminal: { run }, pollMs: 1, waitMs: 100 }, "live", "look", [{ path: "/image", image: true }])).toEqual({ ok: true });
      expect(captures).toBe(4);
      expect(commands.at(-1)).toBe("send-keys");
      expect(commands.lastIndexOf("capture-pane")).toBeGreaterThan(commands.lastIndexOf("paste-buffer"));
    }
    const commands: string[] = [];
    const run: TmuxRun = (args) => { commands.push(args[2]!); return { code: 0, stdout: args.includes("display-message") ? "0" : box(0), stderr: "" }; };
    expect(await typeMessage({ store, terminal: { run }, waitMs: 2, pollMs: 1 }, "live", "look", [{ path: "/image", image: true }])).toEqual({ ok: true });
    expect(commands.at(-1)).toBe("send-keys");
    expect(commands.filter((c) => c === "capture-pane").length).toBeGreaterThan(2);
    commands.length = 0;
    await typeMessage({ store, terminal: { run } }, "live", "look");
    expect(commands).toEqual(["display-message", "capture-pane", "load-buffer", "paste-buffer", "send-keys"]);
  });

  test("serializes concurrent image sends to the same pane", async () => {
    const commands: string[] = [];
    let imagePending = false;
    let release!: () => void;
    let waiting!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const reachedWait = new Promise<void>((resolve) => { waiting = resolve; });
    let sleeps = 0;
    const run: TmuxRun = (args, input) => {
      const command = args[2]!;
      commands.push(input === undefined ? command : `${command}:${input}`);
      if (command === "display-message") return { code: 0, stdout: "0", stderr: "" };
      if (command === "load-buffer" && input?.startsWith("/image")) imagePending = true;
      if (command === "send-keys") imagePending = false;
      const screen = `────────────────────\n❯ ${imagePending ? "[Image #7]" : ""}\n────────────────────`;
      return { code: 0, stdout: command === "capture-pane" ? screen : "", stderr: "" };
    };
    const deps = { store, terminal: { run }, waitMs: 1000, sleep: async () => { if (++sleeps === 1) { waiting(); await paused; } } };
    const first = typeMessage(deps, "live", "first", [{ path: "/image1", image: true }]);
    await reachedWait;
    const second = typeMessage(deps, "live", "second", [{ path: "/image2", image: true }]);
    await Promise.resolve();
    expect(commands.filter((command) => command === "display-message")).toHaveLength(1);
    expect(commands).not.toContain("load-buffer:second ");
    release();
    expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }]);
    expect(commands.indexOf("send-keys")).toBeLessThan(commands.indexOf("load-buffer:second "));
    expect(commands.filter((command) => command === "send-keys")).toHaveLength(2);
  });

  test("a rejected send does not block the next send", async () => {
    const rejected = typeMessage({ store, terminal: { run: okRun }, sleep: async () => { throw new Error("sleep failed"); } }, "live", "first", [{ path: "/image", image: true }]);
    const next = typeMessage({ store, terminal: { run: okRun } }, "live", "second");
    await expect(rejected).rejects.toThrow("sleep failed");
    expect(await next).toEqual({ ok: true });
    expect(calls.at(-1)?.at(-1)).toBe("Enter");
  });

  test("pastes the text as one bracketed paste into the pane, then presses Enter", async () => {
    const res = await post("live", { text: "fix the bug\nthen run tests" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true });
    expect(calls.map((c) => c[2])).toEqual(["load-buffer", "paste-buffer", "send-keys"]);
    expect(calls[0]?.at(-1)).toBe("fix the bug\nthen run tests");
    expect(calls[1]).toContain("-p");
    expect(calls[1]).toContain("%3");
    expect(calls[2]?.slice(-3)).toEqual(["-t", "%3", "Enter"]);
    expect(calls.every((c) => c[1] === sockPath)).toBe(true);
  });

  test("strips control characters so the paste can't be escaped", async () => {
    expect((await post("live", { text: "hi\u001b[201~\u0003there\r\n" })).status).toBe(200);
    expect(calls[0]?.at(-1)).toBe("hi[201~there\n");
  });

  test("rejects missing, blank and oversize text without touching tmux", async () => {
    expect((await post("live", {})).status).toBe(400);
    expect((await post("live", { text: 5 })).status).toBe(400);
    expect((await post("live", { text: "  \n\u0007 " })).status).toBe(400);
    expect((await post("live", { text: "x".repeat(MAX_INPUT_CHARS + 1) })).status).toBe(413);
    expect(calls).toEqual([]);
  });

  test("refuses sessions it can't type into", async () => {
    expect((await post("nope", { text: "hi" })).status).toBe(404);
    expect((await post(SESSION_ID, { text: "hi" })).status).toBe(409);
    expect((await post("plain", { text: "hi" })).status).toBe(409);
    expect((await post("badpane", { text: "hi" })).status).toBe(400);
    expect((await post("nosock", { text: "hi" })).status).toBe(409);
    expect(calls).toEqual([]);
  });

  test("reports a tmux failure and stops before pressing Enter", async () => {
    failOn = "paste-buffer";
    const res = await post("live", { text: "hi" });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("no buffer");
    expect(calls.some((c) => c.includes("send-keys"))).toBe(false);
  });

  test("needs sign-in, and 501 without terminal support", async () => {
    const anon = await fetch(`${base()}${inputPath("live")}`, { method: "POST", headers: { Origin: base(), "Content-Type": "application/json" }, body: '{"text":"hi"}' });
    expect(anon.status).toBe(401);
    server.stop(true);
    start({ terminal: undefined });
    expect((await post("live", { text: "hi" })).status).toBe(501);
  });
});

describe("attachments: files saved for a message, then sent with it", () => {
  const upload = (id: string, name: string, body: BodyInit, type = "image/png") =>
    fetch(`${base()}/api/sessions/${encodeURIComponent(id)}/attachments?name=${encodeURIComponent(name)}`, { method: "POST", headers: headers({ "Content-Type": type }), body });
  const send = (body: unknown) => fetch(`${base()}/api/sessions/live/input`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  const saved = async (name: string, type = "image/png") => ((await (await upload("live", name, new Uint8Array([1, 2]), type)).json()) as { attachment: { path: string } }).attachment.path;
  const pastes = () => calls.filter((c) => c[2] === "load-buffer").map((c) => c.at(-1));
  let uploads: string;
  let calls: string[][];
  const okRun: TmuxRun = (args, input) => args.includes("display-message") ? { code: 0, stdout: "0", stderr: "" } : args.includes("capture-pane") ? { code: 0, stdout: `────────────────────\n❯ ${calls.some((c) => c.includes("paste-buffer")) ? "[Image #1]" : ""}\n────────────────────`, stderr: "" } : (calls.push(input === undefined ? args : [...args, input]), { code: 0, stdout: "", stderr: "" });
  beforeEach(() => {
    calls = [];
    uploads = join(tmp(), "uploads");
    server.stop(true);
    start({ terminal: { run: okRun, open: fakeOpen, env: {} }, uploadsDir: uploads });
  });

  test("saves the body under the uploads folder and answers its path, safe name, size and whether it's an image", async () => {
    const res = await upload("live", "my shot.png", new Uint8Array([137, 80, 78, 71]));
    expect(res.status).toBe(201);
    const { attachment } = (await res.json()) as { attachment: { path: string; name: string; size: number; image: boolean } };
    expect(attachment).toMatchObject({ name: "my_shot.png", size: 4, image: true });
    expect(attachment.path.startsWith(`${uploads}/`)).toBe(true);
    expect([...readFileSync(attachment.path)]).toEqual([137, 80, 78, 71]);
    expect(calls).toEqual([]);
  });

  test("a pasted image without a usable name is named from its type; other files aren't images", async () => {
    const pasted = (await (await upload("live", "", new Uint8Array([1]), "image/jpeg")).json()) as { attachment: { name: string; image: boolean } };
    expect(pasted.attachment).toMatchObject({ name: "file.jpg", image: true });
    const doc = (await (await upload("live", "spec.pdf", new Uint8Array([1]), "application/pdf")).json()) as { attachment: { image: boolean } };
    expect(doc.attachment.image).toBe(false);
  });

  test("refuses an empty file, one over the cap (by Content-Length or chunked), and sessions it can't type into", async () => {
    expect((await upload("live", "a.txt", new Uint8Array(0), "text/plain")).status).toBe(400);
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    const over = await upload("live", "big.png", big);
    expect(over.status).toBe(413);
    expect(((await over.json()) as { error: string }).error).toBe("the file is over 20 MB");
    const chunked = new ReadableStream({
      start(c) {
        c.enqueue(big);
        c.close();
      },
    });
    expect((await upload("live", "big.png", chunked)).status).toBe(413);
    expect((await upload("nope", "a.png", new Uint8Array([1]))).status).toBe(404);
    expect((await upload(SESSION_ID, "a.png", new Uint8Array([1]))).status).toBe(409);
    expect((await upload("plain", "a.png", new Uint8Array([1]))).status).toBe(409);
    expect(existsSync(uploads)).toBe(false);
  });

  test("needs sign-in, and answers 501 without an uploads folder", async () => {
    const anon = await fetch(`${base()}/api/sessions/live/attachments?name=a.png`, { method: "POST", headers: { Origin: base() }, body: new Uint8Array([1]) });
    expect(anon.status).toBe(401);
    server.stop(true);
    start({ terminal: { run: okRun, open: fakeOpen, env: {} } });
    expect((await upload("live", "a.png", new Uint8Array([1]))).status).toBe(501);
  });

  test("a message with attachments: text and a mention per file, then each image on its own, then Enter", async () => {
    const png = await saved("a.png");
    const txt = await saved("notes.txt", "text/plain");
    expect((await send({ text: "look", attachments: [png, txt] })).status).toBe(200);
    expect(pastes()).toEqual([`look @${txt} `, png]);
    expect(calls.at(-1)?.slice(-3)).toEqual(["-t", "%3", "Enter"]);
  });

  test("attachments alone are a message; blank text with no attachments still isn't", async () => {
    const png = await saved("a.png");
    expect((await send({ text: "  \n", attachments: [png] })).status).toBe(200);
    expect(pastes()).toEqual([png]);
    calls = [];
    expect((await send({ text: " ", attachments: [] })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("refuses attachments it didn't save, without typing anything", async () => {
    const png = await saved("a.png");
    const outside = join(tmp(), "secret.txt");
    writeFileSync(outside, "x");
    for (const attachments of [png, [outside], [`${png}.gone`], [5], Array(11).fill(png)]) {
      expect((await send({ text: "hi", attachments })).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("without an uploads folder, attachments are refused and plain text still goes", async () => {
    const png = await saved("a.png");
    server.stop(true);
    start({ terminal: { run: okRun, open: fakeOpen, env: {} } });
    expect((await send({ text: "hi", attachments: [png] })).status).toBe(400);
    expect((await send({ text: "hi" })).status).toBe(200);
  });

  test("a long message fits (the input route's cap is past the 4 KB JSON default), up to MAX_INPUT_CHARS", async () => {
    expect((await send({ text: "é".repeat(MAX_INPUT_CHARS) })).status).toBe(200);
    expect((await send({ text: "x".repeat(MAX_INPUT_CHARS + 1) })).status).toBe(413);
  });
});

describe("GET /api/sessions/:id/skills: the / menu's commands", () => {
  const listing = JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: "- review: Usage\n- ccg:commit", names: ["review", "ccg:commit"] } });

  test("the transcript's listing first, then Claude Code's built-ins", async () => {
    const project = join(tmp(), ".claude", "projects", "-work-repo");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "s.jsonl"), `${listing}\n`);
    store.putSession(session({ sessionId: "sk", status: "working", transcriptPath: join(project, "s.jsonl"), cwd: tmp() }));
    const res = await fetch(`${base()}/api/sessions/sk/skills`, { headers: headers() });
    expect(res.status).toBe(200);
    const { skills } = (await res.json()) as { skills: { name: string; description?: string }[] };
    expect(skills.slice(0, 2)).toEqual([{ name: "review", description: "Usage" }, { name: "ccg:commit" }]);
    expect(skills.map((s) => s.name)).toContain("compact");
  });

  test("a transcript path that isn't a .jsonl is never read", async () => {
    const fake = join(tmp(), "not-a-transcript.txt");
    writeFileSync(fake, `${listing}\n`);
    store.putSession(session({ sessionId: "sk2", status: "working", transcriptPath: fake, cwd: tmp() }));
    const { skills } = (await (await fetch(`${base()}/api/sessions/sk2/skills`, { headers: headers() })).json()) as { skills: { name: string }[] };
    expect(skills.map((s) => s.name)).not.toContain("ccg:commit");
    expect(skills.map((s) => s.name)).toContain("compact");
  });

  test("unknown sessions are 404, and it needs sign-in", async () => {
    expect((await fetch(`${base()}/api/sessions/nope/skills`, { headers: headers() })).status).toBe(404);
    expect((await fetch(`${base()}/api/sessions/live/skills`)).status).toBe(401);
  });
});

describe("POST /api/sessions/:id/mode {mode}: switch the permission mode", () => {
  const post = (id: string, body: unknown = { mode: "plan" }) =>
    fetch(`${base()}/api/sessions/${encodeURIComponent(id)}/mode`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  const FOOTER: Record<string, string> = { default: "? for shortcuts", acceptEdits: "⏵⏵ accept edits on (shift+tab to cycle)", plan: "⏸ plan mode on (shift+tab to cycle)" };
  let cycle: string[];
  let at: number;
  let calls: string[][];
  let failOn: string | undefined;
  const run: TmuxRun = (args) => {
    if (args.includes("display-message")) return { code: 0, stdout: "0", stderr: "" };
    calls.push(args);
    if (failOn && args.includes(failOn)) return { code: 1, stdout: "", stderr: "pane gone" };
    if (args.includes("BTab")) at = (at + 1) % cycle.length;
    return { code: 0, stdout: args.includes("capture-pane") ? `> \n  ${FOOTER[cycle[at]!]}\n` : "", stderr: "" };
  };
  const presses = () => calls.filter((c) => c.includes("BTab")).length;
  beforeEach(() => {
    cycle = ["default", "acceptEdits", "plan"];
    at = 0;
    calls = [];
    failOn = undefined;
    server.stop(true);
    start({ terminal: { run, open: fakeOpen, env: {} }, modeRedrawMs: 0 });
  });

  test("presses Shift+Tab until the footer shows the chosen mode, then stores it", async () => {
    const res = await post("live", { mode: "plan" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mode: "plan" });
    expect(presses()).toBe(2);
    expect(calls.find((c) => c.includes("BTab"))).toEqual(["-S", sockPath, "send-keys", "-t", "%3", "BTab"]);
    expect(store.getSession("live")?.permissionMode).toBe("plan");
  });

  test("wraps round the cycle to reach an earlier mode", async () => {
    at = 2;
    expect((await post("live", { mode: "acceptEdits" })).status).toBe(200);
    expect(presses()).toBe(2);
    expect(store.getSession("live")?.permissionMode).toBe("acceptEdits");
  });

  test("already in the mode: nothing is pressed", async () => {
    expect((await post("live", { mode: "default" })).status).toBe(200);
    expect(presses()).toBe(0);
  });

  test("a mode outside the session's cycle: 409 after one full lap, back where it started", async () => {
    const res = await post("live", { mode: "bypassPermissions" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("no bypassPermissions mode");
    expect(presses()).toBe(3);
    expect(cycle[at]).toBe("default");
  });

  test("rejects unknown modes without touching tmux", async () => {
    expect((await post("live", { mode: "yolo" })).status).toBe(400);
    expect((await post("live", {})).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("reports tmux failures", async () => {
    failOn = "BTab";
    const res = await post("live");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("pane gone");
    failOn = "capture-pane";
    expect((await post("live")).status).toBe(502);
  });

  test("refuses sessions it can't reach, without touching tmux", async () => {
    expect((await post("nope")).status).toBe(404);
    expect((await post(SESSION_ID)).status).toBe(409);
    expect((await post("plain")).status).toBe(409);
    expect((await post("badpane")).status).toBe(400);
    expect((await post("nosock")).status).toBe(409);
    expect(calls).toEqual([]);
  });

  test("needs sign-in, and 501 without terminal support", async () => {
    expect((await fetch(`${base()}/api/sessions/live/mode`, { method: "POST", headers: { Origin: base(), "Content-Type": "application/json" }, body: '{"mode":"plan"}' })).status).toBe(401);
    server.stop(true);
    start({ terminal: undefined });
    expect((await post("live")).status).toBe(501);
  });
});

describe("POST /api/sessions/:id/rename {name}", () => {
  const post = (id: string, body: unknown) => fetch(`${base()}/api/sessions/${id}/rename`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  let calls: string[][];
  let path: string;
  let pasted: string;
  let save: boolean;
  let draft: boolean;
  let fail: boolean;
  const run: TmuxRun = (args, input) => {
    if (args.includes("display-message")) return { code: 0, stdout: "0", stderr: "" };
    if (args.includes("capture-pane")) return { code: 0, stdout: draft && args.includes("-e") ? `${"─".repeat(20)}\n❯ draft\n${"─".repeat(20)}` : "", stderr: "" };
    calls.push(input === undefined ? args : [...args, input]);
    if (input !== undefined) pasted = input;
    if (fail && args.includes("paste-buffer")) return { code: 1, stdout: "", stderr: "no buffer" };
    if (save && args.includes("Enter")) appendFileSync(path, `${JSON.stringify({ type: "custom-title", customTitle: pasted.slice(8), sessionId: "live" })}\n`);
    return { code: 0, stdout: "", stderr: "" };
  };
  beforeEach(() => {
    calls = [];
    pasted = "";
    save = true;
    draft = false;
    fail = false;
    path = join(tmp(), "rename.jsonl");
    writeFileSync(path, "");
    store.putSession(session({ sessionId: "live", status: "working", tmuxSocket: sockPath, tmuxPane: "%3", transcriptPath: path }));
    server.stop(true);
    start({ terminal: { run, open: fakeOpen, env: {} }, renameWaitMs: 20 });
  });
  test("pastes the normalized name, presses Enter and reads it back", async () => {
    const res = await post("live", { name: "  hello\n \u0007world  " });
    expect(res.status).toBe(200);
    expect((await res.json() as { session: { customTitle: string } }).session.customTitle).toBe("hello world");
    expect(store.getSession("live")?.customTitle).toBe("hello world");
    expect(calls.map((c) => c[2])).toEqual(["load-buffer", "paste-buffer", "send-keys"]);
    expect(calls[0]?.at(-1)).toBe("/rename hello world");
    expect(calls[1]).toContain("-p");
    expect(calls[2]?.slice(-3)).toEqual(["-t", "%3", "Enter"]);
  });
  test("rejects invalid names and unreachable sessions", async () => {
    for (const [body, status] of [[{}, 400], [{ name: 5 }, 400], [{ name: " \n\u0007" }, 400], [{ name: "x".repeat(SESSION_NAME_MAX + 1) }, 413]] as const) expect((await post("live", body)).status).toBe(status);
    for (const [id, status] of [["nope", 404], [SESSION_ID, 409], ["plain", 409], ["badpane", 400], ["nosock", 409]] as const) expect((await post(id, { name: "hello" })).status).toBe(status);
    expect(calls).toEqual([]);
  });
  test("refuses drafts and stops on tmux failure", async () => {
    draft = true;
    const res = await post("live", { name: "hello" });
    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toContain("unsent text");
    expect(calls).toEqual([]);
    draft = false; fail = true;
    expect((await post("live", { name: "hello" })).status).toBe(502);
    expect(calls.some((c) => c.includes("Enter"))).toBe(false);
  });
  test("returns pending if Claude does not save and skips an unchanged name", async () => {
    save = false;
    const res = await post("live", { name: "hello" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ pending: true });
    calls = [];
    store.putSession({ ...store.getSession("live")!, customTitle: "hello" });
    expect((await post("live", { name: "hello" })).status).toBe(200);
    expect(calls).toEqual([]);
  });
  test("needs sign-in and terminal support", async () => {
    expect((await fetch(`${base()}/api/sessions/live/rename`, { method: "POST", headers: { Origin: base(), "Content-Type": "application/json" }, body: '{"name":"hello"}' })).status).toBe(401);
    server.stop(true);
    start({ terminal: undefined });
    expect((await post("live", { name: "hello" })).status).toBe(501);
  });
});

describe("typing safety", () => {
  const post = (route: string, body: unknown) => fetch(`${base()}/api/sessions/live/${route}`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  test.each(["approval", "copy", "dialog"])("blocks %s for input, mode and rename", async (reason) => {
    if (reason === "approval") store.putSession(session({ sessionId: "live", status: "needs_approval", tmuxSocket: sockPath, tmuxPane: "%3" }));
    const typed: string[][] = [];
    const run: TmuxRun = (args) => {
      if (args.includes("display-message")) return { code: 0, stdout: reason === "copy" ? "1" : "0", stderr: "" };
      if (args.includes("capture-pane")) return { code: 0, stdout: reason === "dialog" ? "Esc to cancel" : "", stderr: "" };
      typed.push(args);
      return { code: 0, stdout: "", stderr: "" };
    };
    server.stop(true);
    start({ terminal: { run, open: fakeOpen, env: {} } });
    expect((await post("input", { text: "hello" })).status).toBe(409);
    expect((await post("mode", { mode: "plan" })).status).toBe(409);
    expect((await post("rename", { name: "hello" })).status).toBe(409);
    expect(typed).toEqual([]);
  });
  test("a second concurrent mode change is refused", async () => {
    let mode = false;
    let signalFirstPress!: () => void;
    const firstPress = new Promise<void>((resolve) => { signalFirstPress = resolve; });
    const run: TmuxRun = (args) => {
      if (args.includes("BTab")) { mode = true; signalFirstPress(); }
      return { code: 0, stdout: args.includes("display-message") ? "0" : args.includes("capture-pane") && mode ? "plan mode on" : "", stderr: "" };
    };
    server.stop(true);
    start({ terminal: { run, open: fakeOpen, env: {} }, modeRedrawMs: 100 });
    const first = post("mode", { mode: "plan" });
    await firstPress;
    const second = await post("mode", { mode: "acceptEdits" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "a mode change is already running" });
    expect((await first).status).toBe(200);
  });
});

describe("POST session model and effort", () => {
  const post = (id: string, setting: "model" | "effort", body: unknown) =>
    fetch(`${base()}/api/sessions/${encodeURIComponent(id)}/${setting}`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  let calls: string[][];
  let command: string;
  let confirm: boolean;
  let draft: boolean;
  let fail: boolean;
  let sent: (() => void) | undefined;
  const run: TmuxRun = (args, input) => {
    if (args.includes("display-message")) return { code: 0, stdout: "0", stderr: "" };
    if (args.includes("capture-pane")) return { code: 0, stdout: draft && args.includes("-e") ? `${"─".repeat(20)}\n❯ draft\n${"─".repeat(20)}` : "", stderr: "" };
    calls.push(input === undefined ? args : [...args, input]);
    if (input !== undefined) command = input;
    if (fail && args.includes("paste-buffer")) return { code: 1, stdout: "", stderr: "no buffer" };
    if (args.includes("Enter")) {
      if (confirm) {
        const [, setting, value] = command.match(/^\/(model|effort) (.+)$/) ?? [];
        store.putUsage("live", { costUsd: 1, sampleTs: new Date().toISOString(), ...store.getSession("live")?.usage, [setting!]: value });
      }
      sent?.();
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  beforeEach(() => {
    calls = []; command = ""; confirm = true; draft = false; fail = false; sent = undefined;
    server.stop(true);
    start({ terminal: { run, open: fakeOpen, env: {} }, settingWaitMs: 50, modeRedrawMs: 0 });
  });

  test.each([["model", "sonnet"], ["effort", "high"]] as const)("sends and confirms %s", async (setting, value) => {
    const res = await post("live", setting, { [setting]: value });
    expect(res.status).toBe(200);
    expect((await res.json() as { session: { usage: Record<string, string> } }).session.usage[setting]).toBe(value);
    expect(store.getSession("live")?.usage?.[setting]).toBe(value);
    expect(calls.map((c) => c[2])).toEqual(["load-buffer", "paste-buffer", "send-keys"]);
    expect(calls[0]?.at(-1)).toBe(`/${setting} ${value}`);
    expect(calls[2]?.slice(-3)).toEqual(["-t", "%3", "Enter"]);
  });

  test("passes the current Codex model when changing effort", async () => {
    confirm = false;
    store.putSession(session({ sessionId: "live", harness: "codex", model: "gpt-5.5", status: "working", tmuxSocket: sockPath, tmuxPane: "%3" }));
    expect((await post("live", "effort", { effort: "high" })).status).toBe(202);
    expect(calls[0]?.at(-1)).toBe("/model gpt-5.5 --reasoning=high");
  });

  test.each([["model", "opus"], ["effort", "low"]] as const)("returns pending and skips an already current %s", async (setting, value) => {
    confirm = false;
    const res = await post("live", setting, { [setting]: value });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ pending: true });
    calls = [];
    store.putUsage("live", { costUsd: 0, sampleTs: new Date().toISOString(), [setting]: setting === "model" ? "Claude Opus 4.6" : value });
    expect((await post("live", setting, { [setting]: value })).status).toBe(200);
    expect(calls).toEqual([]);
  });

  test.each(["model", "effort"] as const)("rejects invalid %s and unreachable sessions", async (setting) => {
    for (const body of [{}, { [setting]: 5 }, { [setting]: "invalid" }]) expect((await post("live", setting, body)).status).toBe(400);
    const body = { [setting]: setting === "model" ? "sonnet" : "high" };
    for (const [id, status] of [["nope", 404], [SESSION_ID, 409], ["plain", 409], ["badpane", 400], ["nosock", 409]] as const) expect((await post(id, setting, body)).status).toBe(status);
    expect(calls).toEqual([]);
    expect((await fetch(`${base()}/api/sessions/live/${setting}`, { method: "POST", headers: { Origin: base(), "Content-Type": "application/json" }, body: JSON.stringify(body) })).status).toBe(401);
    server.stop(true); start({ terminal: undefined });
    expect((await post("live", setting, body)).status).toBe(501);
  });

  test.each(["model", "effort"] as const)("blocks approval and draft, and releases the lock after tmux failure for %s", async (setting) => {
    const body = { [setting]: setting === "model" ? "sonnet" : "high" };
    store.putSession(session({ sessionId: "live", status: "needs_approval", tmuxSocket: sockPath, tmuxPane: "%3" }));
    expect((await post("live", setting, body)).status).toBe(409);
    store.putSession(session({ sessionId: "live", status: "working", tmuxSocket: sockPath, tmuxPane: "%3" }));
    draft = true;
    expect((await post("live", setting, body)).status).toBe(409);
    expect(calls).toEqual([]);
    draft = false; fail = true;
    expect((await post("live", setting, body)).status).toBe(502);
    expect(calls.some((c) => c.includes("Enter"))).toBe(false);
    fail = false;
    expect((await post("live", setting, body)).status).toBe(200);
  });

  test("serializes settings with each other and mode, and releases the lock after success", async () => {
    confirm = false;
    const started = new Promise<void>((resolve) => { sent = resolve; });
    const first = post("live", "model", { model: "sonnet" });
    await started;
    expect((await post("live", "effort", { effort: "high" })).status).toBe(409);
    const mode = await fetch(`${base()}/api/sessions/live/mode`, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: '{"mode":"plan"}' });
    expect(mode.status).toBe(409);
    expect((await first).status).toBe(202);
    confirm = true;
    expect((await post("live", "effort", { effort: "high" })).status).toBe(200);
  });
});
