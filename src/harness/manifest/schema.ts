import { BUILTIN_HARNESS_IDS } from "../../core/harnesses";

/** The data-only manifest accepted for a third-party harness. */
export interface HarnessManifest {
  protocol: 1;
  id: string;
  label: string;
  shortLabel: string;
  icon?: { viewBox: string; paths: { d: string; opacity?: number; fillRule?: "evenodd" | "nonzero" }[] };
  launch?: { bin: string; binEnvVar?: string; args?: string[]; modelArgs?: string[]; effortArgs?: string[]; resumeArgs?: string[] };
  models?: string[];
  efforts?: string[];
  glue?: { file: string; marker: string }[];
}

export type ManifestResult = { ok: true; manifest: HarnessManifest } | { ok: false; errors: string[] };
// Control characters, C1 controls, and bidi overrides that can make a label display misleadingly.
const control = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const valuePattern = /^[A-Za-z0-9._:/-]{1,64}$/;
const nativeIdPattern = /^[A-Za-z0-9._-]{1,128}$/;

/** Validate untrusted data without throwing, including when called directly rather than through JSON parsing. */
export function validateManifest(raw: unknown): ManifestResult {
  const errors: string[] = [];
  const fail = (path: string, message: string) => errors.push(`${path}: ${message}`);
  const object = (v: unknown, path: string, keys: string[]): v is Record<string, unknown> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) { fail(path, "must be an object"); return false; }
    const prototype = Object.getPrototypeOf(v);
    if (prototype !== Object.prototype && prototype !== null) { fail(path, "must be a plain object"); return false; }
    for (const key of keys) if (!Object.hasOwn(v, key) && key in v) fail(`${path}.${key}`, "must be an own property");
    for (const key of Object.getOwnPropertyNames(v)) {
      const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
      if (descriptor.enumerable && !keys.includes(key)) fail(`${path}.${key}`, "unknown key");
      if (keys.includes(key) && !Object.hasOwn(descriptor, "value")) fail(`${path}.${key}`, "accessors are not allowed");
    }
    return true;
  };
  const str = (v: unknown, path: string, min: number, max: number, placeholder?: string): v is string => {
    if (typeof v !== "string" || v.length < min || v.length > max) { fail(path, `must be a string of ${min}–${max} characters`); return false; }
    if (control.test(v)) fail(path, "control characters are not allowed");
    const rest = placeholder ? v.split(`{${placeholder}}`).join("") : v;
    if (/[{}]/.test(rest)) fail(path, "invalid placeholder");
    return true;
  };
  const array = (v: unknown, path: string, max: number): v is unknown[] => {
    if (!Array.isArray(v) || v.length > max) { fail(path, `must be an array of at most ${max} items`); return false; }
    if (Object.getPrototypeOf(v) !== Array.prototype) { fail(path, "must be a plain array"); return false; }
    for (let i = 0; i < v.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(v, i);
      if (!descriptor) fail(`${path}[${i}]`, "missing array item");
      else if (!Object.hasOwn(descriptor, "value")) fail(`${path}[${i}]`, "accessors are not allowed");
    }
    return true;
  };
  try {
    if (!object(raw, "$", ["protocol", "id", "label", "shortLabel", "icon", "launch", "models", "efforts", "glue"])) return { ok: false, errors };
    if (raw.protocol !== 1) fail("$.protocol", "must be 1");
    if (str(raw.id, "$.id", 2, 32) && (!/^[a-z][a-z0-9-]{1,31}$/.test(raw.id) || (BUILTIN_HARNESS_IDS as readonly string[]).includes(raw.id))) fail("$.id", "invalid or reserved harness id");
    str(raw.label, "$.label", 1, 40);
    if (raw.shortLabel !== undefined) str(raw.shortLabel, "$.shortLabel", 1, 16);
    if (raw.icon !== undefined && object(raw.icon, "$.icon", ["viewBox", "paths"])) {
      if (str(raw.icon.viewBox, "$.icon.viewBox", 1, Number.MAX_SAFE_INTEGER)) {
        const parts = raw.icon.viewBox.trim().split(/[ ,]+/);
        const nums = parts.map(Number);
        if (parts.length !== 4 || parts.some(p => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(p)) || nums.some(n => !Number.isFinite(n) || Math.abs(n) > 10000) || nums[2]! <= 0 || nums[3]! <= 0) fail("$.icon.viewBox", "must contain four bounded numbers with positive width and height");
      }
      if (array(raw.icon.paths, "$.icon.paths", 4)) {
        if (!raw.icon.paths.length) fail("$.icon.paths", "must contain at least one path");
        raw.icon.paths.forEach((p, i) => {
          const path = `$.icon.paths[${i}]`;
          if (!object(p, path, ["d", "opacity", "fillRule"])) return;
          if (str(p.d, `${path}.d`, 1, 4096) && !/^[Mm][MmLlHhVvCcSsQqTtAaZz0-9.,+\-eE ]*$/.test(p.d)) fail(`${path}.d`, "invalid SVG path characters");
          if (p.opacity !== undefined && (typeof p.opacity !== "number" || !Number.isFinite(p.opacity) || p.opacity < 0 || p.opacity > 1)) fail(`${path}.opacity`, "must be between 0 and 1");
          if (p.fillRule !== undefined && p.fillRule !== "evenodd" && p.fillRule !== "nonzero") fail(`${path}.fillRule`, "must be evenodd or nonzero");
        });
      }
    }
    for (const key of ["models", "efforts"] as const) {
      const v = raw[key];
      if (v !== undefined && array(v, `$.${key}`, 64)) {
        const seen = new Set<string>();
        v.forEach((item, i) => {
          if (str(item, `$.${key}[${i}]`, 1, 64)) {
            if (!valuePattern.test(item)) fail(`$.${key}[${i}]`, "invalid value");
            if (seen.has(item)) fail(`$.${key}[${i}]`, "duplicate value");
            seen.add(item);
          }
        });
      }
    }
    if (raw.launch !== undefined && object(raw.launch, "$.launch", ["bin", "binEnvVar", "args", "modelArgs", "effortArgs", "resumeArgs"])) {
      const launch = raw.launch;
      str(launch.bin, "$.launch.bin", 1, 256);
      if (launch.binEnvVar !== undefined && str(launch.binEnvVar, "$.launch.binEnvVar", 1, 64) && !/^[A-Z][A-Z0-9_]{0,63}$/.test(launch.binEnvVar)) fail("$.launch.binEnvVar", "invalid environment variable name");
      for (const [key, placeholder] of [["args", undefined], ["modelArgs", "model"], ["effortArgs", "effort"], ["resumeArgs", "sessionId"]] as const) {
        const v = launch[key];
        if (v === undefined) continue;
        if (!array(v, `$.launch.${key}`, 32)) continue;
        let count = 0;
        v.forEach((item, i) => {
          if (str(item, `$.launch.${key}[${i}]`, 1, 256, placeholder) && placeholder) count += item.split(`{${placeholder}}`).length - 1;
        });
        if (placeholder && count !== 1) fail(`$.launch.${key}`, `must contain exactly one {${placeholder}}`);
      }
      if (launch.modelArgs !== undefined && (!Array.isArray(raw.models) || raw.models.length === 0)) fail("$.models", "a nonempty list is required for modelArgs");
      if (launch.effortArgs !== undefined && (!Array.isArray(raw.efforts) || raw.efforts.length === 0)) fail("$.efforts", "a nonempty list is required for effortArgs");
    }
    if (raw.glue !== undefined && array(raw.glue, "$.glue", 16)) raw.glue.forEach((item, i) => {
      const path = `$.glue[${i}]`;
      if (!object(item, path, ["file", "marker"])) return;
      if (str(item.file, `${path}.file`, 1, 1024) && !item.file.startsWith("/")) fail(`${path}.file`, "must be an absolute path");
      str(item.marker, `${path}.marker`, 1, 128);
    });
    if (errors.length) return { ok: false, errors };
    const source = raw as unknown as HarnessManifest;
    const manifest: HarnessManifest = {
      protocol: 1, id: source.id, label: source.label, shortLabel: source.shortLabel ?? source.label,
    };
    if (source.icon !== undefined) manifest.icon = {
      viewBox: source.icon.viewBox,
      paths: source.icon.paths.map(p => ({ d: p.d, ...(p.opacity !== undefined ? { opacity: p.opacity } : {}), ...(p.fillRule !== undefined ? { fillRule: p.fillRule } : {}) })),
    };
    if (source.launch !== undefined) {
      const launch = source.launch;
      manifest.launch = { bin: launch.bin };
      if (launch.binEnvVar !== undefined) manifest.launch.binEnvVar = launch.binEnvVar;
      for (const key of ["args", "modelArgs", "effortArgs", "resumeArgs"] as const) {
        if (launch[key] !== undefined) manifest.launch[key] = [...launch[key]];
      }
    }
    if (source.models !== undefined) manifest.models = [...source.models];
    if (source.efforts !== undefined) manifest.efforts = [...source.efforts];
    if (source.glue !== undefined) manifest.glue = source.glue.map(item => ({ file: item.file, marker: item.marker }));
    return { ok: true, manifest };
  } catch {
    return { ok: false, errors: ["$: unable to validate manifest"] };
  }
}

export function parseManifest(text: string): ManifestResult {
  try {
    if (typeof text !== "string") return { ok: false, errors: ["$: expected JSON text"] };
    if (new TextEncoder().encode(text).length > 16384) return { ok: false, errors: ["$: manifest exceeds 16384 bytes"] };
    return validateManifest(JSON.parse(text));
  } catch {
    return { ok: false, errors: ["$: invalid JSON"] };
  }
}

export function expandArgs(manifest: HarnessManifest, values: { model?: string; effort?: string }): string[] {
  if (!manifest.launch) throw new Error("launch is not supported");
  const result = [...(manifest.launch.args ?? [])];
  for (const key of ["model", "effort"] as const) {
    const value = values[key];
    if (value === undefined) continue;
    const list = key === "model" ? manifest.models : manifest.efforts;
    const template = key === "model" ? manifest.launch.modelArgs : manifest.launch.effortArgs;
    if (!template || !list?.includes(value) || !valuePattern.test(value)) throw new Error(`invalid ${key}`);
    result.push(...template.map(arg => arg.replace(`{${key}}`, value)));
  }
  return result;
}

export function expandResume(manifest: HarnessManifest, id: string): string[] {
  if (!manifest.launch?.resumeArgs || !nativeIdPattern.test(id)) throw new Error("invalid or unsupported resume id");
  return manifest.launch.resumeArgs.map(arg => arg.replace("{sessionId}", id));
}
