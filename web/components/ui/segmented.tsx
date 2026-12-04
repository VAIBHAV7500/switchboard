import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
}

interface Props<T extends string> extends Pick<HTMLAttributes<HTMLDivElement>, "aria-labelledby" | "aria-describedby"> {
  /** The radios' shared name; also prefixes each option's `data-setting`. */
  name: string;
  value: T;
  options: SegmentedOption<T>[];
  onChange(value: T): void;
}

/**
 * Pick one of a few options, drawn as a pill of segments. Each segment is a native radio (visually hidden) inside
 * its label, so arrow keys move the choice and the browser reports it as a radio group, with no key handling here.
 */
export function Segmented<T extends string>({ name, value, options, onChange, ...aria }: Props<T>) {
  return (
    <div role="radiogroup" {...aria} className="inline-flex shrink-0 rounded-full border bg-card p-0.5" data-segmented={name}>
      {options.map((o) => {
        const checked = o.value === value;
        return (
          <label
            key={o.value}
            className={cn(
              "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full ps-2.5 pe-3 text-sm font-medium whitespace-nowrap transition-[color,background-color] duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring [&_svg]:size-4",
              checked ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <input type="radio" className="sr-only" name={name} value={o.value} checked={checked} onChange={() => onChange(o.value)} data-setting={`${name}.${o.value}`} />
            {o.icon}
            {o.label}
          </label>
        );
      })}
    </div>
  );
}
