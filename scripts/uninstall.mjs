import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAntigravityDir, getUserConfigPath } from '../src/config.js';

const __filename = fileURLToPath(import.meta.url);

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

export function uninstall(options = {}) {
  const agyDir = options.agyDir || getAntigravityDir();
  const settingsPath = options.settingsPath || path.join(agyDir, 'settings.json');
  const userConfigPath = options.userConfigPath || getUserConfigPath();
  const silent = Boolean(options.silent);

  if (!fs.existsSync(settingsPath)) {
    if (!silent) {
      console.log(`No settings.json found at ${settingsPath}; nothing to remove.`);
    }
    return { settingsPath, removed: false };
  }

  const raw = fs.readFileSync(settingsPath, 'utf8').trim();
  if (!raw) {
    if (!silent) {
      console.log(`${settingsPath} is empty; nothing to remove.`);
    }
    return { settingsPath, removed: false };
  }

  const settings = JSON.parse(raw);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(`Expected JSON object in ${settingsPath}`);
  }

  const hadStatusLine = Object.hasOwn(settings, 'statusLine');
  if (hadStatusLine) {
    delete settings.statusLine;
    atomicWriteFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 0o600);
  }

  if (!silent) {
    if (hadStatusLine) {
      console.log(`Removed statusLine from ${settingsPath}.`);
    } else {
      console.log(`statusLine was not configured in ${settingsPath}.`);
    }
    console.log(`User config preserved at ${userConfigPath} (remove manually if desired).`);
    console.log('In an active Antigravity CLI session, run `/statusline delete` to revert immediately.');
  }

  return { settingsPath, removed: hadStatusLine };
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
    uninstall();
  } catch (err) {
    console.error(`Failed to uninstall agy-statusline: ${err.message}`);
    process.exit(1);
  }
}
