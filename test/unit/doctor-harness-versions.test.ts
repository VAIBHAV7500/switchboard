import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realDoctorDeps } from "../../src/cli/doctor";
import { doctorCodex } from "../../src/harness/codex/install";
import { doctorOpenCode } from "../../src/harness/opencode/install";

test("doctor runs configured harness version commands and reports supported ranges", async () => {
  const home = mkdtempSync(join(tmpdir(), "sb-doctor-versions-"));
  try {
    const codex = join(home, "custom-codex");
    const opencode = join(home, "custom-opencode");
    const executable = (path: string, version: string) => {
      writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
      chmodSync(path, 0o755);
    };
    executable(codex, "codex-cli 0.180.0");
    executable(opencode, "opencode v2.5.1");
    const env = { HOME: home, PATH: home, SWITCHBOARD_CODEX_BIN: codex, SWITCHBOARD_OPENCODE_BIN: opencode };
    const doctorDeps = realDoctorDeps(process.cwd(), env);
    const ctx = { env, repoRoot: process.cwd(), doctorDeps };
    expect((await doctorCodex(ctx)).find((check) => check.label === "codex")).toMatchObject({ level: "ok", detail: "Codex 0.180.0" });
    expect(doctorOpenCode(ctx)[0]).toMatchObject({ level: "ok", detail: "OpenCode 2.5.1 (tested 2.5–2.6)" });
    executable(codex, "codex-cli 0.181.0");
    expect((await doctorCodex(ctx)).find((check) => check.label === "codex")).toMatchObject({ level: "warn", detail: "Codex 0.181.0; tested versions are 0.180.x" });
    executable(opencode, "opencode v2.7.0");
    expect(doctorOpenCode(ctx)[0]).toMatchObject({ level: "warn", detail: "OpenCode 2.7.0; tested versions are 2.5–2.6.x" });
    expect(doctorDeps.run([codex, "other"]).stderr).toBe("unsupported");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
