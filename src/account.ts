// Account con Google (Firebase Authentication).
// Su Android l'accesso avviene con la finestra nativa di Google (plugin), poi la
// credenziale viene passata all'SDK web di Firebase, che usiamo per Firestore.
import { Capacitor } from '@capacitor/core';
import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  GoogleAuthProvider, browserLocalPersistence, browserPopupRedirectResolver, getRedirectResult, indexedDBLocalPersistence,
  initializeAuth, onAuthStateChanged, signInWithCredential, signInWithPopup, signInWithRedirect, signOut as fbSignOut,
  type Auth, type User,
} from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
import { connectAuthEmulator } from 'firebase/auth';
import { firebaseConfig } from './firebaseConfig';

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;

export const accountAvailable = () => firebaseConfig != null;

const native = Capacitor.isNativePlatform();
/** Pubblicata su Firebase Hosting: l'accesso passa dallo stesso dominio (necessario per Safari/iPhone). */
const onFirebaseHosting = /\.(web\.app|firebaseapp\.com)$/.test(location.hostname);
const iosStandalone = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) && ((navigator as any).standalone || matchMedia('(display-mode: standalone)').matches);

function init() {
  if (app || !firebaseConfig) return;
  const emu = !native && new URLSearchParams(location.search).has('emu');
  app = initializeApp(emu ? { ...firebaseConfig, projectId: 'demo-treed' } : !native && onFirebaseHosting ? { ...firebaseConfig, authDomain: location.hostname } : firebaseConfig);
  // initializeAuth (non getAuth): nella WebView di Capacitor il resolver dei popup non serve (accesso nativo)
  auth = initializeAuth(app, {
    persistence: [indexedDBLocalPersistence, browserLocalPersistence],
    ...(native ? {} : { popupRedirectResolver: browserPopupRedirectResolver }),
  });
  if (!native) getRedirectResult(auth).catch((e) => console.warn('accesso', e));
  db = getFirestore(app);
  // solo per le prove sul PC: emulatori locali di Firebase (indirizzo con ?emu)
  if (emu) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
    (window as any).__emuSignIn = (sub: string, name: string) =>
      signInWithCredential(auth!, GoogleAuthProvider.credential(JSON.stringify({ sub, email: `${sub}@example.com`, name, email_verified: true })));
  }
}

export function firestore(): Firestore | null {
  init();
  return db;
}

export function currentUser(): User | null {
  init();
  return auth?.currentUser ?? null;
}

export function onUser(cb: (u: User | null) => void): () => void {
  init();
  if (!auth) { cb(null); return () => {}; }
  return onAuthStateChanged(auth, cb);
}

export async function signInWithGoogle(): Promise<User> {
  init();
  if (!auth) throw new Error('Account non configurato');
  if (Capacitor.isNativePlatform()) {
    const { FirebaseAuthentication } = await import('@capacitor-firebase/authentication');
    const res = await FirebaseAuthentication.signInWithGoogle();
    const idToken = res.credential?.idToken;
    if (!idToken) throw new Error('Accesso annullato');
    const cred = GoogleAuthProvider.credential(idToken, res.credential?.accessToken);
    return (await signInWithCredential(auth, cred)).user;
  }
  const provider = new GoogleAuthProvider();
  try {
    // app aggiunta alla Home su iPhone: i popup non funzionano, si usa il reindirizzamento
    if (iosStandalone()) { await signInWithRedirect(auth, provider); return new Promise(() => {}); }
    try {
      return (await signInWithPopup(auth, provider)).user;
    } catch (e: any) {
      if (e?.code !== 'auth/popup-blocked' && e?.code !== 'auth/operation-not-supported-in-this-environment') throw e;
      await signInWithRedirect(auth, provider);
      return new Promise(() => {});
    }
  } catch (e: any) {
    if (e?.code === 'auth/unauthorized-domain') throw new Error(`il sito ${location.hostname} non è autorizzato in Firebase (Authentication → Impostazioni → Domini autorizzati)`);
    if (e?.code === 'auth/popup-closed-by-user' || e?.code === 'auth/cancelled-popup-request') throw new Error('accesso annullato');
    throw e;
  }
}

export async function signOut() {
  init();
  if (Capacitor.isNativePlatform()) {
    const { FirebaseAuthentication } = await import('@capacitor-firebase/authentication');
    await FirebaseAuthentication.signOut().catch(() => {});
  }
  if (auth) await fbSignOut(auth);
}
