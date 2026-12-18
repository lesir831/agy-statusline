import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import {
  decodeGenMetadataBlob,
  decodeStepUsageBlob,
  isCleanDecodeStep,
  resolveConversationDbPath,
  readGenMetadataRows,
  readConversationUsage,
  readConversationTelemetry,
} from '../src/gen-metadata.js';
import { getPerformanceMetrics } from '../src/telemetry.js';
import { renderStatusline } from '../src/render.js';
import { stripAnsi } from '../src/width.js';

function encodeVarint(num) {
  let val = BigInt(num);
  const bytes = [];
  do {
    let byte = Number(val & 0x7fn);
    val >>= 7n;
    if (val > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (val > 0n);
  return Buffer.from(bytes);
}

function fieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function fieldBytes(fieldNum, buf) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
}

function encodeDuration(seconds, nanos) {
  const parts = [];
  if (seconds > 0) parts.push(fieldVarint(1, seconds));
  if (nanos > 0) parts.push(fieldVarint(2, nanos));
  return Buffer.concat(parts);
}

function buildGenMetadataBlob({
  model = 'gemini-4-neon',
  inputTokens = 3542,
  outputTokens = 1372,
  cacheReadTokens = 125796,
  visibleOutputTokens = 242,
  reasoningTokens = 1130,
  ttftSeconds = 5,
  ttftNanos = 142_768_000,
  streamSeconds = 10,
  streamNanos = 392_715_125,
} = {}) {
  const usageParts = [];
  if (inputTokens > 0) usageParts.push(fieldVarint(2, inputTokens));
  if (outputTokens > 0) usageParts.push(fieldVarint(3, outputTokens));
  if (cacheReadTokens > 0) usageParts.push(fieldVarint(5, cacheReadTokens));
  if (visibleOutputTokens > 0) usageParts.push(fieldVarint(9, visibleOutputTokens));
  if (reasoningTokens > 0) usageParts.push(fieldVarint(10, reasoningTokens));

  const mainParts = [
    fieldBytes(4, Buffer.concat(usageParts)),
    fieldBytes(11, encodeDuration(ttftSeconds, ttftNanos)),
    fieldBytes(12, encodeDuration(streamSeconds, streamNanos)),
  ];
  if (model) {
    mainParts.push(fieldBytes(19, Buffer.from(model, 'utf8')));
  }

  return fieldBytes(1, Buffer.concat(mainParts));
}

function loadDatabaseSync() {
  try {
    const req = createRequire(import.meta.url);
    return req('node:sqlite').DatabaseSync;
  } catch {
    return null;
  }
}

describe('decodeGenMetadataBlob', () => {
  it('decodes native protobuf fields 1.4 usage, 1.11 TTFT, 1.12 stream duration, and 1.19 model', () => {
    const blob = buildGenMetadataBlob({
      model: 'gemini-4-neon',
      inputTokens: 120011,
      outputTokens: 360,
      cacheReadTokens: 0,
      visibleOutputTokens: 210,
      reasoningTokens: 150,
      ttftSeconds: 8,
      ttftNanos: 758_624_667,
      streamSeconds: 1,
      streamNanos: 519_225_750,
    });

    const decoded = decodeGenMetadataBlob(blob);
    assert.ok(decoded);
    assert.equal(decoded.model, 'gemini-4-neon');
    assert.equal(decoded.inputTokens, 120011);
    assert.equal(decoded.outputTokens, 360);
    assert.equal(decoded.visibleOutputTokens, 210);
    assert.equal(decoded.reasoningTokens, 150);
    // Truncated to integer ms matching native timer口径
    assert.equal(decoded.ttftMs, 8758);
    assert.ok(Math.abs(decoded.streamDurationMs - 1519.22575) < 1e-4);
  });

  it('fails open cleanly on empty, truncated, or unrelated protobuf payloads', () => {
    assert.equal(decodeGenMetadataBlob(null), null);
    assert.equal(decodeGenMetadataBlob(Buffer.alloc(0)), null);
    assert.equal(decodeGenMetadataBlob(Buffer.from([0xff, 0xff, 0xff])), null);
    assert.equal(decodeGenMetadataBlob(fieldVarint(7, 42)), null);
  });
});

describe('conversation SQLite gen_metadata integration', () => {
  let tmpDir;
  let DatabaseSync;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-genmeta-'));
    DatabaseSync = loadDatabaseSync();
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves conversations/<id>.db from transcript_path brain directory and respects null opt-out', () => {
    const agyRoot = path.join(tmpDir, 'antigravity-cli');
    const convId = 'abc12345-dead-beef-cafe-001122334455';
    const convDir = path.join(agyRoot, 'conversations');
    const logsDir = path.join(agyRoot, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const dbPath = path.join(convDir, `${convId}.db`);
    const txPath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(dbPath, '');
    fs.writeFileSync(txPath, '');

    assert.equal(
      resolveConversationDbPath({ conversation_id: convId, transcript_path: txPath }),
      dbPath,
    );
    assert.equal(
      resolveConversationDbPath({ conversation_id: convId, transcript_path: txPath }, { conversationDbPath: null }),
      null,
    );
    // Reject path traversal IDs
    assert.equal(resolveConversationDbPath({ conversation_id: '../../../etc/passwd' }), null);
  });

  it('reads exact TTFT and decode tok/s from gen_metadata table and prioritizes it over noisy transcript/cli.log', (t) => {
    if (!DatabaseSync) {
      t.skip('node:sqlite unavailable on this Node runtime');
      return;
    }

    const dbPath = path.join(tmpDir, 'session-native.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);');
    const insert = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');

    // Row 1: normal Gemini 4 Neon step: out=1508, TTFT=6803.5ms, stream=6922ms -> 217.86 tok/s
    const blob1 = buildGenMetadataBlob({
      model: 'gemini-4-neon',
      outputTokens: 1508,
      ttftSeconds: 6,
      ttftNanos: 803_500_000,
      streamSeconds: 6,
      streamNanos: 922_000_000,
    });
    insert.run(1, blob1, blob1.length);

    // Row 2: Claude Opus step: out=4023, TTFT=1606.2ms, stream=34260ms -> 117.43 tok/s
    const blob2 = buildGenMetadataBlob({
      model: 'claude-opus-5-5-high',
      outputTokens: 4023,
      ttftSeconds: 1,
      ttftNanos: 606_200_000,
      streamSeconds: 34,
      streamNanos: 260_000_000,
    });
    insert.run(2, blob2, blob2.length);
    db.close();

    const rows = readGenMetadataRows(dbPath, 5);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].idx, 2);

    const native = readConversationTelemetry(null, { conversationDbPath: dbPath });
    assert.ok(native);
    assert.equal(native.idx, 2);
    assert.equal(native.model, 'claude-opus-5-5-high');
    assert.equal(native.ttftMs, 1606);
    assert.ok(Math.abs(native.speed - (4023 / 34.26)) < 1e-4);

    // getPerformanceMetrics uses native gen_metadata over inflated transcript/cli.log estimates
    const cacheDir = path.join(tmpDir, 'cache-native');
    const noisyTranscript = {
      lastPlannerStep: {
        stepIndex: 99,
        startMs: 1_797_300_000_000,
        endMs: 1_797_300_040_000,
        outputTokens: 4023,
        hasNextStep: true,
      },
    };
    const metrics = getPerformanceMetrics(
      { conversation_id: 'native-test', agent_state: 'working' },
      noisyTranscript,
      {
        cacheDir,
        conversationDbPath: dbPath,
        now: 1_797_300_040_500,
        sseTimestamps: [1_797_300_009_900], // would produce wrong 9.9s TTFT if used
      },
    );
    assert.equal(metrics.ttftMs, 1606);
    assert.ok(Math.abs(metrics.speed - (4023 / 34.26)) < 1e-4);
  });

  it('filters short and pre-TTFT hidden-reasoning bursts, walks back to clean same-model steps, and handles cold short sessions', (t) => {
    if (!DatabaseSync) {
      t.skip('node:sqlite unavailable on this Node runtime');
      return;
    }

    const dbPath = path.join(tmpDir, 'session-edge.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);');
    const insert = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');

    // Row 10: clean multi-second Gemini 4 Neon step (out=2259, vis=2004, think=255, TTFT=4376ms, stream=14377ms -> 157.1 tok/s)
    const blob10 = buildGenMetadataBlob({
      model: 'gemini-4-neon',
      outputTokens: 2259,
      visibleOutputTokens: 2004,
      reasoningTokens: 255,
      ttftSeconds: 4,
      ttftNanos: 376_000_000,
      streamSeconds: 14,
      streamNanos: 377_000_000,
    });
    insert.run(10, blob10, blob10.length);

    // Row 11: tiny 1-token hiccup -> keeps newest TTFT, walks back to Row 10 (~157.1 tok/s)
    const blob11 = buildGenMetadataBlob({
      model: 'gemini-4-neon',
      outputTokens: 1,
      visibleOutputTokens: 1,
      reasoningTokens: 0,
      ttftSeconds: 2,
      ttftNanos: 101_000_000,
      streamSeconds: 0,
      streamNanos: 53_000_000,
    });
    insert.run(11, blob11, blob11.length);

    // Row 12: short hidden-reasoning burst (out=231, vis=25, think=206, TTFT=6281ms, stream=509ms -> naive 453.8 tok/s!)
    // MUST be rejected as burst and walk back to clean Row 10 (~157.1 tok/s), while keeping newest TTFT (6281ms)
    const blob12 = buildGenMetadataBlob({
      model: 'gemini-4-neon',
      outputTokens: 231,
      visibleOutputTokens: 25,
      reasoningTokens: 206,
      ttftSeconds: 6,
      ttftNanos: 281_000_000,
      streamSeconds: 0,
      streamNanos: 509_000_000,
    });
    insert.run(12, blob12, blob12.length);
    db.close();

    const shortBurst = readConversationTelemetry(null, { conversationDbPath: dbPath });
    assert.ok(shortBurst);
    assert.equal(shortBurst.ttftMs, 6281);
    assert.ok(Math.abs(shortBurst.speed - (2259 / 14.377)) < 1e-2);

    // Row 13: medium pre-TTFT-dominated hidden-reasoning burst (out=2360, vis=1113, think=1247, TTFT=11916ms, stream=4538ms -> naive 520 tok/s!)
    // stream < 0.5 * ttft -> rejected, still walks back to Row 10 (~157.1 tok/s)
    const db2 = new DatabaseSync(dbPath);
    const blob13 = buildGenMetadataBlob({
      model: 'gemini-4-neon',
      outputTokens: 2360,
      visibleOutputTokens: 1113,
      reasoningTokens: 1247,
      ttftSeconds: 11,
      ttftNanos: 916_000_000,
      streamSeconds: 4,
      streamNanos: 538_000_000,
    });
    db2.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(13, blob13, blob13.length);
    db2.close();

    const medBurst = readConversationTelemetry(null, { conversationDbPath: dbPath });
    assert.ok(medBurst);
    assert.equal(medBurst.ttftMs, 11916);
    assert.ok(Math.abs(medBurst.speed - (2259 / 14.377)) < 1e-2);

    // Brand-new session with ONLY a single short buffered-reasoning step (out=177, vis=70, think=107, TTFT=6344ms, stream=550ms)
    // Must use conservative visible/stream (70 / 0.55 = 127.3 tok/s), NEVER bogus out/stream (321.8 tok/s)!
    const shortOnlyDb = path.join(tmpDir, 'session-short-only.db');
    const db3 = new DatabaseSync(shortOnlyDb);
    db3.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);');
    const blobShort = buildGenMetadataBlob({
      model: 'gemini-4-neon',
      outputTokens: 177,
      visibleOutputTokens: 70,
      reasoningTokens: 107,
      ttftSeconds: 6,
      ttftNanos: 344_000_000,
      streamSeconds: 0,
      streamNanos: 550_000_000,
    });
    db3.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, blobShort, blobShort.length);
    db3.close();

    const coldShort = readConversationTelemetry(null, { conversationDbPath: shortOnlyDb });
    assert.ok(coldShort);
    assert.equal(coldShort.ttftMs, 6344);
    assert.ok(Math.abs(coldShort.speed - (70 / 0.55)) < 1e-2);

    // Model switch isolation + non-reasoning model clean acceptance
    assert.equal(
      isCleanDecodeStep({ outputTokens: 41, visibleOutputTokens: 41, reasoningTokens: 0, ttftMs: 971, streamDurationMs: 181 }),
      true,
    );
    assert.equal(
      isCleanDecodeStep({ outputTokens: 231, visibleOutputTokens: 25, reasoningTokens: 206, ttftMs: 6281, streamDurationMs: 509 }),
      false,
    );

    // Switching from gemini-4-neon to claude-opus-5-5-high does NOT inherit Neon's clean step
    const switchDb = path.join(tmpDir, 'session-model-switch.db');
    const db4 = new DatabaseSync(switchDb);
    db4.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);');
    db4.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, blob10, blob10.length);
    const claudeStep = buildGenMetadataBlob({
      model: 'claude-opus-5-5-high',
      outputTokens: 430,
      visibleOutputTokens: 0,
      reasoningTokens: 430,
      ttftSeconds: 1,
      ttftNanos: 501_000_000,
      streamSeconds: 4,
      streamNanos: 46_000_000,
    });
    db4.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, claudeStep, claudeStep.length);
    db4.close();

    const switched = readConversationTelemetry(null, { conversationDbPath: switchDb });
    assert.ok(switched);
    assert.equal(switched.model, 'claude-opus-5-5-high');
    assert.equal(switched.ttftMs, 1501);
    assert.ok(Math.abs(switched.speed - (430 / 4.046)) < 1e-2);

    // If a newly switched model's row lacks TTFT (e.g. missing 1.11), never inherit prior model's TTFT
    const db5 = new DatabaseSync(switchDb);
    const noTtftNewModel = buildGenMetadataBlob({
      model: 'gemini-4-carbon',
      outputTokens: 500,
      visibleOutputTokens: 500,
      reasoningTokens: 0,
      ttftSeconds: 0,
      ttftNanos: 0,
      streamSeconds: 4,
      streamNanos: 0,
    });
    db5.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(3, noTtftNewModel, noTtftNewModel.length);
    db5.close();

    const isolatedTtft = readConversationTelemetry(null, { conversationDbPath: switchDb });
    assert.ok(isolatedTtft);
    assert.equal(isolatedTtft.model, 'gemini-4-carbon');
    assert.equal(isolatedTtft.ttftMs, null);
    assert.ok(Math.abs(isolatedTtft.speed - 125) < 1e-2);
  });

  it('collects real-time cumulative session tokens and latest context occupancy from SQLite steps WAL', (t) => {
    if (!DatabaseSync) {
      t.skip('node:sqlite unavailable on this Node runtime');
      return;
    }

    const buildStepMeta = ({ inputTokens, outputTokens, cacheReadTokens }) => {
      const u = [];
      if (inputTokens > 0) u.push(fieldVarint(2, inputTokens));
      if (outputTokens > 0) u.push(fieldVarint(3, outputTokens));
      if (cacheReadTokens > 0) u.push(fieldVarint(5, cacheReadTokens));
      return fieldBytes(9, Buffer.concat(u));
    };

    const dbPath = path.join(tmpDir, 'session-live-usage.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL DEFAULT 3, metadata BLOB);');
    const ins = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');

    // Step 1 (PLANNER_RESPONSE): in=20k, cache=0, out=1.5k
    ins.run(1, 15, buildStepMeta({ inputTokens: 20_000, outputTokens: 1_500, cacheReadTokens: 0 }));
    // Step 2 (GENERIC tool): no usage
    ins.run(2, 132, Buffer.alloc(0));
    // Step 3 (PLANNER_RESPONSE): in=4k, cache=21.5k, out=2.5k -> live ctx = 25.5k, cumulative = 49.5k
    ins.run(3, 15, buildStepMeta({ inputTokens: 4_000, outputTokens: 2_500, cacheReadTokens: 21_500 }));
    db.close();

    const usage1 = readConversationUsage(null, { conversationDbPath: dbPath });
    assert.ok(usage1);
    assert.equal(usage1.session.inputTokens, 24_000);
    assert.equal(usage1.session.outputTokens, 4_000);
    assert.equal(usage1.session.cacheReadTokens, 21_500);
    assert.equal(usage1.session.totalTokens, 49_500);
    assert.equal(usage1.latestContext.used, 25_500);
    assert.equal(usage1.postCompaction, false);

    // renderStatusline overrides stale stdin (0 tokens / 0 ctx) with live SQLite usage immediately
    const rendered = stripAnsi(renderStatusline({
      cacheDir: null,
      agyData: {
        cwd: '/workspace/demo',
        terminal_width: 120,
        model: { display_name: 'Gemini 4 Neon (XHigh)' },
        context_window: {
          total_input_tokens: 0,
          total_output_tokens: 0,
          context_window_size: 1_048_576,
          used_percentage: 0,
        },
      },
      liveUsage: usage1,
    }));
    assert.match(rendered, /25\.5k\/512k 5%/);
    assert.match(rendered, /49\.5k/);

    // Verify decodeStepUsageBlob directly and postCompaction flag after CHECKPOINT (type=23)
    const cpBlob = buildStepMeta({ inputTokens: 5_000, outputTokens: 2_000, cacheReadTokens: 25_000 });
    assert.deepEqual(decodeStepUsageBlob(cpBlob), {
      inputTokens: 5_000,
      outputTokens: 2_000,
      cacheReadTokens: 25_000,
      visibleOutputTokens: 0,
      reasoningTokens: 0,
    });
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(4, 23, cpBlob);
    db2.close();

    const usage2 = readConversationUsage(null, { conversationDbPath: dbPath });
    assert.equal(usage2.postCompaction, true);
    assert.equal(usage2.session.totalTokens, 49_500 + 32_000);
  });
});
