import { describe, expect, test } from "bun:test";
import { useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZoomControls } from "../../web/components/ui/code-block";
import { Markdown } from "../../web/components/ui/markdown";
import { useFullscreen } from "../../web/hooks/useFullscreen";
import { keepCentre, MAX_ZOOM, ZOOMS, zoomLabel, zoomStep } from "../../web/lib/zoom";

const zoomControls = (zoom: number) => renderToStaticMarkup(<ZoomControls zoom={zoom} onZoom={() => {}} />);
/** The zoom buttons' names and whether each is marked unavailable: "Zoom out:off,Zoom in:on". */
const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>/g)]
    .map((m) => m[0])
    .map((tag) => `${tag.match(/aria-label="([^"]*)"/)?.[1]}:${tag.includes('aria-disabled="true"') ? "off" : "on"}`)
    .join(",");

describe("zoom levels: Fit first, then larger", () => {
  test("they start at Fit and only grow, up to 6×", () => {
    expect(ZOOMS[0]).toBe(1);
    expect([...ZOOMS]).toEqual([...ZOOMS].sort((a, b) => a - b));
    expect(MAX_ZOOM).toBe(6);
  });

  test("in and out move one level at a time", () => {
    expect(zoomStep(1, 1)).toBe(1.5);
    expect(zoomStep(1.5, 1)).toBe(2);
    expect(zoomStep(2, -1)).toBe(1.5);
    expect(zoomStep(1.5, -1)).toBe(1);
  });

  test("they stop at Fit going out and at 6× going in", () => {
    expect(zoomStep(1, -1)).toBe(1);
    expect(zoomStep(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
  });

  test("from between two levels, each way goes to the nearer one in that direction", () => {
    expect(zoomStep(1.2, 1)).toBe(1.5);
    expect(zoomStep(1.2, -1)).toBe(1);
    expect(zoomStep(9, -1)).toBe(MAX_ZOOM);
    expect(zoomStep(9, 1)).toBe(MAX_ZOOM);
  });

  test("the level reads as Fit, then as a multiple of it", () => {
    expect(zoomLabel(1)).toBe("Fit");
    expect(zoomLabel(1.5)).toBe("1.5×");
    expect(zoomLabel(2)).toBe("2×");
  });
});

describe("keepCentre: zooming keeps the middle of the view on the same point", () => {
  test("from Fit to 1.5×, a 1000px view scrolls 250px so its middle stays the diagram's middle", () => {
    expect(keepCentre(0, 1000, 1, 1.5)).toBe(250);
  });

  test("zooming back undoes it", () => {
    expect(keepCentre(keepCentre(0, 1000, 1, 1.5), 1000, 1.5, 1)).toBe(0);
    expect(keepCentre(keepCentre(400, 1000, 2, 4), 1000, 4, 2)).toBe(400);
  });

  test("the same level leaves the scroll alone", () => {
    expect(keepCentre(320, 800, 2, 2)).toBe(320);
  });

  test("it never asks for a negative scroll", () => {
    expect(keepCentre(0, 1000, 2, 1)).toBe(0);
  });
});

describe("ZoomControls", () => {
  test("at Fit, zoom out is unavailable but still focusable; zoom in works; the level says Fit", () => {
    const html = zoomControls(1);
    expect(buttons(html)).toBe("Zoom out:off,Zoom in:on");
    expect(html).not.toContain('disabled=""');
    expect(html).toMatch(/role="status"[^>]*>Fit</);
  });

  test("at 6×, zoom in is unavailable", () => {
    expect(buttons(zoomControls(MAX_ZOOM))).toBe("Zoom out:on,Zoom in:off");
  });

  test("in between, both work and the level is shown", () => {
    const html = zoomControls(2);
    expect(buttons(html)).toBe("Zoom out:on,Zoom in:on");
    expect(html).toMatch(/role="status"[^>]*>2×</);
  });

  test("they are real buttons, never submits", () => {
    expect(zoomControls(2).match(/<button type="button"/g)?.length).toBe(2);
  });
});

describe("Full screen is offered only when it can work", () => {
  test("before a diagram is drawn (or without the Fullscreen API) there is no Full screen and no zoom", () => {
    const html = renderToStaticMarkup(<Markdown text={"```mermaid\ngraph TD\n  A-->B\n```"} />);
    expect(html).not.toContain("data-mermaid-fullscreen");
    expect(html).not.toContain("data-zoom-controls");
  });

  test("useFullscreen starts unsupported and inactive, so nothing is offered before the browser is asked", () => {
    function Probe() {
      const ref = useRef<HTMLDivElement>(null);
      const screen = useFullscreen(ref);
      return <div ref={ref}>{`${screen.supported}|${screen.active}`}</div>;
    }
    expect(renderToStaticMarkup(<Probe />)).toBe("<div>false|false</div>");
  });
});
