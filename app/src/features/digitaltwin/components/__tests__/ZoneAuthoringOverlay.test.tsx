/**
 * @file ZoneAuthoringOverlay.test.tsx
 * @description Drawing a zone in the editor: a click on an existing zone
 *              places a corner there (a keep-out inside a room) instead of
 *              selecting it, a corner snaps onto a neighbour's corner, a click
 *              on the first corner finishes the zone, the second click of a
 *              double-click adds no duplicate corner, and keys typed into a
 *              field (the zone form) are left to the field. Outside drawing,
 *              a click selects a zone and the editor names its type and area.
 * @feature digitaltwin
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { signInAs } from '@/test/utils';
import { useTwinZoneStore } from '../../store/twinZoneStore';
import { ZoneAuthoringOverlay } from '../ZoneAuthoringOverlay';
import { TOP_DOWN_VIEW_H, TOP_DOWN_VIEW_W, deriveWorldBounds, makeTopDownTransform } from '../TwinTopDown';
import type { DigitalTwinDTO, TwinPoint, TwinZoneDTO } from '../../types/twin.types';

const TWIN = {
  id: 't-1',
  name: 'Test hall',
  worldOrigin: { x: 0, y: 0, z: 0 },
  bounds: { minX: 0, minY: 0, minZ: 0, maxX: 12, maxY: 9, maxZ: 3 },
} as DigitalTwinDTO;

const ROOM = {
  id: 'z-room',
  twinId: 't-1',
  name: 'hall',
  type: 'room',
  points: [
    { x: 1, y: 1 },
    { x: 9, y: 1 },
    { x: 9, y: 7 },
    { x: 1, y: 7 },
  ],
  minZ: 0,
  maxZ: 2,
} as TwinZoneDTO;

// jsdom has no ResizeObserver, so the editor draws the bare 4:3 viewBox; the
// SVG is laid out at exactly that size, so client px are viewBox px.
const t = makeTopDownTransform(deriveWorldBounds(TWIN));
const client = (p: TwinPoint) => {
  const s = t.worldToScreen(p);
  return { clientX: s.x, clientY: s.y };
};

let rectSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  signInAs('member');
  rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: TOP_DOWN_VIEW_W,
    height: TOP_DOWN_VIEW_H,
    right: TOP_DOWN_VIEW_W,
    bottom: TOP_DOWN_VIEW_H,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  useTwinZoneStore.setState({
    zones: [ROOM],
    mode: 'draw',
    draftPoints: [],
    selectedZoneId: null,
    showFormModal: false,
    pendingPolygon: null,
    editingZone: null,
  });
});
afterEach(() => rectSpy.mockRestore());

const renderEditor = () => render(<ZoneAuthoringOverlay twin={TWIN} />);
const editor = () => screen.getByRole('img', { name: 'Zone editor for Test hall' });
const roomShape = (container: HTMLElement) => container.querySelector('[data-zone-type="room"] polygon')!;

describe('ZoneAuthoringOverlay — drawing', () => {
  it('places a corner inside an existing zone instead of selecting it', () => {
    const { container } = renderEditor();
    fireEvent.click(roomShape(container), { ...client({ x: 4, y: 4 }), detail: 1 });
    const { draftPoints, selectedZoneId } = useTwinZoneStore.getState();
    expect(selectedZoneId).toBeNull();
    expect(draftPoints).toHaveLength(1);
    expect(draftPoints[0]!.x).toBeCloseTo(4);
    expect(draftPoints[0]!.y).toBeCloseTo(4);
  });

  it('places a corner under the cursor when the panel is wider than the map (letterboxed)', () => {
    const pad = 140;
    rectSpy.mockReturnValue({
      left: 0,
      top: 0,
      right: TOP_DOWN_VIEW_W + 2 * pad,
      bottom: TOP_DOWN_VIEW_H,
      width: TOP_DOWN_VIEW_W + 2 * pad,
      height: TOP_DOWN_VIEW_H,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    renderEditor();
    const at = client({ x: 4, y: 4 });
    fireEvent.click(editor(), { clientX: at.clientX + pad, clientY: at.clientY, detail: 1 });
    const p = useTwinZoneStore.getState().draftPoints[0]!;
    expect(p.x).toBeCloseTo(4);
    expect(p.y).toBeCloseTo(4);
  });

  it('snaps a corner onto the corner of a neighbouring zone, and Alt places it freely', () => {
    renderEditor();
    fireEvent.click(editor(), { ...client({ x: 9.05, y: 6.95 }), detail: 1 });
    expect(useTwinZoneStore.getState().draftPoints).toEqual([{ x: 9, y: 7 }]);
    fireEvent.click(editor(), { ...client({ x: 9.05, y: 1.05 }), detail: 1, altKey: true });
    const free = useTwinZoneStore.getState().draftPoints[1]!;
    expect(free.x).toBeCloseTo(9.05);
    expect(free.y).toBeCloseTo(1.05);
  });

  it('finishes the zone on a click on its first corner, without adding a corner', () => {
    useTwinZoneStore.setState({ draftPoints: [{ x: 10, y: 1 }, { x: 11, y: 1 }, { x: 11, y: 2 }] });
    renderEditor();
    expect(screen.getByTestId('zone-editor-hint')).toHaveTextContent('Click the first corner or press Enter');
    fireEvent.click(editor(), { ...client({ x: 10.03, y: 1.02 }), detail: 1 });
    const { showFormModal, pendingPolygon, draftPoints } = useTwinZoneStore.getState();
    expect(showFormModal).toBe(true);
    expect(pendingPolygon).toEqual([{ x: 10, y: 1 }, { x: 11, y: 1 }, { x: 11, y: 2 }]);
    expect(draftPoints).toEqual([]);
  });

  it('adds one corner for a double-click, not two', () => {
    useTwinZoneStore.setState({ draftPoints: [{ x: 10, y: 1 }, { x: 11, y: 1 }] });
    renderEditor();
    fireEvent.click(editor(), { ...client({ x: 11, y: 3 }), detail: 1 });
    fireEvent.click(editor(), { ...client({ x: 11, y: 3 }), detail: 2 });
    fireEvent.doubleClick(editor(), client({ x: 11, y: 3 }));
    const { pendingPolygon } = useTwinZoneStore.getState();
    expect(pendingPolygon).toHaveLength(3);
  });

  it('does not finish a zone that encloses no floor', () => {
    useTwinZoneStore.setState({ draftPoints: [{ x: 10, y: 1 }, { x: 11, y: 1 }, { x: 12, y: 1 }] });
    useTwinZoneStore.getState().closeDraft();
    const { showFormModal, pendingPolygon, draftPoints } = useTwinZoneStore.getState();
    expect(showFormModal).toBe(false);
    expect(pendingPolygon).toBeNull();
    expect(draftPoints).toHaveLength(3);
  });

  it('ignores a corner placed exactly on the last one', () => {
    useTwinZoneStore.setState({ draftPoints: [{ x: 10, y: 1 }, { x: 11, y: 1 }] });
    useTwinZoneStore.getState().addDraftPoint({ x: 11, y: 1 });
    expect(useTwinZoneStore.getState().draftPoints).toEqual([{ x: 10, y: 1 }, { x: 11, y: 1 }]);
  });

  it('leaves Backspace and Enter typed into a field to the field', () => {
    useTwinZoneStore.setState({ draftPoints: [{ x: 10, y: 1 }, { x: 11, y: 1 }, { x: 11, y: 2 }] });
    render(
      <>
        <ZoneAuthoringOverlay twin={TWIN} />
        <input aria-label="Name" />
      </>,
    );
    const field = screen.getByLabelText('Name');
    expect(fireEvent.keyDown(field, { key: 'Backspace' })).toBe(true);
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true);
    expect(useTwinZoneStore.getState().draftPoints).toHaveLength(3);
    // On the page itself the shortcuts still work.
    fireEvent.keyDown(document.body, { key: 'Backspace' });
    expect(useTwinZoneStore.getState().draftPoints).toHaveLength(2);
  });

  it('leaves the keys alone while the zone form is open', () => {
    useTwinZoneStore.setState({ draftPoints: [{ x: 10, y: 1 }], showFormModal: true });
    renderEditor();
    fireEvent.keyDown(document.body, { key: 'Backspace' });
    expect(useTwinZoneStore.getState().draftPoints).toHaveLength(1);
  });

  it('shows the edge to the cursor with its length, and where the cursor is', () => {
    useTwinZoneStore.setState({ draftPoints: [{ x: 10, y: 1 }] });
    renderEditor();
    fireEvent.mouseMove(editor(), client({ x: 10, y: 4 }));
    expect(screen.getByTestId('zone-draft-length')).toHaveTextContent('3.00 m');
    expect(screen.getByTestId('zone-draft-position')).toHaveTextContent('x 10.00 · y 4.00 m');
    fireEvent.mouseLeave(editor());
    expect(screen.queryByTestId('zone-draft-length')).not.toBeInTheDocument();
  });
});

describe('ZoneAuthoringOverlay — viewing', () => {
  beforeEach(() => useTwinZoneStore.setState({ mode: 'view' }));

  it('selects a zone on click and names its type and area', () => {
    renderEditor();
    fireEvent.click(screen.getByRole('button', { name: 'hall' }));
    expect(useTwinZoneStore.getState().selectedZoneId).toBe('z-room');
    expect(screen.getByTestId('zone-editor-hint')).toHaveTextContent('hallRoom / place · 48.0 m² · double-click to edit');
    expect(screen.getByRole('button', { name: 'hall' })).toHaveAttribute('aria-pressed', 'true');
    // The selected zone's sides are written along them.
    expect(screen.getByTestId('top-down-selection')).toHaveTextContent('8.00 m');
  });

  it('writes the area beside each name', () => {
    renderEditor();
    expect(screen.getByTestId('top-down-label-z-room')).toHaveTextContent('hall48.0 m²');
  });

  it('does not offer editing to a viewer', () => {
    signInAs('viewer');
    useTwinZoneStore.setState({ selectedZoneId: 'z-room' });
    renderEditor();
    expect(screen.getByTestId('zone-editor-hint')).not.toHaveTextContent('double-click to edit');
  });
});
