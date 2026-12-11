import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAntigravityDir, getUserConfigPath } from '../src/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'agy-statusline.js');
const LAUNCHER_PATH = path.join(REPO_ROOT, 'run');
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'config.default.json');

function atomicWriteFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function readExistingSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) {
    return {};
  }
  const raw = fs.readFileSync(settingsPath, 'utf8').trim();
  if (!raw) {
    return {};
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${settingsPath}`);
  }
  return parsed;
}

function collapseHomePath(targetPath) {
  const home = os.homedir();
  const resolved = path.resolve(targetPath);
  if (home && resolved.startsWith(`${home}${path.sep}`)) {
    return `~/${resolved.slice(home.length + 1)}`;
  }
  return resolved;
}

function shellQuoteIfNeeded(str) {
  return /[\s"'\\$`!;&|<>()?*[\]#]/.test(str)
    ? `"${str.replace(/"/g, '\\"')}"`
    : str;
}

export function buildStatusLineCommand(nodePath = null, binPath = BIN_PATH, launcherPath = LAUNCHER_PATH) {
  if (
    process.platform !== 'win32' &&
    !nodePath &&
    launcherPath &&
    fs.existsSync(launcherPath)
  ) {
    const compact = collapseHomePath(launcherPath);
    return shellQuoteIfNeeded(compact);
  }
  const resolvedNode = nodePath || process.execPath;
  const safeNode = String(resolvedNode).replace(/"/g, '\\"');
  const safeBin = String(binPath).replace(/"/g, '\\"');
  return `"${safeNode}" "${safeBin}"`;
}

export function initUserConfig(options = {}) {
  const userConfigPath = options.userConfigPath || getUserConfigPath();
  if (fs.existsSync(userConfigPath)) {
    return { userConfigPath, created: false };
  }
  const defaultContent = fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8');
  const normalized = defaultContent.endsWith('\n') ? defaultContent : `${defaultContent}\n`;
  atomicWriteFile(userConfigPath, normalized, 0o600);
  return { userConfigPath, created: true };
}

export function install(options = {}) {
  const agyDir = options.agyDir || getAntigravityDir();
  const settingsPath = options.settingsPath || path.join(agyDir, 'settings.json');
  const userConfigPath = options.userConfigPath || getUserConfigPath();
  const binPath = options.binPath || BIN_PATH;
  const launcherPath = 'launcherPath' in options ? options.launcherPath : LAUNCHER_PATH;
  const nodePath = options.nodePath || null;
  const initConfig = Boolean(options.initConfig);
  const silent = Boolean(options.silent);

  if (!fs.existsSync(binPath)) {
    throw new Error(`Statusline entrypoint not found: ${binPath}`);
  }

  for (const execTarget of [binPath, launcherPath]) {
    if (execTarget && fs.existsSync(execTarget)) {
      try {
        fs.chmodSync(execTarget, 0o755);
      } catch {
        // Best-effort chmod
      }
    }
  }

  const command = buildStatusLineCommand(nodePath, binPath, launcherPath);
  const settings = readExistingSettings(settingsPath);
  settings.statusLine = {
    type: 'command',
    command,
  };

  atomicWriteFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 0o600);

  let configCreated = false;
  if (initConfig) {
    configCreated = initUserConfig({ userConfigPath }).created;
  }

  const slashCommand = `/statusline ${command}`;

  if (!silent) {
    console.log('agy-statusline installed successfully (zero-config defaults active).');
    console.log(`  settings.json : ${settingsPath}`);
    console.log(`  command       : ${command}`);
    if (configCreated) {
      console.log(`  config        : ${userConfigPath} (created from defaults)`);
    } else if (fs.existsSync(userConfigPath)) {
      console.log(`  config        : ${userConfigPath} (existing overrides preserved)`);
    } else {
      console.log(`  config        : built-in defaults (optional override: ${userConfigPath})`);
    }
    console.log('');
    console.log('To reload an active Antigravity CLI session immediately, run:');
    console.log(`  ${slashCommand}`);
  }

  return {
    settingsPath,
    userConfigPath,
    command,
    slashCommand,
    configCreated,
  };
}

function isDirectExecution(metaFilename) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(metaFilename);
  } catch {
    return path.resolve(process.argv[1]) === metaFilename;
  }
}

const isMain = isDirectExecution(__filename);
if (isMain) {
  try {
    const initConfig = process.argv.includes('--init-config');
    install({ initConfig });
  } catch (err) {
    console.error(`Failed to install agy-statusline: ${err.message}`);
    process.exit(1);
  }
}
