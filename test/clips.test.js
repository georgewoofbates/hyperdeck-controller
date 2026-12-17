'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseClipList, sortByName, computeRemaining } = require('../src/main/clips');
const { categoriseClips } = require('../src/main/categories');

test('parseClipList: v1 format with spaces in names', () => {
  const clips = parseClipList({
    'clip count': '3',
    1: 'TVC Acme Sale 30.mov 00:00:00:00 00:00:30:00',
    2: 'Interview: Mayor  (final).mov 00:00:30:00 00:02:41:12',
    10: 'Colour bars.mov 00:03:11:12 00:00:10:00',
  });
  assert.deepEqual(clips.map((c) => c.id), [1, 2, 10]);
  assert.equal(clips[0].name, 'TVC Acme Sale 30.mov');
  assert.equal(clips[0].start, '00:00:00:00');
  assert.equal(clips[0].duration, '00:00:30:00');
  assert.equal(clips[1].name, 'Interview: Mayor  (final).mov');
});

test('parseClipList: v2 format and unknown layouts', () => {
  const clips = parseClipList({
    1: '00:00:00:00 00:00:10:00 00:00:00:00 00:00:10:00 Name with spaces.mov',
    2: 'weird',
  });
  assert.equal(clips[0].name, 'Name with spaces.mov');
  assert.equal(clips[0].duration, '00:00:10:00');
  assert.deepEqual(clips[1], { id: 2, name: 'weird', start: '', duration: '' });
});

test('sortByName uses natural order', () => {
  const sorted = sortByName([{ id: 1, name: 'Clip 10' }, { id: 2, name: 'clip 2' }, { id: 3, name: 'Clip 1' }]);
  assert.deepEqual(sorted.map((c) => c.id), [3, 2, 1]);
});

test('computeRemaining: clip starting at zero', () => {
  const clip = { start: '00:00:00:00', duration: '00:00:30:00' };
  const r = computeRemaining({ clip, timecode: '00:00:10:00', fps: 25 });
  assert.equal(r.remaining, '00:00:20:00');
  assert.equal(r.remainingFrames, 500);
  assert.ok(Math.abs(r.progress - 1 / 3) < 1e-9);
});

test('computeRemaining: timeline / embedded start timecode', () => {
  const clip = { start: '10:00:00:00', duration: '00:01:00:00' };
  assert.equal(computeRemaining({ clip, timecode: '10:00:45:10', fps: 25 }).remaining, '00:00:14:15');
});

test('computeRemaining: falls back to zero-based when outside the clip window', () => {
  const clip = { start: '00:05:00:00', duration: '00:00:30:00' };
  assert.equal(computeRemaining({ clip, timecode: '00:00:05:00', fps: 25 }).remaining, '00:00:25:00');
});

test('computeRemaining: never negative, and unknown when nonsense', () => {
  const clip = { start: '00:00:00:00', duration: '00:00:30:00' };
  assert.equal(computeRemaining({ clip, timecode: '00:00:30:00', fps: 25 }).remaining, '00:00:00:00');
  assert.equal(computeRemaining({ clip, timecode: '05:00:00:00', fps: 25 }).remaining, null);
  assert.equal(computeRemaining({ clip: null, timecode: '00:00:01:00', fps: 25 }).remaining, null);
  assert.equal(computeRemaining({ clip, timecode: 'bad', fps: 25 }).remaining, null);
});

test('categoriseClips: first matching category wins, case-insensitive', () => {
  const cats = [{ keywords: ['COLOUR'] }, { keywords: ['TVC'] }, { keywords: ['IV', 'INTERVIEW'] }];
  const out = categoriseClips(
    [{ name: 'colour bars' }, { name: 'TVC colour promo' }, { name: 'Interview Mayor' }, { name: 'Highlights' }],
    cats,
  );
  assert.deepEqual(out.map((c) => c.category), [0, 0, 2, -1]);
});
