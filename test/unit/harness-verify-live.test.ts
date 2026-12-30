import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyCommand, type VerifyDeps } from "../../src/cli/verify";
import { tmp } from "../helpers";

function homeWith(launch?: { bin: string; resumeArgs?: string[] }) {
  const home = tmp();
  mkdirSync(join(home, "harnesses"));
  writeFileSync(join(home, "harnesses", "acme.json"), JSON.stringify({ protocol: 1, id: "acme", label: "Acme", ...(launch ? { launch } : {}) }));
  return home;
}

function fake(handler: (path: string, init: RequestInit, count: number) => Response | Promise<Response>) {
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const lines: string[] = [];
  const calls: { path: string; init: RequestInit }[] = [];
  const deps: VerifyDeps = {
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname + new URL(String(url)).search;
      calls.push({ path, init: init ?? {} });
      if (init?.method === "POST" && new Headers(init.headers).get("Origin") !== "http://127.0.0.1:9999") return new Response("forbidden", { status: 403 });
      return handler(path, init ?? {}, calls.filter(call => call.path === path).length);
    }) as typeof fetch,
    sleep: async ms => { clock += ms; }, now: () => clock, print: line => lines.push(line),
    tmuxAvailable: () => true, config: () => ({ port: 9999, token: "secret" }),
    nonce: () => "abc123", cwd: () => "/work/project",
  };
  return { deps, calls, lines };
}

const launchResult = { session: "verify-abc123", pane: "%1", socket: "/tmp/tmux-test", pid: 42, dir: "/work/project" };
const session = { sessionId: "acme:native-1", harness: "acme", startedAt: "2026-01-01T00:00:00.000Z", status: "ended", prevStatus: "waiting_for_input", tmuxPane: "%1", tmuxSocket: "/tmp/tmux-test", pid: 42 };
const events = [
  { event: "UserPromptSubmit", payload: { prompt: "echo abc123", prompt_id: "prompt-1" } },
  { event: "PreToolUse", payload: { prompt_id: "prompt-1", tool_name: "Bash", tool_use_id: "tool-1" } },
  { event: "PostToolUse", payload: { prompt_id: "prompt-1", tool_name: "Bash", tool_use_id: "tool-1", tool_output: "abc123" } },
  { event: "Stop", payload: { prompt_id: "prompt-1", last_assistant_message: "abc123-DONE" } },
  { event: "SessionEnd", payload: {} },
].map((event, index) => ({ ...event, id: index + 1, ts: `2026-01-01T00:00:00.00${index}Z` }));

function response(path: string, _init?: RequestInit, count = 1): Response {
  if (path === "/api/health") return Response.json({ ok: true, version: "test" });
  if (path === "/api/sessions") return Response.json(launchResult, { status: 201 });
  if (path === "/api/sessions?all=1") return Response.json({ sessions: [{ ...session, status: count === 1 ? "waiting_for_input" : "ended" }] });
  if (path.includes("/timeline?")) return Response.json({ events: [...events].reverse() });
  throw new Error(`unexpected request ${path}`);
}

describe("live harness verification", () => {
  test("built-ins and unknown IDs do not contact the server", async () => {
    const home = tmp();
    const f = fake(() => { throw new Error("unexpected network request"); });
    expect(await verifyCommand(["claude"], home, f.deps)).toBe(0);
    expect(await verifyCommand(["missing"], home, f.deps)).not.toBe(0);
    expect(f.calls).toHaveLength(0);
    expect(f.lines.join("\n")).toContain("Unknown harness");
  });

  test("unhealthy server stops before launch", async () => {
    const f = fake(() => Response.json({ ok: false }, { status: 503 }));
    expect(await verifyCommand(["acme"], homeWith({ bin: "acme" }), f.deps)).not.toBe(0);
    expect(f.calls.map(c => c.path)).toEqual(["/api/health"]);
    expect(f.lines.join("\n")).toContain("sb start");
  });

  test("launches with bearer credentials, prints attachment, and verifies lifecycle", async () => {
    const f = fake(response);
    expect(await verifyCommand(["acme"], homeWith({ bin: "acme" }), f.deps)).toBe(0);
    const post = f.calls.find(c => c.path === "/api/sessions")!;
    expect(post.init.method).toBe("POST");
    expect(new Headers(post.init.headers).get("Origin")).toBe("http://127.0.0.1:9999");
    expect(JSON.parse(String(post.init.body))).toEqual({ name: "verify-abc123", dir: "/work/project", harness: "acme" });
    for (const call of f.calls) expect(new Headers(call.init.headers).get("Authorization")).toBe("Bearer secret");
    expect(f.lines.join("\n")).toContain("tmux -S /tmp/tmux-test attach -t verify-abc123");
    expect(f.lines.join("\n")).toContain("Acme is onboarded");
  });

  test("a pid seen while running still counts after liveness drops it at exit", async () => {
    const f = fake((path, init, count) => path === "/api/sessions?all=1"
      ? Response.json({ sessions: [count === 1 ? { ...session, status: "waiting_for_input" } : { ...session, pid: undefined, tmuxPane: undefined, tmuxSocket: undefined }] })
      : response(path, init, count));
    expect(await verifyCommand(["acme"], homeWith({ bin: "acme" }), f.deps)).toBe(0);
    expect(f.lines.join("\n")).toContain("✓ process identity");
  });

  test("a launched session whose pid never reaches the server fails process identity", async () => {
    const f = fake((path, init, count) => path === "/api/sessions?all=1"
      ? Response.json({ sessions: [{ ...session, pid: undefined, status: count === 1 ? "waiting_for_input" : "ended" }] })
      : response(path, init, count));
    expect(await verifyCommand(["acme", "--timeout", "5"], homeWith({ bin: "acme" }), f.deps)).toBe(1);
    expect(f.lines.join("\n")).toContain("✗ process identity");
  });

  test("launch-less harness asks user to start it and never posts a launch", async () => {
    const f = fake(response);
    expect(await verifyCommand(["acme"], homeWith(), f.deps)).toBe(0);
    expect(f.lines.join("\n")).toContain("start Acme yourself");
    expect(f.calls.some(c => c.init.method === "POST")).toBe(false);
  });

  test("missing tmux stops a launchable harness before posting", async () => {
    const f = fake(response);
    f.deps.tmuxAvailable = () => false;
    expect(await verifyCommand(["acme"], homeWith({ bin: "acme" }), f.deps)).not.toBe(0);
    expect(f.calls.map(c => c.path)).toEqual(["/api/health"]);
    expect(f.lines.join("\n")).toContain("install tmux");
  });

  test("times out with an actionable missing lifecycle check", async () => {
    const f = fake(path => path === "/api/sessions?all=1" ? Response.json({ sessions: [] }) : response(path));
    expect(await verifyCommand(["acme", "--timeout", "2"], homeWith({ bin: "acme" }), f.deps)).not.toBe(0);
    expect(f.lines.join("\n")).toContain("timed out waiting for Session registered");
    expect(f.calls.filter(c => c.path === "/api/sessions?all=1")).toHaveLength(2);
  });

  test("resumes the same session and waits for its second end", async () => {
    let reads = 0;
    let resumed = false;
    const f = fake((path, init, count) => {
      if (path.endsWith("/resume")) { resumed = true; return Response.json({ ...launchResult, session: "resume-native-1" }, { status: 201 }); }
      if (resumed && path.includes("/timeline?")) return Response.json({ events: [{ id: 6, event: "SessionStart", ts: "2026-01-01T00:00:01.000Z", payload: {} }, ...[...events].reverse()] });
      if (path === "/api/sessions/acme%3Anative-1") return Response.json({ session: { ...session, status: reads++ === 0 ? "idle" : "ended" } });
      return response(path, init, count);
    });
    expect(await verifyCommand(["acme"], homeWith({ bin: "acme", resumeArgs: ["--resume", "{sessionId}"] }), f.deps)).toBe(0);
    expect(f.calls.find(c => c.path.endsWith("/resume"))?.init.method).toBe("POST");
    expect(f.lines.join("\n")).toContain("resumed session ended");
    expect(reads).toBe(2);
  });

  test("resume fails when the same session becomes active without a new SessionStart", async () => {
    const f = fake((path, init, count) => {
      if (path.endsWith("/resume")) return Response.json(launchResult, { status: 201 });
      if (path === "/api/sessions/acme%3Anative-1") return Response.json({ session: { ...session, status: "idle" } });
      if (path.includes("/timeline?")) return Response.json({ events: [...[...events].reverse(), { id: 6, event: "SessionStart", ts: "2025-12-31T23:59:59.000Z", payload: {} }] });
      return response(path, init, count);
    });
    expect(await verifyCommand(["acme", "--timeout", "4"], homeWith({ bin: "acme", resumeArgs: ["--resume", "{sessionId}"] }), f.deps)).not.toBe(0);
    expect(f.lines.join("\n")).toContain("timed out waiting for resumed session start");
    expect(f.lines.join("\n")).not.toContain("Acme is onboarded");
  });
});
