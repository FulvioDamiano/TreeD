// Sincronizzazione con Firestore. L'app resta "prima locale": tutto è salvato
// nel telefono e il cloud è una copia che permette di ritrovare i dati su altri dispositivi.
// Regola dei conflitti: vince la modifica più recente (updatedAt).
//
// Struttura su Firestore (solo l'utente stesso può leggere/scrivere, vedi regole):
//   users/{uid}/tracks/{id}       { meta, updatedAt, chunks, deleted? }
//   users/{uid}/points/{id}_{k}   { data }  punti compressi, a blocchi (limite 1 MB per documento)
//   users/{uid}/journal/{id}      { ...voce, updatedAt, deleted? }
//   users/{uid}/routes/{id}       { ...percorso senza punti, pts?: string[] | chunks?: n, updatedAt, deleted? }
//   users/{uid}/routepts/{id}_{k} { data }  punti dei percorsi lunghi (oltre ~700 kB)
//
// Ogni sincronizzazione legge dal cloud solo ciò che è cambiato dall'ultima volta
// (con un margine di un giorno per gli orologi sfasati); una volta a settimana rilegge tutto.
import {
  collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, where, writeBatch, type Firestore,
} from 'firebase/firestore';
import { currentUser, firestore, onUser } from './account';
import {
  clearLocalData, deleteJournal, deleteRoute, deleteTrack, getState, getTombstones, getTrack, listJournal, listRoutes,
  listTracks, putJournal, putRoute, saveTrack, setState, type Tombstones,
} from './db';
import type { TrackMeta, TrackPoint } from './geo';
import type { JournalEntry } from './journal';
import type { Route } from './route';

const CHUNK = 6000;
const ROUTE_INLINE_MAX = 700_000; // caratteri: oltre, i punti del percorso vanno in documenti a parte
const SKEW = 24 * 3600_000;       // margine per orologi sfasati tra dispositivi
const FULL_EVERY = 7 * 24 * 3600_000;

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

// ---------------- cambio di account ----------------
export type SwitchChoice = 'merge' | 'wipe' | 'cancel';
let askSwitch: () => Promise<SwitchChoice> = async () => 'cancel';
/** L'interfaccia decide cosa fare dei dati del telefono quando entra un account diverso dal precedente. */
export function setAccountSwitchHandler(fn: () => Promise<SwitchChoice>) { askSwitch = fn; }

async function hasLocalData() {
  return (await listTracks()).length + (await listJournal()).length + (await listRoutes()).length > 0;
}

// ---------------- sincronizzazione ----------------
let running: Promise<void> | null = null;
let again = false;

export function syncNow(full = false): Promise<void> {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do { again = false; await syncOnce(full); full = false; } while (again);
    } finally { running = null; }
  })();
  return running;
}

/** Contesto di un giro: errori dei singoli elementi raccolti senza fermare gli altri. */
type Ctx = { db: Firestore; base: string; tomb: Tombstones; since: number | null; lastPush: number; errors: string[] };

async function syncOnce(forceFull: boolean) {
  const user = currentUser();
  const db = firestore();
  if (!user || !db) { setStatus({ state: 'off' }); return; }

  // dati del telefono appartenenti a un altro account?
  const owner = await getState<string>('syncOwner');
  if (owner && owner !== user.uid && await hasLocalData()) {
    const c = await askSwitch();
    if (c === 'cancel') { setStatus({ ...status, state: 'error', error: 'Dati del telefono di un altro account: sincronizzazione sospesa' }); return; }
    if (c === 'wipe') await clearLocalData();
    await setState('syncFull', 0); // dopo un cambio di account rileggi tutto
  }
  if (owner !== user.uid) { await setState('syncOwner', user.uid); await setState('syncFull', 0); await setState('syncPush', 0); }

  setStatus({ ...status, state: 'syncing' });
  const started = Date.now();
  try {
    const base = `users/${user.uid}`;
    const lastFull = (await getState<number>('syncFull')) ?? 0;
    const full = forceFull || started - lastFull > FULL_EVERY;
    const lastPush = full ? 0 : (await getState<number>('syncPush')) ?? 0;
    const tomb = await getTombstones();
    const orig: Tombstones = JSON.parse(JSON.stringify(tomb));
    const ctx: Ctx = { db, base, tomb, since: full ? null : Math.max(0, lastPush - SKEW), lastPush, errors: [] };

    const pulled = (await syncTracks(ctx)) + (await syncJournal(ctx)) + (await syncRoutes(ctx));

    // salva le lapidi: rilette ora, così le cancellazioni fatte durante il giro non si perdono
    const cur = await getTombstones();
    for (const k of ['tracks', 'journal', 'routes'] as const) {
      for (const id of Object.keys(orig[k])) if (!(id in tomb[k]) && cur[k][id] === orig[k][id]) delete cur[k][id];
    }
    await setState('tombstones', cur);

    if (!ctx.errors.length) {
      await setState('syncPush', started);
      if (full) await setState('syncFull', started);
    }
    const last = Date.now();
    await setState('lastSync', last);
    if (ctx.errors.length) {
      console.warn('sync: elementi non sincronizzati', ctx.errors);
      setStatus({ state: 'error', last, error: `${ctx.errors.length} elementi non sincronizzati (${ctx.errors[0]})` });
    } else setStatus({ state: 'idle', last });
    if (pulled) window.dispatchEvent(new Event('treed-synced'));
  } catch (e: any) {
    console.error('sync', e);
    setStatus({ ...status, state: 'error', error: e?.message ?? String(e) });
  }
}

/** Documenti remoti di una raccolta: tutti, oppure solo quelli cambiati di recente. */
async function fetchRemote<T>(ctx: Ctx, col: string): Promise<Map<string, T>> {
  const ref = collection(ctx.db, ctx.base, col);
  const snap = await getDocs(ctx.since == null ? ref : query(ref, where('updatedAt', '>', ctx.since)));
  const m = new Map<string, T>();
  snap.forEach((d) => m.set(d.id, d.data() as T));
  return m;
}

/** Esegue un passo su un elemento; se fallisce lo annota e prosegue con gli altri. */
async function guard(ctx: Ctx, what: string, fn: () => Promise<unknown>) {
  try { await fn(); } catch (e: any) { ctx.errors.push(`${what}: ${e?.code ?? e?.message ?? e}`); }
}

type Kind<L, R> = {
  name: keyof Tombstones;
  col: string;
  local: () => Promise<L[]>;
  id: (l: L) => string;
  updated: (l: L) => number;
  upload: (l: L, r: R | undefined) => Promise<unknown>;
  pull: (id: string, r: R) => Promise<unknown>;
  deleteLocal: (id: string) => Promise<unknown>;
  deleteRemote: (id: string, at: number, r: R | undefined) => Promise<unknown>;
};
type RemoteBase = { updatedAt?: number; deleted?: boolean };

/** Algoritmo comune a tracce, diario e percorsi. */
async function syncKind<L, R extends RemoteBase>(ctx: Ctx, k: Kind<L, R>): Promise<number> {
  let pulled = 0;
  const tomb = ctx.tomb[k.name];
  const remote = await fetchRemote<R>(ctx, k.col);
  const local = new Map((await k.local()).map((l) => [k.id(l), l]));

  for (const [id, r] of remote) {
    const l = local.get(id);
    const lt = l ? k.updated(l) : 1, rt = r.updatedAt ?? 1;
    const dt = tomb[id];
    if (r.deleted) {
      if (l && lt <= rt) await guard(ctx, id, async () => { await k.deleteLocal(id); pulled++; });
      else if (l) await guard(ctx, id, () => k.upload(l, r)); // ricreato dopo la cancellazione
      delete tomb[id];
      continue;
    }
    if (dt != null && dt >= rt) {
      await guard(ctx, id, async () => { await k.deleteRemote(id, dt, r); delete tomb[id]; });
      continue;
    }
    if (!l || lt < rt) await guard(ctx, id, async () => { await k.pull(id, r); pulled++; });
    else if (lt > rt) await guard(ctx, id, () => k.upload(l, r));
  }

  // modifiche locali non viste nel cloud: in un giro completo tutto ciò che manca,
  // altrimenti ciò che è cambiato dopo l'ultimo invio riuscito
  for (const [id, l] of local) {
    if (remote.has(id) || tomb[id] != null) continue;
    if (ctx.since == null || k.updated(l) > ctx.lastPush) await guard(ctx, id, () => k.upload(l, undefined));
  }

  // cancellazioni locali di elementi non arrivati in questo giro
  for (const id of Object.keys(tomb)) {
    if (remote.has(id)) continue;
    const at = tomb[id];
    await guard(ctx, id, async () => {
      if (ctx.since == null) { delete tomb[id]; return; } // giro completo: nel cloud non c'è
      const s = await getDoc(doc(ctx.db, ctx.base, k.col, id));
      if (s.exists() && !(s.data() as R).deleted && ((s.data() as R).updatedAt ?? 1) <= at) await k.deleteRemote(id, at, s.data() as R);
      delete tomb[id];
    });
  }
  return pulled;
}

// ---------------- tracce ----------------
type RemoteTrack = { meta: TrackMeta; updatedAt: number; chunks: number; deleted?: boolean };

async function uploadTrack(ctx: Ctx, meta: TrackMeta, prevChunks = 0) {
  const { db, base } = ctx;
  const t = await getTrack(meta.id);
  if (!t) return;
  const chunks = encodePoints(t.points);
  const batch = writeBatch(db);
  chunks.forEach((data, k) => batch.set(doc(db, base, 'points', `${meta.id}_${k}`), { data }));
  for (let k = chunks.length; k < prevChunks; k++) batch.delete(doc(db, base, 'points', `${meta.id}_${k}`));
  batch.set(doc(db, base, 'tracks', meta.id), clean({ meta, updatedAt: meta.updatedAt ?? 1, chunks: chunks.length }));
  await batch.commit();
}

const syncTracks = (ctx: Ctx) => syncKind<TrackMeta, RemoteTrack>(ctx, {
  name: 'tracks', col: 'tracks',
  local: listTracks, id: (m) => m.id, updated: (m) => m.updatedAt ?? 1,
  upload: (m, r) => uploadTrack(ctx, m, r?.chunks ?? 0),
  pull: async (id, r) => {
    const chunks: string[] = [];
    for (let k = 0; k < r.chunks; k++) {
      const s = await getDoc(doc(ctx.db, ctx.base, 'points', `${id}_${k}`));
      chunks.push((s.data() as { data: string }).data);
    }
    await saveTrack({ ...r.meta, updatedAt: r.updatedAt }, decodePoints(chunks), true);
  },
  deleteLocal: (id) => deleteTrack(id, true),
  deleteRemote: async (id, at, r) => {
    const batch = writeBatch(ctx.db);
    for (let k = 0; k < (r?.chunks ?? 0); k++) batch.delete(doc(ctx.db, ctx.base, 'points', `${id}_${k}`));
    batch.set(doc(ctx.db, ctx.base, 'tracks', id), { deleted: true, updatedAt: at });
    await batch.commit();
  },
});

// ---------------- diario ----------------
type RemoteJournal = JournalEntry & { deleted?: boolean };

const syncJournal = (ctx: Ctx) => syncKind<JournalEntry, RemoteJournal>(ctx, {
  name: 'journal', col: 'journal',
  local: listJournal, id: (e) => e.id, updated: (e) => e.updatedAt ?? 1,
  upload: (e) => setDoc(doc(ctx.db, ctx.base, 'journal', e.id), clean({ ...e, updatedAt: e.updatedAt ?? 1 })),
  pull: (_id, r) => { const { deleted: _, ...e } = r; return putJournal(e, true); },
  deleteLocal: (id) => deleteJournal(id, true),
  deleteRemote: (id, at) => setDoc(doc(ctx.db, ctx.base, 'journal', id), { deleted: true, updatedAt: at }),
});

// ---------------- percorsi ----------------
type RemoteRoute = Omit<Route, 'points'> & { pts?: string[]; chunks?: number; deleted?: boolean };

async function uploadRoute(ctx: Ctx, r: Route, prev: RemoteRoute | undefined) {
  const { db, base } = ctx;
  const { points, ...rest } = r;
  const enc = encodePoints(points);
  const size = enc.reduce((n, s) => n + s.length, 0);
  const batch = writeBatch(db);
  const prevChunks = prev?.chunks ?? 0;
  if (size <= ROUTE_INLINE_MAX) {
    batch.set(doc(db, base, 'routes', r.id), clean({ ...rest, pts: enc, updatedAt: r.updatedAt ?? 1 }));
    for (let k = 0; k < prevChunks; k++) batch.delete(doc(db, base, 'routepts', `${r.id}_${k}`));
  } else {
    enc.forEach((data, k) => batch.set(doc(db, base, 'routepts', `${r.id}_${k}`), { data }));
    for (let k = enc.length; k < prevChunks; k++) batch.delete(doc(db, base, 'routepts', `${r.id}_${k}`));
    batch.set(doc(db, base, 'routes', r.id), clean({ ...rest, chunks: enc.length, updatedAt: r.updatedAt ?? 1 }));
  }
  await batch.commit();
}

const syncRoutes = (ctx: Ctx) => syncKind<Route, RemoteRoute>(ctx, {
  name: 'routes', col: 'routes',
  local: listRoutes, id: (r) => r.id, updated: (r) => r.updatedAt ?? 1,
  upload: (r, prev) => uploadRoute(ctx, r, prev),
  pull: async (_id, r) => {
    const { pts, chunks, deleted: _, ...rest } = r;
    let enc = pts ?? [];
    if (!pts && chunks) {
      enc = [];
      for (let k = 0; k < chunks; k++) {
        const s = await getDoc(doc(ctx.db, ctx.base, 'routepts', `${r.id}_${k}`));
        enc.push((s.data() as { data: string }).data);
      }
    }
    await putRoute({ ...rest, points: decodePoints(enc) } as Route, true);
  },
  deleteLocal: (id) => deleteRoute(id, true),
  deleteRemote: async (id, at, r) => {
    const batch = writeBatch(ctx.db);
    for (let k = 0; k < (r?.chunks ?? 0); k++) batch.delete(doc(ctx.db, ctx.base, 'routepts', `${id}_${k}`));
    batch.set(doc(ctx.db, ctx.base, 'routes', id), { deleted: true, updatedAt: at });
    await batch.commit();
  },
});

/** Elimina tutti i dati dell'utente dal cloud (non quelli sul telefono). */
export async function deleteCloudData() {
  const user = currentUser(), db = firestore();
  if (!user || !db) return;
  const base = `users/${user.uid}`;
  for (const col of ['tracks', 'points', 'journal', 'routes', 'routepts']) {
    const snap = await getDocs(collection(db, base, col));
    for (const d of snap.docs) await deleteDoc(d.ref);
  }
  await setState('syncFull', 0);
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
