/**
 * Real `claude plugin` CLI against a temporary CLAUDE_CONFIG_DIR (never the user's ~/.claude).
 * Run with: bun run test:integration
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeRunner, install, pluginStatus, statusLineCommand, uninstall } from "../../src/cli/install";
import { REPO, tmp } from "../helpers";

const RUN = process.env.SWITCHBOARD_INTEGRATION === "1";
const REAL_CONFIG_FILES = ["settings.json", "plugins/known_marketplaces.json", "plugins/installed_plugins.json"].map((f) => join(homedir(), ".claude", f));

function realConfigHash(): string {
  const hash = createHash("sha256");
  for (const file of REAL_CONFIG_FILES) hash.update(existsSync(file) ? readFileSync(file) : "absent");
  return hash.digest("hex");
}

test.skipIf(!RUN)(
  "install → uninstall round-trip (plugin + statusline) restores settings.json byte-for-byte and never touches ~/.claude",
  () => {
    const configDir = tmp("sbcfg-");
    const original = '{\n    "theme": "dark",\n    "env": {"FOO": "1"}\n}\n';
    writeFileSync(join(configDir, "settings.json"), original);
    const before = realConfigHash();
    const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir, SWITCHBOARD_HOME: tmp("sbhome-") };

    const installed = install({ repoRoot: REPO, env });
    expect(installed.filter((s) => !s.ok)).toEqual([]);
    const settings = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
    expect(settings.enabledPlugins["sb@switchboard-local"]).toBe(true);
    // The statusline is the one key Switchboard writes directly (a plugin can't provide it); the real CLI must have kept it.
    expect(settings.statusLine).toEqual({ type: "command", command: statusLineCommand(REPO) });
    expect(settings.theme).toBe("dark");
    const status = pluginStatus(claudeRunner(env)(["plugin", "list", "--json"]).stdout);
    expect(status.installed).toBe(true);
    expect(existsSync(join(status.installPath ?? "", "scripts", "sb-hook.ts"))).toBe(true);

    const removed = uninstall({ env });
    expect(removed.filter((s) => !s.ok)).toEqual([]);
    expect(readFileSync(join(configDir, "settings.json"), "utf8")).toBe(original);
    expect(realConfigHash()).toBe(before);
  },
  120_000,
);
