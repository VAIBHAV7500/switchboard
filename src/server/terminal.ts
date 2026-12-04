/** A PTY running a tmux client (Bun.spawn with `terminal`), wrapped so callers never touch the subprocess. */

export interface TerminalHandle {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Detach the tmux client (SIGHUP); its grouped session is destroyed by `destroy-unattached`. */
  close(): void;
}

export interface OpenTerminalOptions {
  argv: string[];
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData(bytes: Uint8Array): void;
  /** Called exactly once, when the tmux client exits. */
  onExit(code: number | null): void;
}

export type OpenTerminal = (o: OpenTerminalOptions) => TerminalHandle;

export const openTerminal: OpenTerminal = (o) => {
  let exited = false;
  const proc = Bun.spawn(o.argv, {
    env: o.env,
    terminal: { cols: o.cols, rows: o.rows, name: "xterm-256color", data: (_t, bytes) => o.onData(bytes) },
  });
  void proc.exited.then((code) => {
    exited = true;
    o.onExit(code);
  });
  return {
    write: (data) => {
      if (!exited) proc.terminal?.write(data);
    },
    resize: (cols, rows) => {
      if (!exited) proc.terminal?.resize(cols, rows);
    },
    close: () => {
      if (!exited) proc.kill("SIGHUP");
    },
  };
};
