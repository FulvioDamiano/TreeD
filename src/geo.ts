// Geometria e statistiche delle tracce.
import type { Activity, SkiStats } from './activity';

export interface TrackPoint {
  lat: number;
  lon: number;
  /** Quota GPS (m), può essere null. */
  ele: number | null;
  /** Timestamp ms epoch, può essere null (es. GPX pianificati). */
  time: number | null;
  /** Quota da modello digitale del terreno (m), più affidabile del GPS. */
  dem?: number | null;
}

export interface TrackStats {
  distance: number; // m
  gain: number; // m
  loss: number; // m
  minEle: number | null;
  maxEle: number | null;
  duration: number | null; // ms
  /** Tempo in movimento (soste escluse), ms. Assente nelle tracce salvate prima del diario. */
  movingTime?: number | null;
  /** Velocità massima (m/s), per sci e bici. */
  maxSpeed?: number | null;
  /** Solo sci: impianti esclusi. */
  ski?: SkiStats;
}

export interface TrackMeta {
  id: string;
  name: string;
  created: number;
  source: 'rec' | 'gpx';
  /** Trekking se assente (tracce salvate prima delle attività). */
  activity?: Activity;
  stats: TrackStats;
  /** Ultima modifica (ms), usato dalla sincronizzazione. */
  updatedAt?: number;
}

const R = 6371008.8;
export const toRad = (d: number) => (d * Math.PI) / 180;
export const toDeg = (r: number) => (r * 180) / Math.PI;

export function dist(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function bearing(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const φ1 = toRad(a.lat), φ2 = toRad(b.lat), Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function destination(lat: number, lon: number, brgDeg: number, d: number): { lat: number; lon: number } {
  const δ = d / R, θ = toRad(brgDeg), φ1 = toRad(lat), λ1 = toRad(lon);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: toDeg(φ2), lon: ((toDeg(λ2) + 540) % 360) - 180 };
}

export function cumulative(points: { lat: number; lon: number }[]): number[] {
  const out = new Array<number>(points.length);
  let acc = 0;
  for (let i = 0; i < points.length; i++) {
    if (i > 0) acc += dist(points[i - 1], points[i]);
    out[i] = acc;
  }
  return out;
}

export const elevationOf = (p: TrackPoint): number | null => p.dem ?? p.ele ?? null;

export interface Sample {
  lat: number;
  lon: number;
  ele: number | null;
  time: number | null;
  d: number;
}

/** Ricampiona la traccia a passo costante (m) lungo la distanza. */
export function resample(points: TrackPoint[], cum: number[], step: number): Sample[] {
  const total = cum[cum.length - 1] ?? 0;
  const n = Math.max(2, Math.floor(total / step) + 1);
  const out: Sample[] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const d = i === n - 1 ? total : i * step;
    while (j < cum.length - 2 && cum[j + 1] < d) j++;
    const a = points[j], b = points[Math.min(j + 1, points.length - 1)];
    const seg = cum[Math.min(j + 1, cum.length - 1)] - cum[j];
    const f = seg > 0 ? Math.min(1, Math.max(0, (d - cum[j]) / seg)) : 0;
    const ea = elevationOf(a), eb = elevationOf(b);
    out.push({
      lat: a.lat + (b.lat - a.lat) * f,
      lon: a.lon + (b.lon - a.lon) * f,
      ele: ea != null && eb != null ? ea + (eb - ea) * f : ea ?? eb,
      time: a.time != null && b.time != null ? a.time + (b.time - a.time) * f : a.time ?? b.time,
      d,
    });
  }
  return out;
}

/** Dislivello cumulativo con isteresi (filtra il rumore). Ritorna array cumulativo di salita. */
export function cumulativeGain(eles: (number | null)[], threshold = 3): { gain: number[]; loss: number } {
  const gain = new Array<number>(eles.length).fill(0);
  let ref: number | null = null, g = 0, l = 0;
  for (let i = 0; i < eles.length; i++) {
    const e = eles[i];
    if (e != null) {
      if (ref == null) ref = e;
      else if (e - ref >= threshold) { g += e - ref; ref = e; }
      else if (ref - e >= threshold) { l += ref - e; ref = e; }
    }
    gain[i] = g;
  }
  return { gain, loss: l };
}

export function computeStats(points: TrackPoint[]): TrackStats {
  if (points.length < 2) {
    return { distance: 0, gain: 0, loss: 0, minEle: null, maxEle: null, duration: null, movingTime: null };
  }
  const cum = cumulative(points);
  const distance = cum[cum.length - 1];
  const rs = resample(points, cum, 20);
  const eles = rs.map((s) => s.ele);
  const { gain, loss } = cumulativeGain(eles);
  const valid = eles.filter((e): e is number => e != null);
  const t0 = points[0].time, t1 = points[points.length - 1].time;
  return {
    distance,
    gain: gain[gain.length - 1] ?? 0,
    loss,
    minEle: valid.length ? Math.min(...valid) : null,
    maxEle: valid.length ? Math.max(...valid) : null,
    duration: t0 != null && t1 != null ? t1 - t0 : null,
    movingTime: movingTime(points),
  };
}

export function bounds(points: { lat: number; lon: number }[]): [[number, number], [number, number]] {
  let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
  }
  return [[minLon, minLat], [maxLon, maxLat]];
}

// ---- formattazione ----
export function fmtDist(m: number): string {
  if (m < 1000) return `${Math.round(m)} m`;
  const dec = m < 10000 ? 2 : 1;
  return `${(m / 1000).toLocaleString('it-IT', { minimumFractionDigits: dec, maximumFractionDigits: dec })} km`;
}
export const fmtEle = (m: number | null) => (m == null ? '–' : `${Math.round(m)} m`);
export function fmtDur(ms: number | null): string {
  if (ms == null) return '–';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
export const fmtDate = (t: number) =>
  new Date(t).toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' });

/**
 * Tempo in movimento: somma degli intervalli in cui la velocità media su ~30 s
 * supera 0,3 m/s (≈1 km/h). Le soste e i buchi lunghi senza spostamento non contano.
 */
export function movingTime(points: TrackPoint[]): number | null {
  const pts = points.filter((p) => p.time != null);
  if (pts.length < 2) return null;
  let total = 0;
  let i = 0;
  while (i < pts.length - 1) {
    // finestra di almeno 30 s (o fino al punto successivo se più distante)
    let j = i + 1;
    while (j < pts.length - 1 && pts[j].time! - pts[i].time! < 30_000) j++;
    const dt = pts[j].time! - pts[i].time!;
    let d = 0;
    for (let k = i; k < j; k++) d += dist(pts[k], pts[k + 1]);
    if (dt > 0 && d / (dt / 1000) >= 0.3) total += dt;
    i = j;
  }
  return total;
}
