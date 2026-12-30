// Campionamento quote dal modello digitale del terreno (tile Terrarium, AWS Open Data).
// Usato per: quote affidabili (il GPS del telefono è rumoroso e riferito all'ellissoide),
// profilo altimetrico di GPX senza quota e per tenere la telecamera sopra creste e pendii.

export const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const TILE = 256;

const cache = new Map<string, Promise<Float32Array | null>>();

async function loadTile(z: number, x: number, y: number): Promise<Float32Array | null> {
  const url = TERRARIUM_URL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
  try {
    // dalla cache offline se la zona è stata scaricata, altrimenti dalla rete
    const { cachedFetch } = await import('./offline');
    const bmp = await createImageBitmap(new Blob([await cachedFetch(url)]));
    const c = document.createElement('canvas');
    c.width = TILE; c.height = TILE;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    const px = ctx.getImageData(0, 0, TILE, TILE).data;
    const out = new Float32Array(TILE * TILE);
    for (let i = 0; i < out.length; i++) {
      out[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
    }
    return out;
  } catch {
    return null;
  }
}

function getTile(z: number, x: number, y: number) {
  const k = `${z}/${x}/${y}`;
  let p = cache.get(k);
  if (!p) {
    p = loadTile(z, x, y);
    cache.set(k, p);
    p.then((v) => { if (!v) cache.delete(k); });
  }
  return p;
}

function globalPixel(lat: number, lon: number, z: number) {
  const n = 2 ** z;
  const φ = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  const x = ((lon + 180) / 360) * n * TILE;
  const y = ((1 - Math.log(Math.tan(φ) + 1 / Math.cos(φ)) / Math.PI) / 2) * n * TILE;
  return { x: x - 0.5, y: y - 0.5 };
}

/** Quote (m) per una lista di coordinate, interpolazione bilineare. null dove il dato manca. */
export async function sampleElevations(
  coords: { lat: number; lon: number }[],
  z = 13,
): Promise<(number | null)[]> {
  const n = 2 ** z;
  const need = new Set<string>();
  const gp = coords.map((c) => globalPixel(c.lat, c.lon, z));
  for (const p of gp) {
    const x0 = Math.floor(p.x), y0 = Math.floor(p.y);
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const tx = Math.floor((x0 + dx) / TILE), ty = Math.floor((y0 + dy) / TILE);
      if (ty >= 0 && ty < n) need.add(`${((tx % n) + n) % n}/${ty}`);
    }
  }
  // scarica le tile con concorrenza limitata
  const keys = [...need];
  const tiles = new Map<string, Float32Array | null>();
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, keys.length) }, async () => {
      while (idx < keys.length) {
        const k = keys[idx++];
        const [x, y] = k.split('/').map(Number);
        tiles.set(k, await getTile(z, x, y));
      }
    }),
  );

  const px = (gx: number, gy: number): number | null => {
    const tx = Math.floor(gx / TILE), ty = Math.floor(gy / TILE);
    const t = tiles.get(`${((tx % n) + n) % n}/${ty}`);
    if (!t) return null;
    const lx = gx - tx * TILE, ly = gy - ty * TILE;
    return t[ly * TILE + lx];
  };

  return gp.map((p) => {
    const x0 = Math.floor(p.x), y0 = Math.floor(p.y);
    const fx = p.x - x0, fy = p.y - y0;
    const a = px(x0, y0), b = px(x0 + 1, y0), c = px(x0, y0 + 1), d = px(x0 + 1, y0 + 1);
    if (a == null || b == null || c == null || d == null) return a ?? b ?? c ?? d;
    return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
  });
}
