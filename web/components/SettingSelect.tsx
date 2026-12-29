import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { ErrorText } from "./ui/error-text";

interface Option { value: string; label: string }
interface Props {
  what: string;
  value?: string;
  options: readonly Option[];
  ariaLabel: string;
  title: string;
  disabled?: boolean;
  dataAttribute: "data-model-select" | "data-effort-select" | "data-default-harness-select";
  describedBy?: string;
  placeholder: string;
  onPick(value: string): Promise<unknown>;
}

export function pickNote(result: unknown, what: string): string | undefined {
  return typeof result === "object" && result !== null && "pending" in result && result.pending === true
    ? `Sent /${what}. It shows here once Claude reports it.`
    : undefined;
}

/** Selects a session setting and reports errors or pending changes. */
export function SettingSelect({ what, value, options, ariaLabel, title, disabled, onPick, dataAttribute, placeholder, describedBy }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const valueRevision = useRef(0);
  useEffect(() => { valueRevision.current++; setNote(undefined); }, [value]);
  const errorId = useId();
  const known = options.some((option) => option.value === value);
  const onChange = async (event: ChangeEvent<HTMLSelectElement>) => {
    const next = event.target.value;
    const revision = valueRevision.current;
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const result = await onPick(next);
      if (valueRevision.current === revision) setNote(pickNote(result, what));
    } catch (err) {
      setNote(undefined);
      const reason = err instanceof Error ? err.message : String(err);
      setError(`Couldn’t change the ${what} (${reason}). Pick it again, or type /${what} in the terminal.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex max-w-72 min-w-0 flex-col items-start gap-1">
      <span className="relative inline-flex max-w-full min-w-0">
        <select value={known ? value : ""} onChange={onChange} disabled={busy || disabled} aria-label={ariaLabel} title={title}
          aria-invalid={error ? true : undefined} aria-describedby={[describedBy, error ? errorId : undefined].filter(Boolean).join(" ") || undefined} {...{ [dataAttribute]: true }}
          className="h-6 w-full min-w-0 truncate appearance-none rounded-md border border-input bg-card pr-6 pl-2 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait"
        >
          {!known ? <option value="" disabled>{busy ? "Switching…" : placeholder}</option> : null}
          {options.map((option) => <option key={option.value} value={option.value}>{busy && option.value === value ? "Switching…" : option.label}</option>)}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-1.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      </span>
      <span role="status" className="text-xs text-muted-foreground empty:hidden">{note}</span>
      <span id={errorId} role="alert" className="empty:hidden">{error ? <ErrorText>{error}</ErrorText> : null}</span>
    </span>
  );
}
