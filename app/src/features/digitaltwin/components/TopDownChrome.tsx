/**
 * @file TopDownChrome.tsx
 * @description The instrument layer of the top-down twin map, drawn in viewBox
 *   units: a blueprint grid on the world's metre grid (minor and major lines,
 *   spaced for the scale the map is shown at), the map origin with its x/y
 *   axes, a scale bar, and `MapPill` — the matte rounded label every name and
 *   measurement on the map is written on. Colours are tokens (`fill-*` /
 *   `stroke-*`); every size takes `u`, viewBox units per screen pixel, so a
 *   hairline stays one pixel and text stays legible at any map size.
 * @feature digitaltwin
 */

import type { ReactNode } from 'react';
import { cn } from '@/shared/utils/cn';
import type { TopDownTransform } from './TwinTopDown';
import {
  formatScaleLength,
  gridSteps,
  measureTextWidth,
  scaleBarLength,
  type ViewBoxRect,
} from '../utils/topDownGeometry';

/** Where the grid is painted: far past any letterbox an element can show. */
const GRID_EXTENT: ViewBoxRect = { x: -2160, y: -1620, w: 5040, h: 3780 };

/**
 * The blueprint grid: hairlines on round metre steps, a stronger line every
 * major step, aligned to world (0, 0). One pattern-filled rect, so it costs
 * the same however many lines it shows.
 */
export function TopDownGrid({ id, t, u }: { id: string; t: TopDownTransform; u: number }) {
  const { minor, major } = gridSteps(t.scale, u);
  const tile = major * t.scale;
  const step = minor * t.scale;
  const n = Math.round(major / minor);
  const o = t.worldToScreen({ x: 0, y: 0 });
  let minorPath = '';
  for (let i = 1; i < n; i += 1) minorPath += `M${i * step} 0V${tile}M0 ${i * step}H${tile}`;
  // Edge lines are drawn on both sides of the tile: each tile clips half of its own.
  const majorPath = `M0 0V${tile}M${tile} 0V${tile}M0 0H${tile}M0 ${tile}H${tile}`;
  return (
    <g pointerEvents="none" data-testid="top-down-grid" data-grid-minor={minor} data-grid-major={major}>
      <defs>
        <pattern id={id} patternUnits="userSpaceOnUse" x={o.x} y={o.y} width={tile} height={tile}>
          {minorPath && <path d={minorPath} fill="none" className="stroke-line-subtle" strokeWidth={u} />}
          <path d={majorPath} fill="none" className="stroke-line" strokeWidth={u} />
        </pattern>
      </defs>
      <rect x={GRID_EXTENT.x} y={GRID_EXTENT.y} width={GRID_EXTENT.w} height={GRID_EXTENT.h} fill={`url(#${id})`} />
    </g>
  );
}

/**
 * The map origin (world 0, 0) and the directions of +x and +y — drawn only
 * when the origin and its arrows sit clear inside `area` (the site, else what
 * the element shows): on a wall corner they would only add clutter.
 */
export function OriginAxes({ t, u, area }: { t: TopDownTransform; u: number; area: ViewBoxRect }) {
  const o = t.worldToScreen({ x: 0, y: 0 });
  const len = 26 * u;
  const margin = 14 * u;
  if (o.x < area.x + margin || o.x + len + margin > area.x + area.w) return null;
  if (o.y + margin > area.y + area.h || o.y - len - margin < area.y) return null;
  const head = 4.5 * u;
  const fs = 11 * u;
  return (
    <g pointerEvents="none" data-testid="top-down-origin" className="stroke-ink-tertiary" strokeWidth={1.25 * u} strokeLinecap="round" strokeLinejoin="round" fill="none">
      <path d={`M${o.x} ${o.y}H${o.x + len}M${o.x + len - head} ${o.y - head}L${o.x + len} ${o.y}L${o.x + len - head} ${o.y + head}`} />
      <path d={`M${o.x} ${o.y}V${o.y - len}M${o.x - head} ${o.y - len + head}L${o.x} ${o.y - len}L${o.x + head} ${o.y - len + head}`} />
      <circle cx={o.x} cy={o.y} r={2.75 * u} className="fill-canvas" />
      <g className="fill-ink-tertiary" stroke="none" fontSize={fs} fontWeight={500}>
        <text x={o.x + len + 4 * u} y={o.y} dominantBaseline="central">x</text>
        <text x={o.x} y={o.y - len - 6 * u} textAnchor="middle">y</text>
      </g>
    </g>
  );
}

/** A round length and its bar, in the bottom-left corner of what the element shows. */
export function ScaleBar({ t, u, visible }: { t: TopDownTransform; u: number; visible: ViewBoxRect }) {
  const meters = scaleBarLength(t.scale, u);
  const label = formatScaleLength(meters);
  const barW = meters * t.scale;
  const fs = 11 * u;
  const pad = 8 * u;
  const gap = 7 * u;
  const h = 22 * u;
  const w = pad + barW + gap + measureTextWidth(label, fs, 500) + pad;
  const x = visible.x + 12 * u;
  const y = visible.y + visible.h - 12 * u - h;
  const cy = y + h / 2;
  const bx = x + pad;
  const tick = 3.5 * u;
  return (
    <g pointerEvents="none" data-testid="top-down-scale" aria-hidden="true">
      <rect x={x} y={y} width={w} height={h} rx={h / 2} className="fill-panel/90 stroke-line" strokeWidth={u} />
      <rect x={bx} y={cy - 1.5 * u} width={barW / 2} height={3 * u} className="fill-ink-secondary" />
      <path
        d={`M${bx} ${cy - tick}V${cy + tick}M${bx + barW / 2} ${cy - tick * 0.6}V${cy + tick * 0.6}M${bx + barW} ${cy - tick}V${cy + tick}M${bx} ${cy + 1.5 * u}H${bx + barW}`}
        className="stroke-ink-secondary"
        strokeWidth={1.25 * u}
        strokeLinecap="round"
        fill="none"
      />
      <text x={bx + barW + gap} y={cy} dominantBaseline="central" fontSize={fs} fontWeight={500} className="fill-ink-secondary tabular-nums">
        {label}
      </text>
    </g>
  );
}

export interface MapPillProps {
  /** Centre of the pill, in viewBox units */
  x: number;
  y: number;
  /** Text size, in viewBox units */
  fontSize: number;
  /** The main text */
  label: string;
  /** Quieter text after the label (an area, a length) */
  detail?: string;
  /** Colour of the dot before the label (a zone colour); no dot when unset */
  dot?: string;
  /** Turned to read bottom-to-top */
  rotated?: boolean;
  /** Primary-tinted: the thing being drawn right now */
  tone?: 'neutral' | 'primary';
  /** Wider border and stronger ground: the selected or hovered zone */
  emphasis?: boolean;
  className?: string;
  children?: ReactNode;
  'data-testid'?: string;
}

/** Width and height of a pill, in the unit of `fontSize`. */
export function mapPillSize({ fontSize, label, detail, dot }: Pick<MapPillProps, 'fontSize' | 'label' | 'detail' | 'dot'>): {
  w: number;
  h: number;
} {
  const pad = fontSize * 0.7;
  const dotW = dot ? fontSize * 0.55 + fontSize * 0.45 : 0;
  const detailW = detail ? fontSize * 0.5 + measureTextWidth(detail, fontSize, 400) : 0;
  return { w: pad + dotW + measureTextWidth(label, fontSize, 500) + detailW + pad, h: fontSize * 1.8 };
}

/**
 * A label on the map: a matte rounded pill on the panel ground with a hairline
 * border, an optional colour dot and an optional quieter detail. Text is the
 * primary ink whatever the zone colour, so a name always meets contrast.
 */
export function MapPill({
  x,
  y,
  fontSize,
  label,
  detail,
  dot,
  rotated = false,
  tone = 'neutral',
  emphasis = false,
  className,
  ...rest
}: MapPillProps) {
  const { w, h } = mapPillSize({ fontSize, label, detail, dot });
  const left = x - w / 2;
  const pad = fontSize * 0.7;
  const dotR = fontSize * 0.275;
  const textX = left + pad + (dot ? dotR * 2 + fontSize * 0.45 : 0);
  const nameW = measureTextWidth(label, fontSize, 500);
  const u = fontSize / 12;
  return (
    <g
      pointerEvents="none"
      transform={rotated ? `rotate(-90 ${x} ${y})` : undefined}
      className={className}
      data-testid={rest['data-testid']}
      {...(rotated ? { 'data-rotated': true } : {})}
    >
      <rect
        x={left}
        y={y - h / 2}
        width={w}
        height={h}
        rx={h / 2}
        className={cn(
          tone === 'primary' ? 'fill-panel stroke-primary/60' : emphasis ? 'fill-raised stroke-line-strong' : 'fill-panel/90 stroke-line',
          'transition-colors duration-150 ease-instrument',
        )}
        strokeWidth={(emphasis || tone === 'primary' ? 1.25 : 1) * u}
      />
      {dot && <circle cx={left + pad + dotR} cy={y} r={dotR} fill={dot} />}
      <text x={textX} y={y} dominantBaseline="central" fontSize={fontSize} fontWeight={500} className="fill-ink-primary">
        {label}
      </text>
      {detail && (
        <text
          x={textX + nameW + fontSize * 0.5}
          y={y}
          dominantBaseline="central"
          fontSize={fontSize}
          className="fill-ink-tertiary tabular-nums"
        >
          {detail}
        </text>
      )}
    </g>
  );
}
