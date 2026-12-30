// Informazioni di montagna sulla mappa: rifugi/bivacchi/fontane/cime (OSM), meteo e valanghe nel punto.
// Collega i comandi del menu livelli (#chkPoi, #btnWeatherHere) senza toccare il resto dell'interfaccia.
import type * as maplibregl from 'maplibre-gl';
import { attachSearch, placeName } from './search';
import { setWaterLayer, initPoi, poiDetails, setPoiLayer, POI_ICON, POI_LABEL, POI_CREDIT, type Poi } from './poi';
import { centerWeatherHtml, WEATHER_CREDIT } from './weather';
import { isPlanning, planFromPlace } from './navUI';
import { sampleElevations } from './dem';

interface Deps {
  map: maplibregl.Map;
  mapReady: Promise<void>;
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[], onOpen?: (box: HTMLElement) => void) => Promise<{ id: string; box: HTMLElement }>;
  toast: (m: string, ms?: number) => void;
  escapeHtml: (s: string) => string;
}

/** Voci per "Info e crediti". */
export const MOUNTAIN_CREDITS: [string, string][] = [
  ['Rifugi, bivacchi, fontane e cime', POI_CREDIT],
  ['Meteo, alba e tramonto', WEATHER_CREDIT],
  ['Bollettini valanghe', 'Euregio Tirolo–Alto Adige–Trentino (avalanche.report) e AINEVA, in formato CAAMLv6 · zone EAWS (regions.avalanches.org)'],
];

export function initMountain(D: Deps) {
  const { map } = D;
  const chk = document.getElementById('chkPoi') as HTMLInputElement | null;
  const on = localStorage.getItem('poiLayer') !== '0';
  if (chk) {
    chk.checked = on;
    chk.addEventListener('change', () => {
      localStorage.setItem('poiLayer', chk.checked ? '1' : '0');
      setPoiLayer(chk.checked);
      if (chk.checked && map.getZoom() < 12) D.toast('Avvicinati alla mappa per vedere rifugi e cime');
    });
  }
  const chkW = document.getElementById('chkWater') as HTMLInputElement | null;
  const onW = localStorage.getItem('waterLayer') === '1';
  if (chkW) {
    chkW.checked = onW;
    chkW.addEventListener('change', () => {
      localStorage.setItem('waterLayer', chkW.checked ? '1' : '0');
      setWaterLayer(chkW.checked);
      if (chkW.checked && map.getZoom() < 13) D.toast('Avvicinati alla mappa per vedere le fontane');
    });
  }
  D.mapReady.then(() => {
    setWaterLayer(onW);
    initPoi(map, { onPick: (p) => { if (!isPlanning()) openPoi(D, p); }, warn: (m) => D.toast(m, 4500) });
    setPoiLayer(on);
  });

  initDangerLayer(D);

  document.getElementById('btnWeatherHere')?.addEventListener('click', () => {
    document.getElementById('layersMenu')?.classList.add('hidden');
    const c = map.getCenter();
    void openWeather(D, { lat: c.lat, lon: c.lng }, null);
  });
}

/** Meteo per un punto: dice il nome del posto e si può cambiare cercandone un altro. */
function openWeather(D: Deps, p: { lat: number; lon: number }, name: string | null) {
  void D.dialog(`<h3 id="wxTitle">Meteo · ${name ? D.escapeHtml(name) : 'centro della mappa'}</h3>
    <div class="search-box wx-search"><input id="wxSearch" type="search" placeholder="Cambia luogo: paese, rifugio, cima…" aria-label="Cerca un altro luogo" autocomplete="off" enterkeyhint="search" />
    <ul id="wxResults" class="search-results hidden"></ul></div>
    <div id="wxBody"><p class="muted">Carico meteo e bollettino…</p></div>`, [{ id: 'ok', label: 'Chiudi', cls: 'primary' }], (box) => {
  const title = box.querySelector<HTMLElement>('#wxTitle')!, body = box.querySelector<HTMLElement>('#wxBody')!;
  let seq = 0;
  const load = async (q: { lat: number; lon: number }, n: string | null) => {
    const my = ++seq;
    body.innerHTML = '<p class="muted">Carico meteo e bollettino…</p>';
    if (n) title.textContent = `Meteo · ${n}`;
    else void placeName(q).then((pn) => { if (my === seq && pn) title.textContent = `Meteo · ${pn}`; }).catch(() => {});
    let html: string;
    try { html = await centerWeatherHtml(q); } catch {
      html = `<p>${navigator.onLine ? 'Meteo non disponibile al momento.' : 'Meteo non disponibile offline.'}</p>`;
    }
    if (my === seq) body.innerHTML = html;
  };
  attachSearch(box.querySelector<HTMLInputElement>('#wxSearch')!, box.querySelector<HTMLElement>('#wxResults')!,
    (pl) => void load({ lat: pl.lat, lon: pl.lon }, pl.name), () => p, D.escapeHtml);
  void load(p, name);
  });
}

async function openPoi(D: Deps, p: Poi) {
  const name = p.name ?? POI_LABEL[p.type];
  const sub = [POI_LABEL[p.type], p.ele ? `quota ${p.ele} m` : ''].filter(Boolean).join(' · ');
  const dlg = D.dialog(`<h3>${POI_ICON[p.type]} ${D.escapeHtml(name)}</h3>
    <p class="muted">${sub}<span id="poiEle"></span></p>
    <div class="poi-info">${poiDetails(p, D.escapeHtml)}</div>
    <p class="poi-src">Dati OpenStreetMap: verifica orari e apertura prima di partire.</p>`,
    [{ id: 'no', label: 'Chiudi' }, { id: 'from', label: 'Parti da qui' }, { id: 'to', label: 'Vai qui', cls: 'primary' }]);
  if (!p.ele) sampleElevations([p]).then(([e]) => {
    const el = document.getElementById('poiEle');
    if (el && e != null) el.textContent = ` · quota ~${Math.round(e)} m`;
  }).catch(() => {});
  const r = await dlg;
  if (r.id === 'from' || r.id === 'to') await planFromPlace({ lat: p.lat, lon: p.lon, name }, r.id);
}

// ---------------- zone colorate del pericolo valanghe ----------------
const AVA_COLORS = ['#9ca3af', '#7ed957', '#ffe600', '#ff9900', '#ff0000', '#7f1d1d'];

function initDangerLayer(D: Deps) {
  const { map } = D;
  const el = document.getElementById('chkAva') as HTMLInputElement | null;
  if (!el) return;
  const chk: HTMLInputElement = el;
  let loadedFor = '';
  const show = (on: boolean) => {
    for (const id of ['ava-fill', 'ava-line']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  };
  async function load() {
    const m = new Date().getMonth(); // gen = 0
    if (m > 4 && m < 10) D.toast('I bollettini valanghe escono da novembre a maggio', 4000);
    const { dangerGeoJSON } = await import('./avalanche');
    // dopo le 17 conviene già il bollettino di domani? Si mostra quello di oggi, come le schede.
    const { fc, date, count } = await dangerGeoJSON();
    if (!count) { D.toast(`Bollettini del ${date.split('-').reverse().join('/')} non disponibili`, 4000); return; }
    loadedFor = date;
    await D.mapReady;
    const src = map.getSource('ava') as maplibregl.GeoJSONSource | undefined;
    if (src) src.setData(fc);
    else {
      map.addSource('ava', { type: 'geojson', data: fc });
      const before = map.getLayer('trimmed') ? 'trimmed' : undefined;
      map.addLayer({
        id: 'ava-fill', type: 'fill', source: 'ava',
        paint: { 'fill-color': ['match', ['get', 'level'], 1, AVA_COLORS[1], 2, AVA_COLORS[2], 3, AVA_COLORS[3], 4, AVA_COLORS[4], 5, AVA_COLORS[5], AVA_COLORS[0]], 'fill-opacity': 0.38 },
      }, before);
      map.addLayer({
        id: 'ava-line', type: 'line', source: 'ava',
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.55, 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.4, 12, 1.5] },
      }, before);
      map.on('click', 'ava-fill', async (e) => {
        if (isPlanning() || !chk.checked) return;
        const { avalancheAt, avalancheHtml } = await import('./avalanche');
        const a = await avalancheAt({ lat: e.lngLat.lat, lon: e.lngLat.lng });
        D.dialog(`<h3>Pericolo valanghe</h3>${avalancheHtml(a, false)}`, [{ id: 'ok', label: 'Chiudi', cls: 'primary' }]);
      });
    }
    show(chk.checked);
    D.toast('Pericolo valanghe di oggi: 1 debole · 2 moderato · 3 marcato · 4 forte. Tocca una zona per i dettagli', 5000);
  }
  const apply = async () => {
    localStorage.setItem('avaLayer', chk.checked ? '1' : '0');
    if (!chk.checked) { show(false); return; }
    const today = new Date().toISOString().slice(0, 10);
    if (loadedFor !== today) {
      try { await load(); } catch { D.toast(navigator.onLine ? 'Bollettini valanghe non raggiungibili' : 'Serve la connessione per i bollettini', 4000); }
    } else show(true);
    if (map.getZoom() > 11) map.easeTo({ zoom: 9.5, duration: 700 });
  };
  chk.checked = localStorage.getItem('avaLayer') === '1';
  chk.addEventListener('change', apply);
  if (chk.checked) D.mapReady.then(apply);
}
