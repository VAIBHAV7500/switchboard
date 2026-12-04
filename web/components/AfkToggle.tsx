import { Smartphone } from "lucide-react";
import { CHANNEL_LABELS } from "../../src/core/types";
import type { ServerSettings } from "../lib/api";
import { settingsHref } from "../lib/route";
import { Button, buttonVariants } from "./ui/button";
import { ErrorText } from "./ui/error-text";

export type AfkSettings = Pick<ServerSettings, "afk" | "afkChannel" | "afkChannels">;

export const AFK_SETUP_HREF = settingsHref("integrations");

/** What a change that didn't save says, in view: the server's reason and the way to retry. */
export const afkFailedText = (reason: string) => `Couldn’t change AFK mode (${reason}). Press AFK to try again.`;

interface Props {
  /** Undefined until the server's settings arrive: nothing is shown meanwhile. */
  settings?: AfkSettings;
  onToggle(): void;
  /** Why the last change didn't save. */
  error?: string;
}

/**
 * The board's AFK switch: on, permission requests and Claude's questions also go to Slack or Telegram. With no app
 * connected it is a link to Settings → Integrations instead, since there is nothing to switch on yet.
 */
export function AfkToggle({ settings, onToggle, error }: Props) {
  if (!settings) return null;
  const channel = settings.afkChannel && settings.afkChannels.includes(settings.afkChannel) ? settings.afkChannel : settings.afkChannels[0];
  if (!channel) {
    return (
      <a href={AFK_SETUP_HREF} className={buttonVariants({ variant: "outline", size: "sm" })} title="Connect Slack or Telegram to answer requests while you’re away" data-afk-toggle="setup">
        <Smartphone aria-hidden="true" />
        Set up AFK
      </a>
    );
  }
  const on = settings.afk;
  const label = CHANNEL_LABELS[channel];
  // Outlined in both states, like Alerts: the filled fill belongs to New session. On adds a foreground edge.
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        aria-pressed={on}
        onClick={onToggle}
        title={on ? `Requests also go to ${label}. Turn off when you’re back.` : `Send requests to ${label} while you’re away`}
        className="aria-pressed:border-foreground"
        data-afk-toggle={on ? "on" : "off"}
      >
        <Smartphone aria-hidden="true" />
        {on ? `AFK on · ${label}` : "AFK off"}
      </Button>
      <span role="alert" className="empty:hidden">
        {error ? <ErrorText className="max-w-72">{afkFailedText(error)}</ErrorText> : null}
      </span>
    </>
  );
}
