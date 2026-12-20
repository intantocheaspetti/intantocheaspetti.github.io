# Intanto che aspetti

Il sito: una foto e un testo per pezzo. Questo archivio contiene i pezzi, il programma che li trasforma in pagine e il sito finito.

## Le cartelle

- `pezzi/` – i pezzi, due file ciascuno: `42.jpg` e `42.txt`.
- `pagine/` – le pagine fisse modificabili da /scrivi: `privacy.txt` e `segui.txt`. Riga 1 il titolo, riga 2 vuota, poi il testo, scritto come nei pezzi. La data "Aggiornata a…" della privacy la mette il programma da solo; in "segui" una riga con il solo indirizzo del feed riceve accanto [ COPIA ].
- `files/` – file da scaricare (PDF e simili): vanno online così come sono, all'indirizzo del sito più `/files/nome.pdf`.
- `sito/` – il sito finito, quello che va online. Lo scrive il programma: non si tocca a mano.
- `strumenti/costruisci.py` – il programma.
- `strumenti/base/` – stile, script, caratteri e grafiche, copiati nel sito così come sono.
- `impostazioni.json` – nome del sito, email, indirizzo, dominio, nome dell'archivio su GitHub (per /scrivi). Facoltativa la voce "bozze", il nome dell'archivio privato delle bozze: se manca è `account/bozze`.
- `chiave.json` – la chiave di GitHub per /scrivi, cifrata con la password. La crea /scrivi alla prima configurazione.
- `.github/workflows/costruisci.yml` – le istruzioni per GitHub: a ogni caricamento costruisce e pubblica.

## Un pezzo nuovo

Due file con lo stesso numero, caricati insieme in `pezzi/`.

La foto: JPG quadrato, la copia per il web (fino a 2000 px di lato basta e avanza), senza dati personali: posizione, autore, modello della macchina. Il file in `pezzi/` è pubblico così com'è: sul sito esce ripulito, nell'archivio no. Da /scrivi i dati si tolgono da soli.

Il testo, in UTF-8:

```
Titolo
Testo alternativo: cosa si vede nella foto, senza raccontare la storia.

Primo paragrafo.
Una riga sotto, attaccata al paragrafo (per le battute di dialogo).

Secondo paragrafo, con un [link](https://esempio.it) e una parola in *corsivo* se servono.
```

Riga 1 il titolo, riga 2 il testo alternativo, riga 3 vuota, poi il testo. Una riga vuota fa un paragrafo nuovo; un solo a capo resta nel paragrafo. Il corsivo si scrive tra asterischi; un asterisco da solo resta un asterisco.

Un link si scrive `[parole](https://indirizzo)`: sul sito si vedono le parole, sottolineate con una riga gialla. Per un indirizzo email: `[parole](mailto:nome@esempio.it)`, e sul sito le parole sono gialle.

Un link a un file della cartella `files/` si scrive `[parole](files/nome.pdf)`: funziona sul dominio, su github.io e nelle copie.

Gli stili: `*corsivo*`, `**grassetto**`, `~~barrato~~`, `==evidenziato==` (tratto giallo leggero), `__sottolineato__`. Nell'editor si vedono già come sul sito, con i segni in grigio, e ci sono i tasti rapidi (Ctrl sul PC, Cmd sul Mac): I corsivo, B grassetto, Shift+X barrato, E evidenziato, U sottolineato, K link (seleziona le parole, premi Ctrl+K e incolla l'indirizzo). La legenda è anche in fondo all'elenco di /scrivi: "come si scrive", si apre con un clic.

Su GitHub il resto è automatico: in un paio di minuti il pezzo è online e diventa la home. Se qualcosa non va (manca il testo alternativo, la foto ha ancora dati personali, non è quadrata, non si chiama `42.jpg`) il programma lo scrive nel registro dell'azione, alla voce "Costruisci".

## Un file da scaricare

Per mettere online un PDF (o un altro file): su github.com apri la cartella `files/` e usa "Add file", "Upload files". La prima volta la cartella non c'è: dalla pagina principale dell'archivio fai "Add file", "Upload files" e trascina dentro una cartella `files` con il file. Dal browser GitHub accetta file fino a 25 MiB.

Il nome: solo minuscole senza accenti, numeri, trattini e punti, senza spazi (es. `gioco-regole.pdf`). Prima di caricarlo, nelle proprietà del PDF (in Acrobat: File, Proprietà) svuota il campo "Autore": il file va online così com'è, e il programma avvisa nel registro se trova un autore.

In un paio di minuti il file è online all'indirizzo del sito più `/files/gioco-regole.pdf`. Nel testo di un pezzo si collega con `[scarica il regolamento](files/gioco-regole.pdf)`. Per sostituirlo si carica un file con lo stesso nome; per toglierlo si cancella da `files/`, e il sito lo toglie da solo. Resta comunque nella storia dell'archivio, che è pubblico.

## Da /scrivi

L'indirizzo del sito più /scrivi (intantocheaspetti.com/scrivi) è l'editor: si scrive il pezzo dentro l'impaginazione vera e si pubblica da lì, dal telefono o dal PC. Sul telefono si può aggiungere alla schermata Home (Safari: Condividi, Aggiungi alla schermata Home).

- In cima a ogni pagina di /scrivi c'è il nome del sito, come sul sito: riporta al sito vero. Se lo tocchi mentre scrivi, prima salva la bozza.
- Si entra con una password, quella che Bitwarden genera e compila. La password apre la chiave di GitHub salvata cifrata in `chiave.json`; senza la password il file non serve a niente.
- Il numero del pezzo lo assegna l'editor al momento di pubblicare.
- Prima di pubblicare chiede foto, titolo, alt text e testo.
- La foto può essere di qualunque forma: entra centrata nel quadrato e con [ regola ] (nella fascia della Polaroid) la sposti, la ingrandisci o la rimpicciolisci. Accanto c'è [ cambia foto ]. Dal computer la foto si può anche trascinare nell'editor, da una cartella. Il quadrato si prepara quando pubblichi, al massimo 2048 px; i dati EXIF, posizione compresa, si tolgono sempre.
- Sotto il testo, i dettagli: la riga di stato (numero del pezzo, "modifiche non pubblicate"), le parole contate con la misura in cui cade il testo (micro fino a 40, brevissimo fino a 80, breve fino a 200, medio fino a 350, lungo fino a 500; oltre 500 la barra diventa rossa), le azioni e, per ultimo, l'alt text della foto (il testo alternativo, per chi non vede l'immagine).
- Le bozze si salvano da sole mentre scrivi, prima nel browser e, se c'è l'archivio privato delle bozze, qualche secondo dopo anche lì: così una bozza cominciata sul telefono si finisce sul PC, e non si perde se il browser cancella i suoi dati. Senza rete restano nel browser e partono appena la rete torna. Senza l'archivio delle bozze restano solo nel browser dove le scrivi. Non finiscono mai nell'archivio pubblico. [ salva ], prima di [ pubblica ], mette da parte la bozza e torna all'elenco, e dice dove è salvata.
- Se la stessa bozza cambia su due dispositivi prima che si parlino, l'editor non sceglie: tiene tutte e due le versioni, e lo dice.
- La home dell'editor mostra le bozze e i pezzi online come Polaroid, 20 alla volta con [ mostra altri ]; oltre i 20 pezzi c'è il campo per cercare un titolo o un numero. Da lì si riapre qualunque pezzo online per correggere titolo, testo, testo alternativo o sostituire la foto.
- Nell'elenco, sotto i pezzi online, la sezione "pagine": da lì si modificano la privacy e "segui", impaginate come sul sito. [ pubblica ] la carica su GitHub come un pezzo.
- [ annulla modifiche ] butta le correzioni non ancora pubblicate e riporta il pezzo com'è online. [ online ], nella barra, apre la pagina vera del pezzo. Per un pezzo nuovo, [ elimina ] accanto a [ pubblica ] butta la bozza (chiede conferma).
- Dopo una pubblicazione, una pagina che il browser aveva già visto può restare com'era fino a 10 minuti: GitHub Pages la fa tenere in cache così, e non si cambia. Basta aspettare, oppure ricaricare con Ctrl+F5.
- [ versioni ] mostra le versioni pubblicate di un pezzo; [ apri ] riporta una versione vecchia nell'editor, e se la pubblichi torna online al posto di quella attuale.
- [ nascondi ] toglie un pezzo da home, archivio e feed. Il suo numero non si riusa: l'elenco dei nascosti sta in `pezzi/ritirati.json`, e dall'elenco dell'editor si rimette online com'era. Testo e foto restano comunque nella storia dell'archivio, che è pubblico.
- Ogni pubblicazione è un solo caricamento su GitHub; in un paio di minuti il pezzo è online e l'editor lo dice.
- Ctrl+Z annulla anche gli stili e i link messi con i tasti rapidi.

Prima configurazione, una volta sola: su GitHub crea una chiave (fine-grained token) limitata all'archivio del sito e all'archivio privato delle bozze, con Contents in lettura e scrittura e Actions in lettura, poi apri /scrivi, incollala e scegli la password (almeno 16 caratteri, generata da Bitwarden). Per cambiare password o chiave c'è il pulsante in fondo all'elenco.

Password persa: non si recupera, perché non è salvata da nessuna parte (serve solo ad aprire `chiave.json`). Nella pagina d'accesso, [ password dimenticata ] apre la prima configurazione: crei su GitHub una chiave nuova, la incolli e scegli una password nuova. Poi, su GitHub, elimini la chiave vecchia. Le bozze non si perdono.

## Bozze su GitHub

L'archivio privato delle bozze, una volta sola:

1. Su GitHub, dall'account del sito: New repository, nome `bozze`, Private, con "Add a README file". Deve restare privato: le bozze sono lì in chiaro.
2. Una chiave nuova per /scrivi (Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token): Only select repositories con l'archivio del sito e `bozze`; Contents in lettura e scrittura, Actions in sola lettura; nessuna scadenza.
3. In /scrivi, in fondo all'elenco, [ cambia password o chiave ]: incolli la chiave nuova e scegli la password (anche quella di prima). Poi, su GitHub, elimini la chiave vecchia.

Da quel momento, nell'elenco di /scrivi, accanto a "bozze" c'è scritto "anche su GitHub".

L'archivio delle bozze cresce di circa una foto per pezzo (le foto restano nella sua storia anche dopo la pubblicazione): niente di cui preoccuparsi per centinaia di pezzi.

## Sul PC

Serve Python 3 (python.org). Per le foto in più misure serve anche ImageMagick (imagemagick.org); senza, il sito si costruisce lo stesso con una misura sola.

```
python3 strumenti/costruisci.py --anteprima
```

costruisce il sito e lo apre su http://localhost:8000. Su Windows il comando è `py` invece di `python3`.

```
python3 strumenti/costruisci.py --file prova
```

costruisce nella cartella `prova` una copia da aprire con un doppio clic su `index.html`, senza server.

## Mettere il sito online da zero

Serve la prima volta, o per ripartire con un archivio nuovo.

1. Su GitHub, dall'account del sito, l'archivio pubblico `intantocheaspetti.github.io`. Per ripartire: Settings, in fondo Delete this repository, poi ricrearlo con lo stesso nome.
2. Dalla pagina principale dell'archivio: Add file, Upload files, e si trascinano le cartelle e i file di questo pacchetto.
3. Caricando dal browser GitHub salta le cartelle che iniziano con un punto: il file delle istruzioni va creato a mano. Add file, Create new file, nome `.github/workflows/costruisci.yml`, e dentro si incolla il testo dello stesso file di questo pacchetto.
4. Settings, Pages, Source: "GitHub Actions".
5. Settings, Actions, General, Workflow permissions: "Read and write".
6. Actions, "Costruisci il sito": se la prima costruzione è fallita perché Pages non era ancora impostato, Re-run all jobs. Quando è verde, il sito è online (vuoto, con la Polaroid in attesa).
7. Una chiave nuova per /scrivi (quella di un archivio cancellato non vale più), poi /scrivi e la prima configurazione, come sopra.

In `impostazioni.json` ci sono nome, email, `archivio` (`account/archivio`), `indirizzo` e `percorso` (`/`). Quando c'è il dominio: `dominio` e `indirizzo` in `impostazioni.json`, "Custom domain" in Settings, Pages, i record DNS di GitHub Pages, poi "Enforce HTTPS".
