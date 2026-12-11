import fs from 'node:fs';
import path from 'node:path';
import { getCacheDir } from './config.js';

const CACHE_MAX_AGE_MS = 15 * 60 * 1000;
const DEFAULT_QUOTA_WINDOWS = ['3p-5h', 'gemini-5h'];

const WINDOW_LABELS = {
  '3p-5h': 'Opus 5h',
  '3p-weekly': 'Opus wk',
  'gemini-5h': 'Gemini 5h',
  'gemini-weekly': 'Gemini wk',
};

const CANONICAL_KEYS = new Set(['3p-5h', '3p-weekly', 'gemini-5h', 'gemini-weekly']);

const KEY_PATTERNS = [
  { re: /^(?:3p|claude|opus|anthropic)(?:[-_][\w-]+)*[-_]?(?:5h|five[-_]?hour|short)$/i, canonical: '3p-5h' },
  { re: /^(?:3p|claude|opus|anthropic)(?:[-_][\w-]+)*[-_]?(?:weekly|week|wk|7d)$/i, canonical: '3p-weekly' },
  { re: /^(?:gemini|google)(?!.*(?:argon|image))(?:[-_][\w-]+)*[-_]?(?:5h|five[-_]?hour|short)$/i, canonical: 'gemini-5h' },
  { re: /^(?:gemini|google)(?!.*(?:argon|image))(?:[-_][\w-]+)*[-_]?(?:weekly|week|wk|7d)$/i, canonical: 'gemini-weekly' },
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalizeBucketKey(rawKey) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return null;
  if (CANONICAL_KEYS.has(trimmed)) return trimmed;
  for (const { re, canonical } of KEY_PATTERNS) {
    if (re.test(trimmed)) return canonical;
  }
  return trimmed;
}

function normalizeBucket(raw) {
  if (!isPlainObject(raw)) return null;

  const disabled = Boolean(raw.disabled);

  const rawResetTime = raw.reset_time ?? raw.resetTime ?? null;
  const resetTime = typeof rawResetTime === 'string' && rawResetTime.trim()
    ? rawResetTime.trim()
    : null;

  const rawResetInSec = raw.reset_in_seconds ?? raw.resetInSeconds ?? null;
  const resetInSeconds = typeof rawResetInSec === 'number' && Number.isFinite(rawResetInSec) && rawResetInSec >= 0
    ? rawResetInSec
    : null;

  const rawFraction = raw.remaining_fraction ?? raw.remainingFraction;
  let remainingFraction;
  if (typeof rawFraction === 'number' && Number.isFinite(rawFraction)) {
    remainingFraction = Math.min(1, Math.max(0, rawFraction));
  } else if (resetTime !== null || resetInSeconds !== null || disabled) {
    // Proto3 omits default 0 float fields on exhausted buckets
    remainingFraction = 0;
  } else {
    return null;
  }

  return {
    remainingFraction,
    resetTime,
    resetInSeconds,
    disabled,
  };
}

function parseQuotaMap(quotaObj) {
  const buckets = {};
  if (!isPlainObject(quotaObj)) return buckets;

  // Pass 1: exact canonical keys take precedence over alias variants
  const entries = Object.entries(quotaObj);
  for (const [key, raw] of entries) {
    if (!CANONICAL_KEYS.has(key)) continue;
    const normalized = normalizeBucket(raw);
    if (normalized) {
      buckets[key] = normalized;
    }
  }

  // Pass 2: variant keys (claude-*, opus-*, google-*) and any custom keys
  for (const [key, raw] of entries) {
    if (CANONICAL_KEYS.has(key)) continue;
    const canonical = canonicalizeBucketKey(key);
    if (!canonical || buckets[canonical]) continue;
    const normalized = normalizeBucket(raw);
    if (normalized) {
      buckets[canonical] = normalized;
    }
  }

  return buckets;
}

function saveQuotaCache(cachePath, buckets, now) {
  if (!cachePath) return;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    const tmpPath = `${cachePath}.${suffix}.tmp`;
    const payload = { updatedAt: now, buckets };
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmpPath, cachePath);
  } catch {
    // Cache is best-effort; fail open
  }
}

function loadQuotaCache(cachePath, now) {
  if (!cachePath) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!isPlainObject(raw) || !isPlainObject(raw.buckets)) return {};
    if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return {};

    const ageMs = now - raw.updatedAt;
    if (ageMs >= CACHE_MAX_AGE_MS || ageMs < -60_000) {
      return {};
    }

    const validBuckets = {};
    for (const [id, entry] of Object.entries(raw.buckets)) {
      const bucket = normalizeBucket(entry);
      if (!bucket) continue;

      let resetMs = null;
      if (bucket.resetTime) {
        const parsed = Date.parse(bucket.resetTime);
        if (Number.isFinite(parsed)) {
          resetMs = parsed;
        }
      }
      if (resetMs === null && bucket.resetInSeconds !== null) {
        resetMs = raw.updatedAt + bucket.resetInSeconds * 1000;
      }
      if (resetMs !== null && resetMs <= now) {
        continue;
      }
      if (bucket.resetInSeconds !== null) {
        const targetResetMs = resetMs !== null
          ? resetMs
          : raw.updatedAt + bucket.resetInSeconds * 1000;
        bucket.resetInSeconds = Math.max(0, Math.round((targetResetMs - now) / 1000));
      }

      validBuckets[id] = bucket;
    }

    return validBuckets;
  } catch {
    return {};
  }
}

function makeItem(id, bucket) {
  return {
    id,
    label: WINDOW_LABELS[id] || id,
    remainingFraction: bucket.remainingFraction,
    resetTime: bucket.resetTime,
    resetInSeconds: bucket.resetInSeconds,
    disabled: bucket.disabled,
  };
}

/**
 * Pure native parser for Antigravity stdin `quota` payloads with lightweight local
 * last-seen cache fallback (zero OAuth, zero Keychain, zero network calls).
 *
 * @param {Record<string, any>|null} agyData
 * @param {Object} [options={}]
 * @param {string[]} [options.quotaWindows=['3p-5h', 'gemini-5h']]
 * @param {boolean} [options.preferExhaustedWeekly=false]
 * @param {string|null} [options.cachePath] - Set to `null` to disable local cache
 * @param {number} [options.now]
 * @returns {{
 *   items: Array<{
 *     id: string,
 *     label: string,
 *     remainingFraction: number,
 *     resetTime: string|null,
 *     resetInSeconds: number|null,
 *     disabled: boolean,
 *   }>,
 *   buckets: Record<string, {
 *     remainingFraction: number,
 *     resetTime: string|null,
 *     resetInSeconds: number|null,
 *     disabled: boolean,
 *   }>,
 * }}
 */
export function resolveQuota(agyData, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cachePath = 'cachePath' in options
    ? options.cachePath
    : path.join(getCacheDir(), 'quota-last.json');
  const quotaWindows = Array.isArray(options.quotaWindows)
    ? options.quotaWindows
    : DEFAULT_QUOTA_WINDOWS;
  const preferExhaustedWeekly = Boolean(options.preferExhaustedWeekly);

  let buckets = parseQuotaMap(agyData?.quota);
  if (Object.keys(buckets).length > 0) {
    saveQuotaCache(cachePath, buckets, now);
  } else {
    buckets = loadQuotaCache(cachePath, now);
  }

  const items = [];
  const emitted = new Set();

  const pushItem = (id) => {
    if (emitted.has(id) || !buckets[id]) return;
    emitted.add(id);
    items.push(makeItem(id, buckets[id]));
  };

  for (const win of quotaWindows) {
    const canonical = canonicalizeBucketKey(win);
    if (!canonical) continue;

    if (canonical === '3p-5h') {
      const fiveH = buckets['3p-5h'];
      const weekly = buckets['3p-weekly'];
      if (fiveH) {
        if (weekly && weekly.remainingFraction <= 0 && (fiveH.disabled || preferExhaustedWeekly)) {
          pushItem('3p-weekly');
        } else {
          pushItem('3p-5h');
        }
      } else if (weekly) {
        pushItem('3p-weekly');
      }
    } else if (canonical === 'gemini-5h') {
      const fiveH = buckets['gemini-5h'];
      const weekly = buckets['gemini-weekly'];
      if (fiveH) {
        if (weekly && weekly.remainingFraction <= 0 && (fiveH.disabled || preferExhaustedWeekly)) {
          pushItem('gemini-weekly');
        } else {
          pushItem('gemini-5h');
        }
      } else if (weekly) {
        pushItem('gemini-weekly');
      }
    } else {
      pushItem(canonical);
    }
  }

  // Fallback: if configured windows matched nothing but AGY provided other buckets, surface them
  if (items.length === 0) {
    for (const id of Object.keys(buckets)) {
      if (/image/i.test(id)) continue;
      pushItem(id);
    }
  }

  return { items, buckets };
}
