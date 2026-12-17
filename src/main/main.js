'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain, Menu, shell, dialog, screen, session } = require('electron');
const log = require('electron-log/main');
const { DeckController } = require('./controller');
const { SettingsStore, SettingsError, CATEGORY_COLORS, FRAME_RATES } = require('./settings');
const { discoverHyperDecks } = require('./discovery');

// -----------------------------------------------------------------------------
// Logging: to a rotating file in the user's log folder, and to the console.
// -----------------------------------------------------------------------------
log.transports.file.level = 'info';
log.transports.file.maxSize = 5 * 1024 * 1024;
log.transports.console.level = process.argv.includes('--dev') ? 'debug' : 'info';
const writeLog = (level, msg) => (log[level] || log.info)(msg);

process.on('uncaughtException', (err) => log.error('Uncaught exception:', err));
process.on('unhandledRejection', (err) => log.error('Unhandled rejection:', err));

const isDev = process.argv.includes('--dev') || !app.isPackaged;

// Allow tests to isolate their data folder.
if (process.env.HYPERDECK_CONTROLLER_USER_DATA) {
  app.setPath('userData', process.env.HYPERDECK_CONTROLLER_USER_DATA);
}

// Only one copy of the app: a second launch focuses the existing window
// (two controllers fighting over one deck is never what you want).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}

function start() {
  /** @type {BrowserWindow|null} */
  let mainWindow = null;
  let settings;
  const settingsStore = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'), { log: writeLog });
  const controller = new DeckController();

  controller.on('log', (level, msg) => writeLog(level === 'debug' ? 'debug' : level, `[deck] ${msg}`));
  controller.on('state', (state) => send('deck:state', state));
  controller.on('timing', (timing) => send('deck:timing', timing));

  function send(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(channel, payload);
    }
  }

  // ---------------------------------------------------------------------------
  // Window
  // ---------------------------------------------------------------------------

  function boundsAreVisible(b) {
    return screen.getAllDisplays().some(({ workArea: d }) => (
      b.x + 100 < d.x + d.width && b.x + b.width - 100 > d.x && b.y >= d.y - 10 && b.y + 50 < d.y + d.height
    ));
  }

  function createWindow() {
    const saved = settings.window;
    const bounds = saved.bounds && boundsAreVisible(saved.bounds) ? saved.bounds : { width: 1280, height: 860 };

    mainWindow = new BrowserWindow({
      ...bounds,
      minWidth: 760,
      minHeight: 520,
      show: false,
      backgroundColor: '#15181c',
      title: 'HyperDeck Controller',
      icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon.png'),
      alwaysOnTop: saved.alwaysOnTop,
      autoHideMenuBar: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        devTools: true,
      },
    });

    if (saved.maximized) mainWindow.maximize();
    mainWindow.once('ready-to-show', () => mainWindow?.show());

    // Lock the window to our own page.
    mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });

    // If the page ever crashes, bring it back rather than leaving a blank window.
    mainWindow.webContents.on('render-process-gone', (_e, details) => {
      log.error('Renderer process gone:', details);
      if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
        setTimeout(() => mainWindow?.webContents.reload(), 500);
      }
    });
    mainWindow.on('unresponsive', () => log.warn('Window became unresponsive'));

    const saveBounds = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const maximized = mainWindow.isMaximized();
      const win = { ...settings.window, maximized };
      if (!maximized && !mainWindow.isMinimized() && !mainWindow.isFullScreen()) win.bounds = mainWindow.getBounds();
      settings = { ...settings, window: win };
      settingsStore.updateLater({ window: win });
    };
    mainWindow.on('resize', saveBounds);
    mainWindow.on('move', saveBounds);
    mainWindow.on('maximize', saveBounds);
    mainWindow.on('unmaximize', saveBounds);
    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  }

  // ---------------------------------------------------------------------------
  // Menu
  // ---------------------------------------------------------------------------

  function buildMenu() {
    const isMac = process.platform === 'darwin';
    const ui = (action) => () => send('ui:action', action);
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const template = [
      ...(isMac ? [{ role: 'appMenu' }] : []),
      {
        label: 'File',
        submenu: [
          { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: ui('open-settings') },
          { type: 'separator' },
          isMac ? { role: 'close' } : { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
      {
        label: 'Deck',
        submenu: [
          { label: 'Play', click: () => controller.play().catch(reportError) },
          { label: 'Stop', click: () => controller.stop().catch(reportError) },
          { label: 'Go to Clip Start', click: () => controller.goToStart().catch(reportError) },
          { type: 'separator' },
          { label: 'Reload Clips', accelerator: 'F5', click: () => controller.refreshClips().catch(reportError) },
          { label: 'Reconnect', accelerator: 'CmdOrCtrl+Shift+R', click: () => controller.reconnect() },
        ],
      },
      {
        label: 'View',
        submenu: [
          {
            label: 'Always on Top',
            type: 'checkbox',
            checked: settings.window.alwaysOnTop,
            click: (item) => {
              mainWindow?.setAlwaysOnTop(item.checked);
              settings = settingsStore.update({ window: { ...settings.window, alwaysOnTop: item.checked } });
            },
          },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
          ...(isDev ? [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] : []),
        ],
      },
      {
        role: 'help',
        submenu: [
          { label: 'Keyboard Shortcuts', accelerator: 'F1', click: ui('open-shortcuts') },
          { type: 'separator' },
          { label: 'Open Log Folder', click: () => shell.showItemInFolder(log.transports.file.getFile().path) },
          { label: 'Open Settings Folder', click: () => shell.openPath(app.getPath('userData')) },
          ...(isDev ? [] : [{ label: 'Toggle Developer Tools', accelerator: 'CmdOrCtrl+Alt+I', click: () => mainWindow?.webContents.toggleDevTools() }]),
          { type: 'separator' },
          {
            label: 'About HyperDeck Controller',
            click: () => dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About',
              message: `HyperDeck Controller ${app.getVersion()}`,
              detail: `Made by Lustre Digital.\n\nElectron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
            }),
          },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  function reportError(err) {
    log.warn(`Command failed: ${err.message}`);
    send('ui:error', err.message);
  }

  // ---------------------------------------------------------------------------
  // IPC (everything coming from the page is validated here)
  // ---------------------------------------------------------------------------

  /** Wrap a handler so errors reach the page as { ok: false, error } instead of throwing. */
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!mainWindow || event.sender !== mainWindow.webContents) return { ok: false, error: 'Unknown sender' };
      try {
        return { ok: true, value: await fn(...args) };
      } catch (err) {
        if (!(err instanceof SettingsError)) log.warn(`${channel} failed: ${err.message}`);
        return { ok: false, error: err.message, field: err.field };
      }
    });
  };

  function registerIpc() {
    handle('deck:get-state', () => controller.getState());
    handle('deck:play', () => controller.play());
    handle('deck:stop', () => controller.stop());
    handle('deck:go-to-start', () => controller.goToStart());
    handle('deck:load-clip', (id) => controller.loadClip(id));
    handle('deck:refresh-clips', () => controller.refreshClips());
    handle('deck:reconnect', () => controller.reconnect());

    handle('settings:get', () => ({
      settings: settingsStore.get(),
      options: { colors: CATEGORY_COLORS, frameRates: FRAME_RATES },
    }));
    handle('settings:save', (partial) => {
      if (!partial || typeof partial !== 'object') throw new Error('Invalid settings');
      // The page may only change these keys.
      const allowed = ['host', 'port', 'frameRate', 'warnSeconds', 'categories', 'otherCategoryColor'];
      const clean = Object.fromEntries(Object.entries(partial).filter(([k]) => allowed.includes(k)));
      settings = settingsStore.update(clean);
      controller.configure(settings);
      send('settings:changed', settings);
      return settings;
    });
    handle('discovery:scan', () => discoverHyperDecks({ log: writeLog }));
    handle('app:info', () => ({
      version: app.getVersion(),
      platform: process.platform,
    }));
    handle('app:open-external', (url) => {
      if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new Error('Only https links can be opened');
      return shell.openExternal(url);
    });
  }

  // ---------------------------------------------------------------------------
  // App lifecycle
  // ---------------------------------------------------------------------------

  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    log.info(`HyperDeck Controller ${app.getVersion()} starting (Electron ${process.versions.electron}, ${process.platform})`);

    // The page needs no browser permissions (camera, notifications, …).
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

    settings = settingsStore.load();
    registerIpc();
    buildMenu();
    createWindow();
    controller.configure(settings);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((err) => {
    log.error('Failed to start:', err);
    dialog.showErrorBox('HyperDeck Controller could not start', String(err?.stack || err));
    app.exit(1);
  });

  app.on('window-all-closed', () => {
    // A playout tool should fully quit when its window is closed, on every platform.
    app.quit();
  });

  app.on('before-quit', () => {
    settingsStore.flush();
    controller.dispose();
  });

  // Refuse anything trying to create extra web contents / webviews.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (e) => e.preventDefault());
  });
}
