import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyUrl, DETECTED_MAX, detectArtifacts, extractUrls } from "../../src/server/detect-artifacts";
import { tmp } from "../helpers";

const j = (o: unknown) => JSON.stringify(o) + "\n";
const T = (s: number) => `2026-11-29T10:00:${String(s).padStart(2, "0")}.000Z`;
const prompt = (text: string, ts = T(0), extra = {}) => j({ type: "user", timestamp: ts, message: { role: "user", content: text }, ...extra });
const reply = (text: string, ts = T(1), extra = {}) => j({ type: "assistant", timestamp: ts, message: { content: [{ type: "text", text }] }, ...extra });
const use = (id: string, name: string, input: unknown, ts = T(2)) => j({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: unknown, ts = T(3), is_error = false) => j({ type: "user", timestamp: ts, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
const file = (body: string) => {
  const path = join(tmp(), "t.jsonl");
  writeFileSync(path, body);
  return path;
};
const values = (body: string) => detectArtifacts(file(body)).map((a) => a.value);

describe("classifyUrl", () => {
  test("recognises PRs, issues, Slack, Jira, Confluence and docs; anything else is a link", () => {
    expect(classifyUrl("https://github.com/acme/api/pull/42")).toEqual({ kind: "pr", label: "acme/api#42", url: "https://github.com/acme/api/pull/42" });
    expect(classifyUrl("https://github.com/acme/api/issues/7#x")).toEqual({ kind: "issue", label: "acme/api#7", url: "https://github.com/acme/api/issues/7" });
    expect(classifyUrl("https://gitlab.com/g/sub/repo/-/merge_requests/3").kind).toBe("pr");
    expect(classifyUrl("https://acme.slack.com/archives/C123/p1700000000")).toEqual({ kind: "slack", label: "Slack message in C123", url: "https://acme.slack.com/archives/C123/p1700000000" });
    expect(classifyUrl("https://acme.slack.com/archives/C123").label).toBe("Slack channel C123");
    expect(classifyUrl("https://acme.atlassian.net/browse/IAM-12")).toEqual({ kind: "jira", label: "IAM-12", url: "https://acme.atlassian.net/browse/IAM-12" });
    expect(classifyUrl("https://acme.atlassian.net/jira/software/projects/IAM/boards/1?selectedIssue=IAM-9").label).toBe("IAM-9");
    expect(classifyUrl("https://acme.atlassian.net/wiki/spaces/X/pages/123/Design+Doc")).toEqual({ kind: "confluence", label: "Design Doc", url: "https://acme.atlassian.net/wiki/spaces/X/pages/123" });
    expect(classifyUrl("https://docs.google.com/document/d/abc/edit").kind).toBe("doc");
    expect(classifyUrl("https://github.com/acme/api")).toEqual({ kind: "link", label: "github.com/acme/api", url: "https://github.com/acme/api" });
  });

  test("an unparsable URL is a link labelled with itself", () => {
    expect(classifyUrl("http://[bad")).toEqual({ kind: "link", label: "http://[bad", url: "http://[bad" });
  });

  test("a PR or issue is listed under its own address, whichever comment, review, file view or query pointed into it", () => {
    const pr = "https://github.com/acme/api/pull/362";
    for (const variant of [`${pr}#issuecomment-7269601402`, `${pr}#discussion_r4718902753`, `${pr}#pullrequestreview-6086576548`, `${pr}/files`, `${pr}/changes#diff-79fb`, `${pr}?w=1`, `https://www.github.com/acme/api/pull/362`]) {
      expect(classifyUrl(variant)).toEqual({ kind: "pr", label: "acme/api#362", url: pr });
    }
    expect(classifyUrl("https://github.com/acme/api/issues/7/#issuecomment-1").url).toBe("https://github.com/acme/api/issues/7");
    expect(classifyUrl("https://gitlab.acme.io/g/sub/repo/-/merge_requests/3/diffs?commit_id=abc#note_9")).toEqual({ kind: "pr", label: "g/sub/repo!3", url: "https://gitlab.acme.io/g/sub/repo/-/merge_requests/3" });
  });

  test("a Jira issue is listed under /browse/<key>, from a board's selectedIssue too, without its query or fragment", () => {
    expect(classifyUrl("https://acme.atlassian.net/browse/IAM-12?focusedCommentId=5#comment-5").url).toBe("https://acme.atlassian.net/browse/IAM-12");
    expect(classifyUrl("https://acme.atlassian.net/jira/software/projects/IAM/boards/1?selectedIssue=IAM-9")).toEqual({ kind: "jira", label: "IAM-9", url: "https://acme.atlassian.net/browse/IAM-9" });
  });

  test("a Confluence page is named by the title in its address; without one, by its id and space (not a personal space's id)", () => {
    const base = "https://acme.atlassian.net/wiki/spaces";
    expect(classifyUrl(`${base}/ENG/pages/8579580109`)).toEqual({ kind: "confluence", label: "Page 8579580109 in ENG", url: `${base}/ENG/pages/8579580109`, weak: true });
    expect(classifyUrl(`${base}/~71202089f92ea4c99442d49a0c0ae98f3034a9/pages/8579580109`)).toMatchObject({ label: "Page 8579580109", weak: true });
    expect(classifyUrl(`${base}/ENG/pages/edit-v2/42?draftShareId=x`)).toMatchObject({ label: "Page 42 in ENG", url: `${base}/ENG/pages/42` });
    expect(classifyUrl(`${base}/ENG/pages/42/Runbook%3A+Deploys?focusedCommentId=1#c`)).toEqual({ kind: "confluence", label: "Runbook: Deploys", url: `${base}/ENG/pages/42` });
    expect(classifyUrl(`${base}/ENG/pages/42/Bad%ZZTitle`).label).toBe("Bad%ZZTitle");
  });

  test("other Confluence links (tiny links, overviews) are kept as given, labelled by host and path rather than a generic name", () => {
    expect(classifyUrl("https://acme.atlassian.net/wiki/x/AbCd")).toEqual({ kind: "confluence", label: "acme.atlassian.net/wiki/x/AbCd", url: "https://acme.atlassian.net/wiki/x/AbCd" });
    expect(classifyUrl("https://acme.atlassian.net/wiki/spaces/ENG/overview#top").url).toBe("https://acme.atlassian.net/wiki/spaces/ENG/overview#top");
  });

  test("Slack, docs and plain links keep their address as given, query and fragment included", () => {
    expect(classifyUrl("https://acme.slack.com/archives/C1/p1700000000000100?thread_ts=1700000000.000100").url).toBe("https://acme.slack.com/archives/C1/p1700000000000100?thread_ts=1700000000.000100");
    expect(classifyUrl("https://docs.google.com/document/d/abc/edit#heading=h.1").url).toBe("https://docs.google.com/document/d/abc/edit#heading=h.1");
    expect(classifyUrl("https://example.com/spec#section-2").url).toBe("https://example.com/spec#section-2");
  });
});

describe("extractUrls", () => {
  test("strips trailing punctuation and markdown wrapping; empty text finds nothing", () => {
    expect(extractUrls("see https://github.com/a/b/pull/1. and (https://x.io/p), `https://y.io/q`")).toEqual(["https://github.com/a/b/pull/1", "https://x.io/p", "https://y.io/q"]);
    expect(extractUrls("")).toEqual([]);
    expect(extractUrls("no links here")).toEqual([]);
  });
});

describe("detectArtifacts", () => {
  test("links passed in the user's prompt are detected (input)", () => {
    const [a] = detectArtifacts(file(prompt("review https://github.com/acme/api/pull/42 please")));
    expect(a).toMatchObject({ value: "https://github.com/acme/api/pull/42", kind: "pr", origin: "prompt", count: 1, firstSeen: T(0) });
  });

  test("links in Claude's replies are detected (output), including content-array prompts", () => {
    const body = reply("Opened https://acme.slack.com/archives/C1/p2") + j({ type: "user", timestamp: T(4), message: { content: [{ type: "text", text: "and https://example.com/spec" }] } });
    expect(detectArtifacts(file(body)).map((a) => [a.kind, a.origin])).toEqual([["slack", "reply"], ["link", "prompt"]]);
  });

  test("Bash/MCP output keeps recognised links only; Read/WebSearch output and failed calls are ignored", () => {
    const body =
      use("b1", "Bash", { command: "gh pr create" }) +
      result("b1", "https://github.com/acme/api/pull/9\nhttps://random.dev/noise") +
      use("m1", "mcp__slack__send", {}) +
      result("m1", [{ type: "text", text: "posted https://acme.slack.com/archives/C9/p1" }]) +
      use("r1", "Read", { file_path: "/w/README.md" }) +
      result("r1", "https://github.com/other/repo/pull/1") +
      use("w1", "WebSearch", { query: "q" }) +
      result("w1", "https://acme.atlassian.net/browse/X-1") +
      use("b2", "Bash", {}) +
      result("b2", "https://github.com/acme/api/pull/10", T(3), true);
    expect(values(body).sort()).toEqual(["https://acme.slack.com/archives/C9/p1", "https://github.com/acme/api/pull/9"]);
  });

  test("documents Claude writes and plan files are detected; code files and relative paths are not", () => {
    const body =
      use("1", "Write", { file_path: "/w/docs/DESIGN.md" }, T(1)) +
      use("2", "Write", { file_path: "/w/src/index.ts" }, T(2)) +
      use("3", "Write", { file_path: "/Users/me/.claude/plans/fuzzy-cat.md" }, T(3)) +
      use("4", "ExitPlanMode", { plan: "...", planFilePath: "/Users/me/.claude/plans/other.md" }, T(4)) +
      use("5", "Write", { file_path: "notes.md" }, T(5));
    expect(detectArtifacts(file(body)).map((a) => [a.kind, a.label])).toEqual([
      ["plan", "other.md"],
      ["plan", "fuzzy-cat.md"],
      ["file", "DESIGN.md"],
    ]);
  });

  test("repeated mentions are merged: counted, first origin kept; recognised kinds before plain links, then by last seen", () => {
    const pr = "https://github.com/acme/api/pull/42";
    const list = detectArtifacts(file(prompt(`fix ${pr}`, T(0)) + reply("https://example.com/a", T(1)) + reply(`Updated ${pr}`, T(5))));
    expect(list.map((a) => a.value)).toEqual([pr, "https://example.com/a"]);
    expect(list[0]).toMatchObject({ count: 2, origin: "prompt", firstSeen: T(0), lastSeen: T(5) });
  });

  test("one row per PR: its comment, review and file-view links fold into it (counted, first origin kept) and it opens the PR", () => {
    const pr = "https://github.com/acme/billing/pull/165";
    const body =
      prompt(`review ${pr}`, T(0)) +
      use("c1", "Bash", { command: "gh pr comment 165" }, T(1)) +
      result("c1", `${pr}#discussion_r4718902753\n${pr}#discussion_r4718902698`, T(2)) +
      reply(`Left two comments on ${pr}/files and a review at ${pr}#pullrequestreview-1.`, T(5));
    const list = detectArtifacts(file(body));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ value: pr, kind: "pr", label: "acme/billing#165", origin: "prompt", count: 5, firstSeen: T(0), lastSeen: T(5) });
  });

  test("different PRs stay apart: another number, or the same number in another repo", () => {
    const body = reply("https://github.com/acme/api/pull/1#issuecomment-1 https://github.com/acme/api/pull/2 https://github.com/acme/web/pull/1/files");
    expect(values(body).sort()).toEqual(["https://github.com/acme/api/pull/1", "https://github.com/acme/api/pull/2", "https://github.com/acme/web/pull/1"]);
  });

  test("one row per Jira issue, whether linked by /browse or a board's selectedIssue", () => {
    const body = reply("https://acme.atlassian.net/browse/PAY-212 and https://acme.atlassian.net/jira/software/projects/PAY/boards/3?selectedIssue=PAY-212");
    expect(detectArtifacts(file(body)).map((a) => [a.value, a.label, a.count])).toEqual([["https://acme.atlassian.net/browse/PAY-212", "PAY-212", 2]]);
  });

  test("one row per Confluence page: a later mention that carries the title names it; a titled one is never renamed to its id", () => {
    const page = "https://acme.atlassian.net/wiki/spaces/ENG/pages/42";
    const untitledFirst = detectArtifacts(file(prompt(`see ${page}`, T(0)) + reply(`Updated ${page}/Deploy+Runbook#heading`, T(4))));
    expect(untitledFirst.map((a) => [a.value, a.label, a.count, a.origin])).toEqual([[page, "Deploy Runbook", 2, "prompt"]]);
    const titledFirst = detectArtifacts(file(prompt(`see ${page}/Deploy+Runbook`, T(0)) + reply(`Updated ${page}?focusedCommentId=3`, T(4))));
    expect(titledFirst.map((a) => [a.value, a.label, a.count])).toEqual([[page, "Deploy Runbook", 2]]);
  });

  test("two untitled Confluence pages read differently (each by its id), and a malformed escape in a title doesn't stop detection", () => {
    const body = reply("https://acme.atlassian.net/wiki/spaces/~7120/pages/8579580109 https://acme.atlassian.net/wiki/spaces/~7120/pages/8173944833 https://acme.atlassian.net/wiki/spaces/ENG/pages/7/Bad%ZZ");
    expect(detectArtifacts(file(body)).map((a) => a.label).sort()).toEqual(["Bad%ZZ", "Page 8173944833", "Page 8579580109"]);
  });

  test("plain links that differ only in their fragment stay separate rows, as before", () => {
    expect(values(reply("https://example.com/spec#a https://example.com/spec#b")).sort()).toEqual(["https://example.com/spec#a", "https://example.com/spec#b"]);
  });

  test("system reminders, meta records, subagent lines, system blobs and malformed lines are ignored", () => {
    const body =
      prompt("<system-reminder>docs at https://docs.example.com/x</system-reminder> real https://example.com/real") +
      prompt("https://meta.example.com/m", T(1), { isMeta: true }) +
      reply("https://side.example.com/s", T(2), { isSidechain: true }) +
      j({ type: "api-request-blob", message: { content: [{ type: "text", text: "https://blob.example.com/b" }] } }) +
      "{not json\n";
    expect(values(body)).toEqual(["https://example.com/real"]);
  });

  test("a missing or empty transcript has no artifacts", () => {
    expect(detectArtifacts(join(tmp(), "missing.jsonl"))).toEqual([]);
    expect(detectArtifacts(file(""))).toEqual([]);
  });

  test("the list is capped", () => {
    const body = Array.from({ length: DETECTED_MAX + 5 }, (_, i) => reply(`https://example.com/${i}`)).join("");
    expect(detectArtifacts(file(body))).toHaveLength(DETECTED_MAX);
  });
});
