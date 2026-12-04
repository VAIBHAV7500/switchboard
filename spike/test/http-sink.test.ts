import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRoute, startSink } from "../http-sink";
import type { CapturedEvent } from "../types";

let server: ReturnType<typeof startSink>;
let outFile: string;

const base = () => `http://127.0.0.1:${server.port}`;
const records = (): CapturedEvent[] =>
  existsSync(outFile) ? readFileSync(outFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as CapturedEvent) : [];

beforeEach(() => {
  outFile = join(mkdtempSync(join(tmpdir(), "sbs-")), "http.jsonl");
  server = startSink({ outFile });
});

afterEach(() => {
  server.stop(true);
});

describe("http-sink", () => {
  test("binds to loopback only", () => {
    expect(server.hostname).toBe("127.0.0.1");
  });

  test("records lower-cased headers and payload, responds 200 {}", async () => {
    const res = await fetch(`${base()}/hook/Stop`, {
      method: "POST",
      headers: { "X-Tmux-Pane": "%3", "content-type": "application/json" },
      body: JSON.stringify({ session_id: "s" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    const rec = records()[0];
    expect(rec?.event).toBe("Stop");
    expect(rec?.source).toBe("http");
    expect(rec?.headers?.["x-tmux-pane"]).toBe("%3");
    expect(rec?.payload).toEqual({ session_id: "s" });
  });

  test("delay route holds the response for the given ms", async () => {
    const start = Date.now();
    const res = await fetch(`${base()}/delay/300/Stop`, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(Date.now() - start).toBeGreaterThanOrEqual(300);
  });

  test("malformed body still gets 200 {} and is recorded with parseError", async () => {
    const res = await fetch(`${base()}/hook/Stop`, { method: "POST", body: "not json" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(records()[0]?.parseError).toBeString();
  });

  test("health returns ok; unknown routes return 404", async () => {
    expect(await (await fetch(`${base()}/health`)).text()).toBe("ok");
    expect((await fetch(`${base()}/nope`, { method: "POST" })).status).toBe(404);
  });
});

describe("parseRoute", () => {
  test("parses hook and delay routes, rejects others", () => {
    expect(parseRoute("/hook/PreToolUse")).toEqual({ delayMs: 0, event: "PreToolUse" });
    expect(parseRoute("/delay/3000/UserPromptSubmit")).toEqual({ delayMs: 3000, event: "UserPromptSubmit" });
    expect(parseRoute("/hook/")).toBeUndefined();
    expect(parseRoute("/other")).toBeUndefined();
  });
});
