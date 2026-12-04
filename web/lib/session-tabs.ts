/**
 * A session's sections. Below 1280px the modal and the page show all five as tabs. From 1280px both keep Activity,
 * Terminal, Artifacts and Details as tabs (Details' paths and ids need the width) and add a right pane beside them, in
 * order of need: Artifacts (what the session made; its heading opens the Artifacts tab), its progress (Tasks,
 * Subagents), then Usage; in view whichever tab is open.
 */
import { SESSION_TABS, type SessionTab } from "./route";

export type SessionLayout = "modal" | "modal-wide" | "page" | "page-wide";

/** Room for the right pane: the modal is then at least 1216px wide, which still leaves the terminal about 800px. */
export const WIDE_QUERY = "(min-width: 80rem)";

/** The sections that leave the tabs for the right pane once there is room for it (Artifacts is in both: a summary in the pane, the full list as a tab). */
export const PANE: readonly SessionTab[] = ["usage"];

export const layoutFor = (layout: "modal" | "page", wide: boolean): SessionLayout => (wide ? (layout === "modal" ? "modal-wide" : "page-wide") : layout);

export const isWide = (layout: SessionLayout): boolean => layout === "modal-wide" || layout === "page-wide";

export const TAB_LABELS: Record<SessionTab, string> = {
  activity: "Activity",
  terminal: "Terminal",
  usage: "Usage",
  artifacts: "Artifacts",
  details: "Details",
};

export function tabsFor(layout: SessionLayout): SessionTab[] {
  return isWide(layout) ? SESSION_TABS.filter((t) => !PANE.includes(t)) : [...SESSION_TABS];
}

/** The tab to show: the asked-for one, or Activity when this layout doesn't show it as a tab. */
export function shownTab(tab: SessionTab, layout: SessionLayout): SessionTab {
  return tabsFor(layout).includes(tab) ? tab : "activity";
}

/**
 * Where a key moves focus in the tab list (APG tabs, manual activation: arrows move, Enter/Space opens).
 * Returns undefined for keys the tab list doesn't handle.
 */
export function nextTabIndex(key: string, index: number, count: number): number | undefined {
  if (count <= 0) return undefined;
  switch (key) {
    case "ArrowRight":
      return (index + 1) % count;
    case "ArrowLeft":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return undefined;
  }
}
