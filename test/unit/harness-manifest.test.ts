import { describe, expect, test } from "bun:test";
import { expandArgs, expandResume, parseManifest, validateManifest } from "../../src/harness/manifest/schema";

test("rejects accessor properties that could change after validation", () => {
  let reads = 0;
  const value = { protocol: 1, id: "toy", get label() { return ++reads === 1 ? "Toy" : "bad\u2028label"; } };
  expect(validateManifest(value).ok).toBe(false);
});

const full = {
  protocol: 1,
  id: "toy-agent",
  label: "Toy Agent",
  shortLabel: "Toy",
  icon: { viewBox: "0 0 24 24", paths: [{ d: "M0 0 L24 24 Z", opacity: 0.5, fillRule: "evenodd" }] },
  launch: {
    bin: "toy", binEnvVar: "TOY_BIN", args: ["--quiet"], modelArgs: ["--model={model}"],
    effortArgs: ["--effort", "{effort}"], resumeArgs: ["--resume={sessionId}"],
  },
  models: ["toy-v1", "toy/v2"], efforts: ["low", "high"],
  glue: [{ file: "/tmp/toy.json", marker: "switchboard" }],
};

function rejected(value: unknown, path: string) {
  const result = validateManifest(value);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.errors.some((error) => error.includes(path))).toBe(true);
}

describe("harness manifests", () => {
  test("parses a complete manifest", () => {
    const result = parseManifest(JSON.stringify(full));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest).toEqual(full as typeof result.manifest);
  });

  test("minimal manifest defaults shortLabel to label", () => {
    const result = validateManifest({ protocol: 1, id: "toy", label: "Toy" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.shortLabel).toBe("Toy");
  });

  const cases: [string, string, (v: any) => void][] = [
    ["protocol", "protocol", v => { v.protocol = 2; }],
    ["id syntax", "id", v => { v.id = "Bad_id"; }],
    ["label length", "label", v => { v.label = ""; }],
    ["shortLabel length", "shortLabel", v => { v.shortLabel = "x".repeat(17); }],
    ["unknown root key", "extra", v => { v.extra = true; }],
    ["unknown icon key", "icon.extra", v => { v.icon.extra = true; }],
    ["unknown path key", "icon.paths[0].extra", v => { v.icon.paths[0].extra = true; }],
    ["unknown launch key", "launch.extra", v => { v.launch.extra = true; }],
    ["unknown glue key", "glue[0].extra", v => { v.glue[0].extra = true; }],
    ["viewBox format", "icon.viewBox", v => { v.icon.viewBox = "0 0 nope 24"; }],
    ["viewBox finite range", "icon.viewBox", v => { v.icon.viewBox = "0 0 10001 24"; }],
    ["viewBox positive dimensions", "icon.viewBox", v => { v.icon.viewBox = "0 0 0 24"; }],
    ["paths count", "icon.paths", v => { v.icon.paths = []; }],
    ["path length", "icon.paths[0].d", v => { v.icon.paths[0].d = "M" + "0".repeat(4096); }],
    ["path alphabet", "icon.paths[0].d", v => { v.icon.paths[0].d = "M0 X1"; }],
    ["path starts with move", "icon.paths[0].d", v => { v.icon.paths[0].d = "L0 1"; }],
    ["opacity", "icon.paths[0].opacity", v => { v.icon.paths[0].opacity = 1.1; }],
    ["fill rule", "icon.paths[0].fillRule", v => { v.icon.paths[0].fillRule = "other"; }],
    ["binary length", "launch.bin", v => { v.launch.bin = ""; }],
    ["environment variable", "launch.binEnvVar", v => { v.launch.binEnvVar = "bad-name"; }],
    ["argument count", "launch.args", v => { v.launch.args = Array(33).fill("x"); }],
    ["argument length", "launch.args[0]", v => { v.launch.args = ["x".repeat(257)]; }],
    ["models count", "models", v => { v.models = Array.from({ length: 65 }, (_, i) => `m${i}`); }],
    ["model format", "models[0]", v => { v.models[0] = "bad model"; }],
    ["model uniqueness", "models", v => { v.models = ["same", "same"]; }],
    ["effort format", "efforts[0]", v => { v.efforts[0] = "bad effort"; }],
    ["effort uniqueness", "efforts", v => { v.efforts = ["same", "same"]; }],
    ["model arguments require models", "models", v => { delete v.models; }],
    ["effort arguments require efforts", "efforts", v => { v.efforts = []; }],
    ["glue count", "glue", v => { v.glue = Array(17).fill({ file: "/tmp/a", marker: "m" }); }],
    ["glue absolute file", "glue[0].file", v => { v.glue[0].file = "relative"; }],
    ["glue file length", "glue[0].file", v => { v.glue[0].file = "/" + "x".repeat(1024); }],
    ["glue marker length", "glue[0].marker", v => { v.glue[0].marker = ""; }],
    ["nested control character", "glue[0].marker", v => { v.glue[0].marker = "line\nbreak"; }],
    ["wrong placeholder array", "launch.args[0]", v => { v.launch.args = ["{model}"]; }],
    ["missing model placeholder", "launch.modelArgs", v => { v.launch.modelArgs = ["--model"]; }],
    ["duplicate model placeholder", "launch.modelArgs", v => { v.launch.modelArgs = ["{model}", "{model}"]; }],
    ["unknown placeholder", "launch.args[0]", v => { v.launch.args = ["{unknown}"]; }],
    ["missing effort placeholder", "launch.effortArgs", v => { v.launch.effortArgs = ["--effort"]; }],
    ["missing session placeholder", "launch.resumeArgs", v => { v.launch.resumeArgs = ["--resume"]; }],
    ["placeholder in unrelated string", "label", v => { v.label = "{model}"; }],
  ];
  for (const [name, path, mutate] of cases) {
    test(`rejects ${name}`, () => { const value = structuredClone(full); mutate(value); rejected(value, path); });
  }

  test.each(["claude", "codex", "opencode", "antigravity"])("rejects reserved id %s", (id) => rejected({ ...full, id }, "id"));
  test("rejects non-objects, malformed JSON, and oversized text", () => {
    expect(validateManifest(null).ok).toBe(false);
    expect(validateManifest([]).ok).toBe(false);
    expect(parseManifest("{").ok).toBe(false);
    expect(parseManifest(" ".repeat(16385)).ok).toBe(false);
    expect(parseManifest(JSON.stringify({ protocol: 1, id: "toy", label: "é".repeat(8192) })).ok).toBe(false);
  });

  test("expands arguments and resume without splitting items", () => {
    const result = validateManifest(full);
    if (!result.ok) throw new Error(result.errors.join(", "));
    expect(expandArgs(result.manifest, { model: "toy-v1", effort: "high" })).toEqual(["--quiet", "--model=toy-v1", "--effort", "high"]);
    expect(expandArgs(result.manifest, {})).toEqual(["--quiet"]);
    expect(expandResume(result.manifest, "native.abc-1")).toEqual(["--resume=native.abc-1"]);
    expect(() => expandArgs(result.manifest, { model: "unknown" })).toThrow();
    expect(() => expandArgs(result.manifest, { effort: "unknown" })).toThrow();
    expect(() => expandResume(result.manifest, "bad id")).toThrow();
    expect(() => expandResume(result.manifest, "x".repeat(129))).toThrow();
  });

  test("500 deterministic invalid mutations never throw and are rejected", () => {
    let seed = 0x12345678;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
    for (let i = 0; i < 500; i++) {
      const value: any = structuredClone(full);
      switch (random() % 10) {
        case 0: delete value.protocol; break;
        case 1: value[`extra${random()}`] = true; break;
        case 2: value.launch.args = random(); break;
        case 3: value.label = `bad\u0000${random()}`; break;
        case 4: value.models = Array(65 + random() % 30).fill("same"); break;
        case 5: value.icon.paths[0].extra = random(); break;
        case 6: value.launch.bin = "x".repeat(257 + random() % 50); break;
        case 7: value.glue[0].file = `relative${random()}`; break;
        case 8: value.launch.modelArgs = ["{unknown}"]; break;
        case 9: value.id = `INVALID_${random()}`; break;
      }
      expect(() => validateManifest(value)).not.toThrow();
      expect(validateManifest(value).ok).toBe(false);
    }
  });
});

test("launch args are optional", () => {
  const result = validateManifest({ protocol: 1, id: "toy", label: "Toy", launch: { bin: "toy" } });
  expect(result.ok).toBe(true);
  if (result.ok) expect(expandArgs(result.manifest, {})).toEqual([]);
});

test("rejects bidi overrides and C1 controls that could make a label display misleadingly", () => {
  rejected({ ...full, label: "Toy \u202eAgent" }, "$.label");
  rejected({ ...full, shortLabel: "T\u0085y" }, "$.shortLabel");
});

test("rejects non-plain prototypes throughout the manifest", () => {
  for (const [path, change] of [
    ["$", (v: any) => Object.setPrototypeOf(v, { extra: true })],
    ["$.icon", (v: any) => Object.setPrototypeOf(v.icon, { extra: true })],
    ["$.icon.paths", (v: any) => Object.setPrototypeOf(v.icon.paths, Object.create(Array.prototype))],
    ["$.icon.paths[0]", (v: any) => Object.setPrototypeOf(v.icon.paths[0], { extra: true })],
    ["$.launch", (v: any) => Object.setPrototypeOf(v.launch, { extra: true })],
    ["$.glue[0]", (v: any) => Object.setPrototypeOf(v.glue[0], { extra: true })],
  ] as const) {
    const value = structuredClone(full);
    change(value);
    rejected(value, path);
  }
});

test("returns detached data built from validated fields", () => {
  const value = structuredClone(full);
  Object.defineProperty(value, "hidden", { value: true, enumerable: false });
  const result = validateManifest(value);
  if (!result.ok) throw new Error(result.errors.join(", "));
  expect("hidden" in result.manifest).toBe(false);
  value.icon.paths[0]!.d = "M1";
  value.launch.args[0] = "changed";
  value.models[0] = "changed";
  value.glue[0]!.marker = "changed";
  expect(result.manifest.icon!.paths[0]!.d).toBe(full.icon.paths[0]!.d);
  expect(result.manifest.launch!.args![0]).toBe(full.launch.args[0]);
  expect(result.manifest.models![0]).toBe(full.models[0]);
  expect(result.manifest.glue![0]!.marker).toBe(full.glue[0]!.marker);
});

test.each(["\u2028", "\u2029"])("rejects Unicode line separator %s", separator => {
  rejected({ ...full, label: `Toy${separator}Agent` }, "$.label");
  rejected({ ...full, glue: [{ file: "/tmp/toy", marker: `a${separator}b` }] }, "$.glue[0].marker");
});
