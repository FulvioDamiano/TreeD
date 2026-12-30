// Lettura dei file traccia: GPX, TCX (Garmin Training Center), FIT (orologi Garmin,
// Coros, Suunto, Wahoo…) e ZIP (es. "Esporta originale" di Garmin Connect, che
// contiene il .fit). Tutto in locale, senza librerie esterne.
import type { TrackPoint } from './geo';
import type { Activity } from './activity';
import { parseGpx } from './gpx';

export interface ImportedTrack {
  /** Vuoto = nessun nome utile (es. FIT): si usa il nome automatico "Escursione 12 mar". */
  name: string;
  points: TrackPoint[];
  /** Attività dichiarata dal file (sport del FIT/TCX), se riconosciuta. */
  activity?: Activity;
  /** Nome del file di provenienza (per i messaggi). */
  file: string;
}

const ext = (name: string) => (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
const baseName = (name: string) => name.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]+$/i, '');

/** Riconosce il formato dal contenuto (i file da "Apri con" spesso non hanno estensione). */
function sniff(b: Uint8Array, name: string): 'fit' | 'zip' | 'gpx' | 'tcx' | null {
  if (b.length >= 12 && b[8] === 0x2e && b[9] === 0x46 && b[10] === 0x49 && b[11] === 0x54) return 'fit'; // ".FIT"
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'zip';
  const head = new TextDecoder().decode(b.subarray(0, 4096)).toLowerCase();
  if (head.includes('<trainingcenterdatabase')) return 'tcx';
  if (head.includes('<gpx')) return 'gpx';
  const e = ext(name);
  return e === 'gpx' || e === 'tcx' || e === 'fit' || e === 'zip' ? e : null;
}

/** Legge un file e restituisce le tracce che contiene (uno ZIP può averne più d'una). */
export async function parseTrackFile(name: string, bytes: Uint8Array): Promise<ImportedTrack[]> {
  const kind = sniff(bytes, name);
  const file = name.replace(/^.*[\\/]/, '');
  switch (kind) {
    case 'fit': {
      const r = parseFit(bytes);
      return [{ name: '', points: r.points, activity: r.activity, file }];
    }
    case 'tcx': {
      const r = parseTcx(new TextDecoder().decode(bytes));
      return [{ name: r.name || baseName(file), points: r.points, activity: r.activity, file }];
    }
    case 'gpx': {
      const r = parseGpx(new TextDecoder().decode(bytes), baseName(file));
      return [{ name: r.name, points: r.points, file }];
    }
    case 'zip': {
      const entries = (await unzip(bytes)).filter((e) => ['fit', 'gpx', 'tcx'].includes(sniff(e.data, e.name) ?? ''));
      if (!entries.length) throw new Error(`${file}: nessuna traccia (GPX, FIT, TCX) nello ZIP`);
      const out: ImportedTrack[] = [];
      let lastErr: unknown = null;
      for (const e of entries) {
        try {
          out.push(...(await parseTrackFile(e.name, e.data)));
        } catch (err) {
          lastErr = err;
        }
      }
      if (!out.length) throw lastErr ?? new Error(`${file}: nessuna traccia valida`);
      return out;
    }
    default:
      throw new Error(`${file}: formato non riconosciuto (servono GPX, FIT, TCX o ZIP)`);
  }
}

// ---------------------------------------------------------------- FIT
//
// Formato: intestazione (12 o 14 byte, firma ".FIT"), poi record. Ogni record ha un
// byte di intestazione: messaggio di definizione (descrive i campi di un "tipo
// locale" 0–15), messaggio dati, oppure dati con timestamp compresso (offset di 5
// bit rispetto all'ultimo timestamp). Più file FIT possono essere concatenati.

const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z in secondi Unix
const MSG_SESSION = 18, MSG_LAP = 19, MSG_RECORD = 20, MSG_SPORT = 12;

interface FitField { num: number; size: number; base: number }
interface FitDef { global: number; little: boolean; fields: FitField[]; devSize: number; size: number }

/** Sport FIT → attività TreeD (enum "sport" e "sub_sport" del profilo FIT). */
function fitActivity(sport: number | null, sub: number | null): Activity | undefined {
  if (sport == null) return undefined;
  if ([1, 11, 16, 17, 35, 31].includes(sport)) return 'trek'; // corsa, camminata, alpinismo, escursionismo, ciaspole, arrampicata
  if ([12, 13, 14].includes(sport)) return 'ski'; // sci di fondo, sci alpino (anche scialpinismo: sub_sport 37), snowboard
  if ([2, 21].includes(sport)) return 'bike'; // ciclismo (strada, MTB, gravel…), e-bike
  if (sport === 0 && sub === 37) return 'ski'; // generico/backcountry
  return undefined;
}

/** Legge un valore intero di base type FIT; null se "non valido" (tutti 1 o 0x80…). */
function fitInt(dv: DataView, off: number, f: FitField, little: boolean): number | null {
  const t = f.base & 0x1f;
  switch (t) {
    case 0x00: case 0x02: case 0x0a: { if (f.size < 1) return null; const v = dv.getUint8(off); return v === (t === 0x0a ? 0 : 0xff) ? null : v; } // enum, uint8, uint8z
    case 0x01: { if (f.size < 1) return null; const v = dv.getInt8(off); return v === 0x7f ? null : v; }
    case 0x03: { if (f.size < 2) return null; const v = dv.getInt16(off, little); return v === 0x7fff ? null : v; }
    case 0x04: case 0x0b: { if (f.size < 2) return null; const v = dv.getUint16(off, little); return v === (t === 0x0b ? 0 : 0xffff) ? null : v; }
    case 0x05: { if (f.size < 4) return null; const v = dv.getInt32(off, little); return v === 0x7fffffff ? null : v; }
    case 0x06: case 0x0c: { if (f.size < 4) return null; const v = dv.getUint32(off, little); return v === (t === 0x0c ? 0 : 0xffffffff) ? null : v; }
    default: return null;
  }
}

export function parseFit(bytes: Uint8Array): { points: TrackPoint[]; activity?: Activity } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const points: TrackPoint[] = [];
  let sport: number | null = null, sub: number | null = null;
  let start = 0;
  let files = 0;

  while (start + 12 <= bytes.length) {
    const hsize = bytes[start];
    if (hsize < 12 || bytes[start + 8] !== 0x2e || bytes[start + 9] !== 0x46 || bytes[start + 10] !== 0x49 || bytes[start + 11] !== 0x54) {
      if (!files) throw new Error('File FIT non valido');
      break; // dati in coda non FIT: ignorali
    }
    files++;
    const dataSize = dv.getUint32(start + 4, true);
    let p = start + hsize;
    // file troncati (es. registrazione interrotta): leggi fin dove si può
    const end = Math.min(p + dataSize, bytes.length);
    const defs: (FitDef | undefined)[] = new Array(16);
    let lastTs = 0; // ultimo timestamp FIT visto (per i timestamp compressi)

    while (p < end) {
      const h = bytes[p++];
      let local: number, compressedTs: number | null = null;
      if (h & 0x80) {
        // intestazione con timestamp compresso: tipo locale nei bit 5-6, offset nei bit 0-4
        local = (h >> 5) & 0x03;
        const off = h & 0x1f;
        compressedTs = lastTs + ((off - (lastTs & 0x1f)) & 0x1f);
        lastTs = compressedTs;
      } else if (h & 0x40) {
        // messaggio di definizione
        local = h & 0x0f;
        if (p + 5 > end) break;
        const little = bytes[p + 1] === 0;
        const global = dv.getUint16(p + 2, little);
        const n = bytes[p + 4];
        p += 5;
        const fields: FitField[] = [];
        let size = 0;
        for (let i = 0; i < n && p + 3 <= end; i++, p += 3) {
          fields.push({ num: bytes[p], size: bytes[p + 1], base: bytes[p + 2] });
          size += bytes[p + 1];
        }
        let devSize = 0;
        if (h & 0x20) {
          // campi "developer" (app Connect IQ): ne conosciamo solo la dimensione, li saltiamo
          const nd = bytes[p++] ?? 0;
          for (let i = 0; i < nd && p + 3 <= end; i++, p += 3) devSize += bytes[p + 1];
        }
        defs[local] = { global, little, fields, devSize, size };
        continue;
      } else {
        local = h & 0x0f;
      }

      const def = defs[local];
      if (!def) throw new Error('File FIT danneggiato (messaggio senza definizione)');
      if (p + def.size + def.devSize > end) break;
      const g = def.global;
      if (g === MSG_RECORD || g === MSG_SESSION || g === MSG_SPORT || g === MSG_LAP || def.fields.some((f) => f.num === 253)) {
        let lat: number | null = null, lon: number | null = null, alt: number | null = null, ealt: number | null = null;
        let ts: number | null = null, sp: number | null = null, ss: number | null = null;
        let o = p;
        for (const f of def.fields) {
          if (o + f.size > end) break;
          if (f.num === 253) ts = fitInt(dv, o, f, def.little);
          else if (g === MSG_RECORD) {
            if (f.num === 0) lat = fitInt(dv, o, f, def.little);
            else if (f.num === 1) lon = fitInt(dv, o, f, def.little);
            else if (f.num === 2) alt = fitInt(dv, o, f, def.little);
            else if (f.num === 78) ealt = fitInt(dv, o, f, def.little);
          } else if (g === MSG_SESSION) {
            if (f.num === 5) sp = fitInt(dv, o, f, def.little);
            else if (f.num === 6) ss = fitInt(dv, o, f, def.little);
          } else if (g === MSG_SPORT) {
            if (f.num === 1) sp = fitInt(dv, o, f, def.little);
            else if (f.num === 2) ss = fitInt(dv, o, f, def.little);
          }
          o += f.size;
        }
        if (ts != null) lastTs = ts;
        else if (compressedTs != null) ts = compressedTs;
        if ((g === MSG_SESSION || g === MSG_SPORT) && sp != null && (sport == null || g === MSG_SESSION)) {
          sport = sp;
          sub = ss;
        }
        if (g === MSG_RECORD && lat != null && lon != null) {
          const la = lat * (180 / 2 ** 31), lo = lon * (180 / 2 ** 31);
          if (Math.abs(la) <= 90 && Math.abs(lo) <= 180 && !(la === 0 && lo === 0)) {
            const m = ealt ?? alt;
            points.push({
              lat: la,
              lon: lo,
              ele: m != null ? m / 5 - 500 : null,
              time: ts != null ? (ts + FIT_EPOCH) * 1000 : null,
            });
          }
        }
      }
      p += def.size + def.devSize;
    }
    start += hsize + dataSize + 2; // + CRC del file
  }

  if (points.length < 2) throw new Error('Il file FIT non contiene posizioni GPS (attività al chiuso?)');
  // ordine temporale e niente doppioni (alcuni orologi ripetono il punto alla pausa)
  const out: TrackPoint[] = [];
  for (const q of points) {
    const prev = out[out.length - 1];
    if (prev && prev.time != null && q.time != null && q.time < prev.time) continue;
    if (prev && prev.lat === q.lat && prev.lon === q.lon && prev.time === q.time) continue;
    out.push(q);
  }
  return { points: out, activity: fitActivity(sport, sub) };
}

// ---------------------------------------------------------------- TCX

export function parseTcx(xml: string): { name: string; points: TrackPoint[]; activity?: Activity } {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('File TCX non valido');
  const kids = (el: Element, tag: string) => Array.from(el.children).find((c) => c.localName === tag) ?? null;
  const points: TrackPoint[] = [];
  for (const tp of Array.from(doc.getElementsByTagNameNS('*', 'Trackpoint'))) {
    const pos = kids(tp, 'Position');
    if (!pos) continue;
    const lat = parseFloat(kids(pos, 'LatitudeDegrees')?.textContent ?? '');
    const lon = parseFloat(kids(pos, 'LongitudeDegrees')?.textContent ?? '');
    if (!isFinite(lat) || !isFinite(lon)) continue;
    const ele = parseFloat(kids(tp, 'AltitudeMeters')?.textContent ?? '');
    const time = Date.parse(kids(tp, 'Time')?.textContent ?? '');
    points.push({ lat, lon, ele: isFinite(ele) ? ele : null, time: isFinite(time) ? time : null });
  }
  if (points.length < 2) throw new Error('Il TCX non contiene posizioni GPS');
  const act = doc.getElementsByTagNameNS('*', 'Activity')[0];
  const sport = (act?.getAttribute('Sport') ?? '').toLowerCase();
  const activity: Activity | undefined = sport === 'biking' ? 'bike' : sport === 'running' ? 'trek' : undefined;
  const course = doc.getElementsByTagNameNS('*', 'Course')[0];
  const name = (course && kids(course, 'Name')?.textContent?.trim()) || '';
  return { name, points, activity };
}

// ---------------------------------------------------------------- ZIP

/** Estrae i file di uno ZIP (metodi "stored" e "deflate"; niente ZIP64 né cifratura). */
export async function unzip(bytes: Uint8Array): Promise<{ name: string; data: Uint8Array }[]> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // fine della directory centrale: dagli ultimi 64 KB (commento massimo) a ritroso
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Archivio ZIP non valido');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out: { name: string; data: Uint8Array }[] = [];
  for (let i = 0; i < count && p + 46 <= bytes.length; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const loc = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/') || flags & 1 || /(^|\/)(__MACOSX|\.)/.test(name)) continue; // cartelle, cifrati, spazzatura macOS
    if (!/\.(fit|gpx|tcx)$/i.test(name)) continue;
    if (loc + 30 > bytes.length || dv.getUint32(loc, true) !== 0x04034b50) continue;
    const start = loc + 30 + dv.getUint16(loc + 26, true) + dv.getUint16(loc + 28, true);
    const raw = bytes.subarray(start, start + csize);
    if (method === 0) out.push({ name, data: raw });
    else if (method === 8) out.push({ name, data: await inflateRaw(raw) });
  }
  return out;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
