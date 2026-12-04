import { describe, expect, test } from "bun:test";
import { BOARD_HREF, parseRoute, sessionHref, SESSION_TABS } from "../../web/lib/route";
import { layoutFor, nextTabIndex, shownTab, tabsFor, TAB_LABELS, WIDE_QUERY } from "../../web/lib/session-tabs";

describe("the hash route", () => {
  test("#/sessions/<id> is a session's page on Activity; a known tab after it opens that tab", () => {
    expect(parseRoute("#/sessions/abc-123")).toEqual({ view: "session", id: "abc-123", tab: "activity" });
    for (const tab of SESSION_TABS) expect(parseRoute(`#/sessions/abc/${tab}`)).toEqual({ view: "session", id: "abc", tab });
    expect(parseRoute("#/sessions/abc/")).toEqual({ view: "session", id: "abc", tab: "activity" });
  });

  test("an unknown tab falls back to Activity", () => {
    expect(parseRoute("#/sessions/abc/settings")).toEqual({ view: "session", id: "abc", tab: "activity" });
  });

  test("ids are encoded in links and decoded back, whatever they contain", () => {
    for (const id of ["abc", "a b", "x/y", "ü-1", "50%"]) {
      const href = sessionHref(id, "terminal");
      expect(href.startsWith("#/sessions/")).toBe(true);
      expect(parseRoute(href)).toEqual({ view: "session", id, tab: "terminal" });
    }
    expect(sessionHref("abc")).toBe("#/sessions/abc");
    expect(sessionHref("abc", "activity")).toBe("#/sessions/abc");
  });

  test("everything else is the board: empty, #/, sb open's #ticket=…, other paths, malformed escapes, a blank id", () => {
    for (const hash of ["", "#", BOARD_HREF, `#ticket=${"a".repeat(64)}`, "#/board", "#/sessions", "#/sessions/", "#/sessions/%E0%A4%A", "#/sessions/%20", "#/sessions/a/b/c"]) {
      expect(parseRoute(hash)).toEqual({ view: "board" });
    }
  });
});

describe("a session's sections", () => {
  test("each has a plain label", () => {
    expect(SESSION_TABS.map((t) => TAB_LABELS[t])).toEqual(["Activity", "Terminal", "Usage", "Artifacts", "Details"]);
  });

  test("below 1280px the modal and the page show all five as tabs; from 1280px both show Activity, Terminal, Artifacts and Details, Usage in the right pane", () => {
    expect(tabsFor("modal")).toEqual(["activity", "terminal", "usage", "artifacts", "details"]);
    expect(tabsFor("page")).toEqual(["activity", "terminal", "usage", "artifacts", "details"]);
    expect(tabsFor("modal-wide")).toEqual(["activity", "terminal", "artifacts", "details"]);
    expect(tabsFor("page-wide")).toEqual(["activity", "terminal", "artifacts", "details"]);
    expect([layoutFor("modal", false), layoutFor("modal", true), layoutFor("page", false), layoutFor("page", true)]).toEqual(["modal", "modal-wide", "page", "page-wide"]);
    expect(WIDE_QUERY).toBe("(min-width: 80rem)");
  });

  test("a section asked for as a tab that now sits in the pane shows Activity instead; Artifacts, a tab at every width, opens itself", () => {
    for (const layout of ["modal-wide", "page-wide"] as const) {
      expect(shownTab("usage", layout)).toBe("activity");
      expect(shownTab("artifacts", layout)).toBe("artifacts");
      expect(shownTab("terminal", layout)).toBe("terminal");
      expect(shownTab("details", layout)).toBe("details");
    }
    expect(shownTab("usage", "modal")).toBe("usage");
    expect(shownTab("details", "page")).toBe("details");
  });

  test("tab keys: ←/→ move and wrap, Home and End jump, other keys are left alone", () => {
    expect(nextTabIndex("ArrowRight", 0, 5)).toBe(1);
    expect(nextTabIndex("ArrowRight", 4, 5)).toBe(0);
    expect(nextTabIndex("ArrowLeft", 0, 5)).toBe(4);
    expect(nextTabIndex("ArrowLeft", 3, 5)).toBe(2);
    expect(nextTabIndex("Home", 3, 5)).toBe(0);
    expect(nextTabIndex("End", 1, 5)).toBe(4);
    for (const key of ["Enter", " ", "ArrowDown", "Tab", "a"]) expect(nextTabIndex(key, 2, 5)).toBeUndefined();
    expect(nextTabIndex("ArrowRight", 0, 0)).toBeUndefined();
  });
});
