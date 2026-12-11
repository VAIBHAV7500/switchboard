import { describe, expect, test } from "bun:test";
import { EFFORT_LEVELS, MODEL_ALIASES, modelAlias } from "../../src/core/model";

describe("model aliases", () => {
  test("matches known names case insensitively within model identifiers", () => {
    expect(MODEL_ALIASES).toEqual(["fable", "opus", "sonnet", "haiku"]);
    expect(EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(modelAlias("Claude-OPUS-4-6")).toBe("opus");
    expect(modelAlias("Sonnet 4.6")).toBe("sonnet");
    expect(modelAlias("claude-haiku-5-5")).toBe("haiku");
    expect(modelAlias("Fable")).toBe("fable");
    expect(modelAlias("unknown")).toBeUndefined();
    expect(modelAlias(undefined)).toBeUndefined();
  });
});
