const MIN_TTFT_MS = 50;
const MAX_TTFT_MS = 180_000;
const MAX_PLAUSIBLE_SPEED = 2000;

const TIER_ABBREVS = {
  xhigh: 'XH',
  'extra-high': 'XH',
  'extra high': 'XH',
  high: 'H',
  medium: 'M',
  low: 'L',
  'extra-low': 'XL',
  'extra low': 'XL',
  thinking: 'Th',
  max: 'Max',
  lite: 'Lite',
};

function abbreviateTier(tier) {
  const key = String(tier || '').trim().toLowerCase();
  if (Object.hasOwn(TIER_ABBREVS, key)) {
    return TIER_ABBREVS[key];
  }
  return tier ? tier[0].toUpperCase() : '';
}

const MODEL_SIMPLIFY_RULES = [
  [
    /^Gemini ([\d.]+) (Flash|Pro|Argon|Neon|Carbon|Lite) \(([\w\s-]+)\)/i,
    (_, ver, fam, tier) => `Gemini ${ver} ${fam}(${abbreviateTier(tier)})`,
  ],
  [
    /^Claude (Opus|Sonnet|Haiku|\w+) ([\d.]+) \(([\w\s-]+)\)/i,
    (_, fam, ver, tier) => `${fam} ${ver}(${abbreviateTier(tier)})`,
  ],
  [
    /^GPT-OSS (.+?) \(([\w\s-]+)\)/i,
    (_, spec) => `GPT-OSS ${spec}`,
  ],
];

// Matches OSC, DCS/SOS/PM/APC, CSI (7/8-bit), and 2-byte/nF ESC sequences
const SANITIZE_ESCAPE_RE = new RegExp(
  [
    '\\x1b\\](?:[^\\x07\\x1b]|\\x1b(?!\\\\))*(?:\\x07|\\x1b\\\\|$)',
    '\\x1b[PX^_](?:[^\\x1b]|\\x1b(?!\\\\))*(?:\\x1b\\\\|$)',
    '(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]',
    '\\x1b(?:[ -/]+[@-~]|[0-~])',
  ].join('|'),
  'g',
);

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * Compact verbose model display names into crisp statusline labels.
 * e.g. "Gemini 4 Neon (XHigh)" -> "Gemini 4 Neon(XH)",
 *      "Claude Opus 4.6 (Thinking)" -> "Opus 4.6(Th)",
 *      "GPT-OSS 120B (Medium)" -> "GPT-OSS 120B".
 * @param {string} name
 * @returns {string}
 */
export function simplifyModelName(name) {
  if (typeof name !== 'string' || name.length === 0) return '';
  for (const [re, replacer] of MODEL_SIMPLIFY_RULES) {
    if (re.test(name)) {
      return name.replace(re, replacer);
    }
  }
  return name;
}

/**
 * Format a token count into "1.2M", "150k", or "42".
 * Uses 999950 / 999.5 boundaries so rounding never produces "1000k".
 * @param {number} n
 * @returns {string}
 */
export function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0';
  if (n >= 999_950_000) {
    let str = (n / 1_000_000_000).toFixed(1);
    if (str.endsWith('.0')) str = str.slice(0, -2);
    return `${str}B`;
  }
  if (n >= 999_950) {
    let str = (n / 1_000_000).toFixed(1);
    if (str.endsWith('.0')) str = str.slice(0, -2);
    if (str === '1000') return '1B';
    return `${str}M`;
  }
  if (n >= 999.5) {
    let str = (n / 1_000).toFixed(1);
    if (str.endsWith('.0')) str = str.slice(0, -2);
    if (str === '1000') return '1M';
    return `${str}k`;
  }
  return Math.round(n).toString();
}

const BINARY_WINDOW_LABELS = [
  [131_072, '128k'],
  [262_144, '256k'],
  [524_288, '512k'],
  [1_048_576, '1M'],
  [2_097_152, '2M'],
  [4_194_304, '4M'],
];

/**
 * Format a context window capacity cleanly, rendering binary powers of two
 * (131072 -> "128k", 262144 -> "256k", 524288 -> "512k", 1048576 -> "1M", 2097152 -> "2M")
 * without awkward decimal artifacts like "524.3k" or "2.1M".
 * @param {number} n
 * @returns {string}
 */
export function formatWindowSize(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0';
  for (const [exact, label] of BINARY_WINDOW_LABELS) {
    if (Math.abs(n - exact) <= exact * 0.005) {
      return label;
    }
  }
  return formatTokens(n);
}

/**
 * Format seconds into compact duration ("3d2h", "12h", "3h25m", "45m", "now").
 * @param {number} secs
 * @returns {string}
 */
export function formatDuration(secs) {
  if (typeof secs !== 'number' || !Number.isFinite(secs) || secs <= 0) return 'now';
  const d = Math.floor(secs / 86_400);
  const h = Math.floor((secs % 86_400) / 3_600);
  const m = Math.floor((secs % 3_600) / 60);
  if (d >= 10) return `${d}d`;
  if (d > 0) return `${d}d${h}h`;
  if (h >= 10) return `${h}h`;
  if (h > 0) return `${h}h${m}m`;
  return `${m}m`;
}

/**
 * Format numeric throughput (tok/s): integer for >= 100, 1 decimal for < 100.
 * Returns null if invalid or outside plausible guardrails (0 < speed <= 2000).
 * @param {number|null|undefined} speed
 * @returns {string|null}
 */
export function formatSpeedValue(speed) {
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0 || speed > MAX_PLAUSIBLE_SPEED) {
    return null;
  }
  return speed >= 100 ? Math.round(speed).toString() : speed.toFixed(1);
}

/**
 * Format TTFT duration cleanly: "680ms" (< 1s), "2.4s" (< 60s), "1m12s" (>= 60s).
 * Returns null if < 50ms, > 180s, or invalid.
 * @param {number|null|undefined} ttftMs
 * @returns {string|null}
 */
export function formatTtft(ttftMs) {
  if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < MIN_TTFT_MS || ttftMs > MAX_TTFT_MS) {
    return null;
  }
  if (ttftMs < 1000) return `${Math.round(ttftMs)}ms`;
  if (ttftMs < 59_950) return `${(ttftMs / 1000).toFixed(1)}s`;
  const mins = Math.floor(ttftMs / 60_000);
  const secs = Math.round((ttftMs % 60_000) / 1000);
  if (secs === 60) return `${mins + 1}m`;
  return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
}

/**
 * Format remainingFraction (0..1) into an integer percentage.
 * Clamps non-100% values (e.g. 0.995) to at most 99% via floor so partial usage is visible.
 * @param {number|null|undefined} fraction
 * @returns {number}
 */
export function formatQuotaPercent(fraction) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return 0;
  if (fraction >= 1) return 100;
  if (fraction <= 0) return 0;
  return Math.min(99, Math.max(0, Math.floor(fraction * 100)));
}

/**
 * Format a USD amount using tiered precision ($1.25 / $0.450 / $0.0120 / $0.00).
 * @param {number|null|undefined} amount
 * @returns {string}
 */
export function formatUsd(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount >= 1) return `$${amount.toFixed(2)}`;
  if (amount >= 0.1) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(4)}`;
}

/**
 * Strip terminal escape sequences (OSC/CSI/DCS/ESC) and control chars, then slice to maxLength.
 * @param {unknown} value
 * @param {number} [maxLength=120]
 * @returns {string}
 */
export function sanitizeTerminalText(value, maxLength = 120) {
  if (value === undefined || value === null) return '';
  const limit = Number.isFinite(maxLength) && maxLength >= 0 ? Math.floor(maxLength) : 120;
  return String(value)
    .replace(SANITIZE_ESCAPE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .slice(0, limit);
}
