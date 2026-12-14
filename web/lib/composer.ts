import type { SkillItem } from "./api";

/** What's typed after "/" while the message is still only a command name: Claude Code opens its menu just there. */
export function slashQuery(text: string): string | undefined {
  return text.match(/^\/(\S*)$/)?.[1];
}

/**
 * The commands for `query`, best first: the exact name, then names that start with it, names with a part
 * (after ":", "-" or "_") that does, names that contain it, and last those whose description mentions it.
 */
export function matchSkills(skills: SkillItem[], query: string): SkillItem[] {
  const q = query.toLowerCase();
  const rank = (s: SkillItem): number => {
    const name = s.name.toLowerCase();
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.split(/[:_-]/).some((part) => part.startsWith(q))) return 2;
    if (name.includes(q)) return 3;
    return s.description?.toLowerCase().includes(q) ? 4 : -1;
  };
  return skills
    .map((s) => ({ s, r: rank(s) }))
    .filter((m) => m.r >= 0)
    .sort((a, b) => a.r - b.r || a.s.name.localeCompare(b.s.name))
    .map((m) => m.s);
}

/** "512 B", "12 KB", "3.4 MB". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Image references use stable draft numbers until the message is sent. */
export const imageToken = (n: number): string => `[Image #${n}]`;

/** Replace a selection with spaced image tokens and return the new caret position. */
export function insertTokens(text: string, start: number, end: number, tokens: string[]): { text: string; caret: number } {
  if (!tokens.length) return { text, caret: start };
  const insertion = `${start && !/\s/.test(text[start - 1]!) ? " " : ""}${tokens.join(" ")} `;
  return { text: text.slice(0, start) + insertion + text.slice(end), caret: start + insertion.length };
}

/** Remove every occurrence of an image reference and an adjacent space. */
export function removeToken(text: string, n: number): string {
  return text.replace(new RegExp(` ?\\[Image #${n}\\] ?`, "g"), (match, offset: number) => match.startsWith(" ") && match.endsWith(" ") && offset > 0 ? " " : "");
}

/** Map stable draft image numbers to their positions in the attachment list. */
export function positionalText(text: string, numbers: number[]): string {
  return text.replace(/\[Image #(\d+)\]/g, (token, n: string) => {
    const index = numbers.indexOf(Number(n));
    return index < 0 ? token : imageToken(index + 1);
  });
}
