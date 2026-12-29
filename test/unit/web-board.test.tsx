import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionState, SubagentItem } from "../../src/core/types";
import { Board, pinFocusTarget, FinishedLanes, CollapseAllButton, COLLAPSED_KEY, COLLAPSED_MAX, PINNED_KEY, PINNED_MAX, readPinned, writePinned, readCollapsed, setAllCollapsed, StageHeader, writeCollapsed } from "../../web/components/Board";
import { CARD_RUNNING_MAX, SessionCard } from "../../web/components/SessionCard";
import { SessionModal } from "../../web/components/SessionModal";
import { DONE_VISIBLE, stageCounts, Swimlane } from "../../web/components/Swimlane";
import { buildBoard, type Epic } from "../../web/lib/board";
import { at, session } from "../helpers";

const NOW = Date.parse(at(59));
const noop = () => {};
const agent = (id: string, status: SubagentItem["status"], extra: Partial<SubagentItem> = {}): SubagentItem => ({ id, status, startedAt: at(10), ...extra });
const epicOf = (sessions: SessionState[]): Epic => {
  const [epic] = buildBoard(sessions, NOW);
  if (!epic) throw new Error("no epic");
  return epic;
};
const lane = (epic: Epic, collapsed = false) => renderToStaticMarkup(<Swimlane epic={epic} now={NOW} collapsed={collapsed} onToggle={noop} onOpen={noop} />);

class MemoryStorage {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
}

describe("Swimlane (an Epic)", () => {
  const sessions = [
    session({ sessionId: "w", status: "working", repoRoot: "/w/repo-k", cwd: "/w/repo-k", gitBranch: "main", usage: { costUsd: 0.4, sampleTs: at(1) } }),
    session({ sessionId: "t", status: "waiting_for_input", repoRoot: "/w/repo-k", cwd: "/w/repo-k-feature", gitBranch: "feat/x", usage: { costUsd: 0.1, sampleTs: at(1) } }),
  ];

  test("pin control is optional, follows launch, and exposes its state", () => {
    const epic = epicOf(sessions);
    expect(lane(epic)).not.toContain("data-pin-lane");
    const render = (pinned: boolean) => renderToStaticMarkup(<Swimlane epic={{ ...epic, pinned }} now={NOW} collapsed={false} onToggle={noop} onOpen={noop} onNewSessionIn={noop} onTogglePin={noop} />);
    const unpinned = render(false);
    expect(unpinned).toContain('aria-label="Pin repo-k" aria-pressed="false"');
    expect(unpinned).toContain('data-pin-lane="/w/repo-k"');
    expect(unpinned.indexOf('data-new-session-in')).toBeLessThan(unpinned.indexOf('data-pin-lane'));
    // Unpinned is an outline: an SVG with no fill attribute paints solid black, the same as the pinned fill in light mode.
    const pinIcon = /data-pin-lane="\/w\/repo-k"[^>]*>\s*<svg[^>]*\sfill="([^"]*)"/;
    expect(unpinned.match(pinIcon)?.[1]).toBe("none");
    const pinned = render(true);
    expect(pinned).toContain('aria-label="Pin repo-k" aria-pressed="true"');
    expect(pinned.match(pinIcon)?.[1]).toBe("currentColor");
  });

  test("an empty group names the selected seven-day window", () => {
    const epic = { ...epicOf([session({ status: "working" })]), kind: "group" as const, total: 0, repos: [], stages: { working: [], approval: [], "your-turn": [], idle: [], done: [] } };
    const html = renderToStaticMarkup(<Swimlane epic={epic} now={NOW} windowDays={7} collapsed={false} onToggle={noop} onOpen={noop} />);
    expect(html).toContain("No sessions in the last 7 days.");
  });

  test("a labelled section whose heading is a disclosure button controlling the lane's body", () => {
    const html = lane(epicOf(sessions));
    const labelledBy = html.match(/<section aria-labelledby="([^"]+)"/)?.[1];
    expect(html).toContain(`<h2 id="${labelledBy}"`);
    const controls = html.match(/aria-expanded="true" aria-controls="([^"]+)"/)?.[1];
    expect(html).toContain(`id="${controls}"`);
    expect(html).toContain('data-epic="/w/repo-k"');
  });

  test("five stage cells in order; non-empty ones are lists labelled with stage and count, empty ones a decorative placeholder", () => {
    const html = lane(epicOf(sessions));
    expect([...html.matchAll(/data-stage="([^"]+)"/g)].map((m) => m[1])).toEqual(["working", "approval", "your-turn", "idle", "done"]);
    expect(html).toContain('<ul role="list" aria-label="Working (1)"');
    expect(html).toContain('<ul role="list" aria-label="Your turn (1)"');
    expect(html).not.toContain('aria-label="Idle (0)"');
    expect(html.match(/<div aria-hidden="true" class="hidden min-h-16/g)).toHaveLength(3);
  });

  test("the header shows the folder, branches, session count, summed cost and how many need you", () => {
    const html = lane(epicOf(sessions));
    expect(html).toContain(">repo-k</button>");
    expect(html).toContain('title="/w/repo-k"');
    expect(html).toContain("feat/x, main");
    expect(html).toContain("2 sessions · $0.50");
    expect(html).toContain("1 need you");
    const many = epicOf(["a", "b", "c", "d", "e"].map((b) => session({ sessionId: b, gitBranch: b })));
    expect(lane(many)).toContain("a, b, c +2");
    expect(lane(epicOf([session({ status: "idle" })]))).not.toContain("need you");
  });

  test("collapsed: aria-expanded false, no cards, and the stage counts as text", () => {
    const html = lane(epicOf(sessions), true);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("data-session-id");
    expect(html).toContain("1 working · 1 your turn");
    expect(html).toMatch(/<div id="[^"]+" hidden=""/);
    expect(stageCounts(epicOf(sessions))).toBe("1 working · 1 your turn");
  });

  test("no dashed outlines; Done holds compact rows while live stages hold full cards", () => {
    const html = lane(
      epicOf([
        session({ sessionId: "live", status: "working", cwd: "/w/repo-k" }),
        session({ sessionId: "gone", status: "ended", cwd: "/w/repo-k", endedAt: at(30), endReason: "prompt_input_exit" }),
      ]),
    );
    expect(html).not.toContain("border-dashed");
    const working = html.slice(html.indexOf('data-stage="working"'), html.indexOf('data-stage="approval"'));
    const done = html.slice(html.indexOf('data-stage="done"'));
    expect(working).toContain('data-status-badge="working"');
    expect(done).toContain('data-session-id="gone"');
    expect(done).not.toContain("data-status-badge");
  });

  test("a + beside the project starts a session in its folder: named for the project, outside the collapse button", () => {
    const withPlus = (launching = false) =>
      renderToStaticMarkup(<Swimlane epic={epicOf(sessions)} now={NOW} collapsed={false} onToggle={noop} onOpen={noop} onNewSessionIn={noop} launching={launching} />);
    const html = withPlus();
    expect(html).toMatch(/<\/h2><button type="button"[^>]*aria-label="New session in repo-k"[^>]*title="New session in \/w\/repo-k"[^>]*data-new-session-in="\/w\/repo-k"/);
    expect(html).toContain("lucide-plus");
    expect(html).not.toMatch(/data-epic-toggle="true">[^]*?data-new-session-in[^]*?<\/button><\/h2>/);
    expect(lane(epicOf(sessions))).not.toContain("data-new-session-in");
  });

  test("while its session is starting, the + is disabled and shows progress", () => {
    const html = renderToStaticMarkup(<Swimlane epic={epicOf(sessions)} now={NOW} collapsed={false} onToggle={noop} onOpen={noop} onNewSessionIn={noop} launching />);
    expect(html).toMatch(/<button type="button"[^>]*aria-label="New session in repo-k"[^>]*disabled=""/);
    expect(html).toContain("lucide-loader");
    expect(html).not.toContain("lucide-plus");
  });

  test("the folder is shown home-relative, with the full path in its title", () => {
    const html = lane(epicOf([session({ cwd: "/Users/me/src/repo-k" })]));
    expect(html).toContain('title="/Users/me/src/repo-k"');
    expect(html).toContain(">~/src/repo-k</span>");
  });

  test("one chevron that turns: rotated while the lane is open, not when collapsed, and only animated with motion allowed", () => {
    const chevron = (html: string) => html.match(/data-epic-toggle="true"><svg[^>]*class="([^"]+)"/)?.[1] ?? "";
    const open = chevron(lane(epicOf(sessions)));
    const closed = chevron(lane(epicOf(sessions), true));
    expect(open).toContain("lucide-chevron-right");
    expect(closed).toContain("lucide-chevron-right");
    expect(open.split(" ")).toContain("rotate-90");
    expect(closed.split(" ")).not.toContain("rotate-90");
    expect(open).toContain("motion-safe:transition-[rotate]");
    expect(open).not.toMatch(/(^| )transition/);
  });

  test(`Done shows the newest ${DONE_VISIBLE}, with a "Show N more" toggle for the rest`, () => {
    const ended = Array.from({ length: DONE_VISIBLE + 2 }, (_, i) => session({ sessionId: `d${i}`, status: "ended", endedAt: at(i) }));
    const html = lane(epicOf(ended));
    expect(html.match(/data-session-id="d/g)).toHaveLength(DONE_VISIBLE);
    expect(html).toContain('data-session-id="d4"');
    expect(html).not.toContain('data-session-id="d0"');
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*data-done-more="true"[^>]*>Show 2 more<\/button>/);
    expect(html).toContain('aria-label="Done (5)"');
  });
});

describe("SessionCard (a Story)", () => {
  const story = session({
    sessionId: "0b5e-story",
    status: "working",
    repoRoot: "/w/repo-k",
    cwd: "/w/repo-k-feature",
    gitBranch: "feat/x",
    currentPrompt: "Fix the login bug\nwith details",
    usage: { costUsd: 0.42, contextPct: 37, sampleTs: at(1) },
    subagents: [
      agent("a1", "running", { description: "Security review" }),
      agent("a2", "running", { type: "Explore" }),
      agent("a3", "running", { description: "Tests" }),
      agent("a4", "running", { description: "Docs" }),
      agent("a5", "done", { description: "Plan" }),
    ],
  });

  test("title from the prompt, branch and worktree folder, subagents as tasks (first 3 running named, then +N)", () => {
    const html = renderToStaticMarkup(<SessionCard session={story} now={NOW} onOpen={noop} />);
    expect(html).toContain('data-story-title="true">Fix the login bug</span>');
    expect(html).toContain("feat/x · repo-k-feature");
    expect(html).toContain("5 subagents: 4 running · 1 done");
    expect(html.match(/data-subagent="/g)).toHaveLength(CARD_RUNNING_MAX);
    expect(html).toContain("Security review");
    expect(html).toContain("Explore");
    expect(html).toContain("+1 more running");
    expect(html).not.toContain(">Plan<");
  });

  test("keeps the card contract: one button with aria-label, data attributes, usage; a unique transition name; phrasing content only", () => {
    const html = renderToStaticMarkup(<SessionCard session={story} now={NOW} onOpen={noop} />);
    expect(html).toContain('data-session-id="0b5e-story" data-status="working"');
    expect(html).toMatch(/aria-label="Fix the login bug, repo-a, Working, Fix the login bug with details, 4 subagents running, \$0\.42 spent, context 37% full, Claude Code"/);
    expect(html).toContain('style="view-transition-name:sb-0b5e-story"');
    expect(html).toContain("data-usage");
    expect(html).not.toMatch(/<button[^>]*>.*<(p|div|ul|li)[ >]/s);
  });

  test("background jobs are named, capped and shown before subagents", () => {
    const backgroundTasks = Array.from({ length: 4 }, (_, i) => ({ id: `job${i}`, tool: "Bash", label: `Job ${i}`, startedAt: at(1) }));
    const html = renderToStaticMarkup(<SessionCard session={{ ...story, status: "background", backgroundTasks }} now={NOW} onOpen={noop} />);
    expect(html).toContain("4 background jobs running");
    expect(html.match(/data-background-job="/g)).toHaveLength(CARD_RUNNING_MAX);
    expect(html).toContain("+1 more running");
    expect(html.indexOf("data-background-jobs")).toBeLessThan(html.indexOf("data-subagents"));
    expect(html).toContain("lucide-hourglass");
    expect(html).toContain('data-status-badge="background"');
    expect(html).toContain('data-background-job="job0" title="Job 0"');
    expect(html).toContain('<span aria-hidden="true" class="size-2 shrink-0 rounded-full bg-active"></span><span class="truncate">Job 0</span><span class="ms-auto shrink-0 text-muted-foreground tabular-nums">58s</span>');
    expect(html).not.toContain("animate-spin");
  });

  test("no subagents → no task block", () => {
    expect(renderToStaticMarkup(<SessionCard session={session()} now={NOW} onOpen={noop} />)).not.toContain("data-subagents");
  });

  describe("compact (a Done row)", () => {
    const ended = session({
      sessionId: "e1",
      status: "ended",
      currentPrompt: "Ship the release",
      endedAt: at(29),
      endReason: "prompt_input_exit",
      tmuxPane: "%3",
      usage: { costUsd: 1, sampleTs: at(1) },
      subagents: [agent("a1", "done", { description: "Plan" })],
    });
    const html = renderToStaticMarkup(<SessionCard session={ended} now={NOW} onOpen={noop} compact />);

    test("keeps the card contract: one button, accessible name with the end in words, data attributes, transition name, title", () => {
      expect(html).toStartWith('<button type="button"');
      expect(html).toMatch(/aria-label="Ship the release, repo-a, Ended, Exited/);
      expect(html).toContain('data-session-id="e1" data-status="ended"');
      expect(html).toContain('style="view-transition-name:sb-e1"');
      expect(html).toContain('data-story-title="true">Ship the release</span>');
      expect(html).not.toMatch(/<button[^>]*>.*<(p|div|ul|li)[ >]/s);
    });

    test("one line: when it ended, no badge, usage, tmux, subagents or footer", () => {
      expect(html).toContain("30s ago");
      for (const absent of ["data-status-badge", "data-usage", "tmux", "data-subagents", "e1</span>"]) expect(html).not.toContain(absent);
    });

    test("falls back to the last update when no end time was recorded", () => {
      const noEnd = renderToStaticMarkup(<SessionCard session={session({ status: "ended", updatedAt: at(0) })} now={NOW} onOpen={noop} compact />);
      expect(noEnd).toContain("59s ago");
    });

    test("ended sessions are never dimmed: dimming took their muted text below 4.5:1", () => {
      // Only an unconditional opacity dims; the shared buttons' `disabled:opacity-50` applies while disabled only.
      const dimmed = /[\s"]opacity-\d/;
      expect(html).not.toMatch(dimmed);
      expect(renderToStaticMarkup(<SessionCard session={ended} now={NOW} onOpen={noop} />)).not.toMatch(dimmed);
    });
  });
});

describe("Board and its stage header", () => {
  const original = (globalThis as { localStorage?: unknown }).localStorage;
  afterEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = original;
  });

  test("one lane per Epic in board order; lanes collapsed in this browser start collapsed", () => {
    const storage = new MemoryStorage();
    storage.setItem(COLLAPSED_KEY, JSON.stringify(["/w/b"]));
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const epics = buildBoard([session({ sessionId: "1", cwd: "/w/b" }), session({ sessionId: "2", cwd: "/w/a" })], NOW);
    const html = renderToStaticMarkup(<Board epics={epics} now={NOW} collapsed={readCollapsed(storage)} onToggle={noop} onOpen={noop} />);
    expect([...html.matchAll(/data-epic="([^"]+)"/g)].map((m) => m[1])).toEqual(["/w/a", "/w/b"]);
    expect(html).toContain('data-session-id="2"');
    expect(html).not.toContain('data-session-id="1"');
  });

  test("finished lanes fold below open lanes, unless folding is disabled or all lanes are finished", () => {
    const epics = buildBoard([
      session({ sessionId: "open", cwd: "/w/z", status: "working" }),
      session({ sessionId: "one", cwd: "/w/a", status: "ended", endedAt: at(30) }),
      session({ sessionId: "two", cwd: "/w/b", status: "ended", endedAt: at(30) }),
    ], NOW);
    const render = (list: Epic[], foldFinished = true) => renderToStaticMarkup(<Board epics={list} now={NOW} collapsed={new Set()} onToggle={noop} onOpen={noop} foldFinished={foldFinished} />);
    const html = render(epics);
    expect(html.indexOf('data-epic="/w/z"')).toBeLessThan(html.indexOf('data-finished-lanes'));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('<span class="tabular-nums">2</span>');
    expect(html).not.toContain('data-epic="/w/a"');
    expect(html).not.toContain('data-epic="/w/b"');
    expect(render(epics.slice(0, 1))).not.toContain('data-finished-lanes');
    for (const unfolded of [render(epics.slice(1)), render(epics, false)]) {
      expect(unfolded).not.toContain('data-finished-lanes');
      expect(unfolded).toContain('data-epic="/w/a"');
      expect(unfolded).toContain('data-epic="/w/b"');
    }
    expect([...render(epics, false).matchAll(/data-epic="([^"]+)"/g)].map((m) => m[1])).toEqual(["/w/z", "/w/a", "/w/b"]);
  });

  test("pinned finished lanes stay open while other finished lanes fold", () => {
    const ended = ["pinned", "folded"].map((name) => session({ sessionId: name, cwd: `/w/${name}`, status: "ended", endedAt: at(30) }));
    for (const sessions of [ended, [...ended, session({ sessionId: "live", cwd: "/w/live", status: "working" })]]) {
      const epics = buildBoard(sessions, NOW, [], { pinned: new Set(["/w/pinned"]) });
      const html = renderToStaticMarkup(<Board epics={epics} now={NOW} collapsed={new Set()} onToggle={noop} onOpen={noop} />);
      expect(html.indexOf('data-epic="/w/pinned"')).toBeGreaterThanOrEqual(0);
      expect(html.indexOf('data-epic="/w/pinned"')).toBeLessThan(html.indexOf('data-finished-lanes'));
      expect(html).not.toContain('data-epic="/w/folded"');
      expect(html).toContain('<span class="tabular-nums">1</span>');
    }
  });

  test("pinned storage tolerates invalid and unavailable storage and caps writes", () => {
    const storage = new MemoryStorage();
    storage.setItem(PINNED_KEY, "{oops");
    expect(readPinned(storage).size).toBe(0);
    storage.setItem(PINNED_KEY, JSON.stringify(["/a", 3, null, "/b"]));
    expect([...readPinned(storage)]).toEqual(["/a", "/b"]);
    const throwing = { getItem: () => { throw new Error(); }, setItem: () => { throw new Error(); } };
    expect(readPinned(throwing).size).toBe(0);
    expect(() => writePinned(throwing, new Set(["/a"]))).not.toThrow();
    writePinned(storage, new Set(Array.from({ length: PINNED_MAX + 5 }, (_, i) => `/r${i}`)));
    expect(readPinned(storage).size).toBe(PINNED_MAX);
  });

  test("open finished section renders lanes and its toggle controls the body", () => {
    const epics = buildBoard([session({ cwd: "/w/a", status: "ended", endedAt: at(30) })], NOW);
    const html = renderToStaticMarkup(<FinishedLanes epics={epics} open onToggle={noop} onToggleLane={noop} now={NOW} collapsed={new Set()} onOpen={noop} />);
    const bodyId = html.match(/aria-expanded="true" aria-controls="([^"]+)"/)?.[1];
    expect(bodyId).toBeDefined();
    expect(html).toContain(`id="${bodyId}"`);
    expect(html).toContain('data-epic="/w/a"');
  });

  test("collapse/expand all: shown for 2+ lanes; says Expand all only when every lane is collapsed", () => {
    const epics = buildBoard([session({ sessionId: "1", cwd: "/w/b" }), session({ sessionId: "2", cwd: "/w/a" })], NOW);
    const render = (stored: string[], list = epics) => renderToStaticMarkup(<CollapseAllButton epics={list} collapsed={new Set(stored)} onSetAll={noop} />);
    expect(render([])).toContain("Collapse all</button>");
    expect(render(["/w/b"])).toContain("Collapse all</button>");
    expect(render(["/w/a", "/w/b"])).toContain("Expand all</button>");
    expect(render([], epics.slice(0, 1))).toBe("");
    expect(render([], [])).toBe("");
  });

  test("setAllCollapsed adds or removes only the given lanes and leaves the input untouched", () => {
    const prev = new Set(["/gone", "/a"]);
    expect([...setAllCollapsed(prev, ["/a", "/b"], true)].sort()).toEqual(["/a", "/b", "/gone"]);
    expect([...setAllCollapsed(prev, ["/a", "/b"], false)]).toEqual(["/gone"]);
    expect([...setAllCollapsed(prev, [], false)].sort()).toEqual(["/a", "/gone"]);
    expect([...prev].sort()).toEqual(["/a", "/gone"]);
  });

  test("the stage header is decorative and counts each stage across lanes", () => {
    const epics = buildBoard([session({ sessionId: "1", cwd: "/w/a", status: "working" }), session({ sessionId: "2", cwd: "/w/b", status: "working" })], NOW);
    const html = renderToStaticMarkup(<StageHeader epics={epics} />);
    expect(html).toStartWith('<div aria-hidden="true"');
    expect(html).toContain('Working<span class="tabular-nums">2</span>');
    expect(html).toContain('Done<span class="tabular-nums">0</span>');
  });

  test("collapsed lanes survive bad storage: malformed JSON, non-strings, a throwing store; at most 100 are kept", () => {
    const storage = new MemoryStorage();
    storage.setItem(COLLAPSED_KEY, "{oops");
    expect(readCollapsed(storage).size).toBe(0);
    storage.setItem(COLLAPSED_KEY, JSON.stringify(["/a", 3, null, "/b"]));
    expect([...readCollapsed(storage)]).toEqual(["/a", "/b"]);
    expect(readCollapsed(undefined).size).toBe(0);
    writeCollapsed(storage, new Set(Array.from({ length: COLLAPSED_MAX + 5 }, (_, i) => `/r${i}`)));
    expect(readCollapsed(storage).size).toBe(COLLAPSED_MAX);
    const throwing = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } };
    expect(() => writeCollapsed(throwing, new Set(["/a"]))).not.toThrow();
  });
});

describe("SessionModal: Subagents", () => {
  test("lists subagents newest first with status text, type, timing, live activity and final message", () => {
    const s = session({
      subagents: [
        agent("old", "done", { type: "Explore", description: "Find auth", endedAt: at(15), lastMessage: "**Found** it in `auth.ts`" }),
        agent("mid", "stopped", { endedAt: at(20) }),
        agent("new", "running", { type: "Plan", startedAt: at(29), activity: "Read: plan.md" }),
      ],
    });
    const html = renderToStaticMarkup(
      <SessionModal session={s} events={[]} now={NOW} tab="activity" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} />,
    );
    expect(html).toContain('aria-labelledby="subagents-title"');
    expect([...html.matchAll(/data-subagent="([^"]+)"/g)].map((m) => m[1])).toEqual(["new", "mid", "old"]);
    expect(html).toContain('<span class="sr-only">Running:</span>');
    expect(html).toContain('<span class="sr-only">Done:</span>');
    expect(html).toContain("running 30s");
    expect(html).toContain("took 5s");
    expect(html).toContain("stopped · took 10s");
    expect(html).toContain("Read: plan.md");
    expect(html).toContain("Found it in auth.ts");
    // The name wraps (never truncated, so it reads whole in the narrow right pane); its type and timing sit under it.
    expect(html).toMatch(/<span class="font-medium break-words">Find auth<\/span><span[^>]*>Explore · took 5s<\/span>/);
    expect(html).not.toMatch(/class="truncate font-medium"/);
  });

  test("no subagents → no section", () => {
    const html = renderToStaticMarkup(
      <SessionModal session={session()} events={[]} now={NOW} tab="activity" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} />,
    );
    expect(html).not.toContain("subagents-title");
  });
});


describe("pinFocusTarget", () => {
  const pin = (key: string) => ({ getAttribute: (name: string) => name === "data-pin-lane" ? key : null }) as HTMLElement;
  const root = (pins: HTMLElement[], toggle: HTMLElement | null) => ({ querySelectorAll: () => pins, querySelector: () => toggle }) as unknown as Pick<ParentNode, "querySelector" | "querySelectorAll">;
  test("finds the matching pin, including special characters", () => {
    const target = pin('/w/a"b] c');
    const board = root([pin("first"), target, pin("last")], pin("toggle"));
    expect(pinFocusTarget(board, '/w/a"b] c')).toBe(target);
    expect(pinFocusTarget(board, "first")).not.toBe(target);
  });
  test("falls back to the Finished toggle or null", () => {
    const toggle = pin("toggle");
    expect(pinFocusTarget(root([], toggle), "gone")).toBe(toggle);
    expect(pinFocusTarget(root([], null), "gone")).toBeNull();
  });
});
