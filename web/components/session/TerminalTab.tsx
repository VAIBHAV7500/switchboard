import type { SessionState } from "../../../src/core/types";
import { terminalAvailability } from "../../lib/view";
import { TerminalView } from "../TerminalView";
import { descriptorFor } from "../../../src/core/harnesses";
import { canResume, useHarnesses } from "../../lib/harnesses";

/**
 * The Terminal section. The live client mounts only while the section is shown: a hidden terminal would be
 * sized to nothing, and in fit mode that would shrink the tmux window. Leaving the section disconnects.
 */
export function TerminalTab({ session: s, shown }: { session: SessionState; shown: boolean }) {
  const terminal = terminalAvailability(s);
  const harnesses = useHarnesses();
  const availability = terminal === "resume" && !canResume(s, harnesses) ? "none" : terminal;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-terminal-section={availability}>
      {availability === "open" && shown ? <TerminalView target={{ kind: "session", id: s.sessionId }} label={s.project || "session"} /> : null}
      {availability === "open" && !shown ? <p className="text-sm text-muted-foreground">Opens tmux pane {s.tmuxPane} here. Your own terminal keeps its active pane; the last-used terminal sets the window size.</p> : null}
      {availability === "not-tmux" ? (
        <p className="text-sm text-muted-foreground">
          Not running in tmux, so it can&apos;t be opened here. Start sessions with <code className="font-mono">sb new &lt;name&gt;</code> or New session.
        </p>
      ) : null}
      {availability === "resume" ? (
        <p className="text-sm text-muted-foreground">
          Resume in tmux continues this conversation with {descriptorFor(s).label} in <span className="font-mono break-all">{s.cwd}</span>, inside tmux.
        </p>
      ) : null}
      {availability === "none" ? <p className="text-sm text-muted-foreground">This session can&apos;t be reopened.</p> : null}
    </div>
  );
}
