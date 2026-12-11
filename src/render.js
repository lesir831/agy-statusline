import path from 'node:path';
import { DEFAULT_WRAP_MARGIN, resolveTerminalWidth } from './width.js';
import { layoutSegments } from './layout.js';
import { resolveTheme } from './theme.js';
import {
  simplifyModelName,
  formatTokens,
  formatDuration,
  formatSpeedValue,
  formatTtft,
  formatQuotaPercent,
  formatUsd,
  sanitizeTerminalText,
} from './format.js';

const DEFAULT_WARN_THRESHOLD = 0.7;
const DEFAULT_CRIT_THRESHOLD = 0.9;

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
  config = {},
  now = Date.now(),
} = {}) {
  const safeAgyData = agyData && typeof agyData === 'object' ? agyData : {};
  const safeConfig = config && typeof config === 'object' ? config : {};
  const display = safeConfig.display || {};
  const thresholds = safeConfig.thresholds || {};

  const singleLine = display.singleLine !== false;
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
    if (rawMode === 'yolo' || rawMode === 'bypass' || rawMode === 'dangerously-skip-permissions') {
      return use256 ? `${colors.pillYolo} YOLO ${reset}` : `${colors.red}${bold}[YOLO]${reset}`;
    }
    if (rawMode === 'auto') {
      return use256 ? `${colors.pillAuto} AUTO ${reset}` : `${colors.yellow}${bold}[AUTO]${reset}`;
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

  // --- Identity row: workspace + model ---
  const identitySegments = [];

  if (showUsername) {
    const rawUser = display.username || safeAgyData.username || process.env.USER || process.env.USERNAME || '';
    const username = sanitizeTerminalText(rawUser, 80);
    if (username) {
      identitySegments.push({
        group: 'workspace',
        text: `${colors.cyan}${username}${reset}`,
      });
    }
  }

  if (showCurrentDir) {
    const dirName = sanitizeTerminalText(resolveDirName(gitInfo, safeAgyData), 80);
    if (dirName) {
      identitySegments.push({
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
      identitySegments.push({
        group: 'workspace',
        text: `${colors.magenta}${icons.branch}${branchName}${reset}${diffSuffix}`,
      });
    }
  }

  const rawModelName = safeAgyData.model?.display_name || safeAgyData.model?.id || 'Unknown Model';
  if (showModel) {
    const modelName = sanitizeTerminalText(simplifyModelName(rawModelName), 80);
    if (modelName) {
      identitySegments.push({
        group: 'model',
        text: `${colors.green}${glyphs.spark} ${bold}${modelName}${reset}`,
      });
    }
  }

  if (showMode) {
    const rawMode = String(safeAgyData.cycle_mode || safeAgyData.mode || '').trim().toLowerCase();
    if (rawMode) {
      identitySegments.push({
        group: 'model',
        text: formatModeBadge(rawMode),
      });
    }
  }

  if (showSubagents) {
    const subagents = Array.isArray(safeAgyData.subagents) ? safeAgyData.subagents : [];
    const runningCount = subagents.filter((s) => s && s.status === 'running').length;
    if (runningCount > 0) {
      identitySegments.push({
        group: 'model',
        text: `${colors.magenta}${icons.model}${bold}${runningCount}${reset} ${colors.muted}sub${reset}`,
      });
    }
  }

  if (showPlan) {
    const plan = sanitizeTerminalText(safeAgyData.plan_tier || safeAgyData.plan || 'Free', 80);
    if (plan) {
      identitySegments.push({
        group: 'model',
        text: `${colors.magenta}${plan}${reset}`,
      });
    }
  }

  // --- Metrics row: usage + perf + quota + meta ---
  const metricsSegments = [];

  const usage = safeAgyData.context_window || {};
  const agyCurrentUsage = usage.current_usage || {};
  const transcriptUsage = transcript?.usage || {};
  const transcriptCurrentUsage = transcriptUsage.current_usage || {};

  const totalInput = firstFiniteNumber(usage.total_input_tokens, transcriptUsage.total_input_tokens) ?? 0;
  const totalOutput = firstFiniteNumber(usage.total_output_tokens, transcriptUsage.total_output_tokens) ?? 0;
  const ctxSize = firstFiniteNumber(usage.context_window_size, transcriptUsage.context_window_size) ?? 0;
  const ctxPercent = firstFiniteNumber(usage.used_percentage, transcriptUsage.used_percentage)
    ?? (ctxSize > 0 ? (totalInput / ctxSize) * 100 : 0);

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

    const tokenTotal = displayIn + totalOutput + displayCache;
    metricsSegments.push({
      group: 'usage',
      text: `${colors.cyan}${icons.token}${reset}${colors.text}${formatTokens(tokenTotal)}${reset}`,
    });
  }

  if (showContext) {
    const ctxStatusColor = ctxPercent > critUsagePct
      ? colors.red
      : ctxPercent > warnUsagePct
        ? colors.yellow
        : colors.cyan;
    const ctxPctStr = `${Math.round(ctxPercent)}%`;
    const ctxCountStr = `${colors.cyan}${icons.ctx}${colors.text}${formatTokens(totalInput)}${colors.muted}/${formatTokens(ctxSize)}${reset}`;
    const ctxText = showProgressBars
      ? `${ctxCountStr} ${createSlimBar(ctxPercent, ctxStatusColor, 5)} ${ctxStatusColor}${bold}${ctxPctStr}${reset}`
      : `${ctxCountStr} ${ctxStatusColor}${bold}${ctxPctStr}${reset}`;
    metricsSegments.push({
      group: 'usage',
      text: ctxText,
    });
  }

  if (showSpeed) {
    const speed = telemetry?.speed ?? null;
    const speedVal = formatSpeedValue(speed);
    if (speedVal) {
      const speedColor = speed >= 80 ? colors.green : speed >= 30 ? colors.yellow : colors.red;
      metricsSegments.push({
        group: 'perf',
        text: `${speedColor}${icons.speed}${bold}${speedVal}${reset} ${colors.muted}tok/s${reset}`,
      });
    }
  }

  if (showTtft) {
    const ttftMs = telemetry?.ttftMs ?? null;
    const ttftStr = formatTtft(ttftMs);
    if (ttftStr) {
      const ttftColor = ttftMs < 3000 ? colors.green : ttftMs <= 8000 ? colors.yellow : colors.red;
      metricsSegments.push({
        group: 'perf',
        text: `${ttftColor}${icons.ttft}${colors.muted}TTFT ${reset}${ttftColor}${bold}${ttftStr}${reset}`,
      });
    }
  }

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

      metricsSegments.push({
        group: 'quota',
        text: `${pctColor}${statusDot}${reset} ${colors.subtext}${label}${reset}${bar} ${pctColor}${bold}${pct}%${reset}${timeStr}`,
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
        metricsSegments.push({
          group: 'quota',
          text: `${colors.red}${warnIcon}Image Quota Exhausted (${pad(h)}h${pad(m)}m)${reset}`,
        });
      }
    }
  }

  if (showCost) {
    const rawCost = firstFiniteNumber(
      safeAgyData.cost?.total_usd,
      safeAgyData.cost?.total_cost_usd,
      safeAgyData.total_usd,
    );
    if (rawCost !== undefined && rawCost >= 0) {
      metricsSegments.push({
        group: 'meta',
        text: `${colors.muted}${formatUsd(rawCost)}${reset}`,
      });
    }
  }

  // --- Layout ---
  const terminalWidth = autoWrap ? resolveTerminalWidth(safeAgyData) : null;
  const maxWidth = terminalWidth !== null ? Math.max(1, terminalWidth - wrapMargin) : null;

  let lines;
  if (maxWidth !== null) {
    if (singleLine) {
      const allSegments = [...identitySegments, ...metricsSegments];
      lines = layoutSegments(allSegments, divider, maxWidth, { justify });
    } else {
      lines = [
        ...layoutSegments(identitySegments, divider, maxWidth, { justify }),
        ...layoutSegments(metricsSegments, divider, maxWidth, { justify }),
      ];
    }
  } else if (singleLine) {
    const combined = [...identitySegments, ...metricsSegments].map((s) => s.text).join(divider);
    lines = combined ? [combined] : [];
  } else {
    const line1 = identitySegments.map((s) => s.text).join(divider);
    const line2 = metricsSegments.map((s) => s.text).join(divider);
    lines = [line1, line2].filter(Boolean);
  }

  return lines.join('\n');
}
