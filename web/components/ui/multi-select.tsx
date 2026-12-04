import { Check, ChevronDown } from "lucide-react";
import { useId, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { cn } from "../../lib/utils";

export interface MultiSelectOption {
  value: string;
  label: string;
  /** Shown under the label and as its tooltip, e.g. a full path. */
  hint?: string;
}

interface Props {
  label: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange(next: string[]): void;
  /** Start with the list open (server-rendered tests). */
  defaultOpen?: boolean;
}

/** What the trigger shows after its label: "All", the one chosen label, or "N selected". */
export function selectionSummary(options: MultiSelectOption[], selected: string[]): string {
  if (selected.length === 0) return "All";
  if (selected.length === 1) return options.find((o) => o.value === selected[0])?.label ?? "1 selected";
  return `${selected.length} selected`;
}

/**
 * A dropdown of toggleable options (a disclosure, like Send to). Arrow keys move between options,
 * Esc closes and returns focus to the trigger, and focus leaving the control closes it.
 */
export function MultiSelect({ label, options, selected, onChange, defaultOpen = false }: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const active = selected.length > 0;

  const toggle = (value: string) => onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  const rows = () => [...(root.current?.querySelectorAll<HTMLElement>("[data-option]") ?? [])];
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && open) {
      e.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (!open) return setOpen(true);
    const list = rows();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? Math.min(at + 1, list.length - 1) : Math.max(at - 1, 0);
    list[next]?.focus();
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
  };

  return (
    <div ref={root} className="relative" onKeyDown={onKeyDown} onBlur={onBlur} data-multi-select={label}>
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
        className={cn(
          "inline-flex h-8 max-w-64 items-center gap-1.5 rounded-full border border-input bg-card ps-3 pe-2 text-sm transition-[color,background-color,border-color] duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          active && "border-foreground",
        )}
      >
        <span className="text-muted-foreground">{label}</span>
        <span className="truncate font-medium">{selectionSummary(options, selected)}</span>
        <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0 text-muted-foreground motion-safe:transition-[rotate] motion-safe:duration-150 motion-safe:ease-out", open && "rotate-180")} />
      </button>
      {open ? (
        <div
          id={listId}
          role="group"
          aria-label={label}
          className="absolute start-0 top-full z-30 mt-1 flex max-h-72 w-max max-w-80 min-w-56 flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-lg border bg-card p-1 shadow-lg"
        >
          {options.map((o) => {
            const on = selected.includes(o.value);
            return (
              <button
                key={o.value}
                type="button"
                aria-pressed={on}
                title={o.hint}
                onClick={() => toggle(o.value)}
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-start text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                data-option={o.value}
              >
                <span
                  aria-hidden="true"
                  className={cn("flex size-4 shrink-0 items-center justify-center rounded-[4px] border", on ? "border-foreground bg-foreground text-background" : "bg-card")}
                >
                  {on ? <Check className="size-3" strokeWidth={3} /> : null}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{o.label}</span>
                  {o.hint ? <span className="truncate text-xs text-muted-foreground">{o.hint}</span> : null}
                </span>
              </button>
            );
          })}
          {active ? (
            <button
              type="button"
              onClick={() => onChange([])}
              className="mt-0.5 rounded-sm border-t px-2 py-1.5 text-start text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              Clear {label.toLowerCase()}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
