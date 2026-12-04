import { useEffect } from "react";
import type { SessionState } from "../../src/core/types";
import { SETTINGS_LABELS } from "../components/SettingsPage";
import { groupSessions, pageTitle, titleFor } from "../lib/view";
import { useRoute } from "../lib/route";

export function useDocumentTitle(sessions: SessionState[], now: number, pageId: string | undefined, pageSession: SessionState | undefined, route: ReturnType<typeof useRoute>) {
  useEffect(() => {
    const waiting = groupSessions(sessions, now).needsYou.length;
    const settingsTitle = route.view === "settings" ? `${SETTINGS_LABELS[route.section]} · Settings` : undefined;
    document.title = settingsTitle ? pageTitle(waiting, settingsTitle) : pageId ? pageTitle(waiting, pageSession?.project ?? "") : titleFor(waiting);
  }, [sessions, now, pageId, pageSession, route]);

}
