import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRegistry, reloadRegistry, adapterFor, adapterForRecord, registeredHarnessIds } from "../../src/harness/registry";

describe("manifest registry", () => {
  test("loads validated files and reports malformed or mismatched files", () => {
    const home = mkdtempSync(join(tmpdir(), "sb-manifest-"));
    try {
      const dir = join(home, "harnesses"); mkdirSync(dir);
      writeFileSync(join(dir, "toy.json"), JSON.stringify({ protocol: 1, id: "toy", label: "Toy", launch: { bin: "toy", args: ["--quiet"], modelArgs: ["--model", "{model}"], resumeArgs: ["--resume", "{sessionId}"] }, models: ["small"] }));
      writeFileSync(join(dir, "bad.json"), "{");
      writeFileSync(join(dir, "wrong.json"), JSON.stringify({ protocol: 1, id: "other", label: "Other" }));
      const snapshot = loadRegistry(home);
      expect(Object.keys(snapshot.adapters)).toEqual(["toy"]);
      expect(snapshot.errors).toHaveLength(2);
      reloadRegistry(home);
      expect(registeredHarnessIds()).toContain("toy");
      const adapter = adapterFor("toy");
      expect(adapter.launch?.args({ model: "small" })).toEqual(["--quiet", "--model", "small"]);
      expect(() => adapter.launch?.args({ model: "bad" })).toThrow();
      expect(adapter.launch?.resumeArgs("abc-1")).toEqual(["--resume", "abc-1"]);
      expect(() => adapter.launch?.resumeArgs("bad id")).toThrow();
      const rec = { v: 1 as const, ts: "2026-01-01T00:00:00Z", harness: "toy", payload: { session_id: "s1", hook_event_name: "Stop", last_assistant_message: "done", ignored: "x" } };
      expect(adapterForRecord(rec)?.normalize(rec)[0]?.payload).toEqual({ session_id: "toy:s1", hook_event_name: "Stop", last_assistant_message: "done" });
      expect(adapterFor("unknown").descriptor.label).toBe("unknown (unregistered)");
    } finally { rmSync(home, { recursive: true, force: true }); reloadRegistry(home); }
  });
});

test("canonical records enforce IDs, whitelist fields and discard untrusted pid", () => {
  const adapter = adapterFor("unknown");
  const rec = { v: 1 as const, ts: "2026-01-01T00:00:00Z", pid: 123, harness: "unknown", tmux: { socket: "/tmp/tmux", pane: "%1" }, payload: { session_id: "abc", hook_event_name: "Notification", message: "hello", extra: "discard" } };
  const normalized = adapter.normalize(rec)[0]!;
  expect(normalized.pid).toBeUndefined();
  expect(normalized.tmux).toEqual(rec.tmux);
  expect(normalized.payload).toEqual({ session_id: "unknown:abc", hook_event_name: "Notification", message: "hello" });
  expect(adapter.normalize({ ...rec, payload: { ...rec.payload, session_id: "bad id" } })).toEqual([]);
});

test("manifest descriptors and binary detection reflect launch configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "sb-manifest-"));
  try {
    mkdirSync(join(home, "harnesses"));
    writeFileSync(join(home, "harnesses", "toy-agent.json"), JSON.stringify({ protocol: 1, id: "toy-agent", label: "Toy", launch: { bin: "missing-toy" } }));
    reloadRegistry(home);
    const adapter = adapterFor("toy-agent");
    expect(adapter.descriptor.launchable).toBe(true);
    expect(adapter.launch?.binEnvVar).toBe("SB_TOY_AGENT_BIN");
    expect(adapter.setup.detect({ SB_TOY_AGENT_BIN: "/bin/toy" }).installed).toBe(true);
    expect(adapter.setup.doctor({ repoRoot: home, env: { PATH: "" } })).toEqual([{ level: "warn", label: "toy-agent", detail: "binary not found" }]);
  } finally { rmSync(home, { recursive: true, force: true }); reloadRegistry(home); }
});
