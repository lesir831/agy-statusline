import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { formatWindowSize } from '../src/format.js';
import {
  parseAutoCompactOverride,
  normalizeContextModelKey,
  resolveContextWindow,
  renderStatusline,
} from '../src/render.js';
import { stripAnsi } from '../src/width.js';

describe('formatWindowSize', () => {
  it('formats binary power-of-two context windows cleanly without decimal artifacts', () => {
    assert.equal(formatWindowSize(131_072), '128k');
    assert.equal(formatWindowSize(262_144), '256k');
    assert.equal(formatWindowSize(524_288), '512k');
    assert.equal(formatWindowSize(1_048_576), '1M');
    assert.equal(formatWindowSize(2_097_152), '2M');
  });

  it('formats standard decimal context windows cleanly', () => {
    assert.equal(formatWindowSize(200_000), '200k');
    assert.equal(formatWindowSize(500_000), '500k');
    assert.equal(formatWindowSize(512_000), '512k');
    assert.equal(formatWindowSize(800_000), '800k');
    assert.equal(formatWindowSize(1_000_000), '1M');
    assert.equal(formatWindowSize(0), '0');
  });
});

describe('parseAutoCompactOverride', () => {
  it('parses numeric, K/M shorthand, and percentage values', () => {
    assert.equal(parseAutoCompactOverride('700000', 1_048_576), 700_000);
    assert.equal(parseAutoCompactOverride('800K', 1_048_576), 800_000);
    assert.equal(parseAutoCompactOverride('0.5M', 1_048_576), 500_000);
    assert.equal(parseAutoCompactOverride('50%', 1_048_576), 524_288);
    // Clamped to rawWindowSize
    assert.equal(parseAutoCompactOverride('2M', 1_048_576), 1_048_576);
    assert.equal(parseAutoCompactOverride('', 1_048_576), null);
    assert.equal(parseAutoCompactOverride('invalid', 1_048_576), null);
  });
});

describe('resolveContextWindow & statusline context rendering', () => {
  it('reconciles 401.1k / 1M @ 78% auto-compaction ceiling to 401.1k/512k 78%', () => {
    const resolved = resolveContextWindow(
      {
        total_input_tokens: 401_100,
        total_output_tokens: 214_000,
        context_window_size: 1_048_576,
        used_percentage: 78.3,
      },
      {},
      {},
    );
    assert.equal(resolved.used, 401_100);
    assert.equal(formatWindowSize(resolved.limit), '512k');
    assert.equal(Math.round(resolved.percent), 78);

    const rendered = stripAnsi(renderStatusline({
      cacheDir: null,
      agyData: {
        cwd: '/workspace/demo',
        terminal_width: 140,
        model: { display_name: 'Gemini 4 Neon (XHigh)' },
        context_window: {
          total_input_tokens: 401_100,
          total_output_tokens: 214_000,
          context_window_size: 1_048_576,
          used_percentage: 78.3,
        },
      },
    }));
    assert.match(rendered, /401\.1k\/512k 78%/);
    assert.equal(rendered.includes('401.1k/1M'), false);
  });

  it('infers 512k ceiling even at low usage percentages (e.g. 25.6k @ 5.0% on 1M window)', () => {
    const resolved = resolveContextWindow(
      {
        total_input_tokens: 25_600,
        total_output_tokens: 2_000,
        context_window_size: 1_048_576,
        used_percentage: 5.0,
      },
      {},
      {},
    );
    assert.equal(formatWindowSize(resolved.limit), '512k');
  });

  it('preserves raw context_window_size when used_percentage matches total_input_tokens / rawSize', () => {
    const r200 = resolveContextWindow(
      {
        total_input_tokens: 92_400,
        total_output_tokens: 18_600,
        context_window_size: 200_000,
        used_percentage: 46.2,
      },
      {},
      {},
    );
    assert.equal(r200.used, 92_400);
    assert.equal(formatWindowSize(r200.limit), '200k');

    const r1m = resolveContextWindow(
      {
        total_input_tokens: 120_400,
        total_output_tokens: 14_800,
        context_window_size: 1_048_576,
        used_percentage: 11.5,
      },
      {},
      {},
    );
    assert.equal(r1m.used, 120_400);
    assert.equal(formatWindowSize(r1m.limit), '1M');
  });

  it('honors explicit auto_compact_threshold and AGY_CLI_AUTO_COMPACT_OVERRIDE', () => {
    const explicit = resolveContextWindow(
      {
        total_input_tokens: 300_000,
        context_window_size: 1_048_576,
        auto_compact_threshold: 600_000,
        used_percentage: 50,
      },
      {},
      {},
    );
    assert.equal(formatWindowSize(explicit.limit), '600k');

    const fromEnv = resolveContextWindow(
      {
        total_input_tokens: 400_000,
        context_window_size: 1_048_576,
        used_percentage: 50,
      },
      {},
      { AGY_CLI_AUTO_COMPACT_OVERRIDE: '800K' },
    );
    assert.equal(formatWindowSize(fromEnv.limit), '800k');
  });

  it('handles legacy combined (input + output) / rawSize percentage consistently', () => {
    const legacy = resolveContextWindow(
      {
        total_input_tokens: 88_244,
        total_output_tokens: 61_074,
        context_window_size: 1_048_576,
        used_percentage: 14.24,
      },
      {},
      {},
    );
    assert.equal(legacy.used, 149_318);
    assert.equal(formatWindowSize(legacy.limit), '1M');
  });

  describe('cold-start 0% sessions & learned per-model ceiling cache', () => {
    let tmpDir;

    before(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-ctx-'));
    });

    after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('normalizes model names/IDs across effort suffixes consistently', () => {
      assert.equal(normalizeContextModelKey('Gemini 4 Neon (XHigh)', 1_048_576), 'gemini-4-neon@1048576');
      assert.equal(normalizeContextModelKey('gemini-4-neon-xhigh', 1_048_576), 'gemini-4-neon@1048576');
      assert.equal(normalizeContextModelKey('Claude Opus 5.5 (High)', 1_048_576), 'claude-opus-5-5@1048576');
      assert.equal(normalizeContextModelKey('claude-opus-5-5-medium', 1_048_576), 'claude-opus-5-5@1048576');
      assert.equal(normalizeContextModelKey('Unknown Model', 1_048_576), null);
    });

    it('renders 0/512k 0% on a brand-new Gemini 4 session with empty cache and stays 512k at 1% without flicker', () => {
      const emptyCacheDir = path.join(tmpDir, 'cold-cache');
      const freshRendered = stripAnsi(renderStatusline({
        cacheDir: emptyCacheDir,
        agyData: {
          cwd: '/workspace/demo',
          terminal_width: 140,
          model: { display_name: 'Gemini 4 Neon (XHigh)' },
          context_window: {
            total_input_tokens: 0,
            total_output_tokens: 0,
            context_window_size: 1_048_576,
            used_percentage: 0,
          },
        },
      }));
      assert.match(freshRendered, /0\/512k 0%/);
      assert.equal(freshRendered.includes('0/1M'), false);

      // Low-signal 1% turn (4k / 512k = 0.76% -> rounded 1%) must NOT flicker back to 1M
      const turn1 = resolveContextWindow(
        {
          total_input_tokens: 4_000,
          context_window_size: 1_048_576,
          used_percentage: 1,
        },
        {},
        { model: 'Gemini 4 Neon (XHigh)', cacheDir: emptyCacheDir, env: {} },
      );
      assert.equal(formatWindowSize(turn1.limit), '512k');
    });

    it('learns per-model ceiling from active sessions and reuses it on future 0% cold starts', () => {
      const cacheDir = path.join(tmpDir, 'learned-cache');

      // Session 1: Claude Opus 5.5 observes 200k @ 25% on 1M window -> learns 800k
      const active = resolveContextWindow(
        {
          total_input_tokens: 200_000,
          context_window_size: 1_048_576,
          used_percentage: 25.0,
        },
        {},
        { model: 'Claude Opus 5.5 (High)', cacheDir, env: {} },
      );
      assert.equal(formatWindowSize(active.limit), '800k');

      // Brand-new Session 2 (different effort suffix, 0 tokens, 0%) -> immediately shows 0/800k 0%
      const coldOpus = stripAnsi(renderStatusline({
        cacheDir,
        agyData: {
          cwd: '/workspace/demo',
          terminal_width: 140,
          model: { display_name: 'Claude Opus 5.5 (Medium)' },
          context_window: {
            total_input_tokens: 0,
            total_output_tokens: 0,
            context_window_size: 1_048_576,
            used_percentage: 0,
          },
        },
      }));
      assert.match(coldOpus, /0\/800k 0%/);

      // If another model truly uses full 1M (120.4k @ 11.5%), it learns 1M and preserves 0/1M 0%
      const true1m = resolveContextWindow(
        {
          total_input_tokens: 120_400,
          context_window_size: 1_048_576,
          used_percentage: 11.5,
        },
        {},
        { model: 'Gemini 4 Neon (XHigh)', cacheDir, env: {} },
      );
      assert.equal(formatWindowSize(true1m.limit), '1M');

      const coldAfter1m = resolveContextWindow(
        {
          total_input_tokens: 0,
          context_window_size: 1_048_576,
          used_percentage: 0,
        },
        {},
        { model: 'Gemini 4 Neon (XHigh)', cacheDir, env: {} },
      );
      assert.equal(formatWindowSize(coldAfter1m.limit), '1M');
    });
  });
});
