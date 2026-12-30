// Percorso compatto per il link "Segui la mia gita": semplificazione (Douglas-Peucker)
// e codifica "encoded polyline" (precisione 5 decimali, ~1 m): 500 punti ≈ 3–5 kB di testo.

type LL = { lat: number; lon: number };

/** Distanza (m, approssimata in piano) di p dal segmento a-b. */
function segDist(p: LL, a: LL, b: LL): number {
  const k = Math.cos((a.lat * Math.PI) / 180) * 111_320;
  const ax = a.lon * k, ay = a.lat * 110_540, bx = b.lon * k, by = b.lat * 110_540, px = p.lon * k, py = p.lat * 110_540;
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function dp(pts: LL[], tol: number): LL[] {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = segDist(pts[i], pts[a], pts[b]);
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Semplifica fino ad avere al massimo `max` punti (tolleranza crescente da 5 m). */
export function simplify(pts: LL[], max = 500): LL[] {
  let tol = 5, out = dp(pts, tol);
  while (out.length > max && tol < 5000) { tol *= 1.6; out = dp(pts, tol); }
  return out;
}

export function encodePolyline(pts: LL[]): string {
  let out = '', pLat = 0, pLon = 0;
  const enc = (v: number) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    out += String.fromCharCode(v + 63);
  };
  for (const p of pts) {
    const lat = Math.round(p.lat * 1e5), lon = Math.round(p.lon * 1e5);
    enc(lat - pLat); enc(lon - pLon);
    pLat = lat; pLon = lon;
  }
  return out;
}

export function decodePolyline(s: string): LL[] {
  const out: LL[] = [];
  let i = 0, lat = 0, lon = 0;
  const dec = () => {
    let r = 0, sh = 0, b: number;
    do { b = s.charCodeAt(i++) - 63; r |= (b & 0x1f) << sh; sh += 5; } while (b >= 0x20 && i < s.length);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < s.length) {
    lat += dec(); lon += dec();
    out.push({ lat: lat / 1e5, lon: lon / 1e5 });
  }
  return out;
}
