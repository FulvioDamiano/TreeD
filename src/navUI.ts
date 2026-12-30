// Scheda "Naviga": pianificazione di itinerari, elenco dei percorsi salvati e
// navigazione (rimanente, dislivello, orario di arrivo, avviso se esci dal percorso).
import type * as maplibregl from 'maplibre-gl';
import { Marker } from 'maplibre-gl';
import { Capacitor } from '@capacitor/core';
import { Geolocation } from './geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';
import { bounds, dist, fmtDate, fmtDist, type TrackPoint } from './geo';
import { parseGpx, toGpx } from './gpx';
import { deleteRoute, getRoute, getState, listRoutes, putRoute, setState } from './db';
import { joinSegments, routeStats, RouteFollower, segment, type LatLon, type Route, type SegMode, type Waypoint } from './route';
import { setRoute } from './mapstyle';
import { drawTrackProfile } from './profileChart';
import { safeName, saveAndShare } from './files';
import { estimate, type Area } from './offline';
import { attachSearch, type Place } from './search';
import { lastKnown, quickFix, remember } from './locate';
import { sampleElevations } from './dem';
import { showRouteWeather } from './weather';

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

function statsHtml(s: Route['stats']) {
  return [
    ['Distanza', fmtDist(s.distance)],
    ['Salita', `${Math.round(s.gain)} m`],
    ['Discesa', `${Math.round(s.loss)} m`],
    ['Tempo stimato', fmtHours(s.time)],
  ].map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('');
}

// ---------------- elenco ----------------
export async function refreshRoutes() {
  const ul = $('routeList');
  const routes = await listRoutes();
  if (!routes.length) {
    ul.innerHTML = '<li class="empty">Nessun percorso. Creane uno toccando la mappa, importa un GPX o usa “Segui” su una traccia registrata.</li>';
    return;
  }
  const icon = { plan: '🧭', gpx: '📄', track: '⛰' } as const;
  ul.innerHTML = routes.map((r) => `<li data-id="${r.id}"><b>${icon[r.source] ?? ''} ${D.escapeHtml(r.name)}</b>
    <span>${fmtDist(r.stats.distance)} · D+ ${Math.round(r.stats.gain)} m · ~${fmtHours(r.stats.time)}${nav?.route.id === r.id ? ' · <em class="nav-on">in navigazione</em>' : ''}</span></li>`).join('');
  ul.querySelectorAll<HTMLLIElement>('li[data-id]').forEach((li) => li.addEventListener('click', () => openRoute(li.dataset.id!)));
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
  $('rtStats').innerHTML = statsHtml(r.stats);
  $('btnRouteEdit').classList.toggle('hidden', r.source !== 'plan');
  $('btnNavStart').textContent = nav?.route.id === r.id ? '■ Termina navigazione' : '🧭 Inizia navigazione';
  drawTrackProfile($<HTMLCanvasElement>('rtProfile'), r.points);
  showRouteWeather('rtProfile', r.points);
  await D.mapReady;
  setRoute(D.map, r.points, [r.points[0], r.points[r.points.length - 1]]);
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
interface Seg { mode: SegMode; actual: SegMode; pts: TrackPoint[] | null; token: object }
let plan: { id?: string; name?: string; created?: number; wps: Waypoint[]; segs: Seg[]; mode: SegMode; history: { wps: Waypoint[]; segs: Seg[] }[] } | null = null;
let warnedFallback = false;
/** Tappe come disegnate sulla mappa (agganciate all'inizio/fine dei tratti calcolati). */
let shownWps: LatLon[] = [];

function startPlan(r?: Route) {
  plan = { id: r?.id, name: r?.name, created: r?.created, wps: [], segs: [], mode: (localStorage.getItem('planMode') as SegMode) || 'trail', history: [] };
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
      const mode = r.modes[i] ?? 'trail';
      plan.segs.push({ mode, actual: mode, pts: r.points.slice(from, best + 1), token: {} });
      from = best;
    }
  }
  $('peTitle').textContent = r ? `Modifica: ${r.name}` : 'Nuovo percorso';
  // mappa poco inclinata: i tocchi cadono dove ti aspetti
  if (D.map.getPitch() > 25) D.map.easeTo({ pitch: 0, duration: 600 });
  paintMode();
  D.showTab('planedit');
  renderPlan();
}

function paintMode() {
  document.querySelectorAll<HTMLButtonElement>('#peMode button').forEach((b) => b.classList.toggle('active', b.dataset.m === plan?.mode));
}

/** Salva lo stato prima di una modifica, per poterla annullare. */
function snapshot() {
  const pl = plan!;
  pl.history.push({ wps: pl.wps.slice(), segs: pl.segs.map((s) => ({ ...s })) });
  if (pl.history.length > 50) pl.history.shift();
}

function undo() {
  const pl = plan;
  const h = pl?.history.pop();
  if (!pl || !h) return D.toast('Niente da annullare');
  pl.wps = h.wps;
  pl.segs = h.segs.map((s) => ({ ...s, token: {} }));
  pl.segs.forEach((s, i) => { if (!s.pts) computeSeg(i); });
  renderPlan();
}

function computeSeg(i: number) {
  const p = plan!;
  const s = p.segs[i];
  const token = {};
  s.token = token;
  s.pts = null;
  segment(p.wps[i], p.wps[i + 1], s.mode).then((r) => {
    if (plan !== p || s.token !== token) return;
    s.pts = r.pts;
    s.actual = r.mode;
    if (r.mode !== s.mode && !warnedFallback) {
      warnedFallback = true;
      D.toast(navigator.onLine ? 'Nessun sentiero trovato tra questi punti: tratto in linea retta' : 'Senza rete: tratto in linea retta', 4000);
    }
    renderPlan();
  });
}

const newSeg = (mode: SegMode): Seg => ({ mode, actual: mode, pts: null, token: {} });

function addWaypoint(p: Waypoint) {
  const pl = plan!;
  snapshot();
  pl.wps.push(p);
  if (pl.wps.length > 1) {
    pl.segs.push(newSeg(pl.mode));
    computeSeg(pl.segs.length - 1);
  }
  renderPlan();
}

/** Inserisce una tappa in posizione i (tra la i-1 e la i attuali). */
function insertWaypoint(i: number, p: Waypoint) {
  const pl = plan!;
  if (i <= 0 || i >= pl.wps.length) return addWaypoint(p);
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
  pl.wps[i] = p;
  if (i > 0) computeSeg(i - 1);
  if (i < pl.segs.length) computeSeg(i);
  renderPlan();
}

function removeWaypoint(i: number) {
  const pl = plan!;
  snapshot();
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

function planPoints(): TrackPoint[] {
  const pl = plan!;
  return joinSegments(pl.segs.map((s, i) => s.pts ?? [
    { ...pl.wps[i], ele: null, time: null }, { ...pl.wps[i + 1], ele: null, time: null },
  ]));
}

function renderPlan() {
  const pl = plan;
  if (!pl) return;
  const pending = pl.segs.filter((s) => !s.pts).length;
  const pts = planPoints();
  $('peHint').textContent =
    pending ? 'Calcolo il percorso…' :
    pl.wps.length === 0 ? 'Tocca la mappa per mettere la partenza.' :
    pl.wps.length === 1 ? 'Ora tocca dove vuoi arrivare, o cerca la meta.' :
    'Tocca la mappa: aggiungi · trascina una tappa: spostala · trascina la linea: inserisci una tappa · tocca una tappa: toglila.';
  const ready = pl.wps.length > 1 && !pending;
  $('peStats').innerHTML = ready ? statsHtml(routeStats(pts)) : statsHtml({ distance: 0, gain: 0, loss: 0, minEle: null, maxEle: null, time: 0 }).replace(/<b>[^<]*<\/b>/g, '<b>–</b>');
  drawTrackProfile($<HTMLCanvasElement>('peProfile'), ready ? pts : []);
  showRouteWeather('peProfile', ready ? pts : null);
  $('btnPeSave').toggleAttribute('disabled', !ready);
  shownWps = pl.wps.map((w, i) => {
    const prev = pl.segs[i - 1]?.pts, next = pl.segs[i]?.pts;
    return prev ? prev[prev.length - 1] : next ? next[0] : w;
  });
  D.mapReady.then(() => setRoute(D.map, pts.length > 1 ? pts : null, shownWps));
  renderStops();
}

const STOP_COLOR = (i: number, n: number) => i === 0 ? '#ffffff' : i === n - 1 ? '#ef4444' : '#fde68a';

/** Elenco delle tappe sotto la mappa, con distanza dalla partenza e ✕ per toglierle. */
function renderStops() {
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
    const label = i === 0 ? 'Partenza' : i === n - 1 ? 'Arrivo' : `Tappa ${i}`;
    const km = i === 0 ? '' : ` · ${fmtDist(acc)}`;
    const pending = i > 0 && !pl.segs[i - 1]?.pts ? ' · calcolo…' : '';
    return `<li data-i="${i}"><span class="stop-dot" style="background:${STOP_COLOR(i, n)}"></span>
      <div><b>${label}</b><small>${w.name ? D.escapeHtml(w.name) : `${w.lat.toFixed(4)}, ${w.lon.toFixed(4)}`}${km}${pending}</small></div>
      <button class="stop-x" data-del="${i}" aria-label="Togli ${label}">✕</button></li>`;
  }).join('');
}

async function savePlan() {
  const pl = plan!;
  if (pl.wps.length < 2 || pl.segs.some((s) => !s.pts)) return;
  const name = pl.name ?? (await D.askName('Nome del percorso', `Percorso ${fmtDate(Date.now())}`));
  if (!name) return;
  const points = planPoints();
  const r: Route = {
    id: pl.id ?? crypto.randomUUID(), name, created: pl.created ?? Date.now(),
    waypoints: pl.wps, modes: pl.segs.map((s) => s.actual), points, stats: routeStats(points), source: 'plan',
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
  setRoute(D.map, r.points, [r.points[0], r.points[r.points.length - 1]]);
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
    $('btnNavStart').textContent = '🧭 Inizia navigazione';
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
    if (nav) setRoute(D.map, nav.route.points, [nav.route.points[0], nav.route.points[nav.route.points.length - 1]]);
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
    setRoute(map, planPoints().length > 1 ? planPoints() : null, preview);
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
    paintMode();
  }));
  $('btnPeUndo').addEventListener('click', undo);
  $('btnPeLoop').addEventListener('click', () => {
    if (!plan || plan.wps.length < 2) return D.toast('Metti almeno due tappe');
    addWaypoint({ ...plan.wps[0] });
  });
  $('btnPeReverse').addEventListener('click', () => {
    if (!plan) return;
    snapshot();
    plan.wps = plan.wps.slice().reverse();
    plan.segs = plan.segs.map((s) => ({ ...s, pts: s.pts ? s.pts.slice().reverse() : null })).reverse();
    plan.segs.forEach((s, i) => { if (!s.pts) computeSeg(i); });
    renderPlan();
  });
  $('btnPeClear').addEventListener('click', () => { if (plan && plan.wps.length) { snapshot(); plan.wps = []; plan.segs = []; renderPlan(); D.toast('Tappe tolte · ↶ Annulla per rimetterle'); } });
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
      const { name, points } = parseGpx(await file.text(), file.name.replace(/\.gpx$/i, ''));
      await routeFromPoints(name, points, 'gpx');
    } catch (err: any) { deps.toast(err?.message ?? 'GPX non valido'); }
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
