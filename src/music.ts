// Musica di sottofondo per il video: decodifica il file scelto (mp3, m4a, wav…),
// lo adatta alla durata del video (ripete se è corto, taglia se è lungo) con
// dissolvenza in entrata e in uscita, a 48 kHz stereo pronto per l'encoder.

export const MUSIC_RATE = 48000;
const FADE_IN = 0.6;
const FADE_OUT = 3;

/** Prepara la colonna sonora lunga `duration` secondi. */
export async function prepareMusic(file: Blob, duration: number): Promise<AudioBuffer> {
  const data = await file.arrayBuffer();
  // decodeAudioData vuole un contesto: uno offline minimo basta
  const probe = new OfflineAudioContext(2, 1, MUSIC_RATE);
  let src: AudioBuffer;
  try {
    src = await probe.decodeAudioData(data);
  } catch {
    throw new Error('Formato audio non supportato: prova con un file MP3 o M4A');
  }
  if (src.duration < 0.5) throw new Error('Il file audio è troppo corto');

  const length = Math.ceil(duration * MUSIC_RATE);
  const ctx = new OfflineAudioContext(2, length, MUSIC_RATE);
  const node = ctx.createBufferSource();
  node.buffer = src;
  node.loop = src.duration < duration; // brano corto: ricomincia
  const gain = ctx.createGain();
  const fo = Math.min(FADE_OUT, duration / 3);
  gain.gain.setValueAtTime(0, 0);
  gain.gain.linearRampToValueAtTime(1, Math.min(FADE_IN, duration / 4));
  gain.gain.setValueAtTime(1, Math.max(0, duration - fo));
  gain.gain.linearRampToValueAtTime(0, duration);
  node.connect(gain).connect(ctx.destination);
  node.start(0);
  return ctx.startRendering();
}

/** Spezza l'audio in blocchi da `sec` secondi (per alternarli ai fotogrammi). */
export function sliceAudio(buf: AudioBuffer, from: number, to: number): AudioBuffer | null {
  const a = Math.max(0, Math.floor(from * buf.sampleRate));
  const b = Math.min(buf.length, Math.floor(to * buf.sampleRate));
  if (b <= a) return null;
  const out = new AudioBuffer({ length: b - a, numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate });
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(a, b), c);
  return out;
}
