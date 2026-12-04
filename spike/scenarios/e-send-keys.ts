/** Scenario (e): can tmux send-keys paste literal text and artifact references into the Claude input safely? */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getString } from "../plugin/scripts/lib";
import {
  buildResult, capture, check, countEvents, eventsFor, FLAG_DIR, killSession, paneText, panePath, sendKey,
  sendLiteral, startClaude, submitPrompt, tmux, waitFor, type ScenarioContext, type Session,
} from "../harness";
import type { Check, ScenarioResult } from "../types";

const TITLE = "send-keys into the Claude input box";
const PASTE = "sbspike-paste 'single' \"double\" $HOME `tick` 50% done";
const normalize = (t: string) => t.replace(/\s+/g, " ");

const prompts = (s: Session) =>
  eventsFor(s).filter((e) => e.event === "UserPromptSubmit").map((e) => getString(e.payload, ["prompt"]) ?? "");

async function clearInput(s: Session, marker: string): Promise<void> {
  sendKey(s, "C-u");
  await Bun.sleep(300);
  if (paneText(s).includes(marker)) tmux("send-keys", "-t", s.name, "-N", "200", "BSpace");
  await Bun.sleep(300);
}

async function checkLiteral(s: Session): Promise<Check> {
  const before = countEvents(s, "UserPromptSubmit");
  sendLiteral(s, PASTE);
  await Bun.sleep(1500);
  const visible = normalize(capture(s, "e1-typed")).includes(normalize(PASTE));
  await Bun.sleep(1500);
  const submitted = countEvents(s, "UserPromptSubmit") > before;
  await clearInput(s, "sbspike-paste");
  return check("e1", "Literal text (quotes, $, backticks, %) arrives verbatim and is not submitted", visible && !submitted,
    `visibleVerbatim=${visible}; autoSubmitted=${submitted}`, [panePath(s, "e1-typed")]);
}

async function checkArtifactRef(s: Session): Promise<Check> {
  const file = join(FLAG_DIR, "artifact.md");
  writeFileSync(file, "# sbspike artifact\n\nhello\n");
  const ref = `@${file}`;
  const before = countEvents(s, "UserPromptSubmit");
  sendLiteral(s, `${ref} please summarise`);
  await Bun.sleep(1500);
  capture(s, "e2-typed");
  sendKey(s, "Enter");
  let found = await waitFor(() => prompts(s)[before], { timeoutMs: 8000 });
  let enters = 1;
  if (found === undefined) {
    sendKey(s, "Enter");
    enters = 2;
    found = await waitFor(() => prompts(s)[before], { timeoutMs: 10_000 });
  }
  await Bun.sleep(3000);
  sendKey(s, "Escape");
  await Bun.sleep(1500);
  return check("e2", "An @path reference survives the file picker and is submitted intact", found === undefined ? null : found.includes(ref),
    `submitted prompt=${JSON.stringify(found ?? null)}; Enter presses needed=${enters}`, [panePath(s, "e2-typed")]);
}

async function checkQueue(s: Session): Promise<Check> {
  await submitPrompt(s, "Count from 1 to 40, one number per line.");
  await Bun.sleep(400);
  await submitPrompt(s, "queued-text");
  const queued = await waitFor(() => (prompts(s).some((p) => p.includes("queued-text")) ? true : undefined), { timeoutMs: 90_000 });
  capture(s, "e3-final");
  return check("e3", "Text sent while Claude is busy is queued (not dropped)", queued === true,
    `queued prompt submitted=${queued === true}`, [panePath(s, "e3-final")]);
}

export async function run(ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  const s = await startClaude({ id: "e", runDir: ctx.runDir, settingsFile: ctx.settings.cmd });
  try {
    const checks = [await checkLiteral(s), await checkArtifactRef(s), await checkQueue(s)];
    const result = buildResult(ctx, "e", TITLE, started, checks, ["e1", "e2"], "");
    const enterNote = checks[1]?.observed.includes("needed=2") ? "an @path needs a second Enter (file picker)" : "a single Enter submits";
    result.decision = `send-to-session via 'send-keys -l' (no Enter; user confirms): ${result.verdict}; ${enterNote}; never embed newlines.`;
    return result;
  } finally {
    killSession(s);
  }
}
