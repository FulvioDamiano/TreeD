import type { TrackPoint } from './geo';

export interface ParsedGpx {
  name: string;
  points: TrackPoint[];
}

/** Legge GPX (trk/trkseg/trkpt oppure rte/rtept). I segmenti vengono concatenati. */
export function parseGpx(xml: string, fallbackName = 'Percorso importato'): ParsedGpx {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('File GPX non valido');

  let nodes = Array.from(doc.getElementsByTagName('trkpt'));
  if (!nodes.length) nodes = Array.from(doc.getElementsByTagName('rtept'));
  if (!nodes.length) throw new Error('Nessun punto traccia trovato nel GPX');

  const points: TrackPoint[] = [];
  for (const n of nodes) {
    const lat = parseFloat(n.getAttribute('lat') ?? '');
    const lon = parseFloat(n.getAttribute('lon') ?? '');
    if (!isFinite(lat) || !isFinite(lon)) continue;
    const eleTxt = child(n, 'ele');
    const timeTxt = child(n, 'time');
    const ele = eleTxt != null ? parseFloat(eleTxt) : NaN;
    const time = timeTxt != null ? Date.parse(timeTxt) : NaN;
    points.push({ lat, lon, ele: isFinite(ele) ? ele : null, time: isFinite(time) ? time : null });
  }
  if (points.length < 2) throw new Error('Il GPX contiene troppo pochi punti');

  const nameEl =
    doc.querySelector('trk > name') ?? doc.querySelector('rte > name') ?? doc.querySelector('metadata > name');
  const name = nameEl?.textContent?.trim() || fallbackName;
  return { name, points };
}

function child(el: Element, tag: string): string | null {
  for (const c of Array.from(el.children)) if (c.localName === tag) return c.textContent;
  return null;
}

const esc = (s: string) =>
  s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

export function toGpx(name: string, points: TrackPoint[]): string {
  const pts = points
    .map((p) => {
      const ele = p.ele ?? p.dem;
      return (
        `      <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">` +
        (ele != null ? `<ele>${ele.toFixed(1)}</ele>` : '') +
        (p.time != null ? `<time>${new Date(p.time).toISOString()}</time>` : '') +
        `</trkpt>`
      );
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TreeD" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(name)}</name></metadata>
  <trk>
    <name>${esc(name)}</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}
