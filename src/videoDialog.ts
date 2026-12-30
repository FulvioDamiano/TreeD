// Finestra "Crea video 3D", semplice: un pulsante grande con scelte predefinite buone,
// tre scelte a pillole (formato, durata, musica) e il resto in "Altre opzioni", chiuso.
// Le ultime scelte restano salvate (localStorage; il brano in IndexedDB).
import { getState, setState } from './db';
import { CAM_DISTANCE, type CamDistance } from './flyover';

export interface VideoChoices {
  orientation: 'portrait' | 'landscape';
  speed: number;
  cam: CamDistance;
  title: string;
  photos: boolean;
  stats: boolean;
  music: Blob | null;
}

interface Saved { ori: 'portrait' | 'landscape'; spd: number; cam: CamDistance; photos: boolean; stats: boolean; music: boolean }
const KEY = 'videoOpts';
const MUSIC_KEY = 'videoMusic';
const DEF: Saved = { ori: 'portrait', spd: 1.7, cam: 'mid', photos: true, stats: true, music: false };
const FAST = 1.7; // "Corta": il volo va più veloce

function loadSaved(): Saved {
  try {
    const s = { ...DEF, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') } as Saved;
    if (!(s.cam in CAM_DISTANCE)) s.cam = 'mid';
    if (s.spd !== 1 && s.spd !== FAST) s.spd = FAST;
    return s;
  } catch { return DEF; }
}

type Dialog = (html: string, buttons: { id: string; label: string; cls?: string }[], onOpen?: (box: HTMLElement) => void) => Promise<{ id: string; box: HTMLElement }>;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export async function askVideoOptions(dialog: Dialog, title: string, photoCount: number): Promise<VideoChoices | null> {
  const s = loadSaved();
  let music = await getState<{ name: string; blob: Blob }>(MUSIC_KEY).catch(() => undefined);
  const st = { ori: s.ori, spd: s.spd, music: s.music && !!music, cam: s.cam };

  const pills = (key: string, opts: [string, string][], cur: string) =>
    `<div class="seg pills" data-k="${key}">${opts.map(([v, l]) =>
      `<button type="button" data-v="${v}" class="${v === cur ? 'active' : ''}">${l}</button>`).join('')}</div>`;
  const musicNote = () => music ? `🎵 ${esc(music.name)}` : 'Scegli un brano dal telefono (MP3, M4A)';

  const wire = (box: HTMLElement) => {
    const fileIn = box.querySelector('#vMusicFile') as HTMLInputElement;
    const setPill = (k: string, v: string) =>
      box.querySelectorAll<HTMLButtonElement>(`[data-k="${k}"] [data-v]`).forEach((x) => x.classList.toggle('active', x.dataset.v === v));
    const paintMusic = () => {
      setPill('music', st.music ? 'on' : 'off');
      (box.querySelector('#vMusicName') as HTMLElement).textContent = musicNote();
      box.querySelector('#vMusicRow')!.classList.toggle('hidden', !st.music);
    };
    box.querySelectorAll<HTMLElement>('[data-k]').forEach((g) => g.querySelectorAll<HTMLButtonElement>('[data-v]').forEach((b) =>
      b.addEventListener('click', () => {
        const k = g.dataset.k!, v = b.dataset.v!;
        if (k === 'ori') st.ori = v as Saved['ori'];
        if (k === 'spd') st.spd = parseFloat(v);
        if (k === 'cam') st.cam = v as CamDistance;
        if (k === 'music') {
          st.music = v === 'on';
          if (st.music && !music) fileIn.click(); // nessun brano ancora: sceglilo subito
          paintMusic();
          return;
        }
        setPill(k, v);
      })));
    box.querySelector('#vMusicPick')!.addEventListener('click', () => fileIn.click());
    fileIn.addEventListener('change', () => {
      const f = fileIn.files?.[0];
      if (!f) return;
      music = { name: f.name, blob: f };
      st.music = true;
      paintMusic();
    });
    paintMusic();
  };

  const p = dialog(`
    <h3>🎬 Crea video 3D</h3>
    <div class="video-simple">
      <div class="opt-title">Formato</div>
      ${pills('ori', [['portrait', '📱 Verticale'], ['landscape', '🖥 Orizzontale']], st.ori)}
      <div class="opt-title">Durata</div>
      ${pills('spd', [[String(FAST), 'Corta'], ['1', 'Normale']], String(st.spd))}
      <div class="opt-title">Musica</div>
      ${pills('music', [['off', 'No'], ['on', 'Sì']], st.music ? 'on' : 'off')}
      <div id="vMusicRow" class="video-music hidden"><span id="vMusicName"></span>
        <button type="button" id="vMusicPick" class="btn ghost small">Cambia</button>
        <input type="file" id="vMusicFile" accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg" hidden /></div>
      <details class="more-opts">
        <summary>Altre opzioni</summary>
        <div class="opts video-opts">
          <div class="opt-title">Titolo nel video</div>
          <input type="text" id="vTitle" value="${esc(title)}" maxlength="80" />
          <div class="opt-title">Telecamera</div>
          ${pills('cam', [['near', 'Vicina'], ['mid', 'Media'], ['far', 'Lontana']], st.cam)}
          <label><input type="checkbox" id="vStats" ${s.stats ? 'checked' : ''} /> Numeri e profilo altimetrico</label>
          ${photoCount ? `<label><input type="checkbox" id="vPhotos" ${s.photos ? 'checked' : ''} /> Foto del percorso (${photoCount})</label>` : ''}
        </div>
      </details>
    </div>
    <p class="video-note">Ci vuole qualche minuto: tieni lo schermo acceso e l'app aperta.</p>`,
    [{ id: 'cancel', label: 'Annulla', cls: 'ghost' }, { id: 'go', label: '🎬 Crea video', cls: 'primary big' }], (box) => wire(box));
  const r = await p;
  if (r.id !== 'go') return null;
  const q = (sel: string) => r.box.querySelector(sel) as HTMLInputElement | null;
  const out: VideoChoices = {
    orientation: st.ori,
    speed: st.spd,
    cam: st.cam,
    title: q('#vTitle')?.value.trim() || title,
    photos: q('#vPhotos')?.checked ?? s.photos,
    stats: q('#vStats')?.checked ?? s.stats,
    music: st.music && music ? music.blob : null,
  };
  localStorage.setItem(KEY, JSON.stringify({ ori: out.orientation, spd: out.speed, cam: out.cam, photos: out.photos, stats: out.stats, music: !!out.music } satisfies Saved));
  // il brano scelto resta per i prossimi video (un File si salva come Blob)
  if (music && music.blob instanceof File) {
    const blob = new Blob([await music.blob.arrayBuffer()], { type: music.blob.type });
    setState(MUSIC_KEY, { name: music.name, blob }).catch(() => {});
  }
  return out;
}
