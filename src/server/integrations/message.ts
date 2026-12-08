import { homedir } from "node:os";
import { clip, oneLine } from "../../core/text";
export { clip } from "../../core/text";
/**
 * What AFK mode sends, independent of the chat app: a permission request or Claude's questions as text plus rows
 * of buttons, and what each button press means. Slack and Telegram turn these into their own message formats.
 * Text is plain; optional marks identify headings and code for channels that support them.
 */
import { composeAnswer, QUESTION_TOOL, questionsOf, type Question } from "../../core/questions";
import { CHANNEL_LABELS, type Approval, type ApprovalOutcome, type SessionState } from "../../core/types";
import { storyTitle } from "../../core/story";
import { plainText, revealInvisible } from "../../core/presentation";
import { buildMessage, type Button, type MessageLine, type OutMessage } from "./channel";
export { TEXT_MAX } from "./channel";

/** Of a tool's input; the dashboard shows the rest. */
export const INPUT_MAX = 1200;
/** Slack's button text limit. */
export const LABEL_MAX = 75;

export type PressAction = { kind: "allow" } | { kind: "deny" } | { kind: "pick"; q: number; o: number } | { kind: "done"; q: number };

/** `sb:<approval id>:<action>`: well under Telegram's 64-byte limit for button data. */
const DATA_RE = /^sb:([0-9a-f]{16}):(?:(a)|(d)|o(\d{1,2})\.(\d{1,2})|n(\d{1,2}))$/;

export function encodeAction(id: string, action: PressAction): string {
  const code = action.kind === "allow" ? "a" : action.kind === "deny" ? "d" : action.kind === "pick" ? `o${action.q}.${action.o}` : `n${action.q}`;
  return `sb:${id}:${code}`;
}

export function decodeAction(data: string): { id: string; action: PressAction } | undefined {
  const m = data.match(DATA_RE);
  if (!m?.[1]) return undefined;
  const id = m[1];
  if (m[2]) return { id, action: { kind: "allow" } };
  if (m[3]) return { id, action: { kind: "deny" } };
  if (m[4] !== undefined && m[5] !== undefined) return { id, action: { kind: "pick", q: Number(m[4]), o: Number(m[5]) } };
  return { id, action: { kind: "done", q: Number(m[6]) } };
}

// ---------- Claude's questions, one at a time ----------

/** The question being asked, and the options picked so far (indexes, per question). */
export interface Progress {
  current: number;
  picked: number[][];
}

export const startProgress = (questions: readonly Question[]): Progress => ({ current: 0, picked: questions.map(() => []) });

/** The questions AFK mode can ask, or undefined when they must be answered in the terminal (unreadable, or two alike). */
export function askableQuestions(approval: Approval): Question[] | undefined {
  const questions = questionsOf(approval.input);
  if (!questions || new Set(questions.map((q) => q.question)).size !== questions.length) return undefined;
  return questions;
}

/** Each question's answer as Claude's own dialog gives it: the picks, in the options' order. */
export const answersOf = (questions: readonly Question[], picked: number[][]): string[] =>
  questions.map((q, i) => composeAnswer([...(picked[i] ?? [])].sort((a, b) => a - b).map((o) => q.options[o]?.label ?? "")));

export type StepResult = { ok: true; progress: Progress; answers?: string[] } | { ok: false; note: string };

/** A pick or Done on the current question. A single-choice pick moves on; the last question's yields the answers. */
export function step(questions: readonly Question[], progress: Progress, action: Extract<PressAction, { kind: "pick" | "done" }>): StepResult {
  if (action.q !== progress.current) return { ok: false, note: action.q < progress.current ? "That question is already answered." : "Answer the earlier question first." };
  const q = questions[action.q];
  if (!q) return { ok: false, note: "That question is gone." };
  const picked = progress.picked.map((p) => [...p]);
  const mine = picked[action.q] ?? [];
  if (action.kind === "pick") {
    if (!q.options[action.o]) return { ok: false, note: "That option is gone." };
    if (q.multiSelect) {
      picked[action.q] = mine.includes(action.o) ? mine.filter((o) => o !== action.o) : [...mine, action.o];
      return { ok: true, progress: { current: progress.current, picked } };
    }
    picked[action.q] = [action.o];
  } else if (!q.multiSelect || mine.length === 0) {
    return { ok: false, note: "Pick at least one option." };
  }
  const current = progress.current + 1;
  return current < questions.length ? { ok: true, progress: { current, picked } } : { ok: true, progress: { current, picked }, answers: answersOf(questions, picked) };
}

// ---------- rendering ----------

export interface RenderOptions {
  /** A time of day, in the reader's terms (the server's local time by default). */
  timeText?: (iso: string) => string;
  /** The home directory, shown as ~ (os.homedir() by default). */
  home?: string;
}

const localTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });


/** "repo-a: Fix the login bug", or just the folder when the session has no other name. */
export function sessionLine(session: SessionState | undefined): string {
  if (!session) return "a Claude session";
  const title = storyTitle(session);
  return title === session.project ? session.project : `${session.project}: ${title}`;
}

export interface PreviewLine { text: string; code?: boolean }

type Fields = Record<string, unknown>;
type EditEntry = Fields & { old_string: string; new_string: string };

const genericText = (value: unknown): string =>
  revealInvisible(typeof value === "string" ? value : JSON.stringify(value) ?? String(value));

function fieldLines(key: string, value: unknown): PreviewLine[] {
  const text = genericText(value);
  const name = revealInvisible(key);
  return text.includes("\n") ? [{ text: `${name}:` }, { text, code: true }] : [{ text: `${name}: ${text}` }];
}

function extraLines(fields: Fields, excluded: string[]): PreviewLine[] {
  return Object.entries(fields).flatMap(([key, value]) => excluded.includes(key) ? [] : fieldLines(key, value));
}

const strings = (fields: Fields, ...keys: string[]) =>
  keys.every((key) => !(key in fields) || typeof fields[key] === "string");

function isEditEntry(value: unknown): value is EditEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const edit = value as Fields;
  return typeof edit.old_string === "string" && typeof edit.new_string === "string"
    && (!("replace_all" in edit) || typeof edit.replace_all === "boolean");
}

function diffLines(edit: EditEntry, root = false): PreviewLine[] {
  const oldLines = edit.old_string.split("\n").map((s) => `- ${revealInvisible(s)}`);
  const newLines = edit.new_string.split("\n").map((s) => `+ ${revealInvisible(s)}`);
  const excluded = ["old_string", "new_string", "replace_all", ...(root ? ["file_path"] : [])];
  return [
    { text: [...oldLines, ...newLines].join("\n"), code: true },
    ...("replace_all" in edit ? [{ text: `replace_all: ${edit.replace_all}` }] : []),
    ...extraLines(edit, excluded),
  ];
}

function bashPreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "command", "description")) return undefined;
  return [
    ...("command" in fields ? [{ text: revealInvisible(fields.command as string), code: true }] : []),
    ...("description" in fields ? [{ text: revealInvisible(fields.description as string) }] : []),
    ...extraLines(fields, ["command", "description"]),
  ];
}

function writePreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "file_path", "content")) return undefined;
  return [
    ...("file_path" in fields ? [{ text: revealInvisible(fields.file_path as string) }] : []),
    ...("content" in fields ? [{ text: revealInvisible(fields.content as string), code: true }] : []),
    ...extraLines(fields, ["file_path", "content"]),
  ];
}

function editPreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "file_path", "old_string", "new_string")) return undefined;
  if ("replace_all" in fields && typeof fields.replace_all !== "boolean") return undefined;
  const path = "file_path" in fields ? [{ text: revealInvisible(fields.file_path as string) }] : [];
  return [...path, ...("old_string" in fields && "new_string" in fields
    ? diffLines(fields as EditEntry, true) : extraLines(fields, ["file_path"]))];
}

function multiEditLines(edits: unknown): PreviewLine[] {
  const keys = ["old_string", "new_string", "replace_all"];
  if (!Array.isArray(edits) || !edits.every((v) => isEditEntry(v) && Object.keys(v).every((key) => keys.includes(key)))) {
    return fieldLines("edits", edits);
  }
  return edits.flatMap((edit) => diffLines(edit as EditEntry));
}

function multiEditPreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "file_path")) return undefined;
  return [
    ...("file_path" in fields ? [{ text: revealInvisible(fields.file_path as string) }] : []),
    ...("edits" in fields ? multiEditLines(fields.edits) : []),
    ...extraLines(fields, ["file_path", "edits"]),
  ];
}

const PREVIEWS: Record<string, (fields: Fields) => PreviewLine[] | undefined> = {
  Bash: bashPreview, Write: writePreview, Edit: editPreview, MultiEdit: multiEditPreview,
};

/** Every field is shown; nothing Claude runs with is hidden. */
export function toolPreview(toolName: string, input: unknown): PreviewLine[] {
  if (input == null) return [];
  if (typeof input === "string") return [{ text: revealInvisible(input), code: true }];
  if (typeof input !== "object" || Array.isArray(input)) return [{ text: genericText(input) }];
  const fields = input as Fields;
  const preview = Object.hasOwn(PREVIEWS, toolName) ? PREVIEWS[toolName]?.(fields) : undefined;
  return preview ?? extraLines(fields, []);
}

const finish = (lines: MessageLine[], rows: Button[][] = [], note?: string): OutMessage => buildMessage([...lines, ...(note ? ["", `⚠️ ${note}`] : [])], rows);

export function contextLines(session: SessionState | undefined, home: string): string[] {
  if (!session) return [];
  const why = oneLine(plainText(session.narration), 300);
  const cwd = session.cwd === home ? "~" : session.cwd.startsWith(`${home}/`) ? `~${session.cwd.slice(home.length)}` : session.cwd;
  return [...(why ? [`Why: ${why}`] : []), ...(cwd ? [`In ${cwd}${session.gitBranch ? ` · ${session.gitBranch}` : ""}`] : session.gitBranch ? [`In ${session.gitBranch}`] : [])];
}

function questionLines(questions: readonly Question[], progress: Progress): string[] {
  const done = answersOf(questions, progress.picked).slice(0, progress.current);
  const answered = done.flatMap((answer, i) => [`✓ ${questions[i]?.question} → ${answer}`]);
  const q = questions[progress.current];
  if (!q) return answered;
  const options = q.options.map((o) => `• ${o.label}${o.description ? ` — ${o.description}` : ""}`);
  const count = questions.length > 1 ? `Question ${progress.current + 1} of ${questions.length}${q.header ? ` · ${q.header}` : ""}` : (q.header ?? "");
  return [...(answered.length ? [...answered, ""] : []), ...(count ? [count] : []), q.question, "", ...options, "", q.multiSelect ? "Pick any, then Done." : "Pick one."];
}

function questionRows(id: string, questions: readonly Question[], progress: Progress): Button[][] {
  const q = questions[progress.current];
  if (!q) return [];
  const picked = progress.picked[progress.current] ?? [];
  const options = q.options.map((o, i) => [{ label: clip(`${q.multiSelect && picked.includes(i) ? "✓ " : ""}${o.label}`, LABEL_MAX), data: encodeAction(id, { kind: "pick", q: progress.current, o: i }) }]);
  const decline: Button = { label: "Decline", data: encodeAction(id, { kind: "deny" }), style: "danger" };
  const last = q.multiSelect ? [{ label: "Done", data: encodeAction(id, { kind: "done", q: progress.current }), style: "primary" as const }, decline] : [decline];
  return [...options, last];
}

/** A request still waiting, with its buttons (none when it can only be answered in the terminal); `note` explains a failed press. */
export function renderRequest(approval: Approval, session: SessionState | undefined, progress?: Progress, note?: string, opts: RenderOptions = {}): OutMessage {
  const by = `Answer by ${(opts.timeText ?? localTime)(approval.waitUntil)}; after that, only the terminal can.`;
  const preview = toolPreview(approval.toolName, approval.input);
  const previewText = preview.map((line) => line.text).join("\n");
  const head = { text: `🔐 Needs approval · ${sessionLine(session)}`, bold: true };
  const context = contextLines(session, opts.home ?? homedir());
  if (approval.toolName !== QUESTION_TOOL && !approval.inputDropped && previewText.length > INPUT_MAX) {
    return finish([head, approval.summary, "", { text: `${previewText.slice(0, INPUT_MAX)}\n…`, code: true }, "", "Too long to show here: answer it in the dashboard or the terminal"], [], note);
  }
  if (approval.toolName === QUESTION_TOOL) {
    const head = { text: `❓ Claude is asking · ${sessionLine(session)}`, bold: true };
    const questions = askableQuestions(approval);
    if (!questions || approval.inputDropped) return finish([head, "", "This question can’t be shown here: answer it in the terminal."], [], note);
    const at = progress ?? startProgress(questions);
    return finish([head, "", ...questionLines(questions, at), "", by], questionRows(approval.id, questions, at), note);
  }
  if (approval.inputDropped) return finish([head, approval.summary, "", "Too large to show here: answer it in the terminal."], [], note);
  const rows = [[{ label: "Approve", data: encodeAction(approval.id, { kind: "allow" }), style: "primary" as const }, { label: "Deny", data: encodeAction(approval.id, { kind: "deny" }), style: "danger" as const }]];
  return finish([head, approval.summary, "", ...preview, "", ...(context.length ? [...context, ""] : []), by], rows, note);
}

const OUTCOME_VERB: Record<ApprovalOutcome, string> = { allow: "Approved", deny: "Denied", answered: "Answered" };

function settledLine(approval: Approval): string {
  const via = approval.decidedVia;
  const verb = OUTCOME_VERB[approval.outcome ?? "allow"];
  if (via === "web") return `${approval.outcome === "deny" ? "⛔" : "✅"} ${verb} on the dashboard.`;
  if (via === "slack" || via === "telegram") return `${approval.outcome === "deny" ? "⛔" : "✅"} ${verb} from ${CHANNEL_LABELS[via]}.`;
  if (via === "terminal") return "Answered in the terminal.";
  if (via === "ended") return "The session ended before an answer.";
  return "No longer waiting here: answer it in the terminal.";
}

/** A settled request: what it was and how it ended, without buttons. `answers` are shown when they were given here. */
export function renderSettled(approval: Approval, session: SessionState | undefined, answers?: readonly string[]): OutMessage {
  if (approval.toolName === QUESTION_TOOL) {
    const questions = askableQuestions(approval) ?? [];
    const given = answers ? questions.map((q, i) => `✓ ${q.question} → ${answers[i] ?? ""}`) : questions.map((q) => q.question);
    return finish([{ text: `❓ Claude asked · ${sessionLine(session)}`, bold: true }, "", ...given, "", settledLine(approval)]);
  }
  return finish([{ text: `🔐 Permission request · ${sessionLine(session)}`, bold: true }, approval.summary, "", settledLine(approval)]);
}
