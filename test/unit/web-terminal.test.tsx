import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionState } from "../../src/core/types";
import { Dashboard } from "../../web/components/Dashboard";
import { LaunchPanel } from "../../web/components/LaunchPanel";
import { NewSessionDialog } from "../../web/components/NewSessionDialog";
import { SessionModal } from "../../web/components/SessionModal";
import type { ResumeState } from "../../web/components/session/SessionView";
import { closeReason, isLeaveKey, isNewlineKey, NEWLINE_SEQUENCE, TerminalFooter } from "../../web/components/TerminalView";
import { createSession, fetchHarnesses, pickFolder, RequestFailed, resumeSession, SignedOutError, terminalUrl } from "../../web/lib/api";
import { findLaunched, terminalAvailability, validateNewSession } from "../../web/lib/view";
import { at, session } from "../helpers";

const NOW = Date.parse(at(59));
const noop = () => {};
const tmuxLive = session({ sessionId: "s-live", project: "repo-a", status: "working", tmuxSocket: "/tmp/tmux-1/default", tmuxPane: "%3" });
const plainLive = session({ sessionId: "s-plain", status: "idle" });
const ended = session({ sessionId: "s-ended", status: "ended", endedAt: at(30), cwd: "/work/repo-a" });

function panel(s: SessionState, over: { terminalOpen?: boolean; resume?: ResumeState } = {}) {
  return renderToStaticMarkup(
    <SessionModal session={s} events={[]} now={NOW} tab={over.terminalOpen ? "terminal" : "activity"} resume={over.resume ?? { busy: false }} onClose={noop} onTab={noop} onResume={noop} />,
  );
}

describe("terminalAvailability", () => {
  test("open for live tmux sessions, not-tmux for live others, resume for ended sessions with a folder", () => {
    expect(terminalAvailability(tmuxLive)).toBe("open");
    expect(terminalAvailability(plainLive)).toBe("not-tmux");
    expect(terminalAvailability({ ...tmuxLive, tmuxSocket: undefined })).toBe("not-tmux");
    expect(terminalAvailability(ended)).toBe("resume");
    expect(terminalAvailability({ ...ended, cwd: "" })).toBe("none");
    expect(terminalAvailability({ ...tmuxLive, status: "ended" })).toBe("resume");
  });
});



describe("validateNewSession", () => {
  test("the name is optional (empty or blank is fine; a given one needs a letter or digit); the folder is required, absolute or ~/", () => {
    expect(validateNewSession({ name: "", dir: "" })).toEqual({ dir: "Enter a folder" });
    expect(validateNewSession({ name: "", dir: "~/repo" })).toEqual({});
    expect(validateNewSession({ name: "   ", dir: "/abs" })).toEqual({});
    expect(validateNewSession({ name: "!!!", dir: "repo" })).toEqual({ name: "Use at least one letter or digit, or leave it empty", dir: "Use an absolute path, or one starting with ~/" });
    expect(validateNewSession({ name: " demo ", dir: "~/repo" })).toEqual({});
    expect(validateNewSession({ name: "a.b", dir: "/abs" })).toEqual({});
    expect(validateNewSession({ name: "x", dir: "~" })).toEqual({});
  });
});

describe("terminal and launch API", () => {
  test("terminalUrl targets a session or a launch, encodes ids, follows the page protocol, and never carries the token", () => {
    expect(terminalUrl({ protocol: "http:", host: "127.0.0.1:7430" }, { kind: "session", id: "a/b" }, 100, 30)).toBe("ws://127.0.0.1:7430/api/sessions/a%2Fb/terminal?cols=100&rows=30");
    expect(terminalUrl({ protocol: "https:", host: "x" }, { kind: "launch", name: "sb-demo" }, 80, 24)).toBe("wss://x/api/launches/sb-demo/terminal?cols=80&rows=24");
  });

  test("createSession posts JSON without cookies; resumeSession posts no body; errors carry the server's message", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const result = { session: "sb-demo", pane: "%3", socket: "/s", pid: 4242, dir: "/d" };
    const ok = async (url: string, init?: RequestInit) => (seen.push({ url, init }), Response.json(result, { status: 201 }));
    expect(await createSession({ name: "demo", dir: "~/d" }, ok)).toEqual(result);
    expect(seen[0]?.url).toBe("/api/sessions");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.credentials).toBe("omit");
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ name: "demo", dir: "~/d" }));
    expect(await resumeSession("id 1", ok)).toEqual(result);
    expect(seen[1]?.url).toBe("/api/sessions/id%201/resume");
    expect(seen[1]?.init?.body).toBeUndefined();

    const conflict = async () => Response.json({ error: "A tmux session named sb-demo already exists" }, { status: 409 });
    const failed = await createSession({ name: "demo", dir: "/d" }, conflict).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RequestFailed);
    expect((failed as RequestFailed).message).toContain("already exists");
    expect((failed as RequestFailed).status).toBe(409);
    await expect(resumeSession("x", async () => new Response(null, { status: 401 }))).rejects.toBeInstanceOf(SignedOutError);
    await expect(createSession({ name: "d", dir: "/d" }, async () => new Response("oops", { status: 500 }))).rejects.toThrow("HTTP 500");
  });

  test("the harness list reports installation and retains valid unknown ids", async () => {
    let path = "";
    const harnesses = await fetchHarnesses(async (url) => {
      path = url;
      return Response.json({ harnesses: [
        { id: "claude", installed: false },
        { id: "codex", installed: true },
        { id: "future-agent", installed: true },
      ] });
    });
    expect(path).toBe("/api/harnesses");
    expect(harnesses).toMatchObject([{ id: "claude", installed: false }, { id: "codex", installed: true }, { id: "future-agent", installed: true }]);
  });

  test("createSession sends the chosen harness", async () => {
    let body: unknown;
    await createSession({ name: "demo", dir: "/work", harness: "codex" }, async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ session: "sb-demo", pane: "%3", socket: "/s", pid: 4242, dir: "/work" });
    });
    expect(body).toEqual({ name: "demo", dir: "/work", harness: "codex" });
  });

  test("pickFolder posts the trimmed typed folder (or nothing) and returns the chosen folder, or nothing when cancelled", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const answer = (body: unknown) => async (url: string, init?: RequestInit) => (seen.push({ url, init }), Response.json(body));
    expect(await pickFolder("  ~/code  ", answer({ dir: "~/code/repo" }))).toEqual({ dir: "~/code/repo" });
    expect(seen[0]?.url).toBe("/api/pick-folder");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.credentials).toBe("omit");
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ start: "~/code" }));
    expect(await pickFolder("   ", answer({ cancelled: true }))).toEqual({});
    expect(seen[1]?.init?.body).toBe("{}");
  });

  test("pickFolder never rejects: server refusals, sign-out and network faults come back as the error to show", async () => {
    const busy = async () => Response.json({ error: "A folder picker is already open. Choose a folder there, or cancel it." }, { status: 409 });
    expect(await pickFolder("", busy)).toEqual({ error: "A folder picker is already open. Choose a folder there, or cancel it." });
    const notMac = async () => Response.json({ error: "The folder picker is only available on macOS. Type the path instead." }, { status: 501 });
    expect((await pickFolder("", notMac)).error).toContain("only available on macOS");
    expect((await pickFolder("", async () => new Response(null, { status: 401 }))).error).toBeString();
    expect(await pickFolder("", async () => Promise.reject(new TypeError("Failed to fetch")))).toEqual({ error: "Failed to fetch" });
  });

  test("close reasons are readable; a refused connection isn't called a network fault", () => {
    expect(closeReason(1000, "terminal ended (tmux exit 0)")).toBe("terminal ended (tmux exit 0)");
    expect(closeReason(1006, "")).toBe("connection lost");
    expect(closeReason(1006, "", false)).toBe("couldn't connect (the session may have ended)");
    expect(closeReason(1011, "")).toBe("closed (1011)");
  });

  test("Ctrl+] leaves the terminal; AltGr (Ctrl+Alt), Cmd and other keys don't", () => {
    const key = (over: Partial<Parameters<typeof isLeaveKey>[0]> = {}) => ({ type: "keydown", ctrlKey: true, altKey: false, metaKey: false, code: "BracketRight", key: "]", ...over });
    expect(isLeaveKey(key())).toBe(true);
    expect(isLeaveKey(key({ code: "Digit9" }))).toBe(true);
    expect(isLeaveKey(key({ altKey: true, code: "Digit9" }))).toBe(false);
    expect(isLeaveKey({ ...key(), getModifierState: (k: string) => k === "AltGraph" })).toBe(false);
    expect(isLeaveKey(key({ metaKey: true }))).toBe(false);
    expect(isLeaveKey(key({ ctrlKey: false }))).toBe(false);
    expect(isLeaveKey(key({ type: "keyup" }))).toBe(false);
    expect(isLeaveKey(key({ code: "KeyC", key: "c" }))).toBe(false);
  });

  test("Shift+Enter inserts a newline (ESC+CR); plain or other-modified Enter doesn't", () => {
    const key = (over = {}) => ({ key: "Enter", shiftKey: true, ctrlKey: false, altKey: false, metaKey: false, ...over });
    expect(NEWLINE_SEQUENCE).toBe("\x1b\r");
    expect(isNewlineKey(key())).toBe(true);
    expect(isNewlineKey(key({ shiftKey: false }))).toBe(false);
    expect(isNewlineKey(key({ ctrlKey: true }))).toBe(false);
    expect(isNewlineKey(key({ altKey: true }))).toBe(false);
    expect(isNewlineKey(key({ metaKey: true }))).toBe(false);
    expect(isNewlineKey(key({ key: "A" }))).toBe(false);
  });

  test("the terminal footer: hint for the leave key, a live status, and Reconnect only once closed", () => {
    const connecting = renderToStaticMarkup(<TerminalFooter status={{ state: "connecting" }} hintId="h1" onReconnect={noop} />);
    expect(connecting).toContain('id="h1"');
    expect(connecting).toContain('role="status"');
    expect(connecting).not.toContain("Reconnect");
    const closed = renderToStaticMarkup(<TerminalFooter status={{ state: "closed", reason: "connection lost" }} hintId="h1" onReconnect={noop} />);
    expect(closed).toContain("Closed: connection lost");
    expect(closed).toContain("data-reconnect");
    expect(closed).toContain("Reconnect");
  });

  test("the terminal footer: full screen toggle only where the browser supports it, labelled by state", () => {
    const unsupported = renderToStaticMarkup(<TerminalFooter status={{ state: "connected" }} hintId="h1" onReconnect={noop} />);
    expect(unsupported).not.toContain("data-fullscreen-toggle");
    const off = renderToStaticMarkup(<TerminalFooter status={{ state: "connected" }} hintId="h1" onReconnect={noop} fullscreen={{ active: false, onToggle: noop }} />);
    expect(off).toContain("data-fullscreen-toggle");
    expect(off).toContain(">Full screen<");
    const on = renderToStaticMarkup(<TerminalFooter status={{ state: "closed", reason: "x" }} hintId="h1" onReconnect={noop} fullscreen={{ active: true, onToggle: noop }} />);
    expect(on).toContain("Exit full screen");
    expect(on).toContain("Reconnect");
  });
});

describe("SessionModal terminal section", () => {
  test("a live tmux session offers Open terminal and explains terminal sizing", () => {
    const html = panel(tmuxLive);
    expect(html).toContain('data-terminal-section="open"');
    expect(html).toContain("Open terminal");
    expect(html).toContain("the last-used terminal sets the window size");
    expect(html).toContain('data-modal-size="lg"');
    expect(html).not.toContain("data-terminal=");
  });

  test("an open terminal is a labelled region with the Ctrl+] hint and a status, filling the Terminal section", () => {
    const html = panel(tmuxLive, { terminalOpen: true });
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="Terminal for repo-a"');
    expect(html).toContain("data-terminal");
    expect(html).toContain("leaves the terminal");
    expect(html).toContain('role="status"');
    expect(html).toContain("Close terminal");
    const terminalPanel = html.slice(html.indexOf('data-tab-panel="terminal"'));
    expect(terminalPanel).toMatch(/class="[^"]*min-h-0 flex-1[^"]*"[^>]*data-terminal="true"/);
    expect(terminalPanel).not.toContain("h-[28rem]");
    // Footer (status, Reconnect) precedes the terminal in DOM order, so Tab reaches it before the terminal keeps Tab.
    expect(html.indexOf('role="status"')).toBeLessThan(html.indexOf("data-terminal="));
  });

  test("a live session outside tmux explains why and how; an ended one offers Resume in tmux", () => {
    expect(panel(plainLive)).toContain("Not running in tmux");
    expect(panel(plainLive)).not.toContain("Open terminal");
    const html = panel(ended);
    expect(html).toContain("Resume in tmux");
    expect(html).toContain("continues this conversation with Claude Code in");
    expect(html).toContain("/work/repo-a");
  });

  test("resume progress and errors are shown (errors as alerts)", () => {
    expect(panel(ended, { resume: { busy: true } })).toContain("Starting…");
    const html = panel(ended, { resume: { busy: false, error: "Folder not found: /work/repo-a" } });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Folder not found");
  });

  test("a pending approval points at the terminal when it can be opened", () => {
    const pending = { toolName: "Bash", summary: "Bash: rm x", since: at(0) };
    expect(panel({ ...tmuxLive, status: "needs_approval", pendingPermission: pending })).toContain("Answer it in the terminal: Open terminal, above.");
    expect(panel({ ...plainLive, status: "needs_approval", pendingPermission: pending })).toContain("Answer it in the session&#x27;s terminal.");
  });
});

describe("New session", () => {
  test("the header offers New session unless signed out", () => {
    const props = { sessions: [], now: NOW, connection: "live" as const, alertsEnabled: false, alertPermission: "default" as const, announcement: "", onToggleAlerts: noop, onOpen: noop, onNewSession: noop };
    expect(renderToStaticMarkup(<Dashboard {...props} />)).toContain("New session");
    expect(renderToStaticMarkup(<Dashboard {...props} connection="signed-out" />)).not.toContain("New session");
  });

  test("the dialog is a labelled modal with labelled, described fields", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="new-session-title"');
    // The picker appears once the installation list contains multiple available harnesses.
    expect(html).not.toContain('id="new-harness"');
    expect(html).toContain("Starts Claude Code in tmux");
    expect(html).toContain('<label for="new-name"');
    expect(html).toContain('<label for="new-dir"');
    expect(html).toContain('aria-describedby="new-name-hint"');
    expect(html).toContain('maxLength="40"');
    expect(html).toContain("data-autofocus");
    expect(html).toContain("Start session");
  });

  test("with a folder picker, Browse… sits right after the folder input, labelled, and never submits the form", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} onPickFolder={async () => ({})} />);
    const button = html.match(/<button[^>]*data-browse-folder="true"[^>]*>.*?<\/button>/)?.[0] ?? "";
    expect(button).toContain('type="button"');
    expect(button).toContain('aria-label="Browse for a folder"');
    expect(button).toContain("Browse…");
    expect(button).not.toContain('disabled=""');
    expect(button).toMatch(/<svg[^>]*aria-hidden="true"/);
    const input = html.indexOf('id="new-dir"');
    expect(input).toBeGreaterThan(-1);
    expect(html.indexOf("data-browse-folder")).toBeGreaterThan(input);
    expect(html.indexOf("data-browse-folder")).toBeLessThan(html.indexOf('id="new-dir-hint"'));
    expect(html).toContain("~/projects/my-repo");
  });

  test("without a folder picker there is no Browse…, and the folder is typed as before", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />);
    expect(html).not.toContain("data-browse-folder");
    expect(html).toContain('id="new-dir"');
  });

  test("the folder hint is a polite live region, so its 'choose in the window that opened' change is read out", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} onPickFolder={async () => ({})} />);
    expect(html).toMatch(/<p id="new-dir-hint" aria-live="polite"[^>]*>An absolute path, or one starting with ~\/.<\/p>/);
  });

  test("the name is marked optional and the hint says an empty one gets a random name", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />);
    expect(html).toContain(">Name (optional)</label>");
    expect(html).toContain("Leave it empty for a random one, like sb-3f2a1c9e.");
  });

  test("opened after a project's + failed: its folder is filled in and the failure is announced", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} initialDir="/work/repo-k" initialError="Folder not found: /work/repo-k" />);
    expect(html).toMatch(/id="new-dir"[^>]*value="\/work\/repo-k"/);
    // Said in words with an icon (never colour alone), in an alert.
    expect(html).toMatch(/<span[^>]*role="alert"[^>]*data-new-session-error="true"><svg[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span[^>]*>Folder not found: \/work\/repo-k<\/span><\/span>/s);
    expect(renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />)).not.toContain("data-new-session-error");
  });

  test("a just-launched session gets a large modal with its terminal open by launch name", () => {
    const html = renderToStaticMarkup(<LaunchPanel launch={{ session: "sb-demo", pane: "%3", socket: "/s", pid: 4242, dir: "/work/repo" }} onClose={noop} />);
    expect(html).toContain("sb-demo");
    expect(html).toContain("/work/repo");
    expect(html).toContain("Starting Claude in");
    expect(html).toContain("If Claude asks whether");
    expect(html).toContain("trust this folder");
    const codex = renderToStaticMarkup(<LaunchPanel launch={{ session: "sb-demo", pane: "%3", socket: "/s", pid: 4242, dir: "/work/repo", harness: "codex" }} onClose={noop} />);
    expect(codex).toContain("Starting Codex in");
    expect(codex).toContain("If Codex asks whether");
    expect(codex).not.toContain("Starting Claude");
    expect(html).toContain('aria-label="Terminal for sb-demo"');
    expect(html).toContain('aria-labelledby="launch-panel-title"');
    expect(html).toContain('<h2 id="launch-panel-title"');
    expect(html).toContain('data-modal-size="lg"');
    expect(html).toContain('role="dialog"');
  });
});

describe("findLaunched", () => {
  const launch = { pane: "%3", socket: "/tmp/tmux-1/default", pid: 4242 };
  const at3 = { tmuxPane: "%3", tmuxSocket: "/tmp/tmux-1/default" };

  test("matches the launched claude by pid, pane and socket", () => {
    const real = session({ sessionId: "real", status: "idle", pid: 4242, ...at3 });
    expect(findLaunched([real], launch)?.sessionId).toBe("real");
  });

  test("ignores a hook-spawned `claude -p` in the same pane, ended sessions, and other servers", () => {
    const summariser = session({ sessionId: "summary", status: "working", pid: 5555, ...at3 });
    const oldEnded = session({ sessionId: "old", status: "ended", pid: 4242, ...at3 });
    const otherServer = session({ sessionId: "other", status: "idle", pid: 4242, tmuxPane: "%3", tmuxSocket: "/tmp/tmux-1/other" });
    expect(findLaunched([summariser, oldEnded, otherServer], launch)).toBeUndefined();
    const real = session({ sessionId: "real", status: "idle", pid: 4242, ...at3 });
    expect(findLaunched([summariser, oldEnded, otherServer, real], launch)?.sessionId).toBe("real");
  });
});
