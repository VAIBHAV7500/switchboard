import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fetchSkills, RequestFailed, sendInput, SignedOutError, uploadAttachment } from "../../web/lib/api";
import { formatBytes, imageToken, insertTokens, matchSkills, positionalText, removeToken, slashQuery } from "../../web/lib/composer";
import { ActivitySection } from "../../web/components/session/ActivitySection";
import { AttachmentList } from "../../web/components/session/AttachmentList";
import { PromptComposer, sentHint } from "../../web/components/session/PromptComposer";
import { SlashMenu } from "../../web/components/session/SlashMenu";
import { session } from "../helpers";

const NOW = Date.now();
const activity = (over: Parameters<typeof session>[0]) => renderToStaticMarkup(<ActivitySection session={session(over)} events={[]} now={NOW} />);
type Seen = { url: string; init?: RequestInit };
const recording = (answer: () => Response) => {
  const seen: Seen[] = [];
  const fake = (async (url: string, init?: RequestInit) => (seen.push({ url, init }), answer())) as unknown as typeof fetch;
  return { seen, fake };
};

describe("activity page message box", () => {
  test("shows for a live session running in tmux", () => {
    expect(activity({ sessionId: "s1", status: "waiting_for_input", tmuxPane: "%3", tmuxSocket: "/tmp/x" })).toContain("data-prompt-composer");
    expect(activity({ sessionId: "s1", status: "working", tmuxPane: "%3", tmuxSocket: "/tmp/x" })).toContain("data-prompt-composer");
  });

  test("hidden when the session ended or has no tmux pane to type into", () => {
    expect(activity({ sessionId: "s1", status: "ended", tmuxPane: "%3" })).not.toContain("data-prompt-composer");
    expect(activity({ sessionId: "s1", status: "working" })).not.toContain("data-prompt-composer");
  });

  test("labelled textarea, a disabled send button while empty, and the key hint", () => {
    const html = renderToStaticMarkup(<PromptComposer sessionId="s1" />);
    expect(html).toContain("Message the agent");
    expect(html).toMatch(/<label[^>]*for="([^"]+)"[\s\S]*<textarea[^>]*id="\1"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Send message"|aria-label="Send message"[^>]*disabled=""/);
    expect(html).toContain("Enter to send, Shift+Enter for a new line.");
  });

  test("an Attach files button, the / hint, and a box that names the list it completes from", () => {
    const html = renderToStaticMarkup(<PromptComposer sessionId="s1" />);
    expect(html).toMatch(/<button[^>]*aria-label="Attach files"/);
    expect(html).toContain("Type / for commands; paste, drop or attach files.");
    expect(html).toMatch(/<textarea[^>]*aria-autocomplete="list"/);
    // Closed: no menu, and nothing for the box to point at.
    expect(html).not.toContain("data-slash-menu");
    expect(html).not.toContain("aria-activedescendant");
  });
});

describe("sendInput", () => {
  test("POSTs the text to the session's input route", async () => {
    const { seen, fake } = recording(() => Response.json({ sent: true }));
    expect(await sendInput("a b", "hello", [], fake)).toEqual({ sent: true });
    expect(seen[0]?.url).toBe("/api/sessions/a%20b/input");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ text: "hello" });
  });

  test("adds the attachments' paths when there are some", async () => {
    const { seen, fake } = recording(() => Response.json({ sent: true }));
    await sendInput("s1", "", ["/u/ab/a.png"], fake);
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ text: "", attachments: ["/u/ab/a.png"] });
  });

  test("throws the server's error", async () => {
    const { fake } = recording(() => Response.json({ error: "the session has ended" }, { status: 409 }));
    const err = await sendInput("s1", "hi", [], fake).catch((e) => e);
    expect(err).toBeInstanceOf(RequestFailed);
    expect((err as RequestFailed).message).toBe("the session has ended");
  });
});

describe("uploadAttachment", () => {
  const file = new File([new Uint8Array([1, 2, 3])], "my shot.png", { type: "image/png" });

  test("POSTs the file itself, its name in the query and its type as Content-Type", async () => {
    const attachment = { path: "/u/ab/my_shot.png", name: "my_shot.png", size: 3, image: true };
    const { seen, fake } = recording(() => Response.json({ attachment }, { status: 201 }));
    expect(await uploadAttachment("a b", file, fake)).toEqual(attachment);
    expect(seen[0]?.url).toBe("/api/sessions/a%20b/attachments?name=my%20shot.png");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.body).toBe(file);
    expect((seen[0]?.init?.headers as Record<string, string>)["Content-Type"]).toBe("image/png");
  });

  test("a file without a type goes as octet-stream", async () => {
    const { seen, fake } = recording(() => Response.json({ attachment: { path: "/u/x", name: "x", size: 1, image: false } }, { status: 201 }));
    await uploadAttachment("s1", new File(["x"], "x"), fake);
    expect((seen[0]?.init?.headers as Record<string, string>)["Content-Type"]).toBe("application/octet-stream");
  });

  test("throws the server's error, or the status when it gives none", async () => {
    const tooBig = await uploadAttachment("s1", file, recording(() => Response.json({ error: "the file is over 20 MB" }, { status: 413 })).fake).catch((e) => e);
    expect((tooBig as RequestFailed).message).toBe("the file is over 20 MB");
    const bare = await uploadAttachment("s1", file, recording(() => new Response("oops", { status: 502 })).fake).catch((e) => e);
    expect((bare as RequestFailed).message).toBe("HTTP 502");
  });

  test("a 401 signs the tab out", async () => {
    const err = await uploadAttachment("s1", file, recording(() => new Response(null, { status: 401 })).fake).catch((e) => e);
    expect(err).toBeInstanceOf(SignedOutError);
  });
});

describe("fetchSkills", () => {
  test("GETs the session's skills", async () => {
    const { seen, fake } = recording(() => Response.json({ skills: [{ name: "review", description: "Usage" }] }));
    expect(await fetchSkills("a b", fake)).toEqual([{ name: "review", description: "Usage" }]);
    expect(seen[0]?.url).toBe("/api/sessions/a%20b/skills");
  });
});

describe("slashQuery: the menu opens only for / and a name at the very start", () => {
  test("what's typed after the slash", () => {
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/rev")).toBe("rev");
    expect(slashQuery("/ccg:commit")).toBe("ccg:commit");
  });
  test("closed once arguments start, or when the slash isn't first", () => {
    for (const text of ["", "review", "/review ", "/review the diff", " /review", "fix /review", "/a\nb"]) expect(slashQuery(text)).toBeUndefined();
  });
});

describe("matchSkills", () => {
  const skills = [
    { name: "code-review", description: "Review the current diff" },
    { name: "ecc:review-pr", description: "PR review" },
    { name: "preview" },
    { name: "review", description: "Usage" },
    { name: "commit", description: "Write a commit" },
    { name: "Reviewer" },
  ];
  const names = (q: string) => matchSkills(skills, q).map((s) => s.name);

  test("exact name, then names starting with it, then a part starting with it, then containing it", () => {
    expect(names("review")).toEqual(["review", "Reviewer", "code-review", "ecc:review-pr", "preview"]);
  });
  test("a description match comes last; no match at all is left out", () => {
    expect(names("diff")).toEqual(["code-review"]);
    expect(names("zzz")).toEqual([]);
  });
  test("ignores case", () => {
    expect(names("REVIEWER")).toEqual(["Reviewer"]);
  });
  test("just /: everything, by name", () => {
    expect(names("")).toEqual(["code-review", "commit", "ecc:review-pr", "preview", "review", "Reviewer"]);
  });
});

describe("formatBytes", () => {
  test("bytes, then KB, then MB at each 1024 boundary", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1024 * 1024 - 1)).toBe("1024 KB");
    expect(formatBytes(20 * 1024 * 1024)).toBe("20.0 MB");
  });
});

describe("SlashMenu", () => {
  const matches = [{ name: "review", description: "Usage" }, { name: "compact" }];
  const menu = (state: Parameters<typeof SlashMenu>[0]["state"], active = 0) => renderToStaticMarkup(<SlashMenu id="m" state={state} matches={matches} active={active} onChoose={() => {}} onHover={() => {}} />);

  test("a labelled listbox with an option per command: /name, its description, and the active one selected", () => {
    const html = menu({ kind: "ready", skills: matches }, 1);
    expect(html).toMatch(/<ul[^>]*role="listbox"[^>]*aria-label="Commands"/);
    expect(html).toMatch(/id="m-0" role="option" aria-selected="false"/);
    expect(html).toMatch(/id="m-1" role="option" aria-selected="true"/);
    expect(html).toContain("/review");
    expect(html).toContain("Usage");
  });

  test("says when the commands are loading, or why they couldn't be", () => {
    expect(menu({ kind: "loading" })).toContain("Loading commands…");
    const failed = menu({ kind: "error", message: "HTTP 500" });
    expect(failed).toContain("Couldn’t load the commands (HTTP 500). Type / again to retry.");
    expect(failed).not.toContain('role="option"');
  });
});

describe("AttachmentList", () => {
  test("each file with its name, its size or state, and a named remove button", () => {
    const html = renderToStaticMarkup(
      <AttachmentList
        items={[
          { key: "a", name: "shot.png", size: 2048, preview: "blob:x", state: "ready" },
          { key: "b", name: "notes.txt", size: 10, state: "uploading" },
          { key: "c", name: "huge.mov", size: 1, state: "failed", error: "Not attached: over 20.0 MB" },
        ]}
        onRemove={() => {}}
      />,
    );
    expect(html).toMatch(/<ul[^>]*aria-label="Attachments"/);
    expect(html).toContain('<img src="blob:x" alt=""');
    expect(html).toContain("2 KB");
    expect(html).toContain("Attaching…");
    expect(html).toContain("Not attached: over 20.0 MB");
    for (const name of ["shot.png", "notes.txt", "huge.mov"]) expect(html).toContain(`aria-label="Remove ${name}"`);
  });
});


describe("sentHint", () => {
  test("shows while the session status is unchanged", () => {
    for (const status of [undefined, "waiting_for_input", "working"] as const) expect(sentHint(status, status)).toBe("Sent. Waiting for Claude to start.");
  });
  test("hides when the session status changes", () => {
    expect(sentHint("waiting_for_input", "working")).toBeUndefined();
    expect(sentHint("working", "waiting_for_input")).toBeUndefined();
    expect(sentHint("idle", "working")).toBeUndefined();
  });
});


test("suggestion is offered only when the composer is available", () => {
  const html = renderToStaticMarkup(<PromptComposer sessionId="s1" suggestion="done now" />);
  expect(html).toContain("data-suggestion");
  expect(html).toContain('aria-label="Use suggestion: done now"');
  expect(html).toContain('title="done now"');
  expect(renderToStaticMarkup(<PromptComposer sessionId="s1" suggestion="done now" blocked />)).not.toContain("data-suggestion");
  expect(renderToStaticMarkup(<PromptComposer sessionId="s1" />)).not.toContain("data-suggestion");
});


describe("image reference helpers", () => {
  test("inserts at the selection with spacing and a caret", () => {
    expect(insertTokens("", 0, 0, [imageToken(1)])).toEqual({ text: "[Image #1] ", caret: 11 });
    expect(insertTokens("abcd", 2, 2, [imageToken(1)])).toEqual({ text: "ab [Image #1] cd", caret: 14 });
    expect(insertTokens("a bc", 2, 4, [imageToken(1), imageToken(2)])).toEqual({ text: "a [Image #1] [Image #2] ", caret: 24 });
  });
  test("removes references without doubling adjacent spaces", () => {
    expect(removeToken("[Image #1] hello", 1)).toBe("hello");
    expect(removeToken("a [Image #1] b", 1)).toBe("a b");
    expect(removeToken("a [Image #1]", 1)).toBe("a");
    expect(removeToken("unchanged", 1)).toBe("unchanged");
  });
  test("maps stable image numbers to attachment positions", () => {
    expect(positionalText("[Image #2] [Image #5] [Image #9] [Image #2]", [2, 5])).toBe("[Image #1] [Image #2] [Image #9] [Image #1]");
  });
});
