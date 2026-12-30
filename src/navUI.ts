// Scheda "Naviga": pianificazione di itinerari, elenco dei percorsi salvati e
// navigazione (rimanente, dislivello, orario di arrivo, avviso se esci dal percorso).
import type * as maplibregl from 'maplibre-gl';
import { Marker } from 'maplibre-gl';
import { Capacitor } from '@capacitor/core';
import { Geolocation } from './geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';
import { bounds, dist, fmtDate, fmtDist, type TrackPoint } from './geo';
import { toGpx } from './gpx';
import { parseTrackFile } from './importers';
import { deleteRoute, getRoute, getState, listRoutes, putRoute, setState } from './db';
import { isBike, joinSegments, overlapShare, PROFILES, routeStats, RouteFollower, segment, type LatLon, type Profile, type Route, type SegMode, type SegOpts, type Waypoint } from './route';
import { setRoute } from './mapstyle';
import { drawTrackProfile } from './profileChart';
import { safeName, saveAndShare } from './files';
import { estimate, type Area } from './offline';
import { attachSearch, type Place } from './search';
import { lastKnown, quickFix, remember } from './locate';
import { sampleElevations } from './dem';
import { showRouteWeather } from './weather';
import { poiAt, POI_LABEL } from './poi';

export interface Fix { lat: number; lon: number; accuracy: number; altitude: number | null }

interface Deps {
  map: maplibregl.Map;
  mapReady: Promise<void>;
  sheet: HTMLElement;
  showTab: (t: 'plan' | 'route' | 'planedit' | 'offline') => void;
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
  toast: (m: string, ms?: number) => void;
  askName: (title: string, value: string) => Promise<string | null>;
  escapeHtml: (s: string) => string;
  isRecording: () => boolean;
  startRecording: () => Promise<void>;
  /** Mostra la posizione sulla mappa (e la segue se attivo). */
  showFix: (f: Fix) => void;
  setFollowing: (on: boolean) => void;
  startDownload: (a: Omit<Area, 'bytes' | 'count' | 'updated'>) => void;
}

let D: Deps;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const native = Capacitor.isNativePlatform();

export const fmtHours = (ms: number) => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}′`;
};
const fmtClock = (t: number) => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

function statsHtml(s: Route['stats'], bike = false) {
  return [
    ['Distanza', fmtDist(s.distance)],
    ['Salita', `${Math.round(s.gain)} m`],
    ['Discesa', `${Math.round(s.loss)} m`],
    [bike ? 'Tempo in bici' : 'Tempo stimato', fmtHours(s.time)],
  ].map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('');
}

// ---------------- elenco ----------------
const routeRow = (r: Route) => `<li data-id="${r.id}"><b>${D.escapeHtml(r.name)}</b>
    <span>${fmtDist(r.stats.distance)} · D+ ${Math.round(r.stats.gain)} m · ~${fmtHours(r.stats.time)}${nav?.route.id === r.id ? ' · <em class="nav-on">in navigazione</em>' : ''}</span></li>`;

export async function refreshRoutes() {
  const ul = $('routeList');
  const all = await listRoutes();
  const pick = $('btnRoutePick');
  pick.classList.toggle('hidden', all.length <= 3);
  pick.textContent = `Scegli percorso (${all.length})`;
  if (!all.length) {
    ul.innerHTML = '<li class="empty">Nessun percorso. Creane uno toccando la mappa, importa un GPX o usa “Segui” su una traccia registrata.</li>';
    return;
  }
  // gli ultimi tre, con quello in navigazione sempre in cima
  const active = nav ? all.find((r) => r.id === nav!.route.id) : undefined;
  const routes = (active ? [active, ...all.filter((r) => r !== active)] : all).slice(0, 3);
  ul.innerHTML = routes.map(routeRow).join('');
  ul.querySelectorAll<HTMLLIElement>('li[data-id]').forEach((li) => li.addEventListener('click', () => openRoute(li.dataset.id!)));
}

// ---------------- scegli percorso (pagina con tutti, cerca e filtri) ----------------
let pickAll: Route[] = [];
let pickHist = false;
async function openPicker() {
  pickAll = await listRoutes();
  ($('rpText') as HTMLInputElement).value = '';
  $('routePick').classList.remove('hidden');
  history.pushState({ treed: 'pick' }, ''); pickHist = true;
  renderPicker();
}
function closePicker(fromPop = false) {
  $('routePick').classList.add('hidden');
  if (pickHist && !fromPop) { pickHist = false; history.back(); }
  pickHist = false;
}
function renderPicker() {
  const q = ($('rpText') as HTMLInputElement).value.trim().toLowerCase();
  const type = ($('rpType') as HTMLSelectElement).value;
  const len = ($('rpLen') as HTMLSelectElement).value;
  const list = pickAll.filter((r) => {
    const km = r.stats.distance / 1000;
    return (!q || r.name.toLowerCase().includes(q)) &&
      (type === 'all' || (r.profile ?? 'hiking-mountain') === type) &&
      (len === 'all' || (len === 's' ? km <= 8 : len === 'm' ? km > 8 && km <= 15 : km > 15));
  });
  const ul = $('rpList');
  ul.innerHTML = list.length ? list.map((r) => `<li data-id="${r.id}"><b>${D.escapeHtml(r.name)}</b><span>${fmtDist(r.stats.distance)} · D+ ${Math.round(r.stats.gain)} m</span></li>`).join('')
    : '<li class="empty">Nessun percorso trovato.</li>';
  ul.querySelectorAll<HTMLLIElement>('li[data-id]').forEach((li) => li.addEventListener('click', () => { closePicker(); void openRoute(li.dataset.id!); }));
}
function initPicker() {
  $('btnRoutePick').addEventListener('click', () => void openPicker());
  $('btnRpBack').addEventListener('click', () => closePicker());
  $('rpText').addEventListener('input', renderPicker);
  $('rpType').addEventListener('change', renderPicker);
  $('rpLen').addEventListener('change', renderPicker);
  window.addEventListener('popstate', () => { if (pickHist && !$('routePick').classList.contains('hidden')) closePicker(true); });
}

// ---------------- dettaglio ----------------
let shown: Route | null = null;

/** Inquadra i punti; in pianificazione vista dall'alto, così le montagne non coprono il percorso. */
function fitPoints(pts: LatLon[], pitch = plan ? 0 : 45) {
  if (pts.length < 2) return;
  const [[w, s], [e, n]] = bounds(pts);
  D.map.fitBounds([[w, s], [e, n]], { padding: { top: 90, bottom: D.sheet.offsetHeight + 30, left: 40, right: 40 }, pitch, bearing: 0, duration: 1200, maxZoom: 16 });
}

export async function openRoute(id: string) {
  const r = await getRoute(id);
  if (!r) return D.toast('Percorso non trovato');
  D.showTab('route');
  shown = r;
  $('rtName').textContent = r.name;
  $('rtStats').innerHTML = statsHtml(r.stats, isBike(r.profile));
  $('btnRouteEdit').classList.toggle('hidden', r.source !== 'plan');
  $('btnNavStart').textContent = nav?.route.id === r.id ? '■ Termina navigazione' : 'Inizia navigazione';
  drawTrackProfile($<HTMLCanvasElement>('rtProfile'), r.points);
  showRouteWeather('rtProfile', r.points);
  await D.mapReady;
  showSavedRoute(r);
  fitPoints(r.points);
}

/** Crea un percorso da seguire a partire da punti esistenti (GPX o traccia registrata). */
export async function routeFromPoints(name: string, points: TrackPoint[], source: 'gpx' | 'track') {
  const pts = points.map((p) => ({ lat: p.lat, lon: p.lon, ele: p.dem ?? p.ele, time: null }));
  const r: Route = { id: crypto.randomUUID(), name, created: Date.now(), waypoints: [], modes: [], points: pts, stats: routeStats(pts), source };
  await putRoute(r);
  await openRoute(r.id);
  D.toast('Percorso pronto: premi “Inizia navigazione” per seguirlo', 4000);
}

// ---------------- pianificazione ----------------
interface Seg {
  mode: SegMode; actual: SegMode; pts: TrackPoint[] | null; token: object;
  /** Variante BRouter scelta (0–3). */
  alt: number;
  /** Ritorno dell'anello in attesa che gli altri tratti siano pronti. */
  waiting?: boolean;
  /** Ritorno dell'anello sulla stessa strada dell'andata (nessuna alternativa ragionevole). */
  retraced?: boolean;
}
interface PlanSnap { wps: Waypoint[]; segs: Seg[]; loop: boolean; profile: Profile }
let plan: {
  id?: string; name?: string; created?: number; wps: Waypoint[]; segs: Seg[]; mode: SegMode;
  /** Anello: l'ultima tappa è una copia della partenza e il ritorno evita l'andata. */
  loop: boolean;
  profile: Profile;
  history: PlanSnap[];
} | null = null;
let warnedFallback = false;
/** Inquadra tutto l'anello appena il ritorno è calcolato. */
let fitAfterLoop = false;
/** Tappe come disegnate sulla mappa (agganciate all'inizio/fine dei tratti calcolati). */
let shownWps: LatLon[] = [];

const savedProfile = (): Profile => {
  const p = localStorage.getItem('planProfile') as Profile;
  return PROFILES.includes(p) ? p : 'hiking-mountain';
};

function startPlan(r?: Route) {
  plan = { id: r?.id, name: r?.name, created: r?.created, wps: [], segs: [], mode: (localStorage.getItem('planMode') as SegMode) || 'trail',
    loop: false, profile: r?.profile ?? savedProfile(), history: [] };
  warnedFallback = false;
  if (r) {
    plan.wps = r.waypoints.slice();
    // divide i punti salvati per tappa (funziona anche offline)
    let from = 0;
    for (let i = 0; i < plan.wps.length - 1; i++) {
      const target = plan.wps[i + 1];
      let best = from, bd = Infinity;
      for (let k = from; k < r.points.length; k++) {
        const d = dist(r.points[k], target);
        if (d < bd) { bd = d; best = k; }
        if (bd < 2 && d > 500) break;
      }
      // l'ultima tappa di un anello coincide con la partenza: il tratto arriva alla fine dei punti
      if (i === plan.wps.length - 2) best = r.points.length - 1;
      const mode = r.modes[i] ?? 'trail';
      plan.segs.push({ mode, actual: mode, pts: r.points.slice(from, best + 1), token: {}, alt: 0 });
      from = best;
    }
    const n = plan.wps.length;
    plan.loop = r.loop ?? (n >= 3 && dist(plan.wps[0], plan.wps[n - 1]) < 5);
  }
  $('peTitle').textContent = r ? `Modifica: ${r.name}` : 'Nuovo percorso';
  // mappa poco inclinata: i tocchi cadono dove ti aspetti
  if (D.map.getPitch() > 25) D.map.easeTo({ pitch: 0, duration: 600 });
  paintMode();
  D.showTab('planedit');
  renderPlan();
}

function paintMode() {
  document.querySelectorAll<HTMLButtonElement>('#peMode button').forEach((b) => b.classList.toggle('active',
    b.dataset.m === 'line' ? plan?.mode === 'line' : plan?.mode === 'trail' && (b.dataset.p ?? 'hiking-mountain') === plan?.profile));
  $('btnPeLoop').classList.toggle('primary', !!plan?.loop);
}

/** Salva lo stato prima di una modifica, per poterla annullare. */
function snapshot() {
  const pl = plan!;
  pl.history.push({ wps: pl.wps.slice(), segs: pl.segs.map((s) => ({ ...s })), loop: pl.loop, profile: pl.profile });
  if (pl.history.length > 50) pl.history.shift();
}

function undo() {
  const pl = plan;
  const h = pl?.history.pop();
  if (!pl || !h) return D.toast('Niente da annullare');
  pl.wps = h.wps;
  pl.loop = h.loop;
  pl.profile = h.profile;
  pl.segs = h.segs.map((s) => ({ ...s, token: {} }));
  pl.segs.forEach((s, i) => { if (!s.pts) computeSeg(i); });
  paintMode();
  renderPlan();
}

const closingIdx = () => (plan?.loop ? plan.segs.length - 1 : -1);

/** Opzioni di calcolo del tratto i: nel ritorno dell'anello si evita la strada già fatta. */
function segOpts(i: number, alt = plan!.segs[i].alt): SegOpts {
  const p = plan!;
  const o: SegOpts = { profile: p.profile, alt };
  if (i === closingIdx() && i > 0) {
    const ref = joinSegments(p.segs.slice(0, i).map((s) => s.pts!));
    o.avoid = ref;
    // un ritorno più lungo del doppio dell'andata (+2 km) non è un anello sensato
    o.maxLen = 2 * routeStats(ref).distance + 2000;
  }
  return o;
}

function computeSeg(i: number) {
  const p = plan!;
  const s = p.segs[i];
  const token = {};
  s.token = token;
  s.pts = null;
  s.retraced = false;
  const ci = closingIdx();
  if (ci >= 0 && i !== ci) {
    // cambia l'andata: il ritorno dell'anello va ricalcolato quando tutto è pronto
    const c = p.segs[ci];
    c.token = {}; c.pts = null; c.waiting = true; c.retraced = false;
  }
  if (i === ci && p.segs.some((o, k) => k !== i && !o.pts)) { s.waiting = true; return; }
  s.waiting = false;
  segment(p.wps[i], p.wps[i + 1], s.mode, segOpts(i)).then((r) => {
    if (plan !== p || s.token !== token) return;
    s.pts = r.pts;
    s.actual = r.mode;
    s.retraced = r.retraced;
    if (r.mode !== s.mode && !warnedFallback) {
      warnedFallback = true;
      D.toast(navigator.onLine ? 'Nessun sentiero trovato tra questi punti: tratto in linea retta' : 'Senza rete: tratto in linea retta', 4000);
    }
    if (r.retraced) D.toast('Nessun ritorno diverso ragionevole: l\'anello torna per la stessa strada', 4000);
    const c = p.segs[closingIdx()];
    if (c?.waiting && p.segs.every((o) => o === c || o.pts)) computeSeg(closingIdx());
    renderPlan();
  });
}

const newSeg = (mode: SegMode): Seg => ({ mode, actual: mode, pts: null, token: {}, alt: 0 });

function addWaypoint(p: Waypoint): void {
  const pl = plan!;
  // nell'anello le nuove tappe vanno prima del ritorno alla partenza
  if (pl.loop) return insertWaypoint(pl.wps.length - 1, p);
  snapshot();
  pl.wps.push(p);
  if (pl.wps.length > 1) {
    pl.segs.push(newSeg(pl.mode));
    computeSeg(pl.segs.length - 1);
  }
  renderPlan();
}

/** Inserisce una tappa in posizione i (tra la i-1 e la i attuali). */
function insertWaypoint(i: number, p: Waypoint): void {
  const pl = plan!;
  if (i <= 0 || i >= pl.wps.length) { pl.loop = false; paintMode(); return addWaypoint(p); }
  snapshot();
  const mode = pl.segs[i - 1].mode;
  pl.wps.splice(i, 0, p);
  pl.segs.splice(i - 1, 1, newSeg(mode), newSeg(mode));
  computeSeg(i - 1);
  computeSeg(i);
  renderPlan();
}

function moveWaypoint(i: number, p: Waypoint) {
  const pl = plan!;
  snapshot();
  const last = pl.wps.length - 1;
  if (pl.loop && (i === 0 || i === last)) {
    // partenza e arrivo dell'anello si spostano insieme
    pl.wps[0] = p;
    pl.wps[last] = { ...p };
    computeSeg(0);
    computeSeg(last - 1);
    return renderPlan();
  }
  pl.wps[i] = p;
  if (i > 0) computeSeg(i - 1);
  if (i < pl.segs.length) computeSeg(i);
  renderPlan();
}

function removeWaypoint(i: number) {
  const pl = plan!;
  snapshot();
  if (pl.loop) {
    const last = pl.wps.length - 1;
    if (i === last || pl.wps.length <= 3) {
      // via l'anello (e poi, se serve, la tappa)
      pl.loop = false;
      pl.wps.pop(); pl.segs.pop();
      paintMode();
      if (i === last) return renderPlan();
    } else if (i === 0) {
      // la nuova partenza è la tappa successiva, e l'anello torna lì
      pl.wps.shift(); pl.segs.shift();
      pl.wps[pl.wps.length - 1] = { ...pl.wps[0] };
      computeSeg(pl.segs.length - 1);
      return renderPlan();
    }
  }
  if (pl.wps.length <= 1) { pl.wps = []; pl.segs = []; return renderPlan(); }
  if (i === 0) { pl.wps.shift(); pl.segs.shift(); }
  else if (i === pl.wps.length - 1) { pl.wps.pop(); pl.segs.pop(); }
  else {
    const mode = pl.segs[i - 1].mode;
    pl.wps.splice(i, 1);
    pl.segs.splice(i - 1, 2, newSeg(mode));
    computeSeg(i - 1);
  }
  renderPlan();
}

/** Anello: chiude il percorso tornando alla partenza per un'altra strada, o lo riapre. */
function toggleLoop() {
  const pl = plan;
  if (!pl) return;
  if (pl.loop) {
    snapshot();
    pl.loop = false;
    pl.wps.pop(); pl.segs.pop();
    D.toast('Anello tolto');
  } else {
    if (pl.wps.length < 2) return D.toast('Metti almeno due tappe');
    snapshot();
    pl.loop = true;
    pl.wps.push({ ...pl.wps[0] });
    pl.segs.push(newSeg(pl.mode));
    computeSeg(pl.segs.length - 1);
    fitAfterLoop = true;
    D.toast('Anello: il ritorno evita la strada dell\'andata · “Variante” per altre strade', 3500);
  }
  paintMode();
  renderPlan();
}

/** Prova le varianti BRouter del ritorno dell'anello (o dell'ultimo tratto) finché ne trova una diversa. */
let altBusy = false;
async function nextVariant() {
  const pl = plan;
  if (!pl || altBusy) return;
  const i = pl.loop ? closingIdx() : pl.segs.length - 1;
  const s = pl.segs[i];
  if (!s?.pts || s.mode !== 'trail') return D.toast('Le varianti servono per i tratti sui sentieri');
  if (pl.segs.some((o) => !o.pts)) return;
  altBusy = true;
  const cur = s.pts, token = s.token;
  D.toast('Cerco una variante…', 1500);
  try {
    for (let k = 1; k < 4; k++) {
      const alt = (s.alt + k) % 4;
      const r = await segment(pl.wps[i], pl.wps[i + 1], 'trail', segOpts(i, alt));
      if (plan !== pl || s.token !== token) return;
      if (r.mode !== 'trail') break;
      // scarta le varianti quasi uguali a quella attuale
      if (overlapShare(r.pts, cur) > 0.9 && overlapShare(cur, r.pts) > 0.9) continue;
      snapshot();
      s.alt = alt; s.pts = r.pts; s.retraced = r.retraced;
      renderPlan();
      return D.toast(`Variante ${alt + 1} di 4`);
    }
    D.toast('Nessuna altra variante diversa');
  } finally {
    altBusy = false;
  }
}

/** Cambio di profilo (escursione, MTB, bici): ricalcola i tratti sui sentieri. */
function setProfile(prof: Profile) {
  const pl = plan!;
  localStorage.setItem('planProfile', prof);
  if (pl.profile === prof) return;
  const label = prof === 'mtb' ? 'MTB' : prof === 'trekking' ? 'bici' : 'escursione';
  if (pl.segs.some((s) => s.mode === 'trail')) {
    snapshot();
    pl.profile = prof;
    pl.segs.forEach((s, i) => { if (s.mode === 'trail') { s.alt = 0; computeSeg(i); } });
    D.toast(`Ricalcolo il percorso per ${label}`);
  } else pl.profile = prof;
  renderPlan();
}

function planPoints(): TrackPoint[] {
  const pl = plan!;
  return joinSegments(pl.segs.map((s, i) => s.pts ?? [
    { ...pl.wps[i], ele: null, time: null }, { ...pl.wps[i + 1], ele: null, time: null },
  ]), pl.wps.slice(1).map((w) => !!w.name));
}

/** Percentuale del ritorno dell'anello su strade diverse dall'andata (null se non c'è anello pronto). */
function loopFresh(): number | null {
  const pl = plan!;
  const ci = closingIdx();
  if (ci <= 0 || pl.segs.some((x) => !x.pts)) return null;
  const out = joinSegments(pl.segs.slice(0, ci).map((x) => x.pts!));
  return Math.round((1 - overlapShare(pl.segs[ci].pts!, out)) * 100);
}

/** Riga sotto i numeri: quote, quanto il ritorno dell'anello è nuovo e il pulsante delle varianti. */
function extraHtml(s: Route['stats'], pts: TrackPoint[], fresh: number | null) {
  const pl = plan!;
  const ci = closingIdx();
  const parts: string[] = [];
  const B = (x: string) => `<strong style="color:var(--text, #fff)">${x}</strong>`;
  if (s.maxEle != null) parts.push(`⛰ max ${B(`${Math.round(s.maxEle).toLocaleString('it-IT')} m`)}`);
  if (s.minEle != null) parts.push(`min ${Math.round(s.minEle).toLocaleString('it-IT')} m`);
  if (fresh != null) parts.push(`ritorno su strada nuova ${B(`${fresh}%`)}`);
  const target = pl.loop ? pl.segs[ci] : pl.segs[pl.segs.length - 1];
  const btn = target?.mode === 'trail' && pts.length > 1
    ? `<button id="btnPeAlt" class="btn small" style="padding:4px 10px;margin-left:auto">Variante</button>` : '';
  return `<div class="pe-extra" style="grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;background:none;padding:2px 2px 0;text-align:left;font-size:13px;color:var(--muted)">
    ${parts.map((x) => `<span>${x}</span>`).join('')}${btn}</div>`;
}

function renderPlan() {
  const pl = plan;
  if (!pl) return;
  const pending = pl.segs.filter((s) => !s.pts).length;
  const pts = planPoints();
  $('peHint').textContent =
    pending ? (pl.loop && pending === 1 && pl.segs[closingIdx()].pts == null ? 'Cerco un ritorno per un\'altra strada…' : 'Calcolo il percorso…') :
    pl.wps.length === 0 ? 'Tocca la mappa per mettere la partenza.' :
    pl.wps.length === 1 ? 'Ora tocca dove vuoi arrivare, o cerca la meta.' :
    pl.wps.length === 2 ? 'Per un giro ad anello basta la meta: premi ⟲ Anello, il ritorno evita l\'andata.' :
    'Tocca la mappa: aggiungi · trascina una tappa: spostala · trascina la linea: inserisci una tappa · tocca una tappa: toglila.';
  const ready = pl.wps.length > 1 && !pending;
  const st = ready ? routeStats(pts, pl.profile) : null;
  const fresh = loopFresh();
  $('peStats').innerHTML = st
    ? statsHtml(st, isBike(pl.profile)) + extraHtml(st, pts, fresh)
    : statsHtml({ distance: 0, gain: 0, loss: 0, minEle: null, maxEle: null, time: 0 }, isBike(pl.profile)).replace(/<b>[^<]*<\/b>/g, '<b>–</b>');
  drawTrackProfile($<HTMLCanvasElement>('peProfile'), ready ? pts : []);
  if (ready && fitAfterLoop) { fitAfterLoop = false; fitPoints(pts); }
  showRouteWeather('peProfile', ready ? pts : null);
  $('btnPeSave').toggleAttribute('disabled', !ready);
  shownWps = pl.wps.map((w, i) => {
    const prev = pl.segs[i - 1]?.pts, next = pl.segs[i]?.pts;
    return prev ? prev[prev.length - 1] : next ? next[0] : w;
  });
  // nell'anello l'arrivo coincide con la partenza: un solo marcatore
  if (pl.loop) shownWps.pop();
  D.mapReady.then(() => setRoute(D.map, pts.length > 1 ? pts : null, shownWps, pl.loop));
  renderStops(fresh);
}

const STOP_COLOR = (i: number, n: number, loop = false) => i === 0 || (loop && i === n - 1) ? '#ffffff' : i === n - 1 ? '#ef4444' : '#fde68a';

/** Un percorso salvato è un anello? (segnato come tale, o partenza e arrivo a pochi metri) */
const isLoopRoute = (r: Route) => !!r.loop || (r.points.length > 2 && dist(r.points[0], r.points[r.points.length - 1]) < 30);
/** Percorso salvato sulla mappa: partenza e arrivo, oppure un solo marcatore se è un anello. */
function showSavedRoute(r: Route) {
  const a = r.points[0], b = r.points[r.points.length - 1];
  if (!a) { setRoute(D.map, null); return; }
  const loop = isLoopRoute(r);
  setRoute(D.map, r.points, loop ? [a] : [a, b], loop);
}

/** Elenco delle tappe sotto la mappa, con distanza dalla partenza e ✕ per toglierle. */
function renderStops(fresh: number | null = null) {
  const pl = plan!;
  const ol = $('peStops');
  const n = pl.wps.length;
  if (!n) { ol.innerHTML = ''; return; }
  let acc = 0;
  ol.innerHTML = pl.wps.map((w, i) => {
    if (i > 0) {
      const sp = pl.segs[i - 1]?.pts;
      acc += sp ? routeStats(sp).distance : dist(pl.wps[i - 1], w);
    }
    const closing = pl.loop && i === n - 1;
    const label = i === 0 ? 'Partenza' : closing ? '⟲ Ritorno alla partenza' : i === n - 1 ? 'Arrivo' : `Tappa ${i}`;
    const km = i === 0 ? '' : ` · ${fmtDist(acc)}`;
    const pending = i > 0 && !pl.segs[i - 1]?.pts ? ' · calcolo…' : '';
    const where = closing ? (fresh == null ? '' : fresh < 30 ? 'stessa strada dell\'andata' : fresh < 70 ? 'in parte per un\'altra strada' : 'per un\'altra strada')
      : w.name ? D.escapeHtml(w.name) : `${w.lat.toFixed(4)}, ${w.lon.toFixed(4)}`;
    return `<li data-i="${i}"><span class="stop-dot" style="background:${STOP_COLOR(i, n, pl.loop)}"></span>
      <div><b>${label}</b><small>${where}${km}${pending}</small></div>
      <button class="stop-x" data-del="${i}" aria-label="Togli ${label}">✕</button></li>`;
  }).join('');
}

async function savePlan() {
  const pl = plan;
  if (!pl || pl.wps.length < 2 || pl.segs.some((s) => !s.pts)) return;
  const name = pl.name ?? (await D.askName('Nome del percorso', `Percorso ${fmtDate(Date.now())}`));
  if (!name) return;
  const points = planPoints();
  const r: Route = {
    id: pl.id ?? crypto.randomUUID(), name, created: pl.created ?? Date.now(),
    waypoints: pl.wps, modes: pl.segs.map((s) => s.actual), points, stats: routeStats(points, pl.profile), source: 'plan',
    profile: pl.profile, loop: pl.loop || undefined,
  };
  await putRoute(r);
  plan = null;
  D.toast('Percorso salvato');
  openRoute(r.id);
}

// ---------------- navigazione ----------------
let nav: {
  route: Route; f: RouteFollower; offCount: number; alerted: number; offRoute: boolean; arrived: boolean;
  stopWatch?: () => void; audio?: AudioContext;
} | null = null;
let wake: any = null;

export const navigating = () => nav != null;

async function keepAwake(on: boolean) {
  if (native) return;
  try {
    if (on && !wake && 'wakeLock' in navigator && document.visibilityState === 'visible') wake = await (navigator as any).wakeLock.request('screen');
    if (!on && wake) { await wake.release(); wake = null; }
  } catch { /* non supportato */ }
}
document.addEventListener('visibilitychange', () => { if (nav && !D.isRecording() && document.visibilityState === 'visible') { wake = null; keepAwake(true); } });

function ownWatch(): () => void {
  let stopped = false;
  if (native) {
    let id: string | null = null;
    Geolocation.watchPosition({ enableHighAccuracy: true, timeout: 30000, maximumAge: 3000 }, (p) => {
      if (p) feed({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, altitude: p.coords.altitude ?? null }, true);
    }).then((w) => { if (stopped) Geolocation.clearWatch({ id: w }); else id = w; }).catch(() => D.toast('Permesso di posizione negato: la navigazione non può seguirti', 5000));
    return () => { stopped = true; if (id) Geolocation.clearWatch({ id }); };
  }
  const id = navigator.geolocation.watchPosition(
    (p) => feed({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, altitude: p.coords.altitude }, true),
    (e) => { if (e.code === e.PERMISSION_DENIED) D.toast('Permesso di posizione negato: la navigazione non può seguirti', 5000); },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 },
  );
  return () => navigator.geolocation.clearWatch(id);
}

/** Chiamata da main quando la registrazione parte o si ferma: durante la registrazione le posizioni arrivano dal registratore. */
export function navRecordingChanged(recording: boolean) {
  if (!nav) return;
  if (recording) { nav.stopWatch?.(); nav.stopWatch = undefined; keepAwake(false); }
  else if (!nav.stopWatch) { nav.stopWatch = ownWatch(); keepAwake(true); }
}

function beep(times = 2) {
  const ctx = nav?.audio;
  if (!ctx) return;
  try {
    ctx.resume();
    for (let i = 0; i < times; i++) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880;
      o.connect(g); g.connect(ctx.destination);
      const t = ctx.currentTime + i * 0.35;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.4, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      o.start(t); o.stop(t + 0.27);
    }
  } catch { /* audio non disponibile */ }
}

function notify(title: string, body: string) {
  if (!native || document.visibilityState === 'visible') return;
  LocalNotifications.schedule({ notifications: [{ id: Math.floor(Math.random() * 1e6), title, body}] }).catch(() => {});
}

function alertUser(kind: 'off' | 'back' | 'arrived', off = 0) {
  if (kind === 'off') {
    navigator.vibrate?.([400, 200, 400, 200, 400]);
    beep(3);
    notify('Fuori percorso', `Sei a ${Math.round(off)} m dal tracciato di “${nav!.route.name}”`);
  } else if (kind === 'back') {
    navigator.vibrate?.(150);
    beep(1);
    D.toast('✓ Di nuovo sul percorso');
  } else {
    navigator.vibrate?.([200, 100, 200]);
    beep(2);
    notify('Arrivato! 🎉', `Hai completato “${nav!.route.name}”`);
  }
}

/** Nuova posizione (dal registratore o dal GPS della navigazione). */
export function feed(fix: Fix, own = false) {
  if (!nav) return;
  if (own) D.showFix(fix);
  const s = nav.f.update(fix);
  // con segnale scarso non si danno allarmi
  const reliable = fix.accuracy <= 40;
  const limit = 50 + Math.min(fix.accuracy, 25);
  if (reliable) {
    if (s.off > limit) nav.offCount++;
    else if (s.off < 30) nav.offCount = 0;
    if (!nav.offRoute && nav.offCount >= 2) { nav.offRoute = true; nav.alerted = Date.now(); alertUser('off', s.off); }
    else if (nav.offRoute && nav.offCount >= 2 && Date.now() - nav.alerted > 3 * 60_000) { nav.alerted = Date.now(); alertUser('off', s.off); }
    else if (nav.offRoute && nav.offCount === 0) { nav.offRoute = false; alertUser('back'); }
  }
  if (s.arrived && !nav.arrived) {
    nav.arrived = true;
    alertUser('arrived');
    D.dialog(`<h3>Arrivato! 🎉</h3><p>Hai completato “${D.escapeHtml(nav.route.name)}”.${D.isRecording() ? ' Ricordati di terminare la registrazione per salvarla.' : ''}</p>`,
      [{ id: 'keep', label: 'Continua' }, { id: 'stop', label: 'Termina navigazione', cls: 'primary' }])
      .then((r) => { if (r.id === 'stop') stopNav(); });
  }
  paintHud(s.remaining, s.remainingGain, s.eta, nav.offRoute ? s.off : 0, s.along / Math.max(1, nav.f.length));
}

function paintHud(rem: number, up: number, eta: number, off: number, frac: number) {
  $('navRem').textContent = fmtDist(rem);
  $('navUp').textContent = `${Math.round(up)} m`;
  $('navEta').innerHTML = `${fmtClock(Date.now() + eta)} <small>(${fmtHours(eta)})</small>`;
  $('navFill').style.width = `${Math.min(100, Math.max(0, frac * 100)).toFixed(1)}%`;
  const o = $('navOff');
  o.classList.toggle('hidden', !off);
  if (off) o.textContent = `⚠ Fuori percorso: ${Math.round(off)} m dal tracciato`;
  $('navHud').classList.toggle('off', !!off);
}

async function startNav(r: Route) {
  if (nav) stopNav(true);
  let record = D.isRecording();
  if (!record) {
    const c = await D.dialog(`<h3>Inizia navigazione</h3>
      <p>Ti avviso con vibrazione e suono se esci dal percorso${native ? ', anche a schermo spento se registri la traccia' : ''}.</p>
      ${native ? '' : '<p class="muted">Su iPhone tieni lo schermo acceso e l\'app aperta.</p>'}
      <p>Vuoi anche registrare la tua traccia?</p>`,
      [{ id: 'cancel', label: 'Annulla' }, { id: 'nav', label: 'Solo naviga' }, { id: 'rec', label: 'Naviga e registra', cls: 'primary' }]);
    if (c.id === 'cancel') return;
    record = c.id === 'rec';
  }
  let audio: AudioContext | undefined;
  try { audio = new AudioContext(); } catch { /* */ }
  nav = { route: r, f: new RouteFollower(r.points), offCount: 0, alerted: 0, offRoute: false, arrived: false, audio };
  await setState('navRoute', r.id);
  if (native) LocalNotifications.checkPermissions().then((p) => { if (p.display !== 'granted') LocalNotifications.requestPermissions(); }).catch(() => {});
  $('navName').textContent = r.name;
  $('navHud').classList.remove('hidden');
  document.body.classList.add('navigating');
  paintHud(r.stats.distance, r.stats.gain, r.stats.time, 0, 0);
  await D.mapReady;
  showSavedRoute(r);
  if (record && !D.isRecording()) await D.startRecording();
  navRecordingChanged(D.isRecording());
  D.setFollowing(true);
  D.map.easeTo({ pitch: 0 });
  if (!$('panel-route').classList.contains('hidden')) $('btnNavStart').textContent = '■ Termina navigazione';
  // la scheda si riduce per lasciare spazio alla mappa
  D.sheet.classList.add('collapsed');
}

export function stopNav(silent = false) {
  if (!nav) return;
  nav.stopWatch?.();
  nav.audio?.close().catch(() => {});
  nav = null;
  keepAwake(false);
  setState('navRoute', undefined);
  $('navHud').classList.add('hidden');
  document.body.classList.remove('navigating');
  if (!silent) {
    if ($('panel-route').classList.contains('hidden') && $('panel-planedit').classList.contains('hidden')) D.mapReady.then(() => setRoute(D.map, null));
    $('btnNavStart').textContent = 'Inizia navigazione';
    D.toast('Navigazione terminata');
  }
}

/** Cambio di scheda: il percorso resta visibile solo in pianificazione, nel dettaglio o durante la navigazione. */
export function navOnTab(tab: string) {
  hidePin();
  if (tab !== 'planedit') plan = null;
  if (tab === 'plan') refreshRoutes();
  if (tab === 'route' || tab === 'planedit') return;
  D.mapReady.then(() => {
    if (nav) showSavedRoute(nav.route);
    else setRoute(D.map, null);
  });
}

// ---------------- ricerca luoghi ----------------
let pin: Marker | null = null;
function showPin(p: LatLon) {
  if (!pin) {
    const el = document.createElement('div');
    el.className = 'place-pin';
    el.textContent = '📍';
    pin = new Marker({ element: el, anchor: 'bottom' });
  }
  pin.setLngLat([p.lon, p.lat]).addTo(D.map);
}
function hidePin() { pin?.remove(); }

/** La mia posizione: recente se c'è, altrimenti una lettura rapida. */
async function myPosition(): Promise<LatLon | null> {
  const lk = lastKnown();
  if (lk && Date.now() - lk.time < 2 * 60_000 && lk.accuracy < 200) return lk;
  const f = await quickFix(60_000);
  if (f) { remember(f); return f; }
  return lk && Date.now() - lk.time < 30 * 60_000 ? lk : null;
}

const mapCenter = () => { const c = D.map.getCenter(); return { lat: c.lat, lon: c.lng }; };

/** Luogo scelto dalla ricerca nell'elenco dei percorsi: mostralo e proponi il percorso. */
async function pickPlace(p: Place) {
  showPin(p);
  D.map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(13.5, Math.min(D.map.getZoom() + 2, 15)), pitch: 30, duration: 1200,
    padding: { top: 60, bottom: D.sheet.offsetHeight, left: 0, right: 0 } });
  const dlg = D.dialog(`<h3>${p.icon} ${D.escapeHtml(p.name)}</h3><p class="muted">${D.escapeHtml(p.detail)}<span id="plEle"></span></p>
    <p>Vuoi creare un percorso?</p>`,
    [{ id: 'no', label: 'Chiudi' }, { id: 'from', label: 'Parti da qui' }, { id: 'to', label: 'Vai qui', cls: 'primary' }]);
  sampleElevations([p]).then(([e]) => {
    const el = document.getElementById('plEle');
    if (el && e != null) el.textContent = ` · quota ${Math.round(e)} m`;
  }).catch(() => {});
  const r = await dlg;
  if (r.id === 'no') return;
  await planFromPlace(p, r.id as 'from' | 'to');
}

/** true durante la pianificazione (i tocchi sulla mappa aggiungono tappe). */
export const isPlanning = () => plan != null;

/** Nuovo percorso che parte da un luogo o che ci arriva (dalla mia posizione). Usato anche dai rifugi sulla mappa. */
export async function planFromPlace(p: Waypoint & { name: string }, how: 'from' | 'to') {
  startPlan();
  if (how === 'from') {
    addWaypoint({ lat: p.lat, lon: p.lon, name: p.name });
    D.toast('Ora tocca la mappa o cerca la meta', 3500);
    return;
  }
  const me = await myPosition();
  if (me) {
    addWaypoint({ lat: me.lat, lon: me.lon, name: 'La mia posizione' });
    addWaypoint({ lat: p.lat, lon: p.lon, name: p.name });
    fitPoints([me, p]);
  } else {
    addWaypoint({ lat: p.lat, lon: p.lon, name: p.name });
    D.toast('Non trovo la tua posizione: tocca la mappa per la partenza, poi usa ⇄ Inverti', 5000);
  }
}

function initSearch() {
  attachSearch($<HTMLInputElement>('planSearch'), $('planResults'), pickPlace, mapCenter, D.escapeHtml);
  attachSearch($<HTMLInputElement>('peSearch'), $('peResults'), (p) => {
    if (!plan) return;
    addWaypoint({ lat: p.lat, lon: p.lon, name: p.name });
    const wps = plan.wps;
    if (wps.length > 1) fitPoints(wps);
    else D.map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(D.map.getZoom(), 14), duration: 1000 });
    D.toast(`Aggiunto: ${p.name}`);
  }, mapCenter, D.escapeHtml);
  $('btnPeHere').addEventListener('click', async () => {
    if (!plan) return;
    const me = await myPosition();
    if (!me) return D.toast('Posizione non disponibile: attiva il GPS');
    addWaypoint({ lat: me.lat, lon: me.lon, name: 'La mia posizione' });
    if (plan.wps.length > 1) fitPoints(plan.wps);
    else D.map.flyTo({ center: [me.lon, me.lat], zoom: Math.max(D.map.getZoom(), 14), duration: 1000 });
  });
}

// ---------------- avvio ----------------
export function initNav(deps: Deps) {
  D = deps;
  initPicker();
  const { map } = deps;

  // tocco sulla mappa durante la pianificazione: su una tappa la toglie, altrove aggiunge
  let suppressClick = 0;
  map.on('click', (e) => {
    if (!plan || Date.now() < suppressClick) return;
    const box: [maplibregl.PointLike, maplibregl.PointLike] = [[e.point.x - 16, e.point.y - 16], [e.point.x + 16, e.point.y + 16]];
    const hit = map.getLayer('routepts') ? map.queryRenderedFeatures(box, { layers: ['routepts'] }) : [];
    if (hit.length) {
      const i = Number(hit[0].properties?.i);
      if (i >= 0 && i < plan.wps.length) {
        removeWaypoint(i);
        D.toast('Tappa tolta · ↶ Annulla per rimetterla');
        return;
      }
    }
    // su un rifugio/bivacco/cima: tappa esattamente lì e col suo nome
    const poi = poiAt(map, e.point);
    if (poi) { addWaypoint({ lat: poi.lat, lon: poi.lon, name: poi.name || POI_LABEL[poi.type] }); return; }
    addWaypoint({ lat: e.lngLat.lat, lon: e.lngLat.lng });
  });

  // trascinamento: una tappa la sposta, la linea del percorso inserisce una nuova tappa
  let drag: { i: number; insert: boolean; start: maplibregl.Point; moved: boolean; at?: LatLon } | null = null;
  const onDown = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
    if (!plan || drag) return;
    if ('points' in e && e.points.length !== 1) return;
    const box: [maplibregl.PointLike, maplibregl.PointLike] = [[e.point.x - 16, e.point.y - 16], [e.point.x + 16, e.point.y + 16]];
    const wp = map.queryRenderedFeatures(box, { layers: ['routepts'] });
    if (wp.length) {
      drag = { i: Number(wp[0].properties?.i), insert: false, start: e.point, moved: false };
    } else {
      const ln = map.queryRenderedFeatures(e.point, { layers: ['route-hit'] });
      if (!ln.length || plan.wps.length < 2) return;
      // tratto più vicino al punto premuto
      const p = { lat: e.lngLat.lat, lon: e.lngLat.lng };
      let seg = 0, bd = Infinity;
      plan.segs.forEach((s, k) => {
        const pts = s.pts ?? [plan!.wps[k], plan!.wps[k + 1]];
        for (let j = 0; j < pts.length; j += 2) { const d = dist(pts[j], p); if (d < bd) { bd = d; seg = k; } }
      });
      drag = { i: seg + 1, insert: true, start: e.point, moved: false };
    }
    e.preventDefault(); // blocca lo spostamento della mappa
  };
  const onMove = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
    if (!drag || !plan) return;
    if (!drag.moved && e.point.dist(drag.start) < 8) return;
    drag.moved = true;
    drag.at = { lat: e.lngLat.lat, lon: e.lngLat.lng };
    // anteprima: tappe con quella trascinata nella nuova posizione
    const preview = shownWps.slice();
    if (drag.insert) preview.splice(drag.i, 0, drag.at); else preview[drag.i] = drag.at;
    setRoute(map, planPoints().length > 1 ? planPoints() : null, preview, plan.loop);
  };
  const onUp = () => {
    const d = drag;
    drag = null;
    if (!d || !plan) return;
    if (!d.moved || !d.at) return; // semplice tocco: lo gestisce 'click'
    suppressClick = Date.now() + 400;
    if (d.insert) insertWaypoint(d.i, d.at); else moveWaypoint(d.i, d.at);
  };
  map.on('mousedown', onDown);
  map.on('touchstart', onDown);
  map.on('mousemove', onMove);
  map.on('touchmove', onMove);
  map.on('mouseup', onUp);
  map.on('touchend', onUp);
  map.on('touchcancel', onUp);

  // elenco tappe: ✕ toglie, tocco sulla riga centra la mappa
  $('peStops').addEventListener('click', (e) => {
    if (!plan) return;
    const del = (e.target as HTMLElement).closest<HTMLElement>('[data-del]');
    if (del) return removeWaypoint(Number(del.dataset.del));
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-i]');
    if (li) { const w = plan.wps[Number(li.dataset.i)]; map.easeTo({ center: [w.lon, w.lat], zoom: Math.max(map.getZoom(), 14), duration: 700 }); }
  });

  $('btnNewRoute').addEventListener('click', () => startPlan());
  document.querySelectorAll<HTMLButtonElement>('#peMode button').forEach((b) => b.addEventListener('click', () => {
    if (!plan) return;
    plan.mode = b.dataset.m as SegMode;
    localStorage.setItem('planMode', plan.mode);
    if (plan.mode === 'trail') setProfile((b.dataset.p as Profile) ?? 'hiking-mountain');
    paintMode();
  }));
  $('btnPeUndo').addEventListener('click', undo);
  $('btnPeLoop').addEventListener('click', toggleLoop);
  $('peStats').addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('#btnPeAlt')) nextVariant(); });
  $('btnPeReverse').addEventListener('click', () => {
    if (!plan) return;
    snapshot();
    plan.wps = plan.wps.slice().reverse();
    plan.segs = plan.segs.map((s) => ({ ...s, pts: s.pts ? s.pts.slice().reverse() : null })).reverse();
    plan.segs.forEach((s, i) => { if (!s.pts) computeSeg(i); });
    // anello al contrario: il nuovo ritorno deve evitare la nuova andata
    if (plan.loop) computeSeg(closingIdx());
    renderPlan();
  });
  $('btnPeClear').addEventListener('click', () => { if (plan && plan.wps.length) { snapshot(); plan.wps = []; plan.segs = []; plan.loop = false; paintMode(); renderPlan(); D.toast('Tappe tolte · ↶ Annulla per rimetterle'); } });
  const leavePlan = () => { const id = plan?.id; plan = null; if (id) openRoute(id); else deps.showTab('plan'); };
  $('btnPlanBack').addEventListener('click', leavePlan);
  $('btnPeCancel').addEventListener('click', leavePlan);
  $('btnPeSave').addEventListener('click', savePlan);

  $<HTMLInputElement>('fileRoute').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      // GPX, FIT, TCX o ZIP (es. "Esporta originale" di Garmin Connect): stessi lettori dell'importazione tracce
      const tracks = (await parseTrackFile(file.name, new Uint8Array(await file.arrayBuffer()))).filter((t) => t.points.length > 1);
      if (!tracks.length) throw new Error(`${file.name}: nessuna traccia utilizzabile`);
      // uno ZIP può contenerne più d'una: come percorso si usa la più lunga
      const t = tracks.reduce((a, b) => (b.points.length > a.points.length ? b : a));
      const name = t.name || file.name.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]+$/i, '') || `Percorso ${fmtDate(Date.now())}`;
      await routeFromPoints(name, t.points, 'gpx');
      if (tracks.length > 1) deps.toast(`Il file conteneva ${tracks.length} tracce: aperta la più lunga`, 4000);
    } catch (err: any) { deps.toast(err?.message ?? 'File non valido'); }
  });

  $('btnRouteBack').addEventListener('click', () => deps.showTab('plan'));
  $('btnRouteRename').addEventListener('click', async () => {
    if (!shown) return;
    const n = await deps.askName('Rinomina percorso', shown.name);
    if (!n) return;
    shown.name = n;
    await putRoute(shown);
    $('rtName').textContent = n;
  });
  $('btnNavStart').addEventListener('click', () => {
    if (!shown) return;
    if (nav?.route.id === shown.id) return stopNav();
    startNav(shown);
  });
  $('btnRouteEdit').addEventListener('click', () => { if (shown) startPlan(shown); });
  $('btnRouteGpx').addEventListener('click', async () => {
    if (!shown) return;
    const where = await saveAndShare(`${safeName(shown.name)}.gpx`, new Blob([toGpx(shown.name, shown.points)], { type: 'application/gpx+xml' }), shown.name);
    if (where) deps.toast(where);
  });
  $('btnRouteOffline').addEventListener('click', () => {
    if (!shown) return;
    const [[w, s], [e, n]] = bounds(shown.points);
    const m = 0.012; // ~1 km di margine
    const bbox: Area['bbox'] = [w - m * 1.4, s - m, e + m * 1.4, n + m];
    if (estimate(bbox, 'normal').count > 30000) return deps.toast('Percorso troppo esteso per una sola zona offline');
    deps.showTab('offline');
    deps.startDownload({ id: crypto.randomUUID(), name: shown.name, bbox, created: Date.now(), detail: 'normal' });
  });
  $('btnRouteDelete').addEventListener('click', async () => {
    if (!shown) return;
    const r = await deps.dialog(`<h3>Eliminare “${deps.escapeHtml(shown.name)}”?</h3>`, [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Elimina', cls: 'danger' }]);
    if (r.id !== 'yes') return;
    if (nav?.route.id === shown.id) stopNav(true);
    await deleteRoute(shown.id);
    shown = null;
    deps.showTab('plan');
  });
  $('btnNavStop').addEventListener('click', async () => {
    const r = await deps.dialog('<h3>Terminare la navigazione?</h3>' + (deps.isRecording() ? '<p>La registrazione della traccia continua.</p>' : ''),
      [{ id: 'no', label: 'Continua' }, { id: 'yes', label: 'Termina', cls: 'danger' }]);
    if (r.id === 'yes') stopNav();
  });
  $('navHud').addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('#btnNavStop')) return;
    if (nav) openRoute(nav.route.id);
  });

  window.addEventListener('treed-synced', () => { if (!$('panel-plan').classList.contains('hidden')) refreshRoutes(); });
  initSearch();

}

/** Navigazione interrotta (app chiusa): proponi di riprenderla. Da chiamare dopo gli altri dialoghi di avvio. */
export async function resumeNav() {
  const id = await getState<string>('navRoute');
  if (!id) return;
  const r = await getRoute(id);
  if (!r) return setState('navRoute', undefined);
  const c = await D.dialog(`<h3>Navigazione interrotta</h3><p>Riprendere la navigazione di “${D.escapeHtml(r.name)}”?</p>`,
    [{ id: 'no', label: 'No' }, { id: 'yes', label: 'Riprendi', cls: 'primary' }]);
  if (c.id === 'yes') startNav(r); else setState('navRoute', undefined);
}
