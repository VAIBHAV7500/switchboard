import { Plus, Settings } from "lucide-react";
import type { ReactNode } from "react";
import type { SessionState, UsageSummary } from "../../src/core/types";
import type { UpdateInfo } from "../../src/core/update";
import { BOARD_HREF, SETTINGS_HREF } from "../lib/route";
import type { Connection } from "../lib/store";
import type { Theme } from "../lib/theme";
import { cn } from "../lib/utils";
import { groupSessions } from "../lib/view";
import { AfkToggle, type AfkSettings } from "./AfkToggle";
import { AlertsToggle, type AlertPermission } from "./AlertsToggle";
import { SwitchboardMark } from "./SwitchboardMark";
import { ThemeToggle } from "./ThemeToggle";
import { UsageHeader } from "./UsageHeader";
import { Button, buttonVariants } from "./ui/button";

export interface AppHeaderProps {
  sessions: SessionState[];
  now: number;
  connection: Connection;
  alertsEnabled: boolean;
  alertPermission: AlertPermission;
  onToggleAlerts(): void;
  onNewSession(): void;
  usage?: UsageSummary;
  theme?: Theme;
  onToggleTheme?(): void;
  inert?: boolean;
  /** On the Settings page: its header link is marked as the current page. */
  settingsCurrent?: boolean;
  /** AFK mode, switched from the board's header (or `sb afk`); Settings → Integrations only picks where it sends. */
  afk?: AfkSettings;
  onToggleAfk?(): void;
  afkError?: string;
  updateInfo?: UpdateInfo | null;
}

const CONNECTION_TEXT: Record<Connection, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Reconnecting…",
  "signed-out": "Signed out",
};

function ConnectionStatus({ connection }: { connection: Connection }) {
  return (
    <span className="flex items-center gap-2 text-sm text-muted-foreground" data-connection={connection}>
      <span aria-hidden="true" className={cn("size-2 rounded-full", connection === "live" ? "bg-active" : "bg-attention")} />
      {CONNECTION_TEXT[connection]}
    </span>
  );
}

function summary(g: ReturnType<typeof groupSessions>): string {
  return [`${g.needsYou.length} need you`, `${g.working.length} working`, `${g.idle.length} idle`].join(" · ");
}

/**
 * The app's header. On the board the name is the page's heading, and the header is sticky from 1024px with the
 * stage row (`children`) under it, on its own transition layer so sliding cards pass under it. On a session page
 * the session is the heading, so the name is a link back to the board, and so is the mark: a click target only,
 * out of the tab order and hidden from screen readers, since the name already is that link for them.
 */
export function AppHeader({ variant, children, ...p }: AppHeaderProps & { variant: "board" | "page"; children?: ReactNode }) {
  const board = variant === "board";
  return (
    <header
      inert={p.inert || undefined}
      className={cn("z-10 border-b bg-background/95", board && "lg:sticky lg:top-0 lg:backdrop-blur")}
      style={board ? { viewTransitionName: "sb-header" } : undefined}
    >
      <div className="mx-auto flex max-w-[96rem] flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3">
        <div className="flex items-center gap-3">
          {board ? (
            <SwitchboardMark />
          ) : (
            <a href={BOARD_HREF} tabIndex={-1} aria-hidden="true" className="shrink-0 rounded-[10px] hover:opacity-80" data-brand-logo>
              <SwitchboardMark />
            </a>
          )}
          <div>
            {board ? (
              <h1 className="text-lg font-bold">SwitchBoard</h1>
            ) : (
              <a href={BOARD_HREF} className="rounded-sm text-lg font-bold hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" data-brand>
                SwitchBoard
              </a>
            )}
            {p.updateInfo ? <span className="ml-2 hidden text-sm tabular-nums text-muted-foreground sm:inline" title={p.updateInfo.current.commit}>v{p.updateInfo.current.version}</span> : null}
            <p className="text-sm text-muted-foreground">{summary(groupSessions(p.sessions, p.now))}</p>
          </div>
        </div>
        <UsageHeader usage={p.usage} now={p.now} sessions={p.sessions} />
        <div className="flex flex-wrap items-center gap-3">
          <ConnectionStatus connection={p.connection} />
          <AlertsToggle enabled={p.alertsEnabled} permission={p.alertPermission} onToggle={p.onToggleAlerts} />
          {board && p.onToggleAfk && p.connection !== "signed-out" ? <AfkToggle settings={p.afk} onToggle={p.onToggleAfk} {...(p.afkError ? { error: p.afkError } : {})} /> : null}
          {p.onToggleTheme ? <ThemeToggle theme={p.theme ?? "dark"} onToggle={p.onToggleTheme} /> : null}
          <a
            href={SETTINGS_HREF}
            aria-label="Settings"
            aria-current={p.settingsCurrent ? "page" : undefined}
            title="Settings"
            className={cn(buttonVariants({ variant: "outline", size: "icon-sm" }), "aria-[current=page]:bg-muted")}
            data-settings-link
          >
            <Settings aria-hidden="true" />
          </a>
          {p.connection === "signed-out" ? null : (
            <Button size="sm" onClick={p.onNewSession} data-new-session>
              <Plus aria-hidden="true" />
              New session
            </Button>
          )}
        </div>
      </div>
      {children}
    </header>
  );
}
