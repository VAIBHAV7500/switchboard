import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachPlan, newCommand, parseNewArgs, realNewDeps, resolveDir, type NewDeps } from "../../src/cli/new";
import type { LaunchResult } from "../../src/server/launcher";
import type { TmuxRun } from "../../src/server/tmux";
import { tmp } from "../helpers";

const result: LaunchResult = { session: "sb-demo", pane: "%4", socket: "/tmp/tmux-1/default", pid: 4242, dir: "/work/repo" };

describe("parseNewArgs", () => {
  test("name, optional folder, --detach anywhere before --, claude args after --", () => {
    expect(parseNewArgs(["demo"])).toEqual({ name: "demo", dir: undefined, detach: false, claudeArgs: [] });
    expect(parseNewArgs(["demo", "~/d", "--detach", "--", "--model", "haiku"])).toEqual({ name: "demo", dir: "~/d", detach: true, claudeArgs: ["--model", "haiku"] });
    expect(parseNewArgs(["--detach", "demo", "--", "--detach"])).toEqual({ name: "demo", dir: undefined, detach: true, claudeArgs: ["--detach"] });
  });

  test("accepts a harness and rejects unknown or missing ones", () => {
    expect(parseNewArgs(["--harness", "claude", "demo"])).toEqual({ name: "demo", dir: undefined, detach: false, claudeArgs: [], harness: "claude" });
    expect(parseNewArgs(["--harness", "unknown"])).toEqual({ error: "unknown or missing harness" });
    expect(parseNewArgs(["--harness"])).toEqual({ error: "unknown or missing harness" });
  });

  test("the name is optional; an empty or blank name counts as omitted so a folder can still be given", () => {
    expect(parseNewArgs([])).toEqual({ name: undefined, dir: undefined, detach: false, claudeArgs: [] });
    expect(parseNewArgs(["--detach"])).toEqual({ name: undefined, dir: undefined, detach: true, claudeArgs: [] });
    expect(parseNewArgs(["", "~/d"])).toEqual({ name: undefined, dir: "~/d", detach: false, claudeArgs: [] });
    expect(parseNewArgs(["  "])).toEqual({ name: undefined, dir: undefined, detach: false, claudeArgs: [] });
  });

  test("unknown options and extra arguments are usage errors", () => {
    expect(parseNewArgs(["demo", "--model"])).toEqual({ error: "unknown option: --model" });
    expect(parseNewArgs(["demo", "a", "b"])).toEqual({ error: "unexpected argument: b" });
  });
});

describe("resolveDir", () => {
  test("defaults to the current folder; relative paths resolve against it; ~ and absolute pass through", () => {
    expect(resolveDir(undefined, "/here")).toBe("/here");
    expect(resolveDir("sub/dir", "/here")).toBe("/here/sub/dir");
    expect(resolveDir("../x", "/here/a")).toBe("/here/x");
    expect(resolveDir("~/x", "/here")).toBe("~/x");
    expect(resolveDir("/abs", "/here")).toBe("/abs");
  });
});

describe("attachPlan", () => {
  const ctx = { detach: false, isTty: true, insideTmux: false, serverArgs: [] as string[] };

  test("attaches from a plain interactive terminal, with an exact target", () => {
    const plan = attachPlan(result, ctx);
    expect(plan.kind).toBe("attach");
    expect(plan.kind === "attach" && plan.args).toEqual(["attach-session", "-t", "=sb-demo"]);
  });

  test("inside tmux it prints a quoted switch-client instead of running it", () => {
    const plan = attachPlan(result, { ...ctx, insideTmux: true });
    expect(plan).toEqual({ kind: "print", message: expect.stringContaining("tmux switch-client -t '=sb-demo'") });
  });

  test("--detach or no TTY prints a quoted attach; a private server is included", () => {
    expect(attachPlan(result, { ...ctx, detach: true }).message).toContain("tmux attach -t '=sb-demo'");
    expect(attachPlan(result, { ...ctx, isTty: false }).kind).toBe("print");
    expect(attachPlan(result, { ...ctx, detach: true, serverArgs: ["-L", "sbt"] }).message).toContain("tmux -L sbt attach -t '=sb-demo'");
  });
});

describe("newCommand", () => {
  const home = tmp("sbnew-");
  mkdirSync(join(home, "repo"));

  function deps(over: Partial<NewDeps> = {}, created = `sb-demo\t%4\t/tmp/tmux-1/default\t4242\n`) {
    const out: string[] = [];
    const err: string[] = [];
    const attached: string[][] = [];
    const calls: string[][] = [];
    const run: TmuxRun = (args) => (calls.push(args), args.includes("has-session") ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: created, stderr: "" });
    const d: NewDeps = {
      config: { run, serverArgs: [], bins: { claude: "/bin/claude" }, env: {}, home },
      cwd: home,
      isTty: true,
      insideTmux: false,
      attach: async (args) => (attached.push(args), 0),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      ...over,
    };
    return { d, out, err, attached, calls };
  }

  test("creates the session in the given folder and attaches", async () => {
    const t = deps();
    expect(await newCommand(["demo", "repo"], t.d)).toBe(0);
    expect(t.attached).toEqual([["attach-session", "-t", "=sb-demo"]]);
    expect(t.out[0]).toContain(`in ${join(home, "repo")}`);
  });

  test("claude args after -- reach the tmux command; attach's exit code is returned", async () => {
    const t = deps({ attach: async (args) => (t.attached.push(args), 3) });
    expect(await newCommand(["demo", "repo", "--", "--model", "haiku"], t.d)).toBe(3);
    const create = t.calls.find((c) => c.includes("new-session")) ?? [];
    expect(create.slice(create.indexOf("/bin/claude"), create.indexOf(";"))).toEqual(["/bin/claude", "--model", "haiku"]);
  });

  test("--detach on a private tmux server prints the matching attach command", async () => {
    const t = deps();
    t.d.config = { ...t.d.config, serverArgs: ["-L", "sbt"] };
    expect(await newCommand(["demo", "--detach"], t.d)).toBe(0);
    expect(t.attached).toEqual([]);
    expect(t.out.join("\n")).toContain("tmux -L sbt attach -t '=sb-demo'");
    expect(t.calls[0]?.slice(0, 2)).toEqual(["-L", "sbt"]);
  });

  test("inside tmux it only prints how to switch", async () => {
    const t = deps({ insideTmux: true });
    expect(await newCommand(["demo"], t.d)).toBe(0);
    expect(t.attached).toEqual([]);
    expect(t.out.join("\n")).toContain("switch-client -t '=sb-demo'");
  });

  test("without a name it starts a session with a random 8-hex name in the current folder", async () => {
    const t = deps({}, `sb-3f2a1c9e\t%4\t/tmp/tmux-1/default\t4242\n`);
    expect(await newCommand([], t.d)).toBe(0);
    const create = t.calls.find((c) => c.includes("new-session")) ?? [];
    expect(create[create.indexOf("-s") + 1]).toMatch(/^sb-[0-9a-f]{8}$/);
    expect(t.out[0]).toContain(`in ${home}`);
  });

  test("uses the configured default, and --harness overrides it", async () => {
    const t = deps({ defaultHarness: "codex" });
    t.d.config.bins.codex = "/bin/codex";
    expect(await newCommand(["demo"], t.d)).toBe(0);
    expect(t.calls.find((c) => c.includes("new-session"))).toContain("/bin/codex");
    t.calls.length = 0;
    expect(await newCommand(["demo", "--harness", "claude"], t.d)).toBe(0);
    expect(t.calls.find((c) => c.includes("new-session"))).toContain("/bin/claude");
  });

  test("reports the selected missing binary without falling back", async () => {
    const t = deps({ defaultHarness: "codex" });
    expect(await newCommand(["demo"], t.d)).toBe(1);
    expect(t.err[0]).toContain("codex command was not found on PATH");
    expect(t.err[0]).toContain("--harness claude");
    expect(t.calls).toEqual([]);
  });

  test("reads the saved default from the configured Switchboard home", () => {
    const configHome = tmp("sbnew-config-");
    writeFileSync(join(configHome, "config.json"), JSON.stringify({ defaultHarness: "opencode" }));
    expect(realNewDeps({ SWITCHBOARD_HOME: configHome }).defaultHarness).toBe("opencode");
  });

  test("shows help for sb new", async () => {
    const t = deps();
    expect(await newCommand(["--help"], t.d)).toBe(0);
    expect(t.out[0]).toContain("--harness");
    expect(t.calls).toEqual([]);
  });

  test("usage errors exit 2; launch errors exit 1 with the reason", async () => {
    const usage = deps();
    expect(await newCommand(["--bogus"], usage.d)).toBe(2);
    expect(usage.err[0]).toContain("Usage: sb new");
    const missing = deps();
    expect(await newCommand(["demo", "nope"], missing.d)).toBe(1);
    expect(missing.err[0]).toContain("Folder not found");
    expect(missing.attached).toEqual([]);
  });
});
