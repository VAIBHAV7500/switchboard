/** The user-visible pieces of a prompt, with large pasted text kept separate. */
export type PromptPart = { type: "text"; text: string } | { type: "paste"; text: string; lines: number };

const blocks = /<(pasted_content|system-reminder|task-notification)\b[^>]*>([\s\S]*?)<\/\1\b[^>]*>/g;

function notificationTitle(content: string): string {
  const field = (name: string) => content.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`))?.[1]?.replace(/\s+/g, " ").trim();
  const summary = field("summary");
  const status = field("status");
  return summary ? `Background task: ${summary}` : status ? `Background task ${status}` : "Background task";
}

/** Split a prompt into display text and pasted blocks, omitting internal reminders. */
export function promptParts(prompt: string): PromptPart[] {
  const parts: PromptPart[] = [];
  let end = 0;
  const addText = (text: string) => {
    if (!text) return;
    const previous = parts[parts.length - 1];
    if (previous?.type === "text") previous.text += text;
    else parts.push({ type: "text", text });
  };
  for (const match of prompt.matchAll(blocks)) {
    addText(prompt.slice(end, match.index));
    const content = match[2]!;
    if (match[1] === "pasted_content") {
      const text = content.replace(/^\n/, "").replace(/\n$/, "");
      parts.push({ type: "paste", text, lines: text ? text.split("\n").length : 0 });
    }
    else if (match[1] === "task-notification") addText(notificationTitle(content));
    end = match.index! + match[0].length;
  }
  addText(prompt.slice(end));
  return parts;
}

/** Summarize a prompt for display with pasted blocks replaced by line counts. */
export function promptTitle(prompt: string): string {
  return promptParts(prompt).map((part) => part.type === "paste" ? `[Pasted text +${part.lines} lines]` : part.text).join("").replace(/\s+/g, " ").trim();
}
