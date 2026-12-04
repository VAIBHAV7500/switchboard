import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Dashboard } from "../../web/components/Dashboard";
import { AppErrorBoundary } from "../../web/components/AppErrorBoundary";
import { approvalResultClearDelay, visibleApprovalResult, questionFormForApproval } from "../../web/components/ApprovalSection";
import { modeFailedText } from "../../web/components/ModeSelect";
import { canApplyTurnDetails, turnsForSession } from "../../web/components/session/ActivitySection";
import { CopyButton, copyButton } from "../../web/components/session/DetailsSection";
import { sendInput, setMode } from "../../web/lib/api";
import { sendFailedText } from "../../web/components/session/PromptComposer";
import { snapshotRetryDelay } from "../../web/hooks/useSessions";
import { transitionSeed } from "../../web/lib/session-transitions";
import { session } from "../helpers";

describe("dashboard behavior", () => {
  test("folder copy keeps the same component type across renders", () => {
    const first = copyButton("/folder", "folder path", () => {});
    const next = copyButton("/folder", "folder path", () => {});
    expect(first.type).toBe(CopyButton);
    expect(next.type).toBe(first.type);
  });

  test("failed first snapshot retries until success or cancellation", () => {
    expect(snapshotRetryDelay(false, false)).toBe(5000);
    expect(snapshotRetryDelay(false, true)).toBeUndefined();
    expect(snapshotRetryDelay(true, false)).toBeUndefined();
    expect(snapshotRetryDelay("signed-out", false)).toBeUndefined();
  });

  test("old approval result cannot reappear after another request", () => {
    const result = { id: "a1", ok: true, text: "Approved" };
    expect(visibleApprovalResult(result, "a1", "a1")).toBe(result);
    expect(visibleApprovalResult(result, "a1", undefined)).toBe(result);
    expect(visibleApprovalResult(result, "a2", "a2")).toBeUndefined();
    expect(visibleApprovalResult(result, "a2", undefined)).toBeUndefined();
    expect(visibleApprovalResult(undefined, "a1", undefined)).toBeUndefined();
  });

  test("approval results clear five seconds after their request is no longer current", () => {
    const failed = { id: "a1", ok: false, text: "Not sent" };
    const success = { id: "a1", ok: true, text: "Approved" };
    expect(approvalResultClearDelay(failed, "a1")).toBeUndefined();
    expect(approvalResultClearDelay(failed, undefined)).toBe(5000);
    expect(approvalResultClearDelay(failed, "a2")).toBe(5000);
    expect(approvalResultClearDelay(success, "a1")).toBeUndefined();
    expect(approvalResultClearDelay(success, undefined)).toBe(5000);
  });

  test("turn filter state is keyed to the session", () => {
    const props = { turns: [], details: { replies: {}, said: {}, errors: {}, agents: {} }, canLoadMore: false };
    const first = turnsForSession("session-a", props);
    expect(turnsForSession("session-a", props).key).toBe(first.key);
    expect(turnsForSession("session-b", props).key).not.toBe(first.key);
  });

  test("question selections are keyed to the approval", () => {
    const props = { questions: [], busy: false, onAnswer: () => {}, onDecline: () => {} };
    const first = questionFormForApproval("a1", props);
    expect(questionFormForApproval("a1", props).key).toBe(first.key);
    expect(questionFormForApproval("a2", props).key).not.toBe(first.key);
  });

  test("an empty completed snapshot seeds before the first session arrives", () => {
    expect(transitionSeed(false, false, []).seeded).toBe(false);
    const initial = transitionSeed(false, true, []);
    expect(initial.seeded).toBe(true);
    expect(initial.statuses?.size).toBe(0);
    const next = transitionSeed(initial.seeded, true, [session()]);
    expect(next.statuses).toBeUndefined();
  });

  test("an earlier stopped replies request cannot overwrite a newer one", () => {
    expect(canApplyTurnDetails(false, "s", "s")).toBe(true);
    expect(canApplyTurnDetails(true, "s", "s")).toBe(false);
    expect(canApplyTurnDetails(false, "s", "other")).toBe(false);
  });

  test("render failure shows an alert with a reload button", () => {
    const boundary = new AppErrorBoundary({ children: <p>Dashboard</p> });
    expect(renderToStaticMarkup(boundary.render())).toContain("Dashboard");
    boundary.state = AppErrorBoundary.getDerivedStateFromError();
    const fallback = renderToStaticMarkup(boundary.render());
    expect(fallback).toContain('role="alert"');
    expect(fallback).toContain("Something went wrong.");
    expect(fallback).toContain(">Reload</button>");
  });

  test("server refusal text reaches send and mode error messages", async () => {
    const reason = "The terminal has a prompt on screen";
    const refuse = async () => Response.json({ error: reason }, { status: 409 });
    for (const operation of [() => sendInput("s", "hi", [], refuse), () => setMode("s", "plan", refuse)]) {
      try {
        await operation();
        throw new Error("expected a refusal");
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        const message = (err as Error).message;
        expect(message).toBe(reason);
        expect(sendFailedText(message, false)).toContain(reason);
        expect(modeFailedText(message)).toContain(reason);
      }
    }
  });
});


test("empty dashboard shows loading and retry messages until the snapshot succeeds", () => {
  const props = { sessions: [], now: Date.now(), connection: "live" as const, alertsEnabled: false, alertPermission: "default" as const, onToggleAlerts: () => {}, onNewSession: () => {}, onOpen: () => {}, announcement: "" };
  const loading = renderToStaticMarkup(<Dashboard {...props} snapshotLoaded={false} />);
  expect(loading).toContain("Loading sessions…");
  expect(loading).not.toContain("sb install");
  const retrying = renderToStaticMarkup(<Dashboard {...props} snapshotLoaded={false} snapshotFailed />);
  expect(retrying).toContain("Could not load sessions. Retrying…");
  expect(retrying).not.toContain("sb install");
  expect(renderToStaticMarkup(<Dashboard {...props} snapshotLoaded />)).toContain("sb install");
});
