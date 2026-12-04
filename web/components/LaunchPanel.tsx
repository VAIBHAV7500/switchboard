import type { LaunchResult } from "../lib/api";
import { DialogHeader, Modal } from "./Modal";
import { TerminalView } from "./TerminalView";

interface Props {
  launch: LaunchResult;
  onClose(): void;
}

/**
 * A session Switchboard just started, before its first hook arrives. Claude fires no hooks until the
 * folder is trusted, so the terminal opens right away by launch name to let you answer that prompt.
 */
export function LaunchPanel({ launch, onClose }: Props) {
  return (
    <Modal labelledBy="launch-panel-title" onClose={onClose}>
      <DialogHeader titleId="launch-panel-title" title={launch.session} closeLabel="Close new session" onClose={onClose} />
      <div className="flex min-h-0 flex-1 flex-col gap-4 p-6">
        <p className="text-sm text-muted-foreground" data-launch-panel>
          Starting Claude in <span className="font-mono break-all">{launch.dir}</span>. The session joins the dashboard on its first event. If Claude asks whether
          you trust this folder, answer it here.
        </p>
        <TerminalView target={{ kind: "launch", name: launch.session }} label={launch.session} />
      </div>
    </Modal>
  );
}
