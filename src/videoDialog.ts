// Finestra "Crea video 3D": formato, velocità, distanza della telecamera, titolo,
// foto, statistiche e musica. Le ultime scelte restano salvate (la musica in IndexedDB).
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
const DEF: Saved = { ori: 'portrait', spd: 1, cam: 'mid', photos: true, stats: true, music: false };

function loadSaved(): Saved {
  try {
    const s = { ...DEF, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') } as Saved;
    if (!(s.cam in CAM_DISTANCE)) s.cam = 'mid';
    return s;
  } catch { return DEF; }
}

type Dialog = (html: string, buttons: { id: string; label: string; cls?: string }[], onOpen?: (box: HTMLElement) => void) => Promise<{ id: string; box: HTMLElement }>;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export async function askVideoOptions(dialog: Dialog, title: string, photoCount: number): Promise<VideoChoices | null> {
  const s = loadSaved();
  let music = await getState<{ name: string; blob: Blob }>(MUSIC_KEY).catch(() => undefined);
  const radio = (name: string, value: string | number, label: string, on: boolean) =>
    `<label><input type="radio" name="${name}" value="${value}" ${on ? 'checked' : ''} /> ${label}</label>`;
  let cam: CamDistance = s.cam;
  const wire = (box: HTMLElement) => {
    box.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach((b) => b.addEventListener('click', () => {
      cam = b.dataset.cam as CamDistance;
      box.querySelectorAll('[data-cam]').forEach((x) => x.classList.toggle('active', x === b));
    }));
    const chkMusic = box.querySelector('#vMusic') as HTMLInputElement;
    const fileIn = box.querySelector('#vMusicFile') as HTMLInputElement;
    fileIn.addEventListener('change', () => {
      const f = fileIn.files?.[0];
      if (!f) return;
      music = { name: f.name, blob: f };
      (box.querySelector('#vMusicName') as HTMLElement).textContent = f.name;
      chkMusic.checked = true;
    });
    chkMusic.addEventListener('change', () => { if (chkMusic.checked && !music) fileIn.click(); });
  };

  const p = dialog(`
    <h3>Crea video 3D</h3>
    <div class="opts video-opts">
      <div class="opt-title">Titolo</div>
      <input type="text" id="vTitle" value="${esc(title)}" maxlength="80" />
      <div class="opt-title">Formato</div>
      ${radio('ori', 'portrait', 'Verticale 9:16 (storie, WhatsApp)', s.ori === 'portrait')}
      ${radio('ori', 'landscape', 'Orizzontale 16:9 (YouTube, TV)', s.ori === 'landscape')}
      <div class="opt-title">Velocità</div>
      ${radio('spd', 1, 'Normale', s.spd !== 1.7)}
      ${radio('spd', 1.7, 'Veloce (video più corto)', s.spd === 1.7)}
      <div class="opt-title">Telecamera</div>
      <div class="seg" id="vCam">${(['near', 'mid', 'far'] as const).map((c) =>
        `<button type="button" data-cam="${c}" class="${c === s.cam ? 'active' : ''}">${{ near: 'Vicina', mid: 'Media', far: 'Lontana' }[c]}</button>`).join('')}</div>
      <div class="opt-title">Contenuti</div>
      <label><input type="checkbox" id="vStats" ${s.stats ? 'checked' : ''} /> Statistiche e profilo altimetrico</label>
      ${photoCount ? `<label><input type="checkbox" id="vPhotos" ${s.photos ? 'checked' : ''} /> Foto del percorso (${photoCount})</label>` : ''}
      <label><input type="checkbox" id="vMusic" ${s.music && music ? 'checked' : ''} /> Musica di sottofondo</label>
      <label class="btn small" id="vMusicPick">🎵 <span id="vMusicName">${music ? esc(music.name) : 'Scegli un brano (MP3, M4A)'}</span>
        <input type="file" id="vMusicFile" accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg" hidden /></label>
    </div>
    <p>Il rendering richiede qualche minuto: tieni lo schermo acceso e l'app aperta.</p>`,
    [{ id: 'cancel', label: 'Annulla' }, { id: 'go', label: 'Crea', cls: 'primary' }], (box) => wire(box));
  const r = await p;
  if (r.id !== 'go') return null;
  const q = (sel: string) => r.box.querySelector(sel) as HTMLInputElement | null;
  const out: VideoChoices = {
    orientation: q('input[name=ori]:checked')!.value as VideoChoices['orientation'],
    speed: parseFloat(q('input[name=spd]:checked')!.value),
    cam,
    title: q('#vTitle')!.value.trim() || title,
    photos: q('#vPhotos')?.checked ?? s.photos,
    stats: q('#vStats')!.checked,
    music: q('#vMusic')!.checked && music ? music.blob : null,
  };
  localStorage.setItem(KEY, JSON.stringify({ ori: out.orientation, spd: out.speed, cam, photos: out.photos, stats: out.stats, music: !!out.music } satisfies Saved));
  // il brano scelto resta per i prossimi video (un File si salva come Blob)
  if (music && music.blob instanceof File) {
    const blob = new Blob([await music.blob.arrayBuffer()], { type: music.blob.type });
    setState(MUSIC_KEY, { name: music.name, blob }).catch(() => {});
  }
  return out;
}
