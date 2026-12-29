import { useCallback, useRef, useState, type MouseEvent } from "react";
import type { HarnessId } from "../../src/core/harnesses";
import type { SessionState } from "../../src/core/types";
import type { ResumeState } from "../components/session/SessionView";
import { fetchSession, resumeSession, type LaunchResult } from "../lib/api";
import type { SessionTab } from "../lib/route";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** A click that should open the link in a new tab or window, not navigate this one. */
const isModifiedClick = (e: MouseEvent) => e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0;

export function useSessionPanel(pageId: string | undefined, sessions: Record<string, SessionState> = {}) {
  const [selected, setSelected] = useState<string>();
  const [modalTab, setModalTab] = useState<SessionTab>("activity");
  const [launch, setLaunch] = useState<LaunchResult & { harness?: HarnessId }>();
  const [resume, setResume] = useState<ResumeState>({ busy: false });
  // Bumped whenever the user opens or closes a panel; a launch/resume answer that arrives later is dropped.
  const intent = useRef(0);
  const openSession = useCallback((id: string, tab: SessionTab = "activity") => {
    intent.current++;
    setSelected(id);
    setModalTab(tab);
    setResume({ busy: false });
  }, []);
  const showLaunch = (result: LaunchResult & { harness?: HarnessId }) => {
    setSelected(undefined);
    setResume({ busy: false });
    setLaunch(result);
  };
  // "Open page" is a link: it navigates, and the modal gets out of the way. A modified click opens a new tab instead.
  const onOpenPage = (e: MouseEvent<HTMLAnchorElement>) => {
    if (isModifiedClick(e)) return;
    intent.current++;
    setSelected(undefined);
  };
  const onResume = async () => {
    const id = pageId ?? selected;
    if (!id) return;
    const asked = intent.current;
    setResume({ busy: true });
    try {
      const [result, session] = await Promise.all([resumeSession(id), sessions[id] ? Promise.resolve(sessions[id]) : fetchSession(id).catch(() => undefined)]);
      if (intent.current === asked) showLaunch({ ...result, harness: session?.harness });
    } catch (e) {
      if (intent.current === asked) setResume({ busy: false, error: errorText(e) });
    }
  };

  return { selected, setSelected, modalTab, setModalTab, launch, setLaunch, resume, setResume, intent, openSession, showLaunch, onOpenPage, onResume };
}
