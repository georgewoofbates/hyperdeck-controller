'use strict';

/**
 * Renderer: draws state pushed from the main process and forwards user
 * actions to it. Holds no connection logic of its own.
 */
(() => {
  const api = window.hyperdeck;
  const $ = (id) => document.getElementById(id);

  const el = {
    body: document.body,
    pill: $('connectionPill'),
    pillText: $('connectionText'),
    settingsButton: $('settingsButton'),
    play: $('playButton'),
    stop: $('stopButton'),
    start: $('startButton'),
    status: $('transportStatus'),
    currentClip: $('currentClip'),
    timecode: $('timecode'),
    remaining: $('remaining'),
    remainingBox: $('remaining').closest('.readout'),
    frameRate: $('frameRate'),
    progress: $('progressBar'),
    search: $('searchInput'),
    searchLabel: $('searchInput').closest('.search'),
    clearSearch: $('clearSearch'),
    clipCount: $('clipCount'),
    expandAll: $('expandAll'),
    collapseAll: $('collapseAll'),
    reloadClips: $('reloadClips'),
    banner: $('banner'),
    bannerTitle: $('bannerTitle'),
    bannerText: $('bannerText'),
    bannerRetry: $('bannerRetry'),
    bannerSettings: $('bannerSettings'),
    clipArea: $('clipArea'),
    toasts: $('toasts'),
    version: $('appVersion'),
    credit: $('creditLink'),
    settingsDialog: $('settingsDialog'),
    settingsForm: $('settingsForm'),
    settingsError: $('settingsError'),
    categoryRows: $('categoryRows'),
    addCategory: $('addCategory'),
    discoverButton: $('discoverButton'),
    discoverStatus: $('discoverStatus'),
    discoverResults: $('discoverResults'),
    shortcutsDialog: $('shortcutsDialog'),
  };

  /** Latest state from the main process. */
  let state = null;
  let settings = null;
  let settingsOptions = { colors: [], frameRates: [] };
  let lastClipsKey = '';
  let selectedIndex = 0;
  let retryTimer = null;
  const collapsed = loadCollapsed();

  // ---------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------

  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k === 'dataset') {
        for (const [dk, dv] of Object.entries(v)) if (dv !== undefined && dv !== null) node.dataset[dk] = dv;
      }
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function toast(message, kind = 'error', ms = 5000) {
    const t = h('div', { class: `toast toast--${kind}`, role: kind === 'error' ? 'alert' : 'status', text: message });
    el.toasts.append(t);
    while (el.toasts.children.length > 4) el.toasts.firstChild.remove();
    setTimeout(() => t.remove(), ms);
  }

  /** Call the main process; show a toast if it fails. */
  async function call(fn, ...args) {
    try {
      const res = await fn(...args);
      if (!res.ok) {
        toast(res.error || 'Something went wrong');
        return null;
      }
      return res;
    } catch (err) {
      toast(err.message || String(err));
      return null;
    }
  }

  function loadCollapsed() {
    try {
      return new Set(JSON.parse(localStorage.getItem('collapsedGroups') || '[]'));
    } catch {
      return new Set();
    }
  }
  function saveCollapsed() {
    try {
      localStorage.setItem('collapsedGroups', JSON.stringify([...collapsed]));
    } catch {
      /* storage full or disabled: not important */
    }
  }

  function categoryOf(clip) {
    const cats = settings?.categories || [];
    if (clip.category >= 0 && cats[clip.category]) return cats[clip.category];
    return { name: 'Other', color: settings?.otherCategoryColor || 'green' };
  }

  function stripExtension(name) {
    return name.replace(/\.(mov|mp4|mxf|avi|mkv|m4v|dnxhd|braw)$/i, '');
  }

  const isConnected = () => state?.connection.status === 'connected';
  const isPlaying = () => ['play', 'forward', 'shuttle'].includes(state?.transport.status);

  // ---------------------------------------------------------------------------
  // transport actions
  // ---------------------------------------------------------------------------

  async function transport(button, fn) {
    button?.classList.add('is-busy');
    try {
      await call(fn);
    } finally {
      button?.classList.remove('is-busy');
    }
  }
  const play = () => transport(el.play, api.play);
  const stop = () => transport(el.stop, api.stop);
  const goToStart = () => transport(el.start, api.goToStart);

  async function loadClip(id, card) {
    card?.classList.add('is-pending');
    try {
      await call(api.loadClip, id);
    } finally {
      card?.classList.remove('is-pending');
    }
  }

  // Buttons should not keep focus after a mouse click, so Space never
  // re-triggers the last button pressed.
  for (const b of [el.play, el.stop, el.start]) {
    b.addEventListener('pointerup', () => b.blur());
  }
  el.play.addEventListener('click', play);
  el.stop.addEventListener('click', stop);
  el.start.addEventListener('click', goToStart);
  el.reloadClips.addEventListener('click', async () => {
    const res = await call(api.refreshClips);
    if (res) toast('Clip list reloaded', 'info', 2000);
  });

  // ---------------------------------------------------------------------------
  // rendering: connection
  // ---------------------------------------------------------------------------

  function renderConnection() {
    const c = state.connection;
    el.pill.dataset.status = c.status === 'idle' ? 'waiting' : c.status;
    el.body.classList.toggle('is-offline', c.status !== 'connected');
    clearInterval(retryTimer);
    retryTimer = null;

    let text;
    let title = '';
    switch (c.status) {
      case 'unconfigured':
        text = 'Not set up: click to choose your HyperDeck';
        break;
      case 'connecting':
        text = `Connecting to ${c.host}…`;
        title = c.error || '';
        break;
      case 'connected': {
        const model = c.device?.model || 'HyperDeck';
        text = `${model} · ${c.host}`;
        title = [
          c.device?.softwareVersion && `Firmware ${c.device.softwareVersion}`,
          c.device?.protocolVersion && `Protocol ${c.device.protocolVersion}`,
          c.timecodeSource === 'polling' && 'Timecode by polling',
        ].filter(Boolean).join(' · ');
        break;
      }
      default: {
        const until = Date.now() + (c.retryInMs || 0);
        const update = () => {
          const secs = Math.max(0, Math.ceil((until - Date.now()) / 1000));
          el.pillText.textContent = secs > 0 ? `Disconnected · retrying in ${secs}s` : 'Disconnected · retrying…';
        };
        text = null;
        update();
        retryTimer = setInterval(update, 500);
        title = `${c.error || 'Disconnected'}\nClick to retry now`;
      }
    }
    if (text !== null) el.pillText.textContent = text;
    el.pill.title = title;

    // Banner with details when not connected.
    if (c.status === 'unconfigured') {
      showBanner('info', 'Welcome!', 'Enter the IP address of your HyperDeck to get started.', false);
    } else if (c.status === 'waiting' || (c.status === 'connecting' && c.error)) {
      showBanner('error', `Can't reach the HyperDeck at ${c.host}`, c.error || 'Trying to reconnect…', true);
    } else {
      el.banner.hidden = true;
    }
  }

  function showBanner(kind, title, text, retry) {
    el.banner.dataset.kind = kind;
    el.bannerTitle.textContent = title;
    el.bannerText.textContent = text;
    el.bannerRetry.hidden = !retry;
    el.banner.hidden = false;
  }

  el.pill.addEventListener('click', () => {
    const s = state?.connection.status;
    if (s === 'unconfigured') openSettings();
    else if (s === 'connected') toast(el.pill.title || 'Connected', 'info', 3000);
    else call(api.reconnect);
  });
  el.bannerRetry.addEventListener('click', () => call(api.reconnect));
  el.bannerSettings.addEventListener('click', () => openSettings());
  el.settingsButton.addEventListener('click', () => openSettings());

  // ---------------------------------------------------------------------------
  // rendering: transport + timing
  // ---------------------------------------------------------------------------

  function renderTransport() {
    const t = state.transport;
    const status = t.status || 'none';
    el.status.dataset.status = status;
    const labels = { play: 'Playing', stopped: 'Stopped', preview: 'Preview', record: 'Recording', forward: 'Playing', rewind: 'Rewind', jog: 'Jog', shuttle: 'Shuttle' };
    el.status.textContent = isConnected() ? (labels[status] || status) : 'Offline';

    const clip = state.clips.find((c) => c.id === t.clipId);
    el.currentClip.textContent = clip ? stripExtension(clip.name) : (t.clipId ? `Clip ${t.clipId}` : '—');
    el.currentClip.title = clip ? clip.name : '';

    const fr = state.frameRate;
    const fpsText = `${Number.isInteger(fr.fps) ? fr.fps : fr.fps.toFixed(2)} fps`;
    el.frameRate.textContent = fr.source === 'default' ? `${fpsText} (assumed)` : fpsText;
    el.frameRate.title = { deck: 'Frame rate reported by the deck', settings: 'Frame rate set in Settings', default: 'Deck has not reported a frame rate; assuming 25' }[fr.source];

    // Highlight the loaded clip in the list.
    for (const card of el.clipArea.querySelectorAll('.clip')) updateCardState(card);
    renderTiming(state.timing);
  }

  function renderTiming(timing) {
    if (!state) return;
    const online = isConnected();
    el.timecode.textContent = online && timing.timecode ? timing.timecode : '--:--:--:--';
    el.remaining.textContent = online && timing.remaining ? timing.remaining : '--:--:--:--';
    el.remainingBox.classList.toggle('is-warn', online && Boolean(timing.warn));
    el.remainingBox.classList.toggle('is-playing', isPlaying());
    el.progress.style.width = online && timing.progress != null ? `${(timing.progress * 100).toFixed(2)}%` : '0%';
    el.progress.classList.toggle('is-warn', online && Boolean(timing.warn));
  }

  // ---------------------------------------------------------------------------
  // rendering: clips
  // ---------------------------------------------------------------------------

  function updateCardState(card) {
    const id = Number(card.dataset.id);
    const current = state && state.transport.clipId === id;
    card.classList.toggle('is-current', current);
    card.classList.toggle('is-playing', current && isPlaying());
    const label = card.querySelector('.clip__state');
    if (label) label.textContent = current ? (isPlaying() ? 'PLAYING' : 'LOADED') : '';
  }

  function clipCard(clip, { showTag = false, index } = {}) {
    const cat = categoryOf(clip);
    const card = h(
      'button',
      {
        class: 'clip',
        type: 'button',
        title: `${clip.name}\nClick to load`,
        dataset: { id: clip.id, color: cat.color, index },
        onclick: () => loadClip(clip.id, card),
        onpointerup: () => card.blur(),
      },
      h('span', { class: 'clip__name', text: stripExtension(clip.name) }),
      h(
        'span',
        { class: 'clip__meta' },
        h('span', { text: clip.duration || '' }),
        showTag ? h('span', { class: 'tag tag--small', dataset: { color: cat.color }, text: cat.name }) : null,
        h('span', { class: 'clip__state' }),
      ),
    );
    updateCardState(card);
    return card;
  }

  function emptyState(title, text, action) {
    return h('div', { class: 'empty' }, h('h3', { text: title }), h('p', { text }), action || null);
  }

  function renderClips(force = false) {
    if (!state) return;
    const query = el.search.value.trim().toUpperCase();
    const key = JSON.stringify([state.clips, state.clipsLoaded, state.connection.status, settings?.categories, settings?.otherCategoryColor, query]);
    if (!force && key === lastClipsKey) return;
    const scroll = el.clipArea.scrollTop;
    lastClipsKey = key;
    el.clipArea.replaceChildren();

    const clips = state.clips;
    el.clipCount.textContent = state.clipsLoaded ? `${clips.length} clip${clips.length === 1 ? '' : 's'}` : '';
    const searching = query.length > 0;
    el.expandAll.hidden = searching;
    el.collapseAll.hidden = searching;

    if (!state.clipsLoaded) {
      if (state.connection.status === 'unconfigured') {
        el.clipArea.append(emptyState('No HyperDeck selected', 'Open Settings and enter the IP address of your HyperDeck.',
          h('button', { class: 'btn btn--primary', type: 'button', text: 'Open settings', onclick: () => openSettings() })));
      } else if (state.connection.status === 'connected' || state.connection.status === 'connecting') {
        el.clipArea.append(emptyState('Loading clips…', 'Fetching the clip list from the HyperDeck.'));
      } else {
        el.clipArea.append(emptyState('Waiting for the HyperDeck', 'Clips will appear as soon as the deck is reachable.'));
      }
      return;
    }
    if (clips.length === 0) {
      el.clipArea.append(emptyState('No clips on the timeline', 'Add clips to the HyperDeck’s disk, then press Reload clips.'));
      return;
    }

    if (searching) {
      const terms = query.split(/\s+/).filter(Boolean);
      const results = clips.filter((c) => {
        const hay = `${c.name} ${categoryOf(c).name}`.toUpperCase();
        return terms.every((t) => hay.includes(t));
      });
      selectedIndex = Math.min(selectedIndex, Math.max(0, results.length - 1));
      if (results.length === 0) {
        el.clipArea.append(emptyState('No matching clips', `Nothing matches “${el.search.value.trim()}”.`));
        return;
      }
      el.clipArea.append(
        h('div', { class: 'results-title', text: `${results.length} match${results.length === 1 ? '' : 'es'} · ↑↓ to choose, Enter to load` }),
        h('div', { class: 'results' }, results.map((c, i) => clipCard(c, { showTag: true, index: i }))),
      );
      highlightSelection();
      return;
    }

    // Grouped view in the order categories are defined, "Other" last.
    const cats = settings?.categories || [];
    const groups = [...cats.map((c, i) => ({ ...c, index: i })), { name: 'Other', color: settings?.otherCategoryColor || 'green', index: -1 }];
    for (const g of groups) {
      const members = clips.filter((c) => (g.index === -1 ? !(c.category >= 0 && c.category < cats.length) : c.category === g.index));
      if (members.length === 0) continue;
      const isCollapsed = collapsed.has(g.name);
      const section = h('section', { class: `group${isCollapsed ? ' is-collapsed' : ''}` });
      const header = h(
        'button',
        {
          class: 'group__header',
          type: 'button',
          'aria-expanded': String(!isCollapsed),
          onclick: () => {
            const now = !section.classList.toggle('is-collapsed');
            header.setAttribute('aria-expanded', String(now));
            if (now) collapsed.delete(g.name);
            else collapsed.add(g.name);
            saveCollapsed();
          },
        },
        chevron(),
        h('span', { class: 'tag', dataset: { color: g.color }, text: g.name }),
        h('span', { class: 'group__count', text: `${members.length} clip${members.length === 1 ? '' : 's'}` }),
      );
      section.append(header, h('div', { class: 'group__grid' }, members.map((c) => clipCard(c))));
      el.clipArea.append(section);
    }
    el.clipArea.scrollTop = scroll;
  }

  function chevron() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', '#i-chevron');
    svg.append(use);
    return svg;
  }

  function setAllCollapsed(value) {
    const names = [...(settings?.categories || []).map((c) => c.name), 'Other'];
    for (const n of names) {
      if (value) collapsed.add(n);
      else collapsed.delete(n);
    }
    saveCollapsed();
    renderClips(true);
  }
  el.expandAll.addEventListener('click', () => setAllCollapsed(false));
  el.collapseAll.addEventListener('click', () => setAllCollapsed(true));

  // ---------------------------------------------------------------------------
  // search
  // ---------------------------------------------------------------------------

  function highlightSelection() {
    const cards = el.clipArea.querySelectorAll('.results .clip');
    cards.forEach((c, i) => c.classList.toggle('is-selected', i === selectedIndex));
    cards[selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }

  function clearSearch() {
    el.search.value = '';
    onSearchInput();
  }

  function onSearchInput() {
    selectedIndex = 0;
    const has = el.search.value.length > 0;
    el.clearSearch.hidden = !has;
    el.searchLabel.classList.toggle('has-value', has);
    renderClips();
  }

  el.search.addEventListener('input', onSearchInput);
  el.clearSearch.addEventListener('click', () => {
    clearSearch();
    el.search.focus();
  });
  el.search.addEventListener('keydown', (e) => {
    const cards = el.clipArea.querySelectorAll('.results .clip');
    if (e.key === 'Escape') {
      e.preventDefault();
      if (el.search.value) clearSearch();
      else el.search.blur();
    } else if (e.key === 'ArrowDown' && cards.length) {
      e.preventDefault();
      selectedIndex = Math.min(cards.length - 1, selectedIndex + 1);
      highlightSelection();
    } else if (e.key === 'ArrowUp' && cards.length) {
      e.preventDefault();
      selectedIndex = Math.max(0, selectedIndex - 1);
      highlightSelection();
    } else if (e.key === 'Enter' && cards.length) {
      e.preventDefault();
      const card = cards[selectedIndex];
      loadClip(Number(card.dataset.id), card);
      el.search.blur(); // so the transport keys work straight away
    }
  });

  // ---------------------------------------------------------------------------
  // keyboard shortcuts
  // ---------------------------------------------------------------------------

  const isTyping = (t) => t instanceof HTMLElement && (t.isContentEditable || t.matches('input, textarea, select'));
  const anyDialogOpen = () => el.settingsDialog.open || el.shortcutsDialog.open;

  document.addEventListener('keydown', (e) => {
    if (anyDialogOpen()) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      el.search.focus();
      el.search.select();
      return;
    }
    if (isTyping(e.target) || mod || e.altKey) return;

    const key = e.key.toLowerCase();
    const actions = { ' ': play, l: play, k: stop, q: goToStart };
    if (actions[key]) {
      e.preventDefault(); // stop Space from also "clicking" a focused button or scrolling
      if (!e.repeat) actions[key]();
    } else if (e.key === '/') {
      e.preventDefault();
      el.search.focus();
    } else if (e.key === 'Escape' && el.search.value) {
      clearSearch();
    }
  });
  // Space activates focused buttons on key *up*; swallow that too.
  document.addEventListener('keyup', (e) => {
    if (e.key === ' ' && !isTyping(e.target) && !anyDialogOpen()) e.preventDefault();
  });

  // ---------------------------------------------------------------------------
  // settings dialog
  // ---------------------------------------------------------------------------

  const form = el.settingsForm;
  const colorLabel = (c) => c.charAt(0).toUpperCase() + c.slice(1);

  function colorSelect(value, name) {
    const select = h('select', { name, 'aria-label': 'Colour' }, settingsOptions.colors.map((c) => h('option', { value: c, text: colorLabel(c) })));
    select.value = value;
    select.dataset.color = value;
    select.addEventListener('change', () => {
      select.dataset.color = select.value;
    });
    return select;
  }

  function categoryRow(cat = { name: '', keywords: [], color: settingsOptions.colors[0] }) {
    const row = h('div', { class: 'cat-row' },
      h('input', { type: 'text', name: 'catName', value: cat.name, placeholder: 'e.g. Promos', 'aria-label': 'Category name', maxlength: 40 }),
      h('input', { type: 'text', name: 'catKeywords', value: cat.keywords.join(', '), placeholder: 'e.g. PROMO, STING', 'aria-label': 'Keywords' }),
      colorSelect(cat.color, 'catColor'),
      h('div', { class: 'cat-row__actions' },
        h('button', { class: 'icon-button', type: 'button', title: 'Move up', text: '↑', onclick: () => row.previousElementSibling?.before(row) }),
        h('button', { class: 'icon-button', type: 'button', title: 'Move down', text: '↓', onclick: () => row.nextElementSibling?.after(row) }),
        h('button', { class: 'icon-button', type: 'button', title: 'Remove', text: '✕', onclick: () => row.remove() }),
      ),
    );
    return row;
  }

  async function openSettings() {
    if (el.settingsDialog.open) return;
    const res = await call(api.getSettings);
    if (!res) return;
    settings = res.value.settings;
    settingsOptions = res.value.options;
    const s = settings;

    form.host.value = s.host;
    form.port.value = s.port;
    form.frameRate.replaceChildren(
      h('option', { value: 'auto', text: 'Automatic (from the deck)' }),
      ...settingsOptions.frameRates.map((r) => h('option', { value: String(r), text: `${r} fps` })),
    );
    form.frameRate.value = String(s.frameRate);
    form.warnSeconds.value = s.warnSeconds;
    form.otherCategoryColor.replaceChildren(...settingsOptions.colors.map((c) => h('option', { value: c, text: colorLabel(c) })));
    form.otherCategoryColor.value = s.otherCategoryColor;
    form.otherCategoryColor.dataset.color = s.otherCategoryColor;
    form.otherCategoryColor.onchange = () => {
      form.otherCategoryColor.dataset.color = form.otherCategoryColor.value;
    };
    el.categoryRows.replaceChildren(...s.categories.map((c) => categoryRow(c)));
    el.discoverResults.replaceChildren();
    el.discoverStatus.textContent = '';
    setFormError(null);

    el.settingsDialog.showModal();
    if (!s.host) form.host.focus();
  }

  function setFormError(message, field) {
    for (const i of form.querySelectorAll('.is-invalid')) i.classList.remove('is-invalid');
    el.settingsError.hidden = !message;
    el.settingsError.textContent = message || '';
    if (field && form[field] && !(form[field] instanceof RadioNodeList)) {
      form[field].classList.add('is-invalid');
      form[field].focus();
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const categories = [...el.categoryRows.querySelectorAll('.cat-row')].map((row) => ({
      name: row.querySelector('[name="catName"]').value,
      keywords: row.querySelector('[name="catKeywords"]').value,
      color: row.querySelector('[name="catColor"]').value,
    }));
    const payload = {
      host: form.host.value,
      port: form.port.value,
      frameRate: form.frameRate.value === 'auto' ? 'auto' : Number(form.frameRate.value),
      warnSeconds: form.warnSeconds.value,
      categories,
      otherCategoryColor: form.otherCategoryColor.value,
    };
    let res;
    try {
      res = await api.saveSettings(payload);
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    if (!res.ok) {
      setFormError(res.error, res.field);
      return;
    }
    settings = res.value;
    el.settingsDialog.close();
    renderClips(true);
  });

  el.addCategory.addEventListener('click', () => {
    const row = categoryRow({ name: '', keywords: [], color: settingsOptions.colors[el.categoryRows.children.length % settingsOptions.colors.length] });
    el.categoryRows.append(row);
    row.querySelector('input').focus();
  });

  el.discoverButton.addEventListener('click', async () => {
    el.discoverButton.disabled = true;
    el.discoverStatus.textContent = 'Searching…';
    el.discoverResults.replaceChildren();
    const res = await call(api.discover);
    el.discoverButton.disabled = false;
    const found = res?.value || [];
    el.discoverStatus.textContent = found.length
      ? `Found ${found.length}:`
      : 'None found. Your network may block discovery; enter the IP address shown on the deck (Setup → Network).';
    el.discoverResults.replaceChildren(...found.map((d) => h('li', {},
      h('span', {}, h('strong', { text: d.name }), ` · ${d.host}${d.port !== 9993 ? `:${d.port}` : ''}`),
      h('button', {
        class: 'btn',
        type: 'button',
        text: 'Use this one',
        onclick: () => {
          form.host.value = d.host;
          form.port.value = d.port;
        },
      }),
    )));
  });

  for (const dialog of [el.settingsDialog, el.shortcutsDialog]) {
    dialog.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) dialog.close();
      else if (e.target === dialog) dialog.close(); // backdrop click
    });
  }

  // ---------------------------------------------------------------------------
  // wiring to the main process
  // ---------------------------------------------------------------------------

  function applyState(next) {
    state = next;
    renderConnection();
    renderClips();
    renderTransport();
  }

  api.onState(applyState);
  api.onTiming((timing) => {
    if (!state) return;
    state.timing = timing;
    renderTiming(timing);
  });
  api.onSettingsChanged((s) => {
    settings = s;
    renderClips(true);
  });
  api.onError((message) => toast(message));
  api.onAction((action) => {
    if (action === 'open-settings') openSettings();
    else if (action === 'open-shortcuts' && !el.shortcutsDialog.open) el.shortcutsDialog.showModal();
  });

  el.credit.addEventListener('click', (e) => {
    e.preventDefault();
    call(api.openExternal, el.credit.href);
  });

  async function init() {
    const [info, s, st] = await Promise.all([call(api.appInfo), call(api.getSettings), call(api.getState)]);
    if (info) el.version.textContent = `v${info.value.version}`;
    if (s) {
      settings = s.value.settings;
      settingsOptions = s.value.options;
    }
    if (st) applyState(st.value);
    if (settings && !settings.host) openSettings();
  }

  init();
})();
