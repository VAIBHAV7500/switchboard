import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Distance from the bottom within which new content is followed. */
export const PIN_THRESHOLD = 48;
/** Whether the reader is close enough to the bottom to follow new content. */
export const atBottom = (m: { scrollHeight: number; scrollTop: number; clientHeight: number }, threshold = PIN_THRESHOLD) => m.scrollHeight - m.scrollTop - m.clientHeight <= threshold;
/** Time to treat a resize as a consequence of a click. */
export const USER_RESIZE_MS = 1000;
export type GrowthAction = "follow" | "recheck" | "stay";
/** Choose how to respond to content growth. */
export function onGrowth(pinned: boolean, msSinceClick: number): GrowthAction {
  return msSinceClick < USER_RESIZE_MS ? "recheck" : pinned ? "follow" : "stay";
}
/** Find the nearest vertically scrolling ancestor. */
export function scrollerOf(el: HTMLElement | null): HTMLElement | undefined {
  if (typeof getComputedStyle === "undefined") return undefined;
  for (let node = el?.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return undefined;
}

/** Scroll position that places the target near the top of its scroller. */
export function scrollTopToReveal(scrollerTop: number, scrollerRectTop: number, targetRectTop: number, margin = 16): number {
  return Math.max(0, scrollerTop + (targetRectTop - scrollerRectTop) - margin);
}

/** Reveal an element without moving ancestors outside its nearest scroller. */
export function revealInScroller(el: HTMLElement): void {
  const scroller = scrollerOf(el);
  if (scroller) {
    scroller.scrollTop = scrollTopToReveal(scroller.scrollTop, scroller.getBoundingClientRect().top, el.getBoundingClientRect().top);
  } else {
    el.scrollIntoView({ block: "start" });
  }
}

/** Follow new content while the reader stays at the bottom. */
export function useStickToBottom(contentRef: RefObject<HTMLElement | null>, footerRef: RefObject<HTMLElement | null>, resetKey: string): { pinned: boolean; jumpToLatest(): void } {
  const pinnedRef = useRef(true);
  const lastClickRef = useRef(0);
  const [pinned, setPinned] = useState(true);
  const setPin = useCallback((value: boolean) => {
    if (pinnedRef.current !== value) {
      pinnedRef.current = value;
      setPinned(value);
    }
  }, []);
  const jumpToLatest = useCallback(() => {
    setPin(true);
    const scroller = scrollerOf(contentRef.current);
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [contentRef, setPin]);

  useLayoutEffect(() => {
    setPin(true);
    const scroller = scrollerOf(contentRef.current);
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [resetKey]);

  useEffect(() => {
    const handler = (event: Event) => {
      const scroller = scrollerOf(contentRef.current);
      if (scroller && event.target === scroller) setPin(atBottom(scroller));
    };
    document.addEventListener("scroll", handler, true);
    return () => document.removeEventListener("scroll", handler, true);
  }, [contentRef, setPin]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const handler = () => { lastClickRef.current = Date.now(); };
    content.addEventListener("click", handler, true);
    return () => content.removeEventListener("click", handler, true);
  }, [contentRef]);

  useEffect(() => {
    const content = contentRef.current;
    const footer = footerRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const scroller = scrollerOf(contentRef.current);
      if (!scroller) return;
      if (footer && entries.some((entry) => entry.target === footer)) scroller.style.scrollPaddingBlockEnd = `${footer.offsetHeight}px`;
      if (entries.some((entry) => entry.target === content)) {
        const action = onGrowth(pinnedRef.current, Date.now() - lastClickRef.current);
        if (action === "follow") scroller.scrollTop = scroller.scrollHeight;
        else if (action === "recheck") setPin(atBottom(scroller));
      }
    });
    observer.observe(content);
    if (footer) observer.observe(footer);
    return () => observer.disconnect();
  }, [contentRef, footerRef, setPin]);

  return { pinned, jumpToLatest };
}
