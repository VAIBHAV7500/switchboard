/**
 * Sounds for session changes, so a session that needs you is heard from another tab or app. They're synthesised with
 * the Web Audio API (no audio files). Browsers keep a page silent until you've clicked or typed in it once, so the
 * dashboard wakes its audio then; a sound asked for before that is dropped rather than played late. With several
 * dashboard tabs open, one plays (a Web Lock picks it) so they don't chime together.
 */
import type { SessionState, SessionStatus } from "../../src/core/types";
import { ALERT_STATUSES, isFreshTransition } from "./view";

export type SoundName = "chime" | "ping" | "bell" | "alert" | "soft";
export type SoundChoice = SoundName | "none";

interface Note {
  freq: number;
  /** Seconds after the sound starts. */
  at: number;
  /** Seconds it rings before fading out. */
  dur: number;
  wave: OscillatorType;
  /** Peak loudness, 0–1. */
  gain: number;
}

export const SOUNDS: Record<SoundName, { label: string; notes: Note[] }> = {
  chime: {
    label: "Chime",
    notes: [
      { freq: 659.25, at: 0, dur: 0.35, wave: "sine", gain: 0.22 },
      { freq: 987.77, at: 0.12, dur: 0.5, wave: "sine", gain: 0.22 },
    ],
  },
  ping: { label: "Ping", notes: [{ freq: 1318.51, at: 0, dur: 0.3, wave: "sine", gain: 0.2 }] },
  bell: {
    label: "Bell",
    notes: [
      { freq: 783.99, at: 0, dur: 1.2, wave: "sine", gain: 0.22 },
      { freq: 1567.98, at: 0, dur: 0.8, wave: "sine", gain: 0.08 },
      { freq: 2351.97, at: 0, dur: 0.4, wave: "sine", gain: 0.04 },
    ],
  },
  alert: {
    label: "Alert",
    notes: [
      { freq: 440, at: 0, dur: 0.14, wave: "triangle", gain: 0.3 },
      { freq: 440, at: 0.2, dur: 0.14, wave: "triangle", gain: 0.3 },
    ],
  },
  soft: {
    label: "Soft",
    notes: [
      { freq: 987.77, at: 0, dur: 0.25, wave: "sine", gain: 0.16 },
      { freq: 659.25, at: 0.14, dur: 0.4, wave: "sine", gain: 0.16 },
    ],
  },
};

/** What the Settings menus offer, in order. */
export const SOUND_CHOICES: SoundChoice[] = ["none", "chime", "ping", "bell", "alert", "soft"];
export const soundLabel = (c: SoundChoice) => (c === "none" ? "No sound" : SOUNDS[c].label);
const isSoundChoice = (v: unknown): v is SoundChoice => typeof v === "string" && (SOUND_CHOICES as string[]).includes(v);

export interface SoundPrefs {
  enabled: boolean;
  /** The sound each alert status plays; a status left out plays none. */
  sounds: Partial<Record<SessionStatus, SoundChoice>>;
}

export const SOUND_PREFS_KEY = "sb.sounds";
export const DEFAULT_SOUND_PREFS: SoundPrefs = { enabled: true, sounds: { needs_approval: "chime", error: "alert", waiting_for_input: "ping", idle: "none", ended: "none" } };

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Stored choices, with anything missing or unknown replaced by its default. */
export function loadSoundPrefs(storage: KeyValueStore | undefined): SoundPrefs {
  try {
    const parsed = JSON.parse(storage?.getItem(SOUND_PREFS_KEY) ?? "null") as { enabled?: unknown; sounds?: Record<string, unknown> } | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_SOUND_PREFS;
    const stored = parsed.sounds && typeof parsed.sounds === "object" ? parsed.sounds : {};
    const sounds: SoundPrefs["sounds"] = {};
    for (const s of ALERT_STATUSES) {
      const choice = stored[s];
      sounds[s] = isSoundChoice(choice) ? choice : (DEFAULT_SOUND_PREFS.sounds[s] ?? "none");
    }
    return { enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_SOUND_PREFS.enabled, sounds };
  } catch {
    return DEFAULT_SOUND_PREFS;
  }
}

/** The same choices with one status's sound changed. */
export const withSound = (prefs: SoundPrefs, status: SessionStatus, choice: SoundChoice): SoundPrefs => ({ ...prefs, sounds: { ...prefs.sounds, [status]: choice } });

export function saveSoundPrefs(storage: KeyValueStore | undefined, prefs: SoundPrefs): void {
  try {
    storage?.setItem(SOUND_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // storage unavailable (private mode); the choice lasts for this page only
  }
}

export interface StatusChange {
  prev: SessionStatus | undefined;
  next: SessionState;
}

/**
 * One sound for a batch of session changes, however many changed: the most urgent status (the board's order) that
 * was freshly entered and has a sound. Uses the notifications' rule, so a restart's backfill stays quiet.
 */
export function soundForChanges(changes: StatusChange[], prefs: SoundPrefs, nowMs: number): SoundName | undefined {
  if (!prefs.enabled) return undefined;
  const voiced = ALERT_STATUSES.filter((s) => (prefs.sounds[s] ?? "none") !== "none");
  const entered = new Set(changes.filter((c) => isFreshTransition(c.prev, c.next, voiced, nowMs)).map((c) => c.next.status));
  const top = voiced.find((s) => entered.has(s));
  const choice = top && prefs.sounds[top];
  return choice && choice !== "none" ? choice : undefined;
}

/** The parts of the Web Audio API used here, so tests can pass a fake. */
interface ParamLike {
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
  exponentialRampToValueAtTime(value: number, time: number): unknown;
}
interface NodeLike {
  connect(to: never): unknown;
}
export interface AudioLike {
  readonly state: string;
  readonly currentTime: number;
  readonly destination: unknown;
  resume(): Promise<void>;
  createOscillator(): NodeLike & { type: OscillatorType; frequency: { value: number }; start(time: number): void; stop(time: number): void };
  createGain(): NodeLike & { gain: ParamLike };
}
export interface LocksLike {
  request(name: string, callback: () => Promise<void>): Promise<unknown>;
}

/** Between sounds for session changes, so a burst of changes plays once. */
export const SOUND_GAP_MS = 2000;
/** A sound waiting for the audio to wake is dropped if it would start later than this. */
export const STALE_MS = 1000;
export const SOUND_LOCK = "sb.sound";
const ATTACK_S = 0.01;
const LEAD_S = 0.02;

export interface SoundPlayer {
  /** On a click or key press: wakes the audio, and joins the queue for the one tab that plays session sounds. */
  unlock(): void;
  /** Plays at once (a Settings preview, from a click). */
  play(name: SoundName): void;
  /** Plays for a session change, unless another tab plays them, the audio never woke, or one just played. */
  alert(name: SoundName): void;
}

const browserContext = (): AudioLike | undefined => (typeof AudioContext === "undefined" ? undefined : new AudioContext());
// Web Locks exist only in secure contexts (localhost counts); elsewhere each tab plays.
const browserLocks = (): LocksLike | undefined => (typeof navigator === "undefined" ? undefined : navigator.locks);

function schedule(c: AudioLike, name: SoundName): void {
  const t0 = c.currentTime + LEAD_S;
  for (const n of SOUNDS[name].notes) {
    const osc = c.createOscillator();
    const amp = c.createGain();
    osc.type = n.wave;
    osc.frequency.value = n.freq;
    const t = t0 + n.at;
    amp.gain.setValueAtTime(0, t);
    amp.gain.linearRampToValueAtTime(n.gain, t + ATTACK_S);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + n.dur);
    osc.connect(amp as never);
    amp.connect(c.destination as never);
    osc.start(t);
    osc.stop(t + n.dur + 0.05);
  }
}

export function createSoundPlayer({ makeContext = browserContext, locks = browserLocks(), now = Date.now }: { makeContext?: () => AudioLike | undefined; locks?: LocksLike; now?: () => number } = {}): SoundPlayer {
  let ctx: AudioLike | undefined;
  let joined = false;
  let leading = false;
  let lastAlert = -Infinity;

  const context = () => {
    try {
      return (ctx ??= makeContext());
    } catch {
      return undefined; // too many contexts, or audio blocked outright: stay silent
    }
  };

  const start = (name: SoundName) => {
    const c = context();
    if (!c) return;
    if (c.state === "running") return schedule(c, name);
    const asked = now();
    c.resume().then(
      () => now() - asked <= STALE_MS && schedule(c, name),
      () => undefined,
    );
  };

  const unlock = () => {
    const c = context();
    if (c?.state === "suspended") c.resume().catch(() => undefined);
    if (joined) return;
    joined = true;
    if (!locks) return void (leading = true);
    // Held until this tab closes; the next tab in the queue then takes over.
    locks
      .request(SOUND_LOCK, () => {
        leading = true;
        return new Promise<void>(() => {});
      })
      .catch(() => void (leading = true));
  };

  return {
    unlock,
    play(name) {
      unlock();
      start(name);
    },
    alert(name) {
      if (!leading || now() - lastAlert < SOUND_GAP_MS) return;
      lastAlert = now();
      start(name);
    },
  };
}
