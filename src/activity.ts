// Tipo di attività (trekking, sci, bici) e statistiche specifiche.
//
// Sci: gli impianti di risalita si riconoscono da soli: sono salite regolari con
// velocità verticale alta (≥ 0,3 m/s, cioè oltre 1000 m/h: a piedi o con le pelli si
// sale a 300–600 m/h). Tutto il resto è "sciato": da lì si ricavano discesa, numero
// di discese, km sciati e velocità massima.
import { cumulative, cumulativeGain, dist, movingTime, type TrackPoint, type TrackStats, computeStats } from './geo';

export type Activity = 'trek' | 'ski' | 'bike';
export const ACTIVITIES: Activity[] = ['trek', 'ski', 'bike'];

export const ACT: Record<Activity, { icon: string; label: string; name: string; time: string }> = {
  trek: { icon: '🥾', label: 'Trekking', name: 'Escursione', time: 'In cammino' },
  ski: { icon: '⛷️', label: 'Sci', name: 'Sciata', time: 'Sugli sci' },
  bike: { icon: '🚴', label: 'Bici', name: 'Giro in bici', time: 'In sella' },
};

export const actOf = (x?: { activity?: Activity } | null): Activity => x?.activity ?? 'trek';

export interface SkiStats {
  /** Metri di dislivello sciati (in discesa, impianti esclusi). */
  descent: number;
  runs: number;
  lifts: number;
  skiDist: number;
  liftDist: number;
  skiTime: number | null;
  liftTime: number | null;
}

/** Quota del terreno (per lo sciato). */
const elev = (p: TrackPoint) => p.dem ?? p.ele;
/** Quota del GPS, se c'è: in impianto segue la fune, mentre il terreno sotto può scendere e risalire. */
const elevGps = (p: TrackPoint) => p.ele ?? p.dem;

/** Tratti in impianto: coppie [da, a] di indici dei punti. */
export function liftRanges(points: TrackPoint[]): [number, number][] {
  const n = points.length;
  if (n < 10 || points[0].time == null) return [];
  // quota "riempita" (i buchi prendono il valore precedente) e lievemente smussata
  const raw: number[] = [];
  let last = elevGps(points.find((p) => elevGps(p) != null) ?? points[0]) ?? 0;
  for (const p of points) { const e = elevGps(p); if (e != null) last = e; raw.push(last); }
  const e = raw.map((_, i) => {
    let s = 0, c = 0;
    for (let k = Math.max(0, i - 2); k <= Math.min(n - 1, i + 2); k++) { s += raw[k]; c++; }
    return s / c;
  });
  // punti di svolta della quota (zig-zag con soglia di 10 m)
  const T = 10;
  const piv: number[] = [0];
  let dir = 0, ext = 0;
  for (let i = 1; i < n; i++) {
    if (dir === 0) {
      if (e[i] - e[0] >= T) { dir = 1; ext = i; } else if (e[0] - e[i] >= T) { dir = -1; ext = i; }
    } else if (dir === 1) {
      if (e[i] >= e[ext]) ext = i; else if (e[ext] - e[i] >= T) { piv.push(ext); dir = -1; ext = i; }
    } else {
      if (e[i] <= e[ext]) ext = i; else if (e[i] - e[ext] >= T) { piv.push(ext); dir = 1; ext = i; }
    }
  }
  if (ext !== piv[piv.length - 1]) piv.push(ext);
  if (piv[piv.length - 1] !== n - 1) piv.push(n - 1);

  const out: [number, number][] = [];
  for (let k = 0; k < piv.length - 1; k++) {
    const a = piv[k], b = piv[k + 1];
    const gain = e[b] - e[a];
    const ta = points[a].time, tb = points[b].time;
    if (gain < 40 || ta == null || tb == null || tb <= ta) continue;
    if (gain / ((tb - ta) / 1000) >= 0.3) out.push([a, b]);
  }
  // stazione intermedia o piccolo sbalzo: unisce risalite separate da meno di 2 minuti e 25 m di calo
  const merged: [number, number][] = [];
  for (const r of out) {
    const prev = merged[merged.length - 1];
    if (prev && points[r[0]].time! - points[prev[1]].time! < 120_000 && e[prev[1]] - Math.min(...e.slice(prev[1], r[0] + 1)) < 25) prev[1] = r[1];
    else merged.push([r[0], r[1]]);
  }
  // la coda alla partenza (fermi) non è risalita
  for (const r of merged) while (r[0] < r[1] - 1 && dist(points[r[0]], points[r[0] + 1]) < 10) r[0]++;
  return merged;
}

/** Velocità massima (m/s) su finestre di almeno 5 s, escludendo gli impianti. Scarta i salti del GPS. */
export function maxSpeed(points: TrackPoint[], exclude: [number, number][] = []): number | null {
  const pts = points.map((p, i) => ({ p, i })).filter((x) => x.p.time != null);
  if (pts.length < 3) return null;
  const inLift = (i: number) => exclude.some(([a, b]) => i >= a && i <= b);
  const speeds: number[] = [];
  let j = 0;
  for (let i = 0; i < pts.length; i++) {
    if (j < i) j = i;
    while (j < pts.length - 1 && pts[j].p.time! - pts[i].p.time! < 5000) j++;
    const dt = (pts[j].p.time! - pts[i].p.time!) / 1000;
    if (dt < 4 || dt > 30 || inLift(pts[i].i) || inLift(pts[j].i)) continue;
    const v = dist(pts[i].p, pts[j].p) / dt;
    if (v < 45) speeds.push(v); // oltre 160 km/h è un errore del GPS
  }
  if (!speeds.length) return null;
  speeds.sort((a, b) => b - a);
  // la seconda più alta: un singolo valore anomalo non fa il record
  return speeds[Math.min(1, speeds.length - 1)];
}

export function skiStats(points: TrackPoint[], lifts = liftRanges(points)): SkiStats {
  const cum = cumulative(points);
  let liftDist = 0, liftTime = 0;
  for (const [a, b] of lifts) {
    liftDist += cum[b] - cum[a];
    if (points[a].time != null && points[b].time != null) liftTime += points[b].time! - points[a].time!;
  }
  // tratti sciati: tra un impianto e l'altro
  const parts: [number, number][] = [];
  let from = 0;
  for (const [a, b] of lifts) { if (a > from) parts.push([from, a]); from = b; }
  if (from < points.length - 1) parts.push([from, points.length - 1]);
  let descent = 0, runs = 0, skiTime = 0;
  for (const [a, b] of parts) {
    const seg = points.slice(a, b + 1);
    const { loss } = cumulativeGain(seg.map(elev), 3);
    descent += loss;
    if (loss >= 30) runs++;
    skiTime += movingTime(seg) ?? 0;
  }
  const total = cum[cum.length - 1] ?? 0;
  return {
    descent, runs, lifts: lifts.length,
    skiDist: total - liftDist, liftDist,
    skiTime: points[0]?.time != null ? skiTime : null,
    liftTime: points[0]?.time != null ? liftTime : null,
  };
}

/** Statistiche complete per l'attività. */
export function statsFor(points: TrackPoint[], activity: Activity): TrackStats {
  const s = computeStats(points);
  if (activity === 'ski') {
    const lifts = liftRanges(points);
    s.ski = skiStats(points, lifts);
    s.maxSpeed = maxSpeed(points, lifts);
  } else if (activity === 'bike') {
    s.maxSpeed = maxSpeed(points);
  }
  return s;
}

/** Indovina l'attività da una traccia (per i GPX importati e come proposta al salvataggio). */
export function guessActivity(points: TrackPoint[]): Activity {
  const lifts = liftRanges(points);
  if (lifts.length >= 2) return 'ski';
  const s = computeStats(points);
  const mt = s.movingTime ?? s.duration;
  if (mt && s.distance / (mt / 1000) > 3.2) return 'bike'; // oltre ~11,5 km/h di media in movimento
  return 'trek';
}

export const kmh = (ms: number | null | undefined) => (ms == null ? '–' : `${Math.round(ms * 3.6)} km/h`);
