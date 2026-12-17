'use strict';

/**
 * Pure helpers for the Blackmagic HyperDeck Ethernet Protocol (TCP port 9993).
 *
 * The protocol is line based (CRLF). Every response starts with a header line
 * of the form `NNN text`. When the header ends with a colon, the response is
 * multi-line: `key: value` lines follow, terminated by a blank line.
 *
 *   1xx  error responses to a command
 *   2xx  success responses to a command
 *   5xx  asynchronous notifications (can arrive at any time)
 */

const DEFAULT_PORT = 9993;

const ResponseType = Object.freeze({
  ERROR: 'error',
  SUCCESS: 'success',
  ASYNC: 'async',
  UNKNOWN: 'unknown',
});

/** Well-known response codes used by the app. */
const Codes = Object.freeze({
  // errors
  SYNTAX_ERROR: 100,
  UNSUPPORTED_PARAMETER: 101,
  INVALID_VALUE: 102,
  UNSUPPORTED: 103,
  DISK_FULL: 104,
  NO_DISK: 105,
  DISK_ERROR: 106,
  TIMELINE_EMPTY: 107,
  INTERNAL_ERROR: 108,
  OUT_OF_RANGE: 109,
  NO_INPUT: 110,
  REMOTE_CONTROL_DISABLED: 111,
  CONNECTION_REJECTED: 120,
  INVALID_STATE: 150,
  // success
  OK: 200,
  SLOT_INFO: 202,
  DEVICE_INFO: 204,
  CLIPS_INFO: 205,
  TRANSPORT_INFO: 208,
  NOTIFY: 209,
  // async
  CONNECTION_INFO: 500,
  ASYNC_SLOT_INFO: 502,
  ASYNC_TRANSPORT_INFO: 508,
  ASYNC_REMOTE_INFO: 510,
  ASYNC_CONFIGURATION: 511,
  ASYNC_DISPLAY_TIMECODE: 513,
  ASYNC_TIMELINE_POSITION: 514,
});

/** Human-friendly explanations for error codes the operator may see. */
const ERROR_HINTS = Object.freeze({
  [Codes.TIMELINE_EMPTY]: 'The HyperDeck timeline is empty.',
  [Codes.NO_DISK]: 'No disk is mounted in the HyperDeck.',
  [Codes.DISK_ERROR]: 'The HyperDeck reported a disk error.',
  [Codes.OUT_OF_RANGE]: 'That clip or position does not exist on the HyperDeck.',
  [Codes.REMOTE_CONTROL_DISABLED]:
    'Remote control is disabled on the HyperDeck. Enable it in the deck’s settings (Setup → Remote).',
  [Codes.CONNECTION_REJECTED]:
    'The HyperDeck rejected the connection. Another controller may already be connected to it.',
  [Codes.INVALID_STATE]: 'The HyperDeck cannot do that in its current state.',
});

function responseType(code) {
  if (code >= 100 && code < 200) return ResponseType.ERROR;
  if (code >= 200 && code < 300) return ResponseType.SUCCESS;
  if (code >= 500 && code < 600) return ResponseType.ASYNC;
  return ResponseType.UNKNOWN;
}

function assertSafe(value, what) {
  if (/[\r\n]/.test(value)) {
    throw new TypeError(`${what} must not contain line breaks`);
  }
}

/**
 * Serialise a command. Parameters are sent using the multi-line form, which
 * every protocol version accepts:
 *
 *   goto:\r\n
 *   clip id: 3\r\n
 *   \r\n
 *
 * @param {string} name e.g. `play`, `clips get`
 * @param {Record<string, string|number|boolean|undefined|null>} [params]
 * @returns {string}
 */
function buildCommand(name, params = {}) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('Command name must be a non-empty string');
  }
  assertSafe(name, 'Command name');

  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return `${name}\r\n`;

  let out = `${name}:\r\n`;
  for (const [key, raw] of entries) {
    const value = String(raw);
    assertSafe(key, 'Parameter name');
    assertSafe(value, 'Parameter value');
    out += `${key}: ${value}\r\n`;
  }
  return `${out}\r\n`;
}

const HEADER_RE = /^(\d{3}) (.*)$/;

/**
 * @typedef {Object} Response
 * @property {number} code
 * @property {string} text      header text without the trailing colon
 * @property {string} type      one of ResponseType
 * @property {Record<string,string>} params
 */

function parseParams(lines) {
  /** @type {Record<string,string>} */
  const params = {};
  for (const line of lines) {
    const idx = line.indexOf(': ');
    if (idx > 0) {
      params[line.slice(0, idx).trim()] = line.slice(idx + 2).trim();
    } else if (line.endsWith(':')) {
      // a key with an empty value, e.g. "name:"
      params[line.slice(0, -1).trim()] = '';
    }
  }
  return params;
}

/**
 * Incremental parser. Feed it whatever arrives on the socket and it returns
 * the complete responses found so far, holding on to any partial data.
 */
class ResponseParser {
  constructor({ maxBufferedLines = 10000 } = {}) {
    this._partial = '';
    /** @type {string[]} */
    this._lines = [];
    this._maxBufferedLines = maxBufferedLines;
  }

  reset() {
    this._partial = '';
    this._lines = [];
  }

  /**
   * @param {string} chunk
   * @returns {Response[]}
   */
  push(chunk) {
    const text = this._partial + chunk;
    const parts = text.split(/\r?\n/);
    this._partial = parts.pop() ?? '';
    for (const p of parts) this._lines.push(p);

    if (this._lines.length > this._maxBufferedLines) {
      // Something is badly wrong (no terminating blank line ever arrived).
      // Drop the backlog rather than grow without bound.
      this._lines = [];
      throw new Error('HyperDeck response too long or malformed');
    }

    /** @type {Response[]} */
    const out = [];
    while (this._lines.length > 0) {
      const header = this._lines[0].trim();
      if (header === '') {
        this._lines.shift();
        continue;
      }

      const m = HEADER_RE.exec(header);
      if (!m) {
        // Not a header we understand; skip it so we can resynchronise.
        this._lines.shift();
        continue;
      }

      const code = Number(m[1]);
      let headerText = m[2].trim();
      const multiLine = headerText.endsWith(':');
      if (multiLine) headerText = headerText.slice(0, -1).trim();

      if (!multiLine) {
        this._lines.shift();
        out.push({ code, text: headerText, type: responseType(code), params: {} });
        continue;
      }

      const end = this._lines.findIndex((l, i) => i > 0 && l.trim() === '');
      if (end === -1) break; // wait for the rest of the response

      const body = this._lines.slice(1, end).map((l) => l.trim());
      this._lines.splice(0, end + 1);
      out.push({ code, text: headerText, type: responseType(code), params: parseParams(body) });
    }
    return out;
  }
}

/** Error raised when the deck answers a command with a 1xx code. */
class HyperDeckError extends Error {
  /**
   * @param {number} code
   * @param {string} text
   * @param {string} [command]
   */
  constructor(code, text, command) {
    const hint = ERROR_HINTS[code];
    super(hint || `HyperDeck error ${code}: ${text}`);
    this.name = 'HyperDeckError';
    this.code = code;
    this.deckText = text;
    this.command = command;
  }
}

function parseBool(v) {
  if (v === undefined) return undefined;
  return String(v).toLowerCase() === 'true';
}

/** Parse ids which may be a number or the word "none". */
function parseId(v) {
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

module.exports = {
  DEFAULT_PORT,
  Codes,
  ResponseType,
  ResponseParser,
  HyperDeckError,
  buildCommand,
  responseType,
  parseBool,
  parseId,
};
