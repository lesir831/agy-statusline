import fs from 'node:fs';

const MAX_STEP_DURATION_MS = 300_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isContextWindow(value) {
  return isPlainObject(value) && (
    Object.hasOwn(value, 'total_input_tokens') ||
    Object.hasOwn(value, 'total_output_tokens') ||
    Object.hasOwn(value, 'context_window_size') ||
    Object.hasOwn(value, 'used_percentage') ||
    isPlainObject(value.current_usage)
  );
}

function findContextWindow(value, depth = 0) {
  if (!isPlainObject(value) || depth > 4) return null;
  if (isContextWindow(value.context_window)) return value.context_window;
  if (isContextWindow(value)) return value;

  for (const child of Object.values(value)) {
    const found = findContextWindow(child, depth + 1);
    if (found) return found;
  }
  return null;
}

function deepFind(obj, key, maxDepth = 6) {
  if (!obj || typeof obj !== 'object' || maxDepth === 0) return undefined;
  if (Object.hasOwn(obj, key)) return obj[key];
  for (const val of Object.values(obj)) {
    const found = deepFind(val, key, maxDepth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function parseDurationToMs(durationStr) {
  let ms = 0;
  const segments = [...durationStr.matchAll(/(\d+)([hms])/g)];
  if (segments.length > 0) {
    for (const [, val, unit] of segments) {
      const n = Number.parseInt(val, 10);
      if (unit === 'h') ms += n * 60 * 60 * 1000;
      else if (unit === 'm') ms += n * 60 * 1000;
      else if (unit === 's') ms += n * 1000;
    }
  } else {
    const val = Number.parseInt(durationStr, 10);
    if (Number.isFinite(val) && val > 0) {
      ms = val * 1000;
    }
  }
  return ms;
}

function extractOutputTokens(entry) {
  if (typeof entry.output_tokens === 'number' && Number.isFinite(entry.output_tokens)) {
    return entry.output_tokens;
  }
  const nested = entry.usage?.output_tokens ?? entry.context_window?.current_usage?.output_tokens;
  if (typeof nested === 'number' && Number.isFinite(nested)) {
    return nested;
  }
  return 0;
}

/**
 * Parse an Antigravity `transcript.jsonl` file in a single pass.
 * Fail-open if the file is absent, empty, or contains malformed lines.
 *
 * @param {string|null|undefined} transcriptPath
 * @param {Object} [options={}]
 * @param {number} [options.now]
 * @returns {{
 *   steps: number,
 *   usage: Record<string, any>|null,
 *   maxHistoricalCache: number,
 *   imageExhausted: { exhausted: true, resetTime: string }|null,
 *   lastPlannerStep: { stepIndex: number, startMs: number, endMs: number|null, outputTokens: number, hasNextStep: boolean }|null,
 *   totalApiDurationMs: number,
 *   rawContent: string,
 * }}
 */
export function parseTranscript(transcriptPath, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const empty = {
    steps: 0,
    usage: null,
    liveUsage: null,
    maxHistoricalCache: 0,
    imageExhausted: null,
    lastPlannerStep: null,
    recentPlannerSteps: [],
    totalApiDurationMs: 0,
    rawContent: '',
  };

  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return empty;
  }

  let rawContent = '';
  try {
    rawContent = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return empty;
  }

  let steps = 0;
  let usage = null;
  let maxHistoricalCache = 0;
  let imageExhausted = null;
  let totalApiDurationMs = 0;
  let pendingPlanner = null;
  let lastPlannerStep = null;
  const recentPlannerSteps = [];
  let sumIn = 0;
  let sumOut = 0;
  let sumCache = 0;
  let usageStepCount = 0;
  let latestContext = null;
  let lastPlannerUsageIdx = -1;
  let lastCheckpointUsageIdx = -1;

  const recordCompletedStep = (stepObj) => {
    lastPlannerStep = stepObj;
    recentPlannerSteps.push(stepObj);
    if (recentPlannerSteps.length > 5) {
      recentPlannerSteps.shift();
    }
  };

  for (const line of rawContent.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(entry)) continue;

    if (typeof entry.step_index === 'number' && Number.isFinite(entry.step_index) && entry.step_index > steps) {
      steps = entry.step_index;
    }

    const parsedTime = typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : Number.NaN;
    const entryTimeMs = Number.isFinite(parsedTime) ? parsedTime : null;

    if (entry.type === 'PLANNER_RESPONSE') {
      if (pendingPlanner && entryTimeMs !== null) {
        if (pendingPlanner.endMs === null && entryTimeMs >= pendingPlanner.startMs) {
          const dur = entryTimeMs - pendingPlanner.startMs;
          if (dur <= MAX_STEP_DURATION_MS) {
            pendingPlanner.endMs = entryTimeMs;
            pendingPlanner.hasNextStep = true;
          }
        }
        if (pendingPlanner.outputTokens > 0 && pendingPlanner.endMs !== null) {
          totalApiDurationMs += (pendingPlanner.endMs - pendingPlanner.startMs);
          recordCompletedStep({
            stepIndex: pendingPlanner.stepIndex,
            startMs: pendingPlanner.startMs,
            endMs: pendingPlanner.endMs,
            outputTokens: pendingPlanner.outputTokens,
            hasNextStep: pendingPlanner.hasNextStep,
            hasTools: pendingPlanner.expectedTools > 0,
          });
        }
      }

      if (entry.status !== 'ERROR' && entryTimeMs !== null) {
        const expectedTools = Array.isArray(entry.tool_calls) ? entry.tool_calls.length : 0;
        pendingPlanner = {
          stepIndex: Number.isFinite(entry.step_index) ? entry.step_index : 0,
          startMs: entryTimeMs,
          endMs: null,
          outputTokens: extractOutputTokens(entry),
          expectedTools,
          seenTools: 0,
          hasNextStep: false,
        };
      } else {
        pendingPlanner = null;
      }
    } else if (pendingPlanner && entryTimeMs !== null) {
      if (entry.type !== 'USER_INPUT' && entryTimeMs >= pendingPlanner.startMs) {
        const dur = entryTimeMs - pendingPlanner.startMs;
        if (dur <= MAX_STEP_DURATION_MS) {
          pendingPlanner.endMs = entryTimeMs;
          pendingPlanner.hasNextStep = true;
          pendingPlanner.seenTools += 1;
        }
        // When a PLANNER_RESPONSE emits multiple parallel tool calls, AGY streams each
        // tool call incrementally into the transcript; keep advancing endMs through the
        // last tool call of that planner step before closing it.
        const moreToolsExpected =
          entry.type === 'GENERIC' &&
          pendingPlanner.expectedTools > 1 &&
          pendingPlanner.seenTools < pendingPlanner.expectedTools;
        if (!moreToolsExpected) {
          if (pendingPlanner.outputTokens > 0 && pendingPlanner.endMs !== null) {
            totalApiDurationMs += (pendingPlanner.endMs - pendingPlanner.startMs);
            recordCompletedStep({
              stepIndex: pendingPlanner.stepIndex,
              startMs: pendingPlanner.startMs,
              endMs: pendingPlanner.endMs,
              outputTokens: pendingPlanner.outputTokens,
              hasNextStep: true,
              hasTools: pendingPlanner.expectedTools > 0,
            });
          }
          pendingPlanner = null;
        }
      } else {
        if (pendingPlanner.outputTokens > 0) {
          if (pendingPlanner.endMs !== null) {
            totalApiDurationMs += (pendingPlanner.endMs - pendingPlanner.startMs);
            recordCompletedStep({
              stepIndex: pendingPlanner.stepIndex,
              startMs: pendingPlanner.startMs,
              endMs: pendingPlanner.endMs,
              outputTokens: pendingPlanner.outputTokens,
              hasNextStep: pendingPlanner.hasNextStep,
              hasTools: pendingPlanner.expectedTools > 0,
            });
          } else if (!lastPlannerStep) {
            recordCompletedStep({
              stepIndex: pendingPlanner.stepIndex,
              startMs: pendingPlanner.startMs,
              endMs: null,
              outputTokens: pendingPlanner.outputTokens,
              hasNextStep: false,
              hasTools: pendingPlanner.expectedTools > 0,
            });
          }
        }
        pendingPlanner = null;
      }
    }

    const contextWindow = findContextWindow(entry);
    if (contextWindow) {
      usage = contextWindow;
      const cacheReadVal =
        contextWindow.cache_read_input_tokens ||
        contextWindow.current_usage?.cache_read_input_tokens ||
        0;
      if (typeof cacheReadVal === 'number' && cacheReadVal > maxHistoricalCache) {
        maxHistoricalCache = cacheReadVal;
      }
    }

    // Real-time flat token aggregation from PLANNER_RESPONSE / CHECKPOINT entries
    if (
      entry.status !== 'ERROR' &&
      (entry.type === 'PLANNER_RESPONSE' || entry.type === 'CHECKPOINT')
    ) {
      const flatIn = typeof entry.input_tokens === 'number' && Number.isFinite(entry.input_tokens) && entry.input_tokens > 0
        ? entry.input_tokens
        : 0;
      const flatCache = typeof entry.cache_read_tokens === 'number' && Number.isFinite(entry.cache_read_tokens) && entry.cache_read_tokens > 0
        ? entry.cache_read_tokens
        : 0;
      const flatOut = extractOutputTokens(entry);
      if (flatIn > 0 || flatCache > 0 || flatOut > 0) {
        sumIn += flatIn;
        sumCache += flatCache;
        sumOut += flatOut;
        usageStepCount += 1;
        if (flatCache > maxHistoricalCache) {
          maxHistoricalCache = flatCache;
        }
        const sIdx = Number.isFinite(entry.step_index) ? entry.step_index : usageStepCount;
        if (entry.type === 'CHECKPOINT') {
          lastCheckpointUsageIdx = sIdx;
        } else if (flatIn > 0 || flatCache > 0) {
          lastPlannerUsageIdx = sIdx;
          latestContext = {
            stepIndex: sIdx,
            inputTokens: flatIn,
            cacheReadTokens: flatCache,
            outputTokens: flatOut,
            used: flatIn + flatCache,
          };
        }
      }
    }

    const entryContent = typeof entry.content === 'string' ? entry.content : '';
    const isRateLimit = (
      deepFind(entry, 'RESOURCE_EXHAUSTED') !== undefined ||
      deepFind(entry, 'status') === 'RESOURCE_EXHAUSTED' ||
      deepFind(entry, 'quotaResetDelay') !== undefined ||
      deepFind(entry, 'quotaResetTimeStamp') !== undefined ||
      entryContent.includes('HTTP 429') ||
      entryContent.includes('RESOURCE_EXHAUSTED')
    );

    if (isRateLimit) {
      let delayMs = 0;
      let timestampMs = 0;

      const delayVal = deepFind(entry, 'quotaResetDelay') ?? deepFind(entry, 'retryDelay');
      if (typeof delayVal === 'string' && delayVal) {
        delayMs = parseDurationToMs(delayVal);
      }

      const tsVal = deepFind(entry, 'quotaResetTimeStamp');
      if (typeof tsVal === 'string' && tsVal) {
        const parsedTs = Date.parse(tsVal);
        if (Number.isFinite(parsedTs)) {
          timestampMs = parsedTs;
        }
      }

      let resetTimeMs = 0;
      if (timestampMs > 0) {
        resetTimeMs = timestampMs;
      } else if (delayMs > 0) {
        const anchorMs = entryTimeMs !== null ? entryTimeMs : now;
        resetTimeMs = anchorMs + delayMs;
      }

      if (resetTimeMs > now) {
        const prevMs = imageExhausted ? Date.parse(imageExhausted.resetTime) : 0;
        if (!imageExhausted || resetTimeMs > prevMs) {
          imageExhausted = {
            exhausted: true,
            resetTime: new Date(resetTimeMs).toISOString(),
          };
        }
      }
    }
  }

  if (pendingPlanner && pendingPlanner.outputTokens > 0 && pendingPlanner.startMs !== null) {
    if (pendingPlanner.endMs === null) {
      try {
        const stat = fs.statSync(transcriptPath);
        const mtimeMs = Math.round(stat.mtimeMs);
        if (mtimeMs >= pendingPlanner.startMs && (mtimeMs - pendingPlanner.startMs) <= MAX_STEP_DURATION_MS) {
          pendingPlanner.endMs = mtimeMs;
          totalApiDurationMs += (mtimeMs - pendingPlanner.startMs);
        }
      } catch {
        // Ignore stat failure
      }
    } else {
      totalApiDurationMs += (pendingPlanner.endMs - pendingPlanner.startMs);
    }
    recordCompletedStep({
      stepIndex: pendingPlanner.stepIndex,
      startMs: pendingPlanner.startMs,
      endMs: pendingPlanner.endMs,
      outputTokens: pendingPlanner.outputTokens,
      hasNextStep: pendingPlanner.hasNextStep,
      hasTools: pendingPlanner.expectedTools > 0,
    });
  }

  const liveUsage = usageStepCount > 0
    ? {
      session: {
        inputTokens: sumIn,
        outputTokens: sumOut,
        cacheReadTokens: sumCache,
        totalTokens: sumIn + sumOut + sumCache,
        stepCount: usageStepCount,
      },
      latestContext,
      postCompaction: lastCheckpointUsageIdx > lastPlannerUsageIdx,
    }
    : null;

  return {
    steps,
    usage,
    liveUsage,
    maxHistoricalCache,
    imageExhausted,
    lastPlannerStep,
    recentPlannerSteps,
    totalApiDurationMs,
    rawContent,
  };
}
