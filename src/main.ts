import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import * as maplibregl from 'maplibre-gl';
import { Capacitor } from '@capacitor/core';
import {
  bounds, climbOf, computeStats, cumulative, dist, fmtDate, fmtDist, fmtDur, fmtEle, keepPauses,
  withActiveTime, type TrackMeta, type TrackPoint,
} from './geo';
import { autoPausePref, enrichLiveDem, maybeBatteryTip, setAutoPausePref } from './recQuality';
import { toGpx } from './gpx';
import { deleteTrack, getState, getTrack, listTracks, saveTrack, setState } from './db';
import { sampleElevations } from './dem';
import {
  ATTRIBUTION, ATTRIBUTION_VECTOR, EXAGGERATION, addTrackLayers, addVectorBase, applyPrefs, buildStyle, setAnimating, setLive, setMe, setTrack, setTrim,
  type LayerPrefs,
} from './mapstyle';
import { Recorder } from './recorder';
import { CAM_DISTANCE, Flyover, prepareFlyover, type FlyPrep } from './flyover';
import { askVideoOptions } from './videoDialog';
import { ACT, ACTIVITIES, actOf, guessActivity, kmh, liftRanges, statsFor, type Activity } from './activity';
import { drawOverlay, type OverlayData } from './overlay';
import { drawTrackProfile } from './profileChart';
import { safeName, saveAndShare, saveFile } from './files';
import { hasPermission, lastKnown, locate, quickFix, remember } from './locate';
import { initDiary, onTrackDeleted, onTrackEdited, onTrackRenamed, onTrackSaved, refreshDiary } from './diaryUI';
import { accountAvailable, onUser, signInWithGoogle, signOut } from './account';
import { getSyncStatus, initSync, onSyncStatus, setAccountSwitchHandler, syncNow } from './sync';
import { deleteArea, downloadArea, estimate, listAreas, saveArea, type Area, type DownloadHandle } from './offline';
import type { User } from 'firebase/auth';
import { avatarFromFile, getProfile, initials, loadProfile, onProfile, saveProfile } from './profile';
import { feed as groupFeed, groupOpened, initGroups } from './groupUI';
import { closeChallenges, initChallenges, openChallenges } from './challenges';
import { hideTrackPhotos, initPhotos, photosForFlyover, showTrackPhotos } from './photos';
import { initTripPhotos, offerTripPhotos, updateTripPhotosButton } from './tripPhotos';
import { deletePhotosOf, listPhotos } from './db';
import { initImport } from './importUI';
import { feed as navFeed, initNav, navOnTab, navRecordingChanged, resumeNav, routeFromPoints } from './navUI';
import { initMountain, MOUNTAIN_CREDITS } from './mountain';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------------- preferenze ----------------
const prefs: LayerPrefs = { base: 'sat', trails: false, ...JSON.parse(localStorage.getItem('prefs') ?? '{}') };
const savePrefs = () => localStorage.setItem('prefs', JSON.stringify(prefs));

// ---------------- mappa ----------------
const map = new maplibregl.Map({
  container: 'map',
  style: buildStyle(prefs),
  center: [10.5, 46.2],
  zoom: 7,
  pitch: 45,
  maxPitch: 80,
  attributionControl: false,
});
if (/debug|emu/.test(location.search)) (window as any).__map = map; // solo per le prove
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showZoom: false }), 'top-right');
const mapReady = new Promise<void>((res) => map.once('load', () => {
  addTrackLayers(map);
  res();
  addVectorBase(map, prefs).then((ok) => { if (ok) applyPrefs(map, navigator.onLine ? prefs : { ...prefs, base: 'vector' }); });
}));

// altezza del pannello per posizionare i controlli
const sheet = $('sheet');
new ResizeObserver(() => document.body.style.setProperty('--sheet-h', `${sheet.offsetHeight}px`)).observe(sheet);

// ---------------- UI helpers ----------------
function toast(msg: string, ms = 3000) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout((toast as any)._t);
  (toast as any)._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function busy(msg: string | null) {
  $('busy').classList.toggle('hidden', msg == null);
  $('busyMsg').textContent = msg ?? '';
}
/** Finestre in coda: una seconda richiesta aspetta che la prima sia chiusa (prima la sostituiva, bloccandola). */
let dialogQueue: Promise<unknown> = Promise.resolve();
let dialogsPending = 0;
/** `onOpen`: chiamata quando la finestra è davvero visibile (contenuto già inserito). */
function dialog(html: string, buttons: { id: string; label: string; cls?: string }[], onOpen?: (box: HTMLElement) => void): Promise<{ id: string; box: HTMLElement }> {
  // nessuna finestra aperta: mostrala subito, così chi la chiama trova già il contenuto nel DOM
  const p = dialogsPending === 0 ? showDialog(html, buttons, onOpen) : dialogQueue.then(() => showDialog(html, buttons, onOpen));
  dialogsPending++;
  dialogQueue = p.catch(() => {}).finally(() => { dialogsPending--; });
  return p;
}
function showDialog(html: string, buttons: { id: string; label: string; cls?: string }[], onOpen?: (box: HTMLElement) => void): Promise<{ id: string; box: HTMLElement }> {
  const d = $('dialog');
  const box = d.querySelector('.dialog-box') as HTMLElement;
  box.innerHTML = html + `<div class="dialog-buttons">${buttons.map((b) => `<button class="btn ${b.cls ?? ''}" data-id="${b.id}">${b.label}</button>`).join('')}</div>`;
  d.classList.remove('hidden');
  onOpen?.(box);
  (box.querySelector('input[type=text]') as HTMLInputElement | null)?.focus();
  return new Promise((res) => {
    box.querySelectorAll<HTMLButtonElement>('[data-id]').forEach((b) =>
      b.addEventListener('click', () => { d.classList.add('hidden'); res({ id: b.dataset.id!, box }); }),
    );
  });
}
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
async function askName(title: string, value: string): Promise<string | null> {
  const r = await dialog(`<h3>${title}</h3><input type="text" id="nameInput" value="${escapeHtml(value)}" maxlength="80" />`, [
    { id: 'cancel', label: 'Annulla' },
    { id: 'ok', label: 'Salva', cls: 'primary' },
  ]);
  if (r.id !== 'ok') return null;
  return (r.box.querySelector('#nameInput') as HTMLInputElement).value.trim() || value;
}

// ---------------- livelli ----------------
const menu = $('layersMenu');
$('btnLayers').addEventListener('click', (e) => { e.stopPropagation(); menu.classList.toggle('hidden'); });
document.addEventListener('click', (e) => { if (!menu.contains(e.target as Node)) menu.classList.add('hidden'); });
menu.querySelectorAll<HTMLInputElement>('input[name=base]').forEach((r) => {
  r.checked = r.value === prefs.base;
  r.addEventListener('change', () => { prefs.base = r.value as LayerPrefs['base']; savePrefs(); applyPrefs(map, prefs); });
});
const chkTrails = $<HTMLInputElement>('chkTrails');
chkTrails.checked = prefs.trails;
chkTrails.addEventListener('change', () => { prefs.trails = chkTrails.checked; savePrefs(); applyPrefs(map, prefs); });
for (const [id, key] of [['chkPistes', 'pistes'], ['chkMtb', 'mtb'], ['chkSnow', 'snow']] as const) {
  const c = $<HTMLInputElement>(id);
  c.checked = !!prefs[key];
  c.addEventListener('change', () => { prefs[key] = c.checked; savePrefs(); applyPrefs(map, prefs); });
}
const chk3d = $<HTMLInputElement>('chk3d');
chk3d.addEventListener('change', () => map.setTerrain(chk3d.checked ? { source: 'dem', exaggeration: EXAGGERATION } : null));

// ---------------- schede ----------------
type Tab = 'rec' | 'list' | 'detail' | 'diary' | 'edit' | 'offline' | 'plan' | 'route' | 'planedit' | 'group' | 'account';
const TAB_GROUP: Record<Tab, string> = { rec: 'rec', list: 'list', detail: 'list', edit: 'list', diary: 'diary', offline: '', plan: 'plan', route: 'plan', planedit: 'plan', group: '', account: '' };
/** Scheda principale attiva (la barra in basso). */
let mainTab: Tab = 'rec';
let shownTab: Tab = 'rec';
const paintTabbar = () => document.querySelectorAll<HTMLButtonElement>('#tabbar button').forEach((b) =>
  b.classList.toggle('active', challengesOpen() ? b.dataset.tab === 'challenges' : b.dataset.tab === (TAB_GROUP[shownTab] || '')));
const challengesOpen = () => { const p = document.getElementById('chPage'); return !!p && !p.classList.contains('hidden'); };
// Tasto indietro di Android: fuori dalla mappa c'è una voce in cronologia; "indietro" torna alla mappa pulita
let tabHist = false;
let skipTabPop = false;
// ricaricando la pagina resta lo stato della voce corrente: si riparte dalla mappa
if ((history.state as { treed?: string } | null)?.treed) history.replaceState(null, '');
function syncTabHistory(tab: Tab) {
  if (tab !== 'rec' && !tabHist) { history.pushState({ treed: 'tab' }, ''); tabHist = true; }
  else if (tab === 'rec' && tabHist) { tabHist = false; skipTabPop = true; history.back(); }
}
window.addEventListener('popstate', () => {
  if (skipTabPop) { skipTabPop = false; return; }
  if ((history.state as { treed?: string } | null)?.treed) return; // ancora dentro un livello (es. le Sfide)
  if (tabHist) { tabHist = false; showTab('rec'); }
});
function showTab(tab: Tab) {
  if (TAB_GROUP[tab]) mainTab = TAB_GROUP[tab] as Tab;
  shownTab = tab;
  for (const t of Object.keys(TAB_GROUP)) $(`panel-${t}`).classList.toggle('hidden', t !== tab);
  document.body.classList.toggle('home', tab === 'rec');
  document.body.classList.toggle('page-tab', tab === 'diary'); // il Diario è una pagina intera, come le Sfide
  document.body.classList.toggle('tall-sheet', tab === 'diary' || tab === 'account' || tab === 'group' || tab === 'offline');
  paintTabbar();
  syncTabHistory(tab);
  navOnTab(tab);
  if (tab === 'list') refreshList();
  if (tab === 'diary') refreshDiary();
  if (tab === 'offline') refreshAreas();
  if (tab !== 'detail' && tab !== 'edit') { current = null; hideTrackPhotos(); mapReady.then(() => setTrack(map, null)); }
  if (tab !== 'edit') mapReady.then(() => setTrim(map, null));
  setSheetCollapsed(false);
}
document.querySelectorAll<HTMLButtonElement>('#tabbar button').forEach((b) =>
  b.addEventListener('click', () => {
    if (b.dataset.tab === 'challenges') { openChallenges(); paintTabbar(); return; }
    if (challengesOpen()) closeChallenges();
    showTab(b.dataset.tab as Tab);
  }),
);
document.body.classList.add('home');
// la pagina Sfide si chiude da sola (indietro): la barra torna sulla scheda giusta
{
  const watch = () => {
    const p = document.getElementById('chPage');
    if (!p) return false;
    new MutationObserver(paintTabbar).observe(p, { attributes: true, attributeFilter: ['class'] });
    return true;
  };
  if (!watch()) { const mo = new MutationObserver(() => { if (watch()) { mo.disconnect(); paintTabbar(); } }); mo.observe(document.body, { childList: true }); }
}
// altezza di quello che sta in basso (barra, pannello, card della registrazione): i pulsanti sulla mappa stanno sopra
{
  const bar = $('tabbar'), card = $('recCard');
  const dock = () => {
    const h = bar.offsetHeight + Math.max(sheet.offsetHeight, card.offsetHeight);
    document.body.style.setProperty('--dock-h', `${h}px`);
    document.body.style.setProperty('--tabbar-h', `${bar.offsetHeight}px`);
  };
  const ro = new ResizeObserver(dock);
  // border-box: lo spazio dei tasti di Android arriva come padding dopo l'avvio
  [bar, card, sheet].forEach((e) => ro.observe(e, { box: 'border-box' }));
  addEventListener('resize', dock);
  [300, 1000, 2500].forEach((ms) => setTimeout(dock, ms));
}

// ---------------- posizione / segui ----------------
let following = false;
const btnLocate = $('btnLocate');
function setFollowing(on: boolean) { following = on; btnLocate.classList.toggle('following', on); }
map.on('dragstart', () => setFollowing(false));
let stopLocate: (() => void) | null = null;
btnLocate.addEventListener('click', () => {
  if (recorder.state !== 'idle') { setFollowing(true); if (lastFix) map.easeTo({ center: [lastFix.lon, lastFix.lat], zoom: Math.max(map.getZoom(), 15) }); return; }
  stopLocate?.();
  btnLocate.classList.add('searching');
  let first = true;
  // 1) reazione immediata: ultima posizione nota
  const lk = lastKnown();
  if (lk) {
    mapReady.then(() => setMe(map, lk, Math.max(lk.accuracy, 50)));
    map.flyTo({ center: [lk.lon, lk.lat], zoom: Math.max(map.getZoom(), 13), pitch: 50, duration: 800 });
  }
  // 2) posizione approssimativa rapida, poi GPS preciso
  stopLocate = locate(
    (l, final) => {
      mapReady.then(() => setMe(map, l, l.accuracy));
      const zoom = l.accuracy > 500 ? 13 : l.accuracy > 60 ? 14.5 : 15.5;
      if (first) map.flyTo({ center: [l.lon, l.lat], zoom, pitch: 50, duration: 900 });
      else map.easeTo({ center: [l.lon, l.lat], zoom: Math.max(map.getZoom(), zoom), duration: 600 });
      first = false;
      if (final) { btnLocate.classList.remove('searching'); stopLocate = null; }
    },
    (msg) => {
      btnLocate.classList.remove('searching');
      stopLocate = null;
      toast(lk ? "GPS senza segnale (sei al chiuso?): mostro l'ultima posizione nota" : `Posizione non disponibile: ${msg}`, 4000);
    },
  );
});

// all'avvio: parti dall'ultima posizione nota e, se il permesso c'è già, aggiorna in silenzio
// (questo "scalda" anche il GPS, così la prima localizzazione è più rapida)
(() => {
  const lk = lastKnown();
  if (lk) map.jumpTo({ center: [lk.lon, lk.lat], zoom: 13 });
  hasPermission().then(async (ok) => {
    if (!ok) return;
    const l = await quickFix(30 * 60_000);
    if (!l) return;
    remember(l);
    await mapReady;
    setMe(map, l, l.accuracy);
    if (!lk && !current) map.flyTo({ center: [l.lon, l.lat], zoom: 13, pitch: 50 });
  });
})();

// ---------------- registrazione ----------------
const recorder = new Recorder();
let lastFix: { lat: number; lon: number; accuracy: number; altitude: number | null } | null = null;
let recTimer: number | undefined;

function updateRecUI() {
  const s = recorder.state;
  document.body.classList.toggle('recording', s !== 'idle');
  $('btnStart').classList.toggle('hidden', s !== 'idle');
  $('btnPause').classList.toggle('hidden', s !== 'rec');
  $('btnResume').classList.toggle('hidden', s !== 'paused');
  $('btnStop').classList.toggle('hidden', s === 'idle');
  const pts = recorder.points;
  const st = liveStats(pts);
  $('rTime').textContent = fmtDur(recorder.state === 'idle' ? 0 : recorder.elapsed);
  $('rDist').textContent = fmtDist(st.distance);
  $('rGain').textContent = `${Math.round(st.gain)} m`;
  $('rEle').textContent = lastFix?.altitude != null ? fmtEle(lastFix.altitude) : '–';
  $('gpsInfo').textContent =
    s === 'idle' ? 'GPS non attivo' :
    s === 'paused' ? 'In pausa' :
    recorder.autoPaused ? 'Pausa automatica: riparte quando ti muovi' :
    lastFix ? `GPS ±${Math.round(lastFix.accuracy)} m · ${pts.length} punti` : 'In attesa del segnale GPS…';
}

// statistiche live incrementali (evita di ricalcolare tutto ad ogni punto)
let liveCache = { n: 0, distance: 0, gain: 0 };
function liveStats(pts: TrackPoint[]) {
  if (pts.length < liveCache.n) liveCache = { n: 0, distance: 0, gain: 0 };
  if (pts.length !== liveCache.n && pts.length > 1) {
    // stesso calcolo delle statistiche salvate (quota del terreno se c'è, GPS smussato altrimenti)
    const cum = cumulative(pts);
    liveCache = { n: pts.length, distance: cum[cum.length - 1], gain: climbOf(pts, cum).gain };
  }
  return liveCache;
}
// quote del terreno aggiunte in ritardo: ricalcola
const liveDemDone = () => { liveCache = { n: 0, distance: 0, gain: 0 }; updateRecUI(); };
recorder.autoPause = autoPausePref();
recorder.onAutoPause = () => { liveCache = { n: 0, distance: 0, gain: 0 }; setLive(map, recorder.points); updateRecUI(); };
const chkAutoPause = $<HTMLInputElement>('chkAutoPause');
chkAutoPause.checked = recorder.autoPause;
chkAutoPause.addEventListener('change', () => { setAutoPausePref(chkAutoPause.checked); recorder.setAutoPause(chkAutoPause.checked); updateRecUI(); });

recorder.onPoint = (fix, accepted) => {
  lastFix = fix;
  setMe(map, fix, fix.accuracy);
  remember({ lat: fix.lat, lon: fix.lon, accuracy: fix.accuracy, time: Date.now() });
  if (accepted) { setLive(map, recorder.points); enrichLiveDem(recorder.points, liveDemDone); }
  navFeed(fix);
  groupFeed(fix);
  if (following) map.easeTo({ center: [fix.lon, fix.lat], duration: 600 });
  updateRecUI();
};
recorder.onError = async (msg) => {
  if (msg === 'NOT_AUTHORIZED') {
    const r = await dialog('<h3>Permesso posizione negato</h3><p>Per registrare il percorso serve il permesso di posizione. Aprire le impostazioni?</p>', [
      { id: 'no', label: 'No' }, { id: 'yes', label: 'Apri impostazioni', cls: 'primary' },
    ]);
    if (r.id === 'yes') recorder.openSettings();
  } else toast(msg);
};

let starting = false;
async function startRecording(resume?: Awaited<ReturnType<typeof Recorder.pending>>) {
  // un secondo tocco mentre il GPS si avvia lascerebbe un watcher orfano (GPS sempre acceso)
  if (starting) return;
  starting = true;
  const btn = $<HTMLButtonElement>('btnStart');
  btn.disabled = true;
  try {
    // web/iPhone: la prima volta spiega di tenere lo schermo acceso
    if (!resume && !Capacitor.isNativePlatform() && !localStorage.getItem('screenTipShown')) {
      localStorage.setItem('screenTipShown', '1');
      await showTips();
    }
    await mapReady;
    await recorder.start(resume);
  } catch (e: any) {
    toast(`Impossibile avviare il GPS: ${e?.message ?? e}`);
    return;
  } finally {
    starting = false;
    btn.disabled = false;
  }
  setLive(map, recorder.points);
  navRecordingChanged(true);
  setFollowing(true);
  map.easeTo({ pitch: 0, zoom: Math.max(map.getZoom(), 15) });
  recTimer = window.setInterval(updateRecUI, 1000);
  updateRecUI();
  if (!resume) maybeBatteryTip(dialog, () => recorder.openSettings());
}

$('btnStart').addEventListener('click', () => startRecording());
$('btnPause').addEventListener('click', async () => { await recorder.pause(); updateRecUI(); });
$('btnResume').addEventListener('click', async () => { await recorder.resume(); updateRecUI(); });
$('btnStop').addEventListener('click', async () => {
  const r = await dialog('<h3>Terminare la registrazione?</h3>', [
    { id: 'no', label: 'Continua' }, { id: 'discard', label: 'Scarta', cls: 'danger' }, { id: 'save', label: 'Salva', cls: 'primary' },
  ]);
  if (r.id === 'no') return;
  if (r.id === 'discard') {
    const c = await dialog('<h3>Scartare il percorso registrato?</h3><p>Non potrà essere recuperato.</p>', [
      { id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Scarta', cls: 'danger' },
    ]);
    if (c.id !== 'yes') return;
  }
  const pts = await recorder.stop();
  navRecordingChanged(false);
  clearInterval(recTimer);
  setLive(map, []);
  setFollowing(false);
  updateRecUI();
  if (r.id === 'save') {
    if (pts.length < 2) { toast('Troppo pochi punti per salvare il percorso'); await recorder.discardPersisted(); return; }
    const info = await askTrackInfo('Salva il percorso', pts, recorder.startedAt);
    const act = info?.activity ?? guessActivity(pts);
    const id = await storeTrack(info?.name ?? `${ACT[act].name} ${fmtDate(recorder.startedAt)}`, pts, 'rec', act, recorder.activeTime);
    await recorder.discardPersisted();
    openTrack(id);
  } else await recorder.discardPersisted();
});

// ---------------- salvataggio / import ----------------
async function enrichElevation(points: TrackPoint[]) {
  try {
    const e = await sampleElevations(points);
    points.forEach((p, i) => (p.dem = e[i]));
  } catch { /* offline: restano le quote GPS */ }
}

/** Nome e attività di una traccia (al salvataggio o con ✎). */
async function askTrackInfo(title: string, points: TrackPoint[], when: number, cur?: { name: string; activity: Activity }) {
  let act: Activity = cur?.activity ?? guessActivity(points);
  const auto = (a: Activity) => `${ACT[a].name} ${fmtDate(when)}`;
  const p = dialog(`<h3>${title}</h3>
    <div class="seg act-seg">${ACTIVITIES.map((a) => `<button type="button" data-a="${a}" class="${a === act ? 'active' : ''}">${ACT[a].icon} ${ACT[a].label}</button>`).join('')}</div>
    <input type="text" id="nameInput" value="${escapeHtml(cur?.name || auto(act))}" maxlength="80" />`,
    [{ id: 'cancel', label: 'Annulla' }, { id: 'ok', label: 'Salva', cls: 'primary' }]);
  const box = $('dialog').querySelector('.dialog-box') as HTMLElement;
  const input = box.querySelector('#nameInput') as HTMLInputElement;
  box.querySelectorAll<HTMLButtonElement>('[data-a]').forEach((b) => b.addEventListener('click', () => {
    const prev = act;
    act = b.dataset.a as Activity;
    box.querySelectorAll('[data-a]').forEach((x) => x.classList.toggle('active', x === b));
    if (input.value.trim() === auto(prev)) input.value = auto(act); // nome automatico: segue l'attività
  }));
  const r = await p;
  if (r.id !== 'ok') return null;
  return { name: input.value.trim() || auto(act), activity: act };
}

async function storeTrack(name: string, points: TrackPoint[], source: 'rec' | 'gpx', activity: Activity = 'trek', activeMs?: number): Promise<string> {
  busy('Calcolo quote e statistiche…');
  try {
    await enrichElevation(points);
    const meta: TrackMeta = {
      id: crypto.randomUUID(),
      name,
      created: points[0].time ?? Date.now(),
      source,
      activity,
      // registrazioni: durata senza le pause
      stats: withActiveTime(statsFor(points, activity), activeMs),
    };
    await saveTrack(meta, points);
    await onTrackSaved(meta);
    void offerTripPhotos(meta.id, points); // foto della galleria scattate durante l'uscita
    return meta.id;
  } finally {
    busy(null);
  }
}

// import di GPX/FIT/TCX/ZIP (anche più file, "Apri con" e Condividi su Android): vedi importUI.ts
initImport({ dialog, toast, escapeHtml, busy, askTrackInfo, storeTrack, openTrack, showList: () => showTab('list') });

$('btnDiaryBack').addEventListener('click', () => showTab('rec'));

// ---------------- elenco ----------------
async function refreshList() {
  const ul = $('trackList');
  const tracks = await listTracks();
  if (!tracks.length) {
    ul.innerHTML = '<li class="empty">Nessun percorso. Registrane uno o importa un GPX.</li>';
    return;
  }
  const more = tracks.length - 2;
  ul.innerHTML = tracks.slice(0, 2)
    .map((t) => `<li data-id="${t.id}"><b>${escapeHtml(t.name)}</b><span>${fmtDate(t.created)} · ${fmtDist(t.stats.distance)} · D+ ${Math.round(t.stats.gain)} m${t.stats.duration ? ' · ' + fmtDur(t.stats.duration) : ''}</span></li>`)
    .join('') +
    (more > 0 ? `<li class="list-more"><button class="btn ghost block" id="listToDiary">Vedi tutte nel Diario (${tracks.length})</button></li>` : '');
  ul.querySelectorAll<HTMLLIElement>('li[data-id]').forEach((li) => li.addEventListener('click', () => openTrack(li.dataset.id!)));
  document.getElementById('listToDiary')?.addEventListener('click', () => showTab('diary'));
}

// ---------------- dettaglio ----------------
let current: { meta: TrackMeta; points: TrackPoint[]; prep?: FlyPrep } | null = null;

async function openTrack(id: string) {
  const t = await getTrack(id);
  if (!t) return toast('Percorso non trovato');
  showTab('detail');
  current = t;
  const { meta, points } = t;
  paintDetailHead();
  drawDetailProfile(points);

  await mapReady;
  setTrack(map, points, actOf(meta) === 'ski' ? liftRanges(points).map(([a, b]) => points.slice(a, b + 1)) : null);
  showTrackPhotos(meta.id, points);
  updateTripPhotosButton(points);
  const b = new maplibregl.LngLatBounds();
  points.forEach((p) => b.extend([p.lon, p.lat]));
  map.fitBounds(b, { padding: { top: 90, bottom: sheet.offsetHeight + 30, left: 40, right: 40 }, pitch: 50, duration: 1500 });
}

/** Nome e statistiche della traccia aperta, secondo l'attività. */
function paintDetailHead() {
  if (!current) return;
  const { meta } = current;
  const act = actOf(meta);
  $('dName').textContent = `${ACT[act].icon} ${meta.name}`;
  const s = meta.stats;
  const time: [string, string] = [s.duration ? 'Tempo' : 'Quota max', s.duration ? fmtDur(s.duration) : fmtEle(s.maxEle)];
  const tiles: [string, string][] =
    act === 'ski' && s.ski ? [
      ['Discesa sciata', `${Math.round(s.ski.descent)} m`],
      ['Discese', String(s.ski.runs)],
      ['Vel. max', kmh(s.maxSpeed)],
      ['Km sciati', fmtDist(s.ski.skiDist)],
    ] : act === 'bike' ? [
      ['Distanza', fmtDist(s.distance)],
      ['Salita', `${Math.round(s.gain)} m`],
      ['Vel. max', kmh(s.maxSpeed)],
      time,
    ] : [
      ['Distanza', fmtDist(s.distance)],
      ['Salita', `${Math.round(s.gain)} m`],
      ['Discesa', `${Math.round(s.loss)} m`],
      time,
    ];
  $('dStats').innerHTML = tiles.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('');
  const sk = act === 'ski' ? s.ski : undefined;
  $('dExtra').innerHTML = sk
    ? `🚡 ${sk.lifts} ${sk.lifts === 1 ? 'impianto' : 'impianti'} · ${fmtDist(sk.liftDist)} in risalita${sk.liftTime ? ` (${fmtDur(sk.liftTime)})` : ''}${sk.skiTime ? ` · sugli sci ${fmtDur(sk.skiTime)}` : ''}${s.duration ? ` · giornata ${fmtDur(s.duration)}` : ''}`
    : act === 'bike' && s.movingTime ? `Media in movimento ${kmh(s.distance / (s.movingTime / 1000))}` : '';
  $('dExtra').classList.toggle('hidden', !$('dExtra').innerHTML);
}

function drawDetailProfile(points: TrackPoint[]) {
  drawTrackProfile($<HTMLCanvasElement>('dProfile'), points);
}

// ---------------- modifica traccia (taglio inizio/fine) ----------------
const tStart = $<HTMLInputElement>('tStart');
const tEnd = $<HTMLInputElement>('tEnd');
let trimCum: number[] = [];

const fmtClock = (t: number | null) =>
  t == null ? '' : new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

async function openTrim() {
  if (!current) return;
  const pts = current.points;
  trimCum = cumulative(pts);
  tStart.max = tEnd.max = String(pts.length - 1);
  tStart.value = '0';
  tEnd.value = String(pts.length - 1);
  $('btnTrimRestore').classList.toggle('hidden', !(await getState(`orig:${current.meta.id}`)));
  showTab('edit');
  updateTrim();
}

function trimRange(): [number, number] {
  let a = parseInt(tStart.value, 10), b = parseInt(tEnd.value, 10);
  if (b - a < 1) { if (document.activeElement === tStart) a = b - 1; else b = a + 1; }
  a = Math.max(0, a); b = Math.min(current!.points.length - 1, Math.max(b, a + 1));
  tStart.value = String(a); tEnd.value = String(b);
  return [a, b];
}

function updateTrim() {
  if (!current) return;
  const pts = current.points;
  const [a, b] = trimRange();
  const info = (i: number) => [fmtClock(pts[i].time), `km ${(trimCum[i] / 1000).toLocaleString('it-IT', { maximumFractionDigits: 2 })}`].filter(Boolean).join(' · ');
  $('tStartInfo').textContent = info(a);
  $('tEndInfo').textContent = info(b);
  const kept = pts.slice(a, b + 1);
  const st = computeStats(kept);
  const removed = trimCum[trimCum.length - 1] - (trimCum[b] - trimCum[a]);
  $('tSummary').innerHTML = `Rimane <b>${fmtDist(st.distance)}</b> · D+ ${Math.round(st.gain)} m${st.duration ? ` · ${fmtDur(st.duration)}` : ''}` +
    (removed > 1 ? `<br><span class="muted">Tolti ${fmtDist(removed)}</span>` : '');
  drawTrackProfile($<HTMLCanvasElement>('tProfile'), pts, { range: [a, b] });
  setTrack(map, kept);
  setTrim(map, [pts.slice(0, a + 1), pts.slice(b)], pts[a], pts[b]);
}
tStart.addEventListener('input', updateTrim);
tEnd.addEventListener('input', updateTrim);

/** Trova soste lunghe all'inizio o alla fine (registrazione avviata prima o fermata dopo). */
function suggestTrim(): [number, number] | null {
  const pts = current!.points;
  const R = 60, MIN_STOP = 8 * 60_000;
  let a = 0, b = pts.length - 1;
  // fine: risali finché resti entro R metri dall'ultimo punto
  let i = pts.length - 1;
  while (i > 0 && dist(pts[i - 1], pts[pts.length - 1]) <= R) i--;
  if (pts[i].time != null && pts[pts.length - 1].time! - pts[i].time! >= MIN_STOP) b = i;
  // inizio: avanza finché resti entro R metri dal primo punto
  let j = 0;
  while (j < pts.length - 1 && dist(pts[j + 1], pts[0]) <= R) j++;
  if (pts[j].time != null && pts[j].time! - pts[0].time! >= MIN_STOP) a = j;
  return a === 0 && b === pts.length - 1 ? null : [a, Math.max(b, a + 1)];
}

$('btnTrim').addEventListener('click', openTrim);
$('btnFollow').addEventListener('click', () => { if (current) routeFromPoints(current.meta.name, current.points, 'track'); });
$('btnTrimSuggest').addEventListener('click', () => {
  const s = suggestTrim();
  if (!s) return toast('Nessuna sosta lunga trovata all\'inizio o alla fine');
  tStart.value = String(s[0]); tEnd.value = String(s[1]);
  updateTrim();
  toast('Ho trovato una sosta: controlla e salva');
});
const leaveTrim = () => { if (current) openTrack(current.meta.id); };
$('btnTrimBack').addEventListener('click', leaveTrim);
$('btnTrimCancel').addEventListener('click', leaveTrim);

async function replacePoints(points: TrackPoint[]) {
  const c = current!;
  c.meta.stats = keepPauses(statsFor(points, actOf(c.meta)), c.meta.stats, c.points);
  await saveTrack(c.meta, points);
  await onTrackEdited(c.meta);
  await openTrack(c.meta.id);
}

$('btnTrimSave').addEventListener('click', async () => {
  if (!current) return;
  const [a, b] = trimRange();
  if (a === 0 && b === current.points.length - 1) return leaveTrim();
  const key = `orig:${current.meta.id}`;
  // conserva l'originale (solo la prima volta) per poter annullare
  if (!(await getState(key))) await setState(key, current.points);
  await replacePoints(current.points.slice(a, b + 1));
  toast('Traccia modificata. Puoi ripristinare l\'originale da "Modifica"');
});
$('btnTrimRestore').addEventListener('click', async () => {
  if (!current) return;
  const key = `orig:${current.meta.id}`;
  const orig = await getState<TrackPoint[]>(key);
  if (!orig) return;
  const r = await dialog('<h3>Ripristinare la traccia originale?</h3><p>I tagli fatti verranno annullati.</p>', [
    { id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Ripristina', cls: 'primary' },
  ]);
  if (r.id !== 'yes') return;
  await replacePoints(orig);
  await setState(key, undefined);
  toast('Traccia originale ripristinata');
});

// ---------------- pannello riducibile ----------------
function setSheetCollapsed(on: boolean) {
  sheet.classList.toggle('collapsed', on);
}
// trascina la maniglia verso il basso/alto per ridurre/espandere
{
  let y0: number | null = null;
  const h = $('sheetHandle');
  h.addEventListener('pointerdown', (e) => { y0 = e.clientY; });
  window.addEventListener('pointerup', (e) => {
    if (y0 == null) return;
    const dy = e.clientY - y0;
    y0 = null;
    if (Math.abs(dy) < 10) setSheetCollapsed(!sheet.classList.contains('collapsed')); // tocco
    else if (dy > 30) setSheetCollapsed(true);
    else if (dy < -30) setSheetCollapsed(false);
  });
}

$('btnBack').addEventListener('click', () => showTab('list'));
$('btnRename').addEventListener('click', async () => {
  if (!current) return;
  const c = current;
  const info = await askTrackInfo('Nome e attività', c.points, c.meta.created, { name: c.meta.name, activity: actOf(c.meta) });
  if (!info) return;
  const oldName = c.meta.name;
  const actChanged = info.activity !== actOf(c.meta);
  c.meta.name = info.name;
  c.meta.activity = info.activity;
  if (actChanged) { c.meta.stats = keepPauses(statsFor(c.points, info.activity), c.meta.stats, c.points); c.prep = undefined; }
  await saveTrack(c.meta, c.points);
  await onTrackRenamed(c.meta, oldName);
  if (actChanged) { await onTrackEdited(c.meta); await openTrack(c.meta.id); }
  else paintDetailHead();
});
$('btnDelete').addEventListener('click', async () => {
  if (!current) return;
  const r = await dialog(`<h3>Eliminare “${escapeHtml(current.meta.name)}”?</h3><p>La traccia non potrà essere recuperata. La voce nel diario resta.</p>`, [
    { id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Elimina', cls: 'danger' },
  ]);
  if (r.id !== 'yes') return;
  await deleteTrack(current.meta.id);
  await deletePhotosOf(current.meta.id).catch(() => {});
  await onTrackDeleted(current.meta.id);
  showTab('list');
});
$('btnGpx').addEventListener('click', async () => {
  if (!current) return;
  const gpx = toGpx(current.meta.name, current.points);
  const where = await saveAndShare(`${safeName(current.meta.name)}.gpx`, new Blob([gpx], { type: 'application/gpx+xml' }), current.meta.name);
  if (where) toast(where);
});

async function ensurePrep(camScale = 1): Promise<FlyPrep | null> {
  if (!current) return null;
  if (!current.prep || current.prep.camScale !== camScale) {
    busy('Preparo il volo 3D…');
    try { current.prep = await prepareFlyover(current.points, current.meta.stats.gain, actOf(current.meta), camScale); }
    finally { busy(null); }
  }
  return current.prep;
}

const overlayData = (): OverlayData => ({
  title: current!.meta.name,
  date: fmtDate(current!.meta.created),
  prep: current!.prep!,
  attribution: [prefs.base === 'sat' ? ATTRIBUTION.sat : prefs.base === 'vector' ? ATTRIBUTION_VECTOR : ATTRIBUTION.topo, ATTRIBUTION.dem,
    ...(prefs.pistes ? [ATTRIBUTION.pistes] : []), ...(prefs.mtb ? [ATTRIBUTION.mtb] : [])].join(' · '),
  summary: (() => {
    const m = current!.meta, sk = m.stats.ski;
    if (actOf(m) === 'ski' && sk) return `${fmtDate(m.created)}  ·  ${fmtDist(sk.skiDist)} sciati  ·  D− ${Math.round(sk.descent)} m  ·  ${sk.runs} discese`;
    if (actOf(m) === 'bike' && m.stats.maxSpeed) return `${fmtDate(m.created)}  ·  ${fmtDist(m.stats.distance)}  ·  D+ ${Math.round(m.stats.gain)} m  ·  max ${kmh(m.stats.maxSpeed)}`;
    return undefined;
  })(),
});

// ---------------- anteprima 3D in tempo reale ----------------
let playing: { raf: number } | null = null;
$('btnPlay').addEventListener('click', async () => {
  const prep = await ensurePrep();
  if (!prep || !current) return;
  const hud = $<HTMLCanvasElement>('hud');
  const ctx = hud.getContext('2d')!;
  const vp = await photosForFlyover(current.meta.id, current.points);
  const od = { ...overlayData(), photos: vp };
  playPhotos = vp;
  document.body.classList.add('playing');
  hud.classList.remove('hidden');
  $('btnStopPlay').classList.remove('hidden');
  setAnimating(map, true);
  map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  const fly = new Flyover(map, prep, 1, vp.map((p) => p.progress));
  const inset = safeInsets();
  const t0 = performance.now();
  const frame = () => {
    const t = (performance.now() - t0) / 1000;
    const info = fly.apply(Math.min(t, fly.duration));
    const dpr = devicePixelRatio || 1;
    if (hud.width !== hud.clientWidth * dpr) { hud.width = hud.clientWidth * dpr; hud.height = hud.clientHeight * dpr; }
    ctx.clearRect(0, 0, hud.width, hud.height);
    drawOverlay(ctx, hud.width, hud.height, od, info, Math.min(1, t / 1.2), { top: inset.top * dpr, bottom: inset.bottom * dpr });
    if (t < fly.duration + 1.5) playing = { raf: requestAnimationFrame(frame) };
    else stopPlay();
  };
  playing = { raf: requestAnimationFrame(frame) };
});
/** Foto decodificate (fino a ~8 MB l'una): vanno liberate a fine anteprima/video. */
let playPhotos: { img: ImageBitmap | HTMLImageElement }[] = [];
const releasePhotos = (list: { img: ImageBitmap | HTMLImageElement }[]) => {
  for (const p of list) if ('close' in p.img) p.img.close();
};
function stopPlay() {
  if (playing) cancelAnimationFrame(playing.raf);
  playing = null;
  releasePhotos(playPhotos);
  playPhotos = [];
  document.body.classList.remove('playing');
  $('hud').classList.add('hidden');
  $('btnStopPlay').classList.add('hidden');
  setAnimating(map, false);
}
$('btnStopPlay').addEventListener('click', stopPlay);

// ---------------- video ----------------
$('btnVideo').addEventListener('click', async () => {
  if (!current) return;
  if (!('VideoEncoder' in window)) return toast('Questo dispositivo non supporta la creazione di video (WebCodecs)');
  const meta = current.meta;
  const ch = await askVideoOptions(dialog, meta.name, (await listPhotos(meta.id)).length);
  if (!ch || current?.meta.id !== meta.id) return;
  const { orientation, speed } = ch;

  const prep = await ensurePrep(CAM_DISTANCE[ch.cam]);
  if (!prep) return;
  const vp = ch.photos ? await photosForFlyover(meta.id, current.points) : [];
  $('render').classList.remove('hidden');
  // codificatore video caricato solo qui (mediabunny è grande)
  const { renderVideo } = await import('./video');
  const fill = $('renderFill'), msg = $('renderMsg');
  const handle = renderVideo($('stage'), current.points, prep, { ...overlayData(), title: ch.title, showStats: ch.stats, photos: vp }, prefs,
    { orientation, fps: 30, speed, holds: vp.map((p) => p.progress), music: ch.music },
    (f, m) => { fill.style.width = `${(f * 100).toFixed(1)}%`; msg.textContent = f > 0 ? `${Math.floor(f * 100)}% · ${m}` : m; });
  const cancelBtn = $('btnCancelRender');
  const onCancel = () => { handle.cancel(); msg.textContent = 'Annullo…'; };
  cancelBtn.addEventListener('click', onCancel);
  try {
    const { blob, ext, musicError } = await handle.promise;
    if (musicError) toast(`Video creato senza musica: ${musicError}`, 6000);
    $('render').classList.add('hidden');
    // solo due scelte; il tocco sul pulsante serve anche al menu Condividi del browser
    const r = await dialog('<h3>Video pronto</h3><p>Condividilo (WhatsApp, Foto → “Salva video”…) oppure salvalo sul telefono.</p>',
      [{ id: 'save', label: '⬇ Salva' }, { id: 'share', label: '↗ Condividi', cls: 'primary' }]);
    const file = `${safeName(meta.name)}_3D.${ext}`;
    const where = r.id === 'save' ? await saveFile(file, blob) : await saveAndShare(file, blob, meta.name);
    toast(where || 'Video creato', 5000);
  } catch (e: any) {
    if (e?.message !== 'cancelled') {
      console.error(e);
      await dialog(`<h3>Errore nella creazione del video</h3><p>${escapeHtml(String(e?.message ?? e))}</p>`, [{ id: 'ok', label: 'OK' }]);
    }
  } finally {
    cancelBtn.removeEventListener('click', onCancel);
    releasePhotos(vp);
    $('render').classList.add('hidden');
    fill.style.width = '0';
  }
});

// ---------------- avvio ----------------
(async () => {
  updateRecUI();
  initDiary({ dialog, toast, openTrack, share: saveAndShare }).catch((e) => console.error('diario', e));
  const pending = await Recorder.pending();
  if (pending && pending.points.length > 0) {
    const r = await dialog(
      `<h3>Registrazione non terminata</h3><p>È presente un percorso in corso (${fmtDist(liveStats(pending.points).distance)}, ${pending.points.length} punti). Cosa vuoi fare?</p>`,
      [{ id: 'discard', label: 'Elimina', cls: 'danger' }, { id: 'save', label: 'Salva' }, { id: 'resume', label: 'Riprendi', cls: 'primary' }],
    );
    if (r.id === 'resume') await startRecording(pending);
    else if (r.id === 'save' && pending.points.length < 2) {
      toast('Troppo pochi punti per salvare il percorso');
      await recorder.discardPersisted();
    } else if (r.id === 'save') {
      const act = guessActivity(pending.points);
      const id = await storeTrack(`${ACT[act].name} ${fmtDate(pending.startedAt)}`, pending.points, 'rec', act, pending.activeMs);
      await recorder.discardPersisted();
      openTrack(id);
    } else await recorder.discardPersisted();
  } else if (pending) await recorder.discardPersisted();
  await resumeNav();
})();


/** Margini di sicurezza (barra di stato / tasti di navigazione) in px CSS. */
function safeInsets() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;top:0;height:var(--sat);width:1px;';
  const probe2 = document.createElement('div');
  probe2.style.cssText = 'position:fixed;visibility:hidden;top:0;height:var(--sab);width:1px;';
  document.body.append(probe, probe2);
  const r = { top: probe.offsetHeight, bottom: probe2.offsetHeight };
  probe.remove(); probe2.remove();
  return r;
}

// ---------------- info e crediti ----------------
$('btnInfo').addEventListener('click', () => {
  menu.classList.add('hidden');
  dialog(`<div class="info">
    <h3>Tree<span style="color:var(--accent)">D</span></h3>
    <div class="ver">Tracciamento escursioni e video 3D · versione ${__APP_VERSION__}</div>
    <dl>
      <dt>Immagini satellitari</dt><dd>${ATTRIBUTION.sat}</dd>
      <dt>Mappa topografica</dt><dd>${ATTRIBUTION.topo}</dd>
      <dt>Mappa escursionistica (offline)</dt><dd>${ATTRIBUTION_VECTOR}</dd>
      <dt>Sentieri escursionistici</dt><dd>${ATTRIBUTION.trails} · dati © OpenStreetMap contributors (ODbL)</dd>
      <dt>Piste da sci</dt><dd>${ATTRIBUTION.pistes} · dati © OpenStreetMap contributors (ODbL)</dd>
      <dt>Percorsi MTB</dt><dd>${ATTRIBUTION.mtb} · dati © OpenStreetMap contributors (ODbL)</dd>
      <dt>Modello del terreno</dt><dd>${ATTRIBUTION.dem} (Terrarium, SRTM e altre fonti)</dd>
      <dt>Ricerca luoghi</dt><dd>Photon di komoot · dati © OpenStreetMap contributors (ODbL)</dd>
      <dt>Calcolo percorsi</dt><dd>BRouter (brouter.de) · dati © OpenStreetMap contributors</dd>
      ${MOUNTAIN_CREDITS.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}
      <dt>Motore mappa</dt><dd>MapLibre GL JS (licenza BSD)</dd>
      <dt>Codifica video</dt><dd>Mediabunny (licenza MPL-2.0)</dd>
      <dt>Lettura dati delle foto</dt><dd>exifr (licenza MIT)</dd>
      <dt>App</dt><dd>Capacitor (licenza MIT)</dd>
    </dl>
  </div>`, [{ id: 'ok', label: 'Chiudi', cls: 'primary' }]);
});

// ---------------- account, profilo e sincronizzazione ----------------
let accUser: User | null = null;

async function doSignIn() {
  try {
    busy('Accesso in corso…');
    await signInWithGoogle();
    toast('Accesso effettuato: sincronizzo i dati…');
  } catch (e: any) {
    toast(`Accesso non riuscito: ${e?.message ?? e}`, 5000);
  } finally { busy(null); }
}

function paintAccountPanel() {
  const u = accUser;
  if (!u) return;
  const p = getProfile(u);
  const ph = $('accPhoto');
  ph.style.backgroundImage = p.photo ? `url("${p.photo}")` : '';
  ph.classList.toggle('ini', !p.photo);
  ph.firstChild?.nextSibling?.remove();
  if (!p.photo) ph.append(document.createTextNode(initials(p.name)));
  const nameIn = $<HTMLInputElement>('accName');
  if (document.activeElement !== nameIn) nameIn.value = p.name;
  $('accEmail').textContent = u.email ?? '';
  $('btnAvatarGoogle').classList.toggle('hidden', !u.photoURL || !!p.googlePhoto);
  const s = getSyncStatus();
  const last = s.last ? new Date(s.last).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' }) : 'mai';
  $('accSync').innerHTML = `Percorsi, diario e itinerari si sincronizzano con l'account (le foto restano sul telefono).<br>Ultima sincronizzazione: ${last}` +
    (s.state === 'error' ? `<br><span style="color:var(--danger-text, #ff8a8d)">Errore: ${escapeHtml(s.error ?? '')}</span>` : '');
}

// ---------------- profilo: punto unico (profilo, amici, offline, impostazioni, info) ----------------
function paintHub() {
  const avail = accountAvailable();
  $('accSignin').classList.toggle('hidden', !avail || !!accUser);
  $('accProfile').classList.toggle('hidden', !accUser);
  $('accAccount').classList.toggle('hidden', !accUser);
  $('hubGroup').classList.toggle('hidden', !avail);
  $('btnLive').classList.toggle('hidden', !avail);
  $('hubGroupCount').textContent = $('grCount').textContent;
}
$('btnAccount').addEventListener('click', () => {
  if (shownTab === 'account') { showTab('rec'); return; }
  showTab('account');
  paintHub();
  paintAccountPanel();
});
$('btnAccBack').addEventListener('click', () => showTab('rec'));
$('btnHubSignin').addEventListener('click', () => doSignIn());
$('hubGroup').addEventListener('click', () => $('btnGroup').click());
$('hubOffline').addEventListener('click', () => showTab('offline'));
$('btnOffBack').addEventListener('click', () => showTab('account'));
$('hubTips').addEventListener('click', () => { void showTips(); });

/** Consigli per registrare (la prima volta si aprono da soli, poi restano nel profilo). */
async function showTips() {
  const native = Capacitor.isNativePlatform();
  const r = await dialog(`<h3>Consigli per registrare bene</h3>
    ${native
      ? '<p>Alcuni telefoni fermano le app in background per risparmiare batteria e la traccia si interrompe a schermo spento. Apri le impostazioni dell\'app e scegli <b>Batteria → Nessuna restrizione</b>.</p><p class="muted">Xiaomi / Redmi / POCO: attiva anche <b>Avvio automatico</b>.</p>'
      : '<p><b>Tieni lo schermo acceso</b> e l\'app aperta: se blocchi il telefono o passi a un\'altra app la registrazione si interrompe. Mentre registri lo schermo resta acceso da solo.</p>'}
    <p>Prima di partire aspetta qualche secondo all'aperto: il GPS diventa più preciso.</p>`,
    native ? [{ id: 'ok', label: 'Chiudi' }, { id: 'open', label: 'Apri impostazioni', cls: 'primary' }] : [{ id: 'ok', label: 'Ho capito', cls: 'primary' }]);
  if (r.id === 'open') recorder.openSettings();
}

(() => {
  const icon = $('accIcon'), dot = $('accDot');
  if (!accountAvailable()) { paintHub(); return; }
  setAccountSwitchHandler(async () => {
    const r = await dialog(`<h3>Account diverso</h3><p>Sul telefono ci sono tracce e diario salvati con un altro account Google.</p>
      <p><b>Unisci</b>: li copia anche in questo account.<br><b>Togli dal telefono</b>: restano solo nel cloud dell'altro account.</p>`, [
      { id: 'cancel', label: 'Annulla' }, { id: 'wipe', label: 'Togli dal telefono', cls: 'danger' }, { id: 'merge', label: 'Unisci', cls: 'primary' },
    ]);
    return r.id as 'merge' | 'wipe' | 'cancel';
  });
  initSync();
  const paint = () => {
    const p = accUser ? getProfile(accUser) : null;
    icon.innerHTML = p?.photo ? `<img src="${escapeHtml(p.photo)}" alt="" referrerpolicy="no-referrer" />` : p ? escapeHtml(initials(p.name)) : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c.8-4.2 3.9-6.5 8-6.5s7.2 2.3 8 6.5"/></svg>';
    const s = getSyncStatus();
    dot.className = `sync-dot ${s.state === 'syncing' ? 'syncing' : s.state === 'error' ? 'error' : ''}`;
    dot.classList.toggle('hidden', !accUser);
    if (!$('panel-account').classList.contains('hidden')) { paintHub(); paintAccountPanel(); }
  };
  onUser((u) => {
    accUser = u;
    paint();
    if (u) loadProfile(u).then(paint);
    paintHub();
  });
  onProfile(paint);
  onSyncStatus(paint);
  window.addEventListener('treed-synced', () => {
    if (!$('panel-list').classList.contains('hidden')) refreshList();
    if (!$('panel-diary').classList.contains('hidden')) refreshDiary();
  });

  const nameIn = $<HTMLInputElement>('accName');
  const saveName = async () => {
    if (!accUser) return;
    const p = getProfile(accUser);
    const name = nameIn.value.trim().slice(0, 30);
    if (!name || name === p.name) { nameIn.value = p.name; return; }
    await saveProfile(accUser, { ...p, name }).catch((e) => toast(`Non salvato nel cloud: ${e?.message ?? e}`));
    toast('Nome salvato');
  };
  nameIn.addEventListener('change', saveName);
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameIn.blur(); });
  $<HTMLInputElement>('fileAvatar').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f || !accUser) return;
    try {
      const photo = await avatarFromFile(f);
      await saveProfile(accUser, { ...getProfile(accUser), photo, googlePhoto: false });
      toast('Foto aggiornata');
    } catch (err: any) { toast(`Foto non valida: ${err?.message ?? err}`); }
  });
  $('btnAvatarGoogle').addEventListener('click', async () => {
    if (!accUser) return;
    await saveProfile(accUser, { ...getProfile(accUser), photo: accUser.photoURL, googlePhoto: true }).catch(() => {});
  });
  $('btnAccSync').addEventListener('click', async () => {
    await syncNow();
    const st = getSyncStatus();
    toast(st.state === 'error' ? `Errore: ${st.error}` : 'Sincronizzazione completata');
  });
  $('btnAccOut').addEventListener('click', async () => {
    const c = await dialog('<h3>Uscire dall\'account?</h3><p>I dati restano sul telefono e nel cloud. Le modifiche fatte da ora non verranno sincronizzate finché non accedi di nuovo. Se condividi la posizione con un gruppo, smetti di farlo.</p>',
      [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Esci', cls: 'danger' }]);
    if (c.id === 'yes') { await signOut(); toast('Disconnesso'); showTab('rec'); }
  });
})();

// ---------------- amici in gita ----------------
$('btnGroup').addEventListener('click', () => { showTab('group'); groupOpened(); });
$('btnGroupBack').addEventListener('click', () => showTab('account'));
initGroups({
  map, sheet, dialog, toast, busy, escapeHtml,
  signIn: doSignIn,
  isOpen: () => !$('panel-group').classList.contains('hidden'),
  recPoints: () => (recorder.state === 'idle' ? [] : recorder.points),
});
// sfide tra amici (ingresso nel pannello Amici)
initChallenges({ dialog, toast, busy, escapeHtml, signIn: doSignIn });

// versione web (iPhone): avviso di registrare a schermo acceso
if (!Capacitor.isNativePlatform()) $('webNotice').classList.remove('hidden');

// versione web: service worker (avvio senza rete) e richiesta di archiviazione persistente
if (!Capacitor.isNativePlatform()) {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('sw', e));
  }
  // evita che il browser cancelli percorsi e diario quando serve spazio
  navigator.storage?.persist?.().catch(() => {});
}

// ---------------- mappe offline ----------------
const fmtMB = (b: number) => b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} kB` : `${(b / 1e6).toLocaleString('it-IT', { maximumFractionDigits: 1 })} MB`;
let dlHandle: DownloadHandle | null = null;

function showAreaOutline(a: Area | null) {
  const src = map.getSource('area') as maplibregl.GeoJSONSource | undefined;
  if (!src) return;
  if (!a) { src.setData({ type: 'FeatureCollection', features: [] }); return; }
  const [w, s, e, n] = a.bbox;
  src.setData({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } });
}
mapReady.then(() => {
  map.addSource('area', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'area-fill', type: 'fill', source: 'area', paint: { 'fill-color': '#16a34a', 'fill-opacity': 0.08 } }, 'trimmed');
  map.addLayer({ id: 'area-line', type: 'line', source: 'area', paint: { 'line-color': '#16a34a', 'line-width': 2.5, 'line-dasharray': [2, 1] } }, 'trimmed');
});

async function refreshAreas() {
  const areas = await listAreas();
  const total = areas.reduce((s, a) => s + a.bytes, 0);
  $('offTotal').textContent = areas.length ? `${areas.length} ${areas.length === 1 ? 'zona' : 'zone'} · ${fmtMB(total)} occupati` : '';
  const ul = $('areaList');
  if (!areas.length) {
    ul.innerHTML = '<li class="empty">Nessuna zona scaricata.</li>';
    return;
  }
  ul.innerHTML = areas.map((a) => `
    <li class="area" data-id="${a.id}">
      <b>${escapeHtml(a.name)}</b>
      <span>${fmtDate(a.updated)} · ${fmtMB(a.bytes)} · dettaglio ${a.detail === 'high' ? 'alto' : 'normale'}</span>
      <div class="area-actions">
        <button class="btn" data-act="show">Mostra</button>
        <button class="btn" data-act="update">Aggiorna</button>
        <button class="btn" data-act="rename">Rinomina</button>
        <button class="btn danger" data-act="delete">Elimina</button>
      </div>
    </li>`).join('');
  ul.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((b) => b.addEventListener('click', async () => {
    const a = areas.find((x) => x.id === b.closest<HTMLElement>('li')!.dataset.id)!;
    const act = b.dataset.act;
    if (act === 'show') {
      showAreaOutline(a);
      map.fitBounds([[a.bbox[0], a.bbox[1]], [a.bbox[2], a.bbox[3]]], { padding: { top: 80, bottom: sheet.offsetHeight + 20, left: 30, right: 30 }, pitch: 30 });
    } else if (act === 'rename') {
      const n = await askName('Rinomina zona', a.name);
      if (n) { await saveArea({ ...a, name: n }); refreshAreas(); }
    } else if (act === 'delete') {
      const r = await dialog(`<h3>Eliminare “${escapeHtml(a.name)}”?</h3><p>Libera circa ${fmtMB(a.bytes)}. Potrai riscaricarla quando vuoi.</p>`,
        [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Elimina', cls: 'danger' }]);
      if (r.id === 'yes') { await deleteArea(a.id); showAreaOutline(null); refreshAreas(); toast('Zona eliminata'); }
    } else if (act === 'update') {
      startDownload({ id: a.id, name: a.name, bbox: a.bbox, created: a.created, detail: a.detail }, true);
    }
  }));
}

function startDownload(area: Parameters<typeof downloadArea>[0], refresh = false) {
  if (dlHandle) return toast('C\'è già uno scaricamento in corso');
  if (!navigator.onLine) return toast('Serve la connessione per scaricare');
  $('dlProgress').classList.remove('hidden');
  $('btnDlView').setAttribute('disabled', '');
  const fill = $('dlFill'), msg = $('dlMsg');
  dlHandle = downloadArea(area, (d, t) => { fill.style.width = `${(100 * d / t).toFixed(1)}%`; msg.textContent = `${area.name}: ${d} di ${t}`; }, { refresh });
  dlHandle.promise.then((a) => {
    toast(`“${a.name}” disponibile offline (${fmtMB(a.bytes)})`, 4000);
    showAreaOutline(a);
  }).catch((e: any) => {
    if (e?.message !== 'cancelled') dialog(`<h3>Scaricamento non riuscito</h3><p>${escapeHtml(String(e?.message ?? e))}</p>`, [{ id: 'ok', label: 'OK' }]);
  }).finally(() => {
    dlHandle = null;
    $('dlProgress').classList.add('hidden');
    $('btnDlView').removeAttribute('disabled');
    fill.style.width = '0';
    refreshAreas();
  });
}
$('btnDlCancel').addEventListener('click', () => dlHandle?.cancel());

$('btnDlView').addEventListener('click', async () => {
  const tracks = await listTracks();
  const b = map.getBounds();
  const viewBox: Area['bbox'] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  const trackBox = async (id: string): Promise<Area['bbox'] | null> => {
    const t = await getTrack(id);
    if (!t) return null;
    const [[w, s], [e, n]] = bounds(t.points);
    const m = 0.012; // ~1 km di margine
    return [w - m * 1.4, s - m, e + m * 1.4, n + m];
  };
  const html = `
    <h3>Scarica zona offline</h3>
    <div class="form">
      <label>Zona<select id="zWhat">
        <option value="view">Quella visibile sulla mappa</option>
        ${tracks.map((t) => `<option value="${t.id}">Intorno a: ${escapeHtml(t.name)}</option>`).join('')}
      </select></label>
      <label>Nome<input id="zName" type="text" maxlength="60" value="Zona ${fmtDate(Date.now())}" /></label>
    </div>
    <div class="opts">
      <div class="opt-title">Dettaglio del rilievo 3D</div>
      <label><input type="radio" name="zDet" value="normal" checked /> Normale (consigliato)</label>
      <label><input type="radio" name="zDet" value="high" /> Alto (più spazio)</label>
    </div>
    <div class="estimate" id="zEst"></div>`;
  const d = $('dialog');
  const p = dialog(html, [{ id: 'no', label: 'Annulla' }, { id: 'go', label: 'Scarica', cls: 'primary' }]);
  const box = d.querySelector('.dialog-box') as HTMLElement;
  const sel = box.querySelector('#zWhat') as HTMLSelectElement;
  const nameIn = box.querySelector('#zName') as HTMLInputElement;
  let bbox: Area['bbox'] = viewBox;
  const upd = async () => {
    bbox = sel.value === 'view' ? viewBox : (await trackBox(sel.value)) ?? viewBox;
    const det = (box.querySelector('input[name=zDet]:checked') as HTMLInputElement).value as Area['detail'];
    const est = estimate(bbox, det);
    const km = (dist({ lat: bbox[1], lon: bbox[0] }, { lat: bbox[1], lon: bbox[2] }) / 1000).toFixed(0);
    const km2 = (dist({ lat: bbox[1], lon: bbox[0] }, { lat: bbox[3], lon: bbox[0] }) / 1000).toFixed(0);
    (box.querySelector('#zEst') as HTMLElement).innerHTML = est.count > 30000
      ? `Zona troppo grande (${km}×${km2} km). Avvicina la mappa o scegli un percorso.`
      : `Circa <b>${km}×${km2} km</b> · ${est.count.toLocaleString('it-IT')} riquadri · stima <b>${fmtMB(est.bytes)}</b>`;
  };
  sel.addEventListener('change', () => {
    if (sel.value !== 'view') nameIn.value = sel.options[sel.selectedIndex].text.replace('Intorno a: ', '');
    upd();
  });
  box.querySelectorAll('input[name=zDet]').forEach((r) => r.addEventListener('change', upd));
  upd();
  const r = await p;
  if (r.id !== 'go') return;
  const det = (box.querySelector('input[name=zDet]:checked') as HTMLInputElement).value as Area['detail'];
  if (estimate(bbox, det).count > 30000) return toast('Zona troppo grande: avvicina la mappa');
  startDownload({ id: crypto.randomUUID(), name: nameIn.value.trim() || 'Zona', bbox, created: Date.now(), detail: det });
});

// senza rete: passa da sola alla mappa escursionistica (scaricabile)
function checkOnline(initial = false) {
  if (navigator.onLine || prefs.base === 'vector') return;
  // solo per questa sessione: la scelta salvata non cambia
  mapReady.then(() => applyPrefs(map, { ...prefs, base: 'vector' }));
  menu.querySelectorAll<HTMLInputElement>('input[name=base]').forEach((r) => (r.checked = r.value === 'vector'));
  toast(initial ? 'Sei offline: uso la mappa escursionistica scaricata' : 'Connessione persa: passo alla mappa escursionistica', 4000);
}
window.addEventListener('offline', () => checkOnline());
checkOnline(true);

// ---------------- foto ----------------
initPhotos({ map, dialog, toast, busy, share: saveAndShare });
initTripPhotos({ dialog, toast, busy });

// ---------------- navigatore ----------------
initNav({
  map, mapReady, sheet, showTab, dialog, toast, askName, escapeHtml,
  isRecording: () => recorder.state !== 'idle',
  startRecording: () => startRecording(),
  showFix: (f) => {
    lastFix = f;
    mapReady.then(() => setMe(map, f, f.accuracy));
    remember({ lat: f.lat, lon: f.lon, accuracy: f.accuracy, time: Date.now() });
    groupFeed(f);
    if (following) map.easeTo({ center: [f.lon, f.lat], duration: 600 });
  },
  setFollowing,
  startDownload,
});
initMountain({ map, mapReady, dialog, toast, escapeHtml });
