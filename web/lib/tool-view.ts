/**
 * A tool call's input and output shaped for reading in the Activity tab, by tool: a command and what it printed, a
 * file's numbered lines, matches and file lists, a fetched page's answer, search results as links, a subagent's prompt
 * and report, questions with the answer picked. MCP tools and the rest show their fields rather than JSON. File edits
 * aren't here: they show as a diff. Whatever a view can't read falls back to the text as it was stored.
 */
import type { Step } from "./turns";
import { formatBytes, formatTokens } from "./view";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** A field as a key and its value; a `block` value (several lines, long, or nested) gets a box of its own. */
export interface Field {
  key: string;
  value: string;
  block: boolean;
}
export interface Link {
  title: string;
  url: string;
  host: string;
}
export interface Option {
  label: string;
  description?: string;
  chosen: boolean;
}
export interface Question {
  header?: string;
  question: string;
  options: Option[];
  /** An answer that isn't one of the options (typed in as "Other"). */
  answer?: string;
}
/** A run of a matched line: `hit` when the search pattern matched it. */
export interface Part {
  text: string;
  hit: boolean;
}

export type InputView =
  | { type: "command"; command: string; description?: string }
  | { type: "file"; path: string }
  | { type: "pattern"; pattern: string; where?: string; options: string[] }
  | { type: "fetch"; url: string; link: boolean; prompt?: string }
  | { type: "query"; query: string; options: string[] }
  | { type: "agent"; description?: string; agentType?: string; prompt?: string }
  | { type: "questions"; questions: Question[] }
  | { type: "fields"; fields: Field[] };

export type OutputView =
  | { type: "text"; text: string }
  /** A file read: `count` lines from `from`, of `total`; `moreChars` when the rest wasn't kept. */
  | { type: "lines"; from: number; lines: string[]; count: number; total?: number; moreChars?: number }
  | { type: "media"; label: string }
  /** Paths relative to `base` when they share one; `more` not listed; `truncated` when the tool itself stopped early. */
  | { type: "files"; base?: string; files: string[]; total: number; more: number; truncated: boolean }
  /** Match lines with `base`, the folder their paths share, left off the front. */
  | { type: "matches"; base?: string; lines: Part[][] }
  | { type: "page"; status?: string; size?: string; answer?: string }
  | { type: "links"; links: Link[]; notes: string[] }
  | { type: "report"; text: string; stats?: string }
  | { type: "fields"; fields: Field[] }
  | { type: "note"; text: string }
  /** The output says nothing the row doesn't (a skill that loaded, questions whose answers show with them). */
  | { type: "none" };

export interface ToolView {
  input?: InputView;
  output?: OutputView;
}

/** The hook's mark on a shortened string, and the server's on a shortened list (src/server/ingest.ts fittedJson). */
const CHARS_MARK = /…\[\+(\d+) chars\]$/;
const ITEMS_MARK = /^…\[\+(\d+) items\]$/;

/** A list as it was kept: its items, and how many were left out. */
function listOf(v: unknown): { items: unknown[]; more: number } {
  if (!Array.isArray(v)) return { items: [], more: 0 };
  const mark = typeof v.at(-1) === "string" ? (v.at(-1) as string).match(ITEMS_MARK) : null;
  return mark ? { items: v.slice(0, -1), more: Number(mark[1]) } : { items: v, more: 0 };
}

/** The stored output as JSON, when it is a whole object or list; undefined for text or JSON that was cut. */
function parsed(text: string | undefined): unknown {
  const t = text?.trim();
  if (!t || !(t.startsWith("{") || t.startsWith("["))) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

const INLINE_MAX = 80;

function fieldValue(v: unknown): Omit<Field, "key"> {
  if (typeof v === "string") return { value: v, block: v.includes("\n") || v.length > INLINE_MAX };
  if (v === null || typeof v !== "object") return { value: String(v), block: false };
  if (Array.isArray(v) && v.length && v.every((x) => x === null || typeof x !== "object")) {
    const joined = v.map(String).join(", ");
    return joined.length <= INLINE_MAX ? { value: joined, block: false } : { value: v.map(String).join("\n"), block: true };
  }
  const compact = JSON.stringify(v);
  return compact.length <= INLINE_MAX ? { value: compact, block: false } : { value: JSON.stringify(v, null, 2), block: true };
}

export const fieldsOf = (o: Obj): Field[] => Object.entries(o).flatMap(([key, v]) => (v === undefined ? [] : [{ key, ...fieldValue(v) }]));

/** Text that starts the way JSON does (`{"`, `[{`, `["`, `[1`…), unlike a log line such as "[INFO] started, port 3000". */
const JSON_START = /^\s*(\{\s*["}]|\[\s*[[{"\d\-\]])/;
/** The note a cut ends with: the hook's on a string, the server's on the excerpt. */
const CUT_NOTE = /(…\[\+\d+ chars\]|\n… \(cut at \d+ characters\))$/;
const CLOSER: Record<string, string> = { "{": "}", "[": "]" };

/**
 * JSON that was cut short, so doesn't parse (an MCP result is JSON in a text block, and the hook shortens long
 * strings), indented anyway by its brackets and commas outside strings. The cut's note goes on a line of its own.
 */
export function looseIndent(text: string): string {
  const note = text.match(CUT_NOTE);
  const body = note ? text.slice(0, note.index) : text;
  let out = "";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  const newline = () => `\n${"  ".repeat(depth)}`;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') {
      quoted = true;
      out += c;
    } else if (CLOSER[c]) {
      let next = i + 1;
      while (next < body.length && /\s/.test(body[next]!)) next++;
      if (body[next] === CLOSER[c]) {
        out += c + CLOSER[c];
        i = next;
      } else {
        depth++;
        out += c + newline();
      }
    } else if (c === "}" || c === "]") {
      depth = Math.max(0, depth - 1);
      out += newline() + c;
    } else if (c === ",") out += c + newline();
    else if (c === ":") out += ": ";
    else if (!/\s/.test(c)) out += c;
  }
  return note ? `${out}\n${note[1]!.trim()}` : out;
}

/** Output nothing knows the shape of: an object's fields, other JSON indented (even cut short), text as it is. */
function genericOutput(text: string): OutputView {
  const v = parsed(text);
  if (isObj(v)) return Object.keys(v).length ? { type: "fields", fields: fieldsOf(v) } : { type: "none" };
  if (v !== undefined) return { type: "text", text: JSON.stringify(v, null, 2) };
  return { type: "text", text: JSON_START.test(text) ? looseIndent(text) : text };
}

/** The rest of a call's arguments as "key=value" (a flag that is on, as its key alone): "output_mode=content", "-i". */
function optionsOf(args: Obj, shown: string[]): string[] {
  return Object.entries(args)
    .filter(([k, v]) => !shown.includes(k) && v !== undefined && v !== null && v !== false)
    .map(([k, v]) => (v === true ? k : `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`));
}

/** Only web addresses become links: a URL from a page or a prompt could be `javascript:`, and a shortened one is broken. */
const isWebUrl = (url: string) => /^https?:\/\//i.test(url) && !CHARS_MARK.test(url);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The deepest folder holding every path ("/a/b" for "/a/b/c.ts" and "/a/b/d/e.ts"); undefined for one path, or only "/" shared. */
export function commonDir(paths: string[]): string | undefined {
  if (paths.length < 2) return undefined;
  const dirs = paths.map((p) => p.split("/").slice(0, -1));
  const first = dirs[0]!;
  let n = 0;
  while (n < first.length && dirs.every((d) => d[n] === first[n])) n++;
  return first.slice(0, n).join("/") || undefined;
}

/**
 * A repeated group, like `(a+)+` or `(a|ab)*`. ripgrep runs any pattern in linear time; JavaScript's regex engine
 * backtracks and can take exponential time on these, and the pattern is Claude's input, so they aren't highlighted.
 */
const REPEATED_GROUP = /(^|[^\\])\)[+*{]/;
/** Lines past this length aren't highlighted either, so even a slow pattern stays quick. */
const HIGHLIGHT_LINE_MAX = 500;

/** The search pattern as a regex for highlighting, when JavaScript can read it quickly and it can't match nothing. */
export function matcher(pattern: string, ignoreCase: boolean): RegExp | undefined {
  if (REPEATED_GROUP.test(pattern)) return undefined;
  // Ignore escaped metacharacters and character classes when counting quantifiers.
  const syntax = pattern.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, "");
  if ((syntax.match(/[*+?]|\{\d+(?:,\d*)?\}/g)?.length ?? 0) >= 3) return undefined;
  // Wide bounded repeats can backtrack as much as unbounded repeats on a highlighted line.
  const unbounded = [...syntax.matchAll(/[*+]|\{\d+,\}|\{\d+,(\d+)\}/g)].filter((m) => m[1] === undefined || Number(m[1]) >= 50).length;
  if (unbounded >= 2 || (syntax.includes("|") && /[*+?]|\{\d+(?:,\d*)?\}/.test(syntax))) return undefined;
  try {
    const re = new RegExp(pattern, ignoreCase ? "gi" : "g");
    return new RegExp(pattern, ignoreCase ? "i" : "").test("") ? undefined : re;
  } catch {
    return undefined;
  }
}

/** Each line cut into the runs the pattern matched and the runs it didn't. Line by line, so a slow pattern stays bounded. */
export function matchedLines(text: string, re: RegExp | undefined): Part[][] {
  return text.split("\n").map((line) => {
    if (!re || line.length > HIGHLIGHT_LINE_MAX) return [{ text: line, hit: false }];
    const parts: Part[] = [];
    let at = 0;
    for (const m of line.matchAll(re)) {
      if (!m[0]) continue;
      if (m.index > at) parts.push({ text: line.slice(at, m.index), hit: false });
      parts.push({ text: m[0], hit: true });
      at = m.index + m[0].length;
    }
    if (at < line.length || !parts.length) parts.push({ text: line.slice(at), hit: false });
    return parts;
  });
}

/** Matched lines as the tool printed them, for Copy: the highlight is only how they're shown. */
export const matchesText = (lines: Part[][]): string => lines.map((parts) => parts.map((p) => p.text).join("")).join("\n");

/** "Lines 150–239 of 400", "Line 7", "No lines". */
export function linesLabel(v: Extract<OutputView, { type: "lines" }>): string {
  if (v.count <= 0) return "No lines";
  const of = v.total !== undefined ? ` of ${v.total}` : "";
  return v.count === 1 ? `Line ${v.from}${of}` : `Lines ${v.from}–${v.from + v.count - 1}${of}`;
}

function bashView(args: Obj, step: Step): ToolView {
  const command = str(args.command) ?? step.input;
  const input: InputView | undefined = command ? { type: "command", command, description: str(args.description) } : undefined;
  if (step.output) return { input, output: { type: "text", text: step.output } };
  const background = args.run_in_background === true && step.status === "ok";
  return { input, output: background ? { type: "note", text: "It runs in the background, so its output isn’t recorded here." } : undefined };
}

function imageLabel(file: Obj): string {
  const kind = str(file.type)?.replace(/^image\//, "").toUpperCase();
  const dims = isObj(file.dimensions) ? file.dimensions : {};
  const [w, h, size] = [num(dims.originalWidth), num(dims.originalHeight), num(file.originalSize)];
  return [kind ? `${kind} image` : "Image", w && h ? `${w} × ${h}` : undefined, size !== undefined ? formatBytes(size) : undefined].filter(Boolean).join(" · ");
}

function readOutput(v: unknown): OutputView | undefined {
  if (!isObj(v) || !isObj(v.file)) return undefined;
  if (v.type === "image") return { type: "media", label: imageLabel(v.file) };
  const content = v.file.content;
  if (v.type !== "text" || typeof content !== "string") return undefined;
  const mark = content.match(CHARS_MARK);
  const kept = mark ? content.slice(0, mark.index) : content;
  const count = num(v.file.numLines);
  const lines = kept === "" ? [] : kept.split("\n");
  return { type: "lines", from: num(v.file.startLine) ?? 1, lines: mark || count === undefined ? lines : lines.slice(0, count), count: count ?? lines.length, total: num(v.file.totalLines), moreChars: mark ? Number(mark[1]) : undefined };
}

function readView(args: Obj, step: Step): ToolView {
  const path = str(args.file_path);
  return { input: path ? { type: "file", path } : undefined, output: readOutput(parsed(step.output)) };
}

function filesOutput(v: unknown): OutputView | undefined {
  if (!isObj(v) || !Array.isArray(v.filenames)) return undefined;
  const { items, more } = listOf(v.filenames);
  const files = items.filter((f): f is string => typeof f === "string");
  const total = Math.max(num(v.numFiles) ?? 0, files.length + more);
  const base = commonDir(files);
  return { type: "files", base, files: base ? files.map((f) => f.slice(base.length + 1)) : files, total, more: total - files.length, truncated: v.truncated === true };
}

const patternInput = (args: Obj): InputView | undefined => {
  const pattern = str(args.pattern);
  return pattern ? { type: "pattern", pattern, where: str(args.path), options: optionsOf(args, ["pattern", "path"]) } : undefined;
};

/** A match line's file, when the line starts with an absolute path: "/p/a.ts:12:text", or "/p/a.ts:3" in count mode. */
const MATCH_PATH = /^(\/.+?):\d+(?::|$)/;

/** Match lines without the folder their files share, which would repeat at the start of every line. */
function matchesOutput(content: string, re: RegExp | undefined): OutputView {
  if (!content) return { type: "matches", lines: [] };
  const rows = content.split("\n");
  const paths = rows.flatMap((r) => r.match(MATCH_PATH)?.[1] ?? []);
  // One file's lines still share its folder: compare the path with itself.
  const base = paths.length ? commonDir(paths.length === 1 ? [paths[0]!, paths[0]!] : paths) : undefined;
  const shown = base ? rows.map((r) => (r.startsWith(`${base}/`) ? r.slice(base.length + 1) : r)) : rows;
  return { type: "matches", base, lines: matchedLines(shown.join("\n"), re) };
}

function grepView(args: Obj, step: Step): ToolView {
  const v = parsed(step.output);
  if (!isObj(v) || typeof v.content !== "string" || v.mode === "files_with_matches") return { input: patternInput(args), output: filesOutput(v) };
  const re = v.mode === "count" || !str(args.pattern) ? undefined : matcher(args.pattern as string, args["-i"] === true);
  return { input: patternInput(args), output: matchesOutput(v.content, re) };
}

const globView = (args: Obj, step: Step): ToolView => ({ input: patternInput(args), output: filesOutput(parsed(step.output)) });

function fetchView(args: Obj, step: Step): ToolView {
  const url = str(args.url);
  const input: InputView | undefined = url ? { type: "fetch", url, link: isWebUrl(url), prompt: str(args.prompt) } : undefined;
  const v = parsed(step.output);
  if (!isObj(v) || (typeof v.result !== "string" && num(v.code) === undefined)) return { input };
  const code = num(v.code);
  const bytes = num(v.bytes);
  const status = code === undefined ? undefined : [code, str(v.codeText)].filter(Boolean).join(" ");
  return { input, output: { type: "page", status, size: bytes === undefined ? undefined : formatBytes(bytes), answer: str(v.result) } };
}

function searchView(args: Obj, step: Step): ToolView {
  const query = str(args.query);
  const input: InputView | undefined = query ? { type: "query", query, options: optionsOf(args, ["query"]) } : undefined;
  const v = parsed(step.output);
  if (!isObj(v) || !Array.isArray(v.results)) return { input };
  const links = new Map<string, Link>();
  const notes: string[] = [];
  for (const r of listOf(v.results).items) {
    if (typeof r === "string" && r.trim()) notes.push(r.trim());
    for (const c of isObj(r) ? listOf(r.content).items : []) {
      const url = isObj(c) ? str(c.url) : undefined;
      if (url && isWebUrl(url) && !links.has(url)) links.set(url, { url, title: str((c as Obj).title) ?? url, host: hostOf(url) });
    }
  }
  return { input, output: { type: "links", links: [...links.values()], notes } };
}

function agentOutput(text: string | undefined): OutputView | undefined {
  const v = parsed(text);
  if (!isObj(v)) return text && !text.trimStart().startsWith("{") ? { type: "report", text } : undefined;
  if (v.isAsync === true || v.status === "async_launched") return { type: "note", text: "Started in the background: its report reaches Claude when it finishes." };
  const report = listOf(v.content)
    .items.flatMap((b) => (isObj(b) && str(b.text) ? [b.text as string] : []))
    .join("\n\n");
  if (!report) return undefined;
  const [uses, tokens] = [num(v.totalToolUseCount), num(v.totalTokens)];
  const stats = [uses === undefined ? undefined : `${uses} tool ${uses === 1 ? "use" : "uses"}`, tokens === undefined ? undefined : `${formatTokens(tokens)} tokens`].filter(Boolean).join(" · ");
  return { type: "report", text: report, stats: stats || undefined };
}

function agentView(args: Obj, step: Step): ToolView {
  const [description, prompt] = [str(args.description), str(args.prompt)];
  return { input: description || prompt ? { type: "agent", description, agentType: str(args.subagent_type), prompt } : undefined, output: agentOutput(step.output) };
}

/** A multi-select answer lists its picks as "a, b". */
function question(q: Obj, answers: Obj): Question | undefined {
  const text = str(q.question);
  if (!text) return undefined;
  const answer = str(answers[text]);
  const picked = answer === undefined ? [] : q.multiSelect === true ? answer.split(", ") : [answer];
  const options = listOf(q.options).items.flatMap((o) => (isObj(o) && str(o.label) ? [{ label: o.label as string, description: str(o.description), chosen: picked.includes(o.label as string) }] : []));
  const other = picked.filter((p) => !options.some((o) => o.label === p)).join(", ");
  return { header: str(q.header), question: text, options, answer: other || undefined };
}

function questionsView(args: Obj, step: Step): ToolView {
  const out = parsed(step.output);
  const answers = { ...(isObj(args.answers) ? args.answers : {}), ...(isObj(out) && isObj(out.answers) ? out.answers : {}) };
  const questions = listOf(args.questions).items.flatMap((q) => (isObj(q) ? (question(q, answers) ?? []) : []));
  return questions.length ? { input: { type: "questions", questions }, output: isObj(out) ? { type: "none" } : undefined } : {};
}

/** A skill that loaded says only that; its row already does. */
const skillView = (_args: Obj, step: Step): ToolView => {
  const v = parsed(step.output);
  return { output: isObj(v) && v.success === true ? { type: "none" } : undefined };
};

const VIEWS: Record<string, (args: Obj, step: Step) => ToolView> = {
  Bash: bashView,
  Read: readView,
  Grep: grepView,
  Glob: globView,
  WebFetch: fetchView,
  WebSearch: searchView,
  Agent: agentView,
  Task: agentView,
  AskUserQuestion: questionsView,
  Skill: skillView,
};

/**
 * How to show a call: its tool's own view where there is one, else its input's fields and its output's (or the output
 * as text). With no input recorded, `input` is undefined and the caller shows the stored text instead.
 */
export function toolView(step: Step): ToolView {
  if (step.status === "note" || step.diff) return {};
  const args = isObj(step.args) ? step.args : undefined;
  const own = step.kind === "mcp" ? undefined : VIEWS[step.name];
  const view = own ? own(args ?? {}, step) : {};
  return {
    input: view.input ?? (args ? { type: "fields", fields: fieldsOf(args) } : undefined),
    output: view.output ?? (step.output ? genericOutput(step.output) : undefined),
  };
}
