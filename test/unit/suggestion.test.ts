import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { join } from "node:path";
import { captureStyledCommand, draftFromScreen, suggestionFromScreen, SUGGESTION_MAX } from "../../src/server/tmux";
import { suggestionRoute } from "../../src/server/routes/session-actions";
import type { Ctx } from "../../src/server/http";
import { suggestionWanted } from "../../web/hooks/useSuggestion";
import { session, tmp } from "../helpers";

const e = "\x1b";
const rule = `${e}[38;5;244m${"─".repeat(20)}${e}[0m`;
const screen = (remainder: string, space = "\u00a0") => `${rule}\n${e}[39m❯${space}${remainder}\n${rule}\nmodel ctx\n${e}]8;id=x;https://example.com${e}\\#51${e}[0m${e}]8;;${e}\\`;

describe("suggestion screen", () => {
  test("extracts dim text with status hyperlinks and either prompt space", () => {
    expect(suggestionFromScreen(screen(`${e}[2mdone, cargo build works now${e}[0m`))).toBe("done, cargo build works now");
    expect(suggestionFromScreen(screen(`${e}[2mhello  world${e}[0m`, " "))).toBe("hello world");
    expect(captureStyledCommand("/s", "%1")).toContain("-e");
  });
  test("fails closed for drafts, dialogs, incomplete boxes and invalid suggestions", () => {
    for (const value of [screen(""), screen("draft"), screen(`draft${e}[2m ghost`), `❯ 1. Yes\n${rule}`, `${rule}\n❯ ${e}[2mghost`, screen(`${e}[2m${"x".repeat(SUGGESTION_MAX + 1)}`), screen(`${e}[2mghost${e}[22mdraft`), ""]) expect(suggestionFromScreen(value)).toBeUndefined();
  });
});

test("named borders and drafts in the input box", () => {
  const named = `${"─".repeat(12)} session name ───`;
  const box = (text: string, bottom = rule) => `${named}\n${e}[39m❯ ${text}\n${bottom}`;
  expect(suggestionFromScreen(box(`${e}[2mghost${e}[0m`))).toBe("ghost");
  expect(suggestionFromScreen(box("draft"))).toBeUndefined();
  expect(draftFromScreen(box("draft"))).toBe(true);
  expect(draftFromScreen(box(""))).toBe(false);
  expect(draftFromScreen(box(`${e}[2mghost`))).toBe(false);
  expect(draftFromScreen(box("draft", "second line"))).toBe(true);
  expect(draftFromScreen(`❯ /rename x\n${box("")}`)).toBe(false);
  expect(draftFromScreen("❯ 1. Yes")).toBe(false);
  expect(draftFromScreen(box(`${e}[?25h`))).toBe(true);
});

test("extended color arguments are not dim style changes", () => {
  expect(draftFromScreen(screen(`${e}[38;2;1;22;3mtyped`))).toBe(true);
  expect(draftFromScreen(screen(`${e}[38;5;2mtyped`))).toBe(true);
  expect(draftFromScreen(screen(`${e}[38;2;1munknown`))).toBe(true);
  expect(suggestionFromScreen(screen(`${e}[2;38;2;1;22;3mghost`))).toBe("ghost");
});

test("suggestions are wanted only for enabled waiting sessions", () => {
  expect(suggestionWanted(true, "waiting_for_input")).toBe(true);
  expect(suggestionWanted(false, "waiting_for_input")).toBe(false);
  expect(suggestionWanted(true, "working")).toBe(false);
});

test("suggestion route checks target and captures only waiting panes", async () => {
  const sock = join(tmp(), "tmux.sock");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    let current = session({ sessionId: "s", status: "waiting_for_input", tmuxPane: "%1", tmuxSocket: sock });
    let calls = 0;
    let code = 0;
    const ctx = { deps: { store: { getSession: (id: string) => id === "s" ? current : undefined }, terminal: { uid: process.getuid!(), run: () => { calls++; return { code, stdout: screen(`${e}[2mhello${e}[0m`), stderr: "" }; } } } } as unknown as Ctx;
    expect(await suggestionRoute(ctx, "s").json()).toEqual({ suggestion: "hello" });
    current = { ...current, status: "working" };
    expect(await suggestionRoute(ctx, "s").json()).toEqual({ suggestion: null });
    expect(calls).toBe(1);
    current = { ...current, tmuxPane: undefined };
    expect(suggestionRoute(ctx, "s").status).toBe(409);
    current = { ...current, status: "ended" };
    expect(suggestionRoute(ctx, "s").status).toBe(409);
    expect(suggestionRoute(ctx, "unknown").status).toBe(404);
    current = { ...current, status: "waiting_for_input", tmuxPane: "%1" };
    code = 1;
    expect(suggestionRoute(ctx, "s").status).toBe(502);
    current = { ...current, tmuxSocket: "bad" };
    expect(suggestionRoute(ctx, "s").status).toBe(409);
  } finally { server.close(); }
});
