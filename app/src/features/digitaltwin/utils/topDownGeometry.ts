/**
 * @file topDownGeometry.ts
 * @description Pure geometry and formatting for the top-down twin map and the
 *   zone editor: polygon area, lengths and their labels, round grid and scale
 *   steps, the part of the 720×540 viewBox an element of a given shape shows,
 *   the client → viewBox mapping of a letterboxed SVG, label text widths, and
 *   the snapping of a vertex being drawn onto vertices and axes.
 * @feature digitaltwin
 */

import type { TwinPoint } from '../types/twin.types';

/** A rectangle in viewBox units. */
export interface ViewBoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// ---------------------------------------------------------------------------
// Measuring
// ---------------------------------------------------------------------------

/** Area of a simple polygon (shoelace), in the square of its unit. */
export function polygonArea(points: TwinPoint[]): number {
  if (points.length < 3) return 0;
  let twice = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    const q = points[(i + 1) % points.length]!;
    twice += p.x * q.y - q.x * p.y;
  }
  return Math.abs(twice) / 2;
}

export function distance(a: TwinPoint, b: TwinPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** The mean of a polygon's vertices — where its label goes. */
export function vertexCentroid(points: TwinPoint[]): TwinPoint {
  if (points.length === 0) return { x: 0, y: 0 };
  return {
    x: points.reduce((a, p) => a + p.x, 0) / points.length,
    y: points.reduce((a, p) => a + p.y, 0) / points.length,
  };
}

/** A minus sign that lines up with the digits. */
const minus = (s: string) => s.replace('-', '−');

/** A length for a label: "0.85 m", "2.40 m", "12.4 m". */
export function formatMeters(m: number): string {
  return `${minus(m.toFixed(Math.abs(m) < 10 ? 2 : 1))} m`;
}

/** An area for a label: "4.85 m²", "34.3 m²", "1250 m²". */
export function formatArea(m2: number): string {
  return `${m2.toFixed(m2 < 10 ? 2 : m2 < 1000 ? 1 : 0)} m²`;
}

/** A world position for the cursor readout: "x 4.20 · y −1.10 m". */
export function formatPosition(p: TwinPoint): string {
  return `x ${minus(p.x.toFixed(2))} · y ${minus(p.y.toFixed(2))} m`;
}

// ---------------------------------------------------------------------------
// Round steps
// ---------------------------------------------------------------------------

const NICE = [1, 2, 5, 10];

/** The smallest 1-2-5 × 10ⁿ that is at least `x`. */
export function niceCeil(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return 1;
  const base = 10 ** Math.floor(Math.log10(x));
  return (NICE.find((m) => m * base >= x * (1 - 1e-9)) ?? 10) * base;
}

/** The largest 1-2-5 × 10ⁿ that is at most `x`. */
export function niceFloor(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return 1;
  const base = 10 ** Math.floor(Math.log10(x));
  return ([...NICE].reverse().find((m) => m * base <= x * (1 + 1e-9)) ?? 1) * base;
}

/** Strip float noise from a 1-2-5 step (0.30000000000000004 → 0.3). */
const clean = (x: number) => Number(x.toPrecision(6));

/**
 * The blueprint grid for a map drawn at `scale` viewBox units per metre and
 * `unitsPerPx` viewBox units per screen pixel: minor lines no closer than
 * `minPx` screen pixels, on a round metre step, and a major line every 5
 * minor steps (every 2 when the minor step is a 5: 0.5 m → 1 m, 5 m → 10 m).
 */
export function gridSteps(scale: number, unitsPerPx = 1, minPx = 16): { minor: number; major: number } {
  const minor = clean(niceCeil((minPx * unitsPerPx) / Math.max(scale, 1e-9)));
  const lead = Math.round(minor / 10 ** Math.floor(Math.log10(minor)));
  return { minor, major: clean(minor * (lead === 5 ? 2 : 5)) };
}

/** A scale bar's length in metres: round, and at most `targetPx` screen pixels long. */
export function scaleBarLength(scale: number, unitsPerPx = 1, targetPx = 96): number {
  return clean(niceFloor((targetPx * unitsPerPx) / Math.max(scale, 1e-9)));
}

/** "5 m", "0.5 m", "20 m". */
export function formatScaleLength(m: number): string {
  return `${clean(m)} m`;
}

// ---------------------------------------------------------------------------
// The viewBox on screen
// ---------------------------------------------------------------------------

/**
 * The part of a `viewW`×`viewH` viewBox an element of width/height `aspect`
 * shows. The SVG is letterboxed (`xMidYMid meet`), so a wider element also
 * shows room left and right of the viewBox and a taller one above and below
 * it; chrome anchored to the corners of this rectangle sits in the corners of
 * the element, not of the viewBox.
 */
export function visibleViewBox(viewW: number, viewH: number, aspect?: number): ViewBoxRect {
  if (!aspect || !Number.isFinite(aspect) || aspect <= 0) return { x: 0, y: 0, w: viewW, h: viewH };
  if (aspect >= viewW / viewH) {
    const w = viewH * aspect;
    return { x: (viewW - w) / 2, y: 0, w, h: viewH };
  }
  const h = viewW / aspect;
  return { x: 0, y: (viewH - h) / 2, w: viewW, h };
}

/**
 * Client pixels → viewBox units for an SVG drawn into `rect` with the default
 * `xMidYMid meet`: scaled by the tighter of the two axes and centred. Null
 * when the element has no size (not laid out yet).
 */
export function clientToViewBox(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
  viewW: number,
  viewH: number,
): { x: number; y: number } | null {
  const s = Math.min(rect.width / viewW, rect.height / viewH);
  if (!(s > 0) || !Number.isFinite(s)) return null;
  const ox = (rect.width - viewW * s) / 2;
  const oy = (rect.height - viewH * s) / 2;
  return { x: (clientX - rect.left - ox) / s, y: (clientY - rect.top - oy) / s };
}

// ---------------------------------------------------------------------------
// Label text
// ---------------------------------------------------------------------------

/** Font stack of the app's body text, for measuring what SVG text will draw. */
const LABEL_FONT = '"Inter Variable", Inter, Avenir, Helvetica, Arial, sans-serif';
const MEASURE_PX = 100;
let measureCtx: OffscreenCanvasRenderingContext2D | null | undefined;
const measured = new Map<string, number>();
/** Live labels (cursor position, edge length, area) change on every pointer move; keep the cache bounded. */
const MEASURED_MAX = 512;

/**
 * How wide `text` is drawn at `fontSize` (any unit) in the body font. Measured
 * on an offscreen canvas where there is one and cached (bounded) per text and
 * weight; else
 * (jsdom, an old WebView) estimated at 0.58 em a character.
 */
export function measureTextWidth(text: string, fontSize: number, weight = 400): number {
  if (measureCtx === undefined) {
    measureCtx = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d');
  }
  if (!measureCtx) return text.length * fontSize * 0.58;
  const key = `${weight}|${text}`;
  let w = measured.get(key);
  if (w === undefined) {
    measureCtx.font = `${weight} ${MEASURE_PX}px ${LABEL_FONT}`;
    w = measureCtx.measureText(text).width;
    if (measured.size >= MEASURED_MAX) measured.clear();
    measured.set(key, w);
  }
  return (w / MEASURE_PX) * fontSize;
}

// ---------------------------------------------------------------------------
// Snapping while drawing
// ---------------------------------------------------------------------------

/** A guide drawn while a coordinate is aligned with a vertex already on the map. */
export interface SnapGuide {
  axis: 'x' | 'y';
  /** The vertex the cursor lines up with */
  from: TwinPoint;
}

export interface SnapResult {
  /** Where the vertex lands, in world metres */
  point: TwinPoint;
  /** Landed on the first vertex of a draft that can close: a click finishes the zone */
  closes: boolean;
  /** Landed on a vertex of another zone */
  onVertex: boolean;
  guides: SnapGuide[];
}

export interface SnapOptions {
  /** Vertices of the zone being drawn, in click order */
  draft: TwinPoint[];
  /** Vertices of the zones already on the map */
  vertices: TwinPoint[];
  /** How close counts as "on it", in world metres */
  tolerance: number;
  /** Place exactly where the cursor is (Alt held) */
  free?: boolean;
  /** Fewest vertices a draft needs before clicking its first vertex closes it */
  minVertices?: number;
}

/**
 * Where a vertex drawn at `raw` lands. In order: on the draft's first vertex
 * (closing it, once it has enough vertices); on a vertex of another zone, so
 * neighbouring zones share corners exactly; otherwise each axis lines up with
 * the nearest vertex within `tolerance` on that axis — the draft's own or
 * another zone's — so edges come out straight and flush. `free` places the
 * vertex where the cursor is.
 */
export function snapDraftPoint(raw: TwinPoint, opts: SnapOptions): SnapResult {
  const { draft, vertices, tolerance, free = false, minVertices = 3 } = opts;
  const none: SnapResult = { point: raw, closes: false, onVertex: false, guides: [] };
  if (free || !(tolerance > 0)) return none;

  const first = draft[0];
  if (first && draft.length >= minVertices && distance(raw, first) <= tolerance * 1.5) {
    return { point: first, closes: true, onVertex: false, guides: [] };
  }

  let nearest: TwinPoint | null = null;
  let nearestD = tolerance;
  for (const v of vertices) {
    const d = distance(raw, v);
    if (d <= nearestD) {
      nearest = v;
      nearestD = d;
    }
  }
  if (nearest) return { point: { x: nearest.x, y: nearest.y }, closes: false, onVertex: true, guides: [] };

  const refs = [...draft, ...vertices];
  const align = (axis: 'x' | 'y'): TwinPoint | null => {
    let best: TwinPoint | null = null;
    let bestD = tolerance;
    for (const r of refs) {
      const d = Math.abs(raw[axis] - r[axis]);
      // Ties go to the closer vertex, so the guide is the shortest one.
      if (d < bestD || (best && d === bestD && distance(raw, r) < distance(raw, best))) {
        best = r;
        bestD = d;
      }
    }
    return best;
  };
  const ax = align('x');
  const ay = align('y');
  const guides: SnapGuide[] = [];
  if (ax) guides.push({ axis: 'x', from: ax });
  if (ay) guides.push({ axis: 'y', from: ay });
  return { point: { x: ax ? ax.x : raw.x, y: ay ? ay.y : raw.y }, closes: false, onVertex: false, guides };
}
