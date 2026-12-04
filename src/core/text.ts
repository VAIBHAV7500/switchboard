/** Truncate text with an ellipsis when it exceeds the limit. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Flatten whitespace; callers can preserve the transcript's undefined-for-empty convention. */
export function oneLine(text: string | undefined, max?: number): string;
export function oneLine(text: string | undefined, max: number, emptyUndefined: true): string | undefined;
export function oneLine(text: string | undefined, max = 160, emptyUndefined = false): string | undefined {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return emptyUndefined && !flat ? undefined : clip(flat, max);
}
