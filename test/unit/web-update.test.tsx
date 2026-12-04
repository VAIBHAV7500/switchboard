import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createStore, migrate, openDb } from "../../src/server/db";
import { createServer, type AppServer } from "../../src/server/http";
import { bundleName, serveUi } from "../../src/server/ui";
import { Dashboard } from "../../web/components/Dashboard";
import { UPDATE_TEXT, UpdateBanner } from "../../web/components/UpdateBanner";
import { currentBundle, fetchHealth, isStaleBundle } from "../../web/lib/api";
import { initialState, reducer } from "../../web/lib/store";
import { tmp } from "../helpers";

const BUILT = `<!doctype html><html><head><link rel="stylesheet" crossorigin href="./chunk-cha5xc89.css"><script type="module" crossorigin src="./chunk-4x8ftqtj.js"></script></head><body></body></html>`;
const noop = () => {};

describe("server side", () => {
  let server: AppServer | undefined;
  afterEach(() => server?.stop(true));

  test("the bundle name comes from the built index.html; health reports it", async () => {
    const dir = tmp("sbui-");
    expect(bundleName(dir)).toBeUndefined();
    writeFileSync(join(dir, "index.html"), BUILT);
    expect(bundleName(dir)).toBe("chunk-4x8ftqtj.js");
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    server = createServer({ store: createStore(db), token: "t".repeat(64), port: 0, version: "x", uiDir: dir, uiBundle: bundleName(dir) });
    const res = await fetch(`http://127.0.0.1:${server.port}/api/health`);
    expect(await res.json()).toEqual({ ok: true, version: "x", ui: "chunk-4x8ftqtj.js" });
  });

  test("the dashboard page sends no referrer and isolates its window", async () => {
    const dir = tmp("sbui-");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), BUILT);
    const res = serveUi(dir, "/");
    expect(res?.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res?.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res?.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("client side", () => {
  test("this tab's bundle is its module script's file name", () => {
    const doc = { querySelector: (sel: string) => (sel.includes("module") ? { getAttribute: () => "./chunk-4x8ftqtj.js" } : null) } as unknown as Document;
    expect(currentBundle(doc)).toBe("chunk-4x8ftqtj.js");
    expect(currentBundle({ querySelector: () => null } as unknown as Document)).toBeUndefined();
  });

  test("stale only when both bundles are known and differ", () => {
    expect(isStaleBundle("chunk-a.js", "chunk-b.js")).toBe(true);
    expect(isStaleBundle("chunk-a.js", "chunk-a.js")).toBe(false);
    expect(isStaleBundle(undefined, "chunk-b.js")).toBe(false);
    expect(isStaleBundle("chunk-a.js", undefined)).toBe(false);
  });

  test("health is read without the session; a failed request reports nothing", async () => {
    expect(await fetchHealth(async () => Response.json({ ok: true, version: "x", ui: "chunk-b.js" }))).toMatchObject({ ui: "chunk-b.js" });
    expect(await fetchHealth(async () => new Response("", { status: 503 }))).toEqual({});
  });

  test("the store flags the update once; the banner is a status region with a Reload button", () => {
    const once = reducer(initialState, { type: "update-available" });
    expect(once.updateAvailable).toBe(true);
    expect(reducer(once, { type: "update-available" })).toBe(once);
    const shown = renderToStaticMarkup(<UpdateBanner show onReload={noop} />);
    expect(shown).toContain('role="status"');
    expect(shown).toContain(UPDATE_TEXT);
    expect(shown).toContain("data-reload");
    const hidden = renderToStaticMarkup(<UpdateBanner show={false} onReload={noop} />);
    expect(hidden).toContain('role="status"');
    expect(hidden).not.toContain(UPDATE_TEXT);
    const props = { sessions: [], now: 0, connection: "live" as const, alertsEnabled: false, alertPermission: "default" as const, announcement: "", onToggleAlerts: noop, onOpen: noop, onNewSession: noop };
    expect(renderToStaticMarkup(<Dashboard {...props} updateAvailable onReload={noop} />)).toContain(UPDATE_TEXT);
    expect(renderToStaticMarkup(<Dashboard {...props} />)).not.toContain(UPDATE_TEXT);
  });
});
