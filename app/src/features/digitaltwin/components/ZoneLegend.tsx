/**
 * @file ZoneLegend.tsx
 * @description Colour key for the L2 zone types (keep-out / work-cell / charging /
 *   speed / room) so the meaning of each polygon colour is discoverable in the
 *   editor. Each swatch is drawn the way the map draws that type — a tint and
 *   an outline, a keep-out hatched and dashed — so the key reads like the map.
 *   The swatch colours are the zone type colours (data), not UI colours.
 * @feature digitaltwin
 */

import { memo } from 'react';
import { cn } from '@/shared/utils/cn';
import { TWIN_ZONE_COLORS } from '../store/twinZoneStore';
import type { TwinZoneType } from '../types/twin.types';

export const ZONE_TYPE_LABELS: Record<TwinZoneType, string> = {
  keepout: 'Keep-out',
  workcell: 'Work cell',
  charging: 'Charging',
  speed: 'Speed limit',
  room: 'Room / place',
};

/** A zone as the map draws it, at icon size: tint, outline, and the hatch of a keep-out. */
export const ZoneSwatch = memo(function ZoneSwatch({
  type,
  color,
  className,
}: {
  type: TwinZoneType | string;
  /** The zone's own colour; else its type's */
  color?: string;
  className?: string;
}) {
  const c = color || TWIN_ZONE_COLORS[type] || 'currentColor';
  const keepout = type === 'keepout';
  return (
    <svg viewBox="0 0 14 14" className={cn('h-3.5 w-3.5 shrink-0', className)} aria-hidden="true">
      <rect x="1" y="1" width="12" height="12" rx="3" fill={c} fillOpacity={keepout ? 0.12 : type === 'room' ? 0.18 : 0.26} />
      {keepout && (
        <path d="M1 9L9 1M3.5 13L13 3.5M8 13L13 8" stroke={c} strokeOpacity={0.6} strokeWidth="1.25" />
      )}
      <rect
        x="1"
        y="1"
        width="12"
        height="12"
        rx="3"
        fill="none"
        stroke={c}
        strokeWidth="1.5"
        strokeDasharray={keepout ? '3 2' : undefined}
      />
    </svg>
  );
});

export const ZoneLegend = memo(function ZoneLegend() {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1.5" aria-label="Zone colours">
      {(Object.keys(ZONE_TYPE_LABELS) as TwinZoneType[]).map((type) => (
        <span key={type} className="flex items-center gap-1.5 text-xs text-ink-tertiary">
          <ZoneSwatch type={type} />
          {ZONE_TYPE_LABELS[type]}
        </span>
      ))}
    </div>
  );
});
