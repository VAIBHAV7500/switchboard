/** Building blocks shared by the Settings sections: a card, one setting with its name, description and control, and a row of status chips. */
import { useId, type ReactNode } from "react";
import type { SessionStatus } from "../../src/core/types";
import { cn } from "../lib/utils";
import { ALERT_STATUSES, STATUS_META } from "../lib/view";
import { ToggleChip } from "./ui/toggle-chip";

const toggled = (list: SessionStatus[], s: SessionStatus): SessionStatus[] => (list.includes(s) ? list.filter((x) => x !== s) : [...list, s]);

export const Card = ({ children }: { children: ReactNode }) => <div className="flex flex-col gap-6 rounded-xl border bg-card p-5">{children}</div>;

export interface RowIds {
  controlId: string;
  labelId: string;
  descriptionId: string;
}

/**
 * One setting: its name and what it does lead, the control trails. A switch is small enough to stay beside the text
 * at any width (aligned with the name); a group control (`group`) is wider, so it wraps under the text when narrow.
 */
export function SettingRow({ title, description, group = false, children }: { title: string; description: ReactNode; group?: boolean; children(ids: RowIds): ReactNode }) {
  const base = useId();
  const ids = { controlId: `${base}-control`, labelId: `${base}-label`, descriptionId: `${base}-description` };
  return (
    <div className={cn("flex justify-between gap-x-6", group ? "flex-wrap items-center gap-y-3" : "items-start [&>[role=switch]]:-mt-0.5")}>
      <div className={cn("min-w-0 flex-1", group && "basis-60")}>
        {group ? (
          <span id={ids.labelId} className="text-sm font-medium">
            {title}
          </span>
        ) : (
          <label htmlFor={ids.controlId} id={ids.labelId} className="cursor-pointer text-sm font-medium">
            {title}
          </label>
        )}
        <p id={ids.descriptionId} className="mt-1 text-sm text-pretty text-muted-foreground">
          {description}
        </p>
      </div>
      {children(ids)}
    </div>
  );
}

/** Which statuses notify: at least one stays chosen (switching notifications off is the switch's job). */
export function StatusChips({ title, name, selected, onChange }: { title: string; name: string; selected: SessionStatus[]; onChange(next: SessionStatus[]): void }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-hint`} className="flex flex-col gap-3">
      <div>
        <span id={`${id}-label`} className="text-sm font-medium">
          {title}
        </span>
        <p id={`${id}-hint`} className="mt-1 text-sm text-muted-foreground">
          Choose at least one.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {ALERT_STATUSES.map((s) => {
          const on = selected.includes(s);
          return (
            <ToggleChip key={s} pressed={on} locked={on && selected.length === 1} onPressedChange={() => onChange(toggled(selected, s))} data-setting={`${name}.${s}`}>
              {STATUS_META[s].label}
            </ToggleChip>
          );
        })}
      </div>
    </div>
  );
}
