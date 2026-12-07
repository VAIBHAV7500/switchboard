import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UpdateInfo } from "../../src/core/update";
import { UpdateAvailableBanner } from "../../web/components/UpdateAvailableBanner";
import { UpdateAction } from "../../web/components/UpdateAction";
import { AppHeader } from "../../web/components/AppHeader";
import { SettingsPage, type SettingsPageProps } from "../../web/components/SettingsPage";
import { followUpdate } from "../../web/lib/update-follow";
import { fetchUpdate, startUpdate } from "../../web/lib/api";

const info: UpdateInfo = { enabled: true, current: { version: "0.1.0", commit: "abc1234" }, status: "available", checkedAt: null, behind: 2, ahead: 0, latest: { version: "0.2.0", commit: "def5678" }, changes: ["First change", "Second change"] };
const noop = () => {};
const banner = (value: UpdateInfo) => renderToStaticMarkup(<UpdateAvailableBanner info={value} onUpdate={noop} />);
const failedRun = { state: "failed" as const, step: "Building", from: "abc", startedAt: 1, error: "broken" };

describe("update UI", () => {
  test("shows available version, count, and ordered changes; falls back to commit", () => {
    const html = banner(info);
    expect(html).toContain("Switchboard 0.2.0 is available");
    expect(html).toContain("2 new changes");
    expect(html.indexOf("First change")).toBeLessThan(html.indexOf("Second change"));
    expect(banner({ ...info, latest: { commit: "def5678" } })).toContain("Switchboard def5678 is available");
    for (const status of ["up-to-date", "unknown"] as const) expect(banner({ ...info, status })).not.toContain("Update and restart");
  });
  test("explains blockers, progress and failures", () => {
    expect(banner({ ...info, blocker: "Dirty tree" })).toContain("Dirty tree.");
    expect(banner({ ...info, blocker: "Dirty tree" })).not.toContain("Update and restart");
    const run = { state: "running" as const, step: "Building", from: "abc", startedAt: 1 };
    expect(banner({ ...info, run })).toContain("Building");
    expect(renderToStaticMarkup(<UpdateAction info={{ ...info, run }} onUpdate={noop} />)).toContain("disabled");
    expect(banner({ ...info, run: { ...run, state: "failed", error: "Try sb update" } })).toContain("The update stopped at Building: Try sb update. The old dashboard is still running.");
  });
  test("header version is optional and includes its commit", () => {
    const props = { variant: "board" as const, sessions: [], now: 0, connection: "live" as const, alertsEnabled: false, alertPermission: "default" as const, onToggleAlerts: noop, onNewSession: noop };
    expect(renderToStaticMarkup(<AppHeader {...props} />)).not.toContain("v0.1.0");
    const html = renderToStaticMarkup(<AppHeader {...props} updateInfo={info} />);
    expect(html).toContain('title="abc1234"');
    expect(html).toContain("v0.1.0");
    expect(html).toContain("sm:inline");
  });
  test("client only requests refresh when asked and surfaces conflict errors", async () => {
    const urls: string[] = [];
    const fetcher = async (input: string) => { urls.push(input); return Response.json(info); };
    await fetchUpdate(false, fetcher);
    await fetchUpdate(true, fetcher);
    expect(urls).toEqual(["/api/update", "/api/update?refresh=1"]);
    await expect(startUpdate(async () => Response.json({ error: "Dirty tree" }, { status: 409 }))).rejects.toThrow("Dirty tree");
  });
});


describe("update notices", () => {
  test("failed available update offers retry and retains the failure", () => {
    const html = renderToStaticMarkup(<UpdateAction info={{ ...info, run: failedRun }} onUpdate={noop} />);
    expect(html).toContain("The update stopped at Building: broken. The old dashboard is still running.");
    expect(html).toContain("Try again");
    expect(html).toContain("Restarts the dashboard. Claude sessions keep running.");
  });
  test("failed unavailable update has no button", () => {
    const html = renderToStaticMarkup(<UpdateAction info={{ ...info, status: "up-to-date", run: failedRun }} onUpdate={noop} />);
    expect(html).toContain("The update stopped at Building: broken.");
    expect(html).not.toContain("<button");
  });
  test("failed blocked update explains the blocker and has no button", () => {
    const html = renderToStaticMarkup(<UpdateAction info={{ ...info, blocker: "Dirty tree", run: failedRun }} onUpdate={noop} />);
    expect(html).toContain("The update stopped at Building: broken.");
    expect(html).toContain("Dirty tree.");
    expect(html).not.toContain("<button");
  });
  test("dismissed failure shows available notice without failure", () => {
    const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "run-1" } });
    try {
      const html = banner({ ...info, run: failedRun });
      expect(html).toContain("Switchboard 0.2.0 is available");
      expect(html).toContain("What&#x27;s new");
      expect(html).toContain("Update and restart");
      expect(html).not.toContain("The update stopped");
    } finally { if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); }
  });
  test("undismissed failure shows failure and retry", () => {
    const html = banner({ ...info, run: failedRun });
    expect(html).toContain("The update stopped at Building: broken.");
    expect(html).toContain("Try again");
    expect(html).not.toContain("is available");
  });
  test("dismissed commit stays hidden and a newer commit appears", () => {
    const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "def5678" } });
    try {
      expect(banner(info)).not.toContain("is available");
      expect(banner({ ...info, latest: { commit: "new" } })).toContain("is available");
      expect(banner({ ...info, run: { state: "running", step: "Building", from: "abc", startedAt: 1 } })).toContain("Building");
    } finally { if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); }
  });
  test("unavailable storage still renders the notice", () => {
    const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
    try { expect(banner(info)).toContain("is available"); }
    finally { if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); }
  });
  test("running has no dismiss; failed shows its error and dismiss", () => {
    const run = { state: "running" as const, step: "Building", from: "abc", startedAt: 1 };
    expect(banner({ ...info, run })).not.toContain("Dismiss");
    const failed = banner({ ...info, run: { ...run, state: "failed", error: "broken" } });
    expect(failed).toContain("Building"); expect(failed).toContain("broken"); expect(failed).toContain("Dismiss");
  });
  test("a dismissed failure stays hidden and a newer failure appears", () => {
    const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "run-1" } });
    const run = { state: "failed" as const, step: "Building", from: "abc", startedAt: 1 };
    try { expect(banner({ ...info, run })).not.toContain("Building"); expect(banner({ ...info, run: { ...run, startedAt: 2 } })).toContain("Building"); }
    finally { if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); }
  });
  test("blocker appears only for available; action requires no blocker", () => {
    const action = (value: UpdateInfo) => renderToStaticMarkup(<UpdateAction info={value} onUpdate={noop} />);
    expect(action({ ...info, blocker: "Dirty tree" })).toContain("Dirty tree.");
    for (const status of ["up-to-date", "ahead", "diverged", "unknown"] as const) expect(action({ ...info, status, blocker: "Dirty tree" })).not.toContain("Dirty tree");
    expect(action(info)).toContain("Update and restart"); expect(action(info)).toContain("Claude sessions keep running");
    expect(action({ ...info, blocker: "Dirty tree" })).not.toContain("Update and restart");
  });
});

const settingsProps: SettingsPageProps = {
  section: "updates", sessions: [], now: 0, connection: "live", alertsEnabled: true, alertPermission: "granted", onToggleAlerts: noop, onNewSession: noop,
  theme: "light", onTheme: noop, alertPrefs: { enabled: true, statuses: [] }, onAlertStatuses: noop,
  soundPrefs: { enabled: true, sounds: {} }, onSoundPrefs: noop, onPreviewSound: noop,
  initialServer: { notifyOn: ["error"], macNotifications: true, webApprovals: true, afk: false, afkChannel: null, afkChannels: [], afkNotifyOn: ["error"], macNotificationsForcedOff: false },
};
const settings = (over: Partial<SettingsPageProps> = {}) => renderToStaticMarkup(<SettingsPage {...settingsProps} {...over} />);

describe("update settings", () => {
  test("shows each update status and server error", () => {
    expect(settings({ updateInfo: { ...info, status: "up-to-date", checkedAt: Date.now() - 7200000 } })).toContain("Up to date, checked 2 hours ago");
    expect(settings({ updateInfo: info })).toContain("2 new changes");
    expect(settings({ updateInfo: { ...info, status: "ahead" } })).toContain("Your copy has local commits");
    expect(settings({ updateInfo: { ...info, status: "diverged" } })).toContain("Your copy has diverged from the remote");
    expect(settings({ updateInfo: { ...info, error: "offline" } })).toContain("Couldn&#x27;t check: offline");
    expect(settings({ initialServer: { ...settingsProps.initialServer!, updateCheck: false } })).toContain("Update checks are off");
  });
  test("checking disables the button", () => { expect(settings({ updateChecking: true })).toMatch(/<button[^>]*disabled[^>]*>Checking…/); });
  test("switch defaults on and respects explicit setting", () => {
    for (const value of [undefined, true, false]) {
      const html = settings({ initialServer: { ...settingsProps.initialServer!, updateCheck: value } });
      const tag = html.match(/<button[^>]*data-setting="updateCheck"[^>]*>/)?.[0] ?? "";
      expect(tag).toContain(`aria-checked="${value !== false}"`);
    }
  });
  test("hook error is printed verbatim", () => { const html = settings({ updateError: "Couldn't start the update: offline" }); expect(html).toContain("Couldn&#x27;t start the update: offline"); expect(html).not.toContain("check: Couldn"); });
});

// A deterministic clock exercises the injected scheduler without wall-clock delays.
function clock() {
  let time = 0, id = 0;
  const jobs = new Map<number, { at: number; fn: () => void }>();
  const schedule = ((fn: () => void, delay = 0) => { const key = ++id; jobs.set(key, { at: time + delay, fn }); return key; }) as unknown as typeof setTimeout;
  const clear = ((key: number) => jobs.delete(key)) as unknown as typeof clearTimeout;
  return { schedule, clear, now: () => time, async advance(ms: number) { const end = time + ms; while (true) { const next = [...jobs.entries()].sort((a, b) => a[1].at - b[1].at)[0]; if (!next || next[1].at > end) break; time = next[1].at; jobs.delete(next[0]); next[1].fn(); await Promise.resolve(); await Promise.resolve(); } time = end; } };
}
describe("followUpdate", () => {
  test("polls at intervals and survives failed fetches", async () => { const c = clock(); let calls = 0; const cancel = followUpdate({ ...c, fetchInfo: async () => { calls++; if (calls === 1) throw Error("down"); return info; }, onInfo: noop, onFinish: noop, onTimeout: noop }); await c.advance(1999); expect(calls).toBe(0); await c.advance(4001); expect(calls).toBe(3); cancel(); });
  for (const state of ["done", "failed"] as const) test(`stops on ${state}`, async () => { const c = clock(); let calls = 0, finished = 0; followUpdate({ ...c, fetchInfo: async () => { calls++; return { ...info, run: { state, from: "abc", startedAt: 1 } }; }, onInfo: noop, onFinish: () => finished++, onTimeout: noop }); await c.advance(10000); expect(calls).toBe(1); expect(finished).toBe(1); });
  test("cancel stops further polls", async () => { const c = clock(); let calls = 0; const cancel = followUpdate({ ...c, fetchInfo: async () => { calls++; return info; }, onInfo: noop, onFinish: noop, onTimeout: noop }); await c.advance(2000); cancel(); await c.advance(180000); expect(calls).toBe(1); });
  test("times out once after three minutes", async () => { const c = clock(); let timedOut = 0; followUpdate({ ...c, fetchInfo: async () => info, onInfo: noop, onFinish: noop, onTimeout: () => timedOut++ }); await c.advance(179999); expect(timedOut).toBe(0); await c.advance(100000); expect(timedOut).toBe(1); });
});
