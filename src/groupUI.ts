// "Amici in gita": un gruppo per ogni uscita, con un codice da mandare agli amici.
// Chi attiva la condivisione invia la propria posizione (al massimo per 8 ore);
// tutti vedono gli altri sulla mappa. Gli aggiornamenti arrivano da soli: Firestore
// avvisa ogni telefono del gruppo appena un documento cambia (nessuna richiesta continua).
//
// Firestore:
//   groups/{codice}               { name, owner, created }
//   groups/{codice}/members/{uid} { name, sharing, until, lat?, lon?, acc?, t?, ski? }
//   ski = { day: 'AAAA-MM-GG', descent, maxSpeed (km/h), runs, km }: riepilogo dello sci di oggi (classifica)
import type * as maplibregl from 'maplibre-gl';
import { Marker } from 'maplibre-gl';
import { Capacitor } from '@capacitor/core';
import { Geolocation } from './geolocation';
import { Share } from '@capacitor/share';
import { collection, deleteDoc, deleteField, doc, getDoc, onSnapshot, setDoc, updateDoc } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { currentUser, firestore, onUser } from './account';
import { getProfile, initials, onProfile } from './profile';
import { lastKnown } from './locate';
import { dist, fmtDist } from './geo';
import { BG } from './recorder';
import type { TrackPoint } from './geo';
import { listTracks } from './db';
import { guessActivity, statsFor } from './activity';
import { initLive, liveActive, liveAct, liveCardHtml, livePush, onLiveChange } from './live';

interface Member {
  uid: string;
  name: string;
  photo: string | null;
  sharing: boolean;
  until: number;
  lat?: number;
  lon?: number;
  acc?: number;
  t?: number;
  ski?: SkiDay;
}

interface SkiDay { day: string; descent: number; maxSpeed: number; runs: number; km: number }

interface Deps {
  map: maplibregl.Map;
  sheet: HTMLElement;
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
  toast: (m: string, ms?: number) => void;
  busy: (m: string | null) => void;
  escapeHtml: (s: string) => string;
  signIn: () => Promise<void>;
  isOpen: () => boolean;
  /** Punti della registrazione in corso (vuoto se non si registra): per la classifica dello sci. */
  recPoints?: () => TrackPoint[];
}

const SHARE_HOURS = 8;
const STALE = 10 * 60_000;
const native = Capacitor.isNativePlatform();
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let D: Deps;
let user: User | null = null;
let group: { code: string; name: string } | null = null;
let members = new Map<string, Member>();
let unsub: (() => void) | null = null;
/** Foto profilo dei membri, in documenti separati dalle posizioni: così ogni aggiornamento
 *  di posizione non riscarica anche la foto (prima: decine di MB all'ora con il gruppo attivo). */
let photos = new Map<string, string | null>();
const markers = new Map<string, { m: Marker; el: HTMLElement; key: string }>();

// ---------------- stato salvato sul telefono ----------------
const saved = () => { try { return JSON.parse(localStorage.getItem('group') ?? 'null'); } catch { return null; } };
const save = (g: { code: string; name: string; uid: string } | null) => g ? localStorage.setItem('group', JSON.stringify(g)) : localStorage.removeItem('group');
const shareUntil = () => Number(localStorage.getItem('groupShareUntil') ?? 0);

const fmtClock = (t: number) => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
function ago(t: number) {
  const m = Math.floor((Date.now() - t) / 60000);
  return m < 1 ? 'adesso' : m < 60 ? `${m} min fa` : `${Math.floor(m / 60)} h ${m % 60} min fa`;
}
const isSharing = (m: Member) => m.sharing && m.until > Date.now();

// ---------------- gruppo ----------------
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => ALPHA[b % ALPHA.length]).join('');

async function createGroup(name: string) {
  const db = firestore();
  if (!db || !user) return;
  let code = newCode();
  for (let i = 0; i < 5 && (await getDoc(doc(db, 'groups', code))).exists(); i++) code = newCode();
  await setDoc(doc(db, 'groups', code), { name, owner: user.uid, created: Date.now() });
  await joinGroup(code);
}

async function joinGroup(raw: string) {
  const db = firestore();
  if (!db || !user) return;
  const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 6) throw new Error('Il codice ha 6 caratteri');
  const g = await getDoc(doc(db, 'groups', code));
  if (!g.exists()) throw new Error('Nessun gruppo con questo codice');
  const p = getProfile(user);
  await setDoc(doc(db, 'groups', code, 'members', user.uid), { name: p.name, photo: deleteField(), sharing: false, until: 0, joined: Date.now() }, { merge: true });
  await setDoc(doc(db, 'groups', code, 'photos', user.uid), { photo: p.photo ?? null }).catch((e) => console.warn('foto gruppo', e));
  group = { code, name: String(g.data().name ?? 'Gruppo') };
  save({ ...group, uid: user.uid });
  listen();
}

async function leaveGroup() {
  const db = firestore();
  await stopSharing(true);
  if (db && user && group) {
    await deleteDoc(doc(db, 'groups', group.code, 'members', user.uid)).catch(() => {});
    await deleteDoc(doc(db, 'groups', group.code, 'photos', user.uid)).catch(() => {});
  }
  disconnect();
  group = null;
  save(null);
  render();
}

function listen() {
  const db = firestore();
  if (!db || !group) return;
  unsub?.();
  skiChecked = 0;
  const onErr = (e: any) => {
    console.warn('gruppo', e);
    D.toast(e.code === 'permission-denied' ? 'Gruppo non accessibile: le regole del database vanno aggiornate (vedi “PER TE”)' : `Gruppo: ${e.message}`, 6000);
  };
  const u1 = onSnapshot(collection(db, 'groups', group.code, 'members'), (snap) => {
    members = new Map(snap.docs.map((d) => {
      const m = { uid: d.id, ...(d.data() as Omit<Member, 'uid'>) };
      // le versioni vecchie dell'app tengono la foto nella scheda del membro
      return [d.id, { ...m, photo: photos.get(d.id) ?? m.photo ?? null }];
    }));
    paintMarkers();
    render();
    publishSki();
  }, onErr);
  const u2 = onSnapshot(collection(db, 'groups', group.code, 'photos'), (snap) => {
    photos = new Map(snap.docs.map((d) => [d.id, (d.data().photo as string | null) ?? null]));
    for (const [uid, m] of members) if (photos.has(uid)) members.set(uid, { ...m, photo: photos.get(uid) ?? null });
    paintMarkers();
    render();
  }, (e) => console.warn('foto gruppo', e));
  unsub = () => { u1(); u2(); };
  render();
}

function disconnect() {
  unsub?.();
  unsub = null;
  members.clear();
  photos.clear();
  markers.forEach((x) => x.m.remove());
  markers.clear();
  paintChip();
}

// ---------------- condivisione della posizione ----------------
let stopWatch: (() => void) | null = null;
let lastSent: { lat: number; lon: number; t: number } | null = null;
/** Ultima posizione ricevuta dal GPS (anche se non inviata). */
let lastFix: { lat: number; lon: number; accuracy: number; t: number } | null = null;
let expiryTimer: number | undefined;
let heartbeat: number | undefined;

async function startSharing(until = Date.now() + SHARE_HOURS * 3600_000) {
  const db = firestore();
  if (!db || !user || !group) return;
  localStorage.setItem('groupShareUntil', String(until));
  await setDoc(doc(db, 'groups', group.code, 'members', user.uid), { sharing: true, until }, { merge: true });
  lastSent = null;
  clearTimeout(expiryTimer);
  expiryTimer = window.setTimeout(() => { stopSharing(); D.toast('Condivisione della posizione terminata (8 ore)'); }, until - Date.now());
  // invia subito l'ultima posizione nota, se recente
  const lk = lastKnown();
  if (lk && Date.now() - lk.time < 5 * 60_000) feed({ lat: lk.lat, lon: lk.lon, accuracy: lk.accuracy });
  await syncWatch();
  paintChip();
  render();
}

async function stopSharing(silent = false) {
  clearTimeout(expiryTimer);
  localStorage.removeItem('groupShareUntil');
  syncWatch();
  const db = firestore();
  if (db && user && group) {
    const w = setDoc(doc(db, 'groups', group.code, 'members', user.uid), { sharing: false, until: 0, lat: deleteField(), lon: deleteField(), acc: deleteField(), t: deleteField() }, { merge: true });
    if (!silent) await w.catch(() => {}); else w.catch(() => {});
  }
  paintChip();
  render();
}

/** Il GPS di condivisione serve se si condivide con il gruppo o con il link "Segui la mia gita". */
const watchNeeded = () => (!!group && !!user && shareUntil() > Date.now()) || liveActive();
let watchBusy = false;

/** Accende o spegne il GPS di condivisione (uno solo per gruppo e link) e il "battito" da fermi. */
async function syncWatch() {
  if (watchBusy) return;
  watchBusy = true;
  try {
    if (watchNeeded() && !stopWatch) stopWatch = await watch();
    if (!watchNeeded() && stopWatch) { stopWatch(); stopWatch = null; }
  } finally { watchBusy = false; }
  // riallinea se nel frattempo lo stato è cambiato
  if (watchNeeded() !== !!stopWatch) return syncWatch();
  clearInterval(heartbeat);
  heartbeat = undefined;
  if (stopWatch) {
    // da fermi il GPS non manda posizioni nuove: ogni 2 minuti conferma la posizione (se il GPS è vivo)
    heartbeat = window.setInterval(() => {
      if (lastFix && Date.now() - lastFix.t < 10 * 60_000) feed(lastFix, true);
    }, 120_000);
  }
}

/** GPS mentre si condivide. Su Android con il servizio in background (notifica fissa), così continua a schermo spento. */
async function watch(): Promise<() => void> {
  const onFix = (lat: number, lon: number, accuracy: number) => {
    // in background il timer delle 8 ore può non scattare: controlla la scadenza a ogni posizione
    const until = Number(localStorage.getItem('groupShareUntil') || 0);
    if (until && Date.now() > until) stopSharing();
    feed({ lat, lon, accuracy });
  };
  if (native) {
    try {
      const id = await BG.addWatcher({
        backgroundTitle: 'TreeD condivide la tua posizione',
        backgroundMessage: liveActive() ? 'Chi ha il tuo link ti vede sulla mappa' : 'Il tuo gruppo ti vede sulla mappa',
        requestPermissions: true, stale: false, distanceFilter: 20,
      }, (loc) => { if (loc) onFix(loc.latitude, loc.longitude, loc.accuracy); });
      return () => { BG.removeWatcher({ id }).catch(() => {}); };
    } catch {
      let id: string | null = null;
      Geolocation.watchPosition({ enableHighAccuracy: true, maximumAge: 10000 }, (p) => { if (p) onFix(p.coords.latitude, p.coords.longitude, p.coords.accuracy); })
        .then((w) => (id = w)).catch(() => {});
      return () => { if (id) Geolocation.clearWatch({ id }); };
    }
  }
  const id = navigator.geolocation.watchPosition(
    (p) => onFix(p.coords.latitude, p.coords.longitude, p.coords.accuracy),
    (e) => { if (e.code === e.PERMISSION_DENIED) D.toast('Permesso di posizione negato: gli amici non possono vederti', 5000); },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 60000 },
  );
  return () => navigator.geolocation.clearWatch(id);
}

/** Posizione nuova (anche dal registratore): inviala se ti sei spostato o se è passato un minuto. */
export function feed(f: { lat: number; lon: number; accuracy: number }, beat = false) {
  if (f.accuracy > 150) return;
  const now = Date.now();
  if (!beat) lastFix = { lat: f.lat, lon: f.lon, accuracy: f.accuracy, t: now };
  livePush(f, beat);
  if (!group || !user || shareUntil() < now) return;
  if (lastSent && !beat) {
    const moved = dist(lastSent, f);
    if (!((moved >= 25 && now - lastSent.t >= 15_000) || now - lastSent.t >= 60_000)) return;
  }
  lastSent = { lat: f.lat, lon: f.lon, t: now };
  const db = firestore();
  if (!db) return;
  updateDoc(doc(db, 'groups', group.code, 'members', user.uid), {
    lat: +f.lat.toFixed(6), lon: +f.lon.toFixed(6), acc: Math.round(f.accuracy), t: now,
  }).catch((e) => console.warn('posizione', e));
}

// ---------------- mappa ----------------
/** Solo foto incorporate o di Google: un indirizzo qualsiasi farebbe caricare risorse esterne a tutti. */
const safePhoto = (p: string | null) =>
  p && (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p) || /^https:\/\/lh3\.googleusercontent\.com\/[\w\-./=?&%]+$/.test(p)) ? p : null;
function avatarHtml(m: { name: string; photo: string | null }, cls = 'fr-av') {
  m = { ...m, photo: safePhoto(m.photo) };
  return m.photo
    ? `<span class="${cls}" style="background-image:url(&quot;${D.escapeHtml(m.photo)}&quot;)"></span>`
    : `<span class="${cls} fr-ini">${D.escapeHtml(initials(m.name))}</span>`;
}

function status(m: Member): string {
  if (!isSharing(m)) return 'non condivide la posizione';
  if (m.t == null || m.lat == null || m.lon == null) return 'in attesa del GPS…';
  const me = lastKnown();
  const far = me && m.uid !== user?.uid ? ` · a ${fmtDist(dist(me, { lat: m.lat, lon: m.lon }))} da te` : '';
  return `${ago(m.t)}${far}`;
}

function paintMarkers() {
  for (const [uid, x] of markers) {
    const m = members.get(uid);
    if (!m || !isSharing(m) || m.lat == null || m.lon == null) { x.m.remove(); markers.delete(uid); }
  }
  for (const m of members.values()) {
    if (m.uid === user?.uid || !isSharing(m) || m.lat == null || m.lon == null) continue;
    let x = markers.get(m.uid);
    const key = `${m.name}|${m.photo}`;
    if (!x || x.key !== key) {
      x?.m.remove();
      const el = document.createElement('button');
      el.className = 'friend';
      el.innerHTML = `${avatarHtml(m)}<b>${D.escapeHtml(m.name)}</b>`;
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const cur = members.get(m.uid);
        if (cur) D.toast(`${cur.name} · ${status(cur)}`, 4000);
      });
      x = { m: new Marker({ element: el, anchor: 'center' }).setLngLat([m.lon, m.lat]).addTo(D.map), el, key };
      markers.set(m.uid, x);
    } else x.m.setLngLat([m.lon, m.lat]);
    x.el.classList.toggle('stale', Date.now() - (m.t ?? 0) > STALE);
  }
  paintChip();
}

function paintChip() {
  const sharing = shareUntil() > Date.now() && !!group;
  const others = [...members.values()].filter((m) => m.uid !== user?.uid && isSharing(m)).length;
  $('grDot').classList.toggle('hidden', !sharing && !others);
  $('grDot').classList.toggle('live', sharing);
  $('grCount').textContent = others ? String(others) : '';
}

// ---------------- classifica dello sci ----------------
const pad2 = (n: number) => String(n).padStart(2, '0');
const dayKey = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
let skiChecked = 0;
let skiSent = '';

/** Riepilogo dello sci di oggi: tracce di sci salvate oggi + registrazione in corso (se è sci). */
async function todaySki(): Promise<SkiDay | null> {
  const day = dayKey();
  let descent = 0, runs = 0, dist = 0, vmax = 0, any = false;
  const add = (s: ReturnType<typeof statsFor>) => {
    if (!s.ski) return;
    any = true;
    descent += s.ski.descent; runs += s.ski.runs; dist += s.ski.skiDist; vmax = Math.max(vmax, s.maxSpeed ?? 0);
  };
  for (const m of await listTracks()) if (m.activity === 'ski' && dayKey(m.created) === day) add(m.stats);
  const rec = D.recPoints?.() ?? [];
  const t0 = rec.find((p) => p.time != null)?.time;
  if (rec.length >= 20 && t0 != null && dayKey(t0) === day && guessActivity(rec) === 'ski') add(statsFor(rec, 'ski'));
  if (!any) return null;
  return { day, descent: Math.round(descent), maxSpeed: Math.round(vmax * 3.6), runs, km: Math.round(dist / 100) / 10 };
}

/** Pubblica il riepilogo nella propria scheda del gruppo (al più ogni 5 minuti, solo se cambia). */
async function publishSki(minGap = 5 * 60_000) {
  const db = firestore();
  if (!db || !user || !group || Date.now() - skiChecked < minGap) return;
  skiChecked = Date.now();
  if (!members.has(user.uid)) { skiChecked = 0; return; } // scheda non ancora arrivata: riprova
  const s = await todaySki().catch(() => null);
  if (!s || !group || !user) return;
  const key = `${group.code}|${JSON.stringify(s)}`;
  if (key === skiSent) return;
  await setDoc(doc(db, 'groups', group.code, 'members', user.uid), { ski: s }, { merge: true })
    .then(() => { skiSent = key; })
    .catch((e) => console.warn('classifica sci', e));
}

function skiBoardHtml(): string {
  const day = dayKey();
  const rows = [...members.values()].filter((m) => m.ski && m.ski.day === day && typeof m.ski.descent === 'number')
    .sort((a, b) => b.ski!.descent - a.ski!.descent || b.ski!.maxSpeed - a.ski!.maxSpeed);
  if (!rows.length) return '';
  const top = (k: 'descent' | 'maxSpeed' | 'runs') => Math.max(...rows.map((m) => m.ski![k]));
  const best = { descent: top('descent'), maxSpeed: top('maxSpeed'), runs: top('runs') };
  const cell = (k: keyof typeof best, v: string, m: Member) =>
    `<span class="${rows.length > 1 && m.ski![k] === best[k] && best[k] > 0 ? 'top' : ''}">${v}</span>`;
  return `<div class="gr-ski"><h4>⛷️ Classifica di oggi</h4>
    <div class="gr-ski-head"><span></span><span>Dislivello</span><span>Velocità</span><span>Discese</span></div>
    <ol>${rows.map((m, i) => `<li>
      <div class="who"><em>${i + 1}</em>${avatarHtml(m, 'fr-av sm')}<b>${D.escapeHtml(m.name)}${m.uid === user?.uid ? ' (tu)' : ''}</b></div>
      ${cell('descent', `${m.ski!.descent.toLocaleString('it-IT')} m`, m)}${cell('maxSpeed', `${m.ski!.maxSpeed} km/h`, m)}${cell('runs', String(m.ski!.runs), m)}
    </li>`).join('')}</ol></div>`;
}

// ---------------- pannello ----------------
function render() {
  if (!D || !D.isOpen()) return;
  const body = $('grBody');
  if (!user) {
    body.innerHTML = `<p>Crea un gruppo per la gita e manda il codice agli amici: vi vedrete sulla mappa.</p>
      <p class="muted">Serve l'accesso con Google (anche per gli amici), per sapere chi è chi.</p>
      <button class="btn primary block" data-act="signin">Accedi con Google</button>`;
    return;
  }
  if (!group) {
    body.innerHTML = `<p class="muted hint">Un gruppo per ogni gita: chi ha il codice vi vede sulla mappa finché condividete la posizione (al massimo ${SHARE_HOURS} ore).</p>
      <div class="gr-form"><input id="grName" type="text" maxlength="40" placeholder="Nome della gita (es. Vajolet)" />
        <button class="btn primary" data-act="create">＋ Crea</button></div>
      <div class="gr-or">oppure</div>
      <div class="gr-form"><input id="grCode" type="text" maxlength="7" placeholder="Codice ricevuto" autocapitalize="characters" autocomplete="off" />
        <button class="btn" data-act="join">Entra</button></div>
      ${liveCardHtml()}`;
    return;
  }
  const me = user ? members.get(user.uid) : undefined;
  const sharing = shareUntil() > Date.now();
  const list = [...members.values()].sort((a, b) => (a.uid === user?.uid ? -1 : b.uid === user?.uid ? 1 : Number(isSharing(b)) - Number(isSharing(a)) || a.name.localeCompare(b.name)));
  body.innerHTML = `
    <div class="gr-card">
      <div><small>Gruppo</small><b>${D.escapeHtml(group.name)}</b></div>
      <div class="gr-code"><small>Codice</small><b>${group.code}</b></div>
      <button class="btn small" data-act="invite">↗ Invita</button>
    </div>
    ${sharing
      ? `<button class="btn block gr-live" data-act="stop">📡 Ti vedono fino alle ${fmtClock(shareUntil())} · <u>Smetti</u></button>`
      : `<button class="btn primary block" data-act="share">📡 Condividi la mia posizione (${SHARE_HOURS} ore)</button>`}
    <p class="muted hint">Indipendente dalla registrazione: non serve registrare una traccia.${native ? ' Continua anche a schermo spento.' : ''}</p>
    ${liveCardHtml()}
    <ul class="gr-list">${list.map((m) => `<li data-uid="${m.uid}" class="${isSharing(m) ? '' : 'off'}">
      ${avatarHtml(m)}<div><b>${D.escapeHtml(m.name)}${m.uid === user?.uid ? ' (tu)' : ''}</b><small>${D.escapeHtml(status(m))}</small></div></li>`).join('')}
    </ul>
    ${skiBoardHtml()}
    ${!me ? '<p class="muted">Connessione al gruppo…</p>' : ''}
    ${native ? '' : '<p class="muted hint">Dall\'iPhone gli amici ti vedono solo mentre l\'app è aperta con lo schermo acceso.</p>'}
    <button class="btn small danger" data-act="leave">Esci dal gruppo</button>`;
}

async function invite() {
  if (!group) return;
  const text = `Vieni nel mio gruppo “${group.name}” su TreeD così ci vediamo sulla mappa durante la gita. Codice: ${group.code}`;
  try {
    if (native) await Share.share({ title: 'Gruppo TreeD', text });
    else if (navigator.share) await navigator.share({ title: 'Gruppo TreeD', text });
    else { await navigator.clipboard.writeText(text); D.toast('Invito copiato: incollalo su WhatsApp'); }
  } catch { /* annullato */ }
}

async function act(a: string) {
  if (a.startsWith('live-')) { await liveAct(a); render(); return; }
  try {
    if (a === 'signin') return await D.signIn();
    if (a === 'create') {
      const name = $<HTMLInputElement>('grName').value.trim() || `Gita del ${new Date().toLocaleDateString('it-IT')}`;
      D.busy('Creo il gruppo…');
      await createGroup(name);
      D.busy(null);
      const r = await D.dialog(`<h3>Gruppo creato</h3><p>Manda agli amici il codice <b style="font-size:20px;letter-spacing:2px">${group!.code}</b>: lo inseriscono in “👥 Amici”.</p>`,
        [{ id: 'later', label: 'Dopo' }, { id: 'invite', label: '↗ Invita', cls: 'primary' }]);
      if (r.id === 'invite') await invite();
    } else if (a === 'join') {
      D.busy('Entro nel gruppo…');
      await joinGroup($<HTMLInputElement>('grCode').value);
      D.busy(null);
      D.toast(`Sei nel gruppo “${group!.name}”`);
    } else if (a === 'invite') await invite();
    else if (a === 'share') {
      await startSharing();
      D.toast(`Gli amici del gruppo ti vedono fino alle ${fmtClock(shareUntil())}`, 4000);
    } else if (a === 'stop') await stopSharing();
    else if (a === 'leave') {
      const r = await D.dialog('<h3>Uscire dal gruppo?</h3><p>Smetti di condividere la posizione e non vedi più gli altri. Puoi rientrare con lo stesso codice.</p>',
        [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Esci', cls: 'danger' }]);
      if (r.id === 'yes') await leaveGroup();
    }
  } catch (e: any) {
    D.busy(null);
    D.toast(e?.code === 'permission-denied' ? 'Permesso negato dal database: vanno pubblicate le nuove regole (vedi “PER TE”)' : (e?.message ?? String(e)), 5000);
  }
}

/** Il pannello è stato aperto. */
export function groupOpened() { render(); publishSki(60_000); }

export function initGroups(deps: Deps) {
  D = deps;
  initLive(deps);
  onLiveChange(() => { syncWatch(); render(); });
  $('grBody').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (b) return act(b.dataset.act!);
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-uid]');
    const m = li && members.get(li.dataset.uid!);
    if (m?.lat != null && m.lon != null && isSharing(m)) {
      D.map.easeTo({ center: [m.lon, m.lat], zoom: Math.max(D.map.getZoom(), 14), duration: 800, padding: { top: 60, bottom: D.sheet.offsetHeight, left: 0, right: 0 } });
    } else if (m) D.toast(`${m.name}: ${status(m)}`);
  });
  $('grBody').addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    if ((e as KeyboardEvent).key !== 'Enter') return;
    if (t.id === 'grName') act('create');
    if (t.id === 'grCode') act('join');
  });

  onUser((u) => {
    const prev = user;
    user = u;
    if (!u) {
      if (prev) { stopWatch?.(); stopWatch = null; clearInterval(heartbeat); clearTimeout(expiryTimer); disconnect(); group = null; }
      render();
      return;
    }
    const g = saved();
    if (g && g.uid === u.uid && !group) {
      group = { code: g.code, name: g.name };
      listen();
      if (shareUntil() > Date.now()) startSharing(shareUntil()).then(() => D.toast(`Condivisione della posizione attiva fino alle ${fmtClock(shareUntil())}`, 4000));
      else localStorage.removeItem('groupShareUntil');
    }
    render();
  });

  // il proprio nome/foto aggiornati anche nel gruppo
  onProfile((p) => {
    const db = firestore(), u = currentUser();
    if (db && u && group) {
      setDoc(doc(db, 'groups', group.code, 'members', u.uid), { name: p.name }, { merge: true }).catch(() => {});
      setDoc(doc(db, 'groups', group.code, 'photos', u.uid), { photo: p.photo ?? null }).catch(() => {});
    }
  });

  // "x min fa" e pallini grigi si aggiornano col tempo
  setInterval(() => { if (group) { paintMarkers(); render(); publishSki(); } else if (liveActive()) render(); }, 30_000);
}
