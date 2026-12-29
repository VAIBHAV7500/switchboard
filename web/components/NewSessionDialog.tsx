import { FolderOpen } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import { DEFAULT_HARNESS, HARNESS_DESCRIPTORS, type HarnessId } from "../../src/core/harnesses";
import { fetchHarnesses, type PickOutcome } from "../lib/api";
import { validateNewSession, type NewSessionErrors } from "../lib/view";
import { useBackdropClose } from "./Modal";
import { Button } from "./ui/button";
import { ErrorText } from "./ui/error-text";

interface Props {
  onCancel(): void;
  /** Resolves with an error message to show, or undefined on success. */
  onSubmit(input: { name: string; dir: string; harness: HarnessId }): Promise<string | undefined>;
  /** Browse…: opens the native folder dialog, starting from the typed folder. Without it the folder can only be typed. */
  onPickFolder?(start: string): Promise<PickOutcome>;
  /** Opened from a project's + whose launch failed: its folder, and why it failed. */
  initialDir?: string;
  initialError?: string;
}

interface FieldProps {
  id: string;
  label: string;
  hint: string;
  value: string;
  error: string | undefined;
  placeholder: string;
  maxLength?: number;
  autoFocus?: boolean;
  inputRef: Ref<HTMLInputElement>;
  onChange(value: string): void;
  /** A control beside the input, such as Browse…. */
  action?: ReactNode;
}

function Field({ id, label, hint, value, error, placeholder, maxLength, autoFocus, inputRef, onChange, action }: FieldProps) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <div className="flex gap-2">
        <input
          ref={inputRef}
          id={id}
          name={id}
          value={value}
          placeholder={placeholder}
          maxLength={maxLength}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
          onChange={(e) => onChange(e.target.value)}
          className="h-10 min-w-0 flex-1 rounded-md border border-input bg-card px-3 font-mono text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          {...(autoFocus ? { "data-autofocus": true } : {})}
        />
        {action}
      </div>
      {/* Polite live region: a hint that changes (the folder one while Browse… is open) is read out. */}
      <p id={`${id}-hint`} aria-live="polite" className="text-xs text-muted-foreground">
        {hint}
      </p>
      {error ? (
        <ErrorText id={`${id}-error`} role="alert" data-field-error>
          {error}
        </ErrorText>
      ) : null}
    </div>
  );
}

/** Starts a coding-agent session in tmux; the server re-validates everything. */
export function NewSessionDialog({ onCancel, onSubmit, onPickFolder, initialDir = "", initialError }: Props) {
  const [harness, setHarness] = useState<HarnessId>(DEFAULT_HARNESS);
  const [available, setAvailable] = useState<{ id: HarnessId; installed: boolean }[]>();
  useEffect(() => {
    let active = true;
    void fetchHarnesses().then((items) => {
      if (!active) return;
      setAvailable(items);
      if (!items.some((item) => item.id === DEFAULT_HARNESS && item.installed)) {
        const first = items.find((item) => item.installed);
        if (first) setHarness(first.id);
      }
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const [name, setName] = useState("");
  const [dir, setDir] = useState(initialDir);
  const [errors, setErrors] = useState<NewSessionErrors>({});
  const [serverError, setServerError] = useState<string | undefined>(initialError);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);
  const backdrop = useBackdropClose(onCancel);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found = validateNewSession({ name, dir });
    setErrors(found);
    setServerError(undefined);
    // Move focus to the first invalid field; its error has role="alert", so it is announced even if focus was already there.
    if (found.name || found.dir) return void (found.name ? nameRef : dirRef).current?.focus();
    setBusy(true);
    const error = await onSubmit({ name: name.trim(), dir: dir.trim(), harness });
    setBusy(false);
    if (error) setServerError(error);
  };

  // A chosen folder replaces what was typed and clears stale errors; Cancel leaves the field alone.
  const browse = async () => {
    if (!onPickFolder) return;
    setPicking(true);
    const picked = await onPickFolder(dir);
    setPicking(false);
    if (picked.dir) {
      setDir(picked.dir);
      setErrors((prev) => ({ ...prev, dir: undefined }));
      setServerError(undefined);
    } else if (picked.error) setErrors((prev) => ({ ...prev, dir: picked.error }));
    // Disabling the button while the dialog was open dropped focus; put it back on the field.
    dirRef.current?.focus();
  };

  const browseButton = onPickFolder ? (
    <Button variant="outline" onClick={() => void browse()} disabled={picking} aria-label="Browse for a folder" data-browse-folder>
      <FolderOpen aria-hidden="true" />
      Browse…
    </Button>
  ) : undefined;

  return (
    <div className="sb-backdrop fixed inset-0 z-30 flex items-start justify-center bg-black/40 p-4 pt-24" {...backdrop} data-panel-backdrop>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
        className="sb-modal flex w-full max-w-md flex-col gap-4 rounded-xl border bg-background p-6 shadow-xl"
        data-panel
        data-new-session-dialog
      >
        <h2 id="new-session-title" className="text-lg font-semibold">
          New session
        </h2>
        <p className="text-sm text-muted-foreground">Starts {HARNESS_DESCRIPTORS[harness].label} in tmux and opens its terminal here. Your own terminal can attach to it too.</p>
        <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
          {(available?.filter((item) => item.installed).length ?? 0) > 1 ? <div className="flex flex-col gap-1">
            <label htmlFor="new-harness" className="text-sm font-medium">Coding agent</label>
            <select id="new-harness" value={harness} onChange={(e) => setHarness(e.target.value as HarnessId)} className="h-10 rounded-md border border-input bg-card px-3 text-sm">
              {available?.filter((item) => item.installed).map(({ id }) => (
                <option key={id} value={id}>{HARNESS_DESCRIPTORS[id].label}</option>
              ))}
            </select>
          </div> : null}
          <Field
            id="new-name"
            label="Name (optional)"
            hint="Becomes the tmux session sb-<name>. Leave it empty for a random one, like sb-3f2a1c9e."
            value={name}
            error={errors.name}
            placeholder="my-feature"
            maxLength={40}
            autoFocus
            inputRef={nameRef}
            onChange={setName}
          />
          <Field
            id="new-dir"
            label="Folder"
            hint={picking ? "Choose a folder in the window that just opened." : "An absolute path, or one starting with ~/."}
            value={dir}
            error={errors.dir}
            placeholder="~/projects/my-repo"
            inputRef={dirRef}
            onChange={setDir}
            action={browseButton}
          />
          {serverError ? (
            <ErrorText role="alert" className="text-sm" data-new-session-error>
              {serverError}
            </ErrorText>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onCancel} data-close>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} data-start-session>
              {busy ? "Starting…" : "Start session"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
