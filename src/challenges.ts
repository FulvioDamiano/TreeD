// "Sfide": sfide tra amici su km, dislivello, uscite e ore in movimento.
// Tre modi, anche insieme: classifica tra amici, obiettivo di squadra (i numeri di tutti
// si sommano verso un traguardo) e obiettivi personali (ognuno sceglie il suo).
// Ogni telefono calcola i propri totali dalle tracce salvate (registrate o importate)
// che iniziano nel periodo della sfida, e pubblica solo i numeri: nessuna posizione.
//
// Firestore:
//   challenges/{codice}               { name, owner, created, start, end, metrics[], activity, rank, personal, team? }
//                                      team = { metric, target }
//   challenges/{codice}/members/{uid} { name, totals: { km, gain, outings, hours }, personal?: { metric, target }, joined, updated }
//   challenges/{codice}/photos/{uid}  { photo }   (separata, come nei gruppi)
//   users/{uid}/challenges/{codice}   { name, joined }  le mie sfide, uguali su tutti i miei dispositivi
import './challenges.css';
import { Capacitor } from '@capacitor/core';
import { Share } from '@capacitor/share';
import { collection, deleteDoc, deleteField, doc, getDoc, getDocs, onSnapshot, setDoc } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { firestore, onUser } from './account';
import { getProfile, initials, onProfile } from './profile';
import { listTracks } from './db';
import { numbersFromTrack } from './journal';
import { actOf, type Activity } from './activity';
import type { TrackMeta } from './geo';

export type MetricKey = 'km' | 'gain' | 'outings' | 'hours';
type ActFilter = 'all' | Activity;
type Totals = Record<MetricKey, number>;
interface Target { metric: MetricKey; target: number }

export interface Challenge {
  code: string;
  name: string;
  owner: string;
  created: number;
  /** Inizio (incluso) e fine (esclusa), in ms. */
  start: number;
  end: number;
  metrics: MetricKey[];
  activity: ActFilter;
  rank: boolean;
  personal: boolean;
  team?: Target;
}

interface ChMember {
  uid: string;
  name: string;
  totals: Totals;
  personal?: Target;
  updated?: number;
  photo: string | null;
}

interface Deps {
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[], onOpen?: (box: HTMLElement) => void) => Promise<{ id: string; box: HTMLElement }>;
  toast: (m: string, ms?: number) => void;
  busy: (m: string | null) => void;
  escapeHtml: (s: string) => string;
  signIn: () => Promise<void>;
}

const DAY = 86_400_000;
const METRICS: MetricKey[] = ['km', 'gain', 'outings', 'hours'];
const LIMIT: Totals = { km: 100000, gain: 10000000, outings: 10000, hours: 20000 };
const native = Capacitor.isNativePlatform();

let D: Deps;
let user: User | null = null;
/** Le mie sfide (copia locale, per mostrarle e aggiornare i totali anche senza rete). */
let mine: Challenge[] = [];
const membersBy = new Map<string, Map<string, ChMember>>();
const photosBy = new Map<string, Map<string, string | null>>();
let view: { kind: 'list' } | { kind: 'detail'; code: string } = { kind: 'list' };
let unsubDetail: (() => void) | null = null;
const metricShown = new Map<string, MetricKey>();
let page: HTMLElement | null = null;

// ---------------- etichette e formati ----------------
const ACT_LABEL: Record<ActFilter, string> = { all: 'Tutte le attività', trek: '🥾 Trekking', ski: '⛷️ Sci', bike: '🚴 Bici' };
const ACT_ICON: Record<ActFilter, string> = { all: '🏔️', trek: '🥾', ski: '⛷️', bike: '🚴' };

function metricLabel(m: MetricKey, act: ActFilter = 'all') {
  return { km: act === 'ski' ? 'Km sciati' : 'Km', gain: act === 'ski' ? 'Discesa' : 'Dislivello', outings: 'Uscite', hours: 'Ore' }[m];
}

// 'always': anche 4.808 col punto (in italiano di norma solo da 5 cifre)
const nf = (v: number, d = 0) => v.toLocaleString('it-IT', { maximumFractionDigits: d, useGrouping: 'always' as unknown as boolean });
function fmtVal(m: MetricKey, v: number): string {
  switch (m) {
    case 'km': return `${nf(v, v < 100 ? 1 : 0)} km`;
    case 'gain': return `${nf(Math.round(v))} m`;
    case 'outings': return `${v} ${v === 1 ? 'uscita' : 'uscite'}`;
    case 'hours': return `${nf(v, 1)} h`;
  }
}
const fmtDay = (t: number, year = false) => new Date(t).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) }).replace('.', '');
function fmtRange(c: Challenge) {
  const last = c.end - 1;
  const sameYear = new Date(c.start).getFullYear() === new Date(last).getFullYear();
  return `${fmtDay(c.start, !sameYear)} – ${fmtDay(last, true)}`;
}
const isOver = (c: Challenge, now = Date.now()) => now >= c.end;
const notYet = (c: Challenge, now = Date.now()) => now < c.start;
function timeLeft(c: Challenge, now = Date.now()) {
  if (notYet(c, now)) { const d = Math.ceil((c.start - now) / DAY); return d <= 1 ? 'inizia domani' : `inizia tra ${d} giorni`; }
  if (isOver(c, now)) return 'conclusa';
  const d = Math.ceil((c.end - now) / DAY);
  if (d <= 1) { const h = Math.max(1, Math.ceil((c.end - now) / 3_600_000)); return `ultimo giorno · ${h} h alla fine`; }
  return `ancora ${d} giorni`;
}

// ---------------- traguardi divertenti ----------------
const PEAKS: [number, string][] = [
  [3538, 'il Rocciamelone'], [3841, 'il Monviso'], [4061, 'il Gran Paradiso'], [4478, 'il Cervino'], [4634, 'il Monte Rosa'],
  [4808, 'il Monte Bianco'], [5642, "l'Elbrus"], [5895, 'il Kilimangiaro'], [6961, "l'Aconcagua"], [8849, "l'Everest"],
];
const ROUTES: [number, string][] = [
  [42.195, 'una maratona'], [170, 'il Tour du Mont Blanc'], [800, 'il Cammino di Santiago'], [1000, 'la Grande Traversata delle Alpi'], [7000, 'il Sentiero Italia'],
];
function milestones(m: MetricKey): [number, string][] {
  if (m === 'gain') {
    const out = [...PEAKS];
    for (let k = 2; k <= 20; k++) out.push([8849 * k, `${k} volte l'Everest`]);
    return out;
  }
  if (m === 'km') return ROUTES;
  return [];
}
/** Frase sul traguardo raggiunto e il prossimo, per l'obiettivo di squadra. */
function milestoneText(m: MetricKey, v: number, act: ActFilter, over = false): string {
  const ms = milestones(m);
  if (!ms.length) return '';
  const passed = [...ms].reverse().find(([h]) => v >= h);
  const next = ms.find(([h]) => v < h);
  const verb = m === 'gain' ? (act === 'ski' ? 'sciato più di' : 'superato') : 'percorso più di';
  const unit = (h: number) => (m === 'gain' ? `${nf(h)} m` : `${nf(h, 1)} km`);
  const parts: string[] = [];
  if (passed) parts.push(`🎉 Avete ${verb} ${passed[1]} (${unit(passed[0])})`);
  if (next && !over) parts.push(`Prossima meta: ${next[1]}, mancano ${m === 'gain' ? `${nf(Math.ceil(next[0] - v))} m` : `${nf(next[0] - v, 1)} km`}`);
  return parts.join(' · ');
}

// ---------------- totali dalle mie tracce ----------------
const round1 = (x: number) => Math.round(x * 10) / 10;
const clamp = (m: MetricKey, x: number) => (Number.isFinite(x) ? Math.min(LIMIT[m], Math.max(0, x)) : 0);

/** Totali delle tracce che iniziano nel periodo della sfida e sono dell'attività scelta. */
export function totalsFor(c: Pick<Challenge, 'start' | 'end' | 'activity'>, tracks: TrackMeta[]): Totals {
  let km = 0, gain = 0, outings = 0, ms = 0;
  for (const t of tracks) {
    if (!(t.created >= c.start && t.created < c.end)) continue;
    if (c.activity !== 'all' && actOf(t) !== c.activity) continue;
    const n = numbersFromTrack(t); // sci: km e discesa sciati, impianti esclusi
    km += (n.distance || 0) / 1000;
    gain += n.gain || 0;
    ms += n.movingTime ?? 0;
    outings++;
  }
  return { km: clamp('km', round1(km)), gain: clamp('gain', Math.round(gain)), outings: clamp('outings', outings), hours: clamp('hours', round1(ms / 3_600_000)) };
}

// ---------------- dati ----------------
const cacheKey = () => `challenges:${user?.uid}`;
function saveCache() { if (user) localStorage.setItem(cacheKey(), JSON.stringify(mine)); }
function loadCache() { try { mine = JSON.parse(localStorage.getItem(cacheKey()) ?? '[]'); } catch { mine = []; } }

function fromDoc(code: string, d: any): Challenge {
  return {
    code, name: String(d.name ?? 'Sfida'), owner: String(d.owner ?? ''), created: Number(d.created ?? 0),
    start: Number(d.start), end: Number(d.end),
    metrics: (Array.isArray(d.metrics) ? d.metrics : ['km']).filter((m: any) => METRICS.includes(m)),
    activity: ['all', 'trek', 'ski', 'bike'].includes(d.activity) ? d.activity : 'all',
    rank: !!d.rank, personal: !!d.personal,
    ...(d.team && METRICS.includes(d.team.metric) ? { team: { metric: d.team.metric, target: Number(d.team.target) } } : {}),
  };
}
function memberFrom(uid: string, d: any, photo: string | null): ChMember {
  const t = d.totals ?? {};
  return {
    uid, name: String(d.name ?? '?'), photo, updated: d.updated,
    totals: { km: Number(t.km) || 0, gain: Number(t.gain) || 0, outings: Number(t.outings) || 0, hours: Number(t.hours) || 0 },
    ...(d.personal && METRICS.includes(d.personal.metric) ? { personal: { metric: d.personal.metric, target: Number(d.personal.target) } } : {}),
  };
}

/** Rilegge l'elenco delle mie sfide dal cloud (le stesse su tutti i miei dispositivi). */
async function loadMine() {
  const db = firestore();
  if (!db || !user) return;
  const uid = user.uid;
  try {
    const refs = await getDocs(collection(db, 'users', uid, 'challenges'));
    const list: Challenge[] = [];
    await Promise.all(refs.docs.map(async (r) => {
      const s = await getDoc(doc(db, 'challenges', r.id)).catch(() => null);
      if (s?.exists()) list.push(fromDoc(r.id, s.data()));
      else if (s) await deleteDoc(r.ref).catch(() => {}); // sfida eliminata dal creatore
    }));
    if (user?.uid !== uid) return;
    mine = list;
    saveCache();
  } catch (e) { console.warn('sfide', e); }
}

/** Schede e foto dei membri di una sfida (una lettura, per l'elenco). */
async function loadMembers(code: string) {
  const db = firestore();
  if (!db) return;
  try {
    const [ms, ps] = await Promise.all([
      getDocs(collection(db, 'challenges', code, 'members')),
      getDocs(collection(db, 'challenges', code, 'photos')).catch(() => null),
    ]);
    const photos = new Map(ps?.docs.map((d) => [d.id, (d.data().photo as string | null) ?? null]) ?? []);
    photosBy.set(code, photos);
    membersBy.set(code, new Map(ms.docs.map((d) => [d.id, memberFrom(d.id, d.data(), photos.get(d.id) ?? null)])));
  } catch (e) { console.warn('sfida', code, e); }
}

// ---------------- pubblicazione dei miei totali ----------------
const sentKey = (code: string) => `chSent:${user?.uid}:${code}`;
let pubTimer: number | undefined;
let pubRunning = false;
let pubAgain = false;
let lastPub = 0;

/** Aggiorna i miei totali in tutte le sfide (al massimo ogni 20 s; scrive solo se cambiano). */
function schedulePublish(delay = 3000) {
  clearTimeout(pubTimer);
  pubTimer = window.setTimeout(() => void publishAll(), Math.max(delay, lastPub + 20_000 - Date.now()));
}

async function publishAll(force = false) {
  const db = firestore();
  if (!db || !user || !mine.length) return;
  if (pubRunning) { pubAgain = true; return; }
  pubRunning = true;
  lastPub = Date.now();
  try {
    const tracks = await listTracks();
    const name = getProfile(user).name.slice(0, 40);
    // le sfide concluse da più di 30 giorni non cambiano più
    for (const c of mine.filter((c) => Date.now() < c.end + 30 * DAY)) {
      const totals = totalsFor(c, tracks);
      const key = JSON.stringify([name, totals]);
      if (!force && localStorage.getItem(sentKey(c.code)) === key) continue;
      try {
        await setDoc(doc(db, 'challenges', c.code, 'members', user.uid), { name, totals, updated: Date.now() }, { merge: true });
        localStorage.setItem(sentKey(c.code), key);
        const m = membersBy.get(c.code)?.get(user.uid);
        if (m) { m.totals = totals; m.name = name; }
      } catch (e) { console.warn('sfida: totali', c.code, e); }
    }
  } finally {
    pubRunning = false;
    if (pubAgain) { pubAgain = false; schedulePublish(); }
  }
  render();
}

// ---------------- azioni ----------------
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => ALPHA[b % ALPHA.length]).join('');

async function createChallenge(c: Omit<Challenge, 'code' | 'owner' | 'created'>): Promise<string> {
  const db = firestore();
  if (!db || !user) throw new Error('Serve l\'accesso con Google');
  let code = newCode();
  for (let i = 0; i < 5 && (await getDoc(doc(db, 'challenges', code))).exists(); i++) code = newCode();
  const data: Record<string, unknown> = {
    name: c.name, owner: user.uid, created: Date.now(), start: c.start, end: c.end,
    metrics: c.metrics, activity: c.activity, rank: c.rank, personal: c.personal,
  };
  if (c.team) data.team = c.team;
  await setDoc(doc(db, 'challenges', code), data);
  await joinChallenge(code);
  return code;
}

async function joinChallenge(raw: string): Promise<Challenge> {
  const db = firestore();
  if (!db || !user) throw new Error('Serve l\'accesso con Google');
  const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 6) throw new Error('Il codice ha 6 caratteri');
  const s = await getDoc(doc(db, 'challenges', code));
  if (!s.exists()) throw new Error('Nessuna sfida con questo codice');
  const c = fromDoc(code, s.data());
  const p = getProfile(user);
  const totals = totalsFor(c, await listTracks());
  const name = p.name.slice(0, 40);
  await setDoc(doc(db, 'challenges', code, 'members', user.uid), { name, totals, joined: Date.now(), updated: Date.now() }, { merge: true });
  localStorage.setItem(sentKey(code), JSON.stringify([name, totals]));
  await setDoc(doc(db, 'challenges', code, 'photos', user.uid), { photo: p.photo ?? null }).catch((e) => console.warn('foto sfida', e));
  await setDoc(doc(db, 'users', user.uid, 'challenges', code), { name: c.name, joined: Date.now() }).catch((e) => console.warn('le mie sfide', e));
  mine = [...mine.filter((x) => x.code !== code), c];
  saveCache();
  return c;
}

async function leaveChallenge(c: Challenge, alsoDelete = false) {
  const db = firestore();
  if (!db || !user) return;
  await deleteDoc(doc(db, 'challenges', c.code, 'members', user.uid)).catch(() => {});
  await deleteDoc(doc(db, 'challenges', c.code, 'photos', user.uid)).catch(() => {});
  if (alsoDelete) await deleteDoc(doc(db, 'challenges', c.code));
  await deleteDoc(doc(db, 'users', user.uid, 'challenges', c.code)).catch(() => {});
  localStorage.removeItem(sentKey(c.code));
  mine = mine.filter((x) => x.code !== c.code);
  membersBy.delete(c.code);
  saveCache();
}

async function setPersonal(c: Challenge, t: Target | null) {
  const db = firestore();
  if (!db || !user) return;
  await setDoc(doc(db, 'challenges', c.code, 'members', user.uid), { personal: t ?? deleteField(), updated: Date.now() }, { merge: true });
}

function describe(c: Challenge): string {
  const bits: string[] = [];
  if (c.team) bits.push(`obiettivo di squadra ${fmtVal(c.team.metric, c.team.target)}`);
  if (c.rank) bits.push(`classifica su ${c.metrics.map((m) => metricLabel(m, c.activity).toLowerCase()).join(', ')}`);
  if (c.personal) bits.push('obiettivi personali');
  return bits.join(' + ');
}

async function invite(c: Challenge) {
  const text = `Ti sfido su TreeD! “${c.name}” (${fmtRange(c)}): ${describe(c)}. Entra con il codice ${c.code} (Amici → Sfide).`;
  try {
    if (native) await Share.share({ title: 'Sfida TreeD', text });
    else if (navigator.share) await navigator.share({ title: 'Sfida TreeD', text });
    else { await navigator.clipboard.writeText(text); D.toast('Invito copiato: incollalo su WhatsApp'); }
  } catch { /* annullato */ }
}

const errMsg = (e: any) => e?.code === 'permission-denied'
  ? 'Permesso negato dal database: vanno pubblicate le nuove regole (vedi “PER TE”)'
  : (e?.message ?? String(e));

// ---------------- creazione ----------------
type Preset = 'week' | 'month' | 'next30' | 'custom';
interface Draft {
  name: string; rank: boolean; team: boolean; personal: boolean; metrics: MetricKey[]; activity: ActFilter;
  preset: Preset; from: string; to: string; teamMetric: MetricKey; teamTarget: string;
}
const pad2 = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

export function presetRange(p: Preset, from: string, to: string, now = new Date()): [number, number] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  switch (p) {
    case 'week': {
      const mon = new Date(today); mon.setDate(today.getDate() - ((today.getDay() + 6) % 7));
      const next = new Date(mon); next.setDate(mon.getDate() + 7);
      return [mon.getTime(), next.getTime()];
    }
    case 'month': return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime()];
    case 'next30': { const e = new Date(today); e.setDate(today.getDate() + 30); return [today.getTime(), e.getTime()]; }
    case 'custom': {
      const a = new Date(from + 'T00:00'), b = new Date(to + 'T00:00');
      b.setDate(b.getDate() + 1); // la data di fine è inclusa
      return [a.getTime(), b.getTime()];
    }
  }
}

const TEAM_PRESETS: { label: string; metric: MetricKey; target: number }[] = [
  { label: 'Everest 8.849 m', metric: 'gain', target: 8849 },
  { label: 'Monte Bianco 4.808 m', metric: 'gain', target: 4808 },
  { label: '1.000 km', metric: 'km', target: 1000 },
  { label: '50 uscite', metric: 'outings', target: 50 },
  { label: '100 ore', metric: 'hours', target: 100 },
];

function createForm(d: Draft): string {
  const e = D.escapeHtml;
  const tog = (group: string, val: string, label: string, on: boolean, hint = '') =>
    `<button type="button" class="ch-tog${on ? ' on' : ''}" data-g="${group}" data-v="${val}">${label}${hint ? `<small>${hint}</small>` : ''}</button>`;
  const now = new Date();
  const monthName = now.toLocaleDateString('it-IT', { month: 'long' });
  return `<h3>Nuova sfida</h3>
  <div class="ch-form">
    <input type="text" id="chfName" maxlength="60" placeholder="Nome (es. Gennaio in montagna)" value="${e(d.name)}" />
    <div class="ch-lbl">Tipo di sfida <small>(anche più di uno)</small></div>
    <div class="ch-togs col">
      ${tog('kind', 'rank', 'Classifica tra amici', d.rank, 'chi fa di più')}
      ${tog('kind', 'team', 'Obiettivo di squadra', d.team, 'i numeri di tutti si sommano')}
      ${tog('kind', 'personal', 'Obiettivi personali', d.personal, 'ognuno sceglie il suo traguardo')}
    </div>
    <div class="ch-team-box${d.team ? '' : ' hidden'}">
      <div class="ch-lbl">Traguardo di squadra</div>
      <div class="ch-togs wrap">${TEAM_PRESETS.map((p, i) => `<button type="button" class="ch-chip" data-tp="${i}">${p.label}</button>`).join('')}</div>
      <div class="ch-row">
        <input type="number" id="chfTarget" inputmode="decimal" min="1" placeholder="Traguardo" value="${e(d.teamTarget)}" />
        <select id="chfTeamMetric">${METRICS.map((m) => `<option value="${m}"${m === d.teamMetric ? ' selected' : ''}>${{ km: 'km', gain: 'm di dislivello', outings: 'uscite', hours: 'ore' }[m]}</option>`).join('')}</select>
      </div>
    </div>
    <div class="ch-lbl">Cosa conta</div>
    <div class="ch-togs grid2">
      ${METRICS.map((m) => tog('metric', m, `${{ km: 'Km', gain: 'Dislivello', outings: 'N. di uscite', hours: 'Ore in movimento' }[m]}`, d.metrics.includes(m))).join('')}
    </div>
    <div class="ch-lbl">Attività</div>
    <div class="ch-togs seg">
      ${(['all', 'trek', 'ski', 'bike'] as ActFilter[]).map((a) => tog('act', a, a === 'all' ? 'Tutte' : ACT_LABEL[a], d.activity === a)).join('')}
    </div>
    <div class="ch-lbl">Durata</div>
    <div class="ch-togs grid2">
      ${tog('preset', 'week', 'Questa settimana', d.preset === 'week')}
      ${tog('preset', 'month', `Questo mese <small>(${monthName})</small>`, d.preset === 'month')}
      ${tog('preset', 'next30', 'Prossimi 30 giorni', d.preset === 'next30')}
      ${tog('preset', 'custom', 'Date a scelta', d.preset === 'custom')}
    </div>
    <div class="ch-row ch-dates${d.preset === 'custom' ? '' : ' hidden'}">
      <label>Dal<input type="date" id="chfFrom" value="${d.from}" /></label>
      <label>Al<input type="date" id="chfTo" value="${d.to}" /></label>
    </div>
    <p class="ch-note" id="chfSummary"></p>
  </div>`;
}

/** Legge il modulo nella bozza. */
function readForm(box: HTMLElement, d: Draft) {
  const v = (id: string) => (box.querySelector<HTMLInputElement>(`#${id}`)?.value ?? '');
  d.name = v('chfName').trim();
  d.teamTarget = v('chfTarget');
  d.teamMetric = (v('chfTeamMetric') || d.teamMetric) as MetricKey;
  d.from = v('chfFrom') || d.from;
  d.to = v('chfTo') || d.to;
}

function wireForm(box: HTMLElement, d: Draft) {
  const summary = () => {
    readForm(box, d);
    const el = box.querySelector('#chfSummary');
    if (!el) return;
    const [a, b] = presetRange(d.preset, d.from, d.to);
    el.textContent = Number.isFinite(a) && Number.isFinite(b) && b > a
      ? `Dal ${fmtDay(a, true)} al ${fmtDay(b - 1, true)} · contano le uscite salvate in TreeD (registrate o importate) che iniziano nel periodo.`
      : 'Controlla le date.';
  };
  box.querySelectorAll<HTMLButtonElement>('.ch-tog').forEach((b) => b.addEventListener('click', () => {
    const g = b.dataset.g!, v = b.dataset.v!;
    if (g === 'kind') {
      const k = v as 'rank' | 'team' | 'personal';
      d[k] = !d[k];
      b.classList.toggle('on', d[k]);
      box.querySelector('.ch-team-box')?.classList.toggle('hidden', !d.team);
    } else if (g === 'metric') {
      const m = v as MetricKey;
      if (d.metrics.includes(m)) { if (d.metrics.length > 1) d.metrics = d.metrics.filter((x) => x !== m); }
      else d.metrics = METRICS.filter((x) => x === m || d.metrics.includes(x));
      box.querySelectorAll<HTMLElement>('.ch-tog[data-g=metric]').forEach((x) => x.classList.toggle('on', d.metrics.includes(x.dataset.v as MetricKey)));
    } else {
      if (g === 'act') d.activity = v as ActFilter;
      if (g === 'preset') { d.preset = v as Preset; box.querySelector('.ch-dates')?.classList.toggle('hidden', d.preset !== 'custom'); }
      box.querySelectorAll<HTMLElement>(`.ch-tog[data-g=${g}]`).forEach((x) => x.classList.toggle('on', x === b));
    }
    summary();
  }));
  box.querySelectorAll<HTMLButtonElement>('[data-tp]').forEach((b) => b.addEventListener('click', () => {
    const p = TEAM_PRESETS[Number(b.dataset.tp)];
    box.querySelector<HTMLInputElement>('#chfTarget')!.value = String(p.target);
    box.querySelector<HTMLSelectElement>('#chfTeamMetric')!.value = p.metric;
    if (!d.metrics.includes(p.metric)) {
      d.metrics = METRICS.filter((x) => x === p.metric || d.metrics.includes(x));
      box.querySelectorAll<HTMLElement>('.ch-tog[data-g=metric]').forEach((x) => x.classList.toggle('on', d.metrics.includes(x.dataset.v as MetricKey)));
    }
    if (!box.querySelector<HTMLInputElement>('#chfName')!.value.trim()) box.querySelector<HTMLInputElement>('#chfName')!.value = p.metric === 'gain' && p.target === 8849 ? "Saliamo l'Everest" : `Sfida: ${p.label.replace(/^\S+\s/, '')}`;
    summary();
  }));
  box.querySelectorAll('input, select').forEach((i) => i.addEventListener('change', summary));
  summary();
}

/** Controlla la bozza: restituisce la sfida o un messaggio d'errore. */
function validate(d: Draft): Omit<Challenge, 'code' | 'owner' | 'created'> | string {
  if (!d.rank && !d.team && !d.personal) return 'Scegli almeno un tipo di sfida';
  const [start, end] = presetRange(d.preset, d.from, d.to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 'Le date non vanno bene: la fine deve venire dopo l\'inizio';
  if (end - start > 366 * DAY) return 'Una sfida dura al massimo un anno';
  if (end <= Date.now()) return 'La sfida finirebbe nel passato';
  let team: Target | undefined;
  if (d.team) {
    const t = Number(String(d.teamTarget).replace(',', '.'));
    if (!(t > 0)) return 'Scrivi il traguardo di squadra (es. 8849 m)';
    if (t > LIMIT[d.teamMetric]) return 'Traguardo di squadra troppo grande';
    team = { metric: d.teamMetric, target: d.teamMetric === 'outings' ? Math.round(t) : t };
  }
  const metrics = team && !d.metrics.includes(team.metric) ? METRICS.filter((m) => m === team!.metric || d.metrics.includes(m)) : d.metrics;
  const name = d.name || (team?.metric === 'gain' && team.target === 8849 ? "Saliamo l'Everest" : `Sfida di ${new Date(start).toLocaleDateString('it-IT', { month: 'long' })}`);
  return { name: name.slice(0, 60), start, end, metrics, activity: d.activity, rank: d.rank, personal: d.personal, ...(team ? { team } : {}) };
}

async function createDialog() {
  const today = new Date();
  const in30 = new Date(today); in30.setDate(today.getDate() + 30);
  const d: Draft = {
    name: '', rank: true, team: false, personal: false, metrics: ['km', 'gain'], activity: 'all',
    preset: 'month', from: ymd(today), to: ymd(in30), teamMetric: 'gain', teamTarget: '',
  };
  for (;;) {
    const r = await D.dialog(createForm(d), [{ id: 'no', label: 'Annulla' }, { id: 'ok', label: 'Crea la sfida', cls: 'primary' }], (box) => wireForm(box, d));
    if (r.id !== 'ok') return;
    readForm(r.box, d);
    const c = validate(d);
    if (typeof c === 'string') { D.toast(c, 4000); continue; }
    try {
      D.busy('Creo la sfida…');
      const code = await createChallenge(c);
      D.busy(null);
      openDetail(code);
      const r2 = await D.dialog(`<h3>Sfida creata</h3><p>Manda agli amici il codice <b class="ch-bigcode">${code}</b>: lo inseriscono in “Amici → Sfide”.</p>`,
        [{ id: 'later', label: 'Dopo' }, { id: 'invite', label: '↗ Invita', cls: 'primary' }]);
      if (r2.id === 'invite') await invite(mine.find((x) => x.code === code)!);
    } catch (e) { D.busy(null); D.toast(errMsg(e), 5000); }
    return;
  }
}

async function personalDialog(c: Challenge) {
  const me = user && membersBy.get(c.code)?.get(user.uid);
  const cur = me?.personal;
  const metric0 = cur?.metric ?? c.metrics[0];
  const sugg: Record<MetricKey, number[]> = { km: [50, 100, 200, 500], gain: [2000, 5000, 8849, 15000], outings: [4, 8, 12, 20], hours: [10, 20, 40, 80] };
  const html = `<h3>Il mio obiettivo</h3>
    <p>Un traguardo tutto tuo per “${D.escapeHtml(c.name)}”: gli amici vedono a che punto sei.</p>
    <div class="ch-form">
      <div class="ch-togs seg" id="chpMetric">${c.metrics.map((m) => `<button type="button" class="ch-tog${m === metric0 ? ' on' : ''}" data-v="${m}">${metricLabel(m, c.activity)}</button>`).join('')}</div>
      <div class="ch-togs wrap" id="chpSugg"></div>
      <input type="number" id="chpTarget" inputmode="decimal" min="1" value="${cur ? cur.target : ''}" placeholder="Traguardo" />
    </div>`;
  let metric = metric0;
  const buttons = [{ id: 'no', label: 'Annulla' }, ...(cur ? [{ id: 'del', label: 'Togli', cls: 'danger' }] : []), { id: 'ok', label: 'Salva', cls: 'primary' }];
  const r = await D.dialog(html, buttons, (box) => {
    const paintSugg = () => {
      box.querySelector('#chpSugg')!.innerHTML = sugg[metric].map((v) => `<button type="button" class="ch-chip" data-sv="${v}">${fmtVal(metric, v)}</button>`).join('');
      box.querySelectorAll<HTMLButtonElement>('[data-sv]').forEach((b) => b.addEventListener('click', () => { box.querySelector<HTMLInputElement>('#chpTarget')!.value = b.dataset.sv!; }));
    };
    box.querySelectorAll<HTMLButtonElement>('#chpMetric .ch-tog').forEach((b) => b.addEventListener('click', () => {
      metric = b.dataset.v as MetricKey;
      box.querySelectorAll('#chpMetric .ch-tog').forEach((x) => x.classList.toggle('on', x === b));
      paintSugg();
    }));
    paintSugg();
  });
  try {
    if (r.id === 'del') { await setPersonal(c, null); D.toast('Obiettivo tolto'); }
    if (r.id !== 'ok') return;
    const t = Number(r.box.querySelector<HTMLInputElement>('#chpTarget')!.value.replace(',', '.'));
    if (!(t > 0) || t > LIMIT[metric]) { D.toast('Scrivi un traguardo valido'); return; }
    await setPersonal(c, { metric, target: metric === 'outings' ? Math.round(t) : t });
    D.toast(`Obiettivo: ${fmtVal(metric, t)} 💪`);
  } catch (e) { D.toast(errMsg(e), 5000); }
}

// ---------------- disegno ----------------
const safePhoto = (p: string | null) =>
  p && (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p) || /^https:\/\/lh3\.googleusercontent\.com\/[\w\-./=?&%]+$/.test(p)) ? p : null;
const COLORS = ['#22c55e', '#38bdf8', '#f472b6', '#fbbf24', '#a78bfa', '#fb923c', '#2dd4bf', '#f87171'];
/** Colori dei partecipanti di una sfida: tutti diversi (fino a 8) e uguali su tutti i telefoni. */
let palette = new Map<string, string>();
function setPalette(ms: ChMember[]) { palette = new Map([...ms].map((m) => m.uid).sort().map((u, i) => [u, COLORS[i % COLORS.length]])); }
function colorOf(uid: string) {
  const c = palette.get(uid);
  if (c) return c;
  let h = 0; for (const ch of uid) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}
function avatar(m: ChMember, cls = '') {
  const p = safePhoto(m.photo);
  const style = `--ch-c:${colorOf(m.uid)};${p ? `background-image:url(&quot;${D.escapeHtml(p)}&quot;)` : ''}`;
  return `<span class="ch-av ${cls}" style="${style}">${p ? '' : D.escapeHtml(initials(m.name))}</span>`;
}
const youTag = (m: ChMember) => (m.uid === user?.uid ? ' <i>(tu)</i>' : '');

/** Classifica per una misura: posizione con pari merito. */
function ranking(ms: ChMember[], metric: MetricKey) {
  const sorted = [...ms].sort((a, b) => b.totals[metric] - a.totals[metric] || a.name.localeCompare(b.name));
  return sorted.map((m) => ({ m, v: m.totals[metric], pos: 1 + sorted.filter((x) => x.totals[metric] > m.totals[metric]).length }));
}
const MEDAL = ['', '🥇', '🥈', '🥉'];

function podiumHtml(rows: ReturnType<typeof ranking>, metric: MetricKey) {
  const top = rows.filter((r) => r.v > 0).slice(0, 3);
  if (!top.length) return '';
  // ordine sul podio: 2° 1° 3°
  const order = [top[1], top[0], top[2]].filter(Boolean);
  return `<div class="ch-podium">${order.map((r) => `<div class="ch-step p${Math.min(r.pos, 3)}">
      ${avatar(r.m, 'lg')}<b>${D.escapeHtml(r.m.name)}</b><span class="ch-val">${fmtVal(metric, r.v)}</span>
      <div class="ch-block"><span>${MEDAL[Math.min(r.pos, 3)]}</span></div></div>`).join('')}</div>`;
}

function boardHtml(c: Challenge, ms: ChMember[]) {
  const metric = metricShown.get(c.code) && c.metrics.includes(metricShown.get(c.code)!) ? metricShown.get(c.code)! : c.metrics[0];
  const rows = ranking(ms, metric);
  const best = Math.max(1e-9, ...rows.map((r) => r.v));
  const tabs = c.metrics.length > 1
    ? `<div class="ch-seg">${c.metrics.map((m) => `<button data-metric="${m}" class="${m === metric ? 'on' : ''}">${metricLabel(m, c.activity)}</button>`).join('')}</div>` : '';
  const nobody = rows.every((r) => r.v === 0);
  return `<section class="ch-card ch-board"><h3>${isOver(c) ? 'Classifica finale' : 'Classifica'}</h3>${tabs}
    ${nobody ? `<p class="ch-empty">${notYet(c) ? 'La sfida non è ancora iniziata.' : 'Ancora nessuna uscita nel periodo: chi inizia? 💪'}</p>` : podiumHtml(rows, metric)}
    <ol class="ch-rows">${rows.map((r) => `<li class="${r.m.uid === user?.uid ? 'me' : ''}">
      <em>${r.v > 0 && r.pos <= 3 ? MEDAL[r.pos] : r.pos}</em>${avatar(r.m, 'sm')}
      <div class="ch-who"><b>${D.escapeHtml(r.m.name)}${youTag(r.m)}</b><span class="ch-bar"><i style="width:${(r.v / best) * 100}%;background:${colorOf(r.m.uid)}"></i></span></div>
      <span class="ch-val">${fmtVal(metric, r.v)}</span></li>`).join('')}</ol></section>`;
}

function teamHtml(c: Challenge, ms: ChMember[]) {
  if (!c.team) return '';
  const { metric, target } = c.team;
  const sum = ms.reduce((s, m) => s + m.totals[metric], 0);
  const pct = Math.min(100, (sum / target) * 100);
  const done = sum >= target;
  const segs = [...ms].sort((a, b) => b.totals[metric] - a.totals[metric]).filter((m) => m.totals[metric] > 0)
    .map((m) => `<i style="width:${Math.min(100, (m.totals[metric] / Math.max(target, sum)) * 100)}%;background:${colorOf(m.uid)}" title="${D.escapeHtml(m.name)}"></i>`).join('');
  // tacche dei traguardi (non troppo fitte: almeno il 12% della barra tra l'una e l'altra)
  const scale = Math.max(target, sum);
  let lastTick = -Infinity;
  const ticks = milestones(metric).filter(([h]) => metric !== 'gain' || h === 4808 || h % 8849 === 0).filter(([h]) => {
    if (h >= target * 0.98 || h - lastTick < scale * 0.12) return false;
    lastTick = h;
    return true;
  })
    .map(([h, n]) => `<span class="ch-tick${sum >= h ? ' ok' : ''}" style="left:${(h / Math.max(target, sum)) * 100}%" title="${D.escapeHtml(n)}"></span>`).join('');
  const msg = milestoneText(metric, sum, c.activity, isOver(c));
  const left = target - sum;
  const legend = [...ms].filter((m) => m.totals[metric] > 0).sort((a, b) => b.totals[metric] - a.totals[metric])
    .map((m) => `<span><i style="background:${colorOf(m.uid)}"></i>${D.escapeHtml(m.name)} ${fmtVal(metric, m.totals[metric])}</span>`).join('');
  return `<section class="ch-card ch-team${done ? ' done' : ''}"><h3>Obiettivo di squadra</h3>
    <div class="ch-big"><b>${fmtVal(metric, sum)}</b><span>di ${fmtVal(metric, target)}</span><em>${Math.floor(pct)}%</em></div>
    <div class="ch-stack">${segs}${ticks}</div>
    ${legend ? `<div class="ch-legend">${legend}</div>` : ''}
    <p class="ch-msg">${done ? 'Obiettivo raggiunto! Grandi!' : isOver(c) ? `Mancavano ${fmtVal(metric, left)}.` : `Mancano ${fmtVal(metric, left)}${msg ? '' : '.'}`}${msg ? `<br>${D.escapeHtml(msg)}` : ''}</p></section>`;
}

function personalHtml(c: Challenge, ms: ChMember[]) {
  if (!c.personal) return '';
  const me = ms.find((m) => m.uid === user?.uid);
  const rows = [...ms].sort((a, b) => (a.uid === user?.uid ? -1 : b.uid === user?.uid ? 1 : 0)
    || Number(!!b.personal) - Number(!!a.personal)
    || (b.personal ? b.totals[b.personal.metric] / b.personal.target : 0) - (a.personal ? a.totals[a.personal.metric] / a.personal.target : 0));
  return `<section class="ch-card ch-personal"><h3>Obiettivi personali</h3>
    <ul>${rows.map((m) => {
      if (!m.personal) return `<li class="none">${avatar(m, 'sm')}<div class="ch-who"><b>${D.escapeHtml(m.name)}${youTag(m)}</b><small>nessun obiettivo</small></div></li>`;
      const v = m.totals[m.personal.metric], t = m.personal.target, p = Math.min(100, (v / t) * 100);
      return `<li class="${v >= t ? 'ok' : ''}">${avatar(m, 'sm')}<div class="ch-who"><b>${D.escapeHtml(m.name)}${youTag(m)}</b>
        <span class="ch-bar big"><i style="width:${p}%;background:${colorOf(m.uid)}"></i></span>
        <small>${fmtVal(m.personal.metric, v)} di ${fmtVal(m.personal.metric, t)}${v >= t ? ' · raggiunto!' : ''}</small></div><span class="ch-val">${Math.floor((v / t) * 100)}%</span></li>`;
    }).join('')}</ul>
    ${!isOver(c) && me ? `<button class="btn block ch-goal" data-act="goal">${me.personal ? 'Cambia il mio obiettivo' : 'Imposta il mio obiettivo'}</button>` : ''}</section>`;
}

function detailHtml(c: Challenge): string {
  const ms = [...(membersBy.get(c.code)?.values() ?? [])];
  setPalette(ms);
  const state = isOver(c) ? 'over' : notYet(c) ? 'soon' : 'live';
  const kinds = [c.rank && 'Classifica', c.team && 'Squadra', c.personal && 'Personali'].filter(Boolean).join(' · ');
  const total = c.end - c.start;
  const elapsed = Math.min(1, Math.max(0, (Date.now() - c.start) / total));
  return `<section class="ch-hero ${state}">
      <div class="ch-hero-top"><span class="ch-emoji">${ACT_ICON[c.activity]}</span>
        <div><h2>${D.escapeHtml(c.name)}</h2><small>${fmtRange(c)} · ${ACT_LABEL[c.activity]}</small></div></div>
      <div class="ch-time"><span class="ch-pill">${timeLeft(c)}</span><span class="ch-kinds">${kinds}</span></div>
      <div class="ch-elapsed"><i style="width:${elapsed * 100}%"></i></div>
      <div class="ch-hero-code"><span>Codice <b>${c.code}</b></span><span>${ms.length} ${ms.length === 1 ? 'partecipante' : 'partecipanti'}</span>
        ${isOver(c) ? '' : '<button class="btn small primary" data-act="invite">↗ Invita</button>'}</div>
    </section>
    ${!ms.length ? '<p class="ch-empty">Carico i partecipanti…</p>' : ''}
    ${teamHtml(c, ms)}
    ${c.rank ? boardHtml(c, ms) : ''}
    ${personalHtml(c, ms)}
    <p class="ch-note">Contano le uscite salvate in TreeD (registrate o importate, es. da Garmin) che iniziano nel periodo${c.activity === 'all' ? '' : ` e sono di ${ACT_LABEL[c.activity].replace(/^\S+\s/, '').toLowerCase()}`}.${c.activity === 'ski' || c.activity === 'all' ? ' Per lo sci: km e discesa sciati, impianti esclusi.' : ''} I numeri si aggiornano da soli quando ognuno apre l'app.</p>
    <div class="ch-actions">
      <button class="btn small" data-act="refresh">↻ Aggiorna i miei numeri</button>
      <button class="btn small danger" data-act="leave">Esci dalla sfida</button>
      ${c.owner === user?.uid ? '<button class="btn small danger" data-act="delete">Elimina la sfida</button>' : ''}
    </div>`;
}

function listCard(c: Challenge): string {
  const ms = [...(membersBy.get(c.code)?.values() ?? [])];
  setPalette(ms);
  const metric = c.team?.metric ?? c.metrics[0];
  let extra = '';
  if (isOver(c)) {
    const top = ranking(ms, metric).filter((r) => r.v > 0).slice(0, 3);
    extra = top.length
      ? `<div class="ch-mini-podium">${top.map((r) => `<span>${MEDAL[Math.min(r.pos, 3)]} ${avatar(r.m, 'xs')}<b>${D.escapeHtml(r.m.name)}</b> ${fmtVal(metric, r.v)}</span>`).join('')}</div>`
      : '<small class="ch-muted">Nessuna uscita registrata</small>';
    if (c.team) {
      const sum = ms.reduce((s, m) => s + m.totals[c.team!.metric], 0);
      extra += `<small class="ch-muted">${sum >= c.team.target ? 'Obiettivo di squadra raggiunto' : `Squadra: ${fmtVal(c.team.metric, sum)} di ${fmtVal(c.team.metric, c.team.target)}`}</small>`;
    }
  } else {
    if (c.team) {
      const sum = ms.reduce((s, m) => s + m.totals[c.team!.metric], 0);
      extra += `<div class="ch-mini"><span class="ch-bar"><i style="width:${Math.min(100, (sum / c.team.target) * 100)}%"></i></span><small>${fmtVal(c.team.metric, sum)} / ${fmtVal(c.team.metric, c.team.target)}</small></div>`;
    }
    const r = ranking(ms, metric).find((x) => x.m.uid === user?.uid);
    if (r && ms.length) extra += `<small class="ch-muted">${r.v > 0 ? `Sei ${r.pos}° su ${ms.length} · ${fmtVal(metric, r.v)}` : `${ms.length} ${ms.length === 1 ? 'partecipante' : 'partecipanti'} · tocca a te!`}</small>`;
  }
  return `<button class="ch-card ch-item ${isOver(c) ? 'over' : ''}" data-open="${c.code}">
    <div class="ch-item-top"><span class="ch-emoji">${ACT_ICON[c.activity]}</span>
      <div><b>${D.escapeHtml(c.name)}</b><small>${fmtRange(c)} · ${timeLeft(c)}</small></div><span class="ch-chev">›</span></div>
    ${extra}</button>`;
}

function listHtml(): string {
  if (!user) {
    return `<div class="ch-intro"><div class="ch-trophy">🏆</div><h3>Sfida i tuoi amici</h3>
      <p>Classifiche, obiettivi di squadra (“Saliamo l'Everest!”) e traguardi personali su km, dislivello, uscite e ore.</p>
      <p class="ch-muted">Serve l'accesso con Google, anche per gli amici.</p>
      <button class="btn primary block" data-act="signin">Accedi con Google</button></div>`;
  }
  const active = mine.filter((c) => !isOver(c)).sort((a, b) => a.end - b.end);
  const over = mine.filter((c) => isOver(c)).sort((a, b) => b.end - a.end);
  return `<div class="ch-start">
      <button class="btn primary block" data-act="new">＋ Nuova sfida</button>
      <div class="ch-join"><input id="chCode" type="text" maxlength="7" placeholder="Codice ricevuto" autocapitalize="characters" autocomplete="off" />
        <button class="btn" data-act="join">Entra</button></div>
    </div>
    ${active.length ? `<h4 class="ch-sec">In corso</h4>${active.map(listCard).join('')}`
      : `<div class="ch-intro small"><div class="ch-trophy">🏆</div><p>Nessuna sfida in corso. Creane una (es. “1.000 km a gennaio” o “Saliamo l'Everest: 8.849 m di dislivello”) e manda il codice agli amici.</p></div>`}
    ${over.length ? `<h4 class="ch-sec">Concluse</h4>${over.map(listCard).join('')}` : ''}`;
}

function render() {
  if (!page || page.classList.contains('hidden')) return;
  const body = page.querySelector<HTMLElement>('.ch-body')!;
  const title = page.querySelector<HTMLElement>('.ch-head h2')!;
  const scroll = body.scrollTop;
  // il codice che si sta scrivendo resta anche se l'elenco si ridisegna
  const typed = body.querySelector<HTMLInputElement>('#chCode')?.value ?? '';
  const focused = document.activeElement?.id === 'chCode';
  if (view.kind === 'detail') {
    const code = view.code;
    const c = mine.find((x) => x.code === code);
    if (!c) { view = { kind: 'list' }; return render(); }
    title.textContent = 'Sfida';
    body.innerHTML = detailHtml(c);
  } else {
    title.textContent = 'Sfide';
    body.innerHTML = listHtml();
    const i = body.querySelector<HTMLInputElement>('#chCode');
    if (i) { i.value = typed; if (focused) i.focus(); }
  }
  body.scrollTop = scroll;
  paintEntry();
}

/** Pulsante d'ingresso nel pannello Amici: quante sfide in corso. */
function paintEntry() {
  const n = document.getElementById('chEntryCount');
  if (!n) return;
  const k = mine.filter((c) => !isOver(c)).length;
  n.textContent = k ? String(k) : '';
}

// ---------------- navigazione ----------------
function ensurePage(): HTMLElement {
  if (page) return page;
  page = document.createElement('div');
  page.id = 'chPage';
  page.className = 'ch-page hidden';
  page.innerHTML = `<header class="ch-head"><button class="ch-back" aria-label="Indietro">‹</button><h2>Sfide</h2></header><div class="ch-body"></div>`;
  document.body.appendChild(page);
  page.querySelector('.ch-back')!.addEventListener('click', uiBack);
  const body = page.querySelector<HTMLElement>('.ch-body')!;
  body.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const m = t.closest<HTMLElement>('[data-metric]');
    if (m && view.kind === 'detail') { metricShown.set(view.code, m.dataset.metric as MetricKey); render(); return; }
    const o = t.closest<HTMLElement>('[data-open]');
    if (o) return openDetail(o.dataset.open!);
    const a = t.closest<HTMLElement>('[data-act]');
    if (a) void act(a.dataset.act!);
  });
  body.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter' && (e.target as HTMLElement).id === 'chCode') void act('join'); });
  return page;
}

// Tasto indietro di Android: ogni livello aperto (pagina, dettaglio) aggiunge una voce
// alla cronologia; MainActivity fa goBack() sulla WebView e qui arriva "popstate".
let histDepth = 0;
let skipPop = false;
function pushLevel() { history.pushState({ treed: 'ch' }, ''); histDepth++; }
/** Freccia "‹" della pagina: passa dalla cronologia, così resta allineata al tasto di sistema. */
function uiBack() {
  if (histDepth > 0) history.back();
  else back();
}
window.addEventListener('popstate', () => {
  if (skipPop) { skipPop = false; return; }
  if (histDepth === 0) return;
  histDepth--;
  if (page && !page.classList.contains('hidden')) back();
});

function back() {
  if (view.kind === 'detail') { stopDetail(); view = { kind: 'list' }; render(); void refreshList(); }
  else closeChallenges();
}

function stopDetail() { unsubDetail?.(); unsubDetail = null; }

function openDetail(code: string) {
  ensurePage().classList.remove('hidden');
  if (view.kind !== 'detail') pushLevel();
  stopDetail();
  view = { kind: 'detail', code };
  page!.querySelector<HTMLElement>('.ch-body')!.scrollTop = 0;
  render();
  const db = firestore();
  if (!db) return;
  const onErr = (e: any) => { console.warn('sfida', e); D.toast(errMsg(e), 5000); };
  const u1 = onSnapshot(collection(db, 'challenges', code, 'members'), (snap) => {
    const photos = photosBy.get(code) ?? new Map();
    membersBy.set(code, new Map(snap.docs.map((d) => [d.id, memberFrom(d.id, d.data(), photos.get(d.id) ?? null)])));
    render();
  }, onErr);
  const u2 = onSnapshot(collection(db, 'challenges', code, 'photos'), (snap) => {
    const photos = new Map(snap.docs.map((d) => [d.id, (d.data().photo as string | null) ?? null]));
    photosBy.set(code, photos);
    for (const m of membersBy.get(code)?.values() ?? []) m.photo = photos.get(m.uid) ?? null;
    render();
  }, (e) => console.warn('foto sfida', e));
  // la sfida stessa (il creatore può averla modificata o eliminata)
  getDoc(doc(db, 'challenges', code)).then((s) => {
    if (s.exists()) { mine = mine.map((x) => (x.code === code ? fromDoc(code, s.data()) : x)); saveCache(); render(); }
  }).catch(() => {});
  unsubDetail = () => { u1(); u2(); };
}

async function refreshList() {
  await loadMine();
  render();
  await Promise.all(mine.map((c) => loadMembers(c.code)));
  render();
  schedulePublish(0);
}

/** Apre la pagina delle sfide. */
export function openChallenges() {
  ensurePage().classList.remove('hidden');
  if (histDepth === 0) pushLevel();
  else if (histDepth > 1) { skipPop = true; history.go(1 - histDepth); histDepth = 1; }
  stopDetail();
  view = { kind: 'list' };
  page!.querySelector<HTMLElement>('.ch-body')!.scrollTop = 0;
  render();
  if (user) void refreshList();
}

export function closeChallenges() {
  stopDetail();
  page?.classList.add('hidden');
  // chiusura non dal tasto indietro (es. logout): toglie le voci rimaste in cronologia
  if (histDepth > 0) { skipPop = true; history.go(-histDepth); histDepth = 0; }
}

async function act(a: string) {
  try {
    if (a === 'signin') { await D.signIn(); return; }
    if (a === 'new') { await createDialog(); return; }
    if (a === 'join') {
      const input = page!.querySelector<HTMLInputElement>('#chCode');
      D.busy('Entro nella sfida…');
      const c = await joinChallenge(input?.value ?? '');
      D.busy(null);
      D.toast(`Sei nella sfida “${c.name}” 💪`);
      openDetail(c.code);
      return;
    }
    if (view.kind !== 'detail') return;
    const c = mine.find((x) => x.code === (view as { code: string }).code);
    if (!c) return;
    if (a === 'invite') await invite(c);
    else if (a === 'goal') await personalDialog(c);
    else if (a === 'refresh') { await publishAll(true); D.toast('Numeri aggiornati'); }
    else if (a === 'leave' || a === 'delete') {
      const del = a === 'delete';
      const r = await D.dialog(del
        ? '<h3>Eliminare la sfida?</h3><p>Sparisce per tutti i partecipanti. Non si può annullare.</p>'
        : '<h3>Uscire dalla sfida?</h3><p>I tuoi numeri spariscono dalla classifica. Puoi rientrare con lo stesso codice.</p>',
      [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: del ? 'Elimina' : 'Esci', cls: 'danger' }]);
      if (r.id !== 'yes') return;
      stopDetail();
      await leaveChallenge(c, del);
      if (histDepth > 1) uiBack(); // torna all'elenco consumando la voce del dettaglio
      else { view = { kind: 'list' }; render(); }
      D.toast(del ? 'Sfida eliminata' : 'Sei uscito dalla sfida');
    }
  } catch (e) {
    D.busy(null);
    D.toast(errMsg(e), 5000);
  }
}

// ---------------- avvio ----------------
export function initChallenges(deps: Deps) {
  D = deps;
  // ingresso nel pannello "Amici in gita" (senza toccare il suo contenuto, che si ridisegna)
  const gr = document.getElementById('grBody');
  if (gr && !document.getElementById('chEntry')) {
    const b = document.createElement('button');
    b.id = 'chEntry';
    b.className = 'ch-entry';
    b.innerHTML = '<span class="ch-entry-txt"><b>Sfide con gli amici</b><small>Classifiche e obiettivi: km, dislivello, uscite, ore</small></span><em id="chEntryCount"></em><span class="ch-chev">›</span>';
    b.addEventListener('click', openChallenges);
    gr.parentElement!.insertBefore(b, gr);
  }

  onUser((u) => {
    const prev = user?.uid;
    user = u;
    if (!u) { closeChallenges(); mine = []; membersBy.clear(); paintEntry(); return; }
    if (prev === u.uid) return;
    loadCache();
    paintEntry();
    render();
    void loadMine().then(() => { paintEntry(); render(); schedulePublish(5000); });
  });

  // le mie tracce cambiano (nuova uscita, importazione, sincronizzazione): ricalcola i totali
  window.addEventListener('treed-changed', () => schedulePublish());
  window.addEventListener('treed-synced', () => schedulePublish());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedulePublish(5000); });

  // nome e foto aggiornati anche nelle sfide
  onProfile((p) => {
    const db = firestore();
    if (!db || !user) return;
    for (const c of mine) setDoc(doc(db, 'challenges', c.code, 'photos', user.uid), { photo: p.photo ?? null }).catch(() => {});
    schedulePublish();
  });

  // "ancora N giorni" e passaggio tra in corso / concluse
  setInterval(() => { if (page && !page.classList.contains('hidden')) render(); }, 60_000);
}
