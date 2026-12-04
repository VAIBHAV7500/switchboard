import { useEffect, useState, type RefObject } from "react";

export interface Fullscreen {
  /** The browser can show an element full screen (false before mounting, and where it can't). */
  supported: boolean;
  /** This element is the one shown full screen. */
  active: boolean;
  toggle(): void;
}

/**
 * Shows `ref`'s element full screen with the Fullscreen API, not a CSS overlay: `position: fixed` is trapped by the
 * session modal's transform. Esc (the browser's own) exits; so does unmounting. A refused request changes nothing.
 */
export function useFullscreen(ref: RefObject<HTMLElement | null>): Fullscreen {
  const [supported, setSupported] = useState(false);
  const [active, setActive] = useState(false);
  useEffect(() => {
    const el = ref.current;
    setSupported(document.fullscreenEnabled === true);
    const sync = () => setActive(el !== null && document.fullscreenElement === el);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      if (el && document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
    };
  }, [ref]);
  const toggle = () => {
    const el = ref.current;
    if (!el) return;
    void (document.fullscreenElement === el ? document.exitFullscreen() : el.requestFullscreen()).catch(() => {});
  };
  return { supported, active, toggle };
}
