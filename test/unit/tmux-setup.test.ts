import { describe, expect, test } from "bun:test";
import { renderSteps } from "../../src/cli/commands";
import { ensureTmux, parseTmuxVersion, tmuxInstallHint, tmuxPostinstallHint, type TmuxSetupDeps } from "../../src/cli/tmux-setup";

function fake(opts: { tmux?: boolean; brew?: boolean; interactive?: boolean; accept?: boolean; exit?: number; installed?: boolean; version?: string; platform?: NodeJS.Platform } = {}) {
  let installed = opts.tmux ?? false;
  const calls = { confirm: 0, brew: 0 };
  const deps: TmuxSetupDeps = {
    platform: opts.platform ?? "darwin",
    which: (name) => name === "tmux" ? (installed ? "/bin/tmux" : null) : (opts.brew === false ? null : "/bin/brew"),
    version: () => opts.version ?? "tmux 3.6a\n",
    interactive: opts.interactive ?? true,
    confirm: () => { calls.confirm++; return opts.accept ?? true; },
    brewInstall: () => { calls.brew++; installed = opts.installed ?? false; return opts.exit ?? 0; },
  };
  return { deps, calls };
}

describe("tmux setup", () => {
  test.each([
    ["tmux 3.6a", { major: 3, minor: 6 }],
    ["tmux 3.3", { major: 3, minor: 3 }],
    ["tmux next-3.4", { major: 3, minor: 4 }],
    ["tmux 3.2a", { major: 3, minor: 2 }],
    ["tmux master", undefined],
    ["", undefined],
  ])("parses %s", (input, expected) => expect(parseTmuxVersion(input)).toEqual(expected));

  test("accepts installed and unparseable versions without prompting", () => {
    for (const version of ["tmux 3.6a", "tmux master"]) {
      const { deps, calls } = fake({ tmux: true, version });
      const result = ensureTmux(deps);
      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(result.detail).toContain("/bin/tmux");
      expect(calls).toEqual({ confirm: 0, brew: 0 });
    }
  });
  test("warns about old versions with upgrade instructions", () => {
    const result = ensureTmux(fake({ tmux: true, version: "tmux 3.2a" }).deps);
    expect(result.warning).toBe(true);
    expect(result.detail).toContain("brew upgrade tmux");
  });
  test("installs with consent", () => {
    const { deps, calls } = fake({ installed: true });
    expect(ensureTmux(deps)).toEqual({ step: "tmux", ok: true, detail: "installed tmux 3.6a (/bin/tmux)" });
    expect(calls).toEqual({ confirm: 1, brew: 1 });
  });
  test("reports installation failures", () => {
    expect(ensureTmux(fake({ exit: 1 }).deps)).toMatchObject({ ok: false, detail: expect.stringContaining("exit 1") });
    expect(ensureTmux(fake().deps)).toMatchObject({ ok: false, detail: expect.stringContaining("not on PATH") });
  });
  test("decline does not install", () => {
    const { deps, calls } = fake({ accept: false });
    expect(ensureTmux(deps)).toMatchObject({ ok: true, warning: true, detail: expect.stringContaining("won't work") });
    expect(calls).toEqual({ confirm: 1, brew: 0 });
  });
  test.each([
    [{ interactive: false }, "brew install tmux"],
    [{ brew: false }, "https://brew.sh"],
    [{ platform: "linux" as const }, "package manager"],
  ])("warns without prompting for %o", (opts, hint) => {
    const { deps, calls } = fake(opts);
    expect(ensureTmux(deps)).toMatchObject({ ok: true, warning: true, detail: expect.stringContaining(hint) });
    expect(calls).toEqual({ confirm: 0, brew: 0 });
  });
  test("provides platform-specific hints", () => {
    expect(tmuxInstallHint("darwin", true)).toBe("run `brew install tmux`");
    expect(tmuxInstallHint("darwin", false)).toContain("https://brew.sh");
    expect(tmuxInstallHint("linux", false)).toContain("package manager");
    expect(tmuxPostinstallHint("darwin", () => "/bin/tmux")).toBeUndefined();
    expect(tmuxPostinstallHint("linux", () => null)).toContain("sb install");
  });
  test("renders warning and failure levels", () => {
    expect(renderSteps([{ step: "tmux", ok: true, warning: true, detail: "missing" }])).toEqual({ text: "! tmux: missing", code: 0 });
    expect(renderSteps([{ step: "tmux", ok: false, detail: "failed" }])).toEqual({ text: "✗ tmux: failed", code: 1 });
  });
});
