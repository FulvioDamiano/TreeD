// Aggiorna il build.gradle del plugin background-geolocation per AGP 9 / Capacitor 9.
// Idempotente: eseguito automaticamente dopo `npm install` (postinstall).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const f = 'node_modules/@capacitor-community/background-geolocation/android/build.gradle';
if (existsSync(f)) {
  let s = readFileSync(f, 'utf8');
  const before = s;
  s = s.replace("getDefaultProguardFile('proguard-android.txt')", "getDefaultProguardFile('proguard-android-optimize.txt')");
  if (!s.includes('compileOptions')) {
    s = s.replace(/lintOptions \{\s*abortOnError false\s*\}/,
      'compileOptions {\n        sourceCompatibility JavaVersion.VERSION_21\n        targetCompatibility JavaVersion.VERSION_21\n    }\n    lint {\n        abortOnError = false\n    }');
  }
  if (s !== before) { writeFileSync(f, s); console.log('fix-plugins: patched background-geolocation'); }
}
