// Ricerca di luoghi (rifugi, cime, paesi, parcheggi…) con Photon (komoot), basato su
// OpenStreetMap: gratuito, senza chiave, adatto alla ricerca mentre si scrive.
// Accetta anche coordinate scritte a mano ("46.45, 11.63").

export interface Place {
  name: string;
  detail: string;
  lat: number;
  lon: number;
  icon: string;
  kind: string;
}

const KIND: Record<string, [string, string]> = {
  alpine_hut: ['🏠', 'Rifugio'],
  wilderness_hut: ['⛺', 'Bivacco'],
  shelter: ['⛺', 'Riparo'],
  hut: ['🏠', 'Baita'],
  peak: ['⛰', 'Cima'],
  volcano: ['⛰', 'Vulcano'],
  saddle: ['🏔', 'Passo / sella'],
  mountain_pass: ['🏔', 'Passo'],
  ridge: ['🏔', 'Cresta'],
  glacier: ['🧊', 'Ghiacciaio'],
  water: ['💧', 'Lago'],
  lake: ['💧', 'Lago'],
  spring: ['💧', 'Sorgente'],
  waterfall: ['💧', 'Cascata'],
  valley: ['🏞', 'Valle'],
  viewpoint: ['👁', 'Punto panoramico'],
  parking: ['🅿️', 'Parcheggio'],
  city: ['🏙', 'Città'],
  town: ['🏘', 'Paese'],
  village: ['🏘', 'Paese'],
  hamlet: ['🏘', 'Frazione'],
  locality: ['📍', 'Località'],
  isolated_dwelling: ['🏡', 'Località'],
  hotel: ['🛏', 'Albergo'],
  guest_house: ['🛏', 'Pensione'],
  restaurant: ['🍽', 'Ristorante'],
  station: ['🚉', 'Stazione'],
  halt: ['🚉', 'Fermata'],
  bus_stop: ['🚌', 'Fermata bus'],
  cable_car: ['🚡', 'Funivia'],
  gondola: ['🚡', 'Cabinovia'],
  chair_lift: ['🚡', 'Seggiovia'],
  aerialway: ['🚡', 'Impianto'],
  attraction: ['⭐', 'Attrazione'],
  church: ['⛪', 'Chiesa'],
  chapel: ['⛪', 'Cappella'],
  wayside_shrine: ['⛪', 'Capitello'],
  cross: ['✝', 'Croce'],
};

/** Coordinate scritte a mano: "46.45, 11.63" o "46,45 11,63". */
export function parseCoords(q: string): Place | null {
  const m = q.trim().match(/^(-?\d{1,2}(?:[.,]\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:[.,]\d+)?)$/);
  if (!m) return null;
  const lat = parseFloat(m[1].replace(',', '.')), lon = parseFloat(m[2].replace(',', '.'));
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, detail: 'Coordinate', lat, lon, icon: '📍', kind: 'coords' };
}

let ctrl: AbortController | null = null;
/** Photon a volte non risponde: in quel caso per 10 minuti si usa direttamente Nominatim. */
let photonDownUntil = 0;
let lastNominatim = 0;

/** true se la ricerca sta usando il servizio di riserva (più lento: niente ricerca a ogni lettera). */
export const usingFallback = () => Date.now() < photonDownUntil;

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** fetch con tempo massimo, annullabile anche dall'esterno. */
async function fetchJson(u: URL, outer: AbortSignal, ms: number): Promise<any> {
  if (outer.aborted) throw abortError();
  const c = new AbortController();
  const stop = () => c.abort();
  outer.addEventListener('abort', stop);
  const timer = setTimeout(stop, ms);
  try {
    const res = await fetch(u, { signal: c.signal });
    if (!res.ok) throw new Error(`Ricerca non disponibile (${res.status})`);
    return await res.json();
  } catch (e) {
    throw outer.aborted ? abortError() : e;
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', stop);
  }
}

function place(name: string, kind: string, where: (string | null | undefined)[], lat: number, lon: number, extra = ''): Place {
  const [icon, label] = KIND[kind] ?? ['📍', ''];
  const w = where.filter((v): v is string => !!v && v !== name).filter((v, i, a) => a.indexOf(v) === i).join(', ');
  return { name, detail: [label, w, extra].filter(Boolean).join(' · '), lat, lon, icon, kind };
}

function dedupe(list: Place[]) {
  const seen = new Set<string>();
  return list.filter((p) => {
    const k = `${p.name}|${p.kind}|${p.lat.toFixed(3)}|${p.lon.toFixed(3)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function photon(q: string, near: { lat: number; lon: number } | undefined, signal: AbortSignal): Promise<Place[]> {
  const u = new URL('https://photon.komoot.io/api/');
  u.searchParams.set('q', q);
  u.searchParams.set('limit', '10');
  if (near) {
    u.searchParams.set('lat', near.lat.toFixed(4));
    u.searchParams.set('lon', near.lon.toFixed(4));
    u.searchParams.set('location_bias_scale', '0.3');
  }
  const js = await fetchJson(u, signal, 5000);
  const out: Place[] = [];
  for (const f of js.features ?? []) {
    const p = f.properties ?? {};
    const [lon, lat] = f.geometry?.coordinates ?? [];
    const name: string = p.name ?? p.street ?? p.city ?? '';
    if (lat == null || lon == null || !name) continue;
    out.push(place(name, KIND[p.osm_value] ? p.osm_value : p.type, [p.city, p.county, p.countrycode !== 'IT' ? p.country : null], lat, lon));
  }
  return dedupe(out);
}

/** Nominatim (OpenStreetMap): riserva. Regole d'uso: al massimo una richiesta al secondo. */
async function nominatim(q: string, near: { lat: number; lon: number } | undefined, signal: AbortSignal): Promise<Place[]> {
  const wait = lastNominatim + 1100 - Date.now();
  if (wait > 0) await new Promise<void>((res, rej) => {
    const t = setTimeout(res, wait);
    signal.addEventListener('abort', () => { clearTimeout(t); rej(abortError()); });
  });
  lastNominatim = Date.now();
  const u = new URL('https://nominatim.openstreetmap.org/search');
  u.searchParams.set('q', q);
  u.searchParams.set('format', 'jsonv2');
  u.searchParams.set('limit', '10');
  u.searchParams.set('addressdetails', '1');
  u.searchParams.set('extratags', '1');
  u.searchParams.set('accept-language', 'it');
  if (near) {
    const d = 1.5; // privilegia (senza limitare) una zona di circa 150 km intorno alla mappa
    u.searchParams.set('viewbox', [near.lon - d, near.lat + d, near.lon + d, near.lat - d].map((v) => v.toFixed(3)).join(','));
  }
  const js = await fetchJson(u, signal, 10000);
  const out: Place[] = [];
  for (const r of Array.isArray(js) ? js : []) {
    const lat = parseFloat(r.lat), lon = parseFloat(r.lon);
    const a = r.address ?? {};
    const name: string = r.name || String(r.display_name ?? '').split(',')[0];
    if (!isFinite(lat) || !isFinite(lon) || !name) continue;
    const ele = parseFloat(r.extratags?.ele);
    out.push(place(name, r.type, [a.village ?? a.town ?? a.city ?? a.municipality ?? a.hamlet, a.county, a.country_code !== 'it' ? a.country : null],
      lat, lon, isFinite(ele) ? `${Math.round(ele)} m` : ''));
  }
  return dedupe(out);
}

/** Cerca luoghi; `near` privilegia i risultati vicini (es. il centro della mappa). */
export async function searchPlaces(q: string, near?: { lat: number; lon: number }): Promise<Place[]> {
  const c = parseCoords(q);
  if (c) return [c];
  ctrl?.abort();
  const my = (ctrl = new AbortController());
  if (!usingFallback()) {
    try {
      return await photon(q, near, my.signal);
    } catch (e) {
      if (my.signal.aborted) throw e;
      console.warn('Photon non risponde, uso Nominatim', e);
      photonDownUntil = Date.now() + 10 * 60_000;
    }
  }
  return nominatim(q, near, my.signal);
}

/**
 * Collega una casella di ricerca a un elenco di risultati.
 * `onPick` riceve il luogo scelto; `near` dà il punto da privilegiare.
 */
export function attachSearch(
  input: HTMLInputElement, list: HTMLElement,
  onPick: (p: Place) => void, near: () => { lat: number; lon: number } | undefined,
  escapeHtml: (s: string) => string,
) {
  let timer: number | undefined;
  let seq = 0;
  let results: Place[] = [];
  const close = () => { list.classList.add('hidden'); list.innerHTML = ''; };
  const show = (html: string) => { list.innerHTML = html; list.classList.remove('hidden'); };

  const run = async (q: string) => {
    const my = ++seq;
    if (!parseCoords(q) && !navigator.onLine) return show('<li class="empty">Serve la connessione per cercare i luoghi. Puoi scrivere le coordinate (es. 46.45, 11.63) o toccare la mappa.</li>');
    show('<li class="empty">Cerco…</li>');
    try {
      const r = await searchPlaces(q, near());
      if (my !== seq) return;
      results = r;
      if (!r.length) return show('<li class="empty">Nessun risultato. Prova con un altro nome o aggiungi il paese.</li>');
      show(r.map((p, i) => `<li data-i="${i}"><span class="ico">${p.icon}</span><div><b>${escapeHtml(p.name)}</b><small>${escapeHtml(p.detail)}</small></div></li>`).join(''));
    } catch (e: any) {
      if (my !== seq || e?.name === 'AbortError') return;
      show(`<li class="empty">${escapeHtml(e?.message ?? 'Ricerca non riuscita')}</li>`);
    }
  };

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) { seq++; return close(); }
    timer = window.setTimeout(() => run(q), usingFallback() ? 1200 : 450);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { clearTimeout(timer); const q = input.value.trim(); if (q.length >= 2) run(q); input.blur(); }
    if (e.key === 'Escape') { input.value = ''; close(); }
  });
  list.addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLLIElement>('li[data-i]');
    if (!li) return;
    const p = results[+li.dataset.i!];
    input.value = '';
    close();
    input.blur();
    onPick(p);
  });
  document.addEventListener('click', (e) => {
    if (e.target !== input && !list.contains(e.target as Node)) close();
  });
  return { close };
}

/** Nome del posto (paese, con la provincia) per un punto: Nominatim reverse. Null se non trovato. */
export async function placeName(p: { lat: number; lon: number }): Promise<string | null> {
  const wait = lastNominatim + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastNominatim = Date.now();
  const u = new URL('https://nominatim.openstreetmap.org/reverse');
  u.searchParams.set('lat', p.lat.toFixed(5));
  u.searchParams.set('lon', p.lon.toFixed(5));
  u.searchParams.set('format', 'jsonv2');
  u.searchParams.set('zoom', '14');
  u.searchParams.set('accept-language', 'it');
  const js = await fetchJson(u, new AbortController().signal, 8000);
  const a = js?.address ?? {};
  const town = a.village || a.town || a.city || a.hamlet || a.municipality || a.suburb || js?.name;
  if (!town) return null;
  const prov = (a['ISO3166-2-lvl6'] as string | undefined)?.split('-')[1];
  return prov && /^[A-Z]{2}$/.test(prov) ? `${town} (${prov})` : town;
}
