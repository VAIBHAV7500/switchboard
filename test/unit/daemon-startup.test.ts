import { expect, test } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { startDetached } from "../../src/cli/daemon";
import { tmp } from "../helpers";

test("CLI and daemon disable Bun project configuration", () => {
  for (const name of ["sb"]) expect(readFileSync(join(import.meta.dir, `../../src/cli/${name}.ts`), "utf8").split("\n")[0]).toBe("#!/usr/bin/env -S bun --no-env-file --config=/dev/null");
  const daemon = readFileSync(join(import.meta.dir, "../../src/cli/daemon.ts"), "utf8");
  expect(daemon).toContain('["--no-env-file", "--config=/dev/null", SERVER_MAIN]');
  expect(daemon).toContain('cwd: paths.home');
});

test("a foreground Switchboard prevents a detached spawn", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true, version: "test" }) });
  const home = tmp();
  try {
    const result = await startDetached({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: String(server.port) });
    expect(result).toEqual({ ok: true, message: `already running on http://127.0.0.1:${server.port}` });
    expect(existsSync(join(home, "server.pid"))).toBe(false);
  } finally { server.stop(true); }
});

test("foreground startup refuses an existing server without a pid file", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true, version: "test" }) });
  const home = tmp();
  try {
    const cli = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "../../src/cli/sb.ts"), "start", "--foreground"], {
      env: { ...process.env, SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: String(server.port), HOME: home }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([cli.exited, new Response(cli.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr).toContain(`already running on http://127.0.0.1:${server.port}`);
    expect(existsSync(join(home, "server.pid"))).toBe(false);
  } finally { server.stop(true); }
});
