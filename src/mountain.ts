// Informazioni di montagna sulla mappa: rifugi/bivacchi/fontane/cime (OSM), meteo e valanghe nel punto.
// Collega i comandi del menu livelli (#chkPoi, #btnWeatherHere) senza toccare il resto dell'interfaccia.
import type * as maplibregl from 'maplibre-gl';
import { initPoi, poiDetails, setPoiLayer, POI_ICON, POI_LABEL, POI_CREDIT, type Poi } from './poi';
import { centerWeatherHtml, WEATHER_CREDIT } from './weather';
import { isPlanning, planFromPlace } from './navUI';
import { sampleElevations } from './dem';

interface Deps {
  map: maplibregl.Map;
  mapReady: Promise<void>;
  dialog: (html: string, buttons: { id: string; label: string; cls?: string }[]) => Promise<{ id: string; box: HTMLElement }>;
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
      if (chk.checked && map.getZoom() < 12) D.toast('Avvicinati alla mappa per vedere rifugi e fontane');
    });
  }
  D.mapReady.then(() => {
    initPoi(map, { onPick: (p) => { if (!isPlanning()) openPoi(D, p); }, warn: (m) => D.toast(m, 4500) });
    setPoiLayer(on);
  });

  document.getElementById('btnWeatherHere')?.addEventListener('click', async () => {
    document.getElementById('layersMenu')?.classList.add('hidden');
    const c = map.getCenter();
    const p = { lat: c.lat, lon: c.lng };
    D.toast('Carico meteo e bollettino…', 2000);
    let html: string;
    try { html = await centerWeatherHtml(p); } catch {
      html = `<p>${navigator.onLine ? 'Meteo non disponibile al momento.' : 'Meteo non disponibile offline.'}</p>`;
    }
    D.dialog(`<h3>⛅ Meteo al centro della mappa</h3>${html}`, [{ id: 'ok', label: 'Chiudi', cls: 'primary' }]);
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
