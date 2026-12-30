// Qualità della registrazione: quote dal terreno già durante la registrazione
// (così il dislivello live coincide con quello salvato), impostazione della pausa
// automatica e consiglio sulla batteria per Android.
import { Capacitor } from '@capacitor/core';
import type { TrackPoint } from './geo';
import { sampleElevations } from './dem';

// ---------------- quote DEM dal vivo ----------------
let demBusy = false;
let demLast = 0;
let demFailUntil = 0;

/**
 * Aggiunge la quota del terreno ai punti che non l'hanno ancora (al massimo ogni 20 s,
 * solo con rete). `done` viene chiamato se qualche quota è stata aggiunta.
 */
export function enrichLiveDem(points: TrackPoint[], done: () => void) {
  const now = Date.now();
  if (demBusy || now - demLast < 20_000 || now < demFailUntil || !navigator.onLine) return;
  const todo = points.filter((p) => p.dem === undefined);
  if (!todo.length) return;
  demBusy = true;
  demLast = now;
  sampleElevations(todo)
    .then((e) => {
      let added = 0;
      todo.forEach((p, i) => { p.dem = e[i]; if (e[i] != null) added++; });
      if (!added) demFailUntil = Date.now() + 120_000; // tile non disponibili: riprova più tardi
      done();
    })
    .catch(() => { demFailUntil = Date.now() + 120_000; })
    .finally(() => { demBusy = false; });
}

// ---------------- pausa automatica ----------------
const AUTO_KEY = 'autoPause';
export const autoPausePref = (): boolean => localStorage.getItem(AUTO_KEY) !== '0';
export const setAutoPausePref = (on: boolean) => localStorage.setItem(AUTO_KEY, on ? '1' : '0');

// ---------------- consiglio batteria (Android, una volta) ----------------
const TIP_KEY = 'batteryTipShown';

type Dialog = (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string }>;

/** Alla prima registrazione su Android spiega come evitare che il sistema fermi il GPS. */
export async function maybeBatteryTip(dialog: Dialog, openSettings: () => void) {
  if (Capacitor.getPlatform() !== 'android' || localStorage.getItem(TIP_KEY)) return;
  localStorage.setItem(TIP_KEY, '1');
  const r = await dialog(
    `<h3>🔋 Registrazione affidabile</h3>
    <p>Alcuni telefoni fermano le app in background per risparmiare batteria, e la traccia si interrompe a schermo spento.</p>
    <p>Apri le impostazioni dell'app e scegli <b>Batteria → Nessuna restrizione</b>.</p>
    <p class="muted">Xiaomi / Redmi / POCO: attiva anche <b>Avvio automatico</b>.</p>`,
    [{ id: 'later', label: 'Più tardi' }, { id: 'open', label: 'Apri impostazioni', cls: 'primary' }],
  );
  if (r.id === 'open') openSettings();
}
