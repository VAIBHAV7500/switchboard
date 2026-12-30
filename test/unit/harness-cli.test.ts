import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, tmp } from "../helpers";

const cli = join(REPO, "src/cli/sb.ts");
const manifest = { protocol: 1, id: "acme", label: "Acme Agent", glue: [{ file: "/tmp/acme-hooks.json", marker: "switchboard" }] };
const event = { hook_event_name: "SessionStart", session_id: "native-1", cwd: "/work" };

async function run(home: string, args: string[], input = "", extra: Record<string, string> = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("TMUX")));
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...env, SWITCHBOARD_HOME: home, ...extra }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

function spool(home: string): any[] {
  const dir = join(home, "spool");
  return existsSync(dir) ? readdirSync(dir).flatMap(file => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))) : [];
}

async function register(home: string) {
  const file = join(home, "input.json");
  writeFileSync(file, JSON.stringify(manifest));
  expect((await run(home, ["harness", "add", file])).code).toBe(0);
  return file;
}

describe("harness CLI", () => {
  test("adds, lists, shows and removes a manifest without deleting its glue", async () => {
    const home = tmp();
    await register(home);
    const path = join(home, "harnesses", "acme.json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject(manifest);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const list = await run(home, ["harness", "list"]);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("acme");
    const show = await run(home, ["harness", "show", "acme"]);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("Acme Agent");
    const removed = await run(home, ["harness", "remove", "acme"]);
    expect(removed.code).toBe(0);
    expect(removed.stdout + removed.stderr).toContain("/tmp/acme-hooks.json");
    expect(existsSync(path)).toBe(false);
    expect((await run(home, ["harness", "show", "acme"])).code).not.toBe(0);
  });

  test("rejects invalid manifests and requires force to replace an existing one", async () => {
    const home = tmp();
    const file = await register(home);
    writeFileSync(file, JSON.stringify({ ...manifest, label: "Updated" }));
    expect((await run(home, ["harness", "add", file])).code).not.toBe(0);
    expect(JSON.parse(readFileSync(join(home, "harnesses/acme.json"), "utf8")).label).toBe("Acme Agent");
    expect((await run(home, ["harness", "add", file, "--force"])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(home, "harnesses/acme.json"), "utf8")).label).toBe("Updated");
    writeFileSync(file, '{"protocol":2}');
    expect((await run(home, ["harness", "add", file, "--force"])).code).not.toBe(0);
    expect(JSON.parse(readFileSync(join(home, "harnesses/acme.json"), "utf8")).label).toBe("Updated");
  });

  test("guide provides onboarding and missing arguments fail", async () => {
    const home = tmp();
    const guide = await run(home, ["harness", "guide"]);
    expect(guide.code).toBe(0);
    expect(guide.stdout.toLowerCase()).toContain("harness");
    for (const args of [["harness", "add"], ["harness", "remove"], ["harness", "show"], ["harness", "unknown"]]) {
      expect((await run(home, args)).code).not.toBe(0);
    }
  });
});

describe("sb emit", () => {
  test("spools a silent v1 event with its harness and tmux context", async () => {
    const home = tmp();
    await register(home);
    const result = await run(home, ["emit", "--harness", "acme"], JSON.stringify(event), { TMUX: "/tmp/tmux/default,42,0", TMUX_PANE: "%3" });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    const lines = spool(home);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ v: 1, harness: "acme", payload: event, tmux: { socket: "/tmp/tmux/default", pane: "%3" } });
    expect(Number.isNaN(Date.parse(lines[0].ts))).toBe(false);
  });

  test("ordinary hook calls fail open for malformed input and invalid harnesses", async () => {
    const home = tmp();
    await register(home);
    for (const [args, input] of [
      [["emit", "--harness", "acme"], "not JSON"],
      [["emit"], JSON.stringify(event)],
      [["emit", "--harness", "../bad"], JSON.stringify(event)],
    ] as const) {
      const result = await run(home, [...args], input);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
    }
  });

  test("check validates without writing a spool record", async () => {
    const home = tmp();
    await register(home);
    expect((await run(home, ["emit", "--check", "--harness", "acme"], JSON.stringify(event))).code).toBe(0);
    for (const [harness, input] of [["acme", "not JSON"], ["acme", "{}"], ["unknown", JSON.stringify(event)]]) {
      expect((await run(home, ["emit", "--check", "--harness", harness!], input)).code).not.toBe(0);
    }
    expect(spool(home)).toEqual([]);
  });
});

test("entry has no static imports of server or commands", () => {
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(cli, "utf8").replace(/^#![^\n]*/, ""));
  expect(imports.some(item => item.kind === "import-statement" && (item.path.includes("server/") || item.path.endsWith("/commands")))).toBe(false);
});
