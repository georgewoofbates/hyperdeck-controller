'use strict';

const net = require('node:net');
const { EventEmitter } = require('node:events');
const {
  DEFAULT_PORT,
  Codes,
  ResponseType,
  ResponseParser,
  HyperDeckError,
  buildCommand,
} = require('./protocol');

/**
 * Connection states reported through the `state` event.
 */
const ConnectionState = Object.freeze({
  IDLE: 'idle', // not asked to connect
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  WAITING: 'waiting', // disconnected, waiting before the next retry
});

const DEFAULTS = Object.freeze({
  port: DEFAULT_PORT,
  connectTimeout: 5000, // TCP connect + welcome banner
  commandTimeout: 5000, // max time to wait for a reply
  pingInterval: 3000, // keep-alive / liveness check when idle
  reconnectDelays: [500, 1000, 2000, 3000, 5000], // last value repeats
  maxQueue: 100,
});

class NotConnectedError extends Error {
  constructor(message = 'Not connected to the HyperDeck') {
    super(message);
    this.name = 'NotConnectedError';
  }
}

function describeSocketError(err, host, port) {
  if (!err) return 'The HyperDeck closed the connection.';
  switch (err.code) {
    case 'ECONNREFUSED':
      return `Connection refused by ${host}:${port}. Is this a HyperDeck with Ethernet control enabled?`;
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `Cannot reach ${host}. Check the network cable and IP address.`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Cannot find a device called "${host}".`;
    case 'ETIMEDOUT':
      return `Timed out connecting to ${host}.`;
    case 'ECONNRESET':
      return 'The HyperDeck closed the connection.';
    default:
      return err.message || String(err);
  }
}

/**
 * A resilient HyperDeck TCP client.
 *
 * - Commands are queued and sent one at a time; each gets a timeout.
 * - The connection is kept alive with `ping` and considered dead if any
 *   command (including a ping) goes unanswered.
 * - Lost connections are retried automatically with back-off until
 *   `disconnect()` is called.
 *
 * Events:
 *   `state`     ({ state, error?, retryInMs? })
 *   `connected` ({ protocolVersion, model })
 *   `async`     (Response) for 5xx notifications
 *   `log`       (level, message)
 */
class HyperDeckClient extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.host
   * @param {number} [opts.port]
   * @param {number} [opts.connectTimeout]
   * @param {number} [opts.commandTimeout]
   * @param {number} [opts.pingInterval]  0 disables pinging
   * @param {number[]} [opts.reconnectDelays]
   */
  constructor(opts) {
    super();
    if (!opts || typeof opts.host !== 'string' || opts.host.trim() === '') {
      throw new TypeError('A HyperDeck host is required');
    }
    this.options = { ...DEFAULTS, ...opts, host: opts.host.trim() };

    this._state = ConnectionState.IDLE;
    this._wanted = false;
    /** @type {net.Socket|null} */
    this._socket = null;
    this._parser = new ResponseParser();
    this._queue = [];
    this._inflight = null;
    this._attempt = 0;
    this._timers = { connect: null, reconnect: null, ping: null };
    this._lastError = null;
    this._info = null;
  }

  get state() {
    return this._state;
  }

  get connected() {
    return this._state === ConnectionState.CONNECTED;
  }

  /** Information from the deck's welcome banner (`500 connection info`). */
  get info() {
    return this._info;
  }

  /** Start connecting (and keep reconnecting) until disconnect() is called. */
  connect() {
    if (this._wanted) return;
    this._wanted = true;
    this._attempt = 0;
    this._open();
  }

  /** Close the connection and stop reconnecting. */
  disconnect() {
    this._wanted = false;
    this._clearTimer('reconnect');
    if (this._socket) {
      const sock = this._socket;
      if (this.connected) {
        try {
          sock.write('quit\r\n');
        } catch {
          /* ignore */
        }
      }
      this._teardown(new NotConnectedError('Disconnected'));
      sock.destroy();
    }
    this._setState(ConnectionState.IDLE);
  }

  /** Drop the current connection and try again straight away. */
  reconnect() {
    this._wanted = true;
    this._attempt = 0;
    this._clearTimer('reconnect');
    if (this._socket) {
      this._reconnectNow = true;
      this._socket.destroy();
    } else {
      this._open();
    }
  }

  /**
   * Send a command and wait for its response.
   * Resolves with the response for 2xx codes; rejects with HyperDeckError for 1xx.
   *
   * @param {string} name
   * @param {Record<string, any>} [params]
   * @param {{ timeout?: number }} [opts]
   */
  send(name, params, opts = {}) {
    if (!this.connected) {
      return Promise.reject(new NotConnectedError());
    }
    if (this._queue.length >= this.options.maxQueue) {
      return Promise.reject(new Error('Too many commands waiting for the HyperDeck'));
    }
    let payload;
    try {
      payload = buildCommand(name, params);
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this._queue.push({
        name,
        payload,
        timeout: opts.timeout ?? this.options.commandTimeout,
        resolve,
        reject,
      });
      this._pump();
    });
  }

  // ---------------------------------------------------------------------------
  // internals
  // ---------------------------------------------------------------------------

  _log(level, message) {
    this.emit('log', level, message);
  }

  _setState(state, extra = {}) {
    const changed = state !== this._state || extra.error !== undefined;
    this._state = state;
    if (changed) this.emit('state', { state, ...extra });
  }

  _clearTimer(name) {
    if (this._timers[name]) {
      clearTimeout(this._timers[name]);
      clearInterval(this._timers[name]);
      this._timers[name] = null;
    }
  }

  _open() {
    if (!this._wanted || this._socket) return;
    const { host, port, connectTimeout } = this.options;

    this._setState(ConnectionState.CONNECTING);
    this._log('info', `Connecting to ${host}:${port}`);
    this._parser.reset();
    this._lastError = null;
    this._handshakeDone = false;

    const socket = new net.Socket();
    this._socket = socket;
    socket.setEncoding('utf8');
    socket.setNoDelay(true);

    this._timers.connect = setTimeout(() => {
      this._lastError = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      socket.destroy();
    }, connectTimeout);

    socket.on('connect', () => {
      socket.setKeepAlive(true, 2000);
      this._log('debug', 'TCP connected, waiting for welcome banner');
    });
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      this._lastError = err;
    });
    socket.on('close', () => this._onClose(socket));

    socket.connect({ host, port });
  }

  _onData(chunk) {
    let responses;
    try {
      responses = this._parser.push(chunk);
    } catch (err) {
      this._log('warn', err.message);
      this._lastError = err;
      this._socket?.destroy();
      return;
    }

    for (const res of responses) {
      if (!this._handshakeDone) {
        this._handleHandshake(res);
        continue;
      }
      if (res.type === ResponseType.ASYNC) {
        this.emit('async', res);
        continue;
      }
      const cmd = this._inflight;
      if (!cmd) {
        this._log('debug', `Ignoring unsolicited response ${res.code} ${res.text}`);
        continue;
      }
      this._inflight = null;
      clearTimeout(cmd.timer);
      if (res.type === ResponseType.ERROR) {
        cmd.reject(new HyperDeckError(res.code, res.text, cmd.name));
      } else {
        cmd.resolve(res);
      }
      this._pump();
    }
  }

  _handleHandshake(res) {
    if (res.code === Codes.CONNECTION_INFO) {
      this._handshakeDone = true;
      this._clearTimer('connect');
      this._attempt = 0;
      this._info = {
        protocolVersion: res.params['protocol version'] || null,
        model: res.params.model || null,
      };
      this._log('info', `Connected (${this._info.model || 'unknown model'}, protocol ${this._info.protocolVersion || '?'})`);
      this._setState(ConnectionState.CONNECTED);
      this._startPing();
      this.emit('connected', this._info);
      this._pump();
    } else if (res.code === Codes.CONNECTION_REJECTED) {
      this._lastError = new HyperDeckError(res.code, res.text);
      this._socket?.destroy();
    } else {
      this._log('debug', `Unexpected response before welcome banner: ${res.code} ${res.text}`);
    }
  }

  _pump() {
    if (this._inflight || this._queue.length === 0 || !this.connected || !this._socket) return;
    const cmd = this._queue.shift();
    this._inflight = cmd;
    cmd.timer = setTimeout(() => {
      if (this._inflight !== cmd) return;
      this._log('warn', `No reply to "${cmd.name}" after ${cmd.timeout} ms; reconnecting`);
      this._lastError = new Error('The HyperDeck stopped responding');
      this._socket?.destroy();
    }, cmd.timeout);
    this._lastActivity = Date.now();
    this._socket.write(cmd.payload);
  }

  _startPing() {
    this._clearTimer('ping');
    const { pingInterval } = this.options;
    if (!pingInterval) return;
    this._lastActivity = Date.now();
    this._timers.ping = setInterval(() => {
      if (!this.connected) return;
      if (this._inflight || this._queue.length) return; // traffic already flowing
      if (Date.now() - this._lastActivity < pingInterval) return;
      this.send('ping').catch(() => {
        /* timeouts are handled by the queue */
      });
    }, Math.max(250, Math.floor(pingInterval / 2)));
  }

  /** Reject every pending command. */
  _teardown(err) {
    this._clearTimer('connect');
    this._clearTimer('ping');
    if (this._inflight) {
      clearTimeout(this._inflight.timer);
      this._inflight.reject(err);
      this._inflight = null;
    }
    const queued = this._queue.splice(0);
    for (const cmd of queued) cmd.reject(err);
  }

  _onClose(socket) {
    if (socket !== this._socket) return;
    this._socket = null;
    const wasConnected = this.connected;
    const reason = this._lastError instanceof HyperDeckError
      ? this._lastError.message
      : describeSocketError(this._lastError, this.options.host, this.options.port);

    this._teardown(new NotConnectedError(`Connection lost: ${reason}`));
    this._info = wasConnected ? this._info : null;

    if (!this._wanted) {
      this._setState(ConnectionState.IDLE);
      return;
    }

    if (this._reconnectNow) {
      this._reconnectNow = false;
      this._open();
      return;
    }

    const delays = this.options.reconnectDelays;
    const delay = delays[Math.min(this._attempt, delays.length - 1)];
    this._attempt += 1;
    this._log(wasConnected ? 'warn' : 'info', `${wasConnected ? 'Connection lost' : 'Could not connect'}: ${reason}. Retrying in ${delay} ms`);
    this._setState(ConnectionState.WAITING, { error: reason, retryInMs: delay });
    this._clearTimer('reconnect');
    this._timers.reconnect = setTimeout(() => {
      this._timers.reconnect = null;
      this._open();
    }, delay);
  }
}

module.exports = { HyperDeckClient, ConnectionState, NotConnectedError };
