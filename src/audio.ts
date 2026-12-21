// Audio decoding, waveform peaks and rough lyric auto-timing.

export interface Peaks {
  perSec: number;
  min: Float32Array;
  max: Float32Array;
  duration: number;
}

export async function decodeAudio(file: Blob): Promise<AudioBuffer> {
  const buf = await file.arrayBuffer();
  const Ctx = window.AudioContext || (window as any).webkitAudioContext;
  const ac: AudioContext = new Ctx();
  try {
    return await ac.decodeAudioData(buf);
  } finally {
    ac.close();
  }
}

export function computePeaks(ab: AudioBuffer, perSec = 200): Peaks {
  const n = Math.ceil(ab.duration * perSec);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  const chs = Array.from({ length: ab.numberOfChannels }, (_, i) => ab.getChannelData(i));
  const step = ab.sampleRate / perSec;
  for (let i = 0; i < n; i++) {
    let lo = 1,
      hi = -1;
    const s0 = Math.floor(i * step);
    const s1 = Math.min(chs[0].length, Math.floor((i + 1) * step));
    for (let s = s0; s < s1; s += 2) {
      let v = 0;
      for (const c of chs) v += c[s];
      v /= chs.length;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[i] = lo > hi ? 0 : lo;
    max[i] = lo > hi ? 0 : hi;
  }
  return { perSec, min, max, duration: ab.duration };
}

// ---------------- vocal activity -----------------
class Biquad {
  b0 = 0; b1 = 0; b2 = 0; a1 = 0; a2 = 0;
  x1 = 0; x2 = 0; y1 = 0; y2 = 0;
  constructor(type: 'lp' | 'hp', f: number, sr: number, q = 0.707) {
    const w = (2 * Math.PI * f) / sr;
    const alpha = Math.sin(w) / (2 * q);
    const cw = Math.cos(w);
    const a0 = 1 + alpha;
    if (type === 'lp') {
      this.b0 = (1 - cw) / 2 / a0;
      this.b1 = (1 - cw) / a0;
      this.b2 = (1 - cw) / 2 / a0;
    } else {
      this.b0 = (1 + cw) / 2 / a0;
      this.b1 = -(1 + cw) / a0;
      this.b2 = (1 + cw) / 2 / a0;
    }
    this.a1 = (-2 * cw) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  run(x: number) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

export interface Segment {
  start: number;
  end: number;
}

const HOP = 0.01; // 10ms frames

/** Returns a smoothed "vocal-likeness" envelope, one value per 10ms. */
export function vocalEnvelope(ab: AudioBuffer): Float32Array {
  const sr = ab.sampleRate;
  const L = ab.getChannelData(0);
  const R = ab.numberOfChannels > 1 ? ab.getChannelData(1) : null;
  const hop = Math.round(sr * HOP);
  const frames = Math.floor(L.length / hop);
  const mid = new Float32Array(frames);
  const side = new Float32Array(frames);
  const fm = [new Biquad('hp', 180, sr), new Biquad('lp', 3800, sr), new Biquad('hp', 180, sr), new Biquad('lp', 3800, sr)];
  const fs = [new Biquad('hp', 180, sr), new Biquad('lp', 3800, sr), new Biquad('hp', 180, sr), new Biquad('lp', 3800, sr)];
  for (let f = 0; f < frames; f++) {
    let em = 0, es = 0;
    const o = f * hop;
    for (let s = 0; s < hop; s++) {
      const l = L[o + s];
      const r = R ? R[o + s] : l;
      let m = (l + r) * 0.5;
      let d = (l - r) * 0.5;
      m = fm[3].run(fm[2].run(fm[1].run(fm[0].run(m))));
      d = fs[3].run(fs[2].run(fs[1].run(fs[0].run(d))));
      em += m * m;
      es += d * d;
    }
    mid[f] = Math.sqrt(em / hop);
    side[f] = Math.sqrt(es / hop);
  }
  // vocals usually sit in the centre: subtract part of side energy (karaoke trick)
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const v = Math.max(0, mid[f] - 0.85 * side[f]);
    env[f] = Math.log10(1e-5 + v);
  }
  // smooth ~150ms
  const win = 15;
  const out = new Float32Array(frames);
  let acc = 0;
  for (let f = 0; f < frames; f++) {
    acc += env[f];
    if (f >= win) acc -= env[f - win];
    out[Math.max(0, f - (win >> 1))] = acc / Math.min(f + 1, win);
  }
  return out;
}

function percentile(arr: Float32Array, p: number) {
  const a = Array.from(arr).sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.floor(p * a.length)))];
}

export function detectSegments(env: Float32Array, from: number, to: number, sensitivity = 0.5): Segment[] {
  const f0 = Math.max(0, Math.floor(from / HOP));
  const f1 = Math.min(env.length, Math.ceil(to / HOP));
  const part = env.subarray(f0, f1);
  if (!part.length) return [];
  const lo = percentile(part, 0.15);
  const hi = percentile(part, 0.95);
  const thr = lo + (hi - lo) * (0.25 + (1 - sensitivity) * 0.4);
  let segs: Segment[] = [];
  let st = -1;
  for (let i = 0; i < part.length; i++) {
    const on = part[i] > thr;
    if (on && st < 0) st = i;
    if ((!on || i === part.length - 1) && st >= 0) {
      segs.push({ start: (f0 + st) * HOP, end: (f0 + i) * HOP });
      st = -1;
    }
  }
  // merge tiny gaps, drop tiny blips
  const merged: Segment[] = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && s.start - last.end < 0.18) last.end = s.end;
    else merged.push({ ...s });
  }
  segs = merged.filter((s) => s.end - s.start >= 0.22);
  return segs;
}

/** Weight of a lyric line (rough singing length). */
function lineWeight(line: string) {
  const seg = (Intl as any).Segmenter ? new (Intl as any).Segmenter(undefined, { granularity: 'grapheme' }) : null;
  const n = seg ? Array.from(seg.segment(line.replace(/\s+/g, ''))).length : line.replace(/\s+/g, '').length;
  return 3 + n;
}

/** Assign lyric lines to detected vocal segments in order. Returns [start, end] per line. */
export function alignLines(lines: string[], segsIn: Segment[], from: number, to: number): { start: number; end: number }[] {
  const N = lines.length;
  if (!N) return [];
  let segs = segsIn.map((s) => ({ ...s }));
  if (!segs.length) segs = [{ start: from, end: to }];
  // ensure there are at least N segments by splitting the longest ones
  while (segs.length < N) {
    let li = 0;
    for (let i = 1; i < segs.length; i++) if (segs[i].end - segs[i].start > segs[li].end - segs[li].start) li = i;
    const s = segs[li];
    const m = (s.start + s.end) / 2;
    segs.splice(li, 1, { start: s.start, end: m - 0.05 }, { start: m + 0.05, end: s.end });
  }
  const S = segs.length;
  const weights = lines.map(lineWeight);
  const wsum = weights.reduce((a, b) => a + b, 0);
  const active = segs.reduce((a, s) => a + (s.end - s.start), 0);
  const target = weights.map((w) => (active * w) / wsum);
  const gapBefore = segs.map((s, i) => (i === 0 ? 3 : s.start - segs[i - 1].end));
  const maxSpan = Math.max(4, Math.ceil((S / N) * 4));
  const activeIn = (a: number, b: number) => {
    let t = 0;
    for (let i = a; i <= b; i++) t += segs[i].end - segs[i].start;
    return t;
  };
  const INF = 1e18;
  // dp[j][b] = min cost for first j lines ending exactly at segment b-1 (b segments used)
  const dp: Float64Array[] = Array.from({ length: N + 1 }, () => new Float64Array(S + 1).fill(INF));
  const bt: Int32Array[] = Array.from({ length: N + 1 }, () => new Int32Array(S + 1).fill(-1));
  dp[0][0] = 0;
  for (let j = 1; j <= N; j++) {
    for (let b = j; b <= S - (N - j); b++) {
      for (let a = Math.max(j - 1, b - maxSpan); a < b; a++) {
        const prev = dp[j - 1][a];
        if (prev >= INF) continue;
        const d = activeIn(a, b - 1);
        const r = Math.log((d + 0.2) / (target[j - 1] + 0.2));
        const gapBonus = Math.min(gapBefore[a], 2.5) * 0.35;
        const cost = prev + r * r - gapBonus;
        if (cost < dp[j][b]) {
          dp[j][b] = cost;
          bt[j][b] = a;
        }
      }
    }
  }
  // backtrack (all segments must be used)
  const ranges: [number, number][] = [];
  let b = S;
  for (let j = N; j >= 1; j--) {
    const a = bt[j][b];
    if (a < 0) break;
    ranges.unshift([a, b - 1]);
    b = a;
  }
  if (ranges.length !== N) {
    // fallback: proportional spread
    const out: { start: number; end: number }[] = [];
    let t = from;
    const span = to - from;
    for (const w of weights) {
      const d = (span * w) / wsum;
      out.push({ start: t, end: t + d * 0.92 });
      t += d;
    }
    return out;
  }
  const out = ranges.map(([a, z]) => ({ start: Math.max(0, segs[a].start - 0.08), end: segs[z].end + 0.3 }));
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i].end > out[i + 1].start - 0.04) out[i].end = Math.max(out[i].start + 0.3, out[i + 1].start - 0.04);
  }
  for (const o of out) if (o.end - o.start < 0.8) o.end = o.start + 0.8;
  return out;
}
