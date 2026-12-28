import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BoardFilter } from "../../web/components/BoardFilter";
import { MultiSelect, selectionSummary } from "../../web/components/ui/multi-select";
import { EMPTY_FILTER, FILTER_KEY, filterOptions, isFiltering, matchesFilter, readFilter, writeFilter, type BoardFilter as Filter } from "../../web/lib/filter";
import { at, session } from "../helpers";

const NOW = Date.parse(at(59));
const f = (patch: Partial<Filter>): Filter => ({ ...EMPTY_FILTER, ...patch });

const api = session({ sessionId: "a", status: "working", repoRoot: "/w/api", cwd: "/w/api", gitBranch: "main", model: "claude-opus-5-5", customTitle: "Fix login bug" });
const web = session({ sessionId: "b", status: "needs_approval", repoRoot: "/w/web", cwd: "/w/web", gitBranch: "feat/filter", model: "claude-sonnet-5-5" });
const loose = session({ sessionId: "c", status: "idle", cwd: "/tmp/scratch" });
const all = [api, web, loose];
const ids = (filter: Filter) => all.filter((s) => matchesFilter(s, filter)).map((s) => s.sessionId);

class MemoryStorage {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
}

describe("matchesFilter", () => {
  test("the empty filter matches every session", () => {
    expect(ids(EMPTY_FILTER)).toEqual(["a", "b", "c"]);
    expect(isFiltering(EMPTY_FILTER)).toBe(false);
  });

  test("search is case-insensitive over title, branch, folder and model", () => {
    expect(ids(f({ query: "LOGIN" }))).toEqual(["a"]);
    expect(ids(f({ query: "feat/filter" }))).toEqual(["b"]);
    expect(ids(f({ query: "scratch" }))).toEqual(["c"]);
    expect(ids(f({ query: "sonnet" }))).toEqual(["b"]);
  });

  test("every search word must match, in any order; whitespace-only search matches all", () => {
    expect(ids(f({ query: "main api" }))).toEqual(["a"]);
    expect(ids(f({ query: "main web" }))).toEqual([]);
    expect(ids(f({ query: "   " }))).toEqual(["a", "b", "c"]);
    expect(isFiltering(f({ query: "   " }))).toBe(false);
  });

  test("stages: any selected stage matches; error counts as Your turn", () => {
    expect(ids(f({ stages: ["working"] }))).toEqual(["a"]);
    expect(ids(f({ stages: ["working", "idle"] }))).toEqual(["a", "c"]);
    expect(matchesFilter(session({ status: "error" }), f({ stages: ["your-turn"] }))).toBe(true);
  });

  test("repository matches the lane key (repo root, else folder)", () => {
    expect(ids(f({ repos: ["/w/web"] }))).toEqual(["b"]);
    expect(ids(f({ repos: ["/tmp/scratch"] }))).toEqual(["c"]);
  });

  test("several repositories match any of them", () => {
    expect(ids(f({ repos: ["/w/api", "/w/web"] }))).toEqual(["a", "b"]);
  });

  test("model matches exactly; sessions without a model are excluded once a model is chosen", () => {
    expect(ids(f({ models: ["claude-opus-5-5"] }))).toEqual(["a"]);
  });

  test("parameters combine with AND", () => {
    expect(ids(f({ stages: ["working"], repos: ["/w/web"] }))).toEqual([]);
    expect(ids(f({ stages: ["approval"], repos: ["/w/web"], query: "filter" }))).toEqual(["b"]);
  });
});

describe("filterOptions", () => {
  test("stage counts, repos by name and distinct sorted models from sessions on the board", () => {
    const old = session({ sessionId: "old", status: "ended", endedAt: new Date(NOW - 48 * 3600_000).toISOString(), repoRoot: "/w/gone", cwd: "/w/gone", model: "x" });
    const o = filterOptions([...all, old], NOW);
    expect(o.stageCounts).toEqual({ working: 1, approval: 1, "your-turn": 0, idle: 1, done: 0 });
    expect(o.repos.map((r) => r.name)).toEqual(["api", "scratch", "web"]);
    expect(o.models).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  });

  test("choices use the selected window", () => {
    const old = session({ status: "ended", endedAt: new Date(NOW - 48 * 3600_000).toISOString(), cwd: "/w/old", model: "old-model" });
    expect(filterOptions([old], NOW).repos).toEqual([]);
    expect(filterOptions([old], NOW).stageCounts.done).toBe(0);
    expect(filterOptions([old], NOW, 3)).toMatchObject({ stageCounts: { done: 1 }, models: ["old-model"] });
  });

  test("no sessions: zero counts, no choices", () => {
    const o = filterOptions([], NOW);
    expect(Object.values(o.stageCounts)).toEqual([0, 0, 0, 0, 0]);
    expect(o.repos).toEqual([]);
    expect(o.models).toEqual([]);
  });
});

describe("filter storage", () => {
  test("round-trips", () => {
    const store = new MemoryStorage();
    const filter = f({ query: "x", stages: ["idle"], repos: ["/w/api"], models: ["m"] });
    writeFilter(store, filter);
    expect(readFilter(store)).toEqual(filter);
  });

  test("missing, corrupt or wrongly-shaped data falls back safely; unknown stages are dropped", () => {
    const store = new MemoryStorage();
    expect(readFilter(store)).toEqual(EMPTY_FILTER);
    expect(readFilter(undefined)).toEqual(EMPTY_FILTER);
    store.data.set(FILTER_KEY, "{not json");
    expect(readFilter(store)).toEqual(EMPTY_FILTER);
    store.data.set(FILTER_KEY, JSON.stringify({ query: 3, stages: ["idle", "bogus", 7], repos: "/w/api", models: ["m", 4] }));
    expect(readFilter(store)).toEqual(f({ stages: ["idle"], models: ["m"] }));
  });

  test("a storage that throws on write is ignored", () => {
    expect(() =>
      writeFilter(
        {
          getItem: () => null,
          setItem: () => {
            throw new Error("full");
          },
        },
        EMPTY_FILTER,
      ),
    ).not.toThrow();
  });
});

describe("BoardFilter bar", () => {
  const render = (filter: Filter, options = filterOptions(all, NOW), shown = 3) =>
    renderToStaticMarkup(<BoardFilter filter={filter} options={options} shown={shown} total={3} onChange={() => {}} />);

  test("a labelled search landmark with a search box and five stage toggles with counts", () => {
    const html = render(EMPTY_FILTER);
    expect(html).toContain('role="search" aria-label="Filter sessions"');
    expect(html).toContain('type="search" aria-label="Search sessions"');
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(5);
    expect(html).toContain('role="group" aria-label="Stage"');
  });

  test("selected stages are pressed; the count and Clear appear only while filtering", () => {
    expect(render(EMPTY_FILTER)).not.toContain("Clear");
    const html = render(f({ stages: ["working"] }), undefined, 1);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain("1 of 3 sessions");
    expect(html).toContain("Clear");
  });

  test("the search box shows a labelled clear button only while it holds a query", () => {
    expect(render(EMPTY_FILTER)).not.toContain('aria-label="Clear search"');
    expect(render(f({ stages: ["working"] }), undefined, 1)).not.toContain('aria-label="Clear search"');
    const html = render(f({ query: "api" }), undefined, 1);
    expect(html.match(/aria-label="Clear search"/g)).toHaveLength(1);
    expect(html).toMatch(/<button type="button"[^>]*aria-label="Clear search"/);
  });

  test("the browser's own search clear button is hidden so only one × ever shows", () => {
    expect(render(EMPTY_FILTER)).toContain("[&amp;::-webkit-search-cancel-button]:appearance-none");
  });

  test("repository and model selects only when there is more than one choice", () => {
    expect(render(EMPTY_FILTER)).toContain("Repository");
    expect(render(EMPTY_FILTER)).toContain("Model");
    const single = filterOptions([api], NOW);
    const html = render(EMPTY_FILTER, single);
    expect(html).not.toContain("Repository");
    expect(html).not.toContain("Model");
  });
});

describe("MultiSelect", () => {
  const opts = [
    { value: "/w/api", label: "api", hint: "~/api" },
    { value: "/w/web", label: "web" },
  ];
  const render = (selected: string[], defaultOpen = false) =>
    renderToStaticMarkup(<MultiSelect label="Repository" options={opts} selected={selected} onChange={() => {}} defaultOpen={defaultOpen} />);

  test("summary: All, the one label, or a count", () => {
    expect(selectionSummary(opts, [])).toBe("All");
    expect(selectionSummary(opts, ["/w/web"])).toBe("web");
    expect(selectionSummary(opts, ["/w/api", "/w/web"])).toBe("2 selected");
    expect(selectionSummary(opts, ["/gone"])).toBe("1 selected");
  });

  test("closed: a styled trigger (no native select) reporting collapsed", () => {
    const html = render([]);
    expect(html).not.toContain("<select");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("data-option");
  });

  test("open: one toggle per option, pressed when selected, hints shown, Clear only with a selection", () => {
    const none = render([], true);
    expect(none).toContain('aria-expanded="true"');
    expect(none.match(/data-option=/g)).toHaveLength(2);
    expect(none).toContain("~/api");
    expect(none).not.toContain("Clear repository");
    const one = render(["/w/web"], true);
    expect(one.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(one).toContain("Clear repository");
  });
});
