import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { argLiteral, attachArgs, checkSocket, clampSize, formatLiteral, isPaneId, killSessionCommand, nativeGrid, ownedSessions, paneLocation, promptInputCommands, serverArgs, terminalEnv, tmuxRunner, webSessionName, type TmuxRun } from "../../src/server/tmux";
import { tmp } from "../helpers";

const dir = tmp("sbtmux-");
const sockPath = join(dir, "t.sock");
const listener = Bun.listen({ unix: sockPath, socket: { data() {} } });
afterAll(() => listener.stop(true));

describe("isPaneId", () => {
  test("accepts only %<digits>", () => {
    expect(isPaneId("%3")).toBe(true);
    expect(isPaneId("%120")).toBe(true);
    for (const bad of ["%", "3", "%3;x", "%3 ", " %3", "%-1", "%3\n", "@3", "", undefined, 3]) expect(isPaneId(bad)).toBe(false);
  });
});

describe("checkSocket", () => {
  const uid = process.getuid!();

  test("a unix socket owned by this user is accepted", () => {
    expect(checkSocket(sockPath, uid)).toEqual({ ok: true });
  });

  test("relative, missing, regular-file and symlinked paths are refused", () => {
    const file = join(dir, "plain");
    writeFileSync(file, "x");
    const link = join(dir, "link.sock");
    symlinkSync(sockPath, link);
    expect(checkSocket("t.sock", uid)).toEqual({ ok: false, reason: "not-absolute" });
    expect(checkSocket(join(dir, "missing.sock"), uid)).toEqual({ ok: false, reason: "missing" });
    expect(checkSocket(file, uid)).toEqual({ ok: false, reason: "not-a-socket" });
    expect(checkSocket(link, uid)).toEqual({ ok: false, reason: "not-a-socket" });
  });

  test("a socket owned by another user is refused", () => {
    expect(checkSocket(sockPath, uid + 1)).toEqual({ ok: false, reason: "not-owner" });
  });
});

describe("paneLocation", () => {
  const runner = (code: number, stdout: string, stderr = ""): { run: TmuxRun; calls: string[][] } => {
    const calls: string[][] = [];
    return { run: (args) => (calls.push(args), { code, stdout, stderr }), calls };
  };

  test("asks tmux on the given socket for the pane's session and window", () => {
    const r = runner(0, "work\t@2\n");
    expect(paneLocation(r.run, "/tmp/s", "%3")).toEqual({ session: "work", windowId: "@2" });
    expect(r.calls[0]).toEqual(["-S", "/tmp/s", "display-message", "-p", "-t", "%3", "#{session_name}\t#{window_id}"]);
  });

  test("a missing pane or unexpected output throws", () => {
    expect(() => paneLocation(runner(1, "", "can't find pane: %9").run, "/tmp/s", "%9")).toThrow(/can't find pane/);
    expect(() => paneLocation(runner(0, "work\n").run, "/tmp/s", "%3")).toThrow(/not found/);
    expect(() => paneLocation(runner(0, "work\t2\n").run, "/tmp/s", "%3")).toThrow(/not found/);
  });
});

describe("ownedSessions: what closing a session kills", () => {
  /** `list-panes -a` lines: pane id, pane pid, session name. */
  const panes = (...rows: string[]): { run: TmuxRun; calls: string[][] } => {
    const calls: string[][] = [];
    return { run: (args) => (calls.push(args), { code: 0, stdout: rows.map((r) => `${r}\n`).join(""), stderr: "" }), calls };
  };

  test("the sb-* session running this Claude, asked for on the session's own socket", () => {
    const r = panes("%3\t4242\tsb-demo", "%4\t5555\tsb-other");
    expect(ownedSessions(r.run, "/tmp/s", "%3", 4242)).toEqual(["sb-demo"]);
    expect(r.calls).toEqual([["-S", "/tmp/s", "list-panes", "-a", "-F", "#{pane_id}\t#{pane_pid}\t#{session_name}"]]);
  });

  test("and every browser terminal grouped with it, since they share its window", () => {
    const r = panes("%3\t4242\tsb-demo", "%3\t4242\tsbweb-0a1b2c3d", "%3\t4242\tsbweb-4e5f6a7b", "%5\t6000\tsbweb-ffffffff");
    expect(ownedSessions(r.run, "/tmp/s", "%3", 4242)).toEqual(["sb-demo", "sbweb-0a1b2c3d", "sbweb-4e5f6a7b"]);
  });

  test("a tmux session the user started is left alone, even when its pane runs this Claude", () => {
    expect(ownedSessions(panes("%3\t4242\twork").run, "/tmp/s", "%3", 4242)).toEqual([]);
    expect(ownedSessions(panes("%3\t4242\twork", "%3\t4242\tsbweb-0a1b2c3d").run, "/tmp/s", "%3", 4242)).toEqual([]);
    // Names that only look like Switchboard's (no dash) don't count.
    expect(ownedSessions(panes("%3\t4242\tsbx", "%3\t4242\tsbweb").run, "/tmp/s", "%3", 4242)).toEqual([]);
  });

  test("a session the user grouped with an sb-* one by hand is not killed", () => {
    expect(ownedSessions(panes("%3\t4242\tsb-demo", "%3\t4242\tmine").run, "/tmp/s", "%3", 4242)).toEqual(["sb-demo"]);
  });

  test("nothing when the pane no longer runs this Claude (pid differs: a reused pane id) or is gone", () => {
    expect(ownedSessions(panes("%3\t9999\tsb-demo").run, "/tmp/s", "%3", 4242)).toEqual([]);
    expect(ownedSessions(panes("%30\t4242\tsb-demo").run, "/tmp/s", "%3", 4242)).toEqual([]);
    expect(ownedSessions(panes().run, "/tmp/s", "%3", 4242)).toEqual([]);
  });

  test("nothing when tmux fails or answers garbage", () => {
    const failing: TmuxRun = () => ({ code: 1, stdout: "%3\t4242\tsb-demo\n", stderr: "no server running" });
    expect(ownedSessions(failing, "/tmp/s", "%3", 4242)).toEqual([]);
    expect(ownedSessions(panes("%3", "%3\t4242").run, "/tmp/s", "%3", 4242)).toEqual([]);
  });

  test("a session listed twice is killed once", () => {
    expect(ownedSessions(panes("%3\t4242\tsb-demo", "%3\t4242\tsb-demo").run, "/tmp/s", "%3", 4242)).toEqual(["sb-demo"]);
  });

  test("killSessionCommand matches the name exactly (=) and keeps a trailing ; literal", () => {
    expect(killSessionCommand("/tmp/s", "sb-demo")).toEqual(["-S", "/tmp/s", "kill-session", "-t", "=sb-demo"]);
    expect(killSessionCommand("/tmp/s", "sb-x;")).toEqual(["-S", "/tmp/s", "kill-session", "-t", "=sb-x\\;"]);
  });
});

describe("nativeGrid", () => {
  const clients = (stdout: string, code = 0): TmuxRun => () => ({ code, stdout, stderr: "" });
  const line = (flags: string, win: string, w: number, h: number, status = "on") => `${flags}\t${win}\t${w}\t${h}\t${status}`;

  test("the grid of a native client on this window: window size plus its status line", () => {
    expect(nativeGrid(clients(`${line("attached,focused,UTF-8", "@2", 60, 44)}\n`), "/s", "@2")).toEqual({ cols: 60, rows: 45 });
    expect(nativeGrid(clients(line("attached", "@2", 60, 44, "off")), "/s", "@2")).toEqual({ cols: 60, rows: 44 });
    expect(nativeGrid(clients(line("attached", "@2", 60, 44, "2")), "/s", "@2")).toEqual({ cols: 60, rows: 46 });
  });

  test("browser clients (ignore-size), other windows, failures and garbage don't count", () => {
    const browserOnly = line("attached,focused,ignore-size,active-pane,UTF-8", "@2", 130, 26);
    expect(nativeGrid(clients(browserOnly), "/s", "@2")).toBeUndefined();
    expect(nativeGrid(clients(line("attached", "@7", 60, 44)), "/s", "@2")).toBeUndefined();
    expect(nativeGrid(clients(`${browserOnly}\n${line("attached", "@2", 200, 49)}`), "/s", "@2")).toEqual({ cols: 200, rows: 50 });
    expect(nativeGrid(clients(line("attached", "@2", 60, 44), 1), "/s", "@2")).toBeUndefined();
    expect(nativeGrid(clients("attached\t@2\tx\ty\ton"), "/s", "@2")).toBeUndefined();
    expect(nativeGrid(clients(""), "/s", "@2")).toBeUndefined();
  });
});

describe("attachArgs", () => {
  test("a grouped session with ignore-size,active-pane that destroys itself when detached", () => {
    expect(attachArgs({ sock: "/tmp/s", session: "work", windowId: "@2", pane: "%3", web: "sbweb-1" })).toEqual([
      "-S", "/tmp/s",
      "new-session", "-t", "=work", "-s", "sbweb-1", "-f", "ignore-size,active-pane",
      ";", "set-option", "-t", "sbweb-1", "destroy-unattached", "on",
      ";", "select-window", "-t", "sbweb-1:@2",
      ";", "select-pane", "-t", "%3",
    ]);
  });

  test("web session names are sbweb- plus 8 hex digits and unique", () => {
    const a = webSessionName();
    expect(a).toMatch(/^sbweb-[0-9a-f]{8}$/);
    expect(webSessionName()).not.toBe(a);
  });
});

describe("environment and sizes", () => {
  test("terminalEnv drops tmux/Claude session markers and undefined values, and sets TERM", () => {
    const env = terminalEnv({ PATH: "/bin", TMUX: "/tmp/x,1,0", TMUX_PANE: "%1", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", TERM: "dumb", EMPTY: undefined });
    expect(env).toEqual({ PATH: "/bin", TERM: "xterm-256color" });
  });

  test("the runner reports a missing tmux binary as a failed command instead of throwing", () => {
    expect(tmuxRunner({ PATH: "/nonexistent" })(["-V"])).toEqual({ code: 127, stdout: "", stderr: "tmux is not installed or not on PATH; install it with `brew install tmux` (or run `sb install`)" });
  });

  test("a tmux that doesn't answer is killed after the timeout instead of blocking the server", () => {
    const bin = tmp("sbfaketmux-");
    // Absolute path: PATH holds only the fake tmux, so a bare `sleep` would fail fast with 127 instead of hanging.
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\nexec /bin/sleep 5\n");
    chmodSync(join(bin, "tmux"), 0o755);
    const started = Date.now();
    expect(tmuxRunner({ PATH: bin }, 150)(["-V"])).toEqual({ code: 124, stdout: "", stderr: "tmux did not answer within 150 ms" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("escaping: a trailing ; becomes \\; (not a separator); # becomes ## in formats", () => {
    expect(argLiteral("fix it;")).toBe("fix it\\;");
    expect(argLiteral(";")).toBe("\\;");
    expect(argLiteral("a;b")).toBe("a;b");
    expect(formatLiteral("/w/#(touch x)/#S")).toBe("/w/##(touch x)/##S");
    // -S is a global option (never unescaped by tmux), so only the command's target is escaped.
    expect(attachArgs({ sock: "/tmp/s;", session: "odd;", windowId: "@1", pane: "%1", web: "sbweb-1" }).slice(0, 5)).toEqual(["-S", "/tmp/s;", "new-session", "-t", "=odd\\;"]);
  });

  test("serverArgs selects a private server only when named", () => {
    expect(serverArgs(undefined)).toEqual([]);
    expect(serverArgs("")).toEqual([]);
    expect(serverArgs("sbtest")).toEqual(["-L", "sbtest"]);
  });

  test("clampSize: integers clamped to 2..1000, anything else falls back", () => {
    expect(clampSize("120", 80)).toBe(120);
    expect(clampSize(40, 80)).toBe(40);
    expect(clampSize("0", 80)).toBe(2);
    expect(clampSize(-5, 24)).toBe(2);
    expect(clampSize("5000", 80)).toBe(1000);
    for (const bad of [null, undefined, "", "abc", "1.5", 1.5, NaN, {}]) expect(clampSize(bad, 80)).toBe(80);
  });
});

describe("modeFromScreen: the permission mode Claude's footer shows", () => {
  const { modeFromScreen } = require("../../src/server/tmux") as typeof import("../../src/server/tmux");
  test.each([
    ["  ⏸ plan mode on (shift+tab to cycle)", "plan"],
    ["  ⏵⏵ accept edits on (shift+tab to cycle)", "acceptEdits"],
    ["  ⏵⏵ bypass permissions on (shift+tab to cycle)", "bypassPermissions"],
    ["  ⏵⏵ auto mode on (shift+tab to cycle)", "auto"],
    ["  ? for shortcuts", "default"],
    ["", "default"],
  ])("%p → %p", (footer, mode) => expect(modeFromScreen(`> \n${footer}\n\n`)).toBe(mode));

  test("ignores mode text that scrolled up out of the footer", () => {
    const screen = ["the docs say plan mode on", ...Array(10).fill("output"), "> ", "  ? for shortcuts"].join("\n");
    expect(modeFromScreen(screen)).toBe("default");
  });
});

describe("promptInputCommands", () => {
  test.each(["find . -exec rm {} \\;", "a;", "#(id)", "#{pane_id}", "-x", "one\ntwo", "नमस्ते 🐈"])("preserves %p on stdin", (text) => {
    const commands = promptInputCommands("/s", "%3", text, [], () => "b");
    expect(commands[0]).toEqual({ args: ["-S", "/s", "load-buffer", "-b", "b", "-"], input: text });
    expect(commands[1]?.args).toEqual(["-S", "/s", "paste-buffer", "-p", "-d", "-b", "b", "-t", "%3"]);
    expect(commands[2]?.args.at(-1)).toBe("Enter");
  });
});
