import type { SessionState } from "../core/types";
import { adapterFor } from "../harness/registry";
import type { Store } from "./db";
import { currentBinding } from "./ingest";
import { realProbe } from "./liveness";
import type { TermTarget, Ctx } from "./http";
import { captureCommand, checkSocket, enterCommand, imagesInInputBox, isPaneId, promptInputCommands, type InputAttachment } from "./tmux";

type InputDeps = { terminal: Pick<NonNullable<Ctx["deps"]["terminal"]>, "run" | "uid"> };
type Problem = { ok: false; status: number; error: string };

/** Resolve one live session to its tmux target, independent of HTTP. */
export function resolveSessionTarget(session: SessionState | undefined, id: string): { ok: true; target: TermTarget } | Problem {
  if (!session) return { ok: false, status: 404, error: "not found" };
  if (session.status === "ended") return { ok: false, status: 409, error: "the session has ended" };
  if (!session.tmuxPane || !session.tmuxSocket) return { ok: false, status: 409, error: "the session is not running in tmux" };
  return { ok: true, target: { sock: session.tmuxSocket, pane: session.tmuxPane, label: id } };
}

/** Read a session screen for chat using the same target resolution. */
export function readScreen(deps: InputDeps, session: SessionState): { ok: true; text: string } | { ok: false; error: string } {
  const target = resolveSessionTarget(session, session.sessionId);
  if (!target.ok || !isPaneId(target.target.pane)) return { ok: false, error: "This session isn’t running in tmux, so its screen can’t be read." };
  if (!checkSocket(target.target.sock, deps.terminal.uid).ok) return { ok: false, error: "The session’s tmux socket is unavailable or invalid." };
  const result = deps.terminal.run(captureCommand(target.target.sock, target.target.pane));
  return result.code === 0 ? { ok: true, text: result.stdout } : { ok: false, error: "Could not read the session’s screen from tmux." };
}

/** Pending sends by tmux target; a rejected send must not prevent the next one. */
const inputQueues = new Map<string, Promise<void>>();

/** Type into a session using the same terminal guards as the dashboard. */
export async function typeMessage(deps: { store: Store; terminal: Pick<NonNullable<Ctx["deps"]["terminal"]>, "run" | "uid">; waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> }, id: string, text: string, attachments: InputAttachment[] = []): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const initial = deps.store.getSession(id);
  const resolved = resolveSessionTarget(initial, id);
  if (!resolved.ok) return resolved;
  const binding = initial?.binding;
  const target = resolved.target;
  const key = `${target.sock}\n${target.pane}`;
  const previous = inputQueues.get(key) ?? Promise.resolve();
  const result = previous.then(() => typeMessageInTarget(deps, id, text, attachments, target, binding));
  const tail = result.then(() => {}, () => {});
  inputQueues.set(key, tail);
  void tail.then(() => { if (inputQueues.get(key) === tail) inputQueues.delete(key); });
  return result;
}

async function typeMessageInTarget(deps: { store: Store; terminal: Pick<NonNullable<Ctx["deps"]["terminal"]>, "run" | "uid">; waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> }, id: string, text: string, attachments: InputAttachment[], target: TermTarget, binding: SessionState["binding"]): Promise<{ ok: true } | Problem> {
  const resolved = resolveSessionTarget(deps.store.getSession(id), id);
  if (!resolved.ok) return resolved;
  const current = deps.store.getSession(id);
  if (binding && (current?.binding?.tuiId !== binding.tuiId || current.binding.generation !== binding.generation)) return { ok: false, status: 409, error: "the session binding changed; send again" };
  if (resolved.target.sock !== target.sock || resolved.target.pane !== target.pane) return { ok: false, status: 409, error: "the session's tmux target changed; send again" };
  if (!isPaneId(target.pane)) return { ok: false, status: 400, error: "invalid tmux pane" };
  const sock = checkSocket(target.sock, deps.terminal.uid);
  if (!sock.ok) return { ok: false, status: 409, error: `tmux socket rejected (${sock.reason})` };
  const guard = typingProblem(deps, id, target);
  if (guard) return { ok: false, ...guard };
  const imageCount = attachments.filter((a) => a.image).length;
  const baseline = imageCount ? imagesInInputBox(deps.terminal.run(captureCommand(target.sock, target.pane)).stdout) ?? 0 : 0;
  for (const command of promptInputCommands(target.sock, target.pane, text, attachments)) {
    const r = deps.terminal.run(command.args, command.input);
    if (r.code !== 0) return { ok: false, status: 502, error: `could not type into the session (${r.stderr.trim() || `tmux exit ${r.code}`})` };
  }
  if (imageCount) {
    const deadline = Date.now() + (deps.waitMs ?? 5000);
    while (Date.now() < deadline) {
      await (deps.sleep ?? Bun.sleep)(Math.min(deps.pollMs ?? 50, Math.max(0, deadline - Date.now())));
      const screen = deps.terminal.run(captureCommand(target.sock, target.pane));
      if (screen.code === 0 && (imagesInInputBox(screen.stdout) ?? -1) >= baseline + imageCount) break;
    }
  }
  if (binding) {
    const latest = deps.store.getSession(id);
    if (latest?.binding?.tuiId !== binding.tuiId || latest.binding.generation !== binding.generation) return { ok: false, status: 409, error: "the session binding changed; send again" };
    const finalGuard = typingProblem(deps, id, target);
    if (finalGuard) return { ok: false, ...finalGuard };
  }
  const result = deps.terminal.run(enterCommand(target.sock, target.pane));
  if (result.code !== 0) return { ok: false, status: 502, error: `could not type into the session (${result.stderr.trim() || `tmux exit ${result.code}`})` };
  return { ok: true };
}

export function typingProblem(deps: { store: Store; terminal: Pick<NonNullable<Ctx["deps"]["terminal"]>, "run" | "uid"> }, id: string, target: TermTarget): { status: number; error: string } | undefined {
  const session = deps.store.getSession(id);
  if (session?.harness === "opencode" && (!currentBinding(deps.store, session) || !session.pid || !realProbe.alive(session.pid) || (session.pidStartedAt && realProbe.startTime(session.pid) !== session.pidStartedAt) || session.tmuxSocket !== target.sock || session.tmuxPane !== target.pane)) return { status: 409, error: "the session has no current live terminal binding" };
  if (session?.status === "needs_approval") return { status: 409, error: "the session is showing an approval prompt; answer it first" };
  const run = deps.terminal.run;
  const mode = run(["-S", target.sock, "display-message", "-p", "-t", target.pane, "#{pane_in_mode}"]);
  if (mode.code !== 0) return { status: 502, error: "tmux could not inspect the pane" };
  if (mode.stdout.trim() !== "0") return { status: 409, error: "the pane is in copy mode: leave it (q) and send again" };
  const screen = run(captureCommand(target.sock, target.pane));
  if (screen.code !== 0) return { status: 502, error: "tmux could not read the pane" };
  if (adapterFor(session).terminal.dialogRe.test(screen.stdout.split("\n").filter((line) => line.trim()).slice(-20).join("\n"))) return { status: 409, error: "the session is showing a prompt; answer it first" };
}

