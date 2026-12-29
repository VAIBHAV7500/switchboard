import { Check, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { TERMINAL_ONLY_TOOLS, type Approval, type ApprovalOutcome, type SessionState } from "../../src/core/types";
import { descriptorFor } from "../../src/core/harnesses";
import { planOf, planReadable } from "../../src/core/plan";
import { QUESTION_TOOL, questionsOf } from "../../src/core/questions";
import { answerQuestion, decideApproval, decidePlan } from "../lib/api";
import { SETTINGS_HREF } from "../lib/route";
import { hasInvisible, inputText, isShortened, revealInvisible } from "../lib/view";
import { QuestionForm } from "./QuestionForm";
import { Button } from "./ui/button";
import { ErrorText } from "./ui/error-text";
import { Markdown } from "./ui/markdown";

interface Props {
  session: SessionState;
  /** The session's waiting request, when a sb-approve hook is waiting for the dashboard. */
  approval?: Approval;
  /** The session's terminal can be opened in this view (its header's Open terminal). */
  canOpenTerminal: boolean;
  webApprovals?: boolean;
}

export const APPROVED_TEXT = "Approved. Claude continues in the session.";
export const DENIED_TEXT = "Denied. Claude was told not to do it.";
export const ANSWERED_TEXT = "Answers sent. Claude continues in the session.";
export const DECLINED_TEXT = "Declined. Claude was told you didn't answer.";

interface Result {
  id: string;
  ok: boolean;
  text: string;
}

export function visibleApprovalResult<T extends { id: string }>(result: T | undefined, lastApprovalId: string | undefined, approvalId: string | undefined): T | undefined {
  return result && lastApprovalId === result.id && (!approvalId || approvalId === result.id) ? result : undefined;
}

export const approvalResultClearDelay = (result: Result | undefined, approvalId: string | undefined): number | undefined =>
  result && result.id !== approvalId ? 5000 : undefined;

/**
 * Whether this view shows a filled answer button for the request (Approve, or Send answer): it is then the view's one
 * primary action, and the header's Open terminal steps back. Not for a request too large to show, or a question
 * that can't be read here: the terminal is where those are answered.
 */
export function answerableHere(approval: Approval | undefined): boolean {
  if (!approval || approval.inputDropped) return false;
  if (approval.toolName === "ExitPlanMode") return planReadable(approval.input);
  return approval.toolName !== QUESTION_TOOL || !!questionsOf(approval.input);
}

/**
 * "Waiting for your approval": the request, its full input as text, and Approve/Deny while a hook is
 * waiting for the dashboard. The terminal dialog stays usable; whichever answers first wins.
 */
export function questionFormForApproval(id: string, props: ComponentProps<typeof QuestionForm>) {
  return <QuestionForm key={id} {...props} />;
}

export function ApprovalSection({ session: s, approval, canOpenTerminal, webApprovals }: Props) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [result, setResult] = useState<Result>();
  const currentApproval = useRef(approval?.id);
  if (approval) currentApproval.current = approval.id;
  useEffect(() => { setFeedback(""); }, [approval?.id]);
  useEffect(() => {
    if (approval && result && approval.id !== result.id) setResult(undefined);
  }, [approval, result]);
  useEffect(() => {
    const delay = approvalResultClearDelay(result, approval?.id);
    if (delay === undefined) return;
    const timer = setTimeout(() => setResult(undefined), delay);
    return () => clearTimeout(timer);
  }, [result, approval?.id]);
  const label = descriptorFor(s).shortLabel;
  const summaryId = useId();
  const summary = approval?.summary ?? s.pendingPermission?.summary;
  // The result belongs to the request it answered; a newer request starts clean.
  const shown = visibleApprovalResult(result, currentApproval.current, approval?.id);
  if (!summary && !shown) return null;

  const send = async (a: Approval, request: () => Promise<unknown>, done: string) => {
    setResult(undefined);
    setBusy(true);
    try {
      await request();
      setResult({ id: a.id, ok: true, text: done.replace("Claude", label) });
    } catch (e) {
      setResult({ id: a.id, ok: false, text: `Not sent (${e instanceof Error ? e.message : String(e)}). Try again, or answer in the terminal.` });
    } finally {
      setBusy(false);
    }
  };
  const isQuestion = approval?.toolName === QUESTION_TOOL;
  const isPlan = approval?.toolName === "ExitPlanMode";
  const { plan, extras, planFilePath } = planOf(isPlan ? approval.input : undefined);
  const decide = (a: Approval, decision: Exclude<ApprovalOutcome, "answered">) =>
    send(a, () => decideApproval(a.id, decision), decision === "allow" ? APPROVED_TEXT : isQuestion ? DECLINED_TEXT : DENIED_TEXT);
  const questions = isQuestion ? questionsOf(approval.input) : undefined;
  const raw = approval ? inputText(approval.input) : "";
  const input = revealInvisible(raw);
  const hidden = hasInvisible(raw) || hasInvisible(summary ?? "");
  const answered = !!shown?.ok;

  return (
    <section aria-labelledby="pending-title" className="flex flex-col gap-2 rounded-lg border border-attention p-4" data-approval={approval?.id}>
      <h3 id="pending-title" className="text-sm font-semibold">
        {isQuestion ? `${label} is asking` : isPlan ? `Review ${label}’s plan` : "Waiting for your approval"}
      </h3>
      {summary ? (
        <p id={summaryId} className="font-mono text-sm break-words">
          {revealInvisible(summary)}
        </p>
      ) : null}
      {approval?.inputDropped && !answered ? (
        <p className="text-xs text-muted-foreground" data-approval-dropped>
          This request is too large to show here, so it can't be approved from the dashboard. Answer it in the terminal.
        </p>
      ) : null}
      {approval && isQuestion && !approval.inputDropped && !answered ? (
        questions ? (
          <>
            {questionFormForApproval(approval.id, { questions, busy, onAnswer: (answers) => void send(approval, () => answerQuestion(approval.id, answers), ANSWERED_TEXT), onDecline: () => void decide(approval, "deny") })}
            <p className="text-xs text-muted-foreground">Or answer in the terminal: whichever comes first wins.</p>
          </>
        ) : (
          <p className="text-xs text-muted-foreground" data-approval-unreadable>
            This question can't be shown here. Answer it in the terminal.
          </p>
        )
      ) : null}
      {approval && isPlan && !approval.inputDropped && !answered ? (
        plan ? (
          <div data-plan-review className="flex flex-col gap-2">
            <div className="max-h-96 overflow-auto rounded-md border bg-muted p-3"><Markdown text={revealInvisible(plan)} /></div>
            {planFilePath !== undefined ? <p className="text-sm break-words">Plan file: {revealInvisible(inputText(planFilePath))}</p> : null}
            {Object.keys(extras).length ? <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{Object.entries(extras).map(([key, value]) => `${revealInvisible(key)}: ${revealInvisible(inputText(value))}`).join("\n")}</pre> : null}
            {hidden ? <p role="alert" className="text-xs font-medium" data-approval-invisible>This request contains invisible or direction-changing characters (shown as ⟨U+…⟩). Check it in the terminal before approving.</p> : null}
            {!planReadable(approval.input) ? <p role="alert" className="text-xs font-medium">This plan cannot be read here. Review it in the terminal.</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy || !planReadable(approval.input)} onClick={() => void send(approval, () => decidePlan(approval.id, { decision: "allow", mode: "default" }), APPROVED_TEXT)}>Approve plan</Button>
              <Button size="sm" variant="outline" disabled={busy || !planReadable(approval.input)} onClick={() => void send(approval, () => decidePlan(approval.id, { decision: "allow", mode: "acceptEdits" }), APPROVED_TEXT)}>Approve, auto-accept edits</Button>
            </div>
            <label className="text-sm" htmlFor={`${summaryId}-feedback`}>What should change? (optional)</label>
            <textarea id={`${summaryId}-feedback`} className="min-h-20 rounded-md border bg-background p-2 text-sm" value={feedback} onChange={(e) => setFeedback(e.target.value)} disabled={busy} />
            <div><Button size="sm" variant="outline" disabled={busy} onClick={() => void send(approval, () => decidePlan(approval.id, { decision: "deny", ...(feedback.trim() ? { message: feedback } : {}) }), DENIED_TEXT)}>Keep planning</Button></div>
            <p className="text-xs text-muted-foreground">Or answer in the terminal: whichever comes first wins.</p>
          </div>
        ) : <p className="text-xs text-muted-foreground" data-approval-unreadable>This plan can't be shown here. Answer it in the terminal.</p>
      ) : null}
      {approval && !isQuestion && !isPlan && !approval.inputDropped && !answered ? (
        <>
          <pre className="max-h-64 overflow-auto rounded-md border bg-muted p-2 font-mono text-xs break-words whitespace-pre-wrap" data-approval-input>
            {input}
          </pre>
          {isShortened(input) ? <p className="text-xs text-muted-foreground">Long values are shortened here; the terminal shows the full request.</p> : null}
          {hidden ? (
            <p role="alert" className="text-xs font-medium" data-approval-invisible>
              This request contains invisible or direction-changing characters (shown as ⟨U+…⟩). Check it in the terminal before approving.
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy} aria-describedby={summary ? summaryId : undefined} onClick={() => void decide(approval, "allow")} data-approve>
              <Check aria-hidden="true" />
              Approve
            </Button>
            <Button size="sm" variant="outline" disabled={busy} aria-describedby={summary ? summaryId : undefined} onClick={() => void decide(approval, "deny")} data-deny>
              <X aria-hidden="true" />
              Deny
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Or answer in the terminal: whichever comes first wins.</p>
        </>
      ) : null}
      {!approval && !shown ? (
        <p className="text-xs text-muted-foreground">
          {canOpenTerminal ? "Answer it in the terminal: Open terminal, above." : "Answer it in the session's terminal."}{" "}
          {TERMINAL_ONLY_TOOLS.includes(s.pendingPermission?.toolName ?? "") ? (
            webApprovals === false ? "Turn on web approvals to enable dashboard plan reviews." : webApprovals === true ? "Run sb install and restart this session to enable dashboard plan reviews." : "To enable dashboard plan reviews, turn on web approvals, run sb install, and restart this session."
          ) : (
            <>
              To answer from here, turn on{" "}
              <a href={SETTINGS_HREF} className="underline underline-offset-2 hover:text-foreground">
                web approvals
              </a>{" "}
              in Settings, or run <code className="font-mono">sb approvals on</code>
            </>
          )}
        </p>
      ) : null}
      <p role="status" className="text-sm empty:hidden" data-approval-status>
        {shown && !shown.ok ? <ErrorText className="text-sm">{shown.text}</ErrorText> : (shown?.text ?? "")}
      </p>
    </section>
  );
}
