import { inputText, readableText, revealInvisible } from "./presentation";

/** Extract all plan review fields without hiding unfamiliar input. */
export function planOf(input: unknown): { plan: string; extras: Record<string, unknown>; planFilePath?: unknown } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { plan: "", extras: {} };
  const { plan, planFilePath, ...extras } = input as Record<string, unknown>;
  return { plan: typeof plan === "string" ? plan : "", extras, ...(planFilePath !== undefined ? { planFilePath } : {}) };
}

/** Exactly the review text shown in chat, including every additional field. */
export function planText(input: unknown): string {
  const { plan, extras, planFilePath } = planOf(input);
  return [revealInvisible(readableText(plan, { keepLinks: true })), ...(planFilePath !== undefined ? [`Plan file: ${revealInvisible(inputText(planFilePath))}`] : []), ...Object.entries(extras).map(([key, value]) => `${revealInvisible(key)}: ${revealInvisible(inputText(value))}`)].filter(Boolean).join("\n\n");
}

export function planReadable(input: unknown): boolean {
  const { plan } = planOf(input);
  return !!readableText(plan, { keepLinks: true });
}
