'use strict';

const { EventEmitter } = require('node:events');
const { HyperDeckClient, ConnectionState, NotConnectedError } = require('./hyperdeck/client');
const { Codes, parseBool, parseId } = require('./hyperdeck/protocol');
const { parseClipList, sortByName, computeRemaining } = require('./clips');
const { categoriseClips } = require('./categories');
const { frameRateFromVideoFormat } = require('./timecode');

const DEFAULT_FPS = 25;
const POLL_INTERVAL_MS = 200;

/**
 * Owns the single HyperDeck connection and turns protocol traffic into a
 * simple state object for the UI.
 *
 * Events:
 *   `state`  full snapshot (coalesced; at most once per tick)
 *   `timing` { timecode, remaining, progress, warn } (frequent)
 *   `log`    (level, message)
 */
class DeckController extends EventEmitter {
  /**
   * @param {{ clientOptions?: object }} [opts]
   */
  constructor(opts = {}) {
    super();
    this._clientOptions = opts.clientOptions || {};
    this._client = null;
    this._session = 0;
    this._settings = null;
    this._rawClips = [];
    this._pollTimer = null;
    this._clipRefreshTimer = null;
    this._emitScheduled = false;
    this._state = {
      connection: { status: 'unconfigured', host: '', port: 0, error: null, retryInMs: null, device: null, timecodeSource: null },
      transport: { status: null, clipId: null, singleClip: null, loop: null, speed: null, videoFormat: null },
      clips: [],
      clipsLoaded: false,
      frameRate: { fps: DEFAULT_FPS, source: 'default' },
    };
    this._timing = { timecode: null, remaining: null, remainingFrames: null, progress: null, warn: false };
  }

  // ---------------------------------------------------------------------------
  // public API
  // ---------------------------------------------------------------------------

  /** Apply (new) settings. Reconnects only if the address changed. */
  configure(settings) {
    const prev = this._settings;
    this._settings = settings;
    const addressChanged = !prev || prev.host !== settings.host || prev.port !== settings.port;

    if (addressChanged) this._restartClient();
    this._updateFrameRate();
    this._recategorise();
    this._recomputeTiming();
    this._scheduleEmit();
  }

  getState() {
    return { ...structuredClone(this._state), timing: { ...this._timing } };
  }

  async play() {
    await this._command('play', { 'single clip': 'true' });
    this._refreshTransport();
  }

  async stop() {
    await this._command('stop');
    this._refreshTransport();
  }

  async goToStart() {
    await this._command('goto', { clip: 'start' });
    this._refreshTransport();
  }

  /** @param {number} clipId */
  async loadClip(clipId) {
    const id = Number(clipId);
    if (!Number.isInteger(id) || id < 1) throw new Error('Invalid clip');
    await this._command('goto', { 'clip id': id });
    // Some firmware does not send a transport notification for goto, so ask.
    this._refreshTransport();
  }

  async refreshClips() {
    await this._loadClips(this._session, { throwErrors: true });
  }

  reconnect() {
    if (!this._client) {
      this._restartClient();
      return;
    }
    this._client.reconnect();
  }

  dispose() {
    this._stopPolling();
    clearTimeout(this._clipRefreshTimer);
    if (this._client) {
      this._client.removeAllListeners();
      this._client.disconnect();
      this._client = null;
    }
  }

  // ---------------------------------------------------------------------------
  // connection lifecycle
  // ---------------------------------------------------------------------------

  _log(level, msg) {
    this.emit('log', level, msg);
  }

  _restartClient() {
    this.dispose();
    this._session += 1;
    this._resetDeckState();

    const { host, port } = this._settings || {};
    if (!host) {
      this._setConnection({ status: 'unconfigured', host: '', port: port || 0, error: null, retryInMs: null, device: null });
      return;
    }

    const client = new HyperDeckClient({ host, port, ...this._clientOptions });
    this._client = client;
    this._setConnection({ status: 'connecting', host, port, error: null, retryInMs: null, device: null });

    client.on('log', (level, msg) => this._log(level, msg));
    client.on('state', ({ state, error, retryInMs }) => {
      if (state === ConnectionState.CONNECTED) return; // handled after initialisation
      if (state !== ConnectionState.CONNECTING) {
        this._session += 1; // invalidate any in-flight initialisation
        this._stopPolling();
      }
      this._setConnection({
        status: state === ConnectionState.WAITING ? 'waiting' : state,
        error: error ?? (state === ConnectionState.CONNECTING ? this._state.connection.error : null),
        retryInMs: retryInMs ?? null,
      });
    });
    client.on('connected', (info) => {
      this._session += 1;
      this._initialise(this._session, info).catch((err) => {
        this._log('warn', `Initialisation failed: ${err.message}`);
      });
    });
    client.on('async', (res) => this._onAsync(res));
    client.connect();
  }

  _resetDeckState() {
    this._rawClips = [];
    this._state.clips = [];
    this._state.clipsLoaded = false;
    this._state.transport = { status: null, clipId: null, singleClip: null, loop: null, speed: null, videoFormat: null };
    this._timing = { timecode: null, remaining: null, remainingFrames: null, progress: null, warn: false };
    this._updateFrameRate();
    this._emitTiming();
  }

  async _initialise(session, info) {
    const client = this._client;
    const alive = () => session === this._session && client === this._client;

    let device = { model: info.model, protocolVersion: info.protocolVersion };
    try {
      const res = await client.send('device info');
      device = {
        model: res.params.model || device.model,
        protocolVersion: res.params['protocol version'] || device.protocolVersion,
        softwareVersion: res.params['software version'] || null,
        uniqueId: res.params['unique id'] || null,
        name: res.params.name || null,
      };
    } catch (err) {
      if (err instanceof NotConnectedError) return;
      this._log('warn', `device info failed: ${err.message}`);
    }
    if (!alive()) return;

    // Subscribe to change notifications. Each is optional: older firmware
    // rejects parameters it does not know.
    for (const param of ['transport', 'slot', 'configuration']) {
      try {
        await client.send('notify', { [param]: 'true' });
      } catch (err) {
        if (err instanceof NotConnectedError) return;
        this._log('info', `Deck does not support "${param}" notifications`);
      }
    }
    let timecodeSource = 'notify';
    try {
      await client.send('notify', { 'display timecode': 'true' });
    } catch (err) {
      if (err instanceof NotConnectedError) return;
      timecodeSource = 'polling';
      this._log('info', 'Deck does not support display timecode notifications; polling instead');
    }
    // Best effort: tell the deck to drop us if we vanish (helps single-client decks).
    client.send('watchdog', { period: 10 }).catch(() => {});
    if (!alive()) return;

    await this._refreshTransport(session);
    await this._loadClips(session);
    if (!alive()) return;

    this._setConnection({ status: 'connected', error: null, retryInMs: null, device, timecodeSource });
    if (timecodeSource === 'polling') this._startPolling(session);
  }

  _startPolling(session) {
    this._stopPolling();
    let busy = false;
    this._pollTimer = setInterval(async () => {
      if (busy || session !== this._session) return;
      busy = true;
      try {
        await this._refreshTransport(session);
      } finally {
        busy = false;
      }
    }, POLL_INTERVAL_MS);
  }

  _stopPolling() {
    clearInterval(this._pollTimer);
    this._pollTimer = null;
  }

  // ---------------------------------------------------------------------------
  // deck data
  // ---------------------------------------------------------------------------

  async _command(name, params) {
    if (!this._client) {
      throw new NotConnectedError(this._settings?.host ? 'Not connected to the HyperDeck' : 'Set the HyperDeck address in Settings first');
    }
    return this._client.send(name, params);
  }

  async _refreshTransport(session = this._session) {
    if (!this._client?.connected) return;
    try {
      const res = await this._client.send('transport info');
      if (session !== this._session) return;
      this._applyTransport(res.params);
    } catch (err) {
      if (!(err instanceof NotConnectedError)) this._log('warn', `transport info failed: ${err.message}`);
    }
  }

  async _loadClips(session, { throwErrors = false } = {}) {
    if (!this._client?.connected) {
      if (throwErrors) throw new NotConnectedError();
      return;
    }
    try {
      const res = await this._client.send('clips get');
      if (session !== this._session) return;
      this._rawClips = parseClipList(res.params);
    } catch (err) {
      if (session !== this._session) return;
      if (err.code === Codes.TIMELINE_EMPTY || err.code === Codes.NO_DISK) {
        this._rawClips = [];
      } else {
        if (throwErrors) throw err;
        if (!(err instanceof NotConnectedError)) this._log('warn', `clips get failed: ${err.message}`);
        return;
      }
    }
    this._state.clipsLoaded = true;
    this._recategorise();
    this._recomputeTiming();
    this._scheduleEmit();
  }

  _scheduleClipRefresh() {
    clearTimeout(this._clipRefreshTimer);
    const session = this._session;
    this._clipRefreshTimer = setTimeout(() => this._loadClips(session), 300);
  }

  _onAsync(res) {
    switch (res.code) {
      case Codes.ASYNC_DISPLAY_TIMECODE:
        if (res.params['display timecode']) {
          this._timing.timecode = res.params['display timecode'];
          this._recomputeTiming();
        }
        break;
      case Codes.ASYNC_TRANSPORT_INFO:
        // Notifications only carry the fields that changed.
        this._applyTransport(res.params);
        break;
      case Codes.ASYNC_SLOT_INFO:
      case Codes.ASYNC_CONFIGURATION:
        // Media mounted/removed, or timecode output changed: clip list may differ.
        this._scheduleClipRefresh();
        break;
      default:
        this._log('debug', `Async ${res.code} ${res.text}`);
    }
  }

  _applyTransport(params) {
    const t = { ...this._state.transport };
    if (params.status !== undefined) t.status = params.status;
    if (params.speed !== undefined) t.speed = Number(params.speed);
    if (params['clip id'] !== undefined) t.clipId = parseId(params['clip id']);
    if (params['single clip'] !== undefined) t.singleClip = parseBool(params['single clip']);
    if (params.loop !== undefined) t.loop = parseBool(params.loop);
    if (params['video format'] !== undefined) t.videoFormat = params['video format'];
    this._state.transport = t;

    if (params['display timecode']) this._timing.timecode = params['display timecode'];

    if (t.clipId != null && this._state.clipsLoaded && !this._rawClips.some((c) => c.id === t.clipId)) {
      this._scheduleClipRefresh(); // deck is on a clip we have never seen
    }
    this._updateFrameRate();
    this._recomputeTiming();
    this._scheduleEmit();
  }

  _updateFrameRate() {
    const setting = this._settings?.frameRate;
    let fr;
    if (typeof setting === 'number') fr = { fps: setting, source: 'settings' };
    else {
      const fromDeck = frameRateFromVideoFormat(this._state.transport.videoFormat);
      fr = fromDeck ? { fps: fromDeck, source: 'deck' } : { fps: DEFAULT_FPS, source: 'default' };
    }
    const cur = this._state.frameRate;
    if (cur.fps !== fr.fps || cur.source !== fr.source) {
      this._state.frameRate = fr;
      this._scheduleEmit();
    }
  }

  _recategorise() {
    const categories = this._settings?.categories || [];
    this._state.clips = sortByName(categoriseClips(this._rawClips, categories));
  }

  _recomputeTiming() {
    const clip = this._rawClips.find((c) => c.id === this._state.transport.clipId) || null;
    const { fps } = this._state.frameRate;
    const r = computeRemaining({ clip, timecode: this._timing.timecode, fps });
    const warnFrames = (this._settings?.warnSeconds ?? 0) * fps;
    this._timing = {
      timecode: this._timing.timecode,
      ...r,
      warn: r.remainingFrames !== null && warnFrames > 0 && r.remainingFrames <= warnFrames,
    };
    this._emitTiming();
  }

  _emitTiming() {
    this.emit('timing', { ...this._timing });
  }

  _setConnection(patch) {
    this._state.connection = { ...this._state.connection, ...patch };
    this._scheduleEmit();
  }

  _scheduleEmit() {
    if (this._emitScheduled) return;
    this._emitScheduled = true;
    setImmediate(() => {
      this._emitScheduled = false;
      this.emit('state', this.getState());
    });
  }
}

module.exports = { DeckController };
