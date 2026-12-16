import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAntigravityDir, getCacheDir } from './config.js';
import { readConversationTelemetry } from './gen-metadata.js';

const MIN_DURATION_MS = 300;
const MIN_API_DELTA_MS = 500;
const MIN_TTFT_MS = 50;
const MAX_TTFT_MS = 180_000;
const MAX_PLAUSIBLE_SPEED = 2000;
const MAX_DECODE_SPEED = 1500;
const CLI_LOG_TAIL_BYTES = 524_288;
const MAX_FALLBACK_LOGS = 3;

// Matches Antigravity glog SSE first-response lines:
// I1214 19:33:29.755170   18456 http_helpers.go:816] URL: https://.../v1internal:streamGenerateContent?alt=sse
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
    'conversationDbPath' in obj ||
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
      lastSseMs: isCount(raw.lastSseMs) ? raw.lastSseMs : null,
      lastCompletedSseMs: isCount(raw.lastCompletedSseMs) ? raw.lastCompletedSseMs : null,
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
 * Tail-read the last `maxBytes` (default 512 KiB) of `cli.log` and extract
 * `http_helpers.go` `streamGenerateContent` first-SSE timestamps in epoch ms.
 * Handles year rollover cleanly.
 *
 * @param {string|null} [cliLogPath=null]
 * @param {number} [nowMs=Date.now()]
 * @param {number} [maxBytes=524288]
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
 * Fallback across recent `log/cli-*.log` files for multi-tab AGY sessions where
 * the `cli.log` symlink points to a newer sibling CLI tab.
 */
function readMultiLogSseTimestamps(primaryPath, nowMs, minStartMs) {
  const merged = [];
  const seenFiles = new Set();
  const addFrom = (filePath) => {
    try {
      const real = fs.realpathSync(filePath);
      if (seenFiles.has(real)) return;
      seenFiles.add(real);
    } catch {
      if (seenFiles.has(filePath)) return;
      seenFiles.add(filePath);
    }
    const list = readRecentSseTimestamps(filePath, nowMs);
    for (let i = 0; i < list.length; i++) {
      merged.push(list[i]);
    }
  };

  const logDir = path.join(getAntigravityDir(), 'log');
  try {
    const entries = fs.readdirSync(logDir)
      .filter((name) => /^cli-.*\.log$/.test(name))
      .map((name) => {
        const full = path.join(logDir, name);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((item) => item && (!Number.isFinite(minStartMs) || item.mtimeMs >= minStartMs - 5000))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_FALLBACK_LOGS);

    // Track primary path so we don't duplicate it
    if (primaryPath) {
      try {
        seenFiles.add(fs.realpathSync(primaryPath));
      } catch {
        seenFiles.add(primaryPath);
      }
    }
    for (const entry of entries) {
      addFrom(entry.full);
    }
  } catch {
    // Ignore missing log dir
  }

  merged.sort((a, b) => a - b);
  return merged;
}

/**
 * Find the LATEST SSE timestamp matching a request window `[startMs, endMs + 1000]`.
 * Picking the latest timestamp prevents earlier failed retry attempts from inflating
 * decode duration and underestimating tok/s. Prefers timestamps strictly `<= endMs`.
 *
 * @param {number[]} timestamps
 * @param {number} startMs
 * @param {number} endMs
 * @returns {number|null}
 */
export function findMatchingSseMs(timestamps, startMs, endMs) {
  if (!Array.isArray(timestamps) || timestamps.length === 0) return null;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;

  // Whole-second truncated ISO timestamps (`endMs % 1000 === 0`) represent the full
  // second `[endMs, endMs + 999]`; treating `.000..999` as strict prevents stealing an
  // earlier step's SSE when the current step's real SSE landed in the same integer second.
  const upperStrict = endMs % 1000 === 0 ? endMs + 999 : endMs;
  const upperLoose = endMs + 1000;
  let looseMatch = null;

  for (let i = timestamps.length - 1; i >= 0; i--) {
    const ts = timestamps[i];
    if (ts < startMs) break;
    if (ts <= upperStrict) {
      return ts;
    }
    if (ts <= upperLoose && looseMatch === null) {
      looseMatch = ts;
    }
  }
  return looseMatch;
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
    if (decodeMs < MIN_DURATION_MS) {
      // Too brief or whole-second truncation noise after a known TTFT anchor:
      // never fall back to totalMs (which divides by TTFT and underestimates tok/s).
      return null;
    }
    const decodeSpeed = outputTokens / (decodeMs / 1000);
    if (decodeSpeed > 0 && decodeSpeed <= MAX_DECODE_SPEED) {
      return decodeSpeed;
    }
    // Only fall back to total duration if decodeSpeed exceeded the extreme burst cap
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
 * Resolve the effective end timestamp for a completed transcript step.
 * `transcript.jsonl` `created_at` values are truncated to whole seconds (`.000ms`).
 * When a step completed live right now (`liveNowMs`), use millisecond-accurate `liveNowMs`
 * unless the poll arrived significantly after the next step already started.
 */
function resolveCompletedStepEndMs(step, firstMs, liveNowMs) {
  const stepEnd = Number.isFinite(step?.endMs) ? step.endMs : null;

  // Live capture right when tokens jumped: millisecond-accurate if close to step end
  if (Number.isFinite(liveNowMs)) {
    if (stepEnd === null || !step.hasNextStep || liveNowMs - stepEnd <= 1500) {
      return liveNowMs;
    }
  }

  if (stepEnd === null) return null;

  // Whole-second truncated `created_at` (cold-start or delayed poll):
  // `created_at = floor(realEnd / 1000) * 1000`, so the unbiased expectation is `stepEnd + 500`.
  // When decode spanned < 1 integer second boundary (`stepEnd - firstMs < 1000`), ±500ms
  // quantization dominates; return null so we preserve a prior real speed or walk back.
  if (step.hasNextStep && stepEnd % 1000 === 0) {
    if (Number.isFinite(firstMs) && stepEnd - firstMs < 1000) {
      return null;
    }
    return stepEnd + 500;
  }

  return stepEnd;
}

/**
 * Compute live and persisted output speed (`tok/s`) and Time-To-First-Token (`ttftMs`).
 * Priority order:
 *   1. Explicit telemetry fields (`ttft_ms` / `latency.ttft_ms` / `output_speed` / `speed`)
 *   2. Native Antigravity `conversations/<id>.db` `gen_metadata` protobuf timers
 *      (`field 1.11` TTFT, `field 1.12` stream duration, `field 1.4.3` output tokens)
 *   3. Explicit cumulative `cost.total_api_duration_ms` delta
 *   4. Per-step `transcript.jsonl` + `cli.log` SSE & live wall-clock state machine fallback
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
  if (arguments.length === 2 && isOptionsBag(transcript)) {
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

  const explicitLogPath = resolvedOptions.cliLogPath || null;
  let sseTimestampsCache = Array.isArray(resolvedOptions.sseTimestamps)
    ? resolvedOptions.sseTimestamps
    : null;
  let multiLogChecked = Array.isArray(resolvedOptions.sseTimestamps) || Boolean(explicitLogPath);

  const findSse = (startMs, endMs) => {
    if (sseTimestampsCache === null) {
      sseTimestampsCache = readRecentSseTimestamps(explicitLogPath, now);
    }
    let found = findMatchingSseMs(sseTimestampsCache, startMs, endMs);
    if (found === null && !multiLogChecked) {
      multiLogChecked = true;
      const primary = path.join(getAntigravityDir(), 'cli.log');
      const extra = readMultiLogSseTimestamps(primary, now, startMs);
      if (extra.length > 0) {
        sseTimestampsCache = [...sseTimestampsCache, ...extra].sort((a, b) => a - b);
        found = findMatchingSseMs(sseTimestampsCache, startMs, endMs);
      }
    }
    return found;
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
    lastSseMs: null,
    lastCompletedSseMs: null,
    lastTotalOut: isCount(totalOut) ? totalOut : 0,
    lastUpdateMs: now,
    lastStepIndex: -1,
    apiDurationMs: null,
    usageKey: null,
    ttftMs: null,
    speed: null,
  };

  // Path 0: Native Antigravity conversation DB (`gen_metadata` protobuf fields 1.11 TTFT & 1.12 stream duration).
  // Authoritative nanosecond-accurate timing recorded by AGY's HTTP/SSE client — eliminates whole-second
  // transcript truncation bias, tool-execution leakage, and multi-tab cli.log mismatches.
  const nativeMetrics = !isCount(explicitApiDurationMs)
    ? readConversationTelemetry(agyData, resolvedOptions)
    : null;
  const nativeTtft = nativeMetrics && isValidTtft(nativeMetrics.ttftMs) ? nativeMetrics.ttftMs : null;
  const nativeSpeed = nativeMetrics && isValidSpeed(nativeMetrics.speed) ? nativeMetrics.speed : null;

  if (nativeTtft !== null || nativeSpeed !== null) {
    if (nativeTtft !== null) {
      next.ttftMs = nativeTtft;
    }
    if (nativeSpeed !== null) {
      next.speed = nativeSpeed;
    }
    next.phase = isGenerating ? 'generating' : 'idle';
    if (isCount(totalOut)) {
      next.lastTotalOut = totalOut;
      next.baseTotalOut = totalOut;
    }
    if (resolvedTranscript?.lastPlannerStep && Number.isInteger(resolvedTranscript.lastPlannerStep.stepIndex)) {
      next.lastStepIndex = Math.max(next.lastStepIndex, resolvedTranscript.lastPlannerStep.stepIndex);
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

  const prevTotalOut = isCount(next.lastTotalOut) ? next.lastTotalOut : 0;
  const totalOutIncreased = isCount(totalOut) && totalOut > prevTotalOut;
  const step = resolvedTranscript?.lastPlannerStep || null;
  const stepHasReliableEnd = Boolean(
    step && (
      step.hasNextStep ||
      totalOutIncreased ||
      (!step.hasTools && Number.isFinite(step.endMs))
    )
  );
  const hasNewCompletedStep = Boolean(
    step &&
    isPositiveFinite(step.outputTokens) &&
    Number.isFinite(step.startMs) &&
    Number.isInteger(step.stepIndex) &&
    step.stepIndex > next.lastStepIndex &&
    stepHasReliableEnd
  );

  let finalizedThisTick = false;
  let finalizedLiveTurn = false;

  // Path B: Per-step boundary completion during multi-step working turns OR idle sync.
  // AGY often keeps `agent_state === 'working'` across multiple PLANNER_RESPONSE -> TOOL -> PLANNER_RESPONSE
  // cycles. Detecting each completed `lastPlannerStep` prevents previous TTFTs and tool execution
  // times from accumulating into decode duration and severely underestimating tok/s.
  if (hasNewCompletedStep && (isGenerating || next.phase !== 'generating')) {
    const stepStartMs = (
      Number.isFinite(next.reqStartMs) &&
      next.reqStartMs >= step.startMs - 500 &&
      next.reqStartMs <= step.startMs + 2500
    )
      ? next.reqStartMs
      : step.startMs;

    const sseSearchStart = Math.max(step.startMs, (next.lastCompletedSseMs || 0) + 1);
    const sseSearchEnd = Math.max(
      Number.isFinite(step.endMs) ? step.endMs : now,
      totalOutIncreased ? now : 0,
    );
    const sseTs = findSse(sseSearchStart, sseSearchEnd);
    const stepEndMs = resolveCompletedStepEndMs(step, sseTs, totalOutIncreased ? now : null);

    if (sseTs !== null) {
      const measuredTtft = sseTs - stepStartMs;
      if (isValidTtft(measuredTtft)) {
        next.ttftMs = measuredTtft;
      }
      next.lastSseMs = Math.max(next.lastSseMs || 0, sseTs);
      next.lastCompletedSseMs = Math.max(next.lastCompletedSseMs || 0, sseTs);
    }

    if (Number.isFinite(stepEndMs)) {
      // Only compute speed from pure decode when sseTs is present, or fallback to total duration
      // if no existing speed is held yet (never overwrite a real decode speed with TTFT-diluted total speed).
      const stepSpeed = sseTs !== null
        ? computeStepSpeed(step.outputTokens, stepStartMs, sseTs, stepEndMs)
        : (next.speed === null ? computeStepSpeed(step.outputTokens, stepStartMs, null, stepEndMs) : null);
      if (isValidSpeed(stepSpeed)) {
        next.speed = stepSpeed;
      }
    }

    next.lastStepIndex = step.stepIndex;
    if (isGenerating) {
      // Reset per-step window cleanly for the next step in the same multi-step turn
      next.phase = 'generating';
      next.reqStartMs = now;
      next.baseTotalOut = isCount(totalOut) ? totalOut : prevTotalOut;
      next.firstTokenMs = null;
      next.firstTokenOut = null;
    } else {
      next.phase = 'idle';
      next.firstTokenMs = null;
      next.firstTokenOut = null;
    }
    finalizedThisTick = true;
  }

  // Path C: Live wall-clock state machine driven by agent_state + output token growth + cli.log SSE
  if (!finalizedThisTick && isGenerating) {
    if (next.phase !== 'generating' || next.reqStartMs === null) {
      next.phase = 'generating';
      next.reqStartMs = now;
      next.baseTotalOut = isCount(totalOut) ? totalOut : prevTotalOut;
      next.firstTokenMs = null;
      next.firstTokenOut = null;
    } else {
      const sseSearchStart = Math.max(next.reqStartMs, (next.lastCompletedSseMs || 0) + 1);
      const sseTs = findSse(sseSearchStart, now);
      if (sseTs !== null && (next.firstTokenMs === null || sseTs > (next.lastSseMs || 0))) {
        next.firstTokenMs = sseTs;
        next.lastSseMs = sseTs;
        const measuredTtft = sseTs - next.reqStartMs;
        if (isValidTtft(measuredTtft)) {
          next.ttftMs = measuredTtft;
        }
      }

      // Only update live streaming speed on ticks where output tokens ACTUALLY grew.
      // Never decay speed downward while totalOut is stagnant waiting for the next step.
      if (totalOutIncreased && isCount(next.baseTotalOut) && totalOut > next.baseTotalOut) {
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
  } else if (!finalizedThisTick && next.phase === 'generating' && next.reqStartMs !== null) {
    const endMs = now;
    const stepIsNewer = Boolean(step && Number.isInteger(step.stepIndex) && step.stepIndex > next.lastStepIndex);
    const effStartMs = (
      stepIsNewer &&
      Number.isFinite(step.startMs) &&
      (next.reqStartMs < step.startMs - 500 || next.reqStartMs > step.startMs + 2500)
    )
      ? step.startMs
      : next.reqStartMs;

    const deltaFromTotal =
      isCount(totalOut) && isCount(next.baseTotalOut) && totalOut > next.baseTotalOut
        ? totalOut - next.baseTotalOut
        : 0;
    const deltaOut = deltaFromTotal > 0
      ? deltaFromTotal
      : (stepIsNewer && isPositiveFinite(step.outputTokens)
        ? step.outputTokens
        : (isPositiveFinite(currentOut) ? currentOut : 0));

    let firstMs = next.firstTokenMs;
    const sseSearchStart = Math.max(effStartMs, (next.lastCompletedSseMs || 0) + 1);
    const latestSse = findSse(sseSearchStart, endMs);
    if (latestSse !== null && (firstMs === null || latestSse > firstMs || firstMs < effStartMs)) {
      firstMs = latestSse;
      next.lastSseMs = Math.max(next.lastSseMs || 0, latestSse);
    }
    if (firstMs !== null) {
      next.lastCompletedSseMs = Math.max(next.lastCompletedSseMs || 0, firstMs);
      const measuredTtft = firstMs - effStartMs;
      if (isValidTtft(measuredTtft)) {
        next.ttftMs = measuredTtft;
      }
    }
    if (deltaOut > 0) {
      const finalSpeed = computeStepSpeed(deltaOut, effStartMs, firstMs, endMs);
      if (isValidSpeed(finalSpeed)) {
        next.speed = finalSpeed;
      }
    }

    next.phase = 'idle';
    next.firstTokenMs = null;
    next.firstTokenOut = null;
    finalizedThisTick = true;
    finalizedLiveTurn = true;

    const stepIndex = step?.stepIndex;
    if (Number.isInteger(stepIndex)) {
      next.lastStepIndex = Math.max(next.lastStepIndex, stepIndex);
    }
  }

  // Path D: Cold-start fallback if speed or TTFT is still missing while idle.
  // Walk newest-to-oldest through recentPlannerSteps so a tiny sub-second latest step
  // doesn't prevent seeding speed from the previous multi-second step.
  if (
    !finalizedLiveTurn &&
    next.phase !== 'generating' &&
    (next.speed === null || next.ttftMs === null)
  ) {
    const candidates = Array.isArray(resolvedTranscript?.recentPlannerSteps) && resolvedTranscript.recentPlannerSteps.length > 0
      ? [...resolvedTranscript.recentPlannerSteps].reverse()
      : (step ? [step] : []);

    let fallbackTotalSpeed = null;

    for (const cand of candidates) {
      if (!cand || !isPositiveFinite(cand.outputTokens) || !Number.isFinite(cand.startMs)) {
        continue;
      }
      const searchEndMs = Number.isFinite(cand.endMs) ? cand.endMs : now;
      const sseTs = findSse(cand.startMs, searchEndMs);

      if (sseTs !== null) {
        const coldTtft = sseTs - cand.startMs;
        if (isValidTtft(coldTtft) && next.ttftMs === null) {
          next.ttftMs = coldTtft;
        }
        next.lastSseMs = Math.max(next.lastSseMs || 0, sseTs);
        next.lastCompletedSseMs = Math.max(next.lastCompletedSseMs || 0, sseTs);
      }

      // An open tool-calling step (`hasTools && !hasNextStep`) has no GENERIC end marker yet;
      // its transcript mtime advances while the tool executes, so skip its speed (still record TTFT).
      const canMeasureCandSpeed = cand.hasNextStep || !cand.hasTools;
      const effectiveEndMs = canMeasureCandSpeed ? resolveCompletedStepEndMs(cand, sseTs, null) : null;
      if (Number.isFinite(effectiveEndMs) && next.speed === null) {
        if (sseTs !== null) {
          const coldSpeed = computeStepSpeed(cand.outputTokens, cand.startMs, sseTs, effectiveEndMs);
          if (isValidSpeed(coldSpeed)) {
            next.speed = coldSpeed;
          }
        } else if (fallbackTotalSpeed === null) {
          const totalSpeed = computeStepSpeed(cand.outputTokens, cand.startMs, null, effectiveEndMs);
          if (isValidSpeed(totalSpeed)) {
            fallbackTotalSpeed = totalSpeed;
          }
        }
      }

      if (next.speed !== null && next.ttftMs !== null) {
        break;
      }
    }

    if (next.speed === null && isValidSpeed(fallbackTotalSpeed)) {
      next.speed = fallbackTotalSpeed;
    }

    if (step && stepHasReliableEnd && Number.isInteger(step.stepIndex) && step.stepIndex > next.lastStepIndex) {
      next.lastStepIndex = step.stepIndex;
    }
  }

  if (nativeTtft !== null) {
    next.ttftMs = nativeTtft;
  }
  if (nativeSpeed !== null) {
    next.speed = nativeSpeed;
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
