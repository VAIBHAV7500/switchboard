import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  LaunchError,
  launchConfig,
  launchSession,
  newSessionArgs,
  parseLaunchOutput,
  resumeArgs,
  resumeName,
  randomSessionName,
  safeSessionName,
  validateDir,
  type LaunchConfig,
} from "../../src/server/launcher";
import type { CmdResult, TmuxRun } from "../../src/server/tmux";
import { tmp } from "../helpers";

const home = tmp("sbhome-");
mkdirSync(join(home, "repo"));
writeFileSync(join(home, "file.txt"), "x");

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof LaunchError ? e.code : `other: ${String(e)}`;
  }
  return undefined;
}

describe("randomSessionName (a session started without a name)", () => {
  test("is the first 8 hex digits of a random UUID, so the tmux session reads sb-<8 hex>", () => {
    expect(randomSessionName(() => "3f2a1c9e-7b4d-4e0a-9c21-5d8f6a2b1e47")).toBe("3f2a1c9e");
    expect(randomSessionName(() => "3f2a-1c9e-7b4d")).toBe("3f2a1c9e");
    const name = randomSessionName();
    expect(name).toMatch(/^[0-9a-f]{8}$/);
    expect(safeSessionName(name)).toBe(`sb-${name}`);
  });

  test("differs from one session to the next", () => {
    expect(new Set(Array.from({ length: 50 }, () => randomSessionName())).size).toBe(50);
  });
});

describe("safeSessionName", () => {
  test("keeps letters, digits, - and _; replaces the rest; adds the sb- prefix once", () => {
    expect(safeSessionName("demo")).toBe("sb-demo");
    expect(safeSessionName("a.b:c")).toBe("sb-a-b-c");
    expect(safeSessionName("../x")).toBe("sb----x");
    expect(safeSessionName("  my feature  ")).toBe("sb-my-feature");
    expect(safeSessionName("sb-already")).toBe("sb-already");
  });

  test("is at most 40 characters plus the prefix", () => {
    expect(safeSessionName("a".repeat(80))).toBe(`sb-${"a".repeat(40)}`);
  });

  test("empty or symbol-only names are refused", () => {
    for (const bad of ["", "   ", "...", "-_-"]) expect(code(() => safeSessionName(bad))).toBe("invalid-name");
  });
});

describe("validateDir", () => {
  test("expands ~ and ~/, normalises, and requires an existing folder", () => {
    expect(validateDir("~", home)).toBe(home);
    expect(validateDir("~/repo", home)).toBe(join(home, "repo"));
    expect(validateDir(`${home}/repo/../repo/`, home)).toBe(join(home, "repo"));
  });

  test("relative, empty, missing and non-folder paths are refused (tmux would silently use $HOME)", () => {
    for (const bad of ["repo", "./repo", "", "  ", "~/missing", join(home, "file.txt"), "~other/x"]) expect(code(() => validateDir(bad, home))).toBe("invalid-dir");
  });
});

describe("newSessionArgs", () => {
  const spec = { session: "sb-demo", harness: "claude", dir: "/work/repo", env: { SWITCHBOARD_HOME: "/h" }, claude: "/bin/claude", args: [] as string[], serverArgs: [] as string[] };

  test("detached session in the folder, env via -e, printing its name, pane, socket and pid; claude exec'd via env", () => {
    expect(newSessionArgs({ ...spec, args: ["--model", "haiku"] })).toEqual([
      "new-session", "-d", "-s", "sb-demo", "-c", "/work/repo", "-e", "SWITCHBOARD_HOME=/h",
      "-P", "-F", "#{session_name}\t#{pane_id}\t#{socket_path}\t#{pane_pid}", "--", "/usr/bin/env", "--", "/bin/claude", "--model", "haiku",
      ";", "set-option", "-t", "=sb-demo:", "@sb-harness", "claude",
      ";", "set-option", "-w", "-t", "=sb-demo:", "remain-on-exit", "failed",
    ]);
  });

  const command = (args: string[]) => args.slice(args.indexOf("/usr/bin/env"), args.indexOf(";"));

  test("never a shell string: even a lone binary with spaces and quotes stays one argv element", () => {
    expect(command(newSessionArgs({ ...spec, claude: "/Apps/My Tools/it's/claude" }))).toEqual(["/usr/bin/env", "--", "/Apps/My Tools/it's/claude"]);
    expect(newSessionArgs({ ...spec, serverArgs: ["-L", "t"] }).slice(0, 3)).toEqual(["-L", "t", "new-session"]);
  });

  test("the folder is a tmux format, so # is escaped (a folder named #(cmd) must not run cmd)", () => {
    const args = newSessionArgs({ ...spec, dir: "/work/#(touch pwned)/#S" });
    expect(args[args.indexOf("-c") + 1]).toBe("/work/##(touch pwned)/##S");
  });

  test("a trailing ; would split the tmux command, so it is escaped in the folder, env and claude args", () => {
    const args = newSessionArgs({ ...spec, dir: "/work/odd;", env: { SWITCHBOARD_HOME: "/h;" }, args: ["-p", "fix it;", ";"] });
    expect(args[args.indexOf("-c") + 1]).toBe("/work/odd\\;");
    expect(args[args.indexOf("-e") + 1]).toBe("SWITCHBOARD_HOME=/h\\;");
    expect(command(args)).toEqual(["/usr/bin/env", "--", "/bin/claude", "-p", "fix it\\;", "\\;"]);
    expect(args.filter((a) => a === ";")).toHaveLength(2);
  });
});

describe("parseLaunchOutput", () => {
  test("reads session, pane, socket and the claude pid", () => {
    expect(parseLaunchOutput("sb-demo\t%12\t/private/tmp/tmux-501/default\t4242\n", "/d")).toEqual({ session: "sb-demo", pane: "%12", socket: "/private/tmp/tmux-501/default", pid: 4242, dir: "/d" });
  });

  test("anything else is a tmux failure", () => {
    for (const bad of ["", "sb-demo", "sb-demo\t12\t/s\t1", "sb-demo\t%1\trelative\t1", "sb-demo\t%1\t/s", "sb-demo\t%1\t/s\tx", "sb-demo\t%1\t/s\t0"]) {
      expect(code(() => parseLaunchOutput(bad, "/d"))).toBe("tmux-failed");
    }
  });
});

describe("launchSession", () => {
  const ok = (stdout = ""): CmdResult => ({ code: 0, stdout, stderr: "" });
  const fail = (stderr = ""): CmdResult => ({ code: 1, stdout: "", stderr });
  function config(answers: { has?: CmdResult; panes?: CmdResult; create?: CmdResult }, over: Partial<LaunchConfig> = {}) {
    const calls: string[][] = [];
    const run: TmuxRun = (args) => {
      calls.push(args);
      if (args.includes("has-session")) return answers.has ?? fail("can't find session");
      if (args.includes("list-panes")) return answers.panes ?? ok("0\n");
      if (args.includes("kill-session")) return ok();
      return answers.create ?? ok(`sb-demo\t%7\t/tmp/tmux-1/default\t4242\n`);
    };
    return { calls, cfg: { run, serverArgs: [], bins: { claude: "/bin/claude" }, env: {}, home, ...over } satisfies LaunchConfig };
  }

  test("checks the exact name is free, then creates the session and returns its pane", () => {
    const { calls, cfg } = config({});
    expect(launchSession(cfg, { name: "demo", dir: "~/repo", args: ["--resume", "abc"] })).toEqual({ session: "sb-demo", pane: "%7", socket: "/tmp/tmux-1/default", pid: 4242, dir: join(home, "repo") });
    expect(calls[0]).toEqual(["has-session", "-t", "=sb-demo"]);
    expect(calls[1]).toContain("CODEX_THREAD_ID");
    expect(calls[1]).not.toContain("TMUX_PANE");
    expect(calls[1]?.slice(calls[1].indexOf("/bin/claude"), calls[1].indexOf(";"))).toEqual(["/bin/claude", "--resume", "abc"]);
  });

  test("launches and resumes Codex with its binary and arguments", () => {
    const { cfg, calls } = config({}, { bins: { codex: "/bin/codex" } });
    launchSession(cfg, { name: "demo", dir: "~/repo", harness: "codex", model: "gpt-5.5", effort: "high" });
    const argv = calls[1]!;
    expect(argv.slice(argv.indexOf("/bin/codex"), argv.indexOf(";"))).toEqual(["/bin/codex", "--no-daemon", "-m", "gpt-5.5", "-c", "model_reasoning_effort=high"]);
    expect(resumeArgs("0f8e2c4a-1b2c-4d5e-8f90-123456789abc", "codex")).toEqual(["resume", "0f8e2c4a-1b2c-4d5e-8f90-123456789abc"]);
    launchSession(cfg, { name: "resume", dir: "~/repo", harness: "codex", args: resumeArgs("0f8e2c4a-1b2c-4d5e-8f90-123456789abc", "codex") });
    const resumed = calls[3]!;
    expect(resumed.slice(resumed.indexOf("/bin/codex"), resumed.indexOf(";"))).toEqual(["/bin/codex", "--no-daemon", "resume", "0f8e2c4a-1b2c-4d5e-8f90-123456789abc"]);
    expect(code(() => resumeArgs("bad", "codex"))).toBe("invalid-session");
  });

  test("an existing session with a live pane (or a create race) is 'exists' and is left alone", () => {
    const live = config({ has: ok(), panes: ok("1\n0\n") });
    expect(code(() => launchSession(live.cfg, { name: "demo", dir: "~/repo" }))).toBe("exists");
    expect(live.calls.some((c) => c.includes("kill-session"))).toBe(false);
    expect(code(() => launchSession(config({ create: fail("duplicate session: sb-demo") }).cfg, { name: "demo", dir: "~/repo" }))).toBe("exists");
  });

  test("a session Switchboard can't inspect (list-panes fails or lists nothing) is never killed", () => {
    for (const panes of [fail("can't find session"), ok("")]) {
      const unknown = config({ has: ok(), panes });
      expect(code(() => launchSession(unknown.cfg, { name: "demo", dir: "~/repo" }))).toBe("exists");
      expect(unknown.calls.some((c) => c.includes("kill-session"))).toBe(false);
    }
  });

  test("once tmux printed the new pane, a failing later step (remain-on-exit on tmux < 3.3) still counts as launched", () => {
    const old = config({ create: { code: 1, stdout: "sb-demo\t%7\t/tmp/tmux-1/default\t4242\n", stderr: "invalid value: failed" } });
    expect(launchSession(old.cfg, { name: "demo", dir: "~/repo" }).pane).toBe("%7");
  });

  test("a leftover session whose panes all exited (kept to show an error) is replaced", () => {
    const dead = config({ has: ok(), panes: ok("1\n1\n") });
    expect(launchSession(dead.cfg, { name: "demo", dir: "~/repo" }).pane).toBe("%7");
    expect(dead.calls.find((c) => c.includes("kill-session"))).toEqual(["kill-session", "-t", "=sb-demo"]);
  });

  test("bad input fails before tmux runs; a missing claude or a tmux error is reported", () => {
    const bad = config({});
    expect(code(() => launchSession(bad.cfg, { name: "!!", dir: "~/repo" }))).toBe("invalid-name");
    expect(code(() => launchSession(bad.cfg, { name: "demo", dir: "~/missing" }))).toBe("invalid-dir");
    expect(bad.calls).toEqual([]);
    expect(code(() => launchSession(config({}, { bins: {} }).cfg, { name: "demo", dir: "~/repo" }))).toBe("no-binary");
    expect(code(() => launchSession(config({ create: fail("server exited unexpectedly") }).cfg, { name: "demo", dir: "~/repo" }))).toBe("tmux-failed");
  });
});

describe("resume", () => {
  test("only a session-id-shaped value becomes --resume", () => {
    expect(resumeArgs("0f8e2c4a-1b2c-4d5e-8f90-123456789abc")).toEqual(["--resume", "0f8e2c4a-1b2c-4d5e-8f90-123456789abc"]);
    for (const bad of ["; rm -rf ~", "--help", "abc", "0f8e2c4a 1b2c", "x".repeat(10)]) expect(code(() => resumeArgs(bad))).toBe("invalid-session");
    expect(resumeName("0f8e2c4a-1b2c-4d5e")).toBe("resume-0f8e2c4a");
  });
});

describe("launchConfig", () => {
  test("default server and PATH lookup; SWITCHBOARD_TMUX_SOCKET, SWITCHBOARD_CLAUDE_BIN and SWITCHBOARD_HOME override", () => {
    const plain = launchConfig({ PATH: "/nonexistent", HOME: home });
    expect(plain.serverArgs).toEqual([]);
    expect(plain.bins.claude).toBeUndefined();
    expect(plain.env).toEqual({});
    expect(plain.home).toBe(home);
    const custom = launchConfig({ PATH: "/nonexistent", HOME: home, SWITCHBOARD_TMUX_SOCKET: "sbt", SWITCHBOARD_CLAUDE_BIN: "/x/claude", SWITCHBOARD_HOME: "/sbh" });
    expect(custom.serverArgs).toEqual(["-L", "sbt"]);
    expect(custom.bins.claude).toBe("/x/claude");
    expect(custom.env).toEqual({ SWITCHBOARD_HOME: "/sbh" });
  });


});
