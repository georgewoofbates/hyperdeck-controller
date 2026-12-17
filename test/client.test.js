'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { HyperDeckClient, ConnectionState } = require('../src/main/hyperdeck/client');
const { HyperDeckError } = require('../src/main/hyperdeck/protocol');
const { createMockHyperDeck } = require('../tools/mock-hyperdeck');

const FAST = { reconnectDelays: [50], connectTimeout: 1000, commandTimeout: 400, pingInterval: 200 };

function waitForState(client, state, timeout = 3000) {
  if (client.state === state) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      client.off('state', onState);
      reject(new Error(`timed out waiting for ${state} (now ${client.state})`));
    }, timeout);
    function onState(s) {
      if (s.state === state) {
        clearTimeout(t);
        client.off('state', onState);
        resolve(s);
      }
    }
    client.on('state', onState);
  });
}

test('connects, sends commands and receives errors', async (t) => {
  const deck = await createMockHyperDeck();
  const client = new HyperDeckClient({ host: '127.0.0.1', port: deck.port, ...FAST });
  t.after(async () => {
    client.disconnect();
    await deck.close();
  });

  const connected = once(client, 'connected');
  client.connect();
  const [info] = await connected;
  assert.equal(info.protocolVersion, '1.11');
  assert.equal(client.state, ConnectionState.CONNECTED);

  const res = await client.send('clips get');
  assert.equal(res.code, 205);
  assert.equal(Number(res.params['clip count']), deck.state.clips.length);

  await assert.rejects(client.send('goto', { 'clip id': 999 }), (e) => e instanceof HyperDeckError && e.code === 109);
  await assert.rejects(client.send('definitely not a command'), (e) => e.code === 100);

  // commands are serialised: fire many at once, all succeed in order
  const results = await Promise.all(Array.from({ length: 20 }, () => client.send('ping')));
  assert.equal(results.length, 20);
});

test('rejects commands while disconnected', async () => {
  const client = new HyperDeckClient({ host: '127.0.0.1', port: 1 });
  await assert.rejects(client.send('play'), /Not connected/);
});

test('reconnects after the connection drops', async (t) => {
  const deck = await createMockHyperDeck();
  const client = new HyperDeckClient({ host: '127.0.0.1', port: deck.port, ...FAST });
  t.after(async () => {
    client.disconnect();
    await deck.close();
  });
  client.connect();
  await waitForState(client, ConnectionState.CONNECTED);

  const waiting = waitForState(client, ConnectionState.WAITING);
  deck.dropClients();
  const s = await waiting;
  assert.ok(s.error);
  await waitForState(client, ConnectionState.CONNECTED);
  assert.equal((await client.send('ping')).code, 200);
});

test('detects an unresponsive deck and reconnects', async (t) => {
  const deck = await createMockHyperDeck();
  const client = new HyperDeckClient({ host: '127.0.0.1', port: deck.port, ...FAST });
  t.after(async () => {
    client.disconnect();
    await deck.close();
  });
  client.connect();
  await waitForState(client, ConnectionState.CONNECTED);

  deck.setUnresponsive(true);
  const pending = client.send('transport info');
  await assert.rejects(pending, /Connection lost: The HyperDeck stopped responding/);
  deck.setUnresponsive(false);
  await waitForState(client, ConnectionState.CONNECTED);
});

test('keeps retrying when nothing is listening', async (t) => {
  const deck = await createMockHyperDeck();
  const port = deck.port;
  await deck.close();
  const client = new HyperDeckClient({ host: '127.0.0.1', port, ...FAST });
  t.after(() => client.disconnect());
  const states = [];
  client.on('state', (s) => states.push(s));
  client.connect();
  await new Promise((r) => setTimeout(r, 300));
  const waits = states.filter((s) => s.state === ConnectionState.WAITING);
  assert.ok(waits.length >= 2, 'retried more than once');
  assert.match(waits[0].error, /refused/i);
});

test('reports a rejected connection (another controller connected)', async (t) => {
  const deck = await createMockHyperDeck({ singleClient: true });
  const first = new HyperDeckClient({ host: '127.0.0.1', port: deck.port, ...FAST });
  const second = new HyperDeckClient({ host: '127.0.0.1', port: deck.port, ...FAST });
  t.after(async () => {
    first.disconnect();
    second.disconnect();
    await deck.close();
  });
  first.connect();
  await waitForState(first, ConnectionState.CONNECTED);
  second.connect();
  const s = await waitForState(second, ConnectionState.WAITING);
  assert.match(s.error, /another controller/i);
});

test('disconnect() stops reconnecting', async (t) => {
  const deck = await createMockHyperDeck();
  t.after(() => deck.close());
  const client = new HyperDeckClient({ host: '127.0.0.1', port: deck.port, ...FAST });
  client.connect();
  await waitForState(client, ConnectionState.CONNECTED);
  client.disconnect();
  assert.equal(client.state, ConnectionState.IDLE);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(client.state, ConnectionState.IDLE);
  assert.equal(deck.clientCount, 0);
});
