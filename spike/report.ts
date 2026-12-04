#!/usr/bin/env bun
/**
 * bun spike/report.ts [runDir]   (default: latest spike/out/run-*)
 * Writes docs/spike-report.md and sanitized fixtures under fixtures/claude-code/<version>/.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { getPath, getString } from "./plugin/scripts/lib";
import { decisionOutput } from "./plugin/scripts/permission-hook";
import { readEvents, run, sanitize, SPIKE_DIR } from "./harness";
import type { CapturedEvent, Item, ScenarioResult } from "./types";

const ROOT = join(SPIKE_DIR, "..");
const REPORT_PATH = join(ROOT, "docs", "spike-report.md");

const QUESTIONS: Record<Item, string> = {
  a: "Can hooks map session_id ↔ tmux pane ↔ claude PID?",
  b: "Can an external UI answer PermissionRequest, and how does the dialog behave?",
  c: "Which hook transport (http/command) is silent, fast and env-aware?",
  d: "What cost/context/quota data does the statusline expose, at what scope?",
  e: "Can send-keys paste literal text and artifact references safely?",
  f: "Is ttyd + tmux loopback-only, writable, origin-checked and size-safe?",
  g: "Can hooks and the statusline ship as a plugin?",
};

const OPEN_QUESTION: Record<Item, string> = {
  a: "Is TMUX_PANE (and the parent PID) visible to command hooks?",
  b: "Does the terminal permission dialog render while a PermissionRequest hook is pending; what happens on timeout?",
  c: "Does an unreachable HTTP hook surface error noise? (HTTP vs command shim)",
  d: "Are statusline rate_limits account-wide or per-session, and present on this plan?",
  e: "Should send-to-session paste only, or also press Enter?",
  f: "Risk: browser attach resizes the native tmux client / localhost attack surface",
  g: "Can hooks + /share ship as a plugin; can a plugin provide the statusline?",
};

function latestRunDir(): string {
  const out = join(SPIKE_DIR, "out");
  const runs = existsSync(out) ? readdirSync(out).filter((dir) => dir.startsWith("run-")).sort() : [];
  const last = runs.at(-1);
  if (!last) throw new Error("no spike runs found under spike/out");
  return join(out, last);
}

function loadResults(runDir: string): ScenarioResult[] {
  const dir = join(runDir, "results");
  return readdirSync(dir).filter((file) => file.endsWith(".json")).sort()
    .map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")) as ScenarioResult);
}

const firstLine = (cmd: string[]) => run(cmd).stdout.trim().split("\n")[0] ?? "unknown";
const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
const mark = (passed: boolean | null) => (passed === true ? "✓" : passed === false ? "✗" : "?");

function resultRow(r: ScenarioResult, runRel: string): string {
  const obs = r.checks.map((c) => `${c.id} ${mark(c.passed)} ${c.observed}`).join("<br>");
  const evidence = [...new Set(r.checks.flatMap((c) => c.evidence ?? []))].map((e) => `\`${runRel}/${e}\``).join(" ");
  return `| ${r.item} | ${cell(QUESTIONS[r.item])} | **${r.verdict}** | ${cell(obs)} | ${evidence || "—"} |`;
}

function renderReport(results: ScenarioResult[], runDir: string, fixtures: string[]): string {
  const runRel = relative(ROOT, runDir);
  const lines = [
    "# Integration Spike — Report",
    "",
    `- **Generated**: ${new Date().toISOString()}`,
    `- **Claude Code**: ${results[0]?.claudeVersion ?? "unknown"} · **tmux**: ${firstLine(["tmux", "-V"])} · **ttyd**: ${firstLine(["ttyd", "--version"])} · **bun**: ${Bun.version}`,
    `- **Run dir** (gitignored): \`${runRel}\``,
    "",
    "## Results",
    "",
    "| Item | Question | Verdict | Key observations | Evidence |",
    "|---|---|---|---|---|",
    ...results.map((r) => resultRow(r, runRel)),
    "",
    "## Implementation decisions",
    "",
    ...results.map((r) => `- **(${r.item}) ${r.title}**: ${r.decision}`),
    "",
    "## Open questions and outcomes",
    "",
    ...results.map((r) => `- [ ] Open question "${OPEN_QUESTION[r.item]}" → ${r.verdict}: ${r.decision}`),
    "",
    "## Fixtures written",
    "",
    ...fixtures.map((f) => `- \`${f}\``),
    "",
    "## Manual checks",
    "",
    "- [ ] Browser check of ttyd against a Claude session (`bun spike/run.ts f-manual`): colours, redraw, input",
    `- [ ] Review \`${runRel}/panes/b-wait-*.txt\` and confirm the automated dialog flags`,
    "- [ ] `~/.claude/settings.json` unchanged (shasum before/after)",
    "",
    "## Conclusions",
    "",
    "_To be completed after manual review._",
    "",
  ];
  return sanitize(lines.join("\n"));
}

function isFixtureCandidate(e: CapturedEvent, seen: Set<string>): boolean {
  if (e.parseError || e.source === "permission-hook" || seen.has(e.event)) return false;
  if (e.event === "unknown" || e.event === "Bench") return false;
  return getString(e.payload, ["session_id"]) !== "bench";
}

function writeFixtures(runDir: string, version: string): string[] {
  const dir = join(ROOT, "fixtures", "claude-code", version);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const write = (name: string, value: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, sanitize(JSON.stringify(value, null, 2)) + "\n");
    written.push(relative(ROOT, path));
  };
  const seen = new Set<string>();
  for (const e of [...readEvents(runDir), ...readEvents(runDir, "http.jsonl")]) {
    if (!isFixtureCandidate(e, seen)) continue;
    seen.add(e.event);
    write(`${e.event}.json`, e.payload);
  }
  const perm = readEvents(runDir).find((e) => e.event === "perm_hook_start");
  if (perm) write("PermissionRequest.json", perm.payload);
  const status = readEvents(runDir, "statusline.jsonl").filter((e) => !e.parseError);
  const sample = status.find((e) => getPath(e.payload, ["rate_limits"]) !== undefined) ?? status.at(-1);
  if (sample) write("statusline.json", sample.payload);
  const http = readEvents(runDir, "http.jsonl").find((e) => e.headers?.["x-tmux-pane"] !== undefined);
  if (http) write("http-headers.json", http.headers);
  write("permission-allow.stdout.json", decisionOutput("allow"));
  return written;
}

function main(): void {
  const runDir = process.argv[2] ?? latestRunDir();
  const results = loadResults(runDir);
  if (results.length === 0) throw new Error(`no results in ${runDir}/results`);
  const fixtures = writeFixtures(runDir, results[0]?.claudeVersion ?? "unknown");
  mkdirSync(join(ROOT, "docs"), { recursive: true });
  writeFileSync(REPORT_PATH, renderReport(results, runDir, fixtures));
  console.log(`wrote ${relative(ROOT, REPORT_PATH)} and ${fixtures.length} fixtures`);
}

main();
