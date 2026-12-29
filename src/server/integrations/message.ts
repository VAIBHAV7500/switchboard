import { homedir } from "node:os";
import { clip, oneLine } from "../../core/text";
export { clip } from "../../core/text";
/**
 * What AFK mode sends, independent of the chat app: a permission request or Claude's questions as text plus rows
 * of buttons, and what each button press means. Slack and Telegram turn these into their own message formats.
 * Text is plain; optional marks identify headings and code for channels that support them.
 */
import { ANSWER_MAX, composeAnswer, QUESTION_TOOL, questionsOf, type Question } from "../../core/questions";
import { CHANNEL_LABELS, type Approval, type ApprovalOutcome, type SessionState } from "../../core/types";
import { descriptorFor } from "../../core/harnesses";
import { sessionLine } from "../../core/story";
import { planOf, planReadable, planText } from "../../core/plan";
import { hasInvisible, PLAN_CHAT_MAX, plainText, revealInvisible } from "../../core/presentation";
import { buildMessage, TEXT_MAX, type Button, type MessageLine, type OutMessage } from "./channel";
export { TEXT_MAX } from "./channel";

/** Of a tool's input; the dashboard shows the rest. */
export const INPUT_MAX = 1200;
/** Slack's button text limit. */
export const LABEL_MAX = 75;

export type PressAction = { kind: "allow" } | { kind: "deny" } | { kind: "pick"; q: number; o: number } | { kind: "done"; q: number } | { kind: "text"; q: number } | { kind: "suggestion"; index: number } | { kind: "plan-approve" } | { kind: "plan-accept-edits" } | { kind: "plan-deny" } | { kind: "note" };

/** `sb:<approval id>:<action>` stays under Telegram's 64-byte limit. */
const DATA_RE = /^sb:([0-9a-f]{16}):(a|d|o\d{1,2}\.\d{1,2}|n\d{1,2}|t\d{1,2}|A[0-3]|P|E|K|N)$/;

export function encodeAction(id: string, action: PressAction): string {
  let code: string;
  switch (action.kind) {
    case "allow": code = "a"; break;
    case "deny": code = "d"; break;
    case "pick": code = `o${action.q}.${action.o}`; break;
    case "done": code = `n${action.q}`; break;
    case "text": code = `t${action.q}`; break;
    case "suggestion": code = `A${action.index}`; break;
    case "plan-approve": code = "P"; break;
    case "plan-accept-edits": code = "E"; break;
    case "plan-deny": code = "K"; break;
    case "note": code = "N"; break;
  }
  return `sb:${id}:${code}`;
}

export function decodeAction(data: string): { id: string; action: PressAction } | undefined {
  const m = data.match(DATA_RE);
  if (!m?.[1] || !m[2]) return undefined;
  const [id, code] = [m[1], m[2]];
  if (code === "a") return { id, action: { kind: "allow" } };
  if (code === "d") return { id, action: { kind: "deny" } };
  if (code === "P") return { id, action: { kind: "plan-approve" } };
  if (code === "E") return { id, action: { kind: "plan-accept-edits" } };
  if (code === "K") return { id, action: { kind: "plan-deny" } };
  if (code === "N") return { id, action: { kind: "note" } };
  if (code[0] === "A") return { id, action: { kind: "suggestion", index: Number(code.slice(1)) } };
  if (code[0] === "t") return { id, action: { kind: "text", q: Number(code.slice(1)) } };
  if (code[0] === "n") return { id, action: { kind: "done", q: Number(code.slice(1)) } };
  const [q, o] = code.slice(1).split(".").map(Number);
  return { id, action: { kind: "pick", q: q!, o: o! } };
}

// ---------- Claude's questions, one at a time ----------

/** The question being asked, and the options picked so far (indexes, per question). */
export interface Progress {
  current: number;
  picked: number[][];
  others?: string[];
}

export const startProgress = (questions: readonly Question[]): Progress => ({ current: 0, picked: questions.map(() => []) });

/** The questions AFK mode can ask, or undefined when they must be answered in the terminal (unreadable, or two alike). */
export function askableQuestions(approval: Approval): Question[] | undefined {
  const questions = questionsOf(approval.input);
  if (!questions || new Set(questions.map((q) => q.question)).size !== questions.length) return undefined;
  return questions;
}

/** Each question's answer as Claude's own dialog gives it: the picks, in the options' order. */
export const answersOf = (questions: readonly Question[], picked: number[][], others: readonly string[] = []): string[] =>
  questions.map((q, i) => composeAnswer([...(picked[i] ?? [])].sort((a, b) => a - b).map((o) => q.options[o]?.label ?? ""), others[i]));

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
      return { ok: true, progress: { ...progress, current: progress.current, picked } };
    }
    picked[action.q] = [action.o];
  } else if (!q.multiSelect || mine.length === 0) {
    return { ok: false, note: "Pick at least one option." };
  }
  const current = progress.current + 1;
  return current < questions.length ? { ok: true, progress: { ...progress, current, picked } } : { ok: true, progress: { ...progress, current, picked }, answers: answersOf(questions, picked, progress.others) };
}

/** Accept typed Other for the current question and move on, retaining any selected multi-choice options. */
export function stepOther(questions: readonly Question[], progress: Progress, q: number, text: string): StepResult {
  if (q !== progress.current) return { ok: false, note: q < progress.current ? "That question is already answered." : "Answer the earlier question first." };
  const question = questions[q];
  if (!question) return { ok: false, note: "That question is gone." };
  if (!text.trim()) return { ok: false, note: "Enter an answer." };
  const others = [...(progress.others ?? [])];
  others[q] = text.trim();
  const picked = progress.picked.map((p) => [...p]);
  if (!question.multiSelect) picked[q] = [];
  const answers = answersOf(questions, picked, others);
  if ((answers[q]?.length ?? 0) > ANSWER_MAX) return { ok: false, note: `Answer must be at most ${ANSWER_MAX} characters.` };
  const current = q + 1;
  const next = { current, picked, others };
  return current < questions.length ? { ok: true, progress: next } : { ok: true, progress: next, answers };
}

// ---------- rendering ----------

export interface RenderOptions {
  /** A time of day, in the reader's terms (the server's local time by default). */
  timeText?: (iso: string) => string;
  /** The home directory, shown as ~ (os.homedir() by default). */
  home?: string;
  /** Whether this channel can collect a free-text reply. */
  textAllowed?: boolean;
}

const localTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });


import { toolPreview } from "./preview";

const finish = (lines: MessageLine[], rows: Button[][] = [], note?: string): OutMessage => buildMessage([...lines, ...(note ? ["", `⚠️ ${note}`] : [])], rows);

export function contextLines(session: SessionState | undefined, home: string): string[] {
  if (!session) return [];
  const why = oneLine(revealInvisible(plainText(session.narration)), 300);
  const cwd = session.cwd === home ? "~" : session.cwd.startsWith(`${home}/`) ? `~${session.cwd.slice(home.length)}` : session.cwd;
  return [...(why ? [`Why: ${why}`] : []), ...(cwd ? [`In ${cwd}${session.gitBranch ? ` · ${session.gitBranch}` : ""}`] : session.gitBranch ? [`In ${session.gitBranch}`] : [])];
}

function questionLines(questions: readonly Question[], progress: Progress): string[] {
  const done = answersOf(questions, progress.picked, progress.others).slice(0, progress.current);
  const answered = done.flatMap((answer, i) => [`✓ ${revealInvisible(questions[i]?.question ?? "")} → ${revealInvisible(answer)}`]);
  const q = questions[progress.current];
  if (!q) return answered;
  const options = q.options.map((o) => `• ${o.label}${o.description ? ` — ${o.description}` : ""}`);
  const count = questions.length > 1 ? `Question ${progress.current + 1} of ${questions.length}${q.header ? ` · ${q.header}` : ""}` : (q.header ?? "");
  return [...(answered.length ? [...answered, ""] : []), ...(count ? [count] : []), q.question, "", ...options, "", q.multiSelect ? "Pick any, then Done." : "Pick one."];
}

function questionRows(id: string, questions: readonly Question[], progress: Progress, textAllowed = false): Button[][] {
  const q = questions[progress.current];
  if (!q) return [];
  const picked = progress.picked[progress.current] ?? [];
  const options = q.options.map((o, i) => [{ label: clip(`${q.multiSelect && picked.includes(i) ? "✓ " : ""}${o.label}`, LABEL_MAX), data: encodeAction(id, { kind: "pick", q: progress.current, o: i }) }]);
  const decline: Button = { label: "Decline", data: encodeAction(id, { kind: "deny" }), style: "danger" };
  const last = q.multiSelect ? [{ label: "Done", data: encodeAction(id, { kind: "done", q: progress.current }), style: "primary" as const }, decline] : [decline];
  return [...options, ...(textAllowed ? [[{ label: "✍️ Other…", data: encodeAction(id, { kind: "text", q: progress.current }) }]] : []), last];
}

export function renderPlanRequest(approval: Approval, session: SessionState | undefined, note?: string, opts: RenderOptions = {}): OutMessage {
  const readable = planText(approval.input);
  const head = { text: `📝 Plan review · ${sessionLine(session)}`, bold: true };
  const hidden = hasInvisible(planOf(approval.input).plan);
  const canRead = planReadable(approval.input);
  const short = !hidden && !approval.inputDropped && canRead && readable.length <= PLAN_CHAT_MAX && buildMessage([head, "", readable, "", "Review the plan before approving.", ...(note ? ["", `⚠️ ${note}`] : [])]).text.length < TEXT_MAX;
  const rows: Button[][] = [
    ...(short ? [[{ label: "Approve plan", data: encodeAction(approval.id, { kind: "plan-approve" }), style: "primary" as const }, { label: "Approve, auto-accept edits", data: encodeAction(approval.id, { kind: "plan-accept-edits" }) }]] : []),
    [{ label: "Keep planning", data: encodeAction(approval.id, { kind: "plan-deny" }), style: "danger" as const }, ...(opts.textAllowed && approval.caps?.includes("deny_message") ? [{ label: "Keep planning with a note…", data: encodeAction(approval.id, { kind: "note" }) }] : [])],
  ];
  let instruction = "Review the plan before approving.";
  if (hidden) instruction = "It contains hidden characters: review it on the dashboard or in the terminal.";
  else if (!canRead) instruction = "This plan cannot be approved here: review it in the terminal.";
  else if (!short) instruction = "The plan is too long to show in full here: approve it on the dashboard or in the terminal.";
  return finish([head, "", short ? readable : clip(readable, INPUT_MAX), "", instruction], rows, note);
}

/** A request still waiting, with its buttons (none when it can only be answered in the terminal); `note` explains a failed press. */
export function renderRequest(approval: Approval, session: SessionState | undefined, progress?: Progress, note?: string, opts: RenderOptions = {}): OutMessage {
  if (approval.toolName === "ExitPlanMode") {
    if (approval.caps?.includes("plan")) return renderPlanRequest(approval, session, note, opts);
    const head = { text: `📝 Plan review · ${sessionLine(session)}`, bold: true };
    return finish([head, "", clip(planText(approval.input), INPUT_MAX), "", "Answer it on the dashboard or in the terminal."], [], note);
  }
  const by = `Answer by ${(opts.timeText ?? localTime)(approval.waitUntil)}; after that, only the terminal can.`;
  const preview = toolPreview(approval.toolName, approval.input);
  const previewText = preview.map((line) => line.text).join("\n");
  const head = { text: `🔐 Needs approval · ${sessionLine(session)}`, bold: true };
  const context = contextLines(session, opts.home ?? homedir());
  if (approval.toolName !== QUESTION_TOOL && !approval.inputDropped && previewText.length > INPUT_MAX) {
    return finish([head, approval.summary, "", { text: `${previewText.slice(0, INPUT_MAX)}\n…`, code: true }, "", "Too long to show here: answer it in the dashboard or the terminal"], [], note);
  }
  if (approval.toolName === QUESTION_TOOL) {
    const head = { text: `❓ ${descriptorFor(session).shortLabel} is asking · ${sessionLine(session)}`, bold: true };
    const questions = askableQuestions(approval);
    if (!questions || approval.inputDropped) return finish([head, "", "This question can’t be shown here: answer it in the terminal."], [], note);
    const at = progress ?? startProgress(questions);
    return finish([head, "", ...questionLines(questions, at), "", by], questionRows(approval.id, questions, at, opts.textAllowed), note);
  }
  if (approval.inputDropped) return finish([head, approval.summary, "", "Too large to show here: answer it in the terminal."], [], note);
  const suggestions = approval.caps?.includes("permissions") ? (approval.suggestions ?? []).slice(0, 2) : [];
  const suggestionRules = suggestions.map((suggestion) => suggestion.rules.map((rule) => revealInvisible(rule.ruleContent === undefined ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`)).join(", "));
  const suggestionLines = suggestionRules.map((rules) => `Always allow for this session: ${rules}`);
  const rows: Button[][] = [[{ label: "Approve", data: encodeAction(approval.id, { kind: "allow" }), style: "primary" as const }, { label: "Deny", data: encodeAction(approval.id, { kind: "deny" }), style: "danger" as const }]];
  const base = [head, approval.summary, "", ...preview, ...(context.length ? ["", ...context] : [])];
  // Never offer a persistent permission if its rule cannot be read in full.
  if (suggestionLines.length && [...base.map((line) => typeof line === "string" ? line : line.text), ...suggestionLines, by, note ?? ""].join("\n").length < TEXT_MAX - 32) {
    rows.push(...suggestionLines.map((_, i) => [{ label: clip(`Always: ${suggestionRules[i]}`, LABEL_MAX), data: encodeAction(approval.id, { kind: "suggestion", index: i }) }]));
    base.push("", ...suggestionLines);
  }
  base.push("", by);
  if (opts.textAllowed && approval.caps?.includes("deny_message")) rows.push([{ label: "Deny with a note…", data: encodeAction(approval.id, { kind: "note" }) }]);
  return finish(base, rows, note);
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
    const actual = answers ?? approval.decisionDetail?.answers;
    const given = actual ? questions.map((q, i) => `✓ ${revealInvisible(q.question)} → ${revealInvisible(actual[i] ?? "")}`) : questions.map((q) => q.question);
    return finish([{ text: `❓ ${descriptorFor(session).shortLabel} asked · ${sessionLine(session)}`, bold: true }, "", ...given, "", settledLine(approval)]);
  }
  const detail = approval.decisionDetail;
  const via = approval.decidedVia;
  const channel = via === "slack" || via === "telegram" ? CHANNEL_LABELS[via] : undefined;
  let line = settledLine(approval);
  if (channel && approval.toolName === "ExitPlanMode") {
    line = approval.outcome === "deny" ? `↩ Sent back to planning from ${channel}.` : detail?.mode === "acceptEdits" ? `✅ Plan approved from ${channel} (edits auto-accepted).` : `✅ Plan approved from ${channel}.`;
  } else if (channel && approval.outcome === "deny" && detail?.message) {
    line = `⛔ Denied from ${channel}, with a note.`;
  } else if (channel && approval.outcome === "allow" && detail?.suggestion) {
    const rules = detail.suggestion.rules.map((r) => revealInvisible(r.ruleContent === undefined ? r.toolName : `${r.toolName}(${r.ruleContent})`)).join(", ");
    line = `✅ Approved from ${channel}, and allowed for this session: ${rules}.`;
  }
  return finish([{ text: `🔐 Permission request · ${sessionLine(session)}`, bold: true }, approval.summary, "", line]);
}
