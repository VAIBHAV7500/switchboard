import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { Maximize2, Minimize2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { terminalUrl, type TerminalTarget, wsProtocols } from "../lib/api";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

export type TerminalStatus = { state: "connecting" } | { state: "connected" } | { state: "closed"; reason: string };

interface Props {
  target: TerminalTarget;
  /** Used in the region's accessible name, e.g. the project. */
  label: string;
}

const FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, "Cascadia Mono", monospace';
export const BASE_FONT = 13;
/** Lines kept above the viewport. 1000 (xterm's default) fills fast in a long Claude session; 10k keeps more history scrollable without a meaningful memory cost on the GPU renderer. */
const SCROLLBACK = 10_000;
/** Browsers hide HTTP refusals of a WebSocket upgrade (409, 429, 404) behind code 1006. */
export function closeReason(code: number, reason: string, opened = true): string {
  if (reason) return reason;
  if (code === 1006) return opened ? "connection lost" : "couldn't connect (the session may have ended)";
  return `closed (${code})`;
}

function statusText(s: TerminalStatus): string {
  if (s.state === "connecting") return "Connecting…";
  if (s.state === "connected") return "Connected";
  return `Closed: ${s.reason}`;
}

type LeaveKeyEvent = Pick<KeyboardEvent, "type" | "ctrlKey" | "altKey" | "metaKey" | "code" | "key"> & { getModifierState?(key: string): boolean };

/** Ctrl+] is the way out (Claude uses Esc and Tab itself). AltGr reports Ctrl+Alt, and AltGr+key can type `]`, so Alt is excluded. */
export function isLeaveKey(e: LeaveKeyEvent): boolean {
  if (e.type !== "keydown" || !e.ctrlKey || e.altKey || e.metaKey || e.getModifierState?.("AltGraph")) return false;
  return e.code === "BracketRight" || e.key === "]";
}

/** xterm sends a bare CR for Shift+Enter (submit); Claude Code reads ESC+CR as "insert newline". */
export const NEWLINE_SEQUENCE = "\x1b\r";

/** Plain Shift+Enter, any event phase: the caller sends on keydown and swallows the rest so xterm never submits. */
export function isNewlineKey(e: Pick<KeyboardEvent, "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "key">): boolean {
  return e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
}

export interface FullscreenControl {
  active: boolean;
  onToggle(): void;
}

/** Rendered before the terminal in DOM order but shown below it, so Tab reaches Reconnect before the terminal (which keeps Tab). */
export function TerminalFooter({ status, hintId, onReconnect, fullscreen }: { status: TerminalStatus; hintId: string; onReconnect(): void; fullscreen?: FullscreenControl }) {
  return (
    <div className="order-last flex flex-wrap items-center justify-between gap-4 text-xs text-muted-foreground">
      <p id={hintId}>
        Keys go to the session. <kbd className="font-mono">Ctrl</kbd>+<kbd className="font-mono">]</kbd> leaves the terminal.
      </p>
      <div className="flex items-center gap-2">
        <p role="status" aria-live="polite" data-terminal-status={status.state}>
          {statusText(status)}
        </p>
        {status.state === "closed" ? (
          <Button size="sm" variant="outline" onClick={onReconnect} data-reconnect>
            Reconnect
          </Button>
        ) : null}
        {fullscreen ? (
          <Button size="sm" variant="ghost" onClick={fullscreen.onToggle} data-fullscreen-toggle>
            {fullscreen.active ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
            {fullscreen.active ? "Exit full screen" : "Full screen"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A live tmux client in the browser: xterm.js over the authenticated terminal WebSocket.
 * The terminal fills the section it is given (the modal's Terminal tab, or down to the page's bottom).
 * The grid fits its section; tmux's last-used terminal sets the window size.
 */
export function TerminalView({ target, label }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const focusReconnect = useRef(false);
  const hintId = useId();
  const [status, setStatus] = useState<TerminalStatus>({ state: "connecting" });
  const [attempt, setAttempt] = useState(0);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const key = target.kind === "session" ? target.id : target.name;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    // The modal (its Close) or the session page (its Board link) is where Ctrl+] sends focus.
    const panel = el.closest("[data-panel], [data-session-page]");
    setStatus({ state: "connecting" });
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const term = new Terminal({ fontFamily: FONT, fontSize: BASE_FONT, cursorBlink: !reduceMotion, scrollback: SCROLLBACK });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    // GPU renderer: the DOM renderer reflows every cell on scroll, which lags in a long session. Dispose on
    // context loss (OOM/sleep) → xterm falls back to the DOM renderer, so the terminal keeps working.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // No WebGL2 (hardware acceleration off, or the GPU is blocklisted) → stay on xterm's DOM renderer,
      // which reflows cells on scroll and lags in a long session. Warn so this is diagnosable: the fix is
      // to enable hardware acceleration in the browser (chrome://gpu should show WebGL2 as hardware accelerated).
      console.warn("Switchboard terminal: WebGL2 unavailable, using the slower DOM renderer. Enable hardware acceleration in your browser for smooth scrolling.");
    }
    term.textarea?.setAttribute("aria-describedby", hintId);
    fit.fit();
    let opened = false;
    const ws = new WebSocket(terminalUrl(location, target, term.cols, term.rows), wsProtocols());
    ws.binaryType = "arraybuffer";
    const encoder = new TextEncoder();
    const send = (data: string | Uint8Array<ArrayBuffer>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    };
    ws.onopen = () => {
      opened = true;
      setStatus({ state: "connected" });
      // Fits before the socket opens cannot be sent, so report the current grid now.
      send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      term.focus();
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") term.write(new Uint8Array(e.data as ArrayBuffer));
    };
    ws.onclose = (e) => {
      // A dead terminal swallows Tab, so a keyboard user would be stuck: hand focus to Reconnect.
      focusReconnect.current = el.contains(document.activeElement);
      setStatus({ state: "closed", reason: closeReason(e.code, e.reason, opened) });
    };
    const subscriptions = [
      term.onData((data) => send(encoder.encode(data))),
      term.onBinary((data) => send(Uint8Array.from(data, (c) => c.charCodeAt(0)))),
      term.onResize(({ cols, rows }) => send(JSON.stringify({ type: "resize", cols, rows }))),
    ];
    term.attachCustomKeyEventHandler((e) => {
      if (isNewlineKey(e)) {
        if (e.type === "keydown") send(encoder.encode(NEWLINE_SEQUENCE));
        return false;
      }
      if (!isLeaveKey(e)) return true;
      panel?.querySelector<HTMLElement>("[data-close]")?.focus();
      return false;
    });
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(el);
    return () => {
      observer.disconnect();
      for (const s of subscriptions) s.dispose();
      ws.onclose = null;
      ws.close();
      term.dispose();
      // If the focused terminal goes away but its panel stays (e.g. the session ended), keep focus inside the panel.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && panel?.isConnected) panel.querySelector<HTMLElement>("[data-close]")?.focus();
      });
    };
    // `target` is fully described by kind + key; bumping `attempt` reconnects.
  }, [target.kind, key, attempt, hintId]);

  // The Fullscreen API (not a CSS overlay): `position: fixed` is trapped by the modal's transform. Esc exits.
  useEffect(() => {
    setCanFullscreen(document.fullscreenEnabled === true);
    const sync = () => setIsFullscreen(document.fullscreenElement === root.current && root.current !== null);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      if (document.fullscreenElement === root.current) void document.exitFullscreen().catch(() => {});
    };
  }, []);

  const toggleFullscreen = () => {
    const el = root.current;
    if (!el) return;
    const done = document.fullscreenElement === el ? document.exitFullscreen() : el.requestFullscreen();
    // Keep typing into the session after the switch; a refused request just leaves things as they were.
    done.then(() => el.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.focus()).catch(() => {});
  };

  useEffect(() => {
    if (status.state !== "closed" || !focusReconnect.current) return;
    focusReconnect.current = false;
    root.current?.querySelector<HTMLElement>("[data-reconnect]")?.focus();
  }, [status.state]);

  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col gap-2 [&:fullscreen]:bg-background [&:fullscreen]:p-4" data-terminal-fullscreen={isFullscreen || undefined}>
      <TerminalFooter
        status={status}
        hintId={hintId}
        onReconnect={() => setAttempt((n) => n + 1)}
        fullscreen={canFullscreen ? { active: isFullscreen, onToggle: toggleFullscreen } : undefined}
      />
      <div
        ref={host}
        role="region"
        aria-label={`Terminal for ${label}`}
        className={cn(
          "w-full rounded-md border bg-black p-2 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring",
          "min-h-0 flex-1 overflow-hidden",
        )}
        data-terminal
      />
    </div>
  );
}
