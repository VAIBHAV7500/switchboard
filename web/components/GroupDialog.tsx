import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { GROUP_NAME_MAX, groupNameError } from "../../src/core/groups";
import type { Group, SessionState } from "../../src/core/types";
import type { GroupInput } from "../lib/api";
import { repoChoices, sessionChoices } from "../lib/group-form";
import { useBackdropClose } from "./Modal";
import { Button } from "./ui/button";
import { ErrorText } from "./ui/error-text";

interface Props {
  /** The group to edit; without it the dialog creates one. */
  group?: Group;
  groups: Group[];
  /** Sessions on the board: their repositories and themselves are what can be chosen. */
  sessions: SessionState[];
  now: number;
  /** The board's window (days), so the choices match the board. */
  windowDays?: number;
  /** Sessions ticked from the start ("New group…" from a session's header). */
  initialSessionIds?: string[];
  onCancel(): void;
  /** Resolves with an error to show, or undefined once saved. */
  onSubmit(input: GroupInput): Promise<string | undefined>;
  /** Edit only: resolves with an error to show, or undefined once deleted. */
  onDelete?(): Promise<string | undefined>;
}

const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

function Choices({ legend, hint, empty, children }: { legend: string; hint: string; empty: string | undefined; children: ReactNode }) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="text-sm font-medium">{legend}</legend>
      <p className="text-xs text-muted-foreground">{hint}</p>
      {empty ? <p className="text-sm text-muted-foreground">{empty}</p> : <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto overscroll-contain rounded-md border p-1">{children}</ul>}
    </fieldset>
  );
}

function Check({ id, checked, onChange, label, detail, note }: { id: string; checked: boolean; onChange(): void; label: string; detail: string; note?: string }) {
  return (
    <li>
      <label htmlFor={id} className="flex cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 hover:bg-muted">
        <input id={id} type="checkbox" checked={checked} onChange={onChange} className="mt-0.5 size-4 shrink-0 accent-foreground" />
        <span className="flex min-w-0 flex-col text-sm">
          <span className="truncate">{label}</span>
          <span className="truncate text-xs text-muted-foreground" title={detail}>
            {detail}
          </span>
          {note ? <span className="text-xs font-medium">{note}</span> : null}
        </span>
      </label>
    </li>
  );
}

/** Creates or edits a session group: its name, the repositories it claims and sessions from elsewhere to add. */
export function GroupDialog({ group, groups, sessions, now, windowDays, initialSessionIds = [], onCancel, onSubmit, onDelete }: Props) {
  const [name, setName] = useState(group?.name ?? "");
  const [repos, setRepos] = useState<string[]>(group?.repos ?? []);
  const [picked, setPicked] = useState<string[]>(initialSessionIds);
  const [nameError, setNameError] = useState<string>();
  const [serverError, setServerError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const backdrop = useBackdropClose(onCancel);
  const repoList = useMemo(() => repoChoices(sessions, groups, now, group, windowDays), [sessions, groups, now, group, windowDays]);
  const sessionList = useMemo(() => sessionChoices(sessions, groups, repos, now, group, windowDays), [sessions, groups, repos, now, group, windowDays]);
  const title = group ? "Edit group" : "New group";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = groupNameError(name.trim(), groups, group?.id);
    setNameError(problem);
    setServerError(undefined);
    if (problem) return void nameRef.current?.focus();
    setBusy(true);
    // Only sessions still offered: one whose repository was ticked since joins through it.
    const offered = new Set(sessionList.map((s) => s.id));
    const error = await onSubmit({ name: name.trim(), repos, sessionIds: picked.filter((id) => offered.has(id)) });
    setBusy(false);
    if (error) setServerError(error);
  };

  const remove = async () => {
    if (!onDelete) return;
    setBusy(true);
    const error = await onDelete();
    setBusy(false);
    if (error) setServerError(error);
  };

  return (
    <div className="sb-backdrop fixed inset-0 z-30 flex items-start justify-center overflow-y-auto bg-black/40 p-4 pt-16" {...backdrop} data-panel-backdrop>
      <div role="dialog" aria-modal="true" aria-labelledby="group-dialog-title" className="sb-modal flex w-full max-w-lg flex-col gap-4 rounded-xl border bg-background p-6 shadow-xl" data-panel data-group-dialog>
        <h2 id="group-dialog-title" className="text-lg font-semibold">
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">A group is one lane on the board for work that spans repositories. Each session is in one lane only.</p>
        <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
          <div className="flex flex-col gap-1">
            <label htmlFor="group-name" className="text-sm font-medium">
              Name
            </label>
            <input
              ref={nameRef}
              id="group-name"
              value={name}
              maxLength={GROUP_NAME_MAX}
              placeholder="Agent identity"
              autoComplete="off"
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? "group-name-error" : undefined}
              onChange={(e) => setName(e.target.value)}
              className="h-10 rounded-md border border-input bg-card px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              data-autofocus
            />
            {nameError ? (
              <ErrorText id="group-name-error" role="alert" data-field-error>
                {nameError}
              </ErrorText>
            ) : null}
          </div>
          <Choices legend="Repositories" hint="Every session in these joins the group, including sessions started later." empty={repoList.length === 0 ? "No repositories on the board yet." : undefined}>
            {repoList.map((r, i) => (
              <Check
                key={r.key}
                id={`group-repo-${i}`}
                checked={repos.includes(r.key)}
                onChange={() => setRepos((prev) => toggle(prev, r.key))}
                label={r.name}
                detail={r.hint}
                note={r.claimedBy && repos.includes(r.key) ? `Moves from ${r.claimedBy}` : r.claimedBy ? `In ${r.claimedBy}` : undefined}
              />
            ))}
          </Choices>
          <Choices legend="Also include these sessions" hint="Sessions from other repositories. Move one out later from its header." empty={sessionList.length === 0 ? "No other sessions on the board." : undefined}>
            {sessionList.map((s, i) => (
              <Check key={s.id} id={`group-session-${i}`} checked={picked.includes(s.id)} onChange={() => setPicked((prev) => toggle(prev, s.id))} label={s.title} detail={s.where} />
            ))}
          </Choices>
          {serverError ? (
            <ErrorText role="alert" className="text-sm" data-group-error>
              {serverError}
            </ErrorText>
          ) : null}
          {confirmDelete ? (
            <div role="group" aria-label="Delete group" className="flex flex-col gap-2 rounded-md border border-attention p-3" data-delete-confirm>
              <p className="text-sm">Delete “{group?.name}”? Its sessions go back to their repository lanes. Nothing else changes.</p>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
                  Keep it
                </Button>
                <Button variant="outline" size="sm" className="border-attention" disabled={busy} onClick={() => void remove()} data-confirm-delete>
                  Delete group
                </Button>
              </div>
            </div>
          ) : null}
          <div className="flex items-center gap-2">
            {group && onDelete && !confirmDelete ? (
              <Button variant="ghost" onClick={() => setConfirmDelete(true)} data-delete-group>
                Delete group…
              </Button>
            ) : null}
            <div className="ms-auto flex gap-2">
              <Button variant="ghost" onClick={onCancel} data-close>
                Cancel
              </Button>
              <Button type="submit" disabled={busy} data-save-group>
                {busy ? "Saving…" : group ? "Save" : "Create group"}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
