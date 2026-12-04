import { Send, X } from "lucide-react";
import { useId, useState } from "react";
import { ANSWER_MAX, composeAnswer, type Question } from "../../src/core/questions";
import { revealInvisible } from "../lib/view";
import { Button } from "./ui/button";

interface Props {
  questions: Question[];
  busy: boolean;
  onAnswer: (answers: string[]) => void;
  onDecline: () => void;
}

interface Choice {
  picked: string[];
  otherOn: boolean;
  other: string;
}

const EMPTY: Choice = { picked: [], otherOn: false, other: "" };

const answerOf = (c: Choice): string => composeAnswer(c.picked, c.otherOn ? c.other : "");

/** Claude's questions as a form: one group per question, its options, and "Other" for a typed answer. */
export function QuestionForm({ questions, busy, onAnswer, onDecline }: Props) {
  const [choices, setChoices] = useState<Choice[]>(() => questions.map(() => EMPTY));
  const answers = choices.map(answerOf);
  const complete = answers.every((a) => a !== "" && a.length <= ANSWER_MAX);
  const update = (i: number, next: Choice) => setChoices((all) => all.map((c, j) => (j === i ? next : c)));

  return (
    <form
      className="flex flex-col gap-4"
      data-question-form
      onSubmit={(e) => {
        e.preventDefault();
        if (complete) onAnswer(answers);
      }}
    >
      {questions.map((q, i) => (
        <QuestionGroup key={i} index={i} question={q} choice={choices[i] ?? EMPTY} onChange={(c) => update(i, c)} />
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || !complete} data-answer>
          <Send aria-hidden="true" />
          {questions.length > 1 ? "Send answers" : "Send answer"}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={onDecline} data-deny>
          <X aria-hidden="true" />
          Decline
        </Button>
      </div>
    </form>
  );
}

interface GroupProps {
  index: number;
  question: Question;
  choice: Choice;
  onChange: (c: Choice) => void;
}

function QuestionGroup({ index, question: q, choice: c, onChange }: GroupProps) {
  const name = useId();
  const type = q.multiSelect ? "checkbox" : "radio";
  const pick = (label: string, on: boolean) => {
    if (!q.multiSelect) return onChange({ ...c, picked: [label], otherOn: false });
    // Keep the question's own option order, whatever the click order.
    const picked = q.options.map((o) => o.label).filter((l) => (l === label ? on : c.picked.includes(l)));
    onChange({ ...c, picked });
  };
  const toggleOther = (on: boolean) => onChange(q.multiSelect ? { ...c, otherOn: on } : { ...c, picked: [], otherOn: on });

  return (
    <fieldset className="flex flex-col gap-2" data-question={index}>
      <legend className="mb-1 text-sm font-medium">
        {q.header ? <span className="mr-2 text-xs text-muted-foreground uppercase">{revealInvisible(q.header)}</span> : null}
        {revealInvisible(q.question)}
        {q.multiSelect ? <span className="ml-2 text-xs font-normal text-muted-foreground">(pick any)</span> : null}
      </legend>
      {q.options.map((o) => (
        <label key={o.label} className="flex items-start gap-2 text-sm">
          <input type={type} name={name} className="mt-1" checked={c.picked.includes(o.label)} onChange={(e) => pick(o.label, e.target.checked)} />
          <span className="flex flex-col">
            <span>{revealInvisible(o.label)}</span>
            {o.description && o.description !== o.label ? <span className="text-xs text-muted-foreground">{revealInvisible(o.description)}</span> : null}
          </span>
        </label>
      ))}
      <label className="flex items-center gap-2 text-sm">
        <input type={type} name={name} checked={c.otherOn} onChange={(e) => toggleOther(e.target.checked)} data-other />
        Other
      </label>
      {c.otherOn ? (
        <input
          aria-label={`Your answer to: ${q.question}`}
          value={c.other}
          maxLength={ANSWER_MAX}
          autoComplete="off"
          onChange={(e) => onChange({ ...c, other: e.target.value })}
          className="h-10 rounded-md border border-input bg-card px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          data-other-text
        />
      ) : null}
    </fieldset>
  );
}
