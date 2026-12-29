import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionState } from "../../src/core/types";
import { AlertsToggle } from "../../web/components/AlertsToggle";
import { Dashboard, type DashboardProps } from "../../web/components/Dashboard";
import { NewSessionDialog } from "../../web/components/NewSessionDialog";
import { SessionCard } from "../../web/components/SessionCard";
import { SessionModal } from "../../web/components/SessionModal";
import { SessionPage } from "../../web/components/SessionPage";
import { SessionView } from "../../web/components/session/SessionView";
import { ActivitySection, nowHasMore } from "../../web/components/session/ActivitySection";
import { SwitchboardMark } from "../../web/components/SwitchboardMark";
import { ThemeToggle } from "../../web/components/ThemeToggle";
import { pickNote } from "../../web/components/SettingSelect";
import { buttonVariants } from "../../web/components/ui/button";
import { at, REPO, session } from "../helpers";

const NOW = Date.parse(at(59));
const noop = () => {};

test("setting picks report only pending results", () => {
  expect(pickNote({ pending: true }, "model")).toBe("Sent /model. It shows here once Claude reports it.");
  expect(pickNote({ pending: true }, "effort")).toBe("Sent /effort. It shows here once Claude reports it.");
  for (const result of [undefined, null, false, {}, { pending: false }, { pending: "true" }]) {
    expect(pickNote(result, "model")).toBeUndefined();
  }
});

test("Now offers more only for a different reply in an eligible status", () => {
  for (const [status, line, reply, expected] of [
    ["working", "First.", "First. More.", true],
    ["working", "First.", "First.", false],
    ["working", "First…", "First and more", true],
    ["waiting_for_input", "First", "First and more", false],
    ["needs_approval", "First", "First and more", false],
    ["idle", "First", "First and more", false],
    ["ended", "First", "First and more", false],
    ["working", "First", undefined, false],
    ["background", "First", "First and more", true],
    ["error", "First", "First and more", true],
  ] as const) expect(nowHasMore(status, line, reply)).toBe(expected);
});

test("Activity links the Now line to the newest reply heading", () => {
  const events = [{ id: 1, sessionId: "x", ts: at(1), event: "UserPromptSubmit", payload: { prompt_id: "p", prompt: "go" } }];
  const s = session({ status: "working", tmuxPane: "%3", narration: "More detail. ".repeat(50) });
  const render = (state: SessionState) => renderToStaticMarkup(<ActivitySection session={state} events={events} now={NOW} />);
  const html = render(s);
  expect(html).toMatch(/data-activity-footer[^>]*>.*aria-label="Read more of Claude&#x27;s reply"[^>]*data-now-more/s);
  expect(html).toMatch(/<h4 tabindex="-1" data-turn-reply-heading=/);
  expect(render({ ...s, status: "waiting_for_input" })).not.toContain("data-now-more");
});
const approval = session({
  sessionId: "aaaaaaaa-1",
  project: "repo-a",
  gitBranch: "feat/x",
  status: "needs_approval",
  statusTs: at(0),
  tmuxPane: "%3",
  permissionMode: "bypassPermissions",
  pendingPermission: { toolName: "Bash", summary: "Bash: npm run migrate", since: at(0) },
});

const props = (over: Partial<DashboardProps> = {}): DashboardProps => ({
  sessions: [],
  now: NOW,
  connection: "live",
  alertsEnabled: false,
  alertPermission: "default",
  announcement: "",
  onToggleAlerts: noop,
  onOpen: noop,
  onNewSession: noop,
  ...over,
});

describe("SessionCard", () => {
  test("is a labelled button with a text status badge, terminal button, wait time and risky mode badge", () => {
    const html = renderToStaticMarkup(<SessionCard session={approval} now={NOW} onOpen={noop} />);
    expect(html).toContain('<button type="button"');
    expect(html).toContain('aria-label="repo-a, Needs approval, Bash: npm run migrate, bypassing permissions, Claude Code"');
    expect(html).toContain("Needs approval");
    expect(html).toContain('aria-label="Open terminal: repo-a"');
    expect(html).toContain('title="tmux %3"');
    expect(html).toContain("waiting 59s");
    expect(html).toMatch(/<span class="[^"]*border-attention[^"]*" data-card-mode="true">bypassing permissions<\/span>/);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toMatch(/<button[^>]*>.*<(p|div)[ >]/s);
  });

  test("the card only shows the mode: a badge for any non-default mode, never a picker", () => {
    const card = (over: Partial<SessionState>) => renderToStaticMarkup(<SessionCard session={{ ...approval, ...over }} now={NOW} onOpen={noop} />);
    for (const s of [card({}), card({ permissionMode: "plan" }), card({ status: "ended" }), card({ tmuxPane: undefined })]) {
      expect(s).not.toContain("<select");
      expect(s).not.toContain("data-mode-select");
    }
    expect(card({ permissionMode: "plan" })).toMatch(/<span class="[^"]*bg-muted[^"]*" data-card-mode="true">plan mode<\/span>/);
    expect(card({ permissionMode: "default" })).not.toContain("data-card-mode=");
    expect(card({ permissionMode: undefined })).not.toContain("data-card-mode=");
    // Inside the card button, so a click on it opens the session like the rest of the card.
    expect(card({ permissionMode: "plan" })).toMatch(/data-card-mode="true">plan mode<\/span>.*<\/button>.*data-open-terminal/s);
  });

  test("outside tmux, the mode badge sits beside the 'no tmux' note", () => {
    const html = renderToStaticMarkup(<SessionCard session={session({ status: "idle", permissionMode: "acceptEdits" })} now={NOW} onOpen={noop} />);
    expect(html).toMatch(/data-card-mode-row="true">.*accepting edits.*no tmux<\/span><\/span>/s);
  });

  test("cost and context sit on the branch line, after the branch, apart from the mode and the terminal button", () => {
    const s = { ...approval, usage: { costUsd: 1.23, contextPct: 42, sampleTs: approval.updatedAt } };
    const html = renderToStaticMarkup(<SessionCard session={s} now={NOW} onOpen={noop} />);
    const facts = html.match(/<span class="([^"]*)" data-card-facts="true">(.*?)<\/span><\/span><\/span>/s);
    expect(facts?.[2]).toMatch(/feat\/x<\/span>.*\$1\.23/s);
    expect(facts?.[2]).toContain("$1.23");
    expect(facts?.[2]).toContain("42%");
    expect(facts?.[2]).not.toContain("data-card-mode");
  });

  test("a very long branch is cut short with its full name on hover; cost and context keep their width", () => {
    const branch = `feat/${"very-long-branch-name-".repeat(8)}end`;
    const html = renderToStaticMarkup(<SessionCard session={{ ...approval, gitBranch: branch, usage: { costUsd: 2.5, contextPct: 60, sampleTs: approval.updatedAt } }} now={NOW} onOpen={noop} />);
    expect(html).toMatch(new RegExp(`<span class="min-w-0 truncate" title="${branch}">${branch}</span>`));
    expect(html).toMatch(/<span class="ms-auto flex shrink-0[^"]*"><span[^>]*data-usage[^>]*>\$2\.50/);
  });

  test("shows 'no tmux' and no terminal button for sessions outside tmux", () => {
    const html = renderToStaticMarkup(<SessionCard session={session({ status: "idle" })} now={NOW} onOpen={noop} />);
    expect(html).toContain("no tmux");
    expect(html).not.toContain("data-open-terminal");
  });

  test("the terminal and close buttons sit beside the card button, never inside it; Close is in the top-right corner", () => {
    const html = renderToStaticMarkup(<SessionCard session={approval} now={NOW} onOpen={noop} />);
    expect(html.match(/<button/g)).toHaveLength(3);
    expect(html).toMatch(/<\/button><button(?=[^>]*data-open-terminal)(?=[^>]*class="[^"]*absolute end-3\.25 bottom-3\.25)[^>]*>.*<\/button><button[^>]*data-close-session/s);
    expect(html).toMatch(/<button[^>]*class="[^"]*absolute top-3 right-3[^"]*"[^>]*>|<button[^>]*data-close-session[^>]*class="[^"]*top-3 right-3/);
  });

  test("the terminal button opens the session on its Terminal tab; the card opens it on Activity", () => {
    const calls: unknown[][] = [];
    const tree = SessionCard({ session: approval, now: NOW, onOpen: (...a: unknown[]) => calls.push(a) });
    type El = { props: { onOpen?(id: string): void; onClick?(): void } };
    const [card, terminal] = (tree.props as { children: El[] }).children;
    terminal.props.onClick?.();
    card.props.onOpen?.("aaaaaaaa-1");
    expect(calls).toEqual([["aaaaaaaa-1", "terminal"], ["aaaaaaaa-1"]]);
  });

  test("a live card has a named tick button that moves it to Done, also outside tmux", () => {
    const html = renderToStaticMarkup(<SessionCard session={session({ status: "idle" })} now={NOW} onOpen={noop} />);
    expect(html).toMatch(/<button[^>]*aria-label="Move to Done: [^"]+"[^>]*data-close-session[^>]*><svg[^>]*class="lucide lucide-check"/);
    expect(html).not.toContain("lucide-x");
  });

  test("an ended card, full or one-line, has no Close button", () => {
    const ended = { ...approval, status: "ended" as const };
    expect(renderToStaticMarkup(<SessionCard session={ended} now={NOW} onOpen={noop} />)).not.toContain("data-close-session");
    expect(renderToStaticMarkup(<SessionCard session={ended} now={NOW} onOpen={noop} compact />)).not.toContain("data-close-session");
  });

  test("Done's one-line card has no terminal button", () => {
    const html = renderToStaticMarkup(<SessionCard session={{ ...approval, status: "ended" }} now={NOW} onOpen={noop} compact />);
    expect(html).not.toContain("data-open-terminal");
  });
});

describe("Dashboard", () => {
  test("shows the selected window and unfiltered totals, including when the window is empty", () => {
    const old = session({ sessionId: "old", status: "ended", endedAt: new Date(NOW - 2 * 86400000).toISOString(), usage: { costUsd: 1.25, sampleTs: at(0) } });
    const wide = renderToStaticMarkup(<Dashboard {...props({ sessions: [old], windowDays: 3, onWindowDays: noop })} />);
    expect(wide).toContain('aria-label="Show sessions from"');
    expect(wide).toContain('data-board-window="true"');
    expect(wide).toMatch(/>1<\/span> session/);
    expect(wide).toContain('$1.25');
    const narrow = renderToStaticMarkup(<Dashboard {...props({ sessions: [old], windowDays: 1, onWindowDays: noop })} />);
    expect(narrow).not.toContain('data-board-totals');
    expect(narrow).toContain('No sessions in the last 24 hours');
    expect(narrow).toContain('data-board-window="true"');
  });

  test("window selector and totals reflect the unfiltered board", () => {
    const old = session({ sessionId: "old-window", status: "ended", endedAt: new Date(NOW - 2 * 86400000).toISOString(), usage: { costUsd: 1.25, sampleTs: at(0) } });
    const live = session({ sessionId: "live-window", status: "working", usage: { costUsd: 0.5, sampleTs: at(0) } });
    const wide = renderToStaticMarkup(<Dashboard {...props({ sessions: [old, live], windowDays: 3, onWindowDays: noop })} />);
    expect([...wide.matchAll(/<option value="(\d+)"(?: selected="")?>([^<]+)<\/option>/g)].map((m) => [m[1], m[2]])).toEqual([["1", "Last 24 hours"], ["3", "Last 3 days"], ["7", "Last 7 days"]]);
    expect(wide).toContain('<option value="3" selected="">Last 3 days</option>');
    expect(wide).toMatch(/>2<\/span> sessions/);
    expect(wide).toContain('$1.75');
    expect(wide).toContain('data-session-id="old-window"');
    const narrow = renderToStaticMarkup(<Dashboard {...props({ sessions: [old, live], onWindowDays: noop })} />);
    expect(narrow).not.toContain('data-session-id="old-window"');
    expect(narrow).toMatch(/>1<\/span> session(?!s)/);
    const zero = renderToStaticMarkup(<Dashboard {...props({ sessions: [session({ status: "working" })], onWindowDays: noop })} />);
    expect(zero).not.toContain('data-board-cost');
    expect(renderToStaticMarkup(<Dashboard {...props({ sessions: [live] })} />)).not.toContain('data-board-window');
    const empty = renderToStaticMarkup(<Dashboard {...props({ windowDays: 3, onWindowDays: noop })} />);
    expect(empty).toContain('<option value="3" selected="">Last 3 days</option>');
    expect(empty).toContain('No sessions in the last 3 days');
  });

  test("renders landmarks, a sticky stage header, one swimlane per repository with stage cells, and a live region", () => {
    const html = renderToStaticMarkup(
      <Dashboard
        {...props({
          sessions: [
            approval,
            session({ sessionId: "w1", project: "repo-b", cwd: "/work/repo-b", status: "working" }),
            session({ sessionId: "e1", status: "ended", endedAt: at(50) }),
          ],
        })}
      />,
    );
    expect(html).toContain("<header");
    expect(html).toContain("<main");
    expect(html).toMatch(/<header[^>]*>.*data-stage-header.*<\/header>/s);
    expect(html.match(/data-epic="/g)).toHaveLength(2);
    expect(html.indexOf('data-epic="/work/repo-a"')).toBeLessThan(html.indexOf('data-epic="/work/repo-b"'));
    expect(html).toContain('aria-label="Needs approval (1)"');
    expect(html).toContain('aria-label="Done (1)"');
    expect(html).not.toContain("<details");
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("1 need you · 1 working · 0 idle");
  });

  test("empty and signed-out states explain what to do", () => {
    expect(renderToStaticMarkup(<Dashboard {...props()} />)).toContain("sb install");
    expect(renderToStaticMarkup(<Dashboard {...props({ connection: "signed-out" })} />)).toContain("sb open");
  });

  test("connection status is shown as text, not just a coloured dot", () => {
    expect(renderToStaticMarkup(<Dashboard {...props({ connection: "reconnecting" })} />)).toContain("Reconnecting…");
  });

  test("while a panel is open the header and board are inert, and the live region outside them still announces", () => {
    const html = renderToStaticMarkup(<Dashboard {...props({ sessions: [approval], inert: true, announcement: "repo-a: Needs approval" })} />);
    expect(html).toMatch(/<header[^>]*\binert=""/);
    expect(html).toMatch(/<main[^>]*\binert=""/);
    const after = html.slice(html.indexOf("</main>"));
    expect(after).toContain('aria-live="polite"');
    expect(after).toContain("repo-a: Needs approval");
    expect(renderToStaticMarkup(<Dashboard {...props({ sessions: [approval] })} />)).not.toContain("inert");
  });

  test("the header is sticky only from 1024px, where it carries the column headings, and its actions wrap", () => {
    const html = renderToStaticMarkup(<Dashboard {...props({ sessions: [approval] })} />);
    const header = (html.match(/<header[^>]*class="([^"]+)"/)?.[1] ?? "").split(" ");
    expect(header).toContain("lg:sticky");
    expect(header).not.toContain("sticky");
    expect(html).toMatch(/class="flex flex-wrap items-center gap-3"><span[^>]*data-connection="live"/);
  });

  test("the header shows the Switchboard mark, hidden from screen readers, right before a bold title", () => {
    for (const connection of ["live", "signed-out"] as const) {
      const html = renderToStaticMarkup(<Dashboard {...props({ connection })} />);
      expect(html).toMatch(/<span aria-hidden="true" class="[^"]*" data-logo="true"><svg[^>]*>.*?<\/svg><\/span><div><h1 class="text-lg font-bold">SwitchBoard<\/h1>/s);
      // Already on the board: the mark, like the name, isn't a link.
      expect(html).not.toContain("data-brand-logo");
    }
  });

  test("the tab icon (web/favicon.svg) draws the same mark as the header", () => {
    const shapes = (svg: string) =>
      [...svg.matchAll(/<(circle|path)\b([^>]*)>/g)]
        .map(([, tag, attrs]) => `${tag} ${[...(attrs ?? "").matchAll(/\b(cx|cy|r|d)="([^"]+)"/g)].map((m) => `${m[1]}=${m[2]}`).join(" ")}`)
        .sort();
    const header = shapes(renderToStaticMarkup(<SwitchboardMark />));
    expect(header).toHaveLength(5);
    expect(shapes(readFileSync(join(REPO, "web", "favicon.svg"), "utf8"))).toEqual(header);
  });

  test("the empty state points forward with a way to start a session", () => {
    const html = renderToStaticMarkup(<Dashboard {...props()} />);
    expect(html).toMatch(/<button[^>]*>.*Start a session<\/button>/s);
    expect(html).not.toContain("border-dashed");
  });
});

describe("SessionModal (a card's click)", () => {
  type Tab = "activity" | "terminal" | "usage" | "artifacts" | "details";
  const render = (s: SessionState, tab: Tab = "activity", extra: Partial<Parameters<typeof SessionModal>[0]> = {}) =>
    renderToStaticMarkup(<SessionModal session={s} events={[]} now={NOW} tab={tab} resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} {...extra} />);
  const tmuxApproval = { ...approval, tmuxSocket: "/tmp/tmux-1/default" };

  test("a large, centred modal dialog named by the session's name and described by its project, growing in over a fading backdrop", () => {
    const html = render(session({ currentPrompt: "Fix the login bug" }));
    expect(html).toMatch(/class="sb-backdrop [^"]*" data-panel-backdrop/);
    expect(html).toMatch(/role="dialog" aria-modal="true" aria-labelledby="panel-title" aria-describedby="panel-subtitle" class="sb-modal [^"]*" data-panel="true" data-modal-size="lg"/);
    expect(html).toMatch(/<h2 id="panel-title"[^>]*>Fix the login bug<\/h2>/);
    expect(html).toContain('data-panel-subtitle="true">repo-a</p>');
  });

  const headingClass = (html: string) => html.match(/<h[12] id="panel-title"[^>]*class="([^"]*)"/)?.[1] ?? "";

  test("the session's name (its /rename title first) is the big heading, with the project as small context above it", () => {
    const html = render(session({ customTitle: "Login fix", currentPrompt: "Fix the login bug" }));
    expect(html).toMatch(/<h2 id="panel-title"[^>]*>Login fix<\/h2>/);
    expect(headingClass(html)).toContain("text-xl");
    expect(html).toMatch(/<p id="panel-subtitle" class="[^"]*text-sm[^"]*"[^>]*>repo-a<\/p>/);
    expect(html.indexOf('id="panel-subtitle"')).toBeLessThan(html.indexOf('id="panel-title"'));
  });

  test("a long name wraps onto more lines instead of being cut off", () => {
    const long = "Make the session name in the modal and the page big enough to read at a glance";
    const html = render(session({ customTitle: long }));
    expect(html).toContain(`>${long}</h2>`);
    expect(headingClass(html)).not.toContain("truncate");
    expect(headingClass(html)).toContain("break-words");
  });

  test("a session with no name of its own is headed by its project, shown once", () => {
    const html = render(session());
    expect(html).toMatch(/<h2 id="panel-title"[^>]*>repo-a<\/h2>/);
    expect(html).not.toContain("data-panel-subtitle");
  });

  test("the header stays above the tabs, outside the scrolling panels, with Open page (a real link to the page) and Close", () => {
    const html = render(session({ sessionId: "s 1" }), "usage");
    const header = html.indexOf("data-session-header");
    expect(header).toBeLessThan(html.indexOf('role="tablist"'));
    expect(html).toMatch(/<a href="#\/sessions\/s%201\/usage"[^>]*data-open-page="true">.*Open page<\/a>/s);
    expect(html).toContain('aria-label="Close session details"');
    expect(html.indexOf("data-close")).toBeLessThan(html.indexOf('role="tablist"'));
    expect(html).toMatch(/role="tabpanel"[^>]*class="[^"]*overflow-y-auto overscroll-contain/);
  });

  test("the modal header is where the mode is changed: a picker for a live tmux session, a plain badge otherwise", () => {
    const live = render(session({ status: "working", tmuxSocket: "/tmp/s", tmuxPane: "%3", permissionMode: "plan" }));
    expect(live).toMatch(/<select[^>]*aria-label="Permission mode of [^"]+"[^>]*data-mode-select/);
    expect(live).toMatch(/<option value="plan" selected="">Plan<\/option>/);
    for (const m of ["default", "acceptEdits", "auto", "bypassPermissions"]) expect(live).toContain(`<option value="${m}">`);
    const ended = render(session({ status: "ended", endedAt: new Date(NOW).toISOString(), tmuxPane: "%3", permissionMode: "plan" }));
    expect(ended).not.toContain("data-mode-select");
    expect(ended).toContain(">plan mode</span>");
    const noTmux = render(session({ status: "working", permissionMode: "plan" }));
    expect(noTmux).not.toContain("data-mode-select");
    expect(noTmux).toContain(">plan mode</span>");
  });

  test("live sessions expose model and effort controls with the latest values", () => {
    const live = render(session({ status: "working", tmuxPane: "%3", model: "old", usage: { costUsd: 0, sampleTs: at(1), model: "Claude Sonnet 4", effort: "high" } }));
    expect(live).toContain('data-model-select="true"');
    expect(live).toContain('data-effort-select="true"');
    expect(live).toContain('title="Model (/model in the terminal)"');
    expect(live).toContain('title="Effort (/effort in the terminal)"');
    expect(live).toContain('<option value="sonnet" selected="">Claude Sonnet 4</option>');
    expect(live).toContain('<option value="high" selected="">high effort</option>');
    const ended = render(session({ status: "ended", model: "Claude Opus", usage: { costUsd: 0, sampleTs: at(1), effort: "max" } }), "details");
    expect(ended).not.toContain("data-model-select");
    expect(ended).toContain("lucide-cpu");
    expect(ended).toContain("Claude Opus · max effort");
    expect(ended).toContain(">Effort</dt>");
    expect(ended).not.toContain(">Terminal</dt>");
    const unknown = render(session({ status: "working", tmuxPane: "%3", model: "custom-model", usage: { costUsd: 0, sampleTs: at(1), effort: "mystery" } }));
    expect(unknown).toContain('<option value="" disabled="" selected="">custom-model</option>');
    expect(unknown).toContain('<option value="" disabled="" selected="">Effort</option>');
    const approval = render(session({ status: "needs_approval", tmuxPane: "%3" }));
    expect(approval.slice(0, approval.indexOf('role="tablist"')).match(/Answer the prompt first\./g)).toHaveLength(2);
  });

  test("the modal header has a labeled Close session (to Done) before Open page, for live sessions only", () => {
    const html = render(session({ status: "working" }));
    expect(html).toMatch(/data-close-session[^>]*>.*Close session<\/button>.*data-open-page/s);
    expect(render(session({ status: "ended", endedAt: new Date(NOW).toISOString() }))).not.toContain("data-close-session");
  });

  test("five sections as tabs, in order; the open one is selected and in the Tab order; the others are hidden panels", () => {
    const html = render(session(), "usage");
    expect([...html.matchAll(/role="tab"[^>]*data-tab="([a-z]+)"/g)].map((m) => m[1])).toEqual(["activity", "terminal", "usage", "artifacts", "details"]);
    expect(html).toMatch(/role="tab" id="([^"]+)-tab-usage" aria-selected="true" aria-controls="\1-panel-usage"[^>]*tabindex="0"/);
    expect(html).toMatch(/role="tab" id="[^"]+-tab-activity" aria-selected="false"[^>]*tabindex="-1"/);
    expect(html).toMatch(/role="tabpanel" id="[^"]+-panel-usage" aria-labelledby="[^"]+-tab-usage" tabindex="0" class/);
    expect(html).toMatch(/role="tabpanel" id="[^"]+-panel-activity"[^>]*hidden=""/);
    expect(html).toContain('aria-label="repo-a sections"');
  });

  test("a waiting request stays in view on every tab, above the tabs", () => {
    for (const tab of ["activity", "terminal", "usage", "artifacts", "details"] as const) {
      const html = render(tmuxApproval, tab);
      expect(html).toContain('id="pending-title"');
      expect(html.indexOf('id="pending-title"')).toBeLessThan(html.indexOf('role="tablist"'));
    }
    expect(render(session())).toMatch(/data-approval-strip="true"><\/div>/);
  });

  test("one primary action: Open terminal (Close terminal while it's shown) in tmux, Resume when ended, nothing outside tmux", () => {
    const live = { ...session({ status: "working" }), tmuxPane: "%3", tmuxSocket: "/tmp/tmux-1/default" };
    expect(render(live)).toContain("data-open-terminal");
    expect(render(live, "terminal")).toContain("data-close-terminal");
    expect(render(live, "terminal")).not.toContain("data-open-terminal");
    expect(render(session({ status: "ended", endedAt: at(30) }))).toContain("data-resume");
    const plain = render(session({ status: "idle" }));
    for (const action of ["data-open-terminal", "data-close-terminal", "data-resume"]) expect(plain).not.toContain(action);
  });

  test("Activity shows progress, turns, then the footer; 'now' doesn't repeat the reply", () => {
    const html = render({
      ...approval,
      status: "waiting_for_input",
      lastMessage: "Here is the plan",
      subagents: [{ id: "a", status: "running", startedAt: at(1) }],
      tasks: [
        { id: "t1", subject: "Write tests", done: true },
        { id: "t2", subject: "Ship", done: false },
      ],
    });
    const order = ['id="tasks-title"', 'id="subagents-title"', 'id="turns-title"', 'id="now-title"'].map((m) => html.indexOf(m));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html.indexOf("data-activity-footer")).toBeGreaterThan(html.indexOf('id="turns-title"'));
    expect(html).toContain("Waiting for your next message");
    expect(html).toContain("1 of 2 done");
  });

  test("turns are slabs, oldest first: prompt, status and tool counts up front, every step's input and output inside", () => {
    const pl = (o: Record<string, unknown>) => ({ prompt_id: "p1", ...o });
    const events = [
      { id: 1, sessionId: "x", ts: at(1), event: "UserPromptSubmit", payload: pl({ prompt: "Fix the build" }) },
      { id: 2, sessionId: "x", ts: at(2), event: "PreToolUse", payload: pl({ tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "bun test" } }) },
      { id: 3, sessionId: "x", ts: at(3), event: "PostToolUseFailure", payload: pl({ tool_name: "Bash", tool_use_id: "t1", error: "exit 1" }) },
      { id: 4, sessionId: "x", ts: at(4), event: "PreToolUse", payload: pl({ tool_name: "mcp__github__get_pr", tool_use_id: "t2", tool_input: { number: "7" } }) },
      { id: 5, sessionId: "x", ts: at(5), event: "PostToolUse", payload: pl({ tool_name: "mcp__github__get_pr", tool_use_id: "t2", tool_output: "PR seven" }) },
      { id: 6, sessionId: "x", ts: at(6), event: "Stop", payload: pl({}) },
      { id: 7, sessionId: "x", ts: at(7), event: "UserPromptSubmit", payload: { prompt_id: "p2", prompt: "Follow up" } },
    ];
    const html = render(session(), "activity", { events, canLoadMoreEvents: true, onMoreEvents: noop });
    expect(html).toContain('data-turn="p1" data-turn-status="done"');
    expect(html.indexOf("data-more-events")).toBeLessThan(html.indexOf('data-turn="p1"'));
    expect(html.indexOf('data-turn="p1"')).toBeLessThan(html.indexOf('data-turn="p2"'));
    expect(html).toMatch(/data-turn="p1"[^>]*><details class="group">/);
    expect(html).toMatch(/data-turn="p2"[^>]*><details class="group" open="">/);
    expect(html).toContain("Fix the build");
    expect(html).toContain('data-kind-count="shell"');
    expect(html).toContain('data-kind-count="mcp"');
    expect(html).toContain("1 failed");
    expect(html).toContain("github · get_pr");
    expect(html).toContain(">bun test</pre>");
    expect(html).toContain(">exit 1</pre>");
    expect(html).toContain(">PR seven</pre>");
    expect(html).toContain('data-kind-filter="all"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("data-more-events");
    expect(render(session(), "activity", { events })).not.toContain("data-more-events");
    expect(render(session(), "activity", { events: [] })).toContain("No turns loaded yet.");
  });

  test("a running turn shows Claude's latest sentence as its reply so far", () => {
    const events = [{ id: 1, sessionId: "x", ts: at(1), event: "UserPromptSubmit", payload: { prompt_id: "p", prompt: "go" } }];
    const html = render({ ...session(), status: "working", narration: "Reading the tests now." }, "activity", { events });
    expect(html).toContain('data-turn-status="running"');
    expect(html).toContain("Claude, so far");
    expect(html).toContain("Reading the tests now.");
  });

  test("a running turn does not show the previous reply when narration is empty", () => {
    const events = [{ id: 1, sessionId: "x", ts: at(1), event: "UserPromptSubmit", payload: { prompt_id: "p", prompt: "go" } }];
    const html = render({ ...session(), status: "working", lastMessage: "Old reply.", narration: undefined }, "activity", { events });
    expect(html).toContain('data-turn-status="running"');
    expect(html).not.toContain("Old reply.");
    expect(html).not.toContain("Claude, so far");
  });

  test("Details shows the folder from ~ so it fits, and Copy gives the full path", () => {
    const html = render(session({ cwd: "/Users/me/src/repo-a" }), "details");
    expect(html).toContain(">~/src/repo-a</span>");
    expect(html).toContain('aria-label="Copy the folder path"');
  });

  test("Details: how it ended and started, the session it continues (a link to its page), and copy buttons for long values", () => {
    const html = render(session({ status: "ended", endReason: "stale", endedAt: at(29), source: "resume", previousSessionId: "prev-1234567", transcriptPath: "/Users/me/.claude/t.jsonl" }), "details");
    expect(html).toContain(">Ended</dt>");
    expect(html).toContain("Stopped reporting, 30s ago");
    expect(html).toContain("59s ago, resumed");
    expect(html).toMatch(/<a href="#\/sessions\/prev-1234567"[^>]*data-previous-session="true">prev-123<\/a>/);
    expect(html).toContain("~/.claude/t.jsonl");
    for (const what of ["folder path", "transcript path", "session ID"]) expect(html).toContain(`aria-label="Copy the ${what}"`);
    expect(html).toContain('role="status"');
    expect(render(session(), "details")).not.toContain(">Ended</dt>");
  });
});

describe("SessionPage (#/sessions/<id>)", () => {
  const view = { events: [], now: NOW, tab: "activity" as const, onTab: noop, resume: { busy: false }, onResume: noop };
  const header = { sessions: [], now: NOW, connection: "live" as const, alertsEnabled: false, alertPermission: "default" as const, onToggleAlerts: noop, onNewSession: noop };
  const page = (over: { session?: SessionState; missing?: boolean } = {}) =>
    renderToStaticMarkup(<SessionPage {...header} sessionId="aaaaaaaa-1" session={over.session} missing={over.missing ?? false} view={view} announcement="" />);

  test("the session is the page's h1 (focusable for arrival); the header's name links back to the board", () => {
    const html = page({ session: approval });
    expect(html).toMatch(/<h1 id="session-page-title" tabindex="-1"[^>]*data-page-heading="true">repo-a<\/h1>/);
    expect(html).toMatch(/<a href="#\/"[^>]*data-brand="true">SwitchBoard<\/a>/);
    expect(html).not.toContain(">SwitchBoard</h1>");
    expect(html).toContain('data-session-page="aaaaaaaa-1"');
    expect(html).not.toContain("data-open-page");
  });

  test("the header's mark also links back to the board, adding no tab stop and nothing for screen readers", () => {
    const html = page({ session: approval });
    expect(html).toMatch(/<a href="#\/" tabindex="-1" aria-hidden="true" class="[^"]*" data-brand-logo="true"><span aria-hidden="true" [^>]*data-logo="true">/);
    // In the header, the name stays the one keyboard and screen-reader link to the board.
    const header = html.match(/<header.*?<\/header>/s)?.[0] ?? "";
    expect(header.match(/<a href="#\/"(?![^>]*tabindex="-1")[^>]*>/g)).toEqual([expect.stringContaining("data-brand=")]);
  });

  test("a named session's page is headed by its name, a size up from the modal; the project shows once, in the breadcrumb", () => {
    const html = page({ session: { ...approval, customTitle: "Migrate the users table" } });
    expect(html).toMatch(/<h1 id="session-page-title" tabindex="-1" class="([^"]*)"[^>]*data-page-heading="true">Migrate the users table<\/h1>/);
    expect(html.match(/<h1 id="session-page-title"[^>]*class="([^"]*)"/)?.[1]).toContain("text-2xl");
    expect(html).toMatch(/<nav aria-label="Breadcrumb".*repo-a.*<\/nav>/s);
    expect(html).not.toContain("data-panel-subtitle");
  });

  test("the page header has Close session for a live session, and none once it has ended", () => {
    expect(page({ session: approval })).toMatch(/data-close-session[^>]*>.*Close session<\/button>/s);
    expect(page({ session: { ...approval, status: "ended" } })).not.toContain("data-close-session");
  });

  test("a breadcrumb: Board (a link, and where Ctrl+] in the terminal lands) › project › what it was asked", () => {
    const html = page({ session: { ...approval, currentPrompt: "Run the migration" } });
    expect(html).toMatch(/<nav aria-label="Breadcrumb"/);
    expect(html).toMatch(/<a href="#\/"[^>]*data-close="true">Board<\/a>/);
    expect(html).toMatch(/aria-current="page"[^>]*>.*Run the migration/s);
  });

  test("below 1280px the page uses the modal's five tabs; from 1280px, Activity, Terminal, Artifacts and Details beside the right pane, as in the modal", () => {
    expect([...page({ session: approval }).matchAll(/role="tab"[^>]*data-tab="([a-z]+)"/g)].map((m) => m[1])).toEqual(["activity", "terminal", "usage", "artifacts", "details"]);
    const wide = renderToStaticMarkup(<SessionView layout="page" wide session={approval} {...view} tab="usage" />);
    expect([...wide.matchAll(/role="tab"[^>]*data-tab="([a-z]+)"/g)].map((m) => m[1])).toEqual(["activity", "terminal", "artifacts", "details"]);
    expect(wide).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*data-tab="activity"/);
    const aside = wide.slice(wide.indexOf('<aside aria-label="Session summary"'));
    expect([...aside.matchAll(/data-pane="([a-z]+)"/g)].map((m) => m[1])).toEqual(["artifacts", "usage"]);
    for (const section of ["data-session-artifacts", "data-usage-section"]) expect(aside).toContain(section);
    // Usage lives only in the pane; Artifacts is a summary there and the full list in its (closed) tab.
    expect(wide.match(/data-usage-section/g)).toHaveLength(1);
    expect(wide.match(/data-session-artifacts/g)).toHaveLength(2);
    // Details is a tab: in the main panel, once, and never in the pane.
    expect(aside).not.toContain("data-details-section");
    expect(wide.match(/data-details-section/g)).toHaveLength(1);
  });

  test("while loading it says so; a session this machine has no record of explains and links back", () => {
    expect(page()).toContain("Loading the session…");
    const missing = page({ missing: true });
    expect(missing).toContain("No record of this session");
    expect(missing).toContain("aaaaaaaa");
    expect(missing).toContain("Back to board");
  });
});

describe("ThemeToggle", () => {
  const render = (theme: "dark" | "light") => renderToStaticMarkup(<ThemeToggle theme={theme} onToggle={noop} />);
  const iconClass = (html: string, name: "moon" | "sun") => html.match(new RegExp(`<svg[^>]*class="([^"]*lucide-${name}[^"]*)"`))?.[1].split(" ") ?? [];

  test("a toggle button whose name stays 'Dark mode' while aria-pressed carries the state", () => {
    expect(render("dark")).toMatch(/<button[^>]*aria-label="Dark mode"[^>]*aria-pressed="true"/);
    expect(render("light")).toMatch(/<button[^>]*aria-label="Dark mode"[^>]*aria-pressed="false"/);
  });

  test("its tooltip says what a click does", () => {
    expect(render("dark")).toContain('title="Switch to light mode"');
    expect(render("light")).toContain('title="Switch to dark mode"');
  });

  test("the moon shows while dark is on, the sun while light is on; the other is faded out", () => {
    for (const [theme, on, off] of [["dark", "moon", "sun"], ["light", "sun", "moon"]] as const) {
      const html = render(theme);
      expect(iconClass(html, on)).toContain("opacity-100");
      expect(iconClass(html, off)).toEqual(expect.arrayContaining(["opacity-0", "scale-[0.25]", "blur-[4px]"]));
    }
  });

  test("the icons cross-fade over 300ms, only fade under reduced motion, and are exempt from the switch freeze", () => {
    const html = render("dark");
    for (const name of ["moon", "sun"] as const) {
      expect(iconClass(html, name)).toEqual(expect.arrayContaining(["transition-[opacity,filter,scale]", "duration-300", "motion-reduce:scale-100", "motion-reduce:blur-[0px]"]));
    }
    expect(html.match(/data-theme-icon="true"/g)).toHaveLength(2);
    expect(html.match(/aria-hidden="true"/g)).toHaveLength(2);
  });

  test("outlined and 32px like the header's other controls, never filled (New session is the one filled action)", () => {
    const cls = (render("dark").match(/<button[^>]*class="([^"]+)"/)?.[1] ?? "").split(" ");
    expect(cls).toContain("size-8");
    expect(cls).toContain("border");
    expect(cls).not.toContain("bg-foreground");
  });

  test("the header shows it, signed in or out, before New session; without a handler it isn't shown", () => {
    for (const connection of ["live", "signed-out"] as const) {
      const html = renderToStaticMarkup(<Dashboard {...props({ connection, theme: "light", onToggleTheme: noop })} />);
      expect(html).toContain('aria-pressed="false" title="Switch to dark mode"');
      if (connection === "live") expect(html.indexOf("data-theme-toggle")).toBeLessThan(html.indexOf("data-new-session"));
    }
    expect(renderToStaticMarkup(<Dashboard {...props()} />)).not.toContain("data-theme-toggle");
  });
});

describe("NewSessionDialog", () => {
  test("grows in over a fading backdrop", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />);
    expect(html).toMatch(/class="sb-backdrop [^"]*" data-panel-backdrop/);
    expect(html).toMatch(/role="dialog"[^>]*class="sb-modal /);
  });
});

describe("Button", () => {
  test("presses to 0.96 only when enabled, and transitions named properties, never all", () => {
    const cls = buttonVariants();
    expect(cls).toContain("enabled:active:scale-[0.96]");
    expect(cls).toContain("transition-[color,background-color,border-color,scale]");
    expect(cls).toContain("duration-150");
    expect(cls).not.toContain("transition-all");
    expect(cls).not.toMatch(/(^| )active:scale/);
  });
});

describe("SessionModal", () => {
  test("is a labelled modal dialog with details, pending permission, tasks and the event log", () => {
    const html = renderToStaticMarkup(
      <SessionModal
        session={{ ...approval, tasks: [{ id: "t1", subject: "Write tests", done: true }] }}
        events={[{ id: 1, sessionId: approval.sessionId, ts: at(1), event: "PermissionRequest", payload: { prompt_id: "p", tool_name: "Bash" } }]}
        now={NOW}
        tab="activity"
        resume={{ busy: false }}
        onClose={noop}
        onTab={noop}
        onResume={noop}
      />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="panel-title"');
    expect(html).toContain('aria-label="Close session details"');
    expect(html).toContain("Waiting for your approval");
    expect(html).toContain("Done:");
    expect(html).toContain("Asked permission for Bash");
    expect(html).not.toContain("tmux pane %3");
  });
});

describe("AlertsToggle", () => {
  test("toggle state is exposed with aria-pressed; blocked and unsupported are explained", () => {
    expect(renderToStaticMarkup(<AlertsToggle enabled permission="granted" onToggle={noop} />)).toContain('aria-pressed="true"');
    expect(renderToStaticMarkup(<AlertsToggle enabled={false} permission="denied" onToggle={noop} />)).toContain("blocked");
    expect(renderToStaticMarkup(<AlertsToggle enabled={false} permission="unsupported" onToggle={noop} />)).toContain("unavailable");
  });
});
