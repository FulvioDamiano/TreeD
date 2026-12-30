// Registrazione GPS. Su Android usa un servizio in primo piano (notifica fissa)
// così la registrazione continua a schermo spento.
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { BackgroundGeolocationPlugin, Location } from '@capacitor-community/background-geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';
import { dist, type TrackPoint } from './geo';
import { getState, setState } from './db';

export const BG = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation');
const STATE_KEY = 'recording';

export type RecState = 'idle' | 'rec' | 'paused';

interface Persisted {
  points: TrackPoint[];
  startedAt: number;
  activeMs: number;
  paused: boolean;
}

export interface Fix {
  lat: number;
  lon: number;
  accuracy: number;
  altitude: number | null;
}

export class Recorder {
  points: TrackPoint[] = [];
  state: RecState = 'idle';
  startedAt = 0;
  private activeMs = 0;
  private spanStart = 0;
  private watcherId: string | null = null;
  private webWatch: number | null = null;
  private wakeLock: { release(): Promise<void> } | null = null;
  private onVisible = () => { if (document.visibilityState === "visible" && this.webWatch != null) this.keepAwake(); };
  private lastSave = 0;

  onPoint: (fix: Fix, accepted: boolean) => void = () => {};
  onError: (msg: string) => void = () => {};

  get elapsed(): number {
    return this.activeMs + (this.state === 'rec' ? Date.now() - this.spanStart : 0);
  }

  /** Registrazione rimasta in sospeso (app chiusa o uccisa dal sistema). */
  static async pending(): Promise<Persisted | undefined> {
    return getState<Persisted>(STATE_KEY);
  }

  async start(resume?: Persisted) {
    if (Capacitor.isNativePlatform()) {
      try {
        const perm = await LocalNotifications.checkPermissions();
        if (perm.display !== 'granted') await LocalNotifications.requestPermissions();
      } catch { /* non bloccante */ }
    }
    this.points = resume?.points ?? [];
    this.startedAt = resume?.startedAt ?? Date.now();
    this.activeMs = resume?.activeMs ?? 0;
    await this.watch();
    this.state = 'rec';
    this.spanStart = Date.now();
    await this.persist(true);
  }

  async pause() {
    if (this.state !== 'rec') return;
    this.activeMs += Date.now() - this.spanStart;
    this.state = 'paused';
    await this.unwatch();
    await this.persist(true);
  }

  async resume() {
    if (this.state !== 'paused') return;
    await this.watch();
    this.state = 'rec';
    this.spanStart = Date.now();
    await this.persist(true);
  }

  async stop(): Promise<TrackPoint[]> {
    if (this.state === 'rec') this.activeMs += Date.now() - this.spanStart;
    await this.unwatch();
    this.state = 'idle';
    const pts = this.points;
    return pts;
  }

  async discardPersisted() {
    await setState(STATE_KEY, undefined);
  }

  openSettings() {
    BG.openSettings().catch(() => {});
  }

  private handle(loc: { latitude: number; longitude: number; accuracy: number; altitude: number | null; time: number | null }) {
    const fix: Fix = { lat: loc.latitude, lon: loc.longitude, accuracy: loc.accuracy, altitude: loc.altitude };
    let accepted = false;
    if (this.state === 'rec' && loc.accuracy <= 35) {
      const pt: TrackPoint = { lat: fix.lat, lon: fix.lon, ele: loc.altitude, time: loc.time ?? Date.now() };
      const last = this.points[this.points.length - 1];
      // scarta il "tremolio" da fermo, ma tieni un punto ogni minuto per i tempi
      const moved = !last || dist(last, pt) >= Math.max(4, loc.accuracy * 0.4) || pt.time! - (last.time ?? 0) > 60000;
      if (moved) {
        this.points.push(pt);
        accepted = true;
        this.persist(false);
      }
    }
    this.onPoint(fix, accepted);
  }

  private async watch() {
    if (Capacitor.isNativePlatform()) {
      this.watcherId = await BG.addWatcher(
        {
          backgroundMessage: 'Registrazione del percorso in corso',
          backgroundTitle: 'TreeD sta registrando',
          requestPermissions: true,
          stale: false,
          distanceFilter: 2,
        },
        (loc?: Location, err?: { code?: string; message?: string }) => {
          if (err) {
            this.onError(err.code === 'NOT_AUTHORIZED' ? 'NOT_AUTHORIZED' : err.message ?? 'Errore GPS');
            return;
          }
          if (loc) this.handle(loc);
        },
      );
    } else {
      // versione web (iPhone): funziona solo con app aperta e schermo acceso,
      // quindi teniamo lo schermo acceso con la Wake Lock API
      this.keepAwake();
      document.addEventListener("visibilitychange", this.onVisible);
      this.webWatch = navigator.geolocation.watchPosition(
        (p) => this.handle({ latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy, altitude: p.coords.altitude, time: p.timestamp }),
        (e) => this.onError(e.message),
        { enableHighAccuracy: true, maximumAge: 0 },
      );
    }
  }

  private async unwatch() {
    if (this.watcherId) {
      await BG.removeWatcher({ id: this.watcherId }).catch(() => {});
      this.watcherId = null;
    }
    if (this.webWatch != null) {
      document.removeEventListener("visibilitychange", this.onVisible);
      this.wakeLock?.release().catch(() => {});
      this.wakeLock = null;
      navigator.geolocation.clearWatch(this.webWatch);
      this.webWatch = null;
    }
  }

  private async persist(force: boolean) {
    const now = Date.now();
    if (!force && now - this.lastSave < 10000) return;
    this.lastSave = now;
    const s: Persisted = {
      points: this.points,
      startedAt: this.startedAt,
      activeMs: this.elapsed,
      paused: this.state === 'paused',
    };
    await setState(STATE_KEY, s).catch(() => {});
  }
}

export interface Recorder {
  keepAwake(): Promise<void>;
}
/** Impedisce allo schermo di spegnersi (web). Va richiesto di nuovo quando l'app torna visibile. */
Recorder.prototype.keepAwake = async function (this: any) {
  try {
    const wl = (navigator as any).wakeLock;
    if (wl) this.wakeLock = await wl.request('screen');
  } catch { /* non supportato o negato */ }
};
