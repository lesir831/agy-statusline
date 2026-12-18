import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GIT_TIMEOUT_MS = 1500;
const FALLBACK_GIT_PATHS = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
const MAX_UNTRACKED_FILES = 200;
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8000;
const RECENT_TRANSCRIPT_TAIL_CHARS = 32_768;

let resolvedGitBin = 'git';

function execGit(args, cwd) {
  const opts = {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    cwd,
    timeout: GIT_TIMEOUT_MS,
  };

  try {
    return execFileSync(resolvedGitBin, args, opts);
  } catch (err) {
    if (err && err.code === 'ENOENT' && resolvedGitBin === 'git') {
      for (const candidate of FALLBACK_GIT_PATHS) {
        if (fs.existsSync(candidate)) {
          resolvedGitBin = candidate;
          return execFileSync(resolvedGitBin, args, opts);
        }
      }
    }
    throw err;
  }
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPathAliases(worktreePath, realWorktreePath, originalCwd, realOriginalCwd) {
  const aliases = new Set([worktreePath]);
  if (realWorktreePath) {
    aliases.add(realWorktreePath);
  }
  // Handle macOS /private/tmp <-> /tmp and /private/var <-> /var symlinks
  if (realWorktreePath.startsWith('/private/')) {
    const stripped = realWorktreePath.slice('/private'.length);
    if (stripped && safeRealpath(stripped) === realWorktreePath) {
      aliases.add(stripped);
    }
  }
  if (realWorktreePath === realOriginalCwd && originalCwd) {
    aliases.add(originalCwd);
  }
  return [...aliases].filter(Boolean).sort((a, b) => b.length - a.length);
}

function countTranscriptRefs(transcriptContent, aliases) {
  if (!transcriptContent || aliases.length === 0) return 0;
  const pattern = aliases.map(escapeRegExp).join('|');
  const re = new RegExp(`(?:${pattern})(?:[/\\\\"'\\s,:)\\]}]|$)`, 'g');
  const matches = transcriptContent.match(re);
  return matches ? matches.length : 0;
}

function sumNumstat(output) {
  let added = 0;
  let deleted = 0;
  for (const line of String(output || '').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const a = Number.parseInt(parts[0], 10);
    const d = Number.parseInt(parts[1], 10);
    if (Number.isFinite(a)) added += a;
    if (Number.isFinite(d)) deleted += d;
  }
  return { added, deleted };
}

function countLinesInTextBuffer(buf) {
  if (!buf || buf.length === 0) return 0;
  const sniffLen = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < sniffLen; i++) {
    if (buf[i] === 0) return 0; // Binary file -> ignore just like git diff --numstat
  }
  let lines = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines += 1;
  }
  if (buf[buf.length - 1] !== 0x0a) {
    lines += 1;
  }
  return lines;
}

function countUntrackedLines(repoRoot) {
  let rawList = '';
  try {
    rawList = execGit(['ls-files', '--others', '--exclude-standard', '-z'], repoRoot);
  } catch {
    return 0;
  }
  if (!rawList) return 0;

  let added = 0;
  let scanned = 0;
  for (const relPath of rawList.split('\0')) {
    if (!relPath) continue;
    if (scanned >= MAX_UNTRACKED_FILES) break;
    scanned += 1;
    const fullPath = path.join(repoRoot, relPath);
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_FILE_BYTES) continue;
      const buf = fs.readFileSync(fullPath);
      added += countLinesInTextBuffer(buf);
    } catch {
      // Ignore unreadable or transiently removed files
    }
  }
  return added;
}

function resolveActiveWorktree(cwd, transcriptContent) {
  if (!transcriptContent || typeof transcriptContent !== 'string') {
    return cwd;
  }
  try {
    const wtOut = execGit(['worktree', 'list', '--porcelain'], cwd);
    const wtPaths = [];
    for (const line of wtOut.split('\n')) {
      if (line.startsWith('worktree ')) {
        const wtPath = line.slice('worktree '.length).trim();
        if (wtPath && fs.existsSync(wtPath)) {
          wtPaths.push(wtPath);
        }
      }
    }
    if (wtPaths.length <= 1) {
      return cwd;
    }

    const realCwd = safeRealpath(cwd);
    const pickBest = (text) => {
      const cwdAliases = buildPathAliases(cwd, realCwd, cwd, realCwd);
      let bestPath = cwd;
      let bestCount = countTranscriptRefs(text, cwdAliases);

      for (const wtPath of wtPaths) {
        const realWt = safeRealpath(wtPath);
        if (realWt === realCwd) continue;
        const aliases = buildPathAliases(wtPath, realWt, cwd, realCwd);
        const count = countTranscriptRefs(text, aliases);
        if (count > bestCount) {
          bestCount = count;
          bestPath = wtPath;
        }
      }
      return { bestPath, bestCount };
    };

    // Prioritize recent transcript activity so switching worktrees mid-session updates immediately
    if (transcriptContent.length > RECENT_TRANSCRIPT_TAIL_CHARS) {
      const recent = pickBest(transcriptContent.slice(-RECENT_TRANSCRIPT_TAIL_CHARS));
      if (recent.bestCount > 0) {
        return recent.bestPath;
      }
    }

    const full = pickBest(transcriptContent);
    return full.bestCount > 0 ? full.bestPath : cwd;
  } catch {
    return cwd;
  }
}

/**
 * Inspect git branch, active worktree, and line diff statistics for `cwd`.
 * Strictly returns `{ branch: null, gitDiff: null, gitCwd: cwd }` outside git repositories.
 *
 * @param {string} cwd
 * @param {string} [transcriptContent='']
 * @returns {{ branch: string|null, gitDiff: { added: number, deleted: number }|null, gitCwd: string }}
 */
export function getGitInfo(cwd, transcriptContent = '') {
  const baseCwd = typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd();
  if (!fs.existsSync(baseCwd)) {
    return { branch: null, gitDiff: null, gitCwd: baseCwd };
  }

  const gitCwd = resolveActiveWorktree(baseCwd, transcriptContent);

  let branch = null;
  try {
    const sym = execGit(['symbolic-ref', '--short', 'HEAD'], gitCwd).trim();
    if (sym) branch = sym;
  } catch {
    try {
      const rev = execGit(['rev-parse', '--short', 'HEAD'], gitCwd).trim();
      if (rev) branch = rev;
    } catch {
      return { branch: null, gitDiff: null, gitCwd: baseCwd };
    }
  }

  if (!branch) {
    return { branch: null, gitDiff: null, gitCwd: baseCwd };
  }

  let numstat = '';
  try {
    numstat = execGit(['diff', '--numstat', 'HEAD'], gitCwd);
  } catch {
    let cached = '';
    let unstaged = '';
    try {
      cached = execGit(['diff', '--cached', '--numstat'], gitCwd);
    } catch {}
    try {
      unstaged = execGit(['diff', '--numstat'], gitCwd);
    } catch {}
    numstat = `${cached}\n${unstaged}`;
  }

  let gitDiff = sumNumstat(numstat);

  // Include newly created untracked (non-ignored) text files for real-time +added detection
  let repoRoot = gitCwd;
  try {
    const top = execGit(['rev-parse', '--show-toplevel'], gitCwd).trim();
    if (top) repoRoot = top;
  } catch {}
  gitDiff.added += countUntrackedLines(repoRoot);

  if (gitDiff.added === 0 && gitDiff.deleted === 0 && branch !== 'main' && branch !== 'master') {
    for (const base of ['main', 'master']) {
      try {
        const baseOut = execGit(['diff', '--numstat', `${base}...HEAD`], gitCwd);
        const baseDiff = sumNumstat(baseOut);
        if (baseDiff.added > 0 || baseDiff.deleted > 0) {
          gitDiff = baseDiff;
          break;
        }
      } catch {
        // Base ref does not exist or has no merge-base
      }
    }
  }

  return { branch, gitDiff, gitCwd };
}
