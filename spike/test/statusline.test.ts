import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLine } from "../plugin/scripts/statusline";

const SCRIPT = join(import.meta.dir, "..", "plugin", "scripts", "statusline.ts");

async function runStatusline(input: string, outDir: string) {
  const proc = Bun.spawn(["bun", SCRIPT], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, SBSPIKE_OUT: outDir },
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, code };
}

describe("formatLine", () => {
  test("renders cost and context percentage", () => {
    const line = formatLine({ cost: { total_cost_usd: 0.1234 }, context_window: { used_percentage: 34 } });
    expect(line).toContain("$0.12");
    expect(line).toContain("ctx 34%");
  });

  test("renders placeholders when fields are missing", () => {
    expect(formatLine({})).toBe("sbspike $? ctx ?%");
    expect(formatLine(null)).toBe("sbspike $? ctx ?%");
  });
});

describe("statusline subprocess", () => {
  test("invalid stdin: exit 0 and exactly one stdout line", async () => {
    const r = await runStatusline("garbage", mkdtempSync(join(tmpdir(), "sbs-")));
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
  });

  test("valid stdin: records the payload to statusline.jsonl", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sbs-"));
    const payload = { session_id: "s1", cost: { total_cost_usd: 1 } };
    const r = await runStatusline(JSON.stringify(payload), dir);
    expect(r.stdout.trim()).toBe("sbspike $1.00 ctx ?%");
    const rec = JSON.parse(readFileSync(join(dir, "statusline.jsonl"), "utf8").trim());
    expect(rec.event).toBe("statusline");
    expect(rec.payload).toEqual(payload);
  });
});
