---
id: "TASK-516"
aliases: []
title: "The site map and zone editor draw the floor as a blueprint, and drawing a zone is precise"
slug: "the-site-map-and-zone-editor-draw-the-floor-as-a-blueprint"
status: "review"              # backlog | todo | in-progress | review | done | cancelled
priority: 3                   # 1=critical, 2=high, 3=medium, 4=low
owner: "claude"
projects: []
customers: []
tags: ["digitaltwin", "fleet", "ui"]
sprint: ""
parent: ""
depends_on: []
spe: 5
effort: "medium"
due_date: ""
created: "2026-12-08"
updated: "2026-12-08"
---

# The site map and zone editor draw the floor as a blueprint, and drawing a zone is precise

## Description

The top-down twin map (zone editor and fleet site map) was a flat inset with
tinted polygons and zone names in the zone colour, often below 3:1 contrast,
and drawing a zone had four bugs that made it imprecise or impossible. Redraw
the map as a readable floor plan and make zone drawing exact.

## Details

### Current state (before)

- `app/src/features/digitaltwin/components/TwinTopDown.tsx` drew tinted
  polygons with names in the zone colour; occupancy walls were light grey and
  invisible in the light theme.
- `app/src/features/digitaltwin/components/ZoneAuthoringOverlay.tsx`:
  - a click on an existing zone selected it instead of placing a corner, so a
    keep-out could not be drawn inside a room or along a neighbour's edge;
  - client px were mapped as if the SVG were stretched over its panel, but it
    is letterboxed, so a corner landed up to ~1 m beside the cursor;
  - Enter/Esc/Backspace listened on `window` while the mode stayed `draw`
    after closing, so Backspace and Enter did not work in the new zone's form;
  - the second click of a double-click added the closing corner twice.

### Frontend

- `components/TopDownChrome.tsx` (new): metre grid from world (0, 0), site
  footprint and outline, origin axes, scale bar.
- `TwinTopDown.tsx`: hatched and dashed keep-outs, hover/focus/selected
  states, names on matte pills in the primary ink with a zone-colour dot,
  area and side lengths in the editor, label collision avoidance, walls
  through an ink-token SVG filter, `useTopDownView` (moved from `SiteMap.tsx`).
- `ZoneAuthoringOverlay.tsx`: zones ignore clicks while drawing, clicks go
  through the letterbox (`clientToViewBox`), keys aimed at a field or pressed
  while the zone form is open are left alone, double-click closes once. Live
  edge lengths, area, cursor reticle with world position, contextual hint,
  close-on-first-corner, snapping to neighbours' corners and alignment guides
  (Alt places freely).
- `ZoneLegend.tsx`, `ZonePanel.tsx`: swatches drawn the way the map draws the
  zone type. `fleet/components/SiteMap.tsx` uses the shared view hook.
- `utils/topDownGeometry.ts` (new): grid spacing, label layout, polygon
  area/edges, snapping, letterbox mapping.

Tokens only (`fill-*`/`stroke-*` utilities; zone colours stay data), matte.

## Acceptance Criteria

- [x] Zone names are readable in both themes (pill in the primary ink)
- [x] Walls show in the light theme
- [x] A grid, scale bar and site outline give the map a metric scale
- [x] A corner can be placed inside an existing zone
- [x] A placed corner lands under the cursor, also at the panel's edges
- [x] Backspace and Enter work in the new zone's form after drawing
- [x] A double-click closes the zone with one closing corner
- [x] Corners snap onto neighbours' corners; Alt places freely

## Test Strategy

- `app/src/features/digitaltwin/utils/__tests__/topDownGeometry.test.ts`
- `app/src/features/digitaltwin/components/__tests__/TwinTopDown.test.ts`
- `app/src/features/digitaltwin/components/__tests__/ZoneAuthoringOverlay.test.tsx`
  (corner inside a zone, letterbox mapping, keys in the form, double-click)
- Manual check in both themes on a sample site.

## Notes
