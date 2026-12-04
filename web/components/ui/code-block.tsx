import { Code2, Maximize2, Minimize2, Workflow, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useFullscreen } from "../../hooks/useFullscreen";
import { useShownTheme } from "../../hooks/useShownTheme";
import { isMermaid, type CodeBlockSource } from "../../lib/code-block";
import { drawMermaid } from "../../lib/mermaid";
import { cn } from "../../lib/utils";
import { keepCentre, MAX_ZOOM, zoomLabel, zoomStep } from "../../lib/zoom";
import { Button } from "./button";
import { CopyButton } from "./copy-button";

const BLOCK = "flex flex-col rounded-md bg-muted";
const PRE = "max-h-80 overflow-auto px-3 pb-3 font-mono text-xs";
/** The block is muted, so its buttons hover to the card colour (ghost's own hover is the block's colour). */
const ON_MUTED = "hover:bg-card";
/** A control that can't act just now, kept focusable (a disabled button would drop the focus it holds). */
const INACTIVE = "aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent";
/** In the reply: as wide as the reply allows (never past the diagram's own width), scrolling past 32rem tall. */
const INLINE_DIAGRAM = "max-h-[32rem] overflow-auto px-3 pb-3 [&_svg]:mx-auto [&_svg]:block";
/**
 * Full screen: the rest of the screen. At Fit the SVG fills it, keeping its shape; zoomed, it is `--zoom` times that
 * and the view scrolls to pan. `!` beats the max-width mermaid writes on the SVG itself.
 */
const FULL_DIAGRAM =
  "min-h-0 flex-1 overflow-auto px-3 pb-3 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&_svg]:block [&_svg]:h-[calc(var(--zoom)*100%)]! [&_svg]:w-[calc(var(--zoom)*100%)]! [&_svg]:max-w-none!";

/** The strip above a block: its language on the left, its buttons on the right. */
function Header({ lang, children }: { lang?: string; children: ReactNode }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 ps-3 pe-1">
      <span className="me-auto truncate font-mono text-xs text-muted-foreground">{lang}</span>
      {children}
    </div>
  );
}

type Props = CodeBlockSource & { children: ReactNode };

/** A fenced code block with Copy, which copies the code exactly as written. A mermaid block is also drawn. */
export function CodeBlock({ text, lang, children }: Props) {
  if (isMermaid(lang)) return <MermaidBlock text={text} lang={lang}>{children}</MermaidBlock>;
  return (
    <div className={BLOCK} data-code-block={lang ?? ""}>
      <Header lang={lang}>
        <CopyButton text={text} what={lang ? `${lang} code` : "code"} className={ON_MUTED} />
      </Header>
      <pre className={PRE}>{children}</pre>
    </div>
  );
}

/** Zoom out, the level (announced as it changes), zoom in: for a full-screen diagram. */
export function ZoomControls({ zoom, onZoom }: { zoom: number; onZoom(zoom: number): void }) {
  const fit = zoom <= 1;
  const max = zoom >= MAX_ZOOM;
  return (
    <div className="me-2 flex items-center gap-1" data-zoom-controls>
      <Button variant="ghost" size="icon-xs" className={cn(ON_MUTED, INACTIVE)} aria-label="Zoom out" title="Zoom out" aria-disabled={fit || undefined} onClick={() => onZoom(zoomStep(zoom, -1))} data-zoom-out>
        <ZoomOut aria-hidden="true" />
      </Button>
      <span role="status" className="min-w-10 text-center font-mono text-xs tabular-nums" data-zoom-level>
        {zoomLabel(zoom)}
      </span>
      <Button variant="ghost" size="icon-xs" className={cn(ON_MUTED, INACTIVE)} aria-label="Zoom in" title="Zoom in" aria-disabled={max || undefined} onClick={() => onZoom(zoomStep(zoom, 1))} data-zoom-in>
        <ZoomIn aria-hidden="true" />
      </Button>
    </div>
  );
}

/**
 * A mermaid block: shown as code until the diagram is drawn (mermaid loads on first use), then as the diagram, with
 * Show code to read or select its source and Full screen (with zoom) to see it large. Copy always copies the source.
 * A diagram mermaid can't draw stays as code.
 */
function MermaidBlock({ text, lang, children }: Props) {
  const theme = useShownTheme();
  const root = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const screen = useFullscreen(root);
  const [svg, setSvg] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [zoom, setZoom] = useState(1);
  const shownZoom = useRef(1);
  const wasFull = useRef(false);
  useEffect(() => {
    let current = true;
    drawMermaid(text, theme).then(
      (drawn) => {
        if (!current) return;
        setSvg(drawn);
        setFailed(false);
      },
      () => {
        if (!current) return;
        setSvg(undefined);
        setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [text, theme]);
  // Each time it goes full screen, it opens at Fit. Leaving removes the zoom buttons and the view's tab stop, so focus
  // on them (Esc from Zoom in, say) would fall to the page: it goes to Full screen instead.
  useEffect(() => {
    if (screen.active) {
      wasFull.current = true;
      return;
    }
    setZoom(1);
    if (!wasFull.current) return;
    wasFull.current = false;
    const focused = document.activeElement;
    if (!focused || focused === document.body || focused === view.current) root.current?.querySelector<HTMLElement>("[data-mermaid-fullscreen]")?.focus();
  }, [screen.active]);
  // Zooming keeps the middle of the view on the same point of the diagram.
  useLayoutEffect(() => {
    const from = shownZoom.current;
    shownZoom.current = zoom;
    const el = view.current;
    if (!el || from === zoom || !screen.active) return;
    el.scrollLeft = keepCentre(el.scrollLeft, el.clientWidth, from, zoom);
    el.scrollTop = keepCentre(el.scrollTop, el.clientHeight, from, zoom);
  }, [zoom, screen.active]);
  const drawn = svg !== undefined;
  const diagram = drawn && !showCode;
  const full = screen.active;
  return (
    <div ref={root} className={cn(BLOCK, "[&:fullscreen]:rounded-none")} data-code-block={lang} data-mermaid={drawn ? "drawn" : failed ? "failed" : "code"} data-fullscreen={full || undefined}>
      <Header lang={lang}>
        {full && diagram ? <ZoomControls zoom={zoom} onZoom={setZoom} /> : null}
        {drawn ? (
          <Button variant="ghost" size="xs" className={ON_MUTED} onClick={() => setShowCode((v) => !v)} data-mermaid-toggle>
            {showCode ? <Workflow aria-hidden="true" /> : <Code2 aria-hidden="true" />}
            {showCode ? "Show diagram" : "Show code"}
          </Button>
        ) : null}
        {drawn && screen.supported ? (
          <Button variant="ghost" size="xs" className={ON_MUTED} onClick={screen.toggle} data-mermaid-fullscreen>
            {full ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            {full ? "Exit full screen" : "Full screen"}
          </Button>
        ) : null}
        <CopyButton text={text} what="mermaid code" className={ON_MUTED} />
      </Header>
      {failed ? <p className="px-3 pb-2 text-xs text-muted-foreground">Mermaid couldn't draw this diagram, so it's shown as code.</p> : null}
      {diagram ? (
        // Mermaid's SVG, sanitised by mermaid (see drawMermaid). Full screen, the view takes focus so arrow keys pan.
        <div
          ref={view}
          role="img"
          aria-label="Mermaid diagram. Show code reads its source."
          tabIndex={full ? 0 : undefined}
          style={full ? ({ "--zoom": zoom } as CSSProperties) : undefined}
          className={full ? FULL_DIAGRAM : INLINE_DIAGRAM}
          dangerouslySetInnerHTML={{ __html: svg }}
          data-mermaid-diagram
        />
      ) : (
        <pre className={cn(PRE, full && "max-h-none min-h-0 flex-1")}>{children}</pre>
      )}
    </div>
  );
}
