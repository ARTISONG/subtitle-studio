// Google Fonts catalogue + on-demand loading for canvas use.

export interface FontInfo {
  f: string; // family
  c: string; // category
  s: string[]; // subsets
  w: number[]; // weights
  i: number; // has italic
}

let catalogue: FontInfo[] = [];
const byName = new Map<string, FontInfo>();

export const FEATURED = [
  'Prompt', 'Kanit', 'Sarabun', 'Noto Serif Thai', 'Noto Sans Thai', 'Mitr', 'Trirong', 'Taviraj', 'Pridi',
  'Chakra Petch', 'Bai Jamjuree', 'Charm', 'Charmonman', 'Srisakdi', 'Chonburi', 'Krub', 'Niramit', 'Athiti',
  'Playfair Display', 'Cormorant Garamond', 'Cinzel', 'Cinzel Decorative', 'Bodoni Moda', 'Marcellus',
  'Italiana', 'Great Vibes', 'Allura', 'Parisienne', 'Pinyon Script', 'Montserrat', 'Raleway', 'Josefin Sans',
  'Lora', 'EB Garamond', 'DM Serif Display', 'Noto Sans JP', 'Noto Serif JP', 'Noto Sans KR', 'Noto Sans SC',
];

export const SUBSET_LABELS: Record<string, string> = {
  thai: 'ไทย',
  latin: 'อังกฤษ/ละติน',
  'latin-ext': 'ละตินขยาย',
  vietnamese: 'เวียดนาม',
  japanese: 'ญี่ปุ่น',
  korean: 'เกาหลี',
  'chinese-simplified': 'จีนตัวย่อ',
  'chinese-traditional': 'จีนตัวเต็ม',
  'chinese-hongkong': 'จีนฮ่องกง',
  cyrillic: 'ซีริลลิก (รัสเซีย)',
  greek: 'กรีก',
  arabic: 'อาหรับ',
  hebrew: 'ฮีบรู',
  devanagari: 'ฮินดี (เทวนาครี)',
  bengali: 'เบงกาลี',
  tamil: 'ทมิฬ',
  telugu: 'เตลูกู',
  khmer: 'เขมร',
  lao: 'ลาว',
  myanmar: 'พม่า',
  sinhala: 'สิงหล',
  georgian: 'จอร์เจีย',
  armenian: 'อาร์เมเนีย',
  ethiopic: 'เอธิโอเปีย',
};

export const CATEGORY_LABELS: Record<string, string> = {
  'sans-serif': 'ไม่มีหัว (Sans)',
  serif: 'มีเชิง (Serif)',
  display: 'ดิสเพลย์',
  handwriting: 'ลายมือ',
  monospace: 'โมโนสเปซ',
};

export async function loadCatalogue(): Promise<FontInfo[]> {
  if (catalogue.length) return catalogue;
  const res = await fetch(new URL('fonts.json', document.baseURI).href);
  catalogue = await res.json();
  for (const f of catalogue) byName.set(f.f, f);
  return catalogue;
}

export const getFontInfo = (name: string) => byName.get(name);

export function nearestWeight(info: FontInfo | undefined, w: number): number {
  if (!info || !info.w.length) return w;
  return info.w.reduce((best, x) => (Math.abs(x - w) < Math.abs(best - w) ? x : best), info.w[0]);
}

const cssLoaded = new Set<string>();
const fontReady = new Map<string, Promise<void>>();

function cssUrl(family: string, weight: number, italic: boolean): string {
  const fam = encodeURIComponent(family).replace(/%20/g, '+');
  return `https://fonts.googleapis.com/css2?family=${fam}:ital,wght@${italic ? 1 : 0},${weight}&display=block`;
}

function addCss(href: string) {
  if (cssLoaded.has(href)) return;
  cssLoaded.add(href);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  document.head.appendChild(link);
}

/** Make sure a font face is loaded and usable by canvas. Resolves even on failure. */
export function ensureFont(family: string, weight: number, italic: boolean, sample = ''): Promise<void> {
  const info = byName.get(family);
  const w = nearestWeight(info, weight);
  const it = italic && !!info?.i;
  const key = `${family}|${w}|${it}`;
  let p = fontReady.get(key);
  if (!p) {
    addCss(cssUrl(family, w, it));
    p = (async () => {
      // wait until stylesheet adds the @font-face rules
      const spec = `${it ? 'italic ' : ''}${w} 64px "${family}"`;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          const faces = await document.fonts.load(spec, sample || 'AaกขBb');
          if (faces.length) return;
        } catch {
          /* ignore */
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    })();
    fontReady.set(key, p);
  }
  // Also load glyphs needed for the sample (other unicode-range chunks)
  if (sample) {
    const spec = `${it ? 'italic ' : ''}${w} 64px "${family}"`;
    return p.then(() => document.fonts.load(spec, sample).then(() => undefined, () => undefined));
  }
  return p;
}

/** Lightweight preview of a family name rendered in the font itself (loads only needed glyphs). */
export function previewCss(family: string, text: string) {
  const fam = encodeURIComponent(family).replace(/%20/g, '+');
  addCss(`https://fonts.googleapis.com/css2?family=${fam}&text=${encodeURIComponent(text)}&display=swap`);
}

export function fontString(family: string, weight: number, italic: boolean, size: number): string {
  const info = byName.get(family);
  const w = nearestWeight(info, weight);
  const it = italic && !!info?.i;
  return `${it ? 'italic ' : ''}${w} ${size}px "${family}", "Noto Sans Thai", sans-serif`;
}
