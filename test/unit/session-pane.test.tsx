import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DetectedArtifact, SessionState, SubagentItem } from "../../src/core/types";
import { newestSubagentsFirst, SubagentsBlock } from "../../web/components/session/ActivitySection";
import { newestFirst, SessionArtifacts } from "../../web/components/session/SessionArtifacts";
import { SessionView } from "../../web/components/session/SessionView";
import type { SessionTab } from "../../web/lib/route";
import { at, session } from "../helpers";

const noop = () => {};
const NOW = Date.parse(at(59));
const busy = session({
  sessionId: "sess-pane",
  project: "repo-a",
  status: "working",
  tasks: [
    { id: "1", subject: "Write the migration", done: true },
    { id: "2", subject: "Run it", done: false },
  ],
  subagents: [{ id: "a1", status: "running", startedAt: at(20), type: "Explore", description: "Find every caller of the session store across the web and server packages" }],
});
const render = (s: SessionState, layout: "modal" | "page", wide: boolean, tab: SessionTab = "activity") =>
  renderToStaticMarkup(<SessionView layout={layout} wide={wide} session={s} events={[]} now={NOW} tab={tab} onTab={noop} resume={{ busy: false }} onResume={noop} onClose={noop} />);
const tabs = (html: string) => [...html.matchAll(/role="tab"[^>]*data-tab="([a-z]+)"/g)].map((m) => m[1]);
const pane = (html: string) => html.slice(html.indexOf('<aside aria-label="Session summary"'));
const paneOrder = (html: string) => [...pane(html).matchAll(/data-pane="([a-z]+)"/g)].map((m) => m[1]);
const listClass = (html: string, attr: string) => html.match(new RegExp(`<ul[^>]*class="([^"]*)"[^>]*${attr}`))?.[1] ?? "";

describe("the session's right pane (from 1280px, in the modal and on the page alike)", () => {
  test("Activity, Terminal, Artifacts and Details are tabs; a labelled pane beside them sums up the rest", () => {
    for (const layout of ["modal", "page"] as const) {
      const html = render(busy, layout, true);
      expect(tabs(html)).toEqual(["activity", "terminal", "artifacts", "details"]);
      expect(html).toContain('<aside aria-label="Session summary"');
    }
  });

  test("in order of need: Artifacts first, then progress (Tasks, Subagents), then Usage", () => {
    for (const layout of ["modal", "page"] as const) expect(paneOrder(render(busy, layout, true))).toEqual(["artifacts", "progress", "usage"]);
    const progress = pane(render(busy, "modal", true));
    expect(progress.indexOf('id="tasks-title"')).toBeLessThan(progress.indexOf('id="subagents-title"'));
  });

  test("the Terminal tab is only the terminal: the pane steps aside (hidden, still mounted) and the grid is one full-width column", () => {
    for (const layout of ["modal", "page"] as const) {
      const terminal = render(busy, layout, true, "terminal");
      expect(terminal).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*data-tab="terminal"/);
      expect(pane(terminal)).toMatch(/^<aside[^>]*hidden=""/);
      expect(terminal).toMatch(/<div class="grid min-h-0 flex-1[^"]*grid-cols-1[^"]*"/);
      expect(terminal).not.toContain("grid-cols-[minmax(0,1fr)_22rem]");
      // Every other tab keeps the pane beside it.
      for (const tab of ["activity", "details"] as const) {
        const html = render(busy, layout, true, tab);
        expect(pane(html)).not.toMatch(/^<aside[^>]*hidden=""/);
        expect(html).toContain("grid-cols-[minmax(0,1fr)_22rem]");
      }
    }
  });

  test("progress shows only when the session has tasks or subagents", () => {
    expect(paneOrder(render(session({ status: "working" }), "modal", true))).toEqual(["artifacts", "usage"]);
  });

  test("each section appears once: Details only as a tab, and Activity doesn't repeat what the pane shows", () => {
    const html = render(busy, "modal", true);
    for (const id of ["tasks-title", "subagents-title", "usage-title", "details-title"]) expect(html.match(new RegExp(`id="${id}"`, "g"))).toHaveLength(1);
    expect(pane(html)).not.toContain("data-details-section");
    const activity = html.slice(html.indexOf('data-tab-panel="activity"'), html.indexOf('data-tab-panel="terminal"'));
    expect(activity).not.toContain("data-subagents-section");
    expect(activity).not.toContain('id="tasks-title"');
  });

  test("Details opens as a tab; a section asked for that now sits in the pane opens Activity, with that section beside it", () => {
    const details = render(busy, "modal", true, "details");
    expect(details).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*data-tab="details"/);
    expect(details.slice(0, details.indexOf("<aside"))).toContain("data-details-section");
    const usage = render(busy, "modal", true, "usage");
    expect(usage).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*data-tab="activity"/);
    expect(pane(usage)).toContain("data-usage-section");
  });

  test("the pane scrolls on its own, never scrolling the board behind the modal; a long Subagents list stops at a fixed height", () => {
    const html = render(busy, "modal", true);
    const aside = pane(html).match(/^<aside[^>]*>/)?.[0] ?? "";
    expect(aside).toContain("overflow-y-auto");
    expect(aside).toContain("overscroll-contain");
    expect(listClass(pane(html), "data-subagent-list")).toEqual(expect.stringContaining("max-h-80 overflow-y-auto"));
  });

  test("a subagent's whole name stays readable in the narrow pane: it wraps instead of truncating", () => {
    const name = pane(render(busy, "modal", true)).match(/<span class="([^"]*)">Find every caller/)?.[1] ?? "";
    expect(name).toContain("break-words");
    expect(name).not.toContain("truncate");
  });
});

describe("the Artifacts tab (from 1280px), opened from the pane's Artifacts heading", () => {
  const pr = (n: number): DetectedArtifact => ({ value: `https://github.com/acme/long-example-service-name/pull/${n}`, kind: "pr", label: `acme/long-example-service-name#${n}`, origin: "tool", count: 1 });
  const paneCard = (html: string, id: string) => pane(html).match(new RegExp(`<div[^>]*data-pane="${id}"[^>]*>`))?.[0] ?? "";
  const panel = (html: string) => html.slice(html.indexOf('data-tab-panel="artifacts"'), html.indexOf('data-tab-panel="details"'));

  test("in the pane the heading is a button that opens the tab: named 'Artifacts' with its count, with a hint on hover and a chevron", () => {
    for (const layout of ["modal", "page"] as const) {
      const heading = pane(render(busy, layout, true)).match(/<h3[^>]*data-artifacts-title[^>]*>(.*?)<\/h3>/)?.[1] ?? "";
      expect(heading).toMatch(/^<button type="button" title="Open the Artifacts tab"[^>]*data-open-artifacts-tab="true"><span[^>]*>Artifacts<\/span>/);
      expect(heading).toMatch(/<svg[^>]*aria-hidden="true"/);
    }
    const counted = renderToStaticMarkup(<SessionArtifacts detected={[pr(1), pr(2)]} now={NOW} contained onOpenTab={noop} />);
    expect(counted).toMatch(/data-open-artifacts-tab="true"><span[^>]*>Artifacts<\/span><span[^>]*data-count="2">/);
  });

  test("a 24px-tall target with a visible keyboard focus ring", () => {
    const button = render(busy, "modal", true).match(/<button[^>]*data-open-artifacts-tab[^>]*>/)?.[0] ?? "";
    expect(button).toContain("min-h-6");
    expect(button).toContain("focus-visible:outline-2");
  });

  test("the tab's own heading, and the heading below 1280px, are plain text: there is nothing to open", () => {
    expect(panel(render(busy, "modal", true, "artifacts"))).not.toContain("data-open-artifacts-tab");
    for (const layout of ["modal", "page"] as const) expect(render(busy, layout, false, "artifacts")).not.toContain("data-open-artifacts-tab");
  });

  test("the tab shows the whole list with the panel's width and scroll, not the pane's fixed height", () => {
    const html = render(busy, "page", true, "artifacts");
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*data-tab="artifacts"/);
    expect(panel(html)).toMatch(/^data-tab-panel="artifacts"/);
    expect(html).toMatch(/<div role="tabpanel"[^>]*hidden=""[^>]*data-tab-panel="activity"/);
    expect(panel(html)).toContain("data-session-artifacts");
  });

  test("while the tab is open the pane's Artifacts steps aside (hidden, still mounted) instead of listing them twice; the rest of the pane stays", () => {
    for (const layout of ["modal", "page"] as const) {
      const open = render(busy, layout, true, "artifacts");
      expect(paneCard(open, "artifacts")).toContain('hidden=""');
      expect(pane(open)).toContain("data-session-artifacts");
      for (const id of ["progress", "usage"]) expect(paneCard(open, id)).not.toContain("hidden");
      for (const tab of ["activity", "details"] as const) expect(paneCard(render(busy, layout, true, tab), "artifacts")).not.toContain("hidden");
    }
  });

  test("ids stay unique with both lists mounted, and each list is named by its own heading", () => {
    for (const layout of ["modal", "page"] as const) {
      const html = render(busy, layout, true, "artifacts");
      const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
      expect(ids.length).toBe(new Set(ids).size);
      const sections = [...html.matchAll(/<section aria-labelledby="([^"]+)"[^>]*data-session-artifacts[^>]*>\s*<h3 id="([^"]+)"/g)];
      expect(sections).toHaveLength(2);
      for (const [, labelledBy, headingId] of sections) expect(labelledBy).toBe(headingId);
    }
  });

  test("in the narrow pane a label cut short shows whole on hover: acme/long-example-service-name#323", () => {
    const html = renderToStaticMarkup(<SessionArtifacts detected={[pr(323), pr(362)]} now={NOW} contained onOpenTab={noop} />);
    expect(html).toMatch(/<a [^>]*title="acme\/long-example-service-name#323"[^>]*data-artifact-link/);
    expect(html).toMatch(/<a [^>]*title="acme\/long-example-service-name#362"[^>]*data-artifact-link/);
  });

});

describe("Artifacts and Subagents: newest first, how many beside the heading, a fixed height in the pane", () => {
  const artifact = (value: string, lastSeen?: string, firstSeen = lastSeen): DetectedArtifact => ({ value, kind: "pr", label: value, origin: "tool", count: 1, ...(lastSeen ? { lastSeen } : {}), ...(firstSeen ? { firstSeen } : {}) });
  // The server's order: recognised first, so an older PR can come before a newer plain mention.
  const detected = [artifact("https://x/old", at(10)), artifact("https://x/undated"), artifact("https://x/new", at(40)), artifact("https://x/mid", at(25))];
  const artifacts = (contained: boolean, list = detected) => renderToStaticMarkup(<SessionArtifacts detected={list} now={NOW} contained={contained} />);

  test("the latest artifact comes first: most recently seen, then most recently found; undated ones last", () => {
    expect(newestFirst(detected).map((a) => a.value)).toEqual(["https://x/new", "https://x/mid", "https://x/old", "https://x/undated"]);
    expect(newestFirst([artifact("https://x/a", at(30), at(1)), artifact("https://x/b", at(30), at(5))]).map((a) => a.value)).toEqual(["https://x/b", "https://x/a"]);
    expect([...artifacts(false).matchAll(/href="(https:\/\/x\/[a-z]+)"/g)].map((m) => m[1])).toEqual(["https://x/new", "https://x/mid", "https://x/old", "https://x/undated"]);
  });

  test("the total sits beside the heading (read as 'Artifacts (4)'); none is shown while there are none", () => {
    expect(artifacts(false)).toMatch(/<h3 id="[^"]+"[^>]*data-artifacts-title="true">Artifacts<span[^>]*data-count="4"><span class="sr-only">\(<\/span>4<span class="sr-only">\)<\/span><\/span><\/h3>/);
    expect(artifacts(false, [])).not.toContain("data-count");
  });

  test("in the pane the list stops at a fixed height and scrolls; in a tab the panel scrolls instead, so lists never nest scrolling", () => {
    expect(listClass(artifacts(true), "data-artifact-list")).toEqual(expect.stringContaining("max-h-80 overflow-y-auto"));
    expect(listClass(artifacts(false), "data-artifact-list")).not.toContain("max-h-");
  });

  const agent = (id: string, startedAt: string): SubagentItem => ({ id, status: "done", startedAt, endedAt: at(50) });
  test("subagents: newest started first; for the same start, the most recently added first", () => {
    expect(newestSubagentsFirst([agent("a", at(10)), agent("b", at(30)), agent("c", at(10)), agent("d", at(20))]).map((a) => a.id)).toEqual(["b", "d", "c", "a"]);
  });

  test("subagents: the total beside the heading, and a fixed height only where contained (the pane)", () => {
    const agents = [agent("a", at(10)), agent("b", at(30))];
    const contained = renderToStaticMarkup(<SubagentsBlock agents={agents} now={NOW} contained />);
    expect(contained).toMatch(/<h3 id="subagents-title"[^>]*>Subagents<span[^>]*data-count="2">/);
    expect(listClass(contained, "data-subagent-list")).toEqual(expect.stringContaining("max-h-80 overflow-y-auto"));
    expect(listClass(renderToStaticMarkup(<SubagentsBlock agents={agents} now={NOW} />), "data-subagent-list")).not.toContain("max-h-");
  });
});

describe("below 1280px the five tabs stay, with no pane", () => {
  test("modal and page: five tabs, and Activity keeps Tasks and Subagents (whose list the panel scrolls)", () => {
    for (const layout of ["modal", "page"] as const) {
      const html = render(busy, layout, false);
      expect(tabs(html)).toEqual(["activity", "terminal", "usage", "artifacts", "details"]);
      expect(html).not.toContain("<aside");
      const activity = html.slice(html.indexOf('data-tab-panel="activity"'), html.indexOf('data-tab-panel="terminal"'));
      expect(activity).toContain('id="tasks-title"');
      expect(activity).toContain("data-subagents-section");
      expect(listClass(activity, "data-subagent-list")).not.toContain("max-h-");
    }
  });
});
