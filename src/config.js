import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (BLOCKED_KEYS.has(k)) continue;
      out[k] = cloneValue(v);
    }
    return out;
  }
  return value;
}

const DEFAULT_CONFIG_URL = new URL('../config.default.json', import.meta.url);

export const DEFAULT_CONFIG = Object.freeze(
  JSON.parse(fs.readFileSync(DEFAULT_CONFIG_URL, 'utf8'))
);

/**
 * Resolve the Antigravity CLI home directory.
 * Honors `AGY_HOME` when set, otherwise defaults to `~/.gemini/antigravity-cli`.
 *
 * @returns {string}
 */
export function getAntigravityDir() {
  const envHome = typeof process.env.AGY_HOME === 'string' ? process.env.AGY_HOME.trim() : '';
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

/**
 * Resolve the user-level statusline config path.
 *
 * @returns {string}
 */
export function getUserConfigPath() {
  return path.join(getAntigravityDir(), 'agy-statusline.json');
}

/**
 * Resolve the persistent cache directory for telemetry and quota snapshots.
 *
 * @returns {string}
 */
export function getCacheDir() {
  return path.join(getAntigravityDir(), 'statusline-cache');
}

/**
 * Recursively merge two plain objects without mutating inputs.
 * Arrays and primitive values in `override` replace those in `base`.
 *
 * @param {Record<string, unknown>} base
 * @param {Record<string, unknown>} override
 * @returns {Record<string, unknown>}
 */
export function deepMerge(base, override) {
  const result = isPlainObject(base) ? cloneValue(base) : {};
  if (!isPlainObject(override)) {
    return result;
  }

  for (const [key, value] of Object.entries(override)) {
    if (BLOCKED_KEYS.has(key) || value === undefined) {
      continue;
    }
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = cloneValue(value);
    }
  }

  return result;
}

function readJsonFileSafe(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Load layered configuration:
 *   DEFAULT_CONFIG <- userConfigPath <- projectConfigPath (cwd/agy-statusline.json) <- options.overrides
 * Fail-open on missing or invalid JSON files.
 *
 * @param {string} [cwd=process.cwd()]
 * @param {Object} [options={}]
 * @param {string|null} [options.userConfigPath]
 * @param {string|null} [options.projectConfigPath]
 * @param {Record<string, unknown>} [options.overrides]
 * @returns {Record<string, any>}
 */
export function loadConfig(cwd = process.cwd(), options = {}) {
  const userConfigPath = 'userConfigPath' in options
    ? options.userConfigPath
    : getUserConfigPath();

  const resolvedCwd = typeof cwd === 'string' && cwd.trim() ? cwd : null;
  const projectConfigPath = 'projectConfigPath' in options
    ? options.projectConfigPath
    : (resolvedCwd ? path.join(resolvedCwd, 'agy-statusline.json') : null);

  let config = deepMerge({}, DEFAULT_CONFIG);

  const userConfig = readJsonFileSafe(userConfigPath);
  if (userConfig) {
    config = deepMerge(config, userConfig);
  }

  if (projectConfigPath && (!userConfigPath || path.resolve(projectConfigPath) !== path.resolve(userConfigPath))) {
    const projectConfig = readJsonFileSafe(projectConfigPath);
    if (projectConfig) {
      config = deepMerge(config, projectConfig);
    }
  }

  if (isPlainObject(options.overrides)) {
    config = deepMerge(config, options.overrides);
  }

  return config;
}
