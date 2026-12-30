// Profilo visto dagli amici: nome e foto. Salvato sul telefono e nell'account
// (users/{uid}/profile/main), così è lo stesso su tutti i propri dispositivi.
import { doc, getDoc, setDoc } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { firestore } from './account';

export interface Profile {
  name: string;
  /** Foto come data URL JPEG (piccola, ~256 px), oppure URL della foto Google. */
  photo: string | null;
  /** true se la foto è quella dell'account Google. */
  googlePhoto?: boolean;
}

const key = (uid: string) => `profile:${uid}`;
const listeners = new Set<(p: Profile) => void>();

export function onProfile(cb: (p: Profile) => void) { listeners.add(cb); return () => listeners.delete(cb); }

const fromGoogle = (u: User): Profile => ({
  name: (u.displayName ?? u.email?.split('@')[0] ?? 'Escursionista').split(' ')[0],
  photo: u.photoURL ?? null,
  googlePhoto: true,
});

/** Profilo attuale (dalla memoria del telefono, altrimenti dai dati Google). */
export function getProfile(u: User): Profile {
  try {
    const p = JSON.parse(localStorage.getItem(key(u.uid)) ?? 'null');
    if (p?.name) return p;
  } catch { /* ignora */ }
  return fromGoogle(u);
}

/** Aggiorna dal cloud (all'accesso). */
export async function loadProfile(u: User): Promise<Profile> {
  const db = firestore();
  try {
    const s = db ? await getDoc(doc(db, 'users', u.uid, 'profile', 'main')) : null;
    if (s?.exists()) {
      const p = s.data() as Profile;
      localStorage.setItem(key(u.uid), JSON.stringify(p));
      listeners.forEach((l) => l(p));
      return p;
    }
  } catch (e) { console.warn('profilo', e); }
  return getProfile(u);
}

export async function saveProfile(u: User, p: Profile) {
  localStorage.setItem(key(u.uid), JSON.stringify(p));
  listeners.forEach((l) => l(p));
  const db = firestore();
  if (db) await setDoc(doc(db, 'users', u.uid, 'profile', 'main'), { ...p, googlePhoto: !!p.googlePhoto, updatedAt: Date.now() });
}

export const googleProfile = fromGoogle;

/** Ritaglia al centro e riduce una foto scelta a un quadrato di 256 px (JPEG, ~20 kB). */
export async function avatarFromFile(file: Blob): Promise<string> {
  let img: ImageBitmap | HTMLImageElement;
  try {
    img = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  } catch {
    const url = URL.createObjectURL(file);
    img = new Image();
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
  }
  const W = 'naturalWidth' in img ? img.naturalWidth : img.width;
  const H = 'naturalHeight' in img ? img.naturalHeight : img.height;
  const side = Math.min(W, H);
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (W - side) / 2, (H - side) / 2, side, side, 0, 0, 256, 256);
  if ('close' in img) img.close();
  return c.toDataURL('image/jpeg', 0.8);
}

/** Iniziali per chi non ha foto. */
export const initials = (name: string) => name.trim().split(/\s+/).map((w) => w[0] ?? '').join('').slice(0, 2).toUpperCase() || '?';
