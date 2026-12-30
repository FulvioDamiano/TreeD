// Meteo (Open-Meteo, gratuito e senza chiave, CC BY 4.0) e alba/tramonto per i percorsi:
// previsione alla partenza e al punto più alto all'orario stimato di passaggio, zero termico,
// avviso se l'arrivo stimato cade dopo il tramonto. Nei mesi invernali anche il pericolo valanghe.
import type { TrackPoint } from './geo';
import { routeStats } from './route';
import './mountain.css';

export const WEATHER_CREDIT = 'Meteo: Open-Meteo.com (CC BY 4.0)';

interface Hourly { time: number[]; temperature_2m: number[]; precipitation_probability: (number | null)[]; precipitation: number[];
  wind_speed_10m: number[]; wind_gusts_10m: number[]; freezing_level_height: (number | null)[]; weather_code: number[] }
interface Daily { time: number[]; sunrise: number[]; sunset: number[]; weather_code: number[]; temperature_2m_max: number[];
  temperature_2m_min: number[]; precipitation_probability_max: (number | null)[] }
export interface Forecast { elevation: number; utc_offset_seconds: number; hourly: Hourly; daily: Daily }

// ---------------- codici meteo WMO ----------------
const WMO: [number[], string, string][] = [
  [[0], '☀️', 'Sereno'],
  [[1], '🌤', 'Poco nuvoloso'],
  [[2], '⛅', 'Parz. nuvoloso'],
  [[3], '☁️', 'Coperto'],
  [[45, 48], '🌫', 'Nebbia'],
  [[51, 53, 55, 56, 57], '🌦', 'Pioviggine'],
  [[61, 63, 80, 81], '🌧', 'Pioggia'],
  [[65, 82], '🌧', 'Pioggia forte'],
  [[66, 67], '🌧', 'Pioggia gelata'],
  [[71, 73, 77, 85], '🌨', 'Neve'],
  [[75, 86], '❄️', 'Neve forte'],
  [[95], '⛈', 'Temporale'],
  [[96, 99], '⛈', 'Temporale con grandine'],
];
export function wmo(code: number): [string, string] {
  const w = WMO.find(([c]) => c.includes(code));
  return w ? [w[1], w[2]] : ['❔', '–'];
}

// ---------------- richieste ----------------
const cache = new Map<string, { t: number; p: Promise<Forecast[]> }>();
const TTL = 30 * 60_000;

/** Previsione oraria/giornaliera (7 giorni) per uno o più punti; quota opzionale per ricalcolare la temperatura. */
export function forecast(pts: { lat: number; lon: number; ele?: number | null }[]): Promise<Forecast[]> {
  const lat = pts.map((p) => p.lat.toFixed(3)).join(','), lon = pts.map((p) => p.lon.toFixed(3)).join(',');
  const ele = pts.every((p) => p.ele != null) ? pts.map((p) => Math.round(p.ele!)).join(',') : '';
  const key = `${lat}|${lon}|${ele}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < TTL) return hit.p;
  const u = new URL('https://api.open-meteo.com/v1/forecast');
  u.searchParams.set('latitude', lat);
  u.searchParams.set('longitude', lon);
  if (ele) u.searchParams.set('elevation', ele);
  u.searchParams.set('hourly', 'temperature_2m,precipitation_probability,precipitation,wind_speed_10m,wind_gusts_10m,freezing_level_height,weather_code');
  u.searchParams.set('daily', 'sunrise,sunset,weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max');
  u.searchParams.set('timezone', 'auto');
  u.searchParams.set('timeformat', 'unixtime');
  u.searchParams.set('forecast_days', '7');
  const p = (async () => {
    const c = new AbortController();
    const timer = setTimeout(() => c.abort(), 12000);
    try {
      const r = await fetch(u, { signal: c.signal });
      if (!r.ok) throw new Error(`Meteo non disponibile (${r.status})`);
      const j = await r.json();
      return (Array.isArray(j) ? j : [j]) as Forecast[];
    } finally { clearTimeout(timer); }
  })();
  cache.set(key, { t: Date.now(), p });
  p.catch(() => cache.delete(key));
  return p;
}

/** Indice dell'ora più vicina (ms). */
function hourIdx(f: Forecast, t: number) {
  const s = Math.round(t / 1000);
  let best = 0, bd = Infinity;
  f.hourly.time.forEach((h, i) => { const d = Math.abs(h - s); if (d < bd) { bd = d; best = i; } });
  return bd <= 3600 ? best : -1;
}

export const fmtClock = (t: number) => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
const dayLabel = (t: number, i: number) => i === 0 ? 'Oggi' : i === 1 ? 'Domani' :
  new Date(t).toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric' }).replace('.', '');

/** Riga meteo per un'ora: icona, temperatura, pioggia, vento. */
export function hourLine(f: Forecast, i: number) {
  const h = f.hourly;
  const [ic, txt] = wmo(h.weather_code[i]);
  const pp = h.precipitation_probability[i];
  const wind = Math.round(h.wind_speed_10m[i]), gust = Math.round(h.wind_gusts_10m[i]);
  return `<span class="wx-ic" title="${txt}">${ic}</span><b>${Math.round(h.temperature_2m[i])}°</b>` +
    `<span>💧 ${pp ?? '–'}%</span><span>💨 ${wind}${gust > wind + 15 ? `<small>/${gust}</small>` : ''} km/h</span>`;
}

const isWinter = (t = Date.now()) => { const m = new Date(t).getMonth(); return m >= 10 || m <= 4; };

// ---------------- scheda meteo del percorso ----------------
interface Card { box: HTMLElement; pts: TrackPoint[] | null; day: number; depart: string | null; timer?: ReturnType<typeof setTimeout>; token: object }
const cards = new Map<string, Card>();

function cardFor(afterId: string): Card {
  let c = cards.get(afterId);
  if (!c) {
    const box = document.createElement('div');
    box.className = 'wx-card hidden';
    document.getElementById(afterId)!.after(box);
    c = { box, pts: null, day: 0, depart: null, token: {} };
    cards.set(afterId, c);
    box.addEventListener('click', (e) => {
      const d = (e.target as HTMLElement).closest<HTMLElement>('[data-day]');
      if (d) { c!.day = Number(d.dataset.day); render(c!); }
    });
    box.addEventListener('change', (e) => {
      const t = e.target as HTMLInputElement;
      if (t.matches('.wx-depart') && t.value) { c!.depart = t.value; render(c!); }
    });
  }
  return c;
}

/** Mostra (o nasconde con pts null) la scheda meteo sotto l'elemento indicato. Le richieste sono raggruppate. */
export function showRouteWeather(afterId: string, pts: TrackPoint[] | null) {
  const c = cardFor(afterId);
  clearTimeout(c.timer);
  const sig = (a: TrackPoint[]) => [a[0], a[a.length >> 1], a[a.length - 1]];
  const same = c.pts && pts && c.pts.length === pts.length && sig(c.pts).every((q, k) => q === sig(pts)[k]);
  if (same) return;
  c.pts = pts;
  c.token = {};
  if (!pts || pts.length < 2) { c.box.classList.add('hidden'); return; }
  c.box.classList.remove('hidden');
  if (!c.box.innerHTML) c.box.innerHTML = '<div class="wx-head">☀️ Meteo</div><div class="muted">Carico le previsioni…</div>';
  // in pianificazione il percorso cambia spesso: aspetta che si stabilizzi
  c.timer = setTimeout(() => render(c), 900);
}

/** Orario di partenza proposto: le 8, oppure tra poco se è oggi e sono già passate. */
function defaultDepart(dayStart: number) {
  const now = Date.now();
  if (now > dayStart && now < dayStart + 86400_000) {
    const d = new Date(now + 15 * 60_000);
    const m = Math.ceil(d.getMinutes() / 15) * 15;
    d.setMinutes(m, 0, 0);
    if (d.getHours() >= 7) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return '08:00';
}

async function render(c: Card) {
  const pts = c.pts;
  if (!pts) return;
  const token = c.token;
  // punto più alto e tempo per arrivarci
  let hi = 0;
  pts.forEach((p, i) => { if ((p.ele ?? -Infinity) > (pts[hi].ele ?? -Infinity)) hi = i; });
  const start = pts[0], top = pts[hi];
  const hasTop = top.ele != null && start.ele != null && top.ele - start.ele > 150 && hi > 0;
  const total = routeStats(pts).time;
  const toTop = hasTop ? routeStats(pts.slice(0, hi + 1)).time : 0;
  let fc: Forecast[];
  try {
    fc = await forecast(hasTop ? [start, top] : [start]);
  } catch (e: any) {
    if (token !== c.token) return;
    c.box.innerHTML = `<div class="wx-head">☀️ Meteo</div><div class="muted">${navigator.onLine ? 'Previsioni non disponibili al momento.' : 'Previsioni non disponibili offline.'}</div>`;
    return;
  }
  if (token !== c.token) return;
  const f0 = fc[0], f1 = hasTop ? fc[1] : null;
  const days = f0.daily.time.map((t) => t * 1000);
  c.day = Math.min(c.day, days.length - 1);
  const dayStart = days[c.day];
  // l'ora del dispositivo e quella del luogo coincidono (Alpi): costruisci la partenza in ora locale
  const depart = c.depart ?? defaultDepart(dayStart);
  const [hh, mm] = depart.split(':').map(Number);
  const d0 = new Date(dayStart);
  const tStart = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate(), hh, mm).getTime();
  const tTop = tStart + toTop, tEnd = tStart + total;
  const sunrise = f0.daily.sunrise[c.day] * 1000, sunset = f0.daily.sunset[c.day] * 1000;
  const i0 = hourIdx(f0, tStart), i1 = f1 ? hourIdx(f1, tTop) : -1;
  const iFz = hourIdx(f0, Math.min(tTop, tEnd));

  const chips = days.map((t, i) => `<button class="wx-day${i === c.day ? ' active' : ''}" data-day="${i}">${dayLabel(t, i)}</button>`).join('');
  const rows: string[] = [];
  if (i0 >= 0) rows.push(`<div class="wx-row"><div class="wx-where">Partenza <small>${Math.round(f0.elevation)} m · ${fmtClock(tStart)}</small></div><div class="wx-vals">${hourLine(f0, i0)}</div></div>`);
  if (f1 && i1 >= 0) rows.push(`<div class="wx-row"><div class="wx-where">Punto più alto <small>${Math.round(f1.elevation)} m · ~${fmtClock(tTop)}</small></div><div class="wx-vals">${hourLine(f1, i1)}</div></div>`);
  if (!rows.length) rows.push('<div class="muted">Nessuna previsione oraria per questo orario.</div>');
  const fz = iFz >= 0 ? f0.hourly.freezing_level_height[iFz] : null;
  const info = [
    `🌅 Alba ${fmtClock(sunrise)}`, `🌇 Tramonto ${fmtClock(sunset)}`,
    fz != null ? `🧊 Zero termico ${Math.round(fz / 50) * 50} m` : '',
    `🏁 Arrivo ~${fmtClock(tEnd)}`,
  ].filter(Boolean).map((s) => `<span>${s}</span>`).join('');
  let warn = '';
  if (tEnd > sunset) warn = `⚠️ Arrivo stimato (${fmtClock(tEnd)}) <b>dopo il tramonto</b> (${fmtClock(sunset)}): parti prima, accorcia il giro o porta la frontale.`;
  else if (tEnd > sunset - 30 * 60_000) warn = `⚠️ Arrivo stimato (${fmtClock(tEnd)}) a ridosso del tramonto (${fmtClock(sunset)}): poco margine.`;
  else if (tStart < sunrise - 30 * 60_000) warn = `🔦 Partenza prima dell'alba (${fmtClock(sunrise)}): serve la frontale.`;
  const storm = [i0, i1].some((i, k) => i >= 0 && (k === 0 ? f0 : f1!).hourly.weather_code[i] >= 95);
  if (storm) warn += `${warn ? '<br>' : ''}⛈ Temporali previsti: valuta di anticipare o rinunciare.`;

  c.box.innerHTML = `<div class="wx-head">☀️ Meteo <label class="wx-time">partenza <input type="time" class="wx-depart" value="${depart}" step="900" /></label></div>
    <div class="wx-days">${chips}</div>
    ${rows.join('')}
    <div class="wx-info">${info}</div>
    ${warn ? `<div class="wx-warn${tEnd > sunset ? ' bad' : ''}">${warn}</div>` : ''}
    <div class="wx-ava"></div>
    <div class="wx-credit">${WEATHER_CREDIT.replace(' (CC BY 4.0)', '')}</div>`;

  // valanghe: solo d'inverno e per oggi/domani (il bollettino vale per un giorno)
  if (isWinter(tStart) && c.day <= 1) {
    const box = c.box.querySelector<HTMLElement>('.wx-ava')!;
    try {
      const { avalancheAt, avalancheHtml } = await import('./avalanche');
      const a = await avalancheAt(hasTop ? top : start, tStart);
      if (token !== c.token || !box.isConnected) return;
      box.innerHTML = avalancheHtml(a, true);
    } catch { /* senza bollettino resta solo il meteo */ }
  }
}

// ---------------- meteo nel centro della mappa ----------------
/** Contenuto della finestra "Meteo qui": ora attuale, prossimi giorni, alba/tramonto, valanghe in inverno. */
export async function centerWeatherHtml(p: { lat: number; lon: number }): Promise<string> {
  const [f] = await forecast([p]);
  const now = Date.now();
  const i = hourIdx(f, now);
  const d = f.daily;
  const fz = i >= 0 ? f.hourly.freezing_level_height[i] : null;
  const daysHtml = d.time.slice(0, 5).map((t, k) => {
    const [ic, txt] = wmo(d.weather_code[k]);
    return `<div class="wx-dd"><small>${dayLabel(t * 1000, k)}</small><span class="wx-ic" title="${txt}">${ic}</span>
      <b>${Math.round(d.temperature_2m_max[k])}°</b><small>${Math.round(d.temperature_2m_min[k])}°</small><small>💧${d.precipitation_probability_max[k] ?? '–'}%</small></div>`;
  }).join('');
  let ava = '';
  if (isWinter()) {
    try {
      const { avalancheAt, avalancheHtml } = await import('./avalanche');
      ava = avalancheHtml(await avalancheAt(p, now), false);
    } catch { ava = ''; }
  }
  return `<div class="wx-card wx-dialog">
    <div class="muted wx-sub">${p.lat.toFixed(4)}, ${p.lon.toFixed(4)} · quota del punto ${Math.round(f.elevation)} m</div>
    ${i >= 0 ? `<div class="wx-row"><div class="wx-where">Adesso</div><div class="wx-vals">${hourLine(f, i)}</div></div>` : ''}
    <div class="wx-daily">${daysHtml}</div>
    <div class="wx-info"><span>🌅 Alba ${fmtClock(d.sunrise[0] * 1000)}</span><span>🌇 Tramonto ${fmtClock(d.sunset[0] * 1000)}</span>
      ${fz != null ? `<span>🧊 Zero termico ${Math.round(fz / 50) * 50} m</span>` : ''}</div>
    ${ava ? `<div class="wx-ava">${ava}</div>` : ''}
    <div class="wx-credit">${WEATHER_CREDIT.replace(' (CC BY 4.0)', '')}</div>
  </div>`;
}
