// Profilo altimetrico per la scheda del percorso e per la modifica della traccia.
import { cumulative, elevationOf, fmtDist, resample, type TrackPoint } from './geo';
import { drawProfile } from './overlay';

export interface ProfileOpts {
  /** Indici (nei punti originali) dell'intervallo tenuto: fuori viene ombreggiato. */
  range?: [number, number];
}

export function drawTrackProfile(c: HTMLCanvasElement, points: TrackPoint[], opts: ProfileOpts = {}) {
  const dpr = devicePixelRatio || 1;
  const W = c.clientWidth, H = c.clientHeight;
  c.width = W * dpr; c.height = H * dpr;
  const ctx = c.getContext('2d')!;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  if (points.length < 2) return;

  const cum = cumulative(points);
  const total = cum[cum.length - 1] || 1;
  const rs = resample(points, cum, Math.max(5, total / 500));
  const css = getComputedStyle(document.body);
  const muted = css.getPropertyValue('--muted').trim() || '#93a0ae';
  ctx.font = '11px system-ui, sans-serif';

  if (rs.some((r) => r.ele == null)) {
    ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('Profilo non disponibile (quote mancanti)', W / 2, H / 2);
    return;
  }
  const eles = rs.map((r) => r.ele!);
  const lo = Math.min(...eles), hi = Math.max(...eles);

  // area grafico: spazio a sinistra per le quote, sotto per i km
  const L = 50, B = 16, T = 6;
  const pw = W - L, ph = H - B - T;
  drawProfile(ctx, L, T, pw, ph, rs.map((r) => r.d), eles, null,
    { line: '#00b4ff', fill: 'rgba(0,180,255,0.18)', done: 'transparent' });

  // etichette: quota max/min a sinistra, km in basso
  ctx.fillStyle = muted;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText(`${Math.round(hi)} m`, L - 6, T);
  ctx.textBaseline = 'bottom';
  ctx.fillText(`${Math.round(lo)} m`, L - 6, T + ph);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillText('0', L, T + ph + 3);
  ctx.textAlign = 'right';
  ctx.fillText(fmtDist(total), W, T + ph + 3);

  if (opts.range) {
    const [a, b] = opts.range;
    const X = (d: number) => L + (d / total) * pw;
    const xa = X(cum[a]), xb = X(cum[b]);
    ctx.fillStyle = css.getPropertyValue('--chart-mask').trim() || 'rgba(11,22,32,0.72)';
    ctx.fillRect(L, T, xa - L, ph);
    ctx.fillRect(xb, T, L + pw - xb, ph);
    for (const [x, col] of [[xa, '#22c55e'], [xb, '#ef4444']] as const) {
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke();
    }
  }
}

/** Quota di un punto (DEM o GPS). Riesportata per comodità. */
export const eleAt = (p: TrackPoint) => elevationOf(p);
