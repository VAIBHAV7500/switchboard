import { describe, expect, test } from "bun:test";
import { canFocusInPanel } from "../../web/App";

function element(options: { disabled?: boolean; hiddenAncestor?: boolean; visible?: boolean } = {}): HTMLElement {
  return {
    matches: () => !!options.disabled,
    closest: () => options.hiddenAncestor ? {} : null,
    checkVisibility: () => options.visible ?? true,
  } as unknown as HTMLElement;
}

describe("panel focus candidates", () => {
  test("keeps visible controls and excludes disabled, hidden or inert controls", () => {
    expect(canFocusInPanel(element())).toBe(true);
    expect(canFocusInPanel(element({ disabled: true }))).toBe(false);
    expect(canFocusInPanel(element({ hiddenAncestor: true }))).toBe(false);
    expect(canFocusInPanel(element({ visible: false }))).toBe(false);
  });
});
