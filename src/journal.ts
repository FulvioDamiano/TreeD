// Diario delle escursioni: una voce per escursione con i soli dati essenziali.
// È indipendente dalle tracce: si può modificare, aggiungere a mano, e resta
// anche se la traccia viene eliminata.
import type { TrackMeta } from './geo';
import { ACT, actOf, type Activity } from './activity';

export interface JournalEntry {
  id: string;
  /** Traccia collegata (se esiste ancora). */
  trackId?: string | null;
  date: number; // ms, giorno dell'escursione
  name: string;
  distance: number; // m
  /** Trekking e bici: salita. Sci: discesa sciata (impianti esclusi). */
  gain: number; // m
  maxEle: number | null; // m, quota massima
  /** Tempo in movimento (sci: sugli sci, impianti esclusi). */
  movingTime: number | null; // ms
  activity?: Activity;
  /** Sci e bici: velocità massima (m/s). */
  maxSpeed?: number | null;
  /** Sci: numero di discese. */
  runs?: number | null;
  notes?: string;
  updatedAt?: number;
}

/** Numeri della voce del diario ricavati dalla traccia, secondo l'attività. */
export function numbersFromTrack(meta: TrackMeta): Pick<JournalEntry, 'distance' | 'gain' | 'maxEle' | 'movingTime' | 'activity' | 'maxSpeed' | 'runs'> {
  const s = meta.stats;
  const activity = actOf(meta);
  if (activity === 'ski' && s.ski) {
    return { activity, distance: s.ski.skiDist, gain: s.ski.descent, maxEle: s.maxEle, movingTime: s.ski.skiTime ?? s.movingTime ?? null, maxSpeed: s.maxSpeed ?? null, runs: s.ski.runs };
  }
  return { activity, distance: s.distance, gain: s.gain, maxEle: s.maxEle, movingTime: s.movingTime ?? s.duration ?? null, maxSpeed: s.maxSpeed ?? null, runs: null };
}

export function entryFromTrack(meta: TrackMeta): JournalEntry {
  return { id: crypto.randomUUID(), trackId: meta.id, date: meta.created, name: meta.name, ...numbersFromTrack(meta), notes: '' };
}

// ---------------- filtri ----------------
export type Period = 'all' | 'year' | 'last30' | 'last365' | 'custom' | `y${number}`;

export interface Filter {
  period: Period;
  from?: string; // yyyy-mm-dd (solo custom)
  to?: string;
  text: string;
  /** Attività: tutte se assente. */
  act?: 'all' | Activity;
}

/** Etichette che dipendono dall'attività scelta nei filtri. */
export function labelsFor(act: Filter['act']) {
  const a = !act || act === 'all' ? null : act;
  return {
    gain: a === 'ski' ? 'Discesa' : a ? 'Salita' : 'Dislivello',
    gainLong: a === 'ski' ? 'Discesa sciata (m)' : a ? 'Dislivello in salita (m)' : 'Dislivello (m)',
    time: a ? ACT[a].time : 'In movimento',
    hours: a === 'ski' ? 'Ore sugli sci' : a === 'bike' ? 'Ore in sella' : a ? 'Ore di cammino' : 'Ore in movimento',
    km: a === 'ski' ? 'Km sciati' : 'Km',
  };
}

export function periodRange(f: Filter, now = new Date()): [number, number] {
  const y = now.getFullYear();
  const day = 86_400_000;
  switch (true) {
    case f.period === 'year': return [new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime()];
    case f.period === 'last30': return [now.getTime() - 30 * day, Infinity];
    case f.period === 'last365': return [now.getTime() - 365 * day, Infinity];
    case f.period.startsWith('y'): {
      const yy = parseInt(f.period.slice(1), 10);
      return [new Date(yy, 0, 1).getTime(), new Date(yy + 1, 0, 1).getTime()];
    }
    case f.period === 'custom': return [
      f.from ? new Date(f.from + 'T00:00').getTime() : -Infinity,
      f.to ? new Date(f.to + 'T00:00').getTime() + day : Infinity,
    ];
    default: return [-Infinity, Infinity];
  }
}

export function applyFilter(entries: JournalEntry[], f: Filter): JournalEntry[] {
  const [a, b] = periodRange(f);
  const q = f.text.trim().toLowerCase();
  return entries.filter((e) =>
    e.date >= a && e.date < b &&
    (!f.act || f.act === 'all' || actOf(e) === f.act) &&
    (!q || e.name.toLowerCase().includes(q) || (e.notes ?? '').toLowerCase().includes(q)));
}

export function yearsOf(entries: JournalEntry[]): number[] {
  return [...new Set(entries.map((e) => new Date(e.date).getFullYear()))].sort((a, b) => b - a);
}

// ---------------- aggregati ----------------
export interface Totals {
  count: number;
  distance: number;
  gain: number;
  movingTime: number;
  maxEle: number | null;
}

export function totals(entries: JournalEntry[]): Totals {
  let distance = 0, gain = 0, movingTime = 0, maxEle: number | null = null;
  for (const e of entries) {
    distance += e.distance;
    gain += e.gain;
    movingTime += e.movingTime ?? 0;
    if (e.maxEle != null && (maxEle == null || e.maxEle > maxEle)) maxEle = e.maxEle;
  }
  return { count: entries.length, distance, gain, movingTime, maxEle };
}

export interface RecordItem { label: string; entry: JournalEntry; value: string }

export function records(entries: JournalEntry[], fmt: { dist: (m: number) => string; dur: (ms: number) => string }): RecordItem[] {
  const best = (key: (e: JournalEntry) => number | null) =>
    entries.reduce<JournalEntry | null>((m, e) => {
      const v = key(e);
      return v != null && (m == null || v > (key(m) ?? -Infinity)) ? e : m;
    }, null);
  const out: RecordItem[] = [];
  const d = best((e) => e.distance);
  if (d) out.push({ label: 'La più lunga', entry: d, value: fmt.dist(d.distance) });
  const g = best((e) => e.gain);
  if (g) out.push({ label: actOf(g) === 'ski' ? 'Più discesa sciata' : 'Più dislivello', entry: g, value: `${Math.round(g.gain)} m ${actOf(g) === 'ski' ? 'D−' : 'D+'}` });
  const v = best((e) => e.maxSpeed ?? null);
  if (v?.maxSpeed) out.push({ label: 'Più veloce', entry: v, value: `${Math.round(v.maxSpeed * 3.6)} km/h` });
  const r = best((e) => e.runs ?? null);
  if (r?.runs) out.push({ label: 'Più discese', entry: r, value: `${r.runs} discese` });
  const h = best((e) => e.maxEle);
  if (h && h.maxEle != null) out.push({ label: 'Quota più alta', entry: h, value: `${Math.round(h.maxEle)} m` });
  const t = best((e) => e.movingTime);
  if (t && t.movingTime) out.push({ label: 'Più tempo in movimento', entry: t, value: fmt.dur(t.movingTime) });
  return out;
}

export type Metric = 'distance' | 'gain' | 'movingTime' | 'count';

/** Serie per il grafico: per mese (fino a 24 mesi) altrimenti per anno. */
export function series(entries: JournalEntry[], f: Filter, metric: Metric): { label: string; key: string; value: number }[] {
  if (!entries.length) return [];
  const dates = entries.map((e) => e.date);
  let [a, b] = periodRange(f);
  if (!isFinite(a)) a = Math.min(...dates);
  if (!isFinite(b)) b = Math.max(...dates, Date.now());
  const start = new Date(a), end = new Date(b - 1);
  const months = (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth() + 1;
  const byYear = months > 24;

  const buckets = new Map<string, { label: string; value: number }>();
  if (byYear) {
    for (let y = start.getFullYear(); y <= end.getFullYear(); y++) buckets.set(`${y}`, { label: `${y}`, value: 0 });
  } else {
    const d = new Date(start.getFullYear(), start.getMonth(), 1);
    for (let i = 0; i < months; i++) {
      const k = `${d.getFullYear()}-${d.getMonth()}`;
      const lbl = d.toLocaleDateString('it-IT', { month: 'short' }).replace('.', '');
      buckets.set(k, { label: months > 12 ? `${lbl} ${String(d.getFullYear()).slice(2)}` : lbl, value: 0 });
      d.setMonth(d.getMonth() + 1);
    }
  }
  for (const e of entries) {
    const d = new Date(e.date);
    const k = byYear ? `${d.getFullYear()}` : `${d.getFullYear()}-${d.getMonth()}`;
    const bkt = buckets.get(k);
    if (!bkt) continue;
    bkt.value += metric === 'count' ? 1 : metric === 'movingTime' ? (e.movingTime ?? 0) : e[metric];
  }
  return [...buckets].map(([key, v]) => ({ key, ...v }));
}

// ---------------- CSV ----------------
export function toCsv(entries: JournalEntry[]): string {
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const rows = entries.map((e) => [
    new Date(e.date).toISOString().slice(0, 10),
    ACT[actOf(e)].label,
    q(e.name),
    (e.distance / 1000).toFixed(2).replace('.', ','),
    Math.round(e.gain),
    e.maxEle != null ? Math.round(e.maxEle) : '',
    e.movingTime != null ? (e.movingTime / 3_600_000).toFixed(2).replace('.', ',') : '',
    e.maxSpeed ? Math.round(e.maxSpeed * 3.6) : '',
    e.runs ?? '',
    q(e.notes ?? ''),
  ].join(';'));
  // separatore ";" e virgola decimale: si apre correttamente in Excel italiano
  return '﻿' + ['Data;Attività;Nome;Km;Dislivello (m, sci: discesa);Quota max (m);Ore in movimento;Vel. max (km/h);Discese;Note', ...rows].join('\r\n');
}
