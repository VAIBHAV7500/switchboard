/** Zoom levels for a full-screen diagram, as multiples of Fit (the whole diagram as large as the screen allows). */
export const ZOOMS = [1, 1.5, 2, 3, 4, 6] as const;
export const MAX_ZOOM = Math.max(...ZOOMS);

/** The next level in `direction` (+1 in, -1 out), staying at Fit or the largest level at the ends. */
export function zoomStep(current: number, direction: 1 | -1): number {
  if (direction === 1) return ZOOMS.find((z) => z > current) ?? MAX_ZOOM;
  return ZOOMS.findLast((z) => z < current) ?? 1;
}

/** "Fit", then "1.5×", "2×", …: relative to Fit, since the diagram's own size means nothing on screen. */
export const zoomLabel = (zoom: number): string => (zoom === 1 ? "Fit" : `${zoom}×`);

/**
 * The scroll offset, along one axis, that keeps the point at the middle of the view where it was when the content
 * grows (or shrinks) from `from` to `to` times its size. Never negative; the browser caps the far end itself.
 */
export function keepCentre(scroll: number, view: number, from: number, to: number): number {
  return Math.max(0, ((scroll + view / 2) * to) / from - view / 2);
}
