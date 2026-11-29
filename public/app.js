// Mix Assistant web app: console-style channel strips. Talks to the booth bridge over a WebSocket.

const $ = (sel) => document.querySelector(sel);
const NEG_INF = -999; // how the bridge encodes -Infinity in JSON
const CAP_H = 34; // must match .cap height in style.css
const SCALE = [10, 5, 0, -5, -10, -20, -30, -50];

let ws;
let latest = null;
const strips = new Map(); // key -> parts
const busy = new Set(); // controls being touched: incoming updates don't move them

// ---------- X Air fader law (same as the mixer) ----------
function floatToDb(f) {
  if (f <= 0) return -Infinity;
  if (f >= 0.5) return f * 40 - 30;
  if (f >= 0.25) return f * 80 - 50;
  if (f >= 0.0625) return f * 160 - 70;
  return f * 480 - 90;
}
function dbToFloat(db) {
  if (db <= -90) return 0;
  if (db >= -10) return (db + 30) / 40;
  if (db >= -30) return (db + 50) / 80;
  if (db >= -60) return (db + 70) / 160;
  return (db + 90) / 480;
}
function fmtDb(db) {
  if (db === NEG_INF || db === -Infinity || db <= -89.5) return '-∞';
  const r = Math.round(db * 10) / 10;
  if (r === 0) return '0.0';
  return `${r > 0 ? '+' : ''}${r.toFixed(1)}`;
}
const meterPct = (db) => Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
const posCss = (pos) => `calc(${pos} * (100% - ${CAP_H}px) + ${CAP_H / 2}px)`;

// ---------- plumbing ----------
function send(cmd) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(cmd));
}
// Lost the booth Mac: say so across the whole screen and pause every control, so nobody taps a
// button (Hands off included) that silently goes nowhere. The Mac sends updates ten times a second,
// so a few seconds of nothing means the link is gone even if the connection never closed.
let lastHeard = 0;
function macLost(lost) {
  document.body.classList.toggle('mac-lost', lost);
  $('#macLost').hidden = !lost;
}
setInterval(() => {
  if (!ws || ws.readyState !== 1 || !latest) return;
  if (Date.now() - lastHeard > 4000) {
    macLost(true);
    try {
      ws.close(); // onclose reconnects
    } catch {
      /* already closing */
    }
  }
}, 1000);
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onmessage = (e) => {
    lastHeard = Date.now();
    const msg = JSON.parse(e.data);
    if (msg.type === 'auth-required') {
      const saved = loadPin() ?? linkPin;
      if (saved) send({ type: 'auth', pin: saved });
      else showAuth('');
      return;
    }
    if (msg.type === 'auth-failed') {
      savePin(null);
      linkPin = null; // a stale PIN in a saved home-screen link would otherwise use up the tries on every reconnect
      showAuth(msg.retryIn ? `Too many tries. Wait ${msg.retryIn} seconds, then try again.` : "That PIN didn't match. Check the booth Mac and try again.");
      return;
    }
    if (msg.type === 'hello') {
      if (pendingPin) savePin(pendingPin);
      pendingPin = null;
      $('#auth').hidden = true;
      return;
    }
    if (msg.type !== 'state') return;
    macLost(false);
    latest = msg;
    render(latest);
  };
  ws.onclose = () => {
    if (latest) macLost(true);
    setPill($('#conn'), 'danger', 'Bridge offline — retrying…');
    setTimeout(connect, 1500);
  };
}
// ---------- PIN ----------
let pendingPin = null;
function loadPin() {
  try {
    return localStorage.getItem('mixPin');
  } catch {
    return null;
  }
}
function savePin(pin) {
  try {
    if (pin) localStorage.setItem('mixPin', pin);
    else localStorage.removeItem('mixPin');
  } catch {
    /* private browsing: PIN just won't be remembered */
  }
}
// Opened from the QR code on the booth Mac: the link carries the PIN. It stays in the address on
// purpose, so "Add to Home Screen" saves it and the home-screen icon signs in by itself every week.
// (On iPads, home-screen apps don't share storage with Safari, so the link is what carries it over.)
const standalone = window.navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches;
let linkPin = null;
{
  const m = location.hash.match(/(?:^#|&)pin=(\d{4,12})(?:&|$)/);
  if (m) {
    linkPin = m[1];
    savePin(linkPin);
  }
}
function showAuth(message) {
  $('#auth').hidden = false;
  $('#authMsg').textContent = message;
  $('#pinInput').value = '';
  $('#pinInput').focus();
}
$('#authForm').addEventListener('submit', (e) => {
  e.preventDefault();
  pendingPin = $('#pinInput').value.trim();
  if (!pendingPin) return;
  if (ws?.readyState !== 1) {
    $('#authMsg').textContent = "Can't reach the booth Mac yet. Check this device is on the same Wi-Fi; it will keep trying.";
    return;
  }
  send({ type: 'auth', pin: pendingPin });
});

function setPill(el, kind, text) {
  el.className = `pill pill-${kind}`;
  el.textContent = text;
}
/** A line icon from the sprite in index.html. */
function ic(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ic');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function el(tag, attrs = {}, children = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else n.setAttribute(k, v);
  }
  for (const c of children) n.append(c);
  return n;
}

// ---------- fader (relative drag: touching never makes it jump) ----------
function makeFader(key, onMove) {
  const cap = el('div', { class: 'cap' });
  const track = el('div', { class: 'track', role: 'slider', 'aria-label': 'Fader' }, [
    el('div', { class: 'unity', style: `bottom:${posCss(0.75)}` }),
    cap,
  ]);
  const scale = el(
    'div',
    { class: 'scale' },
    [...SCALE.map((db) => el('span', { text: db > 0 ? `+${db}` : String(db), style: `bottom:${posCss(dbToFloat(db))}` })),
      el('span', { text: '∞', style: `bottom:${posCss(0)}` })],
  );
  let start = null;
  let pos = 0;
  track.addEventListener('pointerdown', (e) => {
    if (track.classList.contains('disabled')) return;
    track.setPointerCapture(e.pointerId);
    busy.add(key);
    track.classList.add('dragging');
    start = { y: e.clientY, pos, h: track.getBoundingClientRect().height - CAP_H };
  });
  track.addEventListener('pointermove', (e) => {
    if (!start) return;
    const next = Math.min(1, Math.max(0, start.pos + (start.y - e.clientY) / start.h));
    const q = Math.round(next * 1023) / 1023;
    if (q === pos) return;
    pos = q;
    cap.style.setProperty('--pos', pos);
    onMove(pos);
  });
  const end = () => {
    start = null;
    track.classList.remove('dragging');
    setTimeout(() => busy.delete(key), 400);
  };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
  return {
    scale,
    track,
    set(p) {
      if (busy.has(key)) return;
      pos = p;
      cap.style.setProperty('--pos', p);
    },
    get pos() {
      return pos;
    },
  };
}

// ---------- channel strip ----------
function buildStrip(key, { dca = false } = {}) {
  const dot = el('span', { class: 'dot' });
  const label = el('span');
  const lr = dca ? null : el('button', { class: 'key' });
  const readout = el('div', { class: 'readout' });
  const fader = makeFader(key, (pos) => {
    readout.textContent = fmtDb(floatToDb(pos));
    if (dca) send({ type: 'setDcaFader', n: Number(key.slice(4)), value: pos });
    else send({ type: 'setFader', id: key.slice(3), value: pos });
  });
  const meterFill = el('div', { class: 'fill' });
  const area = el('div', { class: 'fader-area' }, [fader.scale, fader.track, ...(dca ? [] : [el('div', { class: 'meter' }, [meterFill])])]);
  const mute = el('button', { class: 'key' }, []);
  const nm = el('div', { class: 'nm' });
  const rl = el('div', { class: 'rl' });
  const scribble = el('button', { class: 'scribble' }, [nm, rl]);
  const root = el('div', { class: 'strip' }, [
    el('div', { class: 'strip-top' }, [label, dca ? el('span') : dot]),
    ...(lr ? [lr] : []),
    area,
    readout,
    mute,
    scribble,
  ]);
  const parts = { root, dot, label, lr, readout, fader, meterFill, mute, nm, rl, scribble };
  strips.set(key, parts);
  (dca ? $('#dcas') : $('#strips')).append(root);

  if (dca) {
    const n = Number(key.slice(4));
    mute.addEventListener('click', () => send({ type: 'setDcaOn', n, on: !latest.dcas.find((d) => d.n === n).on }));
  } else {
    const id = key.slice(3);
    const row = () => latest.inventory.rows.find((r) => r.id === id);
    mute.addEventListener('click', () => send({ type: 'setOn', id, on: !row().on }));
    lr.addEventListener('click', () => !row().locked && send({ type: 'setLr', id, lr: !row().lr }));
    scribble.addEventListener('click', () => openDialog(id));
  }
  return parts;
}

const STATUS = {
  'in-use': ['ok', 'In use: named and has signal.'],
  silent: ['warn', 'Named, but no signal. Check battery, cable or receiver.'],
  'unlabeled-signal': ['warn', 'Signal on a channel with no name. What is it?'],
  unused: ['', 'Unused: no name, no signal.'],
};

function updateChannel(r) {
  const p = strips.get(`ch-${r.id}`) ?? buildStrip(`ch-${r.id}`);
  p.root.classList.toggle('unused', r.status === 'unused');
  p.root.classList.toggle('locked', r.locked);
  p.label.textContent = r.id === 'aux' ? 'AUX' : r.id;
  p.dot.className = `dot ${STATUS[r.status][0]}`;
  p.dot.title = STATUS[r.status][1];

  if (r.locked) {
    p.lr.textContent = 'MON';
    p.lr.className = 'key lock';
    p.lr.title = 'Monitors only: kept out of the main speakers and effects';
  } else {
    p.lr.textContent = 'LR';
    p.lr.className = `key ${r.lr ? 'lr-on' : ''}`;
    p.lr.title = r.lr ? 'Assigned to main speakers' : 'Not in main speakers';
  }
  p.fader.set(r.fader);
  if (!busy.has(`ch-${r.id}`)) p.readout.textContent = fmtDb(r.faderDb);
  p.meterFill.style.height = `${meterPct(r.levelDb)}%`;
  p.mute.textContent = 'MUTE';
  p.mute.className = `key ${r.on ? '' : 'mute-on'}`;
  p.nm.textContent = r.name || (r.id === 'aux' ? 'Aux in' : `Ch ${r.id}`);
  p.rl.textContent = r.role === 'none' ? '—' : r.role === 'unknown' ? '? set role' : r.roleLabel.split(' (')[0];
  p.scribble.className = `scribble g-${r.group}`;
}

function updateDca(d) {
  const p = strips.get(`dca-${d.n}`) ?? buildStrip(`dca-${d.n}`, { dca: true });
  p.label.textContent = `DCA ${d.n}`;
  p.fader.set(d.fader);
  if (!busy.has(`dca-${d.n}`)) p.readout.textContent = fmtDb(d.faderDb);
  p.mute.textContent = 'MUTE';
  p.mute.className = `key ${d.on ? '' : 'mute-on'}`;
  p.nm.textContent = d.name || `DCA ${d.n}`;
  p.rl.textContent = 'Group';
  p.scribble.className = 'scribble g-dca';
}

// ---------- channel dialog ----------
let dlgId = null;
function openDialog(id) {
  dlgId = id;
  const r = latest.inventory.rows.find((x) => x.id === id);
  $('#dlgTitle').textContent = `${r.label}: ${r.name || '(no name)'}`;
  $('#dlgStatus').textContent = `${STATUS[r.status][1]} Currently treated as: ${r.roleLabel}${r.roleSource === 'confirmed' ? ' (confirmed)' : ''}.`;
  const sel = $('#dlgRole');
  sel.replaceChildren(el('option', { value: '', text: 'Auto (from name)' }));
  for (const [k, label] of Object.entries(latest.roles)) if (k !== 'none' && k !== 'unknown') sel.append(el('option', { value: k, text: label }));
  sel.value = r.roleSource === 'confirmed' ? r.role : '';
  $('#dlgLock').hidden = !r.locked;
  $('#stripDialog').showModal();
}
$('#dlgRole').addEventListener('change', (e) => send({ type: 'setRole', id: dlgId, role: e.target.value || null }));
$('#dlgRelease').addEventListener('click', () => {
  send({ type: 'releaseLock', id: dlgId });
  $('#stripDialog').close();
});

// ---------- page ----------
function render(s) {
  const st = s.status;
  document.body.classList.toggle('offline', !st.connected);
  $('#offlineBar').hidden = st.connected || st.searching;
  if (st.searching) {
    $('#offlineBar').hidden = false;
    $('#offlineBar').textContent = `Looking for the mixer. Make sure the ${MIXER()} is on and this Mac is on the same network.`;
  } else $('#offlineBar').textContent = "The mixer isn't connected. Controls are paused until it's back.";
  try {
    if (s.automix) renderAuto(s.automix);
  } catch (err) {
    console.error('renderAuto:', err);
  }
  $('#conn').title = `Mix Assistant ${st.version ?? ''}`;
  const via = st.path && (st.path.kind === 'wifi' || st.path.kind === 'cable') ? ` · ${st.path.label}` : '';
  if (st.connected) setPill($('#conn'), 'ok', `Mixer: ${st.mixer?.name ?? 'connected'}${via}`);
  else if (st.searching) setPill($('#conn'), 'warn', 'Looking for mixer…');
  else setPill($('#conn'), 'danger', 'Mixer offline');

  const g = s.clickGuard;
  const renamed = g.locked.filter((l) => l.renamed);
  if (!g.locked.length) setPill($('#lock'), 'warn', 'No click/guide channel found');
  else if (!g.allSafe) setPill($('#lock'), 'danger', 'Click/guide reaching house — fixing');
  else if (renamed.length) setPill($('#lock'), 'danger', `${renamed.map((l) => (l.id === 'aux' ? AUX_LABEL() : `Ch ${l.id}`)).join(', ')} renamed: still locked, please check`);
  else if (g.unsure?.length) setPill($('#lock'), 'warn', `Locked, but aux ${[...new Set(g.unsure.map((u) => u.bus))].join(', ')} needs a name`);
  else setPill($('#lock'), 'ok', `${g.locked.map((l) => l.name).join(' & ')} locked to monitors`);
  $('#lock').title = g.protectedBuses?.length
    ? `Also kept off: ${g.protectedBuses.map((b) => b.name).join(', ')}`
    : 'Kept off the main speakers and effects';

  // On the booth Mac itself, offer the QR code that connects an iPad.
  $('#share').hidden = !s.addresses?.length;
  if (s.addresses?.length) {
    $('#share').replaceChildren(ic('tablet'), ' Connect an iPad');
    renderConnect(s);
  }

  const inv = s.inventory;
  const c = inv.counts;
  $('#summary').textContent =
    `${c.inUse} in use · ${c.unused} unused${c.unusedOpen ? ` (${c.unusedOpen} open)` : ''}` +
    (inv.tracks.present ? ` · Tracks ${inv.tracks.playing ? 'playing' : 'silent'}` : '');
  const issues = [];
  for (const r of inv.rows) {
    if (r.status === 'silent' && !r.locked && r.role !== 'track' && r.role !== 'walkin')
      issues.push(['warn', `${r.label} "${r.name}": named but no signal. Check battery, cable or receiver.`]);
    if (r.status === 'unlabeled-signal') issues.push(['warn', `${r.label}: signal on an unnamed channel. Tap its name strip to set what it is.`]);
    if (r.offCenter)
      issues.push(['info', `↔️ ${r.label} "${r.name}" is panned ${r.pan < 0.5 ? 'left' : 'right'}. Both speakers play the same mix, so panning does nothing useful here and makes it about 3 dB quieter. Centre it in the X Air app.`]);
    if (r.role === 'unknown' && r.roleSource !== 'confirmed')
      issues.push(['info', `${r.label} "${r.name}": couldn't tell what this is from its name. Tap its name strip.`]);
  }
  const setupLeft = renderChecklist(s.checklist);
  const parts = [setupLeft ? `Setup: ${setupLeft} left` : '', issues.length ? `${issues.length} to check` : ''].filter(Boolean);
  $('#issueCount').textContent = parts.length ? parts.join(' · ') : '✓ All good';
  $('#issueCount').style.color = parts.length ? 'var(--warn)' : 'var(--ok)';
  if (!issues.length) issues.push(['ok', 'Nothing needs attention.']);
  $('#issues').replaceChildren(...issues.map(([k, t]) => el('li', { class: `lvl-${k}` }, [el('span', { class: 'msg', text: t })])));

  $('#alerts').replaceChildren(
    ...(s.alerts.length
      ? s.alerts.map((a) =>
          el('li', { class: `lvl-${a.level}` }, [
            el('span', { class: 'msg', text: a.message }),
            el('time', { text: new Date(a.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }),
          ]),
        )
      : [el('li', { class: 'lvl-ok' }, [el('span', { class: 'msg', text: 'No alerts.' })])]),
  );

  if (s.walkin.length) {
    const fading = s.walkin.some((w) => w.fading);
    const on = s.walkin.some((w) => w.on);
    const sound = s.walkin.some((w) => s.inventory.rows.find((r) => r.id === w.id)?.signal);
    $('#walkinState').textContent = fading ? 'Music channel: fading…' : !on ? 'Music channel: off.' : sound ? 'Music channel: playing in the room.' : 'Music channel is up, but no music is reaching the mixer. Check the Mac\'s sound output.';
  } else {
    $('#walkinState').textContent = 'No music channel found. Name the Spotify channel "Spotify" or "Pre/Post" in the X Air app.';
  }
  // Each part draws on its own: a problem in one can never freeze the rest of the screen.
  for (const part of [renderMusic, renderMac, renderPa, renderSet, renderChannels, renderTone, renderEffects, renderSoundcheck, renderPro, renderLight, renderReady, renderWelcome]) {
    try {
      part(s);
    } catch (err) {
      console.error(`${part.name}:`, err);
    }
  }
  try {
    for (const r of inv.rows) updateChannel(r);
    for (const d of s.dcas) updateDca(d);
  } catch (err) {
    console.error('console strips:', err);
  }
}

$('#muteUnused').addEventListener('click', () => {
  const ready = latest?.unusedReady;
  const list = latest?.unused ?? [];
  if (!ready) $('#unusedText').textContent = 'Still checking which channels are in use. Give it about 15 seconds after the mixer connects.';
  else if (!list.length) $('#unusedText').textContent = 'Every channel without a name is already turned down.';
  else $('#unusedText').textContent = `These have no name and no sound: ${list.map((u) => u.label).join(', ')}. Turning their faders down cuts their hiss in the room; the in-ear mixes don't change.`;
  $('#unusedConfirm').hidden = !ready || !list.length;
  $('#unusedDialog').dataset.ids = JSON.stringify(list.map((u) => u.id));
  $('#unusedDialog').showModal();
});
$('#unusedDialog').addEventListener('close', () => {
  if ($('#unusedDialog').returnValue === 'mute') send({ type: 'muteUnused', ids: JSON.parse($('#unusedDialog').dataset.ids || '[]') });
});

// ---------- Auto view ----------
const MODE_LABEL = { walkin: 'Before / after', worship: 'Worship', talkover: 'Talking over music', speaking: 'Speaking', idle: 'Quiet' };
function renderAuto(a) {
  for (const b of document.querySelectorAll('.mode')) {
    const m = b.dataset.mode;
    b.classList.toggle('now', a.mode === m && !a.modeLocked);
    b.classList.toggle('picked', a.modeLocked === m);
  }
  const autoOn = !a.modeLocked && a.settings.autoModes;
  $('#modeAuto').classList.toggle('on', autoOn);
  $('#modeAuto').textContent = autoOn ? 'Automatic ✓' : 'Go automatic';
  $('#modeNote').textContent = a.modeLocked
    ? `You set ${MODE_LABEL[a.modeLocked]}. It stays there until you tap "Go automatic".`
    : !a.settings.autoModes
      ? 'Automatic mode changes are off. Tap a mode to set it.'
      : a.candidate && a.candidate !== a.mode
        ? `Listening… looks like ${MODE_LABEL[a.candidate]}.`
        : 'Changes by itself from what it hears. Tap a mode to set it yourself.';

  // What's happening right now, in plain sentences (also shown on the Set tab).
  const now = a.now ?? [];
  if (changed('mixNow', now)) {
    const items = now.map((t) => el('div', { class: 'mix-line', text: plain(t) }));
    $('#mixNow').replaceChildren(...items);
    $('#setMixNow').replaceChildren(el('span', { class: 'mix-dot' }), ...now.slice(0, 3).map((t) => el('span', { text: plain(t) })));
  }
  for (const b of document.querySelectorAll('#rideSeg .seg-btn')) b.classList.toggle('active', b.dataset.ride === (a.settings.ride ?? 'normal'));

  const lines = [];
  for (const c of a.channels) {
    const role = latest.inventory.rows.find((r) => r.id === c.id)?.group;
    if (c.mutedByAuto) lines.push(['down', c.name, 'down in the room for the sermon']);
    else if (role === 'speech' && a.settings.speechAutomix) {
      if (c.offsetDb > -1) lines.push(['up', c.name, c.active ? 'up · talking' : 'up']);
      else lines.push(['down', c.name, `${c.offsetDb.toFixed(0)} dB · waiting`]);
    }
  }
  const ducked = a.channels.filter((c) => ['band', 'tracks'].includes(latest.inventory.rows.find((r) => r.id === c.id)?.group) && c.offsetDb < -1);
  if (ducked.length && ['talkover', 'walkin'].includes(a.mode)) lines.push(['down', 'Band and tracks', `${Math.round(Math.min(...ducked.map((c) => c.offsetDb)))} dB under talking`]);
  if (!lines.length && !now.length) lines.push(['', 'Nothing to adjust right now', '']);
  $('#doing').replaceChildren(
    ...lines.map(([k, name, v]) => el('li', { class: k }, [el('span', { text: name }), el('span', { class: 'v', text: v })])),
  );
  const set = (sel, v) => {
    if (document.activeElement !== $(sel)) $(sel).checked = !!v;
  };
  set('#optSpeech', a.settings.speechAutomix);
  set('#optDuck', a.settings.duckMusic);
  set('#optSingers', a.settings.muteSingersWhenSpeaking);
  set('#optModes', a.settings.autoModes);
  if (document.activeElement !== $('#optFeedback')) $('#optFeedback').checked = latest?.options?.catchFeedback !== false;
}
$('#optFeedback').addEventListener('change', (e) => send({ type: 'options', catchFeedback: e.target.checked }));
for (const b of document.querySelectorAll('#rideSeg .seg-btn')) b.addEventListener('click', () => send({ type: 'automix', settings: { ride: b.dataset.ride } }));
for (const b of document.querySelectorAll('.mode')) b.addEventListener('click', () => send({ type: 'setMode', mode: b.dataset.mode }));
$('#modeAuto').addEventListener('click', () => {
  send({ type: 'setMode', mode: 'auto' });
  if (!latest?.automix?.settings.autoModes) send({ type: 'automix', settings: { autoModes: true } });
});
for (const [sel, key] of [['#optSpeech', 'speechAutomix'], ['#optDuck', 'duckMusic'], ['#optSingers', 'muteSingersWhenSpeaking'], ['#optModes', 'autoModes']]) {
  $(sel).addEventListener('change', (e) => send({ type: 'automix', settings: { [key]: e.target.checked } }));
}

// ---------- tabs ----------
const TABS = { ready: ['#tabReady', '#readyView'], auto: ['#tabAuto', '#autoView'], set: ['#tabSet', '#setView'], mixer: ['#tabMixer', '#console'], pa: ['#tabPa', '#paView'] };
let currentTab = 'auto';
const keys = {}; // what each part of the screen last drew (see changed())
function showTab(name) {
  if (!TABS[name]) name = 'auto';
  currentTab = name;
  // The channels and song-roles cards live in Get ready while it's showing, else in Songs & people.
  if (name === 'set' && typeof CH_CARD !== 'undefined') $('#setCards').append(CH_CARD, SC_CARD);
  if (name === 'ready') keys.readySteps = null; // rebuild, which brings the cards into their steps
  for (const [k, [tab, view]] of Object.entries(TABS)) {
    $(view).hidden = k !== name;
    $(tab).classList.toggle('active', k === name);
    $(tab).setAttribute('aria-selected', String(k === name));
  }
  try {
    localStorage.setItem('mixTab', name);
  } catch {
    /* fine */
  }
}
for (const k of Object.keys(TABS)) $(TABS[k][0]).addEventListener('click', () => showTab(k));
// The channels and song-roles cards move between Get ready and Songs & people; keep hold of them.
const CH_CARD = $('#chCard');
const SC_CARD = $('#scCard');
// Song buttons and "Follow ProPresenter" are used during the service: they live on Live.
$('#liveSlot').append($('#proBar'), $('#liveCard'));
try {
  showTab(localStorage.getItem('mixTab') || 'ready');
} catch {
  showTab('ready');
}

// ---------- Set tab: song buttons, set editing, people, channels, Planning Center ----------
const CH_COUNT = () => latest?.mixerModel?.channels ?? 16;
const AUX_LABEL = () => latest?.mixerModel?.auxLabel ?? 'Aux 17/18';
const MIXER = () => latest?.mixerModel?.short ?? 'XR18';
const channelOptions = () => ['', ...Array.from({ length: CH_COUNT() }, (_, i) => String(i + 1)), 'aux'];
const chLabel = (c) => (c === '' ? '—' : c === 'aux' ? AUX_LABEL() : `Ch ${c}`);
/** A position with this set's channels (people's channels change week to week). */
const slotThisWeek = (set, slot) => (set?.channels?.[slot.id] ? { ...slot, ...set.channels[slot.id], moved: true } : slot);
const pairLabel = (l, r) => (l ? `${chLabel(l)}${r ? `/${r === 'aux' ? 'Aux' : r}` : ''}` : 'No ch');
/** Pick this week's channel for a position. Stereo positions move as a pair (next channel up). */
function weekChannelSelect(set, slot) {
  const stereo = !!slot.right;
  const right = (l) => (stereo && l !== 'aux' && Number(l) < CH_COUNT() ? String(Number(l) + 1) : '');
  const opts = [['', pairLabel(slot.left, slot.right)], ...channelOptions().filter((c) => c && (!stereo || c !== String(CH_COUNT()))).map((c) => [c, stereo ? pairLabel(c, right(c)) : chLabel(c)])];
  const cur = set?.channels?.[slot.id]?.left ?? '';
  const sel = selectEl(opts, cur, (v) => send({ type: 'setSetChannel', slotId: slot.id, left: v || null, right: v ? right(v) : '' }), `${slot.name} channel this week`);
  sel.classList.add('ch-pick');
  sel.title = cur ? `Moved this week (usually ${pairLabel(slot.left, slot.right)})` : 'Usual channel. Pick another if they are on a different channel this week.';
  if (cur) sel.classList.add('moved');
  return sel;
}
function changed(name, value) {
  const k = JSON.stringify(value);
  if (keys[name] === k) return false;
  keys[name] = k;
  return true;
}
function selectEl(options, value, onChange, label) {
  const sel = el('select', label ? { 'aria-label': label } : {});
  for (const [v, t] of options) sel.append(el('option', { value: v, text: t }));
  sel.value = value ?? '';
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

function renderSet(s) {
  const L = s.setlist;
  if (!L) return;
  const set = L.current;
  const people = Object.fromEntries(L.people.map((p) => [p.id, p]));
  const slotById = Object.fromEntries(L.slots.map((x) => [x.id, x]));

  // Live: song buttons
  if (changed('live', [set?.id, set?.title, set?.date, set?.songs, L.currentSong, L.sets])) {
    $('#setTitle').textContent = set ? `${set.title}${set.date ? ` · ${set.date}` : ''}` : 'No set yet';
    $('#setPick').replaceChildren(...(L.sets.length ? L.sets.map((x) => el('option', { value: x.id, text: `${x.title}${x.date ? ` · ${x.date}` : ''}${x.fromPco ? ' (Planning Center)' : ''}` })) : [el('option', { value: '', text: 'No sets yet' })]));
    $('#setPick').value = set?.id ?? '';
    const cur = L.currentSong;
    $('#songButtons').replaceChildren(
      ...(set?.songs ?? []).map((song, i) => {
        const bits = [song.leadName && `Lead: ${song.leadName}`, song.harmonyNames?.length && `Harmony: ${song.harmonyNames.join(', ')}`, song.leadInstrumentName && `Lead inst.: ${song.leadInstrumentName}`].filter(Boolean);
        const b = el('button', { class: `song-btn${cur === i ? ' now' : ''}`, type: 'button' }, [el('b', { text: `${i + 1}. ${song.title}${song.key ? ` (${song.key})` : ''}` }), el('span', { class: 'sub', text: bits.join(' · ') || 'No leads set: everyone stays as mixed' })]);
        b.addEventListener('click', () => send({ type: 'playSong', index: i }));
        return b;
      }),
    );
    if (!set) $('#songNow').textContent = 'Start a set below (by hand or from Planning Center).';
    else if (!set.songs.length) $('#songNow').textContent = 'No songs yet: add them under "Edit this set".';
    else $('#songNow').textContent = cur === null ? 'No song playing. Tap a song when it starts.' : `Now: ${set.songs[cur].title}`;
    $('#nextSongBtn').disabled = !set?.songs.length;
  }

  // Edit: lineup
  const vocalPeople = set ? L.slots.filter((x) => x.instrument === 'vocal' && set.lineup[x.id]).map((x) => people[set.lineup[x.id]]).filter(Boolean) : [];
  const instSlots = set ? L.slots.filter((x) => x.instrument !== 'vocal' && set.lineup[x.id]) : [];
  if (changed('lineup', [set?.id, set?.lineup, set?.channels, L.slots, L.people])) {
    $('#lineup').replaceChildren(
      ...(set
        ? L.slots.map((slot) => {
            const who = L.people.filter((p) => p.instruments.some((i) => i.type === slot.instrument));
            const pid = set.lineup[slot.id] ?? '';
            const p = people[pid];
            const inst = p?.instruments.find((i) => i.type === slot.instrument);
            return el('div', { class: 'lrow' }, [
              el('label', { text: slot.name }),
              selectEl([['', '— nobody —'], ...who.map((x) => [x.id, x.name])], pid, (v) => send({ type: 'setLineup', slotId: slot.id, personId: v || null }), `${slot.name} player`),
              weekChannelSelect(set, slot),
              el('span', { class: 'hint', text: inst && L.instruments[slot.instrument]?.stereo !== 'never' ? (inst.stereo ? 'stereo' : 'mono') : '' }),
            ]);
          })
        : [el('p', { class: 'muted', text: 'Start a set first.' })]),
    );
  }

  // Edit: songs
  if (changed('songsEdit', [set?.id, set?.songs, set?.lineup, L.people])) {
    $('#songsEdit').replaceChildren(
      ...(set?.songs ?? []).map((song, i) => {
        const lead = selectEl([['', 'Lead singer…'], ...vocalPeople.map((p) => [p.id, p.name])], song.lead, (v) => send({ type: 'setSongLeads', index: i, lead: v || null }), 'Lead singer');
        const chips = el('div', { class: 'chips' }, vocalPeople.filter((p) => p.id !== song.lead).map((p) => {
          const box = el('input', { type: 'checkbox' });
          box.checked = song.harmonies.includes(p.id);
          box.addEventListener('change', () => {
            const h = new Set(song.harmonies);
            if (box.checked) h.add(p.id);
            else h.delete(p.id);
            send({ type: 'setSongLeads', index: i, harmonies: [...h] });
          });
          return el('label', { class: 'chip' }, [box, `${p.name} harmony`]);
        }));
        const inst = selectEl([['', 'Lead instrument…'], ...instSlots.map((x) => [x.id, `${x.name} (${people[set.lineup[x.id]]?.name ?? ''})`])], song.leadInstrument, (v) => send({ type: 'setSongLeads', index: i, leadInstrument: v || null }), 'Lead instrument');
        const up = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Move up', text: '↑' });
        const down = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Move down', text: '↓' });
        const rm = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Remove song', text: '✕' });
        up.addEventListener('click', () => send({ type: 'moveSong', index: i, dir: -1 }));
        down.addEventListener('click', () => send({ type: 'moveSong', index: i, dir: 1 }));
        rm.addEventListener('click', () => send({ type: 'removeSong', index: i }));
        return el('div', { class: 'grow' }, [el('span', { class: 't', text: `${i + 1}. ${song.title}${song.key ? ` (${song.key})` : ''}` }), lead, chips, inst, up, down, rm]);
      }),
    );
  }

  // People
  if (changed('people', [L.people, L.instruments])) {
    $('#peopleBox').replaceChildren(
      ...L.people.map((p) => {
        const name = el('input', { value: p.name, maxlength: '40', 'aria-label': 'Name' });
        const save = (instruments = p.instruments) => send({ type: 'savePerson', person: { id: p.id, name: name.value, instruments } });
        name.addEventListener('change', () => save());
        const chips = el('div', { class: 'chips' }, Object.entries(L.instruments).map(([type, def]) => {
          const has = p.instruments.find((i) => i.type === type);
          const box = el('input', { type: 'checkbox' });
          box.checked = !!has;
          box.addEventListener('change', () => save(box.checked ? [...p.instruments, { type, stereo: def.stereo === 'always' }] : p.instruments.filter((i) => i.type !== type)));
          const parts = [box, def.label];
          if (has && def.stereo === 'choice') {
            const st = selectEl([['mono', 'mono'], ['stereo', 'stereo']], has.stereo ? 'stereo' : 'mono', (v) => save(p.instruments.map((i) => (i.type === type ? { ...i, stereo: v === 'stereo' } : i))), `${def.label} mono or stereo`);
            parts.push(st);
          }
          return el('label', { class: 'chip' }, parts);
        }));
        const rm = el('button', { class: 'icon-btn', type: 'button', 'aria-label': `Remove ${p.name}`, text: '✕' });
        rm.addEventListener('click', () => send({ type: 'deletePerson', id: p.id }));
        return el('div', { class: 'prow' }, [name, chips, rm]);
      }),
    );
  }

  // Channels per position
  if (changed('slots', [L.slots, L.instruments])) {
    $('#slotsBox').replaceChildren(
      ...L.slots.map((slot) => {
        const name = el('input', { value: slot.name, maxlength: '24', 'aria-label': 'Position name' });
        const save = (patch = {}) => send({ type: 'saveSlot', slot: { ...slot, name: name.value, ...patch } });
        name.addEventListener('change', () => save());
        const inst = selectEl(Object.entries(L.instruments).map(([k, d]) => [k, d.label]), slot.instrument, (v) => save({ instrument: v }), 'Instrument');
        const left = selectEl(channelOptions().map((c) => [c, chLabel(c)]), slot.left, (v) => save({ left: v }), 'Channel');
        const parts = [name, inst, left];
        if (L.instruments[slot.instrument]?.stereo !== 'never') {
          parts.push(el('span', { class: 'muted small', text: 'right:' }), selectEl(channelOptions().map((c) => [c, chLabel(c)]), slot.right, (v) => save({ right: v }), 'Right channel'));
        }
        const rm = el('button', { class: 'icon-btn', type: 'button', 'aria-label': `Remove ${slot.name}`, text: '✕' });
        rm.addEventListener('click', () => send({ type: 'deleteSlot', id: slot.id }));
        parts.push(rm);
        return el('div', { class: 'srow' }, parts);
      }),
    );
  }

  // Song mix amounts
  if (changed('mix', [L.mix, s.automix?.settings?.songMix])) {
    const opts = [0, -2, -3, -4, -6, -8, -10, -12, -15].map((d) => [String(d), d === 0 ? '0 dB (no change)' : `${d} dB`]);
    const row = (label, k) => el('div', { class: 'lrow' }, [el('label', { text: label }), selectEl(opts, String(L.mix[k]), (v) => send({ type: 'songMixAmounts', mix: { [k]: Number(v) } }), label)]);
    const on = el('input', { type: 'checkbox' });
    on.checked = s.automix?.settings?.songMix !== false;
    on.addEventListener('change', () => send({ type: 'automix', settings: { songMix: on.checked } }));
    $('#mixBox').replaceChildren(
      el('label', { class: 'switch' }, [on, el('span', {}, [el('b', { text: 'Use the song mix during worship' }), el('br'), el('small', { text: 'Off: song buttons just mark where you are; the mix stays as set.' })])]),
      el('div', { class: 'lineup' }, [row('Harmony singers', 'harmonyDb'), row('Singers not on the song', 'otherVocalDb'), row('Instruments that aren\'t the lead', 'otherInstrumentDb')]),
    );
  }

  // Planning Center
  const P = L.pco;
  if (changed('pco', [P, !!s.mac])) {
    const box = $('#pcoBox');
    const parts = [];
    if (s.mac) {
      parts.push(el('p', { class: 'muted small', text: P.configured ? 'Token saved on this Mac.' : 'A Planning Center admin creates a Personal Access Token at api.planningcenteronline.com (Personal Access Tokens) and enters its app ID and secret here. It stays on this Mac; Mix Assistant only reads plans and never changes Planning Center.' }));
      const form = el('form', { class: 'inline-form' }, [el('input', { id: 'pcoApp', placeholder: 'App ID', autocomplete: 'off' }), el('input', { id: 'pcoSecret', placeholder: 'Secret', type: 'password', autocomplete: 'off' }), el('button', { class: 'btn', type: 'submit', text: P.configured ? 'Replace token' : 'Save token' })]);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        send({ type: 'pcoSaveToken', appId: $('#pcoApp').value, secret: $('#pcoSecret').value });
      });
      parts.push(form);
      if (P.configured) {
        const forget = el('button', { class: 'btn btn-ghost btn-small', type: 'button', text: 'Remove token' });
        forget.addEventListener('click', () => send({ type: 'pcoForget' }));
        parts.push(forget);
      }
    } else if (!P.configured) {
      parts.push(el('p', { class: 'muted', text: 'Not set up yet. The token is added on the booth Mac (Set tab → Planning Center).' }));
    }
    if (P.configured) {
      const load = el('button', { class: 'btn btn-ghost', type: 'button', text: P.busy ? 'Loading…' : 'Load service types' });
      load.disabled = P.busy;
      load.addEventListener('click', () => send({ type: 'pcoServiceTypes' }));
      const st = selectEl([['', P.serviceTypes.length ? 'Choose a service type…' : 'Load service types first'], ...P.serviceTypes.map((x) => [x.id, x.name])], P.plansFor ?? '', (v) => v && send({ type: 'pcoPlans', serviceTypeId: v }), 'Service type');
      parts.push(el('h3', { text: 'Import an upcoming plan' }), el('div', { class: 'inline-form' }, [load, st]));
      if (P.plans.length && P.plansFor) {
        parts.push(
          el('ul', { class: 'pco-plans' }, P.plans.map((pl) => {
            const b = el('button', { class: 'btn btn-small', type: 'button', text: 'Import' });
            b.disabled = P.busy;
            b.addEventListener('click', () => send({ type: 'pcoImport', serviceTypeId: P.plansFor, planId: pl.id }));
            return el('li', {}, [el('span', { text: `${pl.dates || pl.sortDate} · ${pl.title}` }), b]);
          })),
        );
      }
      parts.push(el('p', { class: 'muted small', text: "Needs the Mac on the internet: import during the week or before joining the mixer's Wi-Fi. The imported set is kept for Sunday." }));
    }
    if (P.error) parts.push(el('p', { class: 'music-warn', text: P.error }));
    box.replaceChildren(...parts);
  }
}
// ---------- Set tab: soundcheck view (set roles while hearing each song) ----------
let setView = 'service';
try {
  setView = localStorage.getItem('mixSetView') === 'soundcheck' ? 'soundcheck' : 'service';
} catch {
  /* fine */
}
// Songs & people always shows the channels and roles cards (song buttons are on Live).
function showSetView() {
  setView = 'soundcheck';
  $('#scCard').hidden = false;
  $('#chCard').hidden = false;
}
showSetView();

// What the vocal mics are doing during this song, for "Use what I'm hearing".
let hearing = { song: null, since: 0, ch: new Map() }; // channel -> { n, active, sum }
let hearingSuggestion = null;
const ACTIVE_DB = -35; // a singer's mic is "singing" above this (gains staged to peak around -18 to -12)

function roleOf(song, pid) {
  if (song.lead === pid) return 'lead';
  if (song.harmonies.includes(pid)) return 'harmony';
  return 'none';
}

function renderSoundcheck(s) {
  const L = s.setlist;
  const set = L?.current;
  const idx = L?.currentSong ?? null;
  const song = set && idx !== null ? set.songs[idx] : null;
  const levelOf = (ch) => s.inventory.rows.find((r) => r.id === ch)?.levelDb ?? -128;
  const people = Object.fromEntries((L?.people ?? []).map((p) => [p.id, p]));
  const singers = set ? L.slots.map((x) => slotThisWeek(set, x)).filter((x) => x.instrument === 'vocal' && set.lineup[x.id]).map((x) => ({ slot: x, person: people[set.lineup[x.id]] })).filter((x) => x.person) : [];
  const players = set ? L.slots.map((x) => slotThisWeek(set, x)).filter((x) => x.instrument !== 'vocal' && set.lineup[x.id]).map((x) => ({ slot: x, person: people[set.lineup[x.id]] })).filter((x) => x.person) : [];
  // One row per person on stage: their vocal mic (if any) and the instruments they play.
  const rows = new Map();
  for (const { slot, person } of [...singers, ...players]) {
    if (!rows.has(person.id)) rows.set(person.id, { person, vocal: null, instruments: [] });
    const r = rows.get(person.id);
    if (slot.instrument === 'vocal') r.vocal ??= slot;
    else r.instruments.push(slot);
  }

  $('#scPrev').disabled = !song || idx === 0;
  $('#scNext').disabled = !set?.songs.length || (song && idx === set.songs.length - 1);
  if (!set || !set.songs.length) {
    $('#scSong').textContent = set ? 'No songs yet' : 'No set yet';
    $('#scCount').textContent = set ? 'Add songs under Service → Edit this set, or import from Planning Center.' : 'Start or import a set first.';
    $('#scPeople').replaceChildren();
    return;
  }
  // Light delay and tempo for this song.
  $('#scDelay').hidden = !song || !s.effects?.settings.delayFx;
  if (song) {
    const d = $('#scDelayBtn');
    d.classList.toggle('on', !!song.delay);
    d.setAttribute('aria-pressed', String(!!song.delay));
    d.textContent = song.delay ? '✓ Light delay on this song' : 'Light delay on this song';
    const live = s.tempo;
    const E = s.effects;
    const bpm = live?.bpm ?? song.bpm;
    const ms = E?.delayMs;
    const parts = [];
    if (live) parts.push(`Hearing ${Math.round(live.bpm)} BPM from ${live.label}`);
    else if (song.bpm) parts.push(`${song.bpm} BPM`);
    if (song.delay && ms) parts.push(E.delaySetMs ? `${E.delayNoteNow ?? ''} delay set to ${E.delaySetMs} ms ✓` : `${E.delayNoteNow ?? ''} delay time ${ms} ms (set it in X Air, or let Mix Assistant: Effects)`);
    if (!bpm) parts.push(song.delay ? 'Listening for the tempo… or tap along' : '');
    $('#scTempo').textContent = parts.filter(Boolean).join(' · ');
  }
  if (!song) {
    $('#scSong').textContent = 'Tap ▶ to start with song 1';
    $('#scCount').textContent = `${set.songs.length} songs`;
  } else {
    $('#scSong').textContent = `${song.title}${song.key ? ` (${song.key})` : ''}`;
    $('#scCount').textContent = `Song ${idx + 1} of ${set.songs.length}`;
  }

  // Tiles: rebuilt when the song or roles change; levels update every refresh.
  if (changed('scRows', [set.id, idx, song?.lead, song?.harmonies, song?.leadInstrument, [...rows.values()].map((r) => [r.person.id, r.vocal?.id, r.instruments.map((i) => i.id)]), set.channels, L.people, Object.entries(L.tone ?? {}).map(([k, v]) => [k, !!v.saved])])) {
    const setVocal = (pid, role) => {
      if (!song) return;
      let lead = song.lead;
      const harm = new Set(song.harmonies);
      harm.delete(pid);
      if (lead === pid) lead = null;
      if (role === 'lead') {
        if (lead) harm.add(lead); // the old lead keeps singing, as harmony
        lead = pid;
      } else if (role === 'harmony') harm.add(pid);
      harm.delete(lead);
      send({ type: 'setSongLeads', index: idx, lead, harmonies: [...harm] });
    };
    const meter = (slot) => el('div', { class: 'meter', 'data-ch': slot.left, 'data-ch2': slot.right || '' }, [el('div', { class: 'lvl' })]);
    const label = (text, slot) => {
      const tone = el('button', { class: 'tone-btn', type: 'button' }, [ic('sliders'), 'Tone']);
      tone.addEventListener('click', () => openTone(slot.id));
      const saved = s.setlist.tone?.[slot.id]?.saved;
      return el('div', { class: 'sc-label' }, [el('span', { text }), el('span', { class: `ch-tag${slot.moved ? ' moved' : ''}`, text: pairLabel(slot.left, slot.right) + (saved ? ' · saved tone' : '') }), tone]);
    };
    $('#scPeople').replaceChildren(
      ...[...rows.values()].map(({ person, vocal, instruments }) => {
        const role = song ? roleOf(song, person.id) : 'none';
        const leadsInstrument = instruments.some((i) => song?.leadInstrument === i.id);
        // This week: does this person sing, and which of their instruments do they play? (tap to switch)
        const types = ['vocal', ...new Set([...(person.instruments ?? []).map((i) => i.type), ...instruments.map((i) => i.instrument)].filter((t) => t !== 'vocal'))];
        const doing = (t) => (t === 'vocal' ? !!vocal : instruments.some((i) => i.instrument === t));
        const chips = el('div', { class: 'week-chips' }, types.map((t) => {
          const on = doing(t);
          const b = el('button', { class: `wk${on ? ' on' : ''}`, type: 'button', text: `${on ? '✓ ' : '+ '}${t === 'vocal' ? 'Sings' : (L.instruments[t]?.label ?? t).replace(/ guitar$/, '')}`, 'aria-pressed': String(on) });
          b.title = on ? 'Tap if they are not doing this this week' : 'Tap if they are doing this this week';
          b.addEventListener('click', () => send({ type: 'placePerson', personId: person.id, instrument: t, on: !on }));
          return b;
        }));
        const parts = [el('div', { class: 'sc-name' }, [el('b', { text: person.name }), chips])];
        const controls = [];
        if (vocal) {
          const seg = el('div', { class: 'sc-ctl' }, [label('Sings', vocal), meter(vocal)]);
          const btns = el('div', { class: 'seg mini' });
          for (const [r, label] of [['lead', 'Lead'], ['harmony', 'Harmony'], ['none', 'Off']]) {
            const b = el('button', { class: `seg-btn${role === r ? ` active v-${r}` : ''}`, type: 'button', text: label });
            b.disabled = !song;
            b.addEventListener('click', () => role !== r && setVocal(person.id, r));
            btns.append(b);
          }
          seg.append(btns);
          controls.push(seg);
        }
        for (const slot of instruments) {
          const isLead = song?.leadInstrument === slot.id;
          const b = el('button', { class: `chip-btn${isLead ? ' on' : ''}`, type: 'button', text: isLead ? '★ Lead' : '☆ Lead' });
          b.disabled = !song;
          b.setAttribute('aria-pressed', String(isLead));
          b.addEventListener('click', () => send({ type: 'setSongLeads', index: idx, leadInstrument: isLead ? null : slot.id }));
          controls.push(el('div', { class: 'sc-ctl' }, [label(slot.name, slot), meter(slot), b]));
        }
        if (!controls.length) controls.push(el('p', { class: 'muted small', text: 'Not singing or playing this week. Tap above to put them back.' }));
        parts.push(el('div', { class: 'sc-ctls' }, controls));
        return el('div', { class: `sc-row${role !== 'none' ? ` v-${role}` : ''}${leadsInstrument ? ' i-lead' : ''}` }, parts);
      }),
      (() => {
        // Someone not on the lineup this morning: add them with what they usually do (switch things off in their row).
        const off = (L.people ?? []).filter((p) => !rows.has(p.id));
        if (!off.length) return el('span');
        return el('div', { class: 'sc-add' }, [
          selectEl([['', '+ Add someone to this set…'], ...off.map((p) => [p.id, p.name])], '', (v) => {
            const p = off.find((x) => x.id === v);
            if (!p) return;
            const types = p.instruments?.length ? p.instruments.map((i) => i.type) : ['vocal'];
            for (const t of types) send({ type: 'placePerson', personId: p.id, instrument: t, on: true });
          }, 'Add someone to this set'),
        ]);
      })(),
    );
  }
  for (const m of document.querySelectorAll('#scPeople .meter')) {
    const db = Math.max(levelOf(m.dataset.ch), m.dataset.ch2 ? levelOf(m.dataset.ch2) : -128);
    m.firstChild.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    m.classList.toggle('active-now', db > ACTIVE_DB);
  }

  // Listen: which singers are active during this song, and how strongly.
  const key = `${set.id}:${idx}`;
  if (hearing.song !== key) hearing = { song: key, since: Date.now(), ch: new Map() };
  if (song) {
    for (const { slot } of singers) {
      if (!slot.left) continue;
      const db = levelOf(slot.left);
      const h = hearing.ch.get(slot.left) ?? { n: 0, active: 0, sum: 0 };
      h.n++;
      if (db > ACTIVE_DB) {
        h.active++;
        h.sum += db + 60;
      }
      hearing.ch.set(slot.left, h);
    }
  }
  const secs = (Date.now() - hearing.since) / 1000;
  const scored = singers
    .map(({ slot, person }) => {
      const h = hearing.ch.get(slot.left);
      const frac = h && h.n ? h.active / h.n : 0;
      const strength = h && h.active ? h.sum / h.active : 0;
      return { person, frac, score: frac * strength };
    })
    .sort((a, b) => b.score - a.score);
  hearingSuggestion = null;
  if (song && secs >= 10 && scored[0]?.frac >= 0.2) {
    const lead = scored[0].person;
    const harmonies = scored.slice(1).filter((x) => x.frac >= 0.15).map((x) => x.person);
    hearingSuggestion = { lead: lead.id, harmonies: harmonies.map((p) => p.id) };
    $('#scHearing').textContent = `Hearing: ${lead.name} leading${harmonies.length ? `, ${harmonies.map((p) => p.name).join(' and ')} harmonizing` : ', nobody else singing'}.`;
  } else {
    $('#scHearing').textContent = song ? (secs < 10 ? 'Listening… (play some of the song)' : 'Not hearing anyone sing yet.') : 'Start a song to listen.';
  }
  $('#scUseHearing').disabled = !hearingSuggestion;
}
// ---------- This week's channels (set once per set, at soundcheck) ----------
let finding = null; // { slotId, name, until, base: Map (loudest before), n, lit: Map, peak: Map }
const levelHistory = []; // [{ t, levels }] for the last few seconds, so Find knows what was already playing
const findNotes = {}; // slotId -> result text
const FIND_SECONDS = 6;

function weekPositions(s) {
  const L = s.setlist;
  const set = L?.current;
  if (!set) return [];
  const people = Object.fromEntries((L.people ?? []).map((p) => [p.id, p]));
  return L.slots
    .filter((x) => set.lineup[x.id] && people[set.lineup[x.id]])
    .map((x) => ({ base: x, slot: slotThisWeek(set, x), person: people[set.lineup[x.id]] }))
    .sort((a, b) => a.person.name.localeCompare(b.person.name) || (a.base.instrument === 'vocal' ? -1 : 1));
}

function renderChannels(s) {
  const L = s.setlist;
  const set = L?.current;
  const card = $('#chCard');
  if (!set) {
    card.hidden = true;
    return;
  }
  if (setView === 'soundcheck') card.hidden = false;
  const list = weekPositions(s);
  const levels = new Map(s.inventory.rows.map((r) => [r.id, r.levelDb ?? -128]));
  if (!finding) {
    levelHistory.push({ t: Date.now(), levels });
    while (levelHistory.length && levelHistory[0].t < Date.now() - 4000) levelHistory.shift();
  }
  const done = !!set.channelsDone;
  if (document.activeElement !== $('#chName')) $('#chName').checked = s.options?.nameChannels !== false;
  $('#chBody').hidden = done;
  $('#chEdit').hidden = !done;
  $('#chSummary').textContent = done
    ? list.map(({ slot, person, base }) => `${person.name.split(' ')[0]}${base.instrument === 'vocal' ? '' : ` ${base.name.toLowerCase()}`} ${slot.left ? (slot.right ? `${slot.left}/${slot.right}` : slot.left) : '—'}`).join(' · ') || 'Nobody on the lineup yet.'
    : 'Needs checking this week';
  $('#chSummary').classList.toggle('music-warn', !done);

  // Finding: watch every channel while the person sings or plays; pick the one that rose most.
  if (finding) {
    finding.n++;
    for (const [ch, db] of levels) {
      finding.peak.set(ch, Math.max(finding.peak.get(ch) ?? -128, db));
      if (db > Math.max(finding.base.get(ch) ?? -128, -70) + 8) finding.lit.set(ch, (finding.lit.get(ch) ?? 0) + 1);
    }
    if (Date.now() >= finding.until) finishFind(s, levels);
  }
  if (changed('chList', [set.id, list.map((x) => [x.base.id, x.person.id, x.slot.left, x.slot.right]), finding?.slotId, findNotes])) {
    $('#chList').replaceChildren(
      ...list.map(({ base, slot, person }) => {
        const what = base.instrument === 'vocal' ? 'Mic' : base.name;
        const btn = el('button', { class: 'btn btn-small btn-ghost', type: 'button', text: finding?.slotId === base.id ? 'Listening…' : 'Find' });
        btn.disabled = !!finding;
        btn.addEventListener('click', () => {
          // What each channel was already doing: its loudest in the last few seconds (click, tracks, others).
          const before = new Map();
          for (const h of [...levelHistory, { levels }]) for (const [ch, db] of h.levels) before.set(ch, Math.max(before.get(ch) ?? -128, db));
          finding = { slotId: base.id, name: person.name, stereo: !!base.right, until: Date.now() + FIND_SECONDS * 1000, base: before, n: 0, lit: new Map(), peak: new Map() };
          findNotes[base.id] = `Have ${person.name.split(' ')[0]} ${base.instrument === 'vocal' ? 'sing' : 'play'} now…`;
          keys.chList = null;
        });
        return el('div', { class: 'ch-row' }, [
          el('div', {}, [el('b', { text: person.name }), el('span', { class: 'muted small', text: ` · ${what}` })]),
          weekChannelSelect(set, base),
          el('div', { class: 'meter', 'data-ch': slot.left, 'data-ch2': slot.right || '' }, [el('div', { class: 'lvl' })]),
          btn,
          el('span', { class: 'muted small ch-note', text: findNotes[base.id] ?? '' }),
        ]);
      }),
    );
  }
  for (const m of document.querySelectorAll('#chList .meter')) {
    const db = Math.max(levels.get(m.dataset.ch) ?? -128, m.dataset.ch2 ? levels.get(m.dataset.ch2) ?? -128 : -128);
    m.firstChild.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    m.classList.toggle('active-now', db > ACTIVE_DB);
  }
}

function finishFind(s, levels) {
  const f = finding;
  finding = null;
  keys.chList = null;
  const set = s.setlist.current;
  // Channels already used by someone else this week aren't candidates.
  const taken = new Set();
  for (const x of s.setlist.slots) {
    if (x.id === f.slotId || !set.lineup[x.id]) continue;
    const w = slotThisWeek(set, x);
    if (w.left) taken.add(w.left);
    if (w.right) taken.add(w.right);
  }
  // Lit up and stayed lit (singing has gaps, so a third of the time is enough), and loud enough to be a real input.
  const share = (ch) => (f.n ? (f.lit.get(ch) ?? 0) / f.n : 0);
  const cands = [...f.peak.keys()].filter((ch) => !taken.has(ch) && (f.peak.get(ch) ?? -128) > -45 && share(ch) >= 0.3).sort((a, b) => share(b) - share(a) || (f.peak.get(b) ?? -128) - (f.peak.get(a) ?? -128));
  if (!cands.length) {
    findNotes[f.slotId] = `Didn't hear ${f.name.split(' ')[0]} on a free channel. Check their pack is on and try again, or pick the channel.`;
    return;
  }
  let left = cands[0];
  let right = '';
  if (f.stereo && left !== 'aux') {
    // Stereo: pair with whichever neighbour also lit up (or the next channel up).
    const n = Number(left);
    const nb = [String(n - 1), String(n + 1)].find((c) => cands.includes(c));
    if (nb) [left, right] = Number(nb) < n ? [nb, left] : [left, nb];
    else right = n < CH_COUNT() ? String(n + 1) : '';
  }
  findNotes[f.slotId] = `Found: ${pairLabel(left, right)}`;
  send({ type: 'setSetChannel', slotId: f.slotId, left, right });
}
$('#chName').addEventListener('change', (e) => send({ type: 'options', nameChannels: e.target.checked }));
$('#chDone').addEventListener('click', () => send({ type: 'channelsDone', done: true }));
$('#chEdit').addEventListener('click', () => send({ type: 'channelsDone', done: false }));

// ---------- Tone at soundcheck: EQ, compression, gate for one person's mic or instrument ----------
let toneSlot = null;
let toneListen = null; // { kind: 'comp'|'gate', preset, until, samples: [] }
function openTone(slotId) {
  toneSlot = slotId;
  toneListen = null;
  keys.toneFixes = null;
  send({ type: 'toneRead', slotId });
  $('#toneDlg').showModal();
}
$('#toneClose').addEventListener('click', () => $('#toneDlg').close());
$('#toneDlg').addEventListener('close', () => {
  const T = latest?.setlist?.tone?.[toneSlot];
  if (T?.ab === 'before') send({ type: 'toneAB', slotId: toneSlot, which: 'after' });
  toneSlot = null;
  toneListen = null;
});
const toneSend = (o) => toneSlot && send({ ...o, slotId: toneSlot });
for (const b of document.querySelectorAll('#toneAB .seg-btn')) b.addEventListener('click', () => toneSend({ type: 'toneAB', which: b.dataset.ab }));
$('#toneUndo').addEventListener('click', () => toneSend({ type: 'toneUndo' }));
$('#toneFresh').addEventListener('click', () => toneSend({ type: 'toneFresh' }));
$('#toneLoad').addEventListener('click', () => toneSend({ type: 'toneLoad' }));
$('#toneSave').addEventListener('click', () => toneSend({ type: 'toneSave' }));
for (const b of document.querySelectorAll('#toneComp .seg-btn')) {
  b.addEventListener('click', () => {
    if (b.dataset.comp === 'off') return toneSend({ type: 'toneComp', preset: 'off' });
    toneListen = { kind: 'comp', preset: b.dataset.comp, until: Date.now() + 7000, samples: [] };
  });
}
for (const b of document.querySelectorAll('#toneVerb .seg-btn')) b.addEventListener('click', () => toneSend({ type: 'toneVerb', level: b.dataset.verb }));
for (const b of document.querySelectorAll('#toneDelay .seg-btn')) b.addEventListener('click', () => toneSend({ type: 'toneDelay', level: b.dataset.delay }));
$('#toneGateOn').addEventListener('click', () => (toneListen = { kind: 'gate', until: Date.now() + 4000, samples: [] }));
$('#tonePops').addEventListener('click', () => (toneListen = { kind: 'pops', until: Date.now() + 7000, samples: [] }));
$('#tonePopsMore').addEventListener('click', () => toneSend({ type: 'tonePops', nudge: -3 }));
$('#tonePopsLess').addEventListener('click', () => toneSend({ type: 'tonePops', nudge: 3 }));
$('#tonePopsOff').addEventListener('click', () => toneSend({ type: 'tonePops', off: true }));
$('#toneGainBtn').addEventListener('click', () => (toneListen = { kind: 'gain', until: Date.now() + 7000, samples: [] }));
$('#toneGateOff').addEventListener('click', () => toneSend({ type: 'toneGate', on: false }));

function renderTone(s) {
  if (!toneSlot || !$('#toneDlg').open) return;
  const L = s.setlist;
  const set = L?.current;
  const slot = L?.slots.find((x) => x.id === toneSlot);
  const pid = set?.lineup[toneSlot];
  const person = L?.people.find((p) => p.id === pid);
  const T = L?.tone?.[toneSlot];
  if (!slot || !person || !T) {
    $('#toneSummary').textContent = 'Reading the channel from the mixer…';
    return;
  }
  const first = person.name.split(' ')[0];
  const what = slot.instrument === 'vocal' ? 'Vocal' : slot.name;
  $('#toneTitle').textContent = `${person.name} · ${what}`;
  $('#toneSub').textContent = `${T.channels.length > 1 ? `Ch ${T.channels.join(' + ')}` : `Ch ${T.channels[0]}`}${T.saved ? ` · saved tone from ${new Date(T.saved.at).toLocaleDateString()}` : ' · no saved tone yet'}`;
  $('#toneSummary').textContent = T.model ? `${T.ab === 'before' ? 'Hearing BEFORE the last change: ' : ''}${plainTone(T.model, slot.instrument)}` : 'Reading the channel from the mixer…';
  $('#toneSummaryTech').textContent = T.summary ?? '';
  // Before / After: hear the last change, then decide.
  $('#toneAB').hidden = !T.ab;
  $('#toneNote').textContent = T.note ? `Last change: ${plainNote(T.note)}` : '';
  for (const b of document.querySelectorAll('#toneAB .seg-btn')) b.classList.toggle('active', b.dataset.ab === T.ab);
  const g = T.model?.gainDb;
  $('#toneGainNow').textContent = Number.isFinite(g) ? `${g > 0 ? '+' : ''}${Math.round(g * 10) / 10} dB` : '';
  $('#toneUndo').disabled = !T.canUndo;
  $('#toneLoad').disabled = !T.saved;
  $('#toneSave').textContent = `Save to ${first}`;
  const comp = T.model?.comp;
  const ratio = comp?.on ? [1.1, 1.3, 1.5, 2, 2.5, 3, 4, 5, 7, 10, 20, 100][comp.ratio] : null;
  const popsOn = !!(comp?.on && comp.keyOn && comp.keyType === 3);
  const compNow = popsOn ? null : !comp?.on ? 'off' : ratio <= 2 ? 'light' : ratio <= 3 ? 'medium' : 'firm';
  $('#tonePopsBox').hidden = slot.instrument !== 'vocal';
  $('#tonePops').textContent = popsOn ? 'Catch pops again' : 'Catch pops';
  for (const id of ['#tonePopsMore', '#tonePopsLess', '#tonePopsOff']) $(id).hidden = !popsOn;
  for (const b of document.querySelectorAll('#toneComp .seg-btn')) b.classList.toggle('active', b.dataset.comp === compNow);

  const fxOn = !!s.effects?.settings.reverbFx;
  $('#toneFx').hidden = !fxOn;
  $('#toneDelayBox').hidden = slot.instrument !== 'vocal' || !s.effects?.settings.delayFx;
  for (const b of document.querySelectorAll('#toneVerb .seg-btn')) b.classList.toggle('active', b.dataset.verb === T.verb);
  for (const b of document.querySelectorAll('#toneDelay .seg-btn')) b.classList.toggle('active', b.dataset.delay === T.delay);

  const fixes = L.toneFixes?.[slot.instrument] ?? L.toneFixes?.vocal ?? [];
  if (changed('toneFixes', [toneSlot, fixes.map((f) => f.id)])) {
    $('#toneFixes').replaceChildren(
      ...fixes.map((f) => {
        const b = el('button', { class: 'fix-btn', type: 'button' }, [el('b', { text: f.label }), el('span', { class: 'muted small', text: f.hint })]);
        b.addEventListener('click', () => toneSend({ type: 'toneFix', fix: f.id }));
        return b;
      }),
    );
  }

  // Live level, and listening for compression (their loudest part) or the gate (quiet: the mic's hiss).
  const levels = new Map(s.inventory.rows.map((r) => [r.id, r.levelDb ?? -128]));
  const db = Math.max(...T.channels.map((c) => levels.get(c) ?? -128));
  $('#toneMeter').firstChild.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
  const box = $('#toneListen');
  if (!toneListen) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  toneListen.samples.push(db);
  const left = Math.max(0, Math.ceil((toneListen.until - Date.now()) / 1000));
  box.textContent =
    toneListen.kind === 'comp' || toneListen.kind === 'gain' || toneListen.kind === 'pops'
      ? `Have ${first} ${slot.instrument === 'vocal' ? 'sing' : 'play'} the loudest part of a song… ${left}s`
      : `Quiet please: nobody on ${first}'s ${slot.instrument === 'vocal' ? 'mic' : slot.name.toLowerCase()} for ${left}s (measuring its hiss)`;
  if (Date.now() < toneListen.until) return;
  const xs = [...toneListen.samples].sort((a, b) => a - b);
  const L0 = toneListen;
  toneListen = null;
  if (L0.kind === 'gain') {
    const loud = xs.filter((x) => x > -60);
    if (loud.length < 10) {
      box.hidden = false;
      box.textContent = `Didn't hear ${first}. Check they're on channel ${T.channels[0]} and try again while they sing out.`;
      setTimeout(() => !toneListen && (box.hidden = true), 4000);
      return;
    }
    toneSend({ type: 'toneGain', loudDb: loud[Math.floor(loud.length * 0.95)] });
  } else if (L0.kind === 'pops') {
    const loud = xs.filter((x) => x > -50);
    if (loud.length < 10) {
      box.hidden = false;
      box.textContent = `Didn't hear ${first} loud enough. Try again while they sing out.`;
      setTimeout(() => !toneListen && (box.hidden = true), 4000);
      return;
    }
    toneSend({ type: 'tonePops', loudDb: loud[Math.floor(loud.length * 0.9)] });
  } else if (L0.kind === 'comp') {
    const loud = xs.filter((x) => x > -50);
    if (loud.length < 10) {
      box.hidden = false;
      box.textContent = `Didn't hear ${first} loud enough to set it. Try again while they sing out.`;
      setTimeout(() => !toneListen && (box.hidden = true), 4000);
      return;
    }
    const loudDb = loud[Math.floor(loud.length * 0.9)];
    toneSend({ type: 'toneComp', preset: L0.preset, loudDb });
  } else {
    const floorDb = xs[Math.floor(xs.length * 0.5)];
    if (floorDb > -35) {
      box.hidden = false;
      box.textContent = "That wasn't quiet: there was sound on the mic. Try again when it's silent.";
      setTimeout(() => !toneListen && (box.hidden = true), 4000);
      return;
    }
    toneSend({ type: 'toneGate', on: true, floorDb });
  }
}

// ---------- Effects: setup, reverb level, help for a reverb that sounds wrong ----------
const FX_HELP = [
  ['Washy: words blur together', 'Shorten Decay to about 1.4 s and set Pre-delay to 30–40 ms, so each word lands before the reverb starts. If it is still washy, use "Too much reverb" above.'],
  ['Muddy: the low end gets thick', 'Raise the reverb\'s Low cut to 250–300 Hz. Reverb on low notes only adds mud.'],
  ['Splashy or hissy: bright and sizzly', "Lower the High cut / Damping to about 5–6 kHz. Bright reverb makes S's and cymbals splash."],
  ['Like a cave: far too long', 'Decay down to 1.2–1.5 s, and pick Plate or a Room rather than a big Hall.'],
  ['Dry and harsh: no space at all', 'Check the singers\' reverb is "Normal" in their Tone, then use "Can\'t hear the reverb". If the reverb itself is very short, Decay up to 1.6–1.8 s.'],
  ['Only one singer sounds wrong', 'Open their Tone and pick Dry, A little or More. Save it to them so it comes back next week.'],
  ['Feedback or ringing when it is up', 'Use "Too much reverb", and lower the High cut to 5 kHz. Reverb on a loud wedge or an omni mic can ring.'],
];
function renderEffects(s) {
  const E = s.effects;
  $('#fxFold').hidden = !E;
  if (!E) return;
  const st = E.settings;
  const opts = (none) => [...(none ? [['', 'No delay']] : []), ...[1, 2, 3, 4].map((n) => [String(n), `FX${n}`])];
  if (changed('fxPick', [st.reverbFx, st.delayFx])) {
    $('#fxReverb').replaceChildren(...opts(false).map(([v, t]) => el('option', { value: v, text: t })));
    $('#fxDelay').replaceChildren(...opts(true).map(([v, t]) => el('option', { value: v, text: t })));
    $('#fxReverb').value = String(st.reverbFx ?? 1);
    $('#fxDelay').value = st.delayFx ? String(st.delayFx) : '';
    for (const x of document.querySelectorAll('.fx-slot-r')) x.textContent = `FX${st.reverbFx ?? 1}`;
    for (const x of document.querySelectorAll('.fx-slot-d')) x.textContent = st.delayFx ? `FX${st.delayFx}` : 'not set';
  }
  for (const b of document.querySelectorAll('#fxNote .seg-btn')) b.classList.toggle('active', b.dataset.note === st.delayNote);
  $('#fxTimeStatus').textContent = E.running?.delay ? `Automatic: Mix Assistant sets FX${st.delayFx}'s delay time for each light-delay song${E.delaySetMs ? ` (now ${E.delaySetMs} ms)` : ''}.` : st.delayFx ? 'Manual for now: the time is shown on each song. Let Mix Assistant run the delay (below) to have it set automatically.' : 'Pick which effect is the delay above.';
  // Run the effects: setup cards, and the "does X Air show this?" check.
  const card = (box, kind, fx, label) => {
    const run = E.running?.[kind];
    const key = [kind, fx, run, !!E.ask];
    if (!changed(`fxRun-${kind}`, key)) return;
    if (!fx) return box.replaceChildren();
    const btn = el('button', { class: `btn btn-small${run ? ' btn-ghost' : ''}`, type: 'button', text: run ? 'Stop running it' : `Set up the ${label} for me` });
    btn.disabled = !!E.ask;
    btn.addEventListener('click', () => send(run ? { type: 'fxForget', kind } : { type: 'fxSetup', kind }));
    box.replaceChildren(el('div', {}, [el('b', { text: `${label[0].toUpperCase()}${label.slice(1)} (FX${fx}): ` }), el('span', { text: run ? `run by Mix Assistant · ${run}` : 'set by hand in X Air' })]), btn);
  };
  card($('#fxRunReverb'), 'reverb', st.reverbFx, 'reverb');
  card($('#fxRunDelay'), 'delay', st.delayFx, 'delay');
  $('#fxAsk').hidden = !E.ask;
  if (E.ask) $('#fxAskText').innerHTML = '';
  if (E.ask) $('#fxAskText').append(el('b', { text: 'Look at X Air → Effects → ' + `FX${E.ask.fx}. ` }), el('span', { text: `It should now be ${E.ask.label} with ${E.ask.shows.join(' · ')}. Does it?` }));
  // Reverb fixes: done directly when Mix Assistant runs the reverb, otherwise how-to.
  const runningReverb = !!E.running?.reverb;
  $('#fxTweaks').hidden = !runningReverb;
  $('#fxHelp').hidden = runningReverb;
  $('#fxTweakNote').textContent = runningReverb ? (E.note ? `Last change: ${E.note}` : 'Tap what you hear; each tap is a small change. ') : '';
  if (runningReverb && changed('fxTweaks', E.tweaks.map((t) => t.id))) {
    $('#fxTweaks').replaceChildren(
      ...E.tweaks.map((t) => {
        const [title, hint] = t.label.split(': ');
        const b = el('button', { class: 'fix-btn', type: 'button' }, [el('b', { text: title }), el('span', { class: 'muted small', text: hint ?? '' })]);
        b.addEventListener('click', () => send({ type: 'fxTweak', id: t.id }));
        return b;
      }),
      (() => {
        const u = el('button', { class: 'fix-btn', type: 'button' }, [el('b', { text: 'Undo' }), el('span', { class: 'muted small', text: 'the last reverb change' })]);
        u.addEventListener('click', () => send({ type: 'fxUndo' }));
        return u;
      })(),
    );
  }
  if (document.activeElement !== $('#fxFollow')) $('#fxFollow').checked = !!st.follow;
  if (document.activeElement !== $('#fxSpeechDry')) $('#fxSpeechDry').checked = !!st.speechDry;
  $('#fxReverbNow').textContent = E.reverbDb === null ? '' : `(level ${E.reverbDb > 0 ? '+' : ''}${E.reverbDb} dB)`;
  if (changed('fxHelp', [st.reverbFx])) {
    $('#fxHelp').replaceChildren(
      ...FX_HELP.map(([q, a]) => {
        const d = el('details', { class: 'fx-q' }, [el('summary', { text: q }), el('p', { text: a.startsWith('Open') || a.startsWith('Use') || a.startsWith('Check') ? a : `In X Air: Effects → FX${st.reverbFx ?? 1} (the reverb): ${a}` })]);
        return d;
      }),
    );
  }
}
$('#fxReverb').addEventListener('change', (e) => send({ type: 'effects', settings: { reverbFx: Number(e.target.value) } }));
$('#fxDelay').addEventListener('change', (e) => send({ type: 'effects', settings: { delayFx: e.target.value ? Number(e.target.value) : null } }));
$('#fxFollow').addEventListener('change', (e) => send({ type: 'effects', settings: { follow: e.target.checked } }));
$('#fxSpeechDry').addEventListener('change', (e) => send({ type: 'effects', settings: { speechDry: e.target.checked } }));
for (const b of document.querySelectorAll('#fxNote .seg-btn')) b.addEventListener('click', () => send({ type: 'effects', settings: { delayNote: b.dataset.note } }));
$('#fxYes').addEventListener('click', () => latest?.effects?.ask && send({ type: 'fxAnswer', kind: latest.effects.ask.kind, ok: true }));
$('#fxNo').addEventListener('click', () => latest?.effects?.ask && send({ type: 'fxAnswer', kind: latest.effects.ask.kind, ok: false }));
$('#fxBack').addEventListener('click', () => latest?.effects?.ask && send({ type: 'fxCancel', kind: latest.effects.ask.kind }));
$('#fxLess').addEventListener('click', () => send({ type: 'effectsNudge', which: 'reverb', db: -1.5 }));
$('#fxMore').addEventListener('click', () => send({ type: 'effectsNudge', which: 'reverb', db: 1.5 }));

// ---------- ProPresenter: follow the song that's up ----------
function renderPro(s) {
  const P = s.setlist?.pro;
  if (!P) return;
  $('#proBar').hidden = !P.host;
  const f = $('#proFollow');
  f.classList.toggle('on', !!P.follow);
  f.setAttribute('aria-pressed', String(!!P.follow));
  f.textContent = P.follow ? '● Following ProPresenter' : 'Follow ProPresenter';
  let msg = '';
  if (!P.follow) msg = 'Off: tap songs yourself.';
  else if (P.error) msg = P.error;
  else if (!P.connected) msg = 'Connecting…';
  else if (!P.match) msg = 'Connected. Waiting for a song to go up.';
  else if (P.match.song) msg = `Up now: ${P.match.song}${P.section && P.sections ? ` · ${P.section}` : ''}`;
  else msg = `Up now: "${P.match.name}" (not a song in this set, so nothing changed)`;
  $('#proStatus').textContent = msg;
  $('#proStatus').classList.toggle('music-warn', !!(P.follow && P.error));
  if (document.activeElement !== $('#proSections')) $('#proSections').checked = P.sections !== false;
  if (changed('proForm', [P.host, P.port]) && document.activeElement?.closest?.('#proForm') == null) {
    $('#proHost').value = P.host ?? '';
    $('#proPort').value = P.port ?? '';
  }
}
$('#proSections').addEventListener('change', (e) => send({ type: 'proPresenter', sections: e.target.checked }));
$('#proFollow').addEventListener('click', () => send({ type: 'proPresenter', follow: !latest?.setlist?.pro?.follow }));
$('#proForm').addEventListener('submit', (e) => {
  e.preventDefault();
  send({ type: 'proPresenter', host: $('#proHost').value, port: $('#proPort').value, follow: true });
});
$('#proRemove').addEventListener('click', () => send({ type: 'proPresenter', host: '', port: '' }));

$('#scDelayBtn').addEventListener('click', () => {
  const L = latest?.setlist;
  const idx = L?.currentSong;
  const song = idx !== null && idx !== undefined ? L.current?.songs[idx] : null;
  if (song) send({ type: 'setSongDelay', index: idx, delay: !song.delay });
});
// Tap tempo: tap along with the song; four taps or more sets the tempo.
let taps = [];
$('#scTap').addEventListener('click', () => {
  const now = performance.now();
  taps = [...taps.filter((t) => now - t < 3000), now];
  const n = taps.length;
  $('#scTap').textContent = n < 4 ? `Tap… ${n}` : 'Tap tempo';
  if (n >= 4) {
    const gaps = taps.slice(1).map((t, i) => t - taps[i]);
    const bpm = Math.round(60000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length));
    const idx = latest?.setlist?.currentSong;
    if (idx !== null && idx !== undefined && bpm >= 40 && bpm <= 220) send({ type: 'setSongDelay', index: idx, bpm });
  }
});
$('#scUseHearing').addEventListener('click', () => {
  const idx = latest?.setlist?.currentSong;
  if (!hearingSuggestion || idx === null || idx === undefined) return;
  send({ type: 'setSongLeads', index: idx, lead: hearingSuggestion.lead, harmonies: hearingSuggestion.harmonies });
});
$('#scPrev').addEventListener('click', () => {
  const idx = latest?.setlist?.currentSong;
  if (idx) send({ type: 'playSong', index: idx - 1 });
});
$('#scNext').addEventListener('click', () => {
  const idx = latest?.setlist?.currentSong;
  send({ type: 'playSong', index: idx === null || idx === undefined ? 0 : idx + 1 });
});

$('#setPick').addEventListener('change', (e) => e.target.value && send({ type: 'openSet', id: e.target.value }));
$('#nextSongBtn').addEventListener('click', () => send({ type: 'nextSong' }));
$('#noSongBtn').addEventListener('click', () => send({ type: 'playSong', index: null }));
$('#addSongForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!$('#addSongTitle').value.trim()) return;
  send({ type: 'addSong', title: $('#addSongTitle').value, key: $('#addSongKey').value });
  $('#addSongTitle').value = '';
  $('#addSongKey').value = '';
});
$('#newSetForm').addEventListener('submit', (e) => {
  e.preventDefault();
  send({ type: 'newSet', title: $('#newSetTitle').value || 'Sunday' });
  $('#newSetTitle').value = '';
  $('#editSetFold').open = true;
});
let confirmDeleteSet = false;
$('#deleteSetBtn').addEventListener('click', () => {
  const id = latest?.setlist?.current?.id;
  if (!id) return;
  if (!confirmDeleteSet) {
    confirmDeleteSet = true;
    $('#deleteSetBtn').textContent = 'Tap again to delete this set';
    setTimeout(() => {
      confirmDeleteSet = false;
      $('#deleteSetBtn').textContent = 'Delete this set';
    }, 4000);
    return;
  }
  confirmDeleteSet = false;
  $('#deleteSetBtn').textContent = 'Delete this set';
  send({ type: 'deleteSet', id });
});
$('#addPersonForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!$('#addPersonName').value.trim()) return;
  send({ type: 'savePerson', person: { name: $('#addPersonName').value, instruments: [] } });
  $('#addPersonName').value = '';
});
$('#addSlotBtn').addEventListener('click', () => send({ type: 'saveSlot', slot: { name: 'New position', instrument: 'other', left: '', right: '' } }));

// ---------- PA setup ----------
// Gain check: each channel's loudest moment over the last few seconds, against the target window.
const GAIN_HOLD_MS = 3000;
const gainPeaks = new Map(); // id -> { db, at }
const floorSamples = new Map(); // id -> [{ db, at }] for the hiss check
const pct = (db) => Math.max(0, Math.min(100, ((db + 60) / 60) * 100));

function gainVerdict(peak) {
  if (peak === null || peak < -50) return ['idle', 'Waiting for sound…'];
  if (peak > -3) return ['clip', `Too hot: lower the gain about ${Math.round(peak + 15)} dB`];
  if (peak > -9) return ['hot', `A bit hot: lower about ${Math.round(peak + 15)} dB`];
  if (peak >= -21) return ['good', 'Good'];
  return ['low', `Too quiet: raise the gain about ${Math.round(-15 - peak)} dB`];
}

function renderPa(s) {
  const now = Date.now();
  const rows = s.inventory.rows.filter((r) => r.name && !r.locked && r.role !== 'none');
  // Gain check
  const items = rows.map((r) => {
    const prev = gainPeaks.get(r.id);
    let peak = r.levelDb;
    if (prev && now - prev.at < GAIN_HOLD_MS && prev.db >= r.levelDb) peak = prev.db;
    else gainPeaks.set(r.id, { db: r.levelDb, at: now });
    const [kind, text] = gainVerdict(peak);
    const fill = el('div', { class: 'fill' });
    fill.style.width = `${pct(peak)}%`;
    const target = el('div', { class: 'target' });
    target.style.left = `${pct(-21)}%`;
    target.style.width = `${pct(-9) - pct(-21)}%`;
    return el('li', {}, [
      el('span', { class: 'gname', text: r.name }),
      el('div', { class: 'gbar' }, [target, fill]),
      el('span', { class: 'gval', text: peak < -50 ? '–' : `${peak.toFixed(0)} dB` }),
      el('span', { class: `gverdict v-${kind}`, text }),
    ]);
  });
  $('#gainList').replaceChildren(...(items.length ? items : [el('li', {}, [el('span', { text: 'No named channels yet. Name them in the X Air app.' })])]));

  // Hiss check: the quietest level of each open channel over the last 10 seconds.
  const hissy = [];
  for (const r of s.inventory.rows) {
    if (r.locked) continue;
    const list = (floorSamples.get(r.id) ?? []).filter((x) => now - x.at < 10000);
    if (!list.length || now - list[list.length - 1].at > 400) list.push({ db: r.levelDb, at: now });
    floorSamples.set(r.id, list);
    const floor = Math.min(...list.map((x) => x.db));
    // Hiss sits roughly between -62 and -40 dB. Louder than that, something is still making sound.
    if (r.on && list.length > 15 && floor > -62) hissy.push([r, floor]);
  }
  const playing = hissy.filter(([, f]) => f > -40);
  const hiss = hissy.filter(([, f]) => f <= -40);
  $('#hissList').replaceChildren(
    ...hiss.map(([r, f]) => el('li', { class: 'lvl-warn' }, [el('span', { class: 'msg', text: `${r.label} ${r.name || '(no name)'}: hiss at ${f.toFixed(0)} dB${r.name ? '' : ' · unused? mute it'}` })])),
    ...(playing.length
      ? [el('li', { class: 'lvl-info' }, [el('span', { class: 'msg', text: `Still making sound, so it can't be checked yet: ${playing.map(([r]) => r.name || r.label).join(', ')}. Stop them and wait 10 seconds.` })])]
      : []),
    ...(!hissy.length ? [el('li', { class: 'lvl-ok' }, [el('span', { class: 'msg', text: 'No hissy open channels right now (checked when the room is quiet).' })])] : []),
  );

  // Knob positions
  const pa = s.pa;
  if (pa) {
    $('#paVenue').textContent = pa.venueName ? `Venue: ${pa.venueName}. Settings below are saved for this venue.` : 'No venue chosen: settings are saved as the default. Choose or save a venue on the booth Mac to keep them per venue.';
    const form = $('#paForm');
    if (!form.dataset.built) {
      form.dataset.built = '1';
      for (const f of pa.fields) form.append(el('label', {}, [f.label, el('input', { id: `pa-${f.id}`, maxlength: '40', autocomplete: 'off' })]));
      form.append(el('div', { class: 'actions' }, [el('button', { class: 'btn', type: 'submit', text: 'Save PA settings' })]));
    }
    for (const f of pa.fields) {
      const input = $(`#pa-${f.id}`);
      if (document.activeElement !== input && !input.dataset.dirty) input.value = pa.values[f.id] ?? '';
    }
    $('#paSaved').textContent = pa.values.savedAt ? `Last saved ${new Date(pa.values.savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.` : 'Not saved yet.';
  }

  // Test noise is played by the booth Mac itself.
  const onMac = !!s.mac;
  $('#noiseBtn').disabled = !onMac;
  if (!onMac) $('#noiseNote').textContent = 'Test noise plays from the booth Mac: open the PA setup tab there to start it.';
}
$('#paForm').addEventListener('input', (e) => {
  if (e.target.tagName === 'INPUT') e.target.dataset.dirty = '1';
});
$('#paForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const fields = {};
  for (const f of latest?.pa?.fields ?? []) {
    const input = $(`#pa-${f.id}`);
    fields[f.id] = input.value;
    delete input.dataset.dirty;
  }
  send({ type: 'savePa', fields });
});

// Pink noise from the Mac's speakers output (which feeds the XR18 music channel), about -20 dBFS.
let noise = null;
function stopNoise() {
  if (!noise) return;
  clearTimeout(noise.timer);
  noise.ctx.close();
  noise = null;
  $('#noiseBtn').textContent = 'Play test noise';
  $('#noiseBtn').classList.remove('playing');
}
$('#noiseBtn').addEventListener('click', async () => {
  if (noise) return stopNoise();
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const seconds = 8;
  const buf = ctx.createBuffer(2, ctx.sampleRate * seconds, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    // Paul Kellet's pink noise filter.
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < d.length; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856;
      b4 = 0.55 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.016898;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    }
  }
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  const gain = ctx.createGain();
  gain.gain.value = 0.5; // measured: about -20 dBFS RMS, peaks about -7 dBFS
  src.connect(gain).connect(ctx.destination);
  src.start();
  noise = { ctx, timer: setTimeout(stopNoise, 90000) }; // never left running by accident
  $('#noiseBtn').textContent = 'Stop test noise';
  $('#noiseBtn').classList.add('playing');
});
// ---------- connect an iPad (QR code, booth Mac only) ----------
let qrFor = '';
function connectLink(s) {
  const base = s.addresses?.[0];
  if (!base) return null;
  return s.pin ? `${base}/#pin=${s.pin}` : `${base}/`;
}
function renderConnect(s) {
  const link = connectLink(s);
  if (!link || link === qrFor) return;
  qrFor = link;
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  } catch {
    $('#qr').textContent = '';
  }
  const addr = s.addresses[0].replace('http://', '');
  $('#connectFallback').textContent = `No camera? In Safari on the iPad, go to ${addr}${s.pin ? ` and enter PIN ${s.pin}` : ''}.`;
}
function openConnect() {
  if (latest) renderConnect(latest);
  $('#connectDialog').showModal();
}
$('#share').addEventListener('click', openConnect);
$('#connectBtn').addEventListener('click', openConnect);

// One-time hint on an iPad that opened the QR link in Safari.
if (linkPin && !standalone) {
  let seen = false;
  try {
    seen = localStorage.getItem('mixHomeTipSeen') === '1';
  } catch {
    /* fine */
  }
  if (!seen) $('#homeTip').hidden = false;
}
$('#homeTipOk').addEventListener('click', () => {
  $('#homeTip').hidden = true;
  try {
    localStorage.setItem('mixHomeTipSeen', '1');
  } catch {
    /* fine */
  }
});

// ---------- setup checklist (every device) ----------
let manualKey = '';
/** Draws the checklist; returns how many items still need attention. */
function renderChecklist(c) {
  if (!c) return 0;
  $('#autoChecks').replaceChildren(
    ...c.auto.map((i) =>
      el('li', { class: i.ok ? 'ok' : 'bad' }, [
        el('span', { class: 'mark', text: i.ok ? '✓' : '!' }),
        el('span', { class: 'msg', text: i.label }),
        el('span', { class: 'detail', text: i.detail ?? '' }),
      ]),
    ),
  );
  const key = JSON.stringify(c.manual);
  if (key !== manualKey) {
    manualKey = key;
    $('#manualChecks').replaceChildren(
      ...c.manual.map((i) => {
        const box = el('input', { type: 'checkbox', id: `chk-${i.id}` });
        box.checked = i.done;
        box.addEventListener('change', () => send({ type: 'checkItem', id: i.id, done: box.checked }));
        return el('li', { class: i.done ? 'done' : '' }, [el('label', { for: `chk-${i.id}` }, [box, el('span', { text: i.label })])]);
      }),
    );
  }
  $('#venueNote').hidden = !c.venue;
  if (c.venue) $('#venueNote').textContent = `${c.venue.name}${c.venue.notes ? `: ${c.venue.notes}` : ''}`;
  const total = c.auto.length + c.manual.length;
  const done = c.auto.filter((i) => i.ok).length + c.manual.filter((i) => i.done).length;
  $('#checkProgress').textContent = `${done} of ${total} done`;
  return total - done;
}

// ---------- this Mac (only shown on the booth Mac's own screen) ----------
let confirmUpdate = false;
let venuesKey = '';
function renderConnection(s) {
  const m = s.mac;
  const c = m.connection;
  const sel = $('#connPref');
  if (!sel.options.length) for (const [k, label] of Object.entries(c.modes)) sel.append(el('option', { value: k, text: k === 'auto' ? `${label} (recommended)` : label }));
  if (document.activeElement !== sel) sel.value = c.mode;
  sel.disabled = c.fixed;
  const p = s.status.path;
  const now = !s.status.connected ? 'Not connected to the mixer right now.' : p && p.kind !== 'local' ? `Using ${p.label}${p.port ? ` (${p.port})` : ''} to reach the mixer at ${p.mixerIp}.` : `Connected to the mixer at ${s.status.host}.`;
  $('#connStatus').textContent = c.fixed
    ? `Set to a fixed mixer address in config.json. ${now}`
    : c.mode !== 'auto' && !c.preferenceMet
      ? `${now} The ${c.mode === 'cable' ? 'cable' : 'Wi-Fi'} connection isn't reaching the mixer, so it's using what works.`
      : now;

  // Venues
  const vkey = JSON.stringify([m.venues, m.venue]);
  if (vkey !== venuesKey) {
    venuesKey = vkey;
    const vs = $('#venueSel');
    vs.replaceChildren(el('option', { value: '', text: m.venues.length ? 'No venue chosen' : 'No venues saved yet' }), ...m.venues.map((v, i) => el('option', { value: String(i), text: v.name })));
    vs.value = m.venue === null ? '' : String(m.venue);
    const v = m.venue === null ? null : m.venues[m.venue];
    $('#venueEditSummary').textContent = v ? `Edit venue "${v.name}"` : 'Save this setup as a venue';
    if (document.activeElement !== $('#venueName')) $('#venueName').value = v?.name ?? '';
    if (document.activeElement !== $('#venueNotes')) $('#venueNotes').value = v?.notes ?? '';
    $('#venueDelete').hidden = !v;
  }
}
$('#connPref').addEventListener('change', (e) => send({ type: 'setConnection', mode: e.target.value }));
let confirmModel = '';
function renderMixerModel(s) {
  const mm = s.mixerModel;
  if (!mm) return;
  const sel = $('#mixerModel');
  if (!sel.options.length) for (const m of mm.models) sel.append(el('option', { value: m.id, text: m.label }));
  if (document.activeElement !== sel && !confirmModel) sel.value = mm.id;
  sel.disabled = mm.fixed;
  $('#mixerModelConfirm').hidden = !confirmModel;
  $('#mixerModelNote').textContent = confirmModel
    ? `Switch to the ${confirmModel.toUpperCase()}? Mix Assistant restarts (about 10 seconds) and looks for that mixer. Your people, songs and saved tones are kept.`
    : mm.fixed
      ? `Set to ${mm.short} in config.json.`
      : mm.tested
        ? `Using the ${mm.short}: ${mm.channels} channels. Only change this if you've changed mixers.`
        : `Using the ${mm.short}: ${mm.channels} channels. Not tested on a real ${mm.short} yet: check the list in docs/ROADMAP.md before a service. The feedback catcher is off on this mixer for now.`;
}
$('#mixerModel').addEventListener('change', (e) => {
  const v = e.target.value;
  confirmModel = v === latest?.mixerModel?.id ? '' : v;
  if (latest) renderMixerModel(latest);
});
$('#mixerModelYes').addEventListener('click', () => {
  if (confirmModel) send({ type: 'setMixerModel', model: confirmModel });
  confirmModel = '';
  $('#mixerModelConfirm').hidden = true;
  $('#mixerModelNote').textContent = 'Restarting…';
});
$('#mixerModelNo').addEventListener('click', () => {
  confirmModel = '';
  if (latest) renderMixerModel(latest);
});
$('#venueSel').addEventListener('change', (e) => send({ type: 'selectVenue', index: e.target.value === '' ? null : Number(e.target.value) }));
$('#venueForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const idx = latest?.mac?.venue;
  const sameName = idx !== null && idx !== undefined && latest.mac.venues[idx]?.name === $('#venueName').value.trim();
  send({ type: 'saveVenue', index: sameName ? idx : undefined, name: $('#venueName').value, notes: $('#venueNotes').value, connection: $('#connPref').value });
  venuesKey = '';
});
$('#venueDelete').addEventListener('click', () => {
  const idx = latest?.mac?.venue;
  if (idx === null || idx === undefined) return;
  send({ type: 'deleteVenue', index: idx });
  venuesKey = '';
});

function renderMac(s) {
  const m = s.mac;
  $('#macCard').hidden = !m;
  if (!m) return;
  renderConnection(s);
  renderMixerModel(s);
  const u = m.update ?? {};
  $('#macVersion').textContent = `Mix Assistant ${u.current ?? ''}`;
  $('#updCheck').disabled = !!u.checking || !!u.updating;
  $('#updCheck').textContent = u.checking ? 'Checking…' : 'Check for updates';
  $('#updInstall').hidden = !u.available || u.updating;
  $('#updInstall').textContent = confirmUpdate ? `Tap again to update to ${u.latest}` : `Update to ${u.latest}`;
  $('#updNote').textContent = u.updating
    ? `${u.step ?? 'Updating'}… Mix Assistant restarts by itself; the mixer keeps running.`
    : u.error
      ? u.error
      : u.available
        ? "Updating takes about a minute and restarts Mix Assistant (the mixer keeps running). Don't update during a service."
        : u.latest
          ? 'Up to date.'
          : '';
  $('#practiceBtn').textContent = m.practice ? 'Stop practice mode' : 'Start practice mode';
  $('#practiceLink').hidden = !m.practice;
  $('#practiceLink').href = `http://localhost:${m.practicePort ?? 8081}`;
}
$('#updCheck').addEventListener('click', () => send({ type: 'checkUpdate' }));
$('#updInstall').addEventListener('click', () => {
  if (!confirmUpdate) {
    confirmUpdate = true;
    setTimeout(() => (confirmUpdate = false), 5000);
    if (latest) renderMac(latest);
    return;
  }
  confirmUpdate = false;
  send({ type: 'installUpdate' });
});
$('#practiceBtn').addEventListener('click', () => {
  const on = !latest?.mac?.practice;
  send({ type: 'practice', on });
  if (on) setTimeout(() => window.open(`http://localhost:${latest?.mac?.practicePort ?? 8081}`, '_blank'), 2500);
});

// ---------- walk-in player ----------
let plKey = '';
function renderMusic(s) {
  const m = s.music;
  const pls = s.playlists ?? [];
  if (!m || !m.available) {
    $('#npTrack').textContent = 'Music control works on the booth Mac';
    $('#npArtist').textContent = '';
  } else if (!m.running) {
    $('#npTrack').textContent = `${m.label} isn't open`;
    $('#npArtist').textContent = '"Fade music in" opens it';
  } else {
    $('#npTrack').textContent = m.track || (m.playing ? 'Playing' : 'Paused');
    $('#npArtist').textContent = [m.artist, m.playing ? '' : 'paused'].filter(Boolean).join(' · ');
  }
  const warn = m?.error || (m && m.internet === false ? `The Mac has no internet, so ${m.label} can only play downloaded playlists.` : '');
  $('#musicWarn').hidden = !warn;
  $('#musicWarn').textContent = warn || '';
  $('#mPlay').replaceChildren(ic(m?.playing ? 'pause' : 'play'));
  const key = JSON.stringify(pls);
  if (key !== plKey) {
    plKey = key;
    const sel = $('#plSelect');
    const keep = sel.value;
    sel.replaceChildren(el('option', { value: '', text: "Whatever's loaded in the player" }), ...pls.map((p, i) => el('option', { value: String(i), text: p.name })));
    if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
    else if (pls.length) sel.value = '0';
    $('#plList').replaceChildren(
      ...pls.map((p, i) => {
        const rm = el('button', { class: 'btn btn-small btn-ghost', type: 'button', text: 'Remove' });
        rm.addEventListener('click', () => send({ type: 'removePlaylist', index: i }));
        return el('li', {}, [el('span', { text: p.name }), rm]);
      }),
    );
  }
}
$('#walkinStart').addEventListener('click', () => {
  const v = $('#plSelect').value;
  send({ type: 'walkinStart', playlist: v === '' ? null : Number(v) });
});
$('#walkinEnd').addEventListener('click', () => send({ type: 'walkinEnd' }));
$('#mPrev').addEventListener('click', () => send({ type: 'music', action: 'previous' }));
$('#mNext').addEventListener('click', () => send({ type: 'music', action: 'next' }));
$('#mPlay').addEventListener('click', () => send({ type: 'music', action: latest?.music?.playing ? 'pause' : 'play' }));
$('#plForm').addEventListener('submit', (e) => {
  e.preventDefault();
  send({ type: 'addPlaylist', name: $('#plName').value, link: $('#plLink').value });
  $('#plName').value = '';
  $('#plLink').value = '';
});
$('#clearAlerts').addEventListener('click', () => send({ type: 'clearAlerts' }));

// Keep the screen awake where the browser allows it.
async function keepAwake() {
  try {
    await navigator.wakeLock?.request('screen');
  } catch {
    /* not supported here */
  }
}
document.addEventListener('click', keepAwake, { once: true });
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && keepAwake());

// ---------- Volunteer mode (default) and Tech mode ----------
// Volunteers see what a Sunday needs; engineering settings, the console and network/updates
// are in Tech mode for the tech lead. Remembered per device.
let tech = false;
try {
  tech = localStorage.getItem('mixTech') === '1';
} catch {
  /* fine */
}
function setTech(on) {
  tech = on;
  document.body.classList.toggle('tech', on);
  $('#techBtn').classList.toggle('on', on);
  $('#techBtn').replaceChildren(ic('gear'), ...(on ? ['Tech mode'] : []));
  try {
    localStorage.setItem('mixTech', on ? '1' : '0');
  } catch {
    /* fine */
  }
  if (!on && (currentTab === 'mixer' || currentTab === 'pa')) showTab('auto');
  keys.mixNow = null;
  keys.readySteps = null;
}
// ⚙︎ opens a small menu: Tech mode, and the welcome again.
$('#techBtn').addEventListener('click', () => {
  $('#menuTech').checked = tech;
  $('#menuVersion').textContent = latest ? `Mix Assistant ${latest.status?.version ?? ''}` : '';
  $('#menuDlg').showModal();
});
$('#menuClose').addEventListener('click', () => $('#menuDlg').close());
$('#menuTech').addEventListener('change', (e) => setTech(e.target.checked));
$('#menuWelcome').addEventListener('click', () => {
  $('#menuDlg').close();
  openWelcome(true);
});
setTech(tech);

// ---------- plain words (Volunteer mode) ----------
const amount = (db) => (db < 2 ? 'a touch' : db < 4 ? 'a little' : db < 7 ? 'noticeably' : 'a lot');
/** Turns engineer phrasing ("band −1.5 dB") into plain words ("band down a touch"). Tech mode: unchanged. */
function plain(t) {
  if (tech || !t) return t;
  return String(t)
    .replace(/pulled down 3 dB and added a [^ ]+ dB narrow cut at [\d.]+ ?k?Hz/, 'turned it down a little and cut the ringing tone')
    .replace(/feedback at [\d.]+ ?k?Hz/, 'feedback')
    .replace(/Gain (up|down) [\d.]+ dB to [+−-]?[\d.]+ dB/, 'Level set')
    .replace(/\s*\([^)]*(?:ms|BPM|dB)[^)]*\)/g, '')
    .replace(/([+−-])\s?(\d+(?:\.\d+)?) ?dB/g, (m, sign, n) => `${sign === '+' ? 'up' : 'down'} ${amount(Number(n))}`)
    .replace(/(\d+(?:\.\d+)?) ?dB/g, (m, n) => amount(Number(n)));
}
/** "Muddy: −4 dB at 300 Hz" → "Muddy" (Volunteer mode). */
function plainNote(note) {
  if (tech || !note) return note;
  const head = String(note).split(':')[0];
  return plain(head);
}
/** What's been done to a channel's sound, as outcomes: "rumble cut · less muddy · evened out (medium)". */
function plainTone(m, instrument) {
  if (!m) return '';
  const parts = [];
  if (m.hpOn && m.hpHz >= 85) parts.push(instrument === 'vocal' ? 'rumble and pops cut' : 'low rumble cut');
  if (m.eqOn !== false) {
    for (const k of ['b1', 'b2', 'b3', 'b4']) {
      const b = m[k];
      if (!b || !Number.isFinite(b.db) || Math.abs(b.db) < 0.5 || b.type === 0 || b.type === 5) continue;
      const cut = b.db < 0;
      const hz = b.hz;
      let w;
      if (cut && b.q >= 6) w = 'a ringing tone tamed';
      else if (b.type === 4) w = cut ? 'darker' : 'more air';
      else if (hz < 170) w = cut ? 'less boom' : 'more body';
      else if (hz < 420) w = cut ? 'less muddy' : 'warmer';
      else if (hz < 800) w = cut ? 'less boxy' : 'fuller';
      else if (hz < 1700) w = cut ? (instrument === 'acoustic' ? 'less quacky' : 'less nasal') : 'cuts through more';
      else if (hz < 5000) w = cut ? 'less harsh' : instrument === 'vocal' ? 'clearer words' : 'cuts through more';
      else if (hz < 9500) w = cut ? (instrument === 'vocal' ? "softer S's" : 'less fizzy') : 'brighter';
      else w = cut ? 'darker' : 'more air';
      parts.push(`${w}${Math.abs(b.db) >= 5 ? ' (a lot)' : ''}`);
    }
  }
  const c = m.comp;
  if (c?.on && c.keyOn && c.keyType === 3) parts.push('pop guard on');
  else if (c?.on) {
    const r = [1.1, 1.3, 1.5, 2, 2.5, 3, 4, 5, 7, 10, 20, 100][c.ratio];
    parts.push(`loud and quiet lines evened out (${r <= 2 ? 'light' : r <= 3 ? 'medium' : 'firm'})`);
  }
  if (m.gate?.on) parts.push('hiss turned down between lines');
  return parts.length ? parts.join(' · ') : 'Nothing changed yet: it sounds the way it comes in.';
}

// ---------- status light and hands off ----------
let lightItems = [];
function renderLight(s) {
  const st = s.status;
  const items = []; // [level, text, action?]
  if (!st.connected) items.push(['red', st.searching ? `Looking for the mixer. Check the ${MIXER()} is on.` : "The mixer isn't connected.", null]);
  const g = s.clickGuard;
  if (st.connected && g && !g.allSafe) items.push(['red', 'The click or guide was reaching the room. Mix Assistant is fixing it.', null]);
  if (s.handsOff) items.push(['yellow', 'Hands off: Mix Assistant is paused and changing nothing.', null]);
  const now = s.automix?.now ?? [];
  const fb = now.find((t) => /^Caught feedback/.test(t));
  if (fb) items.push(['yellow', plain(fb), null]);
  const P = s.setlist?.pro;
  if (P?.follow && P.error) items.push(['yellow', "Can't reach ProPresenter, so songs won't change by themselves. Tap songs on Live.", () => showTab('auto')]);
  const left = readyLeft(s);
  if (st.connected && left > 0 && s.automix?.mode !== 'worship' && s.automix?.mode !== 'speaking') items.push(['yellow', `Getting ready: ${left} step${left > 1 ? 's' : ''} left.`, () => showTab('ready')]);
  // A dead mic only matters when someone should be on it: this song's lead singer, during worship.
  const L = s.setlist;
  const song = L?.current && L.currentSong !== null ? L.current.songs[L.currentSong] : null;
  if (song?.lead && s.automix?.mode === 'worship') {
    const pos = weekPositions(s).find((p) => p.person.id === song.lead && p.base.instrument === 'vocal');
    const row = pos && s.inventory.rows.find((r) => r.id === pos.slot.left);
    if (row && row.status === 'silent') items.push(['yellow', `${pos.person.name.split(' ')[0]}'s mic has no sound. Check the battery or that it's switched on.`, null]);
  }
  lightItems = items;
  const worst = items.some((i) => i[0] === 'red') ? 'red' : items.length ? 'yellow' : 'green';
  $('#light').className = `light ${worst}`;
  $('#statusBar').className = `status-bar ${worst}`;
  const mode = MODE_LABEL[s.automix?.mode] ?? '';
  $('#lightText').textContent = worst === 'green' ? `All good. Mix Assistant is mixing${mode && s.automix?.mode !== 'idle' ? ` · ${mode}` : ''}.` : items[0][1];
  $('#lightMore').textContent = items.length > 1 ? `+${items.length - 1} more` : worst === 'green' ? '' : 'Tap for more';
  $('#handsOffBtn').hidden = !!s.handsOff;
  $('#handsBanner').hidden = !s.handsOff;
  if ($('#lightDlg').open) fillLightDialog(s);
}
function fillLightDialog(s) {
  $('#lightList').replaceChildren(
    ...(lightItems.length
      ? lightItems.map(([lvl, text, act]) => {
          const li = el('li', { class: `lvl-${lvl === 'red' ? 'danger' : 'warn'}` }, [el('span', { text })]);
          if (act) {
            const b = el('button', { class: 'btn btn-small', type: 'button', text: 'Show me' });
            b.addEventListener('click', () => {
              $('#lightDlg').close();
              act();
            });
            li.append(b);
          }
          return li;
        })
      : [el('li', { class: 'lvl-ok' }, [el('span', { text: 'Everything is working. Nothing needs you right now.' })])]),
  );
  const alerts = (s.alerts ?? []).slice(0, 6);
  $('#lightAlerts').replaceChildren(
    ...(alerts.length ? alerts.map((a) => el('li', { class: `lvl-${a.level}` }, [el('span', { class: 'msg', text: plain(a.message) }), el('time', { text: new Date(a.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) })])) : [el('li', {}, [el('span', { class: 'muted', text: 'No messages.' })])]),
  );
}
$('#lightBtn').addEventListener('click', () => {
  if (latest) fillLightDialog(latest);
  $('#lightDlg').showModal();
});
$('#lightClose').addEventListener('click', () => $('#lightDlg').close());
$('#handsOffBtn').addEventListener('click', () => send({ type: 'handsOff', on: true }));
$('#handsResume').addEventListener('click', () => send({ type: 'handsOff', on: false }));

// ---------- Get ready: Sunday morning, in order ----------
let readyOpen = null; // the step a person opened (else the first one not done)
let readyListen = null; // { slotId, until, samples, chs }
function readySteps(s) {
  const L = s.setlist;
  const set = L?.current;
  const ready = set?.ready ?? { gain: {} };
  const c = s.checklist;
  const gearDone = !!(c && s.status.connected && c.manual.every((i) => i.done));
  const positions = set ? weekPositions(s) : [];
  const gainDone = positions.length > 0 && positions.every((p) => ready.gain?.[p.base.id]);
  return [
    { id: 'gear', title: 'Set up the gear', done: gearDone },
    { id: 'set', title: "This week's songs and people", done: !!(set && ready.set) },
    { id: 'channels', title: 'Who is on which channel', done: !!set?.channelsDone },
    { id: 'gain', title: 'Levels: one person at a time', done: gainDone },
    { id: 'roles', title: 'Who sings lead on each song', done: !!ready.roles },
    { id: 'sound', title: 'Anything sound wrong? (optional)', done: !!ready.sound },
    { id: 'go', title: "You're ready", done: false },
  ];
}
function readyLeft(s) {
  return readySteps(s).filter((x) => x.id !== 'go' && x.id !== 'sound' && !x.done).length;
}
const mark = (step, value = true, slotId = null) => send({ type: 'readyMark', step, value, slotId });

function renderReady(s) {
  const steps = readySteps(s);
  const L = s.setlist;
  const set = L?.current;
  const doneCount = steps.filter((x) => x.done && x.id !== 'go').length;
  const total = steps.length - 1;
  const first = steps.find((x) => !x.done)?.id ?? 'go';
  const open = readyOpen ?? first;
  $('#readyTitle').textContent = set ? `Get ready: ${set.title}` : 'Get ready';
  $('#readySub').textContent = doneCount === total ? 'All done. You are ready.' : `${doneCount} of ${total} done · next: ${steps.find((x) => !x.done)?.title ?? ''}`;
  $('#readyBar').style.width = `${Math.round((doneCount / total) * 100)}%`;
  renderTechSetup(s);

  // Rebuild only when something about the steps changes; live parts update below.
  const positions = set ? weekPositions(s) : [];
  const keyNow = [open, steps.map((x) => x.done), set?.id, set?.songs.length, positions.map((p) => [p.base.id, p.person.id, set?.ready?.gain?.[p.base.id]]), s.checklist?.manual, s.checklist?.auto?.map((a) => a.ok), readyListen?.slotId, s.pa?.values, L?.pco?.configured, tech];
  if (changed('readySteps', keyNow)) {
    // Park the shared cards first, so redrawing the steps can never throw them away.
    $('#setCards').append(CH_CARD, SC_CARD);
    $('#readySteps').replaceChildren(
      ...steps.map((st, i) => {
        const isOpen = st.id === open;
        const head = el('button', { class: 'ready-step-head', type: 'button' }, [
          el('span', { class: `ready-num${st.done ? ' done' : ''}`, text: st.done ? '✓' : String(i + 1) }),
          el('b', { text: st.title }),
          el('span', { class: 'muted small', text: st.done && !isOpen ? 'Done' : '' }),
        ]);
        head.addEventListener('click', () => {
          readyOpen = isOpen ? '__none' : st.id;
          keys.readySteps = null;
          renderReady(latest);
        });
        const li = el('li', { class: `ready-step${isOpen ? ' open' : ''}${st.done ? ' done' : ''}` }, [head]);
        if (isOpen) li.append(readyBody(st.id, s));
        return li;
      }),
    );
    // Shared cards: channels and song roles appear inside their steps (only while Get ready shows).
    if (currentTab === 'ready') {
      const chSlot = document.querySelector('[data-slot="channels"]');
      if (chSlot) chSlot.append(CH_CARD);
      const scSlot = document.querySelector('[data-slot="roles"]');
      if (scSlot) scSlot.append(SC_CARD);
    }
  }
  // Live: listening for a level.
  if (readyListen) {
    const levels = new Map(s.inventory.rows.map((r) => [r.id, r.levelDb ?? -128]));
    const db = Math.max(...readyListen.chs.map((c) => levels.get(c) ?? -128));
    readyListen.samples.push(db);
    const box = document.querySelector(`[data-listen="${readyListen.slotId}"]`);
    const left = Math.max(0, Math.ceil((readyListen.until - Date.now()) / 1000));
    if (box) box.textContent = `Listening… ${left}s`;
    if (Date.now() >= readyListen.until) {
      const R = readyListen;
      readyListen = null;
      const loud = R.samples.filter((x) => x > -60).sort((a, b) => a - b);
      if (loud.length < 10) {
        if (box) box.textContent = "Didn't hear them. Check they're on this channel, then try again while they sing or play out.";
        keys.readySteps = null;
      } else {
        send({ type: 'toneGain', slotId: R.slotId, loudDb: loud[Math.floor(loud.length * 0.95)] });
        keys.readySteps = null;
      }
    }
  }
  for (const m of document.querySelectorAll('#readySteps .meter[data-ch]')) {
    const levels = new Map(s.inventory.rows.map((r) => [r.id, r.levelDb ?? -128]));
    const db = Math.max(levels.get(m.dataset.ch) ?? -128, m.dataset.ch2 ? levels.get(m.dataset.ch2) ?? -128 : -128);
    m.firstChild.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    m.classList.toggle('active-now', db > ACTIVE_DB);
  }
}

function readyBody(id, s) {
  const L = s.setlist;
  const set = L?.current;
  const body = el('div', { class: 'ready-body' });
  const next = (label, onClick) => {
    const b = el('button', { class: 'btn btn-big ready-next', type: 'button', text: label });
    b.addEventListener('click', () => {
      onClick();
      readyOpen = null;
    });
    return b;
  };
  if (id === 'gear') {
    const c = s.checklist;
    body.append(el('p', { class: 'muted', text: 'Tick each one as you go. Mix Assistant checks the first few itself.' }));
    if (c?.venue) body.append(el('p', { class: 'venue-note', text: `${c.venue.name}${c.venue.notes ? `: ${c.venue.notes}` : ''}` }));
    const list = el('ul', { class: 'ready-checks' });
    for (const a of c?.auto ?? []) list.append(el('li', { class: a.ok ? 'ok' : 'bad' }, [el('span', { class: 'mark', text: a.ok ? '✓' : '…' }), el('span', { text: a.label }), el('span', { class: 'muted small', text: a.ok ? '' : a.detail ?? '' })]));
    for (const m of c?.manual ?? []) {
      const box = el('input', { type: 'checkbox', id: `rchk-${m.id}` });
      box.checked = m.done;
      box.addEventListener('change', () => send({ type: 'checkItem', id: m.id, done: box.checked }));
      list.append(el('li', { class: m.done ? 'ok' : '' }, [el('label', { for: `rchk-${m.id}` }, [box, el('span', { text: m.label })])]));
    }
    body.append(list);
    const pa = s.pa?.values ?? {};
    const marks = (s.pa?.fields ?? []).filter((f) => pa[f.id] && f.id !== 'roomLevel').map((f) => `${f.label}: ${pa[f.id]}`);
    if (marks.length) body.append(el('div', { class: 'ready-marks' }, [el('b', { text: 'Speaker marks from last time' }), ...marks.map((t) => el('div', { text: t }))]));
    const help = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Help me set up the speakers' });
    help.addEventListener('click', () => showTab('pa'));
    body.append(el('div', { class: 'row' }, [help]));
  }
  if (id === 'set') {
    if (!set) {
      body.append(el('p', { text: 'No set yet for this week.' }));
    } else {
      body.append(el('p', { class: 'ready-lead', text: `${set.title}${set.date ? ` · ${set.date}` : ''}` }));
      body.append(el('div', { class: 'ready-two' }, [
        el('div', {}, [el('b', { text: 'Songs' }), el('ol', {}, set.songs.map((x) => el('li', { text: x.title })))]),
        el('div', {}, [el('b', { text: 'People' }), el('ul', {}, [...new Set(weekPositions(s).map((p) => p.person.name))].map((n) => el('li', { text: n })))]),
      ]));
    }
    const row = el('div', { class: 'row' });
    if ((L?.sets ?? []).length > 1) {
      row.append(selectEl(L.sets.map((x) => [x.id, `${x.title}${x.date ? ` · ${x.date}` : ''}`]), set?.id ?? '', (v) => v && send({ type: 'openSet', id: v }), 'Which set'));
    }
    if (L?.pco?.configured) {
      const b = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Get it from Planning Center' });
      b.addEventListener('click', () => {
        showTab('set');
        const f = $('#pcoBox')?.closest('details');
        if (f) {
          f.open = true;
          f.scrollIntoView({ behavior: 'smooth' });
        }
      });
      row.append(b);
    }
    const e = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Change songs or people' });
    e.addEventListener('click', () => {
      showTab('set');
      $('#editSetFold').open = true;
      $('#editSetFold').scrollIntoView({ behavior: 'smooth' });
    });
    row.append(e);
    body.append(row);
    if (set?.songs.length) body.append(next("That's right ✓", () => mark('set')));
  }
  if (id === 'channels') {
    body.append(el('p', { class: 'muted', text: 'Each person starts on the channel they used last time. Not sure? Tap Find and have them sing or play. Then tap "Channels are set".' }));
    body.append(el('div', { 'data-slot': 'channels' }));
  }
  if (id === 'gain') {
    body.append(el('p', { class: 'muted', text: 'One person at a time: tap Listen, and have them sing or play the loudest part of a song for 7 seconds. Mix Assistant sets their level.' }));
    const list = el('ul', { class: 'ready-gain' });
    for (const p of set ? weekPositions(s) : []) {
      const done = !!set.ready?.gain?.[p.base.id];
      const what = p.base.instrument === 'vocal' ? 'sings' : `plays ${p.base.name.toLowerCase()}`;
      const status = el('span', { class: 'muted small', 'data-listen': p.base.id, text: done ? 'Level set ✓' : '' });
      const listen = el('button', { class: `btn ${done ? 'btn-ghost' : ''}`, type: 'button', text: done ? 'Again' : 'Listen' });
      listen.disabled = !!readyListen;
      listen.addEventListener('click', () => {
        readyListen = { slotId: p.base.id, until: Date.now() + 7000, samples: [], chs: [p.slot.left, p.slot.right].filter(Boolean) };
        keys.readySteps = null;
      });
      const skip = el('button', { class: 'btn btn-ghost btn-small', type: 'button', text: 'Skip' });
      skip.addEventListener('click', () => mark('gain', true, p.base.id));
      list.append(el('li', { class: done ? 'done' : '' }, [
        el('div', {}, [el('b', { text: p.person.name }), el('span', { class: 'muted', text: ` ${what}` })]),
        el('div', { class: 'meter', 'data-ch': p.slot.left, 'data-ch2': p.slot.right || '' }, [el('div', { class: 'lvl' })]),
        status,
        listen,
        ...(done ? [] : [skip]),
      ]));
    }
    body.append(list);
  }
  if (id === 'roles') {
    body.append(el('p', { class: 'muted', text: 'As the band plays each song, tap who is singing lead, harmony, or not singing, and which instrument carries it. Use ◀ ▶ to move between songs.' }));
    // Soundcheck starts on song 1, so its mix is heard while roles are set.
    if (currentTab === 'ready' && set?.songs.length && L.currentSong === null) send({ type: 'playSong', index: 0 });
    body.append(el('div', { 'data-slot': 'roles' }));
    body.append(next('Roles are set ✓', () => mark('roles')));
  }
  if (id === 'sound') {
    body.append(el('p', { class: 'muted', text: 'Only if something sounds wrong. Open the person, tap what you hear, and use Before / After to check it helped. Save it so it comes back next week.' }));
    const list = el('ul', { class: 'ready-gain' });
    for (const p of set ? weekPositions(s) : []) {
      const b = el('button', { class: 'btn btn-ghost', type: 'button' }, [ic('sliders'), ' Open']);
      b.addEventListener('click', () => openTone(p.base.id));
      const T = L.tone?.[p.base.id];
      list.append(el('li', {}, [el('div', {}, [el('b', { text: p.person.name }), el('span', { class: 'muted', text: ` · ${p.base.instrument === 'vocal' ? 'voice' : p.base.name.toLowerCase()}` })]), el('span', { class: 'muted small', text: T?.saved ? 'their saved sound' : '' }), b]));
    }
    body.append(list);
    const less = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Too much reverb' });
    less.addEventListener('click', () => send({ type: 'effectsNudge', which: 'reverb', db: -1.5 }));
    const more = el('button', { class: 'btn btn-ghost', type: 'button', text: "Can't hear the reverb" });
    more.addEventListener('click', () => send({ type: 'effectsNudge', which: 'reverb', db: 1.5 }));
    body.append(el('div', { class: 'row' }, [less, more]));
    body.append(next('Sounds good ✓', () => mark('sound')));
  }
  if (id === 'go') {
    const left = readyLeft(s);
    body.append(el('p', { class: 'ready-lead', text: left ? `${left} step${left > 1 ? 's' : ''} above still to do, but you can start whenever you need to.` : 'Everything is set. Mix Assistant takes it from here: it follows the service, the songs and the people talking.' }));
    const fade = el('button', { class: 'btn btn-big', type: 'button', text: 'Fade pre-service music in' });
    fade.addEventListener('click', () => {
      const v = $('#plSelect').value;
      send({ type: 'walkinStart', playlist: v === '' ? null : Number(v) });
    });
    const live = el('button', { class: 'btn btn-big btn-ghost', type: 'button', text: 'Go to Live' });
    live.addEventListener('click', () => showTab('auto'));
    body.append(el('div', { class: 'row' }, [fade, live]));
    body.append(el('p', { class: 'muted small', text: 'If anything ever goes wrong, tap Hands off at the top: everything goes back to how people set it.' }));
  }
  return body;
}

/** Tech lead: the one-time setup, with what's done. */
function renderTechSetup(s) {
  if (!tech) return;
  const L = s.setlist;
  const ipads = s.checklist?.auto?.find((a) => a.id === 'auto-ipads');
  const noCh = (L?.slots ?? []).filter((x) => !x.left && x.instrument !== 'bass' && x.id !== 'vox4');
  const items = [
    ['Booth Mac connected to the mixer', !!s.status.connected, null],
    ['iPads connected (scan the QR code once per iPad)', !!ipads?.ok, () => $('#share').click()],
    ['Channels for each stage position', noCh.length === 0, () => openFold('Channels for each position')],
    ['Planning Center connected (optional)', !!L?.pco?.configured, () => openFold('Planning Center')],
    ['ProPresenter linked (optional)', !!L?.pro?.host, () => openFold('ProPresenter')],
    ['Reverb set up and run by Mix Assistant', !!s.effects?.running?.reverb, () => openFold('Reverb')],
    ['Delay set up and run by Mix Assistant', !!s.effects?.running?.delay, () => openFold('Reverb')],
  ];
  if (!changed('techSetup', items.map((i) => i[1]))) return;
  $('#techList').replaceChildren(
    ...items.map(([t, ok, act]) => {
      const li = el('li', { class: ok ? 'ok' : '' }, [el('span', { class: 'mark', text: ok ? '✓' : '○' }), el('span', { text: t })]);
      if (!ok && act) {
        const b = el('button', { class: 'btn btn-small btn-ghost', type: 'button', text: 'Open' });
        b.addEventListener('click', act);
        li.append(b);
      }
      return li;
    }),
  );
}
function openFold(title) {
  showTab('set');
  const f = [...document.querySelectorAll('#setView details')].find((d) => d.querySelector('summary h2')?.textContent === title);
  if (f) {
    f.open = true;
    f.scrollIntoView({ behavior: 'smooth' });
  }
}

// ---------- first-time welcome, for each device ----------
// The booth Mac gets the tech lead's setup; an iPad gets a one-minute start. Remembered per device;
// ⚙︎ → "Show the welcome again" runs it any time.
const WELCOME_KEY = 'mixWelcomeDone';
let wz = null; // { kind: 'mac' | 'ipad', step, steps: [...] }
let wzAsked = false;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function welcomeSteps(kind) {
  if (kind === 'mac') return ['hello', 'mixer', 'venue', 'positions', 'ipads', 'pco', 'pro', 'done'];
  return ['hello', ...(standalone || !isIOS ? [] : ['home']), 'who', 'tour', 'done'];
}
function openWelcome(force = false) {
  if (!latest) return;
  const kind = latest.mac ? 'mac' : 'ipad';
  wz = { kind, step: 0, steps: welcomeSteps(kind) };
  wzAsked = true;
  if (kind === 'ipad') $('#homeTip').hidden = true; // the welcome covers it
  keys.wz = null;
  $('#welcomeDlg').showModal();
  renderWelcome(latest);
  void force;
}
function finishWelcome() {
  try {
    if (wz?.kind !== 'wifi') localStorage.setItem(WELCOME_KEY, '1');
  } catch {
    /* fine */
  }
  $('#welcomeDlg').close();
  wz = null;
}
$('#wzClose').addEventListener('click', finishWelcome);
$('#wzBack').addEventListener('click', () => wzGo(-1));
$('#wzSkip').addEventListener('click', () => wzGo(1));
$('#wzNext').addEventListener('click', () => wzNext());
$('#welcomeDlg').addEventListener('cancel', (e) => {
  e.preventDefault(); // Escape: same as "Finish later"
  finishWelcome();
});
// ---------- walkthrough: mixer onto the building's Wi-Fi (client mode) ----------
const WIFI_STEPS = ['wf-intro', 'wf-enter', 'wf-switch', 'wf-join', 'wf-ipads', 'wf-done'];
function openWifiWizard() {
  if (!latest?.mac) return;
  let ssid = '';
  try {
    ssid = localStorage.getItem('mixBuildingSsid') ?? '';
  } catch {
    /* fine */
  }
  wz = { kind: 'wifi', step: 0, steps: WIFI_STEPS, ssid };
  keys.wz = null;
  $('#welcomeDlg').showModal();
  renderWelcome(latest);
}
$('#wifiWizardBtn').addEventListener('click', openWifiWizard);

const wfButton = (text, fn) => {
  const b = el('button', { class: 'btn', type: 'button', text });
  b.addEventListener('click', fn);
  return b;
};
const putItBack = () =>
  el('details', { class: 'wz-help' }, [
    el('summary', { text: 'Stuck? Put the mixer back on its own Wi-Fi' }),
    el('ol', { class: 'wz-steps' }, [
      el('li', { text: 'On the front of the mixer, move the REMOTE switch back to Access Point. If its Wi-Fi doesn’t come back within a minute, turn the mixer off and on.' }),
      el('li', { text: 'Join this Mac and the iPads to the mixer’s own Wi-Fi again (the network starting with XR18-).' }),
      el('li', { text: 'Mix Assistant finds it by itself. Your Access Point settings were never changed.' }),
      el('li', { text: 'Never hold the mixer’s reset button: holding it about 10 seconds erases the whole mixer.' }),
    ]),
  ]);

function wfStep(id, s) {
  const st = s.status;
  const net = wz.ssid || 'the building’s Wi-Fi';
  const ipads = Number(s.checklist?.auto?.find((a) => a.id === 'auto-ipads')?.detail?.match(/\d+/)?.[0] ?? 0);
  if (id === 'wf-intro') {
    return [
      el('div', { class: 'wz-hero' }, [ic('live')]),
      el('h2', { text: 'Put the mixer on the building’s Wi-Fi' }),
      el('p', { text: 'Normally the mixer makes its own Wi-Fi, which has no internet. This moves it onto the building’s Wi-Fi instead, so the Mac, the iPads and the mixer share one network that has internet. It takes about 10 minutes. Do it midweek or well before a service, not during one.' }),
      el('p', { class: 'wz-warn', text: 'On an open network with no password, anyone on that Wi-Fi with the free X Air app can see and change the mixer, in-ear mixes included. Only do this if you’re comfortable with that.' }),
      el('p', { text: 'You’ll need: someone at the mixer, the X Air app on an iPad, and the building network’s exact name. It must be a network you join with no sign-in page (or with one Wi-Fi password), and it must offer 2.4 GHz.' }),
      el('label', { class: 'wz-field' }, [el('span', { text: 'Building Wi-Fi name (exactly as it appears in Wi-Fi settings)' }), el('input', { id: 'wfSsid', value: wz.ssid, maxlength: '64', autocomplete: 'off', placeholder: 'e.g. School-Guest' })]),
      el('label', { class: 'switch' }, [el('input', { type: 'checkbox', id: 'wfSecured', ...(wz.secured ? { checked: '' } : {}) }), el('span', { text: 'This network has a Wi-Fi password' })]),
      el('p', { class: 'muted', text: 'Connections drop while the mixer moves: this Mac and the iPads lose the mixer for a minute or two. The sound keeps going, but Mix Assistant can’t put anything back while it’s disconnected, so it goes to Hands off first (every fader back where people set it, nothing changed) and you turn it back on at the end.' }),
    ];
  }
  if (id === 'wf-enter') {
    return [
      el('h2', { text: '1. Tell the mixer the network' }),
      wzStatus(s.handsOff ? true : false, s.handsOff ? 'Hands off is on: Mix Assistant won’t change anything while connections drop.' : 'Hands off isn’t on. Turn it on before moving the mixer.'),
      ...(s.handsOff ? [] : [el('div', { class: 'row' }, [wfButton('Turn on Hands off', () => send({ type: 'handsOff', on: true }))])]),
      wzStatus(st.connected ? true : null, st.connected ? 'Mixer connected on its own Wi-Fi, as it should be for this step.' : 'Not connected to the mixer. Join this Mac to the mixer’s own Wi-Fi first.'),
      el('p', { text: 'With the iPad still on the mixer’s own Wi-Fi, open the X Air app:' }),
      el('ol', { class: 'wz-steps' }, [
        el('li', { text: 'Tap Setup, then the Network tab.' }),
        el('li', {}, [el('span', { text: 'In the WIFI CLIENT box, set Network Name to:' }), el('div', { class: 'wz-big', text: net })]),
        el('li', { text: wz.secured ? 'Tap WPA2 and type the network’s password in Key.' : 'Tap OPEN (the network has no password). Leave Key empty.' }),
        el('li', { text: 'Tap DHCP (top right of that box).' }),
        el('li', { text: 'Tap APPLY. Nothing changes yet: the mixer keeps its own Wi-Fi until the switch is moved.' }),
      ]),
      el('p', { class: 'muted small', text: 'Leave the ACCESS POINT and ETHERNET boxes alone. They’re how you get back.' }),
      putItBack(),
    ];
  }
  if (id === 'wf-switch') {
    return [
      el('h2', { text: '2. Move the switch on the mixer' }),
      el('ol', { class: 'wz-steps' }, [
        el('li', { text: 'On the front of the mixer, find the small REMOTE switch (Ethernet / Access Point / WiFi Client).' }),
        el('li', { text: 'Move it to WiFi Client.' }),
        el('li', { text: 'The mixer’s own Wi-Fi goes away, so this Mac and the iPads lose it. That’s expected.' }),
        el('li', { text: 'If the next step can’t find the mixer after a minute, turn the mixer off and on with the switch left on WiFi Client.' }),
      ]),
      wzStatus(st.connected ? null : true, st.connected ? 'Still connected to the mixer’s own Wi-Fi: the switch hasn’t taken effect yet.' : 'The mixer’s own Wi-Fi is gone. Good: go on to the next step.'),
      putItBack(),
    ];
  }
  if (id === 'wf-join') {
    const out = [
      el('h2', { text: `3. Join this Mac to ${net}` }),
      el('p', { text: `Click the Wi-Fi icon at the top of the Mac’s screen and choose ${net}. Mix Assistant then looks for the mixer there by itself: give it about 30 seconds after the Mac joins.` }),
      wzStatus(st.connected ? true : st.searching || !st.connected ? null : false, st.connected ? `Found the mixer at ${st.host ?? st.mixer?.ip ?? ''}. It’s on the building’s Wi-Fi.` : 'Looking for the mixer on this network…'),
    ];
    if (!st.connected) {
      out.push(
        el('details', { class: 'wz-help' }, [
          el('summary', { text: 'Not finding it after a minute?' }),
          el('ol', { class: 'wz-steps' }, [
            el('li', { text: `Check this Mac really is on ${net}.` }),
            el('li', { text: `Join the iPad to ${net} too and open X Air. If X Air finds the mixer, it shows its address (four numbers like 10.20.30.40). Type it here:` }),
            el('li', {}, [
              el('div', { class: 'row' }, [
                el('input', { id: 'wfAddr', placeholder: 'Mixer address', inputmode: 'decimal', maxlength: '15', autocomplete: 'off', 'aria-label': 'Mixer address' }),
                wfButton('Try this address', () => send({ type: 'tryMixerAddress', host: $('#wfAddr').value })),
              ]),
            ]),
            el('li', { text: 'If X Air can’t find it either: the name may not match exactly (capitals and spaces count), the network may be 5 GHz only, or the network may stop devices seeing each other. No mixer setting fixes that last one: put the mixer back (below) and keep using its own Wi-Fi.' }),
          ]),
        ]),
      );
    }
    out.push(putItBack());
    return out;
  }
  if (id === 'wf-ipads') {
    return [
      el('h2', { text: `4. Join the iPads to ${net}` }),
      el('ol', { class: 'wz-steps' }, [
        el('li', { text: `On each iPad: Settings → Wi-Fi → ${net}.` }),
        el('li', { text: 'The Mac’s address is different on this network, so scan the QR code again: click Connect an iPad below and point the iPad’s Camera at it.' }),
        el('li', { text: 'Open the link, then Share → Add to Home Screen (replace the old icon).' }),
      ]),
      el('div', { class: 'row' }, [wfButton('Connect an iPad', () => openConnect())]),
      wzStatus(ipads > 0 ? true : null, ipads > 0 ? `${ipads} iPad${ipads > 1 ? 's' : ''} connected over ${net}. The network lets devices see each other.` : 'Waiting for an iPad to connect… If an iPad on this network can’t open Mix Assistant at all, the network blocks devices from seeing each other: put the mixer back.'),
      wzStatus(st.connected ? true : false, st.connected ? 'Mixer still connected.' : 'Mixer not connected.'),
      putItBack(),
    ];
  }
  // wf-done
  return [
    el('div', { class: 'wz-hero' }, [ic('done')]),
    el('h2', { text: st.connected && ipads > 0 ? 'The mixer is on the building’s Wi-Fi' : 'Almost there' }),
    wzStatus(st.connected ? true : false, st.connected ? 'Mixer connected.' : 'Mixer not connected: go back a step, or put the mixer back.'),
    wzStatus(ipads > 0 ? true : null, ipads > 0 ? 'An iPad is connected.' : 'No iPad connected yet.'),
    el('p', { text: 'Save this as a venue so its notes show in the setup checklist each week:' }),
    el('label', { class: 'wz-field' }, [el('span', { text: 'Venue name' }), el('input', { id: 'wfVenue', value: 'School (building Wi-Fi)', maxlength: '40' })]),
    ...(s.handsOff ? [el('p', { text: 'Mix Assistant is still in Hands off. “Save and finish” turns it back on once the mixer is connected; if it isn’t, it stays in Hands off until you turn it on.' })] : []),
    el('p', { class: 'muted', text: `Each Sunday: power the mixer (it rejoins ${net} by itself), join the Mac and iPads to ${net}. If an iPad can’t open Mix Assistant, the Mac’s address changed: scan the QR code again.` }),
    putItBack(),
  ];
}

function wzGo(d) {
  if (!wz) return;
  wz.step = Math.max(0, Math.min(wz.steps.length - 1, wz.step + d));
  keys.wz = null;
  renderWelcome(latest);
}
/** "Next" saves what this step asked for, then moves on. */
function wzNext() {
  if (!wz) return;
  const id = wz.steps[wz.step];
  if (id === 'wf-intro') {
    const v = $('#wfSsid')?.value.trim() ?? '';
    if (!v) {
      $('#wfSsid')?.focus();
      return;
    }
    if (!latest?.handsOff) send({ type: 'handsOff', on: true }); // nothing changes while connections drop
    wz.ssid = v;
    wz.secured = !!$('#wfSecured')?.checked;
    try {
      localStorage.setItem('mixBuildingSsid', v);
    } catch {
      /* fine */
    }
  }
  if (id === 'wf-done') {
    const name = $('#wfVenue')?.value.trim();
    if (latest?.handsOff && latest?.status?.connected) send({ type: 'handsOff', on: false });
    if (name) send({ type: 'saveVenue', name, connection: 'wifi', notes: `Mixer on the building Wi-Fi "${wz.ssid}" (REMOTE switch on WiFi Client). Join the Mac and iPads to "${wz.ssid}". To undo: REMOTE switch to Access Point, then join the mixer's own Wi-Fi.` });
    finishWelcome();
    return;
  }
  if (id === 'venue') {
    const name = $('#wzVenue')?.value.trim();
    if (name) send({ type: 'saveVenue', name, notes: $('#wzVenueNotes')?.value ?? '', connection: latest?.mac?.connection?.mode ?? 'auto' });
  }
  if (id === 'pco') {
    const a = $('#wzPcoApp')?.value.trim();
    const sec = $('#wzPcoSecret')?.value.trim();
    if (a && sec) send({ type: 'pcoSaveToken', appId: a, secret: sec });
  }
  if (id === 'pro') {
    const h = $('#wzProHost')?.value.trim();
    const pt = $('#wzProPort')?.value.trim();
    if (h && pt) send({ type: 'proPresenter', host: h, port: pt, follow: true });
  }
  if (id === 'done') {
    if (wz.kind === 'mac' && $('#wzTechOn')?.checked) setTech(true);
    const go = wz.kind === 'ipad' ? 'ready' : null;
    finishWelcome();
    if (go) showTab(go);
    return;
  }
  wzGo(1);
}

function renderWelcome(s) {
  // First visit on this device: open once the app knows whether it's the booth Mac or an iPad.
  if (!wzAsked && s) {
    wzAsked = true;
    let done = false;
    try {
      done = localStorage.getItem(WELCOME_KEY) === '1';
    } catch {
      /* fine */
    }
    if (!done) openWelcome();
    return;
  }
  if (!wz || !$('#welcomeDlg').open) return;
  const id = wz.steps[wz.step];
  $('#wzDots').replaceChildren(...wz.steps.map((x, i) => el('span', { class: i < wz.step ? 'done' : i === wz.step ? 'now' : '' })));
  $('#wzBack').hidden = wz.step === 0;
  $('#wzSkip').hidden = !['venue', 'positions', 'ipads', 'pco', 'pro', 'home'].includes(id);
  $('#wzNext').textContent = id === 'done' || id === 'wf-done' ? (wz.kind === 'ipad' ? 'Start getting ready' : wz.kind === 'wifi' ? 'Save and finish' : 'Finish') : id === 'hello' ? "Let's go" : id === 'wf-intro' ? 'Start' : 'Next';
  $('#wzClose').textContent = wz.kind === 'wifi' ? 'Close' : 'Finish later';
  // Rebuild when the step or what it shows changes, but never while someone is typing in it.
  const typing = document.activeElement && $('#wzBody').contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  const live = [id, wz.ssid, s.status.host, s.handsOff, s.status.connected, s.status.searching, s.status.mixer?.name, s.checklist?.auto?.find((a) => a.id === 'auto-ipads')?.detail, s.mac?.venues?.length, s.mac?.connection?.mode, s.setlist?.pco?.configured, s.setlist?.pro?.host, s.setlist?.pro?.connected, s.setlist?.slots, tech];
  if (typing || !changed('wz', live)) return;
  $('#wzBody').replaceChildren(...wzStep(id, s));
}

function wzStatus(ok, text) {
  return el('div', { class: 'wz-status' }, [el('span', { class: `light ${ok === true ? 'green' : ok === false ? 'red' : 'yellow'}` }), el('span', { text })]);
}

function wzStep(id, s) {
  if (wz.kind === 'wifi') return wfStep(id, s);
  const mac = wz.kind === 'mac';
  const st = s.status;
  if (id === 'hello') {
    return mac
      ? [el('div', { class: 'wz-hero' }, [ic('sliders')]), el('h2', { text: 'Welcome to Mix Assistant' }), el('p', { text: `This Mac is the booth Mac: it talks to the ${MIXER()} and runs Mix Assistant for everyone. Let’s set it up. It takes about five minutes, and you can skip anything and come back later from ⚙︎.` }), el('p', { class: 'muted', text: `You’ll need: the ${MIXER()} on, and the iPads nearby. Planning Center and ProPresenter details are optional.` })]
      : [el('div', { class: 'wz-hero' }, [ic('audio')]), el('h2', { text: 'Welcome to Mix Assistant' }), el('p', { text: 'Mix Assistant mixes the service for you: it follows the songs, the people talking and the sermon. This iPad is how you get ready on Sunday morning and keep an eye on things during the service.' }), wzStatus(st.connected, st.connected ? `Connected to the booth Mac and the mixer (${st.mixer?.name ?? MIXER()}).` : 'Connected to the booth Mac. It’s still looking for the mixer.')];
  }
  if (id === 'mixer') {
    const out = [el('h2', { text: 'Find the mixer' }), wzStatus(st.connected ? true : st.searching ? null : false, st.connected ? `Found it: ${st.mixer?.name ?? MIXER()}${st.path?.label ? ` over ${st.path.label}` : ''}.` : st.searching ? `Looking for the ${MIXER()}…` : 'Not connected to the mixer yet.')];
    if (!st.connected) out.push(el('ol', { class: 'wz-steps' }, [el('li', { text: `Turn the ${MIXER()} on and wait about 30 seconds.` }), el('li', { text: MIXER() === 'XR18' ? 'Join this Mac to the XR18’s Wi-Fi, or plug in the network cable from the XR18.' : `Join this Mac to the same network as the ${MIXER()} (its router’s Wi-Fi), or plug in its network cable.` }), el('li', { text: 'This page updates by itself when it finds it.' })]));
    const c = s.mac?.connection;
    if (c?.modes) {
      const sel = selectEl(Object.entries(c.modes).map(([k, label]) => [k, k === 'auto' ? `${label} (recommended)` : label]), c.mode, (v) => send({ type: 'setConnection', mode: v }), 'Reach the mixer over');
      sel.disabled = !!c.fixed;
      out.push(el('div', { class: 'wz-form' }, [el('b', { text: 'Reach the mixer over' }), sel, el('p', { class: 'muted small', text: 'Automatic is right for almost everyone: it uses whichever works and keeps the Mac’s internet for Spotify.' })]));
    }
    return out;
  }
  if (id === 'venue') {
    const v = s.mac?.venue !== null && s.mac?.venue !== undefined ? s.mac.venues[s.mac.venue] : null;
    return [
      el('h2', { text: 'Where do you meet?' }),
      el('p', { text: 'Name this place so its setup notes and speaker settings come back each week. You can add more places later.' }),
      el('div', { class: 'wz-form' }, [el('input', { id: 'wzVenue', placeholder: 'e.g. Lincoln Elementary gym', maxlength: '40', value: v?.name ?? '' }), el('textarea', { id: 'wzVenueNotes', rows: '3', maxlength: '1000', placeholder: 'Notes for the setup checklist, e.g. power strip behind stage left; Wi-Fi: school guest' }, [])]),
      ...(v?.notes ? [el('p', { class: 'muted small', text: `Saved notes: ${v.notes}` })] : []),
    ];
  }
  if (id === 'positions') {
    const L = s.setlist;
    const stereo = (x) => L.instruments?.[x.instrument]?.stereo !== 'never';
    const rows = (L?.slots ?? []).map((x) => {
      const left = selectEl(channelOptions().map((c) => [c, c ? chLabel(c) : 'Not used']), x.left, (v) => send({ type: 'saveSlot', slot: { ...x, left: v } }), `${x.name} channel`);
      const right = stereo(x) ? selectEl(channelOptions().map((c) => [c, c ? `+ ${chLabel(c)}` : 'Mono']), x.right, (v) => send({ type: 'saveSlot', slot: { ...x, right: v } }), `${x.name} second channel`) : el('span');
      return el('div', {}, [el('b', { text: x.name }), left, right]);
    });
    return [el('h2', { text: 'Which channel is each stage position?' }), el('p', { text: `The ${MIXER()} channel each position usually plugs into. Stereo instruments (keys, electric) use two. Week-to-week changes are made on Sunday morning, so this is just the usual layout.` }), el('div', { class: 'wz-pos' }, rows)];
  }
  if (id === 'ipads') {
    const n = s.checklist?.auto?.find((a) => a.id === 'auto-ipads');
    const show = el('button', { class: 'btn btn-big', type: 'button' }, [ic('tablet'), ' Show the code']);
    show.addEventListener('click', openConnect);
    return [
      el('h2', { text: 'Connect the iPads' }),
      el('ol', { class: 'wz-steps' }, [el('li', { text: 'Tap “Show the code” and point the iPad’s Camera at it.' }), el('li', { text: 'Open the link. On the iPad, Mix Assistant asks to be added to the Home Screen: do that once.' }), el('li', { text: 'From then on, the Mix Assistant icon on the iPad just works: no code, no typing.' })]),
      el('div', { class: 'row' }, [show]),
      wzStatus(n?.ok ? true : null, n?.ok ? `${n.detail}. Connect as many as you like.` : 'No iPads connected yet.'),
    ];
  }
  if (id === 'pco') {
    const P = s.setlist?.pco;
    return [
      el('h2', { text: 'Planning Center (optional)' }),
      el('p', { text: 'Bring in each week’s songs and team so nobody types them. A Planning Center admin makes a Personal Access Token once:' }),
      el('ol', { class: 'wz-steps' }, [el('li', { text: 'Go to api.planningcenteronline.com and sign in.' }), el('li', { text: 'Personal Access Tokens → New. Name it “Mix Assistant”.' }), el('li', { text: 'Copy the Application ID and Secret here. They stay on this Mac.' })]),
      P?.configured ? wzStatus(true, 'Planning Center is connected.') : el('div', { class: 'wz-form' }, [el('input', { id: 'wzPcoApp', placeholder: 'Application ID', autocomplete: 'off' }), el('input', { id: 'wzPcoSecret', placeholder: 'Secret', type: 'password', autocomplete: 'off' })]),
      ...(P?.error ? [el('p', { class: 'music-warn', text: P.error })] : []),
    ];
  }
  if (id === 'pro') {
    const P = s.setlist?.pro;
    return [
      el('h2', { text: 'ProPresenter (optional)' }),
      el('p', { text: 'When the lyrics operator puts up a song, Mix Assistant moves to that song by itself. It only reads which song is up.' }),
      el('ol', { class: 'wz-steps' }, [el('li', { text: 'On the ProPresenter computer: ProPresenter → Settings → Network → turn on Enable Network.' }), el('li', { text: 'Type the IP address and port it shows here.' })]),
      el('div', { class: 'wz-form' }, [el('input', { id: 'wzProHost', placeholder: 'IP address, e.g. 192.168.1.20', inputmode: 'decimal', value: P?.host ?? '' }), el('input', { id: 'wzProPort', placeholder: 'Port', inputmode: 'numeric', value: P?.port ?? '' })]),
      ...(P?.host ? [wzStatus(P.connected ? true : P.error ? false : null, P.connected ? 'Connected to ProPresenter.' : P.error ?? 'Connecting…')] : []),
    ];
  }
  if (id === 'home') {
    return [
      el('div', { class: 'wz-hero' }, [ic('share')]),
      el('h2', { text: 'Keep it on the Home Screen' }),
      el('ol', { class: 'wz-steps' }, [el('li', { text: 'Tap Share (the square with the arrow) at the top of Safari.' }), el('li', { text: 'Tap “Add to Home Screen”, then Add.' }), el('li', { text: 'From now on, open Mix Assistant from its icon. It signs in by itself.' })]),
    ];
  }
  if (id === 'who') {
    const pick = (on) => {
      setTech(on);
      keys.wz = null;
      renderWelcome(latest);
    };
    const v = el('button', { type: 'button', class: tech ? '' : 'on' }, [el('b', {}, [ic('user'), 'A volunteer']), el('span', { class: 'muted', text: 'Getting ready on Sunday and keeping an eye on the service. Just what’s needed.' })]);
    v.addEventListener('click', () => pick(false));
    const t = el('button', { type: 'button', class: tech ? 'on' : '' }, [el('b', {}, [ic('wrench'), 'The tech lead']), el('span', { class: 'muted', text: 'Also the engineering settings: effects, the mixer console, speakers, channels.' })]);
    t.addEventListener('click', () => pick(true));
    return [el('h2', { text: 'Who uses this iPad?' }), el('div', { class: 'wz-choice' }, [v, t]), el('p', { class: 'muted small', text: 'You can switch any time with ⚙︎ at the top right.' })];
  }
  if (id === 'tour') {
    return [
      el('h2', { text: 'Four things to know' }),
      el('div', { class: 'wz-tour' }, [
        el('div', {}, [el('b', {}, [ic('list'), 'Get ready']), el('span', { text: 'Every Sunday morning, step by step: gear, channels, levels, who sings lead.' })]),
        el('div', {}, [el('b', {}, [ic('live'), 'Live']), el('span', { text: 'During the service: the songs, what Mix Assistant is doing, and the music before and after.' })]),
        el('div', {}, [el('b', {}, [el('span', { class: 'light green' }), 'The light at the top']), el('span', { text: 'Green: all good. Yellow: have a look. Red: act now. Tap it to see why.' })]),
        el('div', {}, [el('b', {}, [ic('hand'), 'Hands off']), el('span', { text: 'If anything ever feels wrong, tap it: everything goes back to how people set it, and you mix as usual.' })]),
      ]),
    ];
  }
  if (id === 'done') {
    if (mac) {
      const box = el('input', { type: 'checkbox', id: 'wzTechOn' });
      box.checked = true;
      return [
        el('div', { class: 'wz-hero' }, [ic('done')]),
        el('h2', { text: 'This Mac is set up' }),
        el('p', { text: 'Mix Assistant now runs in the background whenever this Mac is on.' }),
        el('ul', { class: 'wz-steps' }, [el('li', { text: 'Before the first Sunday: in Tech mode → Get ready, the one-time list shows what’s left (effects setup, midweek mixer check).' }), el('li', { text: 'Every Sunday: volunteers use Get ready on the iPad.' })]),
        el('label', { class: 'switch' }, [box, el('span', { text: 'Use Tech mode on this Mac (recommended for the tech lead’s computer)' })]),
      ];
    }
    return [el('div', { class: 'wz-hero' }, [ic('done')]), el('h2', { text: 'You’re all set' }), el('p', { text: 'Next: Get ready walks you through Sunday morning. If you’re not sure about anything, tap the light at the top.' })];
  }
  return [];
}

connect();
