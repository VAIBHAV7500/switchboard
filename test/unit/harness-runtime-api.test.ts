import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reloadRegistry } from "../../src/harness/registry";
import { launchConfig, resumeArgs } from "../../src/server/launcher";
import { runServer } from "../../src/server/main";
import { createServer } from "../../src/server/http";
import { createStore, migrate, openDb } from "../../src/server/db";
import { session, tmp } from "../helpers";

afterEach(() => reloadRegistry(tmp()));

test("registered manifests expose capabilities and launch bins, and cannot resume without a template", async () => {
  const home = tmp();
  mkdirSync(join(home, "harnesses"));
  writeFileSync(join(home, "harnesses", "acme.json"), JSON.stringify({ protocol: 1, id: "acme", label: "Acme", shortLabel: "Acme", launch: { bin: "acme" } }));
  reloadRegistry(home);
  expect(launchConfig({ SB_ACME_BIN: "/bin/acme" }).bins.acme).toBe("/bin/acme");
  expect(() => resumeArgs("acme:abc", "acme")).toThrow("does not support resuming");
  const db = openDb(join(home, "db"));
  migrate(db);
  const store = createStore(db);
  store.putSession(session({ sessionId: "acme:abc", harness: "acme", status: "ended" }));
  const token = "a".repeat(64);
  const server = createServer({ store, token, port: 0, version: "test", bins: { acme: "/bin/acme" } });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const auth = { Authorization: `Bearer ${token}` };
    const body = await (await fetch(`${base}/api/harnesses`, { headers: auth })).json() as { harnesses: unknown[] };
    expect(body.harnesses).toContainEqual(expect.objectContaining({ id: "acme", label: "Acme", installed: true, launch: true, launchable: true, resume: false }));
    const res = await fetch(`${base}/api/sessions/acme%3Aabc/resume`, { method: "POST", headers: { ...auth, Origin: base } });
    expect(res.status).toBe(400);
  } finally { server.stop(true); db.close(); }
});


test("server refreshes registered descriptors and binaries after manifest changes", async () => {
  const home = tmp();
  const dir = join(home, "harnesses");
  mkdirSync(dir);
  const path = join(dir, "acme.json");
  const manifest = { protocol: 1, id: "acme", label: "Acme", shortLabel: "Acme", launch: { bin: "acme" } };
  const server = await runServer({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off", SB_ACME_BIN: "/bin/acme" });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const { token } = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    const get = async () => (await (await fetch(`${base}/api/harnesses`, { headers: { Authorization: `Bearer ${token}` } })).json() as { harnesses: { id: string; label: string; installed: boolean }[] }).harnesses;
    const waitFor = async (condition: (items: Awaited<ReturnType<typeof get>>) => boolean) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) { const items = await get(); if (condition(items)) return; await Bun.sleep(50); }
      throw new Error("manifest update was not observed");
    };
    writeFileSync(path, JSON.stringify(manifest));
    await waitFor(items => items.some(item => item.id === "acme" && item.label === "Acme" && item.installed));
    writeFileSync(path, JSON.stringify({ ...manifest, label: "Acme Changed" }));
    await waitFor(items => items.some(item => item.id === "acme" && item.label === "Acme Changed"));
    rmSync(path);
    await waitFor(items => !items.some(item => item.id === "acme"));
  } finally { server.stop(); }
}, 15000);

test("CLI loads custom manifests before validating sb new --harness", async () => {
  const home = tmp();
  mkdirSync(join(home, "harnesses"));
  writeFileSync(join(home, "harnesses", "acme.json"), JSON.stringify({ protocol: 1, id: "acme", label: "Acme", launch: { bin: "acme-nonexistent" } }));
  const proc = Bun.spawn([process.execPath, "src/cli/sb.ts", "new", "demo", "/tmp", "--harness", "acme", "--detach"], {
    cwd: join(import.meta.dir, "../.."), env: { ...process.env, SWITCHBOARD_HOME: home, PATH: "" }, stdout: "pipe", stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(code).toBe(1);
  expect(stderr).toContain("The acme-nonexistent command was not found on PATH");
});
