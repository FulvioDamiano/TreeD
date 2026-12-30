// Pianificazione percorsi e navigazione.
// Il calcolo sui sentieri usa BRouter (brouter.de, gratuito, senza chiave, profilo
// "hiking-mountain" che preferisce i sentieri e tiene conto della difficoltà).
// Senza rete i tratti vengono tracciati in linea retta con le quote dal modello del terreno.
import { computeStats, cumulative, dist, resample, cumulativeGain, destination, bearing, type TrackPoint } from './geo';
import { sampleElevations } from './dem';

export interface LatLon { lat: number; lon: number }
/** Tappa: può avere il nome del luogo scelto con la ricerca. */
export interface Waypoint extends LatLon { name?: string }
export type SegMode = 'trail' | 'line';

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

export function routeStats(points: TrackPoint[]): RouteStats {
  const s = computeStats(points);
  return { distance: s.distance, gain: s.gain, loss: s.loss, minEle: s.minEle, maxEle: s.maxEle, time: hikeTime(s.distance, s.gain, s.loss) };
}

// ---------------- calcolo dei tratti ----------------
const cache = new Map<string, TrackPoint[]>();
const key = (a: LatLon, b: LatLon, m: SegMode) => `${a.lat.toFixed(6)},${a.lon.toFixed(6)}|${b.lat.toFixed(6)},${b.lon.toFixed(6)}|${m}`;

async function trailSegment(a: LatLon, b: LatLon): Promise<TrackPoint[]> {
  const url = `https://brouter.de/brouter?lonlats=${a.lon.toFixed(6)},${a.lat.toFixed(6)}|${b.lon.toFixed(6)},${b.lat.toFixed(6)}` +
    `&profile=hiking-mountain&alternativeidx=0&format=geojson`;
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
 */
export async function segment(a: LatLon, b: LatLon, mode: SegMode): Promise<{ pts: TrackPoint[]; mode: SegMode; error?: string }> {
  const k = key(a, b, mode);
  const hit = cache.get(k);
  if (hit) return { pts: hit, mode };
  if (mode === 'trail') {
    try {
      const pts = await trailSegment(a, b);
      cache.set(k, pts);
      return { pts, mode };
    } catch (e: any) {
      const pts = await lineSegment(a, b);
      return { pts, mode: 'line', error: e?.name === 'AbortError' ? 'tempo scaduto' : (e?.message ?? String(e)) };
    }
  }
  const pts = await lineSegment(a, b);
  cache.set(k, pts);
  return { pts, mode };
}

/** Unisce i tratti togliendo i punti doppi alle giunzioni. */
export function joinSegments(segs: TrackPoint[][]): TrackPoint[] {
  const out: TrackPoint[] = [];
  for (const s of segs) {
    for (let i = 0; i < s.length; i++) {
      if (i === 0 && out.length && dist(out[out.length - 1], s[0]) < 1) continue;
      out.push(s[i]);
    }
  }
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


