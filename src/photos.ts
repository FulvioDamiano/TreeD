// Foto del percorso: si scelgono dalla galleria e si posizionano sulla traccia
// 1) con le coordinate GPS della foto (dati EXIF), se ci sono e sono vicine alla traccia;
// 2) altrimenti con l'ora di scatto confrontata con gli orari dei punti registrati;
// 3) altrimenti restano "da posizionare" e si mettono a mano toccando la traccia.
// Le foto vengono ridimensionate (lato lungo 1600 px) e restano solo su questo dispositivo.
import type * as maplibregl from 'maplibre-gl';
import { Marker } from 'maplibre-gl';
import { cumulative, dist, fmtDist, type TrackPoint } from './geo';
import { deletePhoto, listPhotos, putPhoto } from './db';
import { safeName } from './files';

export interface Photo {
  id: string;
  trackId: string;
  lat: number | null;
  lon: number | null;
  /** Ora di scatto (ms), se nota. */
  time: number | null;
  how: 'gps' | 'time' | 'manual' | null;
  w: number;
  h: number;
  blob: Blob;
  thumb: Blob;
  name: string;
  added: number;
  /** Origine (es. "ms:123" = foto della galleria Android), per riconoscere le foto già aggiunte. */
  src?: string;
}

/** Foto da aggiungere: un file scelto oppure un'immagine con dati già noti (es. dalla galleria del telefono). */
export interface PhotoInput {
  /** L'immagine, oppure `open` per caricarla solo al momento (evita di tenere in memoria tutte le foto insieme). */
  blob?: Blob;
  open?: () => Promise<{ blob: Blob; exif?: PhotoInput['exif'] }>;
  name: string;
  src?: string;
  /** Dati EXIF già letti (se mancano si leggono dal file). */
  exif?: { lat: number | null; lon: number | null; time: number | null };
  /** Ora da usare se il file non ne riporta una (es. DATE_TAKEN della galleria). */
  fallbackTime?: number | null;
}

interface Deps {
  map: maplibregl.Map;
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
  toast: (m: string, ms?: number) => void;
  busy: (m: string | null) => void;
  share: (filename: string, blob: Blob, title: string) => Promise<string>;
}

let D: Deps;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------------- lettura e posizionamento ----------------
/** "2026:12:05 10:31:22" (+ "+01:00") → ms. Senza fuso si assume l'ora locale del telefono. */
function exifTime(raw: unknown, offset: unknown): number | null {
  if (raw instanceof Date) return isNaN(+raw) ? null : +raw;
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  if (typeof offset === 'string' && /^[+-]\d{2}:\d{2}$/.test(offset)) {
    const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${offset}`);
    return isNaN(t) ? null : t;
  }
  return +new Date(y, mo - 1, d, h, mi, s);
}

export async function readExif(file: Blob): Promise<{ lat: number | null; lon: number | null; time: number | null }> {
  let lat: number | null = null, lon: number | null = null, time: number | null = null;
  const exifr = (await import('exifr')).default; // caricato solo quando si aggiungono foto
  try {
    const g = await exifr.gps(file);
    if (g && isFinite(g.latitude) && isFinite(g.longitude) && (g.latitude !== 0 || g.longitude !== 0)) { lat = g.latitude; lon = g.longitude; }
  } catch { /* nessun GPS */ }
  try {
    const t = await exifr.parse(file, { pick: ['DateTimeOriginal', 'CreateDate', 'OffsetTimeOriginal', 'OffsetTime'], reviveValues: false });
    if (t) time = exifTime(t.DateTimeOriginal ?? t.CreateDate, t.OffsetTimeOriginal ?? t.OffsetTime);
  } catch { /* nessuna data */ }
  return { lat, lon, time };
}

/** Punto più vicino della traccia: indice e distanza (m). */
export function nearestOnTrack(points: TrackPoint[], p: { lat: number; lon: number }): { i: number; d: number } {
  let i = 0, d = Infinity;
  for (let k = 0; k < points.length; k++) {
    const x = dist(points[k], p);
    if (x < d) { d = x; i = k; }
  }
  return { i, d };
}

/** Posizione sulla traccia all'ora t (interpolata), se t cade nell'escursione (±20 min). */
function positionAtTime(points: TrackPoint[], t: number): { lat: number; lon: number } | null {
  const timed = points.filter((p) => p.time != null);
  if (timed.length < 2) return null;
  const t0 = timed[0].time!, t1 = timed[timed.length - 1].time!;
  const M = 20 * 60_000;
  if (t < t0 - M || t > t1 + M) return null;
  if (t <= t0) return timed[0];
  if (t >= t1) return timed[timed.length - 1];
  let lo = 0, hi = timed.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (timed[m].time! <= t) lo = m; else hi = m; }
  const a = timed[lo], b = timed[hi];
  const f = (t - a.time!) / Math.max(1, b.time! - a.time!);
  return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
}

async function decode(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }
}

function toJpeg(src: CanvasImageSource, sw: number, sh: number, w: number, h: number, sx = 0, sy = 0, q = 0.85): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('jpeg'))), 'image/jpeg', q));
}

async function shrink(file: Blob) {
  const img = await decode(file);
  const W = 'naturalWidth' in img ? img.naturalWidth : img.width;
  const H = 'naturalHeight' in img ? img.naturalHeight : img.height;
  if (!W || !H) throw new Error('immagine vuota');
  const k = Math.min(1, 1600 / Math.max(W, H));
  const w = Math.round(W * k), h = Math.round(H * k);
  const blob = await toJpeg(img, W, H, w, h);
  const side = Math.min(W, H);
  const thumb = await toJpeg(img, side, side, 160, 160, (W - side) / 2, (H - side) / 2, 0.8);
  if ('close' in img) img.close();
  return { blob, thumb, w, h };
}

/** Aggiunge le foto scelte alla traccia. Ritorna il riepilogo. */
export async function addPhotos(trackId: string, points: TrackPoint[], files: (File | PhotoInput)[], onProgress: (i: number, n: number) => void) {
  const res = { gps: 0, time: 0, none: 0, failed: 0 };
  for (let i = 0; i < files.length; i++) {
    onProgress(i, files.length);
    const it = files[i];
    const f: PhotoInput = it instanceof Blob ? { blob: it, name: it.name } : it;
    try {
      let blob = f.blob, exif = f.exif;
      if (!blob) { const o = await f.open!(); blob = o.blob; exif ??= o.exif; }
      const ex = { ...(exif ?? await readExif(blob)) };
      if (ex.time == null && f.fallbackTime != null) ex.time = f.fallbackTime;
      let lat: number | null = null, lon: number | null = null, how: Photo['how'] = null;
      const timePos = ex.time != null ? positionAtTime(points, ex.time) : null;
      if (ex.lat != null && ex.lon != null && nearestOnTrack(points, { lat: ex.lat, lon: ex.lon }).d < 1500) {
        lat = ex.lat; lon = ex.lon; how = 'gps'; res.gps++;
      } else if (timePos) {
        lat = timePos.lat; lon = timePos.lon; how = 'time'; res.time++;
      } else res.none++;
      const s = await shrink(blob);
      await putPhoto({
        id: crypto.randomUUID(), trackId, lat, lon, time: ex.time, how, w: s.w, h: s.h, blob: s.blob, thumb: s.thumb,
        name: f.name, added: Date.now(), ...(f.src ? { src: f.src } : {}),
      });
    } catch (e) {
      console.warn('foto', f.name, e);
      res.failed++;
    }
  }
  return res;
}

// ---------------- scheda, mappa e visore ----------------
let cur: { trackId: string; points: TrackPoint[]; cum: number[]; photos: Photo[]; urls: string[]; markers: Marker[] } | null = null;
let viewIdx = 0;
let placing: Photo | null = null;

const along = (p: Photo) => {
  if (!cur || p.lat == null || p.lon == null) return Infinity;
  return cur.cum[nearestOnTrack(cur.points, { lat: p.lat, lon: p.lon }).i];
};

function release() {
  if (!cur) return;
  cur.markers.forEach((m) => m.remove());
  cur.urls.forEach((u) => URL.revokeObjectURL(u));
  cur.markers = []; cur.urls = [];
}

/** Mostra le foto della traccia aperta (striscia nel pannello e segnaposti sulla mappa). */
export async function showTrackPhotos(trackId: string, points: TrackPoint[]) {
  release();
  const cum = cumulative(points);
  cur = { trackId, points, cum, photos: [], urls: [], markers: [] };
  const list = await listPhotos(trackId);
  if (cur?.trackId !== trackId) return;
  const key = new Map(list.map((p) => [p.id, along(p)]));
  cur.photos = list.sort((a, b) => key.get(a.id)! - key.get(b.id)! || (a.time ?? a.added) - (b.time ?? b.added));
  render();
}

export function hideTrackPhotos() {
  release();
  cur = null;
  placing = null;
  closeViewer();
}

function render() {
  if (!cur) return;
  release();
  const strip = $('dPhotos');
  const tiles = cur.photos.map((p, i) => {
    const u = URL.createObjectURL(p.thumb);
    cur!.urls.push(u);
    return `<button class="ph" data-i="${i}" style="background-image:url(${u})" aria-label="Foto ${i + 1}">${p.lat == null ? '<em>?</em>' : ''}</button>`;
  });
  strip.innerHTML = `<label class="ph ph-add" for="filePhotos">＋<small>${cur.photos.length ? 'Foto' : 'Aggiungi foto'}</small></label>` + tiles.join('');
  cur.photos.forEach((p, i) => {
    if (p.lat == null || p.lon == null) return;
    const el = document.createElement('button');
    el.className = 'photo-marker';
    el.style.backgroundImage = `url(${cur!.urls[i]})`;
    el.setAttribute('aria-label', `Foto ${i + 1}`);
    el.addEventListener('click', (e) => { e.stopPropagation(); openViewer(i); });
    cur!.markers.push(new Marker({ element: el, anchor: 'bottom' }).setLngLat([p.lon, p.lat]).addTo(D.map));
  });
}

let fullUrl: string | null = null;
function openViewer(i: number) {
  if (!cur || !cur.photos.length) return;
  viewIdx = (i + cur.photos.length) % cur.photos.length;
  const p = cur.photos[viewIdx];
  if (fullUrl) URL.revokeObjectURL(fullUrl);
  fullUrl = URL.createObjectURL(p.blob);
  $<HTMLImageElement>('pvImg').src = fullUrl;
  $('pvCount').textContent = `${viewIdx + 1} / ${cur.photos.length}`;
  const bits: string[] = [];
  if (p.time != null) bits.push(new Date(p.time).toLocaleString('it-IT', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }));
  const a = along(p);
  if (isFinite(a)) bits.push(`a ${fmtDist(a)} dalla partenza`);
  if (p.lat == null) bits.push('⚠️ senza posizione: tocca “Posiziona”');
  else if (p.how === 'time') bits.push('posizione dall\'ora di scatto');
  $('pvInfo').textContent = bits.join(' · ');
  $('pvPrev').classList.toggle('hidden', cur.photos.length < 2);
  $('pvNext').classList.toggle('hidden', cur.photos.length < 2);
  $('photoViewer').classList.remove('hidden');
}
function closeViewer() {
  $('photoViewer')?.classList.add('hidden');
  if (fullUrl) { URL.revokeObjectURL(fullUrl); fullUrl = null; }
}

/** La traccia aperta nel dettaglio (se c'è). */
export function openTrackPhotos(): { trackId: string; points: TrackPoint[] } | null {
  return cur ? { trackId: cur.trackId, points: cur.points } : null;
}

/** Aggiunge le foto alla traccia mostrando l'avanzamento e il riepilogo; aggiorna la striscia se la traccia è aperta. */
export async function importPhotos(trackId: string, points: TrackPoint[], files: (File | PhotoInput)[]) {
  try {
    const r = await addPhotos(trackId, points, files, (i, n) => D.busy(`Aggiungo le foto… ${i + 1} di ${n}`));
    D.busy(null);
    if (cur?.trackId === trackId) await showTrackPhotos(trackId, points);
    const lines = [
      r.gps ? `${r.gps} ${r.gps === 1 ? 'posizionata' : 'posizionate'} con il GPS della foto` : '',
      r.time ? `${r.time} ${r.time === 1 ? 'posizionata' : 'posizionate'} con l'ora di scatto` : '',
      r.none ? `<b>${r.none} senza posizione</b>: ${r.none === 1 ? 'aprila' : 'aprile'} e tocca “📍 Posiziona” (o ${r.none === 1 ? 'toglila' : 'toglile'} se non c'entra${r.none === 1 ? '' : 'no'})` : '',
      r.failed ? `${r.failed} non ${r.failed === 1 ? 'letta' : 'lette'} (formato non supportato)` : '',
    ].filter(Boolean);
    if (r.none || r.failed) await D.dialog(`<h3>Foto aggiunte</h3><p>${lines.join('<br>')}</p>`, [{ id: 'ok', label: 'OK', cls: 'primary' }]);
    else D.toast(r.gps + r.time === 1 ? 'Foto aggiunta' : `${r.gps + r.time} foto aggiunte`);
  } catch (err: any) {
    D.busy(null);
    D.toast(`Errore: ${err?.message ?? err}`);
  }
}

export function initPhotos(deps: Deps) {
  D = deps;
  $('dPhotos').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('.ph[data-i]');
    if (b) openViewer(Number(b.dataset.i));
  });
  $<HTMLInputElement>('filePhotos').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length || !cur) return;
    await importPhotos(cur.trackId, cur.points, files);
  });

  $('pvClose').addEventListener('click', () => {
    const p = cur?.photos[viewIdx];
    closeViewer();
    if (p?.lat != null && p.lon != null) D.map.easeTo({ center: [p.lon, p.lat], zoom: Math.max(D.map.getZoom(), 15), duration: 800 });
  });
  $('pvPrev').addEventListener('click', () => openViewer(viewIdx - 1));
  $('pvNext').addEventListener('click', () => openViewer(viewIdx + 1));
  document.addEventListener('keydown', (e) => {
    if ($('photoViewer').classList.contains('hidden')) return;
    if (e.key === 'ArrowLeft') openViewer(viewIdx - 1);
    if (e.key === 'ArrowRight') openViewer(viewIdx + 1);
    if (e.key === 'Escape') closeViewer();
  });
  // scorrimento a sinistra/destra
  let x0: number | null = null;
  const img = $('pvImg');
  img.addEventListener('pointerdown', (e) => { x0 = e.clientX; });
  img.addEventListener('pointerup', (e) => {
    if (x0 == null) return;
    const dx = e.clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 50) openViewer(viewIdx + (dx < 0 ? 1 : -1));
  });

  $('pvShare').addEventListener('click', async () => {
    const p = cur?.photos[viewIdx];
    if (!p) return;
    const where = await D.share(`${safeName(p.name.replace(/\.\w+$/, ''))}.jpg`, p.blob, p.name);
    if (where) D.toast(where);
  });
  $('pvDelete').addEventListener('click', async () => {
    const p = cur?.photos[viewIdx];
    if (!p || !cur) return;
    const r = await D.dialog('<h3>Togliere questa foto dal percorso?</h3><p>La foto originale nella galleria non viene toccata.</p>',
      [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Togli', cls: 'danger' }]);
    if (r.id !== 'yes') return;
    await deletePhoto(p.id);
    cur.photos.splice(viewIdx, 1);
    render();
    if (cur.photos.length) openViewer(Math.min(viewIdx, cur.photos.length - 1)); else closeViewer();
  });
  $('pvPlace').addEventListener('click', () => {
    const p = cur?.photos[viewIdx];
    if (!p) return;
    closeViewer();
    placing = p;
    D.toast('Tocca sulla traccia il punto in cui hai scattato la foto', 6000);
  });
  D.map.on('click', async (e) => {
    if (!placing || !cur) return;
    const p = placing;
    placing = null;
    const n = nearestOnTrack(cur.points, { lat: e.lngLat.lat, lon: e.lngLat.lng });
    const q = n.d < 300 ? cur.points[n.i] : { lat: e.lngLat.lat, lon: e.lngLat.lng };
    p.lat = q.lat; p.lon = q.lon; p.how = 'manual';
    await putPhoto(p);
    await showTrackPhotos(cur.trackId, cur.points);
    D.toast('Foto posizionata');
  });
}

// ---------------- per anteprima 3D e video ----------------
export interface VideoPhoto { img: ImageBitmap | HTMLImageElement; progress: number }

/** Foto da mostrare nel volo 3D: solo quelle vicine alla traccia, al massimo `max` (scelte in modo uniforme). */
export async function photosForFlyover(trackId: string, points: TrackPoint[], max = 15): Promise<VideoPhoto[]> {
  const list = await listPhotos(trackId);
  if (!list.length) return [];
  const cum = cumulative(points);
  const total = cum[cum.length - 1] || 1;
  let items = list.flatMap((p) => {
    if (p.lat == null || p.lon == null) return [];
    const n = nearestOnTrack(points, { lat: p.lat, lon: p.lon });
    return n.d > 400 ? [] : [{ p, progress: Math.min(0.995, Math.max(0.005, cum[n.i] / total)) }];
  }).sort((a, b) => a.progress - b.progress || (a.p.time ?? 0) - (b.p.time ?? 0));
  if (items.length > max) items = Array.from({ length: max }, (_, k) => items[Math.round((k * (items.length - 1)) / (max - 1))]);
  const out: VideoPhoto[] = [];
  for (const it of items) {
    try { out.push({ img: await decode(it.p.blob), progress: it.progress }); } catch { /* ignora */ }
  }
  return out;
}
