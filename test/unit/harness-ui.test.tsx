import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HarnessMark } from "../../web/components/HarnessIcon";
import { BoardFilter } from "../../web/components/BoardFilter";
import { SessionCard } from "../../web/components/SessionCard";
import { PromptComposer, sentHint } from "../../web/components/session/PromptComposer";
import { SessionHeader } from "../../web/components/session/SessionHeader";
import { EMPTY_FILTER, filterOptions, isFiltering, matchesFilter, readFilter, writeFilter } from "../../web/lib/filter";
import { at, session } from "../helpers";

const now = Date.parse(at(59));
const noop = () => {};
const claude = session({ sessionId: "claude", status: "idle", tmuxPane: "%1", permissionMode: "acceptEdits", usage: { costUsd: 2.5, contextPct: 60, sampleTs: at(0) } });
const codex = session({ ...claude, sessionId: "codex", harness: "codex", usage: { contextPct: 60, sampleTs: at(0) } });
const header = (s: typeof claude) => renderToStaticMarkup(<SessionHeader session={s} now={now} layout="page" tab="activity" terminalShown={false} resume={{ busy: false }} onOpenTerminal={noop} onCloseTerminal={noop} onResume={noop} />);
const card = (s: typeof claude, compact = false) => renderToStaticMarkup(<SessionCard session={s} now={now} onOpen={noop} compact={compact} />);

describe("harness-aware UI", () => {
  test("cards and headers label non-Claude sessions", () => {
    expect(card(claude)).not.toContain("data-harness");
    expect(card(claude, true)).not.toContain("data-harness");
    expect(header(claude)).not.toContain("data-harness");
    for (const [s, label] of [[codex, "Codex"], [session({ ...codex, harness: "opencode" }), "OpenCode"]] as const) {
      for (const html of [card(s), card(s, true), header(s)]) {
        expect(html).toContain(`role="img" aria-label="${label}"`);
        expect(html).toContain(`data-harness="true"><title>${label}</title>`);
        expect(html).not.toContain(`data-harness="true">${label}</span>`);
      }
    }
  });

  test("missing icons fall back to the harness label badge", () => {
    const html = renderToStaticMarkup(<HarnessMark session={codex} icons={{}} />);
    expect(html).toContain('data-harness="true">Codex</span>');
    expect(html).not.toContain('role="img"');
  });

  test("harness filter matches legacy Claude and persists valid selections", () => {
    const filter = { ...EMPTY_FILTER, harnesses: ["codex"] as const };
    const selected = { ...filter, harnesses: [...filter.harnesses] };
    expect(isFiltering(selected)).toBe(true);
    expect(matchesFilter(codex, selected)).toBe(true);
    expect(matchesFilter(claude, selected)).toBe(false);
    expect(matchesFilter(claude, { ...EMPTY_FILTER, harnesses: ["claude"] })).toBe(true);
    const options = filterOptions([claude, codex], now);
    expect(renderToStaticMarkup(<BoardFilter filter={EMPTY_FILTER} options={filterOptions([claude], now)} shown={1} total={1} onChange={noop} />)).not.toContain("Harness");
    expect(options.harnesses).toEqual(["claude", "codex"]);
    expect(renderToStaticMarkup(<BoardFilter filter={selected} options={options} shown={1} total={2} onChange={noop} />)).toContain("Harness");
    let saved = "";
    const storage = { getItem: () => saved, setItem: (_: string, value: string) => { saved = value; } };
    writeFilter(storage, selected);
    expect(readFilter(storage).harnesses).toEqual(["codex"]);
    saved = JSON.stringify({ harnesses: ["codex", "unknown"] });
    expect(readFilter(storage).harnesses).toEqual(["codex"]);
  });

  test("Codex hides rename, mode and dollar cost while keeping context and model controls", () => {
    expect(header(claude)).toContain("data-rename-session");
    expect(header(claude)).toContain("data-mode-select");
    const html = header(codex);
    expect(html).not.toContain("data-rename-session");
    expect(html).not.toContain("data-mode-select");
    expect(html).not.toContain("$");
    expect(html).toContain("60% context");
    expect(html).toContain("data-model-select");
    expect(card(codex)).not.toContain("$");
  });

  test("Codex composer omits the command menu affordance and uses its label", () => {
    const html = renderToStaticMarkup(<PromptComposer sessionId="codex" harness="codex" />);
    expect(html).not.toContain("Type / for commands");
    expect(html).not.toContain('aria-autocomplete="list"');
    expect(sentHint("idle", "idle", "Codex")).toBe("Sent. Waiting for Codex to start.");
  });
});
