import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SWITCHBOARD_OPENCODE_PLUGIN_VERSION = 1;
export const home = () => process.env.SWITCHBOARD_HOME || join(homedir(), ".switchboard");
function truncate(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 2000 ? `${value.slice(0, 2000)}…[+${value.length - 2000} chars]` : value;
  if (depth >= 32) return "[max depth]";
  if (Array.isArray(value)) return value.map((item) => truncate(item, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncate(item, depth + 1)]));
  return value;
}
export function write(payload: unknown, extra: Record<string, unknown> = {}): void {
  try {
    const now = new Date();
    const dir = join(home(), "spool");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const record = { v: 1, harness: "opencode", ts: now.toISOString(), ...extra, payload: truncate(payload) };
    const line = JSON.stringify(record);
    if (Buffer.byteLength(line) <= 64 * 1024) appendFileSync(join(dir, `${now.toISOString().slice(0, 10)}.jsonl`), `${line}\n`, { mode: 0o600 });
  } catch { /* Reporting must never break OpenCode. */ }
}


interface Route { type: string; sessionID?: string }
interface Context { ui: { router: { current(): Route } } }

export default {
  id: "switchboard-tui",
  setup(ctx: Context) {
    try {
    const tuiId = randomBytes(16).toString("hex");
    let generation = 0;
    let current: string | undefined;
    let lastShow = 0;
    const tmux = process.env.TMUX && process.env.TMUX_PANE
      ? { socket: process.env.TMUX.split(",")[0], pane: process.env.TMUX_PANE } : undefined;
    const emit = (event: "show" | "detach", session: string) => write(
      { event, session_id: session, tui_id: tuiId, generation: ++generation },
      { kind: "binding", pid: process.pid, ...(tmux ? { tmux } : {}) },
    );
    const update = () => {
      try {
        const route = ctx.ui.router.current();
        const next = route.type === "session" ? route.sessionID : undefined;
        if (next === current) {
          if (current && Date.now() - lastShow >= 30_000) { emit("show", current); lastShow = Date.now(); }
          return;
        }
        if (current) emit("detach", current);
        current = next;
        if (current) { emit("show", current); lastShow = Date.now(); }
      } catch { /* A transient router failure is not a detach. */ }
    };
    update();
    const timer = setInterval(update, 250);
    return () => { try { clearInterval(timer); if (current) emit("detach", current); } catch { /* best effort */ } };
    } catch { return () => {}; }
  },
};
