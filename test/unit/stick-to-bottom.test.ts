import { describe, expect, test } from "bun:test";
import { atBottom, onGrowth, PIN_THRESHOLD, scrollerOf, scrollTopToReveal, USER_RESIZE_MS } from "../../web/hooks/useStickToBottom";

describe("stick to bottom", () => {
  test("calculates the scroll position to reveal a target", () => {
    expect(scrollTopToReveal(100, 200, 350)).toBe(234);
    expect(scrollTopToReveal(100, 200, 150)).toBe(34);
    expect(scrollTopToReveal(20, 200, 150)).toBe(0);
    expect(scrollTopToReveal(100, 200, 350, 24)).toBe(226);
  });

  test("pins within the threshold, including fractional positions and short content", () => {
    const scroll = (distance: number) => ({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 - distance });
    expect(atBottom(scroll(0))).toBe(true);
    expect(atBottom(scroll(PIN_THRESHOLD))).toBe(true);
    expect(atBottom(scroll(PIN_THRESHOLD + 1))).toBe(false);
    expect(atBottom(scroll(10), 10)).toBe(true);
    expect(atBottom(scroll(11), 10)).toBe(false);
    expect(atBottom(scroll(PIN_THRESHOLD + 0.1))).toBe(false);
    expect(atBottom({ scrollHeight: 200, clientHeight: 400, scrollTop: 0 })).toBe(true);
  });

  test("rechecks recent clicks and otherwise follows only while pinned", () => {
    expect(onGrowth(true, USER_RESIZE_MS - 1)).toBe("recheck");
    expect(onGrowth(false, USER_RESIZE_MS - 1)).toBe("recheck");
    expect(onGrowth(true, USER_RESIZE_MS)).toBe("follow");
    expect(onGrowth(false, USER_RESIZE_MS)).toBe("stay");
  });

  test("finds the nearest vertically scrollable ancestor and handles SSR", () => {
    const original = globalThis.getComputedStyle;
    const outer = { parentElement: null, overflow: "scroll" };
    const inner = { parentElement: outer, overflow: "auto" };
    const content = { parentElement: inner, overflow: "visible" };
    try {
      globalThis.getComputedStyle = ((node: { overflow: string }) => ({ overflowY: node.overflow })) as unknown as typeof getComputedStyle;
      expect(scrollerOf(content as unknown as HTMLElement)).toBe(inner as unknown as HTMLElement);
      inner.overflow = "hidden";
      expect(scrollerOf(content as unknown as HTMLElement)).toBe(outer as unknown as HTMLElement);
      expect(scrollerOf(null)).toBeUndefined();
      // Bun has no DOM and therefore no computed-style function by default.
      globalThis.getComputedStyle = undefined as unknown as typeof getComputedStyle;
      expect(scrollerOf(content as unknown as HTMLElement)).toBeUndefined();
    } finally {
      globalThis.getComputedStyle = original;
    }
  });
});
