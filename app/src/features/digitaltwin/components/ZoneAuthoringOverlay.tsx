/**
 * @file ZoneAuthoringOverlay.tsx
 * @description 2D top-down SVG editor for authoring L2 polygon zones on a twin.
 *   Cloned from the former fleet ZoneEditor but extended from single-rect drawing into
 *   MULTI-CLICK POLYGON drawing:
 *     - click to add a vertex (existing zones do not catch the click while drawing)
 *     - double-click, Enter or a click on the first vertex closes the polygon (opens the form)
 *     - Backspace removes the last vertex, Esc cancels the draft
 *     - a vertex snaps onto the first vertex, onto other zones' vertices and
 *       into line with nearby vertices (a dashed guide shows which); Alt places it freely
 *   While drawing, the editor shows the polygon so far with a dashed edge to
 *   the cursor, the length of every edge and the area, the cursor's world
 *   position, and a hint for the next step. Keys typed into a field (the zone
 *   form that opens on close) are left to the field.
 *   The world↔screen transform is driven by the twin's worldOrigin + a derived
 *   world bounds box (its `bounds`, or the live cloud's XY extent as a fallback
 *   before occupancy exists), fitted to the shape of the panel; a click is
 *   mapped through the letterboxed viewBox, so a corner lands under the cursor
 *   at any panel shape. Existing zones render as filled polygons and are
 *   editable (double-click to edit, click select) for a role that may change
 *   sites; a viewer can only select (TASK-376). A selected zone's type and
 *   area are named in the corner. Emits zones via the store.
 *   The read-only drawing (bounds, transform, grid, cloud, polygons, labels)
 *   lives in `TwinTopDown`, which the fleet site map shares.
 * @feature digitaltwin
 */

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  useTwinZoneStore,
  selectTwinZones,
  selectTwinZoneMode,
  selectTwinDraftPoints,
} from '../store/twinZoneStore';
import type { AccumulatedCloud, DigitalTwinDTO, TwinPoint } from '../types/twin.types';
import { useCanEditSites } from '../hooks/useCanEditSites';
import {
  TOP_DOWN_LABEL_SIZE,
  TwinTopDown,
  deriveWorldBounds,
  makeTopDownTransform,
  twinZoneColor,
  useTopDownView,
  TOP_DOWN_VIEW_H as VIEW_H,
  TOP_DOWN_VIEW_W as VIEW_W,
  type TopDownTransform,
} from './TwinTopDown';
import { MapPill, mapPillSize } from './TopDownChrome';
import {
  clientToViewBox,
  distance,
  formatArea,
  formatMeters,
  formatPosition,
  polygonArea,
  snapDraftPoint,
  vertexCentroid,
  visibleViewBox,
  type SnapResult,
  type ViewBoxRect,
} from '../utils/topDownGeometry';
import { ZONE_TYPE_LABELS } from './ZoneLegend';

export interface ZoneAuthoringOverlayProps {
  twin: DigitalTwinDTO;
  /** Live cloud, used to derive the world bounds before occupancy exists. */
  cloud?: AccumulatedCloud | null;
  /** Optional occupancy PGM image URL to draw under the polygons. */
  occupancyImageUrl?: string;
}

/** A polygon needs at least 3 vertices (the store's rule too). */
const MIN_VERTICES = 3;
/** How close the cursor must come to a vertex or an axis to snap, in screen px. */
const SNAP_PX = 9;

/** Whether a key event is aimed at something that takes typing. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

export function ZoneAuthoringOverlay({ twin, cloud, occupancyImageUrl }: ZoneAuthoringOverlayProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const zones = useTwinZoneStore(selectTwinZones);
  const mode = useTwinZoneStore(selectTwinZoneMode);
  const draftPoints = useTwinZoneStore(selectTwinDraftPoints);
  const selectedZoneId = useTwinZoneStore((s) => s.selectedZoneId);
  const addDraftPoint = useTwinZoneStore((s) => s.addDraftPoint);
  const popDraftPoint = useTwinZoneStore((s) => s.popDraftPoint);
  const closeDraft = useTwinZoneStore((s) => s.closeDraft);
  const cancelDraft = useTwinZoneStore((s) => s.cancelDraft);
  const selectZone = useTwinZoneStore((s) => s.selectZone);
  const startEditingZone = useTwinZoneStore((s) => s.startEditingZone);
  const canEdit = useCanEditSites();
  const drawing = mode === 'draw';

  const [viewRef, view] = useTopDownView();
  const u = view?.unitsPerPx ?? 1;
  const labelSize = TOP_DOWN_LABEL_SIZE * Math.min(2.4, Math.max(1, u));

  /** The cursor in world metres, and whether Alt (place freely) is held. */
  const [hover, setHover] = useState<{ raw: TwinPoint; free: boolean } | null>(null);

  const bounds = useMemo(() => deriveWorldBounds(twin, cloud), [twin, cloud]);

  const transform = useMemo(() => makeTopDownTransform(bounds, view?.aspect), [bounds, view?.aspect]);

  const zoneVertices = useMemo(() => zones.flatMap((z) => z.points), [zones]);

  const screenToMap = useCallback(
    (clientX: number, clientY: number): TwinPoint | null => {
      const svg = svgRef.current;
      if (!svg) return null;
      // Client px → viewBox px. The SVG is letterboxed in its panel, so the
      // viewBox is scaled by the tighter axis and centred, not stretched.
      const p = clientToViewBox(svg.getBoundingClientRect(), clientX, clientY, VIEW_W, VIEW_H);
      return p ? transform.screenToWorld(p.x, p.y) : null;
    },
    [transform],
  );

  const snap = useCallback(
    (raw: TwinPoint, free: boolean): SnapResult =>
      snapDraftPoint(raw, {
        draft: draftPoints,
        vertices: zoneVertices,
        tolerance: (SNAP_PX * u) / transform.scale,
        free,
        minVertices: MIN_VERTICES,
      }),
    [draftPoints, zoneVertices, u, transform.scale],
  );

  const handleClick = useCallback(
    (e: MouseEvent<SVGSVGElement>) => {
      if (!drawing) {
        selectZone(null);
        return;
      }
      // The second click of a double-click: the dblclick that follows closes the polygon.
      if (e.detail > 1) return;
      const world = screenToMap(e.clientX, e.clientY);
      if (!world) return;
      const at = snap(world, e.altKey);
      if (at.closes) closeDraft();
      else addDraftPoint(at.point);
    },
    [drawing, screenToMap, snap, addDraftPoint, closeDraft, selectZone],
  );

  const handleDoubleClick = useCallback(
    (e: MouseEvent<SVGSVGElement>) => {
      if (!drawing) return;
      e.preventDefault();
      // The first click of the dblclick already added a vertex; close the polygon.
      closeDraft();
    },
    [drawing, closeDraft],
  );

  const handleMouseMove = useCallback(
    (e: MouseEvent<SVGSVGElement>) => {
      if (!drawing) return;
      const raw = screenToMap(e.clientX, e.clientY);
      setHover(raw ? { raw, free: e.altKey } : null);
    },
    [drawing, screenToMap],
  );

  useEffect(() => {
    if (!drawing) setHover(null);
  }, [drawing]);

  // Keyboard: Enter closes, Esc cancels, Backspace pops last vertex — unless
  // the key is meant for a field (the zone form opens while mode is still 'draw').
  useEffect(() => {
    if (!drawing) return;
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || useTwinZoneStore.getState().showFormModal) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        closeDraft();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelDraft();
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        popDraftPoint();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawing, closeDraft, cancelDraft, popDraftPoint]);

  const cursor = drawing && hover ? snap(hover.raw, hover.free) : null;
  const selected = !drawing ? zones.find((z) => z.id === selectedZoneId) : undefined;

  return (
    <div ref={viewRef} className="h-full w-full">
      <TwinTopDown
        twin={twin}
        cloud={cloud}
        occupancyImageUrl={occupancyImageUrl}
        zones={zones}
        viewAspect={view?.aspect}
        unitsPerPx={view?.unitsPerPx}
        labelSize={labelSize}
        measurements
        muted={drawing}
        selectedZoneId={drawing ? null : selectedZoneId}
        // While drawing, a click on a zone places a vertex there (a keep-out inside a room).
        onZoneClick={drawing ? undefined : (z) => selectZone(z.id)}
        onZoneDoubleClick={canEdit && !drawing ? (z) => startEditingZone(z) : undefined}
        svgRef={svgRef}
        cursor={drawing ? 'crosshair' : 'default'}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHover(null)}
        aria-label={`Zone editor for ${twin.name}`}
      >
        {(t) => {
          const visible = visibleViewBox(VIEW_W, VIEW_H, view?.aspect);
          return drawing ? (
            <DraftLayer t={t} u={u} draft={draftPoints} cursor={cursor} visible={visible} />
          ) : selected ? (
            <CornerPill
              visible={visible}
              u={u}
              label={selected.name}
              detail={`${ZONE_TYPE_LABELS[selected.type] ?? selected.type} · ${formatArea(polygonArea(selected.points))}${canEdit ? ' · double-click to edit' : ''}`}
              dot={twinZoneColor(selected, 'currentColor')}
            />
          ) : null;
        }}
      </TwinTopDown>
    </div>
  );
}

/** A pill in the top-left corner of what the panel shows: the editor's hint line. */
function CornerPill({
  visible,
  u,
  label,
  detail,
  dot,
  tone,
}: {
  visible: ViewBoxRect;
  u: number;
  label: string;
  detail?: string;
  dot?: string;
  tone?: 'primary';
}) {
  const fs = 12 * u;
  const { w, h } = mapPillSize({ fontSize: fs, label, detail, dot });
  return (
    <MapPill
      x={visible.x + 12 * u + w / 2}
      y={visible.y + 12 * u + h / 2}
      fontSize={fs}
      label={label}
      detail={detail}
      dot={dot}
      tone={tone}
      data-testid="zone-editor-hint"
    />
  );
}

/** What to do next, by how far the zone has come. */
function draftHint(placed: number, closing: boolean): { label: string; detail: string } {
  if (closing) return { label: 'Click to finish the zone', detail: 'Esc cancels' };
  if (placed === 0) return { label: 'Click to place the first corner', detail: 'Alt places freely' };
  if (placed < MIN_VERTICES) return { label: 'Click to add corners', detail: 'Backspace undoes · Esc cancels' };
  return { label: 'Click the first corner or press Enter', detail: 'to finish the zone' };
}

/**
 * The zone being drawn: its polygon so far with the dashed edge to the cursor
 * and the edge that would close it, a guide for each snapped axis, the
 * corners (the first one ringed, filled when a click would close the zone),
 * edge lengths, the area, the cursor's position and the hint.
 */
function DraftLayer({
  t,
  u,
  draft,
  cursor,
  visible,
}: {
  t: TopDownTransform;
  u: number;
  draft: TwinPoint[];
  cursor: SnapResult | null;
  visible: ViewBoxRect;
}) {
  const s = draft.map(t.worldToScreen);
  const c = cursor ? t.worldToScreen(cursor.point) : null;
  const closing = Boolean(cursor?.closes);
  const preview = cursor && !closing ? [...draft, cursor.point] : draft;
  const previewScreen = preview.map(t.worldToScreen);
  const fs = 11 * u;
  const hint = draftHint(draft.length, closing);
  const path = (pts: Array<{ x: number; y: number }>) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join('');
  const last = s[s.length - 1];
  const first = s[0];

  return (
    <g pointerEvents="none" data-testid="zone-draft">
      {/* The area the zone would cover */}
      {previewScreen.length >= MIN_VERTICES && (
        <path d={`${path(previewScreen)}Z`} className="fill-primary/10" stroke="none" />
      )}

      {/* Snap guides */}
      {cursor && c &&
        cursor.guides.map((g) => {
          const from = t.worldToScreen(g.from);
          return (
            <line
              key={g.axis}
              x1={from.x}
              y1={from.y}
              x2={c.x}
              y2={c.y}
              className="stroke-ink-tertiary"
              strokeWidth={u}
              strokeDasharray={`${2 * u},${3 * u}`}
              data-testid={`zone-draft-guide-${g.axis}`}
            />
          );
        })}

      {/* Edges placed so far */}
      {s.length > 1 && (
        <path d={path(s)} fill="none" className="stroke-primary" strokeWidth={2 * u} strokeLinejoin="round" strokeLinecap="round" />
      )}

      {/* The edge to the cursor, and the one that would close the zone */}
      {last && c && (
        <line x1={last.x} y1={last.y} x2={c.x} y2={c.y} className="stroke-primary" strokeWidth={1.75 * u} strokeDasharray={`${6 * u},${4 * u}`} strokeLinecap="round" />
      )}
      {first && c && !closing && s.length >= 2 && (
        <line x1={c.x} y1={c.y} x2={first.x} y2={first.y} className="stroke-primary" strokeOpacity={0.4} strokeWidth={1.25 * u} strokeDasharray={`${3 * u},${4 * u}`} />
      )}

      {/* Lengths of the placed edges */}
      {s.slice(1).map((b, i) => {
        const a = s[i]!;
        if (Math.hypot(b.x - a.x, b.y - a.y) < 56 * u) return null;
        return <EdgeLength key={i} a={a} b={b} meters={distance(draft[i]!, draft[i + 1]!)} u={u} />;
      })}

      {/* Corners */}
      {s.map((p, i) =>
        i === 0 ? (
          <circle
            key={i}
            cx={p.x}
            cy={p.y}
            r={(closing ? 7 : 5) * u}
            className={closing ? 'fill-primary stroke-canvas' : 'fill-canvas stroke-primary'}
            strokeWidth={2 * u}
            data-testid="zone-draft-first"
          />
        ) : (
          <circle key={i} cx={p.x} cy={p.y} r={3.5 * u} className="fill-canvas stroke-primary" strokeWidth={2 * u} />
        ),
      )}

      {/* The cursor: where the next corner lands */}
      {c && !closing && (
        <g data-testid="zone-draft-cursor">
          <circle cx={c.x} cy={c.y} r={(cursor?.onVertex ? 7 : 6) * u} className={cursor?.onVertex ? 'fill-primary/30 stroke-primary' : 'stroke-primary'} fill={cursor?.onVertex ? undefined : 'none'} strokeWidth={1.5 * u} />
          <circle cx={c.x} cy={c.y} r={1.75 * u} className="fill-primary" />
        </g>
      )}

      {/* The live edge's length, on the edge */}
      {last && c && cursor && !closing && Math.hypot(c.x - last.x, c.y - last.y) > 24 * u && (
        <MapPill
          x={(last.x + c.x) / 2}
          y={(last.y + c.y) / 2}
          fontSize={fs}
          label={formatMeters(distance(draft[draft.length - 1]!, cursor.point))}
          tone="primary"
          data-testid="zone-draft-length"
        />
      )}

      {/* The area so far, once the zone is large enough on screen to hold it */}
      {preview.length >= MIN_VERTICES && (() => {
        const label = formatArea(polygonArea(preview));
        const pill = mapPillSize({ fontSize: fs, label });
        const xs = previewScreen.map((p) => p.x);
        const ys = previewScreen.map((p) => p.y);
        if (Math.max(...xs) - Math.min(...xs) < pill.w + 16 * u || Math.max(...ys) - Math.min(...ys) < pill.h * 2.5) return null;
        const at = t.worldToScreen(vertexCentroid(preview));
        return <MapPill x={at.x} y={at.y} fontSize={fs} label={label} data-testid="zone-draft-area" />;
      })()}

      {closing && first && (
        <MapPill x={first.x} y={first.y - 20 * u} fontSize={fs} label="Close zone" tone="primary" />
      )}

      {/* Where the cursor is, bottom right */}
      {cursor && (() => {
        const label = formatPosition(cursor.point);
        const { w, h } = mapPillSize({ fontSize: fs, label });
        return (
          <MapPill
            x={visible.x + visible.w - 12 * u - w / 2}
            y={visible.y + visible.h - 12 * u - h / 2}
            fontSize={fs}
            label={label}
            data-testid="zone-draft-position"
          />
        );
      })()}

      <CornerPill visible={visible} u={u} label={hint.label} detail={hint.detail} tone="primary" />
    </g>
  );
}

/** A placed edge's length, written along the edge on a ground-coloured halo. */
function EdgeLength({ a, b, meters, u }: { a: { x: number; y: number }; b: { x: number; y: number }; meters: number; u: number }) {
  const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  let angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
  if (angle >= 90) angle -= 180;
  if (angle < -90) angle += 180;
  // Above the edge as it reads.
  const rad = (angle * Math.PI) / 180;
  const at = { x: m.x + Math.sin(rad) * 9 * u, y: m.y - Math.cos(rad) * 9 * u };
  return (
    <text
      x={at.x}
      y={at.y}
      fontSize={11 * u}
      fontWeight={500}
      textAnchor="middle"
      dominantBaseline="central"
      transform={`rotate(${angle} ${at.x} ${at.y})`}
      className="fill-ink-secondary stroke-canvas tabular-nums"
      strokeWidth={3 * u}
      strokeLinejoin="round"
      paintOrder="stroke"
    >
      {formatMeters(meters)}
    </text>
  );
}
