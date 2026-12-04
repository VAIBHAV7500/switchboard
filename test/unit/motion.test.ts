import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CALLBACK_DEADLINE_MS, canAnimate, createMover, transitionName, type MotionEnv } from "../../web/lib/motion";

describe("overlay enter motion (web/styles.css)", () => {
  const css = readFileSync(join(import.meta.dir, "..", "..", "web", "styles.css"), "utf8");
  const gateStart = css.indexOf("@media (prefers-reduced-motion: no-preference)");
  const gate = css.slice(gateStart, css.indexOf("\n}\n", gateStart));
  const outsideGate = css.replace(gate, "");

  test("everyone gets the fade: backdrop 250ms, panel and dialog 350ms on the shared curve", () => {
    expect(css).toMatch(/\.sb-backdrop \{\s*animation: sb-fade-in 250ms ease-out both;/);
    expect(css).toMatch(/\.sb-drawer,\s*\.sb-modal \{\s*animation: sb-fade-in 350ms cubic-bezier\(0\.2, 0, 0, 1\) both;/);
  });

  test("the slide and the scale run only without a reduced-motion preference", () => {
    expect(gateStart).toBeGreaterThan(-1);
    expect(gate).toContain("animation-name: sb-slide-in;");
    expect(gate).toContain("animation-name: sb-grow-in;");
    expect(outsideGate).not.toMatch(/animation-name: sb-(slide|grow)-in/);
  });

  test("the drawer travels 2.5rem from the right and the dialog grows from 0.98", () => {
    expect(css).toMatch(/@keyframes sb-slide-in \{\s*from \{\s*opacity: 0;\s*translate: 2\.5rem 0;/);
    expect(css).toMatch(/@keyframes sb-grow-in \{\s*from \{\s*opacity: 0;\s*scale: 0\.98;/);
  });

  test("the hidden state lives only in keyframes, so an overlay whose animation never runs stays visible", () => {
    expect(css).not.toMatch(/\.sb-(backdrop|drawer|modal)[^{]*\{[^}]*opacity:\s*0/);
  });
});

/** A fake browser: transitions run their callback when `runCallbacks()` is called, like the next frame would. */
function fakeEnv(opts: { api?: boolean; reduced?: boolean; hidden?: boolean; throws?: boolean } = {}) {
  const callbacks: Array<() => void> = [];
  const finishers: Array<() => void> = [];
  const timers: Array<{ run: () => void; ms: number }> = [];
  let transitions = 0;
  let syncs = 0;
  const env: MotionEnv = {
    doc: {
      visibilityState: opts.hidden ? "hidden" : "visible",
      ...(opts.api === false
        ? {}
        : {
            startViewTransition: (update: () => void) => {
              if (opts.throws) throw new Error("InvalidStateError");
              transitions++;
              callbacks.push(update);
              return { finished: new Promise<void>((resolve) => finishers.push(resolve)) };
            },
          }),
    },
    reducedMotion: () => !!opts.reduced,
    sync: (update) => {
      syncs++;
      update();
    },
    setTimer: (run, ms) => void timers.push({ run, ms }),
  };
  return {
    env,
    runCallbacks: () => callbacks.splice(0).forEach((cb) => cb()),
    finish: async () => {
      finishers.splice(0).forEach((f) => f());
      await Promise.resolve();
      await Promise.resolve();
    },
    fireTimers: () => timers.splice(0).forEach((t) => t.run()),
    timers,
    finishers,
    count: () => ({ transitions, syncs }),
  };
}

describe("canAnimate", () => {
  test("needs the API, motion allowed and a visible tab", () => {
    expect(canAnimate(fakeEnv().env)).toBe(true);
    expect(canAnimate(fakeEnv({ api: false }).env)).toBe(false);
    expect(canAnimate(fakeEnv({ reduced: true }).env)).toBe(false);
    expect(canAnimate(fakeEnv({ hidden: true }).env)).toBe(false);
  });
});

describe("createMover", () => {
  for (const [name, opts] of [
    ["no View Transitions API", { api: false }],
    ["reduced motion", { reduced: true }],
    ["a hidden tab", { hidden: true }],
  ] as const) {
    test(`${name}: the update applies at once, with no transition`, () => {
      const f = fakeEnv(opts);
      const applied: string[] = [];
      createMover(f.env)(() => applied.push("a"), true);
      expect(applied).toEqual(["a"]);
      expect(f.count().transitions).toBe(0);
    });
  }

  test("a move animates: the update runs inside the transition's callback, committed synchronously", () => {
    const f = fakeEnv();
    const applied: string[] = [];
    createMover(f.env)(() => applied.push("move"), true);
    expect(applied).toEqual([]);
    f.runCallbacks();
    expect(applied).toEqual(["move"]);
    expect(f.count()).toEqual({ transitions: 1, syncs: 1 });
  });

  test("updates that aren't moves never animate", () => {
    const f = fakeEnv();
    const applied: string[] = [];
    createMover(f.env)(() => applied.push("tick"), false);
    expect(applied).toEqual(["tick"]);
    expect(f.count().transitions).toBe(0);
  });

  test("updates arriving before the callback runs wait inside it, in arrival order (a later state is never overwritten)", () => {
    const f = fakeEnv();
    const applied: string[] = [];
    const move = createMover(f.env);
    move(() => applied.push("1 move"), true);
    move(() => applied.push("2 tick"), false);
    move(() => applied.push("3 move"), true);
    expect(applied).toEqual([]);
    f.runCallbacks();
    expect(applied).toEqual(["1 move", "2 tick", "3 move"]);
    expect(f.count().transitions).toBe(1);
  });

  test("while a transition is animating, further moves apply directly; once it finishes the next move animates again", async () => {
    const f = fakeEnv();
    const applied: string[] = [];
    const move = createMover(f.env);
    move(() => applied.push("a"), true);
    f.runCallbacks();
    move(() => applied.push("b"), true);
    expect(applied).toEqual(["a", "b"]);
    expect(f.count().transitions).toBe(1);
    await f.finish();
    move(() => applied.push("c"), true);
    expect(f.count().transitions).toBe(2);
  });

  test("if the browser never runs the callback, the waiting updates apply at the deadline and motion resumes", () => {
    const f = fakeEnv();
    const applied: string[] = [];
    const move = createMover(f.env);
    move(() => applied.push("a"), true);
    move(() => applied.push("b"), false);
    expect(f.timers[0]?.ms).toBe(CALLBACK_DEADLINE_MS);
    f.fireTimers();
    expect(applied).toEqual(["a", "b"]);
    f.runCallbacks();
    expect(applied).toEqual(["a", "b"]);
    move(() => applied.push("c"), true);
    expect(f.count().transitions).toBe(2);
  });

  test("an earlier transition's deadline never flushes a later transition's updates early", async () => {
    const f = fakeEnv();
    const applied: string[] = [];
    const move = createMover(f.env);
    move(() => applied.push("1"), true);
    f.runCallbacks();
    await f.finish();
    move(() => applied.push("2"), true);
    const [first] = f.timers.splice(0, 1);
    first?.run();
    expect(applied).toEqual(["1"]);
    f.runCallbacks();
    expect(applied).toEqual(["1", "2"]);
  });

  test("an earlier transition finishing late doesn't end a later one (no overlapping transitions)", async () => {
    const f = fakeEnv();
    const move = createMover(f.env);
    move(() => {}, true);
    f.fireTimers();
    move(() => {}, true);
    expect(f.count().transitions).toBe(2);
    const [firstFinish] = f.finishers.splice(0, 1);
    firstFinish?.();
    await Promise.resolve();
    await Promise.resolve();
    move(() => {}, true);
    expect(f.count().transitions).toBe(2);
  });

  test("a throwing API falls back to applying the update directly", () => {
    const f = fakeEnv({ throws: true });
    const applied: string[] = [];
    const move = createMover(f.env);
    move(() => applied.push("a"), true);
    move(() => applied.push("b"), true);
    expect(applied).toEqual(["a", "b"]);
  });
});

describe("transitionName", () => {
  test("a valid CSS identifier per session: prefixed (ids may start with a digit), other characters escaped", () => {
    expect(transitionName("0f3c-9a")).toBe("sb-0f3c-9a");
    expect(transitionName("a b/c.d")).toBe("sb-a_20_b_2f_c_2e_d");
  });

  test("distinct ids never share a name (duplicates would abort the transition)", () => {
    const ids = ["a.b", "a_b", "a_2e_b", "a-b", "ab"];
    expect(new Set(ids.map(transitionName)).size).toBe(ids.length);
  });
});
