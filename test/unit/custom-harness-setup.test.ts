import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessSetup, type HarnessSetupDeps } from "../../src/cli/commands";
import { reloadRegistry } from "../../src/harness/registry";

function fixture() {
  const deps: HarnessSetupDeps = {
    adapters: new Proxy({}, { get: () => { throw new Error("adapter setup should not run"); } }),
    ctx: { repoRoot: "/repo", env: { PATH: "" } },
    tmux: () => ({ step: "tmux", ok: true, detail: "ok" }),
    print: () => {},
    error: line => { throw new Error(line); },
  };
  return { deps };
}

test("registered custom harness setup gives glue guidance without running tmux", () => {
  const home = mkdtempSync(join(tmpdir(), "sb-custom-setup-"));
  try {
    mkdirSync(join(home, "harnesses"));
    writeFileSync(join(home, "harnesses", "acme.json"), JSON.stringify({ protocol: 1, id: "acme", label: "Acme" }));
    reloadRegistry(home);
    for (const command of ["install", "uninstall"] as const) {
      const { deps } = fixture();
      const output: string[] = [];
      deps.print = line => output.push(line);
      deps.tmux = () => { throw new Error("tmux should not run"); };
      expect(harnessSetup(command, ["--harness", "acme"], deps)).toBe(0);
      expect(output.join("\n")).toContain("Custom harnesses are connected by their own glue; see sb harness show acme");
    }
  } finally { rmSync(home, { recursive: true, force: true }); reloadRegistry(home); }
});

test("doctor reports detected registered custom harnesses", async () => {
  const home = mkdtempSync(join(tmpdir(), "sb-custom-doctor-"));
  try {
    mkdirSync(join(home, "harnesses"));
    writeFileSync(join(home, "harnesses", "acme.json"), JSON.stringify({ protocol: 1, id: "acme", label: "Acme", launch: { bin: "custom-agent" } }));
    const bin = join(home, "custom-agent");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const proc = Bun.spawn([process.execPath, "src/cli/sb.ts", "doctor"], { env: { ...process.env, SWITCHBOARD_HOME: home, PATH: home }, stdout: "pipe", stderr: "pipe" });
    const [output] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(output).toContain("Acme:");
    expect(output).toContain(bin);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
