// Foto dell'uscita: propone le foto scattate durante la traccia (dall'inizio −15 min alla fine +15 min).
// - Android: le cerca direttamente nella galleria (plugin nativo TripPhotos, MediaStore per data di scatto).
// - Web/iPhone: il browser non può guardare nella galleria, quindi si scelgono le foto e l'app
//   preseleziona solo quelle con l'ora di scatto (EXIF) dentro l'uscita.
// Le foto scelte passano per la stessa procedura di "Aggiungi foto" (photos.ts).
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { TrackPoint } from './geo';
import { listPhotos } from './db';
import { importPhotos, openTrackPhotos, readExif, type PhotoInput } from './photos';
import './tripPhotos.css';

type Access = 'granted' | 'limited' | 'prompt' | 'denied';
interface Status { photos: Access; location: boolean }
interface NativePhoto { id: string; time: number; w: number; h: number; name: string; mime: string; thumb: string }
interface NativeFile { id: string; path?: string; lat?: number; lon?: number; gps?: boolean; converted?: boolean; error?: string }
interface TripPhotosPlugin {
  status(): Promise<Status>;
  request(): Promise<Status>;
  query(o: { from: number; to: number }): Promise<{ photos: NativePhoto[]; access: Access }>;
  load(o: { ids: string[] }): Promise<{ files: NativeFile[] }>;
  cleanup(): Promise<void>;
}
const TP = registerPlugin<TripPhotosPlugin>('TripPhotos');

interface Deps {
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
  toast: (m: string, ms?: number) => void;
  busy: (m: string | null) => void;
}
let D: Deps;

/** Margine prima della partenza e dopo l'arrivo. */
export const MARGIN = 15 * 60_000;
const native = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
const NO_ASK = 'treed.tripPhotos.noAsk';

/** Inizio e fine dell'uscita (ms), se la traccia ha gli orari. */
export function trackWindow(points: TrackPoint[]): { start: number; end: number } | null {
  let start = Infinity, end = -Infinity;
  for (const p of points) if (p.time != null && isFinite(p.time)) { start = Math.min(start, p.time); end = Math.max(end, p.time); }
  return end > start ? { start, end } : null;
}

const hm = (t: number) => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
function windowText(w: { start: number; end: number }) {
  const d = new Date(w.start);
  const today = new Date().toDateString() === d.toDateString();
  const day = today ? 'oggi' : `il ${d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })}`;
  return `${day} tra le ${hm(w.start - MARGIN)} e le ${hm(w.end + MARGIN)}`;
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ---------------- griglia di scelta ----------------
interface Item {
  key: string;
  time: number | null;
  thumb: string;
  inWindow: boolean;
  added: boolean;
  input: PhotoInput;
}

/** Chiavi delle foto già presenti nella traccia (origine e nome+secondo di scatto). */
async function addedKeys(trackId: string) {
  const set = new Set<string>();
  for (const p of await listPhotos(trackId)) {
    if (p.src) set.add(p.src);
    if (p.time != null) set.add(`${p.name}|${Math.round(p.time / 1000)}`);
  }
  return set;
}
const isAdded = (keys: Set<string>, src: string | undefined, name: string, time: number | null) =>
  (!!src && keys.has(src)) || (time != null && keys.has(`${name}|${Math.round(time / 1000)}`));

function addLabel(n: number) { return n ? `Aggiungi ${n} foto` : 'Nessuna foto scelta'; }

/** Mostra la griglia; ritorna le foto scelte o null (annullato), oppure 'more' (scegli altre foto). */
async function pickFromGrid(title: string, intro: string, items: Item[], extra?: { id: string; label: string }): Promise<Item[] | 'more' | null> {
  const cells = items.map((it, i) => {
    const cls = ['tp-cell', it.added ? 'added' : it.inWindow ? 'sel' : 'out'].join(' ');
    const label = it.added ? 'già aggiunta' : it.time != null ? hm(it.time) : 'ora ignota';
    const bg = it.thumb ? ` style="background-image:url('${it.thumb}')"` : '';
    return `<button type="button" class="${cls}" data-k="${i}"${bg}${it.added ? ' disabled' : ''} aria-label="Foto ${i + 1}, ${label}"><span class="tp-time">${label}</span></button>`;
  }).join('');
  const n = items.filter((it) => !it.added && it.inWindow).length;
  const buttons = [{ id: 'cancel', label: 'Annulla' }, ...(extra ? [extra] : []), { id: 'add', label: addLabel(n), cls: 'primary' }];
  const r = await D.dialog(`<h3>${title}</h3><p>${intro}</p><div class="tp-grid">${cells}</div>`, buttons);
  if (r.id === 'more') return 'more';
  if (r.id !== 'add') return null;
  const chosen = Array.from(r.box.querySelectorAll<HTMLElement>('.tp-cell.sel')).map((b) => items[Number(b.dataset.k)]);
  return chosen.length ? chosen : null;
}

// tocco su una miniatura: seleziona / deseleziona e aggiorna il pulsante
document.addEventListener('click', (e) => {
  const cell = (e.target as HTMLElement).closest<HTMLElement>('.tp-cell');
  if (!cell || cell.classList.contains('added')) return;
  cell.classList.toggle('sel');
  const box = cell.closest('.dialog-box');
  const btn = box?.querySelector<HTMLButtonElement>('[data-id=add]');
  if (box && btn) btn.textContent = addLabel(box.querySelectorAll('.tp-cell.sel').length);
});

// ---------------- Android: galleria ----------------
async function ensureAccess(interactive: boolean): Promise<Access> {
  let s = await TP.status();
  if (s.photos === 'prompt' && interactive) s = await TP.request();
  return s.photos;
}

async function nativeItems(trackId: string, w: { start: number; end: number }) {
  const r = await TP.query({ from: Math.round(w.start - MARGIN), to: Math.round(w.end + MARGIN) });
  const keys = await addedKeys(trackId);
  const items: Item[] = r.photos.map((p) => {
    const src = `ms:${p.id}`;
    return {
      key: src, time: p.time, thumb: p.thumb ? `data:image/jpeg;base64,${p.thumb}` : '', inWindow: true,
      added: isAdded(keys, src, p.name, p.time),
      input: {
        name: p.name || `foto-${p.id}.jpg`, src, fallbackTime: p.time,
        open: async () => {
          const f = (await TP.load({ ids: [p.id] })).files[0];
          if (!f?.path) throw new Error(f?.error ?? 'foto non leggibile');
          const res = await fetch(Capacitor.convertFileSrc(f.path));
          if (!res.ok) throw new Error(`lettura foto: ${res.status}`);
          const blob = await res.blob();
          // HEIC convertita in JPEG: le coordinate arrivano a parte; l'ora è quella della galleria
          const exif = f.converted ? { lat: f.lat ?? null, lon: f.lon ?? null, time: p.time } : undefined;
          return { blob, exif };
        },
      },
    };
  });
  return { items, access: r.access };
}

async function nativeFlow(trackId: string, points: TrackPoint[], w: { start: number; end: number }, pre?: Awaited<ReturnType<typeof nativeItems>>) {
  for (;;) {
    let found = pre;
    pre = undefined;
    if (!found) {
      const acc = await ensureAccess(true);
      if (acc === 'denied' || acc === 'prompt') {
        await D.dialog('<h3>Accesso alle foto negato</h3><p>Per cercare le foto dell\'uscita, consenti a TreeD l\'accesso alle foto in <b>Impostazioni › App › TreeD › Autorizzazioni › Foto e video</b>.<br>In alternativa usa <b>＋ Aggiungi foto</b> e sceglile a mano.</p>',
          [{ id: 'ok', label: 'OK', cls: 'primary' }]);
        return;
      }
      D.busy('Cerco le foto dell\'uscita…');
      try { found = await nativeItems(trackId, w); } finally { D.busy(null); }
    }
    const limited = found.access === 'limited';
    const more = limited ? { id: 'more', label: 'Altre foto…' } : undefined;
    const limitedNote = limited ? '<br><span class="tp-note">Hai concesso l\'accesso solo ad alcune foto: con “Altre foto…” puoi sceglierne altre.</span>' : '';
    if (!found.items.length) {
      const r = await D.dialog(`<h3>Nessuna foto trovata</h3><p>Nella galleria non ci sono foto scattate ${windowText(w)}.${limitedNote}</p>`,
        [...(more ? [more] : []), { id: 'ok', label: 'OK', cls: 'primary' }]);
      if (r.id === 'more') { await TP.request(); continue; }
      return;
    }
    const fresh = found.items.filter((i) => !i.added).length;
    const intro = `${found.items.length} foto scattate ${windowText(w)}${fresh < found.items.length ? ` (${found.items.length - fresh} già nel percorso)` : ''}. Tocca una foto per toglierla o rimetterla.${limitedNote}`;
    const chosen = await pickFromGrid('📷 Foto di questa uscita', intro, found.items, more);
    if (chosen === 'more') { await TP.request(); continue; }
    if (!chosen) return;
    try { await importPhotos(trackId, points, chosen.map((c) => c.input)); } finally { TP.cleanup().catch(() => {}); }
    return;
  }
}

// ---------------- Web / iPhone: scelta dei file ----------------
let picker: HTMLInputElement | null = null;
function pickFiles(): Promise<File[]> {
  if (!picker) {
    picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'image/*';
    picker.multiple = true;
    picker.hidden = true;
    document.body.append(picker);
  }
  const inp = picker;
  return new Promise((res) => {
    const done = () => { inp.removeEventListener('change', done); inp.removeEventListener('cancel', done); const f = Array.from(inp.files ?? []); inp.value = ''; res(f); };
    inp.addEventListener('change', done);
    inp.addEventListener('cancel', done);
    inp.click();
  });
}

async function webFlow(trackId: string, points: TrackPoint[], w: { start: number; end: number }) {
  const files = await pickFiles(); // aperto subito, dentro il tocco dell'utente
  if (!files.length) return;
  const keys = await addedKeys(trackId);
  const items: Item[] = [];
  D.busy('Leggo l\'ora di scatto delle foto…');
  try {
    for (const f of files) {
      const exif = await readExif(f).catch(() => ({ lat: null, lon: null, time: null }));
      const t = exif.time;
      items.push({
        key: `${f.name}|${f.size}`, time: t, thumb: URL.createObjectURL(f),
        inWindow: t != null && t >= w.start - MARGIN && t <= w.end + MARGIN,
        added: isAdded(keys, undefined, f.name, t),
        input: { blob: f, name: f.name, exif },
      });
    }
  } finally { D.busy(null); }
  items.sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity));
  try {
    const inside = items.filter((i) => i.inWindow && !i.added).length;
    const added = items.filter((i) => i.added).length;
    const others = items.length - inside - added;
    const intro = `Da qui l'app non può guardare nella galleria: tra le ${items.length} foto scelte `
      + (inside ? `ho preselezionato ${inside === 1 ? 'l\'unica scattata' : `le ${inside} scattate`} ${windowText(w)}.` : `nessuna nuova è stata scattata ${windowText(w)}.`)
      + (added ? ` ${added === 1 ? 'Una è già' : `${added} sono già`} nel percorso.` : '')
      + (others ? ` ${others === 1 ? 'Quella fuori orario (o senza data) non è selezionata: toccala' : `Le ${others} fuori orario (o senza data) non sono selezionate: toccale`} se vuoi aggiunger${others === 1 ? 'la' : 'le'} lo stesso.` : '');
    const chosen = await pickFromGrid('📷 Foto di questa uscita', intro, items);
    if (chosen && chosen !== 'more') await importPhotos(trackId, points, chosen.map((c) => c.input));
  } finally {
    items.forEach((i) => URL.revokeObjectURL(i.thumb));
  }
}

// ---------------- punti d'ingresso ----------------
async function choose(trackId: string, points: TrackPoint[]) {
  const w = trackWindow(points);
  if (!w) {
    await D.dialog('<h3>Traccia senza orari</h3><p>Questa traccia non ha l\'ora dei punti (es. un percorso pianificato), quindi non si possono trovare le foto scattate durante l\'uscita. Usa <b>＋ Aggiungi foto</b> per sceglierle a mano.</p>',
      [{ id: 'ok', label: 'OK', cls: 'primary' }]);
    return;
  }
  try {
    if (native()) await nativeFlow(trackId, points, w);
    else await webFlow(trackId, points, w);
  } catch (e: any) {
    D.busy(null);
    D.toast(`Errore: ${e?.message ?? e}`);
  }
}

/** Aggiorna il pulsante del dettaglio per la traccia aperta (disattivato se la traccia non ha orari). */
export function updateTripPhotosButton(points: TrackPoint[]) {
  const b = document.getElementById('btnTripPhotos');
  if (!b) return;
  const ok = !!trackWindow(points);
  b.setAttribute('aria-disabled', String(!ok));
  b.innerHTML = ok ? '📷 Foto di questa uscita' : '📷 Foto di questa uscita<small>(traccia senza orari)</small>';
}

/**
 * Dopo aver salvato una registrazione o importato una traccia: se nella galleria ci sono foto scattate
 * durante l'uscita, lo propone (una volta). Solo Android: sul web non si può sapere senza far scegliere i file.
 */
export async function offerTripPhotos(trackId: string, points: TrackPoint[]) {
  try {
    const w = trackWindow(points);
    if (!w || !native()) return;
    let acc = await ensureAccess(false);
    if (acc === 'denied') return;
    if (acc === 'prompt') {
      if (localStorage.getItem(NO_ASK)) return;
      const r = await D.dialog('<h3>📷 Aggiungo le foto dell\'uscita?</h3><p>TreeD può cercare nella galleria le foto scattate durante questa uscita e metterle sulla traccia. Serve il permesso di accesso alle foto (restano sul telefono).</p>',
        [{ id: 'never', label: 'Non chiedere più' }, { id: 'no', label: 'Non ora' }, { id: 'yes', label: 'Cerca', cls: 'primary' }]);
      if (r.id === 'never') localStorage.setItem(NO_ASK, '1');
      if (r.id !== 'yes') return;
      acc = await ensureAccess(true);
      if (acc !== 'granted' && acc !== 'limited') return;
    }
    const found = await nativeItems(trackId, w);
    const n = found.items.filter((i) => !i.added).length;
    if (!n) return;
    const r = await D.dialog(`<h3>📷 Foto dell'uscita</h3><p>Ho trovato ${n === 1 ? 'una foto scattata' : `${n} foto scattate`} durante l'uscita: vuoi sceglier${n === 1 ? 'la' : 'le'}?</p>`,
      [{ id: 'no', label: 'No, grazie' }, { id: 'yes', label: 'Scegli', cls: 'primary' }]);
    if (r.id === 'yes') await nativeFlow(trackId, points, w, found);
  } catch (e) {
    console.warn('foto dell\'uscita', e);
  }
}

export function initTripPhotos(deps: Deps) {
  D = deps;
  document.getElementById('btnTripPhotos')?.addEventListener('click', () => {
    const t = openTrackPhotos();
    if (t) void choose(t.trackId, t.points);
  });
}
