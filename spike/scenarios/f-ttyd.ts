/** Scenario (f): is ttyd + tmux attach loopback-only, writable, origin-checked and size-safe? */
import type { Subprocess } from "bun";
import {
  buildResult, capture, check, childEnv, freePort, OK_PROMPT, run as runCmd, sessionName, SOCKET, startClaude,
  tmux, trackChild, waitFor, type ScenarioContext, type Session,
} from "../harness";
import type { Check, ScenarioResult } from "../types";

const TITLE = "Browser terminal: ttyd + tmux attach";
const SHELL_ID = "f-shell";
const BASE_PATH = "/t/f";
/** Bun's WebSocket accepts {headers, protocols}; the DOM lib typing hides that overload. */
const BunWebSocket = WebSocket as unknown as new (url: string, options: { headers?: Record<string, string>; protocols?: string[] }) => WebSocket;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Ttyd {
  proc: Subprocess;
  port: number;
  iface: string;
}

interface WsResult {
  opened: boolean;
  output: string;
  sizeWhileAttached?: string;
  error?: string;
}

const OUTER_SOCKET = "sbspike-outer";

const shellSession = (ctx: ScenarioContext): Session => ({ id: SHELL_ID, name: sessionName(SHELL_ID), sandbox: "", runDir: ctx.runDir, startedAt: Date.now() });
const windowSize = (target: string) => tmux("display-message", "-p", "-t", target, "#{window_width}x#{window_height}").stdout.trim();
const outer = (...args: string[]) => runCmd(["tmux", "-L", OUTER_SOCKET, "-f", "/dev/null", ...args]);
const clientCount = (target: string) => tmux("list-clients", "-t", target).stdout.split("\n").filter(Boolean).length;

/** Attach a 200x50 "native terminal" client to the target via a nested outer tmux, as the user's own terminal would. */
async function attachNativeClient(target: string): Promise<boolean> {
  const cmd = `env -u TMUX -u TMUX_PANE tmux -L ${SOCKET} attach-session -t ${target}`;
  if (outer("new-session", "-d", "-s", "native", "-x", "200", "-y", "50", cmd).code !== 0) return false;
  const attached = await waitFor(() => (clientCount(target) >= 1 ? true : undefined), { timeoutMs: 3000 });
  await Bun.sleep(500);
  return attached === true;
}

async function startTtyd(target: string, ignoreSize: boolean): Promise<Ttyd | undefined> {
  const attach = ["tmux", "-L", SOCKET, "attach-session", "-t", target, ...(ignoreSize ? ["-f", "ignore-size"] : [])];
  for (const iface of ["127.0.0.1", "lo0"]) {
    const port = freePort();
    const proc = trackChild(Bun.spawn(["ttyd", "-i", iface, "-p", String(port), "-W", "-O", "-b", BASE_PATH, ...attach], {
      env: childEnv(),
      stdout: "ignore",
      stderr: "ignore",
    }));
    const up = await waitFor(async () => {
      if (proc.exitCode !== null) return false;
      try {
        return (await fetch(`http://127.0.0.1:${port}${BASE_PATH}/`)).ok ? true : undefined;
      } catch {
        return undefined;
      }
    }, { timeoutMs: 4000, intervalMs: 200 });
    if (up === true) return { proc, port, iface };
    proc.kill();
  }
  return undefined;
}

/** Open a ttyd websocket, send the init frame and optional input, optionally measure the window size while attached. */
function wsSession(t: Ttyd, origin: string, input: string | undefined, sizeTarget?: string): Promise<WsResult> {
  return new Promise((resolve) => {
    const result: WsResult = { opened: false, output: "" };
    const ws = new BunWebSocket(`ws://127.0.0.1:${t.port}${BASE_PATH}/ws`, { protocols: ["tty"], headers: { Origin: origin } });
    ws.binaryType = "arraybuffer";
    const done = () => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      resolve(result);
    };
    const timer = setTimeout(done, 8000);
    ws.onopen = async () => {
      result.opened = true;
      ws.send(encoder.encode(JSON.stringify({ AuthToken: "", columns: 120, rows: 40 })));
      await Bun.sleep(800);
      if (input) ws.send(encoder.encode("0" + input));
      await Bun.sleep(1500);
      if (sizeTarget) result.sizeWhileAttached = windowSize(sizeTarget);
      done();
    };
    ws.onmessage = (ev) => {
      const data = typeof ev.data === "string" ? ev.data : decoder.decode(ev.data as ArrayBuffer);
      if (data.startsWith("0")) result.output += data.slice(1);
    };
    ws.onerror = (ev) => { result.error = ev.type; };
    ws.onclose = () => { if (!result.opened) done(); };
  });
}

function checkLoopback(t: Ttyd): Check {
  const out = runCmd(["lsof", "-nP", `-iTCP:${t.port}`, "-sTCP:LISTEN"]).stdout;
  const addrs = out.split("\n").slice(1).map((l) => l.trim().split(/\s+/)[8]).filter((a): a is string => !!a);
  const local = addrs.length > 0 && addrs.every((a) => /^(127\.0\.0\.1|\[::1\]|localhost):/.test(a));
  return check("f1", "ttyd listens on loopback only", local, `iface=${t.iface}; listening on ${addrs.join(", ") || "nothing"}`);
}

async function checkHttp(t: Ttyd): Promise<Check> {
  const res = await fetch(`http://127.0.0.1:${t.port}${BASE_PATH}/`);
  const type = res.headers.get("content-type") ?? "";
  return check("f2", "ttyd serves its UI under the base path", res.status === 200 && type.includes("html"), `status ${res.status}; ${type}`);
}

export async function run(ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  const target = sessionName(SHELL_ID);
  const res = tmux("new-session", "-d", "-s", target, "-x", "200", "-y", "50", "bash --norc --noprofile");
  if (res.code !== 0) throw new Error(`tmux new-session ${target} failed: ${res.stderr.trim()}`);
  const shell = shellSession(ctx);
  const checks: Check[] = [];
  let t = await startTtyd(target, true);
  try {
    if (!t) throw new Error("ttyd failed to start on 127.0.0.1 and lo0");
    checks.push(checkLoopback(t), await checkHttp(t));
    const native = await attachNativeClient(target);
    const sizeBefore = windowSize(target);
    const same = await wsSession(t, `http://127.0.0.1:${t.port}`, "echo sbspike-ttyd-$((40+2))\r", target);
    const wrote = capture(shell, "f3").includes("sbspike-ttyd-42");
    checks.push(check("f3", "Same-origin websocket client can write to the pane (-W)", same.opened && wrote,
      `opened=${same.opened}; echo executed=${wrote}; output bytes=${same.output.length}`, ["panes/f-shell-f3.txt"]));
    const evil = await wsSession(t, "http://evil.example", "echo sbspike-ttyd-$((40+3))\r");
    const evilWrote = capture(shell, "f4").includes("sbspike-ttyd-43");
    checks.push(check("f4", "Cross-origin websocket is rejected (-O)", !evilWrote,
      `opened=${evil.opened}; echo executed=${evilWrote}; error=${evil.error ?? "none"}`));
    t.proc.kill();
    t = await startTtyd(target, false);
    const control = t ? await wsSession(t, `http://127.0.0.1:${t.port}`, undefined, target) : undefined;
    checks.push(check("f5", "With a native client attached, a browser client using -f ignore-size does not resize the window",
      native ? same.sizeWhileAttached === sizeBefore : null,
      `native client attached=${native}; native size ${sizeBefore}; with ignore-size browser ${same.sizeWhileAttached ?? "?"}; control without flag ${control?.sizeWhileAttached ?? "?"}`));
  } finally {
    t?.proc.kill();
    outer("kill-server");
    tmux("kill-session", "-t", target);
  }
  const result = buildResult(ctx, "f", TITLE, started, checks, ["f1", "f2", "f3", "f4", "f5"], "");
  result.decision = `ttyd flags: -i ${checks[0]?.observed.match(/iface=(\S+)/)?.[1] ?? "?"} -W -O -b <base> + 'tmux attach -f ignore-size': ${result.verdict}`;
  return result;
}

/** Manual browser check: keeps a claude session + ttyd up for SBSPIKE_MANUAL_SECONDS (default 300). */
export async function manual(ctx: ScenarioContext): Promise<void> {
  const s = await startClaude({ id: "f-claude", runDir: ctx.runDir, settingsFile: ctx.settings.cmd });
  const t = await startTtyd(s.name, true);
  if (!t) throw new Error("ttyd failed to start");
  const seconds = Number(process.env.SBSPIKE_MANUAL_SECONDS ?? 300);
  console.log(`MANUAL CHECK → open http://127.0.0.1:${t.port}${BASE_PATH}/ and type: ${OK_PROMPT}`);
  console.log(`(native attach: tmux -L ${SOCKET} attach -t ${s.name}) — closing in ${seconds}s`);
  await Bun.sleep(seconds * 1000);
  capture(s, "manual-final");
  t.proc.kill();
}
