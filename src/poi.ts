// Livello "Rifugi, bivacchi e fontane": dati OpenStreetMap (ODbL) dall'API Overpass, per la zona
// visibile da zoom 12. Richieste raggruppate per riquadri (tile z11), salvate in IndexedDB per 14 giorni
// (offline si usano anche se scadute). Se overpass-api.de non risponde si prova un server di riserva.
import type * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource } from 'maplibre-gl';

export type PoiType = 'hut' | 'biv' | 'water' | 'peak';
export interface Poi {
  id: string; type: PoiType; lat: number; lon: number; name?: string; ele?: number;
  tags: Record<string, string>;
}

export const POI_CREDIT = 'Overpass API · dati © OpenStreetMap contributors (ODbL)';
export const POI_LABEL: Record<PoiType, string> = { hut: 'Rifugio', biv: 'Bivacco', water: 'Fontana', peak: 'Cima' };
export const POI_ICON: Record<PoiType, string> = { hut: '🏠', biv: '⛺', water: '💧', peak: '⛰' };

const Z = 11;
const MIN_ZOOM = 12;
const TTL = 14 * 86400_000;
const SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
/** Tag utili da conservare (il resto si scarta per tenere piccola la cache). */
const KEEP = ['name', 'ele', 'opening_hours', 'phone', 'contact:phone', 'website', 'contact:website', 'operator', 'capacity',
  'beds', 'seasonal', 'fee', 'reservation', 'natural', 'drinking_water', 'amenity', 'tourism', 'description', 'name:it', 'wikipedia'];

// ---------------- cache (memoria + IndexedDB) ----------------
interface TileRec { k: string; t: number; items: Poi[] }
const mem = new Map<string, TileRec>();
let dbp: Promise<IDBDatabase | null> | null = null;
function db() {
  return dbp ??= new Promise((res) => {
    try {
      const r = indexedDB.open('treed-poi', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('tiles', { keyPath: 'k' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch { res(null); }
  });
}
async function idbGet(keys: string[]): Promise<TileRec[]> {
  const d = await db();
  if (!d) return [];
  return new Promise((res) => {
    const out: TileRec[] = [];
    const tx = d.transaction('tiles', 'readonly');
    const st = tx.objectStore('tiles');
    for (const k of keys) { const q = st.get(k); q.onsuccess = () => { if (q.result) out.push(q.result); }; }
    tx.oncomplete = () => res(out);
    tx.onerror = () => res(out);
  });
}
async function idbPut(recs: TileRec[]) {
  const d = await db();
  if (!d) return;
  const tx = d.transaction('tiles', 'readwrite');
  for (const r of recs) tx.objectStore('tiles').put(r);
}

// ---------------- riquadri ----------------
const n = 2 ** Z;
const lon2x = (lon: number) => Math.floor(((lon + 180) / 360) * n);
const lat2y = (lat: number) => { const r = (lat * Math.PI) / 180; return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n); };
const x2lon = (x: number) => (x / n) * 360 - 180;
const y2lat = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;

/** Riquadri attorno alla vista (limitati: con la mappa inclinata i bordi arrivano all'orizzonte). */
function viewTiles(map: maplibregl.Map): { x: number; y: number }[] {
  const b = map.getBounds(), c = map.getCenter();
  const w = Math.max(b.getWest(), c.lng - 0.3), e = Math.min(b.getEast(), c.lng + 0.3);
  const s = Math.max(b.getSouth(), c.lat - 0.2), nn = Math.min(b.getNorth(), c.lat + 0.2);
  const out: { x: number; y: number }[] = [];
  for (let x = lon2x(w); x <= lon2x(e); x++) for (let y = lat2y(nn); y <= lat2y(s); y++) out.push({ x, y });
  return out;
}
const tkey = (t: { x: number; y: number }) => `${Z}/${t.x}/${t.y}`;

// ---------------- Overpass ----------------
let serverDownUntil: number[] = SERVERS.map(() => 0);

function query(s: number, w: number, nn: number, e: number) {
  const bb = `(${s.toFixed(4)},${w.toFixed(4)},${nn.toFixed(4)},${e.toFixed(4)})`;
  return `[out:json][timeout:40];(` +
    `nwr["tourism"~"^(alpine_hut|wilderness_hut)$"]${bb};` +
    `node["amenity"="drinking_water"]${bb};` +
    `node["natural"="spring"]["drinking_water"="yes"]${bb};` +
    `node["natural"="peak"]["name"]["ele"]${bb};` +
    `);out center tags qt;`;
}

function toPoi(el: any): Poi | null {
  const tg = el.tags ?? {};
  const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
  if (lat == null || lon == null) return null;
  const type: PoiType | null = tg.tourism === 'alpine_hut' ? 'hut' : tg.tourism === 'wilderness_hut' ? 'biv' :
    tg.natural === 'peak' ? 'peak' : tg.amenity === 'drinking_water' || tg.natural === 'spring' ? 'water' : null;
  if (!type) return null;
  const tags: Record<string, string> = {};
  for (const k of KEEP) if (tg[k]) tags[k] = String(tg[k]).slice(0, 300);
  const ele = parseFloat(String(tg.ele ?? '').replace(',', '.'));
  return {
    id: `${el.type[0]}${el.id}`, type, lat, lon, tags,
    name: tg['name:it'] && /\/| - /.test(tg.name ?? '') ? tg['name:it'] : tg.name,
    ele: Number.isFinite(ele) && ele > 0 && ele < 9000 ? Math.round(ele) : undefined,
  };
}

async function overpass(q: string): Promise<Poi[]> {
  let lastErr: unknown = null;
  for (let i = 0; i < SERVERS.length; i++) {
    if (Date.now() < serverDownUntil[i]) continue;
    const c = new AbortController();
    const timer = setTimeout(() => c.abort(), 30000);
    try {
      const r = await fetch(`${SERVERS[i]}?data=${encodeURIComponent(q)}`, { signal: c.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      return (j.elements ?? []).map(toPoi).filter((p: Poi | null): p is Poi => !!p);
    } catch (e) {
      lastErr = e;
      serverDownUntil[i] = Date.now() + 10 * 60_000;
    } finally { clearTimeout(timer); }
  }
  if (serverDownUntil.every((t) => t > Date.now())) serverDownUntil = SERVERS.map(() => 0); // al prossimo giro si riprova tutto
  throw lastErr ?? new Error('Overpass non raggiungibile');
}

// ---------------- icone (disegnate, niente sprite) ----------------
function icon(type: PoiType): ImageData {
  const R = 2; // densità
  const size = type === 'peak' ? 16 : type === 'water' ? 22 : 28;
  const c = document.createElement('canvas');
  c.width = c.height = size * R;
  const g = c.getContext('2d')!;
  g.scale(R, R);
  const m = size / 2;
  if (type === 'peak') {
    g.beginPath(); g.moveTo(m, 2); g.lineTo(size - 2, size - 3); g.lineTo(2, size - 3); g.closePath();
    g.fillStyle = '#5b3a1e'; g.fill(); g.lineWidth = 1.6; g.strokeStyle = '#fff'; g.stroke();
    return g.getImageData(0, 0, c.width, c.height);
  }
  g.beginPath(); g.arc(m, m, m - 1.5, 0, Math.PI * 2);
  g.fillStyle = type === 'hut' ? '#c2410c' : type === 'biv' ? '#7c3aed' : '#0284c7';
  g.fill(); g.lineWidth = 2; g.strokeStyle = '#fff'; g.stroke();
  g.fillStyle = '#fff';
  g.beginPath();
  if (type === 'hut') { // casetta
    g.moveTo(m, m - 7); g.lineTo(m + 8, m); g.lineTo(m + 5.5, m); g.lineTo(m + 5.5, m + 6.5); g.lineTo(m - 5.5, m + 6.5);
    g.lineTo(m - 5.5, m); g.lineTo(m - 8, m); g.closePath(); g.fill();
    g.fillStyle = '#c2410c'; g.fillRect(m - 1.8, m + 1.5, 3.6, 5);
  } else if (type === 'biv') { // tenda/capanna
    g.moveTo(m, m - 7); g.lineTo(m + 8, m + 6); g.lineTo(m - 8, m + 6); g.closePath(); g.fill();
    g.fillStyle = '#7c3aed'; g.beginPath(); g.moveTo(m, m - 1); g.lineTo(m + 3, m + 6); g.lineTo(m - 3, m + 6); g.closePath(); g.fill();
  } else { // goccia
    g.moveTo(m, m - 6.5); g.bezierCurveTo(m + 2, m - 3, m + 5, m, m + 5, m + 2.5);
    g.arc(m, m + 2.5, 5, 0, Math.PI); g.bezierCurveTo(m - 5, m, m - 2, m - 3, m, m - 6.5); g.fill();
  }
  return g.getImageData(0, 0, c.width, c.height);
}

// ---------------- livello sulla mappa ----------------
const LAYERS = ['poi-peak', 'poi-water', 'poi-hut'];
let M: maplibregl.Map;
let enabled = false;
let shown = new Map<string, Poi>();
let busy = false, again = false, warned = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function ensureLayers() {
  const map = M;
  if (map.getSource('poi')) return;
  for (const t of ['hut', 'biv', 'water', 'peak'] as PoiType[]) if (!map.hasImage(`poi-${t}`)) map.addImage(`poi-${t}`, icon(t), { pixelRatio: 2 });
  map.addSource('poi', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  // sotto tracce e percorsi, che restano toccabili in pianificazione
  const before = map.getLayer('trimmed') ? 'trimmed' : undefined;
  const glyphs = !!map.getGlyphs();
  const text = (size: number, minzoom = 0): Partial<maplibregl.SymbolLayerSpecification['layout']> => glyphs ? {
    'text-field': ['step', ['zoom'], '', minzoom, ['get', 'label']],
    'text-font': ['Noto Sans Bold'], 'text-size': size, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true,
    'text-max-width': 9,
  } : {};
  const paint: maplibregl.SymbolLayerSpecification['paint'] = glyphs ? { 'text-color': '#fff', 'text-halo-color': 'rgba(10,20,30,.85)', 'text-halo-width': 1.4 } : {};
  map.addLayer({
    id: 'poi-peak', type: 'symbol', source: 'poi', minzoom: MIN_ZOOM, filter: ['==', ['get', 'type'], 'peak'],
    layout: { 'icon-image': 'poi-peak', 'icon-allow-overlap': false, 'symbol-sort-key': ['-', 0, ['get', 'ele']], ...text(11, 12.5) },
    paint,
  }, before);
  map.addLayer({
    id: 'poi-water', type: 'symbol', source: 'poi', minzoom: 13, filter: ['==', ['get', 'type'], 'water'],
    layout: { 'icon-image': 'poi-water', 'icon-allow-overlap': true, ...text(10, 15) },
    paint,
  }, before);
  map.addLayer({
    id: 'poi-hut', type: 'symbol', source: 'poi', minzoom: MIN_ZOOM, filter: ['in', ['get', 'type'], ['literal', ['hut', 'biv']]],
    layout: { 'icon-image': ['concat', 'poi-', ['get', 'type']], 'icon-allow-overlap': true, ...text(12, 12.5) },
    paint,
  }, before);
}

function paint() {
  if (!M.getSource('poi')) return;
  const features: GeoJSON.Feature[] = [...shown.values()].map((p) => ({
    type: 'Feature',
    properties: { id: p.id, type: p.type, ele: p.ele ?? 0, label: [p.name ?? '', p.ele && p.type !== 'water' ? `${p.ele} m` : ''].filter(Boolean).join('\n') },
    geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
  }));
  (M.getSource('poi') as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

async function refresh() {
  if (!enabled || M.getZoom() < MIN_ZOOM) return;
  if (busy) { again = true; return; }
  busy = true;
  try {
    const tiles = viewTiles(M).slice(0, 12);
    const keys = tiles.map(tkey);
    const need = keys.filter((k) => !mem.has(k));
    if (need.length) for (const r of await idbGet(need)) mem.set(r.k, r);
    const now = Date.now();
    const stale = tiles.filter((t) => { const r = mem.get(tkey(t)); return !r || now - r.t > TTL; });
    let failed = false;
    if (stale.length && navigator.onLine) {
      // un'unica richiesta per il rettangolo che contiene i riquadri mancanti
      const xs = stale.map((t) => t.x), ys = stale.map((t) => t.y);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      try {
        const items = await overpass(query(y2lat(y1 + 1), x2lon(x0), y2lat(y0), x2lon(x1 + 1)));
        const recs = new Map<string, TileRec>();
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) recs.set(`${Z}/${x}/${y}`, { k: `${Z}/${x}/${y}`, t: now, items: [] });
        for (const p of items) recs.get(`${Z}/${lon2x(p.lon)}/${lat2y(p.lat)}`)?.items.push(p);
        for (const r of recs.values()) mem.set(r.k, r);
        idbPut([...recs.values()]);
      } catch { failed = true; }
    }
    if (failed && !warned && stale.some((t) => !mem.has(tkey(t)))) {
      warned = true;
      onWarn?.('Rifugi e fontane non disponibili ora (server OpenStreetMap occupato): riprovo più tardi');
    }
    // mostra solo i riquadri attorno alla vista (al massimo qualche migliaio di punti)
    shown = new Map();
    for (const k of keys) for (const p of mem.get(k)?.items ?? []) shown.set(p.id, p);
    paint();
  } finally {
    busy = false;
    if (again) { again = false; schedule(); }
  }
}
function schedule() { clearTimeout(timer); timer = setTimeout(refresh, 700); }

let onWarn: ((m: string) => void) | undefined;

/** Rifugi, bivacchi e cime. */
export function setPoiLayer(on: boolean) { huts = on; update(); }
/** Fontane: interruttore a parte (sono tantissime e coprono la mappa). */
export function setWaterLayer(on: boolean) { water = on; update(); }

let huts = false, water = false;
function update() {
  enabled = huts || water;
  if (!M) return;
  if (enabled) { ensureLayers(); schedule(); }
  applyVisibility();
}
function applyVisibility() {
  for (const id of LAYERS) if (M?.getLayer(id)) M.setLayoutProperty(id, 'visibility', (id === 'poi-water' ? water : huts) ? 'visible' : 'none');
}

/** Collega il livello alla mappa; onPick riceve il punto toccato. */
export function initPoi(map: maplibregl.Map, opts: { onPick: (p: Poi) => void; warn: (m: string) => void }) {
  M = map;
  onWarn = opts.warn;
  map.on('moveend', () => { if (enabled) schedule(); });
  for (const id of LAYERS) {
    map.on('click', id, (e) => {
      const f = e.features?.[0];
      const p = f && shown.get(String(f.properties?.id));
      if (p) opts.onPick(p);
    });
    map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
  }
  // le etichette richiedono i font della mappa vettoriale: se arrivano dopo, ricrea i layer
  map.on('styledata', () => {
    if (!enabled || !map.getSource('poi') || !map.getGlyphs() || map.getLayoutProperty('poi-hut', 'text-field')) return;
    for (const id of LAYERS) map.removeLayer(id);
    map.removeSource('poi');
    ensureLayers();
    paint();
    applyVisibility();
  });
  update();
}

/** Punto (rifugio, bivacco, cima, fontana) disegnato sotto il tocco, se c'è. */
export function poiAt(map: maplibregl.Map, pt: { x: number; y: number }): Poi | null {
  if (!enabled) return null;
  const layers = LAYERS.filter((id) => map.getLayer(id));
  if (!layers.length) return null;
  const f = map.queryRenderedFeatures([[pt.x - 12, pt.y - 12], [pt.x + 12, pt.y + 12]], { layers })[0];
  return (f && shown.get(String(f.properties?.id))) || null;
}

/** Righe di dettaglio per la scheda del punto. */
export function poiDetails(p: Poi, esc: (s: string) => string): string {
  const t = p.tags;
  const rows: string[] = [];
  const url = (u: string) => /^https?:\/\//i.test(u) ? u : `https://${u}`;
  if (t.opening_hours) rows.push(`🕒 ${esc(t.opening_hours)}`);
  if (t.seasonal && t.seasonal !== 'no') rows.push(`📅 Stagionale${t.seasonal !== 'yes' ? `: ${esc(t.seasonal)}` : ''}`);
  const phone = t.phone ?? t['contact:phone'];
  if (phone) rows.push(phone.split(';').map((ph) => `📞 <a href="tel:${esc(ph.replace(/[^\d+]/g, ''))}">${esc(ph.trim())}</a>`).join(' '));
  const web = t.website ?? t['contact:website'];
  if (web) rows.push(`🌐 <a href="${esc(url(web))}" target="_blank" rel="noopener">${esc(web.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, ''))}</a>`);
  if (t.operator && !/^(private|privat[oe]?)$/i.test(t.operator)) rows.push(`🏛 ${esc(t.operator)}`);
  const beds = t.beds ?? t.capacity;
  if (beds && p.type !== 'water') rows.push(`🛏 ${esc(beds)} posti`);
  if (t.reservation === 'required') rows.push('📝 Prenotazione obbligatoria');
  if (p.type === 'water' && t.natural === 'spring') rows.push('Sorgente con acqua potabile (verifica sul posto)');
  if (t.description) rows.push(`<i>${esc(t.description)}</i>`);
  return rows.map((r) => `<div>${r}</div>`).join('');
}
