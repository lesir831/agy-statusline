import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAntigravityDir, getCacheDir } from './config.js';

const MIN_DURATION_MS = 300;
const MIN_API_DELTA_MS = 500;
const MIN_TTFT_MS = 50;
const MAX_TTFT_MS = 180_000;
const MAX_PLAUSIBLE_SPEED = 2000;
const MAX_DECODE_SPEED = 1500;
const CLI_LOG_TAIL_BYTES = 65_536;

// Matches Antigravity glog SSE first-response lines:
// I1211 16:24:08.450343   24883 http_helpers.go:824] URL: https://.../v1internal:streamGenerateContent?alt=sse
const SSE_LOG_LINE_RE =
  /^I(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d{6})\s+\d+\s+http_helpers\.go:\d+\]\s+URL:\s+\S*streamGenerateContent\b/;

function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isValidTtft(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= MIN_TTFT_MS && ms <= MAX_TTFT_MS;
}

function isValidSpeed(speed) {
  return typeof speed === 'number' && Number.isFinite(speed) && speed > 0 && speed <= MAX_PLAUSIBLE_SPEED;
}

function isOptionsBag(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if ('lastPlannerStep' in obj || 'rawContent' in obj || 'maxHistoricalCache' in obj || 'steps' in obj) {
    return false;
  }
  return (
    'cacheDir' in obj ||
    'now' in obj ||
    'cliLogPath' in obj ||
    'sseTimestamps' in obj ||
    'transcriptPath' in obj ||
    'transcript' in obj
  );
}

/**
 * Resolve the per-session telemetry state cache path.
 *
 * @param {string} sessionKey - Transcript path or conversation/session identifier
 * @param {string|null} [cacheDir] - Optional override directory (defaults to `<cacheDir>/telemetry`)
 * @returns {string}
 */
export function getTelemetryCachePath(sessionKey, cacheDir = null) {
  const dir = cacheDir || path.join(getCacheDir(), 'telemetry');
  const str = String(sessionKey || '');
  const normalized = (path.isAbsolute(str) || str.includes('/') || str.includes('\\'))
    ? path.resolve(str)
    : str;
  const hash = createHash('sha256').update(normalized).digest('hex');
  return path.join(dir, `${hash}.json`);
}

function readState(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      phase: raw.phase === 'generating' ? 'generating' : 'idle',
      reqStartMs: isCount(raw.reqStartMs) ? raw.reqStartMs : null,
      baseTotalOut: isCount(raw.baseTotalOut) ? raw.baseTotalOut : null,
      firstTokenMs: isCount(raw.firstTokenMs) ? raw.firstTokenMs : null,
      firstTokenOut: isCount(raw.firstTokenOut) ? raw.firstTokenOut : null,
      lastTotalOut: isCount(raw.lastTotalOut) ? raw.lastTotalOut : null,
      lastUpdateMs: isCount(raw.lastUpdateMs) ? raw.lastUpdateMs : null,
      lastStepIndex: Number.isInteger(raw.lastStepIndex) ? raw.lastStepIndex : -1,
      apiDurationMs: isCount(raw.apiDurationMs) ? raw.apiDurationMs : null,
      usageKey: typeof raw.usageKey === 'string' ? raw.usageKey : null,
      ttftMs: isValidTtft(raw.ttftMs) ? raw.ttftMs : null,
      speed: isValidSpeed(raw.speed) ? raw.speed : null,
    };
  } catch {
    return null;
  }
}

function writeState(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    const tmpPath = `${filePath}.${suffix}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Telemetry cache is cosmetic; fail open on filesystem errors
  }
}

/**
 * Tail-read the last `maxBytes` (default 64 KiB) of `cli.log` and extract
 * `http_helpers.go` `streamGenerateContent` first-SSE timestamps in epoch ms.
 * Handles year rollover cleanly.
 *
 * @param {string|null} [cliLogPath=null]
 * @param {number} [nowMs=Date.now()]
 * @param {number} [maxBytes=65536]
 * @returns {number[]}
 */
export function readRecentSseTimestamps(
  cliLogPath = null,
  nowMs = Date.now(),
  maxBytes = CLI_LOG_TAIL_BYTES
) {
  const targetPath = cliLogPath || path.join(getAntigravityDir(), 'cli.log');
  let fd = null;
  try {
    fd = fs.openSync(targetPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.size) return [];

    const readSize = Math.min(stat.size, Math.max(1, maxBytes));
    const offset = stat.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
    const content = buf.subarray(0, bytesRead).toString('utf8');

    const refYear = new Date(nowMs).getFullYear();
    const lines = content.split('\n');
    const startIdx = offset > 0 ? 1 : 0;
    const timestamps = [];

    for (let i = startIdx; i < lines.length; i++) {
      const m = SSE_LOG_LINE_RE.exec(lines[i]);
      if (!m) continue;

      const month = Number.parseInt(m[1], 10) - 1;
      const day = Number.parseInt(m[2], 10);
      const hour = Number.parseInt(m[3], 10);
      const min = Number.parseInt(m[4], 10);
      const sec = Number.parseInt(m[5], 10);
      const ms = Math.round(Number.parseInt(m[6], 10) / 1000);

      let ts = new Date(refYear, month, day, hour, min, sec, ms).getTime();
      if (ts - nowMs > 48 * 3600 * 1000) {
        ts = new Date(refYear - 1, month, day, hour, min, sec, ms).getTime();
      } else if (nowMs - ts > 330 * 24 * 3600 * 1000) {
        ts = new Date(refYear + 1, month, day, hour, min, sec, ms).getTime();
      }

      if (Number.isFinite(ts)) {
        timestamps.push(ts);
      }
    }

    return timestamps;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Find the first SSE timestamp matching a request window `[startMs, endMs + 1000]`.
 *
 * @param {number[]} timestamps
 * @param {number} startMs
 * @param {number} endMs
 * @returns {number|null}
 */
export function findMatchingSseMs(timestamps, startMs, endMs) {
  if (!Array.isArray(timestamps) || timestamps.length === 0) return null;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;

  const upper = endMs + 1000;
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    if (ts >= startMs && ts <= upper) {
      return ts;
    }
  }
  return null;
}

/**
 * Compute output speed (tok/s) from token delta and timing anchors.
 * Prefers pure decode duration (`endMs - firstMs`, capped at `1500 tok/s`),
 * falling back to total duration (`endMs - startMs`, capped at `2000 tok/s`).
 *
 * @param {number} outputTokens
 * @param {number|null} startMs
 * @param {number|null} firstMs
 * @param {number|null} endMs
 * @returns {number|null}
 */
export function computeStepSpeed(outputTokens, startMs, firstMs, endMs) {
  if (!isPositiveFinite(outputTokens)) return null;

  if (Number.isFinite(firstMs) && Number.isFinite(endMs)) {
    const decodeMs = endMs - firstMs;
    if (decodeMs >= MIN_DURATION_MS) {
      const decodeSpeed = outputTokens / (decodeMs / 1000);
      if (decodeSpeed > 0 && decodeSpeed <= MAX_DECODE_SPEED) {
        return decodeSpeed;
      }
    }
  }

  if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
    const totalMs = endMs - startMs;
    if (totalMs >= MIN_DURATION_MS) {
      const totalSpeed = outputTokens / (totalMs / 1000);
      if (isValidSpeed(totalSpeed)) {
        return totalSpeed;
      }
    }
  }

  return null;
}

/**
 * Compute live and persisted output speed (`tok/s`) and Time-To-First-Token (`ttftMs`).
 * Combines:
 *   1. Explicit telemetry fields (`ttft_ms` / `latency.ttft_ms` / `cost.total_api_duration_ms`)
 *   2. Live `agent_state` transitions (`working`/`thinking` <-> `idle`/`tool_use`) + `cli.log` SSE
 *   3. `transcript.lastPlannerStep` + `cli.log` cold-start fallback
 *
 * @param {Record<string, any>|null} agyData
 * @param {Record<string, any>|null} [transcript=null]
 * @param {Object} [options={}]
 * @param {number} [options.now]
 * @param {string|null} [options.cacheDir]
 * @param {string|null} [options.cliLogPath]
 * @param {number[]} [options.sseTimestamps]
 * @param {string} [options.transcriptPath]
 * @returns {{ speed: number|null, ttftMs: number|null }}
 */
export function getPerformanceMetrics(agyData, transcript = null, options = {}) {
  let resolvedTranscript = transcript;
  let resolvedOptions = options;
  if (
    arguments.length === 2 &&
    isOptionsBag(transcript)
  ) {
    resolvedOptions = transcript;
    resolvedTranscript = transcript.transcript ?? null;
  }
  resolvedOptions = resolvedOptions && typeof resolvedOptions === 'object' ? resolvedOptions : {};

  const now = Number.isFinite(resolvedOptions.now) ? resolvedOptions.now : Date.now();
  const sessionKey = String(
    resolvedOptions.transcriptPath ||
    agyData?.transcript_path ||
    agyData?.session_id ||
    agyData?.conversation_id ||
    ''
  ).trim();

  const usage =
    agyData?.context_window?.current_usage ||
    agyData?.context_window ||
    resolvedTranscript?.usage?.current_usage ||
    resolvedTranscript?.usage ||
    null;

  const totalOut =
    agyData?.context_window?.total_output_tokens ??
    resolvedTranscript?.usage?.total_output_tokens ??
    null;

  const currentOut =
    agyData?.context_window?.current_usage?.output_tokens ??
    resolvedTranscript?.usage?.current_usage?.output_tokens ??
    null;

  const agentState = String(agyData?.agent_state || '').trim().toLowerCase();
  const isGenerating = agentState === 'working' || agentState === 'thinking';

  const explicitTtft =
    agyData?.ttft_ms ??
    agyData?.latency?.ttft_ms ??
    null;

  const explicitSpeed =
    agyData?.output_speed ??
    agyData?.speed ??
    null;

  const explicitApiDurationMs =
    agyData?.cost?.total_api_duration_ms ??
    agyData?.cost?.total_duration_ms ??
    agyData?.total_api_duration_ms ??
    null;

  let sseTimestampsCache = Array.isArray(resolvedOptions.sseTimestamps)
    ? resolvedOptions.sseTimestamps
    : null;
  const getSseTimestamps = () => {
    if (sseTimestampsCache === null) {
      sseTimestampsCache = readRecentSseTimestamps(resolvedOptions.cliLogPath || null, now);
    }
    return sseTimestampsCache;
  };

  const cacheDisabled = resolvedOptions.cacheDir === null;
  const file = !cacheDisabled && sessionKey
    ? getTelemetryCachePath(sessionKey, resolvedOptions.cacheDir || null)
    : null;
  const prev = file ? readState(file) : null;

  const next = prev ? { ...prev } : {
    phase: 'idle',
    reqStartMs: null,
    baseTotalOut: isCount(totalOut) ? totalOut : 0,
    firstTokenMs: null,
    firstTokenOut: null,
    lastTotalOut: isCount(totalOut) ? totalOut : 0,
    lastUpdateMs: now,
    lastStepIndex: -1,
    apiDurationMs: null,
    usageKey: null,
    ttftMs: null,
    speed: null,
  };

  // Path A: Explicit cumulative API duration delta
  if (isCount(explicitApiDurationMs) && usage) {
    const output = usage?.output_tokens ?? totalOut;
    const usageKey = [
      usage.input_tokens ?? 0,
      output ?? 0,
      usage.cache_creation_input_tokens ?? 0,
      usage.cache_read_input_tokens ?? 0,
    ].join(':');

    if (prev && isCount(prev.apiDurationMs)) {
      if (explicitApiDurationMs < prev.apiDurationMs) {
        next.speed = null;
      } else if (explicitApiDurationMs > prev.apiDurationMs) {
        const deltaMs = explicitApiDurationMs - prev.apiDurationMs;
        const isNewResponse = usageKey !== prev.usageKey && isPositiveFinite(output);
        if (isNewResponse && deltaMs >= MIN_API_DELTA_MS) {
          const calc = output / (deltaMs / 1000);
          if (isValidSpeed(calc)) {
            next.speed = calc;
          }
        }
      }
    }
    next.apiDurationMs = explicitApiDurationMs;
    next.usageKey = usageKey;
  }

  let justFinalizedLive = false;

  // Path B: Live wall-clock state machine driven by agent_state + output token growth + cli.log SSE
  if (isGenerating) {
    if (next.phase !== 'generating' || next.reqStartMs === null) {
      next.phase = 'generating';
      next.reqStartMs = now;
      next.baseTotalOut = isCount(totalOut) ? totalOut : (next.lastTotalOut ?? 0);
      next.firstTokenMs = null;
      next.firstTokenOut = null;
    } else {
      const sseTs = findMatchingSseMs(getSseTimestamps(), next.reqStartMs, now);
      if (next.firstTokenMs === null && sseTs !== null) {
        next.firstTokenMs = sseTs;
        const measuredTtft = sseTs - next.reqStartMs;
        if (isValidTtft(measuredTtft)) {
          next.ttftMs = measuredTtft;
        }
      }

      if (isCount(totalOut) && isCount(next.baseTotalOut) && totalOut > next.baseTotalOut) {
        if (next.firstTokenMs === null) {
          next.firstTokenMs = sseTs !== null ? sseTs : now;
          next.firstTokenOut = totalOut;
          const measuredTtft = next.firstTokenMs - next.reqStartMs;
          if (isValidTtft(measuredTtft)) {
            next.ttftMs = measuredTtft;
          }
        }
        const deltaOut = totalOut - next.baseTotalOut;
        const liveSpeed = computeStepSpeed(deltaOut, next.reqStartMs, next.firstTokenMs, now);
        if (isValidSpeed(liveSpeed)) {
          next.speed = liveSpeed;
        }
      }
    }
  } else if (next.phase === 'generating' && next.reqStartMs !== null) {
    const endMs = now;
    const deltaFromTotal =
      isCount(totalOut) && isCount(next.baseTotalOut) && totalOut > next.baseTotalOut
        ? totalOut - next.baseTotalOut
        : 0;
    const deltaOut = deltaFromTotal > 0 ? deltaFromTotal : (isPositiveFinite(currentOut) ? currentOut : 0);

    let firstMs = next.firstTokenMs;
    if (firstMs === null) {
      firstMs = findMatchingSseMs(getSseTimestamps(), next.reqStartMs, endMs);
    }
    if (firstMs !== null) {
      const measuredTtft = firstMs - next.reqStartMs;
      if (isValidTtft(measuredTtft)) {
        next.ttftMs = measuredTtft;
      }
    }
    if (deltaOut > 0) {
      const finalSpeed = computeStepSpeed(deltaOut, next.reqStartMs, firstMs, endMs);
      if (isValidSpeed(finalSpeed)) {
        next.speed = finalSpeed;
      }
    }

    next.phase = 'idle';
    next.firstTokenMs = null;
    next.firstTokenOut = null;
    justFinalizedLive = true;

    const stepIndex = resolvedTranscript?.lastPlannerStep?.stepIndex;
    if (Number.isInteger(stepIndex)) {
      next.lastStepIndex = Math.max(next.lastStepIndex, stepIndex);
    }
  }

  // Path C: Transcript lastPlannerStep + cli.log cold-start fallback
  const step = resolvedTranscript?.lastPlannerStep;
  if (
    step &&
    isPositiveFinite(step.outputTokens) &&
    Number.isFinite(step.startMs) &&
    next.phase !== 'generating'
  ) {
    const isNewerStep =
      !justFinalizedLive &&
      Number.isInteger(step.stepIndex) &&
      step.stepIndex > next.lastStepIndex;
    const needsFallback = next.speed === null || next.ttftMs === null;

    if (isNewerStep || needsFallback) {
      const endMs = Number.isFinite(step.endMs) ? step.endMs : now;
      const sseTs = findMatchingSseMs(getSseTimestamps(), step.startMs, endMs);

      if (sseTs !== null) {
        const coldTtft = sseTs - step.startMs;
        if (isValidTtft(coldTtft) && (isNewerStep || next.ttftMs === null)) {
          next.ttftMs = coldTtft;
        }
      }

      if (Number.isFinite(step.endMs)) {
        const coldSpeed = computeStepSpeed(step.outputTokens, step.startMs, sseTs, step.endMs);
        if (isValidSpeed(coldSpeed) && (isNewerStep || next.speed === null)) {
          next.speed = coldSpeed;
        }
      }

      if (Number.isInteger(step.stepIndex) && step.stepIndex > next.lastStepIndex) {
        next.lastStepIndex = step.stepIndex;
      }
    }
  }

  if (isCount(totalOut)) {
    next.lastTotalOut = totalOut;
  }
  next.lastUpdateMs = now;

  if (file) {
    writeState(file, next);
  }

  return {
    speed: isValidSpeed(explicitSpeed) ? explicitSpeed : next.speed,
    ttftMs: isValidTtft(explicitTtft) ? explicitTtft : next.ttftMs,
  };
}
