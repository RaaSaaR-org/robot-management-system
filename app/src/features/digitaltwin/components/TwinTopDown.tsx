/**
 * @file TwinTopDown.tsx
 * @description Read-only top-down SVG of a twin: the world↔screen transform
 *   (twin bounds → live cloud XY → a 12 m square around the origin), drawn as
 *   a blueprint — a metre grid, the site's footprint, the occupancy image
 *   (walls in the ink token, so they read in both themes) or a faint cloud
 *   projection, the map origin and a scale bar — with the zones on top as
 *   polygons coloured by type: keep-outs hatched and dashed so they read as
 *   no-go, rooms quieter than the warning types. A clickable zone lifts on
 *   hover and focus; the selected one gets a haloed outline and its vertices,
 *   and the others step back. Every name sits on a pill in the primary ink.
 *   Zone names are 12 viewBox px unless the caller says how large they should
 *   be (`labelSize`); then a name too wide for a tall, narrow zone is written
 *   up its length instead of across its neighbours. `unitsPerPx` (from
 *   `useTopDownView`) keeps hairlines and the chrome at screen size.
 *   Shared by the zone editor (`ZoneAuthoringOverlay`) and the fleet site map;
 *   it imports no three.js, so the fleet chunk can use it.
 * @feature digitaltwin
 */

import { useCssColor } from '@/shared/components/ui';
import { cn } from '@/shared/utils/cn';
import {
  useEffect,
  useId,
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { TWIN_ZONE_COLORS } from '../store/twinZoneStore';
import type { AccumulatedCloud, DigitalTwinDTO, TwinPoint, TwinZoneDTO } from '../types/twin.types';
import { distance, formatArea, formatMeters, polygonArea, visibleViewBox } from '../utils/topDownGeometry';
import { MapPill, OriginAxes, ScaleBar, TopDownGrid, mapPillSize } from './TopDownChrome';

export const TOP_DOWN_VIEW_W = 720;
export const TOP_DOWN_VIEW_H = 540;
export const TOP_DOWN_PADDING = 24;

export interface WorldBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** World ↔ SVG-viewBox mapping for one set of world bounds. */
export interface TopDownTransform {
  bounds: WorldBounds;
  /** viewBox px per world meter */
  scale: number;
  worldToScreen: (p: TwinPoint) => { x: number; y: number };
  screenToWorld: (sx: number, sy: number) => TwinPoint;
}

/**
 * Derive world bounds (meters) from the twin, falling back to the cloud XY.
 *
 * `zones`, when given, is the fallback after those two: a twin that was never
 * scanned (the seeded "Demo Warehouse") has neither, and the 12 m default
 * square cut its 20 m of zones off at both ends on a narrow map (TASK-493).
 * The zone editor does not pass them — bounds that move while a zone is being
 * drawn would move the drawing.
 */
export function deriveWorldBounds(
  twin: DigitalTwinDTO,
  cloud?: AccumulatedCloud | null,
  zones?: TwinZoneDTO[],
): WorldBounds {
  const tb = twin.bounds;
  const hasTwinBounds = tb && (tb.maxX - tb.minX > 0.5 || tb.maxY - tb.minY > 0.5);
  if (hasTwinBounds) {
    return { minX: tb.minX, minY: tb.minY, maxX: tb.maxX, maxY: tb.maxY };
  }
  if (cloud && cloud.pointCount > 0) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const p = cloud.positions;
    for (let i = 0; i < cloud.pointCount; i++) {
      const x = p[i * 3];
      const y = p[i * 3 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (Number.isFinite(minX)) return { minX, minY, maxX, maxY };
  }
  const points = (zones ?? []).flatMap((z) => z.points);
  if (points.length > 0) {
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    if (maxX - minX > 0.5 || maxY - minY > 0.5) return { minX, minY, maxX, maxY };
  }
  // Default 12 m square centered on world origin.
  const origin = twin.worldOrigin ?? { x: 0, y: 0 };
  return { minX: origin.x - 6, minY: origin.y - 6, maxX: origin.x + 6, maxY: origin.y + 6 };
}

/**
 * Fit world bounds into the padded viewBox, preserving aspect ratio. World +y
 * is up, so the screen y axis is flipped.
 *
 * `viewAspect` is the width / height of the element the SVG is shown in, when
 * the caller knows it. The viewBox is 4:3 and is letterboxed in a wider
 * element, which leaves visible room left and right of it: a wide site is then
 * fitted to that room instead of to the viewBox, so it is drawn as large as
 * the element allows and never cut off at its ends (TASK-493). The map stays
 * centred on the viewBox; anything narrower than 4:3 fits the viewBox as before.
 */
export function makeTopDownTransform(bounds: WorldBounds, viewAspect?: number): TopDownTransform {
  const wWidth = Math.max(0.001, bounds.maxX - bounds.minX);
  const wHeight = Math.max(0.001, bounds.maxY - bounds.minY);
  const visibleW =
    viewAspect && Number.isFinite(viewAspect) ? Math.max(TOP_DOWN_VIEW_W, TOP_DOWN_VIEW_H * viewAspect) : TOP_DOWN_VIEW_W;
  const scale = Math.min(
    (visibleW - 2 * TOP_DOWN_PADDING) / wWidth,
    (TOP_DOWN_VIEW_H - 2 * TOP_DOWN_PADDING) / wHeight,
  );
  const offsetX = (TOP_DOWN_VIEW_W - wWidth * scale) / 2;
  const offsetY = (TOP_DOWN_VIEW_H - wHeight * scale) / 2;
  return {
    bounds,
    scale,
    worldToScreen: (p) => ({
      x: offsetX + (p.x - bounds.minX) * scale,
      y: TOP_DOWN_VIEW_H - (offsetY + (p.y - bounds.minY) * scale),
    }),
    screenToWorld: (sx, sy) => ({
      x: bounds.minX + (sx - offsetX) / scale,
      y: bounds.minY + (TOP_DOWN_VIEW_H - sy - offsetY) / scale,
    }),
  };
}

/** Size of a zone's name when the caller gives none, in viewBox px. */
export const TOP_DOWN_LABEL_SIZE = 12;

/** A label's footprint in viewBox px, for keeping labels off each other. */
export interface LabelBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * About how wide a line of text is drawn, in the unit of `fontSize`. An
 * estimate — `em` a character, 0.6 for zone names, which are mostly capitals:
 * the layout runs before anything is rendered, and jsdom measures nothing.
 */
export function estimateTextWidth(text: string, fontSize: number, em = 0.6): number {
  return text.length * fontSize * em;
}

/** Whether two label boxes overlap, or come closer than `gap`. */
export function labelBoxesCollide(a: LabelBox, b: LabelBox, gap = 0): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

/** Where a zone's name is written. */
export interface ZoneLabel {
  zoneId: string;
  /** The zone's centroid: the middle of the name and of the pill it sits on */
  at: { x: number; y: number };
  /** Written bottom-to-top, along a zone that is taller than the name is wide */
  rotated: boolean;
  /** The name's own footprint */
  box: LabelBox;
  /** The footprint of the pill the name is drawn on: what other labels keep clear of */
  pill: LabelBox;
  /** How far the zone runs along the label, in viewBox px: across it, or up it when rotated */
  room: number;
}

/**
 * Where each zone's name goes: at the zone's centroid, across. With `fit`, a
 * name wider than its zone is turned to read bottom-to-top when the zone is
 * tall enough for it — on the site map an aisle 60 px wide carries "AISLE-1"
 * next to "RACK-A" next to "AISLE-2", and across they ran into one another at
 * any size a person can read.
 */
export function layoutZoneLabels(
  zones: TwinZoneDTO[],
  worldToScreen: (p: TwinPoint) => { x: number; y: number },
  fontSize: number = TOP_DOWN_LABEL_SIZE,
  fit = false,
): ZoneLabel[] {
  return zones
    .filter((z) => z.points.length > 0)
    .map((z) => {
      const pts = z.points.map(worldToScreen);
      const at = worldToScreen({
        x: z.points.reduce((a, p) => a + p.x, 0) / z.points.length,
        y: z.points.reduce((a, p) => a + p.y, 0) / z.points.length,
      });
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      const zoneW = Math.max(...xs) - Math.min(...xs);
      const zoneH = Math.max(...ys) - Math.min(...ys);
      const w = estimateTextWidth(z.name, fontSize);
      const rotated = fit && w > zoneW && zoneH > zoneW;
      const box = rotated
        ? { x: at.x - fontSize / 2, y: at.y - w / 2, w: fontSize, h: w }
        : { x: at.x - w / 2, y: at.y - fontSize / 2, w, h: fontSize };
      const p = mapPillSize({ fontSize, label: z.name, dot: 'zone' });
      const pill = rotated
        ? { x: at.x - p.h / 2, y: at.y - p.w / 2, w: p.h, h: p.w }
        : { x: at.x - p.w / 2, y: at.y - p.h / 2, w: p.w, h: p.h };
      return { zoneId: z.id, at, rotated, box, pill, room: rotated ? zoneH : zoneW };
    });
}

/** The colour a zone is drawn in: its own, else its type's. */
export function twinZoneColor(zone: TwinZoneDTO, fallback: string): string {
  return zone.color || TWIN_ZONE_COLORS[zone.type] || fallback;
}

/** Whether a twin carries real bounds of its own (a scan), not a derived box. */
export function hasSiteBounds(twin: DigitalTwinDTO): boolean {
  const b = twin.bounds;
  return Boolean(b && (b.maxX - b.minX > 0.5 || b.maxY - b.minY > 0.5));
}

/** What the map needs to know of the element it is shown in. */
export interface TopDownView {
  /** Width / height */
  aspect: number;
  /** viewBox units per screen px: the 4:3 viewBox is fitted into the element whole */
  unitsPerPx: number;
}

/**
 * The shape and scale of the element a top-down map is shown in, kept current
 * as it resizes; undefined until it is measured, and where there is no
 * ResizeObserver. A callback ref, so it also works for an element that is not
 * in the first render.
 */
export function useTopDownView(): [(el: HTMLElement | null) => void, TopDownView | undefined] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [view, setView] = useState<TopDownView | undefined>(undefined);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const { clientWidth: w, clientHeight: h } = el;
      setView(
        w > 0 && h > 0 ? { aspect: w / h, unitsPerPx: Math.max(TOP_DOWN_VIEW_W / w, TOP_DOWN_VIEW_H / h) } : undefined,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return [setEl, view];
}

/** What a zone's pill shows, once the labels have been kept off each other. */
export interface PlacedZoneLabel {
  /** The quieter text after the name (the area), when there is room for it */
  detail?: string;
}

/**
 * Which names the map can write without one pill covering another. Larger
 * zones go first (the selected one before all), each with its area when
 * `details` gives one and the pill still fits inside its zone, else its name
 * alone, else not at all:
 * a name drawn under another is no more legible than a name left out, and a
 * zone without one still has its colour, its tooltip and its row in the list.
 */
export function placeZoneLabels(
  labels: ZoneLabel[],
  zones: TwinZoneDTO[],
  {
    fontSize,
    details,
    firstId,
    gap = 0,
  }: { fontSize: number; details?: (zone: TwinZoneDTO) => string | undefined; firstId?: string | null; gap?: number },
): Map<string, PlacedZoneLabel> {
  const byId = new Map(zones.map((z) => [z.id, z]));
  const area = new Map(zones.map((z) => [z.id, polygonArea(z.points)]));
  const order = [...labels].sort(
    (a, b) =>
      Number(b.zoneId === firstId) - Number(a.zoneId === firstId) || (area.get(b.zoneId) ?? 0) - (area.get(a.zoneId) ?? 0),
  );
  const taken: LabelBox[] = [];
  const placed = new Map<string, PlacedZoneLabel>();
  for (const label of order) {
    const zone = byId.get(label.zoneId);
    if (!zone) continue;
    const detail = details?.(zone);
    for (const d of detail ? [detail, undefined] : [undefined]) {
      const { w, h } = mapPillSize({ fontSize, label: zone.name, detail: d, dot: 'zone' });
      if (d && w > label.room) continue;
      const box = label.rotated
        ? { x: label.at.x - h / 2, y: label.at.y - w / 2, w: h, h: w }
        : { x: label.at.x - w / 2, y: label.at.y - h / 2, w, h };
      if (label.zoneId === firstId || !taken.some((b) => labelBoxesCollide(box, b, gap))) {
        taken.push(box);
        placed.set(zone.id, { detail: d });
        break;
      }
    }
  }
  return placed;
}

export interface TwinTopDownProps {
  twin: DigitalTwinDTO;
  /** Live cloud, used for the bounds fallback and a faint projection. */
  cloud?: AccumulatedCloud | null;
  /** Occupancy image URL drawn under the zones (replaces the projection). */
  occupancyImageUrl?: string;
  zones: TwinZoneDTO[];
  /** With no scan to take the bounds from, fit the map to the zones (read-only maps only) */
  fitZones?: boolean;
  /** Width / height of the element this is shown in; see {@link makeTopDownTransform} */
  viewAspect?: number;
  /**
   * viewBox units per screen pixel of the element this is shown in (see
   * {@link useTopDownView}). Hairlines, the grid spacing and the scale bar
   * follow it; unknown, the viewBox is taken to be shown at its own size.
   */
  unitsPerPx?: number;
  /**
   * Size of the zone names in viewBox px. Given by a caller that knows how
   * large the SVG is shown (the site map, to keep names legible on a small
   * map); names are then also fitted to their zones, see {@link layoutZoneLabels}.
   */
  labelSize?: number;
  /** Write each zone's area beside its name and the selected zone's side lengths along it (the zone editor) */
  measurements?: boolean;
  /** Zones and their names step back: something is being drawn over them */
  muted?: boolean;
  selectedZoneId?: string | null;
  /** Makes zones clickable (and keyboard-reachable) */
  onZoneClick?: (zone: TwinZoneDTO, e: MouseEvent<SVGPolygonElement>) => void;
  onZoneDoubleClick?: (zone: TwinZoneDTO, e: MouseEvent<SVGPolygonElement>) => void;
  /** Accessible name of a clickable zone (default: the zone's name) */
  zoneLabel?: (zone: TwinZoneDTO) => string;
  svgRef?: Ref<SVGSVGElement>;
  onClick?: (e: MouseEvent<SVGSVGElement>) => void;
  onDoubleClick?: (e: MouseEvent<SVGSVGElement>) => void;
  onMouseMove?: (e: MouseEvent<SVGSVGElement>) => void;
  onMouseLeave?: (e: MouseEvent<SVGSVGElement>) => void;
  cursor?: string;
  className?: string;
  'aria-label'?: string;
  /** Drawn above the zones, in viewBox coordinates */
  children?: (t: TopDownTransform) => ReactNode;
}

/** Fill opacity of a zone's tint, by type; keep-outs are filled with their hatch instead. */
const ZONE_FILL: Record<string, number> = { room: 0.1, keepout: 0.85 };
const DEFAULT_ZONE_FILL = 0.16;

export function TwinTopDown({
  twin,
  cloud,
  occupancyImageUrl,
  zones,
  fitZones = false,
  viewAspect,
  unitsPerPx,
  labelSize,
  measurements = false,
  muted = false,
  selectedZoneId,
  onZoneClick,
  onZoneDoubleClick,
  zoneLabel,
  svgRef,
  onClick,
  onDoubleClick,
  onMouseMove,
  onMouseLeave,
  cursor = 'default',
  className = 'h-full w-full select-none bg-inset',
  children,
  ...rest
}: TwinTopDownProps) {
  const bounds = useMemo(
    () => deriveWorldBounds(twin, cloud, fitZones ? zones : undefined),
    [twin, cloud, fitZones, zones],
  );
  const t = useMemo(() => makeTopDownTransform(bounds, viewAspect), [bounds, viewAspect]);
  const u = unitsPerPx && Number.isFinite(unitsPerPx) && unitsPerPx > 0 ? unitsPerPx : 1;
  const visible = visibleViewBox(TOP_DOWN_VIEW_W, TOP_DOWN_VIEW_H, viewAspect);
  const primary = useCssColor('--color-primary');
  const wallInk = useCssColor('--color-ink-secondary', 'gray');
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const interactive = Boolean(onZoneClick);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const fontSize = labelSize ?? TOP_DOWN_LABEL_SIZE;
  const labels = useMemo(
    () => layoutZoneLabels(zones, t.worldToScreen, fontSize, labelSize !== undefined),
    [zones, t, fontSize, labelSize],
  );
  const selected = zones.find((z) => z.id === selectedZoneId && z.points.length > 0) ?? null;
  const placed = useMemo(
    () =>
      placeZoneLabels(labels, zones, {
        fontSize,
        details: measurements ? (z) => formatArea(polygonArea(z.points)) : undefined,
        firstId: selected?.id,
        gap: 2 * u,
      }),
    [labels, zones, fontSize, measurements, selected?.id, u],
  );
  // One hatch per keep-out colour: a pattern's stroke cannot take the colour of what it fills.
  const hatches = useMemo(() => {
    const colors = [...new Set(zones.filter((z) => z.type === 'keepout').map((z) => twinZoneColor(z, primary)))];
    return new Map(colors.map((c, i) => [c, `${uid}-hatch-${i}`]));
  }, [zones, primary, uid]);
  const footprint = hasSiteBounds(twin)
    ? {
        a: t.worldToScreen({ x: bounds.minX, y: bounds.maxY }),
        w: (bounds.maxX - bounds.minX) * t.scale,
        h: (bounds.maxY - bounds.minY) * t.scale,
      }
    : null;
  const hatchSize = 7 * u;

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${TOP_DOWN_VIEW_W} ${TOP_DOWN_VIEW_H}`}
      className={className}
      style={{ cursor }}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onMouseMove={onMouseMove}
      onMouseLeave={onMouseLeave}
      role={interactive ? 'group' : 'img'}
      aria-label={rest['aria-label'] ?? `Top-down map of ${twin.name}`}
    >
      <defs>
        {[...hatches].map(([color, id]) => (
          <pattern
            key={id}
            id={id}
            patternUnits="userSpaceOnUse"
            width={hatchSize}
            height={hatchSize}
            patternTransform="rotate(45)"
          >
            <rect width={hatchSize} height={hatchSize} fill={color} fillOpacity={0.12} />
            <line x1={hatchSize / 2} y1={0} x2={hatchSize / 2} y2={hatchSize} stroke={color} strokeOpacity={0.5} strokeWidth={1.75 * u} />
          </pattern>
        ))}
        {/* Occupancy: walls take the ink token (the PNG's are light, invisible on the light theme); floor and unknown keep their own wash. */}
        {occupancyImageUrl && (
          <filter id={`${uid}-occupancy`} colorInterpolationFilters="sRGB">
            <feComponentTransfer in="SourceAlpha" result="wallMask">
              <feFuncA type="discrete" tableValues="0 0 0 1" />
            </feComponentTransfer>
            <feFlood floodColor={wallInk} result="wallInk" />
            <feComposite in="wallInk" in2="wallMask" operator="in" result="walls" />
            <feComposite in="SourceGraphic" in2="wallMask" operator="out" result="floor" />
            <feMerge>
              <feMergeNode in="floor" />
              <feMergeNode in="walls" />
            </feMerge>
          </filter>
        )}
      </defs>

      {footprint && (
        <rect
          x={footprint.a.x}
          y={footprint.a.y}
          width={footprint.w}
          height={footprint.h}
          className="fill-canvas/60"
          pointerEvents="none"
          data-testid="top-down-footprint"
        />
      )}

      <TopDownGrid id={`${uid}-grid`} t={t} u={u} />

      {footprint && (
        <rect
          x={footprint.a.x}
          y={footprint.a.y}
          width={footprint.w}
          height={footprint.h}
          fill="none"
          className="stroke-line-strong"
          strokeWidth={u}
          pointerEvents="none"
        />
      )}

      {occupancyImageUrl && (
        <image
          href={occupancyImageUrl}
          x={t.worldToScreen({ x: bounds.minX, y: bounds.maxY }).x}
          y={t.worldToScreen({ x: bounds.minX, y: bounds.maxY }).y}
          width={(bounds.maxX - bounds.minX) * t.scale}
          height={(bounds.maxY - bounds.minY) * t.scale}
          opacity={0.9}
          preserveAspectRatio="none"
          filter={`url(#${uid}-occupancy)`}
          pointerEvents="none"
          style={{ imageRendering: 'pixelated' }}
        />
      )}

      {!occupancyImageUrl && cloud && cloud.pointCount > 0 && (
        <CloudProjection cloud={cloud} worldToScreen={t.worldToScreen} />
      )}

      <OriginAxes t={t} u={u} area={footprint ? { x: footprint.a.x, y: footprint.a.y, w: footprint.w, h: footprint.h } : visible} />

      {zones.map((z) => {
        const pts = z.points.map(t.worldToScreen).map((p) => `${p.x},${p.y}`).join(' ');
        const isSelected = z.id === selected?.id;
        const isHovered = interactive && z.id === hoverId;
        const keepout = z.type === 'keepout';
        const color = twinZoneColor(z, primary);
        const base = ZONE_FILL[z.type] ?? DEFAULT_ZONE_FILL;
        const fillOpacity = keepout
          ? isSelected || isHovered
            ? 1
            : base
          : base + (isSelected ? 0.14 : isHovered ? 0.08 : 0);
        const width = isSelected ? 2.25 : isHovered ? 2 : keepout ? 1.75 : z.type === 'room' ? 1.25 : 1.5;
        return (
          <g
            key={z.id}
            data-zone-type={z.type}
            className="transition-opacity duration-150 ease-instrument"
            style={{ opacity: selected && !isSelected ? 0.45 : muted ? 0.6 : 1 }}
          >
            <polygon
              points={pts}
              fill={keepout ? `url(#${hatches.get(color)})` : color}
              stroke={color}
              strokeWidth={width * u}
              strokeLinejoin="round"
              strokeDasharray={keepout ? `${6 * u},${4 * u}` : undefined}
              className={cn(
                'outline-none transition-[fill-opacity] duration-150 ease-instrument',
                interactive &&
                  'cursor-pointer focus-visible:[stroke:var(--color-primary)] focus-visible:[stroke-width:var(--zone-focus-width)]',
              )}
              style={{ fillOpacity, ...(interactive ? ({ '--zone-focus-width': `${3 * u}px` } as CSSProperties) : {}) }}
              role={interactive ? 'button' : undefined}
              tabIndex={interactive ? 0 : undefined}
              aria-label={interactive ? (zoneLabel ? zoneLabel(z) : z.name) : undefined}
              aria-pressed={interactive && selectedZoneId !== undefined ? isSelected : undefined}
              onPointerEnter={interactive ? () => setHoverId(z.id) : undefined}
              onPointerLeave={interactive ? () => setHoverId((h) => (h === z.id ? null : h)) : undefined}
              onClick={
                onZoneClick
                  ? (e) => {
                      e.stopPropagation();
                      onZoneClick(z, e);
                    }
                  : undefined
              }
              onKeyDown={
                onZoneClick
                  ? (e) => {
                      if (e.key !== 'Enter' && e.key !== ' ') return;
                      e.preventDefault();
                      e.stopPropagation();
                      onZoneClick(z, e as unknown as MouseEvent<SVGPolygonElement>);
                    }
                  : undefined
              }
              onDoubleClick={
                onZoneDoubleClick
                  ? (e) => {
                      e.stopPropagation();
                      onZoneDoubleClick(z, e);
                    }
                  : undefined
              }
            >
              {interactive && <title>{z.name}</title>}
            </polygon>
          </g>
        );
      })}

      {selected && (
        <SelectedZoneOutline
          zone={selected}
          color={twinZoneColor(selected, primary)}
          worldToScreen={t.worldToScreen}
          u={u}
          lengths={measurements}
        />
      )}

      <g data-testid="top-down-labels" className={cn('transition-opacity duration-150 ease-instrument', muted && 'opacity-50')}>
        {labels.map((label) => {
          const place = placed.get(label.zoneId);
          if (!place) return null;
          const z = zones.find((zone) => zone.id === label.zoneId)!;
          const isSelected = z.id === selected?.id;
          return (
            <MapPill
              key={z.id}
              x={label.at.x}
              y={label.at.y}
              fontSize={fontSize}
              label={z.name}
              detail={place.detail}
              dot={twinZoneColor(z, primary)}
              rotated={label.rotated}
              emphasis={isSelected || (interactive && z.id === hoverId)}
              className={cn('transition-opacity duration-150 ease-instrument', selected && !isSelected && 'opacity-45')}
              data-testid={`top-down-label-${z.id}`}
            />
          );
        })}
      </g>

      <ScaleBar t={t} u={u} visible={visible} />

      {children?.(t)}
    </svg>
  );
}

/**
 * The selected zone, lifted: its outline again on top of its neighbours with a
 * ground-coloured halo, a dot on each vertex, and — in the editor — the length
 * of each side written along it, outside the zone.
 */
function SelectedZoneOutline({
  zone,
  color,
  worldToScreen,
  u,
  lengths,
}: {
  zone: TwinZoneDTO;
  color: string;
  worldToScreen: (p: TwinPoint) => { x: number; y: number };
  u: number;
  lengths: boolean;
}) {
  const pts = zone.points.map(worldToScreen);
  const attr = pts.map((p) => `${p.x},${p.y}`).join(' ');
  const c = {
    x: pts.reduce((a, p) => a + p.x, 0) / pts.length,
    y: pts.reduce((a, p) => a + p.y, 0) / pts.length,
  };
  const fs = 11 * u;
  return (
    <g pointerEvents="none" data-testid="top-down-selection">
      <polygon points={attr} fill="none" className="stroke-canvas" strokeOpacity={0.85} strokeWidth={6 * u} strokeLinejoin="round" />
      <polygon
        points={attr}
        fill="none"
        stroke={color}
        strokeWidth={2.25 * u}
        strokeLinejoin="round"
        strokeDasharray={zone.type === 'keepout' ? `${6 * u},${4 * u}` : undefined}
      />
      {lengths &&
        pts.map((a, i) => {
          const b = pts[(i + 1) % pts.length]!;
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          if (len < 52 * u) return null;
          const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          let n = { x: -(b.y - a.y) / len, y: (b.x - a.x) / len };
          if (n.x * (m.x - c.x) + n.y * (m.y - c.y) < 0) n = { x: -n.x, y: -n.y };
          const at = { x: m.x + n.x * 10 * u, y: m.y + n.y * 10 * u };
          let angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
          if (angle >= 90) angle -= 180;
          if (angle < -90) angle += 180;
          return (
            <text
              key={i}
              x={at.x}
              y={at.y}
              fontSize={fs}
              fontWeight={500}
              textAnchor="middle"
              dominantBaseline="central"
              transform={`rotate(${angle} ${at.x} ${at.y})`}
              className="fill-ink-secondary stroke-canvas tabular-nums"
              strokeWidth={3 * u}
              strokeLinejoin="round"
              paintOrder="stroke"
            >
              {formatMeters(distance(zone.points[i]!, zone.points[(i + 1) % zone.points.length]!))}
            </text>
          );
        })}
      {pts.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r={3.25 * u} className="fill-canvas" stroke={color} strokeWidth={1.75 * u} />
      ))}
    </g>
  );
}

/** Faint top-down projection of the cloud (subsampled) for context. */
function CloudProjection({
  cloud,
  worldToScreen,
}: {
  cloud: AccumulatedCloud;
  worldToScreen: (p: TwinPoint) => { x: number; y: number };
}) {
  const dotColor = useCssColor('--color-ink-muted', 'gray');
  const dots = useMemo(() => {
    const out: Array<{ x: number; y: number }> = [];
    const n = cloud.pointCount;
    const step = Math.max(1, Math.floor(n / 6000)); // cap ~6k dots
    const p = cloud.positions;
    for (let i = 0; i < n; i += step) {
      out.push(worldToScreen({ x: p[i * 3], y: p[i * 3 + 1] }));
    }
    return out;
  }, [cloud, worldToScreen]);

  return (
    <g pointerEvents="none">
      {dots.map((d, i) => (
        <circle key={i} cx={d.x} cy={d.y} r={0.7} fill={dotColor} opacity={0.6} />
      ))}
    </g>
  );
}
