import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QUESTION_TOOL } from "../../src/core/questions";
import type { Approval } from "../../src/core/types";
import { afkFailedText } from "../../web/components/AfkToggle";
import { AlertsToggle } from "../../web/components/AlertsToggle";
import { answerableHere } from "../../web/components/ApprovalSection";
import { BoardFilter } from "../../web/components/BoardFilter";
import { CloseSessionButton, closeFailedText } from "../../web/components/CloseSessionButton";
import { GroupDialog } from "../../web/components/GroupDialog";
import { GroupSelect, moveFailedText } from "../../web/components/GroupSelect";
import { IntegrationsSettings } from "../../web/components/IntegrationsSettings";
import { ModeSelect, modeFailedText } from "../../web/components/ModeSelect";
import { NewSessionDialog } from "../../web/components/NewSessionDialog";
import { PromptComposer } from "../../web/components/session/PromptComposer";
import { TurnsBlock } from "../../web/components/session/TurnsBlock";
import { SessionModal } from "../../web/components/SessionModal";
import { buttonVariants } from "../../web/components/ui/button";
import { ErrorText } from "../../web/components/ui/error-text";
import { MultiSelect } from "../../web/components/ui/multi-select";
import { Switch } from "../../web/components/ui/switch";
import type { ServerSettings } from "../../web/lib/api";
import { EMPTY_FILTER, filterOptions } from "../../web/lib/filter";
import type { Step, Turn } from "../../web/lib/turns";
import { at, session } from "../helpers";

const noop = () => {};
const NOW = Date.parse(at(59));
/** The opening tag of the first element carrying `attr`. */
const tagOf = (html: string, attr: string) => html.match(new RegExp(`<[a-z]+[^>]*${attr}[^>]*>`))?.[0] ?? "";
/** The primary fill: the one filled action of a view. */
const FILLED = "bg-foreground text-background";
const shownIcon = (html: string, name: string) => new RegExp(`<svg[^>]*class="[^"]*lucide-${name} [^"]*scale-100 opacity-100`).test(html);

describe("errors are said in words with an icon, beside what failed, with the next step", () => {
  test("ErrorText: the words, an icon hidden from screen readers, and the attributes it is given", () => {
    const html = renderToStaticMarkup(
      <ErrorText id="e1" role="alert" data-field-error>
        Folder not found
      </ErrorText>,
    );
    expect(html).toMatch(/^<span class="[^"]*text-attention-soft-foreground[^"]*" id="e1" role="alert" data-field-error="true"><svg[^>]*aria-hidden="true"/);
    expect(html).toContain(">Folder not found</span>");
  });

  test("each control's failure names the reason and how to try again", () => {
    expect(closeFailedText("HTTP 500")).toBe("Couldn’t close the session (HTTP 500). Try again.");
    expect(modeFailedText("auto isn’t in this session’s cycle")).toBe("Couldn’t change the mode (auto isn’t in this session’s cycle). Pick it again, or press Shift+Tab in the terminal.");
    expect(moveFailedText("HTTP 404")).toBe("Couldn’t move the session (HTTP 404). Try again.");
    expect(afkFailedText("connect Slack or Telegram first")).toBe("Couldn’t change AFK mode (connect Slack or Telegram first). Press AFK to try again.");
  });

  test("controls keep an empty alert region ready, so a failure is announced; until then nothing is invalid and tooltips are hints", () => {
    const s = session({ sessionId: "s1", status: "working", tmuxPane: "%1" });
    const rendered = {
      icon: renderToStaticMarkup(<CloseSessionButton variant="icon" sessionId="s1" title="t" />),
      labeled: renderToStaticMarkup(<CloseSessionButton variant="labeled" sessionId="s1" title="t" />),
      mode: renderToStaticMarkup(<ModeSelect sessionId="s1" mode="plan" title="t" />),
      group: renderToStaticMarkup(<GroupSelect session={s} groups={[]} title="t" onNewGroup={noop} />),
    };
    for (const html of Object.values(rendered)) {
      expect(html).toMatch(/role="alert"[^>]*><\/span>/);
      expect(html).not.toContain("aria-invalid");
      expect(html).not.toContain("border-attention text-attention-soft-foreground");
    }
    expect(rendered.mode).toContain('title="Permission mode (Shift+Tab in the terminal)"');
    expect(rendered.icon).toContain('title="Move to Done"');
    expect(rendered.labeled).toContain('title="Move to Done"');
  });

  test("amber on the mode picker means only the risky bypass mode, so a failure can't look like it", () => {
    const picker = (mode: string) => tagOf(renderToStaticMarkup(<ModeSelect sessionId="s1" mode={mode} title="t" />), "data-mode-select");
    expect(picker("bypassPermissions")).toContain("border-attention");
    for (const m of ["default", "plan", "acceptEdits"]) expect(picker(m)).not.toContain("border-attention");
  });
});

describe("one filled action per view: toggles and secondary actions stay outlined", () => {
  const live = session({ sessionId: "sess-a", project: "repo-a", status: "needs_approval", tmuxSocket: "/tmp/s", tmuxPane: "%1", pendingPermission: { toolName: "Bash", summary: "Bash: npm test", since: at(1) } });
  const approval = (over: Partial<Approval> = {}): Approval => ({ id: "0123456789abcdef", sessionId: "sess-a", toolName: "Bash", summary: "Bash: npm test", input: { command: "npm test" }, createdAt: at(2), waitUntil: at(59), ...over });
  const question = { questions: [{ question: "Which one?", header: "Pick", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] };
  const modal = (a?: Approval) => renderToStaticMarkup(<SessionModal session={live} events={[]} now={NOW} tab="activity" resume={{ busy: false }} approval={a} onClose={noop} onTab={noop} onResume={noop} />);

  test("Alerts is outlined on and off; on is said by the words, the bell and a foreground edge", () => {
    const on = renderToStaticMarkup(<AlertsToggle enabled permission="granted" onToggle={noop} />);
    const off = renderToStaticMarkup(<AlertsToggle enabled={false} permission="granted" onToggle={noop} />);
    for (const html of [on, off]) {
      expect(html).not.toContain(FILLED);
      expect(html).toContain("aria-pressed:border-foreground");
    }
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain("Alerts on");
    expect(shownIcon(on, "bell")).toBe(true);
    expect(off).toContain('aria-pressed="false"');
    expect(off).toContain("Alerts off");
    expect(shownIcon(off, "bell-off")).toBe(true);
  });

  test("while a request this view can answer waits, Approve is the filled action and Open terminal steps back", () => {
    const waiting = modal(approval());
    expect(tagOf(waiting, "data-approve")).toContain(FILLED);
    expect(tagOf(waiting, "data-open-terminal")).not.toContain(FILLED);
    // Nothing to answer here: Open terminal is the primary action again.
    expect(tagOf(modal(), "data-open-terminal")).toContain(FILLED);
    expect(tagOf(modal(approval({ inputDropped: true })), "data-open-terminal")).toContain(FILLED);
  });

  test("which requests this view can answer: not one too large to show, nor a question it can't read", () => {
    expect(answerableHere(undefined)).toBe(false);
    expect(answerableHere(approval())).toBe(true);
    expect(answerableHere(approval({ inputDropped: true }))).toBe(false);
    expect(answerableHere(approval({ toolName: QUESTION_TOOL, input: question }))).toBe(true);
    expect(answerableHere(approval({ toolName: QUESTION_TOOL, input: { nonsense: true } }))).toBe(false);
  });

  test("the composer's Send is outlined: Enter sends, and the view's filled action is elsewhere", () => {
    expect(tagOf(renderToStaticMarkup(<PromptComposer sessionId="s1" />), 'aria-label="Send message"')).not.toContain(FILLED);
  });

  test("a link drawn as a button uses the shared button styles, never a hand-copied fill", () => {
    const server: ServerSettings = { notifyOn: ["error"], macNotifications: true, webApprovals: false, afk: false, afkChannel: null, afkChannels: [], afkNotifyOn: ["needs_approval"], macNotificationsForcedOff: false };
    const pairLink = `https://t.me/sb_bot?start=${"a".repeat(32)}`;
    const html = renderToStaticMarkup(
      <IntegrationsSettings
        server={server}
        onAfk={noop}
        problem={null}
        placeholder={null}
        onServerStale={noop}
        initialIntegrations={[
          { kind: "slack", state: "disconnected" },
          { kind: "telegram", state: "pairing", account: "@sb_bot", pairLink },
        ]}
      />,
    );
    expect(tagOf(html, "data-pair-link")).toContain(`class="${buttonVariants({ size: "sm" }).replaceAll("&", "&amp;")}"`);
  });
});

describe("a pressed toggle never rests on a faint fill: it fills and shows a check", () => {
  const pressedChip = (html: string) => html.match(/<button[^>]*aria-pressed="true"[^>]*>(.*?)<\/button>/s);

  test("the Turns step filter: the shown kind is filled with its check; the others are outlined with a plus", () => {
    const step = (key: string, kind: Step["kind"]): Step => ({ key, kind, name: kind === "shell" ? "Bash" : "Read", summary: key, status: "ok", startedAt: at(1) }) as Step;
    const turn = { id: "t1", prompt: "fix it", startedAt: at(0), endedAt: at(9), status: "done", steps: [step("a", "files"), step("b", "shell")] } as Turn;
    const html = renderToStaticMarkup(<TurnsBlock turns={[turn]} details={{ replies: {}, said: {}, agents: {} }} canLoadMore={false} />);
    expect(html.match(/data-kind-filter=/g)).toHaveLength(3);
    expect(tagOf(html, 'data-kind-filter="all"')).toContain('aria-pressed="true"');
    expect(tagOf(html, 'data-kind-filter="all"')).toContain(FILLED);
    expect(tagOf(html, 'data-kind-filter="shell"')).toContain('aria-pressed="false"');
    expect(tagOf(html, 'data-kind-filter="shell"')).not.toContain(FILLED);
    expect(shownIcon(pressedChip(html)?.[1] ?? "", "check")).toBe(true);
  });

  test("the board's stage chips: the chosen stage fills and shows a check; the others show a plus", () => {
    const html = renderToStaticMarkup(<BoardFilter filter={{ ...EMPTY_FILTER, stages: ["working"] }} options={filterOptions([], NOW)} shown={0} total={0} onChange={noop} />);
    const chip = pressedChip(html);
    expect(chip?.[0]).toContain(FILLED);
    expect(chip?.[1]).toContain("Working");
    expect(shownIcon(chip?.[1] ?? "", "check")).toBe(true);
    const unpressed = html.match(/<button[^>]*aria-pressed="false"[^>]*>(.*?)<\/button>/s)?.[1] ?? "";
    expect(shownIcon(unpressed, "plus")).toBe(true);
  });
});

describe("layout and motion", () => {
  test("the session header's top row wraps, and the modal's Close sits outside it, keeping its corner at 320px", () => {
    const html = renderToStaticMarkup(<SessionModal session={session({ status: "working" })} events={[]} now={NOW} tab="activity" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} />);
    expect(html).toMatch(/<div class="flex min-h-10 min-w-0 flex-1 flex-wrap/);
    expect(html).toMatch(/data-open-page="true">.*?<\/a><\/div><\/div><button[^>]*data-close="true"/s);
  });

  test("the multi-select's chevron turns only without a reduced-motion preference", () => {
    const html = renderToStaticMarkup(<MultiSelect label="Repository" options={[{ value: "a", label: "a" }]} selected={[]} onChange={noop} />);
    const chevron = html.match(/<svg[^>]*lucide-chevron-down[^>]*>/)?.[0] ?? "";
    expect(chevron).toContain("motion-safe:transition-[rotate]");
    expect(chevron).not.toMatch(/[\s"]transition-transform/);
  });
});

describe("every field and select is outlined with --input (3:1), not the separator line", () => {
  test("text fields, selects, the composer and an off switch", () => {
    const fields = [
      renderToStaticMarkup(<NewSessionDialog onCancel={noop} onSubmit={async () => undefined} />),
      renderToStaticMarkup(<GroupDialog groups={[]} sessions={[]} now={NOW} onCancel={noop} onSubmit={async () => undefined} />),
      renderToStaticMarkup(<BoardFilter filter={EMPTY_FILTER} options={filterOptions([], NOW)} shown={0} total={0} onChange={noop} />),
      renderToStaticMarkup(<PromptComposer sessionId="s1" />),
      renderToStaticMarkup(<ModeSelect sessionId="s1" mode="plan" title="t" />),
    ];
    for (const html of fields) {
      const controls = html.match(/<(input|select|textarea)(?![^>]*type="(checkbox|radio)")[^>]*>/g) ?? [];
      expect(controls.length).toBeGreaterThan(0);
      for (const control of controls) expect(control).toContain("border-input");
    }
    expect(renderToStaticMarkup(<Switch checked={false} onCheckedChange={noop} />)).toContain("border-input");
  });
});
