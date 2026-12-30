// Registrazione GPS. Su Android usa un servizio in primo piano (notifica fissa)
// così la registrazione continua a schermo spento.
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { BackgroundGeolocationPlugin, Location } from '@capacitor-community/background-geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';
import { dist, type TrackPoint } from './geo';
import { liftRanges } from './activity';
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

/** Pausa automatica: fermo per almeno questo tempo (ms)… */
const AUTO_WINDOW = 90_000;
/** …senza allontanarsi più di così (m) dal punto medio (il GPS da fermo "balla"). */
const AUTO_RADIUS_MIN = 15, AUTO_RADIUS_MAX = 30;
/** Spostamento netto massimo (m/s) nella finestra: chi sale piano su un ripido non va in pausa. */
const AUTO_NET_SPEED = 0.2;

interface RecentFix { lat: number; lon: number; acc: number; t: number }

export class Recorder {
  points: TrackPoint[] = [];
  state: RecState = 'idle';
  startedAt = 0;
  /** Pausa automatica attivabile (impostazione). Vale solo per trekking e bici: */
  autoPause = true;
  /** …sullo sci no (code agli impianti, soste in pista): diventa vero appena la traccia
   *  in corso mostra una risalita in impianto, e da lì la pausa automatica resta spenta. */
  skiDetected = false;
  private skiCheckAt = 0;
  /** In pausa automatica: il GPS resta acceso per accorgersi della ripartenza. */
  autoPaused = false;
  private recent: RecentFix[] = [];
  private anchor: { lat: number; lon: number } | null = null;
  private away = 0;
  private autoTimer: number | undefined;
  onAutoPause: (paused: boolean) => void = () => {};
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
    return this.activeMs + (this.state === 'rec' && !this.autoPaused ? Date.now() - this.spanStart : 0);
  }

  /** Durata attiva finora (pause manuali e automatiche escluse), ms. */
  get activeTime(): number { return this.elapsed; }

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
    this.skiDetected = false;
    this.skiCheckAt = 0;
    this.resetAuto();
    if (resume?.paused) {
      // era in pausa quando l'app è stata chiusa: resta in pausa (GPS spento)
      this.state = 'paused';
      await this.persist(true);
      return;
    }
    await this.watch();
    this.state = 'rec';
    this.spanStart = Date.now();
    this.startAutoTimer();
    await this.persist(true);
  }

  async pause() {
    if (this.state !== 'rec') return;
    if (!this.autoPaused) this.activeMs += Date.now() - this.spanStart;
    this.resetAuto();
    this.state = 'paused';
    await this.unwatch();
    await this.persist(true);
  }

  async resume() {
    if (this.state !== 'paused') return;
    await this.watch();
    this.state = 'rec';
    this.spanStart = Date.now();
    this.startAutoTimer();
    await this.persist(true);
  }

  async stop(): Promise<TrackPoint[]> {
    if (this.state === 'rec' && !this.autoPaused) this.activeMs += Date.now() - this.spanStart;
    this.resetAuto();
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
    if (this.state === 'rec' && loc.accuracy <= 35) this.autoCheck({ lat: fix.lat, lon: fix.lon, acc: loc.accuracy, t: loc.time ?? Date.now() });
    if (this.state === 'rec' && !this.autoPaused && loc.accuracy <= 35) {
      const pt: TrackPoint = { lat: fix.lat, lon: fix.lon, ele: loc.altitude, time: loc.time ?? Date.now() };
      const last = this.points[this.points.length - 1];
      // scarta il "tremolio" da fermo, ma tieni un punto ogni minuto per i tempi
      const moved = !last || dist(last, pt) >= Math.max(4, loc.accuracy * 0.6) || pt.time! - (last.time ?? 0) > 60000;
      if (moved) {
        this.points.push(pt);
        accepted = true;
        this.persist(false);
      }
    }
    this.onPoint(fix, accepted);
  }

  // ---------------- pausa automatica ----------------
  private resetAuto() {
    const was = this.autoPaused;
    this.autoPaused = false;
    this.recent = [];
    this.anchor = null;
    this.away = 0;
    clearInterval(this.autoTimer);
    this.autoTimer = undefined;
    if (was) this.onAutoPause(false);
  }

  private startAutoTimer() {
    clearInterval(this.autoTimer);
    // Android filtra i punti a meno di 2 m: da fermi possono non arrivare posizioni,
    // quindi si controlla anche a tempo
    this.autoTimer = window.setInterval(() => this.autoCheck(null), 10_000);
  }

  /** Disattivata a registrazione in corso: esce subito dall'eventuale pausa automatica. */
  setAutoPause(on: boolean) {
    this.autoPause = on;
    if (!on && this.autoPaused) this.leaveAuto(Date.now());
  }

  /** La traccia in corso è una sciata? (controllo al massimo una volta al minuto) */
  private checkSki(now: number) {
    if (this.skiDetected || now - this.skiCheckAt < 60_000) return;
    this.skiCheckAt = now;
    if (this.points.length >= 10 && liftRanges(this.points).length > 0) this.skiDetected = true;
  }

  private autoCheck(f: RecentFix | null) {
    const now = f?.t ?? Date.now();
    this.checkSki(now);
    if (this.skiDetected) {
      if (this.autoPaused) this.leaveAuto(now);
      return;
    }
    if (this.autoPaused) {
      if (!f || !this.anchor) return;
      // ripartenza: due posizioni di fila lontane dal punto della sosta
      const r = Math.max(AUTO_RADIUS_MIN + 5, Math.min(40, f.acc * 1.2));
      if (dist(this.anchor, f) > r) { if (++this.away >= 2) this.leaveAuto(now); }
      else this.away = 0;
      return;
    }
    if (f) this.recent.push(f);
    // tieni la finestra più l'ultima posizione prima della finestra (dov'eri all'inizio)
    while (this.recent.length > 2 && this.recent[1].t <= now - AUTO_WINDOW) this.recent.shift();
    if (!this.autoPause || this.points.length < 1) return;
    const w = this.recent;
    if (!w.length) return;
    const last = w[w.length - 1];
    if (!f && Capacitor.isNativePlatform() && now - last.t >= AUTO_WINDOW + 30_000) {
      // nessuna posizione da 2 minuti: Android non manda punti se ci si sposta meno di 2 m
      this.enterAuto(last, Math.max(last.t, this.spanStart));
      return;
    }
    if (now - w[0].t < AUTO_WINDOW) return;
    const lat = w.reduce((a, p) => a + p.lat, 0) / w.length, lon = w.reduce((a, p) => a + p.lon, 0) / w.length;
    const c = { lat, lon };
    const accs = w.map((p) => p.acc).sort((a, b) => a - b);
    const R = Math.min(AUTO_RADIUS_MAX, Math.max(AUTO_RADIUS_MIN, accs[accs.length >> 1]));
    if (w.some((p) => dist(c, p) > R)) return;
    // spostamento netto tra il primo e l'ultimo terzo della finestra
    const k = Math.max(1, Math.floor(w.length / 3));
    const mid = (a: RecentFix[]) => ({ lat: a.reduce((s, p) => s + p.lat, 0) / a.length, lon: a.reduce((s, p) => s + p.lon, 0) / a.length });
    const net = dist(mid(w.slice(0, k)), mid(w.slice(-k)));
    if (net / ((now - w[0].t) / 1000) > AUTO_NET_SPEED) return;
    this.enterAuto(c, Math.max(w[0].t, this.spanStart));
  }

  /** Entra in pausa automatica: il tempo da `since` (inizio della sosta) non conta. */
  private enterAuto(anchor: { lat: number; lon: number }, since: number) {
    this.activeMs += Math.max(0, since - this.spanStart);
    // i punti presi da fermo sono solo "tremolio" del GPS (distanza finta): al loro posto
    // un unico punto nel centro della sosta
    let ele: number | null = null, removed = 0;
    while (this.points.length > 1 && (this.points[this.points.length - 1].time ?? 0) > since) {
      ele = this.points.pop()!.ele ?? ele;
      removed++;
    }
    if (removed) this.points.push({ lat: anchor.lat, lon: anchor.lon, ele, time: since });
    this.autoPaused = true;
    this.anchor = anchor;
    this.away = 0;
    this.recent = [];
    this.persist(true);
    this.onAutoPause(true);
  }

  private leaveAuto(at: number) {
    this.autoPaused = false;
    this.anchor = null;
    this.away = 0;
    this.recent = [];
    this.spanStart = Math.min(Date.now(), at);
    this.persist(true);
    this.onAutoPause(false);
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
