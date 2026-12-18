import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getDisplayWidth, stripAnsi } from '../src/width.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'agy-statusline.js');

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

function formatGlogLine(date) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad6 = (n) => String(n).padStart(6, '0');
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mi = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  const us = pad6(date.getMilliseconds() * 1000);
  return `I${mm}${dd} ${hh}:${mi}:${ss}.${us}   99999 http_helpers.go:824] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse\n`;
}

function runCli({ args = [], input = undefined, env = {}, cwd = REPO_ROOT } = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      ...env,
    },
  });
}

describe('CLI end-to-end (bin/agy-statusline.js)', () => {
  let rootTmp;
  let agyHome;
  let asciiRepo;
  let cjkRepo;
  let transcriptPath;

  before(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-e2e-'));
    agyHome = path.join(rootTmp, 'agy-home');
    fs.mkdirSync(agyHome, { recursive: true });

    // Create real ASCII git repo with dirty diff (+3, -1)
    asciiRepo = path.join(rootTmp, 'demo-app');
    fs.mkdirSync(asciiRepo, { recursive: true });
    git(asciiRepo, 'init', '-b', 'feat/native-cli');
    fs.writeFileSync(path.join(asciiRepo, 'main.js'), 'line1\nline2\nline3\n', 'utf8');
    git(asciiRepo, 'add', 'main.js');
    git(asciiRepo, 'commit', '-m', 'init');
    fs.writeFileSync(path.join(asciiRepo, 'main.js'), 'line1\nchanged\nadded1\nadded2\nline3\n', 'utf8');

    // Create real CJK dir & CJK branch git repo with dirty diff (+2, -1)
    cjkRepo = path.join(rootTmp, '项目演示');
    fs.mkdirSync(cjkRepo, { recursive: true });
    git(cjkRepo, 'init', '-b', 'feat/中文状态栏');
    fs.writeFileSync(path.join(cjkRepo, 'readme.txt'), '一\n二\n', 'utf8');
    git(cjkRepo, 'add', 'readme.txt');
    git(cjkRepo, 'commit', '-m', 'init cjk');
    fs.writeFileSync(path.join(cjkRepo, 'readme.txt'), '一\n改\n增\n', 'utf8');

    // Create real transcript.jsonl + cli.log for deterministic cold-start TTFT (1.4s) & speed (95.0 tok/s)
    const nowMs = Date.now();
    const stepStart = new Date(nowMs - 10_000);
    const sseTime = new Date(nowMs - 8_600); // TTFT = 1400ms -> 1.4s
    const stepEnd = new Date(nowMs - 4_600); // decode = 4000ms, 380 tokens -> 95.0 tok/s

    const convDir = path.join(agyHome, 'brain', 'e2e-conv-1', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    transcriptPath = path.join(convDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: new Date(stepStart.getTime() - 1000).toISOString(),
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: stepStart.toISOString(),
        output_tokens: 380,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'TOOL_CALL',
        created_at: stepEnd.toISOString(),
      }),
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(path.join(agyHome, 'cli.log'), formatGlogLine(sseTime), 'utf8');
  });

  after(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  function makePayload(overrides = {}) {
    return {
      conversation_id: 'e2e-conv-1',
      transcript_path: transcriptPath,
      cwd: asciiRepo,
      workspace: { current_dir: asciiRepo },
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      cycle_mode: 'yolo',
      agent_state: 'idle',
      subagents: [
        { id: 's1', status: 'running' },
        { id: 's2', status: 'running' },
        { id: 's3', status: 'completed' },
      ],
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
      terminal_width: 120,
      ...overrides,
    };
  }

  it('renders cleanly across widths 165, 120, 90, 62, 48, 36 with zero pipes, exact justification, and real tok/s & TTFT', () => {
    const widths = [165, 120, 90, 62, 48, 36];

    for (const tw of widths) {
      const payload = makePayload({
        conversation_id: `e2e-w-${tw}`,
        terminal_width: tw,
      });
      const res = runCli({
        input: JSON.stringify(payload),
        env: { AGY_HOME: agyHome },
      });

      assert.equal(res.status, 0, `Exit code for width=${tw} should be 0`);
      assert.equal(res.stderr, '', `stderr for width=${tw} should be empty`);
      assert.ok(res.stdout.length > 0, `stdout for width=${tw} should be non-empty`);

      const plain = stripAnsi(res.stdout);
      assert.equal(plain.includes('│'), false, `width=${tw} must contain zero │ pipes`);
      assert.match(plain, /demo-app/);
      assert.match(plain, /feat\/native-cli/);
      assert.match(plain, /\+3 -1/);
      assert.match(plain, /Gemini 4 Neon\(XH\)/);
      assert.match(plain, /YOLO/);
      assert.equal(plain.includes('AUTO'), false);
      assert.match(plain, /2 sub/);
      assert.match(plain, /95\.0 tok\/s/);
      assert.match(plain, /1\.4s/);
      assert.match(plain, /Opus (?:5h )?76% 3h25m/);
      assert.match(plain, /Gemini (?:5h )?94% 4h5m/);

      const maxWidth = tw - 2; // default wrapMargin = 2
      const lines = res.stdout.split('\n');
      assert.ok(lines.length >= 2, `width=${tw} should separate stable top and dynamic bottom into >=2 rows`);

      // Row 1 must stay static/low-churn (no real-time tok/s or Ctx leaking onto Row 1)
      const row1Plain = stripAnsi(lines[0]);
      assert.match(row1Plain, /demo-app/);
      assert.equal(row1Plain.includes('tok/s'), false);
      assert.equal(row1Plain.includes('92.4k/200k'), false);

      const lineWidths = lines.map((l) => getDisplayWidth(l));
      for (let i = 0; i < lines.length; i++) {
        assert.ok(lineWidths[i] > 0);
        if (tw >= 48) {
          assert.ok(
            lineWidths[i] <= maxWidth,
            `width=${tw} row ${i} should not exceed ${maxWidth}, got ${lineWidths[i]}: ${JSON.stringify(stripAnsi(lines[i]))}`,
          );
        }
      }
      if (tw >= 90) {
        for (let i = 0; i < lines.length; i++) {
          assert.equal(
            lineWidths[i],
            maxWidth,
            `width=${tw} row ${i} must anchor flush to ${maxWidth}, got ${lineWidths[i]}`,
          );
        }
      } else if (tw >= 62) {
        assert.equal(
          Math.max(...lineWidths),
          maxWidth,
          `width=${tw} multi-item rows must anchor cleanly to ${maxWidth}`,
        );
      }
    }

    assert.equal(
      fs.existsSync(path.join(agyHome, 'agy-statusline-error.log')),
      false,
      'No error log should be created',
    );
  });

  it('handles CJK directory and branch names with exact column alignment across widths', () => {
    for (const tw of [165, 120, 90, 62, 48, 36]) {
      const payload = makePayload({
        conversation_id: `e2e-cjk-${tw}`,
        cwd: cjkRepo,
        workspace: { current_dir: cjkRepo },
        terminal_width: tw,
      });
      const res = runCli({
        input: JSON.stringify(payload),
        env: { AGY_HOME: agyHome },
      });

      assert.equal(res.status, 0);
      assert.equal(res.stderr, '');

      const plain = stripAnsi(res.stdout);
      assert.equal(plain.includes('│'), false);
      assert.match(plain, /项目演示/);
      assert.match(plain, /feat\/中文状态栏/);
      assert.match(plain, /\+2 -1/);

      const maxWidth = tw - 2;
      const lines = res.stdout.split('\n');
      const widthsOut = lines.map((l) => getDisplayWidth(l));
      for (const w of widthsOut) {
        assert.ok(w > 0);
        if (tw >= 48) {
          assert.ok(w <= maxWidth, `CJK width=${tw} row exceeded ${maxWidth}: got ${w}`);
        }
      }
      if (tw >= 90) {
        for (let i = 0; i < widthsOut.length; i++) {
          assert.equal(
            widthsOut[i],
            maxWidth,
            `CJK width=${tw} row ${i} must anchor flush to ${maxWidth}, got ${widthsOut[i]}`,
          );
        }
      } else if (tw >= 62) {
        assert.equal(Math.max(...widthsOut), maxWidth, `CJK width=${tw} multi-item row must anchor to ${maxWidth}`);
      }
    }
  });

  it('omits AUTO/default badge while rendering plan, yolo, and accept-edits badges', () => {
    const cases = [
      ['auto', null],
      ['default', null],
      ['plan', ' PLAN '],
      ['yolo', ' YOLO '],
      ['accept-edits', ' EDITS '],
    ];

    for (const [mode, expectedBadge] of cases) {
      const payload = makePayload({
        conversation_id: `e2e-mode-${mode}`,
        cycle_mode: mode,
        terminal_width: 120,
      });
      const res = runCli({
        input: JSON.stringify(payload),
        env: { AGY_HOME: agyHome },
      });

      assert.equal(res.status, 0);
      assert.equal(res.stderr, '');
      const plain = stripAnsi(res.stdout);
      if (expectedBadge === null) {
        assert.equal(plain.includes('AUTO'), false, `Mode=${mode} must not render AUTO badge`);
        assert.equal(plain.includes('DEFAULT'), false, `Mode=${mode} must not render DEFAULT badge`);
      } else {
        assert.ok(plain.includes(expectedBadge), `Expected badge ${JSON.stringify(expectedBadge)} for mode=${mode}`);
      }
    }
  });

  it('is resilient to empty stdin and invalid JSON stdin without writing errors or bogus telemetry cache', () => {
    const emptyHome = path.join(rootTmp, 'empty-stdin-home');
    fs.mkdirSync(emptyHome, { recursive: true });

    for (const input of ['', '   ', '{invalid-json']) {
      const res = runCli({
        input,
        env: { AGY_HOME: emptyHome },
        cwd: asciiRepo,
      });
      assert.equal(res.status, 0);
      assert.equal(res.stderr, '');
      assert.ok(res.stdout.length > 0);
      assert.equal(stripAnsi(res.stdout).includes('│'), false);
    }

    assert.equal(fs.existsSync(path.join(emptyHome, 'agy-statusline-error.log')), false);
    const teleCacheDir = path.join(emptyHome, 'statusline-cache', 'telemetry');
    const cacheFiles = fs.existsSync(teleCacheDir) ? fs.readdirSync(teleCacheDir) : [];
    assert.deepEqual(cacheFiles, [], 'Empty/invalid stdin without session key must not write bogus telemetry cache');
  });

  it('supports --config-path and --preview 62 cleanly with exit 0', () => {
    const cfgRes = runCli({
      args: ['--config-path'],
      env: { AGY_HOME: agyHome },
    });
    assert.equal(cfgRes.status, 0);
    assert.equal(cfgRes.stderr, '');
    assert.equal(cfgRes.stdout.trim(), path.join(agyHome, 'agy-statusline.json'));

    const previewRes = runCli({
      args: ['--preview', '62'],
      env: { AGY_HOME: agyHome },
      cwd: asciiRepo,
    });
    assert.equal(previewRes.status, 0);
    assert.equal(previewRes.stderr, '');
    const previewPlain = stripAnsi(previewRes.stdout);
    assert.match(previewPlain, /width=62/);
    assert.match(previewPlain, /max=60/);
    assert.equal(previewPlain.includes('│'), false);
  });

  it('supports isolated zero-config --install, --init-config, ./run launcher, and --uninstall', () => {
    const isoHome = path.join(rootTmp, 'iso-install-home');
    fs.mkdirSync(isoHome, { recursive: true });
    const settingsPath = path.join(isoHome, 'settings.json');
    const userCfgPath = path.join(isoHome, 'agy-statusline.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', keepMe: true }, null, 2));

    const installRes = runCli({
      args: ['--install'],
      env: { AGY_HOME: isoHome },
    });
    assert.equal(installRes.status, 0);
    assert.equal(installRes.stderr, '');
    assert.match(installRes.stdout, /\/statusline /);

    const installedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(installedSettings.keepMe, true);
    assert.equal(installedSettings.statusLine?.type, 'command');
    assert.equal(installedSettings.statusLine?.command.includes('\n'), false);
    assert.ok(
      installedSettings.statusLine?.command.endsWith('/run') ||
        installedSettings.statusLine?.command.includes('agy-statusline.js'),
    );
    // True zero-config: --install must NOT force-create a redundant user config file
    assert.equal(fs.existsSync(userCfgPath), false);

    // Optional --init-config creates user override file on demand
    const initRes = runCli({
      args: ['--init-config'],
      env: { AGY_HOME: isoHome },
    });
    assert.equal(initRes.status, 0);
    assert.ok(fs.existsSync(userCfgPath));

    // Customize user config and re-install -> must preserve customization
    fs.writeFileSync(userCfgPath, JSON.stringify({ display: { showCost: true } }));
    const reinstallRes = runCli({
      args: ['--install', '--init-config'],
      env: { AGY_HOME: isoHome },
    });
    assert.equal(reinstallRes.status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(userCfgPath, 'utf8')), { display: { showCost: true } });

    // Verify ./run launcher works even under stripped POSIX sh PATH
    const launcherPath = path.join(REPO_ROOT, 'run');
    const runRes = spawnSync('/bin/sh', ['-c', `"${launcherPath}" --preview 62`], {
      encoding: 'utf8',
      env: { HOME: process.env.HOME || os.homedir(), PATH: '/usr/bin:/bin', AGY_HOME: isoHome },
      timeout: 5000,
    });
    assert.equal(runRes.status, 0);
    assert.equal(runRes.stderr, '');
    assert.match(stripAnsi(runRes.stdout), /width=62/);

    const uninstallRes = runCli({
      args: ['--uninstall'],
      env: { AGY_HOME: isoHome },
    });
    assert.equal(uninstallRes.status, 0);
    assert.equal(uninstallRes.stderr, '');
    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterUninstall.keepMe, true);
    assert.equal(Object.hasOwn(afterUninstall, 'statusLine'), false);
  });

  it('install.sh and uninstall.sh pass POSIX sh syntax check and work end-to-end in isolation', () => {
    const installSh = path.join(REPO_ROOT, 'install.sh');
    const uninstallSh = path.join(REPO_ROOT, 'uninstall.sh');
    const launcherSh = path.join(REPO_ROOT, 'run');

    for (const script of [installSh, uninstallSh, launcherSh]) {
      const check = spawnSync('/bin/sh', ['-n', script], { encoding: 'utf8' });
      assert.equal(check.status, 0, `POSIX syntax check failed for ${script}: ${check.stderr}`);
    }

    const helpRes = spawnSync('/bin/sh', [installSh, '--help'], { encoding: 'utf8' });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--dir/);

    const isoHome = path.join(rootTmp, 'iso-sh-home');
    fs.mkdirSync(isoHome, { recursive: true });
    const settingsPath = path.join(isoHome, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ preserved: 42 }, null, 2));

    const env = {
      HOME: process.env.HOME || os.homedir(),
      PATH: '/usr/bin:/bin',
      AGY_HOME: isoHome,
    };

    const instRes = spawnSync('/bin/sh', [installSh], { encoding: 'utf8', env, timeout: 5000 });
    assert.equal(instRes.status, 0, `install.sh failed: ${instRes.stderr}`);
    assert.match(instRes.stdout, /\/statusline /);

    const afterInst = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterInst.preserved, 42);
    assert.equal(afterInst.statusLine?.type, 'command');
    assert.equal(afterInst.statusLine?.command.includes('\n'), false);
    assert.equal(fs.existsSync(path.join(isoHome, 'agy-statusline.json')), false);

    const uninstRes = spawnSync('/bin/sh', [uninstallSh], { encoding: 'utf8', env, timeout: 5000 });
    assert.equal(uninstRes.status, 0, `uninstall.sh failed: ${uninstRes.stderr}`);

    const afterUninst = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterUninst.preserved, 42);
    assert.equal(Object.hasOwn(afterUninst, 'statusLine'), false);
  });

  it('install.sh updates shallow --depth 1 clones across new commits, switches --ref tags, and preserves dirty worktrees', () => {
    const installSh = path.join(REPO_ROOT, 'install.sh');
    const workRoot = path.join(rootTmp, 'shallow-update');
    const bareDir = path.join(workRoot, 'remote.git');
    const seedDir = path.join(workRoot, 'seed');
    const targetDir = path.join(workRoot, 'installed');
    const isoHome = path.join(workRoot, 'agy-home');
    fs.mkdirSync(workRoot, { recursive: true });
    fs.mkdirSync(isoHome, { recursive: true });
    fs.writeFileSync(path.join(isoHome, 'settings.json'), JSON.stringify({ keep: true }, null, 2));

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const git = (cwd, args) => {
      const r = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout.trim();
    };

    // Prepare local bare remote and seed repo containing minimal runnable statusline tree
    git(workRoot, ['init', '--bare', '--initial-branch=main', bareDir]);
    fs.mkdirSync(path.join(seedDir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(seedDir, 'scripts'), { recursive: true });
    git(seedDir, ['init', '--initial-branch=main']);
    git(seedDir, ['remote', 'add', 'origin', bareDir]);

    fs.writeFileSync(path.join(seedDir, 'run'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(seedDir, 'bin', 'agy-statusline.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(seedDir, 'scripts', 'install.mjs'),
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst home = process.env.AGY_HOME;\nconst p = path.join(home, 'settings.json');\nconst s = JSON.parse(fs.readFileSync(p, 'utf8'));\ns.statusLine = { type: 'command', command: path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'run') };\nfs.writeFileSync(p, JSON.stringify(s, null, 2));\n`,
    );

    // Commit A on main
    fs.writeFileSync(path.join(seedDir, 'VERSION.txt'), 'commit-A\n');
    git(seedDir, ['add', '.']);
    git(seedDir, ['commit', '-m', 'commit A']);
    const revA = git(seedDir, ['rev-parse', 'HEAD']);
    git(seedDir, ['push', '-u', 'origin', 'main']);

    const remoteUrl = `file://${bareDir}`;
    const shEnv = {
      HOME: process.env.HOME || os.homedir(),
      PATH: process.env.PATH || '/usr/bin:/bin',
      AGY_HOME: isoHome,
    };
    const runInstall = (extraArgs = []) =>
      spawnSync('/bin/sh', [installSh, '--repo', remoteUrl, '--dir', targetDir, ...extraArgs], {
        encoding: 'utf8',
        env: shEnv,
        timeout: 15000,
      });

    // 1. Fresh install performs a genuine --depth 1 shallow clone of commit A
    const first = runInstall();
    assert.equal(first.status, 0, `initial install failed: ${first.stderr}`);
    assert.equal(git(targetDir, ['rev-parse', '--is-shallow-repository']), 'true');
    assert.equal(git(targetDir, ['rev-parse', 'HEAD']), revA);
    assert.equal(fs.readFileSync(path.join(targetDir, 'VERSION.txt'), 'utf8'), 'commit-A\n');

    // 2. Remote advances to commit B (tagged v1.0.0) and commit C (no shared ancestor for depth-1 fetch)
    fs.writeFileSync(path.join(seedDir, 'VERSION.txt'), 'commit-B\n');
    git(seedDir, ['commit', '-am', 'commit B']);
    const revB = git(seedDir, ['rev-parse', 'HEAD']);
    git(seedDir, ['tag', 'v1.0.0']);

    fs.writeFileSync(path.join(seedDir, 'VERSION.txt'), 'commit-C\n');
    git(seedDir, ['commit', '-am', 'commit C']);
    const revC = git(seedDir, ['rev-parse', 'HEAD']);
    git(seedDir, ['push', 'origin', 'main', '--tags']);

    // 3. Re-running install.sh updates shallow checkout from A -> C and prints old -> new short hash
    const updated = runInstall();
    assert.equal(updated.status, 0, `update install failed: ${updated.stderr}`);
    assert.equal(git(targetDir, ['rev-parse', 'HEAD']), revC);
    assert.equal(fs.readFileSync(path.join(targetDir, 'VERSION.txt'), 'utf8'), 'commit-C\n');
    assert.match(updated.stdout, new RegExp(`Updated .*\\(${revA.slice(0, 7)} -> ${revC.slice(0, 7)}\\)`));

    // Re-running again when already current reports Already up to date
    const noop = runInstall();
    assert.equal(noop.status, 0, `noop install failed: ${noop.stderr}`);
    assert.match(noop.stdout, new RegExp(`Already up to date \\(${revC.slice(0, 7)}\\)`));

    // 4. --ref v1.0.0 switches cleanly to tag (commit B) and back to --ref main (commit C)
    const toTag = runInstall(['--ref', 'v1.0.0']);
    assert.equal(toTag.status, 0, `tag switch failed: ${toTag.stderr}`);
    assert.equal(git(targetDir, ['rev-parse', 'HEAD']), revB);
    assert.equal(fs.readFileSync(path.join(targetDir, 'VERSION.txt'), 'utf8'), 'commit-B\n');
    assert.match(toTag.stdout, /Updated .* to ref 'v1\.0\.0'/);

    const backMain = runInstall(['--ref', 'main']);
    assert.equal(backMain.status, 0, `branch switch back failed: ${backMain.stderr}`);
    assert.equal(git(targetDir, ['rev-parse', 'HEAD']), revC);
    assert.equal(git(targetDir, ['symbolic-ref', '--short', 'HEAD']), 'main');

    // 5. Dirty working tree skips update and preserves local uncommitted edits
    fs.writeFileSync(path.join(targetDir, 'VERSION.txt'), 'local-dirty-edit\n');
    fs.writeFileSync(path.join(seedDir, 'VERSION.txt'), 'commit-D\n');
    git(seedDir, ['commit', '-am', 'commit D']);
    git(seedDir, ['push', 'origin', 'main']);

    const dirtyRes = runInstall();
    assert.equal(dirtyRes.status, 0, `dirty install failed: ${dirtyRes.stderr}`);
    assert.match(dirtyRes.stderr, /Local modifications detected/);
    assert.equal(git(targetDir, ['rev-parse', 'HEAD']), revC);
    assert.equal(fs.readFileSync(path.join(targetDir, 'VERSION.txt'), 'utf8'), 'local-dirty-edit\n');
  });
});
