import { describe, expect, it } from 'vitest';
import {
  CREATE_JUNCTION_HINT,
  POLL_FALLBACK_INTERVAL_MS,
  isControllerSafeForManual,
  manualControlBlockReason,
  shouldResyncForEvent,
} from './dashboard';

describe('dashboard safety helpers', () => {
  it('only treats ONLINE as safe for manual control', () => {
    expect(isControllerSafeForManual('ONLINE')).toBe(true);
    expect(isControllerSafeForManual('DEGRADED')).toBe(false);
    expect(isControllerSafeForManual('OFFLINE')).toBe(false);
    expect(isControllerSafeForManual('UNKNOWN')).toBe(false);
    expect(isControllerSafeForManual(null)).toBe(false);
  });

  it('explains why manual control is blocked', () => {
    expect(manualControlBlockReason('ONLINE', false, true)).toBeNull();
    expect(manualControlBlockReason('DEGRADED', false, true)).toContain('ONLINE');
    expect(manualControlBlockReason('ONLINE', true, true)).toContain('transition');
    expect(manualControlBlockReason('ONLINE', false, false)).toContain('Select');
  });

  it('points users to the actual create-junction screen', () => {
    expect(CREATE_JUNCTION_HINT).toContain('System Settings');
    expect(CREATE_JUNCTION_HINT).not.toContain('Create one in Junctions');
  });

  it('resyncs for state events but not heartbeats', () => {
    expect(shouldResyncForEvent('controller.timed_out')).toBe(true);
    expect(shouldResyncForEvent('system.connected')).toBe(true);
    expect(shouldResyncForEvent('system.heartbeat')).toBe(false);
  });

  it('uses a single low-frequency fallback poll interval', () => {
    expect(POLL_FALLBACK_INTERVAL_MS).toBeGreaterThanOrEqual(10_000);
  });
});
