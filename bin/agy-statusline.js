#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { getAntigravityDir, getUserConfigPath, loadConfig } from '../src/config.js';
import { getGitInfo } from '../src/git.js';
import { parseTranscript } from '../src/transcript.js';
import { readConversationUsage } from '../src/gen-metadata.js';
import { getPerformanceMetrics } from '../src/telemetry.js';
import { resolveQuota } from '../src/quota.js';
import { renderStatusline } from '../src/render.js';
import { DEFAULT_WRAP_MARGIN, getDisplayWidth } from '../src/width.js';

const STDIN_TIMEOUT_MS = 1500;
const DEFAULT_PREVIEW_WIDTHS = [165, 120, 90, 62, 48];

function logErrorSafe(err) {
  try {
    const agyDir = getAntigravityDir();
    fs.mkdirSync(agyDir, { recursive: true });
    const errorLogPath = path.join(agyDir, 'agy-statusline-error.log');
    const entry = `[${new Date().toISOString()}] ${err?.stack || String(err)}\n`;
    fs.writeFileSync(errorLogPath, entry, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(errorLogPath, 0o600);
  } catch {
    // Never propagate logging errors to AGY TUI
  }
}

function parseStdinJson(raw) {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readStdinWithTimeout(timeoutMs = STDIN_TIMEOUT_MS) {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }

  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      try {
        process.stdin.pause();
      } catch {}
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => finish();
    const onError = () => finish();

    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}

function resolveTranscriptPath(agyData) {
  const explicit = typeof agyData?.transcript_path === 'string' && agyData.transcript_path.trim()
    ? agyData.transcript_path.trim()
    : null;

  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }

  const convId = typeof agyData?.conversation_id === 'string'
    ? agyData.conversation_id.trim()
    : '';
  if (!convId) {
    return explicit;
  }

  const fallback = path.join(
    getAntigravityDir(),
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );

  if (fs.existsSync(fallback) || !explicit) {
    return fallback;
  }
  return explicit;
}

function buildRuler(maxWidth) {
  if (maxWidth <= 0) return '';
  let out = '';
  for (let col = 1; col <= maxWidth; col++) {
    if (col % 10 === 0) {
      out += String(Math.floor(col / 10) % 10);
    } else if (col % 5 === 0) {
      out += '·';
    } else {
      out += '─';
    }
  }
  return out;
}

function parsePreviewWidths(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--preview') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        const parsed = Number.parseInt(next, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          return [parsed];
        }
      }
      return DEFAULT_PREVIEW_WIDTHS;
    }
    if (arg.startsWith('--preview=')) {
      const parsed = Number.parseInt(arg.slice('--preview='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return [parsed];
      }
      return DEFAULT_PREVIEW_WIDTHS;
    }
  }
  return DEFAULT_PREVIEW_WIDTHS;
}

function runPreview(argv) {
  const widths = parsePreviewWidths(argv);
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const liveGit = getGitInfo(cwd);
  const hasRealGit = Boolean(liveGit.branch);

  const gitInfo = hasRealGit
    ? {
      branch: liveGit.branch,
      gitDiff:
        (liveGit.gitDiff?.added || 0) > 0 || (liveGit.gitDiff?.deleted || 0) > 0
          ? liveGit.gitDiff
          : { added: 42, deleted: 7 },
      gitCwd: liveGit.gitCwd,
    }
    : {
      branch: 'main',
      gitDiff: { added: 42, deleted: 7 },
      gitCwd: '/workspace/agy-statusline',
    };

  const now = Date.now();
  const baseAgyData = {
    cwd: gitInfo.gitCwd,
    workspace: { current_dir: gitInfo.gitCwd },
    model: { display_name: 'Gemini 4 Neon (XHigh)' },
    cycle_mode: 'yolo',
    subagents: [{ status: 'running' }],
    context_window: {
      total_input_tokens: 92_400,
      total_output_tokens: 18_600,
      context_window_size: 200_000,
      used_percentage: 46.2,
      current_usage: {
        input_tokens: 92_400,
        output_tokens: 18_600,
        cache_read_input_tokens: 68_000,
        cache_creation_input_tokens: 4_200,
      },
    },
    quota: {
      '3p-5h': { remaining_fraction: 0.76, reset_in_seconds: 3 * 3600 + 25 * 60 },
      'gemini-5h': { remaining_fraction: 0.94, reset_in_seconds: 4 * 3600 + 5 * 60 },
    },
    cost: { total_usd: 0.48 },
  };

  const telemetry = { speed: 112.4, ttftMs: 1420 };
  const quota = resolveQuota(baseAgyData, {
    quotaWindows: config.display?.quotaWindows,
    cachePath: null,
    now,
  });

  const wrapMargin =
    typeof config.display?.wrapMargin === 'number' &&
    Number.isFinite(config.display.wrapMargin) &&
    config.display.wrapMargin >= 0
      ? Math.floor(config.display.wrapMargin)
      : DEFAULT_WRAP_MARGIN;

  const dim = '\x1b[38;5;242m';
  const accent = '\x1b[38;5;75m';
  const reset = '\x1b[0m';

  const blocks = widths.map((tw) => {
    const maxW = Math.max(1, tw - wrapMargin);
    const rendered = renderStatusline({
      agyData: { ...baseAgyData, terminal_width: tw },
      gitInfo,
      transcript: null,
      telemetry,
      quota,
      config,
      now,
    });
    const lines = rendered ? rendered.split('\n') : [];
    const widthsSummary = lines.map((l) => getDisplayWidth(l)).join(', ');
    const header = `${accent}width=${tw}${reset} ${dim}(max=${maxW}, rows=${lines.length}, cols=[${widthsSummary}])${reset}`;
    const ruler = `${dim}${buildRuler(maxW)}${reset}`;
    return [header, ruler, ...lines, ruler].join('\n');
  });

  process.stdout.write(`${blocks.join('\n\n')}\n`);
}

function printHelp() {
  const help = [
    'agy-statusline — Pure-native statusline for Antigravity CLI (agy)',
    '',
    'Usage:',
    '  agy-statusline                   Read AGY JSON payload from stdin and render statusline',
    '  agy-statusline --preview [width] Render visual previews (default: 165, 120, 90, 62, 48)',
    '  agy-statusline --config-path     Print the optional user override config path',
    '  agy-statusline --init-config     Create optional user override config from defaults',
    '  agy-statusline --install         Configure Antigravity CLI settings.json (zero-config)',
    '  agy-statusline --uninstall       Remove statusLine from Antigravity CLI settings.json',
    '  agy-statusline --help            Show this help message',
  ].join('\n');
  process.stdout.write(`${help}\n`);
}

async function runDefault() {
  try {
    const rawInput = await readStdinWithTimeout(STDIN_TIMEOUT_MS);
    const agyData = parseStdinJson(rawInput);

    const cwd = agyData?.workspace?.current_dir || agyData?.cwd || process.cwd();
    const transcriptPath = resolveTranscriptPath(agyData);

    const config = loadConfig(cwd);
    const transcript = parseTranscript(transcriptPath);
    const gitInfo = getGitInfo(cwd, transcript.rawContent);
    const liveUsage = readConversationUsage(agyData, { transcriptPath }) || transcript.liveUsage || null;
    const telemetry = getPerformanceMetrics(agyData, transcript, { transcriptPath });
    const quota = resolveQuota(agyData, {
      quotaWindows: config.display?.quotaWindows,
    });

    const output = renderStatusline({
      agyData,
      gitInfo,
      transcript,
      telemetry,
      quota,
      liveUsage,
      config,
    });

    process.stdout.write(output);
  } catch (err) {
    logErrorSafe(err);
  }
  process.exit(0);
}

async function main() {
  const argv = process.argv.slice(2);

  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  if (argv.includes('--config-path')) {
    process.stdout.write(`${getUserConfigPath()}\n`);
    process.exit(0);
  }

  if (argv.includes('--install')) {
    try {
      const { install } = await import('../scripts/install.mjs');
      install({ initConfig: argv.includes('--init-config') });
      process.exit(0);
    } catch (err) {
      process.stderr.write(`Install failed: ${err.message}\n`);
      process.exit(1);
    }
  }

  if (argv.includes('--init-config')) {
    try {
      const { initUserConfig } = await import('../scripts/install.mjs');
      const { userConfigPath, created } = initUserConfig();
      process.stdout.write(
        `${userConfigPath} (${created ? 'created' : 'already exists'})\n`,
      );
      process.exit(0);
    } catch (err) {
      process.stderr.write(`Init config failed: ${err.message}\n`);
      process.exit(1);
    }
  }

  if (argv.includes('--uninstall')) {
    try {
      const { uninstall } = await import('../scripts/uninstall.mjs');
      uninstall();
      process.exit(0);
    } catch (err) {
      process.stderr.write(`Uninstall failed: ${err.message}\n`);
      process.exit(1);
    }
  }

  if (argv.some((arg) => arg === '--preview' || arg.startsWith('--preview='))) {
    try {
      runPreview(argv);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`Preview failed: ${err.message}\n`);
      process.exit(1);
    }
  }

  await runDefault();
}

main();
