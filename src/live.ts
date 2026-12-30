// "Segui la mia gita": un link per chi resta a casa (niente app, niente account).
// Chi lo apre vede l'ultima posizione, da quanto è aggiornata, il percorso previsto e
// un avviso se è passata l'ora di rientro prevista. Il link muore quando la condivisione
// finisce (documento cancellato) o scade (le regole negano la lettura dopo `until`).
//
// Firestore: live/{token}  { owner, name, started, until, eta?, route?, routeName?, lat?, lon?, acc?, t? }
// Le posizioni arrivano dal flusso già esistente (groupUI.feed): nessun GPS in più.
import { Capacitor } from '@capacitor/core';
import { Share } from '@capacitor/share';
import { deleteDoc, doc, setDoc, updateDoc } from 'firebase/firestore';
import { currentUser, firestore, onUser } from './account';
import { getProfile } from './profile';
import { lastKnown } from './locate';
import { dist } from './geo';
import { getRoute, getState, listRoutes } from './db';
import { encodePolyline, simplify } from './polyline';

interface LiveDeps {
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
  toast: (m: string, ms?: number) => void;
  escapeHtml: (s: string) => string;
  signIn: () => Promise<void>;
}

interface LiveState { token: string; uid: string; until: number; eta?: number; sent?: number }

const HOSTING = 'https://treed-b89bc.web.app/';
const native = Capacitor.isNativePlatform();
const KEY = 'liveShare';

let D: LiveDeps;
let state: LiveState | null = load();
let lastSent: { lat: number; lon: number; t: number } | null = null;
let expiryTimer: number | undefined;
const listeners: (() => void)[] = [];

function load(): LiveState | null { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; } }
function store(s: LiveState | null) { s ? localStorage.setItem(KEY, JSON.stringify(s)) : localStorage.removeItem(KEY); }

const fmtClock = (t: number) => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

/** Condivisione attiva (e non scaduta) per l'utente collegato. */
export const liveActive = () => !!state && state.until > Date.now() && state.uid === currentUser()?.uid;
/** Chiamata quando la condivisione parte o finisce (groupUI accende/spegne il GPS). */
export function onLiveChange(cb: () => void) { listeners.push(cb); }
function changed() { paintButton(); listeners.forEach((cb) => cb()); }

/** Token casuale di 24 caratteri (≈ 143 bit): il link è l'unica "chiave". */
function newToken() {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => A[b % 62]).join('');
}

export function liveUrl(token: string) {
  // dall'app installata (Android) il link punta sempre al sito pubblicato
  if (native || !/^https?:$/.test(location.protocol)) return `${HOSTING}segui.html#${token}`;
  const u = new URL('segui.html', location.href);
  u.search = new URLSearchParams(location.search).has('emu') ? '?emu' : '';
  u.hash = token;
  return u.toString();
}

async function start(o: { hours: number; eta?: number; routeId?: string }) {
  const db = firestore(), u = currentUser();
  if (!db || !u) throw new Error('Serve l\'accesso con Google');
  const now = Date.now();
  const token = newToken();
  const until = now + o.hours * 3600_000;
  const data: Record<string, unknown> = { owner: u.uid, name: getProfile(u).name.slice(0, 40) || 'Escursionista', started: now, until };
  if (o.eta) data.eta = o.eta;
  if (o.routeId) {
    const r = await getRoute(o.routeId);
    if (r && r.points.length > 1) {
      data.route = encodePolyline(simplify(r.points, 500));
      data.routeName = r.name.slice(0, 60);
    }
  }
  await setDoc(doc(db, 'live', token), data);
  state = { token, uid: u.uid, until, eta: o.eta };
  store(state);
  lastSent = null;
  arm();
  changed();
  const lk = lastKnown();
  if (lk && now - lk.time < 5 * 60_000) livePush({ lat: lk.lat, lon: lk.lon, accuracy: lk.accuracy });
}

/** Termina la condivisione: il documento viene cancellato e il link mostra "Condivisione terminata". */
export async function stopLive(silent = false) {
  const s = state;
  state = null;
  store(null);
  clearTimeout(expiryTimer);
  changed();
  const db = firestore();
  if (s && db && currentUser()?.uid === s.uid) {
    const w = deleteDoc(doc(db, 'live', s.token));
    if (!silent) await w.catch((e) => console.warn('segui', e)); else w.catch(() => {});
  }
}

function arm() {
  clearTimeout(expiryTimer);
  if (!state) return;
  expiryTimer = window.setTimeout(() => { stopLive(true); D?.toast('Il link “Segui la mia gita” è scaduto'); }, Math.max(0, state.until - Date.now()));
}

/** Posizione nuova (dal flusso del gruppo / registratore / navigatore): inviala con parsimonia. */
export function livePush(f: { lat: number; lon: number; accuracy: number }, beat = false) {
  if (!state) return;
  const now = Date.now();
  if (now > state.until) { stopLive(true); return; }
  if (!liveActive() || f.accuracy > 150) return;
  if (lastSent && !(beat ? now - lastSent.t >= 100_000 : (dist(lastSent, f) >= 30 && now - lastSent.t >= 20_000) || now - lastSent.t >= 60_000)) return;
  const db = firestore();
  if (!db) return;
  lastSent = { lat: f.lat, lon: f.lon, t: now };
  const token = state.token;
  updateDoc(doc(db, 'live', token), { lat: +f.lat.toFixed(6), lon: +f.lon.toFixed(6), acc: Math.round(f.accuracy), t: now })
    .then(() => {
      if (state?.token !== token) return;
      const first = !state.sent;
      state.sent = now;
      store(state);
      if (first) changed(); // "in attesa del GPS…" → orario dell'ultima posizione
    })
    .catch((e) => {
      console.warn('segui', e);
      // cancellato da un altro telefono o scaduto: smetti anche qui
      if (state?.token === token && (e?.code === 'not-found' || e?.code === 'permission-denied')) {
        state = null; store(null); clearTimeout(expiryTimer); changed();
        D?.toast('Il link “Segui la mia gita” non è più attivo');
      }
    });
}

async function share() {
  if (!state) return;
  const url = liveUrl(state.token);
  const text = `Segui la mia gita su TreeD: vedi dove sono sulla mappa fino alle ${fmtClock(state.until)}${state.eta ? ` (rientro previsto alle ${fmtClock(state.eta)})` : ''}.`;
  try {
    if (native) await Share.share({ title: 'Segui la mia gita', text, url });
    else if (navigator.share) await navigator.share({ title: 'Segui la mia gita', text, url });
    else { await navigator.clipboard.writeText(`${text} ${url}`); D.toast('Link copiato: incollalo su WhatsApp'); }
  } catch { /* annullato */ }
}

async function askAndStart() {
  if (!currentUser()) {
    const r = await D.dialog('<h3>🛟 Segui la mia gita</h3><p>Per creare il link serve l\'accesso con Google (chi lo riceve invece non deve accedere né installare nulla).</p>',
      [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Accedi con Google', cls: 'primary' }]);
    if (r.id !== 'yes') return;
    await D.signIn();
    if (!currentUser()) return;
  }
  const routes = await listRoutes().catch(() => []);
  const navId = await getState<string>('navRoute').catch(() => undefined);
  const e = D.escapeHtml;
  const r = await D.dialog(`<h3>🛟 Segui la mia gita</h3>
    <p>Un link per chi resta a casa: vede sulla mappa dove sei, senza app e senza account. Smette quando lo termini o alla scadenza.</p>
    <div class="lv-form">
      <label>Durata<select id="lvDur"><option value="8">8 ore</option><option value="12" selected>12 ore</option><option value="24">24 ore</option></select></label>
      <label>Rientro previsto<input id="lvEta" type="time" /></label>
      <small>Facoltativo: passata quest'ora, se la condivisione è ancora attiva, chi ti segue vede un avviso.</small>
      ${routes.length ? `<label>Percorso previsto<select id="lvRoute"><option value="">nessuno</option>${routes.map((x) =>
        `<option value="${e(x.id)}"${x.id === navId ? ' selected' : ''}>${e(x.name)}</option>`).join('')}</select></label>` : ''}
    </div>`, [{ id: 'no', label: 'Annulla' }, { id: 'go', label: 'Crea e invia', cls: 'primary' }]);
  if (r.id !== 'go') return;
  const hours = Number(r.box.querySelector<HTMLSelectElement>('#lvDur')!.value) || 12;
  const etaStr = r.box.querySelector<HTMLInputElement>('#lvEta')!.value;
  let eta: number | undefined;
  if (/^\d{2}:\d{2}$/.test(etaStr)) {
    const [h, m] = etaStr.split(':').map(Number);
    const d = new Date(); d.setHours(h, m, 0, 0);
    if (d.getTime() < Date.now() - 10 * 60_000) d.setDate(d.getDate() + 1); // ora già passata: domani
    eta = d.getTime();
  }
  const routeId = r.box.querySelector<HTMLSelectElement>('#lvRoute')?.value || undefined;
  await start({ hours, eta, routeId });
  await share();
}

/** Azioni dei pulsanti (data-act="live-…"), dal pannello del gruppo o dalla registrazione. */
export async function liveAct(a: string) {
  try {
    if (a === 'live-start') await askAndStart();
    else if (a === 'live-share') await share();
    else if (a === 'live-stop') {
      const r = await D.dialog('<h3>Terminare “Segui la mia gita”?</h3><p>Chi ha il link vedrà “Condivisione terminata”.</p>',
        [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Termina', cls: 'danger' }]);
      if (r.id === 'yes') { await stopLive(); D.toast('Condivisione terminata'); }
    } else if (a === 'live-menu') {
      if (!liveActive()) return liveAct('live-start');
      const r = await D.dialog(`<h3>🛟 Segui la mia gita</h3><p>Link attivo fino alle ${fmtClock(state!.until)}${state!.eta ? ` · rientro previsto ${fmtClock(state!.eta)}` : ''}.</p>`,
        [{ id: 'stop', label: 'Termina', cls: 'danger' }, { id: 'no', label: 'Chiudi' }, { id: 'share', label: '↗ Invia link', cls: 'primary' }]);
      if (r.id === 'share') await share();
      if (r.id === 'stop') return liveAct('live-stop');
    }
  } catch (e: any) {
    D.toast(e?.code === 'permission-denied' ? 'Permesso negato dal database: vanno pubblicate le nuove regole (vedi “PER TE”)' : (e?.message ?? String(e)), 5000);
  }
}

/** Riquadro per il pannello "Amici in gita". */
export function liveCardHtml(): string {
  if (!liveActive()) {
    return `<div class="lv-card"><div><b>🛟 Segui la mia gita</b><small>Un link per chi resta a casa: ti vede sulla mappa, senza app.</small></div>
      <button class="btn small" data-act="live-start">Crea link</button></div>`;
  }
  const s = state!;
  const sent = s.sent ? `ultima posizione alle ${fmtClock(s.sent)}` : 'in attesa del GPS…';
  return `<div class="lv-card on"><div><b>🛟 Ti seguono fino alle ${fmtClock(s.until)}</b><small>${s.eta ? `Rientro previsto ${fmtClock(s.eta)} · ` : ''}${sent}</small></div>
    <button class="btn small" data-act="live-share">↗ Invia</button><button class="btn small danger" data-act="live-stop">Termina</button></div>`;
}

function paintButton() {
  const b = document.getElementById('btnLive');
  if (!b) return;
  const on = liveActive();
  b.classList.toggle('on', on);
  b.textContent = on ? `🛟 Ti seguono fino alle ${fmtClock(state!.until)}` : '🛟 Segui la mia gita (link per casa)';
}

export function initLive(deps: LiveDeps) {
  D = deps;
  document.getElementById('btnLive')?.addEventListener('click', () => liveAct('live-menu'));
  onUser((u) => {
    if (state && (!u || u.uid !== state.uid)) {
      // account cambiato o uscito: non si può più aggiornare il link (scadrà da solo)
      if (!u) { state = null; store(null); clearTimeout(expiryTimer); }
    } else if (state && state.until <= Date.now()) {
      stopLive(true);
      return;
    } else if (state) arm();
    changed();
  });
}
