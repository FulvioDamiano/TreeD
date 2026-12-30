// Pagina pubblica "Segui la mia gita" (segui.html#token): per chi resta a casa, senza app né account.
// Legge live/{token} con l'API REST di Firestore ogni 30 s (leggera, funziona su ogni browser);
// la mappa (MapLibre) si carica solo quando c'è qualcosa da mostrare.
import type * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { firebaseConfig } from './firebaseConfig';
import { decodePolyline } from './polyline';

interface Live { name: string; until: number; started: number; eta?: number; route?: string; routeName?: string; lat?: number; lon?: number; acc?: number; t?: number }

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const token = location.hash.slice(1);
const emu = new URLSearchParams(location.search).has('emu');
const project = emu ? 'demo-treed' : firebaseConfig!.projectId!;
const url = emu
  ? `http://127.0.0.1:8080/v1/projects/${project}/databases/(default)/documents/live/${token}`
  : `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/live/${token}?key=${firebaseConfig!.apiKey}`;

const POLL = 30_000;
const STALE = 20 * 60_000;
let data: Live | null = null;
let map: maplibregl.Map | null = null;
let marker: maplibregl.Marker | null = null;
let markerEl: HTMLElement | null = null;
let ml: typeof maplibregl | null = null;
let routeDrawn = '';
let centered = false;
let timer: number | undefined;

const fmtClock = (t: number) => {
  const d = new Date(t), today = new Date().toDateString() === d.toDateString();
  return (today ? '' : d.toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric' }) + ' ') + d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
};
function ago(t: number) {
  const m = Math.max(0, Math.floor((Date.now() - t) / 60000));
  return m < 1 ? 'meno di un minuto fa' : m < 60 ? `${m} min fa` : `${Math.floor(m / 60)} h ${m % 60} min fa`;
}

/** Valore di un campo nel formato REST di Firestore. */
function val(f: any): any {
  if (!f) return undefined;
  if ('stringValue' in f) return f.stringValue;
  if ('doubleValue' in f) return Number(f.doubleValue);
  if ('integerValue' in f) return Number(f.integerValue);
  if ('booleanValue' in f) return f.booleanValue;
  return undefined;
}

function ended(msg?: string) {
  data = null;
  clearTimeout(timer);
  $('card').classList.add('hidden');
  $('ended').classList.remove('hidden');
  if (msg) $('endedMsg').textContent = msg;
  map?.remove();
  map = null;
}

async function poll() {
  clearTimeout(timer);
  try {
    const res = await fetch(url, { cache: 'no-store' });
    // documento cancellato (404) o scaduto (le regole negano la lettura: 403)
    if (res.status === 404 || res.status === 403) return ended();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const f = (await res.json()).fields ?? {};
    const d: Live = {
      name: String(val(f.name) ?? 'Escursionista'), until: val(f.until) ?? 0, started: val(f.started) ?? 0,
      eta: val(f.eta), route: val(f.route), routeName: val(f.routeName), lat: val(f.lat), lon: val(f.lon), acc: val(f.acc), t: val(f.t),
    };
    if (d.until <= Date.now()) return ended();
    data = d;
    paint();
    await drawMap();
  } catch (e) {
    console.warn(e);
    $('alert').className = 'alert amber';
    $('alert').textContent = 'Connessione assente: riprovo tra poco…';
  }
  timer = window.setTimeout(poll, POLL);
}

/** Testi della scheda (anche tra un aggiornamento e l'altro, per "x min fa"). */
function paint() {
  const d = data;
  if (!d) return;
  if (d.until <= Date.now()) return ended();
  document.title = `${d.name} · Segui la gita`;
  $('who').textContent = d.name;
  const has = d.lat != null && d.lon != null && d.t != null;
  $('pos').innerHTML = has
    ? `Posizione aggiornata <b>${ago(d.t!)}</b> (alle ${fmtClock(d.t!)})${d.acc != null ? ` · precisione ±${Math.round(d.acc)} m` : ''}`
    : 'In attesa della prima posizione dal telefono…';
  const bits = [`Condivisione attiva fino alle ${fmtClock(d.until)}`];
  if (d.eta) bits.push(`rientro previsto alle <b>${fmtClock(d.eta)}</b>`);
  if (d.routeName) bits.push(`percorso: ${esc(d.routeName)}`);
  $('info').innerHTML = bits.join(' · ');
  const al = $('alert');
  if (d.eta && Date.now() > d.eta) {
    al.className = 'alert red';
    al.textContent = `⚠ Rientro previsto alle ${fmtClock(d.eta)} superato da ${ago(d.eta).replace(' fa', '')} e la condivisione è ancora attiva. Prova a contattare ${d.name}.`;
  } else if (has && Date.now() - d.t! > STALE) {
    al.className = 'alert amber';
    al.textContent = 'Nessun aggiornamento da un po\': forse è senza campo o il telefono è spento. La posizione mostrata è l\'ultima ricevuta.';
  } else al.className = 'alert hidden';
  $('actions').classList.toggle('hidden', !has);
  if (has) ($('lnkMaps') as HTMLAnchorElement).href = `https://www.google.com/maps/search/?api=1&query=${d.lat},${d.lon}`;
  markerEl?.classList.toggle('stale', has && Date.now() - d.t! > STALE);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Cerchio della precisione come poligono (metri → gradi). */
function circle(lat: number, lon: number, r: number): GeoJSON.Feature {
  const ring: [number, number][] = [];
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * 2 * Math.PI;
    ring.push([lon + (r * Math.sin(a)) / (111_320 * Math.cos((lat * Math.PI) / 180)), lat + (r * Math.cos(a)) / 110_540]);
  }
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
}

async function drawMap() {
  const d = data;
  if (!d) return;
  const route = d.route ? decodePolyline(d.route) : [];
  const has = d.lat != null && d.lon != null;
  if (!has && route.length < 2) return;
  if (!map) {
    const [mod] = await Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css')]);
    ml = mod;
    ml.setWorkerUrl(workerUrl);
    map = new ml.Map({
      container: 'map',
      style: {
        version: 8,
        sources: {
          topo: {
            type: 'raster', tileSize: 256, maxzoom: 17,
            tiles: ['a', 'b', 'c'].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
            attribution: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)',
          },
        },
        layers: [{ id: 'topo', type: 'raster', source: 'topo' }],
      },
      center: has ? [d.lon!, d.lat!] : [route[0].lon, route[0].lat],
      zoom: 13,
      attributionControl: { compact: true },
    });
    map.addControl(new ml.NavigationControl({ showCompass: false }), 'bottom-right');
    await new Promise<void>((r) => map!.once('load', () => r()));
    map.addSource('route', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('acc', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'route-casing', type: 'line', source: 'route', paint: { 'line-color': '#fff', 'line-width': 7, 'line-opacity': 0.8 }, layout: { 'line-join': 'round', 'line-cap': 'round' } });
    map.addLayer({ id: 'route', type: 'line', source: 'route', paint: { 'line-color': '#f59e0b', 'line-width': 4 }, layout: { 'line-join': 'round', 'line-cap': 'round' } });
    map.addLayer({ id: 'acc', type: 'fill', source: 'acc', paint: { 'fill-color': '#0ea5e9', 'fill-opacity': 0.15 } });
  }
  if (!map || !ml) return;
  if (d.route && d.route !== routeDrawn && route.length > 1) {
    routeDrawn = d.route;
    (map.getSource('route') as maplibregl.GeoJSONSource).setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: route.map((p) => [p.lon, p.lat]) } });
  }
  if (has) {
    if (!marker) {
      markerEl = document.createElement('div');
      markerEl.className = 'me';
      marker = new ml.Marker({ element: markerEl }).setLngLat([d.lon!, d.lat!]).addTo(map);
    } else marker.setLngLat([d.lon!, d.lat!]);
    (map.getSource('acc') as maplibregl.GeoJSONSource).setData(d.acc ? circle(d.lat!, d.lon!, d.acc) : { type: 'FeatureCollection', features: [] });
  }
  if (!centered) {
    centered = true;
    const pts = [...route, ...(has ? [{ lat: d.lat!, lon: d.lon! }] : [])];
    if (pts.length > 1) {
      const lons = pts.map((p) => p.lon), lats = pts.map((p) => p.lat);
      map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        { padding: { top: $('card').offsetHeight + 30, bottom: 40, left: 30, right: 30 }, maxZoom: 15, duration: 0 });
    } else map.jumpTo({ center: [pts[0].lon, pts[0].lat], zoom: 14 });
  }
  paint();
}

$('btnCenter').addEventListener('click', () => {
  if (map && data?.lat != null && data.lon != null) map.easeTo({ center: [data.lon, data.lat], zoom: Math.max(map.getZoom(), 14) });
});

if (!/^[A-Za-z0-9]{20,64}$/.test(token)) ended('Il link non è valido: controlla di averlo copiato per intero.');
else {
  poll();
  setInterval(paint, 15_000);
  // tornando sulla pagina (telefono sbloccato) aggiorna subito
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && data) poll(); });
}
