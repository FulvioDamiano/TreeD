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

function writeMaster(file, title, p, body) {
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- TreeD icona, ${title}.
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
${body}  </g>
</svg>
`;
  writeFileSync(join(out, file), svg);
}

for (const [n, c] of Object.entries(CONCEPTS)) {
  for (const [k, p] of Object.entries(PALETTES)) writeMaster(`tree-${n}${k}.svg`, `proposta ${n}${k}: ${c.desc}; palette: ${p.name}`, p, c.draw(p));
}

// ---------- versioni rifinite della 1b (tree-r1/r2/r3) ----------
const R = { bg: ['#17703C', '#11502B'], tree: '#FFFFFF', shade: '#CDEFD8', accent: '#FBBF24' };

// un piano d'abete: lati leggermente concavi, base che sale al centro (punte dei rami che pendono),
// punte ammorbidite dal contorno arrotondato. Restituisce [piano intero, metà destra in ombra].
function tier(cx, ay, by, w, lift = 3) {
  const P = (x, y) => `${f(x)},${f(y)}`;
  const h = by - ay;
  const full = `M${P(cx, ay)}Q${P(cx + w * 0.47, ay + h * 0.57)} ${P(cx + w, by)}Q${P(cx, by - 2 * lift)} ${P(cx - w, by)}Q${P(cx - w * 0.47, ay + h * 0.57)} ${P(cx, ay)}Z`;
  // metà destra: la base è una quadratica divisa a metà (controllo intermedio, punto medio a by - lift)
  const half = `M${P(cx, ay)}Q${P(cx + w * 0.47, ay + h * 0.57)} ${P(cx + w, by)}Q${P(cx + w / 2, by - lift)} ${P(cx, by - lift)}Z`;
  return [full, half];
}
function fir(cx, top, scale, p, { shade = true, opacity = null } = {}) {
  // proporzioni slanciate: tre piani sovrapposti, il più basso disegnato per primo
  const T = [[top + 19 * scale, top + 43 * scale, 20 * scale], [top + 9 * scale, top + 29 * scale, 15 * scale], [top, top + 15 * scale, 10 * scale]];
  const tiers = T.map(([ay, by, w]) => tier(cx, ay, by, w, 3 * scale));
  const trunk = `M${f(cx)},${f(top + 40 * scale)}V${f(top + 48 * scale)}`;
  if (opacity) { // sagoma unica semitrasparente (un solo path: le sovrapposizioni non si scuriscono)
    const w = 2.6 * scale;
    return fill(tiers.map((t) => t[0]).join('') + `M${f(cx - w)},${f(top + 40 * scale)}h${f(2 * w)}v${f(8 * scale)}h${f(-2 * w)}z`, p.tree, ` fill-opacity="${opacity}"`);
  }
  let s = line(trunk, p.tree, f(5.5 * scale));
  for (const [full, half] of tiers) {
    s += `    <path d="${full}" fill="${p.tree}" stroke="${p.tree}" stroke-width="${f(2.4 * scale)}" stroke-linejoin="round"/>\n`;
    if (shade) s += `    <path d="${half}" fill="${p.shade}" stroke="${p.shade}" stroke-width="${f(2.4 * scale)}" stroke-linejoin="round"/>\n`;
  }
  return s;
}
function dashed(P, dash, gap) { // cubica tratteggiata a mano (VectorDrawable non ha dasharray)
  const B = (t) => [0, 1].map((k) => (1 - t) ** 3 * P[0][k] + 3 * (1 - t) ** 2 * t * P[1][k] + 3 * (1 - t) * t * t * P[2][k] + t ** 3 * P[3][k]);
  const N = 400, pts = [], len = [0];
  for (let i = 0; i <= N; i++) { pts.push(B(i / N)); if (i) len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])); }
  const at = (d) => pts[Math.max(0, len.findIndex((x) => x >= d))] ?? pts[N];
  let d = '';
  for (let s0 = 0; s0 < len[N] - 0.5; s0 += dash + gap) {
    const seg = []; const e = Math.min(s0 + dash, len[N]);
    for (let x = s0; x < e; x += 0.7) seg.push(at(x)); seg.push(at(e));
    d += 'M' + seg.map((q) => `${f(q[0])},${f(q[1])}`).join('L');
  }
  return d;
}

writeMaster('tree-r1.svg', 'R1 "rifinita": abete slanciato a piani curvi con lato in ombra, traccia a S con punto d\'arrivo', R,
  fir(50, 21, 1, R) +
  line('M50,70C50,75 56,75.5 61,75.5C66,75.5 70,77 71,80.5', R.accent, 4.2) +
  fill(circle(71.6, 81.2, 3.9), R.accent));

writeMaster('tree-r2.svg', 'R2 "sentiero nel bosco": abete rifinito + abete piccolo dietro, sentiero tratteggiato a tornante fino al tronco', R,
  fir(71, 40, 0.55, R, { opacity: 0.4 }) +
  fir(48, 20, 1, R) +
  line(dashed([[36, 80], [50, 84], [64, 83], [61, 77]], 4, 3.2), R.accent, 3.6) +
  line(dashed([[61, 76.5], [58, 72.5], [53, 72], [50, 71]], 3.2, 3.2), R.accent, 3.6) +
  fill(circle(35, 80, 3.4), R.accent));

writeMaster('tree-r3.svg', 'R3 "distintivo": abete rifinito su una collina chiara, traccia che serpeggia sulla collina', R,
  fill('M25.4,64A30,30 0 0,0 82.6,64Q54,50 25.4,64Z', '#FFFFFF', ' fill-opacity="0.16"') +
  fir(54, 21, 0.86, R) +
  line('M41,81C48,77 64,77 61,70C59,66 55,66 54,64', R.accent, 4.2));

console.log('Master generati in', out);
