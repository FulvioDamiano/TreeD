// Plugin GPS di Capacitor registrato a mano: l'entry ufficiale registra anche un
// custom element "location-button" (~570 kB) che TreeD non usa.
import { registerPlugin } from '@capacitor/core';
import type { GeolocationPlugin } from '@capacitor/geolocation/dist/esm/definitions';

export const Geolocation = registerPlugin<GeolocationPlugin>('Geolocation', {
  web: () => import('@capacitor/geolocation/dist/esm/web.js').then((m) => new m.GeolocationWeb()),
});
