import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_WRAP_MARGIN,
  stripAnsi,
  isPrivateUseCodePoint,
  isFullwidthCodePoint,
  getDisplayWidth,
  resolveTerminalWidth,
} from '../src/width.js';
import {
  normalizeSegments,
  partitionBalanced,
  justifyRow,
  layoutSegments,
  layoutDualEdge,
  wrapParts,
} from '../src/layout.js';

describe('stripAnsi & getDisplayWidth', () => {
  it('strips CSI (7-bit & 8-bit), OSC (BEL & ST), DCS/PM/APC, and 2-byte/nF ESC sequences', () => {
    // 7-bit CSI & 256-color SGR
    assert.equal(stripAnsi('\x1b[38;5;78m\x1b[1mHello\x1b[0m'), 'Hello');
    // 8-bit CSI (0x9b)
    assert.equal(stripAnsi('\x9b31mRed\x9b0m'), 'Red');
    // OSC with BEL terminator (hyperlink / window title)
    assert.equal(stripAnsi('\x1b]8;;https://example.com\x07Link\x1b]8;;\x07'), 'Link');
    // OSC with ST terminator (ESC \)
    assert.equal(stripAnsi('\x1b]0;Window Title\x1b\\Body'), 'Body');
    // DCS / SOS / PM / APC with ST
    assert.equal(stripAnsi('\x1bP+q544e\x1b\\OK\x1b_APC data\x1b\\!'), 'OK!');
    // 2-byte / nF ESC sequences (e.g. ESC ( B, ESC 7, ESC 8)
    assert.equal(stripAnsi('\x1b(B\x1b7Text\x1b8'), 'Text');
    // Non-string / empty edge cases
    assert.equal(stripAnsi(''), '');
    assert.equal(stripAnsi(null), '');
  });

  it('measures ASCII and 256-color ANSI text accurately', () => {
    assert.equal(getDisplayWidth(''), 0);
    assert.equal(getDisplayWidth('hello world'), 11);
    assert.equal(
      getDisplayWidth('\x1b[48;5;58m\x1b[38;5;221m\x1b[1m AUTO \x1b[0m'),
      6,
    );
    assert.equal(getDisplayWidth('✦ Gemini 4 Neon(XH)'), 19);
  });

  it('measures Nerd Font BMP PUA and Supplementary PUA-A/B surrogate pairs as 1 column each', () => {
    // BMP PUA: git branch icon U+E725
    const bmpIcon = '\ue725';
    assert.equal(isPrivateUseCodePoint(bmpIcon.codePointAt(0)), true);
    assert.equal(getDisplayWidth(bmpIcon), 1);
    assert.equal(getDisplayWidth(`${bmpIcon} main`), 6);

    // Supplementary PUA-A surrogate pair: folder U+F024B (UTF-16 .length === 2)
    const suppA = '\u{f024b}';
    assert.equal(suppA.length, 2);
    assert.equal(isPrivateUseCodePoint(suppA.codePointAt(0)), true);
    assert.equal(getDisplayWidth(suppA), 1);
    assert.equal(getDisplayWidth(`${suppA} agy-statusline`), 16);

    // Supplementary PUA-B surrogate pair: U+100001
    const suppB = '\u{100001}';
    assert.equal(suppB.length, 2);
    assert.equal(isPrivateUseCodePoint(suppB.codePointAt(0)), true);
    assert.equal(getDisplayWidth(suppB), 1);
  });

  it('measures CJK, Kana, Hangul, and Fullwidth characters as 2 columns', () => {
    assert.equal(isFullwidthCodePoint('中'.codePointAt(0)), true);
    assert.equal(isFullwidthCodePoint('A'.codePointAt(0)), false);
    assert.equal(getDisplayWidth('中文项目'), 8);
    assert.equal(getDisplayWidth('日本語テスト'), 12);
    assert.equal(getDisplayWidth('한글'), 4);
    assert.equal(getDisplayWidth('ＡＢ！'), 6);
    assert.equal(getDisplayWidth('feat/中文分支'), 13); // 5 ASCII + 4 CJK * 2
  });

  it('measures Emoji, VS16, VS15 text selector, keycaps, ZWJ sequences, and combining marks', () => {
    // Standard Emoji_Presentation
    assert.equal(getDisplayWidth('🤖'), 2);
    assert.equal(getDisplayWidth('📁 '), 3); // 2 + 1 space

    // Extended_Pictographic + VS16 (U+FE0F) -> 2 cols
    assert.equal(getDisplayWidth('\u26A0\uFE0F'), 2); // ⚠️
    // Same base char + VS15 (U+FE0E) forced text presentation -> 1 col
    assert.equal(getDisplayWidth('\u26A0\uFE0E'), 1); // ⚠︎

    // Keycap emoji sequence -> 2 cols
    assert.equal(getDisplayWidth('1\uFE0F\u20E3'), 2); // 1️⃣
    assert.equal(getDisplayWidth('#\uFE0F\u20E3'), 2); // #️⃣

    // ZWJ multi-codepoint emoji cluster -> 2 cols (single grapheme)
    assert.equal(getDisplayWidth('👨‍👩‍👧‍👦'), 2);
    assert.equal(getDisplayWidth('👩‍💻'), 2);

    // Combining diacritical marks -> 0 extra width
    assert.equal(getDisplayWidth('e\u0301'), 1); // é decomposed
    assert.equal(getDisplayWidth('a\u0300\u0302'), 1);
    assert.equal(getDisplayWidth('\u0301'), 0); // standalone mark
    assert.equal(getDisplayWidth('\u200B'), 0); // ZWSP
  });

  it('resolves positive finite terminal_width and ignores invalid inputs', () => {
    assert.equal(DEFAULT_WRAP_MARGIN, 2);
    assert.equal(resolveTerminalWidth({ terminal_width: 120 }), 120);
    assert.equal(resolveTerminalWidth({ terminal_width: 89.9 }), 89);
    assert.equal(resolveTerminalWidth({ terminal_width: 0 }), null);
    assert.equal(resolveTerminalWidth({ terminal_width: -10 }), null);
    assert.equal(resolveTerminalWidth({ terminal_width: Number.NaN }), null);
    assert.equal(resolveTerminalWidth({ terminal_width: '120' }), null);
    assert.equal(resolveTerminalWidth({}), null);
    assert.equal(resolveTerminalWidth(null), null);
  });
});

describe('partitionBalanced', () => {
  it('returns 1 row when everything fits, and minimizes row count first', () => {
    const segs = [
      { text: 'aaaaaaaaaa', group: 'workspace' }, // 10
      { text: 'bbbbbbbbbb', group: 'model' },     // 10
      { text: 'cccccccccc', group: 'usage' },     // 10
    ];
    // Total with sep=2: 10+2+10+2+10 = 34
    assert.equal(partitionBalanced(segs, 2, 34).length, 1);
    assert.equal(partitionBalanced(segs, 2, 33).length, 2);
  });

  it('avoids trailing single-item orphan rows compared to greedy wrapping', () => {
    // 4 items of width 20, sep 2. Limit = 64.
    // Greedy would pack [20, 20, 20] (64) + [20] (orphan!).
    // Balanced DP minimizes squared slack + orphan penalty -> [20, 20] (42) + [20, 20] (42).
    const segs = [
      { text: 'a'.repeat(20), group: 'workspace' },
      { text: 'b'.repeat(20), group: 'model' },
      { text: 'c'.repeat(20), group: 'usage' },
      { text: 'd'.repeat(20), group: 'quota' },
    ];
    const rows = partitionBalanced(segs, 2, 64);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].length, 2);
    assert.equal(rows[1].length, 2);
  });

  it('prefers breaking between semantic groups instead of splitting inside a group', () => {
    // 4 items of width 10, sep 2, limit 34 (can hold up to 3 items per row, so 2 rows needed).
    // Candidate 2-row splits:
    //   1+3: widths 10 vs 34 (orphan + huge slack)
    //   2+2: widths 22 vs 22 (equal slack)
    // Now compare equal-slack splits when group boundary differs:
    // 3 items: [w1=12 (g1), w2=12 (g1), w3=12 (g2)], sep=2, limit=28 ->
    //   Split [w1] | [w2, w3]: slack (16^2 + 2^2 = 260) + orphan(180) + same-group(100) = 540
    //   Split [w1, w2] | [w3]: slack (2^2 + 16^2 = 260) + orphan(180) + diff-group(0) = 440
    // Must keep [w1, w2] together!
    const segs = [
      { text: '1'.repeat(12), group: 'workspace' },
      { text: '2'.repeat(12), group: 'workspace' },
      { text: '3'.repeat(12), group: 'quota' },
    ];
    const rows = partitionBalanced(segs, 2, 28);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].map((s) => s.text), ['1'.repeat(12), '2'.repeat(12)]);
    assert.deepEqual(rows[1].map((s) => s.text), ['3'.repeat(12)]);
  });

  it('keeps an oversized single item intact on its own row without crashing or truncating', () => {
    const huge = `\x1b[38;5;75m${'x'.repeat(50)}\x1b[0m`;
    const segs = [
      { text: 'short', group: 'workspace' },
      { text: huge, group: 'model' },
      { text: 'end', group: 'quota' },
    ];
    const rows = partitionBalanced(segs, 2, 20);
    assert.equal(rows.length, 3);
    assert.equal(rows[1].length, 1);
    assert.equal(rows[1][0].text, huge);
    assert.equal(rows[1][0].width, 50);
  });
});

describe('justifyRow & layoutSegments', () => {
  it('justifies multi-item rows to exact targetWidth and splits on identity-vs-metrics domain boundary', () => {
    const row = [
      { text: 'dir-name', group: 'workspace' },        // 8
      { text: 'branch', group: 'workspace' },          // 6
      { text: 'Gemini 4', group: 'model' },            // 8
      { text: 'AUTO', group: 'model' },                // 4
      // --- domain boundary (workspace/model left = 8+2+6+2+8+2+4 = 32) ---
      { text: '120k', group: 'usage' },                // 4
      { text: '45%', group: 'usage' },                 // 3
      { text: '92 tok/s', group: 'perf' },             // 8
      { text: 'Opus 5h 80%', group: 'quota' },         // 11
      // right = 4+2+3+2+8+2+11 = 32
    ];
    const targetWidth = 100;
    const justified = justifyRow(row, '  ', targetWidth, { justify: true });
    assert.equal(getDisplayWidth(justified), targetWidth);

    // Verify left cluster is intact (workspace+model), big flex gap is between AUTO and 120k
    const expectedLeft = 'dir-name  branch  Gemini 4  AUTO';
    const expectedRight = '120k  45%  92 tok/s  Opus 5h 80%';
    assert.ok(justified.startsWith(expectedLeft));
    assert.ok(justified.endsWith(expectedRight));
    const middle = justified.slice(expectedLeft.length, justified.length - expectedRight.length);
    assert.match(middle, /^ +$/);
    assert.equal(middle.length, targetWidth - expectedLeft.length - expectedRight.length);
  });

  it('prefers domain boundary even when widths are moderately asymmetric (within -36 bonus)', () => {
    // Left identity = 22 cols, right metrics = 42 cols -> diff = 20, minus 36 domain bonus = -16.
    // Splitting inside metrics after 'usage' would give left=34, right=30 -> diff=4, minus 14 group bonus = -10.
    // Domain boundary (-16 < -10) should win!
    const row = [
      { text: 'a'.repeat(10), group: 'workspace' },
      { text: 'b'.repeat(10), group: 'model' },
      { text: 'c'.repeat(10), group: 'usage' },
      { text: 'd'.repeat(14), group: 'perf' },
      { text: 'e'.repeat(14), group: 'quota' },
    ];
    const out = justifyRow(row, '  ', 90, { justify: true });
    assert.equal(getDisplayWidth(out), 90);
    assert.ok(out.startsWith(`${'a'.repeat(10)}  ${'b'.repeat(10)}   `));
  });

  it('leaves single-item rows intact without artificial padding', () => {
    const single = justifyRow([{ text: '\x1b[32monly-one\x1b[0m', group: 'workspace' }], '  ', 80);
    assert.equal(single, '\x1b[32monly-one\x1b[0m');
    assert.equal(getDisplayWidth(single), 8);
  });

  it('respects justify: false opt-out and null maxWidth unwrapped fallback', () => {
    const segs = [
      { text: 'left', group: 'workspace' },
      { text: 'right', group: 'quota' },
    ];

    const unJustified = justifyRow(segs, '  ', 80, { justify: false });
    assert.equal(unJustified, 'left  right');
    assert.equal(getDisplayWidth(unJustified), 11);

    const layoutNoJustify = layoutSegments(segs, '  ', 80, { justify: false });
    assert.deepEqual(layoutNoJustify, ['left  right']);

    const layoutNullMax = layoutSegments(segs, '  ', null, { justify: true });
    assert.deepEqual(layoutNullMax, ['left  right']);
  });

  it('aligns every multi-item row in layoutSegments to exact maxWidth', () => {
    const segs = [
      { text: '\x1b[38;5;75m󰉋 agy-statusline\x1b[0m', group: 'workspace' },
      { text: '\x1b[38;5;141m main\x1b[0m', group: 'workspace' },
      { text: '\x1b[38;5;78m✦ Gemini 4 Neon(XH)\x1b[0m', group: 'model' },
      { text: '\x1b[48;5;58m\x1b[38;5;221m\x1b[1m AUTO \x1b[0m', group: 'model' },
      { text: '\x1b[38;5;81m󰚩 150k\x1b[0m', group: 'usage' },
      { text: '\x1b[38;5;81m󱔐 42k/1M 4%\x1b[0m', group: 'usage' },
      { text: '\x1b[38;5;78m󱐋 88.5 tok/s\x1b[0m', group: 'perf' },
      { text: '\x1b[38;5;78m󰔟 TTFT 1.4s\x1b[0m', group: 'perf' },
      { text: '\x1b[38;5;78m● Opus 5h 90% 3h10m\x1b[0m', group: 'quota' },
      { text: '\x1b[38;5;78m● Gemini 5h 98% 4h50m\x1b[0m', group: 'quota' },
    ];

    for (const maxWidth of [163, 118, 88, 60, 46]) {
      const lines = layoutSegments(segs, '  ', maxWidth, { justify: true });
      assert.ok(lines.length >= 1);
      const rawRows = partitionBalanced(segs, 2, maxWidth);
      assert.equal(lines.length, rawRows.length);
      for (let i = 0; i < lines.length; i++) {
        const w = getDisplayWidth(lines[i]);
        if (rawRows[i].length >= 2) {
          assert.equal(w, maxWidth, `Row ${i} at maxWidth=${maxWidth} expected ${maxWidth}, got ${w}`);
        } else {
          assert.equal(w, rawRows[i][0].width);
        }
      }
    }
  });

  it('supports backward-compatible normalizeSegments and wrapParts', () => {
    const normalized = normalizeSegments(['abc', '', null, { text: '中', group: 'g' }]);
    assert.deepEqual(normalized, [
      { text: 'abc', group: '', width: 3 },
      { text: '中', group: 'g', width: 2 },
    ]);

    const wrapped = wrapParts(['alpha', 'beta', 'gamma'], '  ', 12);
    assert.deepEqual(wrapped, ['alpha  beta', 'gamma']);
    assert.deepEqual(wrapParts(['alpha', 'beta'], '  ', null), ['alpha  beta']);
  });
});

describe('layoutDualEdge', () => {
  const staticItems = [
    { id: 'dir', text: '󰉋 agy-statusline', group: 'workspace' },
    { id: 'branch', text: ' main +42 -7', group: 'workspace' },
    { id: 'model', text: '✦ Gemini 4 Neon(XH)', group: 'model' },
  ];
  const slowItems = [
    {
      id: 'quota:opus',
      group: 'quota',
      text: '● Opus 5h 76% 3h25m',
      variants: [
        { text: '● Opus 5h 76% 3h25m', tier: 'standard', penalty: 0 },
        { text: '● Opus 76% 3h25m', tier: 'compact', penalty: 2 },
      ],
    },
    {
      id: 'quota:gemini',
      group: 'quota',
      text: '● Gemini 5h 94% 4h5m',
      variants: [
        { text: '● Gemini 5h 94% 4h5m', tier: 'standard', penalty: 0 },
        { text: '● Gemini 94% 4h5m', tier: 'compact', penalty: 2 },
      ],
    },
  ];
  const dynamicItems = [
    {
      id: 'context',
      group: 'usage',
      text: '󱔐 Ctx 412.9k/512k 79%',
      variants: [
        { text: '󱔐 Ctx 412.9k/512k 79%', tier: 'standard', penalty: 0 },
        { text: '󱔐 412.9k/512k 79%', tier: 'compact', penalty: 2 },
        { text: '󱔐 Context 412.9k/512k 79%', tier: 'expanded', penalty: 2 },
      ],
    },
    {
      id: 'tokens',
      group: 'usage',
      text: '󰚩 Tokens 73.9M',
      variants: [
        { text: '󰚩 Tokens 73.9M', tier: 'standard', penalty: 0 },
        { text: '󰚩 Tok 73.9M', tier: 'compact', penalty: 1.5 },
        { text: '󰚩 73.9M', tier: 'minimal', penalty: 2.5 },
      ],
    },
    {
      id: 'speed',
      group: 'perf',
      text: '󱐋 Speed 159 tok/s',
      variants: [
        { text: '󱐋 Speed 159 tok/s', tier: 'standard', penalty: 0 },
        { text: '󱐋 159 tok/s', tier: 'compact', penalty: 2 },
      ],
    },
    {
      id: 'ttft',
      group: 'perf',
      text: '󰔟 TTFT 6.1s',
      variants: [
        { text: '󰔟 TTFT 6.1s', tier: 'standard', penalty: 0 },
        { text: '󰔟 6.1s', tier: 'compact', penalty: 2 },
      ],
    },
  ];

  it('anchors every row to exact far-left (0) and far-right (maxWidth) with one center gap and vertically balanced wings across 2-row and 3-row widths', () => {
    // Desktop widths -> 2-row dual-edge layout (Static+Slow top, Dynamic bottom)
    for (const maxWidth of [163, 138, 118, 98]) {
      const res = layoutDualEdge({ staticItems, slowItems, dynamicItems, maxWidth });
      assert.equal(res.lines.length, 2, `maxWidth=${maxWidth} should render 2 rows`);

      const row0 = stripAnsi(res.lines[0]);
      const row1 = stripAnsi(res.lines[1]);

      // Every row spans exact maxWidth (flush left at 0 AND flush right at maxWidth)
      assert.equal(getDisplayWidth(row0), maxWidth, `maxWidth=${maxWidth} row0 must flush to maxWidth`);
      assert.equal(getDisplayWidth(row1), maxWidth, `maxWidth=${maxWidth} row1 must flush to maxWidth`);
      assert.ok(!row0.startsWith(' ') && !row0.endsWith(' '));
      assert.ok(!row1.startsWith(' ') && !row1.endsWith(' '));

      // Stable top / dynamic bottom separation
      assert.ok(row0.includes('agy-statusline') && row0.includes('Gemini 4 Neon(XH)'));
      assert.ok(row0.includes('Opus') && row0.includes('Gemini'));
      assert.ok(!row0.includes('tok/s') && !row0.includes('412.9k/512k'));
      assert.ok(row1.includes('412.9k/512k') && row1.includes('73.9M') && row1.includes('tok/s'));

      // Verify ONLY TWO edge-anchored clusters (not 4 evenly spread columns):
      // the single largest whitespace gap (center gap) must be substantially larger than any inner gap
      for (const [idx, r] of [row0, row1].entries()) {
        const gaps = (r.match(/ {2,}/g) || []).map((g) => g.length).sort((a, b) => b - a);
        assert.ok(gaps.length >= 1, `maxWidth=${maxWidth} row${idx} must have a center gap`);
        const centerGap = gaps[0];
        const maxInnerGap = gaps[1] || 0;
        assert.ok(
          centerGap >= Math.max(4, maxInnerGap * 2),
          `maxWidth=${maxWidth} row${idx} centerGap=${centerGap} must dominate innerGap=${maxInnerGap} (no 4-col spread)`,
        );
      }

      // Vertical alignment of wing inner edges across rows
      const rightSpread = Math.max(...res.rightWidths) - Math.min(...res.rightWidths);
      assert.ok(rightSpread <= 6, `maxWidth=${maxWidth} right wing spread=${rightSpread} should stay tight`);
    }

    // Medium split pane & mobile SSH -> 3-row dual-edge layout (Static -> Slow -> Dynamic)
    for (const maxWidth of [88, 60]) {
      const res = layoutDualEdge({ staticItems, slowItems, dynamicItems, maxWidth });
      assert.equal(res.lines.length, 3, `maxWidth=${maxWidth} should render 3 rows`);

      const rows = res.lines.map(stripAnsi);
      for (let i = 0; i < 3; i++) {
        assert.equal(getDisplayWidth(rows[i]), maxWidth, `maxWidth=${maxWidth} row ${i} must flush to maxWidth`);
      }

      // Band order strictly Static -> Slow -> Dynamic
      assert.ok(rows[0].includes('agy-statusline') && rows[0].includes('Gemini 4 Neon(XH)'));
      assert.ok(rows[1].includes('Opus 5h') && rows[1].includes('Gemini 5h'));
      assert.ok(rows[2].includes('412.9k/512k') && rows[2].includes('tok/s'));

      // Right wing vertical alignment across all 3 rows should be nearly razor-straight (<= 2 cols spread)
      const rightSpread = Math.max(...res.rightWidths) - Math.min(...res.rightWidths);
      assert.ok(
        rightSpread <= 2,
        `maxWidth=${maxWidth} 3-row right wing widths ${JSON.stringify(res.rightWidths)} should align within <=2 cols`,
      );
    }
  });

  it('keeps Opus and Gemini quota label tiers consistent even on narrow multi-row screens', () => {
    for (const maxWidth of [118, 88, 60, 46, 34]) {
      const res = layoutDualEdge({ staticItems, slowItems, dynamicItems, maxWidth });
      const plain = stripAnsi(res.lines.join('\n'));
      const opusHas5h = plain.includes('Opus 5h');
      const geminiHas5h = plain.includes('Gemini 5h');
      assert.equal(opusHas5h, geminiHas5h, `maxWidth=${maxWidth} mixed Opus/Gemini 5h tiers:\n${plain}`);
      for (const line of res.lines) {
        assert.ok(getDisplayWidth(line) <= maxWidth, `maxWidth=${maxWidth} overflowed: ${getDisplayWidth(line)}`);
      }
    }
  });
});
