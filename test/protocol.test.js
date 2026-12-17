'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ResponseParser, buildCommand, HyperDeckError, Codes } = require('../src/main/hyperdeck/protocol');

test('buildCommand: bare command', () => {
  assert.equal(buildCommand('play'), 'play\r\n');
});

test('buildCommand: multi-line params, skipping undefined', () => {
  assert.equal(
    buildCommand('goto', { 'clip id': 3, other: undefined }),
    'goto:\r\nclip id: 3\r\n\r\n',
  );
});

test('buildCommand: rejects line breaks (command injection)', () => {
  assert.throws(() => buildCommand('goto', { 'clip id': '1\r\nstop' }), /line breaks/);
  assert.throws(() => buildCommand('play\r\nstop'), /line breaks/);
  assert.throws(() => buildCommand(''), /non-empty/);
});

test('parser: single and multi-line responses in one chunk', () => {
  const p = new ResponseParser();
  const out = p.push('200 ok\r\n208 transport info:\r\nstatus: play\r\nclip id: 2\r\n\r\n');
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { code: 200, text: 'ok', type: 'success', params: {} });
  assert.equal(out[1].code, 208);
  assert.equal(out[1].text, 'transport info');
  assert.deepEqual(out[1].params, { status: 'play', 'clip id': '2' });
});

test('parser: responses split across arbitrary chunk boundaries', () => {
  const full = '500 connection info:\r\nprotocol version: 1.11\r\nmodel: HyperDeck Studio Mini\r\n\r\n200 ok\r\n102 invalid value\r\n';
  for (let size = 1; size <= 7; size++) {
    const p = new ResponseParser();
    const out = [];
    for (let i = 0; i < full.length; i += size) out.push(...p.push(full.slice(i, i + size)));
    assert.equal(out.length, 3, `chunk size ${size}`);
    assert.equal(out[0].params.model, 'HyperDeck Studio Mini');
    assert.equal(out[1].type, 'success');
    assert.equal(out[2].type, 'error');
    assert.equal(out[2].code, 102);
  }
});

test('parser: values containing ": " keep everything after the first separator', () => {
  const p = new ResponseParser();
  const [res] = p.push('205 clips info:\r\nclip count: 1\r\n1: Interview: Mayor.mov 00:00:00:00 00:01:00:00\r\n\r\n');
  assert.equal(res.params['1'], 'Interview: Mayor.mov 00:00:00:00 00:01:00:00');
});

test('parser: async codes and garbage lines', () => {
  const p = new ResponseParser();
  const out = p.push('garbage here\r\n513 display timecode:\r\ndisplay timecode: 00:00:01:02\r\n\r\n');
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'async');
  assert.equal(out[0].params['display timecode'], '00:00:01:02');
});

test('parser: tolerates LF-only line endings', () => {
  const p = new ResponseParser();
  const out = p.push('200 ok\n209 notify:\ntransport: true\n\n');
  assert.equal(out.length, 2);
  assert.equal(out[1].params.transport, 'true');
});

test('HyperDeckError gives friendly hints', () => {
  const e = new HyperDeckError(Codes.REMOTE_CONTROL_DISABLED, 'remote control disabled', 'play');
  assert.match(e.message, /Remote control is disabled/);
  assert.equal(e.code, 111);
  const generic = new HyperDeckError(100, 'syntax error');
  assert.match(generic.message, /100: syntax error/);
});
