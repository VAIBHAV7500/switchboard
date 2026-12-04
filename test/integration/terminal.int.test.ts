/**
 * Browser terminal against a real tmux server (private sockets, plain bash, no Claude):
 * keystrokes round-trip, the native client's window size and active pane are untouched,
 * resize reaches the browser client only, and the grouped sbweb-* session is removed on close.
 * Launching: folder names are never expanded as tmux formats; a command that fails at once stays
 * visible (remain-on-exit failed) and its dead session is replaced by the next launch of that name.
 * Run with: bun run test:integration
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { createServer, type AppServer } from "../../src/server/http";
import { LaunchError, launchSession, type LaunchConfig } from "../../src/server/launcher";
import { openTerminal, type TerminalHandle } from "../../src/server/terminal";
import { terminalEnv, tmuxRunner } from "../../src/server/tmux";
import { BunWebSocket, session, signedIn, tmp } from "../helpers";

const RUN = process.env.SWITCHBOARD_INTEGRATION === "1";
const INNER = "sbtermtest";
const OUTER = "sbtermtest-outer";
const TOKEN = "c".repeat(64);
const run = tmuxRunner(process.env);
const inner = (...args: string[]) => run(["-L", INNER, "-f", "/dev/null", ...args]);
const outer = (...args: string[]) => run(["-L", OUTER, "-f", "/dev/null", ...args]);

let server: AppServer;
let store: Store;
let base = "";
let sock = "";
let signInSecret = "";
const terminals = new Set<TerminalHandle>();

async function until<T>(fn: () => T | undefined | false, timeoutMs = 5000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await Bun.sleep(50);
  }
  return undefined;
}

/** Window size and the window's active pane, as the native client sees them. */
const nativeView = () => inner("display-message", "-p", "-t", "=work:", "#{window_width}x#{window_height} active=#{pane_id}").stdout.trim();
const webSessions = () => inner("list-sessions", "-F", "#{session_name}").stdout.split("\n").filter((n) => n.startsWith("sbweb-"));
/** "WxH" of the first client whose "<session> WxH" line matches. */
const clientSize = (match: (line: string) => boolean) =>
  inner("list-clients", "-F", "#{client_session} #{client_width}x#{client_height}").stdout.split("\n").find(match)?.split(" ")[1];
const parseSize = (wh: string | undefined) => {
  const [cols, rows] = (wh ?? "0x0").split("x").map(Number);
  return { cols, rows };
};

interface Term {
  ws: WebSocket;
  output: () => string;
  /** Control frames from the server, e.g. {type: "size", cols, rows, mirror}. */
  controls: string[];
  closed: Promise<{ code: number; reason: string }>;
}

function connect(cols = 100, rows = 30): Promise<Term> {
  const ws = new BunWebSocket(`ws://127.0.0.1:${server.port}/api/sessions/s-term/terminal?cols=${cols}&rows=${rows}`, {
    headers: { Origin: base, Authorization: `Bearer ${signInSecret}` },
  });
  ws.binaryType = "arraybuffer";
  let text = "";
  const controls: string[] = [];
  const dec = new TextDecoder();
  ws.onmessage = (e) => (typeof e.data === "string" ? controls.push(e.data) : (text += dec.decode(new Uint8Array(e.data as ArrayBuffer), { stream: true })));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => (ws.onclose = (e) => resolve({ code: e.code, reason: e.reason })));
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ ws, output: () => text, controls, closed });
    ws.onerror = () => reject(new Error("terminal websocket failed"));
  });
}

beforeAll(() => {
  if (!RUN) return;
  inner("kill-server");
  outer("kill-server");
  const shell = ["-e", "PS1=$ ", "--", "bash", "--norc", "--noprofile"];
  expect(inner("new-session", "-d", "-s", "work", "-x", "120", "-y", "40", ...shell).code).toBe(0);
  expect(inner("split-window", "-t", "=work:", ...shell).code).toBe(0);
  sock = inner("display-message", "-p", "#{socket_path}").stdout.trim();
  // A real native client: an outer tmux whose pane runs `tmux attach` (via $SHELL -c, so `=work` is quoted for zsh).
  const attach = `env -u TMUX -u TMUX_PANE tmux -L ${INNER} -f /dev/null attach-session -t '=work'`;
  expect(outer("new-session", "-d", "-x", "200", "-y", "50", attach).code).toBe(0);
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  store = createStore(db);
  signInSecret = signedIn(store);
  store.putSession(session({ sessionId: "s-term", status: "working", tmuxSocket: sock, tmuxPane: "%0" }));
  server = createServer({ store, token: TOKEN, port: 0, version: "t", terminal: { run, open: openTerminal, env: terminalEnv(process.env) }, terminals });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  if (!RUN) return;
  for (const t of terminals) t.close();
  server?.stop(true);
  outer("kill-server");
  inner("kill-server");
});

describe.skipIf(!RUN)("browser terminal on real tmux", () => {
  test("the native client is attached and the target pane is not its active pane", async () => {
    const view = await until(() => inner("list-clients", "-F", "#{client_width}x#{client_height}").stdout.trim() || undefined);
    expect(view).toMatch(/^200x(49|50)$/);
    expect(nativeView()).toMatch(/active=%1$/);
  });

  test("keystrokes round-trip, the native view is untouched, resize reaches only the browser client, close cleans up", async () => {
    const before = nativeView();
    const term = await connect(100, 30);
    expect(await until(() => webSessions().length === 1, 3000)).toBe(true);
    expect(nativeView()).toBe(before);

    term.ws.send(new TextEncoder().encode("echo sb-$((6*7))\r"));
    expect(await until(() => term.output().includes("sb-42"), 5000)).toBe(true);
    expect(inner("capture-pane", "-p", "-t", "%0").stdout).toContain("sb-42");
    expect(inner("capture-pane", "-p", "-t", "%1").stdout).not.toContain("sb-42");

    // With the native client attached, the browser mirrors its grid exactly: no panning, no fill dots.
    const native = clientSize((l) => !l.startsWith("sbweb-"));
    expect(term.controls[0]).toBe(JSON.stringify({ type: "size", ...parseSize(native), mirror: true }));
    expect(clientSize((l) => l.startsWith("sbweb-"))).toBe(native);
    expect(term.output()).not.toContain("·".repeat(8));
    term.ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 25 }));
    await Bun.sleep(300);
    expect(clientSize((l) => l.startsWith("sbweb-"))).toBe(native);
    term.ws.send("not json");
    term.ws.send(JSON.stringify({ type: "resize", cols: "x", rows: -5 }));
    expect(nativeView()).toBe(before);

    term.ws.close();
    expect(await until(() => webSessions().length === 0, 3000)).toBe(true);
    expect(terminals.size).toBe(0);
    expect(nativeView()).toBe(before);
  });

  test("closing all handles (server shutdown) detaches every browser client", async () => {
    const a = await connect();
    const b = await connect();
    expect(await until(() => webSessions().length === 2, 3000)).toBe(true);
    for (const t of terminals) t.close();
    const [ca, cb] = await Promise.all([a.closed, b.closed]);
    expect([ca.code, cb.code]).toEqual([1000, 1000]);
    expect(await until(() => webSessions().length === 0, 3000)).toBe(true);
  });

  test("the terminal refuses a missing cookie, a query token, a foreign Origin and a missing Origin", async () => {
    const url = `${base}/api/sessions/s-term/terminal`;
    expect((await fetch(url, { headers: { Origin: base } })).status).toBe(401);
    expect((await fetch(`${url}?token=${TOKEN}`, { headers: { Origin: base } })).status).toBe(401);
    expect((await fetch(url, { headers: { Origin: "http://evil.example", Authorization: `Bearer ${signInSecret}` } })).status).toBe(403);
    expect((await fetch(url, { headers: { Authorization: `Bearer ${signInSecret}` } })).status).toBe(403);
  });

  test("when the native client leaves, the browser's own size drives the window again", async () => {
    const term = await connect(100, 30);
    expect(await until(() => term.controls.length === 1, 3000)).toBe(true);
    outer("kill-server");
    expect(await until(() => !clientSize((l) => !l.startsWith("sbweb-")), 3000)).toBe(true);
    term.ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 25 }));
    expect(await until(() => clientSize((l) => l.startsWith("sbweb-")) === "90x25", 3000)).toBe(true);
    expect(term.controls.at(-1)).toBe(JSON.stringify({ type: "size", cols: 90, rows: 25, mirror: false }));
    term.ws.close();
    expect(await until(() => webSessions().length === 0, 3000)).toBe(true);
  });
});

describe.skipIf(!RUN)("closing a session on real tmux", () => {
  const close = (id: string) => fetch(`${base}/api/sessions/${id}/close`, { method: "POST", headers: { Origin: base, Authorization: `Bearer ${signInSecret}` } });
  const has = (name: string) => inner("has-session", "-t", `=${name}`).code === 0;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** A session running `sleep` (standing in for Claude), recorded the way the hooks record it: pid = pane_pid. */
  function sleeper(tmuxName: string, sessionId: string): number {
    expect(inner("new-session", "-d", "-s", tmuxName, "--", "sleep", "300").code).toBe(0);
    const [pane, pidText] = inner("display-message", "-p", "-t", `=${tmuxName}:`, "#{pane_id}\t#{pane_pid}").stdout.trim().split("\t");
    const pid = Number(pidText);
    store.putSession(session({ sessionId, status: "working", pid, tmuxSocket: sock, tmuxPane: pane }));
    return pid;
  }

  test("kills the sb-* session and the browser terminal grouped with it, which ends the process", async () => {
    const pid = sleeper("sb-closeme", "s-close");
    expect(inner("new-session", "-d", "-t", "=sb-closeme", "-s", "sbweb-c105e000").code).toBe(0);
    expect((await close("s-close")).status).toBe(200);
    expect([has("sb-closeme"), has("sbweb-c105e000")]).toEqual([false, false]);
    expect(await until(() => !alive(pid), 3000)).toBe(true);
    expect(store.getSession("s-close")).toMatchObject({ status: "ended", endReason: "closed" });
  });

  test("a tmux session the user started is left running", async () => {
    const pid = sleeper("mywork", "s-own");
    expect((await close("s-own")).status).toBe(200);
    expect(has("mywork")).toBe(true);
    expect(alive(pid)).toBe(true);
    inner("kill-session", "-t", "=mywork");
  });
});

describe.skipIf(!RUN)("launching on real tmux", () => {
  const config = (claude: string): LaunchConfig => ({ run, serverArgs: ["-L", INNER, "-f", "/dev/null"], claude, env: {}, home: tmp() });
  const paneInfo = (pane: string, format: string) => inner("display-message", "-p", "-t", pane, format).stdout.trim();

  test("a folder whose name looks like a tmux format (#S, #(cmd)) is used literally", async () => {
    const dir = join(tmp("sbfmt-"), "#S-#(touch sb-int-marker)");
    mkdirSync(dir);
    const r = launchSession(config("/bin/sleep"), { name: "fmt", dir, args: ["30"] });
    expect(paneInfo(r.pane, "#{pane_current_path}")).toBe(realpathSync(dir));
  });

  test("a command that fails at once stays visible with its error; the next launch of that name replaces it", async () => {
    const dir = tmp("sbboom-");
    launchSession(config("/bin/sh"), { name: "boom", dir, args: ["-c", "echo sb-boom-message; exit 3"] });
    const dead = await until(() => inner("list-panes", "-s", "-t", "=sb-boom", "-F", "#{pane_dead} #{pane_dead_status}").stdout.trim() === "1 3", 3000);
    expect(dead).toBe(true);
    // tmux scrolls one line when it marks the pane dead, so the check includes the scrollback.
    expect(inner("capture-pane", "-p", "-t", "=sb-boom:", "-S", "-50").stdout).toContain("sb-boom-message");

    const again = launchSession(config("/bin/sleep"), { name: "boom", dir, args: ["30"] });
    expect(paneInfo(again.pane, "#{pane_dead}")).toBe("0");
    let code: string | undefined;
    try {
      launchSession(config("/bin/sleep"), { name: "boom", dir, args: ["30"] });
    } catch (e) {
      code = e instanceof LaunchError ? e.code : String(e);
    }
    expect(code).toBe("exists");
  });
});
