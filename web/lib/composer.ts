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
