import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readRecentSseTimestamps,
  findMatchingSseMs,
  computeStepSpeed,
  getPerformanceMetrics,
  getTelemetryCachePath,
} from '../src/telemetry.js';
import { parseTranscript } from '../src/transcript.js';
import { formatSpeedValue, formatTtft } from '../src/format.js';

describe('readRecentSseTimestamps & findMatchingSseMs', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-sse-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses glog http_helpers.go streamGenerateContent microsecond timestamps and ignores noise', () => {
    const logPath = path.join(tmpDir, 'cli-basic.log');
    const nowMs = new Date(2026, 5, 15, 16, 30, 0, 0).getTime();
    fs.writeFileSync(logPath, [
      'I0615 16:20:01.100000   24883 other.go:10] URL: https://example.com/v1internal:streamGenerateContent?alt=sse',
      'I0615 16:24:08.450343   24883 http_helpers.go:824] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
      'I0615 16:24:12.000500   24883 http_helpers.go:824] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
      'I0615 16:25:00.999400   24883 http_helpers.go:824] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
    ].join('\n') + '\n', 'utf8');

    const timestamps = readRecentSseTimestamps(logPath, nowMs);
    assert.equal(timestamps.length, 2);
    assert.equal(timestamps[0], new Date(2026, 5, 15, 16, 24, 8, 450).getTime());
    assert.equal(timestamps[1], new Date(2026, 5, 15, 16, 25, 0, 999).getTime());

    // findMatchingSseMs matches [startMs, endMs + 1000]
    const match = findMatchingSseMs(timestamps, timestamps[0] - 500, timestamps[0] + 100);
    assert.equal(match, timestamps[0]);
    assert.equal(findMatchingSseMs(timestamps, timestamps[1] + 5000, timestamps[1] + 6000), null);
  });

  it('handles backward and forward year rollover across Dec 31 / Jan 1 boundary', () => {
    const logPath = path.join(tmpDir, 'cli-rollover.log');
    fs.writeFileSync(logPath, [
      'I1231 23:59:50.250000   10001 http_helpers.go:824] URL: https://api.test/v1internal:streamGenerateContent?alt=sse',
      'I0101 00:00:05.750000   10001 http_helpers.go:824] URL: https://api.test/v1internal:streamGenerateContent?alt=sse',
    ].join('\n') + '\n', 'utf8');

    // Now is Jan 1, 2027 00:05 -> Dec 31 line rolls back to 2026, Jan 1 stays 2027
    const nowJan1 = new Date(2027, 0, 1, 0, 5, 0, 0).getTime();
    const tsJan1 = readRecentSseTimestamps(logPath, nowJan1);
    assert.equal(tsJan1.length, 2);
    assert.equal(tsJan1[0], new Date(2026, 11, 31, 23, 59, 50, 250).getTime());
    assert.equal(tsJan1[1], new Date(2027, 0, 1, 0, 0, 5, 750).getTime());

    // Now is Dec 31, 2026 23:59:59 -> Jan 1 line (clock slightly ahead) rolls forward to 2027
    const nowDec31 = new Date(2026, 11, 31, 23, 59, 59, 0).getTime();
    const tsDec31 = readRecentSseTimestamps(logPath, nowDec31);
    assert.equal(tsDec31.length, 2);
    assert.equal(tsDec31[0], new Date(2026, 11, 31, 23, 59, 50, 250).getTime());
    assert.equal(tsDec31[1], new Date(2027, 0, 1, 0, 0, 5, 750).getTime());
  });

  it('drops partial first line when reading from a tail offset (maxBytes < file size)', () => {
    const logPath = path.join(tmpDir, 'cli-tail.log');
    const nowMs = new Date(2026, 5, 15, 17, 0, 0, 0).getTime();
    const padding = 'noise line '.repeat(20) + '\n';
    const earlierLine = 'I0615 16:00:00.100000   100 http_helpers.go:824] URL: https://api/streamGenerateContent\n';
    const tailLine = 'I0615 16:59:00.200000   100 http_helpers.go:824] URL: https://api/streamGenerateContent\n';
    fs.writeFileSync(logPath, padding + earlierLine + tailLine, 'utf8');

    // Read only enough bytes to cut right into earlierLine and include all of tailLine
    const maxBytes = Buffer.byteLength(tailLine, 'utf8') + 30;
    const timestamps = readRecentSseTimestamps(logPath, nowMs, maxBytes);
    assert.equal(timestamps.length, 1);
    assert.equal(timestamps[0], new Date(2026, 5, 15, 16, 59, 0, 200).getTime());
  });

  it('fails open with empty array on missing or empty log files', () => {
    assert.deepEqual(readRecentSseTimestamps(path.join(tmpDir, 'nonexistent.log')), []);
    const emptyLog = path.join(tmpDir, 'empty.log');
    fs.writeFileSync(emptyLog, '', 'utf8');
    assert.deepEqual(readRecentSseTimestamps(emptyLog), []);
  });
});

describe('getPerformanceMetrics', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-perf-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('tracks live state machine working -> first SSE -> decode tok/s -> idle and holds last reading while idle', () => {
    const cacheDir = path.join(tmpDir, 'cache-live');
    const t0 = 1_780_000_000_000;
    const sseMs = t0 + 1200; // TTFT = 1200ms
    const baseData = {
      conversation_id: 'live-session-1',
      context_window: { total_output_tokens: 1000 },
    };

    // 1. Start working -> enters generating, no metrics yet
    const r1 = getPerformanceMetrics(
      { ...baseData, agent_state: 'working' },
      null,
      { cacheDir, now: t0, sseTimestamps: [] },
    );
    assert.deepEqual(r1, { speed: null, ttftMs: null });

    // Verify cache file written deterministically
    assert.ok(fs.existsSync(getTelemetryCachePath('live-session-1', cacheDir)));

    // 2. First SSE arrives while still working (no token delta yet) -> TTFT captured immediately
    const r2 = getPerformanceMetrics(
      { ...baseData, agent_state: 'working' },
      null,
      { cacheDir, now: t0 + 1500, sseTimestamps: [sseMs] },
    );
    assert.equal(r2.ttftMs, 1200);
    assert.equal(r2.speed, null);

    // 3. Output tokens grow while streaming -> live decode tok/s = 120 / ((2700 - 1200)/1000) = 80 tok/s
    const r3 = getPerformanceMetrics(
      { ...baseData, agent_state: 'working', context_window: { total_output_tokens: 1120 } },
      null,
      { cacheDir, now: t0 + 2700, sseTimestamps: [sseMs] },
    );
    assert.equal(r3.ttftMs, 1200);
    assert.ok(Math.abs(r3.speed - 80) < 1e-6);

    // 4. Transition to idle -> finalizes decode speed = 450 / ((4200 - 1200)/1000) = 150 tok/s
    const r4 = getPerformanceMetrics(
      { ...baseData, agent_state: 'idle', context_window: { total_output_tokens: 1450 } },
      null,
      { cacheDir, now: t0 + 4200, sseTimestamps: [sseMs] },
    );
    assert.equal(r4.ttftMs, 1200);
    assert.ok(Math.abs(r4.speed - 150) < 1e-6);

    // 5. Subsequent idle polls hold finalized speed & TTFT
    const r5 = getPerformanceMetrics(
      { ...baseData, agent_state: 'idle', context_window: { total_output_tokens: 1450 } },
      null,
      { cacheDir, now: t0 + 20_000, sseTimestamps: [] },
    );
    assert.equal(r5.ttftMs, 1200);
    assert.ok(Math.abs(r5.speed - 150) < 1e-6);
  });

  it('supports explicit cost.total_api_duration_ms deltas and explicit ttft_ms / latency.ttft_ms', () => {
    const cacheDir = path.join(tmpDir, 'cache-explicit');
    const t0 = 1_780_010_000_000;

    // Seed baseline total_api_duration_ms = 5000
    const first = getPerformanceMetrics(
      {
        conversation_id: 'explicit-session',
        ttft_ms: 850,
        cost: { total_api_duration_ms: 5000 },
        context_window: {
          current_usage: { input_tokens: 500, output_tokens: 80 },
        },
      },
      null,
      { cacheDir, now: t0, sseTimestamps: [] },
    );
    assert.equal(first.ttftMs, 850);
    assert.equal(first.speed, null);

    // Next response: +2000ms api duration, 250 output tokens -> 125 tok/s, latency.ttft_ms = 640
    const second = getPerformanceMetrics(
      {
        conversation_id: 'explicit-session',
        latency: { ttft_ms: 640 },
        cost: { total_api_duration_ms: 7000 },
        context_window: {
          current_usage: { input_tokens: 900, output_tokens: 250 },
        },
      },
      null,
      { cacheDir, now: t0 + 2500, sseTimestamps: [] },
    );
    assert.equal(second.ttftMs, 640);
    assert.ok(Math.abs(second.speed - 125) < 1e-6);

    // Resetting api_duration backwards clears cached speed cleanly
    const reset = getPerformanceMetrics(
      {
        conversation_id: 'explicit-session',
        cost: { total_api_duration_ms: 1000 },
        context_window: {
          current_usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
      null,
      { cacheDir, now: t0 + 5000, sseTimestamps: [] },
    );
    assert.equal(reset.speed, null);
  });

  it('computes cold-start speed and TTFT from transcript.lastPlannerStep + cli.log', () => {
    const cacheDir = path.join(tmpDir, 'cache-cold');
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    const cliLogPath = path.join(tmpDir, 'cold-cli.log');

    // Use local-time dates so glog timestamp matches ISO created_at deterministically
    const stepStart = new Date(2026, 6, 20, 14, 10, 0, 0);
    const sseTime = new Date(2026, 6, 20, 14, 10, 1, 500); // TTFT = 1500ms
    const stepEnd = new Date(2026, 6, 20, 14, 10, 6, 500); // decode = 5000ms

    fs.writeFileSync(transcriptPath, [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: new Date(stepStart.getTime() - 2000).toISOString(),
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: stepStart.toISOString(),
        output_tokens: 450,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'TOOL_CALL',
        created_at: stepEnd.toISOString(),
      }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        created_at: new Date(stepEnd.getTime() + 1000).toISOString(),
        output_tokens: 999,
      }),
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(
      cliLogPath,
      'I0720 14:10:01.500000   4242 http_helpers.go:824] URL: https://api.test/v1internal:streamGenerateContent?alt=sse\n',
      'utf8',
    );

    const parsed = parseTranscript(transcriptPath, { now: stepEnd.getTime() + 5000 });
    assert.equal(parsed.steps, 4);
    assert.ok(parsed.lastPlannerStep);
    assert.equal(parsed.lastPlannerStep.stepIndex, 2); // ERROR step skipped
    assert.equal(parsed.lastPlannerStep.outputTokens, 450);
    assert.equal(parsed.lastPlannerStep.startMs, stepStart.getTime());
    assert.equal(parsed.lastPlannerStep.endMs, stepEnd.getTime());
    assert.equal(parsed.lastPlannerStep.hasNextStep, true);

    const metrics = getPerformanceMetrics(
      { conversation_id: 'cold-session', agent_state: 'idle' },
      parsed,
      { cacheDir, cliLogPath, now: stepEnd.getTime() + 5000 },
    );

    assert.equal(metrics.ttftMs, 1500);
    // Decode speed = 450 / (5000ms / 1000) = 90 tok/s
    assert.ok(Math.abs(metrics.speed - 90) < 1e-6);
  });

  it('enforces TTFT and speed guardrails (decode cap 1500, total cap 2000, min duration 300ms)', () => {
    // Decode speed = 2000 / 1s = 2000 (> 1500 decode cap) -> falls back to total duration = 2000 / 2s = 1000
    assert.equal(computeStepSpeed(2000, 0, 1000, 2000), 1000);

    // Total speed > 2000 -> rejected (null)
    assert.equal(computeStepSpeed(5000, 0, 500, 1000), null);

    // Duration < 300ms -> rejected (null)
    assert.equal(computeStepSpeed(50, 0, 100, 250), null);

    // Explicit TTFT outside [50, 180000] and speed outside (0, 2000] are rejected
    const outOfBounds = getPerformanceMetrics(
      { ttft_ms: 20, speed: 5000 },
      null,
      { cacheDir: null, sseTimestamps: [] },
    );
    assert.deepEqual(outOfBounds, { speed: null, ttftMs: null });

    const tooSlowTtft = getPerformanceMetrics(
      { ttft_ms: 181_000, speed: -5 },
      null,
      { cacheDir: null, sseTimestamps: [] },
    );
    assert.deepEqual(tooSlowTtft, { speed: null, ttftMs: null });
  });
});

describe('formatSpeedValue & formatTtft', () => {
  it('formats speed with integer >= 100, 1 decimal < 100, and null outside guardrails', () => {
    assert.equal(formatSpeedValue(150.4), '150');
    assert.equal(formatSpeedValue(100), '100');
    assert.equal(formatSpeedValue(99.94), '99.9');
    assert.equal(formatSpeedValue(42.36), '42.4');
    assert.equal(formatSpeedValue(0.5), '0.5');
    assert.equal(formatSpeedValue(2000), '2000');

    assert.equal(formatSpeedValue(0), null);
    assert.equal(formatSpeedValue(-10), null);
    assert.equal(formatSpeedValue(2000.1), null);
    assert.equal(formatSpeedValue(Number.NaN), null);
    assert.equal(formatSpeedValue(null), null);
  });

  it('formats TTFT across ms / s / m+s ranges and enforces [50ms, 180s] bounds', () => {
    assert.equal(formatTtft(49), null);
    assert.equal(formatTtft(50), '50ms');
    assert.equal(formatTtft(680), '680ms');
    assert.equal(formatTtft(999), '999ms');
    assert.equal(formatTtft(1000), '1.0s');
    assert.equal(formatTtft(2440), '2.4s');
    assert.equal(formatTtft(59_940), '59.9s');
    assert.equal(formatTtft(60_000), '1m');
    assert.equal(formatTtft(72_000), '1m12s');
    assert.equal(formatTtft(119_600), '2m');
    assert.equal(formatTtft(180_000), '3m');
    assert.equal(formatTtft(180_001), null);
    assert.equal(formatTtft(null), null);
    assert.equal(formatTtft(undefined), null);
  });
});
