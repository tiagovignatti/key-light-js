'use strict';

const K_MIN = 2500;
const K_MAX = 9000;
const STORAGE_KEY = 'key-light';
// Light is only the light; Studio adds the camera, effects, DJ sync and recording.
const MODES = ['light', 'studio'];
const DEFAULTS = {
  mode: 'light', light: 'white', kelvin: 4500, hue: 210, sat: 60, brightness: 100, softbox: true,
  djPattern: 'spectrum', djSensitivity: 60,
  camEffect: 'none', recCrop: '9:16', recQuality: 1080, recSound: true,
  trimOn: true, trimCut: 50, trimRoom: 150, wear: [], wore: false,
};
// What can be worn in the bubble; gear.js draws them.
const WEAR = ['glasses', 'round', 'mustache', 'waxed'];
// Only one of each kind fits on a face.
const WEAR_KIND = { glasses: 'eyes', round: 'eyes', mustache: 'lip', waxed: 'lip' };
// Recording shapes as width / height; 0 means the window's own shape.
const CROPS = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1, '16:9': 16 / 9, screen: 0 };
// Size of one nudge step (fine adjustment); a coarse step is five of these.
const STEP = { brightness: 1, kelvin: 50, hue: 1 };
// Beats closer than this are ignored, so DJ sync never flashes more than three
// times a second (the WCAG 2.3.1 limit for photosensitive seizures).
const MIN_BEAT_MS = 334;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const toNumber = (value, fallback) => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
};

// What happened lately, for the report behind Copy details. It stays on the device
// unless someone pastes it somewhere.
// It's kept across visits, since a crash is when it matters most.
const JOURNAL_KEY = 'key-light-journal';
let journal = [];
try {
  journal = JSON.parse(localStorage.getItem(JOURNAL_KEY)) || [];
} catch {
  // Storage blocked: only this visit, then.
}
function note(what, detail = '') {
  const text = detail instanceof Error ? `${detail.name}: ${detail.message}` : detail;
  if (detail instanceof Error) console.error(what, detail);
  journal.push(`${new Date().toISOString().slice(11, 23)} ${what}${text ? `: ${text}` : ''}`);
  journal = journal.slice(-80);
  try {
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(journal));
  } catch {
    // Only this visit, then.
  }
}
note('Opened', new Date().toDateString());

/* ---------- Color ---------- */

// Tanner Helland's fit of the black-body curve, accurate enough for 1000–40000K.
function kelvinToRgb(kelvin) {
  const t = kelvin / 100;
  const r = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592;
  const g = t <= 66
    ? 99.4708025861 * Math.log(t) - 161.1195681661
    : 288.1221695283 * (t - 60) ** -0.0755148492;
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return [r, g, b].map((c) => clamp(Math.round(c), 0, 255));
}

function hsvToRgb(hue, sat) {
  const channel = (n) => {
    const k = (n + hue / 60) % 6;
    return 1 - sat * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [channel(5), channel(3), channel(1)].map((c) => Math.round(c * 255));
}

const rgbCss = ([r, g, b]) => `rgb(${r} ${g} ${b})`;
const rgbHex = (rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
const isPale = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b > 150;

// A "look" is everything a preset stores: light (white or color), kelvin, hue, sat
// and brightness.
const baseRgb = (look) => (look.light === 'color' ? hsvToRgb(look.hue, look.sat / 100) : kelvinToRgb(look.kelvin));
const lightRgb = (look) => baseRgb(look).map((c) => Math.round((c * look.brightness) / 100));
const lookOf = ({ light, kelvin, hue, sat, brightness }) => ({ light, kelvin, hue, sat, brightness });
const describe = (look) => (look.light === 'color' ? `${look.hue}°` : `${look.kelvin}K`);

function sameLook(a, b) {
  if (a.light !== b.light || a.brightness !== b.brightness) return false;
  return a.light === 'white' ? a.kelvin === b.kelvin : a.hue === b.hue && a.sat === b.sat;
}

/* ---------- DJ patterns ---------- */

// Each frame returns a color at full scale and a level from 0 to 1, which DJ sync
// scales by the brightness setting. dj.env jumps to 1 on a beat and decays with the
// pattern's time constant; dj.loud and dj.bands (bass, mids, highs) are auto-gained
// to 0..1.
const PATTERNS = {
  spectrum: {
    decay: 0.25,
    note: 'Bass glows red, mids green and highs blue.',
    frame: () => {
      const [bass, mid, high] = dj.bands.map((band) => band.value);
      const mix = [
        255 * bass + 40 * mid + 30 * high,
        30 * bass + 230 * mid + 80 * high,
        20 * bass + 30 * mid + 255 * high,
      ];
      const peak = Math.max(...mix, 1);
      return { rgb: mix.map((c) => Math.round((c / peak) * 255)), level: 0.2 + 0.8 * Math.max(bass, mid, high) };
    },
  },
  hop: {
    decay: 0.35,
    note: 'A new color on every beat.',
    frame: () => ({ rgb: hsvToRgb(dj.hopHue, 1), level: 0.3 + 0.7 * dj.env }),
  },
  pulse: {
    decay: 0.22,
    note: 'Your light kicks on every beat.',
    frame: () => ({ rgb: baseRgb(state), level: 0.35 + 0.65 * dj.env }),
  },
  flow: {
    decay: 0.25,
    note: 'Colors drift and swell with the music.',
    frame: (dt) => {
      // About 12° of hue per beat, faster when it's loud.
      dj.hue = (dj.hue + dt * ((dj.bpm || 100) / 60) * 12 * (0.5 + dj.loud.value)) % 360;
      return { rgb: hsvToRgb(dj.hue, 0.85), level: 0.25 + 0.75 * dj.loud.value };
    },
  },
  strobe: {
    decay: 0.06,
    note: 'Your light flashes on the beat.',
    warning: 'Flashing light can affect people with photosensitive epilepsy.',
    frame: () => ({ rgb: baseRgb(state), level: dj.env }),
  },
};

/* ---------- State, storage and URL ---------- */

function sanitize(s) {
  return {
    mode: MODES.includes(s.mode) ? s.mode : DEFAULTS.mode,
    light: s.light === 'color' ? 'color' : 'white',
    kelvin: clamp(Math.round(toNumber(s.kelvin, DEFAULTS.kelvin) / 50) * 50, K_MIN, K_MAX),
    hue: ((Math.round(toNumber(s.hue, DEFAULTS.hue)) % 360) + 360) % 360,
    sat: clamp(Math.round(toNumber(s.sat, DEFAULTS.sat)), 0, 100),
    brightness: clamp(Math.round(toNumber(s.brightness, DEFAULTS.brightness)), 1, 100),
    softbox: s.softbox !== false,
    djPattern: s.djPattern in PATTERNS ? s.djPattern : DEFAULTS.djPattern,
    djSensitivity: clamp(Math.round(toNumber(s.djSensitivity, DEFAULTS.djSensitivity)), 0, 100),
    camEffect: s.camEffect in EFFECTS ? s.camEffect : DEFAULTS.camEffect,
    recCrop: s.recCrop in CROPS ? s.recCrop : DEFAULTS.recCrop,
    recQuality: +s.recQuality === 2160 ? 2160 : 1080,
    recSound: s.recSound !== false,
    wear: WEAR.filter((name) => Array.isArray(s.wear) && s.wear.includes(name)),
    wore: s.wore === true, // Has ever put something on, so it's worth getting ready early.
    trimOn: s.trimOn !== false,
    trimCut: clamp(Math.round(toNumber(s.trimCut, DEFAULTS.trimCut)), 0, 100),
    trimRoom: clamp(Math.round(toNumber(s.trimRoom, DEFAULTS.trimRoom)), 0, 500),
  };
}

// White light: #k=4500&b=80. Colored light: #h=210&s=60&b=80. Either may add &soft=0
// to turn off the softbox, which is on by default, and &mode=studio to open in Studio.
function hashFor(s) {
  const params = s.light === 'color' ? { h: s.hue, s: s.sat, b: s.brightness } : { k: s.kelvin, b: s.brightness };
  if (!s.softbox) params.soft = 0;
  if (s.mode !== 'light') params.mode = s.mode;
  return new URLSearchParams(params).toString();
}

function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  const s = {};
  if (params.has('k')) Object.assign(s, { light: 'white', kelvin: params.get('k') });
  if (params.has('h')) Object.assign(s, { light: 'color', hue: params.get('h') });
  if (params.has('s')) s.sat = params.get('s');
  if (params.has('b')) s.brightness = params.get('b');
  if (Object.keys(s).length) s.softbox = params.get('soft') !== '0';
  if (params.has('mode')) s.mode = params.get('mode');
  return s;
}

function load() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    // Storage blocked or corrupt: start from defaults.
  }
  const version = saved.version || 1;
  // Before version 2 the softbox was off by default, so a saved "off" wasn't a choice.
  if (version < 2) delete saved.state?.softbox;
  // Version 3 renamed the light type to "light"; "mode" is now Light or Studio.
  if (version < 3) {
    for (const look of [saved.state, ...(saved.slots || [])]) {
      if (look && 'mode' in look) {
        look.light = look.mode;
        delete look.mode;
      }
    }
  }
  return {
    state: sanitize({ ...DEFAULTS, ...saved.state, ...readHash() }),
    slots: [0, 1, 2].map((i) => (saved.slots?.[i] ? lookOf(sanitize(saved.slots[i])) : null)),
  };
}

let { state, slots } = load();
let persistTimer = 0;

// Writes are debounced: gestures change the state every frame, and Safari
// throttles history.replaceState.
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(flush, 300);
}

function flush() {
  clearTimeout(persistTimer);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 3, state, slots }));
  } catch {
    // Private mode or quota: the URL still carries the settings.
  }
  history.replaceState(null, '', `#${hashFor(state)}`);
}

function setState(patch, animate = false) {
  state = sanitize({ ...state, ...patch });
  render(animate);
  persist();
}

/* ---------- Rendering ---------- */

const root = document.documentElement;
const stage = $('#stage');
const panel = $('#panel');
const hudEl = $('#hud');
const softboxEl = $('#softbox');
const mirrorEl = $('#mirror');
const mirrorVideo = $('#mirror-video');
const themeColor = $('meta[name="theme-color"]');
const softboxBtn = $('#softbox-btn');
const linkBtn = $('#link-btn');
const fsBtn = $('#fs-btn');
const modeButtons = $$('button[data-mode]');
const lightToggle = $('#light-toggle');
const lightSummary = $('#light-summary');
const lightButtons = $$('[data-light]');
const lightOnly = $$('[data-light-only]');
const hintAxis = $$('.hint-axis');
const presetButtons = $$('[data-kelvin]');
const slotButtons = $$('[data-slot]');
const djBtn = $('#dj-btn');
const djSection = $('#dj-section');
const djToggle = $('#dj-toggle');
const djPattern = $('#dj-pattern');
const djStatus = $('#dj-status');
const djBpm = $('#dj-bpm');
const djBeat = $('#dj-beat');
const djNote = $('#dj-note');
const djWarning = $('#dj-warning');
const patternButtons = $$('[data-pattern]');
const mirrorCanvas = $('#mirror-canvas');
const camBtn = $('#cam-btn');
const camSwitchBtn = $('#cam-switch');
const fxBody = $('#fx-body');
const effectButtons = $$('[data-effect]');
const wearButtons = $$('[data-wear]');
const recWear = $('#rec-wear');
const cropGuide = $('#crop-guide');
const recToggle = $('#rec-toggle');
const recSummary = $('#rec-summary');
const cropButtons = $$('[data-crop]');
const qualityButtons = $$('[data-quality]');
const screenShape = $('#screen-shape');
const recSoundBtn = $('#rec-sound');
const recStartBtn = $('#rec-start');
const recStartLabel = $('#rec-start-label');
const recBar = $('#rec-bar');
const recTime = $('#rec-time');
const recStopBtn = $('#rec-stop');
const savedEl = $('#saved');
const savedTitle = $('#saved-title');
const savedInfo = $('#saved-info');
const previewVideo = $('#preview-video');
const previewPlay = $('#preview-play');
const trimEl = $('#trim');
const trimWave = $('#trim-wave');
const trimBtn = $('#trim-btn');
const trimCount = $('#trim-count');
const trimSliders = $('#trim-sliders');
const originalBtn = $('#original-btn');
const troubleEl = $('#trouble');
const troubleText = $('#trouble-text');
const saveBtn = $('#save-btn');
const shareBtn = $('#share-btn');
const closeBtn = $('#close-btn');
const deleteBtn = $('#delete-btn');
const takesEl = $('#takes');
const takesToggle = $('#takes-toggle');
const takesSummary = $('#takes-summary');
const takesList = $('#takes-list');
const installSheet = $('#install');
const sliders = {
  brightness: $('#brightness'), kelvin: $('#kelvin'), hue: $('#hue'), sat: $('#sat'),
  djSensitivity: $('#dj-sensitivity'), trimCut: $('#trim-cut'), trimRoom: $('#trim-room'),
};
const outputs = {
  brightness: $('#brightness-out'), kelvin: $('#kelvin-out'), hue: $('#hue-out'), sat: $('#sat-out'),
  djSensitivity: $('#dj-sensitivity-out'), trimCut: $('#trim-cut-out'), trimRoom: $('#trim-room-out'),
};

// The light's current color, also read by the recorder.
let lightNow = [0, 0, 0];
function paint(rgb) {
  lightNow = rgb;
  root.style.setProperty('--light', rgbCss(rgb));
}

function setSlider(name, value, label, thumb, track) {
  const slider = sliders[name];
  slider.value = value;
  slider.setAttribute('aria-valuetext', label);
  slider.style.setProperty('--thumb', rgbCss(thumb));
  if (track) slider.style.setProperty('--track', track);
  outputs[name].textContent = label;
}

function render(animate = false) {
  const base = baseRgb(state);
  const light = lightRgb(state);
  const pureHue = hsvToRgb(state.hue, 1);

  // While DJ sync runs, its frame loop paints the light.
  if (!dj.on) {
    root.style.setProperty('--fade', animate ? '450ms' : '0ms');
    paint(light);
    themeColor.content = rgbHex(light);
  }
  root.style.setProperty('--accent', rgbCss(base));
  root.style.setProperty('--on-accent', isPale(base) ? '#1f1d1a' : '#f4f0e8');
  softboxEl.classList.toggle('on', state.softbox);

  setSlider('brightness', state.brightness, `${state.brightness}%`, light, `linear-gradient(to right, #000, ${rgbCss(base)})`);
  setSlider('kelvin', state.kelvin, `${state.kelvin}K`, kelvinToRgb(state.kelvin));
  setSlider('hue', state.hue, `${state.hue}°`, pureHue);
  setSlider('sat', state.sat, `${state.sat}%`, base, `linear-gradient(to right, #fff, ${rgbCss(pureHue)})`);
  setSlider('djSensitivity', state.djSensitivity, `${state.djSensitivity}%`, [255, 255, 255]);
  setSlider('trimCut', state.trimCut, `${state.trimCut}%`, [255, 255, 255]);
  setSlider('trimRoom', state.trimRoom, `${(state.trimRoom / 1000).toFixed(2)} s`, [255, 255, 255]);
  trimBtn.setAttribute('aria-checked', state.trimOn);
  syncReview();

  const pattern = PATTERNS[state.djPattern];
  for (const btn of patternButtons) btn.setAttribute('aria-pressed', btn.dataset.pattern === state.djPattern);
  djPattern.textContent = patternButtons.find((btn) => btn.dataset.pattern === state.djPattern).textContent;
  djNote.textContent = pattern.note;
  djWarning.textContent = pattern.warning || '';
  djWarning.hidden = !pattern.warning;

  for (const btn of effectButtons) btn.setAttribute('aria-pressed', btn.dataset.effect === state.camEffect);
  for (const btn of wearButtons) btn.setAttribute('aria-pressed', state.wear.includes(btn.dataset.wear));
  for (const btn of cropButtons) btn.setAttribute('aria-pressed', btn.dataset.crop === state.recCrop);
  for (const btn of qualityButtons) btn.setAttribute('aria-pressed', +btn.dataset.quality === state.recQuality);
  recSoundBtn.setAttribute('aria-checked', state.recSound);
  syncCropGuide();

  recSummary.textContent = [
    state.recCrop === 'screen' ? 'Screen' : state.recCrop,
    state.recQuality === 2160 ? '4K' : '1080p',
    state.recSound ? 'Sound' : 'No sound',
  ].join(' · ');

  for (const el of lightOnly) el.hidden = el.dataset.lightOnly !== state.light;
  for (const el of hintAxis) el.textContent = state.light === 'white' ? 'temperature' : 'hue';
  for (const btn of lightButtons) btn.setAttribute('aria-pressed', btn.dataset.light === state.light);
  for (const btn of presetButtons) btn.setAttribute('aria-pressed', state.light === 'white' && state.kelvin === +btn.dataset.kelvin);
  slotButtons.forEach((btn, i) => btn.setAttribute('aria-pressed', !!slots[i] && sameLook(slots[i], state)));
  softboxBtn.setAttribute('aria-pressed', state.softbox);
  lightSummary.textContent = describe(state);
  syncMode();
}

function renderSlots() {
  slotButtons.forEach((btn, i) => {
    const look = slots[i];
    btn.classList.toggle('filled', !!look);
    btn.querySelector('.swatch').style.setProperty('--swatch', look ? rgbCss(baseRgb(look)) : 'transparent');
    btn.querySelector('.preset-label').textContent = look ? describe(look) : 'Save';
    btn.title = look ? `Use this light (${i + 4}). Hold to replace it.` : 'Save the current light here';
    btn.setAttribute('aria-label', look
      ? `Saved light ${i + 1}: ${describe(look)} at ${look.brightness}%`
      : `Save the current light to slot ${i + 1}`);
  });
}

// Readout at the top of the screen, also used for short messages.
let hudTimer = 0;
function hud(text, ms = 1200) {
  hudEl.textContent = text;
  hudEl.classList.add('visible');
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => hudEl.classList.remove('visible'), ms);
}

function showReadout(axis) {
  if (axis === 'y') hud(`Brightness ${state.brightness}%`);
  else if (state.light === 'white') hud(`Temperature ${state.kelvin}K`);
  else hud(`Hue ${state.hue}°`);
}

// y is brightness; x is temperature for white light and hue for colored light.
function nudge(axis, steps) {
  const key = axis === 'y' ? 'brightness' : state.light === 'white' ? 'kelvin' : 'hue';
  setState({ [key]: state[key] + steps * STEP[key] });
  showReadout(axis);
}

/* ---------- Panel visibility ---------- */

let hideTimer = 0;
let panelHovered = false;
let panelHeld = false;

function keyboardFocusInPanel() {
  try {
    return !!panel.querySelector(':focus-visible');
  } catch {
    return false;
  }
}

function scheduleHide(ms = 4000) {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (panelHovered || panelHeld || keyboardFocusInPanel()) scheduleHide();
    else hidePanel();
  }, ms);
}

function showPanel(ms) {
  panel.classList.add('visible');
  scheduleHide(ms);
  syncCropGuide();
}

function hidePanel() {
  clearTimeout(hideTimer);
  if (panel.contains(document.activeElement)) document.activeElement.blur();
  panel.classList.remove('visible');
  syncCropGuide();
}

function togglePanel() {
  if (panel.classList.contains('visible')) hidePanel();
  else showPanel();
}

panel.addEventListener('pointerenter', (e) => {
  if (e.pointerType === 'mouse') panelHovered = true;
});
panel.addEventListener('pointerleave', () => {
  panelHovered = false;
});
panel.addEventListener('pointerdown', () => {
  panelHeld = true;
  scheduleHide();
});
addEventListener('pointerup', () => {
  panelHeld = false;
});
addEventListener('pointercancel', () => {
  panelHeld = false;
});
panel.addEventListener('input', () => scheduleHide());
panel.addEventListener('focusin', () => showPanel());

/* ---------- Modes ---------- */

// Entering Studio starts the camera, with the tap as the user gesture browsers
// want; leaving it stops the camera and DJ sync. A reload or a link opens with
// them off.
function setMode(mode) {
  if (mode === state.mode) return;
  if (rec.recorder) {
    hud('Stop the recording before changing mode.', 2500);
    return;
  }
  setState({ mode });
  for (const toggle of [lightToggle, djToggle, recToggle]) expand(toggle, false);
  if (mode === 'studio' && !stream) setMirror(true);
  showPanel();
}

// The camera and the microphone belong to Studio. Whichever way the mode
// changed, neither is left running in Light.
function syncMode() {
  panel.dataset.mode = state.mode;
  for (const btn of modeButtons) btn.setAttribute('aria-pressed', btn.dataset.mode === state.mode);
  if (state.mode === 'light') {
    if (stream) setMirror(false);
    if (dj.on) setDj(false);
  }
}

// Opens or closes a folded section, such as Light in Studio.
function expand(toggle, open = toggle.getAttribute('aria-expanded') !== 'true') {
  toggle.setAttribute('aria-expanded', open);
  document.getElementById(toggle.getAttribute('aria-controls')).classList.toggle('open', open);
  syncCropGuide();
}

// The panel keeps one size in both modes: that of the taller, measured with all a
// mode can show (the effects, a colored light's saturation), so that switching
// modes never resizes it. Only opening a fold can make it taller.
function fitPanel() {
  const { mode } = panel.dataset;
  panel.style.setProperty('--panel-height', '0px');
  panel.classList.add('measuring');
  let tallest = 0;
  for (const m of MODES) {
    panel.dataset.mode = m;
    tallest = Math.max(tallest, panel.scrollHeight);
  }
  panel.classList.remove('measuring');
  panel.dataset.mode = mode;
  panel.style.setProperty('--panel-height', `${tallest}px`);
}

addEventListener('resize', fitPanel);

/* ---------- Gestures on the light ---------- */

const gesture = { id: null };

stage.addEventListener('pointerdown', (e) => {
  if (gesture.id !== null || e.button > 0) return;
  Object.assign(gesture, { id: e.pointerId, x: e.clientX, y: e.clientY, axis: null, from: null });
  stage.setPointerCapture(e.pointerId);
});

stage.addEventListener('pointermove', (e) => {
  if (e.pointerId !== gesture.id) return;
  const dx = e.clientX - gesture.x;
  const dy = e.clientY - gesture.y;

  if (!gesture.axis) {
    if (Math.hypot(dx, dy) < 10) return;
    // Lock to the dominant direction and measure from here, so the value doesn't jump.
    Object.assign(gesture, {
      axis: Math.abs(dy) > Math.abs(dx) ? 'y' : 'x',
      x: e.clientX,
      y: e.clientY,
      from: { ...state },
    });
    hidePanel();
    return;
  }

  const { from } = gesture;
  if (gesture.axis === 'y') setState({ brightness: from.brightness - (dy / innerHeight) * 125 });
  else if (state.light === 'white') setState({ kelvin: from.kelvin + (dx / innerWidth) * (K_MAX - K_MIN) });
  else setState({ hue: from.hue + (dx / innerWidth) * 360 });
  showReadout(gesture.axis);
});

function endGesture(e) {
  if (e.pointerId !== gesture.id) return;
  if (e.type === 'pointerup' && !gesture.axis) togglePanel();
  gesture.id = null;
}

stage.addEventListener('pointerup', endGesture);
stage.addEventListener('pointercancel', endGesture);
stage.addEventListener('dblclick', () => toggleFullscreen());

let wheelDelta = 0;
stage.addEventListener('wheel', (e) => {
  if (e.ctrlKey) return; // Pinch-zoom and browser zoom.
  e.preventDefault();
  const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? innerHeight : 1;
  const sideways = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
  wheelDelta += (sideways ? e.deltaX || e.deltaY : -e.deltaY) * scale;
  const steps = Math.trunc(wheelDelta / 25);
  if (steps) {
    wheelDelta -= steps * 25;
    nudge(sideways ? 'x' : 'y', steps);
  }
}, { passive: false });

// Hide the cursor over the light once the mouse rests.
let idleTimer = 0;
addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add('idle'), 2500);
});

/* ---------- Presets ---------- */

for (const btn of presetButtons) {
  btn.addEventListener('click', () => setState({ mode: 'white', kelvin: btn.dataset.kelvin }, true));
}

function saveSlot(i) {
  slots[i] = lookOf(state);
  renderSlots();
  render();
  flush();
  navigator.vibrate?.(12);
  hud(`Saved to slot ${i + 1}. Hold it to replace.`, 2200);
}

slotButtons.forEach((btn, i) => {
  let holdTimer = 0;
  const cancelHold = () => clearTimeout(holdTimer);
  btn.addEventListener('pointerdown', () => {
    holdTimer = setTimeout(() => saveSlot(i), 600);
  });
  btn.addEventListener('pointerup', cancelHold);
  btn.addEventListener('pointerleave', cancelHold);
  btn.addEventListener('pointercancel', cancelHold);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  // The click that ends a hold recalls the light just saved, which changes nothing.
  btn.addEventListener('click', (e) => {
    if (!slots[i] || e.shiftKey) saveSlot(i);
    else setState(slots[i], true);
  });
});

/* ---------- Controls ---------- */

for (const [name, slider] of Object.entries(sliders)) {
  slider.addEventListener('input', () => setState({ [name]: slider.value }));
}

for (const btn of modeButtons) {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
}

for (const btn of lightButtons) {
  btn.addEventListener('click', () => setState({ light: btn.dataset.light }, true));
}

for (const btn of patternButtons) {
  btn.addEventListener('click', () => setState({ djPattern: btn.dataset.pattern }));
}

for (const btn of effectButtons) {
  btn.addEventListener('click', () => setState({ camEffect: btn.dataset.effect }));
}
for (const btn of wearButtons) {
  btn.addEventListener('click', () => toggleWear(btn.dataset.wear));
}
for (const btn of cropButtons) {
  btn.addEventListener('click', () => setState({ recCrop: btn.dataset.crop }));
}
for (const btn of qualityButtons) {
  btn.addEventListener('click', () => setState({ recQuality: btn.dataset.quality }));
}

lightToggle.addEventListener('click', () => expand(lightToggle));
djToggle.addEventListener('click', () => expand(djToggle));
recToggle.addEventListener('click', () => expand(recToggle));
takesToggle.addEventListener('click', () => expand(takesToggle));
recSoundBtn.addEventListener('click', () => setState({ recSound: !state.recSound }));
recStartBtn.addEventListener('click', () => (rec.recorder ? stopRecording() : startRecording()));
recStopBtn.addEventListener('click', stopRecording);
saveBtn.addEventListener('click', () => (review.ready ? saveVideo(review.ready.file) : exportCut()));
originalBtn.addEventListener('click', () => saveVideo(review.original.file));
trimBtn.addEventListener('click', () => setState({ trimOn: !state.trimOn }));
previewPlay.addEventListener('click', togglePreview);
shareBtn.addEventListener('click', shareVideo);
closeBtn.addEventListener('click', closeReview);
$('#trouble-copy').addEventListener('click', copyReport);
$('#report-btn').addEventListener('click', copyReport);
deleteBtn.addEventListener('click', deleteReviewed);

djBtn.addEventListener('click', () => setDj(!dj.on));
softboxBtn.addEventListener('click', () => setState({ softbox: !state.softbox }));
camBtn.addEventListener('click', () => setMirror(!stream));
camSwitchBtn.addEventListener('click', switchCamera);
linkBtn.addEventListener('click', shareLink);
fsBtn.addEventListener('click', toggleFullscreen);

/* ---------- Fullscreen ---------- */

const fullscreenEnabled = document.fullscreenEnabled || document.webkitFullscreenEnabled;
const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const iPhone = /iPhone|iPod/.test(navigator.userAgent);

function toggleFullscreen() {
  if (fullscreenElement()) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    Promise.resolve(exit.call(document)).catch(() => {});
  } else if (fullscreenEnabled) {
    const request = root.requestFullscreen || root.webkitRequestFullscreen;
    Promise.resolve(request.call(root, { navigationUI: 'hide' })).catch(() => {});
  } else if (iPhone) {
    // iPhone browsers have no Fullscreen API; a Home Screen web app opens without browser bars.
    hidePanel();
    installSheet.showModal();
  } else {
    hud("This browser can't go fullscreen.", 3000);
  }
}

$('#install-close').addEventListener('click', () => installSheet.close());
// A click on the dimmed backdrop lands on the dialog itself, outside its card.
installSheet.addEventListener('click', (e) => {
  if (e.target === installSheet) installSheet.close();
});

function syncFullscreen() {
  const on = !!fullscreenElement();
  fsBtn.querySelector('.icon-enter').hidden = on;
  fsBtn.querySelector('.icon-exit').hidden = !on;
  fsBtn.setAttribute('aria-label', on ? 'Exit fullscreen' : 'Fullscreen');
  fsBtn.title = on ? 'Exit fullscreen (F)' : 'Fullscreen (F)';
}

document.addEventListener('fullscreenchange', syncFullscreen);
document.addEventListener('webkitfullscreenchange', syncFullscreen);
fsBtn.hidden = matchMedia('(display-mode: fullscreen)').matches || (standalone && !fullscreenEnabled);

/* ---------- Keep the screen on ---------- */

let wakeLock = null;

async function keepAwake() {
  if (!('wakeLock' in navigator) || wakeLock || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch {
    // Refused, e.g. in battery saver mode.
  }
}

// The lock is dropped whenever the page is hidden. Take the camera and the
// microphone down too, so they aren't left running in a background tab, and
// finish any recording, since hidden pages stop drawing.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    keepAwake();
  } else {
    stopRecording();
    previewVideo.pause();
    if (stream) setMirror(false);
    setDj(false);
  }
});
addEventListener('pointerdown', keepAwake);

/* ---------- Camera mirror ---------- */

let stream = null;
let mirrorPending = false;
// The camera to open: the front one, until another is picked.
let camera = { facingMode: 'user' };
let cameras = [];
let mirrored = true;

// Ask for HD, so recordings stay sharp; browsers fall back to what the camera has.
const openCamera = (video) => navigator.mediaDevices.getUserMedia({
  video: { ...video, width: { ideal: 1920 }, height: { ideal: 1080 } },
  audio: false,
});

function useCamera(newStream) {
  stream = newStream;
  mirrorVideo.srcObject = stream;
  const { facingMode, deviceId } = stream.getVideoTracks()[0].getSettings();
  camera = facingMode ? { deviceId, facingMode } : { deviceId };
  // A mirror for cameras that face you; the back camera shows the world as it is.
  mirrored = facingMode !== 'environment';
  mirrorEl.classList.toggle('rear', !mirrored);
}

async function setMirror(on) {
  if (mirrorPending) return;
  if (!on) {
    cancelAnimationFrame(fxRaf);
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    mirrorVideo.srcObject = null;
  } else if (!navigator.mediaDevices?.getUserMedia) {
    hud('The camera mirror needs HTTPS or localhost.', 3000);
  } else {
    mirrorPending = true;
    try {
      const newStream = await openCamera(camera);
      if (state.mode !== 'studio') {
        // Another mode was chosen while the camera was opening.
        newStream.getTracks().forEach((track) => track.stop());
      } else {
        useCamera(newStream);
        if (renderEffect) {
          fxLast = 0;
          fxRaf = requestAnimationFrame(effectFrame);
        }
        listCameras();
        if (state.wore && !review.original) readyGear();
      }
    } catch (err) {
      const message = {
        NotAllowedError: 'Camera access is blocked. Allow it in the site settings to use the mirror.',
        NotFoundError: 'No camera found.',
      }[err.name] || 'The camera is unavailable. Another app may be using it.';
      hud(message, 3500);
    }
    mirrorPending = false;
  }
  syncCamera();
}

function syncCamera() {
  mirrorEl.hidden = !stream;
  camBtn.setAttribute('aria-checked', !!stream);
  camSwitchBtn.hidden = !stream || cameras.length < 2;
  fxBody.hidden = !stream || !renderEffect;
}

// Browsers only list every camera once one is allowed, so ask after opening it.
async function listCameras() {
  try {
    cameras = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput');
  } catch {
    cameras = [];
  }
  syncCamera();
}

navigator.mediaDevices?.addEventListener('devicechange', () => {
  if (stream) listCameras();
});

async function switchCamera() {
  if (!stream || mirrorPending || cameras.length < 2) return;
  mirrorPending = true;
  const { facingMode, deviceId } = stream.getVideoTracks()[0].getSettings();
  const next = cameras[(cameras.findIndex((c) => c.deviceId === deviceId) + 1) % cameras.length];
  const choices = [
    // Phones list several back cameras, so flip between front and back
    // rather than step through all of them.
    (facingMode === 'user' || facingMode === 'environment') &&
      { facingMode: { exact: facingMode === 'user' ? 'environment' : 'user' } },
    { deviceId: { exact: next.deviceId } },
    { deviceId: { exact: deviceId } }, // The camera we had.
  ].filter(Boolean);

  // Phones can only open one camera at a time.
  stream.getTracks().forEach((track) => track.stop());
  let newStream = null;
  for (const video of choices) {
    try {
      newStream = await openCamera(video);
      break;
    } catch {
      // Try the next one.
    }
  }
  mirrorPending = false;
  if (!newStream) {
    hud('The camera is unavailable. Another app may be using it.', 3500);
    setMirror(false);
    return;
  }
  useCamera(newStream);
  const { facingMode: facing, deviceId: id } = newStream.getVideoTracks()[0].getSettings();
  const label = cameras.find((c) => c.deviceId === id)?.label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/i, '');
  hud({ user: 'Front camera', environment: 'Back camera' }[facing] || label || 'Camera switched');
}

/* ---------- Camera effects ---------- */

let renderEffect = null;
try {
  renderEffect = createEffectRenderer(mirrorCanvas);
} catch (err) {
  console.warn('Camera effects are unavailable:', err);
}
mirrorCanvas.hidden = !renderEffect;
let fxRaf = 0;
let fxLast = 0;
let fxPhase = 0;

function effectFrame(now) {
  fxRaf = requestAnimationFrame(effectFrame);
  // Leave the GPU and the main thread to the video being read or written.
  if (review.reading || review.job) return;
  const dressed = gear.draw && (state.wear.length > 0 || gear.busy());
  // Finding the face takes a while, so do it once per camera frame, not per screen frame.
  if (dressed && !newFrame) return;
  const dt = fxLast ? Math.min(0.1, (now - fxLast) / 1000) : 0;
  fxLast = now;
  const beat = dj.on ? dj.env : 0;
  // Animations run faster on beats, so the effects jump with the music.
  fxPhase += dt * (1 + 3 * beat);
  if (dressed) gear.look(mirrorVideo);
  try {
    renderEffect(mirrorVideo, state.camEffect, { time: fxPhase, beat, beats: dj.on ? dj.beats : Math.floor(fxPhase / 2), mirrored });
  } catch (err) {
    // A shader this GPU can't compile: fall back to the plain camera.
    console.error(err);
    cancelAnimationFrame(fxRaf);
    renderEffect = null;
    mirrorCanvas.hidden = true;
    syncCamera();
  }
  if (dressed && renderEffect) dress(now);
  else gearCanvas.hidden = true;
}

/* ---------- Things to wear ---------- */

// gear.js, its libraries and the face model are about 7 MB to download, so they only
// load once something is put on. Until then, and if anything goes wrong, the bubble
// shows the plain camera: a recording never depends on them.
let gearCanvas = $('#gear-canvas');
let gear = {};
let gearLoading = null;
let newFrame = true;
let gearBroke = -Infinity;

function watchFrames() {
  if (!mirrorVideo.requestVideoFrameCallback) return; // Then every screen frame counts as new.
  mirrorVideo.requestVideoFrameCallback(() => {
    newFrame = true;
    watchFrames();
  });
}
watchFrames();

function loadGear() {
  if (gear.draw || !renderEffect) return gearLoading;
  gearLoading ||= import('./gear.js')
    .then(({ createGear }) => createGear(gearCanvas))
    .then((ready) => { gear = ready; })
    .finally(() => { gearLoading = null; });
  return gearLoading;
}

function dropGear() {
  gear.close?.();
  gear = {};
  // A canvas keeps its broken context for good, so the next try gets a new one.
  const fresh = Object.assign(document.createElement('canvas'), { id: 'gear-canvas', hidden: true });
  gearCanvas.replaceWith(fresh);
  gearCanvas = fresh;
}

// iPhones stop graphics and video together when a page uses too much memory for them, and
// reading a video back takes a lot. So while one is reviewed, what's worn is put away.
function restGear() {
  if (!gear.draw && !gearLoading) return;
  gearLoading?.then(() => { if (review.original) dropGear(); }, () => {});
  if (gear.draw) dropGear();
}

function dress(now) {
  if (mirrorVideo.requestVideoFrameCallback) newFrame = false;
  try {
    // The bubble is never larger than this in the video, and small canvases save memory.
    const size = state.recQuality === 2160 ? 1440 : 900;
    if (!gear.draw(mirrorCanvas, state.wear, mirrored, now, size)) throw new Error('The graphics context was lost');
    gearCanvas.hidden = false;
  } catch (err) {
    console.error(err);
    dropGear();
    // Phones take graphics away from pages in the background, so try once more.
    if (now - gearBroke > 10_000) readyGear();
    else {
      setState({ wear: [] });
      hud("That can't be worn right now. The camera goes on without it.", 3500);
    }
    gearBroke = now;
  }
}

async function readyGear() {
  try {
    await loadGear();
  } catch (err) {
    console.error(err);
    dropGear();
    if (!state.wear.length) return;
    setState({ wear: [] });
    hud("Couldn't get what you wear ready. Check your connection and try again.", 3500);
  }
}

function wearKey(name) {
  if (stream && renderEffect) toggleWear(name);
  else hud('Turn the camera on first, in Studio.', 2500);
}

async function toggleWear(name) {
  const on = !state.wear.includes(name);
  setState({ wear: on ? [...state.wear.filter((other) => WEAR_KIND[other] !== WEAR_KIND[name]), name] : state.wear.filter((other) => other !== name), wore: true });
  if (on) hud($(`.chip[data-wear="${name}"]`).textContent);
  if (!on || gear.draw || !stream || review.original) return;
  const slow = setTimeout(() => hud('Getting it ready…', 20000), 400);
  await readyGear();
  clearTimeout(slow);
  if (hudEl.textContent === 'Getting it ready…') hud('Ready');
}

function nextEffect() {
  if (!stream || !renderEffect) return;
  const names = Object.keys(EFFECTS);
  const name = names[(names.indexOf(state.camEffect) + 1) % names.length];
  setState({ camEffect: name });
  hud($(`[data-effect="${name}"]`).textContent);
}

/* ---------- DJ sync ---------- */

// Listens through the microphone, finds beats in the bass and drives the light
// with the chosen pattern.
const dj = { on: false, pending: false };

const makeFollower = () => ({ lo: 1, hi: 0, value: 0 });

// Rescales a dB-scaled 0..1 signal against its recent floor and peak (a slow
// auto gain), then smooths it with a fast attack and a slower release.
function follow(f, x, dt) {
  f.hi = Math.max(x, f.hi - dt * 0.02);
  f.lo = Math.min(x, f.lo + dt * 0.01);
  const norm = clamp((x - f.lo) / Math.max(0.12, f.hi - f.lo), 0, 1);
  const tau = norm > f.value ? 0.04 : 0.3;
  f.value += (norm - f.value) * (1 - Math.exp(-dt / tau));
}

async function setDj(on) {
  if (dj.pending || on === dj.on) return;
  if (!on) {
    cancelAnimationFrame(dj.raf);
    dj.stream.getTracks().forEach((track) => track.stop());
    dj.ctx.close();
    Object.assign(dj, { on: false, stream: null, ctx: null, analyser: null });
    syncDj();
    render(true);
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
    hud('DJ sync needs HTTPS or localhost.', 3000);
    return;
  }

  dj.pending = true;
  // Created and resumed inside the click, or browsers keep it suspended.
  const ctx = new AudioContext();
  const resumed = ctx.resume();
  try {
    // Echo cancellation would subtract music playing from this very device.
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    await resumed;
    if (state.mode === 'light') {
      // Light was chosen while the microphone was opening, and Light listens to nothing.
      stream.getTracks().forEach((track) => track.stop());
      ctx.close();
    } else {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0;
      analyser.minDecibels = -90;
      analyser.maxDecibels = -10;
      // Some browsers only process nodes that lead to the speakers, so end in silence.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      ctx.createMediaStreamSource(stream).connect(analyser).connect(mute).connect(ctx.destination);

      const bins = new Uint8Array(analyser.frequencyBinCount);
      Object.assign(dj, {
        on: true, stream, ctx, analyser, bins,
        prev: new Uint8Array(bins.length),
        binHz: ctx.sampleRate / analyser.fftSize,
        env: 0, hue: 0, hopHue: 0, bpm: 0, beats: 0, intervals: [], lastBeat: 0,
        fluxMean: 0, fluxVar: 0,
        loud: makeFollower(), bands: [makeFollower(), makeFollower(), makeFollower()],
        lastFrame: 0, lastAnalysis: 0, lastTheme: 0, status: '',
      });
      root.style.setProperty('--fade', '0ms');
      dj.raf = requestAnimationFrame(djFrame);
    }
  } catch (err) {
    ctx.close();
    const message = {
      NotAllowedError: 'Microphone access is blocked. Allow it in the site settings to use DJ sync.',
      NotFoundError: 'No microphone found.',
    }[err.name] || 'The microphone is unavailable. Another app may be using it.';
    hud(message, 3500);
  }
  dj.pending = false;
  syncDj();
}

function syncDj() {
  djBtn.setAttribute('aria-checked', dj.on);
  djSection.classList.toggle('on', dj.on);
  djStatus.hidden = !dj.on;
}

function analyse(now, dt) {
  const { analyser, bins, prev, binHz } = dj;
  analyser.getByteFrequencyData(bins);
  const bin = (hz) => Math.max(1, Math.round(hz / binHz));
  const band = (lo, hi) => {
    let sum = 0;
    for (let i = bin(lo); i <= bin(hi); i++) sum += bins[i];
    return sum / (bin(hi) - bin(lo) + 1) / 255;
  };

  // Onset strength: how much the bass rose since the last look.
  let flux = 0;
  for (let i = bin(40); i <= bin(160); i++) flux += Math.max(0, bins[i] - prev[i]);
  flux /= (bin(160) - bin(40) + 1) * 255;
  prev.set(bins);

  // A beat is a rise well above the recent average; higher sensitivity lowers the bar.
  const s = state.djSensitivity / 100;
  const threshold = Math.max(dj.fluxMean + (2.4 - 1.8 * s) * Math.sqrt(dj.fluxVar), 0.05 - 0.035 * s);
  if (flux > threshold && band(40, 160) > 0.38 - 0.18 * s && now - dj.lastBeat >= MIN_BEAT_MS) onBeat(now);

  // Exponentially weighted mean and variance over about a second.
  const a = 1 - Math.exp(-dt);
  const diff = flux - dj.fluxMean;
  dj.fluxMean += a * diff;
  dj.fluxVar = (1 - a) * (dj.fluxVar + a * diff * diff);

  follow(dj.loud, band(40, 8000), dt);
  follow(dj.bands[0], band(40, 250), dt);
  follow(dj.bands[1], band(250, 2000), dt);
  follow(dj.bands[2], band(2000, 8000), dt);
}

function onBeat(now) {
  const interval = (now - dj.lastBeat) / 1000;
  dj.lastBeat = now;
  dj.env = 1;
  dj.beats++;
  dj.hopHue = (dj.hopHue + 137.5) % 360; // The golden angle keeps consecutive colors far apart.
  if (interval > 2) {
    dj.intervals = [];
    return;
  }
  // Fold into 80–180 BPM, so a missed beat still counts toward the tempo.
  let beat = interval;
  while (beat > 0.75) beat /= 2;
  dj.intervals = [...dj.intervals.slice(-11), beat];
  if (dj.intervals.length >= 4) {
    // Average the middle half, ignoring stray detections at either end.
    const sorted = [...dj.intervals].sort((x, y) => x - y);
    const middle = sorted.slice(sorted.length >> 2, sorted.length - (sorted.length >> 2));
    dj.bpm = 60 / (middle.reduce((sum, x) => sum + x, 0) / middle.length);
  }
}

function djFrame(now) {
  dj.raf = requestAnimationFrame(djFrame);
  const dt = dj.lastFrame ? Math.min(0.1, (now - dj.lastFrame) / 1000) : 0;
  dj.lastFrame = now;

  // Analyse at most about 60 times a second, so onset strength doesn't depend on
  // the display's refresh rate.
  if (now - dj.lastAnalysis >= 15) {
    analyse(now, Math.min(0.1, (now - dj.lastAnalysis) / 1000));
    dj.lastAnalysis = now;
  }
  if (now - dj.lastBeat > 3000) {
    dj.bpm = 0;
    dj.intervals = [];
  }

  const pattern = PATTERNS[state.djPattern];
  dj.env *= Math.exp(-dt / pattern.decay);
  const { rgb, level } = pattern.frame(dt);
  const light = rgb.map((c) => Math.round((c * clamp(level, 0, 1) * state.brightness) / 100));
  paint(light);
  // Browser toolbars repaint slowly; don't retint them every frame.
  if (now - dj.lastTheme > 150) {
    themeColor.content = rgbHex(light);
    dj.lastTheme = now;
  }

  djBeat.style.opacity = 0.2 + 0.8 * dj.env;
  const status = dj.bpm ? `${Math.round(dj.bpm)} BPM` : 'Listening…';
  if (status !== dj.status) djBpm.textContent = dj.status = status;
}

function nextPattern() {
  const names = Object.keys(PATTERNS);
  const name = names[(names.indexOf(state.djPattern) + 1) % names.length];
  setState({ djPattern: name });
  const label = $(`[data-pattern="${name}"]`).textContent;
  hud(PATTERNS[name].warning ? `${label}. ${PATTERNS[name].warning}` : label, PATTERNS[name].warning ? 3500 : 1200);
}

/* ---------- Recording ---------- */

// Recordings aren't screen captures: every frame, the light, softbox and camera are
// redrawn into an offscreen canvas at the output size. That keeps them sharp at any
// resolution, works on phones, and leaves the controls out.
const rec = { recorder: null, pending: false };

// The part of the window that gets recorded: the largest rectangle of the given
// shape, centered on the camera mirror as far as the window allows.
function cropRect(aspect = CROPS[state.recCrop] || innerWidth / innerHeight) {
  const w = Math.min(innerWidth, innerHeight * aspect);
  const h = w / aspect;
  return { x: (innerWidth - w) / 2, y: clamp(innerHeight * 0.45 - h / 2, 0, innerHeight - h), w, h };
}

// The short side is the quality setting; the long side is capped at 3840 pixels,
// the most H.264 encoders accept.
function outputSize(aspect) {
  const even = (n) => Math.round(n / 2) * 2;
  const ratio = Math.max(aspect, 1 / aspect);
  const short = Math.min(state.recQuality, 3840 / ratio);
  return aspect < 1 ? [even(short), even(short * ratio)] : [even(short * ratio), even(short)];
}

function syncCropGuide() {
  const recording = !!rec.recorder;
  const choosing = state.mode === 'studio' && recToggle.getAttribute('aria-expanded') === 'true' && panel.classList.contains('visible');
  const crop = cropRect(recording ? rec.aspect : undefined);
  cropGuide.hidden = !(recording || choosing) || (crop.w >= innerWidth - 1 && crop.h >= innerHeight - 1);
  cropGuide.classList.toggle('recording', recording);
  Object.assign(cropGuide.style, { left: `${crop.x}px`, top: `${crop.y}px`, width: `${crop.w}px`, height: `${crop.h}px` });

  // The Screen chip's icon takes the window's shape.
  const scale = Math.min(20 / innerWidth, 16 / innerHeight);
  Object.assign(screenShape.style, { width: `${Math.round(innerWidth * scale)}px`, height: `${Math.round(innerHeight * scale)}px` });

  recStartLabel.textContent = recording ? 'Stop' : 'Record';
}

addEventListener('resize', syncCropGuide);

// Draws what the window shows, in window coordinates, scaled into the crop.
function drawScene(ctx, crop, scale) {
  const W = innerWidth;
  const H = innerHeight;
  ctx.setTransform(scale, 0, 0, scale, -crop.x * scale, -crop.y * scale);
  ctx.fillStyle = rgbCss(lightNow);
  ctx.fillRect(crop.x, crop.y, crop.w, crop.h);

  if (state.softbox) {
    // Same as .softbox: an ellipse through the farthest corner, centered at 50% 45%.
    const cx = W / 2;
    const cy = H * 0.45;
    const rx = Math.SQRT2 * cx;
    const ry = Math.SQRT2 * Math.max(cy, H - cy);
    const falloff = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    falloff.addColorStop(0.18, 'rgba(0, 0, 0, 0)');
    falloff.addColorStop(0.55, 'rgba(0, 0, 0, 0.22)');
    falloff.addColorStop(1, 'rgba(0, 0, 0, 0.62)');
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    ctx.fillStyle = falloff;
    ctx.fillRect(-cx / rx, -cy / ry, W / rx, H / ry);
    ctx.restore();
  }

  if (stream && mirrorVideo.videoWidth) {
    const r = mirrorEl.getBoundingClientRect();
    ctx.save();
    ctx.beginPath();
    ctx.arc(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, 0, 2 * Math.PI);
    ctx.clip();
    if (renderEffect) {
      ctx.drawImage(gearCanvas.hidden ? mirrorCanvas : gearCanvas, r.x, r.y, r.width, r.height);
    } else {
      // No WebGL: crop the video to a square and mirror it, like the CSS does.
      const { videoWidth: vw, videoHeight: vh } = mirrorVideo;
      const side = Math.min(vw, vh);
      ctx.translate(r.x, r.y);
      if (mirrored) {
        ctx.translate(r.width, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(mirrorVideo, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, r.width, r.height);
    }
    ctx.restore();
  }
}

// WhatsApp, Instagram and the rest want H.264 video and AAC sound in an MP4, so
// that comes first. Browsers without an AAC encoder (Chrome on Linux) get H.264
// with Opus, which plays on Android and computers but not on iPhones. The codecs
// are always spelled out: given a bare video/mp4, Chrome quietly muxes VP9 into
// it. A bare video/mp4 stays as Safari's fallback, where it means H.264 and AAC,
// and Firefox can only write WebM.
function pickMimeType(withAudio) {
  const candidates = withAudio
    ? [
      'video/mp4;codecs=avc1.640033,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4;codecs=avc1.640033,opus', 'video/mp4;codecs=avc1,opus',
      'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm',
    ]
    : [
      'video/mp4;codecs=avc1.640033', 'video/mp4;codecs=avc1',
      'video/mp4', 'video/webm;codecs=vp9', 'video/webm',
    ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

// "MP4 (H.264, AAC)" from the recorder's mime type, or just the container when
// it doesn't name the codecs.
function describeFormat(mimeType) {
  const container = mimeType.split(';')[0];
  const names = { avc1: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', vp09: 'VP9', vp9: 'VP9', vp8: 'VP8', av01: 'AV1', mp4a: 'AAC', opus: 'Opus' };
  const codecs = (/codecs="?([^";]*)/.exec(mimeType)?.[1] || '').split(',')
    .map((codec) => names[codec.trim().split('.')[0].toLowerCase()])
    .filter(Boolean);
  const label = container === 'video/mp4' ? 'MP4' : container === 'video/webm' ? 'WebM' : container;
  return codecs.length ? `${label} (${codecs.join(', ')})` : label;
}

async function startRecording() {
  if (rec.recorder || rec.pending) return;
  if (review.original && !review.take.stored) {
    hud('Save or delete this video first: there was no room to keep it.', 4000);
    return;
  }
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    hud("This browser can't record video.", 3000);
    return;
  }
  rec.pending = true;
  await closeReview();
  // What's worn was put away for the review. Bring it back before, not while, recording.
  if (stream && state.wear.length && !gear.draw) {
    hud('Getting it ready…', 20000);
    await readyGear();
    hud('Ready');
  }

  let audio = null;
  if (state.recSound) {
    try {
      // Share DJ sync's microphone when it's on; otherwise ask for one tuned for voices.
      audio = dj.on
        ? dj.stream.getAudioTracks()[0].clone()
        : (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0];
    } catch {
      hud('Recording without sound: the microphone is unavailable.', 3000);
    }
  }

  const aspect = CROPS[state.recCrop] || innerWidth / innerHeight;
  const [width, height] = outputSize(aspect);
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const ctx = canvas.getContext('2d', { alpha: false });
  const crop = cropRect(aspect);
  drawScene(ctx, crop, width / crop.w);

  const output = canvas.captureStream(30);
  if (audio) output.addTrack(audio);
  const mimeType = pickMimeType(!!audio);
  // About 0.2 bits per pixel: 12 Mbps at 1080p, 50 Mbps at 4K.
  const videoBitsPerSecond = Math.round(width * height * 30 * 0.2);
  const chunks = [];
  let recorder;
  let take;
  let saver;
  try {
    recorder = new MediaRecorder(output, {
      ...(mimeType && { mimeType }),
      videoBitsPerSecond,
      audioBitsPerSecond: 192000,
      // Chrome only hands over an MP4 up to its last key frame, which can be many
      // seconds back. One each second keeps the copy on disk that close behind. Safari
      // does that by itself, and up to 27.2 its recorder has trouble with key frames.
      ...(/Chrom(e|ium)\//.test(navigator.userAgent) && { videoKeyFrameIntervalDuration: 1000 }),
    });
    recorder.addEventListener('dataavailable', (e) => {
      if (!e.data.size) return;
      rec.lastPiece = performance.now();
      take.seconds = (rec.lastPiece - rec.started) / 1000;
      chunks.push(e.data);
      saver.write(e.data, take.seconds);
    });
    recorder.addEventListener('error', (e) => note('The recorder failed', e.error || new Error('unknown')));
    recorder.addEventListener('stop', () => {
      note('Stopped', `${chunks.length} pieces, ${take.seconds.toFixed(1)} s`);
      if (rec.recorder === recorder) stopRecording(); // It stopped on its own.
      finishRecording(take, chunks, saver);
    });
    recorder.start(1000);
    take = newTake(recorder.mimeType || mimeType, width, height);
    note('Recording', `${take.mimeType}, ${width} × ${height}, wearing ${state.wear.join(' and ') || 'nothing'}`);
  } catch (err) {
    console.error(err);
    output.getTracks().forEach((track) => track.stop());
    hud(`This browser can't record at ${width} × ${height}. Try 1080p.`, 3500);
    rec.pending = false;
    return;
  }

  takes.persist();
  warnIfFull(videoBitsPerSecond);
  audio?.addEventListener('mute', () => {
    if (rec.recorder === recorder) hud('The microphone was interrupted: check your sound.', 5000);
  });
  take.voice = !!audio && !dj.on;
  // The copy on disk is the safety net. If it fails, the recording goes on in memory.
  saver = takes.record(take, () => {
    take.stored = false;
    hud("This recording can't be kept on the device. Save the video when you stop.", 6000);
  });
  Object.assign(rec, {
    take, lastPiece: performance.now(),
    recorder, output, ctx, aspect, width, height,
    pending: false, started: performance.now(), lastDraw: 0, 
    raf: requestAnimationFrame(recordFrame),
    timer: setInterval(updateRecTime, 250),
  });
  updateRecTime();
  recWear.hidden = !stream || !renderEffect;
  recBar.hidden = false;
  hidePanel();
}

function recordFrame(now) {
  rec.raf = requestAnimationFrame(recordFrame);
  // About 30 frames a second, whatever the display's refresh rate.
  if (now - rec.lastDraw < 30) return;
  rec.lastDraw = now;
  if (dj.on) rec.take.voice = false; // Music has no pauses to cut.
  const crop = cropRect(rec.aspect);
  drawScene(rec.ctx, crop, rec.width / crop.w);
}

const formatTime = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

function updateRecTime() {
  const now = performance.now();
  recTime.textContent = formatTime((now - rec.started) / 1000);
  // The browser hands over a piece about every second. A long silence means trouble,
  // and it's better to know now than after ten minutes of talking.
  if (now - rec.lastPiece > 6000) hud('The recording has stalled. Stop it and start again.', 1500);
}

function stopRecording() {
  if (!rec.recorder) return;
  cancelAnimationFrame(rec.raf);
  clearInterval(rec.timer);
  rec.take.seconds = (performance.now() - rec.started) / 1000;
  if (rec.recorder.state !== 'inactive') rec.recorder.stop();
  rec.output.getTracks().forEach((track) => track.stop());
  rec.recorder = null;
  recBar.hidden = true;
  syncCropGuide();
}

function newTake(mimeType, width, height) {
  const type = mimeType.split(';')[0] || 'video/webm';
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return {
    id: d.getTime(), startedAt: d.getTime(), name: `key-light-${stamp}.${type === 'video/mp4' ? 'mp4' : 'webm'}`,
    mimeType: mimeType || type, width, height, voice: false, seconds: 0, stored: true,
  };
}

async function finishRecording(take, chunks, saver) {
  const file = new File(chunks, take.name, { type: take.mimeType.split(';')[0] });
  openReview(take, file);
  await saver.finish(take.seconds);
  if (review.take === take) syncReview();
  listTakes();
}

async function warnIfFull(bitsPerSecond) {
  const bytes = await takes.space();
  if (bytes === null) return;
  const minutes = bytes / (bitsPerSecond / 8) / 60;
  if (minutes < 3) hud(`Only about ${Math.max(1, Math.floor(minutes))} min of space left. Delete old recordings.`, 5000);
}

// Closing the page would cut the recording short, so ask first.
addEventListener('beforeunload', (e) => {
  if (rec.recorder || (review.original && !review.take.stored)) e.preventDefault();
});

/* ---------- Recordings kept on the device ---------- */

async function listTakes() {
  let all = [];
  try {
    all = await takes.list();
  } catch (err) {
    console.error(err); // No storage in this browser: nothing was kept.
  }
  if (takesEl.hidden !== !all.length) {
    takesEl.hidden = !all.length;
    fitPanel();
  }
  const bytes = all.reduce((sum, take) => sum + take.bytes, 0);
  takesSummary.textContent = `${all.length} · ${formatSize(bytes)}`;
  takesList.replaceChildren(...all.map((take) => {
    const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'take' });
    const when = new Date(take.startedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const details = Object.assign(document.createElement('span'), { textContent: `${formatTime(take.seconds)} · ${formatSize(take.bytes)}` });
    btn.append(when, details);
    btn.addEventListener('click', () => openTake(take));
    return btn;
  }));
  return all;
}

async function openTake(take) {
  if (rec.recorder) {
    hud('Stop the recording first.', 2500);
    return;
  }
  if (review.original && !review.take.stored) return;
  try {
    const file = await takes.file(take);
    closeReview();
    openReview({ ...take, stored: true }, file);
  } catch (err) {
    console.error(err);
    hud("Couldn't open this recording.", 3000);
  }
}

// A recording that never got to its end means the page went away while it ran.
async function recoverTakes() {
  const cut = (await listTakes()).find((take) => !take.done);
  if (!cut || rec.recorder || review.original) return;
  const take = { ...cut, done: true, recovered: true };
  await takes.update(take);
  await openTake(take);
}

/* ---------- Review: the preview and the pauses ---------- */

// `original` is the recording as it was, so the pauses can be cut again with other
// settings, and `take` its entry on the device. `ready` is what Save and Share act on: the original, the
// exported cut, or null while the current settings haven't been exported.
const review = { take: null, original: null, ready: null, sound: null, cuts: [], parts: [], exported: null, job: null, url: '', settings: '', reading: false, watch: 0, raf: 0 };

function openReview(take, file) {
  const { mimeType, width, height, seconds, voice } = take;
  const original = { file, mimeType, width, height, duration: seconds };
  Object.assign(review, { take, original });
  note('Review', `${file.name}, ${file.type}, ${file.size} bytes, ${seconds.toFixed(1)} s`);
  restGear();
  hidePanel();
  showPreview(file);
  savedEl.hidden = false;
  savedEl.scrollTop = 0;
  syncReview();

  if (!voice || !canTrim()) return;
  review.reading = true;
  readSound(take, file).then((sound) => {
    if (review.original !== original) return;
    if (sound) review.sound = sound;
    else note('No sound in the recording');
    syncReview();
  }).catch((err) => {
    note('Reading the sound failed', err);
    if (review.original === original) showTrouble("Couldn't look for pauses in this recording. You can still save it as it is.");
  }).finally(() => {
    if (review.original === original) review.reading = false;
  });
}

// From memory first; if that fails, from the copy on disk.
async function readSound(take, file) {
  try {
    return await readLevels(file);
  } catch (err) {
    if (!take.stored) throw err;
    note('Trying the copy on disk', err);
    return readLevels(await takes.file(take));
  }
}

function showPreview(file) {
  if (review.url) URL.revokeObjectURL(review.url);
  review.url = URL.createObjectURL(file);
  // iPhones show nothing until a video is moved off its first instant.
  previewVideo.src = `${review.url}#t=0.001`;
  clearTimeout(review.watch);
  review.watch = setTimeout(() => {
    if (previewVideo.readyState < 2) previewFailed(new Error('The player never got a picture'));
  }, 8000);
}

// The player gave up on the file. Its picture and sound are often fine and only the
// packaging isn't, so build a new file around them once.
async function previewFailed(err) {
  const { original } = review;
  if (!original) return;
  clearTimeout(review.watch);
  note('The preview failed', err);
  try {
    if (original.rebuilt) throw err;
    original.rebuilt = true;
    const file = await watched(30_000, () => rebuild(original.file));
    if (review.original !== original) return;
    note('Rebuilt the file', `${file.size} bytes`);
    original.file = file;
    showPreview(file);
    syncReview();
  } catch (again) {
    note('Rebuilding failed', again);
    if (review.original === original) showTrouble("This recording doesn't play here. Don't delete it: save the original and copy the details.");
  }
}

previewVideo.addEventListener('error', () => {
  const { error } = previewVideo;
  if (review.original && error) previewFailed(new Error(`code ${error.code} ${error.message}`));
});
previewVideo.addEventListener('loadeddata', () => {
  clearTimeout(review.watch);
  if (review.original) note('The preview shows', `${previewVideo.videoWidth} × ${previewVideo.videoHeight}, ${previewVideo.duration} s`);
});

function showTrouble(text) {
  troubleText.textContent = text;
  troubleEl.hidden = false;
}

async function copyReport() {
  const report = makeReport();
  try {
    // Safari wants the write to start with the tap, so it gets a promise of the text.
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': report.then((text) => new Blob([text], { type: 'text/plain' })) })]);
    hud('Copied. Paste it where you report the problem.', 3000);
  } catch {
    await navigator.share?.({ text: await report }).catch(() => {});
  }
}

async function makeReport() {
  const { take, original } = review;
  const lines = [navigator.userAgent, `standalone: ${standalone}, screen: ${innerWidth} × ${innerHeight} @${devicePixelRatio}`];
  if (original) {
    lines.push(JSON.stringify({ ...take, name: undefined }));
    lines.push(await watched(5000, () => inspect(original.file)).catch((err) => `inspect: ${err.message}`));
  }
  return [...lines, ...journal].join('\n');
}

const partsDuration = (parts) => parts.reduce((sum, { start, end }) => sum + end - start, 0);

function syncReview() {
  const { original, sound } = review;
  if (!original) return;

  const settings = `${state.trimOn} ${state.trimCut} ${state.trimRoom}`;
  if (sound && settings !== review.settings) {
    review.settings = settings;
    review.job?.abort();
    review.job = null;
    const found = findCuts(sound, { cut: state.trimCut, room: state.trimRoom / 1000 });
    review.cuts = state.trimOn ? found : [];
    review.parts = keptParts(review.cuts, sound.duration);
    trimCount.textContent = !found.length ? 'None found' : `${found.length} found`;
  }

  const cutting = review.cuts.length > 0;
  // Going back to settings that were just exported doesn't need a new export.
  review.ready = !cutting ? original : review.exported?.settings === settings ? review.exported : null;

  trimEl.hidden = !sound;
  trimSliders.hidden = !state.trimOn;
  const { ready, job } = review;
  saveBtn.disabled = !!job;
  if (!job) saveBtn.textContent = ready ? 'Save video' : 'Export';
  shareBtn.hidden = !ready || !navigator.canShare?.({ files: [ready.file] });
  originalBtn.hidden = !cutting;
  savedTitle.textContent = review.take.recovered && (!ready || ready === original) ? 'Recovered' : ready ? 'Video ready' : 'Preview';
  closeBtn.hidden = !review.take.stored; // Closing would lose it.
  const before = cutting ? `, was ${formatTime(sound.duration)}` : '';
  savedInfo.textContent = ready
    ? `${formatTime(ready.duration)}${before}, ${ready.width} × ${ready.height}, ${formatSize(ready.file.size)}, ${describeFormat(ready.mimeType)}`
    : `${formatTime(partsDuration(review.parts))}${before}`;
  drawWave();
}

function formatSize(bytes) {
  const megabytes = bytes / 1e6;
  return `${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}

// The sound as bars, with what gets cut faded out, and a line where the preview is.
function drawWave() {
  if (!review.sound || savedEl.hidden) return;
  const { levels, duration, noise, voice } = review.sound;
  const ratio = devicePixelRatio || 1;
  const width = trimWave.clientWidth;
  const height = trimWave.clientHeight;
  if (trimWave.width !== Math.round(width * ratio)) {
    trimWave.width = Math.round(width * ratio);
    trimWave.height = Math.round(height * ratio);
  }
  const ctx = trimWave.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const bars = Math.floor(width / 3);
  let cut = 0;
  for (let i = 0; i < bars; i++) {
    const from = Math.floor((i / bars) * levels.length);
    const to = Math.max(from + 1, Math.floor(((i + 1) / bars) * levels.length));
    let peak = -Infinity;
    for (let j = from; j < to; j++) peak = Math.max(peak, levels[j]);
    const size = clamp((peak - noise) / Math.max(10, voice - noise), 0, 1) * (height - 6) + 2;
    const time = ((i + 0.5) / bars) * duration;
    while (review.cuts[cut]?.[1] < time) cut++;
    const gone = review.cuts[cut]?.[0] <= time;
    ctx.fillStyle = gone ? 'rgb(244 240 232 / 0.2)' : '#f4f0e8';
    ctx.fillRect(i * 3, (height - size) / 2, 2, size);
  }
  ctx.fillStyle = '#ff5a4d';
  ctx.fillRect(clamp((previewVideo.currentTime / duration) * width - 1, 0, width - 2), 0, 2, height);
}

// The preview plays the recording itself and jumps over the cuts, so a slider shows its
// effect at once. The exported file has no jumps: its parts are joined.
function followPreview() {
  review.raf = requestAnimationFrame(followPreview);
  if (!previewVideo.seeking) {
    const now = previewVideo.currentTime;
    const cut = review.cuts.find(([start, end]) => now >= start - 0.01 && now < end - 0.03);
    if (cut && cut[1] >= review.sound.duration) endPreview();
    else if (cut) previewVideo.currentTime = cut[1];
  }
  drawWave();
}

function endPreview() {
  previewVideo.pause();
  previewVideo.currentTime = review.parts[0]?.start || 0;
}

function togglePreview() {
  if (previewVideo.paused) previewVideo.play().catch(() => hud("This browser can't play the preview.", 3000));
  else previewVideo.pause();
}

previewVideo.addEventListener('play', () => {
  previewPlay.classList.add('playing');
  previewPlay.setAttribute('aria-label', 'Pause');
  cancelAnimationFrame(review.raf);
  followPreview();
});
previewVideo.addEventListener('pause', () => {
  previewPlay.classList.remove('playing');
  previewPlay.setAttribute('aria-label', 'Play');
  cancelAnimationFrame(review.raf);
  drawWave();
});
previewVideo.addEventListener('ended', endPreview);
previewVideo.addEventListener('seeked', drawWave);

function scrubPreview(e) {
  if (e.type === 'pointermove' && !trimWave.hasPointerCapture(e.pointerId)) return;
  if (e.type === 'pointerdown') trimWave.setPointerCapture(e.pointerId);
  const box = trimWave.getBoundingClientRect();
  previewVideo.currentTime = clamp((e.clientX - box.left) / box.width, 0, 1) * review.sound.duration;
}
trimWave.addEventListener('pointerdown', scrubPreview);
trimWave.addEventListener('pointermove', scrubPreview);
addEventListener('resize', drawWave);

let cameraPaused = false; // Until the review closes.

// Each try asks less of the device than the one before.
const EXPORT_TRIES = [
  { name: 'as usual' },
  { name: 'with the camera off', cameraOff: true },
  { name: 'without video hardware', cameraOff: true, hardwareAcceleration: 'prefer-software' },
];

async function exportCut() {
  const { original, parts, settings } = review;
  const job = new AbortController();
  review.job = job;
  previewVideo.pause();
  troubleEl.hidden = true;
  saveBtn.textContent = 'Exporting 0%';
  syncReview();
  const current = () => review.job === job;
  let cut = null;
  for (const { name, cameraOff, hardwareAcceleration } of EXPORT_TRIES) {
    try {
      if (cameraOff && stream) {
        cameraPaused = true;
        await setMirror(false);
      }
      note('Exporting', name);
      cut = await watched(12_000, ({ alive, signal }) => writeCut(original.file, parts, {
        signal, hardwareAcceleration,
        onStep: alive,
        onProgress: (done) => {
          if (current()) saveBtn.textContent = `Exporting ${Math.floor(done * 100)}%`;
        },
      }), job.signal);
      if (cut && !cut.blob.size) throw new Error('The exported file is empty');
      break;
    } catch (err) {
      note('The export failed', err);
      if (!current()) return;
    }
  }
  if (!current()) return;
  review.job = null;
  if (cut) {
    note('Exported', `${cut.blob.size} bytes, ${cut.mimeType}`);
    const name = original.file.name.replace(/(\.\w+)$/, '-cut$1');
    review.exported = {
      ...original, settings, mimeType: cut.mimeType, duration: partsDuration(parts),
      file: new File([cut.blob], name, { type: original.file.type }),
    };
  } else {
    showTrouble("Couldn't cut the pauses. The original is safe: save it, and copy the details to report this.");
  }
  syncReview();
}

function saveVideo(file) {
  const url = URL.createObjectURL(file);
  const link = Object.assign(document.createElement('a'), { href: url, download: file.name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function shareVideo() {
  try {
    await navigator.share({ files: [review.ready.file] });
  } catch {
    // Share sheet dismissed.
  }
}

function closeReview() {
  const open = !!review.original;
  clearTimeout(review.watch);
  review.job?.abort();
  previewVideo.pause();
  previewVideo.removeAttribute('src');
  previewVideo.load();
  if (review.url) URL.revokeObjectURL(review.url);
  Object.assign(review, {
    take: null, original: null, ready: null, sound: null, cuts: [], parts: [], exported: null, job: null, url: '', settings: '', reading: false,
  });
  savedEl.hidden = true;
  trimEl.hidden = true;
  troubleEl.hidden = true;
  disarmDelete();
  if (cameraPaused) {
    cameraPaused = false;
    return setMirror(true); // Which gets what's worn ready, too.
  }
  if (open && stream && state.wear.length && !rec.pending) readyGear();
  return null;
}

// Deleting is for good, so it takes a second tap.
let deleteTimer = 0;
function disarmDelete() {
  clearTimeout(deleteTimer);
  deleteBtn.classList.remove('armed');
  deleteBtn.textContent = 'Delete';
}

async function deleteReviewed() {
  if (!deleteBtn.classList.contains('armed')) {
    deleteBtn.classList.add('armed');
    deleteBtn.textContent = 'Delete for good?';
    deleteTimer = setTimeout(disarmDelete, 4000);
    return;
  }
  const { id } = review.take;
  closeReview();
  await takes.remove(id).catch((err) => console.error(err));
  listTakes();
}

/* ---------- Sharing ---------- */

async function shareLink() {
  flush();
  const url = location.href;
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try {
      await navigator.share({ title: document.title, url });
    } catch {
      // Share sheet dismissed.
    }
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    hud('Link copied');
  } catch {
    hud('Copy the link from the address bar.', 3000);
  }
}

addEventListener('hashchange', () => setState(readHash(), true));

/* ---------- Keyboard ---------- */

addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || installSheet.open) return;
  const steps = e.shiftKey ? 1 : 5;
  const arrow = { ArrowUp: ['y', 1], ArrowDown: ['y', -1], ArrowRight: ['x', 1], ArrowLeft: ['x', -1] }[e.key];

  if (arrow) {
    if (e.target instanceof HTMLInputElement) return; // A focused slider handles its own arrows.
    nudge(arrow[0], arrow[1] * steps);
  } else if (e.key === 'Escape') {
    hidePanel(); // Leave the default alone so Escape still exits fullscreen.
    return;
  } else if (e.key === 'Tab') {
    showPanel();
    return;
  } else if (/^Digit[1-6]$/.test(e.code)) {
    const n = Number(e.code.slice(5)) - 1;
    if (n < 3) presetButtons[n].click();
    else if (e.shiftKey) saveSlot(n - 3);
    else slotButtons[n - 3].click();
  } else {
    const action = {
      f: toggleFullscreen,
      l: () => setMode('light'),
      // M opens Studio, and once there switches the camera. D switches DJ sync,
      // opening Studio first if need be.
      m: () => (state.mode === 'studio' ? setMirror(!stream) : setMode('studio')),
      d: () => {
        if (state.mode !== 'studio') setMode('studio');
        setDj(!dj.on);
      },
      c: () => setState({ light: state.light === 'white' ? 'color' : 'white' }, true),
      s: () => setState({ softbox: !state.softbox }),
      v: switchCamera,
      p: nextPattern,
      e: nextEffect,
      g: () => wearKey('glasses'),
      h: () => wearKey('round'),
      t: () => wearKey('mustache'),
      y: () => wearKey('waxed'),
      r: () => {
        if (state.mode !== 'studio') hud('Recording is in Studio: press M.', 2500);
        else if (rec.recorder) stopRecording();
        else startRecording();
      },
    }[e.key.toLowerCase()];
    if (!action) return;
    action();
  }
  e.preventDefault();
});

/* ---------- Start ---------- */

const kelvinStops = [];
for (let k = K_MIN; k <= K_MAX; k += 500) {
  kelvinStops.push(`${rgbCss(kelvinToRgb(k))} ${(((k - K_MIN) / (K_MAX - K_MIN)) * 100).toFixed(1)}%`);
}
sliders.kelvin.style.setProperty('--track', `linear-gradient(to right, ${kelvinStops.join(', ')})`);
sliders.hue.style.setProperty('--track',
  `linear-gradient(to right, ${[0, 60, 120, 180, 240, 300, 360].map((h) => rgbCss(hsvToRgb(h, 1))).join(', ')})`);
for (const btn of presetButtons) {
  btn.querySelector('.swatch').style.setProperty('--swatch', rgbCss(kelvinToRgb(+btn.dataset.kelvin)));
}

renderSlots();
render();
syncFullscreen();
fitPanel();
showPanel(5000);
keepAwake();
recoverTakes();

if ('serviceWorker' in navigator && isSecureContext) {
  addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
