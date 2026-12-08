/* Editor /scrivi. Parla direttamente con GitHub dal browser: niente server in mezzo.
   La chiave di GitHub è salvata nell'archivio cifrata (chiave.json) e si apre con la password,
   che Bitwarden compila. Le bozze restano solo in questo browser (IndexedDB, più una copia
   d'emergenza in localStorage quando la pagina si chiude). */
(function () {
  "use strict";

  // Dentro la pagina di un altro sito /scrivi non si apre: nessuno può farci cliccare sopra di nascosto.
  if (window.top !== window.self) { document.body.textContent = ""; return; }

  var cfg = document.body.dataset;          // archivio, ramo, api, sito
  var API = (cfg.api || "https://api.github.com").replace(/\/$/, "");
  var ARCH = cfg.archivio || "";
  var RAMO = cfg.ramo || "main";
  var LATO_MAX = 2048;                       // foto più grandi vengono ridotte
  var ITER = 600000;                         // giri di PBKDF2 per la password

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var token = null;
  var pezziOnline = [];                      // [{n, titolo}]
  var ritirati = [];                         // [{n, titolo, file: {"4.txt": sha, …}, quando}]
  var bozza = null;                          // pezzo aperto nell'editor

  // ---------------------------------------------------------------- utilità

  function mostra(id) {
    document.querySelectorAll(".scrivi-vista").forEach(function (v) { v.hidden = v.id !== id; });
    window.scrollTo(0, 0);
  }
  function testo(el, t) { el.textContent = t; }
  function b64(buf) {
    var bytes = new Uint8Array(buf), s = "", passo = 0x8000;
    for (var i = 0; i < bytes.length; i += passo) s += String.fromCharCode.apply(null, bytes.subarray(i, i + passo));
    return btoa(s);
  }
  function deb64(s) {
    var bin = atob(s.replace(/\s/g, "")), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function utf8(s) { return new TextEncoder().encode(s); }
  function daUtf8(b) { return new TextDecoder().decode(b); }
  function oggi(d) {
    return new Date(d).toLocaleString("it-IT", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }
  function chiedi(domanda, si, evidenzia) {
    return new Promise(function (ok) {
      var c = $("#conferma");
      testo($("#conferma-testo"), domanda);
      testo($("#conferma-si"), "[ " + si + " ]");
      // evidenzia: true per pubblicare (evidenziatore), "pericolo" per eliminare o nascondere (rosso)
      $("#conferma-si").classList.toggle("primario", evidenzia === true);
      $("#conferma-si").classList.toggle("pericolo", evidenzia === "pericolo");
      c.hidden = false;
      $("#conferma-si").focus();
      function fine(v) { c.hidden = true; $("#conferma-si").onclick = $("#conferma-no").onclick = null; ok(v); }
      $("#conferma-si").onclick = function () { fine(true); };
      $("#conferma-no").onclick = function () { fine(false); };
    });
  }

  // ---------------------------------------------------------------- cifratura della chiave

  async function derivaChiave(password, sale) {
    var base = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", salt: sale, iterations: ITER, hash: "SHA-256" },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function cifra(tok, password) {
    var sale = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    var k = await derivaChiave(password, sale);
    var dati = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, k, utf8(tok));
    return { v: 1, kdf: "PBKDF2-SHA256", iter: ITER, sale: b64(sale), iv: b64(iv), dati: b64(dati) };
  }
  async function decifra(c, password) {
    var k = await derivaChiave(password, deb64(c.sale));
    var chiaro = await crypto.subtle.decrypt({ name: "AES-GCM", iv: deb64(c.iv) }, k, deb64(c.dati));
    return daUtf8(chiaro);
  }

  // ---------------------------------------------------------------- GitHub

  async function gh(metodo, percorso, corpo, t) {
    var r = await fetch(API + "/repos/" + ARCH + percorso, {
      method: metodo,
      headers: {
        "Authorization": "Bearer " + (t || token),
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json"
      },
      body: corpo ? JSON.stringify(corpo) : undefined,
      cache: "no-store"
    });
    var dati = r.status === 204 ? null : await r.json().catch(function () { return null; });
    if (!r.ok) {
      var e = new Error((dati && dati.message) || ("GitHub ha risposto " + r.status));
      e.stato = r.status;
      throw e;
    }
    return dati;
  }
  function spiegaErrore(e) {
    if (e.stato === 401) return "GitHub non riconosce la chiave: forse è scaduta o è stata revocata. Rifalla con [ cambia password o chiave ], in fondo all'elenco.";
    if (e.stato === 403) return "La chiave non ha i permessi giusti (servono Contents: lettura e scrittura).";
    if (e.stato === 404) return "Archivio non trovato: controlla il nome in impostazioni.json e i permessi della chiave.";
    if (e instanceof TypeError) return "Niente connessione con GitHub. Riprova quando c'è rete: la bozza è salvata.";
    return e.message;
  }
  async function grezzo(percorso, ref) {
    var r = await fetch(API + "/repos/" + ARCH + "/contents/" + percorso + "?ref=" + (ref || RAMO), {
      headers: { "Authorization": "Bearer " + token, "Accept": "application/vnd.github.raw+json", "X-GitHub-Api-Version": "2022-11-28" },
      cache: "no-store"
    });
    if (!r.ok) throw Object.assign(new Error("GitHub ha risposto " + r.status), { stato: r.status });
    return r.arrayBuffer();
  }
  async function leggiFileGrezzo(percorso, ref) {
    return new Blob([await grezzo(percorso, ref)], { type: "image/jpeg" });
  }
  async function leggiFile(percorso) {
    var f = await gh("GET", "/contents/" + percorso + "?ref=" + RAMO);
    return deb64(f.content);
  }
  // La cartella pezzi/ com'è in un dato albero: i file e l'elenco dei pezzi ritirati.
  async function cartellaPezzi(treeSha) {
    var radice = await gh("GET", "/git/trees/" + treeSha);
    var cartella = radice.tree.find(function (e) { return e.path === "pezzi" && e.type === "tree"; });
    if (!cartella) return { voci: [], ritirati: [] };
    var dentro = await gh("GET", "/git/trees/" + cartella.sha);
    var r = dentro.tree.find(function (e) { return e.path === "ritirati.json"; });
    var lista = r ? JSON.parse(daUtf8(deb64((await gh("GET", "/git/blobs/" + r.sha)).content.replace(/\s/g, "")))) : [];
    return { voci: dentro.tree, ritirati: lista };
  }
  // Tutti i numeri già usati, ritirati compresi: un numero non si riusa mai.
  async function numeriNellArchivio(treeSha) {
    var c = await cartellaPezzi(treeSha), n = {};
    c.voci.forEach(function (e) { var m = /^(\d+)\.(txt|jpe?g)$/i.exec(e.path); if (m) n[+m[1]] = 1; });
    c.ritirati.forEach(function (r) { n[r.n] = 1; });
    return Object.keys(n).map(Number);
  }

  // Un solo commit con tutti i file: GitHub costruisce il sito una volta sola.
  async function pubblica(costruisciFile, messaggio) {
    for (var tentativo = 0; tentativo < 2; tentativo++) {
      var ref = await gh("GET", "/git/ref/heads/" + RAMO);
      var padre = await gh("GET", "/git/commits/" + ref.object.sha);
      var lavoro = await costruisciFile(padre.tree.sha);
      var voci = [];
      for (var i = 0; i < lavoro.file.length; i++) {
        var f = lavoro.file[i];
        if (f.cancella) { voci.push({ path: f.percorso, mode: "100644", type: "blob", sha: null }); continue; }
        var blobSha = f.sha || (await gh("POST", "/git/blobs", { content: b64(f.dati), encoding: "base64" })).sha;
        voci.push({ path: f.percorso, mode: "100644", type: "blob", sha: blobSha });
      }
      var albero = await gh("POST", "/git/trees", { base_tree: padre.tree.sha, tree: voci });
      var commit = await gh("POST", "/git/commits", {
        message: messaggio(lavoro), tree: albero.sha, parents: [ref.object.sha],
        author: { name: "sito", email: "41898282+github-actions[bot]@users.noreply.github.com" }
      });
      try {
        await gh("PATCH", "/git/refs/heads/" + RAMO, { sha: commit.sha });
        return { sha: commit.sha, lavoro: lavoro };
      } catch (e) {
        if (e.stato !== 422 || tentativo) throw e;   // qualcuno ha pubblicato nel frattempo: si riprova una volta
      }
    }
  }
  async function seguiCostruzione(sha, n) {
    var stato = $("#stato");
    var link = cfg.sito ? ' <a href="' + cfg.sito + "/" + n + '">apri</a>' : "";
    for (var i = 0; i < 40; i++) {
      await new Promise(function (ok) { setTimeout(ok, i ? 8000 : 4000); });
      try {
        var r = await gh("GET", "/actions/runs?head_sha=" + sha);
        var run = r.workflow_runs && r.workflow_runs[0];
        if (run && run.status === "completed") {
          stato.innerHTML = run.conclusion === "success"
            ? "Online: " + (typeof n === "number" ? "#" + n : n) + "." + link
            : "La costruzione del sito non è andata a buon fine: guarda il registro su GitHub, alla voce Actions.";
          return;
        }
        testo(stato, "Pubblicato. GitHub sta costruendo il sito…");
      } catch (e) {
        testo(stato, "Pubblicato. Sarà online tra un paio di minuti.");
        return;
      }
    }
  }

  // ---------------------------------------------------------------- bozze (IndexedDB, solo su questo dispositivo)

  var db = new Promise(function (ok, ko) {
    var r = indexedDB.open("scrivi", 1);
    r.onupgradeneeded = function () { r.result.createObjectStore("bozze", { keyPath: "id" }); };
    r.onsuccess = function () { ok(r.result); };
    r.onerror = function () { ko(r.error); };
  });
  async function archivioBozze(modo, fare) {
    var d = await db;
    return new Promise(function (ok, ko) {
      var t = d.transaction("bozze", modo), s = t.objectStore("bozze"), r = fare(s);
      t.oncomplete = function () { ok(r && r.result); };
      t.onerror = function () { ko(t.error); };
    });
  }
  var salvaBozza = (function () {
    var timer;
    return function (subito) {
      clearTimeout(timer);
      var fai = function () {
        if (!bozza || !bozza.modificata) return Promise.resolve();
        bozza.aggiornata = Date.now();
        testo($("#stato"), "Bozza salvata su questo dispositivo.");
        return archivioBozze("readwrite", function (s) { return s.put(bozza); });
      };
      if (subito) return fai();
      timer = setTimeout(fai, 700);
      return Promise.resolve();
    };
  })();
  // Se la pagina va in secondo piano o si chiude, la bozza si salva subito: sull'iPhone una pagina
  // in secondo piano può essere chiusa senza avviso. IndexedDB però scrive con calma e una pagina che
  // si chiude può non fare in tempo: per questo titolo, alt text e testo vanno anche in una copia
  // d'emergenza in localStorage, che si scrive all'istante. Se la pagina torna visibile la copia
  // non serve più; se invece è stata chiusa, alla riapertura dell'elenco torna nella bozza.
  var EMERGENZA = "scrivi-bozza-emergenza";
  function copiaEmergenza() {
    if (!bozza || !bozza.modificata) return;
    try {
      localStorage.setItem(EMERGENZA, JSON.stringify({ id: bozza.id, titolo: bozza.titolo || "", alt: bozza.alt || "",
        testo: bozza.testo || "", aggiornata: Date.now() }));
    } catch (e) { /* senza localStorage resta il salvataggio normale */ }
  }
  function nascosta() { copiaEmergenza(); salvaBozza(true); }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") nascosta();
    else try { localStorage.removeItem(EMERGENZA); } catch (e) {}
  });
  window.addEventListener("pagehide", nascosta);
  async function recuperaEmergenza() {
    var c = null;
    try { c = JSON.parse(localStorage.getItem(EMERGENZA)); } catch (e) {}
    if (!c || !c.id) return;
    var b = await archivioBozze("readonly", function (s) { return s.get(c.id); });
    if (b && b.aggiornata >= c.aggiornata) { localStorage.removeItem(EMERGENZA); return; }   // la bozza vera è già più nuova
    try {
      var m;
      if (!b && (m = /^online-(\d+)$/.exec(c.id))) b = await pezzoOnline(+m[1]);
      else if (!b && (m = /^pagina-(.+)$/.exec(c.id))) b = await paginaOnline(m[1]);
      else if (!b) b = { id: c.id, taglio: { z: 1, x: 0, y: 0 } };
    } catch (e) { return; }   // senza rete si riprova alla prossima apertura
    await archivioBozze("readwrite", function (s) {
      return s.put(Object.assign(b, { titolo: c.titolo, alt: c.alt, testo: c.testo, aggiornata: c.aggiornata, modificata: true }));
    });
    localStorage.removeItem(EMERGENZA);
  }

  // Il nome del sito riporta al sito vero: dall'editor, prima si salva la bozza.
  document.querySelectorAll("#editor .nome-sito").forEach(function (a) {
    a.addEventListener("click", function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey) { salvaBozza(true); return; }
      e.preventDefault();
      var dove = a.href;
      salvaBozza(true).then(function () { location.href = dove; }, function () { location.href = dove; });
    });
  });

  // ---------------------------------------------------------------- foto
  // La foto si tiene intera (bozza.originale) con il taglio scelto (bozza.taglio: z, x, y).
  // z = 1: la foto copre il quadrato; sotto 1 si rimpicciolisce fino a vedersi tutta; sopra 1 si ingrandisce.
  // x, y: spostamento del centro della foto, in frazioni del lato del quadrato.
  // Il file quadrato si prepara solo al momento di pubblicare.

  var FONDO_VUOTO = "#120F0C";   // dove la foto non arriva: come pellicola non esposta
  var foto = null;               // { bmp, w, h, jpeg, orient, exif, gps }

  function leggiExif(buf) {
    var d = new DataView(buf), i = 2, r = { jpeg: false, gps: false, orient: 1, exif: false };
    if (d.byteLength < 4 || d.getUint16(0) !== 0xFFD8) return r;
    r.jpeg = true;
    while (i + 4 <= d.byteLength) {
      if (d.getUint8(i) !== 0xFF) { i++; continue; }
      var m = d.getUint8(i + 1);
      if (m === 0xDA || m === 0xD9) break;
      if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7) || m === 0xFF) { i += m === 0xFF ? 1 : 2; continue; }
      var lung = d.getUint16(i + 2);
      if (m === 0xE1 || m === 0xED || m === 0xFE) r.exif = true;
      if (m === 0xE1 && d.getUint32(i + 4) === 0x45786966) {   // "Exif"
        try {
          var t = i + 10, le = d.getUint16(t) === 0x4949;
          var ifd = t + d.getUint32(t + 4, le), voci = d.getUint16(ifd, le);
          for (var k = 0; k < voci; k++) {
            var p = ifd + 2 + 12 * k, tag = d.getUint16(p, le);
            if (tag === 0x8825) r.gps = true;
            if (tag === 0x0112) r.orient = d.getUint16(p + 8, le);
          }
        } catch (e) { /* EXIF rovinato: si toglie comunque */ }
      }
      i += 2 + lung;
    }
    return r;
  }
  // Toglie EXIF, XMP, IPTC e commenti senza ricomprimere: il profilo colore resta.
  function senzaExif(buf) {
    var src = new Uint8Array(buf), d = new DataView(buf), parti = [src.subarray(0, 2)], i = 2;
    while (i + 4 <= src.length) {
      var m = src[i + 1];
      if (m === 0xDA) { parti.push(src.subarray(i)); break; }
      var lung = d.getUint16(i + 2);
      if (m !== 0xE1 && m !== 0xED && m !== 0xFE) parti.push(src.subarray(i, i + 2 + lung));
      i += 2 + lung;
    }
    return new Blob(parti, { type: "image/jpeg" });
  }
  async function caricaFoto(blob) {
    var buf = await blob.arrayBuffer();
    var info = leggiExif(buf);
    var bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
    foto = Object.assign(info, { bmp: bmp, w: bmp.width, h: bmp.height });
    var img = $("#foto-img");
    if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
    img.dataset.url = img.src = URL.createObjectURL(blob);
  }
  function misureTaglio(t) {
    var w = foto.w, h = foto.h;
    return { bw: (w >= h ? w / h : 1) * t.z, bh: (h >= w ? h / w : 1) * t.z };
  }
  function limita(t) {
    var zmin = Math.min(foto.w, foto.h) / Math.max(foto.w, foto.h);
    t.z = Math.min(4, Math.max(zmin, t.z));
    var m = misureTaglio(t), mx = Math.abs(m.bw - 1) / 2, my = Math.abs(m.bh - 1) / 2;
    t.x = Math.min(mx, Math.max(-mx, t.x));
    t.y = Math.min(my, Math.max(-my, t.y));
    if (Math.abs(t.z - 1) < 0.004) t.z = 1;
    return t;
  }
  function disegnaTaglio() {
    if (!foto) return;
    var t = bozza.taglio, m = misureTaglio(t), img = $("#foto-img");
    img.style.width = (m.bw * 100) + "%";
    img.style.height = (m.bh * 100) + "%";
    img.style.left = (50 + t.x * 100) + "%";
    img.style.top = (50 + t.y * 100) + "%";
  }
  function tagliato() { var t = bozza.taglio; return t.z !== 1 || t.x !== 0 || t.y !== 0; }

  // Il file da pubblicare: se la foto è già quadrata e non è stata toccata, è lo stesso file senza EXIF.
  async function fileDaPubblicare() {
    if (foto.jpeg && foto.orient === 1 && foto.w === foto.h && foto.w <= LATO_MAX && !tagliato()) {
      return senzaExif(await bozza.originale.arrayBuffer());
    }
    var t = bozza.taglio, m = misureTaglio(t);
    var lato = Math.max(1, Math.min(LATO_MAX, Math.round(Math.min(foto.w, foto.h) / t.z)));
    var c = document.createElement("canvas");
    c.width = c.height = lato;
    var g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.fillStyle = FONDO_VUOTO;
    g.fillRect(0, 0, lato, lato);
    var dw = m.bw * lato, dh = m.bh * lato;
    g.drawImage(foto.bmp, lato / 2 + t.x * lato - dw / 2, lato / 2 + t.y * lato - dh / 2, dw, dh);
    return new Promise(function (ok) { c.toBlob(ok, "image/jpeg", 0.92); });
  }
  function noteFoto() {
    var n = [];
    if (!foto) return n;
    if (foto.w !== foto.h && !tagliato()) n.push("La foto non è quadrata (" + foto.w + " × " + foto.h + "): ora è centrata; con [ regola ] scegli tu la parte da tenere.");
    if (foto.gps) n.push("C'era la posizione nei dati della foto: la tolgo, insieme agli altri dati EXIF.");
    else if (foto.exif) n.push("Tolgo i dati EXIF della foto.");
    var t = bozza.taglio, lato = Math.min(LATO_MAX, Math.round(Math.min(foto.w, foto.h) / t.z));
    if (lato < 1200) n.push("La parte scelta è piccola (" + lato + " px): in grande si vedrà sgranata.");
    if (t.z < 1) n.push("La foto non riempie il quadrato: dove non arriva resta scuro.");
    return n;
  }

  // ---------------------------------------------------------------- testo del pezzo

  function pulisci(t) { return t.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, ""); }
  function inTxt(b) { return pulisci(b.titolo).replace(/\n/g, " ") + "\n" + pulisci(b.alt).replace(/\n/g, " ") + "\n\n" + pulisci(b.testo) + "\n"; }
  function daTxt(s) {
    var r = s.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
    return { titolo: (r[0] || "").trim(), alt: (r[1] || "").trim(), testo: r.slice(2).join("\n").replace(/^\n+|\n+$/g, "") };
  }
  function misura(parole) {
    var fasce = [[0, 40, "micro"], [41, 80, "brevissimo"], [150, 200, "breve"], [280, 350, "medio"], [420, 500, "lungo"]];
    if (!parole) return "";
    for (var i = 0; i < fasce.length; i++) {
      if (parole >= fasce[i][0] && parole <= fasce[i][1]) return fasce[i][2];
      if (fasce[i + 1] && parole > fasce[i][1] && parole < fasce[i + 1][0]) return "tra " + fasce[i][2] + " e " + fasce[i + 1][2];
    }
    return "oltre il lungo (massimo 500)";
  }

  // ---------------------------------------------------------------- editor

  var area = $("#testo"), specchio = $("#specchio"), titoloEl = $("#titolo");

  // ---------------------------------------------------------------- stili e link nello specchio

  var CORSIVO = /(?<![\p{L}\p{N}_*])\*(?=\S)([^*\n]*?\S)\*(?![\p{L}\p{N}_*])/gu;
  function escSpecchio(t) { return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  var LINK = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g;
  // Gli stili come sul sito, con i segni in grigio. Il grassetto prima del corsivo (** non è un corsivo vuoto).
  var STILI = [
    [/(?<![\p{L}\p{N}_*])\*\*(?=\S)([^\n]*?\S)\*\*(?![\p{L}\p{N}_*])/gu, "**", "<strong>", "</strong>"],
    [/(?<![\p{L}\p{N}_~])~~(?=\S)([^\n]*?\S)~~(?![\p{L}\p{N}_~])/gu, "~~", "<s>", "</s>"],
    [/(?<![\p{L}\p{N}_=])==(?=\S)([^\n]*?\S)==(?![\p{L}\p{N}_=])/gu, "==", "<mark>", "</mark>"],
    [/(?<![\p{L}\p{N}_])__(?=\S)([^\n]*?\S)__(?![\p{L}\p{N}_])/gu, "__", '<u class="sotto">', "</u>"]
  ];
  function stiliSpecchio(t) {
    STILI.forEach(function (r) {
      var segno = '<span class="ast">' + r[1] + "</span>";
      t = t.replace(r[0], function (_, dentro) { return segno + r[2] + dentro + r[3] + segno; });
    });
    return t.replace(CORSIVO, '<span class="ast">*</span><em>$1</em><span class="ast">*</span>');
  }
  function rigaSpecchio(r) {
    var e = escSpecchio(r), fuori = "", ultimo = 0, m;
    LINK.lastIndex = 0;
    while ((m = LINK.exec(e))) {
      fuori += stiliSpecchio(e.slice(ultimo, m.index)) +
        '<span class="ast">[</span><u' + (/^mailto:/.test(m[2]) ? ' class="giallo"' : "") + ">" + stiliSpecchio(m[1]) +
        '</u><span class="ast">](' + m[2] + ")</span>";
      ultimo = LINK.lastIndex;
    }
    return fuori + stiliSpecchio(e.slice(ultimo));
  }

  // Mette o toglie un segno (*, **, ~~, ==, __) intorno alla parte selezionata.
  // Con gli asterischi conta quanti ce ne sono: *** è grassetto più corsivo, e Ctrl+I toglie solo il corsivo.
  function avvolgi(segno) {
    var a = area.selectionStart, b = area.selectionEnd, v = area.value, n = segno.length, c;
    if (segno[0] === "*") {
      var sx = 0, dx = 0;
      while (v.charAt(a - 1 - sx) === "*") sx++;
      while (v.charAt(b + dx) === "*") dx++;
      c = n === 1 ? sx % 2 === 1 && dx % 2 === 1 : sx >= 2 && dx >= 2;
    } else {
      c = v.slice(a - n, a) === segno && v.slice(b, b + n) === segno;
    }
    if (b > a && c) {   // c'è già: lo tolgo
      area.setRangeText(v.slice(a, b), a - n, b + n, "select");
    } else {
      area.setRangeText(segno + v.slice(a, b) + segno, a, b, "end");
      area.setSelectionRange(a + n, b + n);
    }
    area.focus();
    area.dispatchEvent(new Event("input"));
  }
  // Link: le parole selezionate tra quadre, e "https://" già selezionato, pronto per incollarci sopra l'indirizzo.
  function collega() {
    var a = area.selectionStart, b = area.selectionEnd, parole = area.value.slice(a, b) || "parole";
    area.setRangeText("[" + parole + "](https://)", a, b, "end");
    if (a === b) area.setSelectionRange(a + 1, a + 1 + parole.length);
    else area.setSelectionRange(a + parole.length + 3, a + parole.length + 11);
    area.focus();
    area.dispatchEvent(new Event("input"));
  }
  var TASTI = { i: "*", b: "**", e: "==", u: "__" };
  area.addEventListener("keydown", function (e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    var k = e.key.toLowerCase();
    if (e.shiftKey && k === "x") { e.preventDefault(); avvolgi("~~"); return; }
    if (e.shiftKey) return;
    if (TASTI[k]) { e.preventDefault(); avvolgi(TASTI[k]); }
    else if (k === "k") { e.preventDefault(); collega(); }
  });

  // vista telefono
  $("#vista").addEventListener("click", function () {
    var si = document.documentElement.classList.toggle("vista-telefono");
    testo($("#vista"), si ? "[ vista computer ]" : "[ vista telefono ]");
    disegnaSpecchio();
  });

  // [ annulla modifiche ]: butta le correzioni non pubblicate e riapre il pezzo com'è online
  $("#annulla-correzioni").addEventListener("click", async function () {
    var n = bozza.n;
    if (!bozza.modificata) return;
    var cosa = bozza.pagina ? "alla pagina " + bozza.pagina : "al pezzo #" + n;
    if (!(await chiedi("Annullo le modifiche non pubblicate " + cosa + " e torno alla versione online? Non si recuperano.", "sì, annulla le modifiche"))) return;
    await archivioBozze("readwrite", function (s) { return s.delete(bozza.id); });
    bozza.modificata = false;
    var dove = window.scrollY;
    testo($("#stato"), "Torno alla versione online…");
    try {
      await apriEditor(bozza.pagina ? await paginaOnline(bozza.pagina) : await pezzoOnline(n), true);
      window.scrollTo(0, dove);
      testo($("#stato"), "Modifiche annullate: il pezzo è com'è online.");
    } catch (e) {
      testo($("#stato"), spiegaErrore(e));
    }
  });

  function disegnaSpecchio() {
    var righe = area.value.split("\n");
    specchio.innerHTML = righe.map(function (r, i) {
      var att = r.trim() && i > 0 && righe[i - 1].trim();
      return "<div" + (att ? ' class="attaccata"' : "") + ">" + (r ? rigaSpecchio(r) : "​") + "</div>";
    }).join("");
    cresci(area, function () { return Math.max(area.scrollHeight, specchio.scrollHeight); });
    altezzaAlt();
    var parole = (area.value.match(/\S+/g) || []).length, dove = misura(parole), qui = false;
    testo($("#num-parole"), parole);
    document.querySelectorAll("#scala li").forEach(function (li) {
      var dentro = parole >= +li.dataset.da && parole <= +li.dataset.a;
      li.classList.toggle("qui", dentro);
      qui = qui || dentro;
    });
    testo($("#un-parole"), (parole === 1 ? "parola" : "parole") + (parole && !qui ? " · " + dove : ""));
    statoPezzo();
  }
  // la riga in cima ai dettagli: che pezzo è e se ha modifiche non pubblicate
  function statoPezzo() {
    if (!bozza) return;
    var giaOnline = !!(bozza.n || bozza.pagina);
    testo($("#stato-pezzo"), bozza.pagina ? "pagina " + bozza.pagina + " · online"
      : bozza.n ? "#" + bozza.n + " · online" : "nuovo · #" + numeroProssimo() + " provvisorio");
    testo($("#stato-modifiche"), giaOnline && bozza.modificata ? "modifiche non pubblicate" : "");
    $("#annulla-correzioni").disabled = !(giaOnline && bozza.modificata);
    $("#elimina-nuovo").hidden = giaOnline;
    var online = $("#online");
    online.hidden = !giaOnline;
    if (giaOnline) online.href = new URL(String(bozza.pagina || bozza.n), location.href).href;
  }
  function scriviNote() {
    var note = $("#note-foto");
    note.innerHTML = "";
    (bozza.fotoNuova ? noteFoto() : []).forEach(function (t) { var p = document.createElement("p"); p.className = "avviso"; p.textContent = t; note.appendChild(p); });
  }
  async function mostraFoto() {
    var c = !!bozza.originale;
    foto = null;
    if (c) { await caricaFoto(bozza.originale); limita(bozza.taglio); disegnaTaglio(); }
    $("#foto-img").hidden = !c; $("#foto-vuota").hidden = c;
    $("#comandi-foto").hidden = !c;
    regola(false);
    scriviNote();
  }
  function numeroProssimo() {
    return pezziOnline.concat(ritirati).reduce(function (m, p) { return Math.max(m, p.n); }, 0) + 1;
  }
  function apriEditor(b, restaQui) {
    bozza = b;
    document.documentElement.classList.toggle("modo-pagina", !!b.pagina);
    if (b.pagina) {
      titoloEl.className = "ev t1";
      titoloEl.textContent = b.titolo || "";
      area.value = b.testo || "";
      testo($("#stato"), "");
      document.querySelectorAll(".solo-online").forEach(function (x) { x.hidden = false; });
      $("#box-versioni").hidden = true;
      foto = null;
      if (!restaQui) mostra("editor");
      disegnaSpecchio();
      return Promise.resolve();
    }
    var n = b.n || numeroProssimo();
    var pol = $("#polaroid");
    pol.className = "polaroid p" + (n % 3);
    pol.style.setProperty("--inclina", INCLINAZIONI[n % 7] + "deg");
    stileMano(pol, n);
    testo($("#mano"), "#" + n);
    titoloEl.className = "ev t" + (n % 3);
    titoloEl.textContent = b.titolo || "";
    area.value = b.testo || "";
    $("#alt").value = b.alt || "";
    testo($("#stato"), "");
    document.querySelectorAll(".solo-online").forEach(function (x) { x.hidden = !b.n; });
    $("#box-versioni").hidden = true;
    if (!restaQui) mostra("editor");
    disegnaSpecchio();
    return mostraFoto();
  }

  titoloEl.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); area.focus(); } });
  titoloEl.addEventListener("paste", function (e) {
    e.preventDefault();
    document.execCommand("insertText", false, (e.clipboardData.getData("text/plain") || "").replace(/\s+/g, " "));
  });
  titoloEl.addEventListener("input", function () {
    if (!titoloEl.textContent.trim() && titoloEl.innerHTML) titoloEl.innerHTML = "";
    bozza.titolo = titoloEl.textContent; bozza.modificata = true; statoPezzo(); salvaBozza();
  });
  area.addEventListener("input", function () { bozza.testo = area.value; bozza.modificata = true; disegnaSpecchio(); salvaBozza(); });
  // il campo del testo alternativo cresce con il testo, senza barra di scorrimento
  function altezzaAlt() { var t = $("#alt"); cresci(t, function () { return t.scrollHeight + 2; }); }

  // Adatta l'altezza di un campo al suo testo. Per misurarlo l'altezza torna un attimo "auto":
  // il contenitore tiene ferma la sua, così la pagina non si accorcia e il browser non la fa
  // saltare verso l'alto (Safari, che non ha lo scroll anchoring di Chrome).
  function cresci(campo, altezza) {
    var box = campo.parentNode;
    box.style.minHeight = box.offsetHeight + "px";
    campo.style.height = "auto";
    campo.style.height = altezza() + "px";
    box.style.minHeight = "";
  }
  $("#alt").addEventListener("input", function () { bozza.alt = $("#alt").value; bozza.modificata = true; altezzaAlt(); statoPezzo(); salvaBozza(); });
  window.addEventListener("resize", function () { if (bozza) disegnaSpecchio(); });

  function scegliFoto() { $("#file-foto").click(); }
  $("#foto-vuota").addEventListener("click", scegliFoto);
  $("#cambia-foto").addEventListener("click", scegliFoto);
  $("#file-foto").addEventListener("change", async function () {
    var f = this.files[0];
    this.value = "";
    if (!f) return;
    testo($("#stato"), "Preparo la foto…");
    var prima = { originale: bozza.originale, taglio: bozza.taglio, fotoNuova: bozza.fotoNuova };
    try {
      bozza.originale = f.slice(0, f.size, f.type || "image/jpeg");
      bozza.taglio = { z: 1, x: 0, y: 0 };
      bozza.fotoNuova = true; bozza.modificata = true;
      await mostraFoto();
      statoPezzo();
      salvaBozza(true);
    } catch (e) {
      Object.assign(bozza, prima);
      await mostraFoto().catch(function () {});
      testo($("#stato"), "Non riesco a leggere questa foto: usa un JPG.");
    }
  });

  // regolare la foto: trascinare per spostarla, pizzicare o usare la rotella (o [ − ] [ + ]) per la misura
  var regolando = false, tocchi = {};
  function regola(si) {
    regolando = si && !!foto;
    $("#finestra").classList.toggle("regolando", regolando);
    $("#regola").hidden = $("#cambia-foto").hidden = regolando; $("#comandi-regola").hidden = !regolando;
  }
  function cambiaTaglio(fn) {
    fn(bozza.taglio); limita(bozza.taglio); disegnaTaglio();
    bozza.fotoNuova = true; bozza.modificata = true; scriviNote(); statoPezzo(); salvaBozza();
  }
  $("#regola").addEventListener("click", function () { regola(true); });
  $("#fatto").addEventListener("click", function () { regola(false); });
  $("#piu").addEventListener("click", function () { cambiaTaglio(function (t) { t.z *= 1.12; }); });
  $("#meno").addEventListener("click", function () { cambiaTaglio(function (t) { t.z /= 1.12; }); });
  $("#centra").addEventListener("click", function () { cambiaTaglio(function (t) { t.z = 1; t.x = 0; t.y = 0; }); });
  var fin = $("#finestra");
  fin.addEventListener("pointerdown", function (e) {
    if (!regolando) return;
    e.preventDefault();
    fin.setPointerCapture(e.pointerId);
    tocchi[e.pointerId] = { x: e.clientX, y: e.clientY };
  });
  fin.addEventListener("pointermove", function (e) {
    if (!regolando || !tocchi[e.pointerId]) return;
    var lato = fin.getBoundingClientRect().width, ids = Object.keys(tocchi);
    if (ids.length === 1) {
      var p = tocchi[e.pointerId], dx = (e.clientX - p.x) / lato, dy = (e.clientY - p.y) / lato;
      cambiaTaglio(function (t) { t.x += dx; t.y += dy; });
    } else if (ids.length === 2) {
      var altro = tocchi[+ids[0] === e.pointerId ? ids[1] : ids[0]], vecchio = tocchi[e.pointerId];
      var d0 = Math.hypot(vecchio.x - altro.x, vecchio.y - altro.y), d1 = Math.hypot(e.clientX - altro.x, e.clientY - altro.y);
      if (d0 > 0) cambiaTaglio(function (t) { t.z *= d1 / d0; });
    }
    tocchi[e.pointerId] = { x: e.clientX, y: e.clientY };
  });
  ["pointerup", "pointercancel"].forEach(function (ev) { fin.addEventListener(ev, function (e) { delete tocchi[e.pointerId]; }); });
  fin.addEventListener("wheel", function (e) {
    if (!regolando) return;
    e.preventDefault();
    cambiaTaglio(function (t) { t.z *= Math.exp(-e.deltaY * 0.0015); });
  }, { passive: false });

  $("#torna-elenco").addEventListener("click", function () { salvaBozza(true); apriElenco(); });
  // [ salva ]: mette da parte la bozza su questo dispositivo e torna all'elenco, dicendolo.
  $("#salva").addEventListener("click", async function () {
    var b = bozza, cosa = !b.modificata ? "" :
      b.pagina ? "Modifiche alla pagina " + b.pagina + " salvate su questo dispositivo: non sono ancora online." :
      b.n ? "Correzioni al pezzo #" + b.n + " salvate su questo dispositivo: non sono ancora online." :
      "Bozza salvata su questo dispositivo.";
    try { await salvaBozza(true); }
    catch (e) { testo($("#stato"), "Non riesco a salvare la bozza su questo dispositivo."); return; }
    testo($("#stato-elenco"), cosa);
    apriElenco();
  });

  // [ elimina ]: solo per un pezzo nuovo, mai pubblicato. Butta la bozza e torna all'elenco.
  $("#elimina-nuovo").addEventListener("click", async function () {
    if (bozza.n) return;
    var tit = (bozza.titolo || "").trim();
    if (!(await chiedi("Elimino definitivamente la bozza" + (tit ? " \"" + tit + "\"" : " di questo pezzo nuovo") + "?", "sì, elimina", "pericolo"))) return;
    var id = bozza.id;
    bozza.modificata = false;
    await archivioBozze("readwrite", function (s) { return s.delete(id); });
    await apriElenco();
    testo($("#stato-elenco"), "Pezzo nuovo eliminato.");
  });

  $("#pubblica").addEventListener("click", async function () {
    if (bozza.pagina) return pubblicaPagina(this);
    var mancano = [];
    if (!bozza.originale) mancano.push("la foto");
    if (!(bozza.titolo || "").trim()) mancano.push("il titolo");
    if (!(bozza.alt || "").trim()) mancano.push("l'alt text della foto");
    if (!(bozza.testo || "").trim()) mancano.push("il testo");
    if (mancano.length) { testo($("#stato"), "Prima di pubblicare manca " + mancano.join(", ") + "."); return; }
    var nuovo = !bozza.n;
    var ok = await chiedi(nuovo ? "Pubblico il pezzo? Diventa subito la home del sito." : "Pubblico le correzioni al pezzo #" + bozza.n + "?",
                          nuovo ? "sì, pubblica" : "sì, correggi", true);
    if (!ok) return;
    salvaBozza(true);
    var bottone = this;
    bottone.disabled = true;
    testo($("#stato"), "Pubblico…");
    try {
      var b = bozza;
      var esito = await pubblica(async function (treeSha) {
        var n = b.n;
        if (!n) {
          var esistenti = await numeriNellArchivio(treeSha);
          n = esistenti.reduce(function (m, x) { return Math.max(m, x); }, 0) + 1;
        }
        var file = [{ percorso: "pezzi/" + n + ".txt", dati: utf8(inTxt(b)) }];
        if (b.originale && b.fotoNuova) {
          var pronta = await fileDaPubblicare();
          file.push({ percorso: "pezzi/" + n + ".jpg", dati: new Uint8Array(await pronta.arrayBuffer()) });
        }
        return { n: n, file: file };
      }, function (l) { return "Pezzo #" + l.n + (nuovo ? "" : " corretto"); });
      var n = esito.lavoro.n;
      await archivioBozze("readwrite", function (s) { return s.delete(b.id); });
      if (nuovo) pezziOnline.push({ n: n, titolo: b.titolo.trim() });
      else pezziOnline.forEach(function (p) { if (p.n === n) p.titolo = b.titolo.trim(); });
      bozza = Object.assign({}, b, { n: n, id: "online-" + n, fotoNuova: false, modificata: false });
      scriviNote();
      document.querySelectorAll(".solo-online").forEach(function (x) { x.hidden = false; });
      $("#box-versioni").hidden = true;
      testo($("#mano"), "#" + n);
      statoPezzo();
      testo($("#stato"), "Pubblicato come #" + n + ". GitHub sta costruendo il sito…");
      seguiCostruzione(esito.sha, n);
    } catch (e) {
      testo($("#stato"), spiegaErrore(e) + " La bozza resta salvata.");
    } finally {
      bottone.disabled = false;
    }
  });

  // ---------------------------------------------------------------- pagine fisse (privacy)
  // pagine/NOME.txt: riga 1 titolo, riga 2 vuota, poi il testo come nei pezzi.

  function inTxtPagina(b) { return pulisci(b.titolo).replace(/\n/g, " ") + "\n\n" + pulisci(b.testo) + "\n"; }
  function daTxtPagina(s) {
    var r = s.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
    return { titolo: (r[0] || "").trim(), testo: r.slice(1).join("\n").replace(/^\n+|\n+$/g, "") };
  }
  async function paginaOnline(nome) {
    var t = daTxtPagina(daUtf8(await leggiFile("pagine/" + nome + ".txt")));
    return Object.assign(t, { id: "pagina-" + nome, pagina: nome, aggiornata: Date.now() });
  }
  async function apriPagina(nome, bozze) {
    var esistente = (bozze || []).find(function (b) { return b.id === "pagina-" + nome; });
    if (esistente) { await apriEditor(esistente); testo($("#stato"), "Ho riaperto le modifiche non ancora pubblicate."); return; }
    testo($("#stato-elenco"), "Apro la pagina " + nome + "…");
    try {
      var p = await paginaOnline(nome);
      testo($("#stato-elenco"), "");
      await apriEditor(p);
    } catch (e) {
      testo($("#stato-elenco"), e.stato === 404 ? "Nell'archivio manca pagine/" + nome + ".txt." : spiegaErrore(e));
    }
  }
  async function pubblicaPagina(bottone) {
    var b = bozza;
    if (!(b.titolo || "").trim() || !(b.testo || "").trim()) { testo($("#stato"), "Prima di pubblicare servono il titolo e il testo."); return; }
    if (!(await chiedi("Pubblico la pagina " + b.pagina + "?", "sì, pubblica", true))) return;
    await salvaBozza(true);
    bottone.disabled = true;
    testo($("#stato"), "Pubblico…");
    try {
      var esito = await pubblica(async function () {
        return { file: [{ percorso: "pagine/" + b.pagina + ".txt", dati: utf8(inTxtPagina(b)) }] };
      }, function () { return "Pagina " + b.pagina + " aggiornata"; });
      await archivioBozze("readwrite", function (s) { return s.delete(b.id); });
      bozza = Object.assign({}, b, { modificata: false });
      statoPezzo();
      testo($("#stato"), "Pubblicata. GitHub sta costruendo il sito…");
      seguiCostruzione(esito.sha, b.pagina);
    } catch (e) {
      testo($("#stato"), spiegaErrore(e) + " Le modifiche restano salvate.");
    } finally {
      bottone.disabled = false;
    }
  }
  document.querySelectorAll("[data-pagina]").forEach(function (a) {
    a.addEventListener("click", function (e) { e.preventDefault(); apriPagina(a.dataset.pagina, bozzeElenco); });
  });

  // ---------------------------------------------------------------- nascondere un pezzo

  $("#ritira").addEventListener("click", async function () {
    var b = bozza, n = b.n;
    var tit = ((pezziOnline.find(function (p) { return p.n === n; }) || {}).titolo || b.titolo || "").trim();
    if (!(await chiedi("Nascondo il pezzo #" + n + ", \"" + tit + "\"? Sparisce dal sito (home, archivio e feed) e il numero " + n +
        " non verrà più usato. Testo e foto restano nella storia dell'archivio su GitHub: dall'elenco puoi rimetterlo online.", "sì, nascondi", "pericolo"))) return;
    testo($("#stato"), "Nascondo il pezzo #" + n + "…");
    try {
      await pubblica(async function (treeSha) {
        var c = await cartellaPezzi(treeSha), file = [], conservati = {};
        c.voci.forEach(function (e) {
          var m = /^(\d+)\.(txt|jpe?g)$/i.exec(e.path);
          if (m && +m[1] === n) { file.push({ percorso: "pezzi/" + e.path, cancella: true }); conservati[e.path] = e.sha; }
        });
        if (!file.length) throw new Error("Il pezzo #" + n + " non è più nell'archivio.");
        var lista = c.ritirati.filter(function (r) { return r.n !== n; });
        lista.push({ n: n, titolo: tit, file: conservati, quando: new Date().toISOString() });
        lista.sort(function (a, b) { return a.n - b.n; });
        file.push({ percorso: "pezzi/ritirati.json", dati: utf8(JSON.stringify(lista, null, 1) + "\n") });
        return { n: n, file: file };
      }, function () { return "Pezzo #" + n + " nascosto"; });
      await archivioBozze("readwrite", function (s) { return s.delete("online-" + n); });
      bozza.modificata = false;
      pezziOnline = pezziOnline.filter(function (p) { return p.n !== n; });
      await apriElenco();
      testo($("#stato-elenco"), "Pezzo #" + n + " nascosto: tra un paio di minuti sparisce dal sito.");
    } catch (e) {
      testo($("#stato"), spiegaErrore(e));
    }
  });

  async function rimettiOnline(r) {
    if (!(await chiedi("Rimetto online il pezzo #" + r.n + ", \"" + r.titolo + "\", com'era quando l'hai nascosto?", "sì, rimetti online"))) return;
    testo($("#stato-elenco"), "Rimetto online il pezzo #" + r.n + "…");
    try {
      await pubblica(async function (treeSha) {
        var c = await cartellaPezzi(treeSha);
        var file = Object.keys(r.file).map(function (nome) { return { percorso: "pezzi/" + nome, sha: r.file[nome] }; });
        var lista = c.ritirati.filter(function (x) { return x.n !== r.n; });
        file.push(lista.length ? { percorso: "pezzi/ritirati.json", dati: utf8(JSON.stringify(lista, null, 1) + "\n") }
                               : { percorso: "pezzi/ritirati.json", cancella: true });
        return { n: r.n, file: file };
      }, function () { return "Pezzo #" + r.n + " rimesso online"; });
      ritirati = ritirati.filter(function (x) { return x.n !== r.n; });
      pezziOnline.push({ n: r.n, titolo: r.titolo });
      await apriElenco();
      testo($("#stato-elenco"), "Pezzo #" + r.n + " rimesso online: tra un paio di minuti torna sul sito.");
    } catch (e) {
      testo($("#stato-elenco"), spiegaErrore(e));
    }
  }

  // ---------------------------------------------------------------- versioni pubblicate

  async function caricaVersioni(n) {
    var ul = $("#lista-versioni");
    ul.innerHTML = '<li class="tenue">Cerco le versioni…</li>';
    var chiama = function (est) {
      return gh("GET", "/commits?sha=" + RAMO + "&per_page=100&path=pezzi/" + n + "." + est).catch(function () { return []; });
    };
    var r = await Promise.all([chiama("txt"), chiama("jpg")]);
    var tutte = {};
    [["testo", r[0]], ["foto", r[1]]].forEach(function (coppia) {
      coppia[1].forEach(function (c) {
        var v = tutte[c.sha] = tutte[c.sha] || { sha: c.sha, data: new Date(c.commit.committer.date), messaggio: c.commit.message || "" };
        v[coppia[0]] = true;
      });
    });
    var lista = Object.keys(tutte).map(function (k) { return tutte[k]; }).sort(function (a, b) { return b.data - a.data; });
    ul.innerHTML = "";
    if (!lista.length) { ul.innerHTML = '<li class="tenue">Nessuna versione trovata.</li>'; return; }
    lista.forEach(function (v, i) {
      var li = document.createElement("li");
      var ritiro = /(ritirato|archiviato|nascosto)$/.test(v.messaggio.split("\n")[0]);   // "ritirato", "archiviato": nomi di prima
      li.innerHTML = '<span class="quando"></span><span class="cosa"></span>';
      testo(li.children[0], oggi(v.data));
      testo(li.children[1], ritiro ? "nascosto" : v.testo && v.foto ? "testo e foto" : v.testo ? "testo" : "foto");
      if (i === 0) {
        li.insertAdjacentHTML("beforeend", '<span class="ora">online ora</span>');
      } else if (!ritiro) {
        var b = document.createElement("button");
        b.type = "button"; b.className = "pulsante"; b.textContent = "[ apri ]";
        // la foto di questa versione è diversa da quella online se dopo è arrivata una foto nuova
        var fotoDiversa = lista.slice(0, i).some(function (x) { return x.foto; });
        b.onclick = function () { apriVersione(n, v, fotoDiversa); };
        li.appendChild(b);
      }
      ul.appendChild(li);
    });
  }
  async function apriVersione(n, v, fotoDiversa) {
    if (bozza.modificata && !(await chiedi("Hai correzioni non pubblicate al pezzo #" + n + ": le sostituisco con la versione del " + oggi(v.data) + "?", "sì, apri"))) return;
    testo($("#stato"), "Apro la versione del " + oggi(v.data) + "…");
    try {
      var t = daTxt(daUtf8(new Uint8Array(await grezzo("pezzi/" + n + ".txt", v.sha))));
      var immagine = fotoDiversa ? await leggiFileGrezzo("pezzi/" + n + ".jpg", v.sha) : null;
      if (!immagine) {
        try { immagine = await leggiFileGrezzo("pezzi/" + n + ".jpg"); } catch (e) { immagine = bozza.originale; }
      }
      await apriEditor(Object.assign(t, { id: "online-" + n, n: n, originale: immagine, taglio: { z: 1, x: 0, y: 0 },
        fotoNuova: fotoDiversa, modificata: true, aggiornata: Date.now() }));
      salvaBozza(true);
      testo($("#stato"), "Versione del " + oggi(v.data) + ": se la pubblichi, torna online al posto di quella attuale.");
    } catch (e) {
      testo($("#stato"), spiegaErrore(e));
    }
  }
  $("#versioni").addEventListener("click", function () {
    var box = $("#box-versioni");
    box.hidden = !box.hidden;
    if (!box.hidden) caricaVersioni(bozza.n);
  });

  // ---------------------------------------------------------------- elenco

  // La griglia dei pezzi online nella home di /scrivi: 20 alla volta, dal più recente.
  // Le miniature sono le copie da 480 px del sito e si caricano quando arrivano sullo schermo.
  var PER_GIRO = 20, mostrati = 0, bozzeElenco = [];
  // Inclinazione della Polaroid e posizione del numero scritto a mano: gli stessi calcoli di costruisci.py.
  var INCLINAZIONI = [-0.55, 0.7, -0.4, -0.65, 0.5, -0.75, 0.45];
  function stileMano(el, n) {
    var c = function (k, s) { var x = Math.sin(k * 12.9898 + s * 78.233) * 43758.5453; return x - Math.floor(x); };
    el.style.setProperty("--mr", (5 + c(n, 1) * 14).toFixed(1) + "%");
    el.style.setProperty("--mt", "calc(100% - " + (13.4 - (c(n, 2) - 0.5) * 7).toFixed(2) + "cqw)");
    el.style.setProperty("--mg", ((c(n, 3) - 0.5) * 9).toFixed(1) + "deg");
  }
  function filtrati() {
    var q = ($("#cerca").value || "").trim().toLowerCase().replace(/^#/, "");
    if (!q) return pezziOnline;
    return pezziOnline.filter(function (p) {
      return String(p.n) === q || (p.titolo || "").toLowerCase().indexOf(q) >= 0;
    });
  }
  function disegnaGriglia(daCapo) {
    var g = $("#griglia-online"), lista = filtrati();
    if (daCapo) { g.innerHTML = ""; mostrati = 0; }
    lista.slice(mostrati, mostrati + PER_GIRO).forEach(function (p) {
      var a = document.createElement("a");
      a.href = "#";
      a.innerHTML = '<span class="polaroid"><span class="finestra"></span><span class="mano" aria-hidden="true"></span></span><span class="t"></span>';
      var pol = a.firstChild;
      pol.className = "polaroid p" + (p.n % 3);
      stileMano(pol, p.n);
      if (p.foto) {
        var img = document.createElement("img");
        img.alt = ""; img.loading = "lazy"; img.width = img.height = 480;
        img.className = "sfuma";
        img.src = p.foto;
        if (!img.complete) {   // già pronta dalla cache: si vede subito, senza sfarfallio
          img.classList.add("attesa");
          img.addEventListener("load", function () { img.classList.remove("attesa"); }, { once: true });
        }
        pol.firstChild.className = "lastra";
        pol.firstChild.appendChild(img);
      }
      testo(pol.lastChild, "#" + p.n);
      testo(a.lastChild, p.titolo);
      a.onclick = function (e) { e.preventDefault(); apriPezzoOnline(p.n, bozzeElenco); };
      g.appendChild(a);
    });
    mostrati = Math.min(lista.length, mostrati + PER_GIRO);
    if (!lista.length) {
      g.innerHTML = '<p class="vuoto">' + (pezziOnline.length ? "Nessun pezzo con questo titolo o numero." : "Ancora nessun pezzo online.") + "</p>";
    }
    var altri = $("#altri-online");
    altri.hidden = mostrati >= lista.length;
    testo(altri.lastChild, mostrati + " di " + lista.length);
  }
  $("#altri-online button").addEventListener("click", function () { disegnaGriglia(false); });
  $("#cerca").addEventListener("input", function () { disegnaGriglia(true); });

  async function apriElenco() {
    document.documentElement.classList.remove("modo-pagina");
    mostra("elenco");
    try {
      var r = await fetch("pezzi.json", { cache: "no-store" });
      var dalSito = r.ok ? await r.json() : [];
      dalSito.forEach(function (p) { if (!pezziOnline.some(function (q) { return q.n === p.n; })) pezziOnline.push(p); });
    } catch (e) { /* senza elenco si può comunque scrivere */ }
    var problema = "";   // chiave non più valida o rete assente: si dice subito, non solo quando si pubblica
    try { ritirati = JSON.parse(daUtf8(await leggiFile("pezzi/ritirati.json"))); }
    catch (e) { if (e.stato === 404) ritirati = []; else problema = spiegaErrore(e); }
    pezziOnline = pezziOnline.filter(function (p) { return !ritirati.some(function (r) { return r.n === p.n; }); });
    pezziOnline.sort(function (a, b) { return b.n - a.n; });
    try { await recuperaEmergenza(); } catch (e) { /* la copia resta per la prossima volta */ }
    var bozze = (await archivioBozze("readonly", function (s) { return s.getAll(); })) || [];
    bozze.sort(function (a, b) { return b.aggiornata - a.aggiornata; });

    var ulB = $("#lista-bozze");
    ulB.innerHTML = "";
    $("#box-bozze").hidden = !bozze.length;
    bozze.forEach(function (b) {
      var li = document.createElement("li");
      li.innerHTML = '<span class="n"></span><a></a><span class="quando"></span><button class="pulsante" type="button">[ elimina ]</button>';
      testo(li.children[0], b.pagina ? "pagina" : b.n ? "#" + b.n : "nuovo");
      testo(li.children[1], (b.titolo || "").trim() || "(senza titolo)");
      testo(li.children[2], oggi(b.aggiornata));
      li.children[1].href = "#";
      li.children[1].onclick = function (e) { e.preventDefault(); apriEditor(b); };
      li.children[3].onclick = async function () {
        if (await chiedi("Elimino definitivamente la bozza \"" + ((b.titolo || "").trim() || "senza titolo") + "\"?", "sì, elimina", "pericolo")) {
          await archivioBozze("readwrite", function (s) { return s.delete(b.id); });
          apriElenco();
        }
      };
      ulB.appendChild(li);
    });
    bozzeElenco = bozze;
    testo($("#quanti-online"), pezziOnline.length === 1 ? "1 pezzo" : pezziOnline.length + " pezzi");
    $("#cerca").hidden = pezziOnline.length <= PER_GIRO;
    if ($("#cerca").hidden) $("#cerca").value = "";
    mostrati = 0;
    disegnaGriglia(true);
    var ulR = $("#lista-ritirati");
    ulR.innerHTML = "";
    $("#box-ritirati").hidden = !ritirati.length;
    ritirati.slice().sort(function (a, b) { return b.n - a.n; }).forEach(function (r) {
      var li = document.createElement("li");
      li.innerHTML = '<span class="n"></span><a></a><button class="pulsante" type="button">[ rimetti online ]</button>';
      testo(li.children[0], "#" + r.n);
      testo(li.children[1], r.titolo);
      li.children[2].onclick = function () { rimettiOnline(r); };
      ulR.appendChild(li);
    });
    if (problema) testo($("#stato-elenco"), problema);
  }
  // Testo e foto originale si chiedono a GitHub insieme. Se l'originale non arriva, si usa la copia del sito.
  async function pezzoOnline(n) {
    var r = await Promise.all([
      leggiFile("pezzi/" + n + ".txt"),
      leggiFileGrezzo("pezzi/" + n + ".jpg").catch(async function () {
        var f = await fetch("foto/" + n + "-1600.jpg");
        if (!f.ok) f = await fetch("foto/" + n + "-480.jpg");
        return f.blob();
      })
    ]);
    return Object.assign(daTxt(daUtf8(r[0])), { id: "online-" + n, n: n, originale: r[1], taglio: { z: 1, x: 0, y: 0 }, aggiornata: Date.now() });
  }
  async function apriPezzoOnline(n, bozze) {
    var esistente = bozze.find(function (b) { return b.id === "online-" + n; });
    if (esistente) { apriEditor(esistente); testo($("#stato"), "Ho riaperto le correzioni non ancora pubblicate."); return; }
    testo($("#stato-elenco"), "Apro il pezzo #" + n + "…");
    try {
      var p = await pezzoOnline(n);
      testo($("#stato-elenco"), "");
      await apriEditor(p);
    } catch (e) {
      testo($("#stato-elenco"), spiegaErrore(e));
    }
  }
  $("#nuovo").addEventListener("click", function () {
    apriEditor({ id: "nuovo-" + Date.now(), titolo: "", alt: "", testo: "", taglio: { z: 1, x: 0, y: 0 }, aggiornata: Date.now() });
  });
  $("#esci").addEventListener("click", function () {
    token = null;
    try { sessionStorage.removeItem("scrivi-chiave"); } catch (e) {}
    $("#password").value = "";
    mostra("accesso");
  });
  $("#cambia-chiave").addEventListener("click", function () { mostra("prima"); });

  // ---------------------------------------------------------------- accesso

  var NIENTE_RETE = "Niente connessione: riprova quando c'è rete.";
  // La chiave cifrata. null se non c'è ancora (prima configurazione); senza rete dà errore.
  async function leggiChiave() {
    var r = await fetch("chiave.json", { cache: "no-store" });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error("chiave.json: " + r.status);
    return r.json();
  }
  $("#form-accesso").addEventListener("submit", async function (e) {
    e.preventDefault();
    var msg = $("#msg-accesso");
    testo(msg, "Controllo…");
    var c;
    try { c = await leggiChiave(); }
    catch (err) { testo(msg, NIENTE_RETE); return; }
    if (!c) { mostra("prima"); return; }
    try { token = await decifra(c, $("#password").value); }
    catch (err) { testo(msg, "Password sbagliata."); return; }
    try { sessionStorage.setItem("scrivi-chiave", token); } catch (err) {}
    testo(msg, "");
    apriElenco();
  });

  $("#form-prima").addEventListener("submit", async function (e) {
    e.preventDefault();
    var msg = $("#msg-prima"), tok = $("#nuovo-token").value.trim(), p1 = $("#nuova-password").value, p2 = $("#ripeti-password").value;
    if (!ARCH || ARCH.indexOf("[") >= 0) { testo(msg, "Manca il nome dell'archivio in impostazioni.json (\"archivio\": \"account/archivio\")."); return; }
    if (p1.length < 16) { testo(msg, "Usa una password lunga almeno 16 caratteri: fattela generare da Bitwarden."); return; }
    if (p1 !== p2) { testo(msg, "Le due password non coincidono."); return; }
    testo(msg, "Controllo la chiave con GitHub…");
    try {
      var info = await gh("GET", "", null, tok);
      if (info.permissions && info.permissions.push === false) throw Object.assign(new Error(), { stato: 403 });
      var c = await cifra(tok, p1);
      var testoChiave = JSON.stringify(c, null, 1) + "\n";
      var vecchio = null;
      try { vecchio = await gh("GET", "/contents/chiave.json?ref=" + RAMO, null, tok); } catch (err) { if (err.stato !== 404) throw err; }
      await gh("PUT", "/contents/chiave.json", {
        message: "Chiave per /scrivi", content: b64(utf8(testoChiave)), branch: RAMO,
        sha: vecchio ? vecchio.sha : undefined,
        author: { name: "sito", email: "41898282+github-actions[bot]@users.noreply.github.com" }
      }, tok);
      token = tok;
      try { sessionStorage.setItem("scrivi-chiave", token); } catch (err) {}
      $("#nuovo-token").value = $("#nuova-password").value = $("#ripeti-password").value = "";
      testo(msg, "");
      apriElenco();
    } catch (err) {
      testo(msg, spiegaErrore(err));
    }
  });

  // ---------------------------------------------------------------- avvio

  (async function () {
    try { token = sessionStorage.getItem("scrivi-chiave"); } catch (e) {}
    if (token) { apriElenco(); return; }
    var c;
    try { c = await leggiChiave(); }
    catch (e) { mostra("accesso"); testo($("#msg-accesso"), NIENTE_RETE); return; }
    mostra(c ? "accesso" : "prima");
  })();
})();
