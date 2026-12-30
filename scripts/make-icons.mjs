// Genera tutte le icone di TreeD da un master SVG (scripts/icons/variant-<x>.svg):
//  - Android: icona adattiva vettoriale (sfondo, primo piano, monocromatica per le icone a tema di Android 13+)
//    e PNG legacy in tutte le densità;
//  - PWA / iPhone: icon-192, icon-512, icon-maskable-512, apple-touch-icon, favicon.
// I PNG sono disegnati da Microsoft Edge headless (DevTools Protocol): nessuna dipendenza npm.
//
// Uso:  node scripts/make-icons.mjs [--variant a|b|c|tree-1a...] [--preview file.png [--compare tree-1,tree-2]] [--no-write]
//   --variant   quale master usare: a|b|c (variant-x.svg) o il nome di un file in scripts/icons, es. tree-1a (predefinita: a)
//   --preview   salva anche un'anteprima di confronto (varianti a/b/c, oppure i gruppi indicati con --compare)
//   --compare   es. tree-1,tree-2,tree-3,tree-4: una riga per concetto con tutte le sue palette
//   --no-write  non tocca i file del progetto (utile solo con --preview)
// Variabile EDGE per indicare un altro browser Chromium (es. Chrome).
import { readFileSync, writeFileSync, mkdtempSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const variant = opt('--variant', 'a').toLowerCase();
const preview = opt('--preview', null);
const write = !args.includes('--no-write');
const compare = opt('--compare', null); // es. tree-1,tree-2: griglia con tutte le palette di ogni concetto
const VARIANTS = ['a', 'b', 'c'];
const iconsDir = join(root, 'scripts', 'icons');
const masterFile = (v) => [join(iconsDir, `${v}.svg`), join(iconsDir, `variant-${v}.svg`)].find((p) => existsSync(p));
if (!masterFile(variant)) throw new Error(`variante sconosciuta: ${variant} (attese: ${readdirSync(iconsDir).filter((n) => n.endsWith('.svg')).map((n) => n.replace(/^variant-|\.svg$/g, '')).join(', ')})`);

// ---------- lettura del master ----------
function loadMaster(v) {
  const svg = readFileSync(masterFile(v), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const defs = svg.match(/<defs>[\s\S]*?<\/defs>/)[0];
  const bg = svg.match(/<rect id="background"[^>]*\/>/)[0];
  const fg = svg.match(/<g id="foreground">([\s\S]*?)<\/g>/)[1];
  const grad = defs.match(/<linearGradient id="bg"([^>]*)>/)[1];
  const stops = [...defs.matchAll(/stop-color="([^"]+)"/g)].map((m) => m[1]);
  const num = (k) => Number(grad.match(new RegExp(`${k}="([^"]+)"`))[1]);
  const paths = [...fg.matchAll(/<path\b([^>]*)\/>/g)].map((m) => {
    const a = {};
    for (const [, k, val] of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) a[k] = val;
    return a;
  });
  return { defs, bg, fg, paths, gradient: { x1: num('x1'), y1: num('y1'), x2: num('x2'), y2: num('y2'), from: stops[0], to: stops[1] } };
}

// ---------- conversione in VectorDrawable ----------
function vdPath(p, mono) {
  const color = (c) => (mono ? '#FFFFFF' : c.toUpperCase());
  const at = [`android:pathData="${p.d}"`];
  if (p.fill && p.fill !== 'none') at.push(`android:fillColor="${color(p.fill)}"`);
  else at.push('android:fillColor="#00000000"');
  if (p['fill-opacity']) at.push(`android:fillAlpha="${p['fill-opacity']}"`);
  if (p['fill-rule'] === 'evenodd') at.push('android:fillType="evenOdd"');
  if (p.stroke && p.stroke !== 'none') {
    at.push(`android:strokeColor="${color(p.stroke)}"`, `android:strokeWidth="${p['stroke-width'] ?? 1}"`);
    if (p['stroke-opacity']) at.push(`android:strokeAlpha="${p['stroke-opacity']}"`);
    if (p['stroke-linecap']) at.push(`android:strokeLineCap="${p['stroke-linecap']}"`);
    if (p['stroke-linejoin']) at.push(`android:strokeLineJoin="${p['stroke-linejoin']}"`);
  }
  return `    <path\n        ${at.join('\n        ')} />`;
}
const vdHead = (comment, aapt = false) => `<?xml version="1.0" encoding="utf-8"?>
<!-- ${comment} - GENERATO da scripts/make-icons.mjs (variante ${variant.toUpperCase()}): non modificare a mano -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"${aapt ? '\n    xmlns:aapt="http://schemas.android.com/aapt"' : ''}
    android:width="108dp" android:height="108dp"
    android:viewportWidth="108" android:viewportHeight="108">
`;
function writeAndroidVectors(m) {
  const res = join(root, 'android', 'app', 'src', 'main', 'res');
  const g = m.gradient;
  writeFileSync(join(res, 'drawable', 'ic_treed_background.xml'), vdHead('Sfondo icona', true) +
    `    <path android:pathData="M0,0h108v108h-108z">
        <aapt:attr name="android:fillColor">
            <gradient android:type="linear"
                android:startX="${g.x1}" android:startY="${g.y1}" android:endX="${g.x2}" android:endY="${g.y2}"
                android:startColor="${g.from}" android:endColor="${g.to}" />
        </aapt:attr>
    </path>
</vector>
`);
  writeFileSync(join(res, 'drawable', 'ic_treed_foreground.xml'),
    vdHead('Primo piano icona') + m.paths.map((p) => vdPath(p, false)).join('\n') + '\n</vector>\n');
  writeFileSync(join(res, 'drawable', 'ic_treed_monochrome.xml'),
    vdHead('Icona monocromatica (icone a tema Android 13+): conta solo l\'alfa') + m.paths.map((p) => vdPath(p, true)).join('\n') + '\n</vector>\n');
  const adaptive = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_treed_background"/>
    <foreground android:drawable="@drawable/ic_treed_foreground"/>
    <monochrome android:drawable="@drawable/ic_treed_monochrome"/>
</adaptive-icon>
`;
  for (const f of ['ic_launcher.xml', 'ic_launcher_round.xml']) writeFileSync(join(res, 'mipmap-anydpi-v26', f), adaptive);
  writeFileSync(join(res, 'values', 'ic_launcher_background.xml'),
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${g.to}</color>\n</resources>\n`);
}

// ---------- disegno SVG per i PNG ----------
// shape: 'square' (pieno), 'rounded' (angoli arrotondati), 'circle', 'fg' (solo primo piano, trasparente)
// scale: ingrandimento del primo piano attorno al centro (1 = griglia adattiva 108, dove si vede il cerchio centrale di 72)
function iconSvg(m, { size, shape = 'square', scale = 1, mono = null, id = 'i' }) {
  const fg = mono ? m.fg.replace(/#[0-9A-F]{6}\b/gi, mono.fg) : m.fg;
  const defs = m.defs.replace(/id="bg"/, `id="bg${id}"`);
  const bg = mono ? `<rect width="108" height="108" fill="${mono.bg}"/>` : m.bg.replace('url(#bg)', `url(#bg${id})`);
  const clip = shape === 'rounded' ? `<clipPath id="c${id}"><rect width="108" height="108" rx="24"/></clipPath>`
    : shape === 'circle' ? `<clipPath id="c${id}"><circle cx="54" cy="54" r="54"/></clipPath>` : '';
  const body = `${shape === 'fg' ? '' : bg}<g transform="translate(54 54) scale(${scale}) translate(-54 -54)">${fg}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 108 108" style="display:block">${defs.replace('</defs>', clip + '</defs>')}${clip ? `<g clip-path="url(#c${id})">${body}</g>` : body}</svg>`;
}

// ---------- Edge headless via DevTools Protocol ----------
async function openBrowser() {
  const exe = process.env.EDGE || ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
    .find((p) => existsSync(p));
  if (!exe) throw new Error('Edge non trovato: imposta la variabile EDGE con il percorso di un browser Chromium');
  const profile = mkdtempSync(join(tmpdir(), 'treed-icons-'));
  const proc = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch {}
  }
  if (!port) throw new Error('Edge headless non risponde');
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pending = new Map();
  ws.onmessage = (e) => { const msg = JSON.parse(e.data); if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const send = (method, params = {}) => new Promise((r, j) => {
    const id = ++seq; pending.set(id, (msg) => (msg.error ? j(new Error(`${method}: ${msg.error.message}`)) : r(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Page.enable');
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  const { frameTree } = await send('Page.getFrameTree');
  return {
    async shot(html, width, height, file, fit = false) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await send('Page.setDocumentContent', { frameId: frameTree.frame.id, html: `<!DOCTYPE html><html><head><style>html,body{margin:0;background:transparent}</style></head><body>${html}</body></html>` });
      await send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))', awaitPromise: true });
      if (fit) { // ritaglia sulla dimensione reale del contenuto
        const { result } = await send('Runtime.evaluate', { expression: 'JSON.stringify([document.body.firstElementChild.scrollWidth, document.body.firstElementChild.scrollHeight])', returnByValue: true });
        [width, height] = JSON.parse(result.value);
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      }
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 } });
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
    async close() {
      ws.close(); proc.kill();
      await new Promise((r) => setTimeout(r, 300));
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
    },
  };
}

// ---------- anteprima di confronto ----------
function previewHtml() {
  const ms = Object.fromEntries(VARIANTS.map((v) => [v, loadMaster(v)]));
  const label = { a: 'A · isoipse + vetta', b: 'B · isoipse + segnaposto', c: 'C · isoipse + sentiero' };
  const col = (inner) => `<div style="display:flex;gap:48px;align-items:center">${inner}</div>`;
  const big = col(VARIANTS.map((v) => `<div><div style="font:600 22px system-ui;color:#0f172a;margin-bottom:10px">${label[v]}</div>${iconSvg(ms[v], { size: 512, shape: 'rounded', scale: 1.4, id: 'big' + v })}</div>`).join(''));
  const small = col(VARIANTS.map((v) => `<div style="width:512px;display:flex;gap:20px;align-items:center;font:15px system-ui;color:#334155">
      ${iconSvg(ms[v], { size: 48, shape: 'circle', scale: 1.5, id: 's1' + v })}${iconSvg(ms[v], { size: 48, shape: 'rounded', scale: 1.4, id: 's2' + v })}
      ${iconSvg(ms[v], { size: 32, shape: 'rounded', scale: 1.45, id: 's3' + v })}${iconSvg(ms[v], { size: 16, shape: 'rounded', scale: 1.45, id: 's4' + v })}<span>48 · 48 · 32 · 16 px</span></div>`).join(''));
  const app = (svg, name) => `<div style="display:flex;flex-direction:column;align-items:center;gap:8px;width:110px;font:14px system-ui;color:#fff">${svg}<span>${name}</span></div>`;
  const dummy = (c) => `<div style="width:72px;height:72px;border-radius:50%;background:${c}"></div>`;
  const home = (mono) => `<div style="flex:1;padding:36px 28px;border-radius:28px;background:${mono ? 'linear-gradient(160deg,#334155,#1e293b)' : 'linear-gradient(160deg,#4c1d95,#be185d 60%,#f59e0b)'};display:flex;flex-wrap:wrap;gap:26px 6px;justify-content:space-around">
      <div style="width:100%;font:600 16px system-ui;color:#fff;opacity:.85">${mono ? 'Android 13+ · icone a tema (monocromatica)' : 'Schermata home Android · maschera circolare'}</div>
      ${VARIANTS.map((v) => app(iconSvg(ms[v], { size: 72, shape: 'circle', scale: 1.5, id: (mono ? 'm' : 'h') + v, mono: mono ? { bg: '#D3E8CE', fg: '#1F3A1C' } : null }), 'TreeD ' + v.toUpperCase())).join('')}
      ${app(dummy(mono ? '#D3E8CE' : '#e2e8f0'), 'Meteo')}${app(dummy(mono ? '#D3E8CE' : '#22c55e'), 'Telefono')}</div>`;
  return `<div style="padding:40px;background:#f1f5f9;display:flex;flex-direction:column;gap:36px;width:1648px">
    ${big}${small}<div style="display:flex;gap:32px">${home(false)}${home(true)}</div></div>`;
}

// griglia di confronto: una riga per concetto (tutte le palette a 300 px) + 48 px e maschera circolare + monocromatica
function compareHtml(prefixes) {
  const files = readdirSync(iconsDir).filter((n) => n.endsWith('.svg')).map((n) => n.slice(0, -4));
  const rows = prefixes.map((pre) => {
    const names = files.filter((n) => n.startsWith(pre)).sort();
    const ms = names.map((n) => [n, loadMaster(n)]);
    const tiles = ms.map(([n, mm]) => `<div><div style="font:600 20px system-ui;color:#0f172a;margin-bottom:8px">${n.replace(/^tree-/, '')}</div>${iconSvg(mm, { size: 300, shape: 'rounded', scale: 1.4, id: 't' + n })}</div>`).join('');
    const [n0, m0] = ms[0];
    const small = `<div style="display:flex;flex-direction:column;gap:18px;padding:24px;border-radius:24px;background:linear-gradient(160deg,#4c1d95,#be185d 60%,#f59e0b);font:13px system-ui;color:#fff">
      <div style="display:flex;gap:14px;align-items:center">${ms.map(([n, mm]) => iconSvg(mm, { size: 48, shape: 'circle', scale: 1.5, id: 's' + n })).join('')}<span>48 px</span></div>
      <div style="display:flex;gap:14px;align-items:center">${iconSvg(m0, { size: 72, shape: 'circle', scale: 1.5, id: 'c' + n0 })}${iconSvg(m0, { size: 72, shape: 'circle', scale: 1.5, id: 'm' + n0, mono: { bg: '#D3E8CE', fg: '#1F3A1C' } })}<span>home (${n0.replace(/^tree-/, '')})<br>e icona a tema</span></div></div>`;
    return `<div style="display:flex;gap:28px;align-items:flex-end">${tiles}${small}</div>`;
  });
  return `<div style="padding:32px;background:#f1f5f9;display:flex;flex-direction:column;gap:28px;width:max-content">${rows.join('')}</div>`;
}

// ---------- main ----------
const m = loadMaster(variant);
const browser = await openBrowser();
try {
  if (write) {
    writeAndroidVectors(m);
    const res = join(root, 'android', 'app', 'src', 'main', 'res');
    const dens = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
    for (const [d, k] of Object.entries(dens)) {
      const s = 48 * k, f = 108 * k;
      await browser.shot(iconSvg(m, { size: s, shape: 'rounded', scale: 1.4 }), s, s, join(res, `mipmap-${d}`, 'ic_launcher.png'));
      await browser.shot(iconSvg(m, { size: s, shape: 'circle', scale: 1.5 }), s, s, join(res, `mipmap-${d}`, 'ic_launcher_round.png'));
      await browser.shot(iconSvg(m, { size: f, shape: 'fg' }), f, f, join(res, `mipmap-${d}`, 'ic_launcher_foreground.png'));
    }
    const pub = join(root, 'public', 'icons');
    // "any": quadrato pieno (iOS e i launcher arrotondano da soli); maskable: disegno entro la zona sicura (cerchio 80%)
    await browser.shot(iconSvg(m, { size: 180, scale: 1.4 }), 180, 180, join(pub, 'apple-touch-icon.png'));
    await browser.shot(iconSvg(m, { size: 192, scale: 1.4 }), 192, 192, join(pub, 'icon-192.png'));
    await browser.shot(iconSvg(m, { size: 512, scale: 1.4 }), 512, 512, join(pub, 'icon-512.png'));
    await browser.shot(iconSvg(m, { size: 512, scale: 1.3 }), 512, 512, join(pub, 'icon-maskable-512.png'));
    await browser.shot(iconSvg(m, { size: 64, shape: 'rounded', scale: 1.45 }), 64, 64, join(pub, 'favicon.png'));
    console.log(`Icone generate dalla variante ${variant.toUpperCase()}.`);
  }
  if (preview) {
    const prefixes = compare ? compare.split(',') : null;
    if (prefixes) await browser.shot(compareHtml(prefixes), 2400, 2400, preview, true);
    else await browser.shot(previewHtml(), 1728, 970, preview);
    console.log(`Anteprima: ${preview}`);
  }
} finally {
  await browser.close();
}
