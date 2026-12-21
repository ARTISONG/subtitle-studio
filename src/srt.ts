// SRT / WebVTT import & export
export interface RawCue {
  start: number;
  end: number;
  text: string;
}

const TS = /(\d{1,2}:)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/;

function tsToSec(s: string): number {
  const m = s.trim().match(TS);
  if (!m) return NaN;
  const h = m[1] ? parseInt(m[1]) : 0;
  return h * 3600 + parseInt(m[2]) * 60 + parseInt(m[3]) + parseInt(m[4].padEnd(3, '0')) / 1000;
}

export function parseSubtitles(src: string): RawCue[] {
  const text = src.replace(/\r/g, '').replace(/^\uFEFF/, '');
  const blocks = text.split(/\n{2,}/);
  const out: RawCue[] = [];
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '' || false);
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, z] = lines[ti].split('-->');
    const start = tsToSec(a);
    const end = tsToSec(z);
    if (isNaN(start) || isNaN(end)) continue;
    const body = lines
      .slice(ti + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]*\}/g, '')
      .trim();
    out.push({ start, end: Math.max(end, start + 0.1), text: body });
  }
  return out;
}

function secToSrt(t: number): string {
  t = Math.max(0, t);
  const ms = Math.round(t * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
}

export function toSrt(cues: RawCue[]): string {
  return cues
    .map((c, i) => `${i + 1}\n${secToSrt(c.start)} --> ${secToSrt(c.end)}\n${c.text}\n`)
    .join('\n');
}
