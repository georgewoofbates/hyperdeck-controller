'use strict';

const { timecodeToFrames, framesToTimecode, parseTimecode } = require('./timecode');

const TC = '\\d{1,2}:\\d{2}:\\d{2}[:;.,]\\d{2,3}';
// Version 1 format: "{name} {start timecode} {duration}" (name may contain spaces)
const V1_RE = new RegExp(`^(.*?)\\s+(${TC})\\s+(${TC})$`);
// Version 2 format: "{start} {duration} {in} {out} {name}"
const V2_RE = new RegExp(`^(${TC})\\s+(${TC})\\s+(${TC})\\s+(${TC})\\s+(.*)$`);

/**
 * @typedef {Object} Clip
 * @property {number} id
 * @property {string} name
 * @property {string} start     start timecode as reported by the deck
 * @property {string} duration  duration timecode
 */

/**
 * Parse the params of a `205 clips info` response into clips.
 * Malformed entries are skipped rather than breaking the whole list.
 *
 * @param {Record<string,string>} params
 * @returns {Clip[]}
 */
function parseClipList(params) {
  /** @type {Clip[]} */
  const clips = [];
  for (const [key, raw] of Object.entries(params || {})) {
    if (!/^\d+$/.test(key)) continue; // skips "clip count" etc.
    const id = Number(key);
    const value = String(raw).trim();

    let m = V2_RE.exec(value);
    if (m) {
      clips.push({ id, name: m[5].trim(), start: m[1], duration: m[2] });
      continue;
    }
    m = V1_RE.exec(value);
    if (m) {
      clips.push({ id, name: m[1].trim() || `Clip ${id}`, start: m[2], duration: m[3] });
      continue;
    }
    // Unknown layout: keep the clip so it can still be loaded.
    clips.push({ id, name: value || `Clip ${id}`, start: '', duration: '' });
  }
  clips.sort((a, b) => a.id - b.id);
  return clips;
}

/** Natural, case-insensitive sort for display ("Clip 2" before "Clip 10"). */
function sortByName(clips) {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return [...clips].sort((a, b) => collator.compare(a.name, b.name) || a.id - b.id);
}

/**
 * Work out time remaining in the current clip.
 *
 * In `clips get` (version 1) output, the start time follows the deck's
 * "timecode output" setting (clip or timeline) — the same basis the display
 * timecode uses. So normally: remaining = start + duration - current.
 * If the current timecode is outside that window we fall back to treating the
 * clip as starting at 00:00:00:00, which is what older firmware reports.
 *
 * @param {{ clip?: Clip|null, timecode?: string|null, fps: number }} args
 * @returns {{ remaining: string|null, remainingFrames: number|null, progress: number|null }}
 */
function computeRemaining({ clip, timecode, fps }) {
  const none = { remaining: null, remainingFrames: null, progress: null };
  if (!clip || !timecode || !(fps > 0)) return none;

  const current = timecodeToFrames(timecode, fps);
  const duration = timecodeToFrames(clip.duration, fps);
  if (current === null || duration === null || duration <= 0) return none;
  const start = timecodeToFrames(clip.start, fps) ?? 0;

  let elapsed = null;
  if (current >= start && current <= start + duration) elapsed = current - start;
  else if (current >= 0 && current <= duration) elapsed = current;
  if (elapsed === null) return none;

  const remainingFrames = Math.max(0, duration - elapsed);
  const dropFrame = parseTimecode(timecode)?.dropFrame ?? false;
  return {
    remaining: framesToTimecode(remainingFrames, fps, dropFrame),
    remainingFrames,
    progress: Math.min(1, Math.max(0, elapsed / duration)),
  };
}

module.exports = { parseClipList, sortByName, computeRemaining };
