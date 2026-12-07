/**
 * The dashboard's route: the board, Settings at `#/settings[/<section>]`, or a session's page at `#/sessions/<id>[/<tab>]`.
 * A hash route because the server only serves real files at other paths and the bundle loads by
 * relative paths; `sb open`'s `#ticket=…` never matches it.
 */
import { useEffect, useState } from "react";

export const SESSION_TABS = ["activity", "terminal", "usage", "artifacts", "details"] as const;
export type SessionTab = (typeof SESSION_TABS)[number];

export const SETTINGS_SECTIONS = ["appearance", "notifications", "approvals", "integrations", "updates"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export type Route = { view: "board" } | { view: "settings"; section: SettingsSection } | { view: "session"; id: string; tab: SessionTab };

const BOARD: Route = { view: "board" };
export const BOARD_HREF = "#/";
export const SETTINGS_HREF = "#/settings";

const isSection = (value: string | undefined): value is SettingsSection => (SETTINGS_SECTIONS as readonly string[]).includes(value ?? "");
const isTab = (value: string | undefined): value is SessionTab => (SESSION_TABS as readonly string[]).includes(value ?? "");

export function parseRoute(hash: string): Route {
  const settings = hash.match(/^#\/settings(?:\/([a-z]+))?\/?$/);
  if (settings) return { view: "settings", section: isSection(settings[1]) ? settings[1] : "appearance" };
  const match = hash.match(/^#\/sessions\/([^/?#&]+)(?:\/([a-z]+))?\/?$/);
  if (!match?.[1]) return BOARD;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return BOARD;
  }
  return id.trim() ? { view: "session", id, tab: isTab(match[2]) ? match[2] : "activity" } : BOARD;
}

export function sessionHref(id: string, tab: SessionTab = "activity"): string {
  return `#/sessions/${encodeURIComponent(id)}${tab === "activity" ? "" : `/${tab}`}`;
}

/** A Settings section's address; the first section is plain `#/settings`. */
export function settingsHref(section: SettingsSection = "appearance"): string {
  return section === "appearance" ? SETTINGS_HREF : `${SETTINGS_HREF}/${section}`;
}

/** The current route, following the address bar (links, Back, Forward). */
export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => (typeof location === "undefined" ? BOARD : parseRoute(location.hash)));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
