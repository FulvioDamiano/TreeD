// Grafica sovrapposta (titolo, statistiche, profilo altimetrico) per anteprima e video.
import { fmtDist, fmtDur, fmtEle } from './geo';
import { speedColor, type FlyPrep, type FrameInfo } from './flyover';
import { TRACK_COLOR } from './mapstyle';

export function drawProfile(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number,
  d: number[], e: number[],
  progress: number | null,
  opt: { line: string; fill: string; done: string; dot?: boolean },
) {
  if (d.length < 2) return;
  const total = d[d.length - 1] || 1;
  let lo = Math.min(...e), hi = Math.max(...e);
  if (hi - lo < 50) { const m = (hi + lo) / 2; lo = m - 25; hi = m + 25; }
  const X = (v: number) => x + (v / total) * w;
  const Y = (v: number) => y + h - ((v - lo) / (hi - lo)) * h;

  const path = (upto: number) => {
    ctx.beginPath();
    ctx.moveTo(X(d[0]), y + h);
    for (let i = 0; i < d.length && d[i] <= upto; i++) ctx.lineTo(X(d[i]), Y(e[i]));
    const k = d.findIndex((v) => v > upto);
    if (k > 0) {
      const f = (upto - d[k - 1]) / (d[k] - d[k - 1]);
      ctx.lineTo(X(upto), Y(e[k - 1] + (e[k] - e[k - 1]) * f));
    }
    ctx.lineTo(X(Math.min(upto, total)), y + h);
    ctx.closePath();
  };

  path(total);
  ctx.fillStyle = opt.fill;
  ctx.fill();
  if (progress != null && progress > 0) {
    path(progress * total);
    ctx.fillStyle = opt.done;
    ctx.fill();
  }
  ctx.beginPath();
  d.forEach((v, i) => (i ? ctx.lineTo(X(v), Y(e[i])) : ctx.moveTo(X(v), Y(e[i]))));
  ctx.strokeStyle = opt.line;
  ctx.lineWidth = Math.max(1.5, h / 40);
  ctx.lineJoin = 'round';
  ctx.stroke();

  if (progress != null && opt.dot) {
    const pd = progress * total;
    const k = Math.max(1, d.findIndex((v) => v >= pd));
    const f = (pd - d[k - 1]) / (d[k] - d[k - 1] || 1);
    const ey = e[k - 1] + (e[k] - e[k - 1]) * f;
    ctx.beginPath();
    ctx.arc(X(pd), Y(ey), Math.max(4, h / 9), 0, Math.PI * 2);
    ctx.fillStyle = TRACK_COLOR;
    ctx.fill();
    ctx.lineWidth = Math.max(2, h / 30);
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }
}

export interface OverlayData {
  title: string;
  date: string;
  prep: FlyPrep;
  attribution: string;
  /** Riga sotto il titolo (se assente: data, km, D+). */
  summary?: string;
  /** Foto da mostrare nelle soste (stesso ordine delle soste del Flyover). */
  photos?: { img: CanvasImageSource & { width: number; height: number } }[];
  /** Pannello in basso con statistiche e profilo (predefinito: sì). */
  showStats?: boolean;
}

/** Disegna l'overlay su un canvas di dimensioni W×H (in pixel reali). */
export function drawOverlay(
  ctx: CanvasRenderingContext2D, W: number, H: number, o: OverlayData, fi: FrameInfo, fade = 1,
  inset = { top: 0, bottom: 0 },
) {
  const s = Math.min(W, H) / 1080; // scala rispetto a 1080
  ctx.save();
  ctx.globalAlpha = fade;
  const font = (wgt: number, px: number) => `${wgt} ${Math.round(px * s)}px system-ui, -apple-system, Roboto, sans-serif`;

  // gradiente in alto e in basso per leggibilità
  const top = ctx.createLinearGradient(0, 0, 0, 260 * s + inset.top);
  top.addColorStop(0, 'rgba(0,0,0,0.55)');
  top.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, W, 260 * s + inset.top);
  const showStats = o.showStats !== false;
  const bh = (showStats ? 430 : 90) * s + inset.bottom;
  const bot = ctx.createLinearGradient(0, H - bh, 0, H);
  bot.addColorStop(0, 'rgba(0,0,0,0)');
  bot.addColorStop(0.45, showStats ? 'rgba(0,0,0,0.5)' : 'rgba(0,0,0,0.25)');
  bot.addColorStop(1, showStats ? 'rgba(0,0,0,0.75)' : 'rgba(0,0,0,0.45)');
  ctx.fillStyle = bot;
  ctx.fillRect(0, H - bh, W, bh);

  const pad = 56 * s;
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 8 * s;
  ctx.font = font(800, 58);
  ctx.fillText(truncate(ctx, o.title, W - pad * 2), pad, inset.top + pad + 52 * s);
  ctx.font = font(500, 32);
  ctx.globalAlpha = fade * 0.85;
  ctx.fillText(o.summary ?? `${o.date}  ·  ${fmtDist(o.prep.total)}  ·  D+ ${Math.round(o.prep.gain[o.prep.gain.length - 1])} m`, pad, inset.top + pad + 100 * s);
  ctx.globalAlpha = fade;
  ctx.shadowBlur = 0;

  // statistiche (secondo l'attività)
  const act = o.prep.activity;
  const spd: [string, string] | null = fi.speed != null && act !== 'trek' ? ['VELOCITÀ', `${Math.round(fi.speed * 3.6)} km/h`] : null;
  const stats: [string, string][] = act === 'ski'
    ? [['DISTANZA', fmtDist(fi.distance)], ['QUOTA', fmtEle(fi.ele)], ...(spd ? [spd] : [])]
    : act === 'bike'
      ? [['DISTANZA', fmtDist(fi.distance)], ['SALITA', `${Math.round(fi.gain)} m`], ...(spd ? [spd] : [])]
      : [['DISTANZA', fmtDist(fi.distance)], ['QUOTA', fmtEle(fi.ele)], ['SALITA', `${Math.round(fi.gain)} m`]];
  if (fi.elapsed != null) stats.push(['TEMPO', fmtDur(fi.elapsed)]);

  // sci: etichetta durante gli impianti; sci e bici: legenda dei colori della velocità
  if (act !== 'trek' && o.prep.speed) {
    const lx = pad, ly = inset.top + pad + 132 * s;
    if (fi.lift && fi.progress > 0 && fi.progress < 1) {
      ctx.font = font(700, 30);
      const label = '🚡  In impianto';
      const w = ctx.measureText(label).width + 36 * s;
      ctx.fillStyle = 'rgba(15,23,42,0.75)';
      ctx.beginPath();
      ctx.roundRect?.(lx, ly, w, 52 * s, 26 * s);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(label, lx + 18 * s, ly + 37 * s);
    } else {
      const vmax = act === 'ski' ? 60 : 50, bw = 220 * s, bh = 10 * s;
      const g = ctx.createLinearGradient(lx, 0, lx + bw, 0);
      for (let k = 0; k <= 10; k++) g.addColorStop(k / 10, speedColor(k / 10));
      ctx.fillStyle = g;
      ctx.fillRect(lx, ly + 10 * s, bw, bh);
      ctx.font = font(600, 20);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillText('0', lx, ly + 46 * s);
      ctx.textAlign = 'right';
      ctx.fillText(`${vmax}+ km/h`, lx + bw, ly + 46 * s);
      ctx.textAlign = 'left';
    }
  }
  const colW = (W - pad * 2) / stats.length;
  const sy = H - 70 * s - inset.bottom;
  if (showStats) stats.forEach(([label, val], i) => {
    const x = pad + i * colW;
    ctx.font = font(600, 24);
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(label, x, sy - 62 * s);
    ctx.font = font(800, 52);
    ctx.fillStyle = '#fff';
    ctx.fillText(val, x, sy);
  });

  // profilo altimetrico
  const ph = 120 * s;
  if (showStats) drawProfile(
    ctx, pad, sy - 110 * s - ph, W - pad * 2, ph,
    o.prep.pts.map((p) => p.d), o.prep.ele, fi.progress,
    { line: 'rgba(255,255,255,0.9)', fill: 'rgba(255,255,255,0.18)', done: 'rgba(0,180,255,0.75)', dot: true },
  );

  if (fi.photo && o.photos?.[fi.photo.index]) drawPhoto(ctx, W, H, o.photos[fi.photo.index].img, fi.photo.phase, s, inset);

  ctx.font = font(400, 17);
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.textAlign = 'right';
  ctx.fillText(o.attribution, W - 16 * s, H - 14 * s - inset.bottom);
  ctx.restore();
}

/** Foto "a cartolina" al centro, con entrata e uscita in dissolvenza. */
function drawPhoto(
  ctx: CanvasRenderingContext2D, W: number, H: number, img: CanvasImageSource & { width: number; height: number },
  phase: number, s: number, inset: { top: number; bottom: number },
) {
  const a = Math.min(1, phase / 0.12, (1 - phase) / 0.12);
  if (a <= 0) return;
  const iw = (img as HTMLImageElement).naturalWidth || img.width, ih = (img as HTMLImageElement).naturalHeight || img.height;
  if (!iw || !ih) return;
  ctx.save();
  ctx.globalAlpha = a;
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.fillRect(0, 0, W, H);
  const maxW = W * 0.86, maxH = (H - inset.top - inset.bottom) * (W < H ? 0.5 : 0.62);
  const zoom = 0.94 + 0.06 * Math.min(1, phase / 0.25) + 0.03 * phase; // leggero avvicinamento
  const k = Math.min(maxW / iw, maxH / ih) * zoom;
  const w = iw * k, h = ih * k;
  const cx = W / 2, cy = inset.top + (H - inset.top - inset.bottom) * 0.44;
  const b = 10 * s;
  ctx.translate(cx, cy);
  ctx.rotate((-1.2 * Math.PI) / 180);
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 30 * s;
  ctx.fillStyle = '#fff';
  roundRect(ctx, -w / 2 - b, -h / 2 - b, w + 2 * b, h + 2 * b, 12 * s);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.save();
  roundRect(ctx, -w / 2, -h / 2, w, h, 6 * s);
  ctx.clip();
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  ctx.restore();
  ctx.restore();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function truncate(ctx: CanvasRenderingContext2D, t: string, max: number) {
  if (ctx.measureText(t).width <= max) return t;
  while (t.length > 1 && ctx.measureText(t + '…').width > max) t = t.slice(0, -1);
  return t + '…';
}
