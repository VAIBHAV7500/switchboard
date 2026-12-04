/**
 * Cards slide to their new column when a session changes stage (View Transitions API).
 * - Only stage or lane changes animate, at most one at a time.
 * - No animation when the browser lacks the API, the user prefers reduced motion, or the tab is hidden.
 * - Updates that arrive while a transition waits for its callback run inside it, in order, so a later
 *   state is never overwritten by the earlier one the transition carries.
 */
import { flushSync } from "react-dom";

interface TransitionLike {
  finished: Promise<unknown>;
}

export interface MotionEnv {
  doc: { visibilityState: string; startViewTransition?: (update: () => void) => TransitionLike };
  reducedMotion(): boolean;
  /** Commit React state synchronously, so the transition captures the new layout. */
  sync(update: () => void): void;
  setTimer(run: () => void, ms: number): void;
}

/** If the browser never runs the transition's callback, apply the waiting updates anyway. */
export const CALLBACK_DEADLINE_MS = 1000;

export function canAnimate(env: MotionEnv): boolean {
  return typeof env.doc.startViewTransition === "function" && !env.reducedMotion() && env.doc.visibilityState === "visible";
}

/** A valid `view-transition-name` per session: other characters (and "_") become `_<hex>_`, so distinct ids never share a name. */
export const transitionName = (sessionId: string): string => `sb-${sessionId.replace(/[^A-Za-z0-9-]/g, (c) => `_${c.codePointAt(0)?.toString(16)}_`)}`;

export type Mover = (update: () => void, animate: boolean) => void;

export function createMover(env: MotionEnv): Mover {
  let waiting: Array<() => void> | undefined;
  /** The batch of the transition in flight, if any. */
  let running: Array<() => void> | undefined;
  const flushWaiting = () => {
    const batch = waiting ?? [];
    waiting = undefined;
    for (const update of batch) update();
  };
  return (update, animate) => {
    if (waiting) {
      waiting.push(update);
      return;
    }
    if (!animate || running !== undefined || !canAnimate(env)) {
      update();
      return;
    }
    const batch = [update];
    waiting = batch;
    running = batch;
    // Only this transition can mark itself finished: a late one never ends a later transition.
    const done = () => {
      if (running === batch) running = undefined;
    };
    try {
      env.doc.startViewTransition?.(() => env.sync(flushWaiting)).finished.then(done, done);
      // Only this transition's own batch: a later transition's updates are left to its own callback.
      env.setTimer(() => {
        if (waiting !== batch) return;
        done();
        env.sync(flushWaiting);
      }, CALLBACK_DEADLINE_MS);
    } catch {
      done();
      flushWaiting();
    }
  };
}

export function browserMotion(): MotionEnv {
  return {
    doc: document as unknown as MotionEnv["doc"],
    reducedMotion: () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
    sync: (update) => flushSync(update),
    setTimer: (run, ms) => void window.setTimeout(run, ms),
  };
}
