import { defineConfig } from 'vite';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Plugin } from 'vite';
const pkg = JSON.parse(readFileSync('./package.json', 'utf8'));

/** Scrive nel service worker l'elenco dei file da precaricare e una versione di cache derivata dagli hash:
 *  così anche i pezzi caricati al bisogno (video, foto) funzionano offline e ogni deploy aggiorna la cache. */
function swPrecache(): Plugin {
  let outDir = 'dist';
  let files: string[] = [];
  return {
    name: 'treed-sw-precache',
    apply: 'build',
    configResolved(c) { outDir = c.build.outDir; },
    generateBundle(_o, bundle) { files = Object.keys(bundle).filter((f) => f.startsWith('assets/') && !f.endsWith('.map')).sort(); },
    writeBundle() {
      const p = join(outDir, 'sw.js');
      const ver = createHash('sha1').update(files.join('|')).digest('hex').slice(0, 10);
      const src = readFileSync(p, 'utf8')
        .replace("const CACHE = 'treed-app-dev';", `const CACHE = 'treed-${ver}';`)
        .replace('const PRECACHE = [];', `const PRECACHE = ${JSON.stringify(files.map((f) => './' + f))};`);
      writeFileSync(p, src);
    },
  };
}

export default defineConfig({
  plugins: [swPrecache()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  base: './',
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      // segui.html: pagina pubblica "Segui la mia gita" (per chi non ha l'app)
      input: { main: 'index.html', segui: 'segui.html' },
      output: {
        // il server locale di Capacitor non conosce il MIME di .mjs: il worker MapLibre esce come .js
        assetFileNames: (info) =>
          (info.names?.[0] ?? '').endsWith('.mjs') ? 'assets/[name]-[hash].js' : 'assets/[name]-[hash][extname]',
      },
    },
  },
});
