import type { CameraPolicy, EntitySnapshot, FrigateSummary } from './types';

export interface MountGroup {
  mount: string;
  /** Other mount paths that report identical figures, so share a filesystem. */
  alsoServes: string[];
  totalMb: number | null;
  usedMb: number | null;
  freeMb: number | null;
}

export type SizedMountGroup = MountGroup & { totalMb: number; usedMb: number; freeMb: number };

/**
 * Frigate reports one row per configured path, so several paths on one
 * filesystem come back with identical figures - on this host `recordings` and
 * `clips` are the same disk. Group by those figures so the same drive is not
 * counted or drawn twice.
 */
export function groupMounts(storage: FrigateSummary['storage']): MountGroup[] {
  const groups = new Map<string, MountGroup>();

  for (const entry of storage) {
    const key = `${entry.totalMb}|${entry.usedMb}|${entry.freeMb}`;
    const existing = groups.get(key);
    if (existing) {
      existing.alsoServes.push(entry.mount);
    } else {
      groups.set(key, {
        mount: entry.mount,
        alsoServes: [],
        totalMb: entry.totalMb,
        usedMb: entry.usedMb,
        freeMb: entry.freeMb,
      });
    }
  }

  return [...groups.values()];
}

export const MIB = 1_048_576;

const UNIT_MB: Record<string, number> = {
  B: 1 / MIB,
  kB: 1e3 / MIB,
  KB: 1e3 / MIB,
  MB: 1e6 / MIB,
  GB: 1e9 / MIB,
  TB: 1e12 / MIB,
  KiB: 1 / 1024,
  MiB: 1,
  GiB: 1024,
  TiB: 1024 * 1024,
};

/**
 * A size sensor's reading in MiB, or null when it cannot be one: entity
 * missing, state not a number, or a unit that is not a byte count. HA's GB is
 * decimal (the storage guard divides by 1e9) while Frigate's figures are
 * binary, so the two differ by 7% until converted to one unit.
 */
export function toMb(entity: EntitySnapshot | undefined): number | null {
  if (!entity || entity.missing) return null;
  const value = Number(entity.state);
  if (!Number.isFinite(value) || value < 0) return null;
  const factor = UNIT_MB[entity.unit ?? ''];
  return factor === undefined ? null : value * factor;
}

export function hasSizes(group: MountGroup): group is SizedMountGroup {
  return group.totalMb !== null && group.usedMb !== null && group.freeMb !== null && group.totalMb > 0;
}

/**
 * The hard drive is the largest filesystem Frigate reports; the remainder are
 * small tmpfs mounts that say more as a line of text than as a chart.
 */
export function splitStorage(storage: FrigateSummary['storage']): {
  disk: SizedMountGroup | undefined;
  others: MountGroup[];
} {
  const groups = groupMounts(storage);
  const disk = groups.filter(hasSizes).sort((a, b) => b.totalMb - a.totalMb)[0];
  return { disk, others: groups.filter((group) => group !== disk) };
}

/** "1 day", "5 days", "12 hours" - Frigate allows fractions of a day. */
export function formatDays(days: number): string {
  const [value, unit] = days > 0 && days < 1 ? [Math.round(days * 24), 'hour'] : [Math.round(days * 10) / 10, 'day'];
  return `${value} ${unit}${value === 1 ? '' : 's'}`;
}

/**
 * A camera's retention as one plain sentence, e.g. "Everything for 1 day,
 * motion for 5 days, events for up to 10 days". Each rule only adds footage
 * older than the rules before it reach, so one that reaches no further is left
 * out of the sentence.
 */
export function describePolicy(policy: CameraPolicy): string {
  if (!policy.recording) return 'Not recording';
  const { continuousDays, motionDays, alertDays, detectionDays } = policy;
  if ([continuousDays, motionDays, alertDays, detectionDays].every((days) => days === null)) return 'Retention unknown';

  const parts: string[] = [];
  let covered = 0;
  const add = (what: string, days: number) => {
    if (days <= covered) return;
    parts.push(`${what} ${formatDays(days)}`);
    covered = days;
  };
  add('everything for', continuousDays ?? 0);
  add('motion for', motionDays ?? 0);
  if (policy.detecting) {
    const split = alertDays !== null && detectionDays !== null && alertDays !== detectionDays;
    add(split ? 'events for up to' : 'events for', Math.max(alertDays ?? 0, detectionDays ?? 0));
  }

  if (parts.length === 0) return 'Nothing is kept';
  // One rule means nothing outlives it, which is worth saying outright.
  if (parts.length === 1) parts.push('then deleted');
  const sentence = parts.join(', ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** The finer print under the sentence: each event class and the snapshots, or why there are none. */
export function policyDetails(policy: CameraPolicy): string[] {
  if (!policy.detecting) return ['object detection is off, so no new events or snapshots'];
  const parts: string[] = [];
  if (policy.recording && policy.alertDays !== null) parts.push(`alerts ${formatDays(policy.alertDays)}`);
  if (policy.recording && policy.detectionDays !== null) parts.push(`detections ${formatDays(policy.detectionDays)}`);
  if (policy.snapshots) {
    const { defaultDays, byObject } = policy.snapshots;
    const objects = Object.entries(byObject).map(([label, days]) => `${label} ${formatDays(days)}`);
    const base = defaultDays === null ? 'kept' : formatDays(defaultDays);
    parts.push(`snapshots ${base}${objects.length > 0 ? ` (${objects.join(', ')})` : ''}`);
  }
  return parts;
}

const WORDS: Record<string, string> = { llm: 'LLM', db: 'database' };

/** Any dataset label as words: "vision_db" -> "Vision database". */
export function datasetLabel(name: string): string {
  const words = name
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => WORDS[word.toLowerCase()] ?? word)
    .join(' ');
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

export interface GuardState {
  level: 'ok' | 'degraded' | 'outage' | 'unknown';
  title: string;
  reason: string | null;
}

/** The storage guard's binary_sensor as a banner. Its attributes carry the severity and the why. */
export function guardState(entity: EntitySnapshot | undefined): GuardState {
  if (!entity || entity.missing || (entity.state !== 'on' && entity.state !== 'off')) {
    return { level: 'unknown', title: 'Storage guard not reporting', reason: null };
  }
  const raw = entity.attributes['reason'];
  const reason = typeof raw === 'string' && raw.trim() !== '' ? raw : null;
  if (entity.state === 'off') return { level: 'ok', title: 'Storage OK', reason };
  return entity.attributes['status'] === 'critical'
    ? { level: 'outage', title: 'Storage critical', reason }
    : { level: 'degraded', title: 'Storage needs attention', reason };
}
