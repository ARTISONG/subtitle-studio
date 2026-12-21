// Shared renderer used by both the preview and the 4K export, so what you see is what you export.
import { Cue, W, H, clamp } from './state';
import { fontString } from './fonts';
import { effectById, freshGlyph, freshLayer, GlyphFx, LayerFx, Phase, hashStr, mulberry32, FxContext } from './effects';

export interface Glyph {
  ch: string;
  x: number; // left of glyph in block coords
  y: number; // baseline
  w: number;
  vj: number; // visual index in line
  n: number; // units in line
  idx: number; // reading-order index among non-space units
  space: boolean;
}

export interface Layout {
  glyphs: Glyph[];
  width: number;
  height: number;
  asc: number;
  desc: number;
  count: number;
}

const measureCanvas = new OffscreenCanvas(8, 8);
const mctx = measureCanvas.getContext('2d')!;
const layoutCache = new Map<string, Layout>();
export let fontEpoch = 0;
export function bumpFontEpoch() {
  fontEpoch++;
  layoutCache.clear();
}

const segmenter = typeof Intl !== 'undefined' && (Intl as any).Segmenter ? new (Intl as any).Segmenter(undefined, { granularity: 'grapheme' }) : null;
const RTL_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const COMPLEX_RE = /[\u0590-\u08FF\u0900-\u0DFF\u1000-\u109F\u1780-\u17FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

function splitUnits(line: string): string[] {
  if (COMPLEX_RE.test(line)) {
    // keep words intact so scripts with contextual shaping still render correctly
    return line.split(/(\s+)/).filter((s) => s.length);
  }
  if (segmenter) return Array.from(segmenter.segment(line), (s: any) => s.segment);
  return Array.from(line);
}

export function getLayout(cue: Cue): Layout {
  const s = cue.style;
  const key = `${cue.text}\u0001${s.font}|${s.weight}|${s.italic}|${s.size}|${s.letterSpacing}|${s.lineHeight}|${s.align}`;
  const hit = layoutCache.get(key);
  if (hit) return hit;
  mctx.font = fontString(s.font, s.weight, s.italic, s.size);
  (mctx as any).letterSpacing = '0px';
  const m = mctx.measureText('HgÅกฎ');
  const asc = m.fontBoundingBoxAscent || s.size * 0.85;
  const desc = m.fontBoundingBoxDescent || s.size * 0.25;
  const lh = s.size * s.lineHeight;
  const lines = cue.text.split('\n');
  const ls = s.letterSpacing;
  const lineData = lines.map((line) => {
    const units = splitUnits(line);
    const rtl = RTL_RE.test(line);
    const total = mctx.measureText(line).width + Math.max(0, units.length - 1) * ls;
    const items: { ch: string; x: number; w: number }[] = [];
    let prefix = '';
    units.forEach((u, j) => {
      const before = prefix ? mctx.measureText(prefix).width : 0;
      prefix += u;
      const w = mctx.measureText(u).width;
      const x = rtl ? total - (before + j * ls) - w : before + j * ls;
      items.push({ ch: u, x, w });
    });
    if (rtl) items.sort((a, b) => a.x - b.x);
    return { items, width: total, rtl };
  });
  const width = Math.max(1, ...lineData.map((l) => l.width));
  const height = lines.length * lh;
  const glyphs: Glyph[] = [];
  let idx = 0;
  lineData.forEach((ld, li) => {
    const y = -height / 2 + li * lh + (lh - (asc + desc)) / 2 + asc;
    const x0 = s.align === 'left' ? -width / 2 : s.align === 'right' ? width / 2 - ld.width : -ld.width / 2;
    // reading order index: for rtl lines, rightmost first
    const order = ld.items.map((_, j) => j);
    if (ld.rtl) order.reverse();
    const readIdx: number[] = new Array(ld.items.length);
    for (const j of order) {
      const sp = /^\s+$/.test(ld.items[j].ch);
      readIdx[j] = sp ? idx : idx++;
    }
    ld.items.forEach((it, j) => {
      glyphs.push({ ch: it.ch, x: x0 + it.x, y, w: it.w, vj: j, n: ld.items.length, idx: readIdx[j], space: /^\s+$/.test(it.ch) });
    });
  });
  const lay: Layout = { glyphs, width, height, asc, desc, count: Math.max(1, idx) };
  if (layoutCache.size > 500) layoutCache.clear();
  layoutCache.set(key, lay);
  return lay;
}

/** fx timing for a cue at time t; returns null when cue is not visible */
export function cueFx(cue: Cue, t: number) {
  if (t < cue.start || t > cue.end) return null;
  const dur = Math.max(0.001, cue.end - cue.start);
  let inD = cue.fxIn.type === 'none' ? 0 : Math.max(0, cue.fxIn.duration);
  let outD = cue.fxOut.type === 'none' ? 0 : Math.max(0, cue.fxOut.duration);
  if (inD + outD > dur) {
    const r = dur / (inD + outD);
    inD *= r;
    outD *= r;
  }
  const vIn = inD > 0 ? clamp((t - cue.start) / inD) : 1;
  const vOut = outD > 0 ? clamp((cue.end - t) / outD) : 1;
  return { vIn, vOut };
}

const layers = new Map<string, OffscreenCanvas>();
function getLayer(w: number, h: number, name = 'main'): OffscreenCanvas {
  const key = `${name}:${w}x${h}`;
  let c = layers.get(key);
  if (!c) {
    c = new OffscreenCanvas(w, h);
    layers.set(key, c);
  }
  return c;
}

function hexToRgba(hex: string, a: number): string {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

interface ActiveFx {
  def: ReturnType<typeof effectById.get>;
  v: number;
  ph: Phase;
}

/**
 * Render all visible cues at time t.
 * ctx's canvas must be W*k by H*k pixels. Canvas is not cleared here.
 */
export function renderFrame(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, k: number, t: number, cues: Cue[]) {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  for (const cue of cues) {
    const f = cueFx(cue, t);
    if (!f || !cue.text.trim()) continue;
    const active: ActiveFx[] = [];
    if (f.vIn < 1) active.push({ def: effectById.get(cue.fxIn.type), v: f.vIn, ph: 'in' });
    if (f.vOut < 1) active.push({ def: effectById.get(cue.fxOut.type), v: f.vOut, ph: 'out' });
    drawCue(ctx, k, cw, ch, cue, active, f);
  }
}

function drawCue(
  M: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  k: number,
  cw: number,
  chh: number,
  cue: Cue,
  active: ActiveFx[],
  f: { vIn: number; vOut: number },
) {
  const s = cue.style;
  const tf = cue.tf;
  const lay = getLayout(cue);
  const c: FxContext = { size: s.size, count: lay.count };
  const L: LayerFx = freshLayer();
  for (const a of active) a.def?.layer?.(a.v, a.ph, c, L);
  if (L.alpha <= 0.001 && !hasDust(cue, f)) return;

  const sc = tf.scale * L.scale;
  const px = k * sc; // device px per block unit
  const layer = getLayer(cw, chh);
  const X = layer.getContext('2d')!;
  X.setTransform(1, 0, 0, 1, 0, 0);
  X.globalCompositeOperation = 'source-over';
  X.globalAlpha = 1;
  X.filter = 'none';
  X.clearRect(0, 0, cw, chh);
  X.setTransform(k, 0, 0, k, 0, 0);
  X.translate(tf.x + L.dx, tf.y + L.dy);
  X.rotate((tf.rotation * Math.PI) / 180);
  X.scale(sc, sc);
  X.font = fontString(s.font, s.weight, s.italic, s.size);
  (X as any).letterSpacing = '0px';
  X.textBaseline = 'alphabetic';
  X.textAlign = 'left';
  X.lineJoin = 'round';
  X.miterLimit = 2;

  let fill: string | CanvasGradient = s.color;
  if (s.fillType === 'gradient') {
    const g = X.createLinearGradient(0, -lay.asc * 0.8, 0, lay.desc * 0.6);
    g.addColorStop(0, s.color);
    g.addColorStop(1, s.color2);
    fill = g;
  }

  // per-glyph state
  const states: GlyphFx[] = lay.glyphs.map((g) => {
    const gf = freshGlyph();
    for (const a of active) a.def?.glyph?.(a.v, g.idx, a.ph, c, gf);
    return gf;
  });
  const extra = L.extraSpacing;
  const spacingOffset = (g: Glyph) => {
    if (!extra) return 0;
    if (s.align === 'left') return g.vj * extra;
    if (s.align === 'right') return (g.vj - (g.n - 1)) * extra;
    return (g.vj - (g.n - 1) / 2) * extra;
  };

  const drawPass = (stroke: boolean) => {
    for (let i = 0; i < lay.glyphs.length; i++) {
      const g = lay.glyphs[i];
      if (g.space) continue;
      const st = states[i];
      if (st.alpha <= 0.002) continue;
      X.save();
      X.translate(g.x + g.w / 2 + spacingOffset(g) + st.dx, g.y + st.dy);
      if (st.scale !== 1 || st.rot) {
        X.translate(0, -s.size * 0.35);
        X.rotate(st.rot);
        X.scale(st.scale, st.scale);
        X.translate(0, s.size * 0.35);
      }
      X.globalAlpha = clamp(st.alpha);
      X.filter = st.blur > 0.05 ? `blur(${(st.blur * px).toFixed(2)}px)` : 'none';
      if (stroke) {
        X.lineWidth = s.strokeWidth * 2;
        X.strokeStyle = s.strokeColor;
        X.strokeText(g.ch, -g.w / 2, 0);
      } else {
        X.fillStyle = fill;
        X.fillText(g.ch, -g.w / 2, 0);
      }
      X.restore();
    }
  };
  if (s.strokeWidth > 0) drawPass(true);
  drawPass(false);

  const bw = lay.width + Math.abs(extra) * 40;
  const bh = lay.height;
  // soft-edged wipe
  if (L.wipe !== null) {
    X.save();
    X.globalCompositeOperation = 'destination-in';
    X.filter = 'none';
    const soft = Math.max(s.size * 1.5, bw * 0.15);
    const edge = -bw / 2 - soft + (bw + soft * 2) * L.wipe;
    const g = X.createLinearGradient(edge - soft, 0, edge, 0);
    if (L.wipeDir === 1) {
      g.addColorStop(0, 'rgba(0,0,0,1)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
    } else {
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
    }
    X.fillStyle = g;
    X.fillRect(-bw, -bh * 2, bw * 2, bh * 4);
    X.restore();
  }

  // light sweep: highlight = letters masked by a moving diagonal band, added with a soft bloom
  let hl: OffscreenCanvas | null = null;
  if (L.sweep !== null) {
    hl = getLayer(cw, chh, 'hl');
    const Hc = hl.getContext('2d')!;
    Hc.setTransform(1, 0, 0, 1, 0, 0);
    Hc.globalCompositeOperation = 'source-over';
    Hc.filter = 'none';
    Hc.clearRect(0, 0, cw, chh);
    Hc.drawImage(layer, 0, 0);
    Hc.globalCompositeOperation = 'source-in';
    Hc.setTransform(X.getTransform());
    const band = Math.max(s.size * 1.1, bw * 0.12);
    const cx = -bw / 2 - band + (bw + band * 2) * L.sweep;
    Hc.translate(cx, 0);
    Hc.transform(1, 0, -0.35, 1, 0, 0);
    const g = Hc.createLinearGradient(-band, 0, band, 0);
    g.addColorStop(0, 'rgba(255,244,214,0)');
    g.addColorStop(0.4, 'rgba(255,244,214,0.5)');
    g.addColorStop(0.5, 'rgba(255,255,255,1)');
    g.addColorStop(0.6, 'rgba(255,244,214,0.5)');
    g.addColorStop(1, 'rgba(255,244,214,0)');
    Hc.fillStyle = g;
    Hc.fillRect(-band, -bh * 2, band * 2, bh * 4);
  }

  // ---- composite to main ----
  const OFF = cw + 64;
  const baseFilter = L.blur > 0.05 ? `blur(${(L.blur * px).toFixed(2)}px)` : 'none';
  const a = clamp(L.alpha * s.opacity);
  if (a > 0.001) {
    M.save();
    M.setTransform(1, 0, 0, 1, 0, 0);
    M.globalAlpha = a;
    M.filter = baseFilter;
    if (s.glow > 0) {
      M.shadowColor = s.glowColor;
      M.shadowBlur = s.glow * px;
      M.shadowOffsetX = -OFF;
      M.shadowOffsetY = 0;
      M.drawImage(layer, OFF, 0);
      if (s.glow > 30) M.drawImage(layer, OFF, 0);
    }
    if (s.shadowOpacity > 0) {
      M.shadowColor = hexToRgba(s.shadowColor, s.shadowOpacity);
      M.shadowBlur = s.shadowBlur * k * tf.scale;
      M.shadowOffsetX = s.shadowX * k * tf.scale - OFF;
      M.shadowOffsetY = s.shadowY * k * tf.scale;
      M.drawImage(layer, OFF, 0);
    }
    M.shadowColor = 'transparent';
    M.shadowBlur = 0;
    M.shadowOffsetX = 0;
    M.shadowOffsetY = 0;
    M.drawImage(layer, 0, 0);
    if (hl) {
      M.globalCompositeOperation = 'lighter';
      M.filter = 'none';
      M.globalAlpha = a;
      M.drawImage(hl, 0, 0);
      M.filter = `blur(${(s.size * 0.08 * px).toFixed(2)}px)`;
      M.drawImage(hl, 0, 0);
      M.filter = `blur(${(s.size * 0.3 * px).toFixed(2)}px)`;
      M.drawImage(hl, 0, 0);
      M.globalCompositeOperation = 'source-over';
    }
    if (L.bloom > 0.01) {
      M.globalCompositeOperation = 'lighter';
      M.globalAlpha = clamp(a * L.bloom);
      M.filter = `blur(${(s.size * 0.12 * px).toFixed(2)}px)`;
      M.drawImage(layer, 0, 0);
      M.filter = `blur(${(s.size * 0.4 * px).toFixed(2)}px)`;
      M.drawImage(layer, 0, 0);
    }
    M.restore();
  }

  // ---- particles ----
  if (hasDust(cue, f)) {
    M.save();
    M.setTransform(k, 0, 0, k, 0, 0);
    M.translate(tf.x, tf.y);
    M.rotate((tf.rotation * Math.PI) / 180);
    M.scale(tf.scale, tf.scale);
    if (f.vIn < 1 && (cue.fxIn.dust || cue.fxIn.type === 'dust')) drawDust(M, cue, lay, 'in', f.vIn);
    if (f.vOut < 1 && (cue.fxOut.dust || cue.fxOut.type === 'dust')) drawDust(M, cue, lay, 'out', 1 - f.vOut);
    M.restore();
  }
}

function hasDust(cue: Cue, f: { vIn: number; vOut: number }) {
  return (f.vIn < 1 && (cue.fxIn.dust || cue.fxIn.type === 'dust')) || (f.vOut < 1 && (cue.fxOut.dust || cue.fxOut.type === 'dust'));
}

/** p: progress of the phase 0..1 */
function drawDust(M: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, cue: Cue, lay: Layout, ph: Phase, p: number) {
  const rnd = mulberry32(hashStr(cue.id + ph));
  const dir = (ph === 'in' ? cue.fxIn : cue.fxOut).dustDir || 'up';
  const size = cue.style.size;
  const n = Math.round(clamp((lay.width / size) * 7, 28, 140));
  const color = cue.dustColor || '#fff1cf';
  const bw = lay.width;
  const bh = lay.height;
  M.globalCompositeOperation = 'source-over';
  for (let i = 0; i < n; i++) {
    const u = rnd();
    const w = rnd();
    const birth = rnd() * 0.6;
    const life = 0.3 + rnd() * 0.45;
    let r = size * (0.016 + rnd() * rnd() * 0.055);
    const spread = (rnd() - 0.5) * size * (ph === 'out' ? 0.9 : 0.5); // sideways wobble
    const dist = (0.25 + rnd()) * size * (ph === 'out' ? 1.4 : 0.6); // travel along the chosen direction
    const star = rnd() < 0.14;
    const tw = rnd() * Math.PI * 2;
    const local = (p - birth) / life;
    if (local <= 0 || local >= 1) continue;
    const e = 1 - Math.pow(1 - local, 2);
    // receding particles start in a wider halo around the text and sink towards its centre
    const halo = dir === 'backward' ? 1.5 : 1;
    const bx = (-bw / 2 - size * 0.3 + u * (bw + size * 0.6)) * halo;
    const by = (ph === 'out' ? -bh / 2 + w * bh : -bh / 2 - size * 0.3 + w * (bh + size * 0.6)) * (dir === 'backward' ? 2.2 : 1);
    let dx = 0,
      dy = 0;
    if (dir === 'up') (dx = spread), (dy = -dist);
    else if (dir === 'down') (dx = spread), (dy = dist);
    else if (dir === 'left') (dx = -dist * 1.5), (dy = spread);
    else if (dir === 'right') (dx = dist * 1.5), (dy = spread);
    else {
      // away from (or towards) the centre of the text
      const len = Math.hypot(bx, by * 1.6) || 1;
      const ox = bx / len;
      const oy = (by * 1.6) / len;
      const k = dir === 'backward' ? -Math.min(dist * 0.8, len * 0.9) : dist * (dir === 'forward' ? 1.6 : 1.3);
      dx = ox * k + oy * spread * 0.3;
      dy = oy * k - ox * spread * 0.3;
      if (dir === 'forward') r *= 1 + 2.2 * e; // flying towards the viewer: grows
      if (dir === 'backward') r *= 1.5 - 0.9 * e; // receding into the distance: shrinks
    }
    const x = bx + dx * e;
    const y = by + dy * e;
    const alpha = Math.sin(Math.PI * local) * (0.55 + 0.45 * Math.sin(tw + local * 9));
    if (alpha <= 0.01) continue;
    M.globalAlpha = clamp(alpha);
    const g = M.createRadialGradient(x, y, 0, x, y, r * 3);
    g.addColorStop(0, color);
    g.addColorStop(0.25, hexToRgba(color, 0.55));
    g.addColorStop(1, hexToRgba(color, 0));
    M.fillStyle = g;
    M.beginPath();
    M.arc(x, y, r * 3, 0, Math.PI * 2);
    M.fill();
    if (star) {
      const L2 = r * 9 * (0.6 + 0.4 * Math.sin(tw + local * 6));
      const sg = M.createLinearGradient(x - L2, y, x + L2, y);
      sg.addColorStop(0, hexToRgba(color, 0));
      sg.addColorStop(0.5, hexToRgba('#ffffff', 0.9));
      sg.addColorStop(1, hexToRgba(color, 0));
      M.fillStyle = sg;
      M.fillRect(x - L2, y - r * 0.18, L2 * 2, r * 0.36);
      const vg = M.createLinearGradient(x, y - L2, x, y + L2);
      vg.addColorStop(0, hexToRgba(color, 0));
      vg.addColorStop(0.5, hexToRgba('#ffffff', 0.9));
      vg.addColorStop(1, hexToRgba(color, 0));
      M.fillStyle = vg;
      M.fillRect(x - r * 0.18, y - L2, r * 0.36, L2 * 2);
    }
  }
  M.globalAlpha = 1;
}

/** cue box corners etc for hit testing (block units before scale) */
export function cueBox(cue: Cue) {
  const lay = getLayout(cue);
  return { w: lay.width, h: lay.height };
}

export { W, H };
