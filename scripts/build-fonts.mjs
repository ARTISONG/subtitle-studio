// Builds public/fonts.json (compact Google Fonts catalogue) from google-font-metadata.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
const require = createRequire(import.meta.url);
const path = join(process.cwd(), 'node_modules', 'google-font-metadata', 'data', 'google-fonts-v2.json');
const data = JSON.parse(readFileSync(path, 'utf8'));
const out = Object.values(data)
  .filter((f) => f.family && Array.isArray(f.weights))
  .map((f) => ({
    f: f.family,
    c: f.category,
    s: f.subsets,
    w: f.weights,
    i: (f.styles || []).includes('italic') ? 1 : 0,
  }))
  .sort((a, b) => a.f.localeCompare(b.f));
mkdirSync('public', { recursive: true });
writeFileSync('public/fonts.json', JSON.stringify(out));
console.log(`fonts.json: ${out.length} families`);
