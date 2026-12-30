// Salvataggio e condivisione file (GPX, video). Su Android: scrive il file e apre il menu Condividi.
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] ?? '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(b);
  });
}

/** Scrive un file a blocchi (evita di creare stringhe base64 enormi in memoria). */
async function writeChunked(path: string, directory: Directory, blob: Blob) {
  const CHUNK = 3 * 1024 * 1024; // multiplo di 3: ogni blocco è base64 indipendente
  for (let off = 0; off < blob.size || off === 0; off += CHUNK) {
    const data = await blobToBase64(blob.slice(off, off + CHUNK));
    if (off === 0) await Filesystem.writeFile({ path, directory, data, recursive: true });
    else await Filesystem.appendFile({ path, directory, data });
    if (blob.size === 0) break;
  }
  return (await Filesystem.getUri({ path, directory })).uri;
}

/**
 * Salva il file in Documenti/TreeD (se possibile) e apre il menu di condivisione.
 * Ritorna una descrizione di dove è stato salvato.
 */
export async function saveAndShare(filename: string, blob: Blob, title: string): Promise<string> {
  if (!Capacitor.isNativePlatform()) {
    // iPhone/Android dal browser: menu Condividi di sistema (Salva video, Salva su File, WhatsApp…)
    const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title });
        return '';
      } catch (e: any) {
        if (e?.name === 'AbortError') return '';
        // altrimenti (es. tipo non condivisibile) si passa al download
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    return 'Download avviato';
  }
  let where = '';
  let uri: string;
  try {
    uri = await writeChunked(`TreeD/${filename}`, Directory.Documents, blob);
    where = `Salvato in Documenti/TreeD/${filename}`;
  } catch {
    uri = await writeChunked(filename, Directory.Cache, blob);
  }
  try {
    await Share.share({ title, files: [uri], dialogTitle: title });
  } catch { /* condivisione annullata */ }
  return where;
}

/** Solo salvataggio, senza menu Condividi: nel browser scarica il file, su Android lo scrive in Documenti/TreeD. */
export async function saveFile(filename: string, blob: Blob): Promise<string> {
  if (!Capacitor.isNativePlatform()) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    return 'Download avviato';
  }
  await writeChunked(`TreeD/${filename}`, Directory.Documents, blob);
  return `Salvato in Documenti/TreeD/${filename}`;
}

export const safeName = (s: string) => s.replace(/[^\p{L}\p{N}\-_ ]/gu, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'percorso';
