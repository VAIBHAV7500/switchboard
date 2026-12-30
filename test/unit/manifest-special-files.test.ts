import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifests, manifestSignature } from "../../src/harness/manifest/load";

test("rejects symlinked manifests", () => {
  const home = mkdtempSync(join(tmpdir(), "sb-manifest-"));
  try {
    const dir = join(home, "harnesses"); mkdirSync(dir);
    const target = join(home, "target");
    writeFileSync(target, JSON.stringify({ protocol: 1, id: "toy", label: "Toy" }));
    symlinkSync(target, join(dir, "toy.json"));
    const result = loadManifests(home);
    expect(result.adapters).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(manifestSignature(home)).toContain("toy.json:non-regular");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(!Bun.which("mkfifo"))("rejects FIFO manifests without reading them", () => {
  const home = mkdtempSync(join(tmpdir(), "sb-manifest-"));
  try {
    const dir = join(home, "harnesses"); mkdirSync(dir);
    const fifo = join(dir, "pipe.json");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const result = loadManifests(home);
    expect(result.adapters).toHaveLength(0);
    expect(result.errors).toEqual([{ file: "pipe.json", errors: ["not a regular file"] }]);
    expect(manifestSignature(home)).toContain("pipe.json:non-regular");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

