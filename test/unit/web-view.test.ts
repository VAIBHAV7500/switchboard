import { describe, expect, test } from "bun:test";
import { readableText } from "../../src/core/presentation";
import type { SessionStatus } from "../../src/core/types";
import { DEFAULT_NOTIFY_ON as SERVER_DEFAULT } from "../../src/core/config";
import {
  accessibleName, cardActivity, cardLine, DEFAULT_NOTIFY_ON, endedText, groupSessions, hasInvisible, homeRelative, isFreshTransition, notificationText, pageTitle, permissionModeBadge,
  plainText, relative, revealInvisible, STATUS_META, taskProgress, titleFor, waitingFor,
} from "../../web/lib/view";
import { at, session } from "../helpers";

const NOW = Date.parse(at(59));
const ALL: SessionStatus[] = ["needs_approval", "error", "waiting_for_input", "working", "background", "compacting", "idle", "ended"];

describe("groupSessions", () => {
  test("buckets every status and hides sessions that ended more than 24 h ago", () => {
    const sessions = ALL.map((status, i) => session({ sessionId: status, status, statusTs: at(i), endedAt: status === "ended" ? at(i) : undefined }));
    sessions.push(session({ sessionId: "old", status: "ended", endedAt: "2026-11-25T10:00:00.000Z" }));
    const g = groupSessions(sessions, NOW);
    expect(g.needsYou.map((s) => s.sessionId)).toEqual(["needs_approval", "error", "waiting_for_input"]);
    expect(g.working.map((s) => s.sessionId).sort()).toEqual(["background", "compacting", "working"]);
    expect(g.idle.map((s) => s.sessionId)).toEqual(["idle"]);
    expect(g.ended.map((s) => s.sessionId)).toEqual(["ended"]);
  });

  test("needs-you puts approvals first, oldest first, then errors, then your-turn", () => {
    const g = groupSessions(
      [
        session({ sessionId: "turn", status: "waiting_for_input", statusTs: at(1) }),
        session({ sessionId: "appr-new", status: "needs_approval", statusTs: at(30) }),
        session({ sessionId: "err", status: "error", statusTs: at(2) }),
        session({ sessionId: "appr-old", status: "needs_approval", statusTs: at(10) }),
      ],
      NOW,
    );
    expect(g.needsYou.map((s) => s.sessionId)).toEqual(["appr-old", "appr-new", "err", "turn"]);
  });
});

describe("labels and lines", () => {
  test("every status has a text label (never colour only)", () => {
    for (const status of ALL) expect(STATUS_META[status].label.length).toBeGreaterThan(0);
  });

  test("cardLine shows the most useful thing per status, clamped to one line", () => {
    expect(cardLine(session({ status: "needs_approval", pendingPermission: { toolName: "Bash", summary: "Bash: rm x", since: at(1) } }))).toBe("Bash: rm x");
    expect(cardLine(session({ status: "waiting_for_input", lastMessage: "all\ngood" }))).toBe("Done: all good");
    expect(cardLine(session({ status: "background", lastMessage: "**Still** running" }))).toBe("Still running");
    expect(cardLine(session({ status: "background" }))).toBe("Claude continues when its background work finishes");
    expect(cardLine(session({ status: "working", currentActivity: "Edit: a.ts" }))).toBe("Edit: a.ts");
    expect(cardLine(session({ status: "working", narration: "Fixing the login test", currentActivity: "Edit: a.ts" }))).toBe("Fixing the login test");
    expect(cardLine(session({ status: "ended", endReason: "process_exited" }))).toBe("Process exited");
    expect(cardLine(session({ status: "working", currentPrompt: "x".repeat(500) })).length).toBeLessThanOrEqual(160);
  });

  test("background status is active without needing attention, and job counts are accessible", () => {
    expect(STATUS_META.background).toEqual({ label: "Running in background", tone: "active-soft", icon: "hourglass", needsYou: false });
    const job = { id: "one", tool: "Bash", label: "Build", startedAt: at(1) };
    expect(accessibleName(session({ status: "background", backgroundTasks: [job] }))).toContain(", 1 background job running");
    expect(accessibleName(session({ status: "background", backgroundTasks: [job, { ...job, id: "two" }] }))).toContain(", 2 background jobs running");
    expect(accessibleName(session({ status: "background" }))).not.toContain("background job running");
    expect(isFreshTransition("working", session({ status: "background", statusTs: at(59) }), DEFAULT_NOTIFY_ON, NOW)).toBe(false);
    expect(isFreshTransition("background", session({ status: "waiting_for_input", statusTs: at(59) }), DEFAULT_NOTIFY_ON, NOW)).toBe(true);
  });

  test("accessible names combine project, status label and line", () => {
    expect(accessibleName(session({ project: "repo-a", status: "idle", title: "ready" }))).toBe("repo-a, Idle, ready");
  });

  test("waitingFor only for needs-you statuses; relative and title formatting", () => {
    expect(waitingFor(session({ status: "needs_approval", statusTs: at(59 - 120) }), NOW)).toBe("waiting 2m");
    expect(waitingFor(session({ status: "working" }), NOW)).toBeUndefined();
    expect(relative(12_000)).toBe("12s");
    expect(relative(-5)).toBe("0s");
    expect(titleFor(0)).toBe("SwitchBoard");
    expect(titleFor(3)).toBe("(3) SwitchBoard");
  });

  test("permission mode badge: hidden for default, risky for bypass", () => {
    expect(permissionModeBadge(undefined)).toBeUndefined();
    expect(permissionModeBadge("default")).toBeUndefined();
    expect(permissionModeBadge("plan")).toEqual({ label: "plan mode", risky: false });
    expect(permissionModeBadge("bypassPermissions")).toEqual({ label: "bypassing permissions", risky: true });
  });

  test("task progress and event summaries", () => {
    expect(taskProgress(session())).toBeUndefined();
    expect(taskProgress(session({ tasks: [{ id: "1", subject: "a", done: true }, { id: "2", subject: "b", done: false }] }))).toBe("1/2 tasks");
  });
});

describe("readableText", () => {
  test("keeps ordered markers and strips task checkboxes", () => {
    expect(readableText("1. Add a guard\n2) [x] Run tests\n- [ ] Review\n+ Done")).toBe("1. Add a guard\n2) Run tests\n• Review\n• Done");
  });
  test("keeps readable lines and verbatim code while removing markdown", () => {
    expect(readableText("## Done\n\n- **Fix** `a_b`\n- [Docs](https://example.com)\n\n| A | B |\n|---|---|\n> quoted\n\n```ts\n  const x = **2**;\n  next();\n```"))
      .toBe("Done\n\n• Fix a_b\n• Docs\n\nA · B\n\nquoted\n\n  const x = **2**;\n  next();");
    expect(readableText(undefined)).toBe("");
  });
});

describe("plainText: Claude's markdown as plain words", () => {
  test("bold, inline code, links and images keep their words and lose their syntax", () => {
    expect(plainText("**Keep Idle in 4th place.** Cards move on their own")).toBe("Keep Idle in 4th place. Cards move on their own");
    expect(plainText("Added a Sounds card under **Settings → Notifications**: a switch")).toBe("Added a Sounds card under Settings → Notifications: a switch");
    expect(plainText("Run `bun test` and read [the docs](https://example.com/a_b) ![chart](c.png)")).toBe("Run bun test and read the docs chart");
  });

  test("code keeps every character, even ones that look like markdown", () => {
    expect(plainText("Globs like `src/**/*.ts` and `**kwargs` stay")).toBe("Globs like src/**/*.ts and **kwargs stay");
    expect(plainText("Run:\n```bash\nbun test --watch\n```")).toBe("Run: bun test --watch");
  });

  test("a heading or list item without its own punctuation still ends like a sentence", () => {
    expect(plainText("## Verdict: worth building\n\nIt helps you see the whole project.")).toBe("Verdict: worth building. It helps you see the whole project.");
    expect(plainText("## Done?\nYes")).toBe("Done? Yes");
    expect(plainText("Changes:\n- Added X\n- Fixed `y`\n\nAll tests pass.")).toBe("Changes: Added X · Fixed y. All tests pass.");
    expect(plainText("1. one\n2) two\n- [x] three")).toBe("one · two · three");
  });

  test("tables keep their cells; rules, quotes and blank lines leave no trace", () => {
    expect(plainText("| File | Change |\n|---|:---:|\n| a.ts | added |")).toBe("File · Change · a.ts · added");
    expect(plainText("> quoted\n\n---\n\n* * *\n\nafter")).toBe("quoted after");
  });

  test("markers a cut left unpaired are dropped", () => {
    expect(plainText("Added a card under **Settings → Notif…")).toBe("Added a card under Settings → Notif…");
    expect(plainText("It lives in `src/server")).toBe("It lives in src/server");
  });

  test("asterisks, underscores and dashes that aren't markdown survive", () => {
    const prose = "2**8 is 256, a * b, snake_case, __init__, src/**/x - and an inline dash";
    expect(plainText(prose)).toBe(prose);
  });

  test("empty input is an empty string, and plain prose only loses its line breaks", () => {
    expect(plainText(undefined)).toBe("");
    expect(plainText("")).toBe("");
    expect(plainText("  \n\n ")).toBe("");
    expect(plainText("all\ngood")).toBe("all good");
  });

  test("stripping twice changes nothing", () => {
    const once = plainText("## Plan\n\n- **Read** `a.ts`\n- Fix [it](x)\n\n| a | b |\n|---|---|");
    expect(once).toBe("Plan. Read a.ts · Fix it · a · b");
    expect(plainText(once)).toBe(once);
  });
});

describe("Claude's markdown on cards, their names and notifications", () => {
  const done = session({ status: "waiting_for_input", lastMessage: "## Shipped\n\n**Sounds** now play under `Settings`." });

  test("the card line, its accessible name and the notification show plain words", () => {
    expect(cardLine(done)).toBe("Done: Shipped. Sounds now play under Settings.");
    expect(accessibleName(done)).toContain("Done: Shipped. Sounds now play under Settings.");
    expect(notificationText(done).body).toBe("Done: Shipped. Sounds now play under Settings.");
    expect(cardLine(session({ status: "error", lastMessage: "**Tests failed** in `a.ts`" }))).toBe("Tests failed in a.ts");
  });

  test("markers don't use up the line: it is clipped after stripping", () => {
    const words = "a".repeat(152);
    expect(cardLine(session({ status: "waiting_for_input", lastMessage: `**${words}**` }))).toBe(`Done: ${words}`);
  });

  test("a message that is only syntax falls back to the status wording", () => {
    expect(cardLine(session({ status: "waiting_for_input", lastMessage: "---" }))).toBe("Waiting for your next message");
    expect(cardLine(session({ status: "error", lastMessage: "---" }))).toBe("The last turn failed");
  });

  test("approval summaries, tool calls and prompts are shown exactly as given", () => {
    expect(cardLine(session({ status: "needs_approval", pendingPermission: { toolName: "Bash", summary: "Bash: echo **hi** `x`", since: at(1) } }))).toBe("Bash: echo **hi** `x`");
    expect(cardLine(session({ status: "working", currentActivity: "Grep: **/*.ts" }))).toBe("Grep: **/*.ts");
    expect(cardLine(session({ status: "working", currentPrompt: "fix **this**" }))).toBe("fix **this**");
  });
});

describe("how a session ended, in words", () => {
  test("each reason Claude, the liveness check or a superseding session can record has its own wording", () => {
    expect(endedText("prompt_input_exit")).toBe("Exited");
    expect(endedText("clear")).toBe("Cleared with /clear");
    expect(endedText("closed")).toBe("Closed from the dashboard");
    expect(endedText("superseded:clear")).toBe("Cleared with /clear");
    expect(endedText("superseded:resume")).toBe("Resumed in a new session");
    expect(endedText("logout")).toBe("Logged out");
    expect(endedText("process_exited")).toBe("Process exited");
    expect(endedText("pid_reused")).toBe("Process exited");
    expect(endedText("stale")).toBe("Stopped reporting");
  });

  test("any other superseding start still says the session carried on", () => {
    expect(endedText("superseded:startup")).toBe("Continued in a new session");
    expect(endedText("superseded:compact")).toBe("Continued in a new session");
  });

  test("missing, empty, 'other' and unknown codes read 'Ended', never a raw code", () => {
    for (const reason of [undefined, "", "other", "unknown", "some_future_reason"]) expect(endedText(reason)).toBe("Ended");
  });

  test("an ended card's line and accessible name use the wording", () => {
    const ended = session({ status: "ended", endReason: "prompt_input_exit" });
    expect(cardLine(ended)).toBe("Exited");
    expect(accessibleName(ended)).toBe("repo-a, Ended, Exited");
  });

  test("a card's name never reads its status twice when the line only repeats it", () => {
    expect(accessibleName(session({ status: "ended", endReason: "other" }))).toBe("repo-a, Ended");
    expect(accessibleName(session({ status: "ended" }))).toBe("repo-a, Ended");
    expect(accessibleName(session({ status: "working" }))).toBe("repo-a, Working");
    expect(accessibleName(session({ status: "working", currentActivity: "Edit: a.ts" }))).toBe("repo-a, Working, Edit: a.ts");
  });
});

describe("session page and timeline wording", () => {
  test("a session page's tab title keeps the needs-you count first, then the project", () => {
    expect(pageTitle(2, "repo-a")).toBe("(2) repo-a — SwitchBoard");
    expect(pageTitle(0, "repo-a")).toBe("repo-a — SwitchBoard");
    expect(pageTitle(0, "")).toBe("Session — SwitchBoard");
  });


});

describe("homeRelative", () => {
  test("shows the macOS or Linux home folder as ~, including user names with @ and dots", () => {
    expect(homeRelative("/Users/me/Documents/repo")).toBe("~/Documents/repo");
    expect(homeRelative("/home/me/src/repo")).toBe("~/src/repo");
    expect(homeRelative("/Users/first.last@example.com/Documents/coding/auth")).toBe("~/Documents/coding/auth");
    expect(homeRelative("/Users/me")).toBe("~");
  });

  test("leaves every other path alone", () => {
    for (const path of ["/w/repo-k", "/Users", "/Users/", "/Usersx/me/a", "/opt/home/me/a", "relative/Users/me", ""]) expect(homeRelative(path)).toBe(path);
  });
});

describe("shared notification rule", () => {
  test("browser and server default to the same statuses", () => {
    expect(DEFAULT_NOTIFY_ON).toEqual(SERVER_DEFAULT);
  });

  test("only fresh transitions into watched statuses", () => {
    const s = session({ status: "needs_approval", statusTs: at(50) });
    expect(isFreshTransition("working", s, DEFAULT_NOTIFY_ON, NOW)).toBe(true);
    expect(isFreshTransition(undefined, s, DEFAULT_NOTIFY_ON, NOW)).toBe(true);
    expect(isFreshTransition("needs_approval", s, DEFAULT_NOTIFY_ON, NOW)).toBe(false);
    expect(isFreshTransition("working", s, DEFAULT_NOTIFY_ON, NOW + 120_000)).toBe(false);
  });
});

describe("cardActivity", () => {
  test("shows the tool call under a working card's narration, and nothing otherwise", () => {
    expect(cardActivity(session({ status: "working", narration: "Fixing it", currentActivity: "Edit: a.ts" }))).toBe("Edit: a.ts");
    expect(cardActivity(session({ status: "working", currentActivity: "Edit: a.ts" }))).toBeUndefined();
    expect(cardActivity(session({ status: "working", narration: "Fixing it" }))).toBeUndefined();
    expect(cardActivity(session({ status: "working", narration: "Fixing it", currentActivity: "Edit: a.ts", narrationToolsAgo: 4 }))).toBe("Edit: a.ts");
    expect(cardActivity(session({ status: "working", narration: "Fixing it", currentActivity: "Edit: a.ts", narrationToolsAgo: 6 }))).toBe("Edit: a.ts · 6 tool calls since");
    expect(cardActivity(session({ status: "waiting_for_input", narration: "Fixing it", currentActivity: "Edit: a.ts" }))).toBeUndefined();
  });
});

test("reveals format characters and Hangul fillers", () => {
  const chars = [0x061c, 0x2060, 0x2064, 0x00ad, 0x180e, 0x115f, 0x1160, 0x3164, 0xffa0, 0xe0000, 0xe007f];
  for (const cp of chars) {
    const char = String.fromCodePoint(cp);
    expect(hasInvisible(char)).toBe(true);
    expect(revealInvisible(char)).toBe(`⟨U+${cp.toString(16).toUpperCase().padStart(4, "0")}⟩`);
  }
});
