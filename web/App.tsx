import { useAlertPrefs, useSoundUnlock, tabStorage, pageInBackground, sounds } from "./hooks/useAlertPrefs";
import { usePanelFocus } from "./hooks/usePanelFocus";
export { canFocusInPanel } from "./hooks/usePanelFocus";
import { useSessionPanel } from "./hooks/useSessionPanel";
import { useDocumentTitle } from "./hooks/useDocumentTitle";
import { transitionSeed } from "./lib/session-transitions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionState, SessionStatus } from "../src/core/types";
import { Dashboard } from "./components/Dashboard";
import { GroupDialog } from "./components/GroupDialog";
import { LaunchPanel } from "./components/LaunchPanel";
import { NewSessionDialog } from "./components/NewSessionDialog";
import { SessionModal } from "./components/SessionModal";
import { SessionPage } from "./components/SessionPage";
import { SettingsPage } from "./components/SettingsPage";
import { useNow } from "./hooks/useNow";
import { useUpdate } from "./hooks/useUpdate";
import { useSessions } from "./hooks/useSessions";
import { createGroup, createSession, deleteGroup, fetchTimeline, fetchSession, pickFolder, saveSettings, updateGroup, type EventItem, type GroupInput } from "./lib/api";
import { CHANNEL_LABELS } from "../src/core/types";
import { shouldNotify, showNotification, type AlertPrefs } from "./lib/notify";
import { sessionHref, useRoute, type SessionTab } from "./lib/route";
import { soundForChanges, type SoundPrefs, type StatusChange } from "./lib/sound";
import { nestChildren } from "./lib/board";
import { readWindowDays, writeWindowDays } from "./lib/board-window";
import { findLaunched, pendingApprovalFor, STATUS_META } from "./lib/view";
import { loadHarnesses, reloadUnknownHarnesses, useHarnesses } from "./lib/harnesses";
import { harnessOf } from "../src/core/harnesses";

const EVENTS_REFRESH_MS = 5000;
/** The timeline loads this many events, then "Show older" adds a page at a time, up to the server's limit. */
export const TURNS_PAGE = 20;
export const TURNS_STEP = 20;
/** Notify and play a sound on fresh transitions into watched statuses; announce sessions that newly need you. */
function useTransitionEffects(sessions: ReturnType<typeof useSessions>["sessions"], snapshotLoaded: boolean, prefs: AlertPrefs, soundPrefs: SoundPrefs, announce: (text: string) => void) {
  const prev = useRef(new Map<string, SessionStatus>());
  const seeded = useRef(false);
  useEffect(() => {
    const list = Object.values(sessions);
    if (!seeded.current) {
      const seed = transitionSeed(seeded.current, snapshotLoaded, list);
      if (!seed.statuses) return;
      prev.current = seed.statuses;
      seeded.current = seed.seeded;
      return;
    }
    const changes: StatusChange[] = [];
    for (const s of list) {
      const before = prev.current.get(s.sessionId);
      changes.push({ prev: before, next: s });
      if (shouldNotify(before, s, prefs, Date.now()) && pageInBackground()) showNotification(s);
      if (before !== s.status && STATUS_META[s.status].needsYou) announce(`${s.project || "A session"}: ${STATUS_META[s.status].label}`);
      prev.current.set(s.sessionId, s.status);
    }
    const sound = soundForChanges(changes, soundPrefs, Date.now());
    if (sound) sounds.alert(sound);
  }, [sessions, snapshotLoaded, prefs, soundPrefs, announce]);
}

/** The viewed session's newest events, refreshed every few seconds; a new session starts empty, a bigger limit doesn't. */
function useEvents(sessionId: string | undefined, limit: number): { events: EventItem[]; hasOlder: boolean } {
  const [timeline, setTimeline] = useState<{ events: EventItem[]; hasOlder: boolean }>({ events: [], hasOlder: false });
  useEffect(() => setTimeline({ events: [], hasOlder: false }), [sessionId]);
  useEffect(() => {
    if (!sessionId) return;
    let stopped = false;
    const load = () => fetchTimeline(sessionId, limit).then((e) => !stopped && setTimeline(e)).catch(() => undefined);
    void load();
    const timer = setInterval(load, EVENTS_REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [sessionId, limit]);
  return timeline;
}

/** A page's session when the live state doesn't have it (it left the board): fetched once per id. */
function useRemoteSession(id: string | undefined, known: boolean): { session?: SessionState; missing: boolean } {
  const [result, setResult] = useState<{ id?: string; session?: SessionState; missing: boolean }>({ missing: false });
  useEffect(() => {
    if (!id || known) return;
    let current = true;
    setResult({ id, missing: false });
    fetchSession(id)
      .then((session) => current && setResult({ id, session, missing: !session }))
      .catch(() => current && setResult({ id, missing: true }));
    return () => {
      current = false;
    };
  }, [id, known]);
  return result.id === id ? result : { missing: false };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function App() {
  const harnesses = useHarnesses();
  useEffect(() => { void loadHarnesses().catch(() => undefined); }, []);
  const update = useUpdate();
  const [windowDays, setWindowDays] = useState(() => readWindowDays(tabStorage()));
  useEffect(() => writeWindowDays(tabStorage(), windowDays), [windowDays]);
  const state = useSessions(windowDays);
  const now = useNow(1000);
  const route = useRoute();
  const { prefs, soundPrefs, setSoundPrefs, permission, theme, onTheme, onToggleTheme, onAlertStatuses, onToggleAlerts } = useAlertPrefs();
  const { selected, setSelected, modalTab, setModalTab, launch, setLaunch, resume, setResume, intent, openSession, showLaunch, onOpenPage, onResume } = useSessionPanel(route.view === "session" ? route.id : undefined, state.sessions);
  const [pageTab, setPageTab] = useState<SessionTab>(route.view === "session" ? route.tab : "activity");
  const [dialogOpen, setDialogOpen] = useState(false);
  // A project's + starts a session in its folder: which one is starting, where focus goes back to, and what a
  // failed one leaves in the New session dialog.
  const [launchingDir, setLaunchingDir] = useState<string>();
  const [launchFrom, setLaunchFrom] = useState<string>();
  const [dialogPreset, setDialogPreset] = useState<{ dir?: string; error?: string }>({});
  // The group dialog: the group being edited (none: a new one), sessions ticked from the start, and where focus goes back to.
  const [groupDialog, setGroupDialog] = useState<{ groupId?: string; sessionIds?: string[]; returnTo: string }>();
  const [announcement, setAnnouncement] = useState("");
  const [eventsLimit, setEventsLimit] = useState(TURNS_PAGE);
  const onMoreEvents = useCallback(() => setEventsLimit((n) => Math.min(1000, n + TURNS_STEP)), []);
  const sessions = useMemo(() => Object.values(state.sessions), [state.sessions]);
  useEffect(() => { reloadUnknownHarnesses(sessions.map((session) => harnessOf(session))); }, [sessions, harnesses]);
  // Sessions an agent started show inside their parent (as subagents), not as their own cards.
  const nested = useMemo(() => nestChildren(sessions), [sessions]);

  // The page (#/sessions/<id>) shows a session even after it has left the board.
  const pageId = route.view === "session" ? route.id : undefined;
  const livePage = pageId ? nested.byId[pageId] : undefined;
  const remote = useRemoteSession(pageId, !!livePage);
  const pageSession = livePage ?? remote.session;
  const viewedId = pageId ?? selected;
  const { events, hasOlder } = useEvents(viewedId, eventsLimit);
  useEffect(() => setEventsLimit(TURNS_PAGE), [viewedId]);

  // The address decides the page's tab; switching tabs rewrites the address without adding history.
  useEffect(() => {
    if (route.view === "session") setPageTab(route.tab);
  }, [route]);
  const onPageTab = (tab: SessionTab) => {
    if (!pageId) return;
    setPageTab(tab);
    history.replaceState(history.state, "", sessionHref(pageId, tab));
  };

  const close = useCallback(() => {
    intent.current++;
    setResume({ busy: false });
    if (groupDialog) return setGroupDialog(undefined);
    if (dialogOpen) return setDialogOpen(false);
    if (launch) return setLaunch(undefined);
    setSelected(undefined);
  }, [groupDialog, dialogOpen, launch]);
  // A page has no board under it, so moving between board and pages closes the session modal.
  useEffect(() => setSelected(undefined), [pageId]);

  const panelKey = groupDialog ? "group-dialog" : dialogOpen ? "new-session" : launch ? `launch:${launch.session}` : selected && !pageId ? selected : undefined;
  const returnTo = groupDialog
    ? groupDialog.returnTo
    : dialogOpen || launch
      ? (launchFrom ?? "[data-new-session]")
      : selected
        ? `[data-session-id="${CSS.escape(selected)}"]`
        : undefined;
  useTransitionEffects(state.sessions, state.snapshotLoaded, prefs, soundPrefs, setAnnouncement);
  useSoundUnlock(soundPrefs.enabled);
  usePanelFocus(panelKey, close, returnTo);

  // A launched or resumed session joins on its first hook: open it on Terminal (its modal on the board, its page on a page).
  useEffect(() => {
    if (!launch) return;
    const match = findLaunched(sessions, launch);
    if (!match) return;
    setLaunch(undefined);
    if (pageId) {
      setPageTab("terminal");
      location.hash = sessionHref(match.sessionId, "terminal");
      return;
    }
    setSelected(match.sessionId);
    setModalTab("terminal");
  }, [launch, sessions, pageId]);

  // Back on the board from a page, keyboard focus returns to that session's card.
  const lastPage = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (pageId) {
      lastPage.current = pageId;
      return;
    }
    const id = lastPage.current;
    lastPage.current = undefined;
    if (id) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`)?.focus());
  }, [pageId]);

  useDocumentTitle(sessions, now, pageId, pageSession, route);

  const [afkError, setAfkError] = useState<string>();
  /** The header's AFK switch: shown at once, then the server's answer; a refusal puts it back and says why. */
  const onToggleAfk = async () => {
    const before = state.settings;
    if (!before) return;
    const on = !before.afk;
    setAfkError(undefined);
    state.setSettings({ ...before, afk: on });
    try {
      const next = await saveSettings({ afk: on });
      state.setSettings(next);
      setAnnouncement(next.afk && next.afkChannel ? `AFK mode on: requests also go to ${CHANNEL_LABELS[next.afkChannel]}` : "AFK mode off");
    } catch (e) {
      state.setSettings(before);
      setAfkError(errorText(e));
      setAnnouncement(`Couldn’t turn AFK mode ${on ? "on" : "off"}: ${errorText(e)}`);
    }
  };

  // If the user cancelled or moved on meanwhile, the session still starts (it joins the dashboard) but no panel pops up.
  const startSession = async (input: { name: string; dir: string; harness: import("../src/core/harnesses").HarnessId; model?: string; effort?: string }): Promise<string | undefined> => {
    const asked = intent.current;
    try {
      const result = await createSession(input);
      if (intent.current !== asked) return undefined;
      setDialogOpen(false);
      showLaunch({ ...result, harness: input.harness });
      return undefined;
    } catch (e) {
      return intent.current === asked ? errorText(e) : undefined;
    }
  };

  const openNewSession = () => {
    setLaunchFrom(undefined);
    setDialogPreset({});
    setDialogOpen(true);
  };

  /** A project's +: start a session in its folder right away, with a random name; if that fails, the dialog takes over. */
  const startSessionIn = async (dir: string, from?: string) => {
    if (launchingDir) return;
    const asked = ++intent.current;
    setLaunchFrom(from ?? `[data-new-session-in="${CSS.escape(dir)}"]`);
    setLaunchingDir(dir);
    try {
      const result = await createSession({ name: "", dir });
      if (intent.current === asked) showLaunch(result);
    } catch (e) {
      if (intent.current === asked) {
        setDialogPreset({ dir, error: errorText(e) });
        setDialogOpen(true);
      }
    } finally {
      setLaunchingDir(undefined);
    }
  };

  /** New group: from the toolbar, or from a session's header (that session ticked; its modal gives way to the dialog). */
  const openNewGroup = (sessionId?: string) => {
    intent.current++;
    const returnTo = sessionId ? (pageId ? "[data-group-select]" : `[data-session-id="${CSS.escape(sessionId)}"]`) : "[data-new-group]";
    if (sessionId && !pageId) setSelected(undefined);
    setGroupDialog({ sessionIds: sessionId ? [sessionId] : [], returnTo });
  };
  const openEditGroup = (groupId: string) => {
    intent.current++;
    setGroupDialog({ groupId, returnTo: `[data-edit-group="${CSS.escape(groupId)}"]` });
  };
  const editingGroup = groupDialog?.groupId ? state.groups.find((g) => g.id === groupDialog.groupId) : undefined;
  // The group being edited was deleted (in another tab): close the dialog rather than turn it into a new group.
  useEffect(() => {
    if (groupDialog?.groupId && !editingGroup) setGroupDialog(undefined);
  }, [groupDialog, editingGroup]);
  const saveGroup = async (input: GroupInput): Promise<string | undefined> => {
    try {
      const res = editingGroup ? await updateGroup(editingGroup.id, input) : await createGroup(input);
      state.setGroups(res.groups);
      setGroupDialog(undefined);
      setAnnouncement(editingGroup ? `Group ${res.group.name} saved` : `Group ${res.group.name} created`);
      return undefined;
    } catch (e) {
      return errorText(e);
    }
  };
  const removeGroup = async (): Promise<string | undefined> => {
    if (!editingGroup) return undefined;
    try {
      const res = await deleteGroup(editingGroup.id);
      state.setGroups(res.groups);
      setGroupDialog(undefined);
      // Focus can't go back to the deleted lane's ✎: the toolbar's New group is the nearest place.
      requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-new-group]")?.focus());
      setAnnouncement(`Group ${editingGroup.name} deleted; its sessions are back in their repository lanes`);
      return undefined;
    } catch (e) {
      return errorText(e);
    }
  };

  const modalSession = !pageId && selected && !launch && !dialogOpen && !groupDialog ? nested.byId[selected] : undefined;
  const header = {
    sessions,
    now,
    connection: state.connection,
    alertsEnabled: prefs.enabled,
    alertPermission: permission,
    onToggleAlerts: () => void onToggleAlerts(),
    onNewSession: openNewSession,
    ...(state.settings ? { afk: state.settings } : {}),
    onToggleAfk: () => void onToggleAfk(),
    ...(afkError ? { afkError } : {}),
    usage: state.usage,
    theme,
    onToggleTheme,
    inert: !!(modalSession || launch || dialogOpen || groupDialog),
    updateInfo: update.applying && update.info && update.info.run?.state !== "running" ? { ...update.info, run: { state: "running" as const, from: update.info.current.commit, startedAt: Date.now() } } : update.info,
  };
  const viewFor = (id: string) => ({
    events,
    now,
    groups: state.groups,
    onNewGroup: openNewGroup,
    onSessionMoved: state.upsertSession,
    resume,
    onResume: () => void onResume(),
    approval: pendingApprovalFor(Object.values(state.approvals), id),
    webApprovals: state.settings?.webApprovals,
    canLoadMoreEvents: hasOlder && eventsLimit < 1000,
    onMoreEvents,
  });
  return (
    <>
      {route.view === "settings" ? (
        <SettingsPage {...header} updateChecking={update.checking} updateError={update.error} onCheckUpdate={() => update.check(true)} onApplyUpdate={update.apply} section={route.section} alertPrefs={prefs} onTheme={onTheme} onAlertStatuses={onAlertStatuses} soundPrefs={soundPrefs} onSoundPrefs={setSoundPrefs} onPreviewSound={sounds.play} />
      ) : pageId ? (
        <SessionPage
          {...header}
          sessionId={pageId}
          session={pageSession}
          missing={!livePage && remote.missing}
          view={{ ...viewFor(pageId), tab: pageTab, onTab: onPageTab }}
          announcement={announcement}
          updateAvailable={state.updateAvailable}
          onApplyUpdate={update.apply}
          updateError={update.error}
        />
      ) : (
        <Dashboard
          {...header}
          windowDays={windowDays}
          onWindowDays={setWindowDays}
          sessions={nested.top}
          announcement={announcement}
          snapshotLoaded={state.snapshotLoaded}
          snapshotFailed={state.snapshotFailed}
          onOpen={openSession}
          updateAvailable={state.updateAvailable}
          onApplyUpdate={update.apply}
          updateError={update.error}
          onNewSessionIn={(dir, from) => void startSessionIn(dir, from)}
          launchingDir={launchingDir}
          groups={state.groups}
          onNewGroup={() => openNewGroup()}
          onEditGroup={openEditGroup}
        />
      )}
      {modalSession ? <SessionModal session={modalSession} {...viewFor(modalSession.sessionId)} tab={modalTab} onTab={setModalTab} onClose={close} onOpenPage={onOpenPage} /> : null}
      {launch ? <LaunchPanel launch={launch} onClose={close} /> : null}
      {dialogOpen ? <NewSessionDialog key={dialogPreset.dir ?? "new"} onCancel={close} onSubmit={startSession} onPickFolder={pickFolder} initialDir={dialogPreset.dir} initialError={dialogPreset.error} /> : null}
      {groupDialog && (!groupDialog.groupId || editingGroup) ? (
        <GroupDialog
          key={groupDialog.groupId ?? "new"}
          group={editingGroup}
          groups={state.groups}
          sessions={nested.top}
          now={now}
          windowDays={windowDays}
          initialSessionIds={groupDialog.sessionIds}
          onCancel={close}
          onSubmit={saveGroup}
          onDelete={editingGroup ? removeGroup : undefined}
        />
      ) : null}
    </>
  );
}
