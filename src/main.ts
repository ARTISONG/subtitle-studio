import './style.css';
import { initTooltips } from './tooltip';
import { store, W, H, Cue, makeCue, newId, CUE_GAP, getPath, setPath, fmtTime, parseTime, clamp, Style, normalizeProject } from './state';
import { renderFrame, bumpFontEpoch, cueBox, cueFx } from './render';
import { EFFECTS } from './effects';
import { loadCatalogue, ensureFont, getFontInfo, nearestWeight, FEATURED, SUBSET_LABELS, CATEGORY_LABELS, previewCss, FontInfo } from './fonts';
import { parseSubtitles, toSrt } from './srt';
import { decodeAudio, computePeaks, vocalEnvelope, detectSegments, alignLines } from './audio';
import { Timeline } from './timeline';
import { exportWebM, checkSupport, burnIn } from './export';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
const overlay = $<HTMLCanvasElement>('overlay');
const octx = overlay.getContext('2d')!;
const stage = $('stage');
const selBox = $('selBox');
const ZMIN = Math.log(1),
  ZMAX = Math.log(1200);
const zoomSlider = $<HTMLInputElement>('zoomSlider');

// ---------------- media & clock ----------------
let hasMedia = false;
let mediaFile: File | null = null;
let audioBuf: AudioBuffer | null = null;
let vocalEnv: Float32Array | null = null;
let clockTime = 0;
let clockPlaying = false;
let lastTick = performance.now();
let dirty = true;

const duration = () => (hasMedia && isFinite(video.duration) && video.duration > 0 ? video.duration : store.project.manualDuration);
const now = () => (hasMedia ? video.currentTime : clockTime);
const playing = () => (hasMedia ? !video.paused : clockPlaying);
function seek(t: number) {
  t = clamp(t, 0, duration());
  if (hasMedia) video.currentTime = t;
  else clockTime = t;
  dirty = true;
}
function togglePlay() {
  if (hasMedia) {
    if (video.paused) video.play();
    else video.pause();
  } else {
    clockPlaying = !clockPlaying;
    if (clockTime >= duration()) clockTime = 0;
    lastTick = performance.now();
  }
  updatePlayBtn();
}
function updatePlayBtn() {
  $('btnPlay').innerHTML = `<span class="ms">${playing() ? 'pause' : 'play_arrow'}</span>`;
}
video.addEventListener('play', updatePlayBtn);
video.addEventListener('pause', updatePlayBtn);
video.addEventListener('seeked', () => (dirty = true));

function toast(msg: string, ms = 3200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout((toast as any).tm);
  (toast as any).tm = setTimeout(() => t.classList.add('hidden'), ms);
}

async function openMedia(file: File) {
  mediaFile = file;
  audioBuf = null;
  vocalEnv = null;
  timeline.peaks = null;
  $('mediaName').textContent = file.name;
  $('dropHint').classList.add('hidden');
  if (video.src) URL.revokeObjectURL(video.src);
  video.src = URL.createObjectURL(file);
  hasMedia = true;
  $('manualDurWrap').classList.add('hidden');
  video.onloadedmetadata = () => {
    $('tDur').textContent = fmtTime(duration());
    timeline.fitAll();
    dirty = true;
  };
  video.onerror = () => {
    hasMedia = false;
    $('manualDurWrap').classList.remove('hidden');
    toast('เบราว์เซอร์เล่นไฟล์นี้ไม่ได้ (codec ไม่รองรับ) ลองแปลงเป็น MP4 (H.264) หรือ WebM ก่อน ระบบจะลองอ่านเฉพาะเสียงให้', 7000);
  };
  // decode audio for waveform + analysis (in background)
  $('anStatus').textContent = 'กำลังอ่านคลื่นเสียง…';
  try {
    if (file.size > 2.5e9) throw new Error('ไฟล์ใหญ่เกินกว่าจะอ่านเสียงในเบราว์เซอร์');
    audioBuf = await decodeAudio(file);
    timeline.peaks = computePeaks(audioBuf);
    if (!hasMedia) {
      store.project.manualDuration = Math.ceil(audioBuf.duration);
      ($('manualDur') as HTMLInputElement).value = String(store.project.manualDuration);
    }
    $('anStatus').textContent = `อ่านเสียงแล้ว (${fmtTime(audioBuf.duration, false)})`;
    timeline.draw();
  } catch (e: any) {
    $('anStatus').textContent = 'อ่านเสียงจากไฟล์นี้ไม่ได้: ' + (e?.message ?? e);
  }
}

// ---------------- timeline ----------------
const timeline = new Timeline($<HTMLCanvasElement>('timeline'), {
  duration,
  time: now,
  seek,
  playing,
  addCueAt: (t, side) => addCue(t, side),
  onZoom: (pps) => {
    zoomSlider.value = String(Math.round(((Math.log(pps) - ZMIN) / (ZMAX - ZMIN)) * 1000));
  },
  context: (cue, t, x, y) => openCueMenu(cue, t, x, y),
});

// ---------------- right-click menu for subtitle blocks ----------------
const ctxMenu = $('ctxMenu');
function closeCueMenu() {
  ctxMenu.classList.add('hidden');
}
function openCueMenu(cue: Cue | null, t: number, x: number, y: number) {
  ctxMenu.innerHTML = '';
  const item = (icon: string, tip: string, fn: () => void, danger = false) => {
    const b = document.createElement('button');
    b.className = 'fab' + (danger ? ' danger' : '');
    b.dataset.tip = tip;
    b.innerHTML = `<span class="ms">${icon}</span>`;
    b.onclick = () => {
      closeCueMenu();
      fn();
    };
    ctxMenu.appendChild(b);
  };
  if (cue) {
    const n = store.project.cues.indexOf(cue) + 1;
    item('add_row_above', `แทรกก่อน (เป็นบรรทัดที่ ${n})`, () => addCue(cue.start, 'before', undefined, undefined, cue));
    item('add_row_below', `แทรกหลัง (เป็นบรรทัดที่ ${n + 1})`, () => addCue(cue.start, 'after', undefined, undefined, cue));
    item('content_copy', 'คัดลอก ทำสำเนาต่อท้าย (Ctrl+D)', () => {
      store.select(cue.id);
      duplicateSelected();
    });
    item('delete', 'ลบ (Delete)', () => {
      store.select(cue.id);
      deleteSelected();
    }, true);
  } else {
    item('add', 'เพิ่มบรรทัดที่ตำแหน่งนี้', () => addCue(t, 'after'));
  }
  ctxMenu.classList.remove('hidden');
  const r = ctxMenu.getBoundingClientRect();
  // float the icons just above the pointer, centred on it
  ctxMenu.style.left = `${Math.max(6, Math.min(x - r.width / 2, window.innerWidth - r.width - 6))}px`;
  ctxMenu.style.top = `${y - r.height - 12 < 6 ? y + 14 : y - r.height - 12}px`;
}
document.addEventListener('pointerdown', (e) => {
  if (!ctxMenu.contains(e.target as Node)) closeCueMenu();
});
window.addEventListener('blur', closeCueMenu);
window.addEventListener('keydown', (e) => e.key === 'Escape' && closeCueMenu());

// ---------------- keep the stage exactly 16:9 inside its area ----------------
function fitStage() {
  const w = $('stageWrap');
  const cs = getComputedStyle(w);
  const aw = w.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const ah = w.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  let sw = aw;
  let sh = (aw * H) / W;
  if (sh > ah) {
    sh = ah;
    sw = (ah * W) / H;
  }
  stage.style.width = `${Math.floor(sw)}px`;
  stage.style.height = `${Math.floor((Math.floor(sw) * H) / W)}px`;
}
new ResizeObserver(fitStage).observe($('stageWrap'));

// ---------------- cues ----------------
type Side = 'before' | 'after';
/**
 * Insert a new block at time t without overlapping anything.
 * 'after': the new block starts at t (or right after the block under t) and shoves the following blocks later.
 * 'before': the new block ends at t (or right before the block under t) and shoves the earlier blocks back.
 */
function addCue(t = now(), side: Side = 'after', text = 'พิมพ์ซับไตเติลที่นี่', template?: Cue, ref?: Cue | null) {
  const p = store.project;
  const len = template ? template.end - template.start : 3;
  const inside = ref ?? p.cues.find((c) => t >= c.start && t < c.end);
  let start: number;
  if (side === 'after') start = inside ? inside.end + CUE_GAP : t;
  else start = (inside ? inside.start - CUE_GAP : t) - len;
  const c = template ? { ...structuredClone(template), id: newId() } : makeCue(p, 0, 0, text);
  c.start = start;
  c.end = start + len;
  if (c.start < 0) {
    c.end -= c.start;
    c.start = 0;
  }
  // place it in the list right before/after the reference line so the push goes to the right neighbours
  const ri = inside ? p.cues.indexOf(inside) : -1;
  if (ri >= 0) p.cues.splice(side === 'after' ? ri + 1 : ri, 0, c);
  else {
    p.cues.push(c);
    p.cues.sort((a, b) => a.start - b.start);
  }
  timeline.insertPush(c, side);
  store.selectedId = c.id;
  store.commit('add', true);
  setTimeout(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('#props textarea[data-k="text"]');
    ta?.focus();
    ta?.select();
  }, 30);
}
function deleteSelected() {
  const p = store.project;
  const i = p.cues.findIndex((c) => c.id === store.selectedId);
  if (i < 0) return;
  p.cues.splice(i, 1);
  store.selectedId = p.cues[Math.min(i, p.cues.length - 1)]?.id ?? null;
  store.commit('delete', true);
}
function duplicateSelected() {
  const c = store.selected;
  if (!c) return;
  addCue(c.start, 'after', c.text, c, c);
}

const cueList = $('cueList');
function renderCueList() {
  const t = now();
  cueList.innerHTML = '';
  store.project.cues.forEach((c, i) => {
    const el = document.createElement('div');
    el.className = 'cue-item' + (c.id === store.selectedId ? ' sel' : '') + (t >= c.start && t <= c.end ? ' live' : '');
    el.dataset.id = c.id;
    const ct = document.createElement('div');
    ct.className = 'ct';
    ct.textContent = `${i + 1}  ·  ${fmtTime(c.start)} → ${fmtTime(c.end)}`;
    const tx = document.createElement('div');
    tx.className = 'tx';
    tx.textContent = c.text.replace(/\n/g, ' / ') || '—';
    const ins = document.createElement('div');
    ins.className = 'ins';
    const bB = document.createElement('button');
    bB.innerHTML = '<span class="ms">add_row_above</span>';
    bB.dataset.tip = `แทรกก่อนบรรทัดที่ ${i + 1}`;
    bB.onclick = (ev) => {
      ev.stopPropagation();
      addCue(c.start, 'before', undefined, undefined, c);
    };
    const bA = document.createElement('button');
    bA.innerHTML = '<span class="ms">add_row_below</span>';
    bA.dataset.tip = `แทรกหลังบรรทัดที่ ${i + 1}`;
    bA.onclick = (ev) => {
      ev.stopPropagation();
      addCue(c.start, 'after', undefined, undefined, c);
    };
    const bD = document.createElement('button');
    bD.className = 'del';
    bD.innerHTML = '<span class="ms">delete</span>';
    bD.dataset.tip = `ลบบรรทัดที่ ${i + 1}`;
    bD.onclick = (ev) => {
      ev.stopPropagation();
      store.select(c.id);
      deleteSelected();
    };
    ins.append(bB, bA, bD);
    el.append(ct, tx, ins);
    el.oncontextmenu = (ev) => {
      ev.preventDefault();
      store.select(c.id);
      openCueMenu(c, c.start, ev.clientX, ev.clientY);
    };
    el.onclick = () => {
      store.select(c.id);
      seek(c.start + Math.min(0.9, (c.end - c.start) / 2));
    };
    cueList.appendChild(el);
  });
}
let lastLiveKey = '';
function updateLiveCue() {
  const t = now();
  const key = store.project.cues.filter((c) => t >= c.start && t <= c.end).map((c) => c.id).join();
  if (key === lastLiveKey) return;
  lastLiveKey = key;
  cueList.querySelectorAll<HTMLElement>('.cue-item').forEach((el) => {
    const c = store.project.cues.find((x) => x.id === el.dataset.id);
    el.classList.toggle('live', !!c && t >= c.start && t <= c.end);
  });
}

// ---------------- properties panel ----------------
type FieldDef =
  | { k: string; t: 'range'; label: string; min: number; max: number; step: number }
  | { k: string; t: 'color'; label: string }
  | { k: string; t: 'select'; label: string; opts: [string, string][] }
  | { k: string; t: 'check'; label: string };

const PRESETS: { name: string; style: Partial<Style>; fxIn: string; fxOut: string; dustIn?: boolean; dustOut?: boolean; dustColor?: string }[] = [
  { name: 'ทองหรูหรา', style: { font: 'Trirong', weight: 500, fillType: 'gradient', color: '#fff4d6', color2: '#c39a48', strokeWidth: 0, shadowOpacity: 0.6, shadowBlur: 30, shadowY: 8, glow: 18, glowColor: '#ffd98a', letterSpacing: 6 }, fxIn: 'lightSweep', fxOut: 'dust', dustColor: '#ffe6a8' },
  { name: 'มินิมอลขาว', style: { font: 'Prompt', weight: 300, fillType: 'solid', color: '#ffffff', strokeWidth: 0, shadowOpacity: 0.45, shadowBlur: 20, shadowY: 4, glow: 0, letterSpacing: 14 }, fxIn: 'trackingIn', fxOut: 'trackingIn' },
  { name: 'ภาพยนตร์', style: { font: 'Taviraj', weight: 400, fillType: 'solid', color: '#f6f1e7', strokeWidth: 0, shadowOpacity: 0.8, shadowBlur: 36, shadowY: 6, glow: 0, letterSpacing: 4 }, fxIn: 'blurReveal', fxOut: 'blurReveal' },
  { name: 'เรืองแสงนุ่ม', style: { font: 'Kanit', weight: 300, fillType: 'solid', color: '#fffaf0', strokeWidth: 0, shadowOpacity: 0, glow: 46, glowColor: '#ffcf7a', letterSpacing: 4 }, fxIn: 'glowBloom', fxOut: 'dust', dustColor: '#ffe2a0' },
  { name: 'ลายมือหวาน', style: { font: 'Charm', weight: 700, fillType: 'gradient', color: '#fff0f4', color2: '#f2a9bf', strokeWidth: 0, shadowOpacity: 0.5, shadowBlur: 24, shadowY: 5, glow: 10, glowColor: '#ffc4d6', letterSpacing: 2 }, fxIn: 'softLetters', fxOut: 'floatLetters', dustColor: '#ffd6e2' },
  { name: 'ขอบคม คาราโอเกะ', style: { font: 'Mitr', weight: 500, fillType: 'solid', color: '#ffffff', strokeWidth: 8, strokeColor: '#101010', shadowOpacity: 0.5, shadowBlur: 14, shadowY: 6, glow: 0, letterSpacing: 2 }, fxIn: 'floatLetters', fxOut: 'fade' },
];

interface Palette {
  name: string;
  tone: 'light' | 'dark';
  color: string;
  color2: string;
  fill: 'solid' | 'gradient';
  stroke: string;
  shadow: string;
  shadowOpacity: number;
  glow: string;
  dust: string;
}
// light = bright text for dark footage, dark = deep-coloured text for bright footage
const PALETTES: Palette[] = [
  { name: 'ขาวงาช้าง', tone: 'light', color: '#fffaf0', color2: '#efe4cf', fill: 'solid', stroke: '#1a1712', shadow: '#000000', shadowOpacity: 0.55, glow: '#fff3d6', dust: '#fff6e2' },
  { name: 'ทองแชมเปญ', tone: 'light', color: '#fff3d1', color2: '#c9a14f', fill: 'gradient', stroke: '#2b2010', shadow: '#000000', shadowOpacity: 0.6, glow: '#ffd98a', dust: '#ffe6a8' },
  { name: 'โรสโกลด์', tone: 'light', color: '#fde7df', color2: '#c98a78', fill: 'gradient', stroke: '#2e1a16', shadow: '#1a0d0a', shadowOpacity: 0.55, glow: '#ffc9b8', dust: '#ffd9cc' },
  { name: 'เงินมุก', tone: 'light', color: '#ffffff', color2: '#aab3bf', fill: 'gradient', stroke: '#14171c', shadow: '#05070a', shadowOpacity: 0.6, glow: '#dfe9ff', dust: '#eef3ff' },
  { name: 'ฟ้าน้ำแข็ง', tone: 'light', color: '#f2fbff', color2: '#8ccbe8', fill: 'gradient', stroke: '#0c1c26', shadow: '#03121b', shadowOpacity: 0.55, glow: '#9fe0ff', dust: '#d4f3ff' },
  { name: 'ลาเวนเดอร์', tone: 'light', color: '#f8f1ff', color2: '#b59ad8', fill: 'gradient', stroke: '#1d1428', shadow: '#0e0816', shadowOpacity: 0.55, glow: '#d9c2ff', dust: '#eadcff' },
  { name: 'มรกตอ่อน', tone: 'light', color: '#effff6', color2: '#7fc8a2', fill: 'gradient', stroke: '#0d2117', shadow: '#03140b', shadowOpacity: 0.55, glow: '#a8f0cb', dust: '#d6fbe7' },
  { name: 'ชมพูซากุระ', tone: 'light', color: '#fff2f6', color2: '#f0a3bd', fill: 'gradient', stroke: '#2a1219', shadow: '#16070c', shadowOpacity: 0.5, glow: '#ffc4d6', dust: '#ffd6e2' },
  { name: 'ดำถ่าน', tone: 'dark', color: '#16161a', color2: '#3a3a42', fill: 'solid', stroke: '#ffffff', shadow: '#ffffff', shadowOpacity: 0.55, glow: '#ffffff', dust: '#6b6b75' },
  { name: 'น้ำตาลกาแฟ', tone: 'dark', color: '#3b2a1e', color2: '#7a5a3c', fill: 'gradient', stroke: '#fff6ea', shadow: '#fff8ef', shadowOpacity: 0.5, glow: '#fff1dc', dust: '#a07a55' },
  { name: 'กรมท่า', tone: 'dark', color: '#14223d', color2: '#2f4a78', fill: 'gradient', stroke: '#f2f6ff', shadow: '#ffffff', shadowOpacity: 0.5, glow: '#e8f0ff', dust: '#5f7bb0' },
  { name: 'ไวน์แดง', tone: 'dark', color: '#4a0f1e', color2: '#8c2a3e', fill: 'gradient', stroke: '#fff0f3', shadow: '#fff5f7', shadowOpacity: 0.5, glow: '#ffe3ea', dust: '#b45a6c' },
  { name: 'เขียวป่า', tone: 'dark', color: '#123024', color2: '#2f6149', fill: 'gradient', stroke: '#f1fff7', shadow: '#ffffff', shadowOpacity: 0.5, glow: '#e6fff1', dust: '#5c9a7c' },
  { name: 'ม่วงพลัม', tone: 'dark', color: '#2c1338', color2: '#5e3474', fill: 'gradient', stroke: '#fbf2ff', shadow: '#ffffff', shadowOpacity: 0.5, glow: '#f3e6ff', dust: '#8d64a6' },
  { name: 'ทองแดงเข้ม', tone: 'dark', color: '#4b2410', color2: '#9a5a2c', fill: 'gradient', stroke: '#fff4ea', shadow: '#fff7ef', shadowOpacity: 0.5, glow: '#ffe8d2', dust: '#c0844f' },
  { name: 'เทาสเลต', tone: 'dark', color: '#2a3038', color2: '#56606d', fill: 'gradient', stroke: '#f5f7fa', shadow: '#ffffff', shadowOpacity: 0.5, glow: '#f0f4f8', dust: '#7d8896' },
];

function applyPalette(pl: Palette, all: boolean) {
  const targets: any[] = all ? [...store.project.cues, store.project.defaults] : [target()];
  if (store.selected && !all) targets.push(store.project.defaults);
  for (const tg of targets) {
    const st = tg.style as Style;
    st.color = pl.color;
    st.color2 = pl.color2;
    st.fillType = pl.fill;
    st.strokeColor = pl.stroke;
    st.shadowColor = pl.shadow;
    st.shadowOpacity = pl.shadowOpacity;
    st.glowColor = pl.glow;
    tg.dustColor = pl.dust;
  }
  store.commit('preset', true);
  buildProps();
}

const effectOpts: [string, string][] = EFFECTS.map((e) => [e.id, e.name]);

const SECTIONS: { title: string; apply?: 'style' | 'tf' | 'fx'; fields: FieldDef[] }[] = [
  {
    title: 'สีและการเติม',
    apply: 'style',
    fields: [
      { k: 'style.fillType', t: 'select', label: 'การเติมสี', opts: [['solid', 'สีเดียว'], ['gradient', 'ไล่สี (บน → ล่าง)']] },
      { k: 'style.color', t: 'color', label: 'สีหลัก' },
      { k: 'style.color2', t: 'color', label: 'สีที่สอง (ไล่สี)' },
      { k: 'style.opacity', t: 'range', label: 'ความทึบ', min: 0, max: 1, step: 0.01 },
      { k: 'style.strokeWidth', t: 'range', label: 'ความหนาขอบ', min: 0, max: 40, step: 0.5 },
      { k: 'style.strokeColor', t: 'color', label: 'สีขอบ' },
    ],
  },
  {
    title: 'เงาและแสงเรือง',
    apply: 'style',
    fields: [
      { k: 'style.shadowColor', t: 'color', label: 'สีเงา' },
      { k: 'style.shadowOpacity', t: 'range', label: 'ความเข้มเงา', min: 0, max: 1, step: 0.01 },
      { k: 'style.shadowBlur', t: 'range', label: 'ความฟุ้งเงา', min: 0, max: 150, step: 1 },
      { k: 'style.shadowX', t: 'range', label: 'เงาแนวนอน', min: -80, max: 80, step: 1 },
      { k: 'style.shadowY', t: 'range', label: 'เงาแนวตั้ง', min: -80, max: 80, step: 1 },
      { k: 'style.glow', t: 'range', label: 'แสงเรือง', min: 0, max: 120, step: 1 },
      { k: 'style.glowColor', t: 'color', label: 'สีแสงเรือง' },
    ],
  },
  {
    title: 'ระยะและการจัดวาง',
    apply: 'style',
    fields: [
      { k: 'style.letterSpacing', t: 'range', label: 'ระยะห่างตัวอักษร', min: -20, max: 120, step: 1 },
      { k: 'style.lineHeight', t: 'range', label: 'ระยะบรรทัด', min: 0.7, max: 2.5, step: 0.05 },
      { k: 'style.align', t: 'select', label: 'จัดแนว', opts: [['center', 'กึ่งกลาง'], ['left', 'ชิดซ้าย'], ['right', 'ชิดขวา']] },
    ],
  },
  {
    title: 'ตำแหน่ง (ลากบนภาพได้)',
    apply: 'tf',
    fields: [
      { k: 'tf.x', t: 'range', label: 'X', min: 0, max: W, step: 1 },
      { k: 'tf.y', t: 'range', label: 'Y', min: 0, max: H, step: 1 },
      { k: 'tf.rotation', t: 'range', label: 'หมุน (องศา)', min: -180, max: 180, step: 0.5 },
      { k: 'tf.scale', t: 'range', label: 'ย่อ/ขยาย', min: 0.1, max: 5, step: 0.01 },
    ],
  },
  {
    title: 'เอฟเฟกต์เข้า',
    apply: 'fx',
    fields: [
      { k: 'fxIn.type', t: 'select', label: 'แบบ', opts: effectOpts },
      { k: 'fxIn.duration', t: 'range', label: 'ระยะเวลา (วินาที)', min: 0.1, max: 5, step: 0.05 },
      { k: 'fxIn.dust', t: 'check', label: 'เพิ่มละอองบางเบา' },
      { k: 'fxIn.dustDir', t: 'select', label: 'ทิศทางการฟุ้งของละออง', opts: [['up', 'ขึ้นบน'], ['down', 'ลงล่าง'], ['left', 'ไปทางซ้าย'], ['right', 'ไปทางขวา'], ['forward', 'พุ่งเข้าหาผู้ชม'], ['backward', 'พุ่งไปข้างหลัง (ลึกเข้าไป)'], ['radial', 'กระจายออกทุกทิศทาง']] },
    ],
  },
  {
    title: 'เอฟเฟกต์ออก',
    apply: 'fx',
    fields: [
      { k: 'fxOut.type', t: 'select', label: 'แบบ', opts: effectOpts },
      { k: 'fxOut.duration', t: 'range', label: 'ระยะเวลา (วินาที)', min: 0.1, max: 5, step: 0.05 },
      { k: 'fxOut.dust', t: 'check', label: 'เพิ่มละอองบางเบา' },
      { k: 'fxOut.dustDir', t: 'select', label: 'ทิศทางการฟุ้งของละออง', opts: [['up', 'ขึ้นบน'], ['down', 'ลงล่าง'], ['left', 'ไปทางซ้าย'], ['right', 'ไปทางขวา'], ['forward', 'พุ่งเข้าหาผู้ชม'], ['backward', 'พุ่งไปข้างหลัง (ลึกเข้าไป)'], ['radial', 'กระจายออกทุกทิศทาง']] },
      { k: 'dustColor', t: 'color', label: 'สีละออง' },
    ],
  },
];

const props = $('props');
/** the object being edited: selected cue, or the defaults for new cues */
const target = (): any => store.selected ?? store.project.defaults;

type PropTab = 'font' | 'in' | 'out';
let propTab: PropTab = 'font';

function buildProps() {
  const sel = store.selected;
  props.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'sec';
  if (sel) {
    head.innerHTML = `
      <h4>ข้อความ</h4>
      <textarea data-k="text" rows="3"></textarea>
      <div class="grid2" style="margin-top:8px">
        <div class="field"><label>เริ่ม</label><input class="time" data-time="start" /></div>
        <div class="field"><label>จบ</label><input class="time" data-time="end" /></div>
      </div>
      <div class="row gap"><button class="btn icon ghost" data-act="startHere" data-tip="ตั้งเวลาเริ่ม = จุดเล่น"><span class="ms">keyboard_tab_rtl</span></button><button class="btn icon ghost" data-act="endHere" data-tip="ตั้งเวลาจบ = จุดเล่น"><span class="ms">keyboard_tab</span></button></div>`;
  } else {
    head.innerHTML = `<p class="panel-title">ยังไม่ได้เลือกบรรทัด ค่าที่ปรับตอนนี้จะใช้กับ <b>บรรทัดใหม่</b></p>`;
  }
  props.appendChild(head);

  // tabs: Font / Effect In / Effect Out
  const tabs = document.createElement('div');
  tabs.className = 'ptabs';
  const panes: Record<PropTab, HTMLElement> = { font: document.createElement('div'), in: document.createElement('div'), out: document.createElement('div') };
  ([
    ['font', 'text_fields', 'Font'],
    ['in', 'login', 'Effect In'],
    ['out', 'logout', 'Effect Out'],
  ] as [PropTab, string, string][]).forEach(([id, icon, label]) => {
    const b = document.createElement('button');
    b.className = 'ptab' + (propTab === id ? ' active' : '');
    b.innerHTML = `<span class="ms">${icon}</span><span>${label}</span>`;
    b.onclick = () => {
      propTab = id;
      tabs.querySelectorAll('.ptab').forEach((x) => x.classList.toggle('active', x === b));
      (Object.keys(panes) as PropTab[]).forEach((k) => panes[k].classList.toggle('hidden', k !== id));
    };
    tabs.appendChild(b);
  });
  props.appendChild(tabs);
  (Object.keys(panes) as PropTab[]).forEach((k) => {
    panes[k].className = 'ppane' + (k === propTab ? '' : ' hidden');
    props.appendChild(panes[k]);
  });

  // presets
  const pre = document.createElement('div');
  pre.className = 'sec';
  pre.innerHTML = `<h4>สไตล์สำเร็จรูป</h4><div class="presets"></div>
    <h4 style="margin-top:12px">ชุดสี</h4>
    <div class="pal-label">โทนสว่าง <span class="muted">สำหรับวิดีโอโทนมืด</span></div><div class="palettes" data-tone="light"></div>
    <div class="pal-label">โทนมืด <span class="muted">สำหรับวิดีโอโทนสว่าง</span></div><div class="palettes" data-tone="dark"></div>
    <label class="check small-text" style="margin-top:8px"><input type="checkbox" id="presetAll"> ใช้สไตล์และชุดสีกับทุกบรรทัด</label>`;
  for (const pl of PALETTES) {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.dataset.tip = pl.name;
    b.style.background = pl.fill === 'gradient' ? `linear-gradient(180deg, ${pl.color}, ${pl.color2})` : pl.color;
    b.style.boxShadow = `0 0 0 2px ${pl.stroke}33, 0 3px 10px ${pl.shadow}55`;
    b.onclick = () => applyPalette(pl, (pre.querySelector('#presetAll') as HTMLInputElement).checked);
    pre.querySelector(`.palettes[data-tone="${pl.tone}"]`)!.appendChild(b);
  }
  const pg = pre.querySelector('.presets')!;
  PRESETS.forEach((p) => {
    const b = document.createElement('button');
    b.className = 'preset';
    b.textContent = p.name;
    b.style.fontFamily = `"${p.style.font}", Prompt, sans-serif`;
    previewCss(p.style.font!, p.name);
    b.onclick = () => applyPreset(p, (pre.querySelector('#presetAll') as HTMLInputElement).checked);
    pg.appendChild(b);
  });
  panes.font.appendChild(pre);

  // font
  const fs = document.createElement('div');
  fs.className = 'sec';
  const st = target().style as Style;
  const info = getFontInfo(st.font);
  const weights = info?.w ?? [100, 200, 300, 400, 500, 600, 700, 800, 900];
  fs.innerHTML = `<h4>ฟอนต์</h4>
    <button class="btn font-btn" data-act="font" data-tip="เลือกฟอนต์ Google Fonts"><span class="fname"></span><span class="ms">text_fields</span></button>
    <div class="grid2" style="margin-top:8px">
      <div class="field"><label>น้ำหนัก</label><select data-k="style.weight">${weights.map((w) => `<option value="${w}">${w}</option>`).join('')}</select></div>
      <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" data-k="style.italic" ${info && !info.i ? 'disabled' : ''}> ตัวเอียง</label></div>
    </div>
    <div class="field"><label>ขนาด <input class="val" data-num="style.size"></label><input type="range" data-k="style.size" min="20" max="600" step="1"></div>
    <div class="row gap"><button class="btn icon ghost" data-apply="style" data-tip="ใช้ฟอนต์และสไตล์นี้กับทุกบรรทัด"><span class="ms">done_all</span></button></div>`;
  const fname = fs.querySelector('.fname') as HTMLElement;
  fname.textContent = st.font;
  fname.style.fontFamily = `"${st.font}"`;
  previewCss(st.font, st.font);
  panes.font.appendChild(fs);

  for (const sec of SECTIONS) {
    const el = document.createElement('div');
    el.className = 'sec';
    let html = `<h4>${sec.title}</h4>`;
    for (const f of sec.fields) {
      if (f.t === 'range') html += `<div class="field"><label>${f.label} <input class="val" data-num="${f.k}"></label><input type="range" data-k="${f.k}" min="${f.min}" max="${f.max}" step="${f.step}"></div>`;
      else if (f.t === 'color') html += `<div class="field"><div class="inline"><span class="grow small-text muted">${f.label}</span><input type="color" data-k="${f.k}"></div></div>`;
      else if (f.t === 'select') html += `<div class="field"><label>${f.label}</label><select data-k="${f.k}">${f.opts.map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}</select></div>`;
      else html += `<div class="field"><label class="check"><input type="checkbox" data-k="${f.k}"> ${f.label}</label></div>`;
    }
    if (sec.title.startsWith('ตำแหน่ง')) {
      html += `<div class="row gap wrap"><button class="btn icon ghost" data-pos="top" data-tip="วางด้านบน"><span class="ms">vertical_align_top</span></button><button class="btn icon ghost" data-pos="center" data-tip="วางกึ่งกลาง"><span class="ms">vertical_align_center</span></button><button class="btn icon ghost" data-pos="bottom" data-tip="วางด้านล่าง"><span class="ms">vertical_align_bottom</span></button><button class="btn icon ghost" data-pos="reset" data-tip="รีเซ็ตการหมุนและขนาด"><span class="ms">restart_alt</span></button></div>`;
    }
    if (sec.apply === 'style' && sel) {
      const keys = sec.fields.map((f) => f.k).join(',');
      html += `<div class="row gap" style="margin-top:6px"><button class="btn icon ghost" data-apply="fields" data-keys="${keys}" data-tip="ใช้ค่า${sec.title}นี้กับทุกบรรทัด"><span class="ms">done_all</span></button></div>`;
    }
    if (sec.apply && sel && sec.apply !== 'style') {
      html += `<div class="row gap" style="margin-top:6px"><button class="btn icon ghost" data-apply="${sec.apply}" data-tip="${sec.apply === 'tf' ? 'ใช้ตำแหน่งนี้กับทุกบรรทัด' : 'ใช้เอฟเฟกต์นี้กับทุกบรรทัด'}"><span class="ms">done_all</span></button></div>`;
    }
    if (sel && (sec.title === 'เอฟเฟกต์เข้า' || sec.title === 'เอฟเฟกต์ออก')) {
      const ph = sec.title === 'เอฟเฟกต์เข้า' ? 'in' : 'out';
      html += `<div class="row gap" style="margin-top:6px"><button class="btn icon" data-preview="${ph}" data-tip="ดูตัวอย่างเอฟเฟกต์${ph === 'in' ? 'เข้า' : 'ออก'}"><span class="ms">play_circle</span></button></div>`;
    }
    el.innerHTML = html;
    const pane = sec.title === 'เอฟเฟกต์เข้า' ? panes.in : sec.title === 'เอฟเฟกต์ออก' ? panes.out : panes.font;
    pane.appendChild(el);
  }
  if (!sel) props.querySelectorAll('[data-apply]').forEach((b) => b.remove());
  bindProps();
  syncProps();
}

function syncProps() {
  const tg = target();
  props.querySelectorAll<HTMLInputElement>('[data-k]').forEach((el) => {
    if (el === document.activeElement && el.tagName === 'TEXTAREA') return;
    const v = getPath(tg, el.dataset.k!);
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = String(v ?? '');
  });
  props.querySelectorAll<HTMLInputElement>('[data-num]').forEach((el) => {
    if (el === document.activeElement) return;
    const v = getPath(tg, el.dataset.num!);
    el.value = typeof v === 'number' ? String(Math.round(v * 100) / 100) : '';
  });
  const sel = store.selected;
  if (sel) {
    props.querySelectorAll<HTMLInputElement>('[data-time]').forEach((el) => {
      if (el !== document.activeElement) el.value = fmtTime((sel as any)[el.dataset.time!]);
    });
  }
  const isGrad = tg.style.fillType === 'gradient';
  const c2 = props.querySelector('[data-k="style.color2"]')?.closest('.field') as HTMLElement | null;
  if (c2) c2.style.display = isGrad ? '' : 'none';
}

function onPropChange(k: string, v: any) {
  const tg = target();
  setPath(tg, k, v);
  if (store.selected && k !== 'text') setPath(store.project.defaults, k, structuredClone(v));
  if (k.startsWith('style.font') || k === 'style.weight' || k === 'style.italic') loadFontFor(tg);
  if (k === 'style.fillType') syncProps();
  dirty = true;
  store.commit('prop');
}

function bindProps() {
  props.querySelectorAll<HTMLInputElement>('[data-k]').forEach((el) => {
    const k = el.dataset.k!;
    const handler = () => {
      let v: any;
      if (el.type === 'checkbox') v = el.checked;
      else if (el.type === 'range' || k === 'style.weight') v = parseFloat(el.value);
      else v = el.value;
      onPropChange(k, v);
      const num = props.querySelector<HTMLInputElement>(`[data-num="${k}"]`);
      if (num) num.value = String(Math.round(v * 100) / 100);
      if (k === 'text') renderCueList();
    };
    el.addEventListener('input', handler);
  });
  props.querySelectorAll<HTMLInputElement>('[data-num]').forEach((el) => {
    el.addEventListener('change', () => {
      const v = parseFloat(el.value);
      if (isNaN(v)) return;
      onPropChange(el.dataset.num!, v);
      syncProps();
    });
  });
  props.querySelectorAll<HTMLInputElement>('[data-time]').forEach((el) => {
    el.addEventListener('change', () => {
      const c = store.selected;
      const v = parseTime(el.value);
      if (!c || v == null) return syncProps();
      (c as any)[el.dataset.time!] = Math.max(0, v);
      if (c.end <= c.start) c.end = c.start + 0.5;
      store.commit('timing', true);
    });
  });
  props.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((b) => {
    b.onclick = () => {
      const c = store.selected;
      const a = b.dataset.act;
      if (a === 'font') return openFontDialog();
      if (!c) return;
      if (a === 'startHere') c.start = Math.min(now(), c.end - 0.1);
      if (a === 'endHere') c.end = Math.max(now(), c.start + 0.1);
      store.commit('timing', true);
    };
  });
  props.querySelectorAll<HTMLButtonElement>('[data-pos]').forEach((b) => {
    b.onclick = () => {
      const tg = target();
      const p = b.dataset.pos;
      if (p === 'top') Object.assign(tg.tf, { x: W / 2, y: H * 0.14 });
      if (p === 'center') Object.assign(tg.tf, { x: W / 2, y: H / 2 });
      if (p === 'bottom') Object.assign(tg.tf, { x: W / 2, y: H * 0.86 });
      if (p === 'reset') Object.assign(tg.tf, { rotation: 0, scale: 1 });
      if (store.selected) store.project.defaults.tf = structuredClone(tg.tf);
      store.commit('prop', true);
    };
  });
  props.querySelectorAll<HTMLButtonElement>('[data-preview]').forEach((b) => {
    b.onclick = () => {
      const c = store.selected;
      if (!c) return;
      const t = b.dataset.preview === 'in' ? c.start - 0.3 : c.end - c.fxOut.duration - 0.6;
      seek(Math.max(0, t));
      if (!playing()) togglePlay();
    };
  });
  props.querySelectorAll<HTMLButtonElement>('[data-apply]').forEach((b) => {
    b.onclick = () => {
      const c = store.selected;
      if (!c) return;
      const what = b.dataset.apply;
      const keys = (b.dataset.keys ?? '').split(',').filter(Boolean);
      for (const o of store.project.cues) {
        if (o === c) continue;
        if (what === 'fields') for (const k of keys) setPath(o, k, structuredClone(getPath(c, k)));
        if (what === 'style') o.style = structuredClone(c.style);
        if (what === 'tf') o.tf = structuredClone(c.tf);
        if (what === 'fx') {
          o.fxIn = structuredClone(c.fxIn);
          o.fxOut = structuredClone(c.fxOut);
          o.dustColor = c.dustColor;
        }
      }
      store.commit('prop', true);
      toast('ใช้กับทุกบรรทัดแล้ว');
    };
  });
}

function applyPreset(p: (typeof PRESETS)[number], all: boolean) {
  const targets: any[] = all ? [...store.project.cues, store.project.defaults] : [target()];
  if (store.selected && !all) targets.push(store.project.defaults);
  for (const tg of targets) {
    Object.assign(tg.style, p.style);
    tg.style.weight = nearestWeight(getFontInfo(tg.style.font), tg.style.weight);
    tg.fxIn = { ...tg.fxIn, type: p.fxIn, dust: !!p.dustIn };
    tg.fxOut = { ...tg.fxOut, type: p.fxOut, dust: !!p.dustOut };
    if (p.dustColor) tg.dustColor = p.dustColor;
    loadFontFor(tg);
  }
  store.commit('preset', true);
  buildProps();
}

// ---------------- fonts ----------------
const requestedFonts = new Set<string>();
function loadFontFor(c: { style: Style; text?: string }) {
  const s = c.style;
  const key = `${s.font}|${s.weight}|${s.italic}|${c.text ?? ''}`;
  if (requestedFonts.has(key)) return Promise.resolve();
  requestedFonts.add(key);
  return ensureFont(s.font, s.weight, s.italic, c.text).then(() => {
    bumpFontEpoch();
    dirty = true;
  });
}

let fontCat: FontInfo[] = [];
const fontDlg = $<HTMLDialogElement>('fontDlg');
const fontList = $('fontList');
let fontObserver: IntersectionObserver | null = null;

async function openFontDialog() {
  fontCat = await loadCatalogue();
  const subSel = $<HTMLSelectElement>('fontSubset');
  if (!subSel.options.length) {
    const counts: Record<string, number> = {};
    fontCat.forEach((f) => f.s.forEach((s) => (counts[s] = (counts[s] || 0) + 1)));
    const known = Object.keys(SUBSET_LABELS).filter((s) => counts[s]);
    subSel.innerHTML = `<option value="">ทุกภาษา</option>` + known.map((s) => `<option value="${s}">${SUBSET_LABELS[s]} (${counts[s]})</option>`).join('');
    const catSel = $<HTMLSelectElement>('fontCat');
    catSel.innerHTML = `<option value="">ทุกประเภท</option>` + Object.entries(CATEGORY_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
    const txt = store.selected?.text ?? '';
    if (/[\u0E00-\u0E7F]/.test(txt) || !txt) subSel.value = 'thai';
    for (const id of ['fontSearch', 'fontSubset', 'fontCat', 'fontSample']) $(id).addEventListener('input', renderFontList);
  }
  const s = $<HTMLInputElement>('fontSample');
  if (!s.value) s.value = (store.selected?.text.split('\n')[0] || 'ซับไตเติลงดงาม Elegant').slice(0, 40);
  renderFontList();
  fontDlg.showModal();
}

function renderFontList() {
  const q = $<HTMLInputElement>('fontSearch').value.trim().toLowerCase();
  const sub = $<HTMLSelectElement>('fontSubset').value;
  const cat = $<HTMLSelectElement>('fontCat').value;
  const sample = $<HTMLInputElement>('fontSample').value || 'Aa กข';
  const cur = target().style.font;
  let list = fontCat.filter((f) => (!sub || f.s.includes(sub)) && (!cat || f.c === cat) && (!q || f.f.toLowerCase().includes(q)));
  const fi = (n: string) => {
    const i = FEATURED.indexOf(n);
    return i < 0 ? 999 : i;
  };
  list = list.sort((a, b) => fi(a.f) - fi(b.f) || a.f.localeCompare(b.f));
  $('fontCount').textContent = `${list.length} ฟอนต์`;
  fontObserver?.disconnect();
  fontObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const el = e.target as HTMLElement;
        const fam = el.dataset.f!;
        previewCss(fam, sample + fam);
        fontObserver!.unobserve(el);
      }
    },
    { root: fontList, rootMargin: '200px' },
  );
  fontList.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const f of list.slice(0, 1200)) {
    const el = document.createElement('div');
    el.className = 'font-item' + (f.f === cur ? ' cur' : '');
    el.dataset.f = f.f;
    const fn = document.createElement('div');
    fn.className = 'fn';
    const a = document.createElement('span');
    a.textContent = f.f;
    const b = document.createElement('span');
    b.textContent = `${CATEGORY_LABELS[f.c] ?? f.c} · ${f.w.length} น้ำหนัก`;
    fn.append(a, b);
    const fs = document.createElement('div');
    fs.className = 'fs';
    fs.textContent = sample;
    fs.style.fontFamily = `"${f.f}", "Prompt"`;
    el.append(fn, fs);
    el.onclick = () => {
      const tg = target();
      tg.style.font = f.f;
      tg.style.weight = nearestWeight(f, tg.style.weight);
      if (!f.i) tg.style.italic = false;
      if (store.selected) {
        store.project.defaults.style.font = f.f;
        store.project.defaults.style.weight = tg.style.weight;
      }
      loadFontFor(tg);
      store.commit('font', true);
      buildProps();
      fontDlg.close();
    };
    frag.appendChild(el);
    fontObserver.observe(el);
  }
  fontList.appendChild(frag);
}

document.querySelectorAll<HTMLButtonElement>('[data-close]').forEach((b) => (b.onclick = () => (b.closest('dialog') as HTMLDialogElement).close()));

// ---------------- stage interaction (drag / rotate / scale) ----------------
function stageToUnits(e: PointerEvent | MouseEvent) {
  const r = stage.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
}
function localPoint(c: Cue, p: { x: number; y: number }) {
  const a = (-c.tf.rotation * Math.PI) / 180;
  const dx = p.x - c.tf.x;
  const dy = p.y - c.tf.y;
  return { x: (dx * Math.cos(a) - dy * Math.sin(a)) / c.tf.scale, y: (dx * Math.sin(a) + dy * Math.cos(a)) / c.tf.scale };
}
function hitTest(p: { x: number; y: number }): Cue | null {
  const t = now();
  const cands = store.project.cues.filter((c) => c.id === store.selectedId || (t >= c.start && t <= c.end));
  cands.sort((a, b) => (a.id === store.selectedId ? -1 : b.id === store.selectedId ? 1 : 0));
  for (const c of cands) {
    const b = cueBox(c);
    const l = localPoint(c, p);
    const pad = 30 / c.tf.scale;
    if (Math.abs(l.x) <= b.w / 2 + pad && Math.abs(l.y) <= b.h / 2 + pad) return c;
  }
  return null;
}

let sdrag: null | { mode: 'move' | 'rot' | 'scale'; c: Cue; p0: { x: number; y: number }; tf0: Cue['tf'] } = null;
stage.addEventListener('pointerdown', (e) => {
  const p = stageToUnits(e);
  const h = (e.target as HTMLElement).dataset?.h;
  const sel = store.selected;
  if (h && sel) {
    sdrag = { mode: h === 'rot' ? 'rot' : 'scale', c: sel, p0: p, tf0: { ...sel.tf } };
  } else {
    const c = hitTest(p);
    if (!c) {
      if (store.selectedId) store.select(null);
      return;
    }
    if (c.id !== store.selectedId) store.select(c.id);
    sdrag = { mode: 'move', c, p0: p, tf0: { ...c.tf } };
  }
  stage.setPointerCapture(e.pointerId);
  e.preventDefault();
});
stage.addEventListener('pointermove', (e) => {
  if (!sdrag) return;
  const p = stageToUnits(e);
  const { c, tf0, p0 } = sdrag;
  let snapV = false,
    snapH = false;
  if (sdrag.mode === 'move') {
    let x = tf0.x + (p.x - p0.x);
    let y = tf0.y + (p.y - p0.y);
    if (!e.altKey) {
      if (Math.abs(x - W / 2) < 24) (x = W / 2), (snapV = true);
      if (Math.abs(y - H / 2) < 24) (y = H / 2), (snapH = true);
    }
    c.tf.x = Math.round(x);
    c.tf.y = Math.round(y);
  } else if (sdrag.mode === 'rot') {
    const a0 = Math.atan2(p0.y - tf0.y, p0.x - tf0.x);
    const a1 = Math.atan2(p.y - tf0.y, p.x - tf0.x);
    let deg = tf0.rotation + ((a1 - a0) * 180) / Math.PI;
    deg = ((((deg + 180) % 360) + 360) % 360) - 180;
    if (e.shiftKey) deg = Math.round(deg / 15) * 15;
    else if (Math.abs(deg) < 2) deg = 0;
    c.tf.rotation = Math.round(deg * 10) / 10;
  } else {
    const d0 = Math.hypot(p0.x - tf0.x, p0.y - tf0.y);
    const d1 = Math.hypot(p.x - tf0.x, p.y - tf0.y);
    c.tf.scale = clamp(Math.round(tf0.scale * (d1 / Math.max(1, d0)) * 100) / 100, 0.1, 8);
  }
  $('snapV').classList.toggle('hidden', !snapV);
  $('snapH').classList.toggle('hidden', !snapH);
  dirty = true;
  syncProps();
});
stage.addEventListener('pointerup', () => {
  if (sdrag) {
    store.project.defaults.tf = structuredClone(sdrag.c.tf);
    store.commit('tf');
  }
  sdrag = null;
  $('snapV').classList.add('hidden');
  $('snapH').classList.add('hidden');
});
stage.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const c = hitTest(stageToUnits(e));
  if (c) {
    store.select(c.id);
    openCueMenu(c, c.start, e.clientX, e.clientY);
  }
});
stage.addEventListener('dblclick', (e) => {
  const c = hitTest(stageToUnits(e));
  if (c) {
    const ta = document.querySelector<HTMLTextAreaElement>('#props textarea[data-k="text"]');
    ta?.focus();
    ta?.select();
  }
});

function updateSelBox() {
  const c = store.selected;
  if (!c) return selBox.classList.add('hidden');
  const r = stage.getBoundingClientRect();
  const s = r.width / W;
  const b = cueBox(c);
  const w = b.w * c.tf.scale * s + 16;
  const h = b.h * c.tf.scale * s + 10;
  selBox.classList.remove('hidden');
  selBox.style.width = w + 'px';
  selBox.style.height = h + 'px';
  selBox.style.transform = `translate(${c.tf.x * s}px, ${c.tf.y * s}px) rotate(${c.tf.rotation}deg) translate(${-w / 2}px, ${-h / 2}px)`;
  const t = now();
  selBox.classList.toggle('ghost', !(t >= c.start && t <= c.end));
}

// ---------------- preview render loop ----------------
function resizeOverlay() {
  const r = stage.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.min(W, Math.round(r.width * dpr));
  const h = Math.round((w * H) / W);
  if (overlay.width !== w || overlay.height !== h) {
    overlay.width = w;
    overlay.height = h;
    dirty = true;
  }
}
new ResizeObserver(resizeOverlay).observe(stage);

function frame() {
  const tnow = performance.now();
  if (!hasMedia && clockPlaying) {
    clockTime += (tnow - lastTick) / 1000;
    if (clockTime >= duration()) {
      clockTime = duration();
      clockPlaying = false;
      updatePlayBtn();
    }
    dirty = true;
  }
  lastTick = tnow;
  if (playing()) dirty = true;
  if (!dirty) timeline.tick();
  if (dirty) {
    timeline.tick();
    dirty = false;
    const t = now();
    for (const c of store.project.cues) if (t >= c.start - 1 && t <= c.end) loadFontFor(c);
    const k = overlay.width / W;
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, overlay.width, overlay.height);
    renderFrame(octx, k, t, store.project.cues);
    // ghost of selected cue when it's not on screen, to help positioning
    const sel = store.selected;
    if (sel && !cueFx(sel, t) && !playing()) {
      loadFontFor(sel);
      const ghost: Cue = { ...sel, start: t - 10, end: t + 10, fxIn: { ...sel.fxIn, type: 'none' }, fxOut: { ...sel.fxOut, type: 'none' }, style: { ...sel.style, opacity: sel.style.opacity * 0.35 } };
      renderFrame(octx, k, t, [ghost]);
    }
    $('tCur').textContent = fmtTime(t);
    $('tDur').textContent = fmtTime(duration());
    if (playing()) timeline.follow();
    timeline.draw();
    updateSelBox();
    updateLiveCue();
    if (tapState) updateTapBanner();
  }
  requestAnimationFrame(frame);
}

// ---------------- store events ----------------
store.on((reason) => {
  dirty = true;
  if (reason === 'select' || reason === 'load' || reason === 'add' || reason === 'delete' || reason === 'preset' || reason === 'font') {
    renderCueList();
    buildProps();
  } else if (reason === 'timing') {
    renderCueList();
    syncProps();
  } else if (reason === 'prop' || reason === 'tf') {
    syncProps();
  }
  timeline.draw();
});

// ---------------- lyrics: auto timing / tap / even ----------------
function lyricLines(): string[] {
  return ($<HTMLTextAreaElement>('lyrics').value || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split('|').map((x) => x.trim()).join('\n'));
}
function anRange() {
  const from = parseTime($<HTMLInputElement>('anFrom').value) ?? 0;
  const to = parseTime($<HTMLInputElement>('anTo').value) ?? duration();
  return { from: clamp(from, 0, duration()), to: clamp(Math.max(to, from + 1), 0, duration()) };
}
function placeCues(lines: string[], times: { start: number; end: number }[]) {
  const p = store.project;
  const { from, to } = anRange();
  if (($('replaceAll') as HTMLInputElement).checked) p.cues = [];
  else p.cues = p.cues.filter((c) => c.end < from || c.start > to);
  lines.forEach((l, i) => p.cues.push(makeCue(p, times[i].start, times[i].end, l)));
  store.selectedId = p.cues[0]?.id ?? null;
  store.commit('load', true);
  for (const c of p.cues) loadFontFor(c);
}
$('btnAnalyze').onclick = async () => {
  const lines = lyricLines();
  if (!lines.length) return toast('วางเนื้อเพลงก่อน');
  if (!audioBuf) return toast('ต้องเปิดไฟล์วิดีโอหรือเพลงที่มีเสียงก่อน');
  $('anStatus').textContent = 'กำลังวิเคราะห์เสียงร้อง…';
  await new Promise((r) => setTimeout(r, 30));
  if (!vocalEnv) vocalEnv = vocalEnvelope(audioBuf);
  const { from, to } = anRange();
  const sens = parseFloat(($('sens') as HTMLInputElement).value) / 100;
  const segs = detectSegments(vocalEnv, from, to, sens);
  const times = alignLines(lines, segs, from, to);
  placeCues(lines, times);
  $('anStatus').textContent = `จัดเวลา ${lines.length} บรรทัดจากช่วงเสียงร้อง ${segs.length} ช่วงแล้ว ตรวจและปรับละเอียดบนไทม์ไลน์ได้ หรือใช้ปุ่ม T จับเวลาเอง`;
  document.querySelector<HTMLButtonElement>('.tab[data-tab="cues"]')!.click();
};
$('btnEven').onclick = () => {
  const lines = lyricLines();
  if (!lines.length) return toast('วางเนื้อเพลงก่อน');
  const { from, to } = anRange();
  const d = (to - from) / lines.length;
  placeCues(lines, lines.map((_, i) => ({ start: from + i * d, end: from + (i + 1) * d - 0.1 })));
};
$('sens').oninput = () => ($('sensOut').textContent = ($('sens') as HTMLInputElement).value);
$('btnFromHere').onclick = () => (($('anFrom') as HTMLInputElement).value = fmtTime(now()));

// tap-to-time: hold T while each line is sung
let tapState: null | { lines: string[]; i: number; downAt: number | null } = null;
$('btnTap').onclick = () => {
  const lines = lyricLines();
  if (!lines.length) return toast('วางเนื้อเพลงก่อน');
  const { from } = anRange();
  const p = store.project;
  if (($('replaceAll') as HTMLInputElement).checked) p.cues = [];
  store.commit('load', true);
  tapState = { lines, i: 0, downAt: null };
  $('tapBanner').classList.remove('hidden');
  seek(from);
  if (!playing()) togglePlay();
  updateTapBanner();
};
function updateTapBanner() {
  const b = $('tapBanner');
  if (!tapState) return b.classList.add('hidden');
  const { lines, i, downAt } = tapState;
  b.classList.toggle('on', downAt !== null);
  b.innerHTML = '';
  const t1 = document.createElement('div');
  t1.textContent = downAt !== null ? 'กำลังบันทึก… ปล่อยปุ่ม T เมื่อจบบรรทัด' : `กดค้างปุ่ม T ขณะร้องบรรทัดที่ ${i + 1}/${lines.length} · Esc เพื่อหยุด`;
  const t2 = document.createElement('b');
  t2.textContent = (lines[i] ?? '').replace(/\n/g, ' / ');
  b.append(t1, t2);
}
function endTap() {
  tapState = null;
  updateTapBanner();
  if (playing()) togglePlay();
  store.commit('load', true);
}

// ---------------- keyboard ----------------
const typing = () => {
  const a = document.activeElement as HTMLElement | null;
  return !!a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['range', 'checkbox', 'color'].includes((a as HTMLInputElement).type)) || a.isContentEditable);
};
window.addEventListener('keydown', (e) => {
  if (tapState && (e.key === 't' || e.key === 'T' || e.key === 'ค') && !e.repeat) {
    e.preventDefault();
    tapState.downAt = now();
    updateTapBanner();
    return;
  }
  if (tapState && e.key === 'Escape') return endTap();
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing()) {
    e.preventDefault();
    e.shiftKey ? store.redo() : store.undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !typing()) {
    e.preventDefault();
    store.redo();
    return;
  }
  if (typing()) return;
  if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const step = e.shiftKey ? 1 : 1 / store.project.fps;
    seek(now() + (e.key === 'ArrowLeft' ? -step : step));
  } else if (e.key === '=' || e.key === '+') {
    timeline.zoom(1.6);
  } else if (e.key === '-') {
    timeline.zoom(1 / 1.6);
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    deleteSelected();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    duplicateSelected();
  }
});
window.addEventListener('keyup', (e) => {
  if (tapState && (e.key === 't' || e.key === 'T' || e.key === 'ค') && tapState.downAt !== null) {
    const p = store.project;
    const start = tapState.downAt;
    const end = Math.max(now(), start + 0.3);
    const c = makeCue(p, start, end, tapState.lines[tapState.i]);
    p.cues.push(c);
    loadFontFor(c);
    store.selectedId = c.id;
    store.commit('add');
    tapState.i++;
    tapState.downAt = null;
    if (tapState.i >= tapState.lines.length) {
      endTap();
      toast('จับเวลาครบทุกบรรทัดแล้ว');
    } else updateTapBanner();
  }
});

// ---------------- topbar buttons ----------------
function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const baseName = () => (mediaFile?.name.replace(/\.[^.]+$/, '') || 'subtitles');

$<HTMLInputElement>('fileMedia').onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) openMedia(f);
  (e.target as HTMLInputElement).value = '';
};
$<HTMLInputElement>('fileSrt').onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  const raw = parseSubtitles(await f.text());
  if (!raw.length) return toast('ไม่พบซับไตเติลในไฟล์นี้');
  const p = store.project;
  p.cues = raw.map((r) => makeCue(p, r.start, r.end, r.text));
  store.selectedId = p.cues[0].id;
  store.commit('load', true);
  p.cues.forEach(loadFontFor);
  toast(`นำเข้า ${raw.length} บรรทัดแล้ว`);
  (e.target as HTMLInputElement).value = '';
};
$('btnExportSrt').onclick = () => download(new Blob([toSrt(store.project.cues)], { type: 'text/plain' }), baseName() + '.srt');
$('btnSaveProj').onclick = () => download(new Blob([JSON.stringify(store.project, null, 1)], { type: 'application/json' }), baseName() + '.subtitle-studio.json');
$<HTMLInputElement>('fileProj').onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  try {
    store.replaceProject(normalizeProject(JSON.parse(await f.text())));
    store.project.cues.forEach(loadFontFor);
    toast('เปิดโปรเจกต์แล้ว');
  } catch {
    toast('ไฟล์โปรเจกต์ไม่ถูกต้อง');
  }
  (e.target as HTMLInputElement).value = '';
};
$('btnUndo').onclick = () => store.undo();
$('btnRedo').onclick = () => store.redo();
// insert relative to the selected line (e.g. line 5: before -> new line 5, old 5 becomes 6; after -> new line 6)
$('btnAddBefore').onclick = () => addCue(now(), 'before', undefined, undefined, store.selected);
$('btnAddAfter').onclick = () => addCue(now(), 'after', undefined, undefined, store.selected);
$('btnDupCue').onclick = duplicateSelected;
$('btnDelCue').onclick = deleteSelected;
$('btnClearAll').onclick = () => {
  if (!store.project.cues.length || !confirm('ลบซับทั้งหมด?')) return;
  store.project.cues = [];
  store.selectedId = null;
  store.commit('load', true);
};
$('btnPlay').onclick = togglePlay;
$('btnBack').onclick = () => seek(now() - 1 / store.project.fps);
$('btnFwd').onclick = () => seek(now() + 1 / store.project.fps);
$('btnFit').onclick = () => timeline.fitAll();
$('btnZoomIn').onclick = () => timeline.zoom(1.6);
$('btnZoomOut').onclick = () => timeline.zoom(1 / 1.6);
$<HTMLInputElement>('showVideo').onchange = (e) => {
  const on = (e.target as HTMLInputElement).checked;
  video.classList.toggle('hidden-video', !on);
  (e.target as HTMLElement).parentElement!.querySelector('.ms')!.textContent = on ? 'visibility' : 'visibility_off';
};
$<HTMLInputElement>('showGuides').onchange = (e) => $('guides').classList.toggle('hidden', !(e.target as HTMLInputElement).checked);
$('btnMute').onclick = () => {
  video.muted = !video.muted;
  $('btnMute').querySelector('.ms')!.textContent = video.muted ? 'volume_off' : 'volume_up';
  $('btnMute').classList.toggle('muted-on', video.muted);
};
// zoom slider (log scale between 1 and 1200 px per second)
zoomSlider.oninput = () => timeline.setZoom(Math.exp(ZMIN + ((ZMAX - ZMIN) * parseFloat(zoomSlider.value)) / 1000));
$<HTMLInputElement>('manualDur').value = String(store.project.manualDuration);
$<HTMLInputElement>('manualDur').onchange = (e) => {
  store.project.manualDuration = Math.max(1, parseFloat((e.target as HTMLInputElement).value) || 60);
  store.commit('prop', true);
  timeline.fitAll();
};
document.querySelectorAll<HTMLButtonElement>('.tab').forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
    document.querySelectorAll('.tabpane').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + t.dataset.tab));
  };
});

// drag & drop
const wrap = $('stageWrap');
wrap.addEventListener('dragover', (e) => {
  e.preventDefault();
  stage.classList.add('dragover');
});
wrap.addEventListener('dragleave', () => stage.classList.remove('dragover'));
wrap.addEventListener('drop', async (e) => {
  e.preventDefault();
  stage.classList.remove('dragover');
  const f = e.dataTransfer?.files?.[0];
  if (!f) return;
  if (/\.(srt|vtt)$/i.test(f.name)) {
    const raw = parseSubtitles(await f.text());
    const p = store.project;
    p.cues = raw.map((r) => makeCue(p, r.start, r.end, r.text));
    store.commit('load', true);
  } else openMedia(f);
});

// ---------------- export ----------------
const exDlg = $<HTMLDialogElement>('exportDlg');
let exportJob: { cancelled: boolean; cancel?: () => void } | null = null;
$('btnExport').onclick = async () => {
  if (!store.project.cues.length) return toast('ยังไม่มีซับให้ส่งออก');
  ($('exFps') as HTMLSelectElement).value = String(store.project.fps);
  $('exProg').classList.add('hidden');
  $('exStatus').textContent = '';
  ($('exStart') as HTMLButtonElement).disabled = false;
  const modeSel = $<HTMLSelectElement>('exMode');
  (modeSel.options[0] as HTMLOptionElement).disabled = !mediaFile || !hasMedia;
  modeSel.value = mediaFile && hasMedia ? 'burn' : 'overlay';
  updateExInfo();
  exDlg.showModal();
  const sup = await checkSupport(parseInt(($('exRes') as HTMLSelectElement).value));
  if (!sup.codec) $('exStatus').textContent = '⚠ เบราว์เซอร์นี้ไม่รองรับการเข้ารหัส WebM แบบโปร่งใส แนะนำ Chrome หรือ Edge เวอร์ชันล่าสุด';
};
function exRange() {
  const cues = store.project.cues;
  if (($('exRange') as HTMLSelectElement).value === 'cues') return { start: Math.max(0, Math.min(...cues.map((c) => c.start))), end: Math.max(...cues.map((c) => c.end)) };
  return { start: 0, end: Math.max(duration(), ...cues.map((c) => c.end)) };
}
function updateExInfo() {
  const burn = ($('exMode') as HTMLSelectElement).value === 'burn';
  document.querySelectorAll<HTMLElement>('#exportDlg .overlay-only').forEach((el) => (el.style.display = burn ? 'none' : ''));
  if (burn) {
    $('exInfo').textContent = `วิดีโอ ${fmtTime(duration())} · ใช้เฟรมเรตเดิมของวิดีโอ · ได้ไฟล์ MP4 (H.264) พร้อมเสียงต้นฉบับ วิดีโอที่ไม่ใช่ 16:9 จะมีขอบดำเหมือนในพรีวิว`;
    return;
  }
  const fps = parseFloat(($('exFps') as HTMLSelectElement).value);
  const { start, end } = exRange();
  const frames = Math.round((end - start) * fps);
  $('exInfo').textContent = `ความยาว ${fmtTime(end - start)} · ${frames.toLocaleString()} เฟรม · ไฟล์ VP9 พร้อมช่องโปร่งใส (alpha) ใช้ซ้อนบนวิดีโอในโปรแกรมตัดต่อ`;
}
['exFps', 'exRange', 'exRes', 'exMode'].forEach((id) => $(id).addEventListener('change', updateExInfo));
$('exCancel').onclick = () => {
  if (exportJob) {
    exportJob.cancelled = true;
    exportJob.cancel?.();
  }
  else exDlg.close();
};
$('exStart').onclick = async () => {
  const fps = parseFloat(($('exFps') as HTMLSelectElement).value);
  store.project.fps = Math.round(fps);
  const width = parseInt(($('exRes') as HTMLSelectElement).value);
  const bitrate = parseInt(($('exBitrate') as HTMLSelectElement).value) * (width / 3840) ** 2;
  const { start, end } = exRange();
  ($('exStart') as HTMLButtonElement).disabled = true;
  $('exProg').classList.remove('hidden');
  $('exStatus').textContent = 'กำลังโหลดฟอนต์…';
  if (playing()) togglePlay();
  await Promise.all(store.project.cues.map((c) => ensureFont(c.style.font, c.style.weight, c.style.italic, c.text)));
  bumpFontEpoch();
  exportJob = { cancelled: false };
  const t0 = performance.now();
  if (($('exMode') as HTMLSelectElement).value === 'burn' && mediaFile) {
    try {
      const res = await burnIn(mediaFile, store.project.cues, {
        width,
        bitrate: Math.max(8e6, bitrate * 2.5),
        signal: exportJob,
        onProgress: (prog, time, speed) => {
          ($('exBar') as HTMLElement).style.width = `${prog * 100}%`;
          const eta = prog > 0.001 ? ((performance.now() - t0) / 1000) * (1 / prog - 1) : 0;
          $('exStatus').textContent = `${(prog * 100).toFixed(1)}% · ถึงวินาทีที่ ${fmtTime(time, false)} · ${speed.toFixed(1)} เฟรม/วินาที · เหลือประมาณ ${fmtTime(eta, false)}`;
        },
      });
      const sec = ((performance.now() - t0) / 1000).toFixed(0);
      $('exStatus').textContent = `เสร็จแล้วใน ${sec} วินาที · ขนาด ${(res.blob.size / 1e6).toFixed(1)} MB ${res.note} กำลังดาวน์โหลด…`;
      download(res.blob, `${baseName()}-subtitled-${width === 3840 ? '4k' : width + 'w'}.${res.ext}`);
    } catch (e: any) {
      $('exStatus').textContent = e?.message === 'cancelled' || exportJob?.cancelled ? 'ยกเลิกแล้ว' : 'ส่งออกไม่สำเร็จ: ' + (e?.message ?? e);
    } finally {
      exportJob = null;
      ($('exStart') as HTMLButtonElement).disabled = false;
    }
    return;
  }
  try {
    const blob = await exportWebM(store.project.cues, {
      width,
      fps,
      start,
      end,
      bitrate: Math.max(2e6, bitrate),
      signal: exportJob,
      onProgress: (done, total, speed) => {
        ($('exBar') as HTMLElement).style.width = `${(done / total) * 100}%`;
        const eta = (total - done) / Math.max(0.1, speed);
        $('exStatus').textContent = `เฟรม ${done.toLocaleString()} / ${total.toLocaleString()} · ${speed.toFixed(1)} เฟรม/วินาที · เหลือประมาณ ${fmtTime(eta, false)}`;
      },
    });
    const sec = ((performance.now() - t0) / 1000).toFixed(0);
    $('exStatus').textContent = `เสร็จแล้วใน ${sec} วินาที · ขนาด ${(blob.size / 1e6).toFixed(1)} MB กำลังดาวน์โหลด…`;
    download(blob, `${baseName()}-subtitles-${width === 3840 ? '4k' : width + 'w'}-alpha.webm`);
  } catch (e: any) {
    $('exStatus').textContent = e?.message === 'cancelled' ? 'ยกเลิกแล้ว' : 'ส่งออกไม่สำเร็จ: ' + (e?.message ?? e);
  } finally {
    exportJob = null;
    ($('exStart') as HTMLButtonElement).disabled = false;
  }
};

// ---------------- init ----------------
loadCatalogue().then(() => {
  store.project.cues.forEach(loadFontFor);
  loadFontFor(store.project.defaults as any);
  buildProps();
});
if (!store.project.cues.length) {
  const p = store.project;
  const demo = makeCue(p, 0.5, 4.5, 'ยินดีต้อนรับสู่ Subtitle Studio\nซับไตเติลที่งดงาม');
  demo.fxIn.type = 'lightSweep';
  demo.fxOut.type = 'dust';
  p.cues.push(demo);
  store.selectedId = demo.id;
  store.commit('load', true);
} else {
  store.selectedId = store.project.cues[0].id;
}
$('manualDurWrap').classList.toggle('hidden', hasMedia);
renderCueList();
buildProps();
timeline.fitAll();
initTooltips();
requestAnimationFrame(frame);
(window as any).__studio = { store, seek, now, renderFrame };
