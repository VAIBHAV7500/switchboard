import { describe, expect, test } from "bun:test";
import { check, childEnv, claudeCommand, encodeProjectPath, freePort, sanitize, shellQuote, verdictFrom } from "../harness";

describe("shellQuote", () => {
  test("quotes spaces, single quotes and $ safely", () => {
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("$HOME")).toBe("'$HOME'");
  });

  test("round-trips through a real shell unchanged", () => {
    for (const input of ["a b", "it's", "$HOME `x` \"q\"", "@/tmp/x.md"]) {
      const out = Bun.spawnSync(["sh", "-c", `printf %s ${shellQuote(input)}`]).stdout.toString();
      expect(out).toBe(input);
    }
  });
});

describe("sanitize", () => {
  const home = "/Users/jane.doe@corp.com";

  test("removes the raw home, the encoded home and the account name", () => {
    const text = `${home}/proj and -Users-jane-doe-corp-com-proj and jane.doe@corp.com`;
    const out = sanitize(text, home);
    expect(out).toContain("~/proj");
    expect(out).toContain("-HOME-proj");
    expect(out).not.toContain("jane");
  });

  test("leaves unrelated text untouched", () => {
    expect(sanitize("/opt/homebrew/bin/claude", home)).toBe("/opt/homebrew/bin/claude");
  });
});

describe("encodeProjectPath", () => {
  test("replaces every non-alphanumeric character with '-'", () => {
    expect(encodeProjectPath("/Users/a.b@c/x y")).toBe("-Users-a-b-c-x-y");
  });
});

describe("childEnv", () => {
  test("scrubs nested-session variables and disables GateGuard", () => {
    const env = childEnv({}, { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", TMUX: "x", TMUX_PANE: "%1", KEEP: "y" });
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(env.TMUX).toBeUndefined();
    expect(env.TMUX_PANE).toBeUndefined();
    expect(env.KEEP).toBe("y");
  });

  test("scrubs parent-session identity variables but keeps user config", () => {
    const env = childEnv({}, {
      CLAUDE_CODE_SESSION_ID: "s",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_MESSAGING_TOKEN: "t",
      CLAUDE_PID: "1",
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    });
    expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    expect(env.CLAUDE_CODE_MESSAGING_TOKEN).toBeUndefined();
    expect(env.CLAUDE_PID).toBeUndefined();
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1");
  });

  test("extra values override base values", () => {
    expect(childEnv({ KEEP: "z" }, { KEEP: "y" }).KEEP).toBe("z");
  });
});

describe("claudeCommand", () => {
  test("builds a quoted claude command with the spike defaults", () => {
    const cmd = claudeCommand({ id: "a", runDir: "/r", settingsFile: "/r/settings cmd.json" });
    expect(cmd).toContain("'claude'");
    expect(cmd).toContain("'--permission-mode' 'default'");
    expect(cmd).toContain("'-n' 'sbspike-a'");
    expect(cmd).toContain("'--settings' '/r/settings cmd.json'");
    expect(cmd).not.toContain("--plugin-dir");
  });
});

describe("verdictFrom", () => {
  test("any failure → NO_GO; any unknown → INCONCLUSIVE; all pass → GO", () => {
    const pass = check("x", "q", true, "");
    const fail = check("y", "q", false, "");
    const unknown = check("z", "q", null, "");
    expect(verdictFrom([pass, fail, unknown])).toBe("NO_GO");
    expect(verdictFrom([pass, unknown])).toBe("INCONCLUSIVE");
    expect(verdictFrom([pass])).toBe("GO");
  });
});

describe("freePort", () => {
  test("returns a bindable loopback port", () => {
    const port = freePort();
    expect(port).toBeGreaterThan(0);
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("ok") });
    expect(server.port).toBe(port);
    server.stop(true);
  });
});
