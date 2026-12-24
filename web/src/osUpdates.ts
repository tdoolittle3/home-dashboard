import { formatUptime } from './format';
import type { EntitySnapshot, OsUpdateRef } from './types';

export const OS_UPDATE_NOTICE_MS = 48 * 60 * 60 * 1000;

export interface UpcomingOsUpdate {
  ref: OsUpdateRef;
  /** When the patch window starts, epoch ms. */
  at: number;
}

/**
 * The servers whose next patch window starts within the notice period, soonest
 * first. Missing, unknown and unavailable sensors are simply not upcoming. Nor
 * is a start time that has passed: the sensors refresh hourly, so one can hold
 * the old time well into the window.
 */
export function upcomingOsUpdates(
  refs: OsUpdateRef[] | undefined,
  entities: Record<string, EntitySnapshot>,
  now: number,
): UpcomingOsUpdate[] {
  return (refs ?? [])
    .map((ref) => ({ ref, at: parseInstant(entities[ref.entity_id]?.state) }))
    .filter(({ at }) => at > now && at - now <= OS_UPDATE_NOTICE_MS)
    .sort((a, b) => a.at - b.at);
}

/** NaN for anything but an ISO timestamp; Date.parse alone accepts loose text. */
function parseInstant(state: string | undefined): number {
  return state && /^\d{4}-\d{2}-\d{2}T/.test(state) ? Date.parse(state) : NaN;
}

/** "Sat 8:30 AM" in the viewer's time zone; within 48 hours the weekday is unambiguous. */
export function formatStart(at: number): string {
  return new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

export function formatCountdown(at: number, now: number): string {
  const seconds = Math.floor((at - now) / 1000);
  return seconds < 60 ? 'in under a minute' : `in ${formatUptime(seconds)}`;
}
