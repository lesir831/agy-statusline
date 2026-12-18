import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getAntigravityDir } from './config.js';

const MAX_VARINT_BYTES = 10;
const MIN_NATIVE_OUTPUT_TOKENS = 20;
const MIN_NON_REASONING_STREAM_MS = 150;
const MIN_LIVE_REASONING_STREAM_MS = 1000;
const MIN_BUFFERED_REASONING_STREAM_MS = 3000;
const MIN_LOW_REASONING_STREAM_MS = 2000;
const MIN_FALLBACK_VISIBLE_TOKENS = 25;
const MIN_FALLBACK_VISIBLE_STREAM_MS = 500;
const MAX_FALLBACK_VISIBLE_SPEED = 260;
const MIN_TTFT_MS = 50;
const MAX_TTFT_MS = 180_000;
const MAX_DECODE_SPEED = 1500;
const MAX_PLAUSIBLE_SPEED = 2000;
const DEFAULT_ROW_LIMIT = 15;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const BRAIN_TRANSCRIPT_RE = /^(.*)[/\\]brain[/\\]([A-Za-z0-9_-]{1,128})[/\\]/;

let sqliteModuleLoaded = false;
let DatabaseSyncCtor = null;

function getDatabaseSync() {
  if (sqliteModuleLoaded) return DatabaseSyncCtor;
  sqliteModuleLoaded = true;

  const originalEmitWarning = process.emitWarning;
  try {
    process.emitWarning = (warning, ...args) => {
      const msg = typeof warning === 'string' ? warning : warning?.message || '';
      const type = typeof args[0] === 'string' ? args[0] : args[0]?.type || warning?.name || '';
      if (type === 'ExperimentalWarning' && /sqlite/i.test(msg)) {
        return;
      }
      return originalEmitWarning.call(process, warning, ...args);
    };
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      DatabaseSyncCtor = mod.DatabaseSync;
    }
  } catch {
    DatabaseSyncCtor = null;
  } finally {
    process.emitWarning = originalEmitWarning;
  }

  return DatabaseSyncCtor;
}

function decodeVarint(buf, start) {
  let pos = start;
  let shift = 0n;
  let value = 0n;
  const end = Math.min(buf.length, start + MAX_VARINT_BYTES);

  while (pos < end) {
    const byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: Number(value), nextPos: pos, ok: true };
    }
    shift += 7n;
  }
  return { value: 0, nextPos: buf.length, ok: false };
}

function decodeProtoFields(buf) {
  const fields = [];
  if (!buf || buf.length === 0) return fields;

  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    if (!tag.ok || tag.value <= 0) break;
    pos = tag.nextPos;

    const fieldNum = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;

    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      if (!v.ok) break;
      pos = v.nextPos;
      fields.push({ fieldNum, wireType, value: v.value });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      if (!len.ok || len.value < 0 || pos + len.value > buf.length) break;
      pos = len.nextPos;
      fields.push({ fieldNum, wireType, slice: buf.subarray(pos, pos + len.value) });
      pos += len.value;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function decodeDurationMs(buf) {
  let seconds = 0;
  let nanos = 0;
  let sawField = false;

  for (const field of decodeProtoFields(buf)) {
    if (field.wireType !== 0) continue;
    if (field.fieldNum === 1) {
      seconds = field.value;
      sawField = true;
    } else if (field.fieldNum === 2) {
      nanos = field.value;
      sawField = true;
    }
  }

  if (!sawField) return null;
  const ms = seconds * 1000 + nanos / 1e6;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/**
 * Decode an Antigravity `gen_metadata.data` protobuf blob into native telemetry fields.
 *
 * Wire layout inside top-level field `1`:
 *   - `1.4`  : usage submessage (`2`: input, `3`: output, `5`: cache_read, `9`: visible, `10`: reasoning)
 *   - `1.11` : `google.protobuf.Duration` — native Time To First Token (TTFT)
 *   - `1.12` : `google.protobuf.Duration` — native output-stream / decode duration
 *   - `1.19` : served model ID string
 *
 * @param {Uint8Array|Buffer} data
 * @returns {{
 *   model: string|null,
 *   inputTokens: number,
 *   outputTokens: number,
 *   cacheReadTokens: number,
 *   visibleOutputTokens: number,
 *   reasoningTokens: number,
 *   ttftMs: number|null,
 *   streamDurationMs: number|null,
 * }|null}
 */
export function decodeGenMetadataBlob(data) {
  if (!data || typeof data.length !== 'number' || data.length === 0) {
    return null;
  }
  const bytes = data instanceof Uint8Array ? data : Buffer.from(data);
  const topFields = decodeProtoFields(bytes);
  const mainField = topFields.find((f) => f.fieldNum === 1 && f.wireType === 2);
  if (!mainField) return null;

  let model = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let visibleOutputTokens = 0;
  let reasoningTokens = 0;
  let ttftMs = null;
  let streamDurationMs = null;

  for (const field of decodeProtoFields(mainField.slice)) {
    if (field.wireType !== 2) continue;

    if (field.fieldNum === 4) {
      for (const u of decodeProtoFields(field.slice)) {
        if (u.wireType !== 0) continue;
        if (u.fieldNum === 2) inputTokens = u.value;
        else if (u.fieldNum === 3) outputTokens = u.value;
        else if (u.fieldNum === 5) cacheReadTokens = u.value;
        else if (u.fieldNum === 9) visibleOutputTokens = u.value;
        else if (u.fieldNum === 10) reasoningTokens = u.value;
      }
    } else if (field.fieldNum === 11) {
      const parsed = decodeDurationMs(field.slice);
      if (parsed !== null) {
        ttftMs = Math.trunc(parsed);
      }
    } else if (field.fieldNum === 12) {
      const parsed = decodeDurationMs(field.slice);
      if (parsed !== null) {
        streamDurationMs = parsed;
      }
    } else if (field.fieldNum === 19) {
      model = Buffer.from(field.slice).toString('utf8');
    }
  }

  if (ttftMs === null && streamDurationMs === null && outputTokens === 0) {
    return null;
  }

  return {
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    visibleOutputTokens,
    reasoningTokens,
    ttftMs,
    streamDurationMs,
  };
}

/**
 * Resolve the local Antigravity conversation SQLite database path (`conversations/<id>.db`).
 *
 * @param {Record<string, any>|null} agyData
 * @param {Object} [options={}]
 * @param {string|null} [options.conversationDbPath]
 * @param {string} [options.transcriptPath]
 * @returns {string|null}
 */
export function resolveConversationDbPath(agyData = null, options = {}) {
  if (options.conversationDbPath === null) {
    return null;
  }
  if (typeof options.conversationDbPath === 'string' && options.conversationDbPath.trim()) {
    const explicit = options.conversationDbPath.trim();
    return fs.existsSync(explicit) ? explicit : null;
  }

  const candidates = [];
  const transcriptPath = String(options.transcriptPath || agyData?.transcript_path || '').trim();
  if (transcriptPath) {
    const match = BRAIN_TRANSCRIPT_RE.exec(transcriptPath);
    if (match && match[1] && match[2]) {
      candidates.push(path.join(match[1], 'conversations', `${match[2]}.db`));
    }
  }

  const rawId = String(agyData?.conversation_id || agyData?.session_id || '').trim();
  if (rawId && SAFE_CONVERSATION_ID_RE.test(rawId)) {
    candidates.push(path.join(getAntigravityDir(), 'conversations', `${rawId}.db`));
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore stat error
    }
  }

  return null;
}

function readRowsViaNodeSqlite(dbPath, limit) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const stmt = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT ?');
    const rows = stmt.all(limit);
    return rows
      .filter((row) => row && row.data && typeof row.data.length === 'number')
      .map((row) => ({ idx: Number(row.idx), data: row.data }));
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function readRowsViaSqliteCli(dbPath, limit) {
  const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
  try {
    const stdout = execFileSync(
      'sqlite3',
      [
        '-readonly',
        '-batch',
        '-noheader',
        '-separator',
        '|',
        dbPath,
        `SELECT idx, hex(data) FROM gen_metadata ORDER BY idx DESC LIMIT ${safeLimit};`,
      ],
      {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const rows = [];
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const sep = line.indexOf('|');
      if (sep <= 0) continue;
      const idx = Number.parseInt(line.slice(0, sep), 10);
      const hex = line.slice(sep + 1).trim();
      if (!Number.isFinite(idx) || !hex || hex.length % 2 !== 0) continue;
      rows.push({ idx, data: Buffer.from(hex, 'hex') });
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * Read the most recent `gen_metadata` rows from a local Antigravity conversation DB.
 * Uses built-in `node:sqlite` (Node 22.5+) with automatic `sqlite3` CLI fallback.
 *
 * @param {string} dbPath
 * @param {number} [limit=5]
 * @returns {Array<{ idx: number, data: Uint8Array|Buffer }>}
 */
export function readGenMetadataRows(dbPath, limit = DEFAULT_ROW_LIMIT) {
  if (!dbPath || typeof dbPath !== 'string') return [];
  const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit)));

  const nativeRows = readRowsViaNodeSqlite(dbPath, safeLimit);
  if (nativeRows !== null) {
    return nativeRows;
  }
  return readRowsViaSqliteCli(dbPath, safeLimit);
}

/**
 * Determine whether a decoded `gen_metadata` row provides an unbiased decode
 * throughput sample (`outputTokens / streamDuration`).
 *
 * Models that buffer internal reasoning tokens before emitting the first SSE chunk
 * (e.g. Gemini thinking models, where `reasoningTokens > 0 && visibleOutputTokens > 0`)
 * fold pre-TTFT thinking tokens into `outputTokens` (`1.4.3`) while excluding their
 * generation time from `streamDurationMs` (`1.12`). On short streams (`< 3s`) or steps
 * dominated by pre-TTFT thinking (`stream < 0.5 * ttft`), dividing total `outputTokens`
 * by `streamDurationMs` inflates `tok/s` by 2x-10x (300-1000+ tok/s).
 *
 * @param {ReturnType<typeof decodeGenMetadataBlob>} decoded
 * @returns {boolean}
 */
export function isCleanDecodeStep(decoded) {
  if (!decoded || decoded.outputTokens < MIN_NATIVE_OUTPUT_TOKENS) return false;
  if (typeof decoded.streamDurationMs !== 'number' || !Number.isFinite(decoded.streamDurationMs)) {
    return false;
  }

  const hasBufferedReasoning = decoded.reasoningTokens > 0 && decoded.visibleOutputTokens > 0;
  if (hasBufferedReasoning) {
    const ttftMs = typeof decoded.ttftMs === 'number' && decoded.ttftMs > 0 ? decoded.ttftMs : 0;
    if (decoded.streamDurationMs >= MIN_BUFFERED_REASONING_STREAM_MS && decoded.streamDurationMs >= ttftMs * 0.5) {
      return true;
    }
    if (
      decoded.streamDurationMs >= MIN_LOW_REASONING_STREAM_MS &&
      decoded.reasoningTokens <= decoded.outputTokens * 0.25
    ) {
      return true;
    }
    return false;
  }

  // Models that stream reasoning live without a hidden pre-TTFT buffer (e.g. Claude)
  if (decoded.reasoningTokens > 0) {
    return decoded.streamDurationMs >= MIN_LIVE_REASONING_STREAM_MS;
  }

  // Pure non-reasoning models have no hidden thinking buffer
  return decoded.streamDurationMs >= MIN_NON_REASONING_STREAM_MS;
}

const STEP_TYPE_PLANNER_RESPONSE = 15;
const STEP_TYPE_CHECKPOINT = 23;

function decodeUsageSubmessage(buf) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let visibleOutputTokens = 0;
  let reasoningTokens = 0;
  let sawAny = false;

  for (const u of decodeProtoFields(buf)) {
    if (u.wireType !== 0) continue;
    if (u.fieldNum === 2) { inputTokens = u.value; sawAny = true; }
    else if (u.fieldNum === 3) { outputTokens = u.value; sawAny = true; }
    else if (u.fieldNum === 5) { cacheReadTokens = u.value; sawAny = true; }
    else if (u.fieldNum === 9) { visibleOutputTokens = u.value; sawAny = true; }
    else if (u.fieldNum === 10) { reasoningTokens = u.value; sawAny = true; }
  }

  if (!sawAny) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    visibleOutputTokens,
    reasoningTokens,
  };
}

/**
 * Decode token usage submessage (`meta.9`) from an Antigravity `steps.metadata` protobuf blob.
 *
 * @param {Uint8Array|Buffer} data
 * @returns {{
 *   inputTokens: number,
 *   outputTokens: number,
 *   cacheReadTokens: number,
 *   visibleOutputTokens: number,
 *   reasoningTokens: number,
 * }|null}
 */
export function decodeStepUsageBlob(data) {
  if (!data || typeof data.length !== 'number' || data.length === 0) {
    return null;
  }
  const bytes = data instanceof Uint8Array ? data : Buffer.from(data);
  for (const field of decodeProtoFields(bytes)) {
    if (field.fieldNum === 9 && field.wireType === 2) {
      return decodeUsageSubmessage(field.slice);
    }
  }
  return null;
}

function readStepUsageRowsViaNodeSqlite(dbPath) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const stmt = db.prepare(
        `SELECT idx, step_type, metadata FROM steps WHERE step_type IN (${STEP_TYPE_PLANNER_RESPONSE}, ${STEP_TYPE_CHECKPOINT}) AND metadata IS NOT NULL ORDER BY idx ASC`,
      );
      const rows = stmt.all();
      if (rows.length > 0) {
        return {
          source: 'steps',
          rows: rows
            .filter((r) => r && r.metadata && typeof r.metadata.length === 'number')
            .map((r) => ({ idx: Number(r.idx), stepType: Number(r.step_type), data: r.metadata })),
        };
      }
    } catch {
      // `steps` table missing in synthetic/legacy DB -> fall back to `gen_metadata`
    }

    const gStmt = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC');
    const gRows = gStmt.all();
    return {
      source: 'gen_metadata',
      rows: gRows
        .filter((r) => r && r.data && typeof r.data.length === 'number')
        .map((r) => ({ idx: Number(r.idx), stepType: STEP_TYPE_PLANNER_RESPONSE, data: r.data })),
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function readStepUsageRowsViaSqliteCli(dbPath) {
  const runQuery = (sql) => {
    try {
      return execFileSync(
        'sqlite3',
        ['-readonly', '-batch', '-noheader', '-separator', '|', dbPath, sql],
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } catch {
      return null;
    }
  };

  const stepsOut = runQuery(
    `SELECT idx, step_type, hex(metadata) FROM steps WHERE step_type IN (${STEP_TYPE_PLANNER_RESPONSE}, ${STEP_TYPE_CHECKPOINT}) AND metadata IS NOT NULL ORDER BY idx ASC;`,
  );
  if (stepsOut && stepsOut.trim()) {
    const rows = [];
    for (const line of stepsOut.split('\n')) {
      if (!line) continue;
      const parts = line.split('|');
      if (parts.length < 3) continue;
      const idx = Number.parseInt(parts[0], 10);
      const stepType = Number.parseInt(parts[1], 10);
      const hex = parts[2].trim();
      if (!Number.isFinite(idx) || !Number.isFinite(stepType) || !hex || hex.length % 2 !== 0) continue;
      rows.push({ idx, stepType, data: Buffer.from(hex, 'hex') });
    }
    if (rows.length > 0) {
      return { source: 'steps', rows };
    }
  }

  const genOut = runQuery('SELECT idx, hex(data) FROM gen_metadata ORDER BY idx ASC;');
  if (genOut && genOut.trim()) {
    const rows = [];
    for (const line of genOut.split('\n')) {
      if (!line) continue;
      const sep = line.indexOf('|');
      if (sep <= 0) continue;
      const idx = Number.parseInt(line.slice(0, sep), 10);
      const hex = line.slice(sep + 1).trim();
      if (!Number.isFinite(idx) || !hex || hex.length % 2 !== 0) continue;
      rows.push({ idx, stepType: STEP_TYPE_PLANNER_RESPONSE, data: Buffer.from(hex, 'hex') });
    }
    return { source: 'gen_metadata', rows };
  }

  return null;
}

/**
 * Collect real-time cumulative session token consumption and latest context occupancy
 * directly from the local Antigravity conversation SQLite WAL database (`steps.metadata`
 * with `gen_metadata` fallback).
 *
 * Updates live on disk immediately after every LLM step even during multi-step `working`
 * turns or immediately after resuming a conversation.
 *
 * @param {Record<string, any>|null} agyData
 * @param {Object} [options={}]
 * @returns {{
 *   session: {
 *     inputTokens: number,
 *     outputTokens: number,
 *     cacheReadTokens: number,
 *     totalTokens: number,
 *     stepCount: number,
 *   },
 *   latestContext: {
 *     stepIndex: number,
 *     inputTokens: number,
 *     cacheReadTokens: number,
 *     outputTokens: number,
 *     used: number,
 *   }|null,
 *   postCompaction: boolean,
 * }|null}
 */
export function readConversationUsage(agyData = null, options = {}) {
  const dbPath = resolveConversationDbPath(agyData, options);
  if (!dbPath) return null;

  const result = readStepUsageRowsViaNodeSqlite(dbPath) ?? readStepUsageRowsViaSqliteCli(dbPath);
  if (!result || !Array.isArray(result.rows) || result.rows.length === 0) {
    return null;
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let stepCount = 0;
  let latestContext = null;
  let lastPlannerIdx = -1;
  let lastCheckpointIdx = -1;

  for (const row of result.rows) {
    const u = result.source === 'steps'
      ? decodeStepUsageBlob(row.data)
      : decodeGenMetadataBlob(row.data);
    if (!u) continue;

    const inp = u.inputTokens || 0;
    const out = u.outputTokens || 0;
    const cache = u.cacheReadTokens || 0;
    if (inp === 0 && out === 0 && cache === 0) continue;

    inputTokens += inp;
    outputTokens += out;
    cacheReadTokens += cache;
    stepCount += 1;

    if (row.stepType === STEP_TYPE_CHECKPOINT) {
      lastCheckpointIdx = row.idx;
    } else if (inp > 0 || cache > 0) {
      lastPlannerIdx = row.idx;
      latestContext = {
        stepIndex: row.idx,
        inputTokens: inp,
        cacheReadTokens: cache,
        outputTokens: out,
        used: inp + cache,
      };
    }
  }

  if (stepCount === 0) return null;

  return {
    session: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens,
      stepCount,
    },
    latestContext,
    postCompaction: lastCheckpointIdx > lastPlannerIdx,
  };
}

/**
 * Extract native TTFT and decode speed (`tok/s`) directly from the conversation's
 * local `gen_metadata` table, matching standard decode throughput (`out / (total - ttft)`):
 *   - `ttftMs` = `field 1.11` (truncated to integer ms) from the latest valid step
 *   - `speed`  = `field 1.4.3 / (field 1.12 / 1000)` from the latest unbiased decode step
 *                of the active model (filtering short/pre-TTFT hidden-reasoning bursts)
 *
 * Walks newest-to-oldest across up to 15 recent rows of the active model so short
 * tool-call bursts never inflate `tok/s` to 300-1000+ tok/s. On brand-new sessions
 * that only have short buffered-reasoning steps so far, falls back conservatively to
 * `visibleOutputTokens / streamDurationMs` (capped at 260 tok/s).
 *
 * @param {Record<string, any>|null} agyData
 * @param {Object} [options={}]
 * @returns {{
 *   idx: number,
 *   ttftMs: number|null,
 *   speed: number|null,
 *   outputTokens: number,
 *   streamDurationMs: number|null,
 *   model: string|null,
 * }|null}
 */
export function readConversationTelemetry(agyData = null, options = {}) {
  const dbPath = resolveConversationDbPath(agyData, options);
  if (!dbPath) return null;

  const rows = readGenMetadataRows(dbPath, options.rowLimit || DEFAULT_ROW_LIMIT);
  if (rows.length === 0) return null;

  const decodedRows = [];
  for (const row of rows) {
    const decoded = decodeGenMetadataBlob(row.data);
    if (decoded) {
      decodedRows.push({ idx: row.idx, decoded });
    }
  }
  if (decodedRows.length === 0) return null;

  const latestIdx = decodedRows[0].idx;
  const activeModel = decodedRows[0].decoded.model || null;
  let ttftMs = null;
  let speed = null;
  let outputTokens = 0;
  let streamDurationMs = null;

  // Pass 1: Latest valid TTFT (always exact per step) + latest clean unbiased decode speed
  // Both scoped to `activeModel` so a model switch never inherits a prior model's metrics.
  for (const { decoded } of decodedRows) {
    if (activeModel && decoded.model && decoded.model !== activeModel) {
      continue;
    }

    if (
      ttftMs === null &&
      typeof decoded.ttftMs === 'number' &&
      decoded.ttftMs >= MIN_TTFT_MS &&
      decoded.ttftMs <= MAX_TTFT_MS
    ) {
      ttftMs = decoded.ttftMs;
    }

    if (speed === null && isCleanDecodeStep(decoded)) {
      const decodeSpeed = decoded.outputTokens / (decoded.streamDurationMs / 1000);
      if (decodeSpeed > 0 && decodeSpeed <= MAX_DECODE_SPEED) {
        speed = decodeSpeed;
        outputTokens = decoded.outputTokens;
        streamDurationMs = decoded.streamDurationMs;
      }
    }

    if (ttftMs !== null && speed !== null) {
      break;
    }
  }

  // Pass 2: Brand-new session with only short buffered-reasoning steps so far:
  // measure only the visible tokens that actually streamed during `1.12`.
  if (speed === null) {
    for (const { decoded } of decodedRows) {
      if (activeModel && decoded.model && decoded.model !== activeModel) {
        continue;
      }
      if (
        decoded.visibleOutputTokens >= MIN_FALLBACK_VISIBLE_TOKENS &&
        typeof decoded.streamDurationMs === 'number' &&
        decoded.streamDurationMs >= MIN_FALLBACK_VISIBLE_STREAM_MS
      ) {
        const visibleSpeed = decoded.visibleOutputTokens / (decoded.streamDurationMs / 1000);
        if (visibleSpeed > 0 && visibleSpeed <= MAX_FALLBACK_VISIBLE_SPEED) {
          speed = visibleSpeed;
          outputTokens = decoded.visibleOutputTokens;
          streamDurationMs = decoded.streamDurationMs;
          break;
        }
      }
    }
  }

  // Pass 3: Final conservative fallback for sessions with zero visible breakdown (e.g. short burst only)
  if (speed === null) {
    for (const { decoded } of decodedRows) {
      if (activeModel && decoded.model && decoded.model !== activeModel) {
        continue;
      }
      if (
        decoded.outputTokens >= MIN_NATIVE_OUTPUT_TOKENS &&
        typeof decoded.ttftMs === 'number' &&
        decoded.ttftMs >= 0 &&
        typeof decoded.streamDurationMs === 'number' &&
        decoded.streamDurationMs > 0
      ) {
        const totalMs = decoded.ttftMs + decoded.streamDurationMs;
        if (totalMs >= MIN_FALLBACK_VISIBLE_STREAM_MS) {
          const totalSpeed = decoded.outputTokens / (totalMs / 1000);
          if (totalSpeed > 0 && totalSpeed <= MAX_PLAUSIBLE_SPEED) {
            speed = totalSpeed;
            outputTokens = decoded.outputTokens;
            streamDurationMs = decoded.streamDurationMs;
            break;
          }
        }
      }
    }
  }

  if (ttftMs === null && speed === null) {
    return null;
  }

  return {
    idx: latestIdx,
    ttftMs,
    speed,
    outputTokens,
    streamDurationMs,
    model: activeModel,
  };
}
