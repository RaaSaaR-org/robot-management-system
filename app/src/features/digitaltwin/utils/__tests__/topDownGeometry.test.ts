/**
 * @file topDownGeometry.test.ts
 * @description The numbers the zone editor writes on the map (areas, lengths,
 *              the scale bar and grid steps), where a click lands in a
 *              letterboxed SVG, and how a vertex being drawn snaps.
 * @feature digitaltwin
 */

import { describe, it, expect } from 'vitest';
import {
  clientToViewBox,
  formatArea,
  formatMeters,
  formatPosition,
  gridSteps,
  niceCeil,
  niceFloor,
  polygonArea,
  scaleBarLength,
  snapDraftPoint,
  visibleViewBox,
} from '../topDownGeometry';

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

describe('measuring', () => {
  it('takes the area of a polygon in either winding, and of an L-shape', () => {
    expect(polygonArea(rect(0, 0, 4, 3))).toBe(12);
    expect(polygonArea([...rect(0, 0, 4, 3)].reverse())).toBe(12);
    expect(polygonArea([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 3 }, { x: 0, y: 3 }])).toBe(6);
    expect(polygonArea([{ x: 0, y: 0 }, { x: 1, y: 1 }])).toBe(0);
  });

  it('writes lengths, areas and positions the way a floor plan does', () => {
    expect(formatMeters(2.347)).toBe('2.35 m');
    expect(formatMeters(12.44)).toBe('12.4 m');
    expect(formatArea(4.851)).toBe('4.85 m²');
    expect(formatArea(34.32)).toBe('34.3 m²');
    expect(formatArea(1250.4)).toBe('1250 m²');
    expect(formatPosition({ x: 4.2, y: -1.1 })).toBe('x 4.20 · y −1.10 m');
  });
});

describe('round steps', () => {
  it('rounds to 1-2-5 steps up and down', () => {
    expect([0.13, 0.3, 0.7, 1, 1.2, 3, 7].map(niceCeil)).toEqual([0.2, 0.5, 1, 1, 2, 5, 10]);
    expect([0.13, 0.3, 0.7, 1, 1.2, 3, 7].map(niceFloor)).toEqual([0.1, 0.2, 0.5, 1, 1, 2, 5]);
  });

  it('spaces grid lines at least 16 screen px apart, a major line every 5 steps (every 2 after a 5)', () => {
    // 30 viewBox px a metre at 1:1 → a metre is 30 px: 1 m minor, 5 m major.
    expect(gridSteps(30, 1)).toEqual({ minor: 1, major: 5 });
    // The same map at half size on a phone: 15 px a metre → 2 m and 10 m.
    expect(gridSteps(30, 2)).toEqual({ minor: 2, major: 10 });
    // A small room drawn large: 0.5 m → 1 m.
    expect(gridSteps(60, 1)).toEqual({ minor: 0.5, major: 1 });
  });

  it('picks a round scale bar no longer than about 96 screen px', () => {
    expect(scaleBarLength(30, 1)).toBe(2);
    expect(scaleBarLength(30, 2)).toBe(5);
    expect(scaleBarLength(200, 1)).toBe(0.2);
  });
});

describe('the viewBox on screen', () => {
  it('knows what a wider or a taller element shows of the 720×540 viewBox', () => {
    expect(visibleViewBox(720, 540)).toEqual({ x: 0, y: 0, w: 720, h: 540 });
    expect(visibleViewBox(720, 540, 2)).toEqual({ x: -180, y: 0, w: 1080, h: 540 });
    expect(visibleViewBox(720, 540, 1)).toEqual({ x: 0, y: -90, w: 720, h: 720 });
  });

  it('maps a click in a letterboxed SVG to the viewBox — not as if it were stretched', () => {
    // 1080×540 shows the 720×540 viewBox at 1:1 with 180 px of room on each side.
    const r = { left: 100, top: 50, width: 1080, height: 540 };
    expect(clientToViewBox(r, 100 + 180, 50, 720, 540)).toEqual({ x: 0, y: 0 });
    expect(clientToViewBox(r, 100 + 540, 50 + 270, 720, 540)).toEqual({ x: 360, y: 270 });
    // A click in the room left of the viewBox is left of it, not at its edge.
    expect(clientToViewBox(r, 100, 50, 720, 540)!.x).toBe(-180);
    // A tall element letterboxes top and bottom.
    expect(clientToViewBox({ left: 0, top: 0, width: 360, height: 540 }, 180, 270, 720, 540)).toEqual({ x: 360, y: 270 });
    expect(clientToViewBox({ left: 0, top: 0, width: 0, height: 0 }, 1, 1, 720, 540)).toBeNull();
  });
});

describe('snapDraftPoint', () => {
  const draft = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 3 }];
  const neighbour = rect(10, 10, 12, 12);

  it('closes the zone on its first vertex once it has three', () => {
    expect(snapDraftPoint({ x: 0.1, y: 0.1 }, { draft, vertices: [], tolerance: 0.2 })).toMatchObject({
      point: { x: 0, y: 0 },
      closes: true,
    });
    // Two vertices cannot close yet.
    expect(snapDraftPoint({ x: 0.1, y: 0.1 }, { draft: draft.slice(0, 2), vertices: [], tolerance: 0.2 }).closes).toBe(false);
  });

  it('lands on a corner of another zone, so neighbours share it exactly', () => {
    expect(snapDraftPoint({ x: 10.1, y: 9.9 }, { draft, vertices: neighbour, tolerance: 0.2 })).toMatchObject({
      point: { x: 10, y: 10 },
      onVertex: true,
      closes: false,
    });
  });

  it('lines an axis up with a nearby vertex and says which', () => {
    const at = snapDraftPoint({ x: 4.12, y: 7 }, { draft, vertices: neighbour, tolerance: 0.2 });
    expect(at.point).toEqual({ x: 4, y: 7 });
    expect(at.guides).toEqual([{ axis: 'x', from: { x: 4, y: 3 } }]);
    const both = snapDraftPoint({ x: 3.9, y: 10.1 }, { draft, vertices: neighbour, tolerance: 0.2 });
    expect(both.point).toEqual({ x: 4, y: 10 });
    expect(both.guides.map((g) => g.axis)).toEqual(['x', 'y']);
  });

  it('places the vertex where the cursor is when snapping is off or nothing is near', () => {
    expect(snapDraftPoint({ x: 0.1, y: 0.1 }, { draft, vertices: neighbour, tolerance: 0.2, free: true })).toEqual({
      point: { x: 0.1, y: 0.1 },
      closes: false,
      onVertex: false,
      guides: [],
    });
    expect(snapDraftPoint({ x: 7, y: 7 }, { draft, vertices: neighbour, tolerance: 0.2 }).point).toEqual({ x: 7, y: 7 });
  });
});
