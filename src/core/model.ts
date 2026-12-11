/** Aliases `claude --model` accepts for the latest model of each family. */
export const MODEL_ALIASES = ["fable", "opus", "sonnet", "haiku"] as const;
/** Effort levels supported by Claude. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

/** Finds the supported family alias in a reported model name. */
export function modelAlias(model: string | undefined): ModelAlias | undefined {
  const normalized = model?.toLowerCase();
  return MODEL_ALIASES.find((alias) => normalized?.includes(alias));
}
