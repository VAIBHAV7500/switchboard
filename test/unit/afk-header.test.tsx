import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AFK_SETUP_HREF, AfkToggle, type AfkSettings } from "../../web/components/AfkToggle";
import { AppHeader, type AppHeaderProps } from "../../web/components/AppHeader";
import { IntegrationsSettings } from "../../web/components/IntegrationsSettings";
import type { IntegrationStatus, ServerSettings } from "../../web/lib/api";
import { parseMessage } from "../../web/lib/live";
import { initialState, reducer } from "../../web/lib/store";

const settings = (over: Partial<ServerSettings> = {}): ServerSettings => ({
  notifyOn: ["error"],
  macNotifications: true,
  webApprovals: false,
  afk: false,
  afkChannel: null,
  afkChannels: [],
  afkNotifyOn: ["needs_approval", "waiting_for_input", "error"],
  macNotificationsForcedOff: false,
  ...over,
});
const toggle = (s?: AfkSettings, error?: string) => renderToStaticMarkup(<AfkToggle {...(s ? { settings: s } : {})} onToggle={() => {}} {...(error ? { error } : {})} />);
const tag = (html: string) => html.match(/<(a|button)[^>]*data-afk-toggle[^>]*>/)?.[0] ?? "";

describe("<AfkToggle>", () => {
  test("nothing until the server's settings arrive", () => {
    expect(toggle()).toBe("");
  });

  test("with no app connected it links to Settings → Integrations, since there is nothing to switch on", () => {
    const html = toggle(settings());
    expect(tag(html)).toMatch(/^<a /);
    expect(tag(html)).toContain(`href="${AFK_SETUP_HREF}"`);
    expect(html).toContain("Set up AFK");
    expect(AFK_SETUP_HREF).toBe("#/settings/integrations");
  });

  test("off: a toggle button, not pressed, saying where requests would go", () => {
    const html = toggle(settings({ afkChannels: ["telegram"] }));
    expect(tag(html)).toMatch(/^<button /);
    expect(tag(html)).toContain('aria-pressed="false"');
    expect(tag(html)).toContain('title="Send requests to Telegram while you’re away"');
    expect(html).toContain("AFK off");
  });

  test("on: pressed, and names the app requests go to (the chosen one, or the first connected)", () => {
    expect(toggle(settings({ afk: true, afkChannel: "slack", afkChannels: ["slack", "telegram"] }))).toContain("AFK on · Slack");
    const fallback = toggle(settings({ afk: true, afkChannel: "slack", afkChannels: ["telegram"] }));
    expect(tag(fallback)).toContain('aria-pressed="true"');
    expect(fallback).toContain("AFK on · Telegram");
  });

  test("a change that didn't save is said in view, in an alert: the reason and how to retry, never only on hover", () => {
    const html = toggle(settings({ afkChannels: ["telegram"] }), "connect Slack or Telegram first");
    expect(html).toMatch(/<span role="alert"[^>]*>.*Couldn’t change AFK mode \(connect Slack or Telegram first\)\. Press AFK to try again\./s);
    expect(html).not.toContain('title="connect Slack or Telegram first"');
    // The region is there before any failure, so the message is announced when it appears.
    expect(toggle(settings({ afkChannels: ["telegram"] }))).toMatch(/<span role="alert"[^>]*><\/span>/);
  });

  test("on and off are both outlined (the filled fill is New session's); on adds a foreground edge", () => {
    for (const afk of [true, false]) {
      const button = tag(toggle(settings({ afk, afkChannel: "telegram", afkChannels: ["telegram"] })));
      expect(button).not.toContain("bg-foreground");
      expect(button).toContain("aria-pressed:border-foreground");
      expect(button).toContain(`aria-pressed="${afk}"`);
    }
  });
});

describe("the AFK toggle in the header", () => {
  const props = (over: Partial<AppHeaderProps> = {}): AppHeaderProps => ({
    sessions: [],
    now: 0,
    connection: "live",
    alertsEnabled: false,
    alertPermission: "granted",
    onToggleAlerts: () => {},
    onNewSession: () => {},
    afk: settings({ afkChannels: ["telegram"] }),
    onToggleAfk: () => {},
    ...over,
  });

  test("is on the board's header, beside Alerts", () => {
    const html = renderToStaticMarkup(<AppHeader variant="board" {...props()} />);
    expect(html).toContain("data-afk-toggle");
    expect(html.indexOf("data-alerts-toggle")).toBeLessThan(html.indexOf("data-afk-toggle"));
  });

  test("isn't on other pages' headers, or while signed out", () => {
    expect(renderToStaticMarkup(<AppHeader variant="page" {...props()} />)).not.toContain("data-afk-toggle");
    expect(renderToStaticMarkup(<AppHeader variant="board" {...props({ connection: "signed-out" })} />)).not.toContain("data-afk-toggle");
  });
});

describe("settings over the live feed", () => {
  test("a settings message is read; one without AFK fields is ignored", () => {
    const s = settings({ afk: true, afkChannel: "telegram", afkChannels: ["telegram"] });
    expect(parseMessage(JSON.stringify({ type: "settings", settings: s }))).toEqual({ type: "settings", settings: s });
    expect(parseMessage(JSON.stringify({ type: "settings", settings: { notifyOn: [] } }))).toBeUndefined();
  });

  test("the store keeps the latest", () => {
    const s = settings({ afkChannels: ["slack"] });
    expect(reducer(initialState, { type: "settings", settings: s }).settings).toEqual(s);
  });
});

describe("testing tokens before connecting", () => {
  const none: IntegrationStatus[] = [
    { kind: "slack", state: "disconnected" },
    { kind: "telegram", state: "disconnected" },
  ];
  const html = renderToStaticMarkup(<IntegrationsSettings server={settings()} onAfk={() => {}} problem={null} placeholder={null} onServerStale={() => {}} initialIntegrations={none} />);
  const card = (kind: string) => html.match(new RegExp(`<section[^>]*data-integration="${kind}"[\\s\\S]*?</section>`))?.[0] ?? "";

  test("each form has Test beside Connect; Test doesn't submit the form", () => {
    for (const [kind, label] of [
      ["telegram", "Test token"],
      ["slack", "Test tokens"],
    ]) {
      const button = card(kind).match(/<button[^>]*data-integration-action="check"[^>]*>([^<]*)</);
      expect(button?.[0]).toContain('type="button"');
      expect(button?.[1]).toBe(label);
      expect(card(kind)).toMatch(/<button type="submit"[^>]*data-integration-action="connect"/);
    }
  });

  test("the hints say what Test checks and that nothing is saved", () => {
    expect(card("telegram")).toContain("Test token asks Telegram whether it works, without saving it.");
    expect(card("slack")).toContain("Test tokens checks all three with Slack and sends you a test message, without saving them.");
  });
});
