import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HarnessMark } from "../../web/components/HarnessIcon";
import { BoardFilter } from "../../web/components/BoardFilter";
import { SessionCard } from "../../web/components/SessionCard";
import { PromptComposer, sentHint } from "../../web/components/session/PromptComposer";
import { SessionHeader } from "../../web/components/session/SessionHeader";
import { loadHarnesses } from "../../web/lib/harnesses";
import { defaultHarnessOptions } from "../../web/components/SettingsPage";
import { NewSessionDialog } from "../../web/components/NewSessionDialog";
import { EMPTY_FILTER, filterOptions, isFiltering, matchesFilter, readFilter, writeFilter } from "../../web/lib/filter";
import { at, session } from "../helpers";

const now = Date.parse(at(59));
const noop = () => {};
const claude = session({ sessionId: "claude", status: "idle", tmuxPane: "%1", permissionMode: "acceptEdits", usage: { costUsd: 2.5, contextPct: 60, sampleTs: at(0) } });
const codex = session({ ...claude, sessionId: "codex", harness: "codex", usage: { contextPct: 60, sampleTs: at(0) } });
const header = (s: typeof claude) => renderToStaticMarkup(<SessionHeader session={s} now={now} layout="page" tab="activity" terminalShown={false} resume={{ busy: false }} onOpenTerminal={noop} onCloseTerminal={noop} onResume={noop} />);
const card = (s: typeof claude, compact = false) => renderToStaticMarkup(<SessionCard session={s} now={now} onOpen={noop} compact={compact} />);

describe("harness-aware UI", () => {
  test("cards and headers label every session", () => {
    for (const [s, label] of [[claude, "Claude Code"], [codex, "Codex"], [session({ ...codex, harness: "opencode" }), "OpenCode"]] as const) {
      expect(card(s)).toContain(`, ${label}`);
      expect(card(s, true)).toContain(`, ${label}`);
      for (const html of [card(s), card(s, true), header(s)]) {
        expect(html).toContain(`role="img" aria-label="${label}"`);
        expect(html).toContain(`data-harness="true"><title>${label}</title>`);
        expect(html).not.toContain(`data-harness="true">${label}</span>`);
      }
    }
  });

  test("missing icons fall back to the harness label badge", () => {
    const html = renderToStaticMarkup(<HarnessMark session={codex} icons={{}} />);
    expect(html).toContain('data-harness="true"');
    expect(html).toContain('>Codex</span>');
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
    expect(readFilter(storage).harnesses).toEqual(["codex", "unknown"]);
  });

  test("unregistered harnesses remain visible and filterable", () => {
    const unknown = session({ ...claude, sessionId: "acme:one", harness: "acme" });
    const options = filterOptions([claude, unknown], now);
    expect(options.harnesses).toContain("acme");
    expect(matchesFilter(unknown, { ...EMPTY_FILTER, harnesses: ["acme"] })).toBe(true);
    expect(matchesFilter(claude, { ...EMPTY_FILTER, harnesses: ["acme"] })).toBe(false);
    expect(card(unknown)).toContain("acme (unregistered)");
    expect(renderToStaticMarkup(<BoardFilter filter={{ ...EMPTY_FILTER, harnesses: ["acme"] }} options={options} shown={1} total={2} onChange={noop} />)).toContain("acme (unregistered)");
  });

  test("custom icons, unavailable settings, and resume capabilities use the runtime catalog", async () => {
    await loadHarnesses(async () => Response.json({ harnesses: [
      { id: "acme", label: "Acme Agent", shortLabel: "Acme", installed: true, launchable: true, resume: false, icon: { viewBox: "0 0 24 24", paths: [{ d: "M0 0h1v1z", opacity: 0.5, fillRule: "evenodd" }] } },
      { id: "quiet", label: "Quiet Agent", shortLabel: "Quiet", installed: true, launchable: false, resume: false },
    ] }));
    const icon = renderToStaticMarkup(<HarnessMark session={{ harness: "acme" }} />);
    expect(icon).toContain('aria-label="Acme Agent"');
    expect(icon).toContain('fill="currentColor"');
    expect(icon).toContain('fill-rule="evenodd"');
    expect(icon).toContain('opacity="0.5"');
    expect(renderToStaticMarkup(<HarnessMark session={{ harness: "quiet" }} />)).toContain('>Quiet</span>');
    expect(renderToStaticMarkup(<HarnessMark session={{ harness: "unknown-agent" }} />)).toContain('>unknown-agent</span>');
    expect(defaultHarnessOptions("quiet", [{ id: "quiet", label: "Quiet Agent", installed: true, launchable: false }, { id: "acme", label: "Acme Agent", installed: true, launchable: true }])).toEqual([{ value: "acme", label: "Acme Agent" }, { value: "quiet", label: "Quiet Agent (not installed)" }]);
    expect(header(session({ ...claude, status: "ended", harness: "acme" }))).not.toContain("Resume in tmux");
    await loadHarnesses(async () => Response.json({ harnesses: [] }));
  });

  test("new session offers installed launchable custom agents and their models", async () => {
    await loadHarnesses(async () => Response.json({ harnesses: [
      { id: "acme", label: "Acme Agent", shortLabel: "Acme", installed: true, launchable: true, resume: false, models: ["acme-large"], efforts: [] },
      { id: "other-agent", label: "Other Agent", installed: true, launchable: true, resume: false, models: [], efforts: [] },
      { id: "quiet", label: "Quiet Agent", installed: true, launchable: false, resume: false },
    ] }));
    const dialog = renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />);
    expect(dialog).toContain("Acme Agent");
    expect(dialog).toContain("acme-large");
    expect(dialog).not.toContain("Quiet Agent");
    expect(dialog).not.toContain('id="new-effort"');
    await loadHarnesses(async () => Response.json({ harnesses: [{ id: "acme", label: "Acme", installed: true, launchable: true, resume: false, models: [], efforts: [] }] }));
    expect(renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />)).not.toContain('id="new-model"');
    await loadHarnesses(async () => Response.json({ harnesses: [] }));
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
