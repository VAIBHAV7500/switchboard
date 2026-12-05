import { useEffect } from "react";
import type { SkillItem } from "../../lib/api";
import { cn } from "../../lib/utils";
import { ErrorText } from "../ui/error-text";

export type SkillsState = { kind: "idle" } | { kind: "loading" } | { kind: "ready"; skills: SkillItem[] } | { kind: "error"; message: string };

interface Props {
  id: string;
  state: SkillsState;
  matches: SkillItem[];
  active: number;
  onChoose: (skill: SkillItem) => void;
  onHover: (index: number) => void;
}

export const optionId = (listId: string, index: number) => `${listId}-${index}`;

/**
 * The / menu above the message box: the session's skills and commands for what's typed so far. Focus stays in the
 * box (which points at the active option), so the list is driven by its keys, or picked from with the mouse.
 */
export function SlashMenu({ id, state, matches, active, onChoose, onHover }: Props) {
  useEffect(() => {
    document.getElementById(optionId(id, active))?.scrollIntoView({ block: "nearest" });
  }, [id, active]);
  return (
    <ul
      id={id}
      role="listbox"
      aria-label="Commands"
      className="absolute start-0 end-0 bottom-full z-30 mb-1 flex max-h-72 flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-lg border bg-card p-1 shadow-lg"
      data-slash-menu
    >
      {state.kind === "ready" ? (
        matches.map((s, i) => (
          <li
            key={s.name}
            id={optionId(id, i)}
            role="option"
            aria-selected={i === active}
            title={s.description}
            // Keeps focus (and the caret) in the message box.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onChoose(s)}
            onMouseMove={() => i !== active && onHover(i)}
            className={cn("flex cursor-pointer flex-col gap-0.5 rounded-sm px-2 py-1.5", i === active && "bg-muted")}
            data-skill={s.name}
          >
            <span className="truncate font-mono text-sm font-medium">/{s.name}</span>
            {s.description ? <span className="truncate text-xs text-muted-foreground">{s.description}</span> : null}
          </li>
        ))
      ) : (
        <li role="presentation" className="px-2 py-1.5 text-sm text-muted-foreground">
          {state.kind === "error" ? <ErrorText>{`Couldn’t load the commands (${state.message}). Type / again to retry.`}</ErrorText> : "Loading commands…"}
        </li>
      )}
    </ul>
  );
}
