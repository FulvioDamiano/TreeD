// Genera i master SVG delle proposte "albero stilizzato" (tree-<concetto><palette>.svg).
// Uso: node scripts/icons/design-trees.mjs   (poi: node scripts/make-icons.mjs --variant tree-1a)
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = dirname(fileURLToPath(import.meta.url));
const f = (n) => +n.toFixed(2);

// palette: sfondo (tonale leggerissimo: chiaro -> scuro), albero, accento (traccia)
const PALETTES = {
  a: { name: 'blu notte + albero chiaro + traccia ambra', bg: ['#1B2D4A', '#0E1A2E'], tree: '#EAF2F4', accent: '#F59E0B' },
  b: { name: 'verde montagna + albero bianco + traccia gialla', bg: ['#1E6B45', '#134A30'], tree: '#FFFFFF', accent: '#FBBF24' },
  c: { name: 'arancio tramonto + albero scuro + traccia bianca', bg: ['#FB8A5E', '#EE5D45'], tree: '#2B1720', accent: '#FFFFFF' },
};

const poly = (pts) => 'M' + pts.map((p) => `${f(p[0])},${f(p[1])}`).join('L') + 'Z';
const circle = (cx, cy, r) => `M${f(cx - r)},${f(cy)}a${f(r)},${f(r)} 0 1,0 ${f(2 * r)},0a${f(r)},${f(r)} 0 1,0 ${f(-2 * r)},0z`;
const fill = (d, c, extra = '') => `    <path d="${d}" fill="${c}"${extra}/>\n`;
const line = (d, c, w, extra = '') => `    <path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"${extra}/>\n`;

// abete a 3 piani simmetrico attorno a cx: [apice, piani...] -> poligono unico (niente sovrapposizioni)
function firOutline(cx, top, tiers) {
  // tiers: [{y, w, notch}] dal piano alto al basso; notch = rientro orizzontale del piano successivo
  const right = [[cx, top]];
  tiers.forEach((t, i) => {
    right.push([cx + t.w, t.y]);
    if (i < tiers.length - 1) right.push([cx + t.w - t.notch, t.y]);
  });
  const left = right.slice(1).reverse().map(([x, y]) => [2 * cx - x, y]);
  return { right, left, all: [...right, ...left] };
}

const CONCEPTS = {
  1: {
    desc: 'abete geometrico deciso a tre piani + traccia che parte dalla base',
    draw: (p) => {
      const fir = firOutline(50, 22, [{ y: 40, w: 12, notch: 6 }, { y: 54, w: 17, notch: 7 }, { y: 68, w: 22, notch: 0 }]);
      return fill(poly(fir.all), p.tree, ' stroke="' + p.tree + '" stroke-width="2.5" stroke-linejoin="round"') +
        fill('M46,68h8v8h-8z', p.tree) +
        line('M50,80C60,84 70,81 77,72', p.accent, 4.5) +
        fill(circle(77.5, 71.5, 3.6), p.accent);
    },
  },
  2: {
    desc: 'il sentiero a tornanti disegna l\'abete (la traccia È l\'albero)',
    draw: (p) => {
      // tornanti: tratti in discesa ripida alternati a traversi quasi in piano, sempre più larghi
      const pts = [[54, 22], [46, 32], [61, 35], [40, 46], [67, 49], [33, 61], [75, 65]];
      return line('M' + pts.map((q) => `${f(q[0])},${f(q[1])}`).join('L'), p.tree, 4.4) +
        line('M54,64V80', p.tree, 4.6) +
        fill(circle(54, 20, 4.2), p.accent);
    },
  },
  3: {
    desc: 'abete con piccola vetta alle spalle e punto all\'arrivo della traccia',
    draw: (p) => {
      const fir = firOutline(43, 26, [{ y: 42, w: 10, notch: 5 }, { y: 56, w: 14, notch: 6 }, { y: 70, w: 18, notch: 0 }]);
      return fill(poly([[67, 32], [84, 70], [50, 70]]), p.tree, ' fill-opacity="0.4"') +
        fill(poly([[67, 32], [73.5, 46.5], [69, 44], [66, 47], [62.5, 43.2]]), p.tree, ' fill-opacity="0.75"') +
        fill(poly(fir.all), p.tree, ' stroke="' + p.tree + '" stroke-width="2" stroke-linejoin="round"') +
        fill('M39.5,70h7v7h-7z', p.tree) +
        line('M43,81C53,85 62,80 69,78', p.accent, 4.2) +
        fill(circle(71, 77.5, 4), p.accent);
    },
  },
  4: {
    desc: 'abete moderno sfaccettato a due toni (effetto 3D) + traccia',
    draw: (p) => {
      const fir = firOutline(54, 20, [{ y: 38, w: 12, notch: 5 }, { y: 54, w: 18, notch: 6 }, { y: 70, w: 24, notch: 0 }]);
      // lato sinistro pieno, lato destro più trasparente: luce da sinistra
      const lh = [[54, 20], ...fir.right.slice(1).map(([x, y]) => [108 - x, y]), [54, 70]];
      const rh = [[54, 20], ...fir.right.slice(1), [54, 70]];
      return fill(poly(lh), p.tree, ' stroke="' + p.tree + '" stroke-width="1.5" stroke-linejoin="round"') +
        fill(poly(rh), p.tree, ' fill-opacity="0.62"') +
        fill('M50,70h8v8h-8z', p.tree, ' fill-opacity="0.8"') +
        line('M36,83C46,79 62,87 74,79', p.accent, 4.5);
    },
  },
};

for (const [n, c] of Object.entries(CONCEPTS)) {
  for (const [k, p] of Object.entries(PALETTES)) {
    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- TreeD icona, proposta ${n}${k}: ${c.desc}; palette: ${p.name}.
     GENERATO da scripts/icons/design-trees.mjs. Master 108x108 (griglia icona adattiva Android),
     zona sicura: cerchio r=33 attorno a (54,54). Solo <path> nel gruppo foreground (vedi make-icons.mjs). -->
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 108 108">
  <defs>
    <linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="108" y2="108">
      <stop offset="0" stop-color="${p.bg[0]}"/>
      <stop offset="1" stop-color="${p.bg[1]}"/>
    </linearGradient>
  </defs>
  <rect id="background" x="0" y="0" width="108" height="108" fill="url(#bg)"/>
  <g id="foreground">
${c.draw(p)}  </g>
</svg>
`;
    writeFileSync(join(out, `tree-${n}${k}.svg`), svg);
  }
}
console.log('Master generati in', out);
