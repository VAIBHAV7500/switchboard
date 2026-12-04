/**
 * A file edit (Edit, MultiEdit, Write) shown as a diff in the Activity tab: from the patch the server keeps as the
 * call's output, or, for a call without one (still running, failed, or recorded before patches were kept), from the
 * edit's old and new strings.
 */

export interface DiffLine {
  type: "add" | "del" | "ctx";
  text: string;
  /** The line's number in the file after the edit. Removed lines have none, and neither does a diff made from the input. */
  line?: number;
}

export interface Diff {
  hunks: DiffLine[][];
  /** Text after the last hunk, such as the note that the stored output was cut. */
  note?: string;
}

/** The tools whose result carries a patch (`structuredPatch`). */
export const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write"]);

const HUNK_HEAD = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** A unified diff (`@@ -139,9 +139,9 @@` then lines marked " ", "-" or "+"), or undefined when the text isn't one. */
export function parsePatch(text: string | undefined): Diff | undefined {
  if (!text || !HUNK_HEAD.test(text)) return undefined;
  const hunks: DiffLine[][] = [];
  const rows = text.split("\n");
  let line = 0;
  for (const [i, row] of rows.entries()) {
    const head = row.match(HUNK_HEAD);
    const hunk = hunks.at(-1)!;
    if (head) {
      line = Number(head[1]);
      hunks.push([]);
    } else if (row[0] === "+") hunk.push({ type: "add", text: row.slice(1), line: line++ });
    else if (row[0] === "-") hunk.push({ type: "del", text: row.slice(1) });
    else if (row[0] === " ") hunk.push({ type: "ctx", text: row.slice(1), line: line++ });
    // "\ No newline at end of file" and blank rows say nothing about the change; anything else ends the diff.
    else if (row !== "" && row[0] !== "\\") return { hunks, note: rows.slice(i).join("\n") };
  }
  return { hunks };
}

/** Past this many line pairs, a diff of the input is all old lines removed, then all new lines added. */
const MAX_CELLS = 40_000;

const add = (text: string): DiffLine => ({ type: "add", text });
const del = (text: string): DiffLine => ({ type: "del", text });
const splitLines = (s: string) => (s === "" ? [] : s.split("\n"));

/** Old lines against new: unchanged lines (a longest common subsequence) as context, removals before additions. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length * b.length > MAX_CELLS) return [...a.map(del), ...b.map(add)];
  // common[i][j]: how many lines a[i..] and b[j..] have in common, in order.
  const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ type: "ctx", text: a[i]! });
      i++;
      j++;
    } else if (common[i + 1]![j]! >= common[i]![j + 1]!) out.push(del(a[i++]!));
    else out.push(add(b[j++]!));
  }
  return [...out, ...a.slice(i).map(del), ...b.slice(j).map(add)];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const pair = (e: Obj) => (typeof e.old_string === "string" && typeof e.new_string === "string" ? lineDiff(e.old_string, e.new_string) : []);

/** Edit's old_string → new_string as one hunk; MultiEdit's edits one hunk each. Undefined for any other tool or input. */
export function editDiff(tool: string, input: unknown): Diff | undefined {
  if (!isObj(input)) return undefined;
  const edits = tool === "Edit" ? [input] : tool === "MultiEdit" && Array.isArray(input.edits) ? input.edits.filter(isObj) : [];
  const hunks = edits.map(pair).filter((h) => h.length > 0);
  return hunks.length ? { hunks } : undefined;
}
