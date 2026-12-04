import { describe, expect, test } from "bun:test";
import { BRAND_NAME, brandOf, type Brand } from "../../web/lib/brand";

/** One or more links per brand, as they show up in transcripts. */
const KNOWN: [url: string, brand: Brand][] = [
  ["https://github.com/acme/api/pull/42", "github"],
  ["https://github.com/acme/api", "github"],
  ["https://gist.github.com/me/abc123", "github"],
  ["https://gitlab.com/acme/api/-/merge_requests/7", "gitlab"],
  ["https://gitlab.acme.io/team/api/-/issues/3", "gitlab"],
  ["https://acme.slack.com/archives/C01ABC/p1700000000000100", "slack"],
  ["https://app.slack.com/client/T01/C01", "slack"],
  ["https://acme.atlassian.net/browse/ABC-123", "jira"],
  ["https://acme.atlassian.net/jira/software/projects/ABC/boards/1", "jira"],
  ["https://jira.acme.io/browse/ABC-1", "jira"],
  ["https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Runbook", "confluence"],
  ["https://acme.atlassian.net/wiki", "confluence"],
  ["https://confluence.acme.io/display/ENG/Runbook", "confluence"],
  ["https://docs.google.com/document/d/abc/edit", "googledocs"],
  ["https://docs.google.com/a/acme.com/document/d/abc/edit", "googledocs"],
  ["https://docs.google.com/spreadsheets/d/abc/edit#gid=0", "googlesheets"],
  ["https://docs.google.com/presentation/d/abc/edit", "googleslides"],
  ["https://docs.google.com/forms/d/abc/viewform", "googledrive"],
  ["https://drive.google.com/drive/folders/abc", "googledrive"],
  ["https://www.notion.so/acme/Plan-abc123", "notion"],
  ["https://acme.notion.site/Plan-abc123", "notion"],
  ["https://www.figma.com/file/abc/Design", "figma"],
  ["https://linear.app/acme/issue/ENG-1/fix-login", "linear"],
  ["https://go.postman.co/workspace/abc", "postman"],
  ["https://www.postman.com/acme/workspace/api", "postman"],
  ["https://acme.sentry.io/issues/123/", "sentry"],
];

describe("brandOf: links to well-known services", () => {
  test.each(KNOWN)("%s → %s", (url, brand) => {
    expect(brandOf(url)).toBe(brand);
  });

  test("every brand is reachable from at least one real link", () => {
    expect(new Set(KNOWN.map(([, b]) => b))).toEqual(new Set(Object.keys(BRAND_NAME) as Brand[]));
  });

  test("host case, www., http and a port don't matter", () => {
    expect(brandOf("HTTPS://WWW.GitHub.COM/acme/api")).toBe("github");
    expect(brandOf("http://github.com/acme/api")).toBe("github");
    expect(brandOf("https://acme.slack.com:443/archives/C01")).toBe("slack");
  });
});

describe("brandOf: everything else gets no mark", () => {
  test.each([
    ["an unknown host", "https://example.com/acme"],
    ["the brand only in the path", "https://example.com/github.com/acme"],
    ["a look-alike with the domain as a prefix", "https://github.com.evil.io/acme"],
    ["a look-alike with no dot before the domain", "https://evilgithub.com/acme"],
    ["a look-alike Slack host", "https://slack.com.attacker.net/archives/C01"],
    ["a look-alike Atlassian host", "https://atlassian.net.evil.io/wiki/x"],
    ["a look-alike Google Docs host", "https://docs.google.com.evil.io/document/d/x"],
    ["a self-hosted name that only contains the product", "https://notgitlab.io/acme"],
    ["GitHub Pages (the owner's site, not GitHub)", "https://acme.github.io/site"],
    ["Google search", "https://www.google.com/search?q=docs"],
  ])("%s", (_, url) => {
    expect(brandOf(url)).toBeUndefined();
  });

  test.each([
    ["ftp", "ftp://github.com/acme"],
    ["javascript", "javascript:alert(1)"],
    ["file", "file:///Users/me/github.com/notes.md"],
  ])("a %s: URL", (_, url) => {
    expect(brandOf(url)).toBeUndefined();
  });

  test.each([
    ["a file path", "/Users/me/.claude/plans/fuzzy.md"],
    ["an empty string", ""],
    ["a host with no scheme", "github.com/acme/api"],
    ["plain text", "not a url"],
  ])("%s", (_, value) => {
    expect(brandOf(value)).toBeUndefined();
  });
});
