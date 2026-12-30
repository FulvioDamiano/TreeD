// Mappe offline.
// - La mappa chiede risorse con lo schema "treed://…" (protocollo MapLibre personalizzato):
//   se la risorsa è salvata sul telefono la usa, altrimenti la scarica dalla rete.
// - Si scaricano "zone": mappa vettoriale OpenFreeMap (dati OpenStreetMap, z0-14) e
//   rilievo (AWS Terrarium, open data). Il satellite (Esri) e OpenTopoMap vietano il
//   download in blocco e restano solo online.
// - Le zone che si sovrappongono condividono i riquadri: un riquadro viene cancellato
//   solo quando nessuna zona lo usa più.
import * as maplibregl from 'maplibre-gl';

export const SCHEME = 'treed';
export const OFM_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const OFM_TILEJSON = 'https://tiles.openfreemap.org/planet';
export const DEM_TEMPLATE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const FONTS = ['Noto Sans Regular', 'Noto Sans Bold', 'Noto Sans Italic'];
const GLYPH_RANGES = ['0-255', '256-511', '8192-8447'];

export interface Area {
  id: string;
  name: string;
  bbox: [number, number, number, number]; // ovest, sud, est, nord
  created: number;
  updated: number;
  detail: 'normal' | 'high';
  bytes: number;
  count: number;
}

// ---------------- archivio (IndexedDB separato) ----------------
let dbp: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('treed-offline', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('tiles');
        db.createObjectStore('areas', { keyPath: 'id' });
        db.createObjectStore('areaKeys');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = (t: IDBTransaction) => new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });

async function getBlob(key: string): Promise<ArrayBuffer | undefined> {
  const db = await open();
  return req(db.transaction('tiles').objectStore('tiles').get(key) as IDBRequest<ArrayBuffer | undefined>);
}
async function putBlob(key: string, data: ArrayBuffer) {
  const db = await open();
  const t = db.transaction('tiles', 'readwrite');
  t.objectStore('tiles').put(data, key);
  await done(t);
}

export async function listAreas(): Promise<Area[]> {
  const db = await open();
  const all = await req(db.transaction('areas').objectStore('areas').getAll() as IDBRequest<Area[]>);
  return all.sort((a, b) => b.created - a.created);
}
export async function saveArea(a: Area) {
  const db = await open();
  const t = db.transaction('areas', 'readwrite');
  t.objectStore('areas').put(a);
  await done(t);
}

export async function deleteArea(id: string) {
  const db = await open();
  const keysOf = async (aid: string) =>
    (await req(db.transaction('areaKeys').objectStore('areaKeys').get(aid) as IDBRequest<string[] | undefined>)) ?? [];
  const mine = await keysOf(id);
  const others = new Set<string>();
  for (const a of await listAreas()) if (a.id !== id) (await keysOf(a.id)).forEach((k) => others.add(k));
  const t = db.transaction(['tiles', 'areas', 'areaKeys'], 'readwrite');
  for (const k of mine) if (!others.has(k)) t.objectStore('tiles').delete(k);
  t.objectStore('areas').delete(id);
  t.objectStore('areaKeys').delete(id);
  await done(t);
}

// ---------------- chiavi normalizzate ----------------
// I riquadri OpenFreeMap hanno nell'URL una versione che cambia ogni settimana:
// la chiave la ignora, così i riquadri scaricati restano validi.
function keyOf(url: string): string {
  let m = url.match(/tiles\.openfreemap\.org\/planet\/[^/]+\/(\d+)\/(\d+)\/(\d+)\.pbf/);
  if (m) return `ofm/${m[1]}/${m[2]}/${m[3]}`;
  m = url.match(/elevation-tiles-prod\/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/);
  if (m) return `dem/${m[1]}/${m[2]}/${m[3]}`;
  return url.split('?')[0];
}
const isTile = (key: string) => key.startsWith('ofm/') || key.startsWith('dem/');

export const toScheme = (url: string) => url.replace(/^https:\/\//, `${SCHEME}://`);
const fromScheme = (url: string) => url.replace(new RegExp(`^${SCHEME}://`), 'https://');

// ---------------- protocollo per MapLibre ----------------
async function fetchBuf(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.arrayBuffer();
}

/**
 * Restituisce una risorsa: per i riquadri prima la copia salvata, per le altre
 * (stili, TileJSON, caratteri, icone) prima la rete e la copia come riserva.
 */
export async function cachedFetch(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const key = keyOf(url);
  if (isTile(key)) {
    const hit = await getBlob(key);
    if (hit) return hit;
    return fetchBuf(url, signal);
  }
  try {
    const buf = await fetchBuf(url, signal);
    putBlob(key, buf).catch(() => {});
    return buf;
  } catch (e) {
    const hit = await getBlob(key);
    if (hit) return hit;
    throw e;
  }
}

const json = (b: ArrayBuffer) => JSON.parse(new TextDecoder().decode(b));

/** Rilievo mancante offline (zoom superiore a quello scaricato): ricavato dal riquadro "padre". */
async function demFromParent(z: number, x: number, y: number): Promise<ArrayBuffer | null> {
  for (let dz = 1; dz <= 4 && z - dz >= 0; dz++) {
    const pz = z - dz, px = x >> dz, py = y >> dz;
    const buf = await getBlob(`dem/${pz}/${px}/${py}`);
    if (!buf) continue;
    const bmp = await createImageBitmap(new Blob([buf]));
    const n = 1 << dz, size = 256 / n;
    const sx = (x - (px << dz)) * size, sy = (y - (py << dz)) * size;
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const ctx = c.getContext('2d')!;
    // vicino più prossimo: interpolare i colori corromperebbe la codifica delle quote
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bmp, sx, sy, size, size, 0, 0, 256, 256);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/png'));
    return blob ? blob.arrayBuffer() : null;
  }
  return null;
}

let registered = false;
export function registerOfflineProtocol() {
  if (registered) return;
  registered = true;
  maplibregl.addProtocol(SCHEME, async (params, abort) => {
    const url = fromScheme(params.url);
    try {
      const buf = await cachedFetch(url, abort.signal);
      if (params.type === 'json') {
        const j = json(buf);
        // il TileJSON contiene URL https: li facciamo passare dal nostro schema
        if (Array.isArray(j.tiles)) j.tiles = j.tiles.map(toScheme);
        return { data: j };
      }
      return { data: buf };
    } catch (e) {
      const m = url.match(/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/);
      if (m) {
        const synth = await demFromParent(+m[1], +m[2], +m[3]);
        if (synth) return { data: synth };
      }
      throw e;
    }
  });
}

// ---------------- stile vettoriale (OpenFreeMap "liberty") ----------------
export async function loadVectorStyle(): Promise<maplibregl.StyleSpecification | null> {
  try {
    const s = json(await cachedFetch(OFM_STYLE)) as maplibregl.StyleSpecification;
    // via il rilievo "natural earth" a bassa risoluzione: usiamo il nostro
    delete (s.sources as any).ne2_shaded;
    s.layers = s.layers.filter((l: any) => l.source !== 'ne2_shaded');
    (s.sources as any).openmaptiles = { type: 'vector', url: toScheme(OFM_TILEJSON) };
    if (typeof s.glyphs === 'string') s.glyphs = toScheme(s.glyphs);
    if (typeof s.sprite === 'string') s.sprite = toScheme(s.sprite);
    return s;
  } catch {
    return null;
  }
}

// ---------------- scaricamento di una zona ----------------
function tileRange(bbox: Area['bbox'], z: number) {
  const n = 2 ** z;
  const lon2x = (lon: number) => Math.floor(((lon + 180) / 360) * n);
  const lat2y = (lat: number) => {
    const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  };
  const clampT = (v: number) => Math.max(0, Math.min(n - 1, v));
  return { x0: clampT(lon2x(bbox[0])), x1: clampT(lon2x(bbox[2])), y0: clampT(lat2y(bbox[3])), y1: clampT(lat2y(bbox[1])) };
}

const demMax = (d: Area['detail']) => (d === 'high' ? 14 : 13);
const VEC_MAX = 14;

export function estimate(bbox: Area['bbox'], detail: Area['detail']) {
  let vec = 0, dem = 0;
  for (let z = 0; z <= VEC_MAX; z++) { const r = tileRange(bbox, z); vec += (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1); }
  for (let z = 0; z <= demMax(detail); z++) { const r = tileRange(bbox, z); dem += (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1); }
  // dimensioni medie indicative per riquadro
  // riquadri a basso zoom e caratteri pesano ~3 MB fissi
  return { count: vec + dem, bytes: 3_000_000 + vec * 60_000 + dem * 90_000 };
}

export interface DownloadHandle {
  promise: Promise<Area>;
  cancel(): void;
}

export function downloadArea(
  area: Omit<Area, 'bytes' | 'count' | 'updated'> & { bytes?: number },
  onProgress: (done: number, total: number) => void,
  opts: { refresh?: boolean } = {},
): DownloadHandle {
  const ctrl = new AbortController();
  const promise = (async (): Promise<Area> => {
    const existed = (await listAreas()).some((a) => a.id === area.id);
    // versione attuale dei riquadri vettoriali
    const tj = json(await cachedFetch(OFM_TILEJSON));
    const vecTpl: string = tj.tiles[0];
    const jobs: { url: string; key: string }[] = [];
    const add = (tpl: string, z: number, x: number, y: number) => {
      const url = tpl.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
      jobs.push({ url, key: keyOf(url) });
    };
    for (let z = 0; z <= VEC_MAX; z++) {
      const r = tileRange(area.bbox, z);
      for (let x = r.x0; x <= r.x1; x++) for (let y = r.y0; y <= r.y1; y++) add(vecTpl, z, x, y);
    }
    for (let z = 0; z <= demMax(area.detail); z++) {
      const r = tileRange(area.bbox, z);
      for (let x = r.x0; x <= r.x1; x++) for (let y = r.y0; y <= r.y1; y++) add(DEM_TEMPLATE, z, x, y);
    }
    // risorse dello stile (caratteri, icone), piccole ma indispensabili offline
    const style = json(await cachedFetch(OFM_STYLE));
    const glyphs: string = style.glyphs, sprite: string = style.sprite;
    for (const f of FONTS) for (const rg of GLYPH_RANGES)
      jobs.push({ url: glyphs.replace('{fontstack}', encodeURIComponent(f)).replace('{range}', rg), key: '' });
    for (const suf of ['.json', '.png', '@2x.json', '@2x.png']) jobs.push({ url: sprite + suf, key: '' });
    jobs.forEach((j) => { if (!j.key) j.key = keyOf(j.url); });

    // chiavi registrate PRIMA di scaricare: se si annulla, i riquadri già salvati restano
    // rintracciabili (e cancellabili) invece di diventare orfani
    const db = await open();
    const prevKeys = existed
      ? (await req(db.transaction('areaKeys').objectStore('areaKeys').get(area.id) as IDBRequest<string[] | undefined>)) ?? []
      : [];
    {
      const t0 = db.transaction('areaKeys', 'readwrite');
      t0.objectStore('areaKeys').put([...new Set([...prevKeys, ...jobs.map((j) => j.key)])], area.id);
      await done(t0);
    }

    let doneN = 0, bytes = 0, failed = 0, idx = 0, quota = false;
    const total = jobs.length;
    onProgress(0, total);
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (idx < jobs.length) {
        if (ctrl.signal.aborted) throw new Error('cancelled');
        const j = jobs[idx++];
        try {
          // "Aggiorna": riscarica le mappe (cambiano), non il rilievo (non cambia)
          const reuse = isTile(j.key) && !(opts.refresh && j.key.startsWith('ofm/'));
          let buf = reuse ? await getBlob(j.key) : undefined;
          if (!buf) { buf = await fetchBuf(j.url, ctrl.signal); await putBlob(j.key, buf); }
          bytes += buf.byteLength;
        } catch (e: any) {
          if (ctrl.signal.aborted) throw new Error('cancelled');
          if (e?.name === 'QuotaExceededError') { quota = true; ctrl.abort(); throw new Error('quota'); }
          failed++; // es. riquadro di solo mare: si continua
        }
        doneN++;
        if (doneN % 10 === 0 || doneN === total) onProgress(doneN, total);
      }
    }));
    if (failed > total * 0.2) throw new Error(`Troppi riquadri non scaricati (${failed}). Controlla la connessione e riprova.`);

    const t = db.transaction('areaKeys', 'readwrite');
    t.objectStore('areaKeys').put(jobs.map((j) => j.key), area.id);
    await done(t);
    const full: Area = { ...area, bytes, count: total, updated: Date.now() };
    await saveArea(full);
    return full;
  })().catch(async (e: any) => {
    // zona nuova non completata: libera i riquadri non usati da altre zone
    if (!(await listAreas()).some((a) => a.id === area.id)) await deleteArea(area.id).catch(() => {});
    if (e?.message === 'quota' || e?.name === 'QuotaExceededError') throw new Error('Spazio esaurito sul telefono: elimina qualche zona offline o scegli un dettaglio minore.');
    throw e;
  });
  return { promise, cancel: () => ctrl.abort() };
}

/** Spazio occupato dalle zone (somma, i riquadri condivisi possono essere contati due volte). */
export async function totalBytes(): Promise<number> {
  return (await listAreas()).reduce((s, a) => s + a.bytes, 0);
}
