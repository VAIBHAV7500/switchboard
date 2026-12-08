import { expect, test } from "bun:test";
import { join } from "node:path";
import { ANSWER_MAX as HOOK_ANSWER_MAX, DENY_NOTE_MAX as HOOK_DENY_NOTE_MAX, output, readDecision, waitingLine } from "../../plugin-marketplace/sb/scripts/sb-approve";
import * as coreLimits from "../../src/core/approval";
import * as hookLimits from "../../plugin-marketplace/sb/scripts/sb-approve";
import { DENY_NOTE_MAX } from "../../src/core/approval";
import { ANSWER_MAX } from "../../src/core/questions";
import type { SpoolRecord } from "../../src/core/types";
import { applyApprovalRecord, decideApproval } from "../../src/server/approvals";
import { createStore, migrate, openDb } from "../../src/server/db";
import { tmp } from "../helpers";

test("server decisions survive the hook decision protocol", () => {
  const suggestion = { type: "addRules", behavior: "allow", destination: "projectSettings", rules: [{ toolName: "Bash", ruleContent: "npm test" }] };
  const question = { questions: [{ question: "Which?", options: [{ label: "A" }] }] };
  expect(HOOK_ANSWER_MAX).toBe(ANSWER_MAX);
  expect(HOOK_DENY_NOTE_MAX).toBe(DENY_NOTE_MAX);
  const cases = [
    { tool: "Bash", input: {}, decision: "allow", options: {}, expected: { behavior: "allow" } },
    { tool: "Bash", input: {}, decision: "deny", options: {}, expected: { behavior: "deny", message: "Denied from Switchboard by the user." } },
    ...["x", "x".repeat(DENY_NOTE_MAX)].map((message) => ({ tool: "Bash", input: {}, decision: "deny", options: { message }, expected: { behavior: "deny", message } })),
    { tool: "Bash", input: {}, decision: "allow", options: { suggestion: 0 }, expected: { behavior: "allow", updatedPermissions: [{ ...suggestion, destination: "session" }] } },
    { tool: "AskUserQuestion", input: question, decision: "answer", answers: ["A"], options: {}, expected: { behavior: "allow", updatedInput: { ...question, answers: { "Which?": "A" } } } },
    { tool: "AskUserQuestion", input: question, decision: "answer", answers: ["x".repeat(ANSWER_MAX)], options: {}, expected: { behavior: "allow", updatedInput: { ...question, answers: { "Which?": "x".repeat(ANSWER_MAX) } } } },
    ...(["default", "acceptEdits"] as const).map((mode) => ({ tool: "ExitPlanMode", input: { plan: "Do it" }, decision: "allow", options: { mode }, expected: { behavior: "allow", updatedInput: { plan: "Do it" }, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] } })),
    { tool: "ExitPlanMode", input: { plan: "Do it" }, decision: "deny", options: {}, expected: { behavior: "deny", message: "Keep planning: the user wants changes to the plan before you start." } },
    { tool: "ExitPlanMode", input: { plan: "Do it" }, decision: "deny", options: { message: "Revise" }, expected: { behavior: "deny", message: "Revise" } },
    { tool: "ExitPlanMode", input: { plan: "Do it" }, decision: "allow", options: { mode: "acceptEdits" as const }, expected: { behavior: "allow", updatedInput: { plan: "Do it" }, updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } },
  ];
  for (const c of cases) {
    const dir = tmp("protocol-");
    const db = openDb(join(dir, "db"));
    migrate(db);
    const store = createStore(db);
    const line = waitingLine({ id: "0123456789abcdef", sessionId: "session-1", toolName: c.tool, toolInput: c.input, cwd: "/", waitUntil: "2027-01-01T00:10:00.000Z", permissionSuggestions: [suggestion] }, "2027-01-01T00:00:00.000Z", {});
    const record = JSON.parse(line) as SpoolRecord;
    expect(applyApprovalRecord(store, record)).toBeDefined();
    const result = decideApproval({ store, dir, nowMs: Date.parse("2027-01-01T00:00:30.000Z") }, "0123456789abcdef", c.decision, "answers" in c ? c.answers : undefined, "web", c.options);
    expect(result.ok).toBe(true);
    const delivery = readDecision(join(dir, "0123456789abcdef.json"));
    expect(delivery).toBeDefined();
    const sent = (record.payload as { permission_suggestions?: unknown[] }).permission_suggestions;
    const rendered = output(delivery!.behavior === "none" ? "resolved" : delivery!.behavior, c.tool, c.input, delivery!.answers, delivery!.message, delivery!.permissions, sent);
    expect(JSON.parse(rendered!).hookSpecificOutput.decision).toEqual(c.expected);
    db.close();
  }
});


test("permission suggestion limits match throughout the hook and server protocol", () => {
  for (const name of ["PERMISSION_RULES_MAX", "PERMISSION_TOOL_NAME_MAX", "PERMISSION_RULE_CONTENT_MAX", "PERMISSION_SUGGESTIONS_MAX"] as const) {
    expect(hookLimits[name]).toBe(coreLimits[name]);
  }
  const suggestion = (rules: Array<{ toolName: string; ruleContent?: string }>) => ({ type: "addRules", behavior: "allow", destination: "projectSettings", rules });
  const rule = { toolName: "Bash", ruleContent: "npm test" };
  const cases = [
    { items: [suggestion(Array(8).fill(rule))], accepted: 1 },
    { items: [suggestion(Array(9).fill(rule))], accepted: 0 },
    { items: [suggestion([{ toolName: "x".repeat(200) }])], accepted: 1 },
    { items: [suggestion([{ toolName: "x".repeat(201) }])], accepted: 0 },
    { items: [suggestion([{ toolName: "Bash", ruleContent: "x".repeat(1000) }])], accepted: 1 },
    { items: [suggestion([{ toolName: "Bash", ruleContent: "x".repeat(1001) }])], accepted: 0 },
    { items: Array.from({ length: 4 }, (_, i) => suggestion([{ toolName: `Tool${i}` }])), accepted: 4 },
    { items: Array.from({ length: 5 }, (_, i) => suggestion([{ toolName: `Tool${i}` }])), accepted: 4 },
  ];
  for (const c of cases) {
    // Test each accepted suggestion through delivery, and the first rejected index.
    for (let index = 0; index <= c.accepted; index++) {
      const dir = tmp("protocol-limits-");
      const db = openDb(join(dir, "db"));
      migrate(db);
      const store = createStore(db);
      const line = waitingLine({ id: "0123456789abcdef", sessionId: "session-1", toolName: "Bash", toolInput: {}, cwd: "/", waitUntil: "2027-01-01T00:10:00.000Z", permissionSuggestions: c.items }, "2027-01-01T00:00:00.000Z", {});
      const record = JSON.parse(line) as SpoolRecord;
      const sent = (record.payload as { permission_suggestions?: unknown[] }).permission_suggestions;
      expect(sent?.length ?? 0).toBe(c.accepted);
      expect(applyApprovalRecord(store, record)?.suggestions?.length ?? 0).toBe(c.accepted);
      const result = decideApproval({ store, dir, nowMs: Date.parse("2027-01-01T00:00:30.000Z") }, "0123456789abcdef", "allow", undefined, "web", { suggestion: index });
      expect(result.ok).toBe(index < c.accepted);
      if (result.ok) {
        const delivery = readDecision(join(dir, "0123456789abcdef.json"));
        expect(delivery).toBeDefined();
        const rendered = output("allow", "Bash", {}, delivery!.answers, delivery!.message, delivery!.permissions, sent);
        expect(JSON.parse(rendered!).hookSpecificOutput.decision).toEqual({ behavior: "allow", updatedPermissions: [{ ...c.items[index], destination: "session" }] });
      }
      db.close();
    }
    // A malformed or oversized spool record must be filtered independently by the server.
    const dir = tmp("protocol-server-limits-");
    const db = openDb(join(dir, "db"));
    migrate(db);
    const store = createStore(db);
    const record = JSON.parse(waitingLine({ id: "0123456789abcdef", sessionId: "session-1", toolName: "Bash", toolInput: {}, cwd: "/", waitUntil: "2027-01-01T00:10:00.000Z" }, "2027-01-01T00:00:00.000Z", {})) as SpoolRecord;
    (record.payload as { permission_suggestions?: unknown[] }).permission_suggestions = c.items;
    expect(applyApprovalRecord(store, record)?.suggestions?.length ?? 0).toBe(c.accepted);
    db.close();
  }
});
