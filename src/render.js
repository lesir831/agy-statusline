import fs from 'node:fs';
import path from 'node:path';
import { getCacheDir } from './config.js';
import { DEFAULT_WRAP_MARGIN, resolveTerminalWidth } from './width.js';
import { layoutSegments, layoutDualEdge } from './layout.js';
import { resolveTheme } from './theme.js';
import {
  simplifyModelName,
  formatTokens,
  formatWindowSize,
  formatDuration,
  formatSpeedValue,
  formatTtft,
  formatQuotaPercent,
  formatUsd,
  sanitizeTerminalText,
} from './format.js';

const DEFAULT_WARN_THRESHOLD = 0.7;
const DEFAULT_CRIT_THRESHOLD = 0.9;
const CONTEXT_CEILING_CACHE_FILE = 'context-ceilings.json';

const HALF_WINDOW_1M_MODEL_RE = /^(?:gemini-4(?:[-.]|$)|.*(?:neon|carbon|hydrogen|argon))/;

const STANDARD_CONTEXT_CEILINGS = [
  64_000,
  100_000,
  128_000,
  131_072,
  200_000,
  256_000,
  262_144,
  300_000,
  400_000,
  500_000,
  512_000,
  524_288,
  600_000,
  700_000,
  750_000,
  800_000,
  1_000_000,
  1_048_576,
  2_000_000,
  2_097_152,
];

/**
 * Parse AGY_CLI_AUTO_COMPACT_OVERRIDE values:
 *   "700000", "800K", "0.5M", or "80%" (relative to rawWindowSize).
 * @param {string|undefined|null} raw
 * @param {number} rawWindowSize
 * @returns {number|null}
 */
export function parseAutoCompactOverride(raw, rawWindowSize = 0) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const pctMatch = /^(\d+(?:\.\d+)?)\s*%$/.exec(trimmed);
  if (pctMatch) {
    const pct = Number.parseFloat(pctMatch[1]);
    if (Number.isFinite(pct) && pct > 0 && pct <= 100 && rawWindowSize > 0) {
      return Math.round((rawWindowSize * pct) / 100);
    }
    return null;
  }

  const unitMatch = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(trimmed);
  if (!unitMatch) return null;
  const num = Number.parseFloat(unitMatch[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (unitMatch[2] || '').toLowerCase();
  const value = unit === 'm' ? num * 1_000_000 : unit === 'k' ? num * 1_000 : num;
  const rounded = Math.round(value);
  return rawWindowSize > 0 ? Math.min(rounded, rawWindowSize) : rounded;
}

function snapToRawFraction(implied, rawSize, fractions = [0.5, 0.75, 0.8, 0.25]) {
  if (rawSize <= 0) return null;
  for (const frac of fractions) {
    const target = rawSize * frac;
    if (target >= 10_000 && Math.abs(implied - target) <= target * 0.04) {
      return Math.round(target);
    }
  }
  return null;
}

function snapToStandardCeiling(implied, rawSize) {
  let best = null;
  let bestRelErr = Infinity;
  for (const cand of STANDARD_CONTEXT_CEILINGS) {
    if (rawSize > 0 && cand > rawSize * 1.02) continue;
    const relErr = Math.abs(implied - cand) / cand;
    if (relErr <= 0.035 && relErr < bestRelErr) {
      bestRelErr = relErr;
      best = cand;
    }
  }
  return best;
}

/**
 * Normalize a model display name or ID plus raw context window size into a stable
 * cache key (e.g. `"Gemini 4 Neon (XHigh)"` + `1048576` -> `"gemini-4-neon@1048576"`).
 * @param {string|undefined|null} modelName
 * @param {number} rawSize
 * @returns {string|null}
 */
export function normalizeContextModelKey(modelName, rawSize) {
  if (typeof modelName !== 'string' || !Number.isFinite(rawSize) || rawSize <= 0) {
    return null;
  }
  let s = modelName.trim().toLowerCase();
  if (!s || s === 'unknown model' || s === 'unknown') return null;
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  s = s.replace(/-(?:xhigh|high|medium|med|low|minimal|thinking|xh|h|m|l)$/g, '');
  s = s.replace(/^-+|-+$/g, '');
  if (!s) return null;
  return `${s}@${Math.round(rawSize)}`;
}

function getContextCeilingCachePath(cacheDir) {
  if (cacheDir === null) return null;
  const dir = typeof cacheDir === 'string' && cacheDir ? cacheDir : getCacheDir();
  return path.join(dir, CONTEXT_CEILING_CACHE_FILE);
}

function readCachedContextCeiling(modelKey, rawSize, cacheDir) {
  if (!modelKey) return null;
  const filePath = getContextCeilingCachePath(cacheDir);
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entry = parsed && typeof parsed === 'object' ? parsed[modelKey] : null;
    if (
      entry &&
      typeof entry.limit === 'number' &&
      Number.isFinite(entry.limit) &&
      entry.limit >= 10_000 &&
      entry.limit <= rawSize
    ) {
      return entry.limit;
    }
  } catch {
    // Missing or unreadable cache -> fail open
  }
  return null;
}

function writeCachedContextCeiling(modelKey, limit, rawSize, cacheDir) {
  if (!modelKey || !Number.isFinite(limit) || limit < 10_000 || limit > rawSize) return;
  const filePath = getContextCeilingCachePath(cacheDir);
  if (!filePath) return;
  try {
    let data = {};
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        data = existing;
      }
    } catch {
      // Fresh cache file
    }
    if (data[modelKey]?.limit === limit && data[modelKey]?.rawSize === rawSize) {
      return;
    }
    data[modelKey] = { limit, rawSize, updatedAt: Date.now() };
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Cosmetic cache; fail open
  }
}

function defaultColdContextCeiling(modelName, rawSize) {
  if (!Number.isFinite(rawSize) || rawSize < 1_000_000) return null;
  const key = normalizeContextModelKey(modelName, rawSize);
  if (!key) return null;
  const baseName = key.slice(0, key.indexOf('@'));
  if (HALF_WINDOW_1M_MODEL_RE.test(baseName)) {
    return Math.round(rawSize * 0.5);
  }
  return null;
}

function unpackContextOptions(optionsOrEnv) {
  if (!optionsOrEnv || typeof optionsOrEnv !== 'object') {
    return { env: process.env, model: '', cacheDir: undefined };
  }
  const isOptionsBag =
    Object.hasOwn(optionsOrEnv, 'env') ||
    Object.hasOwn(optionsOrEnv, 'model') ||
    Object.hasOwn(optionsOrEnv, 'cacheDir');
  if (isOptionsBag) {
    return {
      env: optionsOrEnv.env || process.env,
      model: typeof optionsOrEnv.model === 'string' ? optionsOrEnv.model : '',
      cacheDir: optionsOrEnv.cacheDir,
    };
  }
  // Backward-compatible signature: 3rd argument passed directly as `env`
  return { env: optionsOrEnv, model: '', cacheDir: null };
}

/**
 * Resolve mathematically consistent context window usage `{ used, limit, percent }`.
 *
 * Antigravity CLI reports `context_window_size` as the raw model limit (e.g. 1M / 1,048,576)
 * while aligning `used_percentage` with the model's effective auto-compaction ceiling
 * (e.g. 512k for Gemini 4 Neon). Naively displaying `total_input_tokens / context_window_size`
 * alongside `used_percentage` produces contradictory output like `401.1k/1M 78%`, or `0/1M 0%`
 * on brand-new sessions before the first message.
 *
 * Resolution order:
 *   1. Explicit ceiling field (`auto_compact_threshold`, `compaction_threshold`, etc.)
 *   2. `AGY_CLI_AUTO_COMPACT_OVERRIDE` environment variable
 *   3. Live ratio reconciliation when `totalInput > 0 && reportedPct >= 2` (persisting the
 *      learned ceiling per `(model, rawSize)` for future cold-start sessions)
 *   4. Cold/low-signal (`0%` / `< 2%`) lookup: learned per-model cache -> known Antigravity
 *      1M auto-compaction default (`512k` for Gemini 4) -> fallback `rawSize`
 *
 * @param {Record<string, any>} usage
 * @param {Record<string, any>} [transcriptUsage={}]
 * @param {Record<string, any>} [optionsOrEnv=process.env]
 * @returns {{ used: number, limit: number, percent: number }}
 */
export function resolveContextWindow(usage = {}, transcriptUsage = {}, optionsOrEnv = process.env) {
  const safeUsage = usage && typeof usage === 'object' ? usage : {};
  const safeTranscript = transcriptUsage && typeof transcriptUsage === 'object' ? transcriptUsage : {};
  const { env, model, cacheDir } = unpackContextOptions(optionsOrEnv);

  const totalInput = firstFiniteNumber(safeUsage.total_input_tokens, safeTranscript.total_input_tokens) ?? 0;
  const totalOutput = firstFiniteNumber(safeUsage.total_output_tokens, safeTranscript.total_output_tokens) ?? 0;
  const rawSize = firstFiniteNumber(safeUsage.context_window_size, safeTranscript.context_window_size) ?? 0;
  const reportedPct = firstFiniteNumber(safeUsage.used_percentage, safeTranscript.used_percentage);
  const modelKey = normalizeContextModelKey(model, rawSize);

  // 1. Explicit effective ceiling field from AGY (if present)
  const explicitCeiling = firstFiniteNumber(
    safeUsage.auto_compact_threshold,
    safeUsage.compaction_threshold,
    safeUsage.effective_context_window_size,
    safeUsage.effective_limit,
    safeTranscript.auto_compact_threshold,
    safeTranscript.compaction_threshold,
  );
  if (explicitCeiling !== undefined && explicitCeiling > 0) {
    const limit = rawSize > 0 ? Math.min(explicitCeiling, rawSize) : explicitCeiling;
    const percent = reportedPct !== undefined ? reportedPct : (totalInput / limit) * 100;
    return { used: totalInput, limit, percent };
  }

  // 2. User-configured AGY_CLI_AUTO_COMPACT_OVERRIDE env var
  const envCeiling = parseAutoCompactOverride(env?.AGY_CLI_AUTO_COMPACT_OVERRIDE, rawSize);
  if (envCeiling !== null && envCeiling > 0) {
    const percent = reportedPct !== undefined ? reportedPct : (totalInput / envCeiling) * 100;
    return { used: totalInput, limit: envCeiling, percent };
  }

  // 3. Reconcile `totalInput`, `rawSize`, and `reportedPct` when signal is strong enough
  const hasStrongSignal = reportedPct !== undefined && reportedPct >= 2 && totalInput > 0 && rawSize > 0;
  if (hasStrongSignal) {
    const rawPct = (totalInput / rawSize) * 100;
    const isConsistentWithRaw =
      Math.abs(rawPct - reportedPct) <= 1.2 ||
      (rawPct > 0 && Math.abs(reportedPct - rawPct) / rawPct <= 0.12);

    if (isConsistentWithRaw) {
      writeCachedContextCeiling(modelKey, rawSize, rawSize, cacheDir);
      return { used: totalInput, limit: rawSize, percent: reportedPct };
    }

    if (reportedPct > rawPct * 1.15 && reportedPct - rawPct >= 1.5) {
      const hasFinePct = reportedPct >= 2 || reportedPct !== Math.round(reportedPct);
      const impliedLimit = totalInput / (reportedPct / 100);

      // 3a. Exact binary half/quarter fraction of rawSize (e.g. 50% -> 512k on 1M window)
      if (hasFinePct && totalInput >= 5_000 && impliedLimit >= 10_000 && impliedLimit < rawSize * 0.95) {
        const fracSnap = snapToRawFraction(impliedLimit, rawSize, [0.5, 0.25]);
        if (fracSnap !== null) {
          writeCachedContextCeiling(modelKey, fracSnap, rawSize, cacheDir);
          return { used: totalInput, limit: fracSnap, percent: reportedPct };
        }
      }

      // 3b. Tight match to legacy AGY formula `used_percentage = (totalInput + totalOutput) / rawSize`
      if (totalOutput > 0) {
        const combinedUsed = totalInput + totalOutput;
        const combinedPct = (combinedUsed / rawSize) * 100;
        if (Math.abs(combinedPct - reportedPct) <= 0.5) {
          writeCachedContextCeiling(modelKey, rawSize, rawSize, cacheDir);
          return { used: combinedUsed, limit: rawSize, percent: reportedPct };
        }
      }

      // 3c. Standard known token ceiling (e.g. 200k, 400k, 500k, 512k, 700k, 800k)
      if (hasFinePct && totalInput >= 5_000 && impliedLimit >= 10_000 && impliedLimit < rawSize * 0.95) {
        const stdSnap = snapToStandardCeiling(impliedLimit, rawSize);
        if (stdSnap !== null) {
          writeCachedContextCeiling(modelKey, stdSnap, rawSize, cacheDir);
          return { used: totalInput, limit: stdSnap, percent: reportedPct };
        }
      }

      // 3d. Custom non-standard compaction ceiling (e.g. arbitrary override not in env)
      if (reportedPct >= 5 && impliedLimit >= 10_000 && impliedLimit < rawSize * 0.95) {
        const rounded = impliedLimit >= 100_000
          ? Math.round(impliedLimit / 10_000) * 10_000
          : Math.round(impliedLimit / 1_000) * 1_000;
        writeCachedContextCeiling(modelKey, rounded, rawSize, cacheDir);
        return { used: totalInput, limit: rounded, percent: reportedPct };
      }
    }
  }

  // 4. Cold-start (`0/rawSize 0%`) or low-signal (`< 2%`) resolution:
  //    prefer learned per-(model, rawSize) ceiling, then known Antigravity 1M default.
  if (rawSize > 0) {
    const priorLimit =
      readCachedContextCeiling(modelKey, rawSize, cacheDir) ??
      defaultColdContextCeiling(model, rawSize);

    if (priorLimit !== null && priorLimit > 0 && priorLimit <= rawSize) {
      const priorPct = (totalInput / priorLimit) * 100;
      const consistentWithPrior =
        reportedPct === undefined ||
        totalInput === 0 ||
        Math.abs(priorPct - reportedPct) <= 1.2;
      if (consistentWithPrior) {
        return {
          used: totalInput,
          limit: priorLimit,
          percent: reportedPct !== undefined ? reportedPct : priorPct,
        };
      }
    }
  }

  const fallbackPct = reportedPct !== undefined
    ? reportedPct
    : (rawSize > 0 ? (totalInput / rawSize) * 100 : 0);
  return { used: totalInput, limit: rawSize, percent: fallbackPct };
}

function firstFiniteNumber(...values) {
  return values.find((v) => typeof v === 'number' && Number.isFinite(v));
}

function modelIncludesCacheInInput(nameOrId) {
  if (typeof nameOrId !== 'string' || nameOrId.length === 0) return false;
  const lower = nameOrId.toLowerCase();
  return (
    lower.includes('claude') ||
    lower.includes('sonnet') ||
    lower.includes('opus') ||
    lower.includes('haiku') ||
    lower.includes('gpt') ||
    lower.includes('deepseek') ||
    lower.includes('gemini')
  );
}

function resolveDirName(gitInfo, agyData) {
  const rawPath = gitInfo?.gitCwd || agyData?.workspace?.current_dir || agyData?.cwd || '';
  if (!rawPath) return '';
  if (rawPath === '/' || rawPath === '\\') return rawPath;
  const trimmed = String(rawPath).replace(/[\\/]+$/, '');
  return path.basename(trimmed) || trimmed;
}

/**
 * Render the pure-native statusline string with grouped segments, zero vertical bars by default,
 * balanced DP multi-row partitioning, and edge-anchored left/right justification.
 *
 * @param {Object} [params]
 * @param {Object|null} [params.agyData]
 * @param {Object|null} [params.gitInfo]
 * @param {Object|null} [params.transcript]
 * @param {Object|null} [params.telemetry]
 * @param {Object|null} [params.quota]
 * @param {Object|null} [params.config]
 * @param {number} [params.now]
 * @returns {string}
 */
export function renderStatusline({
  agyData = {},
  gitInfo = null,
  transcript = null,
  telemetry = null,
  quota = null,
  liveUsage = null,
  config = {},
  now = Date.now(),
  cacheDir = undefined,
} = {}) {
  const safeAgyData = agyData && typeof agyData === 'object' ? agyData : {};
  const safeConfig = config && typeof config === 'object' ? config : {};
  const display = safeConfig.display || {};
  const thresholds = safeConfig.thresholds || {};

  const singleLine = display.singleLine === true;
  const autoWrap = display.autoWrap !== false;
  const justify = display.justify !== false;
  const separatorStyle = display.separator || 'space';
  const wrapMargin =
    typeof display.wrapMargin === 'number' && Number.isFinite(display.wrapMargin) && display.wrapMargin >= 0
      ? Math.floor(display.wrapMargin)
      : DEFAULT_WRAP_MARGIN;

  const showUsername = display.showUsername === true;
  const showCurrentDir = display.showCurrentDir !== false;
  const showGitBranch = display.showGitBranch !== false;
  const showModel = display.showModel !== false;
  const showMode = display.showMode !== false;
  const showSubagents = display.showSubagents !== false;
  const showPlan = display.showPlan === true;
  const showTokenBar = display.showTokenBar !== false;
  const showContext = display.showContext !== false;
  const showProgressBars = display.showProgressBars === true;
  const showSpeed = display.showSpeed !== false;
  const showTtft = display.showTtft !== false;
  const showQuota = display.showQuota !== false;
  const showCost = display.showCost === true;

  const warnThresh = typeof thresholds.warning === 'number' && Number.isFinite(thresholds.warning)
    ? thresholds.warning
    : DEFAULT_WARN_THRESHOLD;
  const critThresh = typeof thresholds.critical === 'number' && Number.isFinite(thresholds.critical)
    ? thresholds.critical
    : DEFAULT_CRIT_THRESHOLD;

  const warnUsagePct = Math.round(warnThresh * 100);
  const critUsagePct = Math.round(critThresh * 100);
  const warnRemainingPct = Math.round((1 - warnThresh) * 100);
  const critRemainingPct = Math.round((1 - critThresh) * 100);

  const theme = resolveTheme(safeConfig, typeof display.unicode === 'boolean' ? display.unicode : undefined);
  const { reset, bold, colors, glyphs, icons, use256 } = theme;

  // Separator between adjacent segments (zero vertical bars by default)
  const divider = separatorStyle === 'pipe'
    ? ` ${colors.faint}${glyphs.vbar}${reset} `
    : separatorStyle === 'dot'
      ? ` ${colors.faint}${glyphs.dot}${reset} `
      : '  ';

  const createSlimBar = (percent, color, width = 5) => {
    const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
    const completed = Math.round((clamped / 100) * width);
    const remaining = width - completed;
    return `${color}${glyphs.thinBar.repeat(completed)}${colors.faint}${glyphs.thinEmpty.repeat(remaining)}${reset}`;
  };

  const formatModeBadge = (rawMode) => {
    if (!rawMode || rawMode === 'auto' || rawMode === 'default') {
      return null;
    }
    if (rawMode === 'yolo' || rawMode === 'bypass' || rawMode === 'dangerously-skip-permissions') {
      return use256 ? `${colors.pillYolo} YOLO ${reset}` : `${colors.red}${bold}[YOLO]${reset}`;
    }
    if (rawMode === 'plan') {
      return use256 ? `${colors.pillPlan} PLAN ${reset}` : `${colors.magenta}${bold}[PLAN]${reset}`;
    }
    if (rawMode === 'accept-edits' || rawMode === 'edits') {
      return use256 ? `${colors.pillEdits} EDITS ${reset}` : `${colors.cyan}${bold}[EDITS]${reset}`;
    }
    const label = sanitizeTerminalText(rawMode.toUpperCase(), 20);
    return use256 ? `${colors.pillDefault} ${label} ${reset}` : `${colors.yellow}${bold}[${label}]${reset}`;
  };

  // --- Band 1: Static / low-churn workspace & model identity (always top row) ---
  const staticSegments = [];

  if (showUsername) {
    const rawUser = display.username || safeAgyData.username || process.env.USER || process.env.USERNAME || '';
    const username = sanitizeTerminalText(rawUser, 80);
    if (username) {
      staticSegments.push({
        group: 'workspace',
        text: `${colors.cyan}${username}${reset}`,
      });
    }
  }

  if (showCurrentDir) {
    const dirName = sanitizeTerminalText(resolveDirName(gitInfo, safeAgyData), 80);
    if (dirName) {
      staticSegments.push({
        group: 'workspace',
        text: `${colors.blue}${icons.dir}${bold}${dirName}${reset}`,
      });
    }
  }

  if (showGitBranch && gitInfo?.branch) {
    const branchName = sanitizeTerminalText(gitInfo.branch, 80);
    if (branchName) {
      const added = gitInfo.gitDiff?.added || 0;
      const deleted = gitInfo.gitDiff?.deleted || 0;
      let diffSuffix = '';
      if (added > 0 || deleted > 0) {
        const diffParts = [];
        if (added > 0) diffParts.push(`${colors.green}+${added}${reset}`);
        if (deleted > 0) diffParts.push(`${colors.red}-${deleted}${reset}`);
        diffSuffix = ` ${diffParts.join(' ')}`;
      }
      staticSegments.push({
        group: 'workspace',
        text: `${colors.magenta}${icons.branch}${branchName}${reset}${diffSuffix}`,
      });
    }
  }

  const rawModelName = safeAgyData.model?.display_name || safeAgyData.model?.id || 'Unknown Model';
  const rawMode = showMode ? String(safeAgyData.cycle_mode || safeAgyData.mode || '').trim().toLowerCase() : '';
  const modeBadge = showMode ? formatModeBadge(rawMode) : null;

  const hasWordIcon = (icon) => /[A-Za-z]/.test(icon);

  if (showModel) {
    const modelName = sanitizeTerminalText(simplifyModelName(rawModelName), 80);
    if (modelName) {
      const baseModelText = `${colors.green}${glyphs.spark} ${bold}${modelName}${reset}`;
      const standardText = modeBadge ? `${baseModelText}  ${modeBadge}` : baseModelText;
      const compactText = modeBadge ? `${baseModelText} ${modeBadge}` : baseModelText;
      staticSegments.push({
        id: 'model',
        group: 'model',
        text: standardText,
        variants: modeBadge
          ? [
            { text: standardText, tier: 'standard', penalty: 0 },
            { text: compactText, tier: 'compact', penalty: 1 },
          ]
          : [{ text: standardText, tier: 'standard', penalty: 0 }],
      });
    } else if (modeBadge) {
      staticSegments.push({
        id: 'mode',
        group: 'model',
        text: modeBadge,
      });
    }
  } else if (modeBadge) {
    staticSegments.push({
      id: 'mode',
      group: 'model',
      text: modeBadge,
    });
  }

  if (showPlan) {
    const plan = sanitizeTerminalText(safeAgyData.plan_tier || safeAgyData.plan || 'Free', 80);
    if (plan) {
      staticSegments.push({
        group: 'model',
        text: `${colors.magenta}${plan}${reset}`,
      });
    }
  }

  // --- Band 2: Dynamic real-time metrics (usage + perf + subagents + cost) ---
  const dynamicSegments = [];

  const usage = safeAgyData.context_window || {};
  const agyCurrentUsage = usage.current_usage || {};
  const transcriptUsage = transcript?.usage || {};
  const transcriptCurrentUsage = transcriptUsage.current_usage || {};
  const effectiveLive = liveUsage || transcript?.liveUsage || null;

  const totalInput = firstFiniteNumber(usage.total_input_tokens, transcriptUsage.total_input_tokens) ?? 0;
  const totalOutput = firstFiniteNumber(usage.total_output_tokens, transcriptUsage.total_output_tokens) ?? 0;
  const ctxResolved = resolveContextWindow(usage, transcriptUsage, {
    model: safeAgyData.model?.id || safeAgyData.model?.display_name || '',
    cacheDir,
  });

  // Prefer real-time SQLite/transcript latest prompt footprint (`in + cache`) unless
  // a compaction checkpoint just ran and stdin already reflects the smaller compacted window.
  let ctxUsed = ctxResolved.used;
  const ctxLimit = ctxResolved.limit;
  let ctxPercent = ctxResolved.percent;
  const liveCtx = effectiveLive?.latestContext;
  if (liveCtx && typeof liveCtx.used === 'number' && liveCtx.used > 0) {
    const stdinReflectsCompaction =
      effectiveLive.postCompaction === true &&
      totalInput > 0 &&
      totalInput < liveCtx.used * 0.6;
    if (!stdinReflectsCompaction) {
      ctxUsed = liveCtx.used;
      if (ctxLimit > 0) {
        ctxPercent = Math.min(100, (ctxUsed / ctxLimit) * 100);
      }
    }
  }

  if (showContext) {
    const ctxStatusColor = ctxPercent > critUsagePct
      ? colors.red
      : ctxPercent > warnUsagePct
        ? colors.yellow
        : colors.cyan;
    const ctxPctStr = `${Math.round(ctxPercent)}%`;
    const ctxUsedStr = formatTokens(ctxUsed);
    const ctxLimStr = formatWindowSize(ctxLimit);
    const ctxBar = showProgressBars ? ` ${createSlimBar(ctxPercent, ctxStatusColor, 5)}` : '';
    const ctxValue = `${colors.text}${ctxUsedStr}${colors.muted}/${ctxLimStr}${reset}${ctxBar} ${ctxStatusColor}${bold}${ctxPctStr}${reset}`;
    const ctxWordIcon = hasWordIcon(icons.ctx);
    const ctxStandard = ctxWordIcon
      ? `${colors.cyan}${icons.ctx}${ctxValue}`
      : `${colors.cyan}${icons.ctx}${colors.muted}Ctx ${reset}${ctxValue}`;
    const ctxCompact = `${colors.cyan}${icons.ctx}${ctxValue}`;
    const ctxExpanded = ctxWordIcon
      ? `${colors.cyan}context ${ctxValue}`
      : `${colors.cyan}${icons.ctx}${colors.muted}Context ${reset}${ctxValue}`;

    dynamicSegments.push({
      id: 'context',
      group: 'usage',
      text: ctxStandard,
      variants: [
        { text: ctxStandard, tier: 'standard', penalty: 0 },
        { text: ctxCompact, tier: 'compact', penalty: 2 },
        { text: ctxExpanded, tier: 'expanded', penalty: 2 },
      ],
    });
  }

  if (showTokenBar) {
    const cacheRead = firstFiniteNumber(
      agyCurrentUsage.cache_read_input_tokens,
      usage.cache_read_input_tokens,
      transcriptCurrentUsage.cache_read_input_tokens,
      transcriptUsage.cache_read_input_tokens,
    ) ?? 0;
    const cacheWrite = firstFiniteNumber(
      agyCurrentUsage.cache_creation_input_tokens,
      usage.cache_creation_input_tokens,
      transcriptCurrentUsage.cache_creation_input_tokens,
      transcriptUsage.cache_creation_input_tokens,
    ) ?? 0;
    const cacheTotal = cacheRead + cacheWrite;

    let inTokens = firstFiniteNumber(
      agyCurrentUsage.input_tokens,
      transcriptCurrentUsage.input_tokens,
    );
    if (inTokens === undefined) {
      inTokens = Math.max(0, totalInput - cacheTotal);
    } else if (inTokens >= cacheTotal && modelIncludesCacheInInput(rawModelName)) {
      inTokens = Math.max(0, inTokens - cacheTotal);
    }

    // Smooth cache spikes/drops using transcript.maxHistoricalCache when CLI drops cache counts
    let displayCache = cacheTotal;
    let displayIn = inTokens;
    const maxHistCache = transcript?.maxHistoricalCache || 0;
    if (cacheTotal === 0 && maxHistCache > 10_000 && inTokens >= maxHistCache * 0.9) {
      displayCache = maxHistCache;
      displayIn = Math.max(0, inTokens - maxHistCache);
    }

    const stdinTokenTotal = displayIn + totalOutput + displayCache;
    const liveSessionTotal = (
      effectiveLive?.session &&
      typeof effectiveLive.session.totalTokens === 'number' &&
      effectiveLive.session.totalTokens > 0
    )
      ? effectiveLive.session.totalTokens
      : 0;
    const tokenTotal = Math.max(liveSessionTotal, stdinTokenTotal);

    const tokStr = formatTokens(tokenTotal);
    const tokWordIcon = hasWordIcon(icons.token);
    const tokStandard = tokWordIcon
      ? `${colors.cyan}tokens ${reset}${colors.text}${tokStr}${reset}`
      : `${colors.cyan}${icons.token}${colors.muted}Tokens ${reset}${colors.text}${tokStr}${reset}`;
    const tokMid = tokWordIcon
      ? `${colors.cyan}${icons.token}${reset}${colors.text}${tokStr}${reset}`
      : `${colors.cyan}${icons.token}${colors.muted}Tok ${reset}${colors.text}${tokStr}${reset}`;
    const tokCompact = `${colors.cyan}${icons.token}${reset}${colors.text}${tokStr}${reset}`;

    dynamicSegments.push({
      id: 'tokens',
      group: 'usage',
      text: tokStandard,
      variants: [
        { text: tokStandard, tier: 'standard', penalty: 0 },
        { text: tokMid, tier: 'compact', penalty: 1.5 },
        { text: tokCompact, tier: 'minimal', penalty: 2.5 },
      ],
    });
  }

  if (showSpeed) {
    const speed = telemetry?.speed ?? null;
    const speedVal = formatSpeedValue(speed);
    if (speedVal) {
      const speedColor = speed >= 80 ? colors.green : speed >= 30 ? colors.yellow : colors.red;
      const spdWordIcon = hasWordIcon(icons.speed);
      const spdStandard = spdWordIcon
        ? `${speedColor}${icons.speed}${bold}${speedVal}${reset} ${colors.muted}tok/s${reset}`
        : `${speedColor}${icons.speed}${colors.muted}Speed ${reset}${speedColor}${bold}${speedVal}${reset} ${colors.muted}tok/s${reset}`;
      const spdCompact = `${speedColor}${icons.speed}${bold}${speedVal}${reset} ${colors.muted}tok/s${reset}`;
      dynamicSegments.push({
        id: 'speed',
        group: 'perf',
        text: spdStandard,
        variants: [
          { text: spdStandard, tier: 'standard', penalty: 0 },
          { text: spdCompact, tier: 'compact', penalty: 2 },
        ],
      });
    }
  }

  if (showTtft) {
    const ttftMs = telemetry?.ttftMs ?? null;
    const ttftStr = formatTtft(ttftMs);
    if (ttftStr) {
      const ttftColor = ttftMs < 3000 ? colors.green : ttftMs <= 8000 ? colors.yellow : colors.red;
      const ttftStandard = `${ttftColor}${icons.ttft}${colors.muted}TTFT ${reset}${ttftColor}${bold}${ttftStr}${reset}`;
      const ttftCompact = icons.ttft
        ? `${ttftColor}${icons.ttft}${bold}${ttftStr}${reset}`
        : ttftStandard;
      dynamicSegments.push({
        id: 'ttft',
        group: 'perf',
        text: ttftStandard,
        variants: [
          { text: ttftStandard, tier: 'standard', penalty: 0 },
          { text: ttftCompact, tier: 'compact', penalty: 2 },
        ],
      });
    }
  }

  if (showSubagents) {
    const subagents = Array.isArray(safeAgyData.subagents) ? safeAgyData.subagents : [];
    const runningCount = subagents.filter((s) => s && s.status === 'running').length;
    if (runningCount > 0) {
      dynamicSegments.push({
        id: 'subagents',
        group: 'perf',
        movable: true,
        text: `${colors.magenta}${icons.model}${bold}${runningCount}${reset} ${colors.muted}sub${reset}`,
      });
    }
  }

  if (showCost) {
    const rawCost = firstFiniteNumber(
      safeAgyData.cost?.total_usd,
      safeAgyData.cost?.total_cost_usd,
      safeAgyData.total_usd,
    );
    if (rawCost !== undefined && rawCost >= 0) {
      dynamicSegments.push({
        id: 'cost',
        group: 'meta',
        movable: true,
        text: `${colors.muted}${formatUsd(rawCost)}${reset}`,
      });
    }
  }

  // --- Band 1b: Slow-changing quotas (joins Row 1 when wide, stacks cleanly below when narrow) ---
  const slowSegments = [];

  if (showQuota && Array.isArray(quota?.items) && quota.items.length > 0) {
    for (const item of quota.items) {
      if (!item || typeof item.remainingFraction !== 'number' || !Number.isFinite(item.remainingFraction)) {
        continue;
      }
      const pct = formatQuotaPercent(item.remainingFraction);
      const isCrit = item.disabled === true || pct <= critRemainingPct;
      const isWarn = !isCrit && pct <= warnRemainingPct;
      const pctColor = isCrit ? colors.red : isWarn ? colors.yellow : colors.green;
      const statusDot = isCrit ? glyphs.dotEmpty : isWarn ? glyphs.dotHalf : glyphs.dotFull;
      const label = sanitizeTerminalText(item.label || item.id || 'Quota', 30);
      const shortLabel = label.replace(/\s+5h$/i, '');
      const bar = showProgressBars ? ` ${createSlimBar(pct, pctColor, 4)}` : '';

      let secsLeft = null;
      if (typeof item.resetInSeconds === 'number' && Number.isFinite(item.resetInSeconds)) {
        secsLeft = Math.max(0, Math.round(item.resetInSeconds));
      } else if (item.resetTime) {
        const ts = typeof item.resetTime === 'number'
          ? item.resetTime
          : new Date(item.resetTime).getTime();
        if (Number.isFinite(ts)) {
          secsLeft = Math.max(0, Math.round((ts - now) / 1000));
        }
      }
      const timeStr = secsLeft !== null && secsLeft > 0
        ? ` ${colors.muted}${formatDuration(secsLeft)}${reset}`
        : '';

      const quotaStandard = `${pctColor}${statusDot}${reset} ${colors.subtext}${label}${reset}${bar} ${pctColor}${bold}${pct}%${reset}${timeStr}`;
      const quotaCompact = `${pctColor}${statusDot}${reset} ${colors.subtext}${shortLabel}${reset}${bar} ${pctColor}${bold}${pct}%${reset}${timeStr}`;
      slowSegments.push({
        id: `quota:${item.id || label}`,
        group: 'quota',
        text: quotaStandard,
        variants: shortLabel !== label
          ? [
            { text: quotaStandard, tier: 'standard', penalty: 0 },
            { text: quotaCompact, tier: 'compact', penalty: 2 },
          ]
          : [{ text: quotaStandard, tier: 'standard', penalty: 0 }],
      });
    }
  }

  // Image quota rate-limit exhaustion warning from transcript
  const imageExhausted = transcript?.imageExhausted;
  if (imageExhausted?.resetTime) {
    const resetMs = typeof imageExhausted.resetTime === 'number'
      ? imageExhausted.resetTime
      : new Date(imageExhausted.resetTime).getTime();
    if (Number.isFinite(resetMs)) {
      const secsLeft = Math.max(0, Math.round((resetMs - now) / 1000));
      if (secsLeft > 0) {
        const pad = (n) => String(n).padStart(2, '0');
        const h = Math.floor(secsLeft / 3600);
        const m = Math.floor((secsLeft % 3600) / 60);
        const warnIcon = theme.unicode ? '⚠️ ' : '[!] ';
        slowSegments.push({
          group: 'quota',
          text: `${colors.red}${warnIcon}Image Quota Exhausted (${pad(h)}h${pad(m)}m)${reset}`,
        });
      }
    }
  }

  // --- Layout ---
  const terminalWidth = autoWrap ? resolveTerminalWidth(safeAgyData) : null;
  const maxWidth = terminalWidth !== null ? Math.max(1, terminalWidth - wrapMargin) : null;

  let lines;
  if (singleLine) {
    const allSegments = [...staticSegments, ...dynamicSegments, ...slowSegments];
    if (maxWidth !== null) {
      lines = layoutSegments(allSegments, divider, maxWidth, { justify });
    } else {
      const combined = allSegments.map((s) => s.text).join(divider);
      lines = combined ? [combined] : [];
    }
  } else {
    const laidOut = layoutDualEdge({
      staticItems: staticSegments,
      slowItems: slowSegments,
      dynamicItems: dynamicSegments,
      sep: divider,
      maxWidth,
      justify,
    });
    lines = laidOut.lines;
  }

  return lines.join('\n');
}
