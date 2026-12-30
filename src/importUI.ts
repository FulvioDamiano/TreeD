// Importazione tracce: dal selettore file (anche più file insieme), da "Apri con TreeD"
// e dal menu Condividi di Android, più la guida "Come prendere le tracce dal Garmin".
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { ACT, guessActivity, type Activity } from './activity';
import { listTracks } from './db';
import { fmtDate, fmtDist, cumulative, type TrackPoint } from './geo';
import { parseTrackFile, type ImportedTrack } from './importers';

export const GARMIN_URL = 'https://connect.garmin.com/modern/activities';

interface IncomingFile { name: string; data?: string; error?: string }
interface IncomingFilesPlugin {
  addListener(ev: 'files', cb: (d: { files: IncomingFile[] }) => void): Promise<PluginListenerHandle>;
  openUrl(o: { url: string }): Promise<void>;
}
const IncomingFiles = registerPlugin<IncomingFilesPlugin>('IncomingFiles');

type Dialog = (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
export interface ImportDeps {
  dialog: Dialog;
  toast: (msg: string, ms?: number) => void;
  escapeHtml: (s: string) => string;
  busy: (msg: string | null) => void;
  /** Finestra "nome + attività" già usata al salvataggio (name vuoto = nome automatico). */
  askTrackInfo: (title: string, points: TrackPoint[], when: number, cur?: { name: string; activity: Activity }) => Promise<{ name: string; activity: Activity } | null>;
  storeTrack: (name: string, points: TrackPoint[], source: 'rec' | 'gpx', activity: Activity) => Promise<string>;
  openTrack: (id: string) => void;
  showList: () => void;
}

let deps: ImportDeps;

/** Apre un indirizzo nel browser esterno (nell'app Android il WebView non deve navigare via). */
export async function openExternal(url: string) {
  if (Capacitor.isNativePlatform()) {
    try { await IncomingFiles.openUrl({ url }); return; } catch { /* plugin assente: ripiega */ }
  }
  window.open(url, '_blank', 'noopener');
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function initImport(d: ImportDeps) {
  deps = d;
  const input = document.getElementById('fileGpx') as HTMLInputElement;
  input.addEventListener('change', async () => {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    await importFiles(await Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))));
  });
  document.getElementById('btnGarminHelp')?.addEventListener('click', () => garminHelp());

  if (Capacitor.isNativePlatform()) {
    IncomingFiles.addListener('files', async ({ files }) => {
      const ok = files.filter((f) => f.data != null).map((f) => ({ name: f.name, bytes: b64ToBytes(f.data!) }));
      const bad = files.filter((f) => f.data == null);
      if (bad.length) d.toast(`Non riesco a leggere ${bad.map((f) => f.name).join(', ')}`, 5000);
      if (ok.length) await importFiles(ok);
    }).catch((e) => console.warn('IncomingFiles', e));
  }
}

const autoName = (a: Activity, when: number) => `${ACT[a].name} ${fmtDate(when)}`;
const startOf = (t: ImportedTrack) => t.points[0].time ?? Date.now();
const lengthOf = (pts: TrackPoint[]) => cumulative(pts)[pts.length - 1] ?? 0;

/** Importa uno o più file: una traccia → finestra nome/attività; più tracce → conferma unica. */
export async function importFiles(files: { name: string; bytes: Uint8Array }[]) {
  const { dialog, toast, escapeHtml, busy } = deps;
  const tracks: ImportedTrack[] = [];
  const errors: string[] = [];
  busy('Leggo le tracce…');
  try {
    for (const f of files) {
      try { tracks.push(...(await parseTrackFile(f.name, f.bytes))); }
      catch (e: any) { errors.push(String(e?.message ?? e)); }
    }
  } finally { busy(null); }

  if (!tracks.length) {
    await dialog(`<h3>Nessuna traccia importata</h3><p>${errors.map(escapeHtml).join('<br>') || 'File vuoto'}</p>`, [
      { id: 'help', label: 'Aiuto Garmin' }, { id: 'ok', label: 'OK', cls: 'primary' },
    ]).then((r) => { if (r.id === 'help') garminHelp(); });
    return;
  }

  // già presenti? (stessa partenza: es. lo stesso FIT importato due volte)
  const existing = await listTracks();
  const dupOf = (t: ImportedTrack) => t.points[0].time != null ? existing.find((m) => Math.abs(m.created - t.points[0].time!) < 2000) : undefined;

  if (tracks.length === 1) {
    const t = tracks[0];
    const dup = dupOf(t);
    if (dup) {
      const r = await dialog(`<h3>Traccia già presente</h3><p>“${escapeHtml(dup.name)}” parte alla stessa ora. Importarla di nuovo?</p>`, [
        { id: 'open', label: 'Apri quella' }, { id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Importa', cls: 'primary' },
      ]);
      if (r.id === 'open') return deps.openTrack(dup.id);
      if (r.id !== 'yes') return;
    }
    const act = t.activity ?? guessActivity(t.points);
    const info = await deps.askTrackInfo('Importa traccia', t.points, startOf(t), { name: t.name, activity: act });
    if (!info) return;
    let id: string;
    try { id = await deps.storeTrack(info.name, t.points, 'gpx', info.activity); }
    catch (e: any) { toast(`Errore nel salvataggio: ${e?.message ?? e}`, 6000); return; }
    if (errors.length) toast(`Alcuni file non sono stati letti: ${errors.join('; ')}`, 6000);
    deps.openTrack(id);
    return;
  }

  // più tracce: elenco con attività riconosciuta, i doppioni deselezionati
  const rows = tracks.map((t, i) => {
    const act = t.activity ?? guessActivity(t.points);
    const dup = dupOf(t);
    return { t, act, dup, i };
  });
  const r = await dialog(`<h3>Importa ${tracks.length} tracce</h3>
    <div class="opts import-list">${rows.map(({ t, act, dup, i }) => `<label><input type="checkbox" data-i="${i}" ${dup ? '' : 'checked'} />
      <span>${ACT[act].icon} ${escapeHtml(t.name || autoName(act, startOf(t)))}<br><small class="muted">${fmtDate(startOf(t))} · ${fmtDist(lengthOf(t.points))}${dup ? ' · già presente' : ''}</small></span></label>`).join('')}</div>
    ${errors.length ? `<p>Non letti: ${errors.map(escapeHtml).join('<br>')}</p>` : ''}
    <p>Attività e nome si possono cambiare dopo con ✎.</p>`,
    [{ id: 'cancel', label: 'Annulla' }, { id: 'ok', label: 'Importa', cls: 'primary' }]);
  if (r.id !== 'ok') return;
  const chosen = rows.filter(({ i }) => (r.box.querySelector(`input[data-i="${i}"]`) as HTMLInputElement | null)?.checked);
  let n = 0;
  for (const { t, act } of chosen) {
    try { await deps.storeTrack(t.name || autoName(act, startOf(t)), t.points, 'gpx', act); n++; }
    catch (e: any) { errors.push(`${t.file}: ${e?.message ?? e}`); }
  }
  deps.showList();
  toast(n ? `Importate ${n} tracce` : 'Nessuna traccia importata', 4000);
}

/** Guida: come esportare le attività da Garmin Connect e portarle in TreeD. */
export async function garminHelp() {
  const android = Capacitor.getPlatform() === 'android';
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const last = android
    ? 'A download finito tocca la notifica (o apri il file da <b>Download</b>) e scegli <b>Apri con TreeD</b>. In alternativa: <b>Condividi → TreeD</b>, oppure qui <b>⬆ Importa traccia</b>.'
    : ios
      ? 'Safari salva il file in <b>File → Download</b>: torna in TreeD, tocca <b>⬆ Importa traccia</b> e sceglilo da lì.'
      : 'Torna in TreeD, tocca <b>⬆ Importa traccia</b> e scegli il file scaricato. Puoi selezionarne più di uno insieme.';
  const r = await deps.dialog(`<h3>⌚ Tracce dal Garmin</h3>
    <ol class="help-steps">
      <li>Sincronizza l'orologio con l'app <b>Garmin Connect</b> come al solito (l'app però non permette di esportare).</li>
      <li>Apri <b>connect.garmin.com</b> nel browser del telefono o del PC e accedi con il tuo account Garmin.</li>
      <li>Apri l'attività, tocca l'ingranaggio <b>⚙</b> in alto a destra e scegli <b>Esporta originale</b> (file .zip con il .fit: TreeD riconosce anche lo sport) oppure <b>Esporta in GPX</b>.</li>
      <li>${last}</li>
    </ol>
    <p class="help-note">Se nel browser del telefono non vedi l'ingranaggio, attiva “Sito desktop” dal menu del browser. Vanno bene anche i file .fit, .tcx e .gpx di altri orologi e app.</p>`,
    [{ id: 'close', label: 'Chiudi' }, { id: 'open', label: 'Apri Garmin Connect', cls: 'primary' }]);
  if (r.id === 'open') await openExternal(GARMIN_URL);
}
