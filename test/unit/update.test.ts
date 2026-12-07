import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUpdater, type UpdateCommandResult } from "../../src/core/update";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "sb-update-")); dirs.push(dir);
  const calls: string[][] = [];
  let failFetch = false;
  let dirty = false;
  const run = async (args: string[]): Promise<UpdateCommandResult> => {
    calls.push(args);
    const key = args.slice(1).join(" ");
    if (key.startsWith("fetch ") && failFetch) return { stdout: "", stderr: "offline", exitCode: 1 };
    const output: Record<string, string> = { "rev-parse --short HEAD": "old", "symbolic-ref --quiet --short HEAD": "main", "rev-parse --abbrev-ref --symbolic-full-name @{u}": "origin/main", "config --get branch.main.remote": "origin", "rev-list --left-right --count HEAD...@{u}": "0 1", "rev-parse @{u}": "new", "show @{u}:package.json": '{"version":"2.0.0"}', "log HEAD..@{u} --format=%s -n5": "Fix thing", "status --porcelain --untracked-files=no": dirty ? " M file" : "" };
    return { stdout: output[key] ?? "", exitCode: 0 };
  };
  return { dir, calls, run, offline: () => { failFetch = true; }, dirty: () => { dirty = true; } };
}
test("check preserves last successful update data on fetch failure", async () => {
  const f = fixture(); const updater = createUpdater({ root: f.dir, runFile: join(f.dir, "run.json"), run: f.run });
  expect((await updater.check()).status).toBe("available");
  f.offline(); const result = await updater.check();
  expect(result.status).toBe("unknown"); expect(result.error).toBe("offline"); expect(result.latest?.commit).toBe("new"); expect(result.behind).toBe(1);
});
test("apply rechecks blockers and runs update steps in order", async () => {
  const f = fixture(); const path = join(f.dir, "run.json"); const updater = createUpdater({ root: f.dir, runFile: path, run: f.run });
  f.dirty(); expect((await updater.apply()).blocker).toBeDefined(); expect(f.calls.some((c) => c[1] === "merge")).toBe(false);
  const g = fixture(); const other = createUpdater({ root: g.dir, runFile: join(g.dir, "run.json"), run: g.run });
  expect((await other.apply()).run?.state).toBe("done");
  const commands = g.calls.map((c) => c.slice(0, 2).join(" "));
  expect(commands.indexOf("git merge")).toBeLessThan(commands.indexOf(`${process.execPath} install`));
  expect(JSON.parse(readFileSync(join(g.dir, "run.json"), "utf8")).from).toBe("old");
});

test("checks and fast-forwards a real checkout against its upstream", async () => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "sb-update-git-")); dirs.push(dir);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  git(dir, "init", "--bare", "origin.git"); git(dir, "clone", "origin.git", "source");
  const source = join(dir, "source");
  git(source, "config", "user.email", "test@example.com"); git(source, "config", "user.name", "Test");
  writeFileSync(join(source, "package.json"), '{"version":"1.0.0"}');
  git(source, "add", "package.json"); git(source, "commit", "-m", "Initial"); git(source, "push", "-u", "origin", "HEAD");
  git(dir, "clone", "origin.git", "checkout");
  const initialUpdater = createUpdater({ root: join(dir, "checkout"), runFile: join(dir, "initial.json") });
  expect((await initialUpdater.check()).status).toBe("up-to-date");
  writeFileSync(join(source, "package.json"), '{"version":"2.0.0"}');
  git(source, "commit", "-am", "New release");
  for (let i = 0; i < 5; i++) git(source, "commit", "--allow-empty", "-m", `Extra ${i}`);
  git(source, "push");
  const updater = createUpdater({ root: join(dir, "checkout"), runFile: join(dir, "run.json") });
  const checked = await updater.check();
  expect(checked.status).toBe("available"); expect(checked.behind).toBe(6); expect(checked.latest?.version).toBe("2.0.0"); expect(checked.changes).toEqual(["Extra 4", "Extra 3", "Extra 2", "Extra 1", "Extra 0"]);
  git(join(dir, "checkout"), "remote", "set-url", "origin", join(dir, "missing.git"));
  const offline = await updater.check(); expect(offline.status).toBe("unknown"); expect(offline.behind).toBe(6); expect(offline.error).toBeDefined();
  git(join(dir, "checkout"), "remote", "set-url", "origin", join(dir, "origin.git"));
  writeFileSync(join(dir, "checkout", "untracked"), "ignored");
  expect((await updater.check()).blocker).toBeUndefined();
  writeFileSync(join(dir, "checkout", "package.json"), "dirty");
  expect((await updater.check()).blocker).toContain("local changes");
  git(join(dir, "checkout"), "checkout", "--", "package.json");
  const calls: string[][] = [];
  const applying = createUpdater({ root: join(dir, "checkout"), runFile: join(dir, "apply.json"), isServerRunning: () => true, run: async (args, opts) => {
    calls.push(args);
    if (args[0] !== "git") return { stdout: "", exitCode: 0 };
    try { return { stdout: execFileSync(args[0]!, args.slice(1), { cwd: opts.cwd, env: opts.env, stdio: "pipe" }).toString(), exitCode: 0 }; }
    catch (error) { return { stdout: "", stderr: String(error), exitCode: 1 }; }
  } });
  expect((await applying.apply()).run?.state).toBe("done");
  expect(git(join(dir, "checkout"), "rev-parse", "HEAD")).toBe(git(source, "rev-parse", "HEAD"));
  expect(calls.filter((c) => c[0] === process.execPath && c[1] !== "install").map((c) => c.at(-1))).toEqual(["install", "stop", "start"]);
  const checkout = join(dir, "checkout");
  git(checkout, "config", "user.email", "test@example.com"); git(checkout, "config", "user.name", "Test");
  git(checkout, "commit", "--allow-empty", "-m", "local");
  expect((await updater.check()).status).toBe("ahead");
  git(source, "commit", "--allow-empty", "-m", "remote"); git(source, "push");
  expect((await updater.check()).status).toBe("diverged");
  git(checkout, "checkout", "--detach"); expect((await updater.check()).blocker).toContain("Detached");
  git(checkout, "checkout", "-b", "no-upstream"); expect((await updater.check()).blocker).toContain("upstream");
  expect((await createUpdater({ root: dir, runFile: join(dir, "non-git.json") }).check()).blocker).toBe("Not a git checkout");
});

test("records post-merge failures with manual recovery and recognizes stale runs", async () => {
  const f = fixture(); const path = join(f.dir, "run.json");
  const run = async (args: string[]) => args[0] === process.execPath && args[1] === "install" ? { stdout: "", stderr: "install failed", exitCode: 1 } : f.run(args);
  const updater = createUpdater({ root: f.dir, runFile: path, run, now: () => 1000, isServerRunning: () => true });
  const result = await updater.apply();
  expect(result.run?.state).toBe("failed"); expect(result.run?.step).toBe("Installing dependencies"); expect(result.run?.error).toContain("install failed"); expect(result.run?.error).toContain("git reset --hard old");
  expect(f.calls.some((args) => args.at(-1) === "stop" || args.at(-1) === "start")).toBe(false);
  expect(f.calls.some((args) => args[1] === "reset")).toBe(false);
  const { writeFileSync, statSync } = await import("node:fs");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  writeFileSync(path, JSON.stringify({ state: "running", from: "old", startedAt: 1 }));
  expect(createUpdater({ runFile: path, now: () => 600_002 }).info().run?.error).toContain("interrupted");
});

test("git checks use noninteractive environment and bound command time", async () => {
  const f = fixture(); const options: Array<{ env: NodeJS.ProcessEnv; timeout: number }> = [];
  const updater = createUpdater({ root: f.dir, runFile: join(f.dir, "run"), run: async (args, opts) => { options.push(opts); return f.run(args); } });
  await updater.check();
  expect(options.every((o) => o.timeout === 15_000 && o.env.GIT_TERMINAL_PROMPT === "0" && o.env.GIT_OPTIONAL_LOCKS === "0")).toBe(true);
  expect(options[0]?.env.GIT_SSH_COMMAND).toBe(process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=10");
});

test("a fresh lock prevents an update from running", async () => {
  const f = fixture(); const path = join(f.dir, "run");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${path}.lock`, String(process.pid));
  const result = await createUpdater({ root: f.dir, runFile: path, run: f.run }).apply();
  expect(result.error).toBe("An update is already running");
  expect(f.calls).toHaveLength(0);
});

test("preserves a user SSH command and does not restart a stopped server", async () => {
  const previous = process.env.GIT_SSH_COMMAND; process.env.GIT_SSH_COMMAND = "ssh -i /custom/key";
  try {
    const f = fixture(); let ssh = "";
    const updater = createUpdater({ root: f.dir, runFile: join(f.dir, "run"), isServerRunning: () => false, run: async (args, opts) => { ssh = opts.env.GIT_SSH_COMMAND ?? ""; return f.run(args); } });
    expect((await updater.apply()).run?.state).toBe("done");
    expect(ssh).toBe("ssh -i /custom/key");
    expect(f.calls.some((args) => args.at(-1) === "stop" || args.at(-1) === "start")).toBe(false);
  } finally { if (previous === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = previous; }
});

test("takes over a lock older than 15 minutes", async () => {
  const f = fixture(); const path = join(f.dir, "run");
  const { writeFileSync, utimesSync, existsSync } = await import("node:fs");
  const lock = `${path}.lock`; const old = new Date(Date.now() - 15 * 60_000 - 1000);
  writeFileSync(lock, String(process.pid)); utimesSync(lock, old, old);
  expect((await createUpdater({ root: f.dir, runFile: path, run: f.run }).apply()).run?.state).toBe("done");
  expect(existsSync(lock)).toBe(false);
});

test("applying an up-to-date checkout succeeds even with tracked changes", async () => {
  const f = fixture();
  const run = async (args: string[]) => args[1] === "rev-list" ? { stdout: "0 0", exitCode: 0 } : f.run(args);
  f.dirty(); const result = await createUpdater({ root: f.dir, runFile: join(f.dir, "run"), run }).apply();
  expect(result.status).toBe("up-to-date"); expect(result.run?.state).toBe("done"); expect(result.blocker).toBeUndefined();
  expect(f.calls.some((args) => args[1] === "merge")).toBe(false);
});
