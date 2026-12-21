// Project data model, store with undo/redo and autosave.

export const W = 3840;
export const H = 2160;

export interface Style {
  font: string;
  weight: number;
  italic: boolean;
  size: number; // px in 4K space
  fillType: 'solid' | 'gradient';
  color: string;
  color2: string;
  opacity: number;
  strokeWidth: number;
  strokeColor: string;
  shadowColor: string;
  shadowOpacity: number;
  shadowBlur: number;
  shadowX: number;
  shadowY: number;
  glow: number;
  glowColor: string;
  letterSpacing: number; // px in 4K space
  lineHeight: number;
  align: 'left' | 'center' | 'right';
}

export interface Transform {
  x: number;
  y: number;
  rotation: number; // degrees
  scale: number;
}

export type DustDir = 'up' | 'down' | 'left' | 'right' | 'forward' | 'backward' | 'radial';

export interface FxSpec {
  type: string;
  duration: number; // seconds
  dust: boolean; // add delicate particles
  dustDir: DustDir; // which way the particles drift
}

export interface Cue {
  id: string;
  start: number;
  end: number;
  text: string;
  style: Style;
  tf: Transform;
  fxIn: FxSpec;
  fxOut: FxSpec;
  dustColor: string;
}

export interface Project {
  version: 1;
  cues: Cue[];
  fps: number;
  manualDuration: number; // used when no media loaded
  defaults: Pick<Cue, 'style' | 'tf' | 'fxIn' | 'fxOut' | 'dustColor'>;
}

export const defaultStyle = (): Style => ({
  font: 'Prompt',
  weight: 500,
  italic: false,
  size: 120,
  fillType: 'solid',
  color: '#ffffff',
  color2: '#d8b46a',
  opacity: 1,
  strokeWidth: 0,
  strokeColor: '#000000',
  shadowColor: '#000000',
  shadowOpacity: 0.55,
  shadowBlur: 24,
  shadowX: 0,
  shadowY: 6,
  glow: 0,
  glowColor: '#ffe7b0',
  letterSpacing: 2,
  lineHeight: 1.3,
  align: 'center',
});

export const defaultProject = (): Project => ({
  version: 1,
  cues: [],
  fps: 30,
  manualDuration: 60,
  defaults: {
    style: defaultStyle(),
    tf: { x: W / 2, y: H * 0.86, rotation: 0, scale: 1 },
    fxIn: { type: 'blurReveal', duration: 0.7, dust: false, dustDir: 'up' },
    fxOut: { type: 'fade', duration: 0.5, dust: false, dustDir: 'up' },
    dustColor: '#fff1cf',
  },
});

let idSeq = 0;
export const newId = () => `c${Date.now().toString(36)}${(idSeq++).toString(36)}`;

export function makeCue(p: Project, start: number, end: number, text: string): Cue {
  const d = structuredClone(p.defaults);
  return { id: newId(), start, end, text, ...d };
}

type Listener = (reason: string) => void;

const STORAGE_KEY = 'subtitle-studio-project-v1';

class Store {
  project: Project;
  selectedId: string | null = null;
  private listeners: Listener[] = [];
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private lastSnapshot: string;
  private commitTimer: number | undefined;

  constructor() {
    this.project = this.loadLocal() ?? defaultProject();
    this.lastSnapshot = JSON.stringify(this.project);
  }

  private loadLocal(): Project | null {
    try {
      const s = localStorage.getItem(STORAGE_KEY);
      if (!s) return null;
      return normalizeProject(JSON.parse(s));
    } catch {
      return null;
    }
  }

  on(fn: Listener) {
    this.listeners.push(fn);
  }

  emit(reason: string) {
    for (const l of this.listeners) l(reason);
  }

  get selected(): Cue | null {
    return this.project.cues.find((c) => c.id === this.selectedId) ?? null;
  }

  select(id: string | null) {
    this.selectedId = id;
    this.emit('select');
  }

  /** Record an undo point. Call after a mutation. Debounced so slider drags form one step. */
  commit(reason = 'change', immediate = false) {
    this.sortCues();
    this.emit(reason);
    clearTimeout(this.commitTimer);
    const doCommit = () => {
      const snap = JSON.stringify(this.project);
      if (snap === this.lastSnapshot) return;
      this.undoStack.push(this.lastSnapshot);
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack = [];
      this.lastSnapshot = snap;
      try {
        localStorage.setItem(STORAGE_KEY, snap);
      } catch {
        /* quota */
      }
    };
    if (immediate) doCommit();
    else this.commitTimer = window.setTimeout(doCommit, 350);
  }

  undo() {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(JSON.stringify(this.project));
    this.restore(prev);
  }

  redo() {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(JSON.stringify(this.project));
    this.restore(next);
  }

  private restore(snap: string) {
    this.project = JSON.parse(snap);
    this.lastSnapshot = snap;
    localStorage.setItem(STORAGE_KEY, snap);
    if (this.selectedId && !this.selected) this.selectedId = null;
    this.emit('load');
  }

  replaceProject(p: Project) {
    this.project = normalizeProject(p);
    this.selectedId = this.project.cues[0]?.id ?? null;
    this.commit('load', true);
  }

  sortCues() {
    this.project.cues.sort((a, b) => a.start - b.start);
    resolveOverlaps(this.project.cues);
  }
}

export function normalizeProject(p: any): Project {
  const base = defaultProject();
  const out: Project = { ...base, ...p, defaults: { ...base.defaults, ...(p?.defaults ?? {}) } };
  out.defaults.style = { ...defaultStyle(), ...out.defaults.style };
  out.cues = (p?.cues ?? []).map((c: any) => ({
    ...structuredClone(out.defaults),
    ...c,
    id: c.id ?? newId(),
    style: { ...defaultStyle(), ...(c.style ?? {}) },
    tf: { ...out.defaults.tf, ...(c.tf ?? {}) },
    fxIn: { ...out.defaults.fxIn, ...(c.fxIn ?? {}) },
    fxOut: { ...out.defaults.fxOut, ...(c.fxOut ?? {}) },
  }));
  return out;
}

export const CUE_GAP = 0.02;

/** Subtitle blocks may never overlap: any block that starts inside the previous one is pushed later. */
export function resolveOverlaps(cues: Cue[]) {
  for (let i = 1; i < cues.length; i++) {
    const prev = cues[i - 1];
    const c = cues[i];
    const over = prev.end + CUE_GAP - c.start;
    if (over > 1e-6) {
      c.start += over;
      c.end += over;
    }
  }
}

export const store = new Store();

// ---------- helpers ----------
export function getPath(obj: any, path: string): any {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

export function setPath(obj: any, path: string, value: any) {
  const ks = path.split('.');
  let o = obj;
  for (let i = 0; i < ks.length - 1; i++) o = o[ks[i]];
  o[ks[ks.length - 1]] = value;
}

export const clamp = (v: number, a = 0, b = 1) => (v < a ? a : v > b ? b : v);

export function fmtTime(t: number, withMs = true): string {
  if (!isFinite(t)) t = 0;
  const neg = t < 0;
  t = Math.abs(t);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  const str = withMs ? `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}` : `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
  return neg ? '-' + str : str;
}

export function parseTime(s: string): number | null {
  s = s.trim().replace(',', '.');
  if (!s) return null;
  const parts = s.split(':').map(Number);
  if (parts.some((x) => isNaN(x))) return null;
  let t = 0;
  for (const p of parts) t = t * 60 + p;
  return t;
}
