import { useMediaQuery } from "../hooks/useMediaQuery";
import { WIDE_QUERY } from "../lib/session-tabs";
import { Modal } from "./Modal";
import { SessionView, type SessionViewProps } from "./session/SessionView";

/**
 * A session over the board: triage (approve, read, open the terminal) without leaving it. From 1280px a right pane
 * keeps what it made (Artifacts), its progress and its details in view beside Activity or the terminal.
 */
export function SessionModal(p: SessionViewProps & { onClose(): void }) {
  const wide = useMediaQuery(WIDE_QUERY);
  return (
    <Modal describedBy="panel-subtitle" onClose={p.onClose}>
      <SessionView layout="modal" wide={wide} {...p} />
    </Modal>
  );
}
