import { describe, expect, test } from "bun:test";
import type { SessionStatus } from "../../src/core/types";
import {
  createSoundPlayer,
  DEFAULT_SOUND_PREFS,
  loadSoundPrefs,
  saveSoundPrefs,
  SOUND_CHOICES,
  SOUND_GAP_MS,
  SOUND_LOCK,
  SOUND_PREFS_KEY,
  soundForChanges,
  soundLabel,
  SOUNDS,
  STALE_MS,
  withSound,
  type AudioLike,
  type LocksLike,
  type SoundName,
  type SoundPrefs,
  type StatusChange,
} from "../../web/lib/sound";
import { at, session } from "../helpers";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v), data };
}
const stored = (value: unknown) => memoryStorage({ [SOUND_PREFS_KEY]: JSON.stringify(value) });

describe("sound choices, saved in this browser", () => {
  test("nothing saved: sounds on; Needs approval, Error and Your turn each have their own sound; Idle and Ended are silent", () => {
    expect(loadSoundPrefs(undefined)).toEqual(DEFAULT_SOUND_PREFS);
    expect(loadSoundPrefs(memoryStorage())).toEqual(DEFAULT_SOUND_PREFS);
    const { enabled, sounds } = DEFAULT_SOUND_PREFS;
    expect(enabled).toBe(true);
    expect(new Set([sounds.needs_approval, sounds.error, sounds.waiting_for_input]).size).toBe(3);
    expect([sounds.idle, sounds.ended]).toEqual(["none", "none"]);
  });

  test("saved choices come back as saved, including sounds off and a status set to No sound", () => {
    const storage = memoryStorage();
    const prefs: SoundPrefs = { enabled: false, sounds: { needs_approval: "bell", error: "none", waiting_for_input: "soft", idle: "ping", ended: "alert" } };
    saveSoundPrefs(storage, prefs);
    expect(loadSoundPrefs(storage)).toEqual(prefs);
  });

  test("anything unknown or missing falls back to its default; statuses that never alert are dropped", () => {
    const prefs = loadSoundPrefs(stored({ enabled: "yes", sounds: { needs_approval: "airhorn", error: "toString", waiting_for_input: "bell", working: "chime" } }));
    expect(prefs.enabled).toBe(DEFAULT_SOUND_PREFS.enabled);
    expect(prefs.sounds).toEqual({ ...DEFAULT_SOUND_PREFS.sounds, waiting_for_input: "bell" });
    expect(loadSoundPrefs(stored({ enabled: false }))).toEqual({ ...DEFAULT_SOUND_PREFS, enabled: false });
    expect(loadSoundPrefs(stored({ enabled: true, sounds: ["chime"] })).sounds).toEqual(DEFAULT_SOUND_PREFS.sounds);
  });

  test("unreadable or blocked storage: defaults, and saving doesn't throw", () => {
    expect(loadSoundPrefs(memoryStorage({ [SOUND_PREFS_KEY]: "{oops" }))).toEqual(DEFAULT_SOUND_PREFS);
    expect(loadSoundPrefs(stored(42))).toEqual(DEFAULT_SOUND_PREFS);
    expect(loadSoundPrefs({ getItem: () => { throw new Error("SecurityError"); }, setItem: () => {} })).toEqual(DEFAULT_SOUND_PREFS);
    expect(() => saveSoundPrefs({ getItem: () => null, setItem: () => { throw new Error("quota"); } }, DEFAULT_SOUND_PREFS)).not.toThrow();
    expect(() => saveSoundPrefs(undefined, DEFAULT_SOUND_PREFS)).not.toThrow();
  });

  test("changing one status's sound leaves the others and the switch alone", () => {
    const next = withSound(DEFAULT_SOUND_PREFS, "idle", "bell");
    expect(next).toEqual({ enabled: true, sounds: { ...DEFAULT_SOUND_PREFS.sounds, idle: "bell" } });
    expect(DEFAULT_SOUND_PREFS.sounds.idle).toBe("none");
  });

  test("the menu offers No sound first, then every sound by name", () => {
    expect(SOUND_CHOICES[0]).toBe("none");
    expect<string[]>(SOUND_CHOICES.slice(1).sort()).toEqual(Object.keys(SOUNDS).sort());
    expect(SOUND_CHOICES.map(soundLabel)).toEqual(["No sound", "Chime", "Ping", "Bell", "Alert", "Soft"]);
  });
});

describe("which sound a batch of session changes plays", () => {
  const NOW = Date.parse(at(0)) + 5_000;
  const change = (prev: SessionStatus | undefined, status: SessionStatus, over: { statusTs?: string; sessionId?: string } = {}): StatusChange => ({ prev, next: session({ status, statusTs: at(0), ...over }) });
  const play = (changes: StatusChange[], prefs: SoundPrefs = DEFAULT_SOUND_PREFS, now = NOW) => soundForChanges(changes, prefs, now);

  test("a session that just started to need you plays that status's sound", () => {
    expect(play([change("working", "needs_approval")])).toBe("chime");
    expect(play([change("working", "waiting_for_input")])).toBe("ping");
    expect(play([change("working", "error")])).toBe("alert");
    expect(play([change(undefined, "needs_approval")])).toBe("chime");
  });

  test("idle and ended play the sound you gave them; by default they're silent", () => {
    expect(play([change("working", "idle")])).toBeUndefined();
    expect(play([change("idle", "ended")])).toBeUndefined();
    const voiced = withSound(withSound(DEFAULT_SOUND_PREFS, "idle", "soft"), "ended", "bell");
    expect(play([change("working", "idle")], voiced)).toBe("soft");
    expect(play([change("idle", "ended")], voiced)).toBe("bell");
  });

  test("sounds off: nothing plays", () => {
    expect(play([change("working", "needs_approval")], { ...DEFAULT_SOUND_PREFS, enabled: false })).toBeUndefined();
  });

  test("no change, an old change (a restart's backfill), or a status that doesn't alert: nothing plays", () => {
    expect(play([])).toBeUndefined();
    expect(play([change("needs_approval", "needs_approval")])).toBeUndefined();
    expect(play([change("working", "needs_approval")], DEFAULT_SOUND_PREFS, Date.parse(at(0)) + 61_000)).toBeUndefined();
    expect(play([change("waiting_for_input", "working"), change("idle", "compacting")])).toBeUndefined();
  });

  test("several at once play one sound, the most urgent status's; a silenced status gives way to the next", () => {
    const batch = [change("working", "waiting_for_input", { sessionId: "a" }), change("working", "needs_approval", { sessionId: "b" }), change("working", "error", { sessionId: "c" })];
    expect(play(batch)).toBe("chime");
    expect(play(batch, withSound(DEFAULT_SOUND_PREFS, "needs_approval", "none"))).toBe("alert");
    expect(play([change("needs_approval", "needs_approval", { sessionId: "b" }), change("working", "waiting_for_input")])).toBe("ping");
  });
});

interface Played {
  freq: number;
  wave: string;
  at: number;
  peak: number;
  toSpeakers: boolean;
}

/** A Web Audio context that records each tone it would play. */
function fakeAudio(initial: "running" | "suspended" = "running") {
  const played: Played[] = [];
  const wake: Array<() => void> = [];
  const ctx: AudioLike & { state: string } = {
    state: initial,
    currentTime: 5,
    destination: "speakers",
    resume: () =>
      new Promise<void>((resolve) =>
        wake.push(() => {
          ctx.state = "running";
          resolve();
        }),
      ),
    createOscillator() {
      const osc = {
        type: "sine" as OscillatorType,
        frequency: { value: 0 },
        out: undefined as { peak: number; out: unknown } | undefined,
        connect: (to: unknown) => void (osc.out = to as typeof osc.out),
        start: (t: number) => void played.push({ freq: osc.frequency.value, wave: osc.type, at: t, peak: osc.out?.peak ?? 0, toSpeakers: osc.out?.out === "speakers" }),
        stop: () => {},
      };
      return osc;
    },
    createGain() {
      const amp = { peak: 0, out: undefined as unknown, gain: { setValueAtTime: () => {}, linearRampToValueAtTime: (v: number) => void (amp.peak = v), exponentialRampToValueAtTime: () => {} }, connect: (to: unknown) => void (amp.out = to) };
      return amp;
    },
  };
  return { ctx, played, wakeUp: () => wake.splice(0).forEach((w) => w()) };
}

/** Web Locks with a queue that the test grants. */
function fakeLocks() {
  const waiting: Array<() => Promise<void>> = [];
  const names: string[] = [];
  const locks: LocksLike = {
    request: (name, callback) => {
      names.push(name);
      waiting.push(callback);
      return new Promise(() => {});
    },
  };
  return { locks, names, grant: () => void waiting.shift()?.() };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const notesOf = (name: SoundName) => SOUNDS[name].notes.map((n) => ({ freq: n.freq, wave: n.wave, peak: n.gain }));
const heard = (played: Played[]) => played.map(({ freq, wave, peak }) => ({ freq, wave, peak }));

describe("playing sounds", () => {
  test("each sound is its own set of tones, quiet enough not to clip", () => {
    const shapes = Object.values(SOUNDS).map((s) => JSON.stringify(s.notes));
    expect(new Set(shapes).size).toBe(shapes.length);
    for (const s of Object.values(SOUNDS)) expect(s.notes.reduce((sum, n) => sum + n.gain, 0)).toBeLessThanOrEqual(1);
  });

  test("a preview plays every tone of the chosen sound, through the speakers, just after now", () => {
    const audio = fakeAudio();
    const player = createSoundPlayer({ makeContext: () => audio.ctx, locks: undefined });
    player.play("chime");
    expect(heard(audio.played)).toEqual(notesOf("chime"));
    expect(audio.played.every((p) => p.toSpeakers && p.at > audio.ctx.currentTime)).toBe(true);
    player.play("bell");
    expect(heard(audio.played.slice(2))).toEqual(notesOf("bell"));
  });

  test("the audio is made once, on first use, and not at all before", () => {
    let made = 0;
    const audio = fakeAudio();
    const player = createSoundPlayer({ makeContext: () => (made++, audio.ctx), locks: undefined });
    expect(made).toBe(0);
    player.alert("chime");
    expect(made).toBe(0);
    player.unlock();
    player.play("ping");
    player.play("ping");
    expect(made).toBe(1);
  });

  test("no Web Audio, or a browser that refuses to make it: silent, never throws", () => {
    for (const makeContext of [() => undefined, () => { throw new Error("NotSupportedError"); }]) {
      const player = createSoundPlayer({ makeContext, locks: undefined });
      expect(() => (player.unlock(), player.play("chime"), player.alert("ping"))).not.toThrow();
    }
  });

  test("a tab you haven't clicked or typed in yet stays silent for session changes", () => {
    const audio = fakeAudio();
    const player = createSoundPlayer({ makeContext: () => audio.ctx, locks: undefined });
    player.alert("chime");
    expect(audio.played).toEqual([]);
    player.unlock();
    player.alert("chime");
    expect(heard(audio.played)).toEqual(notesOf("chime"));
  });

  test("audio the browser started asleep is woken; a sound plays if it wakes at once, and is dropped if it wakes late", async () => {
    let t = 0;
    const audio = fakeAudio("suspended");
    const player = createSoundPlayer({ makeContext: () => audio.ctx, locks: undefined, now: () => t });
    player.play("ping");
    audio.wakeUp();
    await flush();
    expect(heard(audio.played)).toEqual(notesOf("ping"));

    const late = fakeAudio("suspended");
    const later = createSoundPlayer({ makeContext: () => late.ctx, locks: undefined, now: () => t });
    later.unlock();
    later.alert("chime");
    t += STALE_MS + 1;
    late.wakeUp();
    await flush();
    expect(late.played).toEqual([]);
  });

  test("with several tabs, only the one holding the lock plays session changes; it asks for the lock once", async () => {
    const audio = fakeAudio();
    const { locks, names, grant } = fakeLocks();
    const player = createSoundPlayer({ makeContext: () => audio.ctx, locks });
    player.unlock();
    player.unlock();
    expect(names).toEqual([SOUND_LOCK]);
    player.alert("chime");
    expect(audio.played).toEqual([]);
    grant();
    player.alert("chime");
    expect(heard(audio.played)).toEqual(notesOf("chime"));
  });

  test("a tab still waiting for the lock can preview sounds", () => {
    const audio = fakeAudio();
    const player = createSoundPlayer({ makeContext: () => audio.ctx, locks: fakeLocks().locks });
    player.play("soft");
    expect(heard(audio.played)).toEqual(notesOf("soft"));
  });

  test("if the lock can't be had (blocked), this tab plays rather than none", async () => {
    const audio = fakeAudio();
    const player = createSoundPlayer({ makeContext: () => audio.ctx, locks: { request: () => Promise.reject(new Error("SecurityError")) } });
    player.unlock();
    await flush();
    player.alert("ping");
    expect(heard(audio.played)).toEqual(notesOf("ping"));
  });

  test("a burst of session changes plays once; the next plays after the gap; previews ignore the gap", () => {
    let t = 0;
    const audio = fakeAudio();
    const player = createSoundPlayer({ makeContext: () => audio.ctx, locks: undefined, now: () => t });
    player.unlock();
    player.alert("ping");
    t += SOUND_GAP_MS - 1;
    player.alert("chime");
    expect(heard(audio.played)).toEqual(notesOf("ping"));
    player.play("bell");
    expect(heard(audio.played.slice(1))).toEqual(notesOf("bell"));
    t += 1;
    player.alert("chime");
    expect(heard(audio.played.slice(1 + notesOf("bell").length))).toEqual(notesOf("chime"));
  });
});
