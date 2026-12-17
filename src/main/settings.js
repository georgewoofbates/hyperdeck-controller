'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_PORT } = require('./hyperdeck/protocol');

const SETTINGS_VERSION = 1;

/** Colours the renderer knows how to draw. Keeps arbitrary CSS out of settings. */
const CATEGORY_COLORS = Object.freeze(['blue', 'amber', 'red', 'green', 'purple', 'teal', 'pink', 'grey']);

const FRAME_RATES = Object.freeze([23.976, 24, 25, 29.97, 30, 50, 59.94, 60]);

const DEFAULT_CATEGORIES = Object.freeze([
  { name: 'Colour', keywords: ['COLOUR'], color: 'blue' },
  { name: 'TVC', keywords: ['TVC'], color: 'amber' },
  { name: 'Interviews', keywords: ['IV'], color: 'red' },
]);

function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    host: '',
    port: DEFAULT_PORT,
    frameRate: 'auto',
    warnSeconds: 10,
    categories: DEFAULT_CATEGORIES.map((c) => ({ ...c, keywords: [...c.keywords] })),
    otherCategoryColor: 'green',
    window: { bounds: null, maximized: false, alwaysOnTop: false },
  };
}

class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'SettingsError';
    this.field = field;
  }
}

// Hostnames, IPv4 and IPv6 addresses.
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*\.?$/;
const IPV6_RE = /^[0-9A-Fa-f:.]+(%[\w.-]+)?$/;

function validateHost(host) {
  if (typeof host !== 'string') return '';
  let h = host.trim();
  // be forgiving about pasted URLs / ports: "http://10.0.0.5:9993/" -> "10.0.0.5"
  h = h.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
  if (/^\[.*\]/.test(h)) h = h.replace(/^\[(.*)\].*$/, '$1');
  else if (/^[^:]+:\d+$/.test(h)) h = h.replace(/:\d+$/, '');
  if (h === '') return '';
  if (h.length > 253) throw new SettingsError('host', 'The HyperDeck address is too long.');
  if (HOST_RE.test(h) || (h.includes(':') && IPV6_RE.test(h))) return h;
  throw new SettingsError('host', `"${host}" is not a valid IP address or hostname.`);
}

function normaliseCategories(input) {
  if (!Array.isArray(input)) return defaultSettings().categories;
  const out = [];
  for (const raw of input.slice(0, 20)) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name ?? '').trim().slice(0, 40);
    let keywords = raw.keywords;
    if (typeof keywords === 'string') keywords = keywords.split(',');
    if (!Array.isArray(keywords)) keywords = [];
    keywords = [...new Set(keywords.map((k) => String(k).trim().toUpperCase()).filter(Boolean))].slice(0, 20);
    if (!name && keywords.length === 0) continue; // blank row
    if (!name) throw new SettingsError('categories', 'Every category needs a name.');
    if (keywords.length === 0) {
      throw new SettingsError('categories', `Category "${name}" needs at least one keyword to match clip names.`);
    }
    const color = CATEGORY_COLORS.includes(raw.color) ? raw.color : CATEGORY_COLORS[out.length % CATEGORY_COLORS.length];
    out.push({ name, keywords, color });
  }
  return out;
}

function normaliseBounds(b) {
  if (!b || typeof b !== 'object') return null;
  const nums = ['x', 'y', 'width', 'height'].map((k) => Number(b[k]));
  if (!nums.every(Number.isFinite)) return null;
  const [x, y, width, height] = nums.map(Math.round);
  if (width < 200 || height < 200) return null;
  return { x, y, width, height };
}

/**
 * Validate and fill in defaults. Throws SettingsError for values the user
 * typed that cannot be accepted; silently repairs anything else.
 *
 * @param {any} input
 * @returns {ReturnType<typeof defaultSettings>}
 */
function normaliseSettings(input) {
  const d = defaultSettings();
  const s = input && typeof input === 'object' ? input : {};

  const port = s.port === undefined || s.port === '' ? d.port : Number(s.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SettingsError('port', 'Port must be a whole number between 1 and 65535.');
  }

  let frameRate = s.frameRate ?? d.frameRate;
  if (frameRate !== 'auto') {
    frameRate = Number(frameRate);
    if (!FRAME_RATES.includes(frameRate)) {
      throw new SettingsError('frameRate', 'Choose a frame rate from the list.');
    }
  }

  const warnSeconds = s.warnSeconds === undefined || s.warnSeconds === '' ? d.warnSeconds : Number(s.warnSeconds);
  if (!Number.isFinite(warnSeconds) || warnSeconds < 0 || warnSeconds > 3600) {
    throw new SettingsError('warnSeconds', 'Warning time must be between 0 and 3600 seconds.');
  }

  const win = s.window && typeof s.window === 'object' ? s.window : {};

  return {
    version: SETTINGS_VERSION,
    host: validateHost(s.host ?? d.host),
    port,
    frameRate,
    warnSeconds: Math.round(warnSeconds),
    categories: s.categories === undefined ? d.categories : normaliseCategories(s.categories),
    otherCategoryColor: CATEGORY_COLORS.includes(s.otherCategoryColor) ? s.otherCategoryColor : d.otherCategoryColor,
    window: {
      bounds: normaliseBounds(win.bounds),
      maximized: Boolean(win.maximized),
      alwaysOnTop: Boolean(win.alwaysOnTop),
    },
  };
}

/** Lenient version used when reading from disk: never throws. */
function repairSettings(input) {
  try {
    return normaliseSettings(input);
  } catch {
    const s = { ...(input && typeof input === 'object' ? input : {}) };
    const d = defaultSettings();
    for (const key of ['host', 'port', 'frameRate', 'warnSeconds', 'categories']) {
      try {
        normaliseSettings({ ...d, [key]: s[key] });
      } catch {
        s[key] = d[key];
      }
    }
    return normaliseSettings(s);
  }
}

/**
 * Persists settings as JSON in the app's user-data folder.
 * Writes are atomic (temp file + rename) so a crash or power cut mid-save
 * cannot leave a half-written file.
 */
class SettingsStore {
  /**
   * @param {string} filePath
   * @param {{ log?: (level:string, msg:string)=>void }} [opts]
   */
  constructor(filePath, opts = {}) {
    this.filePath = filePath;
    this._log = opts.log || (() => {});
    this._settings = defaultSettings();
    this._saveTimer = null;
  }

  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this._log('warn', `Could not read settings: ${err.message}`);
      this._settings = defaultSettings();
      return this.get();
    }
    try {
      this._settings = repairSettings(JSON.parse(raw));
    } catch (err) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      this._log('error', `Settings file was unreadable (${err.message}); keeping a copy at ${backup} and using defaults`);
      try {
        fs.renameSync(this.filePath, backup);
      } catch {
        /* ignore */
      }
      this._settings = defaultSettings();
    }
    return this.get();
  }

  get() {
    return structuredClone(this._settings);
  }

  /**
   * Merge, validate and save. Throws SettingsError on invalid input.
   * @param {object} partial
   */
  update(partial) {
    const next = normaliseSettings({ ...this._settings, ...partial });
    this._settings = next;
    this.save();
    return this.get();
  }

  /** Like update() but coalesces frequent writes (e.g. window moves). */
  updateLater(partial, delay = 500) {
    this._settings = normaliseSettings({ ...this._settings, ...partial });
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.save(), delay);
  }

  save() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    const tmp = `${this.filePath}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(this._settings, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      this._log('error', `Could not save settings: ${err.message}`);
    }
  }

  /** Flush any pending delayed save. */
  flush() {
    if (this._saveTimer) this.save();
  }
}

module.exports = {
  SettingsStore,
  SettingsError,
  normaliseSettings,
  repairSettings,
  defaultSettings,
  validateHost,
  CATEGORY_COLORS,
  FRAME_RATES,
};
