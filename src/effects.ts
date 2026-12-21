// Elegant in/out effects. Each effect describes how a cue looks at visibility v (0 hidden .. 1 fully shown).
import { clamp } from './state';

export type Phase = 'in' | 'out';

export interface GlyphFx {
  alpha: number;
  dx: number;
  dy: number;
  scale: number;
  blur: number; // in 4K px
  rot: number; // radians
}

export interface LayerFx {
  alpha: number;
  blur: number; // 4K px
  scale: number;
  dx: number;
  dy: number;
  extraSpacing: number; // additional letter spacing in 4K px
  sweep: number | null; // position 0..1 of light band, null = none
  wipe: number | null; // 0..1 progress of the soft edge moving left to right, null = none
  wipeDir: 1 | -1; // 1 = reveal (left part visible), -1 = hide (left part hidden)
  bloom: number; // 0..1 extra glow
}

export interface FxContext {
  size: number; // font size
  count: number; // glyph count
}

export interface EffectDef {
  id: string;
  name: string;
  layer?: (v: number, ph: Phase, c: FxContext, L: LayerFx) => void;
  glyph?: (v: number, i: number, ph: Phase, c: FxContext, g: GlyphFx) => void;
}

export const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
export const easeInCubic = (t: number) => t * t * t;
export const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const easeOutQuint = (t: number) => 1 - Math.pow(1 - t, 5);
export const easeInOutSine = (t: number) => -(Math.cos(Math.PI * t) - 1) / 2;

/** eased visibility, symmetric for in/out */
const ev = (v: number, ph: Phase) => (ph === 'in' ? easeOutCubic(v) : 1 - easeInCubic(1 - v));

/** per-letter local visibility, letters start in reading order for both phases */
export function stagger(v: number, i: number, n: number, ph: Phase, spread = 0.65): number {
  const order = n <= 1 ? 0 : i / (n - 1);
  if (ph === 'in') return clamp((v - spread * order) / (1 - spread));
  const q = 1 - v;
  return 1 - clamp((q - spread * order) / (1 - spread));
}

export const EFFECTS: EffectDef[] = [
  { id: 'none', name: 'ไม่มี (ตัดทันที)' },
  {
    id: 'fade',
    name: 'จางเข้า/ออก นุ่มนวล',
    layer: (v, ph, c, L) => {
      L.alpha *= easeInOutSine(v);
    },
  },
  {
    id: 'dust',
    name: 'จางพร้อมละอองบางเบา',
    layer: (v, ph, c, L) => {
      L.alpha *= easeInOutSine(v);
      L.blur += (1 - ev(v, ph)) * c.size * 0.04;
    },
  },
  {
    id: 'blurReveal',
    name: 'Blur reveal เบลอสู่คมชัด',
    layer: (v, ph, c, L) => {
      const e = ev(v, ph);
      L.alpha *= clamp(e * 1.4);
      L.blur += (1 - e) * c.size * 0.35;
      L.scale *= 1 + (1 - e) * 0.04;
    },
  },
  {
    id: 'lightSweep',
    name: 'แสงวิ่งผ่านตัวอักษร',
    layer: (v, ph, c, L) => {
      const e = ev(v, ph);
      L.alpha *= ph === 'in' ? clamp(v * 2.2) : clamp((v - 0.15) * 1.6);
      L.blur += (1 - clamp(e * 1.6)) * c.size * 0.08;
      L.sweep = ph === 'in' ? easeInOutSine(v) : easeInOutSine(1 - v);
    },
  },
  {
    id: 'softLetters',
    name: 'เผยทีละตัวอย่างนุ่มนวล',
    glyph: (v, i, ph, c, g) => {
      const lv = easeInOutSine(stagger(v, i, c.count, ph));
      g.alpha *= lv;
      g.blur += (1 - lv) * c.size * 0.12;
    },
  },
  {
    id: 'floatLetters',
    name: 'ตัวอักษรค่อยๆ ลอยเข้า',
    glyph: (v, i, ph, c, g) => {
      const lv = stagger(v, i, c.count, ph, 0.6);
      const e = ph === 'in' ? easeOutQuint(lv) : 1 - easeInCubic(1 - lv);
      g.alpha *= clamp(e * 1.2);
      g.dy += (ph === 'in' ? 1 : -1) * (1 - e) * c.size * 0.55;
      g.blur += (1 - e) * c.size * 0.05;
    },
  },
  {
    id: 'trackingIn',
    name: 'ระยะตัวอักษรค่อยๆ คลายออก',
    layer: (v, ph, c, L) => {
      const e = ph === 'in' ? easeOutQuint(v) : easeInOutCubic(v);
      L.alpha *= clamp(e * 1.3);
      // in: starts tight and relaxes to normal. out: keeps relaxing wider while fading.
      L.extraSpacing += ph === 'in' ? -(1 - e) * c.size * 0.32 : (1 - e) * c.size * 0.45;
      L.blur += (1 - e) * c.size * 0.06;
    },
  },
  {
    id: 'trackingOut',
    name: 'ตัวอักษรรวมตัวจากระยะกว้าง',
    layer: (v, ph, c, L) => {
      const e = ph === 'in' ? easeOutQuint(v) : easeInOutCubic(v);
      L.alpha *= clamp(e * 1.3);
      L.extraSpacing += ph === 'in' ? (1 - e) * c.size * 0.5 : -(1 - e) * c.size * 0.25;
      L.blur += (1 - e) * c.size * 0.08;
    },
  },
  {
    id: 'rise',
    name: 'ลอยขึ้นอย่างสง่า',
    layer: (v, ph, c, L) => {
      const e = ev(v, ph);
      L.alpha *= e;
      L.dy += (ph === 'in' ? 1 : -1) * (1 - e) * c.size * 0.4;
      L.blur += (1 - e) * c.size * 0.06;
    },
  },
  {
    id: 'zoomSoft',
    name: 'ซูมนุ่ม (ภาพยนตร์)',
    layer: (v, ph, c, L) => {
      const e = ev(v, ph);
      L.alpha *= e;
      L.scale *= ph === 'in' ? 1 + (1 - e) * 0.18 : 1 - (1 - e) * 0.08;
      L.blur += (1 - e) * c.size * 0.12;
    },
  },
  {
    id: 'wipe',
    name: 'เผยจากซ้ายด้วยขอบนุ่ม',
    layer: (v, ph, c, L) => {
      if (ph === 'in') {
        L.wipe = easeInOutSine(v);
        L.wipeDir = 1;
      } else {
        L.wipe = easeInOutSine(1 - v);
        L.wipeDir = -1;
      }
    },
  },
  {
    id: 'glowBloom',
    name: 'เรืองแสงแล้วสงบลง',
    layer: (v, ph, c, L) => {
      const e = ev(v, ph);
      L.alpha *= clamp(e * 1.5);
      L.bloom = Math.max(L.bloom, Math.sin(Math.PI * clamp(v * 0.999)) * 0.9 + (1 - e) * 0.3);
      L.blur += (1 - e) * c.size * 0.1;
    },
  },
  {
    id: 'letterGlint',
    name: 'ประกายทีละตัว',
    glyph: (v, i, ph, c, g) => {
      const lv = stagger(v, i, c.count, ph, 0.7);
      const e = easeInOutSine(lv);
      g.alpha *= e;
      g.scale *= 1 + Math.sin(Math.PI * lv) * 0.12;
      g.blur += (1 - e) * c.size * 0.05;
    },
  },
];

export const effectById = new Map(EFFECTS.map((e) => [e.id, e]));

export const freshLayer = (): LayerFx => ({
  alpha: 1,
  blur: 0,
  scale: 1,
  dx: 0,
  dy: 0,
  extraSpacing: 0,
  sweep: null,
  wipe: null,
  wipeDir: 1,
  bloom: 0,
});

export const freshGlyph = (): GlyphFx => ({ alpha: 1, dx: 0, dy: 0, scale: 1, blur: 0, rot: 0 });

// ----- deterministic randomness for particles -----
export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
