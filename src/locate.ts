// Localizzazione progressiva: risponde subito con l'ultima posizione nota o con una
// posizione approssimativa (Wi-Fi/celle, tramite Fused Location di Google) e poi la
// affina con il GPS. Così il pulsante "posizione" reagisce in 1-2 secondi
// anche quando il GPS è "freddo" (che può impiegare 10-30 s).
import { Capacitor } from '@capacitor/core';
import { Geolocation } from './geolocation';

export interface Loc {
  lat: number;
  lon: number;
  accuracy: number;
  time: number;
}

const KEY = 'lastLoc';

export function lastKnown(): Loc | null {
  try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; }
}
export function remember(l: Loc) {
  localStorage.setItem(KEY, JSON.stringify(l));
}

const native = Capacitor.isNativePlatform();

export async function hasPermission(): Promise<boolean> {
  if (!native) return true;
  try {
    const p = await Geolocation.checkPermissions();
    return p.location === 'granted' || p.coarseLocation === 'granted';
  } catch { return false; }
}

async function ensurePermission(): Promise<boolean> {
  if (!native) return true;
  if (await hasPermission()) return true;
  try {
    const p = await Geolocation.requestPermissions({ permissions: ['location', 'coarseLocation'] });
    return p.location === 'granted' || p.coarseLocation === 'granted';
  } catch { return false; }
}

const toLoc = (c: { latitude: number; longitude: number; accuracy: number }, t: number): Loc =>
  ({ lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, time: t });

/** Posizione approssimativa rapida (accetta anche una posizione recente in cache). */
export async function quickFix(maxAgeMs = 10 * 60_000): Promise<Loc | null> {
  try {
    if (native) {
      const p = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, maximumAge: maxAgeMs, timeout: 6000 });
      return toLoc(p.coords, p.timestamp);
    }
    return await new Promise((res) =>
      navigator.geolocation.getCurrentPosition(
        (p) => res(toLoc(p.coords, p.timestamp)), () => res(null),
        { enableHighAccuracy: false, maximumAge: maxAgeMs, timeout: 6000 },
      ));
  } catch { return null; }
}

/**
 * Localizza in modo progressivo. `onUpdate` viene chiamata a ogni posizione migliore;
 * `final` è true all'ultima chiamata (precisione raggiunta o tempo scaduto).
 * Ritorna una funzione per interrompere.
 */
export function locate(
  onUpdate: (l: Loc, final: boolean) => void,
  onError: (msg: string) => void,
  { goal = 20, timeout = 40_000 } = {},
): () => void {
  let best: Loc | null = null;
  let done = false;
  let watchId: string | number | null = null;
  let timer: number | undefined;

  const clearW = () => {
    if (watchId == null) return;
    if (native) Geolocation.clearWatch({ id: watchId as string }).catch(() => {});
    else navigator.geolocation.clearWatch(watchId as number);
    watchId = null;
  };
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearW();
    if (best) { remember(best); onUpdate(best, true); }
  };
  const offer = (l: Loc) => {
    if (done) return;
    // accetta la nuova posizione se più precisa, o se la precedente è vecchia
    if (!best || l.accuracy <= best.accuracy || l.time - best.time > 15_000) {
      best = l;
      remember(l);
      if (l.accuracy <= goal) finish();
      else onUpdate(l, false);
    }
  };

  (async () => {
    if (!(await ensurePermission())) { done = true; onError('Permesso di posizione negato'); return; }
    // 1) subito: posizione rapida (Wi-Fi/celle o cache recente)
    quickFix().then((l) => l && offer(l));
    // 2) in parallelo: GPS preciso, finché non raggiunge la precisione voluta
    try {
      if (native) {
        watchId = await Geolocation.watchPosition(
          // timeout lungo: se scade, il plugin chiude il canale e non arrivano più aggiornamenti
          { enableHighAccuracy: true, timeout: timeout * 3, maximumAge: 0, minimumUpdateInterval: 500 },
          (p, err) => { if (p) offer(toLoc(p.coords, p.timestamp)); else if (err && !best) onError(err.message); },
        );
      } else {
        watchId = navigator.geolocation.watchPosition(
          (p) => offer(toLoc(p.coords, p.timestamp)),
          (e) => { if (!best) onError(e.message); },
          { enableHighAccuracy: true, maximumAge: 0, timeout },
        );
      }
      if (done) clearW(); // terminato mentre il watch si registrava
    } catch (e: any) {
      if (!best) onError(e?.message ?? 'GPS non disponibile');
    }
    timer = window.setTimeout(() => { if (!best) onError('Segnale GPS non trovato'); finish(); }, timeout);
  })();

  return finish;
}
