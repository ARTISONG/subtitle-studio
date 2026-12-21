// Canvas timeline: ruler, waveform, cue blocks with drag/resize.
import { store, fmtTime, Cue, CUE_GAP } from './state';
import type { Peaks } from './audio';

interface Hooks {
  duration: () => number;
  time: () => number;
  seek: (t: number) => void;
  addCueAt: (t: number, side: 'before' | 'after') => void;
  playing: () => boolean;
  context: (cue: Cue | null, t: number, clientX: number, clientY: number) => void;
  onZoom: (pxPerSec: number) => void;
}

const RULER = 22;
const WAVE = 56;
const ROW = 46;
const SB = 9; // scrollbar height

export class Timeline {
  pxPerSec = 80;
  scroll = 0; // seconds at left edge
  peaks: Peaks | null = null;
  private ctx: CanvasRenderingContext2D;
  private drag: null | { mode: 'seek' | 'move' | 'l' | 'r' | 'pan' | 'sbar'; cue?: Cue; t0: number; s0: number; e0: number; x0?: number; moved?: boolean; lastX?: number; lastT?: number; vel?: number } = null;
  private fling = 0; // px per second of momentum after a pan
  private hoverCursor = 'default';

  constructor(private canvas: HTMLCanvasElement, private h: Hooks) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    canvas.addEventListener('mousedown', (e) => e.button === 1 && e.preventDefault()); // no browser autoscroll
    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const { x, y } = this.pos(e);
      const hit = y > RULER + WAVE ? this.hitCue(x, y) : null;
      if (hit) store.select(hit.cue.id);
      this.h.context(hit?.cue ?? null, Math.max(0, this.xToT(x)), e.clientX, e.clientY);
    });
    canvas.addEventListener('dblclick', (e) => {
      const { x, y } = this.pos(e);
      if (y < RULER + WAVE) return;
      const t = this.xToT(x);
      const hit = this.hitCue(x, y);
      if (hit) this.h.addCueAt(t, t < (hit.cue.start + hit.cue.end) / 2 ? 'before' : 'after');
      else this.h.addCueAt(t, 'after');
    });
    this.resize();
  }

  get height() {
    return RULER + WAVE + ROW + SB + 4;
  }

  /** total scrollable length in seconds */
  private span() {
    const lastEnd = store.project.cues.reduce((m, c) => Math.max(m, c.end), 0);
    return Math.max(this.h.duration(), lastEnd) + 2;
  }
  private viewW() {
    return this.canvas.getBoundingClientRect().width;
  }
  clampScroll() {
    const vis = this.viewW() / this.pxPerSec;
    this.scroll = Math.min(Math.max(-1, this.scroll), Math.max(-1, this.span() - vis));
  }
  /** zoom by a factor, keeping the playhead (or the view centre) still */
  zoom(f: number) {
    const w = this.viewW();
    const tp = this.h.time();
    const xp = this.tToX(tp);
    const ax = xp >= 0 && xp <= w ? xp : w / 2;
    const t = this.xToT(ax);
    this.pxPerSec = Math.min(1200, Math.max(1, this.pxPerSec * f));
    this.scroll = t - ax / this.pxPerSec;
    this.clampScroll();
    this.draw();
  }
  /** set an absolute zoom level, keeping the playhead (or view centre) still */
  setZoom(pps: number) {
    this.zoom(pps / this.pxPerSec);
  }
  private lastPps = -1;
  private sbGeom() {
    const w = this.viewW();
    const hh = this.canvas.height / (window.devicePixelRatio || 1);
    const total = this.span() + 1;
    const vis = w / this.pxPerSec;
    const tw = Math.max(30, Math.min(w, (vis / total) * w));
    const tx = ((this.scroll + 1) / Math.max(0.001, total - vis)) * (w - tw);
    return { y: hh - SB, tw, tx: Math.max(0, Math.min(w - tw, isFinite(tx) ? tx : 0)), w, total, vis };
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.draw();
  }

  fitAll() {
    const w = this.canvas.getBoundingClientRect().width;
    const d = Math.max(5, this.span() - 2);
    this.pxPerSec = Math.max(1, (w - 20) / d);
    this.scroll = 0;
    this.draw();
  }

  private pos(e: MouseEvent) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  xToT(x: number) {
    return this.scroll + x / this.pxPerSec;
  }
  tToX(t: number) {
    return (t - this.scroll) * this.pxPerSec;
  }

  private hitCue(x: number, y: number): { cue: Cue; mode: 'move' | 'l' | 'r' } | null {
    if (y < RULER + WAVE || y > RULER + WAVE + ROW) return null;
    const t = this.xToT(x);
    const cues = store.project.cues;
    for (let i = cues.length - 1; i >= 0; i--) {
      const c = cues[i];
      const x0 = this.tToX(c.start);
      const x1 = this.tToX(c.end);
      if (x >= x0 - 4 && x <= x1 + 4) {
        const edge = Math.min(8, (x1 - x0) / 3);
        if (x - x0 < edge) return { cue: c, mode: 'l' };
        if (x1 - x < edge) return { cue: c, mode: 'r' };
        if (t >= c.start && t <= c.end) return { cue: c, mode: 'move' };
      }
    }
    return null;
  }

  private onWheel(e: WheelEvent) {
    e.preventDefault();
    const { x } = this.pos(e);
    if (e.ctrlKey || e.metaKey) {
      const t = this.xToT(x);
      this.pxPerSec = Math.min(1200, Math.max(3, this.pxPerSec * Math.exp(-e.deltaY * 0.002)));
      this.scroll = t - x / this.pxPerSec;
    } else {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      this.scroll += d / this.pxPerSec;
    }
    this.fling = 0;
    this.clampScroll();
    this.draw();
  }

  private onDown(e: PointerEvent) {
    const { x, y } = this.pos(e);
    this.canvas.setPointerCapture(e.pointerId);
    this.fling = 0;
    const g = this.sbGeom();
    if (y >= g.y - 2) {
      // scrollbar: drag the thumb, or click the track to jump there
      if (x < g.tx || x > g.tx + g.tw) {
        this.scroll = ((x - g.tw / 2) / Math.max(1, g.w - g.tw)) * (g.total - g.vis) - 1;
        this.clampScroll();
      }
      this.drag = { mode: 'sbar', t0: 0, s0: this.scroll, e0: 0, x0: x };
      this.draw();
      return;
    }
    const hit = e.button === 1 ? null : this.hitCue(x, y);
    if (!hit && (e.button === 1 || y < RULER || y > RULER + WAVE)) {
      // grab-hand panning on the ruler, the empty cue row, or with the middle button anywhere
      e.preventDefault();
      this.drag = { mode: 'pan', t0: 0, s0: this.scroll, e0: 0, x0: x, moved: false, lastX: x, lastT: performance.now(), vel: 0 };
      this.canvas.style.cursor = this.hoverCursor = 'grabbing';
      return;
    }
    if (hit) {
      store.select(hit.cue.id);
      this.drag = { mode: hit.mode, cue: hit.cue, t0: this.xToT(x), s0: hit.cue.start, e0: hit.cue.end };
    } else {
      this.drag = { mode: 'seek', t0: 0, s0: 0, e0: 0 };
      this.h.seek(Math.max(0, this.xToT(x)));
    }
  }

  private onMove(e: PointerEvent) {
    const { x, y } = this.pos(e);
    if (!this.drag) {
      const hit = this.hitCue(x, y);
      const g = this.sbGeom();
      const cur = hit ? (hit.mode === 'move' ? 'move' : 'ew-resize') : y >= g.y - 2 ? 'default' : y < RULER || y > RULER + WAVE ? 'grab' : 'text';
      if (cur !== this.hoverCursor) this.canvas.style.cursor = this.hoverCursor = cur;
      return;
    }
    if (this.drag.mode === 'pan') {
      const d = this.drag;
      if (Math.abs(x - d.x0!) > 3) d.moved = true;
      this.scroll = d.s0 - (x - d.x0!) / this.pxPerSec;
      this.clampScroll();
      const now = performance.now();
      const dt = Math.max(1, now - d.lastT!);
      d.vel = 0.7 * d.vel! + 0.3 * ((x - d.lastX!) / dt) * 1000;
      d.lastX = x;
      d.lastT = now;
      this.draw();
      return;
    }
    if (this.drag.mode === 'sbar') {
      const g = this.sbGeom();
      const d = this.drag;
      this.scroll = d.s0 + ((x - d.x0!) / Math.max(1, g.w - g.tw)) * (g.total - g.vis);
      this.clampScroll();
      this.draw();
      return;
    }
    const t = this.xToT(x);
    const d = this.drag;
    if (d.mode === 'seek') {
      this.h.seek(Math.max(0, t));
      return;
    }
    const c = d.cue!;
    const dt = t - d.t0;
    const snap = (v: number) => (e.altKey ? v : Math.round(v * 100) / 100);
    if (d.mode === 'move') {
      const len = d.e0 - d.s0;
      c.start = snap(Math.max(0, d.s0 + dt));
      c.end = c.start + len;
    } else if (d.mode === 'l') {
      c.start = snap(Math.min(d.e0 - 0.1, Math.max(0, d.s0 + dt)));
    } else {
      c.end = snap(Math.max(d.s0 + 0.1, d.e0 + dt));
    }
    if (e.shiftKey) this.clampToNeighbours(c, d.mode as "move" | "l" | "r");
    else this.pushNeighbours(c, d.mode as "move" | "l" | "r");
    store.emit('timing');
    this.draw();
  }

  private onUp(e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (d.mode === 'pan') {
      this.canvas.style.cursor = this.hoverCursor = 'grab';
      if (!d.moved && e.button !== 1) this.h.seek(Math.max(0, this.xToT(this.pos(e).x)));
      else if (performance.now() - d.lastT! < 80) this.fling = d.vel!; // throw it: keeps gliding
      return;
    }
    if (d.mode === 'sbar' || d.mode === 'seek') return this.draw();
    store.commit('timing');
  }

  /** Train-style collisions: the dragged block shoves its neighbours along and they stay where they were pushed. */
  private pushNeighbours(c: Cue, mode: 'move' | 'l' | 'r') {
    const GAP = CUE_GAP;
    const cues = store.project.cues; // kept sorted by start; pushing never changes order
    const i = cues.indexOf(c);
    if (i < 0) return;
    if (mode !== 'l') {
      let prevEnd = c.end;
      for (let j = i + 1; j < cues.length; j++) {
        const n = cues[j];
        const over = prevEnd + GAP - n.start;
        if (over <= 1e-6) break;
        n.start += over;
        n.end += over;
        this.kick(n, over);
        prevEnd = n.end;
      }
    }
    if (mode !== 'r') {
      let nextStart = c.start;
      for (let j = i - 1; j >= 0; j--) {
        const n = cues[j];
        const over = n.end - (nextStart - GAP);
        if (over <= 1e-6) break;
        n.start -= over;
        n.end -= over;
        this.kick(n, -over);
        nextStart = n.start;
      }
      // the start of the timeline is a buffer stop: if the train hits it, the whole chain stops there
      const first = cues[0];
      if (first && first.start < 0) {
        const fix = -first.start;
        for (let j = 0; j <= i; j++) {
          cues[j].start += fix;
          cues[j].end += fix;
          if (cues[j] !== c) this.kick(cues[j], fix);
        }
      }
    }
  }

  /** a freshly inserted block shoves its neighbours on the chosen side */
  insertPush(c: Cue, side: 'before' | 'after') {
    this.pushNeighbours(c, side === 'after' ? 'r' : 'l');
    this.kick(c, side === 'after' ? 0.15 : -0.15);
    this.draw();
  }

  /** Shift-drag: stop at the neighbours instead of pushing them (still never overlapping). */
  private clampToNeighbours(c: Cue, mode: 'move' | 'l' | 'r') {
    const cues = store.project.cues;
    const i = cues.indexOf(c);
    const prev = cues[i - 1];
    const next = cues[i + 1];
    const lo = prev ? prev.end + CUE_GAP : 0;
    const hi = next ? next.start - CUE_GAP : Infinity;
    if (mode === 'move') {
      const len = c.end - c.start;
      if (c.start < lo) (c.start = lo), (c.end = lo + len);
      if (c.end > hi) (c.end = hi), (c.start = hi - len);
      if (c.start < lo) (c.start = lo), (c.end = Math.min(hi, lo + len));
    } else if (mode === 'l') c.start = Math.max(lo, c.start);
    else c.end = Math.min(hi, c.end);
  }

  /** visual springs: pushed blocks lag a little and bounce into place like coupled train cars */
  private springs = new Map<string, { off: number; vel: number }>();
  private kick(c: Cue, dtSec: number) {
    const px = dtSec * this.pxPerSec;
    let sp = this.springs.get(c.id);
    if (!sp) {
      sp = { off: 0, vel: 0 };
      this.springs.set(c.id, sp);
      sp.vel += Math.sign(px) * 260; // first contact: a little knock
    }
    sp.off -= px;
    sp.off = Math.max(-40, Math.min(40, sp.off));
  }
  private lastTick = 0;
  /** advance spring animation; returns true while something is still moving */
  tick(): boolean {
    if (!this.springs.size && !this.fling) return false;
    const now = performance.now();
    const dt = Math.min(0.05, this.lastTick ? (now - this.lastTick) / 1000 : 0.016);
    this.lastTick = now;
    if (this.fling) {
      const before = this.scroll;
      this.scroll -= (this.fling * dt) / this.pxPerSec;
      this.clampScroll();
      this.fling *= Math.exp(-dt * 4);
      if (Math.abs(this.fling) < 15 || this.scroll === before) this.fling = 0;
    }
    for (const [id, sp] of this.springs) {
      const acc = -520 * sp.off - 26 * sp.vel;
      sp.vel += acc * dt;
      sp.off += sp.vel * dt;
      if (Math.abs(sp.off) < 0.2 && Math.abs(sp.vel) < 4 && !this.drag) this.springs.delete(id);
    }
    if (!this.springs.size && !this.fling) this.lastTick = 0;
    this.draw();
    return true;
  }

  follow() {
    const t = this.h.time();
    const w = this.canvas.getBoundingClientRect().width;
    const x = this.tToX(t);
    if (x > w * 0.9 || x < 0) this.scroll = t - (w * 0.1) / this.pxPerSec;
  }

  draw() {
    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.width / dpr;
    const hh = this.canvas.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hh);
    ctx.fillStyle = '#121216';
    ctx.fillRect(0, 0, w, hh);
    const dur = this.h.duration();
    if (this.pxPerSec !== this.lastPps) {
      this.lastPps = this.pxPerSec;
      this.h.onZoom(this.pxPerSec);
    }

    // ruler
    ctx.fillStyle = '#1a1a20';
    ctx.fillRect(0, 0, w, RULER);
    const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => s * this.pxPerSec >= 70) ?? 600;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = '#8a8578';
    ctx.strokeStyle = '#33323a';
    ctx.beginPath();
    const tStart = Math.floor(this.scroll / step) * step;
    for (let t = tStart; t < this.xToT(w); t += step) {
      const x = Math.round(this.tToX(t)) + 0.5;
      if (t < 0) continue;
      ctx.moveTo(x, RULER - 8);
      ctx.lineTo(x, hh);
      ctx.fillText(fmtTime(t, step < 1), x + 3, 13);
    }
    ctx.stroke();

    // out-of-range shade
    if (dur > 0) {
      const xe = this.tToX(dur);
      if (xe < w) {
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        ctx.fillRect(Math.max(0, xe), RULER, w, hh);
      }
    }

    // waveform
    const p = this.peaks;
    const mid = RULER + WAVE / 2;
    if (p) {
      ctx.fillStyle = '#6d5f3e';
      for (let x = 0; x < w; x++) {
        const t0 = this.xToT(x);
        const t1 = this.xToT(x + 1);
        const i0 = Math.max(0, Math.floor(t0 * p.perSec));
        const i1 = Math.min(p.max.length, Math.max(i0 + 1, Math.floor(t1 * p.perSec)));
        if (i0 >= p.max.length) break;
        let lo = 0,
          hi = 0;
        for (let i = i0; i < i1; i++) {
          if (p.min[i] < lo) lo = p.min[i];
          if (p.max[i] > hi) hi = p.max[i];
        }
        const a = Math.max(0.5, hi * (WAVE / 2 - 2));
        const b = Math.max(0.5, -lo * (WAVE / 2 - 2));
        ctx.fillRect(x, mid - a, 1, a + b);
      }
    } else {
      ctx.fillStyle = '#4a4a52';
      ctx.fillText('เปิดไฟล์วิดีโอหรือเสียงเพื่อดูคลื่นเสียง', 10, mid + 4);
    }

    // cues
    const y0 = RULER + WAVE + 2;
    ctx.font = '12px "Prompt", system-ui, sans-serif';
    for (const c of store.project.cues) {
      const so = this.springs.get(c.id)?.off ?? 0;
      const x0 = this.tToX(c.start) + so;
      const x1 = this.tToX(c.end) + so;
      if (x1 < 0 || x0 > w) continue;
      const sel = c.id === store.selectedId;
      const grd = ctx.createLinearGradient(0, y0, 0, y0 + ROW - 4);
      grd.addColorStop(0, sel ? '#e9c983' : '#3a3428');
      grd.addColorStop(1, sel ? '#b48d45' : '#2a261e');
      ctx.fillStyle = grd;
      roundRect(ctx, x0, y0, Math.max(2, x1 - x0), ROW - 4, 6);
      ctx.fill();
      ctx.strokeStyle = sel ? '#fff3d0' : '#6b5d3f';
      ctx.lineWidth = 1;
      ctx.stroke();
      // fade in/out markers
      const inW = c.fxIn.type === 'none' ? 0 : Math.min(c.fxIn.duration, (c.end - c.start) / 2) * this.pxPerSec;
      const outW = c.fxOut.type === 'none' ? 0 : Math.min(c.fxOut.duration, (c.end - c.start) / 2) * this.pxPerSec;
      ctx.fillStyle = sel ? 'rgba(80,50,0,0.25)' : 'rgba(233,201,131,0.15)';
      ctx.beginPath();
      ctx.moveTo(x0, y0 + ROW - 4);
      ctx.lineTo(x0 + inW, y0);
      ctx.lineTo(x0, y0);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(x1, y0 + ROW - 4);
      ctx.lineTo(x1 - outW, y0);
      ctx.lineTo(x1, y0);
      ctx.fill();
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0 + 4, y0, Math.max(0, x1 - x0 - 8), ROW - 4);
      ctx.clip();
      ctx.fillStyle = sel ? '#1b1408' : '#e8dcc0';
      ctx.fillText(c.text.replace(/\n/g, ' / '), x0 + 6, y0 + ROW / 2 + 2);
      ctx.restore();
    }

    // playhead
    const xp = this.tToX(this.h.time());
    ctx.strokeStyle = '#ffd98a';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xp, 0);
    ctx.lineTo(xp, hh);
    ctx.stroke();
    ctx.fillStyle = '#ffd98a';
    ctx.beginPath();
    ctx.moveTo(xp - 5, 0);
    ctx.lineTo(xp + 5, 0);
    ctx.lineTo(xp, 7);
    ctx.fill();

    // scrollbar
    const g = this.sbGeom();
    ctx.fillStyle = '#0c0c0f';
    ctx.fillRect(0, g.y, w, SB);
    ctx.fillStyle = this.drag?.mode === 'sbar' ? '#d9b66f' : '#5a5040';
    roundRect(ctx, g.tx + 1, g.y + 2, g.tw - 2, SB - 4, 3);
    ctx.fill();
    // playhead marker on the scrollbar
    const total = g.total;
    const mx = ((this.h.time() + 1) / total) * w;
    ctx.fillStyle = '#ffd98a';
    ctx.fillRect(mx, g.y + 1, 1.5, SB - 2);
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
