// Pianificazione percorsi e navigazione.
// Il calcolo sui sentieri usa BRouter (brouter.de, gratuito, senza chiave). Profili:
// "hiking-mountain" (escursione: preferisce i sentieri e tiene conto della difficoltà),
// "mtb" e "trekking" (bici). Negli anelli il ritorno evita la strada dell'andata con una
// penalità "morbida" (polilinee nogo con peso), così non ripercorre lo stesso sentiero.
// Senza rete i tratti vengono tracciati in linea retta con le quote dal modello del terreno.
import { computeStats, cumulative, dist, resample, cumulativeGain, destination, bearing, type TrackPoint } from './geo';
import { sampleElevations } from './dem';

export interface LatLon { lat: number; lon: number }
/** Tappa: può avere il nome del luogo scelto con la ricerca. */
export interface Waypoint extends LatLon { name?: string }
export type SegMode = 'trail' | 'line';
/** Profilo di calcolo BRouter. */
export type Profile = 'hiking-mountain' | 'mtb' | 'trekking';
export const PROFILES: Profile[] = ['hiking-mountain', 'mtb', 'trekking'];
export const isBike = (p?: Profile) => p === 'mtb' || p === 'trekking';

export interface RouteStats {
  distance: number;
  gain: number;
  loss: number;
  minEle: number | null;
  maxEle: number | null;
  /** Tempo di cammino stimato (ms), metodo DIN 33466 / CAI. */
  time: number;
}

export interface Route {
  id: string;
  name: string;
  created: number;
  updatedAt?: number;
  /** Tappe toccate sulla mappa (vuoto per i percorsi importati da GPX o da una traccia). */
  waypoints: Waypoint[];
  /** Modo di ciascun tratto tra due tappe consecutive. */
  modes: SegMode[];
  points: TrackPoint[];
  stats: RouteStats;
  source: 'plan' | 'gpx' | 'track';
  /** Profilo usato per i tratti sui sentieri (assente = escursione). */
  profile?: Profile;
  /** Percorso ad anello: l'ultima tappa coincide con la partenza. */
  loop?: boolean;
}

/**
 * Tempo di cammino (DIN 33466, usato anche dal CAI): 4 km/h in piano, 300 m/h in salita,
 * 500 m/h in discesa; il tempo totale è il maggiore più metà del minore.
 */
export function hikeTime(distance: number, gain: number, loss: number): number {
  const h = distance / 4000;
  const v = gain / 300 + loss / 500;
  return (Math.max(h, v) + Math.min(h, v) / 2) * 3600_000;
}

/**
 * Tempo in bici, stesso schema: in piano 15 km/h (bici) o 12 km/h (MTB su sterrati e sentieri),
 * in salita 600 / 500 m/h; la discesa non aggiunge tempo.
 */
export function bikeTime(distance: number, gain: number, mtb: boolean): number {
  const h = distance / (mtb ? 12000 : 15000);
  const v = gain / (mtb ? 500 : 600);
  return (Math.max(h, v) + Math.min(h, v) / 2) * 3600_000;
}

export function routeStats(points: TrackPoint[], profile?: Profile): RouteStats {
  const s = computeStats(points);
  const time = isBike(profile) ? bikeTime(s.distance, s.gain, profile === 'mtb') : hikeTime(s.distance, s.gain, s.loss);
  return { distance: s.distance, gain: s.gain, loss: s.loss, minEle: s.minEle, maxEle: s.maxEle, time };
}

/**
 * Quota del percorso (in lunghezza, 0–1) che passa entro `tol` metri da `ref`:
 * per misurare quanto il ritorno di un anello ripercorre l'andata.
 */
export function overlapShare(leg: LatLon[], ref: LatLon[], tol = 25): number {
  if (leg.length < 2 || !ref.length) return 0;
  // griglia con celle di `tol` metri: si controllano solo le 9 celle vicine
  const ky = 110540, kx = 111320 * Math.cos((leg[0].lat * Math.PI) / 180);
  const cell = (p: LatLon) => [Math.floor((p.lon * kx) / tol), Math.floor((p.lat * ky) / tol)];
  const grid = new Map<string, LatLon[]>();
  for (const p of ref) {
    const [x, y] = cell(p);
    const k = `${x},${y}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(p);
  }
  // densifica il riferimento: i punti BRouter possono distare più di `tol`
  for (let i = 1; i < ref.length; i++) {
    const a = ref[i - 1], b = ref[i];
    const n = Math.floor(dist(a, b) / (tol / 2));
    for (let j = 1; j < n; j++) {
      const p = { lat: a.lat + ((b.lat - a.lat) * j) / n, lon: a.lon + ((b.lon - a.lon) * j) / n };
      const [x, y] = cell(p);
      const k = `${x},${y}`;
      (grid.get(k) ?? grid.set(k, []).get(k)!).push(p);
    }
  }
  const near = (p: LatLon) => {
    const [x, y] = cell(p);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const q of grid.get(`${x + dx},${y + dy}`) ?? []) if (dist(p, q) < tol) return true;
    }
    return false;
  };
  let tot = 0, ov = 0;
  for (let i = 1; i < leg.length; i++) {
    const l = dist(leg[i - 1], leg[i]);
    tot += l;
    if (near({ lat: (leg[i - 1].lat + leg[i].lat) / 2, lon: (leg[i - 1].lon + leg[i].lon) / 2 })) ov += l;
  }
  return tot ? ov / tot : 0;
}

// ---------------- calcolo dei tratti ----------------
export interface SegOpts {
  profile?: Profile;
  /** Variante BRouter (0–3). */
  alt?: number;
  /** Tracciato da evitare (es. l'andata di un anello): penalità, non divieto. */
  avoid?: LatLon[];
  /** Oltre questa lunghezza (m) il tratto che evita `avoid` è un giro assurdo: si ripiega sul più breve. */
  maxLen?: number;
}

const cache = new Map<string, { pts: TrackPoint[]; retraced?: boolean }>();
const key = (a: LatLon, b: LatLon, m: SegMode, extra = '') => `${a.lat.toFixed(6)},${a.lon.toFixed(6)}|${b.lat.toFixed(6)},${b.lon.toFixed(6)}|${m}|${extra}`;

/** Peso della penalità sul tracciato da evitare: abbastanza per preferire un altro sentiero, non per giri enormi. */
const AVOID_WEIGHT = 300;
/** Vicino a partenza e arrivo del tratto il tracciato da evitare non conta (spesso c'è un solo accesso). */
const AVOID_FREE_RADIUS = 150;

/**
 * Polilinee "nogo" BRouter (parametro `polylines`) che coprono il tracciato da evitare:
 * un punto ogni ~40 m (al massimo ~160), tolte le parti vicine agli estremi del tratto.
 */
export function avoidPolylines(avoid: LatLon[], a: LatLon, b: LatLon): string {
  let len = 0;
  for (let i = 1; i < avoid.length; i++) len += dist(avoid[i - 1], avoid[i]);
  const step = Math.max(40, len / 160);
  const runs: LatLon[][] = [];
  let run: LatLon[] = [];
  let acc = step;
  for (let i = 0; i < avoid.length; i++) {
    const p = avoid[i];
    if (i > 0) acc += dist(avoid[i - 1], p);
    const free = dist(p, a) < AVOID_FREE_RADIUS || dist(p, b) < AVOID_FREE_RADIUS;
    if (free) { if (run.length > 1) runs.push(run); run = []; acc = step; continue; }
    if (acc >= step || i === avoid.length - 1) { run.push(p); acc = 0; }
  }
  if (run.length > 1) runs.push(run);
  return runs.map((r) => r.map((p) => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(',') + `,${AVOID_WEIGHT}`).join('|');
}

async function trailSegment(a: LatLon, b: LatLon, profile: Profile, alt: number, polylines = ''): Promise<TrackPoint[]> {
  const url = `https://brouter.de/brouter?lonlats=${a.lon.toFixed(6)},${a.lat.toFixed(6)}|${b.lon.toFixed(6)},${b.lat.toFixed(6)}` +
    `&profile=${profile}&alternativeidx=${alt}${polylines ? `&polylines=${polylines}` : ''}&format=geojson`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    const txt = await r.text();
    if (!r.ok) throw new Error(txt.slice(0, 160) || `HTTP ${r.status}`);
    const gj = JSON.parse(txt);
    const coords: number[][] = gj?.features?.[0]?.geometry?.coordinates ?? [];
    if (coords.length < 2) throw new Error('Nessun sentiero trovato');
    return coords.map((c) => ({ lat: c[1], lon: c[0], ele: c[2] ?? null, time: null }));
  } finally {
    clearTimeout(timer);
  }
}

const pathLen = (pts: LatLon[]) => { let l = 0; for (let i = 1; i < pts.length; i++) l += dist(pts[i - 1], pts[i]); return l; };

async function lineSegment(a: LatLon, b: LatLon): Promise<TrackPoint[]> {
  const d = dist(a, b);
  const n = Math.max(1, Math.ceil(d / 30));
  const brg = bearing(a, b);
  const pts: TrackPoint[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i === n ? b : destination(a.lat, a.lon, brg, (d * i) / n);
    pts.push({ lat: p.lat, lon: p.lon, ele: null, time: null });
  }
  try {
    const e = await sampleElevations(pts);
    pts.forEach((p, i) => (p.ele = e[i]));
  } catch { /* senza quote */ }
  return pts;
}

/**
 * Calcola un tratto. Se il calcolo sui sentieri fallisce (es. offline o punto lontano
 * dai sentieri) ripiega sulla linea retta e lo segnala con `fallback`.
 * Con `avoid` cerca un tracciato diverso; `retraced` dice che non ce n'è uno ragionevole.
 */
export async function segment(a: LatLon, b: LatLon, mode: SegMode, opts: SegOpts = {}): Promise<{ pts: TrackPoint[]; mode: SegMode; error?: string; retraced?: boolean }> {
  const profile = opts.profile ?? 'hiking-mountain';
  const alt = opts.alt ?? 0;
  const poly = mode === 'trail' && opts.avoid?.length ? avoidPolylines(opts.avoid, a, b) : '';
  const k = key(a, b, mode, mode === 'trail' ? `${profile}|${alt}|${poly}|${opts.maxLen ?? ''}` : '');
  const hit = cache.get(k);
  if (hit) return { ...hit, mode };
  if (mode === 'trail') {
    try {
      let pts: TrackPoint[] | null = null;
      let retraced = false;
      if (poly) {
        try {
          pts = await trailSegment(a, b, profile, alt, poly);
          if (opts.maxLen && pathLen(pts) > opts.maxLen) pts = null;
        } catch (e: any) {
          if (e?.name === 'AbortError') throw e;
          pts = null; // nessun tracciato alternativo: si torna sul più breve
        }
        retraced = !pts;
      }
      pts ??= await trailSegment(a, b, profile, alt);
      cache.set(k, { pts, retraced });
      return { pts, mode, retraced };
    } catch (e: any) {
      const pts = await lineSegment(a, b);
      return { pts, mode: 'line', error: e?.name === 'AbortError' ? 'tempo scaduto' : (e?.message ?? String(e)) };
    }
  }
  const pts = await lineSegment(a, b);
  cache.set(k, { pts });
  return { pts, mode };
}

/** Spuntoni più corti di così alle giunzioni sono tocchi imprecisi, non deviazioni volute. */
const SPUR_MAX = 60;

/**
 * Unisce i tratti togliendo i punti doppi alle giunzioni. Se un tratto torna indietro sulla
 * stessa strada del precedente per pochi metri (tappa messa appena fuori dal sentiero o
 * oltre un bivio) lo spuntone viene tolto; `keep[j]` lo impedisce alla giunzione j
 * (es. tappe con un nome, come una cima, che vanno raggiunte davvero).
 */
export function joinSegments(segs: TrackPoint[][], keep: boolean[] = []): TrackPoint[] {
  const out: TrackPoint[] = [];
  segs.forEach((seg, j) => {
    let s = seg;
    if (j > 0 && out.length > 1 && s.length > 1 && !keep[j - 1]) {
      // quanti punti, a ritroso dalla giunzione, l'inizio del tratto ripercorre
      let k = 0, len = 0;
      while (k + 1 < s.length && out.length - 2 - k >= 0 && dist(out[out.length - 2 - k], s[k + 1]) < 3) {
        len += dist(s[k], s[k + 1]);
        if (len > SPUR_MAX) { k = 0; break; }
        k++;
      }
      if (k > 0) { out.length -= k; s = s.slice(k); }
    }
    for (let i = 0; i < s.length; i++) {
      if (i === 0 && out.length && dist(out[out.length - 1], s[0]) < 1) continue;
      out.push(s[i]);
    }
  });
  return out;
}

// ---------------- navigazione ----------------
export interface NavState {
  /** Distanza dal percorso (m). */
  off: number;
  /** Metri percorsi lungo il percorso. */
  along: number;
  remaining: number;
  remainingGain: number;
  remainingLoss: number;
  /** Tempo stimato per arrivare (ms). */
  eta: number;
  /** Punto più vicino sul percorso. */
  snapped: LatLon;
  arrived: boolean;
}

/** Segue la posizione lungo un percorso: distanza dal tracciato, rimanente, dislivello e tempo. */
export class RouteFollower {
  private cum: number[];
  private gainAt: number[];
  private lossAt: number[];
  private total: number;
  private lastAlong = -1;

  constructor(readonly points: TrackPoint[]) {
    this.cum = cumulative(points);
    this.total = this.cum[this.cum.length - 1] ?? 0;
    // dislivello cumulativo (salita e discesa) campionato ogni 20 m e riportato su ogni punto
    const rs = resample(points, this.cum, 20);
    const eles = rs.map((r) => r.ele);
    const up = cumulativeGain(eles).gain;
    const down = cumulativeGain(eles.map((e) => (e == null ? null : -e))).gain;
    this.gainAt = this.cum.map((d) => up[Math.min(up.length - 1, Math.round(d / 20))] ?? 0);
    this.lossAt = this.cum.map((d) => down[Math.min(down.length - 1, Math.round(d / 20))] ?? 0);
  }

  get length() { return this.total; }

  /** Proiezione del punto p sul tratto i→i+1 (coordinate locali in metri). */
  private project(p: LatLon, i: number) {
    const a = this.points[i], b = this.points[i + 1];
    const kx = 111320 * Math.cos((p.lat * Math.PI) / 180), ky = 110540;
    const ax = (a.lon - p.lon) * kx, ay = (a.lat - p.lat) * ky;
    const bx = (b.lon - p.lon) * kx, by = (b.lat - p.lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    const t = L2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / L2)) : 0;
    const x = ax + t * dx, y = ay + t * dy;
    return { d: Math.hypot(x, y), t };
  }

  private best(p: LatLon, from: number, to: number) {
    let bi = -1, bd = Infinity, bt = 0;
    for (let i = Math.max(0, from); i < Math.min(this.points.length - 1, to); i++) {
      const r = this.project(p, i);
      if (r.d < bd) { bd = r.d; bi = i; bt = r.t; }
    }
    return { i: bi, d: bd, t: bt };
  }

  update(p: LatLon): NavState {
    const n = this.points.length;
    if (n < 2) return { off: 0, along: 0, remaining: 0, remainingGain: 0, remainingLoss: 0, eta: 0, snapped: p, arrived: true };
    // prima cerca vicino all'ultima posizione (evita salti nei percorsi andata/ritorno o ad anello)
    let r = { i: -1, d: Infinity, t: 0 };
    if (this.lastAlong >= 0) {
      let lo = 0, hi = n - 1;
      while (lo < n - 1 && this.cum[lo] < this.lastAlong - 300) lo++;
      hi = lo;
      while (hi < n - 1 && this.cum[hi] < this.lastAlong + 1500) hi++;
      r = this.best(p, lo, hi + 1);
    }
    if (r.d > 60) {
      const g = this.best(p, 0, n);
      if (g.d < r.d - 20) r = g;
    }
    const a = this.points[r.i], b = this.points[r.i + 1];
    const along = this.cum[r.i] + (this.cum[r.i + 1] - this.cum[r.i]) * r.t;
    if (r.d < 60) this.lastAlong = along;
    const gainNow = this.gainAt[r.i] + (this.gainAt[r.i + 1] - this.gainAt[r.i]) * r.t;
    const lossNow = this.lossAt[r.i] + (this.lossAt[r.i + 1] - this.lossAt[r.i]) * r.t;
    const remaining = Math.max(0, this.total - along);
    const remainingGain = Math.max(0, this.gainAt[n - 1] - gainNow);
    const remainingLoss = Math.max(0, this.lossAt[n - 1] - lossNow);
    return {
      off: r.d,
      along,
      remaining,
      remainingGain,
      remainingLoss,
      eta: hikeTime(remaining, remainingGain, remainingLoss),
      snapped: { lat: a.lat + (b.lat - a.lat) * r.t, lon: a.lon + (b.lon - a.lon) * r.t },
      arrived: remaining < 40 && r.d < 60,
    };
  }
}


