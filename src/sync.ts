// Sincronizzazione con Firestore. L'app resta "prima locale": tutto è salvato
// nel telefono e il cloud è una copia che permette di ritrovare i dati su altri dispositivi.
// Regola dei conflitti: vince la modifica più recente (updatedAt).
//
// Struttura su Firestore (solo l'utente stesso può leggere/scrivere, vedi regole):
//   users/{uid}/tracks/{id}       { meta, updatedAt, chunks, deleted? }
//   users/{uid}/points/{id}_{k}   { data }  punti compressi, a blocchi (limite 1 MB per documento)
//   users/{uid}/journal/{id}      { ...voce, updatedAt, deleted? }
//   users/{uid}/routes/{id}       { ...percorso senza punti, pts: string[], updatedAt, deleted? }
import {
  collection, deleteDoc, doc, getDoc, getDocs, setDoc, writeBatch, type Firestore,
} from 'firebase/firestore';
import { currentUser, firestore, onUser } from './account';
import {
  deleteJournal, deleteRoute, deleteTrack, getState, getTombstones, getTrack, listJournal, listRoutes, listTracks,
  putJournal, putRoute, saveTrack, setState, type Tombstones,
} from './db';
import type { TrackMeta, TrackPoint } from './geo';
import type { JournalEntry } from './journal';
import type { Route } from './route';

const CHUNK = 6000;

// ---------------- compressione punti ----------------
// lat/lon in microgradi, quote in decimetri, tempo in decimi di secondo; tutto in delta.
function encodePoints(pts: TrackPoint[]): string[] {
  const out: string[] = [];
  for (let c = 0; c < pts.length; c += CHUNK) {
    const part = pts.slice(c, c + CHUNK);
    const arr: (number | null)[] = [];
    let la = 0, lo = 0, t = 0;
    for (const p of part) {
      const LA = Math.round(p.lat * 1e6), LO = Math.round(p.lon * 1e6);
      const T = p.time != null ? Math.round(p.time / 100) : null;
      arr.push(LA - la, LO - lo,
        p.ele != null ? Math.round(p.ele * 10) : null,
        p.dem != null ? Math.round(p.dem * 10) : null,
        T != null ? T - t : null);
      la = LA; lo = LO; if (T != null) t = T;
    }
    out.push(JSON.stringify(arr));
  }
  return out;
}

function decodePoints(chunks: string[]): TrackPoint[] {
  const pts: TrackPoint[] = [];
  for (const ch of chunks) {
    const a = JSON.parse(ch) as (number | null)[];
    let la = 0, lo = 0, t = 0;
    for (let i = 0; i < a.length; i += 5) {
      la += a[i]!; lo += a[i + 1]!;
      const dt = a[i + 4];
      if (dt != null) t += dt;
      pts.push({
        lat: la / 1e6, lon: lo / 1e6,
        ele: a[i + 2] != null ? a[i + 2]! / 10 : null,
        dem: a[i + 3] != null ? a[i + 3]! / 10 : null,
        time: dt != null ? t * 100 : null,
      });
    }
  }
  return pts;
}

/** Firestore non accetta `undefined`: rimuove i campi vuoti. */
const clean = <T>(o: T): T => JSON.parse(JSON.stringify(o));

// ---------------- stato ----------------
export type SyncStatus = { state: 'off' | 'idle' | 'syncing' | 'error'; last?: number; error?: string };
let status: SyncStatus = { state: 'off' };
const listeners = new Set<(s: SyncStatus) => void>();
export const getSyncStatus = () => status;
export function onSyncStatus(cb: (s: SyncStatus) => void) { listeners.add(cb); cb(status); return () => listeners.delete(cb); }
function setStatus(s: SyncStatus) { status = s; listeners.forEach((l) => l(s)); }

// ---------------- sincronizzazione ----------------
let running: Promise<void> | null = null;
let again = false;

export function syncNow(): Promise<void> {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do { again = false; await syncOnce(); } while (again);
    } finally { running = null; }
  })();
  return running;
}

async function syncOnce() {
  const user = currentUser();
  const db = firestore();
  if (!user || !db) { setStatus({ state: 'off' }); return; }
  setStatus({ ...status, state: 'syncing' });
  try {
    const base = `users/${user.uid}`;
    const tomb = await getTombstones();
    const pulled = (await syncTracks(db, base, tomb)) + (await syncJournal(db, base, tomb)) + (await syncRoutes(db, base, tomb));
    await setState('tombstones', tomb);
    const last = Date.now();
    await setState('lastSync', last);
    setStatus({ state: 'idle', last });
    if (pulled) window.dispatchEvent(new Event('treed-synced'));
  } catch (e: any) {
    console.error('sync', e);
    setStatus({ ...status, state: 'error', error: e?.message ?? String(e) });
  }
}

async function uploadTrack(db: Firestore, base: string, meta: TrackMeta, prevChunks = 0) {
  const t = await getTrack(meta.id);
  if (!t) return;
  const chunks = encodePoints(t.points);
  const batch = writeBatch(db);
  chunks.forEach((data, k) => batch.set(doc(db, base, 'points', `${meta.id}_${k}`), { data }));
  for (let k = chunks.length; k < prevChunks; k++) batch.delete(doc(db, base, 'points', `${meta.id}_${k}`));
  batch.set(doc(db, base, 'tracks', meta.id), clean({ meta, updatedAt: meta.updatedAt ?? 1, chunks: chunks.length }));
  await batch.commit();
}

async function syncTracks(db: Firestore, base: string, tomb: Tombstones): Promise<number> {
  let pulled = 0;
  const remote = new Map<string, { meta: TrackMeta; updatedAt: number; chunks: number; deleted?: boolean }>();
  (await getDocs(collection(db, base, 'tracks'))).forEach((d) => remote.set(d.id, d.data() as any));
  const local = new Map((await listTracks()).map((m) => [m.id, m]));

  for (const [id, r] of remote) {
    const l = local.get(id);
    const lt = l?.updatedAt ?? 1;
    const dt = tomb.tracks[id];
    if (r.deleted) {
      if (l && lt <= r.updatedAt) { await deleteTrack(id, true); pulled++; }
      else if (l) await uploadTrack(db, base, l, r.chunks); // ricreata dopo la cancellazione
      delete tomb.tracks[id];
      continue;
    }
    if (dt != null && dt >= r.updatedAt) {
      // cancellata qui: propaga
      const batch = writeBatch(db);
      for (let k = 0; k < (r.chunks ?? 0); k++) batch.delete(doc(db, base, 'points', `${id}_${k}`));
      batch.set(doc(db, base, 'tracks', id), { deleted: true, updatedAt: dt });
      await batch.commit();
      delete tomb.tracks[id];
      continue;
    }
    if (!l || lt < r.updatedAt) {
      const chunks: string[] = [];
      for (let k = 0; k < r.chunks; k++) {
        const s = await getDoc(doc(db, base, 'points', `${id}_${k}`));
        chunks.push((s.data() as { data: string }).data);
      }
      await saveTrack({ ...r.meta, updatedAt: r.updatedAt }, decodePoints(chunks), true);
      pulled++;
    } else if (lt > r.updatedAt) {
      await uploadTrack(db, base, l, r.chunks);
    }
  }
  for (const [id, l] of local) if (!remote.has(id)) await uploadTrack(db, base, l);
  for (const id of Object.keys(tomb.tracks)) if (!remote.has(id)) delete tomb.tracks[id];
  return pulled;
}

async function syncJournal(db: Firestore, base: string, tomb: Tombstones): Promise<number> {
  let pulled = 0;
  const remote = new Map<string, JournalEntry & { deleted?: boolean }>();
  (await getDocs(collection(db, base, 'journal'))).forEach((d) => remote.set(d.id, d.data() as any));
  const local = new Map((await listJournal()).map((e) => [e.id, e]));
  const up = (e: JournalEntry) => setDoc(doc(db, base, 'journal', e.id), clean({ ...e, updatedAt: e.updatedAt ?? 1 }));

  for (const [id, r] of remote) {
    const l = local.get(id);
    const lt = l?.updatedAt ?? 1, rt = r.updatedAt ?? 1;
    const dt = tomb.journal[id];
    if (r.deleted) {
      if (l && lt <= rt) { await deleteJournal(id, true); pulled++; }
      else if (l) await up(l);
      delete tomb.journal[id];
      continue;
    }
    if (dt != null && dt >= rt) {
      await setDoc(doc(db, base, 'journal', id), { deleted: true, updatedAt: dt });
      delete tomb.journal[id];
      continue;
    }
    if (!l || lt < rt) { const { deleted: _, ...e } = r; await putJournal(e, true); pulled++; }
    else if (lt > rt) await up(l);
  }
  for (const [id, l] of local) if (!remote.has(id)) await up(l);
  for (const id of Object.keys(tomb.journal)) if (!remote.has(id)) delete tomb.journal[id];
  return pulled;
}

type RemoteRoute = Omit<Route, 'points'> & { pts?: string[]; deleted?: boolean };

async function syncRoutes(db: Firestore, base: string, tomb: Tombstones): Promise<number> {
  let pulled = 0;
  const remote = new Map<string, RemoteRoute>();
  (await getDocs(collection(db, base, 'routes'))).forEach((d) => remote.set(d.id, d.data() as any));
  const local = new Map((await listRoutes()).map((r) => [r.id, r]));
  const up = (r: Route) => {
    const { points, ...rest } = r;
    return setDoc(doc(db, base, 'routes', r.id), clean({ ...rest, pts: encodePoints(points), updatedAt: r.updatedAt ?? 1 }));
  };
  for (const [id, r] of remote) {
    const l = local.get(id);
    const lt = l?.updatedAt ?? 1, rt = r.updatedAt ?? 1;
    const dt = tomb.routes[id];
    if (r.deleted) {
      if (l && lt <= rt) { await deleteRoute(id, true); pulled++; }
      else if (l) await up(l);
      delete tomb.routes[id];
      continue;
    }
    if (dt != null && dt >= rt) {
      await setDoc(doc(db, base, 'routes', id), { deleted: true, updatedAt: dt });
      delete tomb.routes[id];
      continue;
    }
    if (!l || lt < rt) {
      const { pts, deleted: _, ...rest } = r;
      await putRoute({ ...rest, points: decodePoints(pts ?? []) } as Route, true);
      pulled++;
    } else if (lt > rt) await up(l);
  }
  for (const [id, l] of local) if (!remote.has(id)) await up(l);
  for (const id of Object.keys(tomb.routes)) if (!remote.has(id)) delete tomb.routes[id];
  return pulled;
}

/** Elimina tutti i dati dell'utente dal cloud (non quelli sul telefono). */
export async function deleteCloudData() {
  const user = currentUser(), db = firestore();
  if (!user || !db) return;
  const base = `users/${user.uid}`;
  for (const col of ['tracks', 'points', 'journal', 'routes']) {
    const snap = await getDocs(collection(db, base, col));
    for (const d of snap.docs) await deleteDoc(d.ref);
  }
}

// ---------------- avvio automatico ----------------
export async function initSync() {
  const last = await getState<number>('lastSync');
  if (last) status = { state: 'off', last };
  let timer: number | undefined;
  const soon = (ms = 4000) => { clearTimeout(timer); timer = window.setTimeout(() => syncNow(), ms); };
  onUser((u) => { if (u) soon(500); else setStatus({ state: 'off', last: status.last }); });
  window.addEventListener('treed-changed', () => { if (currentUser()) soon(); });
  window.addEventListener('online', () => { if (currentUser()) soon(1000); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && currentUser() && Date.now() - (status.last ?? 0) > 120_000) soon(1000);
  });
}
