import { describe, expect, it } from 'vitest';
import { datasetLabel, describePolicy, formatDays, guardState, policyDetails, toMb } from '../src/storage';
import type { CameraPolicy, EntitySnapshot } from '../src/types';

const policy = (over: Partial<CameraPolicy> = {}): CameraPolicy => ({
  recording: true,
  detecting: true,
  continuousDays: 1,
  motionDays: 5,
  alertDays: 10,
  detectionDays: 10,
  snapshots: null,
  ...over,
});

const entity = (over: Partial<EntitySnapshot> = {}): EntitySnapshot => ({
  entity_id: 'binary_sensor.guard',
  state: 'on',
  friendlyName: null,
  unit: null,
  deviceClass: 'problem',
  icon: null,
  lastChanged: null,
  attributes: {},
  missing: false,
  ...over,
});

describe('describePolicy', () => {
  it('says how long each kind of footage is kept', () => {
    expect(describePolicy(policy())).toBe('Everything for 1 day, motion for 5 days, events for 10 days');
    expect(describePolicy(policy({ detectionDays: 7 }))).toBe(
      'Everything for 1 day, motion for 5 days, events for up to 10 days',
    );
  });

  it('leaves out rules that keep nothing extra', () => {
    expect(describePolicy(policy({ motionDays: 0 }))).toBe('Everything for 1 day, events for 10 days');
    expect(describePolicy(policy({ motionDays: 1, alertDays: 1, detectionDays: 1 }))).toBe(
      'Everything for 1 day, then deleted',
    );
    expect(describePolicy(policy({ continuousDays: 0, motionDays: 2 }))).toBe('Motion for 2 days, events for 10 days');
  });

  it('does not promise events on a camera without object detection', () => {
    expect(describePolicy(policy({ detecting: false }))).toBe('Everything for 1 day, motion for 5 days');
    expect(policyDetails(policy({ detecting: false }))[0]).toContain('object detection is off');
  });

  it('says a camera with no motion tier keeps one day only, rather than "motion for 0 days"', () => {
    expect(describePolicy(policy({ motionDays: 0, detecting: false }))).toBe('Everything for 1 day, then deleted');
  });

  it('separates not recording, keeping nothing and not knowing', () => {
    const none = { continuousDays: 0, motionDays: 0, alertDays: 0, detectionDays: 0 };
    const unknown = { continuousDays: null, motionDays: null, alertDays: null, detectionDays: null };
    expect(describePolicy(policy({ recording: false }))).toBe('Not recording');
    expect(describePolicy(policy(none))).toBe('Nothing is kept');
    expect(describePolicy(policy(unknown))).toBe('Retention unknown');
  });
});

describe('policyDetails', () => {
  it('lists each event class and the snapshots', () => {
    const snapshots = { defaultDays: 60, byObject: { person: 180 } };
    expect(policyDetails(policy({ detectionDays: 7, snapshots }))).toEqual([
      'alerts 10 days',
      'detections 7 days',
      'snapshots 60 days (person 180 days)',
    ]);
  });
});

describe('labels', () => {
  it('formats fractions of a day as hours', () => {
    expect([0.5, 1, 1.5, 0].map(formatDays)).toEqual(['12 hours', '1 day', '1.5 days', '0 days']);
  });

  it('turns any dataset label into words', () => {
    expect(['models', 'vision_db', 'llm_builds', 'brand-new'].map(datasetLabel)).toEqual([
      'Models',
      'Vision database',
      'LLM builds',
      'Brand new',
    ]);
  });
});

describe('toMb', () => {
  it('converts decimal GB to binary, and leaves GiB alone', () => {
    expect(toMb(entity({ state: '1.073741824', unit: 'GB' }))).toBeCloseTo(1024, 6);
    expect(toMb(entity({ state: '1', unit: 'GiB' }))).toBe(1024);
    expect(toMb(entity({ state: 'unknown', unit: 'GB' }))).toBeNull();
  });
});

describe('guardState', () => {
  it('carries the severity and reason from the attributes', () => {
    const attributes = { status: 'warning', reason: 'disk 86% >= 85%' };
    expect(guardState(entity({ attributes }))).toMatchObject({ level: 'degraded', reason: 'disk 86% >= 85%' });
    expect(guardState(entity({ attributes: { status: 'critical' } })).level).toBe('outage');
    expect(guardState(entity({ state: 'off' })).level).toBe('ok');
  });

  it('never calls a silent guard OK', () => {
    expect(guardState(undefined).level).toBe('unknown');
    expect(guardState(entity({ state: 'unavailable' })).level).toBe('unknown');
  });
});
