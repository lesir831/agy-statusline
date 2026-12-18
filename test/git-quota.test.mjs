import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getGitInfo } from '../src/git.js';
import { resolveQuota } from '../src/quota.js';
import { DEFAULT_CONFIG, deepMerge, loadConfig } from '../src/config.js';

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

describe('getGitInfo', () => {
  let rootTmp;

  before(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-git-'));
  });

  after(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  it('returns null branch and gitDiff for /tmp and non-git directories', () => {
    const nonGitDir = path.join(rootTmp, 'plain-dir');
    fs.mkdirSync(nonGitDir, { recursive: true });

    const infoTmp = getGitInfo('/tmp');
    assert.equal(infoTmp.branch, null);
    assert.equal(infoTmp.gitDiff, null);
    assert.equal(infoTmp.gitCwd, '/tmp');

    const infoSub = getGitInfo(nonGitDir);
    assert.equal(infoSub.branch, null);
    assert.equal(infoSub.gitDiff, null);
    assert.equal(infoSub.gitCwd, nonGitDir);

    const missing = path.join(rootTmp, 'does-not-exist');
    const infoMissing = getGitInfo(missing);
    assert.equal(infoMissing.branch, null);
    assert.equal(infoMissing.gitDiff, null);
    assert.equal(infoMissing.gitCwd, missing);
  });

  it('handles fresh git init empty repo with zero commits without error', () => {
    const repo = path.join(rootTmp, 'empty-repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');

    const info = getGitInfo(repo);
    assert.equal(info.branch, 'main');
    assert.deepEqual(info.gitDiff, { added: 0, deleted: 0 });
    assert.equal(info.gitCwd, repo);

    // Staged file before initial commit falls back to --cached + unstaged numstat
    fs.writeFileSync(path.join(repo, 'hello.txt'), 'line1\nline2\nline3\n', 'utf8');
    git(repo, 'add', 'hello.txt');
    const stagedInfo = getGitInfo(repo);
    assert.equal(stagedInfo.branch, 'main');
    assert.deepEqual(stagedInfo.gitDiff, { added: 3, deleted: 0 });
  });

  it('reports added and deleted lines for dirty git repos (ignoring binary files)', () => {
    const repo = path.join(rootTmp, 'dirty-repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');

    const filePath = path.join(repo, 'app.js');
    fs.writeFileSync(filePath, 'a\nb\nc\nd\n', 'utf8');
    git(repo, 'add', 'app.js');
    git(repo, 'commit', '-m', 'init');

    // Delete 2 lines ('b', 'c'), add 3 lines ('x', 'y', 'z')
    fs.writeFileSync(filePath, 'a\nx\ny\nz\nd\n', 'utf8');
    // Also add a binary file staged to confirm '-' numstat entries don't yield NaN
    fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 0, 255, 128]));
    git(repo, 'add', 'blob.bin');

    const info = getGitInfo(repo);
    assert.equal(info.branch, 'main');
    assert.deepEqual(info.gitDiff, { added: 3, deleted: 2 });
  });

  it('handles detached HEAD by returning short commit SHA', () => {
    const repo = path.join(rootTmp, 'detached-repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'README.md'), 'one\ntwo\n', 'utf8');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-m', 'init');

    const shortSha = git(repo, 'rev-parse', '--short', 'HEAD');
    git(repo, 'checkout', '--detach', 'HEAD');

    const info = getGitInfo(repo);
    assert.equal(info.branch, shortSha);
    assert.deepEqual(info.gitDiff, { added: 0, deleted: 0 });
  });

  it('computes clean feature branch diff against main (and master fallback)', () => {
    const repo = path.join(rootTmp, 'feature-repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'index.js'), 'line1\nline2\nline3\n', 'utf8');
    git(repo, 'add', 'index.js');
    git(repo, 'commit', '-m', 'base');

    git(repo, 'checkout', '-b', 'feat/awesome');
    fs.writeFileSync(path.join(repo, 'index.js'), 'line1\nchanged\nline3\nextra1\nextra2\n', 'utf8');
    git(repo, 'add', 'index.js');
    git(repo, 'commit', '-m', 'feature work');

    // Working tree is completely clean -> should fall back to main...HEAD (+3, -1)
    const info = getGitInfo(repo);
    assert.equal(info.branch, 'feat/awesome');
    assert.deepEqual(info.gitDiff, { added: 3, deleted: 1 });

    // Also verify master fallback when main does not exist
    const masterRepo = path.join(rootTmp, 'master-repo');
    fs.mkdirSync(masterRepo, { recursive: true });
    git(masterRepo, 'init', '-b', 'master');
    fs.writeFileSync(path.join(masterRepo, 'f.txt'), 'a\nb\n', 'utf8');
    git(masterRepo, 'add', 'f.txt');
    git(masterRepo, 'commit', '-m', 'base');
    git(masterRepo, 'checkout', '-b', 'topic/fix');
    fs.writeFileSync(path.join(masterRepo, 'f.txt'), 'a\nb\nc\nd\n', 'utf8');
    git(masterRepo, 'add', 'f.txt');
    git(masterRepo, 'commit', '-m', 'topic');

    const masterInfo = getGitInfo(masterRepo);
    assert.equal(masterInfo.branch, 'topic/fix');
    assert.deepEqual(masterInfo.gitDiff, { added: 2, deleted: 0 });
  });

  it('tracks active worktree based on transcriptContent path references', () => {
    const mainRepo = path.join(rootTmp, 'wt-main');
    const wtDir = path.join(rootTmp, 'wt-side');
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, 'init', '-b', 'main');
    fs.writeFileSync(path.join(mainRepo, 'code.js'), 'const x = 1;\n', 'utf8');
    git(mainRepo, 'add', 'code.js');
    git(mainRepo, 'commit', '-m', 'init');

    git(mainRepo, 'worktree', 'add', '-b', 'wt/experiment', wtDir);
    fs.writeFileSync(path.join(wtDir, 'code.js'), 'const x = 1;\nconst y = 2;\nconst z = 3;\n', 'utf8');

    // Without transcript references, stays on mainRepo
    const baseInfo = getGitInfo(mainRepo, '');
    assert.equal(baseInfo.branch, 'main');
    assert.deepEqual(baseInfo.gitDiff, { added: 0, deleted: 0 });

    // With transcript referencing wtDir more often, follows wtDir
    const transcript = [
      `{"path":"${mainRepo}/code.js"}`,
      `{"path":"${wtDir}/code.js"}`,
      `{"path":"${wtDir}/other.js"}`,
      `{"text":"edited ${wtDir}/code.js successfully"}`,
    ].join('\n');

    const wtInfo = getGitInfo(mainRepo, transcript);
    assert.equal(wtInfo.branch, 'wt/experiment');
    assert.deepEqual(wtInfo.gitDiff, { added: 2, deleted: 0 });
    assert.equal(fs.realpathSync(wtInfo.gitCwd), fs.realpathSync(wtDir));

    // Clean up worktree before directory teardown
    git(mainRepo, 'worktree', 'remove', '--force', wtDir);
  });

  it('counts untracked new text files in real time while ignoring binary and gitignored files', () => {
    const repo = path.join(rootTmp, 'untracked-repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\nignored-dir/\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'base.js'), 'line1\nline2\n', 'utf8');
    git(repo, 'add', '.gitignore', 'base.js');
    git(repo, 'commit', '-m', 'init');

    // Modify tracked file (+2 -1) AND create untracked text file (+4), untracked binary, and ignored log
    fs.writeFileSync(path.join(repo, 'base.js'), 'line1\nchanged1\nchanged2\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'brand-new.js'), 'a\nb\nc\nd', 'utf8'); // 4 lines without trailing newline
    fs.writeFileSync(path.join(repo, 'raw.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(path.join(repo, 'debug.log'), 'ignored\n'.repeat(50), 'utf8');

    const info = getGitInfo(repo);
    assert.equal(info.branch, 'main');
    assert.deepEqual(info.gitDiff, { added: 6, deleted: 1 });

    // Deleting the untracked file reflects immediately on the next call
    fs.unlinkSync(path.join(repo, 'brand-new.js'));
    const afterDelete = getGitInfo(repo);
    assert.deepEqual(afterDelete.gitDiff, { added: 2, deleted: 1 });
  });
});

describe('resolveQuota', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-quota-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses native 3p-5h and gemini-5h buckets with reset_in_seconds and reset_time', () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const agyData = {
      quota: {
        '3p-5h': {
          remaining_fraction: 0.82,
          reset_in_seconds: 9420,
          reset_time: '2026-12-11T14:37:00Z',
        },
        'gemini-5h': {
          remaining_fraction: 0.45,
          reset_time: '2026-12-11T16:15:00Z',
        },
      },
    };

    const res = resolveQuota(agyData, { cachePath: null, now });
    assert.equal(res.items.length, 2);

    assert.deepEqual(res.items[0], {
      id: '3p-5h',
      label: 'Opus 5h',
      remainingFraction: 0.82,
      resetTime: '2026-12-11T14:37:00Z',
      resetInSeconds: 9420,
      disabled: false,
    });
    assert.deepEqual(res.items[1], {
      id: 'gemini-5h',
      label: 'Gemini 5h',
      remainingFraction: 0.45,
      resetTime: '2026-12-11T16:15:00Z',
      resetInSeconds: null,
      disabled: false,
    });
  });

  it('falls back to 3p-weekly and gemini-weekly when 5h buckets are absent', () => {
    const agyData = {
      quota: {
        '3p-weekly': { remaining_fraction: 0.61, reset_in_seconds: 86400 * 3 },
        'gemini-weekly': { remaining_fraction: 0.95, reset_time: '2026-12-18T00:00:00Z' },
      },
    };

    const res = resolveQuota(agyData, { cachePath: null });
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0].id, '3p-weekly');
    assert.equal(res.items[0].label, 'Opus wk');
    assert.equal(res.items[0].remainingFraction, 0.61);

    assert.equal(res.items[1].id, 'gemini-weekly');
    assert.equal(res.items[1].label, 'Gemini wk');
    assert.equal(res.items[1].remainingFraction, 0.95);
  });

  it('surfaces exhausted weekly bucket when 5h is disabled or preferExhaustedWeekly is true', () => {
    const baseData = {
      quota: {
        '3p-5h': { remaining_fraction: 0.5, reset_in_seconds: 3600 },
        '3p-weekly': { reset_in_seconds: 172800 }, // proto3 omitted 0
      },
    };

    // Default keeps 3p-5h when active
    const defaultRes = resolveQuota(baseData, { cachePath: null });
    assert.equal(defaultRes.items.length, 1);
    assert.equal(defaultRes.items[0].id, '3p-5h');

    // preferExhaustedWeekly surfaces exhausted 3p-weekly
    const prefRes = resolveQuota(baseData, { cachePath: null, preferExhaustedWeekly: true });
    assert.equal(prefRes.items[0].id, '3p-weekly');
    assert.equal(prefRes.items[0].remainingFraction, 0);

    // disabled 5h bucket also surfaces exhausted weekly
    const disabledData = {
      quota: {
        '3p-5h': { remaining_fraction: 0.5, disabled: true },
        '3p-weekly': { remaining_fraction: 0, reset_in_seconds: 100000 },
      },
    };
    const disabledRes = resolveQuota(disabledData, { cachePath: null });
    assert.equal(disabledRes.items[0].id, '3p-weekly');
    assert.equal(disabledRes.items[0].label, 'Opus wk');
  });

  it('handles proto3 omitted zero remaining_fraction, clamping, and alias keys', () => {
    const agyData = {
      quota: {
        'claude-5h': { reset_time: '2026-12-11T18:00:00Z' }, // omitted fraction -> 0
        'google_5h': { remaining_fraction: 1.5, reset_in_seconds: 1800 }, // clamped to 1
        'empty-bucket': {}, // ignored
      },
    };

    const res = resolveQuota(agyData, { cachePath: null });
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0].id, '3p-5h');
    assert.equal(res.items[0].remainingFraction, 0);
    assert.equal(res.items[1].id, 'gemini-5h');
    assert.equal(res.items[1].remainingFraction, 1);
    assert.equal(res.buckets['empty-bucket'], undefined);
  });

  it('persists and falls back to last-seen local cache when quota is omitted, honoring TTL and resetTime', () => {
    const cachePath = path.join(tmpDir, 'quota-last.json');
    const t0 = Date.UTC(2026, 11, 11, 10, 0, 0);

    // Seed cache
    const seeded = resolveQuota({
      quota: {
        '3p-5h': {
          remaining_fraction: 0.77,
          reset_in_seconds: 600, // resets at t0 + 10m
          reset_time: new Date(t0 + 600_000).toISOString(),
        },
        'gemini-5h': {
          remaining_fraction: 0.91,
          reset_in_seconds: 3600, // resets at t0 + 60m
          reset_time: new Date(t0 + 3_600_000).toISOString(),
        },
      },
    }, { cachePath, now: t0 });
    assert.equal(seeded.items.length, 2);
    assert.ok(fs.existsSync(cachePath));

    // 2 minutes later, quota omitted -> cache fallback with adjusted countdown
    const t1 = t0 + 120_000;
    const cached = resolveQuota({}, { cachePath, now: t1 });
    assert.equal(cached.items.length, 2);
    assert.equal(cached.items[0].id, '3p-5h');
    assert.equal(cached.items[0].remainingFraction, 0.77);
    assert.equal(cached.items[0].resetInSeconds, 480);
    assert.equal(cached.items[1].id, 'gemini-5h');
    assert.equal(cached.items[1].resetInSeconds, 3480);

    // 11 minutes later -> 3p-5h reset has passed (pruned), gemini-5h still valid (< 15m TTL)
    const t2 = t0 + 11 * 60_000;
    const partial = resolveQuota({ quota: {} }, { cachePath, now: t2 });
    assert.equal(partial.items.length, 1);
    assert.equal(partial.items[0].id, 'gemini-5h');

    // 16 minutes later -> cache older than 15m TTL -> empty
    const t3 = t0 + 16 * 60_000;
    const expired = resolveQuota({}, { cachePath, now: t3 });
    assert.equal(expired.items.length, 0);
  });
});

describe('config layering and deepMerge', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-cfg-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('merges defaults <- user <- project <- overrides without mutating inputs or allowing prototype pollution', () => {
    const userPath = path.join(tmpDir, 'user.json');
    const projPath = path.join(tmpDir, 'project.json');

    fs.writeFileSync(userPath, JSON.stringify({
      display: { separator: 'dot', showCost: true },
    }));
    fs.writeFileSync(projPath, JSON.stringify({
      display: { separator: 'space', wrapMargin: 4 },
    }));

    const cfg = loadConfig(tmpDir, {
      userConfigPath: userPath,
      projectConfigPath: projPath,
      overrides: { display: { colorDepth: 16 } },
    });

    assert.equal(cfg.display.separator, 'space');
    assert.equal(cfg.display.showCost, true);
    assert.equal(cfg.display.wrapMargin, 4);
    assert.equal(cfg.display.colorDepth, 16);
    assert.equal(DEFAULT_CONFIG.display.wrapMargin, 2);

    const poisoned = deepMerge({}, JSON.parse('{"__proto__":{"polluted":true},"a":1}'));
    assert.equal(poisoned.a, 1);
    assert.equal(({}).polluted, undefined);
  });

  it('fails open on malformed JSON config files', () => {
    const badPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badPath, '{ not valid json');
    const cfg = loadConfig(tmpDir, { userConfigPath: badPath, projectConfigPath: null });
    assert.equal(cfg.display.singleLine, false);
    assert.equal(cfg.display.justify, true);
  });
});
