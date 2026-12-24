import { describe, expect, it } from 'vitest';
import { formatCountdown, upcomingOsUpdates } from '../src/osUpdates';
import type { EntitySnapshot, OsUpdateRef } from '../src/types';

const HOUR = 3_600_000;
const SNIBBLY = Date.parse('2027-01-02T15:30:00+00:00');
const LADYBIRD = SNIBBLY + 24 * HOUR;

const refs: OsUpdateRef[] = [
  { entity_id: 'sensor.ladybird_next_os_update', name: 'ladybird', affects: 'DNS' },
  { entity_id: 'sensor.snibbly_next_os_update', name: 'snibbly', affects: 'LLMs' },
];

const entity = (entity_id: string, state: string, missing = false): EntitySnapshot => ({
  entity_id,
  state,
  friendlyName: null,
  unit: null,
  deviceClass: 'timestamp',
  icon: null,
  lastChanged: null,
  attributes: {},
  missing,
});

const both = {
  'sensor.snibbly_next_os_update': entity('sensor.snibbly_next_os_update', '2027-01-02T15:30:00+00:00'),
  'sensor.ladybird_next_os_update': entity('sensor.ladybird_next_os_update', '2027-01-03T15:30:00+00:00'),
};

const names = (now: number, entities: Record<string, EntitySnapshot> = both) =>
  upcomingOsUpdates(refs, entities, now).map(({ ref }) => ref.name);

describe('upcomingOsUpdates', () => {
  it('appears exactly 48 hours ahead', () => {
    expect(names(SNIBBLY - 48 * HOUR - 1)).toEqual([]);
    expect(names(SNIBBLY - 48 * HOUR)).toEqual(['snibbly']);
  });

  it('lists both servers soonest first while the windows overlap', () => {
    expect(names(LADYBIRD - 48 * HOUR + HOUR)).toEqual(['snibbly', 'ladybird']);
  });

  it('drops a server at its start time even though the sensor still holds it', () => {
    expect(names(SNIBBLY - 1)).toEqual(['snibbly', 'ladybird']);
    expect(names(SNIBBLY)).toEqual(['ladybird']);
    expect(names(LADYBIRD + 5 * 60_000)).toEqual([]);
  });

  it('ignores missing, unknown, unavailable and malformed sensors', () => {
    const now = SNIBBLY - HOUR;
    expect(names(now, {})).toEqual([]);
    for (const state of ['unknown', 'unavailable', '', 'None', '2027', '2027-99-99T00:00:00Z']) {
      const id = 'sensor.snibbly_next_os_update';
      expect(names(now, { [id]: entity(id, state, state === 'unavailable') })).toEqual([]);
    }
    expect(upcomingOsUpdates(undefined, both, now)).toEqual([]);
  });
});

describe('formatCountdown', () => {
  it('counts down in days, hours and minutes', () => {
    expect(formatCountdown(SNIBBLY, SNIBBLY - 45.5 * HOUR)).toBe('in 1d 21h');
    expect(formatCountdown(SNIBBLY, SNIBBLY - 90 * 60_000)).toBe('in 1h 30m');
    expect(formatCountdown(SNIBBLY, SNIBBLY - 60_000)).toBe('in 1m');
    expect(formatCountdown(SNIBBLY, SNIBBLY - 59_999)).toBe('in under a minute');
  });
});
