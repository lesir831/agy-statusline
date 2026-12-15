import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import {
  decodeGenMetadataBlob,
  resolveConversationDbPath,
  readGenMetadataRows,
  readConversationTelemetry,
} from '../src/gen-metadata.js';
import { getPerformanceMetrics } from '../src/telemetry.js';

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

  it('walks back on tiny latest row and applies burst cap fallback on extreme sub-second bursts', (t) => {
    if (!DatabaseSync) {
      t.skip('node:sqlite unavailable on this Node runtime');
      return;
    }

    const dbPath = path.join(tmpDir, 'session-edge.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);');
    const insert = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');

    // Row 10: solid multi-second step (out=1927, TTFT=4779ms, stream=9095ms -> 211.9 tok/s)
    const blob10 = buildGenMetadataBlob({
      outputTokens: 1927,
      ttftSeconds: 4,
      ttftNanos: 779_000_000,
      streamSeconds: 9,
      streamNanos: 95_000_000,
    });
    insert.run(10, blob10, blob10.length);

    // Row 11: tiny 1-token hiccup (out=1, TTFT=2101ms, stream=53ms) -> keep newest TTFT, walk back for speed!
    const blob11 = buildGenMetadataBlob({
      outputTokens: 1,
      ttftSeconds: 2,
      ttftNanos: 101_000_000,
      streamSeconds: 0,
      streamNanos: 53_000_000,
    });
    insert.run(11, blob11, blob11.length);
    db.close();

    const walkback = readConversationTelemetry(null, { conversationDbPath: dbPath });
    assert.ok(walkback);
    assert.equal(walkback.ttftMs, 2101);
    assert.ok(Math.abs(walkback.speed - (1927 / 9.095)) < 1e-4);

    // Append Row 12: hidden-reasoning burst row (out=794, vis=130, think=664, TTFT=8183ms, stream=521ms -> 1524 > 1500 cap)
    // Uses visible streamed tokens / streamDurationMs: 130 / 0.521s = ~249.5 tok/s
    const db2 = new DatabaseSync(dbPath);
    const blob12 = buildGenMetadataBlob({
      outputTokens: 794,
      visibleOutputTokens: 130,
      reasoningTokens: 664,
      ttftSeconds: 8,
      ttftNanos: 183_000_000,
      streamSeconds: 0,
      streamNanos: 521_000_000,
    });
    db2.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(12, blob12, blob12.length);
    db2.close();

    const visBurst = readConversationTelemetry(null, { conversationDbPath: dbPath });
    assert.ok(visBurst);
    assert.equal(visBurst.ttftMs, 8183);
    assert.ok(Math.abs(visBurst.speed - (130 / 0.521)) < 1e-2);

    // Append Row 13: burst row with zero visible breakdown -> falls back to total duration: 1185 / 10.491s = ~112.95 tok/s
    const db3 = new DatabaseSync(dbPath);
    const blob13 = buildGenMetadataBlob({
      outputTokens: 1185,
      visibleOutputTokens: 0,
      reasoningTokens: 1185,
      ttftSeconds: 10,
      ttftNanos: 173_000_000,
      streamSeconds: 0,
      streamNanos: 318_000_000,
    });
    db3.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(13, blob13, blob13.length);
    db3.close();

    const totBurst = readConversationTelemetry(null, { conversationDbPath: dbPath });
    assert.ok(totBurst);
    assert.equal(totBurst.ttftMs, 10173);
    assert.ok(Math.abs(totBurst.speed - (1185 / 10.491)) < 1e-3);
  });
});
