import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { loadOrCreateConfig, readSettings, updateSettings } from "../../src/core/config";
import { createStore, migrate, openDb } from "../../src/server/db";
import { createServer, type AppServer } from "../../src/server/http";
import { defaultHarnessOptions, optimisticSaver, Problem, SETTINGS_LABELS, SettingsPage, type SettingsPageProps } from "../../web/components/SettingsPage";
import type { ServerSettings } from "../../web/lib/api";
import { loadPrefs } from "../../web/lib/notify";
import { parseRoute, SETTINGS_HREF, SETTINGS_SECTIONS, settingsHref, type SettingsSection } from "../../web/lib/route";
import { tmp } from "../helpers";

const configPath = () => join(tmp(), "config.json");

describe("server settings in config.json", () => {
  test("defaults when the file is missing: the usual statuses, macOS notifications on, web approvals off", () => {
    expect(readSettings(configPath(), {})).toEqual({
      updateCheck: true,
      defaultHarness: "claude",
      notifyOn: ["needs_approval", "waiting_for_input", "error"],
      macNotifications: true,
      webApprovals: false,
      afk: false,
      afkChannel: null,
      afkReplies: false, afkNotifyOn: ["needs_approval", "waiting_for_input", "error"],
      macNotificationsForcedOff: false,
    });
  });

  test("a valid partial update is saved, keeps the token and port, stays 0600, and is what loadOrCreateConfig sees", () => {
    const path = configPath();
    const before = loadOrCreateConfig(path, {});
    const next = updateSettings(path, { webApprovals: true, notifyOn: ["idle", "error", "idle"] }, {});
    expect(next).toMatchObject({ webApprovals: true, notifyOn: ["idle", "error"], macNotifications: true });
    expect(loadOrCreateConfig(path, {})).toMatchObject({ token: before.token, port: before.port, webApprovals: true, notifyOn: ["idle", "error"] });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    updateSettings(path, { macNotifications: false }, {});
    expect(readSettings(path, {})).toMatchObject({ macNotifications: false, webApprovals: true });
  });

  test("invalid updates are refused and nothing is written", () => {
    const path = configPath();
    writeFileSync(path, JSON.stringify({ token: "t", webApprovals: false }));
    const cases: [unknown, string][] = [
      [null, "settings must be an object"],
      [[], "settings must be an object"],
      [{ webApprovals: "yes" }, "webApprovals must be true or false"],
      [{ macNotifications: 1 }, "macNotifications must be true or false"],
      [{ notifyOn: "error" }, "notifyOn must list known statuses"],
      [{ notifyOn: ["bogus"] }, "notifyOn must list known statuses"],
      [{ notifyOn: [] }, "pick at least one status"],
      [{ token: "x" }, "unknown setting: token"],
      [{ port: 1 }, "unknown setting: port"],
    ];
    for (const [patch, error] of cases) expect(updateSettings(path, patch, {})).toBe(error);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ token: "t", webApprovals: false });
  });

  test("SWITCHBOARD_NOTIFY=off is reported, without changing what's stored", () => {
    expect(readSettings(configPath(), { SWITCHBOARD_NOTIFY: "off" })).toMatchObject({ macNotifications: true, macNotificationsForcedOff: true });
  });
});

describe("/api/settings", () => {
  const TOKEN = "a".repeat(64);
  let server: AppServer | undefined;
  afterEach(() => server?.stop(true));

  function start(withSettings: boolean) {
    const db = openDb(join(tmp(), "sb.db"));
    migrate(db);
    const path = configPath();
    server = createServer({
      store: createStore(db),
      token: TOKEN,
      port: 0,
      version: "test",
      ...(withSettings ? { settings: { read: () => readSettings(path, {}), update: (p: unknown) => updateSettings(path, p, {}) } } : {}),
    });
    const base = `http://127.0.0.1:${server.port}`;
    const headers = { Authorization: `Bearer ${TOKEN}`, Origin: base, "Content-Type": "application/json" };
    return { url: `${base}/api/settings`, headers, path };
  }

  test("GET answers the settings; POST saves and answers the new ones", async () => {
    const { url, headers, path } = start(true);
    const got = await fetch(url, { headers });
    expect(got.status).toBe(200);
    expect(((await got.json()) as { settings: ServerSettings }).settings.webApprovals).toBe(false);
    const saved = await fetch(url, { method: "POST", headers, body: JSON.stringify({ webApprovals: true }) });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { settings: ServerSettings }).settings.webApprovals).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).webApprovals).toBe(true);
  });

  test("a bad update is 400 with the reason; other methods 405; no token 401; foreign Origin 403", async () => {
    const { url, headers } = start(true);
    const bad = await fetch(url, { method: "POST", headers, body: JSON.stringify({ token: "x" }) });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "unknown setting: token" });
    expect((await fetch(url, { method: "PUT", headers })).status).toBe(405);
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { method: "POST", headers: { ...headers, Origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
  });

  test("without the settings dependency it answers 501", async () => {
    const { url, headers } = start(false);
    expect((await fetch(url, { headers })).status).toBe(501);
  });
});

describe("the settings route", () => {
  test("#/settings is Settings on Appearance; a known section after it opens that section", () => {
    expect(parseRoute(SETTINGS_HREF)).toEqual({ view: "settings", section: "appearance" });
    expect(parseRoute("#/settings/")).toEqual({ view: "settings", section: "appearance" });
    for (const section of SETTINGS_SECTIONS) expect(parseRoute(`#/settings/${section}`)).toEqual({ view: "settings", section });
  });

  test("an unknown section falls back to Appearance; deeper paths and a session's 'settings' tab are not Settings", () => {
    expect(parseRoute("#/settings/x")).toEqual({ view: "settings", section: "appearance" });
    expect(parseRoute("#/settings/a/b")).toEqual({ view: "board" });
    expect(parseRoute("#/sessions/abc/settings")).toEqual({ view: "session", id: "abc", tab: "activity" });
  });

  test("each section's link leads back to it; Appearance's is plain #/settings", () => {
    expect(settingsHref()).toBe(SETTINGS_HREF);
    expect(settingsHref("appearance")).toBe(SETTINGS_HREF);
    for (const section of SETTINGS_SECTIONS) expect(parseRoute(settingsHref(section))).toEqual({ view: "settings", section });
  });
});

describe("browser alert statuses", () => {
  const store = (value: unknown) => ({ getItem: () => JSON.stringify(value), setItem: () => {} });
  test("any status the page offers is kept; unknown ones are dropped", () => {
    expect(loadPrefs(store({ enabled: true, statuses: ["idle", "ended", "bogus"] }))).toEqual({ enabled: true, statuses: ["idle", "ended"] });
  });
});

describe("<SettingsPage>", () => {
  const noop = () => {};
  const server: ServerSettings = { notifyOn: ["error"], macNotifications: true, webApprovals: true, afk: false, afkChannel: null, afkChannels: [], afkNotifyOn: ["needs_approval", "waiting_for_input", "error"], macNotificationsForcedOff: false };
  const props = (over: Partial<SettingsPageProps> = {}): SettingsPageProps => ({
    section: "appearance",
    sessions: [],
    now: 0,
    connection: "live",
    alertsEnabled: true,
    alertPermission: "granted",
    onToggleAlerts: noop,
    onNewSession: noop,
    theme: "light",
    onTheme: noop,
    alertPrefs: { enabled: true, statuses: ["needs_approval", "idle"] },
    onAlertStatuses: noop,
    soundPrefs: { enabled: true, sounds: { needs_approval: "bell", error: "none", waiting_for_input: "ping", idle: "none", ended: "soft" } },
    onSoundPrefs: noop,
    onPreviewSound: noop,
    initialServer: server,
    initialHarnesses: [{ id: "claude", installed: true }, { id: "codex", installed: true }, { id: "opencode", installed: false }],
    ...over,
  });
  const render = (over: Partial<SettingsPageProps> = {}) => renderToStaticMarkup(<SettingsPage {...props(over)} />);
  const at = (section: SettingsSection, over: Partial<SettingsPageProps> = {}) => render({ ...over, section });
  /** The opening tag of the control with this `data-setting`. */
  const control = (html: string, name: string) => html.match(/<(input|button|select)[^>]*>/g)?.find((tag) => tag.includes(`data-setting="${name}"`)) ?? "";
  const on = (html: string, name: string) => /checked=""|aria-checked="true"|aria-pressed="true"/.test(control(html, name));
  const menuLink = (html: string, section: SettingsSection) => html.match(/<a[^>]*>/g)?.find((tag) => tag.includes(`data-settings-section="${section}"`)) ?? "";

  test("shows the saved default coding agent with accessible options", () => {
    const html = render({ initialServer: { ...server, defaultHarness: "codex" } });
    expect(html).toContain("Default coding agent");
    expect(html.match(/<select[^>]*data-default-harness-select[^>]*>/)?.[0]).toContain("aria-describedby=");
    expect(html).toContain('<option value="codex" selected="">Codex</option>');
    expect(html).toContain('<option value="claude">Claude Code</option>');
    expect(html).not.toContain('<option value="opencode">OpenCode</option>');
    expect(defaultHarnessOptions("opencode", [{ id: "codex", installed: true }, { id: "opencode", installed: false }])).toEqual([
      { value: "codex", label: "Codex" }, { value: "opencode", label: "OpenCode (not installed)" },
    ]);
  });

  test("the menu: a labelled nav with a link per section, each with its heading and summary, the shown one marked current", () => {
    const html = at("notifications");
    expect(html).toContain('<nav aria-label="Settings sections">');
    for (const section of SETTINGS_SECTIONS) {
      const link = menuLink(html, section);
      expect(link).toContain(`href="${settingsHref(section)}"`);
      expect(link.includes('aria-current="page"')).toBe(section === "notifications");
      expect(link).not.toContain("aria-describedby");
    }
    for (const label of ["Appearance", "Notifications", "Approvals", "Integrations", "Theme, default coding agent", "Browser alerts, sounds, macOS", "Web approvals", "AFK mode, Slack, Telegram"]) expect(html).toContain(`>${label}</span>`);
  });

  test("only the chosen section's settings are shown, under its own heading", () => {
    const shown: Record<SettingsSection, string[]> = {
      appearance: ["theme.dark"],
      notifications: ["browserAlerts", "macNotifications", "alerts.error", "notifyOn.error", "sounds", "sound.idle", "soundPreview.idle"],
      approvals: ["webApprovals"],
      integrations: [],
      updates: ["updateCheck"],
    };
    for (const section of SETTINGS_SECTIONS) {
      const html = at(section);
      expect(html).not.toContain('data-setting="afk"');
      expect(html.match(/data-settings-panel="/g)).toHaveLength(1);
      expect(html).toContain(`data-settings-panel="${section}"`);
      expect(html).toMatch(new RegExp(`<h2[^>]*tabindex="-1"[^>]*>${SETTINGS_LABELS[section]}</h2>`));
      for (const [other, names] of Object.entries(shown)) for (const name of names) expect(html.includes(`data-setting="${name}"`)).toBe(other === section);
    }
  });

  test("each control shows its current value, and none is a native checkbox", () => {
    const appearance = at("appearance");
    expect(on(appearance, "theme.light")).toBe(true);
    expect(on(appearance, "theme.dark")).toBe(false);
    const notifications = at("notifications");
    expect(on(notifications, "browserAlerts")).toBe(true);
    expect(on(notifications, "alerts.needs_approval")).toBe(true);
    expect(on(notifications, "alerts.idle")).toBe(true);
    expect(on(notifications, "alerts.error")).toBe(false);
    expect(on(notifications, "macNotifications")).toBe(true);
    expect(on(notifications, "notifyOn.error")).toBe(true);
    expect(on(notifications, "notifyOn.idle")).toBe(false);
    expect(on(at("approvals"), "webApprovals")).toBe(true);
    for (const section of SETTINGS_SECTIONS) expect(at(section)).not.toContain('type="checkbox"');
  });

  test("switches are role=switch buttons named by their visible label and described by their help text", () => {
    for (const [section, name] of [
      ["notifications", "browserAlerts"],
      ["notifications", "macNotifications"],
      ["approvals", "webApprovals"],
    ] as const) {
      const html = at(section);
      const tag = control(html, name);
      expect(tag).toContain('role="switch"');
      expect(html).toContain(`for="${tag.match(/ id="([^"]+)"/)?.[1]}"`);
      expect(html).toContain(`id="${tag.match(/aria-describedby="([^"]+)"/)?.[1]}"`);
    }
  });

  test("the theme is a radio group named Theme; status chips are toggle buttons in a named group with the rule stated first", () => {
    expect(at("appearance")).toMatch(/role="radiogroup" aria-labelledby="[^"]+"/);
    expect(control(at("appearance"), "theme.dark")).toContain('type="radio"');
    const html = at("notifications");
    expect(control(html, "alerts.error")).toContain('aria-pressed="false"');
    expect(html.indexOf("Choose at least one.")).toBeLessThan(html.indexOf('data-setting="alerts.needs_approval"'));
  });

  test("the only chosen status can't be turned off (locked, still focusable); others can", () => {
    const html = at("notifications", { initialServer: { ...server, notifyOn: ["error"] } });
    expect(control(html, "notifyOn.error")).toContain('aria-disabled="true"');
    expect(control(html, "notifyOn.error")).not.toContain('disabled=""');
    expect(control(html, "alerts.idle")).not.toContain("aria-disabled");
  });

  test("blocked or unsupported browser notifications: the switch is off and disabled, the reason is shown, the status chips are hidden", () => {
    for (const [permission, reason] of [
      ["denied", "Allow them in the site settings"],
      ["unsupported", "can’t show desktop alerts"],
    ] as const) {
      const html = at("notifications", { alertPermission: permission });
      expect(on(html, "browserAlerts")).toBe(false);
      expect(control(html, "browserAlerts")).toContain('disabled=""');
      expect(html).toContain(reason);
      expect(html).not.toContain('data-setting="alerts.error"');
    }
  });

  test("Sounds: a switch named by its label, on or off as saved, described by its help text", () => {
    const html = at("notifications");
    const tag = control(html, "sounds");
    expect(tag).toContain('role="switch"');
    expect(on(html, "sounds")).toBe(true);
    expect(on(at("notifications", { soundPrefs: { enabled: false, sounds: {} } }), "sounds")).toBe(false);
    expect(html).toMatch(new RegExp(`<label for="${tag.match(/ id="([^"]+)"/)?.[1]}"[^>]*>Sounds</label>`));
    expect(html).toMatch(new RegExp(`id="${tag.match(/aria-describedby="([^"]+)"/)?.[1]}"[^>]*>[^<]*clicked or typed in a dashboard tab`));
  });

  test("each alerting status has a sound menu named by the status, showing its saved sound and offering every sound", () => {
    const html = at("notifications");
    const saved: Record<string, [string, string]> = { needs_approval: ["Needs approval", "bell"], error: ["Error", "none"], waiting_for_input: ["Your turn", "ping"], idle: ["Idle", "none"], ended: ["Ended", "soft"] };
    for (const [status, [label, sound]] of Object.entries(saved)) {
      const select = html.match(new RegExp(`<select[^>]*data-setting="sound\\.${status}"[^>]*>.*?</select>`))?.[0] ?? "";
      expect(html).toContain(`for="${select.match(/ id="([^"]+)"/)?.[1]}"`);
      expect(html).toMatch(new RegExp(`for="${select.match(/ id="([^"]+)"/)?.[1]}"[^>]*>${label}</label>`));
      expect(select).toContain(`<option value="${sound}" selected="">`);
      expect(select.match(/<option/g)).toHaveLength(6);
      expect(select).toContain(">No sound</option>");
    }
  });

  test("Play buttons are named for their status and can't be pressed when the status has no sound", () => {
    const html = at("notifications");
    expect(control(html, "soundPreview.needs_approval")).toContain('aria-label="Play sound for Needs approval"');
    expect(control(html, "soundPreview.needs_approval")).not.toContain('disabled=""');
    expect(control(html, "soundPreview.error")).toContain('disabled=""');
  });

  test("macOS notifications show off and disabled, with the reason, when the environment turns them off", () => {
    const html = at("notifications", { initialServer: { ...server, macNotificationsForcedOff: true } });
    expect(on(html, "macNotifications")).toBe(false);
    expect(control(html, "macNotifications")).toContain('disabled=""');
    expect(html).toContain("SWITCHBOARD_NOTIFY=off");
  });

  test("before the server answers, server-backed sections say they're loading; Appearance doesn't wait", () => {
    const loading = { initialServer: undefined, load: () => new Promise<ServerSettings>(() => {}) };
    expect(at("notifications", loading)).toContain("Loading…");
    expect(at("notifications", loading)).not.toContain('data-setting="macNotifications"');
    expect(at("notifications", loading)).toContain('data-setting="browserAlerts"');
    expect(at("approvals", loading)).toContain("Loading…");
    expect(at("approvals", loading)).not.toContain('data-setting="webApprovals"');
    expect(at("appearance", loading)).toContain("Loading…");
    expect(at("appearance", loading)).toContain('data-setting="theme.light"');
  });

  test("one h1, and the header marks Settings as the current page", () => {
    const html = render();
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*tabindex="-1"[^>]*>Settings<\/h1>/);
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*data-settings-link/);
  });
});

describe("<Problem>: a failed server request", () => {
  test("nothing failed: an empty, stable alert region", () => {
    expect(renderToStaticMarkup(<Problem />)).toBe('<div role="alert" class="empty:hidden"></div>');
  });

  test("says what failed and how to recover, with a Try again button", () => {
    const save = renderToStaticMarkup(<Problem failure={{ at: "mac", retry: () => {} }} />);
    expect(save).toContain("Couldn’t save that change. Check that SwitchBoard is running, then try again.");
    expect(save).toMatch(/<button[^>]*>Try again<\/button>/);
    expect(renderToStaticMarkup(<Problem failure={{ at: "load", retry: () => {} }} />)).toContain("Couldn’t load these settings.");
  });
});

describe("optimisticSaver", () => {
  const start: ServerSettings = { notifyOn: ["error"], macNotifications: true, webApprovals: false, afk: false, afkChannel: null, afkChannels: [], afkNotifyOn: ["needs_approval", "waiting_for_input", "error"], macNotificationsForcedOff: false };
  const deferred = () => {
    let resolve!: (s: ServerSettings) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<ServerSettings>((res, rej) => ((resolve = res), (reject = rej)));
    return { promise, resolve, reject };
  };

  test("shows the change at once, then the server's answer", async () => {
    const shown: (ServerSettings | undefined)[] = [];
    const answer = { ...start, webApprovals: true };
    const result = await optimisticSaver(async () => answer)(start, { webApprovals: true }, (s) => shown.push(s));
    expect(result).toBe("saved");
    expect(shown).toEqual([{ ...start, webApprovals: true }, answer]);
  });

  test("a failed save puts the old value back", async () => {
    const shown: (ServerSettings | undefined)[] = [];
    const result = await optimisticSaver(async () => Promise.reject(new Error("down")))(start, { macNotifications: false }, (s) => shown.push(s));
    expect(result).toBe("failed");
    expect(shown).toEqual([{ ...start, macNotifications: false }, start]);
  });

  test("overlapping saves: only the newest one's outcome applies, whatever order they finish in", async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first.promise, second.promise];
    const shown: (ServerSettings | undefined)[] = [];
    const saver = optimisticSaver(() => queue.shift()!);
    const a = saver(start, { webApprovals: true }, (s) => shown.push(s));
    const b = saver({ ...start, webApprovals: true }, { macNotifications: false }, (s) => shown.push(s));
    const latest = { ...start, webApprovals: true, macNotifications: false };
    second.resolve(latest);
    first.reject(new Error("late failure"));
    expect(await b).toBe("saved");
    expect(await a).toBe("stale");
    expect(shown.at(-1)).toEqual(latest);
  });

  test("the newest save failing restores the value from before it, even after an older one succeeded", async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first.promise, second.promise];
    const shown: (ServerSettings | undefined)[] = [];
    const saver = optimisticSaver(() => queue.shift()!);
    const afterFirst = { ...start, webApprovals: true };
    const a = saver(start, { webApprovals: true }, (s) => shown.push(s));
    const b = saver(afterFirst, { macNotifications: false }, (s) => shown.push(s));
    first.resolve(afterFirst);
    second.reject(new Error("down"));
    expect(await a).toBe("stale");
    expect(await b).toBe("failed");
    expect(shown.at(-1)).toEqual(afterFirst);
  });
});
