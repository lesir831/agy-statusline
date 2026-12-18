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

function normalizeDualItem(seg) {
  if (!seg) return null;
  if (typeof seg === 'string') {
    if (!seg.length) return null;
    const w = getDisplayWidth(seg);
    return {
      id: '',
      group: '',
      movable: false,
      variants: [{ text: seg, width: w, tier: 'standard', penalty: 0 }],
    };
  }
  if (typeof seg.text !== 'string' || !seg.text.length) return null;

  const rawVariants = Array.isArray(seg.variants) && seg.variants.length > 0
    ? seg.variants
    : [
      { text: seg.text, tier: 'standard', penalty: 0, width: seg.width },
      ...(typeof seg.compactText === 'string' && seg.compactText.length > 0 && seg.compactText !== seg.text
        ? [{ text: seg.compactText, tier: 'compact', penalty: 2, width: seg.compactWidth }]
        : []),
    ];

  const seen = new Set();
  const variants = [];
  for (const v of rawVariants) {
    if (!v || typeof v.text !== 'string' || !v.text.length || seen.has(v.text)) continue;
    seen.add(v.text);
    const width = typeof v.width === 'number' && Number.isFinite(v.width)
      ? v.width
      : getDisplayWidth(v.text);
    variants.push({
      text: v.text,
      width,
      tier: typeof v.tier === 'string' ? v.tier : 'standard',
      penalty: typeof v.penalty === 'number' && Number.isFinite(v.penalty) ? v.penalty : 0,
    });
  }
  if (variants.length === 0) return null;

  return {
    id: typeof seg.id === 'string' ? seg.id : '',
    group: typeof seg.group === 'string' ? seg.group : '',
    movable: seg.movable === true,
    variants,
  };
}

function getStandardVariant(item) {
  return item.variants[0];
}

function getCompactVariant(item) {
  let best = item.variants[0];
  for (const v of item.variants) {
    if (v.width < best.width) best = v;
  }
  return best;
}

function buildWingOptions(items, baseGap) {
  if (items.length === 0) {
    return [{ texts: [], widths: [], baseWidth: 0, stylePenalty: 0, quotaTiers: [] }];
  }

  let acc = [{ texts: [], widths: [], baseWidth: 0, stylePenalty: 0, quotaTiers: [] }];
  for (const item of items) {
    const next = [];
    for (const cur of acc) {
      for (const v of item.variants) {
        const gapAdd = cur.texts.length > 0 ? baseGap : 0;
        let quotaTiers = cur.quotaTiers;
        let extraPen = v.penalty;
        if (item.group === 'quota') {
          if (quotaTiers.length > 0 && !quotaTiers.includes(v.tier)) {
            extraPen += 10_000;
          }
          quotaTiers = quotaTiers.includes(v.tier) ? quotaTiers : [...quotaTiers, v.tier];
        }
        next.push({
          texts: [...cur.texts, v.text],
          widths: [...cur.widths, v.width],
          baseWidth: cur.baseWidth + gapAdd + v.width,
          stylePenalty: cur.stylePenalty + extraPen,
          quotaTiers,
        });
      }
    }

    // Deduplicate identical (baseWidth, quotaTier signature) keeping lowest stylePenalty
    const bestByKey = new Map();
    for (const opt of next) {
      const qKey = opt.quotaTiers.length <= 1 ? (opt.quotaTiers[0] || '') : [...opt.quotaTiers].sort().join(',');
      const key = `${opt.baseWidth}|${qKey}`;
      const prev = bestByKey.get(key);
      if (!prev || opt.stylePenalty < prev.stylePenalty) {
        bestByKey.set(key, opt);
      }
    }
    acc = [...bestByKey.values()];
    if (acc.length > 24) {
      acc.sort((a, b) => a.stylePenalty - b.stylePenalty || a.baseWidth - b.baseWidth);
      acc = acc.slice(0, 24);
    }
  }
  return acc;
}

function renderWing(opt, targetW, { sep, baseGap, hasVisibleSep, maxExtraPerGap }) {
  const k = opt.texts.length;
  if (k === 0) return { text: '', width: 0, maxGap: 0 };
  if (k === 1) return { text: opt.texts[0], width: opt.baseWidth, maxGap: 0 };

  if (hasVisibleSep || maxExtraPerGap <= 0) {
    const glue = hasVisibleSep ? sep : ' '.repeat(baseGap);
    return {
      text: opt.texts.join(glue),
      width: opt.baseWidth,
      maxGap: baseGap,
    };
  }

  const wantExtra = Math.max(0, targetW - opt.baseWidth);
  const maxExtra = maxExtraPerGap * (k - 1);
  const extra = Math.min(wantExtra, maxExtra);
  const per = Math.floor(extra / (k - 1));
  const rem = extra % (k - 1);

  let out = opt.texts[0];
  let maxGap = baseGap;
  for (let i = 1; i < k; i++) {
    const g = baseGap + per + (i - 1 < rem ? 1 : 0);
    if (g > maxGap) maxGap = g;
    out += ' '.repeat(g) + opt.texts[i];
  }
  return {
    text: out,
    width: opt.baseWidth + extra,
    maxGap,
  };
}

function solveDualEdgeRows(rowDefs, maxWidth, {
  sep = '  ',
  baseGap = 2,
  minCenterGap = 4,
  maxInnerGap = 6,
  justify = true,
} = {}) {
  const R = rowDefs.length;
  if (R === 0) return null;

  const hasVisibleSep = sep.trim().length > 0;
  const effectiveBaseGap = hasVisibleSep ? getDisplayWidth(sep) : baseGap;
  const effectiveMinCenter = hasVisibleSep ? Math.max(effectiveBaseGap, minCenterGap) : minCenterGap;

  const perRow = rowDefs.map(({ left, right }) => {
    const lOpts = buildWingOptions(left, effectiveBaseGap);
    const rOpts = buildWingOptions(right, effectiveBaseGap);
    const pairs = [];
    for (const l of lOpts) {
      for (const r of rOpts) {
        const both = l.texts.length > 0 && r.texts.length > 0;
        const need = l.baseWidth + (both ? effectiveMinCenter : 0) + r.baseWidth;
        if (need <= maxWidth) {
          pairs.push({ l, r });
        }
      }
    }
    return pairs;
  });

  if (perRow.some((p) => p.length === 0)) {
    return null;
  }

  let best = null;
  const chosen = new Array(R);

  function evaluate() {
    const rawL = chosen.map((c) => c.l.baseWidth);
    const rawR = chosen.map((c) => c.r.baseWidth);
    const activeL = rawL.filter((w) => w > 0);
    const activeR = rawR.filter((w) => w > 0);
    const targetL = activeL.length ? Math.max(...activeL) : 0;
    const targetR = activeR.length ? Math.max(...activeR) : 0;

    // Enforce consistent quota tier across ALL rows (e.g. Opus 5h + Gemini 5h or Opus + Gemini)
    let firstQuotaTier = null;
    let mixedQuotaPenalty = 0;
    for (let i = 0; i < R; i++) {
      for (const t of chosen[i].l.quotaTiers) {
        if (firstQuotaTier === null) firstQuotaTier = t;
        else if (firstQuotaTier !== t) mixedQuotaPenalty += 10_000;
      }
      for (const t of chosen[i].r.quotaTiers) {
        if (firstQuotaTier === null) firstQuotaTier = t;
        else if (firstQuotaTier !== t) mixedQuotaPenalty += 10_000;
      }
    }

    const finalL = [];
    const finalR = [];
    const rendered = [];
    let totalStyle = 0;
    let totalExtra = 0;
    let tightnessPen = 0;

    // Compute the true post-alignment center clearance using the tightest paired row so
    // the Gestalt Law of Proximity holds globally (innerGap <= floor(centerGap / 4)) and
    // no wing ever visually splits into floating middle columns.
    const pairedFinalCenter = Math.max(0, maxWidth - targetL - targetR);

    for (let i = 0; i < R; i++) {
      const { l, r } = chosen[i];
      totalStyle += l.stylePenalty + r.stylePenalty;
      const both = l.texts.length > 0 && r.texts.length > 0;

      let maxExtraPerGap = 0;
      if (justify !== false && !hasVisibleSep && both) {
        const rowAvail = maxWidth - l.baseWidth - r.baseWidth;
        const effectiveCenter = Math.min(rowAvail, pairedFinalCenter);
        const allowedGap = Math.min(maxInnerGap, Math.floor(effectiveCenter / 4));
        maxExtraPerGap = Math.max(0, allowedGap - effectiveBaseGap);
      }

      let lr = renderWing(l, targetL, {
        sep,
        baseGap: effectiveBaseGap,
        hasVisibleSep,
        maxExtraPerGap,
      });
      let rr = renderWing(r, targetR, {
        sep,
        baseGap: effectiveBaseGap,
        hasVisibleSep,
        maxExtraPerGap,
      });

      if (both) {
        const centerAfter = maxWidth - lr.width - rr.width;
        const minGestaltCenter = Math.max(effectiveMinCenter, Math.max(lr.maxGap, rr.maxGap) * 2);
        if (centerAfter < minGestaltCenter) {
          lr = renderWing(l, l.baseWidth, {
            sep,
            baseGap: effectiveBaseGap,
            hasVisibleSep,
            maxExtraPerGap: 0,
          });
          rr = renderWing(r, r.baseWidth, {
            sep,
            baseGap: effectiveBaseGap,
            hasVisibleSep,
            maxExtraPerGap: 0,
          });
          if (lr.width + effectiveMinCenter + rr.width > maxWidth) {
            return;
          }
        }
        const finalCenter = maxWidth - lr.width - rr.width;
        if (finalCenter < effectiveBaseGap + 2) {
          tightnessPen += (effectiveBaseGap + 2 - finalCenter) * 80;
        }
      }

      totalExtra += (lr.width - l.baseWidth) + (rr.width - r.baseWidth);
      finalL.push(lr.width);
      finalR.push(rr.width);
      rendered.push({ lr, rr });
    }

    const nzL = finalL.filter((w) => w > 0);
    const nzR = finalR.filter((w) => w > 0);
    const maxFL = nzL.length ? Math.max(...nzL) : 0;
    const minFL = nzL.length ? Math.min(...nzL) : 0;
    const maxFR = nzR.length ? Math.max(...nzR) : 0;
    const minFR = nzR.length ? Math.min(...nzR) : 0;

    let varL = 0;
    let varR = 0;
    for (const w of nzL) varL += (maxFL - w) * (maxFL - w);
    for (const w of nzR) varR += (maxFR - w) * (maxFR - w);

    const emptyWingPen =
      (finalL.filter((w) => w === 0).length + finalR.filter((w) => w === 0).length) * 350;

    const cost =
      (varL + varR) * 12 +
      ((maxFL - minFL) + (maxFR - minFR)) * 20 +
      totalExtra * 2 +
      totalStyle * 5 +
      tightnessPen +
      emptyWingPen +
      mixedQuotaPenalty;

    if (!best || cost < best.cost) {
      best = { cost, rendered, finalL, finalR };
    }
  }

  function dfs(r) {
    if (r === R) {
      evaluate();
      return;
    }
    for (const pair of perRow[r]) {
      chosen[r] = pair;
      dfs(r + 1);
    }
  }
  dfs(0);

  if (!best) return null;

  const lines = best.rendered.map(({ lr, rr }) => {
    if (!lr.text) return rr.text;
    if (!rr.text) return lr.text;
    if (justify === false) {
      const glue = hasVisibleSep ? sep : ' '.repeat(effectiveBaseGap);
      return `${lr.text}${glue}${rr.text}`;
    }
    const gap = Math.max(1, maxWidth - lr.width - rr.width);
    return `${lr.text}${' '.repeat(gap)}${rr.text}`;
  });

  return {
    lines,
    leftWidths: best.finalL,
    rightWidths: best.finalR,
    cost: best.cost,
  };
}

function buildDynamicSplits(dynamics) {
  if (dynamics.length === 0) return [];
  const usage = dynamics.filter((x) => x.group === 'usage');
  const perf = dynamics.filter((x) => x.group !== 'usage');

  const splits = [];
  if (usage.length > 0 && perf.length > 0) {
    splits.push({ left: usage, right: perf });
    const movable = perf.filter((x) => x.movable);
    const fixedPerf = perf.filter((x) => !x.movable);
    if (movable.length > 0 && fixedPerf.length > 0) {
      splits.push({ left: [...usage, ...movable], right: fixedPerf });
    }
  } else if (dynamics.length >= 2) {
    const mid = Math.ceil(dynamics.length / 2);
    splits.push({ left: dynamics.slice(0, mid), right: dynamics.slice(mid) });
  } else {
    splits.push({ left: dynamics, right: [] });
  }
  return splits;
}

function splitBandRow(items) {
  if (items.length === 0) return null;
  if (items.length === 1) return { left: items, right: [] };
  // Prefer semantic group boundary near the middle
  const mid = Math.ceil(items.length / 2);
  let bestIdx = mid;
  let bestDist = Infinity;
  for (let i = 1; i < items.length; i++) {
    if (items[i - 1].group && items[i].group && items[i - 1].group !== items[i].group) {
      const dist = Math.abs(i - items.length / 2);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
  }
  return { left: items.slice(0, bestIdx), right: items.slice(bestIdx) };
}

/**
 * Dual-edge vertically-aligned wing layout for two-band (stable-top / dynamic-bottom) statuslines.
 *
 * Guarantees:
 *   1. Every multi-item row has ONLY TWO clusters: a Left Wing anchored flush at x = 0 and a
 *      Right Wing anchored flush at x = maxWidth, separated by ONE open center gap (never spread
 *      into 3–5 evenly spaced tabular columns).
 *   2. Static / low-churn items always stay on Row 1 (with slow quotas on Row 1 in 2-row mode or
 *      Row 2 in 3-row mode); high-frequency dynamic metrics always stay on the bottom row(s).
 *   3. Across 2-row and 3-row splits, the solver dynamically selects per-item label density
 *      variants and Gestalt-bounded inner-wing micro-spacing to minimize vertical width variance
 *      of BOTH the Left Wing inner edge and the Right Wing inner edge.
 *
 * @param {Object} [params]
 * @param {Array} [params.staticItems=[]]
 * @param {Array} [params.slowItems=[]]
 * @param {Array} [params.dynamicItems=[]]
 * @param {string} [params.sep='  ']
 * @param {number|null} [params.maxWidth=null]
 * @param {boolean} [params.justify=true]
 * @returns {{ lines: string[], leftWidths: number[], rightWidths: number[] }}
 */
export function layoutDualEdge({
  staticItems = [],
  slowItems = [],
  dynamicItems = [],
  sep = '  ',
  maxWidth = null,
  justify = true,
} = {}) {
  const statics = staticItems.map(normalizeDualItem).filter(Boolean);
  const slows = slowItems.map(normalizeDualItem).filter(Boolean);
  const dynamics = dynamicItems.map(normalizeDualItem).filter(Boolean);

  if (statics.length + slows.length + dynamics.length === 0) {
    return { lines: [], leftWidths: [], rightWidths: [] };
  }

  const effectiveSep = typeof sep === 'string' ? sep : '  ';
  const sepW = getDisplayWidth(effectiveSep);

  // Unwrapped mode (no terminal width provided) -> clean 2-band output (stable top, dynamic bottom)
  if (typeof maxWidth !== 'number' || !Number.isFinite(maxWidth)) {
    const topItems = [...statics, ...slows];
    const lines = [];
    const leftWidths = [];
    const rightWidths = [];
    if (topItems.length > 0) {
      const text = topItems.map((it) => getStandardVariant(it).text).join(effectiveSep);
      lines.push(text);
      leftWidths.push(getDisplayWidth(text));
      rightWidths.push(0);
    }
    if (dynamics.length > 0) {
      const text = dynamics.map((it) => getStandardVariant(it).text).join(effectiveSep);
      lines.push(text);
      leftWidths.push(getDisplayWidth(text));
      rightWidths.push(0);
    }
    return { lines, leftWidths, rightWidths };
  }

  const limit = Math.max(1, Math.floor(maxWidth));

  // Single-band fallback when only static/slow or only dynamic segments are enabled
  if (statics.length === 0 && slows.length === 0) {
    const wrapped = layoutSegments(
      dynamics.map((it) => ({ text: getStandardVariant(it).text, group: it.group })),
      effectiveSep,
      limit,
      { justify },
    );
    return { lines: wrapped, leftWidths: [], rightWidths: [] };
  }
  if (dynamics.length === 0 && slows.length === 0) {
    const wrapped = layoutSegments(
      statics.map((it) => ({ text: getStandardVariant(it).text, group: it.group })),
      effectiveSep,
      limit,
      { justify },
    );
    return { lines: wrapped, leftWidths: [], rightWidths: [] };
  }

  const maxInnerGap = limit >= 110 ? 6 : limit >= 80 ? 4 : 3;
  const ws = statics.filter((x) => x.group === 'workspace');
  const md = statics.filter((x) => x.group !== 'workspace');
  const dynSplits = buildDynamicSplits(dynamics);

  // --- Tier 1: 2-Row Dual-Edge Wing Layout (Desktop: Static+Slow Row 1, Dynamic Row 2) ---
  const candidates2 = [];
  if (statics.length > 0 && slows.length > 0 && dynamics.length > 0) {
    for (const ds of dynSplits) {
      candidates2.push([
        { left: statics, right: slows },
        ds,
      ]);
    }
  } else if (statics.length > 0 && dynamics.length > 0 && slows.length === 0) {
    const topRow = ws.length > 0 && md.length > 0
      ? { left: ws, right: md }
      : splitBandRow(statics);
    for (const ds of dynSplits) {
      candidates2.push([topRow, ds]);
    }
  } else if (statics.length === 0 && slows.length > 0 && dynamics.length > 0) {
    const topRow = splitBandRow(slows);
    for (const ds of dynSplits) {
      candidates2.push([topRow, ds]);
    }
  } else if (statics.length > 0 && slows.length > 0 && dynamics.length === 0) {
    const topRow = ws.length > 0 && md.length > 0
      ? { left: ws, right: md }
      : splitBandRow(statics);
    candidates2.push([topRow, splitBandRow(slows)]);
  }

  let best2 = null;
  for (const rows of candidates2) {
    const solved = solveDualEdgeRows(rows, limit, {
      sep: effectiveSep,
      baseGap: Math.max(2, sepW),
      minCenterGap: 4,
      maxInnerGap,
      justify,
    });
    if (solved && (!best2 || solved.cost < best2.cost)) {
      best2 = solved;
    }
  }
  if (best2) {
    return {
      lines: best2.lines,
      leftWidths: best2.leftWidths,
      rightWidths: best2.rightWidths,
    };
  }

  // --- Tier 2: 3-Row Dual-Edge Wing Layout (Split pane / Mobile: Static -> Slow -> Dynamic) ---
  const staticRow = statics.length === 0
    ? null
    : (ws.length > 0 && md.length > 0 ? { left: ws, right: md } : splitBandRow(statics));
  const slowRow = slows.length === 0 ? null : splitBandRow(slows);

  const candidates3 = [];
  if (dynSplits.length > 0) {
    for (const ds of dynSplits) {
      const rows = [staticRow, slowRow, ds].filter(Boolean);
      if (rows.length >= 2) candidates3.push(rows);
    }
  } else {
    const rows = [staticRow, slowRow].filter(Boolean);
    if (rows.length >= 2) candidates3.push(rows);
  }

  // Also allow splitting dynamic into Usage row + Perf row when no quotas exist and 2-row overflowed
  if (slows.length === 0 && dynamics.length >= 2) {
    const usage = dynamics.filter((x) => x.group === 'usage');
    const perf = dynamics.filter((x) => x.group !== 'usage');
    if (usage.length > 0 && perf.length > 0) {
      const rows = [staticRow, splitBandRow(usage), splitBandRow(perf)].filter(Boolean);
      if (rows.length >= 3) candidates3.push(rows);
    }
  }

  for (const [baseGap, minCenterGap] of [[Math.max(2, sepW), 3], [Math.max(2, sepW), 2], [1, 2]]) {
    let best3 = null;
    for (const rows of candidates3) {
      const solved = solveDualEdgeRows(rows, limit, {
        sep: effectiveSep,
        baseGap,
        minCenterGap,
        maxInnerGap,
        justify,
      });
      if (solved && (!best3 || solved.cost < best3.cost)) {
        best3 = solved;
      }
    }
    if (best3) {
      return {
        lines: best3.lines,
        leftWidths: best3.leftWidths,
        rightWidths: best3.rightWidths,
      };
    }
  }

  // --- Tier 3: Ultra-narrow fallback (< ~52 cols, e.g. 48/36-col phone portrait SSH) ---
  // Partition each band independently with compact variants so Static -> Slow -> Dynamic order
  // is preserved and every multi-item sub-row remains cleanly Left/Right edge-anchored.
  const narrowSep = effectiveSep.trim().length > 0 ? effectiveSep : ' ';
  const narrowSepW = getDisplayWidth(narrowSep);
  const bands = [statics, slows, dynamics].filter((b) => b.length > 0);
  const narrowRowDefs = [];

  for (const band of bands) {
    const compactBand = band.map((it) => {
      const cv = getCompactVariant(it);
      return { text: cv.text, width: cv.width, group: it.group, item: it };
    });
    const partitioned = partitionBalanced(compactBand, narrowSepW, limit);
    for (const part of partitioned) {
      const items = part.map((p) => {
        const match = compactBand.find((cb) => cb.text === p.text);
        return match ? match.item : normalizeDualItem(p.text);
      });
      narrowRowDefs.push(splitBandRow(items));
    }
  }

  const narrowSolved = solveDualEdgeRows(narrowRowDefs, limit, {
    sep: effectiveSep,
    baseGap: 1,
    minCenterGap: 1,
    maxInnerGap: 2,
    justify,
  });
  if (narrowSolved) {
    return {
      lines: narrowSolved.lines,
      leftWidths: narrowSolved.leftWidths,
      rightWidths: narrowSolved.rightWidths,
    };
  }

  // Final guaranteed-safe fallback when an atomic item alone exceeds `limit`
  const fallbackLines = [];
  for (const band of bands) {
    const compactSegs = band.map((it) => {
      const cv = getCompactVariant(it);
      return { text: cv.text, width: cv.width, group: it.group };
    });
    fallbackLines.push(...layoutSegments(compactSegs, narrowSep, limit, { justify }));
  }
  return { lines: fallbackLines, leftWidths: [], rightWidths: [] };
}
