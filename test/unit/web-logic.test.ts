import { describe, expect, test } from "bun:test";
import { fetchSession, fetchSnapshot, forgetSignIn, login, SignedOutError, storedSignIn, streamUrl, ticketFromHash, wsProtocols } from "../../web/lib/api";
import { backoffMs, connectLive, MAX_BACKOFF_MS, parseMessage, type LiveDeps, type SocketLike } from "../../web/lib/live";
import { DEFAULT_PREFS, loadPrefs, PREFS_KEY, savePrefs, shouldNotify } from "../../web/lib/notify";
import { initialState, reducer } from "../../web/lib/store";
import { at, session } from "../helpers";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v), data };
}

describe("api", () => {
  const T = "ab".repeat(32);
  const S = "cd".repeat(32);
  const memory = () => {
    const data: Record<string, string> = {};
    return { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v), removeItem: (k: string) => void delete data[k], data };
  };

  test("ticketFromHash reads only a 64-hex one-time ticket from the fragment", () => {
    expect(ticketFromHash(`#ticket=${T}`)).toBe(T);
    expect(ticketFromHash(`#x=1&ticket=${T}`)).toBe(T);
    expect(ticketFromHash(`#token=${T}`)).toBeUndefined();
    expect(ticketFromHash("#ticket=abc")).toBeUndefined();
    expect(ticketFromHash(`#ticket=${T}<script>`)).toBeUndefined();
    expect(ticketFromHash("")).toBeUndefined();
  });

  test("login posts the ticket without cookies and keeps the sign-in it gets back", async () => {
    const storage = memory();
    let seen: RequestInit | undefined;
    const ok = await login(T, async (_u, init) => ((seen = init), Response.json({ token: S })), storage);
    expect(ok).toBe(true);
    expect(seen?.method).toBe("POST");
    expect(seen?.credentials).toBe("omit");
    expect(seen?.body).toBe(JSON.stringify({ ticket: T }));
    expect(storedSignIn(storage)).toBe(S);
    expect(wsProtocols(S)).toEqual(["sb", `sb.auth.${S}`]);
    expect(wsProtocols(undefined)).toEqual(["sb"]);
    forgetSignIn(storage);
    expect(storedSignIn(storage)).toBeUndefined();
    expect(await login(T, async () => new Response(null, { status: 401 }), storage)).toBe(false);
    expect(await login(T, async () => Response.json({ token: "not-hex" }), storage)).toBe(false);
    expect(storedSignIn(storage)).toBeUndefined();
  });

  test("fetchSnapshot requests the selected window and supports older servers", async () => {
    let path = "";
    const fakeFetch = async (url: string) => ((path = url), Response.json({ sessions: [session()] }));
    expect((await fetchSnapshot(7, fakeFetch)).groups).toEqual([]);
    expect(path).toBe("/api/sessions?days=7");
    expect((await fetchSnapshot(undefined, fakeFetch)).sessions).toHaveLength(1);
    expect(path).toBe("/api/sessions?days=1");
  });

  test("fetchSession: the session (even one off the board), undefined when unknown, SignedOutError on 401, an error otherwise", async () => {
    let asked = "";
    const found = await fetchSession("a b", async (url) => ((asked = url), Response.json({ session: session({ sessionId: "a b" }) })));
    expect(asked).toBe("/api/sessions/a%20b");
    expect(found?.sessionId).toBe("a b");
    expect(await fetchSession("x", async () => new Response(null, { status: 404 }))).toBeUndefined();
    await expect(fetchSession("x", async () => new Response(null, { status: 401 }))).rejects.toBeInstanceOf(SignedOutError);
    await expect(fetchSession("x", async () => new Response(null, { status: 500 }))).rejects.toThrow("HTTP 500");
  });

  test("streamUrl follows the page protocol", () => {
    expect(streamUrl({ protocol: "http:", host: "127.0.0.1:7430" })).toBe("ws://127.0.0.1:7430/api/stream");
    expect(streamUrl({ protocol: "https:", host: "x" })).toBe("wss://x/api/stream");
  });
});

describe("live", () => {
  test("backoff doubles from 1 s and caps at 5 s (the server is local), with ±10% jitter", () => {
    expect(MAX_BACKOFF_MS).toBe(5000);
    expect([0, 1, 2, 3, 4].map((a) => backoffMs(a, () => 0.5))).toEqual([1000, 2000, 4000, 5000, 5000]);
    expect(backoffMs(10, () => 0.5)).toBe(MAX_BACKOFF_MS);
    expect(backoffMs(0, () => 0)).toBe(900);
    expect(backoffMs(0, () => 1)).toBe(1100);
  });

  describe("connectLive reconnects only once the server answers", () => {
    /** A fake browser: sockets that tests open and close, and timers that tests fire. */
    function harness(probe?: () => Promise<boolean | "signed-out">) {
      const sockets: Array<{ socket: SocketLike; url: string }> = [];
      const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
      const events: string[] = [];
      const deps: LiveDeps = {
        createSocket: (url) => {
          const socket: SocketLike = { onopen: null, onmessage: null, onclose: null, close: () => events.push("socket.close") };
          sockets.push({ socket, url });
          return socket;
        },
        setTimer: (run, ms) => {
          const timer = { run, ms, cleared: false };
          timers.push(timer);
          return timer;
        },
        clearTimer: (timer) => {
          if (timer) (timer as { cleared: boolean }).cleared = true;
        },
        random: () => 0.5,
      };
      const live = connectLive(
        {
          url: "ws://x/api/stream",
          probe,
          onSession: () => {},
          onState: (s) => events.push(s),
          onReopen: () => events.push("reopen"),
          onSignedOut: () => events.push("signed-out"),
        },
        deps,
      );
      const pending = () => timers.filter((t) => !t.cleared);
      const fire = async () => {
        const t = pending().at(-1);
        if (!t) throw new Error("no pending timer");
        t.cleared = true;
        t.run();
        await Bun.sleep(0);
      };
      return { live, sockets, timers, events, pending, fire };
    }

    test("opens once at start and says Live when it opens", () => {
      const h = harness(async () => true);
      expect(h.sockets).toHaveLength(1);
      h.sockets[0]?.socket.onopen?.();
      expect(h.events).toEqual(["live"]);
    });

    test("while the server is down no WebSocket is opened, only probes on the backoff; once it answers, one socket and a refetch", async () => {
      let up = false;
      let probes = 0;
      const h = harness(async () => (probes++, up));
      h.sockets[0]?.socket.onopen?.();
      h.sockets[0]?.socket.onclose?.({ code: 1006 });
      expect(h.events.at(-1)).toBe("reconnecting");
      expect(h.pending().map((t) => t.ms)).toEqual([1000]);
      await h.fire();
      await h.fire();
      await h.fire();
      expect(probes).toBe(3);
      expect(h.sockets).toHaveLength(1);
      expect(h.pending().map((t) => t.ms)).toEqual([5000]);
      up = true;
      await h.fire();
      expect(h.sockets).toHaveLength(2);
      h.sockets[1]?.socket.onopen?.();
      expect(h.events.slice(-2)).toEqual(["reopen", "live"]);
    });

    test("a probe that fails outright counts as down", async () => {
      const h = harness(async () => {
        throw new Error("fetch failed");
      });
      h.sockets[0]?.socket.onclose?.({ code: 1006 });
      await h.fire();
      expect(h.sockets).toHaveLength(1);
      expect(h.pending()).toHaveLength(1);
    });

    test("a probe that finds the sign-in ended stops: signed out, no socket, no more retries", async () => {
      const h = harness(async () => "signed-out");
      h.sockets[0]?.socket.onclose?.({ code: 1006 });
      await h.fire();
      expect(h.events.at(-1)).toBe("signed-out");
      expect(h.sockets).toHaveLength(1);
      expect(h.pending()).toHaveLength(0);
    });

    test("the server closing for a sign-in that ended (1008) stops without probing", () => {
      let probes = 0;
      const h = harness(async () => (probes++, true));
      h.sockets[0]?.socket.onclose?.({ code: 1008 });
      expect(h.events).toEqual(["signed-out"]);
      expect(h.pending()).toHaveLength(0);
      expect(probes).toBe(0);
    });

    test("wake() retries at once while a reconnect waits (a background tab coming back), and does nothing otherwise", async () => {
      const h = harness(async () => true);
      h.live.wake();
      expect(h.sockets).toHaveLength(1);
      h.sockets[0]?.socket.onclose?.({ code: 1006 });
      const waiting = h.pending()[0];
      h.live.wake();
      await Bun.sleep(0);
      expect(waiting?.cleared).toBe(true);
      expect(h.sockets).toHaveLength(2);
      h.live.close();
      h.live.wake();
      await Bun.sleep(0);
      expect(h.sockets).toHaveLength(2);
    });

    test("close() stops for good: no reconnect after the socket closes", async () => {
      const h = harness(async () => true);
      h.live.close();
      expect(h.events).toContain("socket.close");
      h.sockets[0]?.socket.onclose?.({ code: 1006 });
      expect(h.pending()).toHaveLength(0);
      expect(h.sockets).toHaveLength(1);
    });

    test("without a probe it reconnects after the backoff, as before", async () => {
      const h = harness();
      h.sockets[0]?.socket.onclose?.({ code: 1006 });
      await h.fire();
      expect(h.sockets).toHaveLength(2);
    });
  });

  test("parseMessage accepts session and usage messages only", () => {
    const parsed = parseMessage(JSON.stringify({ type: "session", session: session({ sessionId: "x" }) }));
    expect(parsed?.type === "session" && parsed.session.sessionId).toBe("x");
    const usage = { today: "2026-11-28", todayUsd: 1.5, days: [{ day: "2026-11-28", costUsd: 1.5 }], rateLimits: [] };
    expect(parseMessage(JSON.stringify({ type: "usage", usage }))).toEqual({ type: "usage", usage });
    expect(parseMessage(JSON.stringify({ type: "usage", usage: { today: 3 } }))).toBeUndefined();
    expect(parseMessage(JSON.stringify({ type: "session", session: {} }))).toBeUndefined();
    expect(parseMessage(JSON.stringify({ type: "other" }))).toBeUndefined();
    expect(parseMessage("not json")).toBeUndefined();
  });
});

describe("store reducer", () => {
  test("snapshot replaces; upsert keeps the freshest state per session; connection changes", () => {
    const s1 = reducer(initialState, { type: "snapshot", sessions: [session({ sessionId: "a" }), session({ sessionId: "b" })] });
    expect(Object.keys(s1.sessions).sort()).toEqual(["a", "b"]);
    const s2 = reducer(s1, { type: "upsert", session: session({ sessionId: "a", status: "working", updatedAt: at(5), statusTs: at(5) }) });
    expect(s2.sessions.a?.status).toBe("working");
    const stale = reducer(s2, { type: "upsert", session: session({ sessionId: "a", status: "idle", updatedAt: at(1), statusTs: at(1) }) });
    expect(stale).toBe(s2);
    expect(reducer(s2, { type: "connection", connection: "live" }).connection).toBe("live");
    expect(s1.sessions).not.toBe(s2.sessions);
  });
});

describe("alert preferences", () => {
  test("load defaults, round-trip, and survive corrupt or unavailable storage", () => {
    expect(loadPrefs(undefined)).toEqual(DEFAULT_PREFS);
    const storage = memoryStorage();
    savePrefs(storage, { enabled: true, statuses: ["needs_approval"] });
    expect(loadPrefs(storage)).toEqual({ enabled: true, statuses: ["needs_approval"] });
    expect(loadPrefs(memoryStorage({ [PREFS_KEY]: "{oops" }))).toEqual(DEFAULT_PREFS);
    expect(() => savePrefs({ getItem: () => null, setItem: () => { throw new Error("quota"); } }, DEFAULT_PREFS)).not.toThrow();
  });

  test("shouldNotify respects the on/off switch and the chosen statuses", () => {
    const now = Date.parse(at(59));
    const s = session({ status: "waiting_for_input", statusTs: at(55) });
    expect(shouldNotify("working", s, { enabled: false, statuses: ["waiting_for_input"] }, now)).toBe(false);
    expect(shouldNotify("working", s, { enabled: true, statuses: ["needs_approval"] }, now)).toBe(false);
    expect(shouldNotify("working", s, { enabled: true, statuses: ["waiting_for_input"] }, now)).toBe(true);
  });
});
