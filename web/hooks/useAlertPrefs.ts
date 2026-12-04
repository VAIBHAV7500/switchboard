import { useCallback, useEffect, useState } from "react";
import type { SessionStatus } from "../../src/core/types";
import type { AlertPermission } from "../components/AlertsToggle";
import { loadPrefs, savePrefs, type AlertPrefs } from "../lib/notify";
import { createSoundPlayer, loadSoundPrefs, saveSoundPrefs, SOUND_PREFS_KEY, type SoundPrefs } from "../lib/sound";
import { applyTheme, shownTheme, writeTheme, type Theme } from "../lib/theme";

function currentPermission(): AlertPermission {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

export const storage = () => (typeof localStorage === "undefined" ? undefined : localStorage);
export const tabStorage = () => (typeof sessionStorage === "undefined" ? undefined : sessionStorage);
export const pageInBackground = () => document.visibilityState !== "visible" || !document.hasFocus();
/** One per page: its audio is only made on the first click, key press or sound. */
export const sounds = createSoundPlayer();

/** Sound settings, kept in step with other dashboard tabs (they share this browser's storage). */
function useSoundPrefs(): [SoundPrefs, (next: SoundPrefs) => void] {
  const [soundPrefs, setSoundPrefs] = useState<SoundPrefs>(() => loadSoundPrefs(storage()));
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === SOUND_PREFS_KEY) setSoundPrefs(loadSoundPrefs(storage()));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const save = useCallback((next: SoundPrefs) => {
    // Changed from a click or key press: the moment the browser lets audio start.
    if (next.enabled) sounds.unlock();
    setSoundPrefs(next);
    saveSoundPrefs(storage(), next);
  }, []);
  return [soundPrefs, save];
}

/** Browsers keep a page silent until you click or type in it, so wake the audio then (while sounds are on). */
export function useSoundUnlock(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const wake = () => sounds.unlock();
    document.addEventListener("pointerup", wake, true);
    document.addEventListener("keydown", wake, true);
    return () => {
      document.removeEventListener("pointerup", wake, true);
      document.removeEventListener("keydown", wake, true);
    };
  }, [enabled]);
}

export function useAlertPrefs() {
  const [prefs, setPrefs] = useState<AlertPrefs>(() => loadPrefs(storage()));
  const [soundPrefs, setSoundPrefs] = useSoundPrefs();
  const [permission, setPermission] = useState<AlertPermission>(currentPermission);
  // main.tsx already applied the stored theme; start from what the page shows.
  const [theme, setTheme] = useState<Theme>(() => shownTheme(document.documentElement));
  const onTheme = (next: Theme) => {
    applyTheme(document.documentElement, next);
    writeTheme(storage(), next);
    setTheme(next);
  };
  const onToggleTheme = () => onTheme(theme === "dark" ? "light" : "dark");
  const onAlertStatuses = (statuses: SessionStatus[]) => {
    const next = { ...prefs, statuses };
    setPrefs(next);
    savePrefs(storage(), next);
  };
  const onToggleAlerts = async () => {
    if (!prefs.enabled && permission === "default") {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result !== "granted") return;
    }
    const next = { ...prefs, enabled: !prefs.enabled };
    setPrefs(next);
    savePrefs(storage(), next);
  };

  return { prefs, soundPrefs, setSoundPrefs, permission, theme, onTheme, onToggleTheme, onAlertStatuses, onToggleAlerts };
}
