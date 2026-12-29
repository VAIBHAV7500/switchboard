import { describe, expect, test } from "bun:test";
import { isPathLike, rankFolders } from "../../web/lib/folder-match";
import { folderComboboxReducer as reduce, initialFolderCombobox } from "../../web/lib/folder-combobox";

const folders = [
  { dir: "~/other/alpha", name: "alpha", lastUsed: "2025-01-01T00:00:00Z" },
  { dir: "~/alpha/beta", name: "beta", lastUsed: "2026-01-01T00:00:00Z" },
  { dir: "~/other/alpine", name: "alpine", lastUsed: "2024-01-01T00:00:00Z" },
];
const ids = ["a", "b"];
describe("recent folder matching", () => {
  test("empty query orders by recency", () => {
    expect(rankFolders("", folders).map((f) => f.name)).toEqual(["beta", "alpha", "alpine"]);
  });
  test("name matches beat path matches", () => {
    expect(rankFolders("alp", folders).map((f) => f.name)).toEqual(["alpha", "alpine", "beta"]);
  });
  test("recency breaks ties", () => {
    expect(rankFolders("al", folders).slice(0, 2).map((f) => f.name)).toEqual(["alpha", "alpine"]);
  });
  test("slash and tilde are path-like", () => {
    expect(isPathLike("/")).toBe(true);
    expect(isPathLike("~")).toBe(true);
    expect(isPathLike("alpha")).toBe(false);
  });
  test("non-path query highlights the first result", () => {
    expect(reduce(initialFolderCombobox(""), { type: "type", query: "a", results: ids }).active).toBe("a");
  });
  test("path-like query highlights nothing", () => {
    expect(reduce(initialFolderCombobox(""), { type: "type", query: "~/x", results: ids }).active).toBeNull();
  });
  test("Enter with active closes and clears active", () => {
    const state = reduce(initialFolderCombobox(""), { type: "type", query: "a", results: ids });
    expect(reduce(state, { type: "enter" })).toEqual({ open: false, active: null, query: "a" });
  });
  test("Enter without active leaves state for form submission", () => {
    const state = initialFolderCombobox("");
    expect(reduce(state, { type: "enter" })).toBe(state);
  });
  test("first Escape closes the list", () => {
    expect(reduce(initialFolderCombobox(""), { type: "escape" }).open).toBe(false);
  });
  test("blur closes the list", () => {
    expect(reduce(initialFolderCombobox(""), { type: "blur" }).open).toBe(false);
  });
  test("initialDir closes the list; empty initialDir opens it", () => {
    expect(initialFolderCombobox("~/x").open).toBe(false);
    expect(initialFolderCombobox("").open).toBe(true);
  });
  test("resultsChanged keeps a still-present active option", () => {
    const state = { open: true, active: "b", query: "a" };
    expect(reduce(state, { type: "resultsChanged", query: "a", results: ["b", "a"] }).active).toBe("b");
  });
  test("resultsChanged resets a vanished active option", () => {
    const state = { open: true, active: "b", query: "a" };
    expect(reduce(state, { type: "resultsChanged", query: "a", results: ["a"] }).active).toBe("a");
  });
  test("down and up with no results clear active", () => {
    const state = { open: true, active: "a", query: "a" };
    expect(reduce(state, { type: "down", results: [] }).active).toBeNull();
    expect(reduce(state, { type: "up", results: [] }).active).toBeNull();
  });
});
