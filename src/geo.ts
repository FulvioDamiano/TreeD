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

/** Ricampiona la traccia a passo costante (m) lungo la distanza. `eleOf`: quota da usare per ogni punto. */
export function resample(
  points: TrackPoint[], cum: number[], step: number,
  eleOf: (p: TrackPoint, i: number) => number | null = elevationOf,
): Sample[] {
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
    const ea = eleOf(a, j), eb = eleOf(b, Math.min(j + 1, points.length - 1));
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

// ---- quote e dislivello ----
// Il GPS del telefono sbaglia la quota anche di 10–20 m da un punto all'altro: sommando
// le oscillazioni il dislivello cresce a vuoto (il difetto più segnalato delle app GPS).
// Quindi: quota del terreno (DEM) se c'è per quasi tutti i punti, altrimenti quota GPS
// smussata. Mai mescolate punto per punto (il GPS è riferito all'ellissoide: decine di
// metri di differenza col DEM producono salti finti). Stessa funzione dal vivo e al
// salvataggio, così i numeri non cambiano dopo aver salvato.

/** Passo di ricampionamento (m) e soglie di isteresi per il dislivello. */
const CLIMB_STEP = 20;
const CLIMB_THRESHOLD = { dem: 3, gps: 4 } as const;

export type EleSource = 'dem' | 'gps' | null;

/** Quote "affidabili" per punto (stessa fonte per tutta la traccia) e fonte usata. */
export function trackElevations(points: TrackPoint[]): { eles: (number | null)[]; source: EleSource } {
  const n = points.length;
  const nDem = points.reduce((c, p) => c + (p.dem != null ? 1 : 0), 0);
  const nGps = points.reduce((c, p) => c + (p.ele != null ? 1 : 0), 0);
  if (!n || (nDem === 0 && nGps === 0)) return { eles: points.map(() => null), source: null };
  if (nDem >= n * 0.8 || nDem >= nGps) return { eles: fillGaps(points.map((p) => p.dem ?? null)), source: 'dem' };
  return { eles: points.map((p) => p.ele ?? null), source: 'gps' };
}

/** Riempie i buchi (null) interpolando linearmente tra i valori vicini. */
function fillGaps(a: (number | null)[]): (number | null)[] {
  const out = a.slice();
  let prev = -1;
  for (let i = 0; i <= out.length; i++) {
    if (i < out.length && out[i] == null) continue;
    if (i - prev > 1) {
      for (let k = prev + 1; k < i; k++) {
        if (prev < 0) out[k] = i < out.length ? out[i] : null;
        else if (i >= out.length) out[k] = out[prev];
        else out[k] = out[prev]! + ((out[i]! - out[prev]!) * (k - prev)) / (i - prev);
      }
    }
    prev = i;
  }
  return out;
}

/** Media mobile (finestra ±k) che ignora i null. */
function smooth(a: (number | null)[], k: number): (number | null)[] {
  return a.map((v, i) => {
    if (v == null) return null;
    let s = 0, c = 0;
    for (let j = Math.max(0, i - k); j <= Math.min(a.length - 1, i + k); j++) {
      const x = a[j];
      if (x != null) { s += x; c++; }
    }
    return s / c;
  });
}

export interface Climb {
  gain: number;
  loss: number;
  minEle: number | null;
  maxEle: number | null;
  source: EleSource;
  /** Quote ricampionate a passo costante (già smussate se da GPS). */
  samples: (number | null)[];
}

/** Salita, discesa e quote min/max di una traccia (vedi nota sopra). */
export function climbOf(points: TrackPoint[], cum = cumulative(points)): Climb {
  const { eles, source } = trackElevations(points);
  if (points.length < 2 || source == null) return { gain: 0, loss: 0, minEle: null, maxEle: null, source, samples: [] };
  let samples = resample(points, cum, CLIMB_STEP, (_, i) => eles[i]).map((s) => s.ele);
  // GPS: media mobile su ~100 m, poi isteresi; il DEM è già liscio
  if (source === 'gps') samples = smooth(samples, 2);
  const { gain, loss } = cumulativeGain(samples, CLIMB_THRESHOLD[source]);
  const valid = samples.filter((e): e is number => e != null);
  return {
    gain: gain[gain.length - 1] ?? 0,
    loss,
    minEle: valid.length ? Math.min(...valid) : null,
    maxEle: valid.length ? Math.max(...valid) : null,
    source,
    samples,
  };
}

/**
 * Durata "attiva" (pause escluse) da usare al posto dell'orologio da parete quando
 * la registrazione la conosce. Il tempo in movimento non può superarla.
 */
export function withActiveTime(s: TrackStats, activeMs: number | null | undefined): TrackStats {
  if (activeMs == null || !(activeMs > 0)) return s;
  const duration = s.duration != null ? Math.min(s.duration, activeMs) : activeMs;
  return { ...s, duration, movingTime: s.movingTime != null ? Math.min(s.movingTime, duration) : s.movingTime };
}

/** Durata da orologio (primo → ultimo punto), ms. */
export function wallTime(points: TrackPoint[]): number | null {
  const t0 = points[0]?.time, t1 = points[points.length - 1]?.time;
  return t0 != null && t1 != null ? t1 - t0 : null;
}

/**
 * Ricalcolo delle statistiche (taglio, cambio attività): le pause della registrazione
 * non si vedono dai punti, quindi si riporta la differenza tra orologio e durata salvata.
 * Il risultato non scende mai sotto il tempo in movimento.
 */
export function keepPauses(s: TrackStats, prev: TrackStats, prevPoints: TrackPoint[]): TrackStats {
  const wall = wallTime(prevPoints);
  if (wall == null || prev.duration == null || s.duration == null) return s;
  const paused = wall - prev.duration;
  if (paused < 1000) return s;
  return withActiveTime(s, Math.max(s.movingTime ?? 0, s.duration - paused));
}

export function computeStats(points: TrackPoint[]): TrackStats {
  if (points.length < 2) {
    return { distance: 0, gain: 0, loss: 0, minEle: null, maxEle: null, duration: null, movingTime: null };
  }
  const cum = cumulative(points);
  const distance = cum[cum.length - 1];
  const c = climbOf(points, cum);
  const t0 = points[0].time, t1 = points[points.length - 1].time;
  return {
    distance,
    gain: c.gain,
    loss: c.loss,
    minEle: c.minEle,
    maxEle: c.maxEle,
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
