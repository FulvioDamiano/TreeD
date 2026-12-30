// Interfaccia del diario: elenco filtrabile, modifica delle voci, pagina statistiche.
import { deleteJournal, getTrack, listJournal, listPhotos, listTracks, putJournal } from './db';
import {
  applyFilter, entryFromTrack, labelsFor, numbersFromTrack, records, series, toCsv, totals, yearsOf,
  type Filter, type JournalEntry, type Metric,
} from './journal';
import { ACT, ACTIVITIES, actOf, type Activity } from './activity';
import { fmtDate, fmtDist, type TrackMeta } from './geo';

export interface DiaryDeps {
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
  toast: (msg: string, ms?: number) => void;
  openTrack: (id: string) => void;
  share: (filename: string, blob: Blob, title: string) => Promise<string>;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Ore e minuti, es. "3 h 25 min". */
export function fmtHours(ms: number | null | undefined): string {
  if (!ms) return '–';
  const m = Math.round(ms / 60_000);
  const h = Math.floor(m / 60);
  return h ? `${h} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
}
const fmtKm = (m: number) => `${(m / 1000).toLocaleString('it-IT', { maximumFractionDigits: m < 100_000 ? 1 : 0 })} km`;
const fmtInt = (n: number) => Math.round(n).toLocaleString('it-IT');

let entries: JournalEntry[] = [];
let deps: DiaryDeps;
const filter: Filter = { period: 'all', text: '', ...JSON.parse(localStorage.getItem('diaryFilter') ?? '{}') };
let metric: Metric = 'distance';

const saveFilter = () => localStorage.setItem('diaryFilter', JSON.stringify(filter));

// ---------------- sincronizzazione con le tracce ----------------
export async function onTrackSaved(meta: TrackMeta) {
  await putJournal(entryFromTrack(meta));
}
export async function onTrackRenamed(meta: TrackMeta, oldName: string) {
  const all = await listJournal();
  const e = all.find((x) => x.trackId === meta.id);
  // aggiorna il nome solo se nel diario non era stato cambiato a mano
  if (e && e.name === oldName) await putJournal({ ...e, name: meta.name });
}
export async function onTrackDeleted(trackId: string) {
  const all = await listJournal();
  for (const e of all.filter((x) => x.trackId === trackId)) await putJournal({ ...e, trackId: null });
}

/** Prima volta: crea le voci del diario per le tracce salvate prima che esistesse. */
async function migrate() {
  if (localStorage.getItem('journalInit')) return;
  const [tracks, all] = await Promise.all([listTracks(), listJournal()]);
  const linked = new Set(all.map((e) => e.trackId));
  for (const t of tracks) if (!linked.has(t.id)) await putJournal(entryFromTrack(t));
  localStorage.setItem('journalInit', '1');
}

// ---------------- filtri condivisi (pannello e pagina statistiche) ----------------
function fillPeriods(sel: HTMLSelectElement) {
  const years = yearsOf(entries);
  const opts: [string, string][] = [
    ['all', 'Tutto'], ['year', "Quest'anno"], ['last30', 'Ultimi 30 giorni'], ['last365', 'Ultimi 12 mesi'],
    ...years.filter((y) => y !== new Date().getFullYear()).map((y): [string, string] => [`y${y}`, String(y)]),
    ['custom', 'Intervallo…'],
  ];
  sel.innerHTML = opts.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  sel.value = opts.some(([v]) => v === filter.period) ? filter.period : 'all';
}

function bindFilters(prefix: 'f' | 's', onChange: () => void) {
  const per = $<HTMLSelectElement>(`${prefix}Period`);
  const act = $<HTMLSelectElement>(`${prefix}Act`);
  act.addEventListener('change', () => { filter.act = act.value as Filter['act']; saveFilter(); onChange(); });
  const txt = $<HTMLInputElement>(`${prefix}Text`);
  const from = $<HTMLInputElement>(`${prefix}From`);
  const to = $<HTMLInputElement>(`${prefix}To`);
  per.addEventListener('change', () => { filter.period = per.value as Filter['period']; saveFilter(); onChange(); });
  txt.addEventListener('input', () => { filter.text = txt.value; saveFilter(); onChange(); });
  from.addEventListener('change', () => { filter.from = from.value; saveFilter(); onChange(); });
  to.addEventListener('change', () => { filter.to = to.value; saveFilter(); onChange(); });
}

function syncFilterInputs(prefix: 'f' | 's') {
  fillPeriods($<HTMLSelectElement>(`${prefix}Period`));
  $<HTMLInputElement>(`${prefix}Text`).value = filter.text;
  $<HTMLSelectElement>(`${prefix}Act`).value = filter.act ?? 'all';
  $<HTMLInputElement>(`${prefix}From`).value = filter.from ?? '';
  $<HTMLInputElement>(`${prefix}To`).value = filter.to ?? '';
  $(`${prefix}Custom`).classList.toggle('hidden', filter.period !== 'custom');
}

const tiles = (items: [string, string][]) =>
  items.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('');

// ---------------- pannello diario ----------------
export async function refreshDiary() {
  entries = await listJournal();
  syncFilterInputs('f');
  renderPanel();
}

function renderPanel() {
  $('fCustom').classList.toggle('hidden', filter.period !== 'custom');
  const list = applyFilter(entries, filter);
  const t = totals(list);
  const L = labelsFor(filter.act);
  const per = $<HTMLSelectElement>('fPeriod');
  const perLabel = per.selectedOptions[0]?.textContent ?? 'Tutto';
  // card riepilogo del periodo: pochi numeri grandi
  $('jTotals').innerHTML = `<div class="sum-head"><span>${esc(perLabel === 'Tutto' ? 'Da sempre' : perLabel)}</span><b>${t.count} ${t.count === 1 ? 'uscita' : 'uscite'}</b></div>
    <div class="sum-nums">
      <div><b>${fmtInt(t.distance / 1000)}</b><small>${L.km}</small></div>
      <div><b>${fmtInt(t.gain)}</b><small>${L.gain} (m)</small></div>
      <div><b>${fmtHours(t.movingTime)}</b><small>${L.time}</small></div>
    </div>`;
  $('jFun').innerHTML = funFacts(list, filter.act === 'ski').map(([ico, txt]) => `<div class="fun-card"><span class="fun-ico">${ico}</span><span>${txt}</span></div>`).join('');
  const ul = $('journalList');
  if (!list.length) {
    ul.innerHTML = `<li class="empty">${entries.length ? 'Nessuna uscita con questi filtri.' : 'Il diario è vuoto. Le escursioni salvate compaiono qui; puoi anche aggiungerle a mano.'}</li>`;
    return;
  }
  ul.innerHTML = list.map((e) => {
    const a = actOf(e);
    const ski = a === 'ski';
    return `
    <li data-id="${e.id}" class="diary-card act-${a}">
      <div class="dc-art"${e.trackId ? ` data-track="${e.trackId}"` : ''}>${sparkCache.get(e.trackId ?? '') ?? `<span class="dc-ico">${ACT[a].icon}</span>`}</div>
      <div class="dc-main">
        <div class="dc-top"><span class="act-badge">${ACT[a].label}</span><span class="dc-date">${fmtDate(e.date)}</span></div>
        <b class="dc-name">${esc(e.name)}</b>
        <div class="dc-nums"><span><b>${fmtKm(e.distance).replace(' km', '')}</b> km</span><span><b>${fmtInt(e.gain)}</b> m ${ski ? 'D−' : 'D+'}</span>${e.movingTime ? `<span>${fmtHours(e.movingTime)}</span>` : ''}</div>
        ${e.notes ? `<span class="entry-notes">${esc(e.notes.slice(0, 120))}</span>` : ''}
        ${e.trackId ? `<div class="dc-photos" data-photos="${e.trackId}"></div>` : ''}
      </div>
    </li>`;
  }).join('');
  ul.querySelectorAll<HTMLLIElement>('li[data-id]').forEach((li) =>
    li.addEventListener('click', () => editEntry(entries.find((e) => e.id === li.dataset.id)!)));
  void fillArt(ul);
}

// ---------------- card: mini traccia e foto (calcolate una volta, poi in memoria) ----------------
const sparkCache = new Map<string, string>();
const photoCache = new Map<string, string[]>();
let artRun = 0;
async function fillArt(ul: HTMLElement) {
  const run = ++artRun;
  const arts = [...ul.querySelectorAll<HTMLElement>('.dc-art[data-track]')].slice(0, 40);
  for (const el of arts) {
    if (run !== artRun) return;
    const id = el.dataset.track!;
    if (!sparkCache.has(id)) {
      const tr = await getTrack(id).catch(() => null);
      sparkCache.set(id, tr ? sparkSvg(tr.points) : '');
    }
    const svg = sparkCache.get(id);
    if (svg) el.innerHTML = svg;
    const box = ul.querySelector<HTMLElement>(`[data-photos="${id}"]`);
    if (box) {
      if (!photoCache.has(id)) {
        const ph = await listPhotos(id).catch(() => []);
        photoCache.set(id, ph.slice(0, 4).map((p) => URL.createObjectURL(p.thumb)));
      }
      box.innerHTML = photoCache.get(id)!.map((u) => `<span style="background-image:url(${u})"></span>`).join('');
    }
  }
}
/** Disegno della traccia vista dall'alto (pochi punti, SVG). */
function sparkSvg(pts: { lat: number; lon: number }[]): string {
  if (pts.length < 2) return '';
  const step = Math.max(1, Math.floor(pts.length / 60));
  const sel = pts.filter((_, i) => i % step === 0);
  const k = Math.cos((sel[0].lat * Math.PI) / 180);
  const xs = sel.map((p) => p.lon * k), ys = sel.map((p) => -p.lat);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const span = Math.max(x1 - x0, y1 - y0) || 1e-6;
  const S = 56, P = 6;
  const ox = (S - ((x1 - x0) / span) * (S - 2 * P)) / 2, oy = (S - ((y1 - y0) / span) * (S - 2 * P)) / 2;
  const d = sel.map((_, i) => `${i ? 'L' : 'M'}${(ox + ((xs[i] - x0) / span) * (S - 2 * P)).toFixed(1)} ${(oy + ((ys[i] - y0) / span) * (S - 2 * P)).toFixed(1)}`).join('');
  const last = d.match(/[ML]([\d.]+) ([\d.]+)$/)!;
  const first = d.match(/^M([\d.]+) ([\d.]+)/)!;
  return `<svg viewBox="0 0 ${S} ${S}" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`
    + `<circle cx="${first[1]}" cy="${first[2]}" r="3" class="dc-start"/><circle cx="${last[1]}" cy="${last[2]}" r="3" class="dc-end"/></svg>`;
}

// ---------------- curiosità calcolate dai dati ----------------
function funFacts(list: JournalEntry[], ski: boolean): [string, string][] {
  if (!list.length) return [];
  const out: [string, string][] = [];
  const t = totals(list);
  if (t.gain > 0) {
    const eiffel = t.gain / 330, everest = (t.gain / 8849) * 100;
    out.push(['🗼', everest >= 100
      ? `Hai ${ski ? 'sciato' : 'salito'} <b>${(everest / 100).toLocaleString('it-IT', { maximumFractionDigits: 1 })} volte l'Everest</b>`
      : `Hai ${ski ? 'sciato in discesa' : 'salito'} <b>${eiffel.toLocaleString('it-IT', { maximumFractionDigits: eiffel < 10 ? 1 : 0 })} volte la Torre Eiffel</b> (${everest.toLocaleString('it-IT', { maximumFractionDigits: 0 })}% dell'Everest)`]);
  }
  const longest = list.reduce((a, b) => (b.distance > a.distance ? b : a));
  if (longest.distance > 0) out.push(['📏', `L'uscita più lunga: <b>${esc(longest.name)}</b>, ${fmtKm(longest.distance)}`]);
  // settimane di fila con almeno un'uscita (fino a questa o alla scorsa settimana)
  const wk = (d: number) => Math.floor((d / 86_400_000 + 3) / 7);
  const weeks = new Set(list.map((e) => wk(e.date)));
  let w = wk(Date.now());
  if (!weeks.has(w)) w--;
  let streak = 0;
  while (weeks.has(w)) { streak++; w--; }
  if (streak >= 2) out.push(['🔥', `<b>${streak} settimane di fila</b> con almeno un'uscita`]);
  // mese record per km
  const months = new Map<string, number>();
  for (const e of list) { const d = new Date(e.date); const k = `${d.getFullYear()}-${d.getMonth()}`; months.set(k, (months.get(k) ?? 0) + e.distance); }
  if (months.size > 1) {
    const [k, v] = [...months].reduce((a, b) => (b[1] > a[1] ? b : a));
    const [y, m] = k.split('-').map(Number);
    out.push(['🏆', `Mese record: <b>${new Date(y, m, 1).toLocaleDateString('it-IT', { month: 'long', year: 'numeric' })}</b>, ${fmtKm(v)}`]);
  }
  return out;
}

function entrySub(e: JournalEntry) {
  const a = actOf(e);
  const bits = [fmtDate(e.date), fmtDist(e.distance)];
  if (a === 'ski') {
    bits.push(`D− ${Math.round(e.gain)} m`);
    if (e.runs) bits.push(`${e.runs} ${e.runs === 1 ? 'discesa' : 'discese'}`);
  } else bits.push(`D+ ${Math.round(e.gain)} m`);
  if (a !== 'ski' && e.maxEle != null) bits.push(`max ${Math.round(e.maxEle)} m`);
  if (e.maxSpeed) bits.push(`${Math.round(e.maxSpeed * 3.6)} km/h max`);
  bits.push(fmtHours(e.movingTime));
  return bits.join(' · ');
}

// ---------------- modifica / nuova voce ----------------
const toDateInput = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const toHm = (ms: number | null) => {
  if (!ms) return '';
  const m = Math.round(ms / 60_000);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};
const parseHm = (s: string): number | null => {
  const m = s.trim().match(/^(\d{1,3})(?:[:.,h ]\s*(\d{1,2}))?/);
  return m ? (parseInt(m[1], 10) * 60 + (m[2] ? parseInt(m[2], 10) : 0)) * 60_000 : null;
};
const num = (s: string) => { const v = parseFloat(s.replace(',', '.')); return isFinite(v) ? v : null; };

async function editEntry(e: JournalEntry | null) {
  const isNew = !e;
  const v: JournalEntry = e ?? {
    id: crypto.randomUUID(), trackId: null, date: Date.now(), name: '', distance: 0, gain: 0, maxEle: null, movingTime: null, notes: '',
    activity: filter.act && filter.act !== 'all' ? filter.act : 'trek',
  };
  const a0 = actOf(v);
  const buttons = [
    ...(isNew ? [] : [{ id: 'delete', label: 'Elimina', cls: 'danger' }]),
    ...(v.trackId ? [{ id: 'track', label: 'Apri traccia' }] : []),
    { id: 'cancel', label: 'Annulla' },
    { id: 'save', label: 'Salva', cls: 'primary' },
  ];
  const r = await deps.dialog(`
    <h3>${isNew ? 'Nuova uscita' : 'Modifica uscita'}</h3>
    <div class="form">
      <label>Nome<input id="eName" type="text" maxlength="80" value="${esc(v.name)}" placeholder="Es. Rifugio Locatelli" /></label>
      <label>Attività<select id="eAct">${ACTIVITIES.map((a) => `<option value="${a}"${a === a0 ? ' selected' : ''}>${ACT[a].icon} ${ACT[a].label}</option>`).join('')}</select></label>
      <div class="row">
        <label>Data<input id="eDate" type="date" value="${toDateInput(v.date)}" /></label>
        <label>Km<input id="eKm" inputmode="decimal" value="${v.distance ? (v.distance / 1000).toFixed(2).replace('.', ',') : ''}" /></label>
      </div>
      <div class="row">
        <label>${a0 === 'ski' ? 'Discesa sciata (m)' : 'Dislivello (m)'}<input id="eGain" inputmode="numeric" value="${v.gain ? Math.round(v.gain) : ''}" /></label>
        <label>Quota max (m)<input id="eMax" inputmode="numeric" value="${v.maxEle != null ? Math.round(v.maxEle) : ''}" /></label>
      </div>
      <label>Tempo in movimento (ore:minuti)<input id="eTime" inputmode="numeric" placeholder="3:45" value="${toHm(v.movingTime)}" /></label>
      <label>Note<textarea id="eNotes" maxlength="1000">${esc(v.notes ?? '')}</textarea></label>
    </div>`, buttons);
  const box = r.box;
  const val = (id: string) => (box.querySelector(`#${id}`) as HTMLInputElement).value;

  if (r.id === 'track' && v.trackId) { deps.openTrack(v.trackId); return; }
  if (r.id === 'delete') {
    const c = await deps.dialog(`<h3>Eliminare “${esc(v.name)}” dal diario?</h3><p>La traccia, se esiste, non viene eliminata.</p>`,
      [{ id: 'no', label: 'Annulla' }, { id: 'yes', label: 'Elimina', cls: 'danger' }]);
    if (c.id === 'yes') { await deleteJournal(v.id); await refreshDiary(); refreshStats(); }
    return;
  }
  if (r.id !== 'save') return;
  const activity = val('eAct') as Activity;
  const name = val('eName').trim() || ACT[activity].name;
  const date = val('eDate') ? new Date(val('eDate') + 'T12:00').getTime() : v.date;
  const km = num(val('eKm'));
  const updated: JournalEntry = {
    ...v,
    name,
    date,
    distance: km != null ? km * 1000 : 0,
    gain: num(val('eGain')) ?? 0,
    maxEle: num(val('eMax')),
    movingTime: parseHm(val('eTime')),
    activity,
    notes: val('eNotes').trim(),
  };
  await putJournal(updated);
  await refreshDiary();
  refreshStats();
  deps.toast(isNew ? 'Uscita aggiunta al diario' : 'Modifiche salvate');
}

// ---------------- pagina statistiche ----------------
const metricTitle = (m: Metric) => {
  const L = labelsFor(filter.act);
  return { distance: filter.act === 'ski' ? 'Km sciati' : 'Chilometri', gain: L.gainLong, movingTime: L.hours, count: 'Numero di uscite' }[m];
};
const fmtMetric = (m: Metric, v: number) =>
  m === 'distance' ? fmtKm(v) : m === 'gain' ? `${fmtInt(v)} m` : m === 'movingTime' ? fmtHours(v) : `${v} ${v === 1 ? 'uscita' : 'uscite'}`;
const axisValue = (m: Metric, v: number) =>
  m === 'distance' ? fmtInt(v / 1000) : m === 'movingTime' ? fmtInt(v / 3_600_000) : fmtInt(v);
const scaleOf = (m: Metric) => (m === 'distance' ? 1000 : m === 'movingTime' ? 3_600_000 : 1);

function refreshStats() {
  if ($('statsPage').classList.contains('hidden')) return;
  syncFilterInputs('s');
  const list = applyFilter(entries, filter);
  const t = totals(list);
  const L = labelsFor(filter.act);
  $('sTotals').innerHTML = tiles([
    ['Uscite', String(t.count)],
    [L.km, fmtInt(t.distance / 1000)],
    [L.gain, `${fmtInt(t.gain)}<small> m</small>`],
    [L.time, fmtHours(t.movingTime)],
  ]);
  const n = Math.max(1, t.count);
  $('sAverages').innerHTML = tiles([
    ['Media km', t.count ? fmtKm(t.distance / n).replace(' km', '') : '–'],
    [filter.act === 'ski' ? 'Media D−' : 'Media D+', t.count ? `${fmtInt(t.gain / n)}<small> m</small>` : '–'],
    ['Quota max', t.maxEle != null ? `${fmtInt(t.maxEle)}<small> m</small>` : '–'],
  ]);
  const recs = records(list, { dist: fmtDist, dur: fmtHours });
  $('sRecords').innerHTML = recs.length
    ? recs.map((r) => `<li data-id="${r.entry.id}"><div><span>${r.label}</span>${esc(r.entry.name)} · ${fmtDate(r.entry.date)}</div><b>${r.value}</b></li>`).join('')
    : '<li class="empty-note">Nessun dato</li>';
  $('sRecords').querySelectorAll<HTMLLIElement>('li[data-id]').forEach((li) =>
    li.addEventListener('click', () => editEntry(entries.find((e) => e.id === li.dataset.id)!)));
  drawChart(list);
}

let bars: { x: number; w: number; label: string; value: number }[] = [];
let selected: number | null = null;

function drawChart(list: JournalEntry[]) {
  $('chartTitle').textContent = metricTitle(metric);
  $('chartTip').classList.add('hidden');
  selected = null;
  const data = series(list, filter, metric);
  const c = $<HTMLCanvasElement>('chart');
  const dpr = devicePixelRatio || 1;
  const W = c.clientWidth, H = c.clientHeight;
  c.width = W * dpr; c.height = H * dpr;
  const ctx = c.getContext('2d')!;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.body);
  const muted = css.getPropertyValue('--muted').trim() || '#93a0ae';

  if (!data.length) {
    ctx.fillStyle = muted; ctx.font = '14px system-ui'; ctx.textAlign = 'center';
    ctx.fillText('Nessun dato nel periodo', W / 2, H / 2);
    bars = [];
    return;
  }
  const left = 34, right = 6, top = 10, bottom = 24;
  const pw = W - left - right, ph = H - top - bottom;
  const max = Math.max(...data.map((d) => d.value), 0);
  // tacche "pulite" sull'asse y
  const unit = scaleOf(metric);
  const rawStep = (max / unit || 1) / 3;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const step = ([1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= rawStep) ?? rawStep) * unit;
  const top_ = Math.max(step, Math.ceil(max / step) * step);
  const Y = (v: number) => top + ph - (v / top_) * ph;

  // griglia recessiva
  ctx.font = '11px system-ui';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let v = 0; v <= top_ + 1e-9; v += step) {
    ctx.strokeStyle = v === 0 ? (css.getPropertyValue('--chart-axis').trim() || '#3b5566') : (css.getPropertyValue('--chart-grid').trim() || '#1f3442');
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(left, Math.round(Y(v)) + 0.5); ctx.lineTo(W - right, Math.round(Y(v)) + 0.5); ctx.stroke();
    ctx.fillStyle = muted;
    ctx.fillText(axisValue(metric, v), left - 6, Y(v));
  }

  // barre: estremità arrotondata 4px, base piatta, 2px di spazio tra barre
  const slot = pw / data.length;
  const bw = Math.max(2, Math.min(28, slot - 2));
  bars = data.map((d, i) => ({ x: left + i * slot + (slot - bw) / 2, w: bw, label: d.label, value: d.value }));
  ctx.fillStyle = css.getPropertyValue('--accent').trim() || '#0ea5e9';
  for (const b of bars) {
    if (b.value <= 0) continue;
    const y = Y(b.value), h = top + ph - y;
    const r = Math.min(4, b.w / 2, h);
    ctx.beginPath();
    ctx.moveTo(b.x, top + ph);
    ctx.lineTo(b.x, y + r);
    ctx.quadraticCurveTo(b.x, y, b.x + r, y);
    ctx.lineTo(b.x + b.w - r, y);
    ctx.quadraticCurveTo(b.x + b.w, y, b.x + b.w, y + r);
    ctx.lineTo(b.x + b.w, top + ph);
    ctx.closePath();
    ctx.fill();
  }

  // etichette asse x, diradate per non sovrapporsi
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = muted;
  const every = Math.ceil(data.length / Math.max(1, Math.floor(pw / 34)));
  bars.forEach((b, i) => { if (i % every === 0) ctx.fillText(b.label, b.x + b.w / 2, top + ph + 6); });
}

function showTip(clientX: number) {
  const c = $<HTMLCanvasElement>('chart');
  const rect = c.getBoundingClientRect();
  const x = clientX - rect.left;
  // area di tocco = intera colonna, più larga della barra
  const slot = bars.length > 1 ? bars[1].x - bars[0].x : rect.width;
  const i = bars.findIndex((b) => x >= b.x - (slot - b.w) / 2 && x < b.x + b.w + (slot - b.w) / 2);
  const tip = $('chartTip');
  if (i < 0) { tip.classList.add('hidden'); selected = null; return; }
  selected = i;
  const b = bars[i];
  tip.innerHTML = `${esc(b.label)}<b>${fmtMetric(metric, b.value)}</b>`;
  tip.classList.remove('hidden');
  const half = tip.offsetWidth / 2;
  tip.style.left = `${Math.min(rect.width - half, Math.max(half, b.x + b.w / 2))}px`;
}

// ---------------- avvio ----------------
export async function initDiary(d: DiaryDeps) {
  deps = d;
  await migrate();
  bindFilters('f', renderPanel);
  bindFilters('s', refreshStats);
  $('btnAddEntry').addEventListener('click', () => editEntry(null));
  $('btnStats').addEventListener('click', () => { $('statsPage').classList.remove('hidden'); refreshStats(); });
  $('btnStatsBack').addEventListener('click', () => { $('statsPage').classList.add('hidden'); syncFilterInputs('f'); renderPanel(); });
  $('sMetric').querySelectorAll<HTMLButtonElement>('button').forEach((b) =>
    b.addEventListener('click', () => {
      metric = b.dataset.m as Metric;
      $('sMetric').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      drawChart(applyFilter(entries, filter));
    }));
  const chart = $('chart');
  chart.addEventListener('pointerdown', (e) => showTip(e.clientX));
  chart.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' || selected != null) showTip(e.clientX); });
  chart.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') $('chartTip').classList.add('hidden'); });
  window.addEventListener('resize', () => refreshStats());
  $('btnCsv').addEventListener('click', async () => {
    const list = applyFilter(entries, filter);
    if (!list.length) return deps.toast('Nessuna uscita da esportare');
    const where = await deps.share(`diario_TreeD_${toDateInput(Date.now())}.csv`,
      new Blob([toCsv(list)], { type: 'text/csv' }), 'Diario TreeD');
    if (where) deps.toast(where);
  });
  await refreshDiary();
}

/** La traccia è stata modificata (es. tagliata): aggiorna i numeri della voce collegata. */
export async function onTrackEdited(meta: TrackMeta) {
  const all = await listJournal();
  const e = all.find((x) => x.trackId === meta.id);
  if (!e) return;
  const n = numbersFromTrack(meta);
  await putJournal({ ...e, ...n, movingTime: n.movingTime ?? e.movingTime });
}
