import { describe, expect, test } from "bun:test";
import { ancestry, eventName, getPath, parsePayload, parsePsLine, pickEnv } from "../plugin/scripts/lib";

describe("parsePayload", () => {
  test("valid JSON yields the payload and no parseError", () => {
    const r = parsePayload('{"hook_event_name":"Stop"}');
    expect(r.payload).toEqual({ hook_event_name: "Stop" });
    expect(r.parseError).toBeUndefined();
  });

  test("invalid JSON yields parseError without throwing", () => {
    const r = parsePayload("{oops");
    expect(r.payload).toBeNull();
    expect(r.parseError).toBeString();
  });

  test("empty or whitespace input yields parseError 'empty'", () => {
    expect(parsePayload("").parseError).toBe("empty");
    expect(parsePayload("  \n").parseError).toBe("empty");
  });
});

describe("pickEnv", () => {
  test("keeps only allowlisted keys (no secret leakage)", () => {
    const env = pickEnv({ SECRET: "x", ANTHROPIC_API_KEY: "k", TMUX_PANE: "%3", SBSPIKE_SCENARIO: "a" });
    expect(env).toEqual({ TMUX_PANE: "%3", SBSPIKE_SCENARIO: "a" });
  });

  test("returns an empty object when nothing matches", () => {
    expect(pickEnv({ HOME: "/x" })).toEqual({});
  });
});

describe("parsePsLine", () => {
  test("parses pid, ppid and a comm containing spaces", () => {
    expect(parsePsLine("  123   45 /usr/local/bin/claude code\n")).toEqual({ pid: 123, ppid: 45, comm: "/usr/local/bin/claude code" });
  });

  test("rejects malformed lines", () => {
    expect(parsePsLine("")).toBeUndefined();
    expect(parsePsLine("abc def")).toBeUndefined();
  });
});

describe("ancestry", () => {
  test("starts at the given pid with a non-empty comm", () => {
    const chain = ancestry(process.pid, 2);
    expect(chain[0]?.pid).toBe(process.pid);
    expect(chain[0]?.comm.length).toBeGreaterThan(0);
  });

  test("respects the depth limit", () => {
    expect(ancestry(process.pid, 1)).toHaveLength(1);
  });

  test("returns an empty chain for a pid that does not exist", () => {
    expect(ancestry(9_999_999)).toEqual([]);
  });
});

describe("getPath / eventName", () => {
  test("reads nested values and returns undefined for missing paths", () => {
    const v = { a: { b: { c: 1 } } };
    expect(getPath(v, ["a", "b", "c"])).toBe(1);
    expect(getPath(v, ["a", "x", "c"])).toBeUndefined();
    expect(getPath(null, ["a"])).toBeUndefined();
  });

  test("eventName falls back to 'unknown'", () => {
    expect(eventName({ hook_event_name: "Stop" })).toBe("Stop");
    expect(eventName({})).toBe("unknown");
    expect(eventName("str")).toBe("unknown");
  });
});
