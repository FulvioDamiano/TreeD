import * as maplibregl from 'maplibre-gl';
import type { StyleSpecification, GeoJSONSource } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

// MapLibre 6 carica il worker da file separato: va incluso nel bundle esplicitamente
maplibregl.setWorkerUrl(workerUrl);
import { TERRARIUM_URL } from './dem';
import { loadVectorStyle, registerOfflineProtocol, toScheme } from './offline';

registerOfflineProtocol();
import { destination, type TrackPoint } from './geo';

export const EXAGGERATION = 1.15;
export type BaseLayer = 'sat' | 'topo' | 'vector';

export interface LayerPrefs {
  base: BaseLayer;
  trails: boolean;
  pistes?: boolean;
  mtb?: boolean;
  snow?: boolean;
}

export const ATTRIBUTION = {
  sat: 'Imagery © Esri, Maxar, Earthstar Geographics',
  topo: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)',
  trails: 'Sentieri © waymarkedtrails.org',
  pistes: 'Piste © OpenSnowMap.org (CC-BY-SA)',
  mtb: 'MTB © waymarkedtrails.org',
  dem: 'Terreno: Mapzen / AWS Open Data',
};

// color-relief blends premultiplied but samples the ramp as given: premultiply here.
const pm = (r: number, g: number, b: number, a: number) =>
  `rgba(${Math.round(r * a)},${Math.round(g * a)},${Math.round(b * a)},${a})`;
const SNOW_RAMP: maplibregl.ExpressionSpecification = [
  'interpolate', ['linear'], ['elevation'],
  0, pm(238, 244, 250, 0.08),
  1100, pm(240, 245, 251, 0.3),
  1600, pm(243, 247, 252, 0.6),
  2100, pm(246, 249, 253, 0.8),
  2800, pm(250, 252, 255, 0.9),
];

/** Satellite paint: colder and paler when the snow look is on. */
function satPaint(snow: boolean) {
  return snow
    ? { 'raster-saturation': -0.55, 'raster-contrast': 0.1, 'raster-brightness-min': 0.12 }
    : { 'raster-saturation': 0.1, 'raster-contrast': 0.05, 'raster-brightness-min': 0 };
}

export function buildStyle(prefs: LayerPrefs, opts: { fade?: boolean } = {}): StyleSpecification {
  const fade = opts.fade === false ? 0 : 300;
  return {
    version: 8,
    sources: {
      sat: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        maxzoom: 19,
        attribution: ATTRIBUTION.sat,
      },
      topo: {
        type: 'raster',
        tiles: ['a', 'b', 'c'].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
        tileSize: 256,
        maxzoom: 17,
        attribution: ATTRIBUTION.topo,
      },
      trails: {
        type: 'raster',
        tiles: ['https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 18,
        attribution: ATTRIBUTION.trails,
      },
      pistes: {
        type: 'raster',
        tiles: ['https://tiles.opensnowmap.org/pistes/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 18,
        attribution: ATTRIBUTION.pistes,
      },
      mtb: {
        type: 'raster',
        tiles: ['https://tile.waymarkedtrails.org/mtb/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 18,
        attribution: ATTRIBUTION.mtb,
      },
      dem: {
        type: 'raster-dem',
        tiles: [toScheme(TERRARIUM_URL)],
        encoding: 'terrarium',
        tileSize: 256,
        maxzoom: 15,
        attribution: ATTRIBUTION.dem,
      },
      demHs: {
        type: 'raster-dem',
        tiles: [toScheme(TERRARIUM_URL)],
        encoding: 'terrarium',
        tileSize: 256,
        maxzoom: 15,
      },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#d9dccf' } },
      {
        id: 'sat', type: 'raster', source: 'sat',
        layout: { visibility: prefs.base === 'sat' ? 'visible' : 'none' },
        paint: { 'raster-fade-duration': fade, ...satPaint(!!prefs.snow) },
      },
      {
        id: 'topo', type: 'raster', source: 'topo',
        layout: { visibility: prefs.base === 'topo' ? 'visible' : 'none' },
        paint: { 'raster-fade-duration': fade },
      },
      {
        id: 'hillshade', type: 'hillshade', source: 'demHs',
        layout: { visibility: prefs.base !== 'sat' ? 'visible' : 'none' },
        paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#3b3428' },
      },
      {
        // Winter look: white veil denser with altitude, re-shaded with cold shadows.
        id: 'snow', type: 'color-relief', source: 'demHs',
        layout: { visibility: prefs.snow ? 'visible' : 'none' },
        paint: { 'color-relief-opacity': 1, 'color-relief-color': SNOW_RAMP },
      },
      {
        id: 'snow-shade', type: 'hillshade', source: 'demHs',
        layout: { visibility: prefs.snow ? 'visible' : 'none' },
        paint: {
          'hillshade-exaggeration': 0.45, 'hillshade-shadow-color': 'rgba(40,62,95,0.75)',
          'hillshade-highlight-color': 'rgba(255,255,255,0.25)', 'hillshade-accent-color': 'rgba(60,85,120,0.35)',
        },
      },
      {
        id: 'trails', type: 'raster', source: 'trails',
        layout: { visibility: prefs.trails ? 'visible' : 'none' },
        paint: { 'raster-fade-duration': fade, 'raster-opacity': 0.9 },
      },
      {
        id: 'mtb', type: 'raster', source: 'mtb',
        layout: { visibility: prefs.mtb ? 'visible' : 'none' },
        paint: { 'raster-fade-duration': fade, 'raster-opacity': 0.9 },
      },
      {
        id: 'pistes', type: 'raster', source: 'pistes',
        layout: { visibility: prefs.pistes ? 'visible' : 'none' },
        paint: { 'raster-fade-duration': fade },
      },
    ],
    terrain: { source: 'dem', exaggeration: EXAGGERATION },
    sky: {
      'sky-color': '#7fb4e6',
      'horizon-color': '#dbe9f5',
      'fog-color': '#e6eef5',
      'sky-horizon-blend': 0.6,
      'horizon-fog-blend': 0.6,
      'fog-ground-blend': 0.75,
      'atmosphere-blend': 0.6,
    },
  };
}

export function applyPrefs(map: maplibregl.Map, prefs: LayerPrefs) {
  const vis = (id: string, on: boolean) => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  vis('sat', prefs.base === 'sat');
  vis('topo', prefs.base === 'topo');
  vis('hillshade', prefs.base !== 'sat');
  for (const id of vectorLayerIds) vis(id, prefs.base === 'vector');
  vis('trails', prefs.trails);
  vis('mtb', !!prefs.mtb);
  vis('pistes', !!prefs.pistes);
  vis('snow', !!prefs.snow);
  vis('snow-shade', !!prefs.snow);
  if (map.getLayer('sat')) for (const [k, v] of Object.entries(satPaint(!!prefs.snow))) map.setPaintProperty('sat', k as 'raster-saturation', v);
}

const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
export const TRACK_COLOR = '#00b4ff';
export const ROUTE_COLOR = '#f59e0b';

/** Aggiunge sorgenti e layer per traccia, avanzamento, testa animata, registrazione live e posizione. */
export function addTrackLayers(map: maplibregl.Map) {
  map.addSource('track', { type: 'geojson', data: EMPTY, lineMetrics: true });
  map.addSource('head', { type: 'geojson', data: EMPTY });
  map.addSource('live', { type: 'geojson', data: EMPTY });
  map.addSource('me', { type: 'geojson', data: EMPTY });
  map.addSource('meacc', { type: 'geojson', data: EMPTY });
  map.addSource('trimmed', { type: 'geojson', data: EMPTY });
  map.addSource('trimpts', { type: 'geojson', data: EMPTY });
  map.addSource('route', { type: 'geojson', data: EMPTY });
  map.addSource('routepts', { type: 'geojson', data: EMPTY });

  // parti escluse durante la modifica della traccia (sotto la traccia)
  map.addLayer({
    id: 'trimmed', type: 'line', source: 'trimmed',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#cbd5e1', 'line-width': 4, 'line-opacity': 0.8, 'line-dasharray': [1, 2] },
  });

  // percorso pianificato / da seguire (arancione, sotto la traccia registrata)
  map.addLayer({
    id: 'route-casing', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#7c2d12', 'line-width': 8, 'line-opacity': 0.5 },
  });
  map.addLayer({
    id: 'route', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ROUTE_COLOR, 'line-width': 4.5, 'line-opacity': 0.95 },
  });
  // fascia invisibile più larga: rende facile "prendere" la linea per inserire una tappa
  map.addLayer({
    id: 'route-hit', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#000', 'line-width': 26, 'line-opacity': 0.01 },
  });

  map.addLayer({
    id: 'track-casing', type: 'line', source: 'track',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-opacity': 0.55 },
  });
  map.addLayer({
    id: 'track', type: 'line', source: 'track',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': TRACK_COLOR, 'line-width': 4, 'line-opacity': 0.95 },
  });
  map.addSource('lifts', { type: 'geojson', data: EMPTY });
  map.addLayer({
    id: 'lifts-casing', type: 'line', source: 'lifts',
    layout: { 'line-cap': 'butt', 'line-join': 'round' },
    paint: { 'line-color': '#1e293b', 'line-width': 6 },
  });
  map.addLayer({
    id: 'lifts', type: 'line', source: 'lifts',
    layout: { 'line-cap': 'butt', 'line-join': 'round' },
    paint: { 'line-color': '#f8fafc', 'line-width': 3, 'line-dasharray': [1.5, 1.2] },
  });
  map.addLayer({
    id: 'progress', type: 'line', source: 'track',
    layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-width': 5, 'line-gradient': progressGradient(0) },
  });
  map.addLayer({
    id: 'head-halo', type: 'circle', source: 'head',
    paint: { 'circle-radius': 14, 'circle-color': TRACK_COLOR, 'circle-opacity': 0.3, 'circle-pitch-alignment': 'map' },
  });
  map.addLayer({
    id: 'head', type: 'circle', source: 'head',
    paint: { 'circle-radius': 7, 'circle-color': TRACK_COLOR, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 },
  });
  map.addLayer({
    id: 'live', type: 'line', source: 'live',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#22c55e', 'line-width': 5 },
  });
  map.addLayer({
    id: 'trimpts', type: 'circle', source: 'trimpts',
    paint: { 'circle-radius': 9, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 },
  });
  map.addLayer({
    id: 'routepts', type: 'circle', source: 'routepts',
    paint: { 'circle-radius': 9, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#b45309', 'circle-stroke-width': 3 },
  });
  map.addLayer({
    id: 'meacc', type: 'fill', source: 'meacc',
    paint: { 'fill-color': '#0ea5e9', 'fill-opacity': 0.15, 'fill-outline-color': '#0ea5e9' },
  });
  map.addLayer({
    id: 'me', type: 'circle', source: 'me',
    paint: { 'circle-radius': 8, 'circle-color': '#22c55e', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 },
  });
}

export function progressGradient(p: number): maplibregl.ExpressionSpecification {
  const q = Math.min(0.99999, Math.max(0.00001, p));
  return ['step', ['line-progress'], TRACK_COLOR, q, 'rgba(0,0,0,0)'];
}

/** Parte percorsa colorata per velocità (stop crescenti [frazione, colore]), il resto trasparente. */
export function speedGradient(stops: [number, string][], p: number): maplibregl.ExpressionSpecification {
  const q = Math.min(0.99999, Math.max(0.00001, p));
  const expr: any[] = ['step', ['line-progress'], stops[0]?.[1] ?? TRACK_COLOR];
  let last = 0;
  for (const [f, c] of stops.slice(1)) {
    if (f >= q) break;
    if (f <= last) continue;
    expr.push(f, c);
    last = f;
  }
  expr.push(Math.max(q, last + 1e-6), 'rgba(0,0,0,0)');
  return expr as maplibregl.ExpressionSpecification;
}

/** Modalità animazione: traccia completa sbiadita + parte percorsa evidenziata. */
export function setAnimating(map: maplibregl.Map, on: boolean) {
  map.setLayoutProperty('progress', 'visibility', on ? 'visible' : 'none');
  map.setPaintProperty('track', 'line-color', on ? '#ffffff' : TRACK_COLOR);
  map.setPaintProperty('track', 'line-opacity', on ? 0.45 : 0.95);
  map.setPaintProperty('track-casing', 'line-opacity', on ? 0 : 0.55);
  if (!on) setHead(map, null);
}

export const lineFeature = (pts: { lat: number; lon: number }[]): GeoJSON.Feature => ({
  type: 'Feature',
  properties: {},
  geometry: { type: 'LineString', coordinates: pts.map((p) => [p.lon, p.lat]) },
});

const pointFC = (p: { lat: number; lon: number } | null): GeoJSON.FeatureCollection =>
  p ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } }] } : EMPTY;

/** Traccia; `lifts`: tratti in impianto (sci), disegnati tratteggiati sopra la traccia. */
export function setTrack(map: maplibregl.Map, pts: TrackPoint[] | null, lifts: TrackPoint[][] | null = null) {
  (map.getSource('track') as GeoJSONSource).setData(pts && pts.length > 1 ? lineFeature(pts) : EMPTY);
  (map.getSource('lifts') as GeoJSONSource | undefined)?.setData(lifts?.length
    ? { type: 'FeatureCollection', features: lifts.filter((l) => l.length > 1).map(lineFeature) } : EMPTY);
}
export function setLive(map: maplibregl.Map, pts: TrackPoint[]) {
  (map.getSource('live') as GeoJSONSource).setData(pts.length > 1 ? lineFeature(pts) : EMPTY);
}
export function setMe(map: maplibregl.Map, p: { lat: number; lon: number } | null, accuracy?: number) {
  (map.getSource('me') as GeoJSONSource).setData(pointFC(p));
  const ring = p && accuracy && accuracy > 5
    ? Array.from({ length: 49 }, (_, i) => { const d = destination(p.lat, p.lon, (i * 360) / 48, accuracy); return [d.lon, d.lat]; })
    : null;
  (map.getSource('meacc') as GeoJSONSource).setData(ring
    ? { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } }
    : EMPTY);
}
export function setHead(map: maplibregl.Map, p: { lat: number; lon: number } | null) {
  (map.getSource('head') as GeoJSONSource).setData(pointFC(p));
}

/** Percorso pianificato e relative tappe (inizio bianca, fine rossa, intermedie gialle; il verde è la posizione). */
/** Percorso e tappe. Con `loop` (anello) l'ultima tappa non è l'arrivo: niente marcatore rosso,
 *  la partenza (bianca) vale anche come arrivo. */
export function setRoute(map: maplibregl.Map, pts: { lat: number; lon: number }[] | null, waypoints: { lat: number; lon: number }[] = [], loop = false) {
  (map.getSource('route') as GeoJSONSource | undefined)?.setData(pts && pts.length > 1 ? lineFeature(pts) : EMPTY);
  (map.getSource('routepts') as GeoJSONSource | undefined)?.setData({
    type: 'FeatureCollection',
    features: waypoints.map((w, i) => ({
      type: 'Feature',
      properties: { i, color: i === 0 ? '#ffffff' : i === waypoints.length - 1 && i > 0 && !loop ? '#ef4444' : '#fde68a' },
      geometry: { type: 'Point', coordinates: [w.lon, w.lat] },
    })),
  });
}

/** Modifica traccia: parti escluse (tratteggiate) e marcatori di inizio/fine. */
export function setTrim(
  map: maplibregl.Map,
  excluded: TrackPoint[][] | null,
  start?: { lat: number; lon: number },
  end?: { lat: number; lon: number },
) {
  (map.getSource('trimmed') as GeoJSONSource).setData(excluded && excluded.length
    ? {
        type: 'Feature', properties: {},
        geometry: { type: 'MultiLineString', coordinates: excluded.filter((s) => s.length > 1).map((s) => s.map((p) => [p.lon, p.lat])) },
      }
    : EMPTY);
  const pts: GeoJSON.Feature[] = [];
  if (start) pts.push({ type: 'Feature', properties: { color: '#22c55e' }, geometry: { type: 'Point', coordinates: [start.lon, start.lat] } });
  if (end) pts.push({ type: 'Feature', properties: { color: '#ef4444' }, geometry: { type: 'Point', coordinates: [end.lon, end.lat] } });
  (map.getSource('trimpts') as GeoJSONSource).setData({ type: 'FeatureCollection', features: pts });
}

// ---------------- mappa vettoriale (OpenFreeMap, disponibile offline) ----------------
const vectorLayerIds: string[] = [];
export const ATTRIBUTION_VECTOR = 'Mappa © OpenFreeMap, © OpenMapTiles, dati © OpenStreetMap contributors';

/**
 * Aggiunge i layer della mappa vettoriale sotto il rilievo ombreggiato (le scritte sopra).
 * Ritorna false se lo stile non è disponibile (primo avvio senza rete).
 */
export async function addVectorBase(map: maplibregl.Map, prefs: LayerPrefs): Promise<boolean> {
  const s = await loadVectorStyle();
  if (!s) return false;
  if (s.glyphs) map.setGlyphs(s.glyphs);
  if (typeof s.sprite === 'string') map.setSprite(s.sprite);
  for (const [id, src] of Object.entries(s.sources)) if (!map.getSource(id)) map.addSource(id, src);
  const vis = prefs.base === 'vector' ? 'visible' : 'none';
  for (const l of s.layers) {
    if (l.type === 'background') continue;
    const id = `v-${l.id}`;
    if (map.getLayer(id)) continue;
    const layer = { ...l, id, layout: { ...(l as any).layout, visibility: vis } } as maplibregl.LayerSpecification;
    map.addLayer(layer, l.type === 'symbol' ? 'trails' : 'hillshade');
    if (!vectorLayerIds.includes(id)) vectorLayerIds.push(id);
  }
  return true;
}
