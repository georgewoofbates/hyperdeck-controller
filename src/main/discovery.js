'use strict';

const net = require('node:net');
const { DEFAULT_PORT } = require('./hyperdeck/protocol');

/**
 * Look for HyperDecks on the local network using Bonjour / mDNS.
 * Blackmagic devices advertise themselves as `_blackmagic._tcp`; HyperDecks
 * with newer firmware also advertise `_hyperdeck_ctrl._tcp`.
 *
 * Never throws: returns an empty list if discovery is unavailable.
 *
 * @param {{ timeoutMs?: number, log?: (level:string, msg:string)=>void }} [opts]
 * @returns {Promise<{ name: string, host: string, port: number, model: string|null }[]>}
 */
async function discoverHyperDecks({ timeoutMs = 4000, log = () => {} } = {}) {
  let Bonjour;
  try {
    ({ Bonjour } = require('bonjour-service'));
  } catch (err) {
    log('warn', `Network discovery unavailable: ${err.message}`);
    return [];
  }

  /** @type {Map<string, {name:string, host:string, port:number, model:string|null}>} */
  const found = new Map();
  let bonjour;
  const browsers = [];

  const pickAddress = (svc) => {
    const addrs = [...(svc.addresses || [])];
    if (svc.referer?.address) addrs.push(svc.referer.address);
    return addrs.find((a) => net.isIPv4(a)) || addrs.find((a) => net.isIPv6(a) && !a.startsWith('fe80')) || null;
  };

  const onUp = (svc, isCtrlService) => {
    try {
      const txt = svc.txt || {};
      const cls = String(txt.class || txt.Class || '');
      const model = txt.name || txt.model || null;
      const label = `${svc.name || ''} ${cls} ${model || ''}`;
      if (!isCtrlService && !/hyperdeck/i.test(label)) return; // some other Blackmagic device
      const host = pickAddress(svc);
      if (!host) return;
      const port = isCtrlService && svc.port ? svc.port : DEFAULT_PORT;
      const key = `${host}:${port}`;
      if (!found.has(key)) found.set(key, { name: svc.name || host, host, port, model });
    } catch (err) {
      log('debug', `Ignoring malformed mDNS record: ${err.message}`);
    }
  };

  try {
    bonjour = new Bonjour({}, (err) => log('warn', `mDNS error: ${err?.message || err}`));
    browsers.push(bonjour.find({ type: 'blackmagic', protocol: 'tcp' }, (s) => onUp(s, false)));
    browsers.push(bonjour.find({ type: 'hyperdeck_ctrl', protocol: 'tcp' }, (s) => onUp(s, true)));
    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
  } catch (err) {
    log('warn', `Network discovery failed: ${err.message}`);
  } finally {
    for (const b of browsers) {
      try {
        b.stop();
      } catch {
        /* ignore */
      }
    }
    try {
      bonjour?.destroy();
    } catch {
      /* ignore */
    }
  }

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { discoverHyperDecks };
