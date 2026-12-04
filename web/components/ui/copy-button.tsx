import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { copyMessage, copyText, type CopyResult } from "../../lib/clipboard";
import { cn } from "../../lib/utils";
import { Button } from "./button";
import { iconHidden, iconLayer, iconShown } from "./icon-swap";

/** How long the check stays; a failure's hint stays three times as long, since it has to be read. */
const SHOWN_MS = 2000;

/**
 * A 24px icon button that copies `text` (named "Copy the {what}"). The icon turns into a check for 2s; when copying
 * fails, the button says how to copy by hand. Its status sits before it, so put both in a flex row.
 */
export function CopyButton({ text, what, className }: { text: string; what: string; className?: string }) {
  const [result, setResult] = useState<CopyResult>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    const next = await copyText(text);
    setResult(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(undefined), next === "copied" ? SHOWN_MS : SHOWN_MS * 3);
  };
  const copied = result === "copied";
  return (
    <>
      <span role="status" className={result && !copied ? "min-w-0 text-xs text-muted-foreground" : "sr-only"}>
        {copyMessage(result, what)}
      </span>
      <Button variant="ghost" size="icon-xs" className={className} aria-label={`Copy the ${what}`} title={`Copy the ${what}`} onClick={() => void copy()} data-copy-button={what}>
        <span className="grid place-items-center">
          <Copy aria-hidden="true" className={cn(iconLayer, copied ? iconHidden : iconShown)} />
          <Check aria-hidden="true" className={cn(iconLayer, copied ? iconShown : iconHidden)} />
        </span>
      </Button>
    </>
  );
}
