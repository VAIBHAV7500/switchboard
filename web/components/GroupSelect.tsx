import { ChevronDown } from "lucide-react";
import { useId, useState, type ChangeEvent } from "react";
import { groupIndex, groupOf } from "../../src/core/groups";
import type { Group, SessionState } from "../../src/core/types";
import { setSessionGroup } from "../lib/api";
import { ErrorText } from "./ui/error-text";

/** The option that opens the group dialog instead of moving the session. */
export const NEW_GROUP_VALUE = "__new";

interface Props {
  session: SessionState;
  groups: Group[];
  /** The session's name, for the accessible label. */
  title: string;
  /** "New group…": opens the group dialog with this session ticked. */
  onNewGroup(sessionId: string): void;
  /** The server's answer, applied before the live feed brings it. */
  onMoved?(session: SessionState): void;
}

/** Why the session is where it is: its repository's group, a move, or neither. */
export function groupHint(session: SessionState, current: string): string {
  if (session.assignedGroup === null) return "Moved out of its repository's group";
  if (current && session.assignedGroup === undefined) return "In this group because its repository is";
  if (current) return "Moved into this group";
  return "Not in a group: it sits in its repository's lane";
}

/** What a failed move says: the reason, and that picking again retries. */
export const moveFailedText = (reason: string) => `Couldn’t move the session (${reason}). Try again.`;

/**
 * Moves one session into a group, or out of every group; its repository's other sessions stay where they are.
 * A failure is said under the picker, in an alert region that stays mounted so it is announced.
 */
export function GroupSelect({ session, groups, title, onNewGroup, onMoved }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const errorId = useId();
  const current = groupOf(session, groupIndex(groups)) ?? "";
  const sorted = [...groups].sort((a, b) => a.name.localeCompare(b.name));
  const onChange = async (e: ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value;
    if (value === NEW_GROUP_VALUE) return onNewGroup(session.sessionId);
    setBusy(true);
    setError(undefined);
    try {
      const res = await setSessionGroup(session.sessionId, value || null);
      onMoved?.(res.session);
    } catch (err) {
      setError(moveFailedText(err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex max-w-72 min-w-0 flex-col items-start gap-1">
      <span className="relative inline-flex max-w-full min-w-0">
        <select
          value={current}
          onChange={(e) => void onChange(e)}
          disabled={busy}
          aria-label={`Group of ${title}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          title={groupHint(session, current)}
          data-group-select
          className="h-6 w-full max-w-56 min-w-0 truncate appearance-none rounded-md border border-input bg-card pr-6 pl-2 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait"
        >
          <option value="">No group</option>
          {sorted.map((g) => (
            <option key={g.id} value={g.id}>
              {busy && g.id === current ? "Moving…" : g.name}
            </option>
          ))}
          <option value={NEW_GROUP_VALUE}>New group…</option>
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-1.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      </span>
      <span id={errorId} role="alert" className="empty:hidden" data-group-move-error>
        {error ? <ErrorText>{error}</ErrorText> : null}
      </span>
    </span>
  );
}
