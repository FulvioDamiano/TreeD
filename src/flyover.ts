// Motore del "volo 3D": calcola, in modo deterministico per ogni istante t,
// posizione della telecamera e avanzamento della traccia. Lo stesso motore
// serve per l'anteprima in tempo reale e per il rendering del video fotogramma per fotogramma.
import * as maplibregl from 'maplibre-gl';
import {
  bearing, bounds, cumulative, cumulativeGain, destination, resample,
  type Sample, type TrackPoint,
} from './geo';
import { sampleElevations } from './dem';
import { EXAGGERATION, progressGradient, setHead, speedGradient } from './mapstyle';
import { liftRanges, type Activity } from './activity';

export interface FlyPrep {
  pts: Sample[]; // ricampionati, con quota DEM
  total: number;
  ele: number[]; // quota terreno per ogni campione (m)
  gain: number[]; // salita cumulativa
  heading: number[]; // direzione smussata
  cam: { lat: number; lon: number; alt: number }[];
  bounds: [[number, number], [number, number]];
  hasTime: boolean;
  activity: Activity;
  /** Per campione: in impianto (sci). */
  lift: boolean[];
  /** Per campione: velocità smussata (m/s), se la traccia ha i tempi. */
  speed: number[] | null;
  /** Per campione: peso nel tempo del video (impianti più veloci). */
  weight: number[];
  /** Distanza della telecamera rispetto a quella standard (1). */
  camScale: number;
}

/** Distanza della telecamera nel video: fattori rispetto alla distanza standard. */
export const CAM_DISTANCE = { near: 0.6, mid: 1, far: 1.6 } as const;
export type CamDistance = keyof typeof CAM_DISTANCE;

export interface FrameInfo {
  progress: number; // 0..1
  distance: number;
  ele: number;
  gain: number;
  elapsed: number | null; // ms dall'inizio, se la traccia ha i tempi
  speed: number | null; // m/s
  lift: boolean;
  /** Sosta su una foto: indice nella lista `holds` e avanzamento 0..1 della sosta. */
  photo?: { index: number; phase: number };
}

/** Durata (s) della sosta su ciascuna foto. */
export const PHOTO_HOLD = 3.2;
const progressOf = (s: number) => s - (0.3 * Math.sin(2 * Math.PI * s)) / (2 * Math.PI);
/** Inversa di progressOf (monotona) per bisezione. */
function sOfProgress(p: number) {
  let lo = 0, hi = 1;
  for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (progressOf(m) < p) lo = m; else hi = m; }
  return (lo + hi) / 2;
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const angleLerp = (a: number, b: number, f: number) => a + ((((b - a) % 360) + 540) % 360 - 180) * f;

export async function prepareFlyover(points: TrackPoint[], targetGain?: number, activity: Activity = 'trek', camScale = 1): Promise<FlyPrep> {
  const cum = cumulative(points);
  const total = cum[cum.length - 1];
  const step = Math.max(5, total / 1500);
  const pts = resample(points, cum, step);
  const n = pts.length;

  // quota terreno lungo la traccia
  const dem = await sampleElevations(pts);
  const ele = pts.map((p, i) => dem[i] ?? p.ele ?? 0);
  const { gain: rawGain } = cumulativeGain(ele);
  // scala la salita cumulativa per coincidere con le statistiche della traccia
  const g1 = rawGain[rawGain.length - 1];
  const k = targetGain != null && g1 > 0 ? targetGain / g1 : 1;
  const gain = rawGain.map((g) => g * k);

  // direzione: corda tra punti distanti ±w, poi media vettoriale su finestra larga
  const w = Math.max(1, Math.round(120 / step));
  const raw = pts.map((_, i) => bearing(pts[Math.max(0, i - w)], pts[Math.min(n - 1, i + w)]));
  const K = Math.max(1, Math.round(Math.min(total * 0.05, 700) / step));
  const heading = smoothAngles(raw, K);

  // telecamera dietro e sopra la posizione corrente
  const D = clamp(total * 0.06, 600, 2200) * camScale;
  const H = D * 0.45;
  const camXY = pts.map((p, i) => destination(p.lat, p.lon, heading[i] + 180, D));

  // controlla il terreno sotto la telecamera e lungo la linea di vista
  const fr = [0.25, 0.5, 0.75];
  const probes: { lat: number; lon: number }[] = [];
  camXY.forEach((c, i) => {
    probes.push(c);
    for (const f of fr) probes.push({ lat: lerp(c.lat, pts[i].lat, f), lon: lerp(c.lon, pts[i].lon, f) });
  });
  const pe = await sampleElevations(probes, 12);
  const E = EXAGGERATION;
  const req = pts.map((_, i) => {
    const tAlt = ele[i] * E;
    let a = tAlt + H;
    const g0 = pe[i * 4] ?? ele[i];
    a = Math.max(a, g0 * E + 120);
    fr.forEach((f, k) => {
      const g = (pe[i * 4 + 1 + k] ?? ele[i]) * E + 40;
      // punto a frazione f sulla linea camera->target deve stare sopra il terreno
      a = Math.max(a, (g - tAlt * f) / (1 - f));
    });
    return a;
  });
  // dilatazione + media mobile: niente scatti, ma sempre sopra il minimo richiesto
  const K2 = Math.max(1, Math.round(500 / step));
  const alt = boxAverage(dilate(req, K2), K2);

  // impianti (sci): intervalli di distanza percorsa in risalita
  const liftD = activity === 'ski' ? liftRanges(points).map(([a, b]) => [cum[a], cum[b]]) : [];
  const lift = pts.map((p) => liftD.some(([a, b]) => p.d >= a && p.d <= b));
  const hasTime = pts[0].time != null && pts[n - 1].time != null;
  let speed: number[] | null = null;
  if (hasTime) {
    const k = 2;
    const raw = pts.map((_, i) => {
      const a = pts[Math.max(0, i - k)], b = pts[Math.min(n - 1, i + k)];
      const dt = a.time != null && b.time != null ? (b.time - a.time) / 1000 : 0;
      return dt > 0 ? Math.min(45, (b.d - a.d) / dt) : 0;
    });
    speed = boxAverage(raw, 2);
  }
  return {
    pts, total, ele, gain, heading,
    cam: camXY.map((c, i) => ({ ...c, alt: alt[i] })),
    bounds: bounds(points),
    hasTime, activity, lift, speed,
    weight: lift.map((l) => (l ? 0.2 : 1)),
    camScale,
  };
}

function smoothAngles(a: number[], k: number): number[] {
  const n = a.length;
  const sx = new Float64Array(n + 1), sy = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    sx[i + 1] = sx[i] + Math.sin((a[i] * Math.PI) / 180);
    sy[i + 1] = sy[i] + Math.cos((a[i] * Math.PI) / 180);
  }
  return a.map((_, i) => {
    const lo = Math.max(0, i - k), hi = Math.min(n, i + k + 1);
    return (Math.atan2(sx[hi] - sx[lo], sy[hi] - sy[lo]) * 180) / Math.PI;
  });
}
function dilate(a: number[], k: number) {
  return a.map((_, i) => {
    let m = -Infinity;
    for (let j = Math.max(0, i - k); j <= Math.min(a.length - 1, i + k); j++) m = Math.max(m, a[j]);
    return m;
  });
}
function boxAverage(a: number[], k: number) {
  const s = new Float64Array(a.length + 1);
  a.forEach((v, i) => (s[i + 1] = s[i] + v));
  return a.map((_, i) => {
    const lo = Math.max(0, i - k), hi = Math.min(a.length, i + k + 1);
    return (s[hi] - s[lo]) / (hi - lo);
  });
}

interface Cam {
  center: [number, number];
  zoom: number;
  pitch: number;
  bearing: number;
}

export class Flyover {
  readonly intro = 3.5;
  readonly outro = 4.5;
  readonly main: number;
  readonly duration: number;
  private overview: Cam;
  /** Istanti (s, nel tempo di movimento) in cui iniziano le soste sulle foto. */
  private holdAt: number[];
  private hold: number;
  /** Peso cumulativo per campione: il video scorre a velocità costante in questa misura. */
  private W: Float64Array;
  private gradStops: [number, string][] | null;

  /** `holds`: avanzamenti (0..1, crescenti) in cui fermarsi per mostrare una foto. */
  constructor(private map: maplibregl.Map, private prep: FlyPrep, speed = 1, holds: number[] = []) {
    const n = prep.pts.length;
    this.W = new Float64Array(n);
    for (let i = 1; i < n; i++) this.W[i] = this.W[i - 1] + (prep.weight[i - 1] + prep.weight[i]) / 2;
    const effective = prep.total * (this.W[n - 1] / Math.max(1, n - 1));
    this.main = clamp((effective / 1000) * 3.2, 18, 80) / speed;
    this.holdAt = holds.map((h) => sOfProgress(this.eOfIdx(h * (n - 1))) * this.main);
    this.gradStops = this.buildGradient();
    this.hold = holds.length * PHOTO_HOLD;
    this.duration = this.intro + this.main + this.hold + this.outro;
    this.overview = this.computeOverview();
  }

  /** Frazione di "tempo video" (0..1) all'indice di campione idx. */
  private eOfIdx(idx: number) {
    const W = this.W, n = W.length;
    const i = clamp(Math.floor(idx), 0, n - 1), j = Math.min(n - 1, i + 1);
    return (W[i] + (W[j] - W[i]) * (idx - i)) / (W[n - 1] || 1);
  }
  /** Indice di campione alla frazione di "tempo video" e. */
  private idxOfE(e: number) {
    const W = this.W, n = W.length;
    const target = clamp(e, 0, 1) * W[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (W[m] <= target) lo = m; else hi = m; }
    const span = W[hi] - W[lo];
    return span > 0 ? lo + (target - W[lo]) / span : lo;
  }

  /** Sci e bici: colori per velocità (giallo chiaro = lento, rosso scuro = veloce; impianti grigi). */
  private buildGradient(): [number, string][] | null {
    const { speed, lift, pts, total, activity } = this.prep;
    if (!speed || activity === 'trek') return null;
    const vmax = activity === 'ski' ? 60 / 3.6 : 50 / 3.6;
    const n = pts.length;
    const step = Math.max(1, Math.ceil(n / 160));
    const out: [number, string][] = [];
    for (let i = 0; i < n; i += step) out.push([pts[i].d / (total || 1), lift[i] ? '#cbd5e1' : speedColor(speed[i] / vmax)]);
    return out;
  }

  private computeOverview(): Cam {
    const c = this.map.cameraForBounds(this.prep.bounds, { padding: 60 }) ?? {};
    const center = maplibregl.LngLat.convert(c.center ?? [this.prep.pts[0].lon, this.prep.pts[0].lat]);
    return {
      center: [center.lng, center.lat],
      zoom: (c.zoom ?? 12) - 0.35,
      pitch: 50,
      bearing: this.prep.heading[0] - 30,
    };
  }

  private camAt(idx: number): Cam {
    const { cam, pts, ele } = this.prep;
    const i = clamp(Math.floor(idx), 0, pts.length - 1);
    const j = Math.min(pts.length - 1, i + 1);
    const f = clamp(idx - i, 0, 1);
    const c = cam[i], c2 = cam[j], p = pts[i], p2 = pts[j];
    const from = new maplibregl.LngLat(lerp(c.lon, c2.lon, f), lerp(c.lat, c2.lat, f));
    const to = new maplibregl.LngLat(lerp(p.lon, p2.lon, f), lerp(p.lat, p2.lat, f));
    const o = this.map.calculateCameraOptionsFromTo(from, lerp(c.alt, c2.alt, f), to, lerp(ele[i], ele[j], f) * EXAGGERATION);
    const cc = maplibregl.LngLat.convert(o.center!);
    return { center: [cc.lng, cc.lat], zoom: o.zoom!, pitch: o.pitch!, bearing: o.bearing! };
  }

  private blend(a: Cam, b: Cam, f: number): Cam {
    return {
      center: [lerp(a.center[0], b.center[0], f), lerp(a.center[1], b.center[1], f)],
      zoom: lerp(a.zoom, b.zoom, f),
      pitch: lerp(a.pitch, b.pitch, f),
      bearing: angleLerp(a.bearing, b.bearing, f),
    };
  }

  /** Posiziona mappa e traccia all'istante t (secondi). */
  apply(t: number): FrameInfo {
    const { pts } = this.prep;
    const last = pts.length - 1;
    let progress: number;
    let cam: Cam;
    let photo: FrameInfo['photo'];

    if (t < this.intro) {
      progress = 0;
      const f = easeInOut(clamp((t - 0.6) / (this.intro - 0.6), 0, 1));
      cam = this.blend(this.overview, this.camAt(0), f);
    } else if (t < this.intro + this.main + this.hold) {
      // tempo di movimento: si tolgono le soste già fatte; durante una sosta la telecamera è ferma
      let tm = t - this.intro;
      for (let k = 0; k < this.holdAt.length; k++) {
        const h = this.holdAt[k];
        if (tm < h) break;
        if (tm < h + PHOTO_HOLD) { photo = { index: k, phase: (tm - h) / PHOTO_HOLD }; tm = h; break; }
        tm -= PHOTO_HOLD;
      }
      const s = clamp(tm / this.main, 0, 1);
      // velocità costante con lieve accelerazione/decelerazione agli estremi (monotona);
      // gli impianti pesano meno e passano più veloci
      const idx = this.idxOfE(progressOf(s));
      progress = idx / last;
      cam = this.camAt(idx);
    } else {
      progress = 1;
      const f = easeInOut(clamp((t - this.intro - this.main - this.hold) / (this.outro - 0.5), 0, 1));
      const end = this.overview;
      const target: Cam = { ...end, bearing: end.bearing + 40 };
      cam = this.blend(this.camAt(last), target, f);
    }

    this.map.jumpTo({ center: cam.center, zoom: cam.zoom, pitch: cam.pitch, bearing: cam.bearing });
    this.map.setPaintProperty('progress', 'line-gradient', this.gradStops ? speedGradient(this.gradStops, progress) : progressGradient(progress));

    const idx = progress * last;
    const i = Math.min(last, Math.floor(idx)), j = Math.min(last, i + 1), f = idx - i;
    const head = { lat: lerp(pts[i].lat, pts[j].lat, f), lon: lerp(pts[i].lon, pts[j].lon, f) };
    setHead(this.map, head);

    const t0 = pts[0].time, ti = pts[i].time, tj = pts[j].time;
    return {
      progress,
      distance: lerp(pts[i].d, pts[j].d, f),
      ele: lerp(this.prep.ele[i], this.prep.ele[j], f),
      gain: lerp(this.prep.gain[i], this.prep.gain[j], f),
      elapsed: this.prep.hasTime && t0 != null && ti != null && tj != null ? lerp(ti, tj, f) - t0 : null,
      photo,
      speed: this.prep.speed ? lerp(this.prep.speed[i], this.prep.speed[j], f) : null,
      lift: this.prep.lift[f < 0.5 ? i : j],
    };
  }
}

/** Rampa sequenziale calda per la velocità: 0 → giallo chiaro, 1 → rosso scuro. */
const RAMP: [number, [number, number, number]][] = [
  [0, [254, 240, 138]], [0.35, [251, 191, 36]], [0.65, [234, 88, 12]], [1, [153, 27, 27]],
];
export function speedColor(f: number): string {
  const x = clamp(f, 0, 1);
  let k = 0;
  while (k < RAMP.length - 2 && x > RAMP[k + 1][0]) k++;
  const [a, ca] = RAMP[k], [b, cb] = RAMP[k + 1];
  const t = (x - a) / (b - a || 1);
  const c = ca.map((v, i) => Math.round(v + (cb[i] - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
