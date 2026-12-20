#!/usr/bin/env python3
"""Costruisce il sito dalla cartella dei pezzi.

    pezzi/42.jpg + pezzi/42.txt  ->  sito/42.html, sito/index.html, sito/archivio.html, ...

Il file .txt:
    riga 1   titolo
    riga 2   testo alternativo della foto (descrive l'immagine, non racconta la storia)
    riga 3   vuota
    dopo     il testo: una riga vuota fa un paragrafo nuovo, un solo a capo resta nel paragrafo.
             Un link si scrive [parole](https://indirizzo) o [parole](mailto:email); a un file della
             cartella files/ si scrive [parole](files/nome.pdf). Stili: *corsivo*,
             **grassetto**, ~~barrato~~, ==evidenziato==, __sottolineato__.

I file della cartella files/ (PDF e simili) vanno online così come sono, in sito/files/.

Uso:
    python3 strumenti/costruisci.py              costruisce il sito nella cartella sito/
    python3 strumenti/costruisci.py --anteprima  costruisce e lo apre su http://localhost:8000
    python3 strumenti/costruisci.py --file DOVE  una copia da aprire con un doppio clic, senza server

Serve solo Python 3 (libreria standard). Per le foto in più misure usa ImageMagick
(comando "magick" o "convert"): se manca, pubblica la foto in una misura sola, ripulita
dai dati EXIF, e lo scrive nel registro.
"""

import argparse
import datetime
import hashlib
import html
import http.server
import json
import math
import os
import re
import struct
import subprocess
import functools
import io
from email.utils import format_datetime

RADICE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PEZZI = os.path.join(RADICE, "pezzi")
PAGINE = os.path.join(RADICE, "pagine")   # pagine fisse modificabili da /scrivi: privacy.txt e segui.txt
FILES = os.path.join(RADICE, "files")     # file da scaricare (PDF e simili), copiati in sito/files così come sono
BASE = os.path.join(RADICE, "strumenti", "base")
USCITA = os.path.join(RADICE, "sito")
IMPRONTE = os.path.join(RADICE, "strumenti", "impronte-foto.json")
IMPOSTAZIONI = os.path.join(RADICE, "impostazioni.json")

TAGLI = [480, 800, 1200, 1600]   # larghezze delle copie delle foto, in pixel
QUALITA = 82                      # qualità JPEG delle copie
INCLINAZIONI = [-0.55, 0.7, -0.4, -0.65, 0.5, -0.75, 0.45]

avvisi = []
scritti = set()
citati = set()    # file di files/ collegati nei testi, per avvisare se ne manca uno
ESTENSIONE = ""   # con --file i link finiscono in .html, per aprire il sito senza server


def ver(h):
    """Coda ?v=… per far ricaricare ai browser i file cambiati; nella copia senza server non serve."""
    return "" if ESTENSIONE else f"?v={h}"


def link(nome):
    if nome in ("./", ""):
        return "index.html" if ESTENSIONE else "./"
    return f"{nome}{ESTENSIONE}"


def avvisa(testo):
    avvisi.append(testo)
    print("  ! " + testo)


# ---------------------------------------------------------------- utilità

def esc(testo):
    return html.escape(testo, quote=True)


def impronta(dati, lung=10):
    return hashlib.sha256(dati).hexdigest()[:lung]


def scrivi(rel, contenuto):
    """Scrive un file in sito/ solo se è cambiato (così l'archivio non si riempie di modifiche vuote)."""
    dest = os.path.join(USCITA, rel)
    dati = contenuto.encode("utf-8") if isinstance(contenuto, str) else contenuto
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if not (os.path.exists(dest) and open(dest, "rb").read() == dati):
        with open(dest, "wb") as f:
            f.write(dati)
    scritti.add(os.path.normpath(rel))


def caso(k, s):
    """Numero tra 0 e 1 ricavato dal numero del pezzo: sempre uguale per lo stesso pezzo, senza cicli."""
    x = math.sin(k * 12.9898 + s * 78.233) * 43758.5453
    return x - math.floor(x)


# ---------------------------------------------------------------- JPEG senza librerie

def leggi_jpeg(dati):
    """Restituisce larghezza, altezza (già girate secondo l'EXIF) e l'elenco dei dati personali
    rimasti nel file (posizione, autore, macchina, XMP, IPTC, commenti). Il verso e il profilo colore non contano."""
    if dati[:2] != b"\xff\xd8":
        raise ValueError("non è un JPEG")
    i, larg, alt, orient, trovati = 2, None, None, 1, []
    while i + 4 <= len(dati):
        if dati[i] != 0xFF:
            i += 1
            continue
        marcatore = dati[i + 1]
        if marcatore in (0xD8, 0x01) or 0xD0 <= marcatore <= 0xD7 or marcatore == 0xFF:
            i += 1 if marcatore == 0xFF else 2
            continue
        lung = struct.unpack(">H", dati[i + 2:i + 4])[0]
        seg = dati[i + 4:i + 2 + lung]
        if marcatore == 0xE1 and seg[:6] == b"Exif\x00\x00":
            t, o = _leggi_exif(seg[6:])
            trovati += t
            orient = o or orient
        elif marcatore == 0xE1 and seg.startswith(b"http://ns.adobe.com/xap/"):
            trovati.append("dati XMP (possono contenere autore e programma)")
        elif marcatore == 0xED:
            trovati.append("dati IPTC")
        elif marcatore == 0xFE:
            trovati.append("un commento")
        elif 0xC0 <= marcatore <= 0xCF and marcatore not in (0xC4, 0xC8, 0xCC):
            alt, larg = struct.unpack(">HH", seg[1:5])
        if marcatore == 0xDA:
            break
        i += 2 + lung
    if larg is None:
        raise ValueError("misure non trovate")
    if orient in (5, 6, 7, 8):
        larg, alt = alt, larg
    trovati = sorted(set(trovati), key=lambda t: (t != "la posizione GPS", trovati.index(t)))
    return larg, alt, trovati


# Voci EXIF che dicono qualcosa di chi ha scattato (il verso della foto, 0x0112, invece serve)
EXIF_PERSONALI = {0x8825: "la posizione GPS", 0x013B: "l'autore", 0x8298: "il copyright",
                  0x010F: "la marca della macchina", 0x0110: "il modello della macchina",
                  0x0131: "il programma usato", 0x0132: "la data", 0x010E: "una descrizione",
                  0x8769: "i dati dello scatto (data, obiettivo, numero di serie)"}


def _leggi_exif(tiff):
    """Dal primo blocco EXIF: le voci personali trovate e il verso della foto."""
    try:
        ordine = "<" if tiff[:2] == b"II" else ">"
        ifd = struct.unpack(ordine + "I", tiff[4:8])[0]
        voci = struct.unpack(ordine + "H", tiff[ifd:ifd + 2])[0]
        trovati, orient = [], None
        for k in range(voci):
            p = ifd + 2 + 12 * k
            etichetta = struct.unpack(ordine + "H", tiff[p:p + 2])[0]
            if etichetta in EXIF_PERSONALI:
                trovati.append(EXIF_PERSONALI[etichetta])
            elif etichetta == 0x0112:
                orient = struct.unpack(ordine + "H", tiff[p + 8:p + 10])[0]
        return trovati, orient
    except (struct.error, IndexError):
        return [], None


def ripulisci_jpeg(dati):
    """Toglie EXIF, XMP, IPTC e commenti; tiene il profilo colore e il verso della foto. Solo libreria standard."""
    fuori, i, orient = bytearray(dati[:2]), 2, 1
    while i + 4 <= len(dati):
        marcatore = dati[i + 1]
        if marcatore == 0xDA:
            fuori += dati[i:]
            break
        lung = struct.unpack(">H", dati[i + 2:i + 4])[0]
        seg = dati[i + 4:i + 2 + lung]
        if marcatore == 0xE1 and seg[:6] == b"Exif\x00\x00":
            orient = _leggi_exif(seg[6:])[1] or orient
        if marcatore not in (0xE1, 0xED, 0xFE):
            fuori += dati[i:i + 2 + lung]
        i += 2 + lung
    if orient != 1:
        # un EXIF minimo con il solo verso, perché la foto non esca girata
        tiff = b"MM\x00\x2a\x00\x00\x00\x08\x00\x01" + struct.pack(">HHIHH", 0x0112, 3, 1, orient, 0) + b"\x00\x00\x00\x00"
        app1 = b"Exif\x00\x00" + tiff
        dove = 2
        if fuori[2:4] == b"\xff\xe0":  # dopo l'eventuale intestazione JFIF
            dove = 4 + struct.unpack(">H", fuori[4:6])[0]
        fuori[dove:dove] = b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1
    return bytes(fuori)


# ---------------------------------------------------------------- foto

@functools.lru_cache(maxsize=1)
def imagemagick():
    for comando in (["magick"], ["convert"]):
        try:
            r = subprocess.run(comando + ["-version"], capture_output=True, text=True)
            if r.returncode == 0 and "ImageMagick" in r.stdout:
                return comando
        except OSError:
            pass
    return None


def prepara_foto(n, sorgente, impronte):
    dati = open(sorgente, "rb").read()
    larg, alt, personali = leggi_jpeg(dati)
    if personali:
        avvisa(f"#{n}: il file originale contiene ancora {', '.join(personali)}. Sul sito la foto esce ripulita, "
               f"ma nell'archivio pubblico no: va sostituito con una copia senza dati (dall'editor si ripulisce da sola).")
    if larg != alt:
        avvisa(f"#{n}: la foto non è quadrata ({larg}×{alt}); il sito la ritaglia al centro.")
    lato = min(larg, alt)
    firma = impronta(dati, 16)
    im = imagemagick()
    tagli = [t for t in TAGLI if t <= lato] or [lato]
    if im is None:
        tagli = [lato]
    nomi = {t: f"foto/{n}-{t}.jpg" for t in tagli}

    vecchio = impronte.get(str(n))
    pronto = (vecchio and vecchio.get("firma") == firma and vecchio.get("tagli") == tagli
              and all(os.path.exists(os.path.join(USCITA, r)) for r in nomi.values()))
    if not pronto:
        os.makedirs(os.path.join(USCITA, "foto"), exist_ok=True)
        if im is None:
            avvisa(f"#{n}: ImageMagick non trovato, pubblico la foto in una sola misura ({lato} px).")
            with open(os.path.join(USCITA, nomi[lato]), "wb") as f:
                f.write(ripulisci_jpeg(dati))
        else:
            for t, rel in nomi.items():
                comando = im + [
                    "-define", f"jpeg:size={t * 2}x{t * 2}", sorgente + "[0]",
                    "-auto-orient", "+profile", "!icc,*", "+set", "comment",
                    "-resize", f"{t}x{t}^", "-gravity", "center", "-extent", f"{t}x{t}",
                    "-sampling-factor", "2x2", "-interlace", "JPEG", "-quality", str(QUALITA),
                    os.path.join(USCITA, rel)]
                r = subprocess.run(comando, capture_output=True, text=True)
                if r.returncode != 0:
                    raise RuntimeError(f"#{n}: ImageMagick non è riuscito a preparare la foto: {r.stderr.strip()}")
        print(f"  foto #{n}: {', '.join(str(t) for t in tagli)} px")
    impronte[str(n)] = {"firma": firma, "tagli": tagli}
    for rel in nomi.values():
        scritti.add(os.path.normpath(rel))
    v = firma[:8]
    return {"tagli": tagli, "lato": tagli[-1], "ver": v,
            "url": {t: f"{rel}{ver(v)}" for t, rel in nomi.items()},
            "srcset": ", ".join(f"{rel}{ver(v)} {t}w" for t, rel in nomi.items())}


# ---------------------------------------------------------------- testi

def dividi_paragrafi(corpo):
    """Una riga vuota fa un paragrafo nuovo; un a capo singolo resta nel paragrafo."""
    paragrafi = [re.sub(r"[ \t]+\n", "\n", p).strip() for p in re.split(r"\n[ \t]*\n", corpo)]
    return [p for p in paragrafi if p]


def leggi_pezzo(n, percorso):
    testo = open(percorso, encoding="utf-8-sig").read().replace("\r\n", "\n").replace("\r", "\n")
    righe = testo.split("\n")
    titolo = righe[0].strip() if righe else ""
    alt = righe[1].strip() if len(righe) > 1 else ""
    corpo = "\n".join(righe[2:]).strip("\n")
    if not titolo:
        raise ValueError("manca il titolo (prima riga)")
    if not alt:
        avvisa(f"#{n}: manca il testo alternativo della foto (seconda riga).")
    paragrafi = dividi_paragrafi(corpo)
    if not paragrafi:
        avvisa(f"#{n}: il testo è vuoto.")
    return titolo, alt, paragrafi


LINK = re.compile(r"\[([^\]\n]+)\]\(((?:https?://|mailto:|files/)[^\s)]+)\)")
CORSIVO = re.compile(r"(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])")
# Gli altri stili, nell'ordine in cui si applicano (il grassetto prima del corsivo: ** non è un corsivo vuoto)
STILI = [
    (re.compile(r"(?<![\w*])\*\*(?=\S)([^\n]*?\S)\*\*(?![\w*])"), "strong"),
    (re.compile(r"(?<![\w~])~~(?=\S)([^\n]*?\S)~~(?![\w~])"), "s"),
    (re.compile(r"(?<![\w=])==(?=\S)([^\n]*?\S)==(?![\w=])"), "mark"),
    (re.compile(r"(?<![\w_])__(?=\S)([^\n]*?\S)__(?![\w_])"), "u"),
]


def in_linea(p):
    """Link [parole](https://…), [parole](mailto:…) o [parole](files/…) e stili: **grassetto**, ~~barrato~~,
    ==evidenziato==, __sottolineato__, *corsivo*. Tutto il resto è testo. I link email sono gialli."""
    def stili(t):
        for regola, tag in STILI:
            t = regola.sub(lambda m: f"<{tag}>{m.group(1)}</{tag}>", t)
        return CORSIVO.sub(lambda m: f"<em>{m.group(1)}</em>", t)
    fuori, ultimo, testo = [], 0, esc(p)
    for m in LINK.finditer(testo):
        fuori.append(stili(testo[ultimo:m.start()]))
        giallo = ' class="giallo"' if m.group(2).startswith("mailto:") else ""
        if m.group(2).startswith("files/"):
            citati.add(html.unescape(re.split(r"[?#]", m.group(2)[6:])[0]))
        fuori.append(f'<a href="{m.group(2)}"{giallo}>{stili(m.group(1))}</a>')
        ultimo = m.end()
    fuori.append(stili(testo[ultimo:]))
    return "".join(fuori)


def data_pezzo(n, percorsi):
    """Data di pubblicazione per il feed: quando il pezzo è entrato nell'archivio git; altrimenti la data del file."""
    try:
        r = subprocess.run(["git", "log", "--no-renames", "--diff-filter=A", "--format=%aI", "--", *percorsi],
                           cwd=RADICE, capture_output=True, text=True)
        date = [d for d in r.stdout.split() if d]
        if r.returncode == 0 and date:
            return datetime.datetime.fromisoformat(date[-1])
    except OSError:
        pass
    t = max(os.path.getmtime(p) for p in percorsi)
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc)


# ---------------------------------------------------------------- pagine

def testa(imp, titolo, risorse, caratteri, extra="", app=True):
    precarica = "".join(
        f'<link rel="preload" href="assets/caratteri/{c}.woff2" as="font" type="font/woff2" crossorigin>\n'
        for c in caratteri) if not ESTENSIONE else ""   # senza server il precaricamento fallisce: lo salto
    return f"""<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(titolo)}</title>
<meta name="description" content="{esc(imp['descrizione'])}">
<meta name="theme-color" content="#1F1914">
<link rel="icon" href="assets/grafiche/icona.svg{ver(risorse['grafiche/icona.svg'])}" type="image/svg+xml">
{precarica}<link rel="stylesheet" href="assets/stile.css{ver(risorse['stile.css'])}">
<link rel="alternate" type="application/rss+xml" title="{esc(imp['nome'])}" href="feed.xml">
{app_home(imp, risorse) if app else ""}{extra}</head>
"""


def app_home(imp, risorse):
    """Chi aggiunge il sito alla schermata Home ha l'icona e il nome del sito, e l'icona apre sempre la home
    (l'ultimo pezzo), anche se l'ha aggiunto mentre leggeva un altro pezzo: lo dice sito.webmanifest."""
    return (f'<link rel="manifest" href="sito.webmanifest">\n'
            f'<link rel="apple-touch-icon" href="assets/grafiche/icona-180.png{ver(risorse["grafiche/icona-180.png"])}">\n'
            f'<meta name="apple-mobile-web-app-title" content="{esc(imp["nome"])}">\n')


def piede(imp):
    return f"""<footer class="piede">
<p>{esc(imp['copyright'])} · <a href="{link('segui')}">segui</a> · <a href="{link('privacy')}">privacy</a> · human made</p>
</footer>"""


def nome_sito(imp, classe="nome-sito"):
    """Il nome del sito, tutto minuscolo, che riporta alla home."""
    c = f' class="{classe}"' if classe else ""
    return f'<a{c} href="{link("./")}">{esc(imp["nome"].lower())}</a>'


def tasto(href, etichetta, attr="", aria=None):
    a = f' aria-label="{esc(aria)}"' if aria else ""
    return (f'<a class="pulsante" href="{href}"{attr}{a}>'
            f'<span aria-hidden="true">[ </span>{etichetta}<span aria-hidden="true"> ]</span></a>')


# Mentre la foto arriva la finestra della Polaroid resta scura; quando è arrivata compare
# con una breve dissolvenza. Senza JavaScript la foto compare e basta (la classe "js" manca).
ARRIVO = ' class="sfuma"'
# Subito dopo le foto, prima che la pagina si disegni: nasconde solo le foto non ancora arrivate,
# che poi compaiono con la dissolvenza. Quelle già pronte (cache) restano visibili: niente sfarfallio.
ATTESA = """<script>document.querySelectorAll("img.sfuma").forEach(function(i){if(i.complete)return;i.classList.add("attesa");i.addEventListener("load",function(){i.classList.remove("attesa")},{once:true})})</script>
"""


REGOLE_PRECARICA = """<script type="speculationrules">
{"prerender": [{"source": "document", "where": {"selector_matches": ".pulsanti a, .griglia a"}, "eagerness": "moderate"}]}
</script>
"""


def stile_mano(n):
    destra = 5 + caso(n, 1) * 14
    alto = 13.4 - (caso(n, 2) - 0.5) * 7
    giro = (caso(n, 3) - 0.5) * 9
    return f"--mr:{destra:.1f}%;--mt:calc(100% - {alto:.2f}cqw);--mg:{giro:.1f}deg"


def pagina_pezzo(imp, risorse, p, prec, succ, a_caso):
    n = p["n"]
    f = p["foto"]
    assoluto = imp["indirizzo"].rstrip("/")
    meta = (f'<link rel="canonical" href="{assoluto}/{n}">\n'
            f'<meta property="og:type" content="article">\n'
            f'<meta property="og:site_name" content="{esc(imp["nome"])}">\n'
            f'<meta property="og:title" content="{esc(p["titolo"])}">\n'
            f'<meta property="og:url" content="{assoluto}/{n}">\n'
            f'<meta property="og:image" content="{assoluto}/{f["url"][min(f["tagli"], key=lambda t: abs(t - 1200))]}">\n'
            f'<meta property="og:image:alt" content="{esc(p["alt"])}">\n'
            f'<meta name="twitter:card" content="summary_large_image">\n')
    titolo = f"#{n} {p['titolo']} – {imp['nome']}"
    corpo_testo = "\n".join(f"<p>{in_linea(x)}</p>" for x in p["paragrafi"])
    pulsanti = []
    if prec:
        pulsanti.append(tasto(link(prec), "‹", ' data-prec rel="prev"', f"Pezzo precedente, #{prec}"))
    pulsanti.append(tasto(link("archivio"), "archivio", " data-archivio", "Archivio"))
    if succ:
        pulsanti.append(tasto(link(succ), "›", ' data-succ rel="next"', f"Pezzo successivo, #{succ}"))
    if a_caso:
        pulsanti.append(tasto(link(a_caso), "una a caso", " data-caso", "Un pezzo a caso"))
    return testa(imp, titolo, risorse, ["CourierPrime-Regular", "LibreCaslonText-Bold", "NothingYouCouldDo"], meta) + f"""<body data-n="{n}">
<main class="pezzo">
<div class="pezzo-foto">
{nome_sito(imp)}
<a class="apri-foto" href="{f['url'][f['lato']]}" data-zoom>
<span class="polaroid p{n % 3}" style="--inclina:{INCLINAZIONI[n % 7]}deg;{stile_mano(n)}">
<span class="lastra"><img src="{f['url'][min(f['tagli'], key=lambda t: abs(t - 800))]}" srcset="{f['srcset']}" sizes="(min-width: 1600px) 524px, (min-width: 1000px) 33vw, (min-width: 458px) 292px, 64vw" width="{f['lato']}" height="{f['lato']}" alt="{esc(p['alt'])}" fetchpriority="high"{ARRIVO}></span>
<span class="mano" aria-hidden="true">#{n}</span>
</span>
</a>
</div>
<div class="pezzo-testo">
<article class="testo">
<h1 class="titolo"><span class="ev t{n % 3}">{esc(p['titolo'])}</span></h1>
{corpo_testo}
</article>
<nav class="pulsanti" aria-label="Pezzi">
{chr(10).join(pulsanti)}
</nav>
{piede(imp)}
</div>
</main>
{ATTESA}{REGOLE_PRECARICA}<script src="assets/sito.js{ver(risorse['sito.js'])}" defer></script>
</body>
</html>
"""


def pagina_vuota(imp, risorse):
    """La home quando non c'è ancora nessun pezzo: una Polaroid vuota, in attesa."""
    return testa(imp, imp["nome"], risorse, ["CourierPrime-Regular"]) + f"""<body>
<main class="pezzo">
<div class="pezzo-foto">
{nome_sito(imp)}
<span class="apri-foto vuota">
<span class="polaroid p0" style="--inclina:{INCLINAZIONI[0]}deg">
<span class="finestra" role="img" aria-label="Una Polaroid ancora vuota"></span>
</span>
</span>
</div>
<div class="pezzo-testo">
{piede(imp)}
</div>
</main>
</body>
</html>
"""


PER_PAGINA = 20   # Polaroid per pagina d'archivio; "[ mostra altri ]" porta alle successive


def nome_archivio(k):
    return "archivio" if k == 1 else f"archivio-{k}"


def pagina_archivio(imp, risorse, pezzi, k, pagine):
    """Pagina k dell'archivio: 20 pezzi, dal più recente. Il pulsante in fondo è un link vero
    alla pagina dopo; con JavaScript le Polaroid della pagina dopo si aggiungono sotto."""
    tutti = list(reversed(pezzi))
    da = (k - 1) * PER_PAGINA
    qui = tutti[da:da + PER_PAGINA]
    tessere = []
    for p in qui:
        n, f = p["n"], p["foto"]
        tessere.append(
            f'<a href="{link(n)}" aria-label="#{n} {esc(p["titolo"])}">'
            f'<span class="polaroid p{n % 3}" style="{stile_mano(n)}">'
            f'<span class="lastra"><img src="{f["url"][f["tagli"][0]]}" srcset="{f["srcset"]}" '
            f'sizes="(min-width: 1000px) 180px, 40vw" width="{f["lato"]}" height="{f["lato"]}" alt="" loading="lazy"{ARRIVO}></span>'
            f'<span class="mano" aria-hidden="true">#{n}</span></span></a>')
    altri = ""
    if k < pagine:
        quanti = f"{da + 1}-{da + len(qui)}" if k > 1 else f"{len(qui)}"
        altri = (f'<p class="altri">{tasto(link(nome_archivio(k + 1)), "mostra altri", " data-altri")}'
                 f'<span class="quanti" data-totale="{len(tutti)}">{quanti} di {len(tutti)}</span></p>\n')
    testa_pagina = (f'{nome_sito(imp, "")} · archivio' if k == 1 else
                    f'{nome_sito(imp, "")} · <a href="{link("archivio")}">archivio</a>, pagina {k}')
    titolo = f"Archivio – {imp['nome']}" if k == 1 else f"Archivio, pagina {k} – {imp['nome']}"
    return testa(imp, titolo, risorse, ["CourierPrime-Regular", "NothingYouCouldDo"]) + f"""<body>
<main class="archivio">
<div class="archivio-testa">
<h1>{testa_pagina}</h1>
{tasto(link("./"), "torna al pezzo", " data-torna")}
</div>
<div class="griglia">
{chr(10).join(tessere)}
</div>
{altri}{piede(imp)}
</main>
{ATTESA}{REGOLE_PRECARICA}<script src="assets/sito.js{ver(risorse['sito.js'])}" defer></script>
</body>
</html>
"""


MESI = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio",
        "agosto", "settembre", "ottobre", "novembre", "dicembre"]


def testo_privacy_iniziale(imp):
    """Il testo della privacy se pagine/privacy.txt non c'è ancora (riga 1 titolo, riga 2 vuota, poi il testo)."""
    return f"""Privacy

Questo sito non usa cookie di profilazione e non raccoglie statistiche sulle visite.

L'unica cosa che ricorda sono i pezzi che hai già visto, perché il pulsante "una a caso" non te li riproponga. Resta nel tuo browser, non la riceve nessuno e si cancella quando chiudi la pagina.

Il sito è ospitato da GitHub, che per motivi di sicurezza registra l'indirizzo IP di ogni visita. Come lo tratta lo spiega la sua [informativa sulla privacy](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).

Caratteri e immagini stanno tutti su questo sito: le pagine non chiamano nessun altro servizio.

Se mi [scrivi](mailto:{imp['email']}), uso il tuo indirizzo solo per risponderti.
"""


def testo_segui_iniziale(imp):
    """Il testo di "segui" se pagine/segui.txt non c'è ancora."""
    return f"""Segui

Ci sono due modi per non perdere le storie nuove.

Il più semplice: metti il sito sulla schermata Home del telefono, come un'app.
Su iPhone: Condividi › Aggiungi alla schermata Home.
Su Android: menu ⋮ › Aggiungi a schermata Home.

Se vuoi un avviso: usa un lettore RSS e incolla questo indirizzo:
{imp['indirizzo'].rstrip('/')}/feed.xml
"""


TESTI_INIZIALI = {"privacy": testo_privacy_iniziale, "segui": testo_segui_iniziale}


def leggi_pagina(nome, imp):
    """Una pagina fissa: riga 1 titolo, riga 2 vuota, poi il testo come nei pezzi.
    La data di aggiornamento è quella dell'ultima modifica del file nell'archivio git."""
    percorso = os.path.join(PAGINE, nome + ".txt")
    if os.path.exists(percorso):
        testo = open(percorso, encoding="utf-8-sig").read()
    else:
        testo = TESTI_INIZIALI[nome](imp)
    righe = testo.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    titolo = righe[0].strip() or nome.capitalize()
    corpo = "\n".join(righe[1:]).strip("\n")
    data = None
    if os.path.exists(percorso):
        try:
            r = subprocess.run(["git", "log", "-1", "--no-renames", "--format=%aI", "--", percorso], cwd=RADICE, capture_output=True, text=True)
            if r.returncode == 0 and r.stdout.strip():
                data = datetime.datetime.fromisoformat(r.stdout.strip())
        except OSError:
            pass
        if data is None:
            data = datetime.datetime.fromtimestamp(os.path.getmtime(percorso))
    return {"titolo": titolo, "paragrafi": dividi_paragrafi(corpo), "data": data}


def con_copia(html_par, indirizzo):
    """Una riga che contiene solo l'indirizzo del feed riceve accanto [ COPIA ]. Il pulsante compare solo con
    JavaScript (sito.js): senza, resta l'indirizzo, che si può selezionare a mano."""
    i = esc(indirizzo)
    # Sul telefono l'indirizzo va a capo dopo "https://" o prima di "feed.xml", non a metà parola.
    a_capo = i.replace("://", "://<wbr>", 1)
    a_capo = a_capo[:a_capo.rfind("/") + 1] + "<wbr>" + a_capo[a_capo.rfind("/") + 1:]
    return re.sub(rf"(^|\n){re.escape(i)}(?=\n|$)",
                  lambda m: (f'{m.group(1)}<span class="da-copiare">{a_capo}</span> <button class="copia" type="button" '
                             f'data-copia="{i}" hidden><span aria-hidden="true">[ </span>copia'
                             f'<span aria-hidden="true"> ]</span></button>'), html_par)


def pagina_fissa(imp, risorse, pagina, nome):
    feed_url = imp["indirizzo"].rstrip("/") + "/feed.xml"
    corpo = "\n".join(f"<p>{con_copia(in_linea(x), feed_url)}</p>" for x in pagina["paragrafi"])
    d = pagina["data"]
    nota = f'<p class="nota">Aggiornata a {MESI[d.month - 1]} {d.year}.</p>\n' if d and nome == "privacy" else ""
    return testa(imp, f"{pagina['titolo']} – {imp['nome']}", risorse, ["CourierPrime-Regular", "LibreCaslonText-Bold"]) + f"""<body>
<main class="semplice">
<p class="testa-sito">{nome_sito(imp)}</p>
<article class="testo">
<h1 class="titolo"><span class="ev t1">{esc(pagina['titolo'])}</span></h1>
{corpo}
{nota}</article>
<nav class="pulsanti">
{tasto(link("./"), "torna al pezzo", " data-torna")}
</nav>
{piede(imp)}
</main>
<script src="assets/sito.js{ver(risorse['sito.js'])}" defer></script>
</body>
</html>
"""


def pagina_404(imp, risorse):
    """GitHub mostra questa pagina a qualunque profondità: per questo usa indirizzi che partono dalla radice."""
    b = imp["percorso"].rstrip("/") + "/"
    return testa(imp, f"Pagina non trovata – {imp['nome']}", risorse, [], app=False).replace(
        'href="assets/', f'href="{b}assets/').replace('href="feed.xml"', f'href="{b}feed.xml"') + f"""<body>
<main class="semplice">
<article class="testo">
<h1 class="titolo"><span class="ev t0">Qui non c'è niente</span></h1>
<p>Forse il numero è sbagliato, o il pezzo non esiste ancora.</p>
</article>
<nav class="pulsanti">
{tasto(b, "l'ultimo pezzo")}
{tasto(b + "archivio", "archivio")}
</nav>
</main>
</body>
</html>
"""


def pagina_scrivi(imp, risorse):
    """L'editor: una pagina sola, non collegata da nessuna parte, che non va nei motori di ricerca."""
    extra = (f'<meta name="robots" content="noindex, nofollow">\n'
             f'<link rel="manifest" href="scrivi.webmanifest">\n'
             f'<link rel="apple-touch-icon" href="assets/grafiche/icona-scrivi-180.png">\n'
             f'<meta name="apple-mobile-web-app-capable" content="yes">\n'
             f'<meta name="mobile-web-app-capable" content="yes">\n'
             f'<meta name="apple-mobile-web-app-title" content="Scrivi">\n'
             f'<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n'
             f'<link rel="stylesheet" href="assets/scrivi.css{ver(risorse["scrivi.css"])}">\n'
             # La pagina che tiene la chiave parla solo con il sito stesso e con GitHub: anche uno script
             # infilato per errore non potrebbe mandarla altrove.
             f'<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; '
             f'style-src \'self\'; img-src \'self\' blob: data:; connect-src \'self\' {esc(imp["api"])}; '
             f'object-src \'none\'; base-uri \'none\'; form-action \'self\'">\n')
    dati = (f'data-archivio="{esc(imp["archivio"])}" data-ramo="{esc(imp["ramo"])}" '
            f'data-api="{esc(imp["api"])}" data-sito="{esc(imp["indirizzo"].rstrip("/"))}" '
            f'data-bozze="{esc(imp.get("bozze", ""))}"')
    # maximum-scale=1: l'iPhone non ingrandisce la pagina quando si tocca un campo con il testo
    # piccolo (testo alternativo); lo zoom con due dita resta possibile.
    return testa(imp, f"Scrivi – {imp['nome']}", risorse,
                 ["CourierPrime-Regular", "LibreCaslonText-Bold", "NothingYouCouldDo"], extra, app=False).replace(
        'content="width=device-width, initial-scale=1"',
        'content="width=device-width, initial-scale=1, maximum-scale=1"') + f"""<body {dati}>

<noscript><main class="servizio">
<p class="testa-sito">{nome_sito(imp)}</p>
<h1 class="titolo"><span class="ev t1">Scrivi</span></h1>
<p>Per scrivere serve JavaScript acceso.</p>
</main></noscript>

<main id="accesso" class="scrivi-vista servizio" hidden>
<p class="testa-sito">{nome_sito(imp)}</p>
<h1 class="titolo"><span class="ev t1">Scrivi</span></h1>
<form id="form-accesso" autocomplete="on">
<label class="campo"><span>utente</span><input name="username" autocomplete="username" value="scrivi" readonly></label>
<label class="campo"><span>password</span><input id="password" name="password" type="password" autocomplete="current-password" required></label>
<nav class="pulsanti"><button class="pulsante" type="submit"><span aria-hidden="true">[ </span>entra<span aria-hidden="true"> ]</span></button></nav>
<p id="msg-accesso" class="tenue" aria-live="polite"></p>
</form>
<p class="dimenticata"><button id="dimenticata" class="pulsante" type="button">[ password dimenticata ]</button></p>
</main>

<main id="prima" class="scrivi-vista servizio" hidden>
<p class="testa-sito">{nome_sito(imp)}</p>
<h1 class="titolo"><span class="ev t0" id="titolo-prima">Prima configurazione</span></h1>
<p id="nota-dimenticata" class="avviso" hidden>La password non si recupera: senza, la chiave salvata non si apre più. Ne serve una nuova: creala su GitHub come qui sotto e scegli una password nuova. Le bozze non si perdono. Dopo, su GitHub, elimina la chiave vecchia.</p>
<p id="spiega-prima">Serve una volta sola. /scrivi pubblica parlando direttamente con GitHub, e per farlo usa una chiave che dai tu. La chiave viene salvata nell'archivio cifrata con la password che scegli qui: da quel momento, su qualunque telefono o computer, basta la password.</p>
<div class="riquadro-nota"><ol>
<li>Su GitHub, dall'account del sito: Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token.</li>
<li>Repository access: Only select repositories, e scegli l'archivio del sito e, se l'hai creato, l'archivio privato delle bozze.</li>
<li>Permissions, Repository: Contents in lettura e scrittura; Actions in sola lettura (serve a sapere quando il pezzo è online).</li>
<li>Expiration: nessuna scadenza, oppure un anno (poi si rifà da qui).</li>
</ol></div>
<form id="form-prima" autocomplete="on">
<input name="username" autocomplete="username" value="scrivi" hidden readonly>
<label class="campo"><span>chiave di GitHub</span><input id="nuovo-token" type="password" autocomplete="off" required></label>
<label class="campo"><span>password nuova (almeno 16 caratteri: falla generare da Bitwarden)</span><input id="nuova-password" name="password" type="password" autocomplete="new-password" required></label>
<label class="campo"><span>ripeti la password</span><input id="ripeti-password" type="password" autocomplete="new-password" required></label>
<nav class="pulsanti"><button class="pulsante" type="submit"><span aria-hidden="true">[ </span>salva ed entra<span aria-hidden="true"> ]</span></button><button id="prima-indietro" class="pulsante" type="button" hidden>[ indietro ]</button></nav>
<p id="msg-prima" class="tenue" aria-live="polite"></p>
</form>
</main>

<main id="elenco" class="scrivi-vista servizio elenco" hidden>
<p class="testa-sito">{nome_sito(imp)}</p>
<div class="elenco-testa"><h1 class="titolo"><span class="ev t1">Scrivi</span></h1><span class="dx"><button id="nuovo" class="pulsante piu" type="button" aria-label="Nuovo pezzo">[ + ]</button><button id="esci" class="pulsante" type="button">[ esci ]</button></span></div>
<p id="stato-elenco" class="tenue" aria-live="polite"></p>
<section id="box-bozze" hidden><h2 class="sez">bozze <span class="quanti" id="dove-bozze">su questo dispositivo</span></h2>
<ul id="lista-bozze" class="righe"></ul></section>
<section><div class="sez sez-online"><h2>online <span class="quanti" id="quanti-online"></span></h2><input id="cerca" class="cerca" type="search" placeholder="cerca titolo o numero" aria-label="Cerca titolo o numero" autocomplete="off" spellcheck="false" hidden></div>
<div id="griglia-online" class="griglia griglia-scrivi"></div>
<p class="altri" id="altri-online" hidden><button class="pulsante evidenziato" type="button">[ mostra altri ]</button><span class="quanti"></span></p></section>
<section id="box-pagine"><h2 class="sez">pagine</h2>
<ul id="lista-pagine" class="righe"><li class="una-riga"><a href="#" data-pagina="privacy">Privacy</a><span class="sep" aria-hidden="true">·</span><a href="#" data-pagina="segui">Segui</a></li></ul></section>
<section id="box-ritirati" hidden><h2 class="sez">nascosti</h2>
<ul id="lista-ritirati" class="righe"></ul></section>
<section class="legenda"><details>
<summary><h2 class="sez"><span class="segno" aria-hidden="true">›</span>come si scrive</h2></summary>
<dl class="testo">
<dt>*corsivo*</dt><dd><em>corsivo</em></dd><dd class="tasto">Ctrl+I</dd>
<dt>**grassetto**</dt><dd><strong>grassetto</strong></dd><dd class="tasto">Ctrl+B</dd>
<dt>~~barrato~~</dt><dd><s>barrato</s></dd><dd class="tasto">Ctrl+Shift+X</dd>
<dt>==evidenziato==</dt><dd><mark>evidenziato</mark></dd><dd class="tasto">Ctrl+E</dd>
<dt>__sottolineato__</dt><dd><u>sottolineato</u></dd><dd class="tasto">Ctrl+U</dd>
<dt>[parole](https://…)</dt><dd><a>link</a></dd><dd class="tasto">Ctrl+K</dd>
<dt>[parole](mailto:…)</dt><dd><a class="giallo">link email</a></dd><dd class="tasto"></dd>
<dt>[parole](files/…)</dt><dd><a>link a un file</a></dd><dd class="tasto"></dd>
<dt>riga vuota</dt><dd>paragrafo nuovo</dd><dd class="tasto"></dd>
</dl></details></section>
<nav class="piede-scrivi"><button id="cambia-chiave" class="pulsante" type="button">[ cambia password o chiave ]</button></nav>
</main>

<main id="editor" class="scrivi-vista pezzo editor" hidden>
<div class="pezzo-foto">
{nome_sito(imp)}
<div class="apri-foto">
<div class="polaroid p0" id="polaroid">
<div class="finestra" id="finestra">
<button class="foto-vuota" id="foto-vuota" type="button"><span aria-hidden="true">[&nbsp;</span>scegli la foto<span aria-hidden="true">&nbsp;]</span></button>
<img id="foto-img" alt="" hidden draggable="false">
</div>
<div class="comandi-foto" id="comandi-foto" hidden>
<button id="regola" class="pulsante" type="button">[ regola ]</button><button id="cambia-foto" class="pulsante" type="button">[ cambia foto ]</button>
<span id="comandi-regola" hidden><button id="meno" class="pulsante" type="button" aria-label="Rimpicciolisci">[ − ]</button><button id="piu" class="pulsante" type="button" aria-label="Ingrandisci">[ + ]</button><button id="centra" class="pulsante" type="button">[ centra ]</button><button id="fatto" class="pulsante" type="button">[ fatto ]</button></span>
</div>
<span class="mano" id="mano" aria-hidden="true"></span>
</div>
</div>
</div>
<div class="pezzo-testo">
<p class="testa-sito solo-pagina">{nome_sito(imp)}</p>
<article class="testo">
<h1 class="titolo"><span class="ev t0" id="titolo" contenteditable="true" spellcheck="false" autocorrect="off" autocomplete="off" role="textbox" aria-label="Titolo"></span></h1>
<div class="scrittura"><div class="specchio" id="specchio" aria-hidden="true"></div><textarea id="testo" aria-label="Testo" lang="it" spellcheck="false" autocorrect="off" autocomplete="off" placeholder="Scrivi."></textarea></div>
</article>
<div class="dettagli">
<p class="riga-stato"><span id="stato-pezzo"></span><span id="stato-modifiche" class="mod"></span></p>
<div class="gruppo"><p class="et">lunghezza</p>
<p class="misura"><span class="num" id="num-parole">0</span> <span class="un" id="un-parole">parole</span></p>
<ol class="scala" id="scala"><li data-da="1" data-a="40">micro<small>fino a 40</small></li><li data-da="41" data-a="80">brevissimo<small>fino a 80</small></li><li data-da="81" data-a="200">breve<small>fino a 200</small></li><li data-da="201" data-a="350">medio<small>fino a 350</small></li><li data-da="351" data-a="500">lungo<small>fino a 500</small></li></ol></div>
<div class="note-foto" id="note-foto"></div>
<div class="azioni solo-online"><span><button class="pulsante" id="versioni" type="button">[ versioni ]</button><button class="pulsante" id="annulla-correzioni" type="button">[ annulla modifiche ]</button></span><button class="pulsante pericolo" id="ritira" type="button">[ nascondi ]</button></div>
<div class="versioni" id="box-versioni" hidden><p class="et">versioni pubblicate</p><ul id="lista-versioni"></ul></div>
<label class="alt"><span class="et">alt text</span><textarea id="alt" rows="2" spellcheck="false" autocorrect="off" autocomplete="off" placeholder="Cosa si vede."></textarea></label>
</div>
</div>
<div class="barra">
<button id="vista" class="pulsante solo-pc" type="button">[ vista telefono ]</button>
<a id="online" class="pulsante" target="_blank" rel="noopener" hidden>[ online ]</a>
<button id="salva" class="pulsante" type="button">[ salva ]</button>
<button id="pubblica" class="pulsante primario" type="button">[ pubblica ]</button>
<button id="elimina-nuovo" class="pulsante pericolo" type="button" hidden>[ elimina ]</button>
<p class="stato" id="stato" aria-live="polite"></p>
</div>
</main>

<div class="conferma" id="conferma" hidden role="dialog" aria-modal="true">
<div><p id="conferma-testo"></p>
<nav class="pulsanti"><button id="conferma-si" class="pulsante" type="button"></button><button id="conferma-no" class="pulsante" type="button">[ annulla ]</button></nav></div>
</div>
<input type="file" id="file-foto" accept="image/jpeg,image/*" hidden>
<script src="assets/scrivi.js{ver(risorse['scrivi.js'])}" defer></script>
</body>
</html>
"""


def feed(imp, pezzi):
    assoluto = imp["indirizzo"].rstrip("/")
    voci = []
    for p in reversed(pezzi[-50:]):
        # Solo l'avviso: il pezzo si legge sul sito.
        corpo = f'<p>C\'è un pezzo nuovo. <a href="{assoluto}/{p["n"]}">[ LEGGILO ]</a></p>'
        voci.append(f"""<item>
<title>#{p['n']} · {esc(p['titolo'])}</title>
<link>{assoluto}/{p['n']}</link>
<guid isPermaLink="true">{assoluto}/{p['n']}</guid>
<pubDate>{format_datetime(p['data'])}</pubDate>
<description><![CDATA[{corpo.replace("]]>", "]]&gt;")}]]></description>
</item>""")
    return f"""<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>{esc(imp['nome'])}</title>
<link>{assoluto}/</link>
<atom:link href="{assoluto}/feed.xml" rel="self" type="application/rss+xml"/>
<description>{esc(imp['descrizione'])}</description>
<language>it</language>
{chr(10).join(voci)}
</channel>
</rss>
"""


def sitemap(imp, pezzi, pagine):
    """Le pagine da far conoscere ai motori di ricerca. /scrivi no: chiede già di non essere indicizzata."""
    a = imp["indirizzo"].rstrip("/")
    righe = [(f"{a}/", pezzi[-1]["data"] if pezzi else None)]
    righe += [(f"{a}/{p['n']}", p["data"]) for p in pezzi]
    righe += [(f"{a}/{nome_archivio(k)}", None) for k in range(1, pagine + 1)]
    righe += [(f"{a}/{nome}", None) for nome in TESTI_INIZIALI]
    voci = "\n".join(f"<url><loc>{esc(u)}</loc>" + (f"<lastmod>{d.date().isoformat()}</lastmod>" if d else "") + "</url>"
                     for u, d in righe)
    return f"""<?xml version="1.0" encoding="utf-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
{voci}
</urlset>
"""


# ---------------------------------------------------------------- costruzione

def copia_base(numeri, foto=None):
    """Copia caratteri, grafiche, stile e script in sito/assets; restituisce le impronte per gli indirizzi."""
    risorse = {}
    for cartella, _, file in os.walk(BASE):
        for nome in file:
            sorgente = os.path.join(cartella, nome)
            rel = os.path.relpath(sorgente, BASE)
            dati = open(sorgente, "rb").read()
            if rel == "sito.js":
                dati = dati.replace(b"/*NUMERI*/[]", json.dumps(numeri, separators=(",", ":")).encode())
                dati = dati.replace(b"/*FOTO*/{}", json.dumps(foto or {}, separators=(",", ":")).encode())
                dati = dati.replace(b'/*ESTENSIONE*/""', json.dumps(ESTENSIONE).encode())
            scrivi(os.path.join("assets", rel), dati)
            risorse[rel.replace(os.sep, "/")] = impronta(dati, 8)
    return risorse


NOME_FILE = re.compile(r"[a-z0-9][a-z0-9._-]*")
AUTORE_PDF = [
    re.compile(rb"/Author\s*\((?!\s*\))"),                                  # /Author (testo)
    re.compile(rb"/Author\s*<(?!\s*(?:FEFF|feff)?\s*>)[0-9A-Fa-f\s]+>"),    # /Author <esadecimale>
    re.compile(rb"<dc:creator>\s*<rdf:Seq>\s*<rdf:li[^>]*>\s*[^<\s]"),      # metadati XMP
]


def copia_files():
    """Copia i file di files/ in sito/files così come sono; restituisce i loro percorsi (es. "gioco.pdf")."""
    nomi = set()
    if not os.path.isdir(FILES):
        return nomi
    for cartella, sottocartelle, file in os.walk(FILES):
        sottocartelle[:] = [d for d in sottocartelle if not d.startswith(".")]
        for nome in sorted(file):
            if nome.startswith("."):
                continue
            sorgente = os.path.join(cartella, nome)
            rel = os.path.relpath(sorgente, FILES).replace(os.sep, "/")
            if not all(NOME_FILE.fullmatch(parte) for parte in rel.split("/")):
                avvisa(f"files/{rel}: nel nome usa solo minuscole senza accenti, numeri, trattini e punti, "
                       f"senza spazi (es. gioco-regole.pdf), altrimenti il link non funziona o viene brutto.")
            dati = open(sorgente, "rb").read()
            if rel.lower().endswith(".pdf") and any(r.search(dati) for r in AUTORE_PDF):
                avvisa(f"files/{rel}: il PDF ha un autore nelle proprietà. Controlla che non sia il tuo nome "
                       f"(in Acrobat: File, Proprietà).")
            scrivi(os.path.join("files", rel), dati)
            nomi.add(rel)
    return nomi


def costruisci():
    if not os.path.exists(IMPOSTAZIONI):
        raise SystemExit("Manca impostazioni.json nella cartella principale dell'archivio.")
    imp = {"percorso": "/", "dominio": "", "ramo": "main", "api": "https://api.github.com",
           "descrizione": "Storie brevi, da leggere mentre aspetti."}
    imp.update(json.load(open(IMPOSTAZIONI, encoding="utf-8")))
    if not imp.get("bozze") and "/" in imp.get("archivio", ""):
        imp["bozze"] = imp["archivio"].split("/")[0] + "/bozze"   # archivio privato delle bozze di /scrivi
    impronte = json.load(open(IMPRONTE, encoding="utf-8")) if os.path.exists(IMPRONTE) else {}

    print("Leggo i pezzi…")
    file = os.listdir(PEZZI) if os.path.isdir(PEZZI) else []
    testi = {int(m.group(1)): f for f in file if (m := re.fullmatch(r"(\d+)\.txt", f, re.I))}
    foto = {int(m.group(1)): f for f in file if (m := re.fullmatch(r"(\d+)\.(jpe?g)", f, re.I))}
    for n, nome in sorted(foto.items()):
        if nome != f"{n}.jpg":
            avvisa(f"#{n}: la foto si chiama {nome}: rinominala {n}.jpg, altrimenti l'editor non la trova.")
    for n in sorted(set(testi) ^ set(foto)):
        avvisa(f"#{n}: c'è {'il testo' if n in testi else 'la foto'} ma non {'la foto' if n in testi else 'il testo'}, lo salto.")

    pezzi = []
    for n in sorted(set(testi) & set(foto)):
        try:
            titolo, alt, paragrafi = leggi_pezzo(n, os.path.join(PEZZI, testi[n]))
            f = prepara_foto(n, os.path.join(PEZZI, foto[n]), impronte)
        except (ValueError, RuntimeError) as e:
            avvisa(f"#{n}: {e}; lo salto.")
            continue
        pezzi.append({"n": n, "titolo": titolo, "alt": alt, "paragrafi": paragrafi, "foto": f,
                      "data": data_pezzo(n, [os.path.join(PEZZI, testi[n]), os.path.join(PEZZI, foto[n])])})
    if not pezzi:
        avvisa("Nessun pezzo ancora: costruisco il sito vuoto (home con una Polaroid vuota, archivio vuoto, editor).")

    numeri = [p["n"] for p in pezzi]
    risorse = copia_base(numeri, {str(p["n"]): [p["foto"]["ver"], p["foto"]["lato"]] for p in pezzi})

    print("Scrivo le pagine…")
    for i, p in enumerate(pezzi):
        prec = numeri[i - 1] if i > 0 else None
        succ = numeri[i + 1] if i < len(numeri) - 1 else None
        altri = [x for x in numeri if x != p["n"]]
        a_caso = altri[int(caso(p["n"], 4) * len(altri))] if altri else None
        pagina = pagina_pezzo(imp, risorse, p, prec, succ, a_caso)
        scrivi(f"{p['n']}.html", pagina)
        if i == len(pezzi) - 1:
            scrivi("index.html", re.sub(r"<title>[^<]*</title>", f"<title>{esc(imp['nome'])}</title>", pagina, count=1))
    if not pezzi:
        scrivi("index.html", pagina_vuota(imp, risorse))
    pagine = max(1, math.ceil(len(pezzi) / PER_PAGINA))
    for k in range(1, pagine + 1):
        scrivi(f"{nome_archivio(k)}.html", pagina_archivio(imp, risorse, pezzi, k, pagine))
    for nome in TESTI_INIZIALI:
        scrivi(f"{nome}.html", pagina_fissa(imp, risorse, leggi_pagina(nome, imp), nome))
    scrivi("404.html", pagina_404(imp, risorse))
    scrivi("feed.xml", feed(imp, pezzi))
    scrivi("sitemap.xml", sitemap(imp, pezzi, pagine))
    scrivi("robots.txt", f"User-agent: *\nAllow: /\n\nSitemap: {imp['indirizzo'].rstrip('/')}/sitemap.xml\n")
    scrivi("scrivi.html", pagina_scrivi(imp, risorse))
    scrivi("scrivi.webmanifest", json.dumps({
        "name": "Scrivi", "short_name": "Scrivi", "start_url": link("scrivi"), "scope": "./",
        "display": "standalone", "background_color": "#1F1914", "theme_color": "#1F1914",
        "icons": [{"src": "assets/grafiche/icona-scrivi-192.png", "sizes": "192x192", "type": "image/png"},
                  {"src": "assets/grafiche/icona-scrivi-512.png", "sizes": "512x512", "type": "image/png"}]},
        ensure_ascii=False, indent=1) + "\n")
    # Dove l'iPhone cerca l'icona da solo quando il browser non legge quella indicata nella pagina
    # (succede aggiungendo il sito alla schermata Home da Firefox).
    scrivi("apple-touch-icon.png", open(os.path.join(BASE, "grafiche", "icona-180.png"), "rb").read())
    # L'app del sito per la schermata Home: si apre sempre sulla home, cioè sull'ultimo pezzo.
    scrivi("sito.webmanifest", json.dumps({
        "id": link("./"), "name": imp["nome"], "short_name": imp["nome"], "description": imp["descrizione"],
        "lang": "it", "start_url": link("./"), "scope": "./",
        "display": "standalone", "background_color": "#1F1914", "theme_color": "#1F1914",
        "icons": [{"src": "assets/grafiche/icona-192.png", "sizes": "192x192", "type": "image/png"},
                  {"src": "assets/grafiche/icona-512.png", "sizes": "512x512", "type": "image/png"}]},
        ensure_ascii=False, indent=1) + "\n")
    scrivi("pezzi.json", json.dumps([{"n": p["n"], "titolo": p["titolo"],
                                      "foto": p["foto"]["url"][min(p["foto"]["tagli"], key=lambda t: abs(t - 480))]}
                                     for p in pezzi],
                                    ensure_ascii=False, separators=(",", ":")) + "\n")
    chiave = os.path.join(RADICE, "chiave.json")
    if os.path.exists(chiave):
        scrivi("chiave.json", open(chiave, "rb").read())
    scrivi(".nojekyll", "")
    if imp.get("dominio"):
        scrivi("CNAME", imp["dominio"].strip() + "\n")
    allegati = copia_files()
    for rel in sorted(citati - allegati):
        avvisa(f"Un testo collega files/{rel}, ma il file non c'è nella cartella files/.")

    # Tolgo da sito/ quello che non serve più (pezzi cancellati, foto sostituite).
    for cartella, _, nomi in os.walk(USCITA, topdown=False):
        for nome in nomi:
            rel = os.path.normpath(os.path.relpath(os.path.join(cartella, nome), USCITA))
            if rel not in scritti:
                os.remove(os.path.join(cartella, nome))
                print(f"  tolgo {rel}")
        if cartella != USCITA and not os.listdir(cartella):
            os.rmdir(cartella)
    for n in list(impronte):
        if int(n) not in numeri:
            del impronte[n]
    with open(IMPRONTE, "w", encoding="utf-8") as f:
        json.dump(impronte, f, indent=1, sort_keys=True)
        f.write("\n")

    fatto = f"Fatto: {len(pezzi)} pezzi, ultimo #{numeri[-1]}." if pezzi else "Fatto: sito vuoto, nessun pezzo."
    print(fatto + (f" Avvisi: {len(avvisi)}." if avvisi else ""))


class Anteprima(http.server.SimpleHTTPRequestHandler):
    """Come GitHub Pages: /42 apre 42.html, un indirizzo che non esiste dà la pagina 404."""

    def __init__(self, *a, **k):
        super().__init__(*a, directory=USCITA, **k)

    def send_head(self):
        percorso = self.path.split("?")[0]
        locale = os.path.join(USCITA, percorso.lstrip("/"))
        if percorso == "/" or os.path.exists(locale):
            return super().send_head()
        if os.path.exists(locale + ".html"):
            self.path = percorso + ".html"
            return super().send_head()
        dati = open(os.path.join(USCITA, "404.html"), "rb").read()
        self.send_response(404)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(dati)))
        self.end_headers()
        return io.BytesIO(dati)


if __name__ == "__main__":
    a = argparse.ArgumentParser(description="Costruisce il sito dalla cartella pezzi/.")
    a.add_argument("--anteprima", action="store_true", help="dopo la costruzione apre il sito su localhost")
    a.add_argument("--porta", type=int, default=8000)
    a.add_argument("--file", metavar="CARTELLA",
                   help="costruisce una copia da aprire con un doppio clic, senza server (link che finiscono in .html)")
    args = a.parse_args()
    if args.file:
        USCITA = os.path.abspath(args.file)
        ESTENSIONE = ".html"
        IMPRONTE = os.path.join(USCITA, "impronte-foto.json")
    costruisci()
    if args.anteprima:
        print(f"Anteprima su http://localhost:{args.porta} (Ctrl+C per chiudere)")
        http.server.ThreadingHTTPServer(("", args.porta), Anteprima).serve_forever()
