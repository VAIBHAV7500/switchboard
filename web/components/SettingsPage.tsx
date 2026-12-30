import { Bell, Download, Moon, Palette, Plug, ShieldCheck, Sun, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { DEFAULT_HARNESS, descriptorFor, type HarnessId } from "../../src/core/harnesses";
import type { UpdateInfo } from "../../src/core/update";
import type { SessionStatus } from "../../src/core/types";
import { fetchSettings, saveSettings, type ServerSettings } from "../lib/api";
import { getSnapshot, loadHarnesses, useHarnesses } from "../lib/harnesses";
import type { AlertPrefs } from "../lib/notify";
import { SETTINGS_SECTIONS, settingsHref, type SettingsSection } from "../lib/route";
import type { SoundName, SoundPrefs } from "../lib/sound";
import type { Theme } from "../lib/theme";
import { cn } from "../lib/utils";
import type { AlertPermission } from "./AlertsToggle";
import { AppHeader, type AppHeaderProps } from "./AppHeader";
import { IntegrationsSettings, type IntegrationsApi } from "./IntegrationsSettings";
import { Button } from "./ui/button";
import { Segmented } from "./ui/segmented";
import { Card, SettingRow, StatusChips } from "./SettingsParts";
import { SettingSelect } from "./SettingSelect";
import { SoundSettings } from "./SoundSettings";
import { Switch } from "./ui/switch";
import { UpdateAction } from "./UpdateAction";

export interface SettingsPageProps extends AppHeaderProps {
  /** The section shown beside the menu (from the address). */
  section: SettingsSection;
  theme: Theme;
  onTheme(theme: Theme): void;
  alertPrefs: AlertPrefs;
  onAlertStatuses(statuses: SessionStatus[]): void;
  soundPrefs: SoundPrefs;
  onSoundPrefs(next: SoundPrefs): void;
  onPreviewSound(name: SoundName): void;
  updateInfo?: UpdateInfo | null;
  updateChecking?: boolean;
  updateError?: string;
  onCheckUpdate?: () => Promise<void>;
  onApplyUpdate?: () => Promise<void>;
  /** Starts with these instead of loading them (tests). */
  initialServer?: ServerSettings;
  /** Installed agents supplied by tests. */
  initialHarnesses?: { id: HarnessId; installed: boolean }[];
  load?: () => Promise<ServerSettings>;
  save?: typeof saveSettings;
  /** Slack and Telegram, for the Integrations section (tests pass a fake). */
  integrationsApi?: IntegrationsApi;
  initialIntegrations?: Parameters<typeof IntegrationsSettings>[0]["initialIntegrations"];
}

type Patch = Parameters<typeof saveSettings>[0];
/** Where a server request failed: loading, or the card whose control was saving. */
type FailedAt = "load" | "agent" | "mac" | "approvals" | "afk" | "updates";
interface Failure {
  at: FailedAt;
  retry(): void;
}

const THEME_OPTIONS = [
  { value: "dark" as const, label: "Dark", icon: <Moon aria-hidden="true" /> },
  { value: "light" as const, label: "Light", icon: <Sun aria-hidden="true" /> },
];

export const SETTINGS_LABELS: Record<SettingsSection, string> = { appearance: "Appearance", notifications: "Notifications", approvals: "Approvals", integrations: "Integrations", updates: "Updates" };

/** Each section's menu entry (its icon, and a summary naming the settings inside) and the line under its heading. */
const SECTIONS: Record<SettingsSection, { icon: LucideIcon; summary: string; description: string }> = {
  appearance: { icon: Palette, summary: "Theme, default coding agent", description: "Theme is saved in this browser; the default agent is saved for every browser." },
  notifications: { icon: Bell, summary: "Browser alerts, sounds, macOS", description: "Find out when a session needs you." },
  approvals: { icon: ShieldCheck, summary: "Web approvals", description: "Saved for every browser." },
  integrations: { icon: Plug, summary: "AFK mode, Slack, Telegram", description: "Answer requests from Slack or Telegram while you’re away. Saved for every browser." },
  updates: { icon: Download, summary: "Version and update checks", description: "Keep SwitchBoard up to date." },
};

const BROWSER_ALERTS_TEXT: Record<AlertPermission, string> = {
  default: "Desktop alerts while a dashboard tab is open. Your browser asks for permission the first time. Saved in this browser.",
  granted: "Desktop alerts while a dashboard tab is open. Saved in this browser.",
  denied: "Your browser blocks notifications for this site. Allow them in the site settings, then reload this page.",
  unsupported: "This browser can’t show desktop alerts.",
};

/**
 * Saves a change optimistically: `set` gets the change at once, then the server's answer; a failure puts `before`
 * back. Only the newest request's outcome is applied ("stale" for the rest). Controls therefore never go disabled
 * while saving, which would drop keyboard focus.
 */
export function optimisticSaver(save: (patch: Patch) => Promise<ServerSettings>) {
  let latest = 0;
  return async (before: ServerSettings | undefined, patch: Patch, set: (s: ServerSettings | undefined) => void): Promise<"saved" | "failed" | "stale"> => {
    const id = ++latest;
    set(before && { ...before, ...patch });
    try {
      const next = await save(patch);
      if (id !== latest) return "stale";
      set(next);
      return "saved";
    } catch {
      if (id !== latest) return "stale";
      set(before);
      return "failed";
    }
  };
}


/** A heading that receives focus when you arrive: the ring hugs the text, in the project's ring colour, instead of spanning the column. */
const FOCUS_TARGET = "w-fit rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring";

/** The shown section: its heading (focused when you pick it from the menu), what it covers, then its cards. */
function Section({ id, headingRef, children }: { id: SettingsSection; headingRef: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return (
    <section aria-labelledby={`settings-${id}`} className="flex flex-col gap-4" data-settings-panel={id}>
      <div>
        <h2 ref={headingRef} id={`settings-${id}`} tabIndex={-1} className={cn("text-lg font-semibold text-balance", FOCUS_TARGET)}>
          {SETTINGS_LABELS[id]}
        </h2>
        <p className="mt-1 text-sm text-pretty text-muted-foreground">{SECTIONS[id].description}</p>
      </div>
      {children}
    </section>
  );
}

/**
 * The section menu: links (so Back, Forward and opening one in a new tab work), the current one marked with
 * `aria-current` and a leading bar as well as its fill. A column on the left from 768px, with each section's
 * summary; a wrapping row of names below that. A link's name is its visible text ("Notifications Browser alerts, macOS").
 */
function SettingsNav({ current }: { current: SettingsSection }) {
  return (
    <nav aria-label="Settings sections">
      <ul className="flex flex-wrap gap-1 md:flex-col">
        {SETTINGS_SECTIONS.map((s) => {
          const { icon: Icon, summary } = SECTIONS[s];
          const active = s === current;
          return (
            <li key={s}>
              <a
                href={settingsHref(s)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex items-start gap-3 rounded-lg py-2 ps-3 pe-3 text-sm transition-[color,background-color] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  "before:absolute before:inset-y-2 before:start-0 before:w-0.5 before:rounded-full before:content-['']",
                  active ? "bg-muted text-foreground before:bg-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
                data-settings-section={s}
              >
                <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0">
                  <span className="block font-medium">{SETTINGS_LABELS[s]}</span>
                  <span className="hidden text-muted-foreground md:block">
                    {summary}
                  </span>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/**
 * A server request that failed, beside the settings it affects, with the way to recover. The region stays mounted
 * (empty and hidden) so screen readers announce the text when it appears.
 */
export function Problem({ failure }: { failure?: Failure }) {
  const text = failure?.at === "load" ? "Couldn’t load these settings." : "Couldn’t save that change.";
  return (
    <div role="alert" className="empty:hidden">
      {failure ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-attention-soft py-2 ps-3 pe-2 text-sm text-attention-soft-foreground">
          <p className="min-w-0 flex-1 basis-48 text-pretty">{text} Check that SwitchBoard is running, then try again.</p>
          <Button variant="outline" size="sm" onClick={failure.retry}>
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const Loading = () => <p className="text-sm text-muted-foreground">Loading…</p>;

/** Every preference in one place: this browser's (theme, alerts, sounds) and the server's (config.json), grouped by task. */
function checkedAgo(timestamp: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  const value = minutes < 60 ? minutes : minutes < 1440 ? Math.floor(minutes / 60) : Math.floor(minutes / 1440);
  const unit = minutes < 60 ? "minute" : minutes < 1440 ? "hour" : "day";
  return `${value} ${unit}${value === 1 ? "" : "s"} ago`;
}

export function defaultHarnessOptions(saved: HarnessId, available: { id: HarnessId; installed: boolean; launchable?: boolean; label?: string }[]) {
  const installed = available.filter((item) => item.installed && item.launchable !== false).map(({ id, label }) => ({ value: id, label: label ?? descriptorFor(id).label }));
  if (!installed.some((item) => item.value === saved)) installed.push({ value: saved, label: `${available.find((item) => item.id === saved)?.label ?? descriptorFor(saved).label} (not installed)` });
  return installed;
}

export function SettingsPage({ section, theme, onTheme, alertPrefs, onAlertStatuses, soundPrefs, onSoundPrefs, onPreviewSound, initialServer, initialHarnesses, load = fetchSettings, save = saveSettings, integrationsApi, initialIntegrations, updateInfo, updateChecking, updateError, onCheckUpdate, onApplyUpdate, ...header }: SettingsPageProps) {
  const harnesses = useHarnesses();
  const [harnessLoaded, setHarnessLoaded] = useState(false);
  const availableHarnesses = initialHarnesses ?? (harnessLoaded ? harnesses : undefined);
  const [harnessLoadFailed, setHarnessLoadFailed] = useState(false);
  useEffect(() => {
    if (initialHarnesses) return;
    let live = true;
    void (getSnapshot().length ? Promise.resolve() : loadHarnesses()).then(() => { if (live) setHarnessLoaded(true); }).catch(() => { if (live) setHarnessLoadFailed(true); });
    return () => { live = false; };
  }, [initialHarnesses]);
  const [server, setServer] = useState<ServerSettings | undefined>(initialServer);
  const [failure, setFailure] = useState<Failure>();
  const [attempt, setAttempt] = useState(0);
  const saver = useMemo(() => optimisticSaver(save), [save]);
  const heading = useRef<HTMLHeadingElement>(null);
  const sectionHeading = useRef<HTMLHeadingElement>(null);

  // Focus follows the address: arriving moves it to the page's heading, picking a section to that section's
  // heading. Remembering the section makes StrictMode's second effect run a no-op.
  const focusedFor = useRef<SettingsSection | undefined>(undefined);
  useEffect(() => {
    if (focusedFor.current === section) return;
    const arriving = focusedFor.current === undefined;
    focusedFor.current = section;
    (arriving ? heading : sectionHeading).current?.focus();
  }, [section]);

  useEffect(() => {
    if (initialServer && attempt === 0) return;
    let live = true;
    setFailure(undefined);
    load().then(
      (s) => live && setServer(s),
      () => live && setFailure({ at: "load", retry: () => setAttempt((n) => n + 1) }),
    );
    return () => {
      live = false;
    };
  }, [attempt, initialServer, load]);

  const update = async (patch: Patch, at: FailedAt) => {
    setFailure(undefined);
    if ((await saver(server, patch, setServer)) === "failed") setFailure({ at, retry: () => void update(patch, at) });
  };

  const failedHere = (at: FailedAt) => (failure && (failure.at === at || failure.at === "load") ? failure : undefined);
  const permission = header.alertPermission;
  const alertsAvailable = permission === "default" || permission === "granted";
  const macForcedOff = server?.macNotificationsForcedOff ?? false;

  const panels: Record<SettingsSection, ReactNode> = {
    appearance: (
      <Card>
        <Problem failure={failedHere("agent")} />
        {server ? <SettingRow title="Default coding agent" group description="Used by New session and sb new when you don't pick one.">
          {({ descriptionId }) => availableHarnesses ? <SettingSelect what="coding agent" ariaLabel="Default coding agent" title="Default coding agent" dataAttribute="data-default-harness-select" describedBy={descriptionId} placeholder="Coding agent" value={server.defaultHarness ?? DEFAULT_HARNESS} options={defaultHarnessOptions(server.defaultHarness ?? DEFAULT_HARNESS, availableHarnesses)} onPick={(value) => update({ defaultHarness: value as HarnessId }, "agent")} /> : <span className="text-sm text-muted-foreground">{harnessLoadFailed ? "Couldn’t load coding agents." : "Loading…"}</span>}
        </SettingRow> : failure?.at === "load" ? null : <Loading />}
        <SettingRow title="Theme" description="The button in the header switches it too." group>
          {({ labelId, descriptionId }) => <Segmented name="theme" value={theme} options={THEME_OPTIONS} onChange={onTheme} aria-labelledby={labelId} aria-describedby={descriptionId} />}
        </SettingRow>
      </Card>
    ),
    notifications: (
      <>
        <Card>
          <SettingRow title="Browser alerts" description={BROWSER_ALERTS_TEXT[permission]}>
            {({ controlId, descriptionId }) => (
              <Switch
                id={controlId}
                checked={alertsAvailable && header.alertsEnabled}
                disabled={!alertsAvailable}
                onCheckedChange={header.onToggleAlerts}
                aria-describedby={descriptionId}
                data-setting="browserAlerts"
              />
            )}
          </SettingRow>
          {alertsAvailable ? <StatusChips title="Alert me when a session is" name="alerts" selected={alertPrefs.statuses} onChange={onAlertStatuses} /> : null}
        </Card>
        <SoundSettings prefs={soundPrefs} onChange={onSoundPrefs} onPreview={onPreviewSound} />
        <Card>
          <Problem failure={failedHere("mac")} />
          {server ? (
            <>
              <SettingRow
                title="macOS notifications"
                description={
                  macForcedOff ? (
                    <>
                      Turned off by <code className="font-mono">SWITCHBOARD_NOTIFY=off</code> where SwitchBoard runs. Remove it and restart SwitchBoard to use this switch.
                    </>
                  ) : (
                    "Shown when no dashboard tab is open. Saved for every browser."
                  )
                }
              >
                {({ controlId, descriptionId }) => (
                  <Switch
                    id={controlId}
                    checked={server.macNotifications && !macForcedOff}
                    disabled={macForcedOff}
                    onCheckedChange={(on) => void update({ macNotifications: on }, "mac")}
                    aria-describedby={descriptionId}
                    data-setting="macNotifications"
                  />
                )}
              </SettingRow>
              <StatusChips title="Notify me when a session is" name="notifyOn" selected={server.notifyOn} onChange={(notifyOn) => void update({ notifyOn }, "mac")} />
            </>
          ) : failure?.at === "load" ? null : (
            <Loading />
          )}
        </Card>
      </>
    ),
    approvals: (
      <Card>
        <Problem failure={failedHere("approvals")} />
        {server ? (
          <SettingRow
            title="Web approvals"
            description={
              <>
                Answer permission requests and Claude’s questions from the dashboard, not only in the terminal. Same as <code className="font-mono">sb approvals on</code>.
              </>
            }
          >
            {({ controlId, descriptionId }) => (
              <Switch
                id={controlId}
                checked={server.webApprovals}
                onCheckedChange={(on) => void update({ webApprovals: on }, "approvals")}
                aria-describedby={descriptionId}
                data-setting="webApprovals"
              />
            )}
          </SettingRow>
        ) : failure?.at === "load" ? null : (
          <Loading />
        )}
      </Card>
    ),
    updates: (
      <>
        <Card>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1 text-sm">
              <p className="font-medium">{updateInfo ? `Version ${updateInfo.current.version.startsWith("v") ? "" : "v"}${updateInfo.current.version}${updateInfo.current.commit ? ` · ${updateInfo.current.commit.slice(0, 7)}` : ""}` : "Version unavailable"}</p>
              <p className="text-muted-foreground" role="status">
                {updateChecking ? "Checking for updates…" : updateError ? updateError : updateInfo?.error ? `Couldn't check: ${updateInfo.error}` : !(server?.updateCheck !== false) ? "Update checks are off" : updateInfo?.status === "available" ? `${updateInfo.behind} new changes` : updateInfo?.status === "up-to-date" ? `Up to date${updateInfo.checkedAt ? `, checked ${checkedAgo(updateInfo.checkedAt)}` : ""}` : updateInfo?.status === "ahead" ? "Your copy has local commits" : updateInfo?.status === "diverged" ? "Your copy has diverged from the remote" : updateInfo?.blocker ?? "No update check yet."}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={updateChecking || !onCheckUpdate} onClick={() => void onCheckUpdate?.()}>{updateChecking ? "Checking…" : "Check now"}</Button>
              <UpdateAction info={updateInfo ?? null} onUpdate={() => void onApplyUpdate?.()} />
            </div>
          </div>
        </Card>
        <Card>
          <Problem failure={failedHere("updates")} />
          {server ? (
            <SettingRow title="Check for updates" description="Once every 6 hours, Switchboard runs one git fetch against your clone's own remote. Nothing else is sent.">
              {({ controlId, descriptionId }) => <Switch id={controlId} checked={server.updateCheck !== false} onCheckedChange={(on) => void update({ updateCheck: on }, "updates")} aria-describedby={descriptionId} data-setting="updateCheck" />}
            </SettingRow>
          ) : failure?.at === "load" ? null : <Loading />}
        </Card>
      </>
    ),
    integrations: (
      <IntegrationsSettings
        server={server}
        onAfk={(patch) => void update(patch, "afk")}
        problem={<Problem failure={failedHere("afk")} />}
        placeholder={failure?.at === "load" ? null : <Loading />}
        onServerStale={() => setAttempt((n) => n + 1)}
        {...(integrationsApi ? { api: integrationsApi } : {})}
        {...(initialIntegrations ? { initialIntegrations } : {})}
      />
    ),
  };

  return (
    <div className="flex min-h-dvh flex-col">
      <AppHeader variant="page" {...header} theme={theme} settingsCurrent />
      <main className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-4 pt-8 pb-16" data-settings-page>
        <div>
          <h1 ref={heading} tabIndex={-1} className={cn("text-2xl font-bold tracking-[-0.01em] text-balance", FOCUS_TARGET)}>
            Settings
          </h1>
          <p className="mt-2 text-sm text-pretty text-muted-foreground">Preferences for this browser and for SwitchBoard on this computer.</p>
        </div>
        <div className="flex flex-col gap-8 md:grid md:grid-cols-[13rem_minmax(0,1fr)] md:gap-10">
          <SettingsNav current={section} />
          <div className="max-w-2xl min-w-0">
            <Section key={section} id={section} headingRef={sectionHeading}>
              {panels[section]}
            </Section>
          </div>
        </div>
      </main>
    </div>
  );
}
