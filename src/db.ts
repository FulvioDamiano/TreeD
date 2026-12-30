// Archivio locale su IndexedDB: metadati e punti in store separati,
// più la registrazione in corso (per sopravvivere a un riavvio dell'app).
import type { TrackMeta, TrackPoint } from './geo';

const DB_NAME = 'treed';
let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 4);
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        if (ev.oldVersion < 1) {
          db.createObjectStore('meta', { keyPath: 'id' });
          db.createObjectStore('points');
          db.createObjectStore('state');
        }
        if (ev.oldVersion < 2) db.createObjectStore('journal', { keyPath: 'id' });
        if (ev.oldVersion < 3) db.createObjectStore('routes', { keyPath: 'id' });
        if (ev.oldVersion < 4) db.createObjectStore('photos', { keyPath: 'id' }).createIndex('track', 'trackId');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function tx(stores: string[], mode: IDBTransactionMode) {
  return (await open()).transaction(stores, mode);
}

export async function listTracks(): Promise<TrackMeta[]> {
  const t = await tx(['meta'], 'readonly');
  const all = await wrap(t.objectStore('meta').getAll() as IDBRequest<TrackMeta[]>);
  return all.sort((a, b) => b.created - a.created);
}

export async function getTrack(id: string): Promise<{ meta: TrackMeta; points: TrackPoint[] } | null> {
  const t = await tx(['meta', 'points'], 'readonly');
  const meta = await wrap(t.objectStore('meta').get(id) as IDBRequest<TrackMeta | undefined>);
  const points = await wrap(t.objectStore('points').get(id) as IDBRequest<TrackPoint[] | undefined>);
  return meta && points ? { meta, points } : null;
}

/** Salva una traccia. `fromSync`: arriva dal cloud, non aggiornare il timestamp né notificare. */
export async function saveTrack(meta: TrackMeta, points: TrackPoint[], fromSync = false): Promise<void> {
  if (!fromSync) meta.updatedAt = Date.now();
  const t = await tx(['meta', 'points'], 'readwrite');
  t.objectStore('meta').put(meta);
  t.objectStore('points').put(points, meta.id);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  if (!fromSync) changed();
}

/** Cancella una traccia con tutto ciò che le appartiene (foto, copia originale prima del taglio). */
export async function deleteTrack(id: string, fromSync = false): Promise<void> {
  const t = await tx(['meta', 'points', 'photos', 'state'], 'readwrite');
  t.objectStore('meta').delete(id);
  t.objectStore('points').delete(id);
  t.objectStore('state').delete(`orig:${id}`);
  const photos = t.objectStore('photos');
  const keys = await wrap(photos.index('track').getAllKeys(id));
  for (const k of keys) photos.delete(k);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  if (!fromSync) { await addTombstone('tracks', id); changed(); }
}

export async function getState<T>(key: string): Promise<T | undefined> {
  const t = await tx(['state'], 'readonly');
  return wrap(t.objectStore('state').get(key) as IDBRequest<T | undefined>);
}

export async function setState(key: string, value: unknown): Promise<void> {
  const t = await tx(['state'], 'readwrite');
  if (value === undefined) t.objectStore('state').delete(key);
  else t.objectStore('state').put(value, key);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}

// ---- diario ----
import type { JournalEntry } from './journal';

export async function listJournal(): Promise<JournalEntry[]> {
  const t = await tx(['journal'], 'readonly');
  const all = await wrap(t.objectStore('journal').getAll() as IDBRequest<JournalEntry[]>);
  return all.sort((a, b) => b.date - a.date);
}

export async function putJournal(e: JournalEntry, fromSync = false): Promise<void> {
  const t = await tx(['journal'], 'readwrite');
  t.objectStore('journal').put(fromSync ? e : { ...e, updatedAt: Date.now() });
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  if (!fromSync) changed();
}

export async function deleteJournal(id: string, fromSync = false): Promise<void> {
  const t = await tx(['journal'], 'readwrite');
  t.objectStore('journal').delete(id);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  if (!fromSync) { await addTombstone('journal', id); changed(); }
}

// ---- percorsi pianificati ----
import type { Route } from './route';

export async function listRoutes(): Promise<Route[]> {
  const t = await tx(['routes'], 'readonly');
  const all = await wrap(t.objectStore('routes').getAll() as IDBRequest<Route[]>);
  return all.sort((a, b) => (b.updatedAt ?? b.created) - (a.updatedAt ?? a.created));
}
export async function getRoute(id: string): Promise<Route | undefined> {
  const t = await tx(['routes'], 'readonly');
  return wrap(t.objectStore('routes').get(id) as IDBRequest<Route | undefined>);
}
export async function putRoute(r: Route, fromSync = false): Promise<void> {
  if (!fromSync) r.updatedAt = Date.now();
  const t = await tx(['routes'], 'readwrite');
  t.objectStore('routes').put(r);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  if (!fromSync) changed();
}
export async function deleteRoute(id: string, fromSync = false): Promise<void> {
  const t = await tx(['routes'], 'readwrite');
  t.objectStore('routes').delete(id);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  if (!fromSync) { await addTombstone('routes', id); changed(); }
}

// ---- foto (solo sul dispositivo) ----
import type { Photo } from './photos';

export async function listPhotos(trackId: string): Promise<Photo[]> {
  const t = await tx(['photos'], 'readonly');
  return wrap(t.objectStore('photos').index('track').getAll(trackId) as IDBRequest<Photo[]>);
}
export async function putPhoto(p: Photo): Promise<void> {
  const t = await tx(['photos'], 'readwrite');
  t.objectStore('photos').put(p);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}
export async function deletePhoto(id: string): Promise<void> {
  const t = await tx(['photos'], 'readwrite');
  t.objectStore('photos').delete(id);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}
export async function deletePhotosOf(trackId: string): Promise<void> {
  for (const p of await listPhotos(trackId)) await deletePhoto(p.id);
}

// ---- supporto alla sincronizzazione ----
/** Cancellazioni locali da propagare al cloud: id -> istante della cancellazione. */
export type Tombstones = { tracks: Record<string, number>; journal: Record<string, number>; routes: Record<string, number> };

export async function getTombstones(): Promise<Tombstones> {
  const t = (await getState<Partial<Tombstones>>('tombstones')) ?? {};
  return { tracks: t.tracks ?? {}, journal: t.journal ?? {}, routes: t.routes ?? {} };
}
async function addTombstone(kind: keyof Tombstones, id: string) {
  const t = await getTombstones();
  t[kind][id] = Date.now();
  await setState('tombstones', t);
}

/** Rimuove dal telefono tracce, diario, percorsi e foto (cambio di account). La registrazione in corso resta. */
export async function clearLocalData(): Promise<void> {
  const t = await tx(['meta', 'points', 'journal', 'routes', 'photos', 'state'], 'readwrite');
  for (const s of ['meta', 'points', 'journal', 'routes', 'photos']) t.objectStore(s).clear();
  const st = t.objectStore('state');
  const keys = await wrap(st.getAllKeys());
  for (const k of keys) if (typeof k === 'string' && (k.startsWith('orig:') || k.startsWith('sync') || k === 'tombstones' || k === 'lastSync')) st.delete(k);
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  changed();
}

/** Notifica una modifica locale (la sincronizzazione la intercetta). */
function changed() {
  window.dispatchEvent(new Event('treed-changed'));
}
