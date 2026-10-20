import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceTestDesignProcessClock, processClockElapsedMs } from '../../scripts/ui-testing/test-design-process-clock.js';

test('active process time freezes at approval and resumes without counting human wait', () => {
  let clock = advanceTestDesignProcessClock(null, 'collecting_context', 'analyzing', '2026-10-20T10:00:00.000Z');
  clock = advanceTestDesignProcessClock(clock, 'analyzing', 'awaiting_answers', '2026-10-20T10:00:30.000Z');
  assert.equal(clock.elapsedMs, 30_000);
  assert.equal(processClockElapsedMs(clock, Date.parse('2026-10-20T10:10:00.000Z')), 30_000);
  clock = advanceTestDesignProcessClock(clock, 'awaiting_answers', 'generating_cases', '2026-10-20T10:10:00.000Z');
  assert.equal(processClockElapsedMs(clock, Date.parse('2026-10-20T10:10:12.000Z')), 42_000);
  clock = advanceTestDesignProcessClock(clock, 'generating_cases', 'preparation_complete', '2026-10-20T10:10:15.000Z');
  assert.equal(clock.elapsedMs, 45_000);
  assert.equal(processClockElapsedMs(clock, Date.parse('2026-10-20T10:20:00.000Z')), 45_000);
});

test('process clock preserves accumulated work through multiple user decision pauses', () => {
  let clock = advanceTestDesignProcessClock(null, 'collecting_context', 'analyzing', '2026-10-20T10:00:00.000Z');
  clock = advanceTestDesignProcessClock(clock, 'analyzing', 'waiting_for_confirmation', '2026-10-20T10:00:20.000Z');
  clock = advanceTestDesignProcessClock(clock, 'waiting_for_confirmation', 'preflighting', '2026-10-20T10:04:00.000Z');
  clock = advanceTestDesignProcessClock(clock, 'preflighting', 'preparation_complete', '2026-10-20T10:04:50.000Z');
  assert.equal(clock.elapsedMs, 70_000);
  assert.equal(clock.running, false);
});
