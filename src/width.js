export const DEFAULT_WRAP_MARGIN = 2;

// Matches ANSI CSI (7-bit & 8-bit), OSC (BEL & ST), DCS/SOS/PM/APC, and 2-byte/nF ESC sequences.
const ANSI_ESCAPE_RE = new RegExp(
  [
    // OSC: ESC ] ... (BEL | ST | end-of-string)
    '\\x1b\\](?:[^\\x07\\x1b]|\\x1b(?!\\\\))*(?:\\x07|\\x1b\\\\|$)',
    // DCS, SOS, PM, APC: ESC [P X ^ _] ... (ST | end-of-string)
    '\\x1b[PX^_](?:[^\\x1b]|\\x1b(?!\\\\))*(?:\\x1b\\\\|$)',
    // CSI: ESC [ or 8-bit 0x9b
    '(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]',
    // nF / 2-byte ESC sequences (e.g. ESC ( B, ESC 7, ESC c)
    '\\x1b(?:[ -/]+[@-~]|[0-~])',
  ].join('|'),
  'g',
);

// Fast check for pure printable ASCII (0x20..0x7E): every char is width 1.
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;

// Zero-width code points: C0/C1 controls, combining/enclosing marks, format chars
// (including ZWJ U+200D, ZWSP U+200B, variation selectors U+FE00..U+FE0F / U+E0100..U+E01EF),
// and Hangul Jamo medial vowels / trailing consonants.
const ZERO_WIDTH_CODE_RE = /[\x00-\x1f\x7f-\x9f\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff\ud7b0-\ud7ff]/gu;

const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const KEYCAP_EMOJI_RE = /^[0-9#*]\uFE0F?\u20E3$/u;

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

/**
 * Strip ANSI escape sequences (CSI, OSC, DCS/SOS/PM/APC, 2-byte/nF ESC) from a string.
 * @param {string} str
 * @returns {string}
 */
export function stripAnsi(str) {
  if (typeof str !== 'string' || str.length === 0) return '';
  return str.replace(ANSI_ESCAPE_RE, '');
}

/**
 * Check whether a Unicode code point is in a Private Use Area (used by Nerd Fonts).
 * BMP PUA (U+E000..U+F8FF), Supp PUA-A (U+F0000..U+FFFFD), Supp PUA-B (U+100000..U+10FFFD).
 * @param {number} cp
 * @returns {boolean}
 */
export function isPrivateUseCodePoint(cp) {
  if (!Number.isInteger(cp)) return false;
  return (
    (cp >= 0xe000 && cp <= 0xf8ff) ||
    (cp >= 0xf0000 && cp <= 0xffffd) ||
    (cp >= 0x100000 && cp <= 0x10fffd)
  );
}

/**
 * Check whether a Unicode code point has East Asian Width Wide (W) or Fullwidth (F).
 * @param {number} cp
 * @returns {boolean}
 */
export function isFullwidthCodePoint(cp) {
  if (!Number.isInteger(cp) || cp < 0x1100) return false;
  return (
    // Hangul Jamo initial consonants
    (cp >= 0x1100 && cp <= 0x115f) ||
    // Left/Right-pointing angle brackets
    cp === 0x2329 || cp === 0x232a ||
    // CJK Radicals Supplement .. CJK Symbols and Punctuation (0x303F is Narrow)
    (cp >= 0x2e80 && cp <= 0x303e) ||
    // Hiragana, Katakana, Bopomofo, Hangul Compat Jamo, Kanbun, Enclosed CJK (0x3248..0x324F Ambiguous)
    (cp >= 0x3040 && cp <= 0x3247) ||
    // Enclosed CJK .. CJK Unified Ideographs Extension A (0x4DC0..0x4DFF Yijing Hexagrams Neutral)
    (cp >= 0x3250 && cp <= 0x4dbf) ||
    // CJK Unified Ideographs + Yi Syllables & Radicals
    (cp >= 0x4e00 && cp <= 0xa4c6) ||
    // Hangul Jamo Extended-A
    (cp >= 0xa960 && cp <= 0xa97c) ||
    // Hangul Syllables
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    // CJK Compatibility Ideographs (BMP PUA ends at 0xF8FF)
    (cp >= 0xf900 && cp <= 0xfaff) ||
    // Vertical Forms
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    // CJK Compatibility Forms & Small Form Variants
    (cp >= 0xfe30 && cp <= 0xfe6b) ||
    // Fullwidth ASCII variants & brackets
    (cp >= 0xff01 && cp <= 0xff60) ||
    // Fullwidth symbol variants
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    // Ideographic Symbols and Punctuation
    (cp >= 0x16fe0 && cp <= 0x16fe4) ||
    (cp >= 0x16ff0 && cp <= 0x16ff1) ||
    // Tangut & Khitan Small Script
    (cp >= 0x17000 && cp <= 0x187f7) ||
    (cp >= 0x18800 && cp <= 0x18cd5) ||
    (cp >= 0x18cff && cp <= 0x18d08) ||
    // Kana Extended-B, Kana Supplement, Kana Extended-A, Small Kana Extension, Nushu
    (cp >= 0x1aff0 && cp <= 0x1b2fb) ||
    // Enclosed Ideographic Supplement
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    // CJK Unified Ideographs Extensions B–I (SIP & TIP)
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  );
}

/**
 * Measure the terminal column width of a single grapheme cluster (already ANSI-stripped).
 * @param {string} cluster
 * @returns {number}
 */
function getGraphemeWidth(cluster) {
  if (!cluster) return 0;

  // Strip zero-width marks/controls; if nothing remains, cluster occupies 0 columns.
  const visible = cluster.replace(ZERO_WIDTH_CODE_RE, '');
  if (visible.length === 0) return 0;

  const baseCp = visible.codePointAt(0);

  // Nerd Font / Private Use Area glyphs occupy 1 terminal column
  // (icons carry a trailing space so glyph + space = 2 cols).
  if (isPrivateUseCodePoint(baseCp)) return 1;

  // Emoji presentation glyphs occupy 2 columns unless forced to text via VS15 (U+FE0E).
  if (!cluster.includes('\uFE0E')) {
    if (
      EMOJI_PRESENTATION_RE.test(cluster) ||
      (EXTENDED_PICTOGRAPHIC_RE.test(cluster) && cluster.includes('\uFE0F')) ||
      KEYCAP_EMOJI_RE.test(cluster)
    ) {
      return 2;
    }
  }

  // East Asian Wide / Fullwidth characters occupy 2 columns.
  if (isFullwidthCodePoint(baseCp)) return 2;

  return 1;
}

/**
 * Measure the visual terminal column width of a string (ignoring ANSI escape codes).
 * @param {string} str
 * @returns {number}
 */
export function getDisplayWidth(str) {
  const plain = stripAnsi(str);
  if (plain.length === 0) return 0;
  if (PRINTABLE_ASCII_RE.test(plain)) return plain.length;

  let width = 0;
  if (graphemeSegmenter) {
    for (const { segment } of graphemeSegmenter.segment(plain)) {
      width += getGraphemeWidth(segment);
    }
  } else {
    for (const ch of plain) {
      width += getGraphemeWidth(ch);
    }
  }
  return width;
}

/**
 * Resolve a positive integer terminal width from AGY stdin JSON, or null if absent/invalid.
 * @param {Object|null|undefined} agyData
 * @returns {number|null}
 */
export function resolveTerminalWidth(agyData) {
  const raw = agyData?.terminal_width;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const width = Math.floor(raw);
  return width > 0 ? width : null;
}
