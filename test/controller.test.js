'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DeckController } = require('../src/main/controller');
const { defaultSettings } = require('../src/main/settings');
const { createMockHyperDeck } = require('../tools/mock-hyperdeck');

const FAST = { reconnectDelays: [50], connectTimeout: 1000, commandTimeout: 500, pingInterval: 200 };

function waitFor(emitter, event, predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      emitter.off(event, handler);
      reject(new Error(`timed out waiting for ${event}`));
    }, timeout);
    function handler(value) {
      if (predicate(value)) {
        clearTimeout(t);
        emitter.off(event, handler);
        resolve(value);
      }
    }
    emitter.on(event, handler);
  });
}

async function setup(t, deckOpts = {}, settings = {}) {
  const deck = await createMockHyperDeck(deckOpts);
  const ctl = new DeckController({ clientOptions: FAST });
  t.after(async () => {
    ctl.dispose();
    await deck.close();
  });
  const connected = waitFor(ctl, 'state', (s) => s.connection.status === 'connected');
  ctl.configure({ ...defaultSettings(), host: '127.0.0.1', port: deck.port, ...settings });
  const state = await connected;
  return { deck, ctl, state };
}

test('unconfigured until a host is set', async () => {
  const ctl = new DeckController();
  ctl.configure(defaultSettings());
  assert.equal(ctl.getState().connection.status, 'unconfigured');
  await assert.rejects(ctl.play(), /Settings/);
  ctl.dispose();
});

test('connects, loads and categorises clips', async (t) => {
  const { state } = await setup(t);
  assert.equal(state.clipsLoaded, true);
  assert.equal(state.clips.length, 9);
  assert.equal(state.connection.device.model, 'HyperDeck Studio Mini (Simulated)');
  assert.equal(state.connection.timecodeSource, 'notify');
  assert.deepEqual(state.frameRate, { fps: 25, source: 'deck' });
  const byName = Object.fromEntries(state.clips.map((c) => [c.name, c.category]));
  assert.equal(byName['COLOUR BARS 1KHZ.mov'], 0);
  assert.equal(byName['TVC CITY MOTORS 30.mov'], 1);
  assert.equal(byName['IV MAYOR PRESSER.mov'], 2);
  assert.equal(byName['STING LOGO.mov'], -1);
  // sorted by name
  const names = state.clips.map((c) => c.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
});

test('load + play counts down remaining time', async (t) => {
  const { ctl, deck } = await setup(t);
  const sting = deck.state.clips.find((c) => c.name === 'STING LOGO.mov');
  await ctl.loadClip(sting.id);
  await waitFor(ctl, 'state', (s) => s.transport.clipId === sting.id);
  assert.equal(ctl.getState().timing.remaining, '00:00:05:00');

  await ctl.play();
  await waitFor(ctl, 'state', (s) => s.transport.status === 'play');
  const timing = await waitFor(ctl, 'timing', (tm) => tm.remainingFrames !== null && tm.remainingFrames < 120);
  assert.ok(timing.remaining < '00:00:05:00');
  assert.equal(timing.warn, true, '5s clip is inside the default 10s warning window');

  await ctl.stop();
  await waitFor(ctl, 'state', (s) => s.transport.status === 'stopped');
  await ctl.goToStart();
  await waitFor(ctl, 'timing', (tm) => tm.remaining === '00:00:05:00');
});

test('timeline-based start timecodes give correct remaining time', async (t) => {
  const { ctl, deck } = await setup(t, { timecodeOutput: 'timeline' });
  const last = deck.state.clips[deck.state.clips.length - 1];
  assert.ok(last.start > 0);
  await ctl.loadClip(last.id);
  await waitFor(ctl, 'timing', (tm) => tm.remaining === '00:00:05:00');
});

test('clip mode with embedded 10:00:00:00 start timecodes', async (t) => {
  const { ctl } = await setup(t, {
    timecodeOutput: 'clip',
    clips: [{ name: 'A.mov', duration: '00:00:20:00', start: '10:00:00:00' }],
  });
  await ctl.loadClip(1);
  await waitFor(ctl, 'timing', (tm) => tm.remaining === '00:00:20:00');
});

test('falls back to polling when display timecode notify is unsupported', async (t) => {
  const { state, ctl } = await setup(t, { supportsDisplayTimecodeNotify: false });
  assert.equal(state.connection.timecodeSource, 'polling');
  await ctl.loadClip(1);
  await ctl.play();
  await waitFor(ctl, 'timing', (tm) => tm.progress > 0);
});

test('refreshes clips when the deck reports a slot change', async (t) => {
  const { ctl, deck } = await setup(t);
  deck.setClips([{ name: 'NEW CLIP.mov', duration: '00:00:10:00' }]);
  const s = await waitFor(ctl, 'state', (st) => st.clips.length === 1);
  assert.equal(s.clips[0].name, 'NEW CLIP.mov');
});

test('re-categorises when settings change without reconnecting', async (t) => {
  const { ctl, deck } = await setup(t);
  const clientsBefore = deck.clientCount;
  ctl.configure({
    ...defaultSettings(),
    host: '127.0.0.1',
    port: deck.port,
    categories: [{ name: 'Stings', keywords: ['STING'], color: 'pink' }],
  });
  const s = await waitFor(ctl, 'state', (st) => st.clips.some((c) => c.category === 0));
  assert.equal(s.clips.find((c) => c.name === 'STING LOGO.mov').category, 0);
  assert.equal(deck.clientCount, clientsBefore);
  assert.equal(s.connection.status, 'connected');
});

test('recovers after the deck drops the connection', async (t) => {
  const { ctl, deck } = await setup(t);
  const lost = waitFor(ctl, 'state', (s) => s.connection.status === 'waiting');
  deck.dropClients();
  const s = await lost;
  assert.ok(s.connection.error);
  await assert.rejects(ctl.play(), /Not connected|Connection lost/);
  const back = await waitFor(ctl, 'state', (st) => st.connection.status === 'connected');
  assert.equal(back.clips.length, 9);
  await ctl.play();
});

test('surfaces deck errors to the caller', async (t) => {
  const { ctl } = await setup(t);
  await assert.rejects(ctl.loadClip(999), /does not exist/);
  await assert.rejects(ctl.loadClip('abc'), /Invalid clip/);
});
