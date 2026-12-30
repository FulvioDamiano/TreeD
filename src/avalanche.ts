// Pericolo valanghe dai bollettini ufficiali in formato CAAMLv6 (caricato solo d'inverno e su richiesta).
// - Euregio Tirolo–Alto Adige–Trentino: avalanche.report, in italiano
//   https://static.avalanche.report/bulletins/{data}/{data}_EUREGIO_it_CAAMLv6.json
// - Altre zone AINEVA (Veneto, Lombardia, Friuli, Piemonte, Valle d'Aosta): copia EAWS su avalanche.report
//   https://static.avalanche.report/eaws_bulletins/{data}/{data}-{regione}.json (testi in inglese: usiamo solo gradi e problemi)
// {data} = giorno di validità (il bollettino esce alle 17 del giorno prima).
// La zona del punto si trova con le micro-regioni EAWS semplificate (avalancheRegions.ts, caricato a parte).
import type { LatLon } from './route';

interface Rating { mainValue: string; elevation?: { lowerBound?: string; upperBound?: string }; validTimePeriod?: string }
interface Problem { problemType: string; elevation?: { lowerBound?: string; upperBound?: string }; aspects?: string[]; validTimePeriod?: string }
interface Bulletin {
  regions: { regionID: string; name: string }[];
  dangerRatings: Rating[];
  avalancheProblems?: Problem[];
  avalancheActivity?: { highlights?: string };
  validTime: { startTime: string; endTime: string };
  lang?: string;
}

export interface AvaInfo {
  status: 'ok' | 'outside' | 'missing' | 'error';
  regionId?: string;
  regionName?: string;
  provider?: string;
  date?: string;
  max?: number;
  ratings?: { level: number; where: string; when: string }[];
  problems?: string[];
  highlights?: string;
  url: string;
}

const LEVEL: Record<string, number> = { low: 1, moderate: 2, considerable: 3, high: 4, very_high: 5 };
export const LEVEL_NAME = ['', 'Debole', 'Moderato', 'Marcato', 'Forte', 'Molto forte'];
export const LEVEL_COLOR = ['#9ca3af', '#ccff66', '#ffff00', '#ff9900', '#ff0000', '#7f1d1d'];
const PROBLEM: Record<string, string> = {
  new_snow: 'Neve fresca',
  wind_slab: 'Neve ventata',
  persistent_weak_layers: 'Strati deboli persistenti',
  wet_snow: 'Neve bagnata',
  gliding_snow: 'Valanghe di slittamento',
  cornices: 'Cornici',
  no_distinct_avalanche_problem: 'Nessun problema evidente',
  favourable_situation: 'Situazione favorevole',
};
const EUREGIO = /^(AT-07|IT-32-BZ|IT-32-TN)/;
const PROVIDER: Record<string, string> = {
  'IT-21': 'ARPA Piemonte', 'IT-23': "AINEVA · Valle d'Aosta", 'IT-25': 'AINEVA · Lombardia',
  'IT-34': 'AINEVA · Veneto', 'IT-36': 'AINEVA · Friuli Venezia Giulia',
};
export const AINEVA_URL = 'https://bollettini.aineva.it/';
const EAWS_URL = 'https://www.avalanches.org/';

// ---------------- zona del punto ----------------
type Poly = { id: string; bbox: [number, number, number, number]; rings: Float64Array[] };
let polys: Promise<Poly[]> | null = null;

function loadPolys() {
  return polys ??= import('./avalancheRegions').then(({ REGIONS }) => REGIONS.map(([id, rings]) => {
    let w = 180, s = 90, e = -180, n = -90;
    const rs = rings.map((d) => {
      const out = new Float64Array(d.length);
      let x = 0, y = 0;
      for (let i = 0; i < d.length; i += 2) {
        x += d[i]; y += d[i + 1];
        out[i] = x / 1000; out[i + 1] = y / 1000;
        w = Math.min(w, out[i]); e = Math.max(e, out[i]); s = Math.min(s, out[i + 1]); n = Math.max(n, out[i + 1]);
      }
      return out;
    });
    return { id, bbox: [w, s, e, n] as Poly['bbox'], rings: rs };
  }));
}

function inRing(r: Float64Array, x: number, y: number) {
  let inside = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distanza approssimata (km) dal punto al bordo di un anello. */
function ringDistKm(r: Float64Array, x: number, y: number) {
  const kx = 111.32 * Math.cos((y * Math.PI) / 180), ky = 110.57;
  let best = Infinity;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const ax = (r[j] - x) * kx, ay = (r[j + 1] - y) * ky, bx = (r[i] - x) * kx, by = (r[i + 1] - y) * ky;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

/** Micro-regione EAWS che contiene il punto (la più specifica). Se il punto cade in un "buco" delle zone
 *  semplificate (tipicamente il fondovalle, es. Susa), usa la zona più vicina entro 15 km. */
export async function regionAt(p: LatLon): Promise<string | null> {
  let best: string | null = null;
  const all = await loadPolys();
  for (const r of all) {
    const [w, s, e, n] = r.bbox;
    if (p.lon < w || p.lon > e || p.lat < s || p.lat > n) continue;
    if (r.rings.some((ring) => inRing(ring, p.lon, p.lat)) && (!best || r.id.length > best.length)) best = r.id;
  }
  if (best) return best;
  let near: string | null = null, nd = 15;
  for (const r of all) {
    const [w, s, e, n] = r.bbox;
    if (p.lon < w - 0.25 || p.lon > e + 0.25 || p.lat < s - 0.2 || p.lat > n + 0.2) continue;
    for (const ring of r.rings) { const d = ringDistKm(ring, p.lon, p.lat); if (d < nd) { nd = d; near = r.id; } }
  }
  return near;
}

// ---------------- mappa del pericolo (zone colorate) ----------------
const SOURCES = (date: string) => [
  `https://static.avalanche.report/bulletins/${date}/${date}_EUREGIO_it_CAAMLv6.json`,
  ...['IT-21', 'IT-23', 'IT-25', 'IT-34', 'IT-36'].map((k) => `https://static.avalanche.report/eaws_bulletins/${date}/${date}-${k}.json`),
];

/** Zone EAWS colorate col grado di pericolo del giorno (massimo tra le quote). Zone senza bollettino escluse. */
export async function dangerGeoJSON(t = Date.now()): Promise<{ fc: GeoJSON.FeatureCollection; date: string; count: number }> {
  const date = ymd(t);
  const lists = await Promise.all(SOURCES(date).map((u) => loadFile(u).catch(() => null)));
  const level = new Map<string, { max: number; hi: number; lo: number; name: string }>();
  for (const list of lists) for (const b of list ?? []) {
    const lv = b.dangerRatings.map((r) => ({ l: LEVEL[r.mainValue] ?? 0, up: !!r.elevation?.lowerBound, down: !!r.elevation?.upperBound }));
    const max = Math.max(0, ...lv.map((x) => x.l));
    const hi = Math.max(0, ...lv.filter((x) => !x.down).map((x) => x.l));
    const lo = Math.max(0, ...lv.filter((x) => !x.up).map((x) => x.l));
    for (const r of b.regions) level.set(r.regionID, { max, hi, lo, name: r.name });
  }
  const features: GeoJSON.Feature[] = [];
  for (const r of await loadPolys()) {
    const L = level.get(r.id);
    if (!L || !L.max) continue;
    for (const ring of r.rings) {
      const coords: [number, number][] = [];
      for (let i = 0; i < ring.length; i += 2) coords.push([ring[i], ring[i + 1]]);
      if (coords.length > 2) coords.push(coords[0]);
      features.push({ type: 'Feature', properties: { id: r.id, level: L.max, hi: L.hi, lo: L.lo, name: L.name },
        geometry: { type: 'Polygon', coordinates: [coords] } });
    }
  }
  return { fc: { type: 'FeatureCollection', features }, date, count: level.size };
}

// ---------------- bollettini ----------------
const files = new Map<string, Promise<Bulletin[] | null>>();

/** Scarica un file di bollettini (null se non ancora pubblicato). In memoria per la sessione, con tempo massimo. */
function loadFile(url: string): Promise<Bulletin[] | null> {
  let p = files.get(url);
  if (!p) {
    p = (async () => {
      const c = new AbortController();
      const timer = setTimeout(() => c.abort(), 12000);
      try {
        const r = await fetch(url, { signal: c.signal });
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return ((await r.json()).bulletins ?? []) as Bulletin[];
      } finally { clearTimeout(timer); }
    })();
    files.set(url, p);
    p.catch(() => files.delete(url));
    // dopo 30 minuti si riscarica (aggiornamenti del mattino)
    setTimeout(() => files.delete(url), 30 * 60_000);
  }
  return p;
}

const ymd = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function where(e?: { lowerBound?: string; upperBound?: string }) {
  const b = (v: string) => v === 'treeline' ? 'il limite del bosco' : `${v} m`;
  if (e?.lowerBound) return `sopra ${b(e.lowerBound)}`;
  if (e?.upperBound) return `sotto ${b(e.upperBound)}`;
  return 'a tutte le quote';
}
const WHEN: Record<string, string> = { earlier: 'mattino', later: 'pomeriggio' };

/** Pericolo valanghe nel punto per il giorno di t. */
export async function avalancheAt(p: LatLon, t = Date.now()): Promise<AvaInfo> {
  const date = ymd(t);
  let id: string | null;
  try { id = await regionAt(p); } catch { return { status: 'error', url: AINEVA_URL }; }
  if (!id) return { status: 'outside', url: AINEVA_URL };
  const euregio = EUREGIO.test(id);
  const prefix = id.split('-').slice(0, 2).join('-');
  // Piemonte: il bollettino è di ARPA Piemonte, testo completo in italiano solo sul suo sito
  const url = euregio ? `https://valanghe.report/bulletin/${date}`
    : id.startsWith('IT-21') ? 'https://www.arpa.piemonte.it/bollettino/pericolo-valanghe' : `${AINEVA_URL}bulletin/${date}`;
  const provider = euregio ? 'Euregio Tirolo–Alto Adige–Trentino' : PROVIDER[prefix] ?? 'AINEVA';
  const src = euregio
    ? `https://static.avalanche.report/bulletins/${date}/${date}_EUREGIO_it_CAAMLv6.json`
    : `https://static.avalanche.report/eaws_bulletins/${date}/${date}-${prefix}.json`;
  let list: Bulletin[] | null;
  try { list = await loadFile(src); } catch { return { status: 'error', regionId: id, provider, date, url }; }
  const b = list?.find((x) => x.regions.some((r) => r.regionID === id));
  if (!b) return { status: 'missing', regionId: id, provider, date, url };
  const ratings = b.dangerRatings
    .map((r) => ({ level: LEVEL[r.mainValue] ?? 0, where: where(r.elevation), when: WHEN[r.validTimePeriod ?? ''] ?? '' }))
    // dall'alto verso il basso
    .sort((a, c) => (a.where.startsWith('sopra') ? -1 : 0) - (c.where.startsWith('sopra') ? -1 : 0));
  const problems = [...new Set((b.avalancheProblems ?? []).map((x) => PROBLEM[x.problemType] ?? x.problemType.replace(/_/g, ' ')))];
  return {
    status: 'ok', regionId: id, regionName: b.regions.find((r) => r.regionID === id)?.name, provider, date, url,
    max: Math.max(0, ...ratings.map((r) => r.level)), ratings, problems,
    highlights: b.lang === 'it' ? b.avalancheActivity?.highlights : undefined,
  };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const badge = (l: number) => `<span class="ava-lvl l${l}" style="background:${LEVEL_COLOR[l]}">${l || '–'}</span>`;

/** Riquadro HTML del pericolo valanghe. compact: per la scheda del percorso. */
export function avalancheHtml(a: AvaInfo, compact: boolean): string {
  const link = (txt: string, u = a.url) => `<a href="${u}" target="_blank" rel="noopener">${txt}</a>`;
  if (a.status === 'outside') {
    return `<div class="ava"><div class="ava-head">🏔 Valanghe</div><div class="muted">Zona fuori da Euregio e AINEVA alpine: ${link('bollettini AINEVA', AINEVA_URL)} · ${link('altri paesi (EAWS)', EAWS_URL)}</div></div>`;
  }
  if (a.status !== 'ok') {
    const why = a.status === 'missing' ? `Bollettino del ${a.date?.split('-').reverse().join('/')} non ancora pubblicato (esce verso le 17 del giorno prima).` : 'Bollettino non raggiungibile.';
    return `<div class="ava"><div class="ava-head">🏔 Valanghe</div><div class="muted">${why} ${link('Apri il bollettino')}</div></div>`;
  }
  const rows = a.ratings!.map((r) => `<div class="ava-row">${badge(r.level)}<b>${LEVEL_NAME[r.level] ?? 'n.d.'}</b><span>${r.where}${r.when ? ` · ${r.when}` : ''}</span></div>`).join('');
  const day = a.date!.split('-').reverse().slice(0, 2).join('/');
  return `<div class="ava">
    <div class="ava-head">🏔 Valanghe ${badge(a.max!)} <span class="ava-zone">${esc(a.regionName ?? a.regionId!)} · ${day}</span></div>
    ${rows}
    ${a.problems!.length ? `<div class="ava-prob">${a.problems!.map((p) => `<span>${esc(p)}</span>`).join('')}</div>` : ''}
    ${!compact && a.highlights ? `<p class="ava-hl">${esc(a.highlights)}</p>` : ''}
    <div class="ava-foot">${esc(a.provider!)} · ${link('Bollettino completo ›')}</div>
  </div>`;
}
