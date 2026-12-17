'use strict';

/**
 * Small, dependency-free SMPTE timecode helpers.
 *
 * Frame rates are given as the real rate (e.g. 25, 29.97, 59.94). Counting
 * uses the nominal rate (25, 30, 60). Drop-frame counting is used for
 * 29.97/59.94 when the timecode uses a `;` or `.` separator, which is the SMPTE
 * convention for drop-frame.
 */

const TC_RE = /^(\d{1,2}):(\d{2}):(\d{2})([:;.,])(\d{2,3})$/;

/** @typedef {{hours:number, minutes:number, seconds:number, frames:number, dropFrame:boolean}} Timecode */

/**
 * @param {string} str
 * @returns {Timecode|null}
 */
function parseTimecode(str) {
  if (typeof str !== 'string') return null;
  const m = TC_RE.exec(str.trim());
  if (!m) return null;
  const tc = {
    hours: Number(m[1]),
    minutes: Number(m[2]),
    seconds: Number(m[3]),
    frames: Number(m[5]),
    dropFrame: m[4] === ';' || m[4] === '.' || m[4] === ',',
  };
  if (tc.minutes > 59 || tc.seconds > 59) return null;
  return tc;
}

function isDropFrameRate(fps) {
  return Math.abs(fps - 29.97) < 0.01 || Math.abs(fps - 59.94) < 0.01;
}

function nominalRate(fps) {
  return Math.round(fps);
}

/**
 * Convert a timecode to a frame count.
 * @param {Timecode|string} tc
 * @param {number} fps
 * @returns {number|null}
 */
function timecodeToFrames(tc, fps) {
  const t = typeof tc === 'string' ? parseTimecode(tc) : tc;
  if (!t || !(fps > 0)) return null;
  const nominal = nominalRate(fps);
  let frames = (t.hours * 3600 + t.minutes * 60 + t.seconds) * nominal + t.frames;
  if (t.dropFrame && isDropFrameRate(fps)) {
    const drop = nominal / 15; // 2 for 29.97, 4 for 59.94
    const totalMinutes = t.hours * 60 + t.minutes;
    frames -= drop * (totalMinutes - Math.floor(totalMinutes / 10));
  }
  return frames;
}

const pad = (n, width = 2) => String(n).padStart(width, '0');

/**
 * Convert a frame count to a timecode string.
 * @param {number} frames
 * @param {number} fps
 * @param {boolean} [dropFrame]
 * @returns {string}
 */
function framesToTimecode(frames, fps, dropFrame = false) {
  const nominal = nominalRate(fps);
  let f = Math.max(0, Math.round(frames));
  const useDrop = dropFrame && isDropFrameRate(fps);
  if (useDrop) {
    const drop = nominal / 15;
    const framesPer10Min = Math.round(fps * 600);
    const framesPerMin = nominal * 60 - drop;
    const tens = Math.floor(f / framesPer10Min);
    const rem = f % framesPer10Min;
    f += drop * 9 * tens;
    if (rem > drop) f += drop * Math.floor((rem - drop) / framesPerMin);
  }
  const ff = f % nominal;
  const totalSeconds = Math.floor(f / nominal);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}${useDrop ? ';' : ':'}${pad(ff, nominal > 99 ? 3 : 2)}`;
}

/**
 * Work out the timecode frame rate from a HyperDeck video format string,
 * e.g. `1080p25`, `1080i50`, `720p5994`, `4Kp2398`, `PAL`, `NTSC`.
 * Interlaced formats are named after their field rate, so they are halved.
 *
 * @param {string|undefined|null} format
 * @returns {number|null}
 */
function frameRateFromVideoFormat(format) {
  if (!format || typeof format !== 'string') return null;
  const f = format.trim();
  if (/^PAL/i.test(f)) return 25;
  if (/^NTSC/i.test(f)) return 29.97;
  const m = /(p|i|psf)(\d{2,5})$/i.exec(f);
  if (!m) return null;
  const digits = m[2];
  const map = { 2398: 23.976, 23976: 23.976, 2997: 29.97, 5994: 59.94, 11988: 119.88 };
  let rate = map[digits] ?? Number(digits);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  if (m[1].toLowerCase() === 'i') rate /= 2;
  // Keep the values tidy (59.94i -> 29.97)
  return Math.round(rate * 1000) / 1000;
}

module.exports = {
  parseTimecode,
  timecodeToFrames,
  framesToTimecode,
  frameRateFromVideoFormat,
  isDropFrameRate,
};
