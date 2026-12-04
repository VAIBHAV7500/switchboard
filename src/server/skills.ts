/**
 * What the dashboard's / menu offers a session, as close to Claude Code's own menu as can be known from outside it:
 * - the skill listing Claude Code writes into the session's transcript: its skills, plugin skills and commands, and
 *   the ones bundled with Claude (before the session's first prompt, from the same project's newest other transcript);
 * - skills only a person runs (disable-model-invocation), which that listing leaves out, from the user's and the
 *   project's skills folders (a plugin's such skills aren't looked up);
 * - Claude Code's built-in commands that work from a typed message, rather than opening a picker in the terminal.
 */
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface SkillItem {
  name: string;
  description?: string;
}

/** Claude writes the listing with the session's first prompt, near the top of the transcript. */
export const LISTING_READ_MAX = 2 * 1024 * 1024;
const SIBLINGS_TRIED = 5;
const DESCRIPTION_MAX = 240;
/** Frontmatter sits at the top of a SKILL.md. */
const FRONTMATTER_READ_MAX = 16 * 1024;
/** A skill folder's name goes into the message box, so nothing that could carry a line break or spaces. */
const SKILL_NAME_RE = /^[A-Za-z0-9][\w.:-]*$/;
/** "- name", "- name: description" or "- name (display name): description"; a description's later lines don't start with "- ". */
const LISTING_LINE_RE = /^- (\S+?)(?: \([^)]*\))?(?:: (.*))?$/;

/** Their descriptions are Claude Code's own (2.1.326). */
export const BUILT_IN_COMMANDS: SkillItem[] = [
  { name: "clear", description: "Start a new session with empty context; previous session stays on disk (resumable with /resume)" },
  { name: "compact", description: "Free up context by summarizing the conversation so far" },
  { name: "context", description: "Show what fills the context" },
  { name: "model", description: "Set the AI model for Claude Code, e.g. /model sonnet" },
  { name: "effort", description: "Set the model's effort level, e.g. /effort high" },
  { name: "add-dir", description: "Add a working directory" },
  { name: "rename", description: "Rename the current conversation" },
  { name: "fast", description: "Toggle fast mode" },
];

const clip = (text: string) => (text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…` : text);
const item = (name: string, description?: string): SkillItem => (description ? { name, description: clip(description) } : { name });

/** The skills in one listing. `names` (the attachment's own list) keeps a description's stray "- " lines out. */
export function parseListing(content: string, names?: unknown): SkillItem[] {
  const known = Array.isArray(names) ? new Set(names.filter((n): n is string => typeof n === "string")) : undefined;
  const found = new Map<string, string | undefined>();
  for (const line of content.split("\n")) {
    const m = line.match(LISTING_LINE_RE);
    if (!m?.[1] || (known && !known.has(m[1])) || found.has(m[1])) continue;
    found.set(m[1], m[2]?.trim() || undefined);
  }
  for (const name of known ?? []) if (!found.has(name)) found.set(name, undefined);
  return [...found].map(([name, description]) => item(name, description));
}

/** Every name once; the first list's entry wins (Claude's listing over the rest). */
export function mergeSkills(...lists: SkillItem[][]): SkillItem[] {
  const seen = new Map<string, SkillItem>();
  for (const list of lists) for (const s of list) if (!seen.has(s.name)) seen.set(s.name, s);
  return [...seen.values()];
}

/**
 * The first `max` bytes of a regular file. Never a device or FIFO, which can block or never end: a cloned repo can
 * commit `.claude/skills/x/SKILL.md` as a symlink to /dev/zero.
 */
function readHead(path: string, max: number): string {
  if (!statSync(path).isFile()) return "";
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.min(max, fstatSync(fd).size));
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function listingOf(line: string): { content: string; names?: unknown } | undefined {
  try {
    const a = (JSON.parse(line) as { attachment?: { type?: unknown; content?: unknown; names?: unknown } }).attachment;
    return a?.type === "skill_listing" && typeof a.content === "string" ? { content: a.content, names: a.names } : undefined;
  } catch {
    return undefined;
  }
}

/** The skills of a transcript's skill_listing attachments (the first, and any added later in the part read); undefined without one. */
export function transcriptSkills(path: string, max = LISTING_READ_MAX): SkillItem[] | undefined {
  let text: string;
  try {
    text = readHead(path, max);
  } catch {
    return undefined;
  }
  let skills: SkillItem[] | undefined;
  for (const line of text.split("\n")) {
    const listing = line.includes('"skill_listing"') ? listingOf(line) : undefined;
    if (listing) skills = mergeSkills(skills ?? [], parseListing(listing.content, listing.names));
  }
  return skills;
}

const mtime = (path: string) => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

/** Until its first prompt a session's transcript has no listing; the same project's other transcripts list the same skills. */
function siblingSkills(path: string): SkillItem[] | undefined {
  const dir = dirname(path);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && join(dir, f) !== path);
  } catch {
    return undefined;
  }
  const newest = files.map((f) => ({ path: join(dir, f), at: mtime(join(dir, f)) })).sort((a, b) => b.at - a.at);
  for (const f of newest.slice(0, SIBLINGS_TRIED)) {
    const skills = transcriptSkills(f.path);
    if (skills) return skills;
  }
  return undefined;
}

/** A SKILL.md's frontmatter as `key: value` strings, quotes removed; undefined without one. */
export function frontmatter(path: string): Record<string, string> | undefined {
  let text: string;
  try {
    text = readHead(path, FRONTMATTER_READ_MAX);
  } catch {
    return undefined;
  }
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  if (block === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv?.[1]) out[kv[1]] = (kv[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** `<dir>/<name>/SKILL.md` skills marked disable-model-invocation (and not hidden from people with user-invocable: false). */
export function userOnlySkills(dirs: string[]): SkillItem[] {
  const out: SkillItem[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names.filter((n) => SKILL_NAME_RE.test(n)).slice(0, 200)) {
      const front = frontmatter(join(dir, name, "SKILL.md"));
      if (front?.["disable-model-invocation"] !== "true" || front["user-invocable"] === "false") continue;
      // A YAML block (description: >) isn't read; the name alone still shows.
      out.push(item(name, /^[>|]/.test(front.description ?? "") ? undefined : front.description));
    }
  }
  return out;
}

/** Claude's settings folder: the transcript is <config>/projects/<project>/<id>.jsonl (CLAUDE_CONFIG_DIR moves it); else ~/.claude. */
export function claudeDirOf(transcriptPath: string | undefined, home = homedir()): string {
  const projects = transcriptPath ? dirname(dirname(transcriptPath)) : "";
  return basename(projects) === "projects" ? dirname(projects) : join(home, ".claude");
}

export function sessionSkills(transcriptPath: string | undefined, cwd: string | undefined, home = homedir()): SkillItem[] {
  const listed = transcriptPath ? (transcriptSkills(transcriptPath) ?? siblingSkills(transcriptPath)) : undefined;
  const dirs = [join(claudeDirOf(transcriptPath, home), "skills"), ...(cwd ? [join(cwd, ".claude", "skills")] : [])];
  return mergeSkills(listed ?? [], userOnlySkills(dirs), BUILT_IN_COMMANDS);
}
