import { useEffect, useLayoutEffect, useRef } from "react";

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** Exclude controls that cannot receive focus, including those hidden by an ancestor. */
export function canFocusInPanel(element: HTMLElement): boolean {
  if (element.matches(":disabled, [tabindex='-1'], input[type='hidden']") || element.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  if (typeof element.checkVisibility === "function") return element.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true });
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  return true;
}

/**
 * Esc closes the open panel or dialog, Tab stays inside it, and focus returns to where it was opened
 * from. Keys inside the terminal are left alone: Claude uses Esc and Tab itself (Ctrl+] leaves it).
 */
export function usePanelFocus(key: string | undefined, close: () => void, returnSelector: string | undefined) {
  const closeRef = useRef(close);
  const returnRef = useRef(returnSelector);
  useLayoutEffect(() => {
    closeRef.current = close;
    returnRef.current = returnSelector;
  });
  useEffect(() => {
    if (!key) return;
    const back = returnRef.current;
    const panel = document.querySelector<HTMLElement>("[data-panel]");
    // A panel that opens with its terminal already open (after a launch) focuses the terminal, so typing continues there.
    const initial = ["[data-autofocus]", "[data-terminal] textarea", "[data-close]"]
      .flatMap((selector) => [...(panel?.querySelectorAll<HTMLElement>(selector) ?? [])])
      .find(canFocusInPanel);
    initial?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest("[data-terminal]")) return;
      if (e.key === "Escape") return closeRef.current();
      // Looked up per key: the panel element can be remounted while the same panel stays open.
      const current = document.querySelector<HTMLElement>("[data-panel]");
      if (e.key !== "Tab" || !current) return;
      const items = [...current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(canFocusInPanel);
      const first = items[0];
      const last = items.at(-1);
      if (!first) return e.preventDefault();
      // Focus can end up outside the modal (e.g. on <body> after a focused element unmounts): bring it back in.
      if (!current.contains(document.activeElement)) (e.preventDefault(), (e.shiftKey ? last : first)?.focus());
      else if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last?.focus());
      else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first?.focus());
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (back) document.querySelector<HTMLElement>(back)?.focus();
    };
  }, [key]);
}

