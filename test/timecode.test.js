'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseTimecode,
  timecodeToFrames,
  framesToTimecode,
  frameRateFromVideoFormat,
} = require('../src/main/timecode');

test('parseTimecode', () => {
  assert.deepEqual(parseTimecode('01:02:03:04'), { hours: 1, minutes: 2, seconds: 3, frames: 4, dropFrame: false });
  assert.equal(parseTimecode('00:00:00;02').dropFrame, true);
  assert.equal(parseTimecode('nope'), null);
  assert.equal(parseTimecode('00:61:00:00'), null);
  assert.equal(parseTimecode(undefined), null);
});

test('25 fps round trip', () => {
  assert.equal(timecodeToFrames('00:00:01:00', 25), 25);
  assert.equal(timecodeToFrames('01:00:00:00', 25), 90000);
  for (const f of [0, 1, 24, 25, 1499, 1500, 90000, 123456]) {
    assert.equal(timecodeToFrames(framesToTimecode(f, 25), 25), f);
  }
  assert.equal(framesToTimecode(1525, 25), '00:01:01:00');
});

test('29.97 drop-frame matches SMPTE', () => {
  // 1 minute in DF skips frames 00 and 01
  assert.equal(timecodeToFrames('00:01:00;02', 29.97), 1800);
  assert.equal(framesToTimecode(1800, 29.97, true), '00:01:00;02');
  // every 10th minute is not dropped
  assert.equal(timecodeToFrames('00:10:00;00', 29.97), 17982);
  assert.equal(framesToTimecode(17982, 29.97, true), '00:10:00;00');
  for (const f of [0, 1, 1799, 1800, 1801, 17981, 17982, 107892, 500000]) {
    assert.equal(timecodeToFrames(framesToTimecode(f, 29.97, true), 29.97), f, `frame ${f}`);
  }
});

test('non drop-frame 29.97 counts like 30', () => {
  assert.equal(timecodeToFrames('00:01:00:00', 29.97), 1800);
  assert.equal(framesToTimecode(1800, 29.97, false), '00:01:00:00');
});

test('frameRateFromVideoFormat', () => {
  assert.equal(frameRateFromVideoFormat('1080p25'), 25);
  assert.equal(frameRateFromVideoFormat('1080i50'), 25);
  assert.equal(frameRateFromVideoFormat('1080i5994'), 29.97);
  assert.equal(frameRateFromVideoFormat('720p5994'), 59.94);
  assert.equal(frameRateFromVideoFormat('1080p2997'), 29.97);
  assert.equal(frameRateFromVideoFormat('4Kp2398'), 23.976);
  assert.equal(frameRateFromVideoFormat('1080PsF25'), 25);
  assert.equal(frameRateFromVideoFormat('PAL'), 25);
  assert.equal(frameRateFromVideoFormat('NTSCp'), 29.97);
  assert.equal(frameRateFromVideoFormat('none'), null);
  assert.equal(frameRateFromVideoFormat(undefined), null);
});
