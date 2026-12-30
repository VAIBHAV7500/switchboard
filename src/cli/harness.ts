import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, statSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUILTIN_HARNESS_IDS, isBuiltinHarness, isValidHarnessId } from "../core/harnesses";
import { HARNESSES, loadRegistry, resolveBin } from "../harness/registry";
import { manifestAdapter } from "../harness/manifest/adapter";
import { parseManifest } from "../harness/manifest/schema";
import type { HarnessAdapter } from "../harness/types";

export const HARNESS_USAGE = "Usage: sb harness <add <file> [--force]|remove <id>|list|show <id>|guide|verify <id> [--timeout <seconds>|--replay <file>]>";
type Result = { text: string; code: number };
const usage = (): Result => ({ text: HARNESS_USAGE, code: 2 });
const fail = (message: string): Result => ({ text: message, code: 1 });

function launchInfo(adapter: HarnessAdapter, env: Record<string, string | undefined>): string {
  const launch = adapter.launch;
  if (!launch) return "launch: no launch; resume: no";
  const bin = resolveBin(adapter, env);
  return `launch: ${launch.binName} (${bin ?? "not found"}; override: ${launch.binEnvVar}); resume: ${launch.resume ? "yes" : "no"}`;
}

/** Launch summary plus the default and resume argv, as `sb harness show` prints them. */
function showLaunch(adapter: HarnessAdapter, env: Record<string, string | undefined>): string {
  const launch = adapter.launch;
  if (!launch) return launchInfo(adapter, env);
  const bin = resolveBin(adapter, env) ?? launch.binName;
  const resume = launch.resume ? `\nresume argv: ${JSON.stringify([bin, ...launch.resumeArgs("SESSION_ID")])}` : "";
  return `${launchInfo(adapter, env)}\nargv: ${JSON.stringify([bin, ...launch.args({})])}${resume}`;
}

/** Manage data-only harness manifests. The returned result is suitable for the CLI's emit helper. */
export function harnessCommand(args: string[], home: string, repoRoot: string, env: Record<string, string | undefined> = process.env): Result {
  const [command, ...rest] = args;
  const dir = join(home, "harnesses");
  try {
    if (command === "guide") {
      if (rest.length) return usage();
      const protocol = resolve(repoRoot, "docs/harness-protocol.md");
      const skill = join(repoRoot, "skills/switchboard-onboard/SKILL.md");
      let content = "skill is not installed";
      try { content = readFileSync(skill, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      return { text: `Harness protocol: ${protocol}\nOnboarding skill: ${skill}\n${content}`, code: 0 };
    }
    if (command === "list") {
      if (rest.length) return usage();
      const snapshot = loadRegistry(home);
      const adapters = [...BUILTIN_HARNESS_IDS.map(id => HARNESSES[id]!), ...Object.values(snapshot.adapters)];
      const lines = adapters.map(adapter => `${adapter.descriptor.id} (${adapter.descriptor.label}) — ${isBuiltinHarness(adapter.descriptor.id) ? "built-in" : "custom"}; ${launchInfo(adapter, env)}`);
      lines.push(...snapshot.errors.map(e => `invalid: ${e.file}: ${e.errors[0]}`));
      return { text: lines.join("\n"), code: 0 };
    }
    if (command === "add") {
      if (rest.length < 1 || rest.length > 2 || rest[0]!.startsWith("-") || (rest.length === 2 && rest[1] !== "--force")) return usage();
      if (statSync(rest[0]!).size > 16384) return fail("Invalid manifest: manifest exceeds 16384 bytes");
      const parsed = parseManifest(readFileSync(rest[0]!, "utf8"));
      if (!parsed.ok) return fail(`Invalid manifest: ${parsed.errors.join("\n")}`);
      const manifest = parsed.manifest;
      const serialized = `${JSON.stringify(manifest)}\n`;
      if (Buffer.byteLength(serialized) > 16384) return fail("Invalid manifest: normalized manifest exceeds 16384 bytes");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const destination = join(dir, `${manifest.id}.json`);
      const temp = join(dir, `.tmp-${randomUUID()}`);
      try {
        writeFileSync(temp, serialized, { flag: "wx", mode: 0o600 });
        if (rest[1] === "--force") renameSync(temp, destination);
        else { linkSync(temp, destination); unlinkSync(temp); }
      } catch (error) {
        try { unlinkSync(temp); } catch { /* temp was never created or already moved */ }
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail(`Harness ${manifest.id} already exists; use --force to replace it.`);
        throw error;
      }
      return { text: `Registered ${manifest.id}.\n${launchInfo(manifestAdapter(manifest), env)}\nRun sb harness verify ${manifest.id} to check the integration.`, code: 0 };
    }
    if (command === "remove" || command === "show") {
      if (rest.length !== 1 || !isValidHarnessId(rest[0])) return usage();
      const id = rest[0]!;
      if (isBuiltinHarness(id)) {
        if (command === "remove") return fail(`Cannot remove built-in harness ${id}.`);
        const adapter = HARNESSES[id]!;
        return { text: `${JSON.stringify(adapter.descriptor, null, 2)}\n${showLaunch(adapter, env)}`, code: 0 };
      }
      const file = join(dir, `${id}.json`);
      const raw = readFileSync(file, "utf8");
      const parsed = parseManifest(raw);
      if (command === "show") {
        if (!parsed.ok || parsed.manifest.id !== id) return fail(`Invalid manifest ${id}: ${parsed.ok ? "filename does not match id" : parsed.errors.join("\n")}`);
        const adapter = manifestAdapter(parsed.manifest);
        return { text: `${JSON.stringify(parsed.manifest, null, 2)}\n${showLaunch(adapter, env)}`, code: 0 };
      }
      unlinkSync(file);
      const glue = parsed.ok && parsed.manifest.id === id ? parsed.manifest.glue ?? [] : [];
      const undo = glue.length ? glue.map(item => `  remove the lines marked ${item.marker} from ${item.file}`).join("\n") : "  No glue entries recorded.";
      return { text: `Removed ${id}. History stays on the board under "${id} (unregistered)".\nUndo harness-side glue manually:\n${undo}`, code: 0 };
    }
    return usage();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && (command === "show" || command === "remove")) return fail(`Unknown harness: ${rest[0]}`);
    return fail(`Harness ${command ?? "command"}: ${(error as Error).message}`);
  }
}
