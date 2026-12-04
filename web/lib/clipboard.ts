/** What a Copy button did: copied, or why it couldn't (no Clipboard API on this page, or the browser refused). */
export type CopyResult = "copied" | "unavailable" | "failed";

interface ClipboardWriter {
  writeText(text: string): Promise<void>;
}

/** Copies `text` to the clipboard. Never throws, so a button only has to show the result. */
export async function copyText(text: string, clipboard: ClipboardWriter | undefined = globalThis.navigator?.clipboard): Promise<CopyResult> {
  if (!clipboard) return "unavailable";
  try {
    await clipboard.writeText(text);
    return "copied";
  } catch {
    return "failed";
  }
}

/** What a screen reader hears after a click (and, when copying fails, what everyone sees). */
export function copyMessage(result: CopyResult | undefined, what: string): string {
  if (result === "copied") return `Copied the ${what}.`;
  if (result === "unavailable") return `Copying isn't available here; select the ${what} instead.`;
  if (result === "failed") return `Couldn't copy the ${what}; select it instead.`;
  return "";
}
