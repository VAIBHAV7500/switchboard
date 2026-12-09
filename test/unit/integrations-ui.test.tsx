import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createStore, migrate, openDb } from "../../src/server/db";
import { createServer, type AppServer, type IntegrationsDeps } from "../../src/server/http";
import { IntegrationsSettings, SLACK_NEW_APP_URL, UNAVAILABLE_TEXT, type IntegrationsSettingsProps } from "../../web/components/IntegrationsSettings";
import type { IntegrationStatus, ServerSettings } from "../../web/lib/api";
import { tmp } from "../helpers";

describe("/api/integrations", () => {
  const TOKEN = "a".repeat(64);
  let server: AppServer | undefined;
  afterEach(() => server?.stop(true));
  const STATUS: IntegrationStatus[] = [
    { kind: "slack", state: "disconnected" },
    { kind: "telegram", state: "connected", account: "@sb_bot" },
  ];

  function start(integrations?: IntegrationsDeps) {
    const db = openDb(join(tmp(), "sb.db"));
    migrate(db);
    server = createServer({ store: createStore(db), token: TOKEN, port: 0, version: "test", ...(integrations ? { integrations } : {}) });
    const base = `http://127.0.0.1:${server.port}`;
    const headers = { Authorization: `Bearer ${TOKEN}`, Origin: base, "Content-Type": "application/json" };
    return { base, headers };
  }

  function fake() {
    const calls: [string, ...unknown[]][] = [];
    const deps: IntegrationsDeps = {
      status: () => STATUS,
      connect: async (kind, body) => (calls.push(["connect", kind, body]), kind === "slack" ? { ok: false, status: 400, error: "The bot token starts with xoxb-." } : { ok: true }),
      check: async (kind, body) => (calls.push(["check", kind, body]), kind === "slack" ? { ok: false, status: 502, error: "Slack refused: invalid_auth" } : { ok: true, detail: "The token works: it belongs to @sb_bot." }),
      disconnect: (kind) => (calls.push(["disconnect", kind]), { ok: true }),
      test: async (kind) => (calls.push(["test", kind]), { ok: false, status: 502, error: "couldn’t send it: blocked" }),
    };
    return { calls, deps };
  }

  test("GET lists every app's status", async () => {
    const { base, headers } = start(fake().deps);
    const res = await fetch(`${base}/api/integrations`, { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ integrations: STATUS });
  });

  test("POST /:kind connects with the body; POST /:kind/disconnect and /:kind/test act; each answers the list or the reason", async () => {
    const f = fake();
    const { base, headers } = start(f.deps);
    const ok = await fetch(`${base}/api/integrations/telegram`, { method: "POST", headers, body: JSON.stringify({ botToken: "t" }) });
    expect([ok.status, await ok.json()]).toEqual([200, { integrations: STATUS }]);
    const bad = await fetch(`${base}/api/integrations/slack`, { method: "POST", headers, body: JSON.stringify({}) });
    expect([bad.status, await bad.json()]).toEqual([400, { error: "The bot token starts with xoxb-." }]);
    expect((await fetch(`${base}/api/integrations/telegram/disconnect`, { method: "POST", headers })).status).toBe(200);
    const tested = await fetch(`${base}/api/integrations/telegram/test`, { method: "POST", headers });
    expect([tested.status, await tested.json()]).toEqual([502, { error: "couldn’t send it: blocked" }]);
    expect(f.calls).toEqual([["connect", "telegram", { botToken: "t" }], ["connect", "slack", {}], ["disconnect", "telegram"], ["test", "telegram"]]);
  });

  test("POST /:kind/check tests credentials without connecting: what was found, or why they don't work", async () => {
    const f = fake();
    const { base, headers } = start(f.deps);
    const ok = await fetch(`${base}/api/integrations/telegram/check`, { method: "POST", headers, body: JSON.stringify({ botToken: "t" }) });
    expect([ok.status, await ok.json()]).toEqual([200, { detail: "The token works: it belongs to @sb_bot." }]);
    const bad = await fetch(`${base}/api/integrations/slack/check`, { method: "POST", headers, body: JSON.stringify({ botToken: "x" }) });
    expect([bad.status, await bad.json()]).toEqual([502, { error: "Slack refused: invalid_auth" }]);
    expect((await fetch(`${base}/api/integrations/slack/check`, { method: "POST", headers, body: "not json" })).status).toBe(400);
    expect(f.calls).toEqual([["check", "telegram", { botToken: "t" }], ["check", "slack", { botToken: "x" }]]);
  });

  test("wrong methods 405, unknown paths 404, no credential 401, a foreign Origin 403, and 501 without the dependency", async () => {
    const { base, headers } = start(fake().deps);
    expect((await fetch(`${base}/api/integrations`, { method: "POST", headers })).status).toBe(405);
    expect((await fetch(`${base}/api/integrations/telegram`, { headers })).status).toBe(405);
    expect((await fetch(`${base}/api/integrations/telegram/explode`, { method: "POST", headers })).status).toBe(404);
    expect((await fetch(`${base}/api/integrations`)).status).toBe(401);
    expect((await fetch(`${base}/api/integrations/telegram`, { method: "POST", headers: { ...headers, Origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
    server?.stop(true);
    const bare = start();
    expect((await fetch(`${bare.base}/api/integrations`, { headers: bare.headers })).status).toBe(501);
  });
});

describe("<IntegrationsSettings>", () => {
  const server = (over: Partial<ServerSettings> = {}): ServerSettings => ({ notifyOn: ["error"], macNotifications: true, webApprovals: false, afk: false, afkChannel: null, afkChannels: [], afkNotifyOn: ["needs_approval", "waiting_for_input", "error"], macNotificationsForcedOff: false, ...over });
  const none: IntegrationStatus[] = [
    { kind: "slack", state: "disconnected" },
    { kind: "telegram", state: "disconnected" },
  ];
  const render = (over: Partial<IntegrationsSettingsProps> = {}) =>
    renderToStaticMarkup(<IntegrationsSettings server={server()} onAfk={() => {}} problem={null} placeholder={<p>Loading…</p>} onServerStale={() => {}} initialIntegrations={none} {...over} />);
  /** AFK mode itself is switched from the board's header or `sb afk`. */
  const expectNoSwitch = (html: string) => {
    expect(html).not.toContain('data-setting="afk"');
  };
  const radio = (html: string, value: string) => html.match(new RegExp(`<input[^>]*value="${value}"[^>]*>`))?.[0] ?? "";
  const card = (html: string, kind: string) => html.match(new RegExp(`<section[^>]*data-integration="${kind}"[\\s\\S]*?</section>`))?.[0] ?? "";
  const telegramOnly: IntegrationStatus[] = [none[0]!, { kind: "telegram", state: "connected", account: "@sb_bot" }];

  test("with nothing connected: no AFK switch and nothing about AFK mode; both apps offer to connect", () => {
    const html = render();
    expectNoSwitch(html);
    expect(html).not.toContain("data-afk-how");
    expect(html).not.toContain("data-afk-privacy");
    const telegram = card(html, "telegram");
    expect(telegram).toContain("Not connected");
    expect(telegram).toMatch(/<input[^>]*type="password"/);
    expect(telegram).toContain(">Bot token</label>");
    const slack = card(html, "slack");
    for (const label of ["Bot token", "App-level token", "Your member ID"]) expect(slack).toContain(`>${label}</label>`);
    expect(slack).toContain("data-copy-manifest");
    expect(slack).toContain(`href="${SLACK_NEW_APP_URL}"`);
    expect(slack).toContain('rel="noopener noreferrer"');
    expect(slack).toContain("socket_mode_enabled");
    expect(html).toContain(UNAVAILABLE_TEXT.replaceAll("’", "’"));
  });

  test("with Telegram connected: says how to turn AFK mode on, where requests go and what leaves the computer", () => {
    for (const afk of [true, false]) {
      const html = render({ initialIntegrations: telegramOnly, server: server({ afk, webApprovals: afk, afkChannel: "telegram" }) });
      expectNoSwitch(html);
      expect(html).toMatch(/data-afk-how[^>]*>Turn AFK mode on with the <strong[^>]*>AFK<\/strong> button on the board, or <code[^>]*>sb afk on<\/code>/);
      expect(html).toMatch(/It messages (<!-- -->)?Telegram(<!-- -->)? when a session needs you/);
      expect(html).toMatch(/data-afk-privacy[^>]*>While AFK mode is on, each request’s tool, input \(shortened\), Claude’s Why narration, folder and branch are sent to (<!-- -->)?Telegram/);
    }
    const html = render({ initialIntegrations: telegramOnly, server: server({ afk: true, webApprovals: true, afkChannel: "telegram" }) });
    const telegram = card(html, "telegram");
    expect(telegram).toContain("Connected");
    expect(telegram).toContain("@sb_bot");
    expect(telegram).toContain('data-integration-action="test"');
    expect(telegram).toContain('data-integration-action="disconnect"');
    expect(telegram).not.toContain("<input");
    expect(html).not.toContain('data-segmented="afkChannel"');
  });

  test("reply switch defaults off, reflects the saved preference and explains its limits", () => {
    const off = render({ initialIntegrations: telegramOnly, server: server({ afkChannel: "telegram" }) });
    const on = render({ initialIntegrations: telegramOnly, server: server({ afkChannel: "telegram", afkReplies: true }) });
    const toggle = (html: string) => html.match(/<button[^>]*data-setting="afkReplies"[^>]*>/)?.[0] ?? "";
    expect(toggle(off)).toContain('aria-checked="false"');
    expect(toggle(on)).toContain('aria-checked="true"');
    expect(off).toContain("Let me reply to sessions from Slack or Telegram");
    expect(off).toContain("What you send is typed into the session as if you typed it.");
    expect(off).toContain("Messages starting with !, / or # are refused.");
  });

  test("while pairing: the link opens Telegram safely, with a way to cancel", () => {
    const pairLink = `https://t.me/sb_bot?start=${"a".repeat(32)}`;
    const html = card(render({ initialIntegrations: [none[0]!, { kind: "telegram", state: "pairing", account: "@sb_bot", pairLink }] }), "telegram");
    expect(html).toContain("Waiting for Start");
    expect(html).toMatch(new RegExp(`<a href="${pairLink.replace("?", "\\?")}" target="_blank" rel="noopener noreferrer"`));
    expect(html).toContain('data-integration-action="cancel"');
  });

  test("with both connected: a choice of where to send, showing the chosen one (or the first when none is chosen)", () => {
    const both: IntegrationStatus[] = [
      { kind: "slack", state: "connected", account: "Acme" },
      { kind: "telegram", state: "connected", account: "@sb_bot" },
    ];
    const chosen = render({ initialIntegrations: both, server: server({ afkChannel: "telegram" }) });
    expectNoSwitch(chosen);
    expect(chosen).toContain('data-segmented="afkChannel"');
    expect(chosen).toMatch(/data-afk-privacy[^>]*>[^<]*sent to (<!-- -->)?Telegram/);
    expect(radio(chosen, "telegram")).toContain('checked=""');
    expect(radio(chosen, "slack")).not.toContain("checked");
    const fallback = render({ initialIntegrations: both, server: server({ afkChannel: null }) });
    expect(radio(fallback, "slack")).toContain('checked=""');
    expect(card(chosen, "slack")).toContain("Connected to <strong");
  });

  test("an app that can't be reached says so in an alert", () => {
    const html = card(render({ initialIntegrations: [{ kind: "slack", state: "connected", account: "Acme", error: "invalid_auth" }, none[1]!] }), "slack");
    expect(html).toMatch(/<div role="alert"[^>]*><p[^>]*>invalid_auth<\/p>/);
  });

  test("while the server's settings load, AFK mode shows the placeholder; the apps still show", () => {
    const html = render({ server: undefined });
    expect(html).toContain("<p>Loading…</p>");
    expectNoSwitch(html);
    expect(html).toContain('data-integration="telegram"');
  });

  test("AFK mode's statuses: chips for each, the defaults chosen; the privacy line names Claude's message only when Your turn is chosen", () => {
    const telegramOnly: IntegrationStatus[] = [none[0]!, { kind: "telegram", state: "connected", account: "@sb_bot" }];
    const chip = (html: string, status: string) => html.match(new RegExp(`<button[^>]*data-setting="afkNotifyOn.${status}"[^>]*>`))?.[0] ?? "";
    const html = render({ initialIntegrations: telegramOnly, server: server({ afkChannel: "telegram" }) });
    expect(html).toContain(">Message me when a session is</span>");
    for (const [status, on] of [["needs_approval", true], ["waiting_for_input", true], ["error", true], ["idle", false], ["ended", false]] as const) expect(chip(html, status)).toContain(`aria-pressed="${on}"`);
    expect(html).toContain("and so is Claude’s last message when it’s your turn");
    const quiet = render({ initialIntegrations: telegramOnly, server: server({ afkChannel: "telegram", afkNotifyOn: ["needs_approval"] }) });
    expect(quiet).not.toContain("Claude’s last message");
    expect(render()).not.toContain("afkNotifyOn.");
  });

  test("a Slack app other programs share shows its warning in the card's alert, beside any error", () => {
    const warning = "This Slack app has 3 other connections: other programs use it too.";
    const html = card(render({ initialIntegrations: [{ kind: "slack", state: "connected", account: "Acme", warning }, none[1]!] }), "slack");
    expect(html).toMatch(/<div role="alert"[^>]*>.*data-integration-warning[^>]*>This Slack app has 3 other connections/);
    expect(card(render(), "slack")).toContain("Create a <strong");
    expect(card(render(), "slack")).toContain("Don’t reuse an app other programs connect to");
  });
});
