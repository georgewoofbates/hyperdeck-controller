#!/usr/bin/env node
'use strict';

/**
 * A small HyperDeck simulator speaking enough of the Ethernet protocol for
 * development, demos and automated tests.
 *
 *   npm run mock                # listens on 127.0.0.1:9993
 *   node tools/mock-hyperdeck.js --port 9994 --host 0.0.0.0
 *
 * Then point the app at 127.0.0.1.
 */

const net = require('node:net');
const { timecodeToFrames, framesToTimecode } = require('../src/main/timecode');

const DEMO_CLIPS = [
  { name: 'COLOUR BARS 1KHZ.mov', duration: '00:00:30:00' },
  { name: 'COLOUR SLATE OPENER.mov', duration: '00:00:12:10' },
  { name: 'TVC ACME SUMMER SALE 30.mov', duration: '00:00:30:00' },
  { name: 'TVC BRIGHTSIDE INSURANCE 15.mov', duration: '00:00:15:00' },
  { name: 'TVC CITY MOTORS 30.mov', duration: '00:00:30:00' },
  { name: 'IV MAYOR PRESSER.mov', duration: '00:02:41:12' },
  { name: 'IV COACH POST MATCH.mov', duration: '00:01:05:03' },
  { name: 'HIGHLIGHTS ROUND 4.mov', duration: '00:03:12:00' },
  { name: 'STING LOGO.mov', duration: '00:00:05:00' },
];

/**
 * @param {object} [opts]
 * @param {number} [opts.port=0]         0 picks a free port
 * @param {string} [opts.host='127.0.0.1']
 * @param {{name:string,duration:string,start?:string}[]} [opts.clips]
 * @param {number} [opts.fps=25]
 * @param {string} [opts.videoFormat='1080p25']
 * @param {'clip'|'timeline'} [opts.timecodeOutput='timeline']
 * @param {boolean} [opts.supportsDisplayTimecodeNotify=true]
 * @param {boolean} [opts.singleClient=false]  reject a second connection with 120
 * @param {boolean} [opts.quiet=true]
 */
async function createMockHyperDeck(opts = {}) {
  const fps = opts.fps ?? 25;
  const state = {
    clips: [],
    status: 'stopped',
    clipId: null,
    position: 0, // frames within the current clip
    singleClip: false,
    loop: false,
    videoFormat: opts.videoFormat ?? '1080p25',
    timecodeOutput: opts.timecodeOutput ?? 'timeline',
    unresponsive: false,
    commands: [], // log of received commands (for tests)
  };
  const sockets = new Set();
  const notify = new WeakMap();
  let timer = null;
  const log = (...a) => opts.quiet === false && console.log('[mock]', ...a);

  function setClips(list) {
    let timelineStart = 0;
    state.clips = list.map((c, i) => {
      const dur = timecodeToFrames(c.duration, fps);
      const start = state.timecodeOutput === 'timeline' ? timelineStart : timecodeToFrames(c.start ?? '00:00:00:00', fps);
      timelineStart += dur;
      return { id: i + 1, name: c.name, start, duration: dur };
    });
    if (state.clipId && !state.clips.find((c) => c.id === state.clipId)) state.clipId = null;
  }
  setClips(opts.clips ?? DEMO_CLIPS);
  if (state.clips.length) state.clipId = 1;

  const currentClip = () => state.clips.find((c) => c.id === state.clipId) || null;
  const displayTimecode = () => {
    const clip = currentClip();
    return framesToTimecode(clip ? clip.start + state.position : 0, fps);
  };
  const timelineTimecode = () => {
    const clip = currentClip();
    if (!clip) return framesToTimecode(0, fps);
    const before = state.clips.filter((c) => c.id < clip.id).reduce((n, c) => n + c.duration, 0);
    return framesToTimecode(before + state.position, fps);
  };

  function block(code, title, params) {
    const lines = Object.entries(params).map(([k, v]) => `${k}: ${v}`);
    return `${code} ${title}:\r\n${lines.join('\r\n')}\r\n\r\n`;
  }

  function broadcast(kind, payload) {
    for (const s of sockets) {
      const n = notify.get(s);
      if (n && n[kind]) s.write(payload);
    }
  }

  function transportParams() {
    return {
      status: state.status,
      speed: state.status === 'play' ? 100 : 0,
      'slot id': 1,
      'clip id': state.clipId ?? 'none',
      'single clip': state.singleClip,
      'display timecode': displayTimecode(),
      timecode: timelineTimecode(),
      'video format': state.videoFormat,
      loop: state.loop,
    };
  }

  function notifyTransport(changed) {
    broadcast('transport', block(508, 'transport info', changed));
  }

  function notifyTimecode() {
    broadcast('display timecode', block(513, 'display timecode', { 'display timecode': displayTimecode() }));
  }

  function tick() {
    const clip = currentClip();
    if (!clip || state.status !== 'play') return;
    state.position += 1;
    if (state.position >= clip.duration) {
      if (state.loop) {
        state.position = 0;
      } else if (!state.singleClip && state.clips.find((c) => c.id === clip.id + 1)) {
        state.clipId = clip.id + 1;
        state.position = 0;
        notifyTransport({ 'clip id': state.clipId });
      } else {
        state.position = clip.duration;
        stopPlayback();
        notifyTransport({ status: 'stopped', speed: 0 });
      }
    }
    notifyTimecode();
  }

  function startPlayback() {
    state.status = 'play';
    clearInterval(timer);
    timer = setInterval(tick, 1000 / fps);
  }
  function stopPlayback() {
    state.status = 'stopped';
    clearInterval(timer);
    timer = null;
  }

  function handle(socket, name, params) {
    state.commands.push({ name, params });
    log('<-', name, JSON.stringify(params));
    const ok = '200 ok\r\n';
    switch (name) {
      case 'ping':
      case 'watchdog':
        return ok;
      case 'quit':
        setImmediate(() => socket.end());
        return ok;
      case 'device info':
        return block(204, 'device info', {
          'protocol version': '1.11',
          model: 'HyperDeck Studio Mini (Simulated)',
          'unique id': 'mock000000000001',
          'slot count': 2,
          'software version': '8.0',
        });
      case 'notify': {
        const n = notify.get(socket);
        if (Object.keys(params).length === 0) {
          return block(209, 'notify', {
            transport: n.transport, slot: n.slot, remote: false, configuration: n.configuration,
            'display timecode': n['display timecode'],
          });
        }
        if ('display timecode' in params && opts.supportsDisplayTimecodeNotify === false) {
          return '101 unsupported parameter\r\n';
        }
        for (const [k, v] of Object.entries(params)) n[k] = v === 'true';
        return ok;
      }
      case 'transport info':
        return block(208, 'transport info', transportParams());
      case 'slot info':
        return block(202, 'slot info', { 'slot id': 1, status: 'mounted', 'volume name': 'MOCK', 'video format': state.videoFormat });
      case 'configuration':
        if (params['timecode output']) {
          state.timecodeOutput = params['timecode output'];
          return ok;
        }
        return block(211, 'configuration', { 'timecode output': state.timecodeOutput });
      case 'clips count':
        return block(214, 'clips count', { 'clip count': state.clips.length });
      case 'clips get': {
        const p = { 'clip count': state.clips.length };
        for (const c of state.clips) {
          p[c.id] = `${c.name} ${framesToTimecode(c.start, fps)} ${framesToTimecode(c.duration, fps)}`;
        }
        return block(205, 'clips info', p);
      }
      case 'goto': {
        if (!state.clips.length) return '107 timeline empty\r\n';
        if (params['clip id'] !== undefined) {
          const id = Number(params['clip id']);
          if (!state.clips.find((c) => c.id === id)) return '109 out of range\r\n';
          const changed = id !== state.clipId;
          state.clipId = id;
          state.position = 0;
          if (changed) notifyTransport({ 'clip id': id });
          notifyTimecode();
          return ok;
        }
        if (params.clip === 'start') {
          state.position = 0;
          notifyTimecode();
          return ok;
        }
        if (params.clip === 'end') {
          const clip = currentClip();
          state.position = clip ? clip.duration - 1 : 0;
          notifyTimecode();
          return ok;
        }
        return '102 invalid value\r\n';
      }
      case 'play': {
        if (!state.clips.length) return '107 timeline empty\r\n';
        state.singleClip = params['single clip'] === 'true';
        if (params.loop !== undefined) state.loop = params.loop === 'true';
        const clip = currentClip();
        if (clip && state.position >= clip.duration) state.position = 0;
        startPlayback();
        notifyTransport({ status: 'play', speed: 100, 'single clip': state.singleClip, loop: state.loop });
        return ok;
      }
      case 'stop':
        stopPlayback();
        notifyTransport({ status: 'stopped', speed: 0 });
        return ok;
      case 'remote':
        return block(210, 'remote info', { enabled: true, override: false });
      default:
        return '100 syntax error\r\n';
    }
  }

  function parseCommands(socket, chunk) {
    socket._buf = (socket._buf || '') + chunk;
    const out = [];
    for (;;) {
      const nl = socket._buf.indexOf('\n');
      if (nl === -1) break;
      const line = socket._buf.slice(0, nl).replace(/\r$/, '');
      if (socket._pending) {
        if (line.trim() === '') {
          out.push(socket._pending);
          socket._pending = null;
        } else {
          const i = line.indexOf(': ');
          if (i > 0) socket._pending.params[line.slice(0, i).trim()] = line.slice(i + 2).trim();
        }
      } else if (line.trim() !== '') {
        const trimmed = line.trim();
        if (trimmed.endsWith(':') && !trimmed.slice(0, -1).includes(': ')) {
          socket._pending = { name: trimmed.slice(0, -1), params: {} };
        } else {
          // single line, maybe "name: k: v k2: v2"
          const i = trimmed.indexOf(': ');
          if (i === -1) out.push({ name: trimmed, params: {} });
          else {
            const name = trimmed.slice(0, i);
            const rest = trimmed.slice(i + 2);
            const params = {};
            const re = /([a-z ]+?): (\S+)/gi;
            let m;
            while ((m = re.exec(rest))) params[m[1].trim()] = m[2];
            out.push({ name, params });
          }
        }
      }
      socket._buf = socket._buf.slice(nl + 1);
    }
    return out;
  }

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    if (opts.singleClient && sockets.size > 0) {
      socket.end('120 connection rejected\r\n');
      return;
    }
    sockets.add(socket);
    notify.set(socket, { transport: false, slot: false, configuration: false, 'display timecode': false });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write(block(500, 'connection info', { 'protocol version': '1.11', model: 'HyperDeck Studio Mini (Simulated)' }));
    socket.on('data', (chunk) => {
      for (const cmd of parseCommands(socket, chunk)) {
        if (state.unresponsive) continue;
        socket.write(handle(socket, cmd.name, cmd.params));
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve);
  });

  return {
    server,
    state,
    fps,
    get port() {
      return server.address().port;
    },
    get clientCount() {
      return sockets.size;
    },
    /** Replace the clip list and tell subscribed clients the slot changed. */
    setClips(list) {
      setClips(list);
      broadcast('slot', block(502, 'slot info', { 'slot id': 1, status: 'mounted' }));
    },
    /** Simulate the network dropping every client. */
    dropClients() {
      for (const s of sockets) s.destroy();
    },
    /** Stop answering commands (connection stays open). */
    setUnresponsive(v) {
      state.unresponsive = v;
    },
    async close() {
      clearInterval(timer);
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

module.exports = { createMockHyperDeck, DEMO_CLIPS };

if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
  };
  createMockHyperDeck({
    port: Number(arg('port', 9993)),
    host: arg('host', '127.0.0.1'),
    quiet: !args.includes('--verbose'),
  })
    .then((deck) => {
      console.log(`Mock HyperDeck listening on ${arg('host', '127.0.0.1')}:${deck.port} with ${deck.state.clips.length} clips. Ctrl+C to stop.`);
    })
    .catch((err) => {
      console.error(`Could not start mock HyperDeck: ${err.message}`);
      process.exit(1);
    });
}
