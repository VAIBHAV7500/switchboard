import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageSummary } from "../../src/core/types";
import { Dashboard } from "../../web/components/Dashboard";
import { SessionCard } from "../../web/components/SessionCard";
import { SessionModal } from "../../web/components/SessionModal";
import { UsageHeader } from "../../web/components/UsageHeader";
import { initialState, reducer } from "../../web/lib/store";
import { accessibleName, contextLabel, formatTokens, resetLabel, windowLabel } from "../../web/lib/view";
import { at, REPO, session } from "../helpers";

const NOW = Date.parse(at(59));
const noop = () => {};
const usage = { costUsd: 0.42, contextPct: 37.4, inputTokens: 65055, outputTokens: 2100, contextWindow: 200000, model: "Opus 5.5", sampleTs: at(10) };
const withUsage = session({ sessionId: "u1", project: "repo-a", status: "working", usage });
const summary = (over: Partial<UsageSummary> = {}): UsageSummary => ({ today: "2026-11-27", todayUsd: 12.31, days: [{ day: "2026-11-27", costUsd: 12.31 }], rateLimits: [], ...over });

describe("view helpers", () => {
  test("tokens, context and quota labels", () => {
    expect([950, 9500, 65055, 200000, 1000000, 1500000].map(formatTokens)).toEqual(["950", "9.5k", "65k", "200k", "1M", "1.5M"]);
    expect(contextLabel(37.4)).toBe("ctx 37%");
    expect(contextLabel(undefined)).toBeUndefined();
    expect(windowLabel("five_hour")).toEqual({ short: "5h", long: "5-hour quota" });
  });

  test("reset time: clock time within a day, weekday after that, nothing when unknown", () => {
    const soon = Math.floor(NOW / 1000) + 3600;
    expect(resetLabel(soon, NOW)).toMatch(/^resets \d{2}:\d{2}/);
    expect(resetLabel(soon + 3 * 86400, NOW)).toMatch(/^resets \S+ \d{2}:\d{2}/);
    expect(resetLabel(undefined, NOW)).toBeUndefined();
  });

  test("a card's accessible name includes spend and context when known", () => {
    expect(accessibleName(withUsage)).toEndWith(", $0.42 spent, context 37% full");
    expect(accessibleName(session({ project: "p" }))).not.toContain("spent");
  });

  test("the reducer stores the latest usage summary", () => {
    expect(reducer(initialState, { type: "usage", usage: summary() }).usage?.todayUsd).toBe(12.31);
  });
});

describe("cards and panel", () => {
  test("a card shows cost and context; context is flagged at 80% or more", () => {
    const html = renderToStaticMarkup(<SessionCard session={withUsage} now={NOW} onOpen={noop} />);
    expect(html).toContain("data-usage");
    expect(html).toContain("$0.42");
    expect(html).toContain("ctx 37%");
    expect(html).not.toContain("text-attention-soft-foreground");
    const full = renderToStaticMarkup(<SessionCard session={{ ...withUsage, usage: { ...usage, contextPct: 91 } }} now={NOW} onOpen={noop} />);
    expect(full).toContain("text-attention-soft-foreground");
    expect(renderToStaticMarkup(<SessionCard session={session()} now={NOW} onOpen={noop} />)).not.toContain("data-usage");
  });

  describe("the context ring on a card", () => {
    const card = (contextPct: number | undefined) => renderToStaticMarkup(<SessionCard session={{ ...withUsage, usage: { ...usage, contextPct } }} now={NOW} onOpen={noop} />);
    const arc = (html: string) => html.match(/pathLength="100" stroke-dasharray="([^"]+)"/)?.[1];
    const ringColour = (html: string) => (html.match(/data-context-ring="\d+"><svg[^>]*class="([^"]+)"/)?.[1] ?? "").split(" ");
    const classesOf = (html: string, attr: string) => (html.match(new RegExp(`class="([^"]+)"[^>]*${attr}`))?.[1] ?? "").split(" ");

    test("replaces the inline 'ctx N%' with a ring filled to the rounded %, next to the cost", () => {
      const html = card(37.4);
      expect(html).toContain("$0.42");
      expect(html).toContain('data-context-ring="37"');
      expect(arc(html)).toBe("37 100");
      expect(html).not.toContain(" · ctx");
    });

    test("is decorative: screen readers get the % in the card's name instead", () => {
      const html = card(37.4);
      expect(html).toMatch(/<span aria-hidden="true" class="[^"]*" data-context-ring="37">/);
      expect(html).toMatch(/aria-label="[^"]*context 37% full, Claude Code"/);
    });

    test("boundaries: empty at 0%, full at 100%, clamped outside 0–100, and no ring without a reading", () => {
      expect(arc(card(0))).toBeUndefined();
      expect(card(0)).toContain('data-context-ring="0"');
      expect(arc(card(100))).toBe("100 100");
      expect(arc(card(140))).toBe("100 100");
      expect(arc(card(-5))).toBeUndefined();
      expect(arc(card(36.6))).toBe("37 100");
      const none = card(undefined);
      expect(none).toContain("$0.42");
      expect(none).not.toContain("data-context-ring");
    });

    test("muted below 80%, amber from 80% (a colour that keeps 3:1 against the card)", () => {
      expect(ringColour(card(79))).toContain("text-muted-foreground");
      expect(ringColour(card(80))).toContain("text-attention-soft-foreground");
      expect(ringColour(card(80))).not.toContain("text-attention");
    });

    test("the number is hidden at rest and shows on hover of the ring, or while the card has keyboard focus", () => {
      const html = card(37.4);
      expect(html).toContain(">ctx 37%</span>");
      const tip = classesOf(html, "data-context-tip");
      expect(tip).toEqual(expect.arrayContaining(["invisible", "opacity-0"]));
      expect(tip).toEqual(expect.arrayContaining(["group-hover/ctx:visible", "group-hover/ctx:opacity-100", "group-focus-visible:visible", "group-focus-visible:opacity-100"]));
      expect(html).toMatch(/class="group\/ctx [^"]*size-6/);
      expect((html.match(/<button[^>]*class="([^"]+)"/)?.[1] ?? "").split(" ")).toContain("group");
    });

    test("the tip grows from the ring over 150ms (fade only with reduced motion), and its padding bridges the gap so it can be hovered", () => {
      const tip = classesOf(card(37.4), "data-context-tip");
      expect(tip).toEqual(expect.arrayContaining(["duration-150", "ease-out", "origin-bottom", "scale-[0.97]", "motion-reduce:scale-100", "pb-1", "bottom-full"]));
      expect(tip.some((c) => c.startsWith("mb-"))).toBe(false);
    });

    test("Esc can hide a tip without moving the pointer: the board's tips-hidden state wins over hover", () => {
      const css = readFileSync(join(REPO, "web", "styles.css"), "utf8");
      expect(css).toMatch(/\[data-tips-hidden\] \[data-context-tip\] \{\s*visibility: hidden;\s*opacity: 0;/);
      expect(css.indexOf("[data-tips-hidden]")).toBeGreaterThan(css.indexOf('@import "tailwindcss"'));
    });
  });

  test("the session's Usage section: cost marked as an estimate, context of window (with a ring), tokens in/out, model, when reported", () => {
    const html = renderToStaticMarkup(
      <SessionModal session={withUsage} events={[]} now={NOW} tab="usage" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} />,
    );
    expect(html).toContain('aria-labelledby="usage-title"');
    expect(html).toContain(">$0.42</p>");
    expect(html).toContain("estimate at list price");
    expect(html).toContain("37% of 200k");
    expect(html).toContain('data-context-meter="37"');
    expect(html).toContain("65k in / 2.1k out");
    expect(html).toContain("Opus 5.5");
    expect(html).toContain("49s ago");
  });

  test("without a statusline report, Usage says where the figures come from", () => {
    const html = renderToStaticMarkup(<SessionModal session={session()} events={[]} now={NOW} tab="usage" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} />);
    expect(html).toContain("Nothing reported yet");
    expect(html).toContain("sb install");
    expect(html).not.toContain("data-context-meter");
  });
});

describe("header", () => {
  test("identifies cost-reporting harnesses and labels non-Claude quota windows", () => {
    const sessions = [session(), session({ harness: "codex" }), session({ harness: "opencode" })];
    const html = renderToStaticMarkup(<UsageHeader sessions={sessions} now={NOW} usage={summary({ rateLimits: [
      { harness: "codex", window: "five_hour", usedPct: 20, sampleTs: at(1) },
      { window: "five_hour", usedPct: 10, sampleTs: at(1) },
    ] })} />);
    expect(html).toContain("Claude Code + OpenCode");
    expect(html).toContain('aria-label="Codex 5-hour quota"');
    expect(html).toContain('aria-label="5-hour quota"');
  });

  test("costless sessions retain context without inventing a dollar amount", () => {
    const codex = session({ harness: "codex", usage: { contextPct: 37, sampleTs: at(10) } });
    const card = renderToStaticMarkup(<SessionCard session={codex} now={NOW} onOpen={noop} />);
    const panel = renderToStaticMarkup(<SessionModal session={codex} events={[]} now={NOW} tab="usage" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} />);
    expect(card).not.toContain("$");
    expect(panel).not.toContain("$");
    expect(card).toContain('data-context-ring="37"');
    const openCode = renderToStaticMarkup(<SessionCard session={session({ harness: "opencode", usage })} now={NOW} onOpen={noop} />);
    expect(openCode).toContain("$0.42");
  });

  test("today's spend; no quota meters when Claude provides none (API billing)", () => {
    const html = renderToStaticMarkup(<UsageHeader usage={summary()} now={NOW} />);
    expect(html).toContain("$12.31");
    expect(html).not.toContain('role="meter"');
    expect(renderToStaticMarkup(<UsageHeader usage={undefined} now={NOW} />)).toBe("");
  });

  test("quota meters are labelled meters with value and reset; expired windows are hidden; high usage is flagged", () => {
    const future = Math.floor(NOW / 1000) + 3600;
    const html = renderToStaticMarkup(
      <UsageHeader
        usage={summary({
          rateLimits: [
            { window: "five_hour", usedPct: 41.2, resetsAt: future, sampleTs: at(1) },
            { window: "seven_day", usedPct: 92, resetsAt: future + 86400 * 3, sampleTs: at(1) },
            { window: "spend_limit", usedPct: 10, resetsAt: Math.floor(NOW / 1000) - 60, sampleTs: at(1) },
          ],
        })}
        now={NOW}
      />,
    );
    expect(html.match(/role="meter"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="5-hour quota"');
    expect(html).toContain('aria-valuenow="41"');
    expect(html).toMatch(/aria-valuetext="41% used, resets \d{2}:\d{2}/);
    expect(html).toContain('data-quota="seven_day"');
    expect(html).not.toContain('data-quota="spend_limit"');
    expect(html).toContain("bg-attention");
  });

  test("the dashboard header renders the usage summary when there is one", () => {
    const props = { sessions: [], now: NOW, connection: "live" as const, alertsEnabled: false, alertPermission: "default" as const, announcement: "", onToggleAlerts: noop, onOpen: noop, onNewSession: noop };
    expect(renderToStaticMarkup(<Dashboard {...props} usage={summary()} />)).toContain("data-usage-header");
    expect(renderToStaticMarkup(<Dashboard {...props} />)).not.toContain("data-usage-header");
  });
});
