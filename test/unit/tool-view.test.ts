import { describe, expect, test } from "bun:test";
import { commonDir, fieldsOf, linesLabel, matchedLines, matcher, toolView, type OutputView } from "../../web/lib/tool-view";
import { toolKind, toolName, type Step } from "../../web/lib/turns";
import { formatBytes } from "../../web/lib/view";

/** A finished call to `tool` given `args`, whose stored output is `output` (an object is stored as the server stores it: JSON). */
const call = (tool: string, args: unknown, output?: unknown, extra: Partial<Step> = {}): Step => ({
  key: "t1",
  kind: toolKind(tool),
  name: toolName(tool),
  summary: "",
  args,
  output: output === undefined ? undefined : typeof output === "string" ? output : JSON.stringify(output),
  status: "ok",
  startedAt: "2026-11-30T10:00:00.000Z",
  ...extra,
});
const out = (step: Step) => toolView(step).output;

describe("Bash: Claude's description, the command, what it printed", () => {
  test("the description (never shown before) comes with the command; the output is the text it printed", () => {
    const view = toolView(call("Bash", { command: "git status", description: "Show working tree status" }, "On branch main"));
    expect(view.input).toEqual({ type: "command", command: "git status", description: "Show working tree status" });
    expect(view.output).toEqual({ type: "text", text: "On branch main" });
  });

  test("a background command that printed nothing says why, once it ran; while it runs, nothing is claimed", () => {
    expect(out(call("Bash", { command: "bun dev", run_in_background: true }))).toEqual({ type: "note", text: "It runs in the background, so its output isn’t recorded here." });
    expect(out(call("Bash", { command: "bun dev", run_in_background: true }, undefined, { status: "running" }))).toBeUndefined();
    expect(out(call("Bash", { command: "true" }))).toBeUndefined();
  });

  test("with no input recorded, the stored command stands in", () => {
    expect(toolView(call("Bash", undefined, "ok", { input: "make" })).input).toEqual({ type: "command", command: "make", description: undefined });
  });
});

describe("Read: the file's lines, numbered where the read began", () => {
  const read = (file: Record<string, unknown>, type = "text") => out(call("Read", { file_path: "/p/a.ts" }, { type, file: { filePath: "/p/a.ts", ...file } }));

  test("the path, then the lines from startLine, and how many of the file's lines they are", () => {
    const view = toolView(call("Read", { file_path: "/p/a.ts", offset: 150 }, { type: "text", file: { content: "\nconst a = 1;", startLine: 150, numLines: 2, totalLines: 400 } }));
    expect(view.input).toEqual({ type: "file", path: "/p/a.ts" });
    expect(view.output).toEqual({ type: "lines", from: 150, lines: ["", "const a = 1;"], count: 2, total: 400, moreChars: undefined });
    expect(linesLabel(view.output as Extract<OutputView, { type: "lines" }>)).toBe("Lines 150–151 of 400");
  });

  test("content the hook shortened: its mark is dropped and how much wasn't kept is said instead", () => {
    expect(read({ content: "a\nb…[+9221 chars]", startLine: 1, numLines: 251, totalLines: 251 })).toMatchObject({ lines: ["a", "b"], count: 251, moreChars: 9221 });
  });

  test("a trailing newline adds no line; an empty file has none", () => {
    expect(read({ content: "a\nb\n", startLine: 1, numLines: 2, totalLines: 2 })).toMatchObject({ lines: ["a", "b"] });
    const empty = read({ content: "", startLine: 1, numLines: 0, totalLines: 0 }) as Extract<OutputView, { type: "lines" }>;
    expect(empty.lines).toEqual([]);
    expect(linesLabel(empty)).toBe("No lines");
    expect(linesLabel({ ...empty, from: 7, count: 1, total: undefined })).toBe("Line 7");
  });

  test("an image is its kind, size in pixels and bytes, not its base64", () => {
    const image = { base64: "iVBORw0KGgo…[+277800 chars]", type: "image/png", originalSize: 209848, dimensions: { originalWidth: 1440, originalHeight: 1000 } };
    expect(read(image, "image")).toEqual({ type: "media", label: "PNG image · 1440 × 1000 · 204.9 KB" });
    expect(read({ base64: "x" }, "image")).toEqual({ type: "media", label: "Image" });
  });

  test("output it can't read stays as stored: cut JSON as text (indented), another type as its fields", () => {
    expect(out(call("Read", { file_path: "/a" }, '{\n  "type": "text",\n  "file": {"content": "abc'))).toEqual({ type: "text", text: '{\n  "type": "text",\n  "file": {\n    "content": "abc' });
    expect(out(call("Read", { file_path: "/a" }, { type: "pdf", file: { pages: 3 } }))).toEqual({ type: "fields", fields: [{ key: "type", value: "pdf", block: false }, { key: "file", value: '{"pages":3}', block: false }] });
  });
});

describe("Grep and Glob: the pattern, then matches or files", () => {
  test("content: each line with the pattern's matches marked (ignoring case with -i); the other arguments as options", () => {
    const view = toolView(call("Grep", { pattern: "todo|fixme", path: "/p", output_mode: "content", "-i": true, head_limit: 40 }, { mode: "content", numFiles: 0, filenames: [], content: "12:// TODO: x\n13:clean" }));
    expect(view.input).toEqual({ type: "pattern", pattern: "todo|fixme", where: "/p", options: ["output_mode=content", "-i", "head_limit=40"] });
    expect(view.output).toEqual({
      type: "matches",
      lines: [
        [
          { text: "12:// ", hit: false },
          { text: "TODO", hit: true },
          { text: ": x", hit: false },
        ],
        [{ text: "13:clean", hit: false }],
      ],
    });
  });

  test("no matches: no lines; count mode: the counts, unmarked", () => {
    expect(out(call("Grep", { pattern: "x", output_mode: "content" }, { mode: "content", content: "" }))).toEqual({ type: "matches", lines: [] });
    expect(out(call("Grep", { pattern: "a", output_mode: "count" }, { mode: "count", content: "/p/a.ts:3" }))).toEqual({ type: "matches", base: "/p", lines: [[{ text: "a.ts:3", hit: false }]] });
  });

  test("match lines leave off the folder their files share, which is said once instead; context lines and separators too", () => {
    const content = "/p/src/a.ts:12:x = 1\n/p/src/a.ts-13-y\n--\n/p/src/lib/b.ts:4:x";
    expect(out(call("Grep", { pattern: "q", output_mode: "content" }, { mode: "content", content }))).toMatchObject({ base: "/p/src", lines: [[{ text: "a.ts:12:x = 1" }], [{ text: "a.ts-13-y" }], [{ text: "--" }], [{ text: "lib/b.ts:4:x" }]] });
    expect(out(call("Grep", { pattern: "q", output_mode: "content" }, { mode: "content", content: "/p/a.ts:1:x\n/p/a.ts:9:y" }))).toMatchObject({ base: "/p", lines: [[{ text: "a.ts:1:x" }], [{ text: "a.ts:9:y" }]] });
    expect(out(call("Grep", { pattern: "q", output_mode: "count" }, { mode: "count", content: "/p/a.ts:3\n/p/b.ts:1" }))).toMatchObject({ base: "/p", lines: [[{ text: "a.ts:3" }], [{ text: "b.ts:1" }]] });
    expect(out(call("Grep", { pattern: "q", output_mode: "content" }, { mode: "content", content: "12:x" }))).toMatchObject({ base: undefined });
  });

  test("files with matches: the files, relative to the folder they share", () => {
    expect(out(call("Grep", { pattern: "x" }, { mode: "files_with_matches", filenames: ["/p/src/a.ts", "/p/src/lib/b.ts"], numFiles: 2 }))).toEqual({ type: "files", base: "/p/src", files: ["a.ts", "lib/b.ts"], total: 2, more: 0, truncated: false });
  });

  test("Glob: files left out by the excerpt (…[+N items]) are counted, and a list the tool cut says so", () => {
    const glob = out(call("Glob", { pattern: "**/*.ts" }, { filenames: ["/p/a.ts", "/p/b.ts", "…[+98 items]"], numFiles: 100, truncated: true }));
    expect(glob).toEqual({ type: "files", base: "/p", files: ["a.ts", "b.ts"], total: 100, more: 98, truncated: true });
    expect(out(call("Glob", { pattern: "*.x" }, { filenames: [], numFiles: 0 }))).toEqual({ type: "files", base: undefined, files: [], total: 0, more: 0, truncated: false });
  });

  test("a pattern that could hang the page (a repeated group) marks nothing, and neither does a very long line", () => {
    for (const p of ["(a+)+$", "(a|ab)*c", "((x))+", "(\\w+\\s?){2,}"]) expect(matcher(p, false)).toBeUndefined();
    expect(matcher("\\)+", false)).toBeInstanceOf(RegExp);
    expect(matcher("(foo|bar)", false)).toBeInstanceOf(RegExp);
    const started = performance.now();
    expect(matchedLines(`${"a".repeat(30)}!`, matcher("(a+)+$", false))).toEqual([[{ text: `${"a".repeat(30)}!`, hit: false }]]);
    expect(performance.now() - started).toBeLessThan(100);
    expect(matchedLines("a".repeat(1001), matcher("a", false))).toEqual([[{ text: "a".repeat(1001), hit: false }]]);
  });

  test("a pattern JavaScript can't read, or one that matches nothing at all, marks nothing", () => {
    expect(matcher("(?<!x", false)).toBeUndefined();
    expect(matcher("a*", false)).toBeUndefined();
    expect(matchedLines("aaa", matcher("[", false))).toEqual([[{ text: "aaa", hit: false }]]);
    expect(matchedLines("a-a", matcher("a", false))).toEqual([
      [
        { text: "a", hit: true },
        { text: "-", hit: false },
        { text: "a", hit: true },
      ],
    ]);
  });
});

describe("WebFetch and WebSearch: the page or query, then the answer or the links", () => {
  test("WebFetch: the URL as a link, what was asked, the status and size, and the answer", () => {
    const view = toolView(call("WebFetch", { url: "https://a.dev/x", prompt: "Quote the limits" }, { bytes: 15618, code: 200, codeText: "OK", result: "**Limits**", durationMs: 9, url: "https://a.dev/x" }));
    expect(view.input).toEqual({ type: "fetch", url: "https://a.dev/x", link: true, prompt: "Quote the limits" });
    expect(view.output).toEqual({ type: "page", status: "200 OK", size: "15.3 KB", answer: "**Limits**" });
  });

  test("only http(s) addresses become links; a shortened one doesn't either", () => {
    expect(toolView(call("WebFetch", { url: "javascript:alert(1)" })).input).toMatchObject({ link: false });
    expect(toolView(call("WebFetch", { url: "https://a.dev/long…[+30 chars]" })).input).toMatchObject({ link: false });
  });

  test("WebSearch: each result once, as a title and its site; text items are notes; marks and other schemes are left out", () => {
    const results = [{ tool_use_id: "s1", content: [{ title: "Spec", url: "https://openid.net/ssf" }, { title: "Dup", url: "https://openid.net/ssf" }, { title: "Bad", url: "javascript:x" }, "…[+3 items]"] }, "The search found **two** specs.", "…[+1 items]"];
    const view = toolView(call("WebSearch", { query: "ssf caep", allowed_domains: ["openid.net"] }, { query: "ssf caep", results, durationSeconds: 2 }));
    expect(view.input).toEqual({ type: "query", query: "ssf caep", options: ['allowed_domains=["openid.net"]'] });
    expect(view.output).toEqual({ type: "links", links: [{ title: "Spec", url: "https://openid.net/ssf", host: "openid.net" }], notes: ["The search found **two** specs."] });
  });

  test("WebSearch output stored cut (before excerpts were kept whole) stays as stored", () => {
    expect(out(call("WebSearch", { query: "q" }, '{\n  "query": "q",\n  "results": [\n… (cut at 4000 characters)'))).toMatchObject({ type: "text" });
  });
});

describe("Agent: the task and prompt, then the report", () => {
  test("its description, type and prompt; started in the background, it says so", () => {
    const view = toolView(call("Agent", { description: "Review spec", subagent_type: "Explore", prompt: "Read **only**." }, { isAsync: true, status: "async_launched", agentId: "a1", prompt: "Read **only**." }));
    expect(view.input).toEqual({ type: "agent", description: "Review spec", agentType: "Explore", prompt: "Read **only**." });
    expect(view.output).toEqual({ type: "note", text: "Started in the background: its report reaches Claude when it finishes." });
  });

  test("finished: its text blocks are the report, with tool uses and tokens beside it", () => {
    const done = { status: "completed", content: [{ type: "text", text: "## Findings" }, { type: "text", text: "None." }], totalToolUseCount: 1, totalTokens: 65055, totalDurationMs: 9000 };
    expect(out(call("Task", { prompt: "go" }, done))).toEqual({ type: "report", text: "## Findings\n\nNone.", stats: "1 tool use · 65k tokens" });
    expect(out(call("Agent", { prompt: "go" }, "Plain report"))).toEqual({ type: "report", text: "Plain report", stats: undefined });
  });
});

describe("AskUserQuestion: each question with the answer picked", () => {
  const questions = [
    { question: "Which route?", header: "Route", options: [{ label: "Direct", description: "Edit myself" }, { label: "Stop" }], multiSelect: false },
    { question: "Which checks?", header: "Checks", options: [{ label: "Unit" }, { label: "Browser" }, { label: "Lint" }], multiSelect: true },
  ];

  test("from the result's answers: single picks, several picks, and a typed-in answer", () => {
    const view = toolView(call("AskUserQuestion", { questions }, { questions, answers: { "Which route?": "Go slow", "Which checks?": "Unit, Browser" } }));
    expect(view.input).toEqual({
      type: "questions",
      questions: [
        { header: "Route", question: "Which route?", options: [{ label: "Direct", description: "Edit myself", chosen: false }, { label: "Stop", description: undefined, chosen: false }], answer: "Go slow" },
        {
          header: "Checks",
          question: "Which checks?",
          options: [
            { label: "Unit", description: undefined, chosen: true },
            { label: "Browser", description: undefined, chosen: true },
            { label: "Lint", description: undefined, chosen: false },
          ],
          answer: undefined,
        },
      ],
    });
    expect(view.output).toEqual({ type: "none" });
  });

  test("answered from the dashboard, the answers come with the input; still waiting, nothing is picked and there's no output", () => {
    const fromInput = toolView(call("AskUserQuestion", { questions, answers: { "Which route?": "Direct" } }, { questions }));
    expect(fromInput.input).toMatchObject({ questions: [{ options: [{ label: "Direct", chosen: true }, { label: "Stop", chosen: false }] }, {}] });
    const waiting = toolView(call("AskUserQuestion", { questions }, undefined, { status: "running" }));
    expect(waiting.input).toMatchObject({ questions: [{ answer: undefined }, { answer: undefined }] });
    expect(waiting.output).toBeUndefined();
  });

  test("no questions it can read: its fields instead", () => {
    expect(toolView(call("AskUserQuestion", { questions: "?" })).input).toEqual({ type: "fields", fields: [{ key: "questions", value: "?", block: false }] });
  });
});

describe("MCP tools and the rest: fields, not JSON", () => {
  test("input fields: short values inline, long or multi-line text and nested values in a box", () => {
    const long = "x".repeat(81);
    const nested = { a: { b: Array.from({ length: 40 }, (_, i) => i + 1) } };
    expect(fieldsOf({ cloudId: "abc", limit: 5, flag: true, none: null, tags: ["a", "b"], body: "line 1\nline 2", long, nested, small: { a: 1 }, skip: undefined })).toEqual([
      { key: "cloudId", value: "abc", block: false },
      { key: "limit", value: "5", block: false },
      { key: "flag", value: "true", block: false },
      { key: "none", value: "null", block: false },
      { key: "tags", value: "a, b", block: false },
      { key: "body", value: "line 1\nline 2", block: true },
      { key: "long", value: long, block: true },
      { key: "nested", value: JSON.stringify(nested, null, 2), block: true },
      { key: "small", value: '{"a":1}', block: false },
    ]);
  });

  test("an MCP call's JSON output shows as fields; its text output as text; other JSON indented", () => {
    const mcp = (output: unknown) => out(call("mcp__atlassian__getConfluenceContent", { id: "1" }, output));
    expect(toolView(call("mcp__atlassian__getConfluenceContent", { id: "1" })).input).toEqual({ type: "fields", fields: [{ key: "id", value: "1", block: false }] });
    expect(mcp({ title: "High Level Architecture" })).toEqual({ type: "fields", fields: [{ key: "title", value: "High Level Architecture", block: false }] });
    expect(mcp("Page saved.")).toEqual({ type: "text", text: "Page saved." });
    expect(mcp("[1,2]")).toEqual({ type: "text", text: "[\n  1,\n  2\n]" });
  });

  test("an MCP result the hook cut mid-string still reads indented, with the cut's note on its own line; log lines that only look like JSON stay as they are", () => {
    const cut = '{"data":{"id":"83","tags":[],"meta":{},"title":"Guest {Sessions}, \\"v2\\"…[+5000 chars]';
    expect(out(call("mcp__atlassian__getConfluenceContent", { id: "83" }, cut))).toEqual({ type: "text", text: '{\n  "data": {\n    "id": "83",\n    "tags": [],\n    "meta": {},\n    "title": "Guest {Sessions}, \\"v2\\"\n…[+5000 chars]' });
    expect(out(call("mcp__x__y", {}, "[INFO] started, port 3000"))).toEqual({ type: "text", text: "[INFO] started, port 3000" });
    expect(out(call("mcp__x__y", {}, '[{"a": 1}, {"b"'))).toEqual({ type: "text", text: '[\n  {\n    "a": 1\n  },\n  {\n    "b"' });
  });

  test("old excerpts cut by the server (indented, then the note) are indented the same way, the note kept whole", () => {
    expect(out(call("WebSearch", { query: "q" }, '{\n  "query": "q",\n  "results": [\n    {\n      "url": "https://a.dev"\n… (cut at 4000 characters)'))).toEqual({
      type: "text",
      text: '{\n  "query": "q",\n  "results": [\n    {\n      "url": "https://a.dev"\n… (cut at 4000 characters)',
    });
  });

  test("a skill that loaded has nothing more to show; one that didn't keeps its output; an empty object says nothing", () => {
    const skill = toolView(call("Skill", { skill: "ccg:verify-change", args: "src" }, { success: true, commandName: "ccg:verify-change" }));
    expect(skill.input).toEqual({ type: "fields", fields: [{ key: "skill", value: "ccg:verify-change", block: false }, { key: "args", value: "src", block: false }] });
    expect(skill.output).toEqual({ type: "none" });
    expect(out(call("Skill", { skill: "x" }, { success: false, error: "not found" }))).toMatchObject({ type: "fields" });
    expect(toolView(call("ExitPlanMode", {}, {}))).toEqual({ input: { type: "fields", fields: [] }, output: { type: "none" } });
  });

  test("notes and file edits with a diff have no tool view: they show their own way", () => {
    expect(toolView(call("Bash", { command: "x" }, "y", { status: "note" }))).toEqual({});
    expect(toolView(call("Edit", { file_path: "/a" }, "@@ -1 +1 @@", { diff: { hunks: [] } }))).toEqual({});
  });
});

describe("helpers", () => {
  test("commonDir: the deepest shared folder; none for one path or only / shared", () => {
    expect(commonDir(["/a/b/c.ts", "/a/b/d/e.ts"])).toBe("/a/b");
    expect(commonDir(["src/a.ts", "src/b.ts"])).toBe("src");
    expect(commonDir(["/a/x.ts", "/b/y.ts"])).toBeUndefined();
    expect(commonDir(["/a/x.ts"])).toBeUndefined();
    expect(commonDir([])).toBeUndefined();
  });

  test("formatBytes: B, KB, MB", () => {
    expect([formatBytes(512), formatBytes(4200), formatBytes(1024), formatBytes(1572864)]).toEqual(["512 B", "4.1 KB", "1 KB", "1.5 MB"]);
  });
});

test("unsafe grep patterns never block highlighting long lines", () => {
  for (const pattern of ["a|x*x*x*y", "[a-z]*[a-z]*[a-z]*!", "\\w+\\s*\\w+\\s*!"]) {
    const line = "a".repeat(1000);
    const start = performance.now();
    expect(matchedLines(line, matcher(pattern, false))).toEqual([[{ text: line, hit: false }]]);
    expect(performance.now() - start).toBeLessThan(50);
  }
  expect(matcher("a+a+!", false)).toBeUndefined();
  expect(matcher("a|b+", false)).toBeUndefined();
});


test("complex quantified patterns do not highlight or block on long lines", () => {
  for (const [pattern, line] of [["a?".repeat(30) + "a".repeat(30), "a".repeat(30)], ["a{1,50}".repeat(4) + "b", "a".repeat(400)]]) {
    const start = performance.now();
    expect(matchedLines(line!, matcher(pattern!, false))).toEqual([[{ text: line, hit: false }]]);
    expect(performance.now() - start).toBeLessThan(50);
  }
});

test("wide bounded quantifiers do not highlight or block on 500-character lines", () => {
  for (const pattern of ["x{1,500}x{1,500}y", "[a-z]{1,500}\\w{1,500}!"]) {
    const line = "x".repeat(500);
    const start = performance.now();
    expect(matchedLines(line, matcher(pattern, false))).toEqual([[{ text: line, hit: false }]]);
    expect(performance.now() - start).toBeLessThan(50);
  }
  expect(matcher("x{1,49}x{1,49}y", false)).toBeInstanceOf(RegExp);
  expect(matcher("x{1,50}x{1,50}y", false)).toBeUndefined();
});
