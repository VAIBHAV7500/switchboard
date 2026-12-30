import { appendFileSync, mkdirSync } from "node:fs";
import { isValidHarnessId } from "../core/harnesses";
import { buildLine, parsePayload, spoolDir, spoolFile } from "../../plugin-marketplace/sb/scripts/sb-hook";

export async function emitCommand(args: string[]): Promise<number> {
  const check = args.includes("--check");
  try {
    const index = args.indexOf("--harness");
    const id = index >= 0 ? args[index + 1] : undefined;
    if (!isValidHarnessId(id) || args.filter(arg => arg === "--harness").length !== 1 || args.some((arg, i) => arg !== "--check" && arg !== "--harness" && i !== index + 1)) {
      throw new Error("--harness requires a valid harness id");
    }
    const now = new Date();
    const { payload, parseError } = parsePayload(await Bun.stdin.text());
    if (check) {
      const [{ checkCanonical }, { loadRegistry }, { isBuiltinHarness }, { appPaths }] = await Promise.all([
        import("../harness/manifest/canonical"), import("../harness/registry"), import("../core/harnesses"), import("../core/paths"),
      ]);
      const problems = [...(parseError ? [`invalid JSON: ${parseError}`] : checkCanonical(payload))];
      if (!isBuiltinHarness(id) && !Object.hasOwn(loadRegistry(appPaths().home).adapters, id)) problems.push(`harness ${id} is not registered`);
      console.log(problems.length ? problems.join("\n") : "ok");
      return problems.length ? 1 : 0;
    }
    const dir = spoolDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(spoolFile(dir, now), buildLine(payload, { ts: now.toISOString(), pid: process.ppid, env: process.env, harness: id }, parseError), { mode: 0o600 });
    return 0;
  } catch (error) {
    console.error(`sb emit: ${error}`);
    return check ? 1 : 0;
  }
}
