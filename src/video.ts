// Rendering video offline: per ogni fotogramma posiziona la camera, aspetta che
// le tile siano caricate, compone mappa + overlay e codifica in MP4 (H.264) con WebCodecs.
// Così il video è fluido anche se il telefono è lento o la rete è lenta.
import * as maplibregl from 'maplibre-gl';
import {
  AudioBufferSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, QUALITY_HIGH, WebMOutputFormat, canEncodeVideo,
  getFirstEncodableAudioCodec, type AudioCodec,
} from 'mediabunny';
import { MUSIC_RATE, prepareMusic, sliceAudio } from './music';
import { Flyover, type FlyPrep } from './flyover';
import { drawOverlay, type OverlayData } from './overlay';
import { addTrackLayers, addVectorBase, buildStyle, setAnimating, setTrack, type LayerPrefs } from './mapstyle';
import type { TrackPoint } from './geo';

export interface RenderOptions {
  orientation: 'portrait' | 'landscape';
  fps: number;
  speed: number;
  /** Avanzamenti (0..1) delle foto su cui fermarsi. */
  holds?: number[];
  /** Musica di sottofondo (file audio scelto dall'utente). */
  music?: Blob | null;
}

export interface RenderResult {
  blob: Blob;
  ext: 'mp4' | 'webm';
  /** Musica richiesta ma non inserita: motivo (il video è stato creato senza audio). */
  musicError?: string;
  /** Codec audio usato, se c'è la musica. */
  audioCodec?: AudioCodec;
}

export interface RenderHandle {
  promise: Promise<RenderResult>;
  cancel(): void;
}

const once = (map: maplibregl.Map, ev: 'load' | 'idle', timeout: number) =>
  new Promise<void>((res) => {
    const t = setTimeout(res, timeout);
    map.once(ev, () => { clearTimeout(t); res(); });
    // senza modifiche visibili la mappa non ridisegna e 'idle' non arriverebbe
    if (ev === 'idle') map.triggerRepaint();
  });

async function pickCodec(w: number, h: number) {
  for (const [cw, ch] of [[w, h], [Math.round(w / 1.5), Math.round(h / 1.5)]]) {
    if (await canEncodeVideo('avc', { width: cw, height: ch, quality: QUALITY_HIGH }))
      return { codec: 'avc' as const, w: cw, h: ch, ext: 'mp4' as const };
  }
  for (const c of ['vp9', 'vp8'] as const) {
    if (await canEncodeVideo(c, { width: w, height: h, quality: QUALITY_HIGH }))
      return { codec: c, w, h, ext: 'webm' as const };
  }
  throw new Error('Questo dispositivo non supporta la codifica video (WebCodecs).');
}

export function renderVideo(
  stage: HTMLElement,
  points: TrackPoint[],
  prep: FlyPrep,
  overlay: OverlayData,
  prefs: LayerPrefs,
  opts: RenderOptions,
  onProgress: (frac: number, msg: string) => void,
): RenderHandle {
  let cancelled = false;
  const promise = (async (): Promise<RenderResult> => {
    const portrait = opts.orientation === 'portrait';
    const fmt = await pickCodec(portrait ? 1080 : 1920, portrait ? 1920 : 1080);
    const W = fmt.w, H = fmt.h;
    const PR = 2;

    // mappa dedicata a risoluzione fissa, scalata con CSS per l'anteprima
    stage.innerHTML = '';
    const holder = document.createElement('div');
    holder.style.cssText = `width:${W / PR}px;height:${H / PR}px;position:absolute;left:50%;top:50%;transform-origin:center;`;
    const fit = () => {
      const r = stage.getBoundingClientRect();
      const k = Math.min(r.width / (W / PR), r.height / (H / PR));
      holder.style.transform = `translate(-50%,-50%) scale(${k})`;
    };
    stage.appendChild(holder);
    fit();

    const map = new maplibregl.Map({
      container: holder,
      style: buildStyle(prefs, { fade: false }),
      interactive: false,
      attributionControl: false,
      pixelRatio: PR,
      fadeDuration: 0,
      maxPitch: 80,
      canvasContextAttributes: { preserveDrawingBuffer: true, antialias: true },
      center: [prep.pts[0].lon, prep.pts[0].lat],
      zoom: 12,
    });
    try {
      onProgress(0, 'Carico la mappa…');
      await once(map, 'load', 30000);
      addTrackLayers(map);
      if (prefs.base === 'vector') { await addVectorBase(map, prefs); await once(map, 'idle', 20000); }
      setTrack(map, points);
      setAnimating(map, true);

      const fly = new Flyover(map, prep, opts.speed, opts.holds ?? []);
      const comp = document.createElement('canvas');
      comp.width = W; comp.height = H;
      const ctx = comp.getContext('2d')!;

      const output = new Output({
        format: fmt.ext === 'mp4' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(),
        target: new BufferTarget(),
      });
      const source = new CanvasSource(comp, { codec: fmt.codec, quality: QUALITY_HIGH, keyFrameInterval: 2 });
      output.addVideoTrack(source, { frameRate: opts.fps });

      // musica: se qualcosa non va, il video si fa lo stesso (senza audio) e lo si segnala
      const frames = Math.ceil(fly.duration * opts.fps);
      let music: AudioBuffer | null = null, audio: AudioBufferSource | null = null, audioCodec: AudioCodec | undefined, musicError: string | undefined;
      if (opts.music) {
        try {
          onProgress(0, 'Preparo la musica…');
          const codecs: AudioCodec[] = fmt.ext === 'mp4' ? ['aac', 'opus'] : ['opus', 'vorbis'];
          audioCodec = (await getFirstEncodableAudioCodec(codecs, { numberOfChannels: 2, sampleRate: MUSIC_RATE, quality: QUALITY_HIGH })) ?? undefined;
          if (!audioCodec) throw new Error('questo dispositivo non sa codificare l\'audio');
          music = await prepareMusic(opts.music, frames / opts.fps);
          audio = new AudioBufferSource({ codec: audioCodec, quality: QUALITY_HIGH });
          output.addAudioTrack(audio);
        } catch (e: any) {
          music = null; audio = null; audioCodec = undefined;
          musicError = String(e?.message ?? e);
        }
      }
      await output.start();
      let audioUpTo = 0;
      const feedAudio = async (until: number) => {
        if (!audio || !music) return;
        while (audioUpTo < until) {
          const next = Math.min(until, audioUpTo + 1);
          const chunk = sliceAudio(music, audioUpTo, next);
          audioUpTo = next;
          if (chunk) await audio.add(chunk);
        }
      };

      const mapCanvas = map.getCanvas();
      for (let f = 0; f < frames; f++) {
        if (cancelled) { await output.cancel(); throw new Error('cancelled'); }
        const t = f / opts.fps;
        const info = fly.apply(t);
        await once(map, 'idle', 6000);
        ctx.drawImage(mapCanvas, 0, 0, W, H);
        const fadeIn = Math.min(1, t / 1.2);
        drawOverlay(ctx, W, H, overlay, info, fadeIn);
        await source.add(t, 1 / opts.fps);
        // audio un secondo avanti rispetto al video: i due flussi restano intrecciati
        await feedAudio(Math.min(frames / opts.fps, Math.ceil(t + 1)));
        if (f % 3 === 0) onProgress(f / frames, `Fotogramma ${f + 1} di ${frames}`);
      }
      await feedAudio(frames / opts.fps);
      onProgress(1, 'Finalizzo il video…');
      await output.finalize();
      const buf = (output.target as BufferTarget).buffer!;
      return { blob: new Blob([buf], { type: fmt.ext === 'mp4' ? 'video/mp4' : 'video/webm' }), ext: fmt.ext, musicError, audioCodec };
    } finally {
      map.remove();
      stage.innerHTML = '';
    }
  })();
  return { promise, cancel: () => { cancelled = true; } };
}
