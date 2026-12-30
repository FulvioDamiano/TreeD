# TreeD – Roadmap

Stato al 30 dicembre 2026 (v0.6.0): registrazione GPS in background con pausa automatica, import GPX/FIT/TCX (Garmin, "Apri con"),
diario con statistiche, modifica traccia, account Google con sincronizzazione, mappe offline,
**navigatore** (pianificazione sui sentieri, ricerca luoghi, avviso fuori percorso), **foto sulla traccia**, **amici in gita** (posizione condivisa in gruppo), profilo con foto, web app per iPhone.
v0.6.0: **attività** trekking/sci/bici, **anelli automatici**, **foto della galleria** proposte per orario, rifugi, meteo/tramonto, **pericolo valanghe** (zone colorate), **Segui la mia gita**, classifica sci, **Sfide con gli amici**, video semplificato con musica, tema chiaro/scuro automatico, nuova icona.
- Compilare e installare per prova: `powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1`
- Preparare la cartella da condividere (APK + web app + istruzioni): `powershell -ExecutionPolicy Bypass -File scripts\package.ps1` → `condividi\`
- Pubblicare la web app: `npx firebase-tools deploy --only hosting` → https://treed-b89bc.web.app

---

## Nuove funzioni richieste

### 1. Foto geolocalizzate nel percorso — ✅ fatto il 7/12 (v0.3.0)
**Com'è stato fatto:** nella scheda della traccia, striscia di foto con "＋ Foto" (scelta multipla).
Posizione: GPS della foto se vicino alla traccia (<1,5 km), altrimenti **ora di scatto** confrontata con
gli orari della traccia (±20 min), altrimenti "da posizionare" a mano (📍 Posiziona → tocca la traccia).
Foto ridotte a 1600 px in IndexedDB, **solo sul dispositivo** (non sincronizzate: Firebase Storage
richiede il piano a pagamento). Segnaposti con miniatura sulla mappa, visore con scorrimento,
condividi, togli. Nell'anteprima 3D e nel video la telecamera si ferma 3,2 s su ogni foto (max 15).
Da valutare: sincronizzazione delle foto; proposta automatica delle foto della galleria (serve codice nativo).

*Richiesta originale:*
- **Cosa:** aggiungere a un percorso le foto scattate durante l'escursione e vederle sulla mappa, nella scheda e nel video.
- **Come:**
  - Scelta di più foto dalla galleria.
  - La posizione si legge dai dati GPS della foto (dati EXIF, libreria `exifr`). Se la foto non ha il GPS, si posiziona in base all'ora di scatto confrontata con i tempi della traccia.
  - Sulla mappa: segnaposto con miniatura; toccandolo si apre la foto.
  - Nel video: al passaggio sul punto, la telecamera rallenta e la foto appare a tutto schermo per 2–3 secondi.
  - Le foto vanno copiate e ridimensionate nell'archivio dell'app (in IndexedDB o nel Filesystem).
- **Rischio da verificare per primo:** da Android 10 il sistema **toglie le coordinate GPS** dalle foto lette tramite il selettore file della WebView, se l'app non ha il permesso `ACCESS_MEDIA_LOCATION` e non legge il file originale (`MediaStore.setRequireOriginal`). Probabilmente serve un piccolo plugin nativo, oppure un plugin esistente da valutare.
- **In più:** proporre in automatico le foto della galleria scattate tra inizio e fine della registrazione (richiede una query MediaStore nativa).

### 2. Accorciare il percorso (registrazione dimenticata accesa)
- **Cosa:** tagliare l'inizio e/o la fine della traccia.
- **Come:**
  - Due cursori (inizio e fine) sul profilo altimetrico, con anteprima sulla mappa: la parte esclusa appare in grigio. Si mostrano ora e distanza dei punti di taglio.
  - Le statistiche si ricalcolano dopo il taglio.
  - Si conserva la traccia originale per poter annullare.
  - Bonus: riconoscere da solo una "coda" lunga da fermo (ad esempio più di 15 minuti in meno di 50 m) e proporre il taglio.

### 3. Scheda del percorso scaricabile
- **Cosa:** un riepilogo di una pagina da salvare o condividere.
- **Contenuto:** titolo, data, mappa della traccia, profilo altimetrico, statistiche (distanza, dislivello +/−, quota minima e massima, tempo totale e in movimento) e alcune foto, se presenti.
- **Formato:** immagine PNG (facile da mandare su WhatsApp) e/o PDF (con `jsPDF`). L'immagine della mappa si cattura dal canvas della mappa.

### 4. Titolo (e descrizione) — ✅ fatto l'8/12
- Il nome del percorso è modificabile (✎) e viene chiesto quando termini la registrazione.
- Nel diario ogni voce ha anche le **note**. Se rinomini la traccia, cambia anche il nome nel diario, a meno che tu non l'abbia già modificato lì.
- Eventuali aggiunte future: titolo del video separato, titolo scelto all'avvio della registrazione.

### 5. Diario delle escursioni con statistiche — ✅ fatto l'8/12
- Scheda **Diario**:
  - filtri per periodo (tutto, quest'anno, ultimi 30 giorni, ultimi 12 mesi, singoli anni, intervallo di date) e ricerca per nome o note;
  - totali;
  - elenco delle voci; toccandone una la modifichi.
- **Ogni voce contiene:** nome, data, km, dislivello, **quota massima**, tempo in cammino e note.
- **Da dove arrivano le voci:**
  - si creano in automatico quando salvi o importi un percorso;
  - si possono aggiungere a mano;
  - se elimini la traccia, la voce resta nel diario.
- **Tempo in cammino:** si calcola dalla traccia escludendo i tratti con velocità media inferiore a 1 km/h su finestre di 30 secondi.
- **Pagina Statistiche:**
  - gli stessi filtri;
  - totali e medie;
  - grafico per mese, o per anno se il periodo supera i 24 mesi, con scelta tra km, dislivello, ore e uscite; toccando una barra si vede il valore;
  - record.
- **Esportazione:** CSV con separatore ";" e virgola decimale, si apre bene in Excel.
- Nota: le voci "[TEST] …" sono di prova e vanno eliminate.

---

## Già in lista da prima
- [x] **Icona dell'app:** un abete bianco con montagne e sentiero azzurro su sfondo blu→verde (vettoriale, in `android/app/src/main/res/drawable/ic_treed_*.xml`).
- [ ] **Pianificazione dei percorsi sui sentieri:** si toccano i punti sulla mappa, il percorso viene calcolato con OpenRouteService (profilo `foot-hiking`) e si esporta il GPX.
- [ ] **Video più leggero per WhatsApp:** oggi circa 36 MB per 30 secondi. Proposta: qualità media o 720p come opzione.
- [ ] **Prova di una registrazione reale all'aperto**, controllando anche le impostazioni della batteria dello Xiaomi.

## Registrazione in background: da verificare e rinforzare
È già prevista dal codice ma **non è ancora stata provata sul campo**.
- **Cosa c'è già:**
  - un servizio in primo piano di Android con notifica fissa (plugin `background-geolocation`), con `useLegacyBridge` per evitare il blocco dopo 5 minuti;
  - il salvataggio dei punti ogni 10 secondi, per recuperare la registrazione se l'app viene chiusa.
- **Da fare:**
  - [ ] **Test con schermo spento** per almeno 30–60 minuti, controllando che non ci siano buchi nella traccia. Prima a piedi vicino a casa, poi in montagna.
  - [ ] **Batteria:** all'avvio della prima registrazione, chiedere di escludere l'app dall'ottimizzazione della batteria (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`). Su Xiaomi/HyperOS, spiegare come attivare "Nessuna restrizione" e "Avvio automatico", con un collegamento diretto alle impostazioni.
  - [ ] **Se il sistema chiude l'app,** oggi la registrazione si interrompe e alla riapertura si può solo riprendere: il tratto intermedio va perso. Soluzione più robusta: far scrivere i punti direttamente dal servizio nativo su file, indipendentemente dalla WebView. Serve una piccola modifica nativa al plugin, oppure un plugin dedicato.
  - [ ] **Mentre si registra,** ridurre il consumo: niente ridisegno della mappa a schermo spento, aggiornamento delle statistiche solo quando l'app è visibile.
  - [ ] **Creazione del video:** oggi **non** funziona in background (si ferma a schermo spento). Valutare di tenere lo schermo acceso durante la creazione (plugin keep-awake), oppure di avvisare chiaramente l'utente.

## Ordine proposto
1. ~~Diario (n. 5) e titolo/descrizione (n. 4)~~ ✅
2. Accorciare il percorso (n. 2). **← prossimo**
3. Scheda scaricabile (n. 3).
4. Foto (n. 1): è la più complessa per via del permesso sulla posizione delle foto.
5. Pianificazione dei tour e navigatore (n. 7).
6. Account Google e sincronizzazione (n. 6). Conviene farla dopo che il formato dei dati (diario, foto) è stabile.
7. Versione iPhone (n. 8), quando hai accesso a un Mac o a un servizio cloud.

---

## Richieste aggiunte l'8 dicembre

### 6. Account (es. con Google) e sincronizzazione tra dispositivi
- **Obiettivo:** accedere con Google e ritrovare percorsi, foto, diario e impostazioni su un altro telefono o tablet (e su iPhone).
- **Come:** serve un servizio online che conservi i dati. Opzioni gratuite per uso personale:
  - **Firebase** (Google): accesso con Google già pronto, database Firestore, spazio per le foto. Il piano gratuito basta per una persona.
  - **Supabase**: alternativa open source con piano gratuito.
- **Funzionamento:** l'app resta "prima locale". Si registra e si consulta anche senza rete, poi sincronizza quando c'è connessione (con un campo `updatedAt` per decidere quale versione tenere in caso di conflitto).
- **Da decidere:** se i dati devono restare solo tuoi o se un giorno vorrai condividere percorsi con altre persone, perché cambia come si imposta la sicurezza.

### 7. Pianificazione dei tour con navigatore — ✅ fatto il 7/12 (v0.2.0)
**Com'è stato fatto:** scheda **Naviga**. Calcolo sui sentieri con **BRouter** (brouter.de, profilo
`hiking-mountain`, senza chiave); senza rete il tratto è in linea retta con le quote dal terreno scaricato.
Tempo stimato con la regola DIN 33466/CAI. Tappe: tocca per aggiungere, tocca una tappa per toglierla,
Anello, Inverti. Percorsi salvati (sincronizzati col cloud), export GPX, import GPX da seguire,
"🧭 Segui" da una traccia registrata, "⬇ Offline" scarica la zona del percorso.
In navigazione: riquadro con km e salita che mancano, orario di arrivo, barra di avanzamento;
fuori percorso (>50 m) vibrazione + suono + notifica (Android a schermo spento se si registra).
**v0.3.0:** ricerca luoghi per nome (Photon/OpenStreetMap: rifugi, cime, passi, paesi, coordinate)
con "Vai qui" dalla tua posizione; elenco tappe con ✕; trascinare una tappa la sposta, trascinare la
linea inserisce una tappa; "↶ Annulla" vero (annulla qualsiasi modifica); "📍 Qui" aggiunge la tua posizione.
Indicazioni ai bivi: non servono (deciso il 7/12). Manca la prova sul campo.

*Richiesta originale:*
- **Pianificazione:**
  - Tocchi i punti sulla mappa e il percorso viene calcolato **sui sentieri** con OpenRouteService (profilo `foot-hiking`, chiave gratuita), oppure con BRouter.
  - Vedi distanza, dislivello, profilo e **tempo stimato** (regola CAI/Munter: circa 4 km/h in piano, +1 h ogni 400 m di salita, ecc.).
  - I tour pianificati si salvano e si esportano in GPX. Si possono anche importare GPX da altri come "tour da seguire".
- **Navigatore:**
  - Durante la registrazione si vede il tour da seguire sulla mappa, insieme alla posizione attuale.
  - Indicazioni: distanza e dislivello mancanti, tempo stimato all'arrivo, prossimo bivio.
  - **Avviso fuori percorso:** vibrazione e notifica se ti allontani più di 50 m circa dal tracciato. Deve funzionare anche a schermo spento, quindi va fatto nel servizio in background.
  - Mappe **offline** per le zone senza campo: si scaricano in anticipo le tile della zona del tour. Attenzione: va fatto rispettando le condizioni d'uso dei fornitori di mappe.
- Sostituisce la voce "Pianificazione dei percorsi sui sentieri" più sopra.

### 8. Versione iPhone
- **Decisione dell'8/12:** per regalarla a una sola persona si fa una **web app** (PWA), pubblicata gratis su Netlify o GitHub Pages, senza pagare 99 €/anno. Su iPhone si apre da Safari e si aggiunge alla schermata Home.
- **Limite:** una web app su iPhone **non registra a schermo spento**. Si può registrare tenendo lo schermo acceso (Wake Lock API), oppure registrare con un'altra app gratuita e importare il GPX. Funzionano 3D, video, diario e statistiche.
- **Da fare:**
  - manifest e service worker, icone iOS;
  - sostituire i plugin nativi con le funzioni del browser: GPS → `navigator.geolocation`, condivisione → Web Share API, file → download;
  - verificare che la creazione del video funzioni in Safari.
- I dati restano nel browser del telefono: quando avremo l'account (n. 6) si potranno sincronizzare.
- In alternativa, app nativa: vedi i passi in [Come averla su iPhone](#come-averla-su-iphone). I 99 € sono un **abbonamento annuale**, non un acquisto una tantum: se smetti di pagare, l'app viene tolta dallo store.

## Come averla su iPhone
1. **Serve un Mac** (anche un Mac mini usato) con **Xcode**, gratuito. Apple non permette di compilare app per iPhone da Windows. In alternativa ci sono servizi che compilano su Mac nel cloud, come Codemagic o Ionic Appflow, con piani gratuiti limitati.
2. **Account sviluppatore Apple:**
   - Gratuito: l'app si installa sul tuo iPhone via cavo, ma scade ogni **7 giorni** e va reinstallata.
   - A pagamento (99 €/anno): l'app dura un anno e si può distribuire con **TestFlight** ad amici, fino a 10.000 tester, o pubblicare sull'App Store.
3. **Sul Mac**, nel progetto: `npm install`, `npx cap add ios`, `npx cap sync ios`, `npx cap open ios`. In Xcode si sceglie il proprio "Team" e si avvia sull'iPhone collegato.
4. **Configurazione iOS specifica** (da fare insieme):
   - testi dei permessi di posizione in `Info.plist` (`NSLocationWhenInUseUsageDescription`, `NSLocationAlwaysAndWhenInUseUsageDescription`);
   - `UIBackgroundModes` → `location`, per registrare a schermo spento;
   - permesso per leggere le foto della galleria;
   - icona in formato iOS.
5. **Da verificare su iPhone:** la creazione del video (WebCodecs/H.264 è supportato su iOS recenti) e la registrazione in background (iOS è più severo di Android).

### 9. Mappe offline con sezione dedicata — ✅ fatto (scheda **Offline**)
Mappa "Escursionistica" vettoriale OpenFreeMap (scaricabile) + rilievo AWS Terrarium; verificata
offline sia su Android sia nella web app.

*Richiesta originale:*
- **Scaricare una zona:** si scarica la mappa di una zona (es. il rettangolo di un tour pianificato, oppure "quello che vedo sullo schermo") per usarla senza campo, con la scelta del livello di dettaglio e una stima della dimensione prima di scaricare.
- **Sezione "Mappe offline"** (dal menu Mappa o da Info):
  - elenco delle zone scaricate, con nome, data, dimensione e anteprima sulla mappa;
  - possibilità di **rinominare, aggiornare o eliminare** ogni zona;
  - spazio totale occupato.
- **Archiviazione:** le tile si salvano sul telefono (IndexedDB o Filesystem); la mappa le legge tramite un protocollo personalizzato di MapLibre (`addProtocol`) quando manca la rete.
- **Attenzione alle condizioni d'uso:**
  - OpenTopoMap e i server di OSM vietano gli scaricamenti massivi;
  - per l'offline serve una fonte che lo permetta, ad esempio MapTiler (piano gratuito con chiave) o file MBTiles/PMTiles preparati in anticipo.
  - Il rilievo 3D (AWS Terrarium) è open data e si può scaricare.

### 10. Amici in gita (posizione condivisa) — ✅ fatto l'8/12 (v0.4.0)
- Pulsante **👥 Amici** in alto: si crea un gruppo per ogni gita (codice di 6 caratteri da mandare su WhatsApp)
  oppure si entra con un codice. Serve l'accesso con Google.
- "📡 Condividi la mia posizione": per **8 ore**, poi si spegne da sola. Posizione inviata ogni ~60 s
  o quando ci si sposta di 25 m, più una conferma ogni 2 minuti da fermi.
- Gli altri compaiono sulla mappa con foto e nome, si aggiornano da soli (Firestore in tempo reale);
  grigi dopo 10 minuti senza aggiornamenti. Elenco con "x min fa · a 1,2 km da te".
- Android: con la condivisione attiva il GPS continua a schermo spento (notifica "TreeD condivide la tua posizione").
  iPhone (web app): solo con app aperta e schermo acceso.
- **Profilo** (tocca l'avatar in alto): nome e foto visti dagli amici, salvati nell'account.
- Regole Firestore in `firestore.rules` (vanno pubblicate: `npx firebase-tools deploy --only firestore:rules`).
- Info e crediti spostati nel menu "Mappa ▾".
- Provato sul PC con gli emulatori Firebase (due utenti). Da provare sul campo.

## Account Google — ✅ funzionante
- Android: accesso nativo (SHA-1 della chiave di debug registrato in Firebase). L'APK per gli amici è firmato con la stessa chiave.
- Web: popup, oppure reindirizzamento sull'iPhone aggiunto alla Home. Pubblicata su Firebase Hosting usa il proprio dominio per l'accesso (necessario per Safari).
- Se si pubblica altrove (es. Netlify) aggiungere il dominio in Firebase → Authentication → Domini autorizzati.

### 11. Attività e sci — ✅ fatto l'8/12 (v0.5.0)
- Attività per traccia: trekking, sci, bici (indovinata all'import, modificabile); filtri e statistiche nel diario.
- Sci: impianti riconosciuti dalla quota GPS (salita ≥ 40 m a ≥ 0,3 m/s), discese, dislivello sciato, velocità massima.
- Layer piste (OpenSnowMap), MTB (Waymarked Trails) e "❄️ Look invernale" (color-relief sul DEM + hillshade freddo).
- Video sci/bici: impianti veloci e grigi, traccia colorata per velocità con legenda.
- Condivisione amici indipendente dalla registrazione.
