import { describe, expect, test } from "bun:test";
import { isPathLike, rankFolders } from "../../web/lib/folder-match";
import { folderComboboxReducer as reduce, initialFolderCombobox } from "../../web/lib/folder-combobox";

const folders = [
  { dir: "~/other/alpha", name: "alpha", lastUsed: "2025-01-01T00:00:00Z" },
  { dir: "~/alpha/beta", name: "beta", lastUsed: "2026-01-01T00:00:00Z" },
  { dir: "~/other/alpine", name: "alpine", lastUsed: "2024-01-01T00:00:00Z" },
];
describe("recent folder matching", () => {
  test("orders empty results by recency and fuzzy basename results before path matches", () => {
    expect(rankFolders("", folders).map((f) => f.name)).toEqual(["beta", "alpha", "alpine"]);
    expect(rankFolders("alp", folders).map((f) => f.name)).toEqual(["alpha", "alpine", "beta"]);
    expect(rankFolders("ALP", folders, 1).map((f) => f.name)).toEqual(["alpha"]);
    expect(rankFolders("zz", folders)).toEqual([]);
    expect(isPathLike("~/x")).toBe(true); expect(isPathLike("/x")).toBe(true); expect(isPathLike("alpha")).toBe(false);
  });
  test("navigation, selection, escape and changes keep the active option valid", () => {
    const ids = ["a", "b"];
    let state = initialFolderCombobox("");
    expect(state.open).toBe(true); expect(initialFolderCombobox("~/x").open).toBe(false);
    state = reduce(state, { type: "type", query: "a", results: ids }); expect(state.active).toBe("a");
    state = reduce(state, { type: "down", results: ids }); expect(state.active).toBe("b");
    state = reduce(state, { type: "resultsChanged", query: "a", results: ["b", "a"] }); expect(state.active).toBe("b");
    state = reduce(state, { type: "resultsChanged", query: "a", results: ["a"] }); expect(state.active).toBe("a");
    state = reduce(state, { type: "resultsChanged", query: "a", results: [] }); expect(state.active).toBeNull();
    state = reduce(state, { type: "type", query: "~/x", results: ids }); expect(state.active).toBeNull();
    state = reduce(state, { type: "enter" }); expect(state.open).toBe(true);
    state = reduce(state, { type: "up", results: ids }); expect(state.active).toBe("b");
    state = reduce(state, { type: "enter" }); expect(state.open).toBe(false);
    state = reduce(state, { type: "focus", results: ids }); expect(state.open).toBe(true);
    state = reduce(state, { type: "escape" }); expect(state.open).toBe(false);
    state = reduce(state, { type: "focus", results: ids }); state = reduce(state, { type: "blur" }); expect(state.open).toBe(false);
  });
});
