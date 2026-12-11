import { getDisplayWidth } from './width.js';

const IDENTITY_GROUPS = new Set(['workspace', 'model']);

/**
 * Normalize an array of strings or { text, group?, width? } objects.
 * @param {Array<string|{text: string, group?: string, width?: number}>} segments
 * @returns {Array<{text: string, group: string, width: number}>}
 */
export function normalizeSegments(segments) {
  if (!Array.isArray(segments)) return [];
  const out = [];
  for (const seg of segments) {
    if (typeof seg === 'string') {
      if (seg.length > 0) {
        out.push({ text: seg, group: '', width: getDisplayWidth(seg) });
      }
    } else if (seg && typeof seg.text === 'string' && seg.text.length > 0) {
      const width = typeof seg.width === 'number' && Number.isFinite(seg.width)
        ? seg.width
        : getDisplayWidth(seg.text);
      out.push({ text: seg.text, group: seg.group || '', width });
    }
  }
  return out;
}

/**
 * Knuth-Plass-style DP partitioning: minimizes row count FIRST, then minimizes
 * sum of squared slacks (limit - w)^2 + single-item orphan penalty (+180 when
 * j === i && n > 1 && limit >= w * 1.4) + same-group split penalty (+100).
 *
 * @param {Array<string|{text: string, group?: string, width?: number}>} segments
 * @param {number} sepWidth
 * @param {number} maxWidth
 * @returns {Array<Array<{text: string, group: string, width: number}>>}
 */
export function partitionBalanced(segments, sepWidth, maxWidth) {
  const items = normalizeSegments(segments);
  const n = items.length;
  if (n === 0) return [];

  if (typeof maxWidth !== 'number' || !Number.isFinite(maxWidth)) {
    return [items];
  }

  const limit = Math.max(1, Math.floor(maxWidth));
  const gap = Math.max(0, Number.isFinite(sepWidth) ? Math.floor(sepWidth) : 2);

  // Prefix sums of segment widths for O(1) range width queries
  const pref = new Array(n + 1).fill(0);
  for (let i = 0; i < n; i++) {
    pref[i + 1] = pref[i] + items[i].width;
  }

  const rowWidth = (i, j) => (pref[j + 1] - pref[i]) + (j - i) * gap;

  // Fast path: everything fits on a single row
  if (rowWidth(0, n - 1) <= limit) {
    return [items];
  }

  const dpRows = new Array(n + 1).fill(Infinity);
  const dpCost = new Array(n + 1).fill(Infinity);
  const dpNext = new Array(n).fill(n);
  dpRows[n] = 0;
  dpCost[n] = 0;

  for (let i = n - 1; i >= 0; i--) {
    for (let j = i; j < n; j++) {
      const w = rowWidth(i, j);
      if (j > i && w > limit) break;

      const rows = 1 + dpRows[j + 1];
      const slack = Math.max(0, limit - w);
      let cost = slack * slack;

      // Penalize stranding a single narrow item on a wide row when another same-row-count split exists
      if (j === i && n > 1 && limit >= w * 1.4) {
        cost += 180;
      }

      // Gently prefer breaking between semantic groups rather than splitting inside a group
      if (j + 1 < n && items[j].group && items[j].group === items[j + 1].group) {
        cost += 100;
      }

      const totalCost = cost + dpCost[j + 1];
      if (rows < dpRows[i] || (rows === dpRows[i] && totalCost < dpCost[i])) {
        dpRows[i] = rows;
        dpCost[i] = totalCost;
        dpNext[i] = j + 1;
      }
    }
  }

  const rows = [];
  let idx = 0;
  while (idx < n) {
    const nextIdx = dpNext[idx];
    rows.push(items.slice(idx, nextIdx));
    idx = nextIdx;
  }
  return rows;
}

/**
 * Anchor a multi-item row cleanly from left edge to right edge (targetWidth),
 * eliminating dead right-side whitespace while keeping related clusters tight.
 * Single-item rows render intact without artificial stretching.
 *
 * @param {Array<string|{text: string, group?: string, width?: number}>} rowSegments
 * @param {string} innerSep
 * @param {number|null} targetWidth
 * @param {{ justify?: boolean }} [options]
 * @returns {string}
 */
export function justifyRow(rowSegments, innerSep, targetWidth, { justify = true } = {}) {
  const items = normalizeSegments(rowSegments);
  const k = items.length;
  if (k === 0) return '';
  if (k === 1) return items[0].text;

  const sep = typeof innerSep === 'string' ? innerSep : '  ';
  const sepWidth = getDisplayWidth(sep);

  if (justify === false || typeof targetWidth !== 'number' || !Number.isFinite(targetWidth)) {
    return items.map((s) => s.text).join(sep);
  }

  const limit = Math.max(1, Math.floor(targetWidth));
  const minWidth = items.reduce((acc, s) => acc + s.width, 0) + (k - 1) * sepWidth;
  const extra = limit - minWidth;
  if (extra <= 0) {
    return items.map((s) => s.text).join(sep);
  }

  // Pick optimal left/right cluster split:
  // Strongly favor domain boundary (workspace/model left vs usage/perf/quota/meta right),
  // then semantic group boundary, while balancing |leftWidth - rightWidth|.
  let bestSplit = 1;
  let bestScore = Infinity;
  let leftWidth = 0;
  for (let s = 1; s < k; s++) {
    leftWidth += items[s - 1].width + (s > 1 ? sepWidth : 0);
    const rightWidth = minWidth - leftWidth - sepWidth;
    const prevGroup = items[s - 1].group;
    const nextGroup = items[s].group;
    const isGroupBoundary = Boolean(prevGroup && nextGroup && prevGroup !== nextGroup);
    const isDomainBoundary = Boolean(
      isGroupBoundary && IDENTITY_GROUPS.has(prevGroup) && !IDENTITY_GROUPS.has(nextGroup),
    );
    const bonus = isDomainBoundary ? 36 : isGroupBoundary ? 14 : 0;
    const score = Math.abs(leftWidth - rightWidth) - bonus;
    if (score < bestScore) {
      bestScore = score;
      bestSplit = s;
    }
  }

  const leftStr = items.slice(0, bestSplit).map((s) => s.text).join(sep);
  const rightStr = items.slice(bestSplit).map((s) => s.text).join(sep);
  const flexGap = ' '.repeat(sepWidth + extra);
  return `${leftStr}${flexGap}${rightStr}`;
}

/**
 * Partition segments into balanced rows and anchor each multi-item row across maxWidth.
 *
 * @param {Array<string|{text: string, group?: string, width?: number}>} segments
 * @param {string} innerSep
 * @param {number|null} maxWidth
 * @param {{ justify?: boolean }} [options]
 * @returns {string[]}
 */
export function layoutSegments(segments, innerSep, maxWidth, options = {}) {
  const items = normalizeSegments(segments);
  if (items.length === 0) return [];

  const sep = typeof innerSep === 'string' ? innerSep : '  ';
  const sepWidth = getDisplayWidth(sep);

  if (typeof maxWidth !== 'number' || !Number.isFinite(maxWidth)) {
    return [items.map((s) => s.text).join(sep)];
  }

  const rows = partitionBalanced(items, sepWidth, maxWidth);
  return rows.map((row) => justifyRow(row, sep, maxWidth, options));
}

/**
 * Backward-compatible greedy line wrapper for plain formatted string parts.
 * Keeps atomic items intact (including ANSI codes) even when a single item exceeds maxWidth.
 *
 * @param {string[]} parts
 * @param {string} divider
 * @param {number|null} maxWidth
 * @returns {string[]}
 */
export function wrapParts(parts, divider, maxWidth) {
  if (!Array.isArray(parts) || parts.length === 0) return [];
  const items = parts.filter((part) => typeof part === 'string' && part.length > 0);
  if (items.length === 0) return [];

  const sep = typeof divider === 'string' ? divider : ' ';
  if (typeof maxWidth !== 'number' || !Number.isFinite(maxWidth)) {
    return [items.join(sep)];
  }

  const limit = Math.max(1, Math.floor(maxWidth));
  const sepWidth = getDisplayWidth(sep);

  const lines = [];
  let currentLine = items[0];
  let currentWidth = getDisplayWidth(items[0]);

  for (let i = 1; i < items.length; i++) {
    const item = items[i];
    const itemWidth = getDisplayWidth(item);
    if (currentWidth + sepWidth + itemWidth <= limit) {
      currentLine += sep + item;
      currentWidth += sepWidth + itemWidth;
    } else {
      lines.push(currentLine);
      currentLine = item;
      currentWidth = itemWidth;
    }
  }

  lines.push(currentLine);
  return lines;
}
