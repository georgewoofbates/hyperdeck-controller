'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  SettingsStore,
  normaliseSettings,
  repairSettings,
  defaultSettings,
  validateHost,
} = require('../src/main/settings');

test('validateHost accepts IPs, hostnames and pasted URLs', () => {
  assert.equal(validateHost(' 10.10.200.68 '), '10.10.200.68');
  assert.equal(validateHost('hyperdeck-1.local'), 'hyperdeck-1.local');
  assert.equal(validateHost('http://10.0.0.5:9993/'), '10.0.0.5');
  assert.equal(validateHost('fe80::1'), 'fe80::1');
  assert.equal(validateHost('[fe80::1]:9993'), 'fe80::1');
  assert.equal(validateHost(''), '');
  assert.throws(() => validateHost('not a host!'), /not a valid/);
});

test('normaliseSettings fills defaults', () => {
  const s = normaliseSettings({});
  assert.deepEqual(s, defaultSettings());
});

test('normaliseSettings validates user input', () => {
  assert.throws(() => normaliseSettings({ port: 70000 }), (e) => e.field === 'port');
  assert.throws(() => normaliseSettings({ frameRate: 26 }), (e) => e.field === 'frameRate');
  assert.throws(() => normaliseSettings({ categories: [{ name: 'X', keywords: '' }] }), (e) => e.field === 'categories');
  assert.equal(normaliseSettings({ frameRate: '29.97' }).frameRate, 29.97);
  const s = normaliseSettings({ categories: [{ name: ' Promos ', keywords: 'promo, sting ,promo', color: 'evil;color' }, { name: '', keywords: [] }] });
  assert.deepEqual(s.categories, [{ name: 'Promos', keywords: ['PROMO', 'STING'], color: 'blue' }]);
});

test('repairSettings never throws and keeps good values', () => {
  const s = repairSettings({ host: '10.0.0.9', port: 'banana', frameRate: 7, warnSeconds: 5 });
  assert.equal(s.host, '10.0.0.9');
  assert.equal(s.port, 9993);
  assert.equal(s.frameRate, 'auto');
  assert.equal(s.warnSeconds, 5);
  assert.deepEqual(repairSettings('garbage'), defaultSettings());
});

test('SettingsStore persists atomically and survives corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdc-settings-'));
  const file = path.join(dir, 'settings.json');
  try {
    const store = new SettingsStore(file);
    assert.equal(store.load().host, '');
    store.update({ host: '192.168.1.50' });
    assert.equal(new SettingsStore(file).load().host, '192.168.1.50');
    assert.ok(!fs.existsSync(`${file}.tmp`));

    fs.writeFileSync(file, '{ not json');
    const logs = [];
    const s2 = new SettingsStore(file, { log: (lvl, msg) => logs.push(msg) });
    assert.equal(s2.load().host, '');
    assert.ok(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')));
    assert.ok(logs.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
