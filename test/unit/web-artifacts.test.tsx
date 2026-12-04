import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DetectedArtifact, DetectedKind } from "../../src/core/types";
import { Dashboard } from "../../web/components/Dashboard";
import { BrandIcon } from "../../web/components/session/BrandIcon";
import { ArtifactSourceFilter, bySource, SessionArtifacts, SOURCE_ORDER, sourceOptions } from "../../web/components/session/SessionArtifacts";
import { SessionModal } from "../../web/components/SessionModal";
import { fetchDetectedArtifacts, SignedOutError } from "../../web/lib/api";
import { BRAND_NAME, type Brand } from "../../web/lib/brand";
import { parseMessage } from "../../web/lib/live";
import { initialState } from "../../web/lib/store";
import { at, session } from "../helpers";

const NOW = Date.parse(at(59)) + 120_000;
const noop = () => {};
const A = session({ sessionId: "sess-a", project: "repo-a", status: "idle" });

const pr: DetectedArtifact = { value: "https://github.com/acme/api/pull/42", kind: "pr", label: "acme/api#42", origin: "reply", count: 1, lastSeen: at(58) };
const plan: DetectedArtifact = { value: "/Users/me/.claude/plans/fuzzy.md", kind: "plan", label: "fuzzy.md", origin: "write", count: 1 };
const render = (detected: DetectedArtifact[]) => renderToStaticMarkup(<SessionArtifacts detected={detected} now={NOW} />);

describe("SessionArtifacts: filter by source", () => {
  const prompt = { ...plan, value: "/prompt", label: "prompt item", origin: "prompt" as const };
  const prompt2 = { ...prompt, value: "/prompt2", label: "another prompt" };
  const tool = { ...plan, value: "/tool", label: "tool item", origin: "tool" as const };
  const items = [tool, pr, prompt, plan, prompt2];
  const options = sourceOptions(items);
  const chip = (html: string, origin: string) => html.match(new RegExp(`<button type="button"[^>]*data-artifact-source="${origin}"[^>]*>.*?</button>`))?.[0] ?? "";
  const count = (html: string) => html.match(/<span aria-live="polite"[^>]*data-artifact-filter-count="true">(.*?)<\/span>/)?.[1];

  test("options count only present sources in the fixed order", () => {
    expect(options).toEqual([{ origin: "prompt", count: 2 }, { origin: "reply", count: 1 }, { origin: "tool", count: 1 }, { origin: "write", count: 1 }]);
    expect(options.map(({ origin }) => origin)).toEqual(SOURCE_ORDER);
    expect(sourceOptions([tool, prompt])).toEqual([{ origin: "prompt", count: 1 }, { origin: "tool", count: 1 }]);
    expect(sourceOptions([])).toEqual([]);
  });

  test("filtering preserves input order and takes the union", () => {
    expect(bySource(items, [])).toEqual(items);
    expect(bySource(items, ["prompt"])).toEqual([prompt, prompt2]);
    expect(bySource(items, ["prompt", "tool"])).toEqual([tool, prompt, prompt2]);
    expect(bySource([pr], ["write"])).toEqual([]);
  });

  test("the tab renders ordered native chips, an empty count and every row", () => {
    const html = render(items);
    expect(html).toContain("data-artifact-filter");
    expect(html).toContain('role="group" aria-label="Source"');
    const group = html.match(/<div role="group" aria-label="Source"[^>]*>(.*?)<\/div>/)?.[1] ?? "";
    expect([...group.matchAll(/data-artifact-source="([^"]+)"/g)].map((m) => m[1])).toEqual(SOURCE_ORDER);
    for (const [origin, label, n] of [["prompt", "Your prompts", 2], ["reply", "Claude&#x27;s replies", 1], ["tool", "Tool output", 1], ["write", "Files Claude wrote", 1]] as const) {
      const button = chip(group, origin);
      expect(button).toContain('aria-pressed="false"');
      expect(button).toContain(`${label}<span class="tabular-nums opacity-70">${n}</span>`);
    }
    expect(count(html)).toBe("");
    expect(html).not.toContain("data-clear-artifact-filter");
    for (const item of items) expect(html).toContain(`data-copy-artifact="${item.value}"`);
  });

  test("one source, empty state and the pane have no filter", () => {
    expect(render([prompt, prompt2])).not.toContain("data-artifact-filter");
    const empty = render([]);
    expect(empty).not.toContain("data-artifact-filter");
    expect(empty).toContain("No links or documents yet");
    expect(renderToStaticMarkup(<SessionArtifacts detected={items} now={NOW} contained onOpenTab={noop} />)).not.toContain("data-artifact-filter");
  });

  test("the controlled filter exposes selection, count and clear state", () => {
    const active = renderToStaticMarkup(<ArtifactSourceFilter options={options} selected={["prompt"]} shown={2} total={5} onChange={noop} />);
    expect(chip(active, "prompt")).toContain('aria-pressed="true"');
    for (const origin of ["reply", "tool", "write"]) expect(chip(active, origin)).toContain('aria-pressed="false"');
    expect(count(active)).toBe("2 of 5 artifacts");
    expect(active).toContain("data-clear-artifact-filter");
    const inactive = renderToStaticMarkup(<ArtifactSourceFilter options={options} selected={[]} shown={5} total={5} onChange={noop} />);
    expect(count(inactive)).toBe("");
    expect(inactive).not.toContain("data-clear-artifact-filter");
  });
});

describe("SessionArtifacts: auto-detected links and documents", () => {
  test("a link shows its kind, label, URL, origin and age; opens in a new tab; copies the link", () => {
    const html = render([pr]);
    expect(html).toContain(">PR<");
    expect(html).toContain("acme/api#42");
    expect(html).toContain("from Claude&#x27;s reply");
    expect(html).toContain(" ago");
    expect(html).toContain('href="https://github.com/acme/api/pull/42"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Copy the link to acme/api#42"');
    expect(html).toContain('data-copy-artifact="https://github.com/acme/api/pull/42"');
  });

  test("a document copies its absolute path and has no open link", () => {
    const html = render([plan]);
    expect(html).toContain(">Plan<");
    expect(html).toContain("written by Claude");
    expect(html).toContain('aria-label="Copy the path to fuzzy.md"');
    expect(html).toContain('data-copy-artifact="/Users/me/.claude/plans/fuzzy.md"');
    expect(html).not.toContain("href=");
  });

  test("every kind has a readable badge, in list order", () => {
    const kinds: [DetectedKind, string][] = [
      ["pr", "PR"],
      ["issue", "Issue"],
      ["slack", "Slack"],
      ["jira", "Jira"],
      ["confluence", "Confluence"],
      ["doc", "Doc"],
      ["link", "Link"],
      ["plan", "Plan"],
      ["file", "File"],
    ];
    const html = render(kinds.map(([kind], i) => ({ ...pr, value: `https://x.io/${i}`, kind, label: `item-${i}` })));
    const badges = [...html.matchAll(/rounded-md border px-1\.5[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(badges).toEqual(kinds.map(([, b]) => b));
  });

  test("nothing detected shows the empty state, with no mention of /sb:share", () => {
    const html = render([]);
    expect(html).toContain("No links or documents yet");
    expect(html).not.toContain("sb:share");
    expect(html).not.toContain("data-copy-artifact");
  });

  test("copy feedback is announced through a polite live region", () => {
    expect(render([pr])).toContain('role="status" aria-live="polite"');
  });

  test("a label cut short by the width shows whole on hover: a link's and a document's label carry it as their title", () => {
    const long: DetectedArtifact = { ...pr, value: "https://github.com/acme/long-example-service-name/pull/323", label: "acme/long-example-service-name#323" };
    const html = render([long, { ...plan, label: "example-long-project-dependency-plan.md" }]);
    expect(html).toMatch(/<a [^>]*title="acme\/long-example-service-name#323"[^>]*class="truncate[^"]*"[^>]*data-artifact-link/);
    expect(html).toContain('<span class="truncate text-sm font-medium" title="example-long-project-dependency-plan.md">example-long-project-dependency-plan.md</span>');
  });

  test("on its own (a tab, or below 1280px) the heading is plain text, not a button", () => {
    expect(render([pr])).toMatch(/<h3 [^>]*data-artifacts-title="true">Artifacts<span/);
    expect(render([pr])).not.toContain("data-open-artifacts-tab");
  });
});

describe("SessionArtifacts: clicking a link's row opens it in a new tab", () => {
  const linkTag = (html: string) => html.match(/<a [^>]*data-artifact-link[^>]*>.*?<\/a>/)?.[0] ?? "";
  const rowTag = (html: string) => html.match(/<li [^>]*>/)?.[0] ?? "";

  test("the label is a real link to the URL, opening a new tab without access to this one", () => {
    const a = linkTag(render([pr]));
    expect(a).toContain('href="https://github.com/acme/api/pull/42"');
    expect(a).toContain('target="_blank"');
    expect(a).toContain('rel="noopener noreferrer"');
    expect(a).toContain(">acme/api#42<");
  });

  test("the link covers the whole row, so a click on the mark, badge, URL or empty space opens it", () => {
    const html = render([pr]);
    expect(rowTag(html)).toMatch(/class="[^"]*\brelative\b/);
    expect(linkTag(html)).toMatch(/class="[^"]*after:absolute after:inset-0/);
  });

  test("one link per row: the external-link icon is decorative, not a second link", () => {
    const html = render([pr]);
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toMatch(/<span aria-hidden="true"[^>]*data-artifact-opens/);
    expect(html).not.toContain('aria-label="Open ');
  });

  test("Copy stays a separate button above the link, so clicking it copies instead of opening", () => {
    const html = render([pr]);
    expect(linkTag(html)).not.toContain("<button");
    expect(html).toMatch(/<button[^>]*class="[^"]*relative z-10[^"]*"[^>]*data-copy-artifact=/);
  });

  test("screen readers hear the label and that it opens a new tab; keyboard focus outlines the whole row", () => {
    const a = linkTag(render([pr]));
    expect(a).toContain('<span class="sr-only"> (opens in a new tab)</span>');
    expect(a).toContain("focus-visible:after:outline-2");
  });

  test("documents are not links: no href, no open icon, no hover, and the row isn't clickable", () => {
    const html = render([plan]);
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("data-artifact-opens");
    expect(rowTag(html)).not.toContain("hover:");
    expect(rowTag(html)).not.toMatch(/\brelative\b/);
  });

  test("each link row opens its own URL; documents in between don't shift them", () => {
    const issue: DetectedArtifact = { ...pr, value: "https://github.com/acme/api/issues/7", kind: "issue", label: "acme/api#7" };
    const hrefs = [...render([pr, plan, issue]).matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([pr.value, issue.value]);
  });
});

describe("SessionArtifacts: brand marks for well-known services", () => {
  const link = (value: string, kind: DetectedKind, label: string): DetectedArtifact => ({ value, kind, label, origin: "reply", count: 1 });
  const brands = (html: string) => [...html.matchAll(/data-brand="([a-z]+)"/g)].map((m) => m[1]);

  test("a GitHub link shows the GitHub mark before its kind badge: decorative, in the text colour, with a hover title", () => {
    const html = render([pr]);
    const svg = html.match(/<svg[^>]*data-brand="github"[^>]*>(.*?)<\/svg>/);
    expect(svg?.[0]).toContain('aria-hidden="true"');
    expect(svg?.[0]).toContain('fill="currentColor"');
    expect(svg?.[1]).toStartWith('<title>GitHub</title><path d="M12 ');
    expect(html.indexOf('data-brand="github"')).toBeLessThan(html.indexOf(">PR<"));
  });

  test("Slack, Jira and Confluence links each show their own mark, one per row, in list order", () => {
    const html = render([
      link("https://acme.slack.com/archives/C01/p1700000000000100", "slack", "Slack message in #eng"),
      link("https://acme.atlassian.net/browse/ABC-123", "jira", "ABC-123"),
      link("https://acme.atlassian.net/wiki/spaces/ENG/pages/1/Runbook", "confluence", "Runbook"),
    ]);
    expect(brands(html)).toEqual(["slack", "jira", "confluence"]);
  });

  test("a plain link to a known service (not a PR or issue) still gets the mark", () => {
    expect(brands(render([link("https://github.com/acme/api", "link", "github.com/acme/api")]))).toEqual(["github"]);
  });

  test("links to other hosts and documents get no mark, even when a path mentions a service", () => {
    const html = render([link("https://example.com/github.com", "link", "example.com/github.com"), { ...plan, value: "/Users/me/github.com/notes.md", kind: "file", label: "notes.md" }]);
    expect(html).not.toContain("data-brand");
    expect(html).not.toContain("<title>");
  });

  test("the mark doesn't change what screen readers hear for the link and Copy", () => {
    const html = render([pr]);
    expect(html).toMatch(/data-artifact-link[^>]*>acme\/api#42<span class="sr-only"> \(opens in a new tab\)<\/span><\/a>/);
    expect(html).toContain('aria-label="Copy the link to acme/api#42"');
  });

  test("every brand renders a non-empty path and its name as the title", () => {
    for (const [brand, name] of Object.entries(BRAND_NAME)) {
      const html = renderToStaticMarkup(<BrandIcon url={SAMPLE_URL[brand as Brand]} />);
      expect(html).toContain(`data-brand="${brand}"`);
      expect(html).toContain(`<title>${name}</title>`);
      expect(html).toMatch(/<path d="[Mm][^"]{40,}"/);
    }
  });

  test("BrandIcon renders nothing for unknown hosts and non-URLs", () => {
    expect(renderToStaticMarkup(<BrandIcon url="https://example.com" />)).toBe("");
    expect(renderToStaticMarkup(<BrandIcon url="/Users/me/plan.md" />)).toBe("");
  });
});

/** One link per brand, for rendering every mark. */
const SAMPLE_URL: Record<Brand, string> = {
  github: "https://github.com/a/b",
  gitlab: "https://gitlab.com/a/b",
  slack: "https://acme.slack.com/archives/C01",
  jira: "https://acme.atlassian.net/browse/A-1",
  confluence: "https://acme.atlassian.net/wiki/x",
  googledocs: "https://docs.google.com/document/d/x",
  googlesheets: "https://docs.google.com/spreadsheets/d/x",
  googleslides: "https://docs.google.com/presentation/d/x",
  googledrive: "https://drive.google.com/drive/folders/x",
  notion: "https://www.notion.so/x",
  figma: "https://www.figma.com/file/x",
  linear: "https://linear.app/a/issue/A-1",
  postman: "https://go.postman.co/workspace/x",
  sentry: "https://acme.sentry.io/issues/1/",
};

describe("where artifacts appear", () => {
  test("the session's Artifacts tab shows detected artifacts only (no shared-files list) and counts them", () => {
    const html = renderToStaticMarkup(<SessionModal session={A} events={[]} now={NOW} tab="artifacts" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} />);
    expect(html).toContain("data-session-artifacts");
    expect(html).toContain('aria-label="Artifacts (0)"');
    expect(html).not.toContain("sb:share");
    expect(html).not.toContain("data-open-artifact");
  });

  test("the board page has no artifacts section", () => {
    const props = { sessions: [A], now: NOW, connection: "live" as const, alertsEnabled: false, alertPermission: "default" as const, announcement: "", onToggleAlerts: noop, onOpen: noop, onNewSession: noop };
    const html = renderToStaticMarkup(<Dashboard {...props} />);
    expect(html).not.toContain("data-artifacts");
    expect(html).not.toContain("sb:share");
  });

  test("the live feed ignores old artifact messages, and the store keeps no shared files", () => {
    expect(parseMessage(JSON.stringify({ type: "artifact", artifact: { id: "0a1b2c3d", path: "/x" } }))).toBeUndefined();
    expect(initialState).not.toHaveProperty("artifacts");
  });
});

describe("api: fetchDetectedArtifacts", () => {
  test("calls the session's artifacts endpoint (id encoded) and returns the list", async () => {
    const urls: string[] = [];
    const ok = async (url: string) => (urls.push(url), new Response(JSON.stringify({ artifacts: [pr] }), { status: 200 }));
    expect(await fetchDetectedArtifacts("a/b", ok)).toEqual([pr]);
    expect(urls).toEqual(["/api/sessions/a%2Fb/artifacts"]);
  });

  test("401 signs out; other failures throw", async () => {
    const status = (n: number) => async () => new Response("{}", { status: n });
    await expect(fetchDetectedArtifacts("s", status(401))).rejects.toBeInstanceOf(SignedOutError);
    await expect(fetchDetectedArtifacts("s", status(500))).rejects.toThrow();
  });
});
