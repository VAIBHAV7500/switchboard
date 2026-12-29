import { randomBytes } from "node:crypto";
export { SWITCHBOARD_OPENCODE_PLUGIN_VERSION, home, write } from "./spool";
import { write } from "./spool";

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
      const emit = (event: "show" | "detach", session: string, reason?: "start" | "route" | "heartbeat") => write(
        { event, session_id: session, tui_id: tuiId, generation: ++generation, ...(event === "show" ? { cwd: process.cwd(), reason } : {}) },
        { kind: "binding", pid: process.pid, ...(tmux ? { tmux } : {}) },
      );
      const update = () => {
        try {
          const route = ctx.ui.router.current();
          const next = route.type === "session" ? route.sessionID : undefined;
          if (next === current) {
            if (current && Date.now() - lastShow >= 30_000) { emit("show", current, "heartbeat"); lastShow = Date.now(); }
            return;
          }
          const previous = current;
          if (current) emit("detach", current);
          current = next;
          if (current) { emit("show", current, generation === 0 && !previous ? "start" : "route"); lastShow = Date.now(); }
        } catch { /* A transient router failure is not a detach. */ }
      };
      update();
      const timer = setInterval(update, 250);
      return () => { try { clearInterval(timer); if (current) emit("detach", current); } catch { /* best effort */ } };
    } catch { return () => {}; }
  },
};
