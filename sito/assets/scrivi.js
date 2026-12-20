/* Editor /scrivi. Parla direttamente con GitHub dal browser: niente server in mezzo.
   La chiave di GitHub è salvata nell'archivio cifrata (chiave.json) e si apre con la password,
   che Bitwarden compila. Le bozze stanno in questo browser (IndexedDB, più una copia d'emergenza
   in localStorage quando la pagina si chiude) e, se c'è, anche nell'archivio privato delle bozze. */
(function () {
  "use strict";

  // Dentro la pagina di un altro sito /scrivi non si apre: nessuno può farci cliccare sopra di nascosto.
  if (window.top !== window.self) { document.body.textContent = ""; return; }

  var cfg = document.body.dataset;          // archivio, ramo, api, sito
  var API = (cfg.api || "https://api.github.com").replace(/\/$/, "");
  var ARCH = cfg.archivio || "";
  var RAMO = cfg.ramo || "main";
  var BOZZE = cfg.bozze || "";               // archivio privato delle bozze (account/bozze)
  var AUTORE = { name: "sito", email: "41898282+github-actions[bot]@users.noreply.github.com" };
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

  // repo: "account/archivio". gh() parla con l'archivio del sito, ghB() con quello delle bozze.
  async function chiama(repo, metodo, percorso, corpo, t) {
    var r = await fetch(API + "/repos/" + repo + percorso, {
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
  function gh(metodo, percorso, corpo, t) { return chiama(ARCH, metodo, percorso, corpo, t); }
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
        message: messaggio(lavoro), tree: albero.sha, parents: [ref.object.sha], author: AUTORE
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

  // ---------------------------------------------------------------- bozze (IndexedDB, su questo dispositivo)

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
      // b.sporca: ci sono modifiche non ancora scritte qui. Torna false solo quando la scrittura è finita
      // e nel frattempo non si è scritto altro (b.giro conta le modifiche).
      var fai = function () {
        if (!bozza || !bozza.modificata || bozza.sporca === false) return Promise.resolve();
        var b = bozza, giro = b.giro;
        b.aggiornata = Date.now();
        b.daInviare = true;
        testo($("#stato"), remoto.attivo ? "Bozza salvata." : "Bozza salvata su questo dispositivo.");
        return scriviLocale(b).then(function () { if (b.giro === giro) b.sporca = false; inviaPresto(b.id); });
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
    if (!bozza || !bozza.modificata || bozza.sporca === false) return;   // niente da salvare: è già tutto scritto
    try {
      localStorage.setItem(EMERGENZA, JSON.stringify({ id: bozza.id, titolo: bozza.titolo || "", alt: bozza.alt || "",
        testo: bozza.testo || "", aggiornata: Date.now() }));
    } catch (e) { /* senza localStorage resta il salvataggio normale */ }
  }
  function nascosta() {
    copiaEmergenza();
    salvaBozza(true).then(function () { if (bozza && bozza.daInviare) inviaPresto(bozza.id, true); });
  }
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
    if (b && (b.aggiornata >= c.aggiornata ||   // la bozza vera è già più nuova, o uguale
        (b.titolo || "") === c.titolo && (b.alt || "") === c.alt && (b.testo || "") === c.testo)) { localStorage.removeItem(EMERGENZA); return; }
    try {
      var m;
      if (!b && (m = /^online-(\d+)$/.exec(c.id))) b = await pezzoOnline(+m[1]);
      else if (!b && (m = /^pagina-(.+)$/.exec(c.id))) b = await paginaOnline(m[1]);
      else if (!b) b = { id: c.id, taglio: { z: 1, x: 0, y: 0 } };
    } catch (e) { return; }   // senza rete si riprova alla prossima apertura
    await archivioBozze("readwrite", function (s) {
      return s.put(Object.assign(b, { titolo: c.titolo, alt: c.alt, testo: c.testo, aggiornata: c.aggiornata, modificata: true,
        daInviare: true, sporca: false }));
    });
    localStorage.removeItem(EMERGENZA);
  }

  function leggiLocale(id) { return archivioBozze("readonly", function (s) { return s.get(id); }); }
  function scriviLocale(b) { return archivioBozze("readwrite", function (s) { return s.put(b); }); }
  function tutteLocali() { return archivioBozze("readonly", function (s) { return s.getAll(); }).then(function (l) { return l || []; }); }

  // ---------------------------------------------------------------- bozze anche su GitHub
  // Se c'è l'archivio privato delle bozze (impostazioni.json, "bozze"; di solito account/bozze) e la
  // chiave può scriverci, ogni bozza va anche lì: bozze/ID.json (titolo, testo, alt text, taglio...)
  // e, per un pezzo nuovo o una foto cambiata, bozze/ID.jpg. Così una bozza cominciata sul telefono
  // si finisce sul PC, e non si perde se il browser cancella i suoi dati. La copia di questo browser
  // si scrive sempre per prima; GitHub la riceve qualche secondo dopo, o appena torna la rete.
  // b.remoto = { sha, foto }: com'erano i due file su GitHub l'ultima volta che li ha visti questo
  // dispositivo. Se una bozza è cambiata su GitHub e anche qui, non si sceglie: si tengono tutte e due.

  var remoto = { attivo: false, ramo: "main", controllato: null };
  var DA_CANCELLARE = "scrivi-bozze-da-cancellare";
  var CONFLITTO = { conflitto: true };
  var avvisoSync = "";
  function ghB(metodo, percorso, corpo) { return chiama(BOZZE, metodo, percorso, corpo); }
  function percorsi(id) {
    return { json: "bozze/" + id + ".json", foto: "bozze/" + id + ".jpg" };
  }
  // Una cosa alla volta con GitHub: invii, cancellazioni e letture delle bozze non si accavallano.
  var coda = Promise.resolve();
  function inCoda(fn) { var p = coda.then(fn); coda = p.catch(function () {}); return p; }

  // C'è l'archivio delle bozze e questa chiave ci può scrivere? Si controlla una volta per chiave.
  async function controllaRemoto() {
    if (!BOZZE || !token || remoto.controllato === token) return;
    remoto.attivo = false;
    try {
      var info = await ghB("GET", "");
      remoto.controllato = token;
      if (info.permissions && info.permissions.push === false) return;
      remoto.ramo = info.default_branch || "main";
      remoto.attivo = true;
    } catch (e) {
      if (!(e instanceof TypeError)) remoto.controllato = token;   // senza rete si riprova alla prossima apertura
    }
  }
  // Tutti i file dell'archivio delle bozze: { percorso: sha }.
  async function mappaAlbero(rif) {
    var t;
    try { t = await ghB("GET", "/git/trees/" + rif + "?recursive=1"); }
    catch (e) {
      if (e.stato !== 409) throw e;   // archivio appena creato e vuoto: ci metto un primo file
      await ghB("PUT", "/contents/LEGGIMI.md", { message: "Archivio delle bozze",
        content: b64(utf8("Bozze di /scrivi. Archivio privato: non renderlo pubblico.\n")), author: AUTORE, committer: AUTORE });
      t = await ghB("GET", "/git/trees/" + rif + "?recursive=1");
    }
    var m = {};
    (t.tree || []).forEach(function (e) { if (e.type === "blob") m[e.path] = e.sha; });
    return m;
  }
  async function blobB(sha) {
    var f = await ghB("GET", "/git/blobs/" + sha);
    return deb64(f.content);
  }
  // Un commit nell'archivio delle bozze. prepara(mappa) guarda com'è l'archivio adesso (e può
  // lanciare CONFLITTO) e dà i file: { percorso, dati } oppure { percorso, cancella: true }.
  // Risponde con gli sha dei file scritti.
  async function commitB(prepara, messaggio) {
    for (var tentativo = 0; ; tentativo++) {
      var ref = await ghB("GET", "/git/ref/heads/" + remoto.ramo);
      var padre = await ghB("GET", "/git/commits/" + ref.object.sha);
      var mappa = await mappaAlbero(padre.tree.sha);
      var file = await prepara(mappa), voci = [], sha = {};
      for (var i = 0; i < file.length; i++) {
        var f = file[i];
        if (f.cancella) { if (mappa[f.percorso]) voci.push({ path: f.percorso, mode: "100644", type: "blob", sha: null }); continue; }
        sha[f.percorso] = (await ghB("POST", "/git/blobs", { content: b64(f.dati), encoding: "base64" })).sha;
        voci.push({ path: f.percorso, mode: "100644", type: "blob", sha: sha[f.percorso] });
      }
      if (!voci.length) return sha;
      var albero = await ghB("POST", "/git/trees", { base_tree: padre.tree.sha, tree: voci });
      var commit = await ghB("POST", "/git/commits", { message: messaggio, tree: albero.sha, parents: [ref.object.sha], author: AUTORE });
      try { await ghB("PATCH", "/git/refs/heads/" + remoto.ramo, { sha: commit.sha }); return sha; }
      catch (e) { if (e.stato !== 422 || tentativo) throw e; }   // un altro dispositivo ha scritto nel frattempo: si riprova
    }
  }
  function jsonBozza(b) {
    return utf8(JSON.stringify({ id: b.id, n: b.n || null, pagina: b.pagina || null, titolo: b.titolo || "", alt: b.alt || "",
      testo: b.testo || "", taglio: b.taglio || null, fotoNuova: !!b.fotoNuova, aggiornata: b.aggiornata || Date.now() }, null, 1) + "\n");
  }
  // La foto va su GitHub solo se non si può riprendere dal sito: pezzo nuovo o foto cambiata.
  function fotoDaMandare(b) {
    var serve = b.originale && !b.pagina && (!b.n || b.fotoNuova);
    return serve && (b.fotoDaInviare || !b.remoto || !b.remoto.foto) ? b.originale : null;
  }

  var timerInvio = null;
  function inviaPresto(id, subito) {
    if (!remoto.attivo) return;
    clearTimeout(timerInvio);
    var fai = function () {
      var qui = function (t) {
        if (bozza && bozza.id === id && !$("#editor").hidden && /^Bozza salvata/.test($("#stato").textContent)) testo($("#stato"), t);
      };
      invia(id).then(function (ok) { if (ok) qui("Bozza salvata, anche su GitHub."); },
                     function () { qui("Bozza salvata su questo dispositivo: su GitHub la mando appena c'è rete."); });
    };
    if (subito) fai(); else timerInvio = setTimeout(fai, 15000);   // non a ogni pausa: GitHub limita i salvataggi all'ora
  }
  function invia(id) {
    if (!remoto.attivo) return Promise.resolve(false);
    return inCoda(function () { return inviaOra(id, false); });
  }
  async function inviaOra(id, copia) {
    var b = bozza && bozza.id === id ? bozza : await leggiLocale(id);
    if (!b) return true;
    if (b.remoto && !b.daInviare && !b.fotoDaInviare) return true;
    var istante = b.aggiornata, foto = fotoDaMandare(b), p = percorsi(id), nuovo;
    try {
      if (foto || !b.remoto) {
        var sha = await commitB(async function (m) {
          if ((m[p.json] || null) !== (b.remoto ? b.remoto.sha : null)) throw CONFLITTO;
          var f = [];
          if (foto) f.push({ percorso: p.foto, dati: new Uint8Array(await foto.arrayBuffer()) });
          f.push({ percorso: p.json, dati: jsonBozza(b) });
          return f;
        }, "Bozza");
        nuovo = { sha: sha[p.json], foto: foto ? sha[p.foto] : (b.remoto ? b.remoto.foto : null) };
      } else {
        try {
          var r = await ghB("PUT", "/contents/" + p.json, { message: "Bozza", content: b64(jsonBozza(b)), sha: b.remoto.sha,
            branch: remoto.ramo, author: AUTORE, committer: AUTORE });
          nuovo = { sha: r.content.sha, foto: b.remoto.foto };
        } catch (e) {
          // 409, 422 o 404: il file non è più quello che conoscevo? Se è così è un conflitto, se no l'errore è un altro.
          if ([404, 409, 422].indexOf(e.stato) < 0) throw e;
          var m = await mappaAlbero(remoto.ramo);
          if ((m[p.json] || null) === b.remoto.sha) throw e;
          throw CONFLITTO;
        }
      }
    } catch (e) {
      if (e === CONFLITTO && !copia) return tieniEntrambe(b);
      throw e;
    }
    var ora = bozza && bozza.id === id ? bozza : await leggiLocale(id);
    if (!ora) {   // tolta qui mentre la mandavo (pubblicata o eliminata): via anche da GitHub, con lo sha nuovo
      if (id in daCancellare()) segnaDaCancellare(id, nuovo.sha);
      return true;
    }
    ora.remoto = nuovo;
    if (ora.aggiornata === istante) ora.daInviare = false;
    if (foto && ora.originale === foto) ora.fotoDaInviare = false;
    await scriviLocale(ora);
    if (ora.daInviare) inviaPresto(id);
    return true;
  }
  // La bozza è cambiata su GitHub (da un altro dispositivo) e anche qui: quella di qui diventa una
  // bozza nuova, quella di GitHub torna con il suo nome alla prossima apertura dell'elenco.
  async function tieniEntrambe(b) {
    var vecchio = b.id;
    var copia = Object.assign({}, b, { id: vecchio.replace(/-copia-\d+$/, "") + "-copia-" + Date.now(), remoto: null,
      daInviare: true, fotoDaInviare: !!b.originale });
    await archivioBozze("readwrite", function (s) { s.delete(vecchio); return s.put(copia); });
    if (bozza === b) bozza = copia;
    avvisoSync = "Una bozza era cambiata anche su un altro dispositivo: ho tenuto tutte e due le versioni.";
    mostraAvviso();
    return inviaOra(copia.id, true);
  }
  function mostraAvviso() {
    if (!avvisoSync) return;
    testo(!$("#elenco").hidden ? $("#stato-elenco") : $("#stato"), avvisoSync);
  }

  // Bozze tolte qui (pubblicate o eliminate) che vanno tolte anche da GitHub: { id: sha che conoscevo }.
  // "" vuol dire: toglila comunque. Se su GitHub nel frattempo è cambiata, resta e torna tra le bozze.
  function daCancellare() { try { return JSON.parse(localStorage.getItem(DA_CANCELLARE)) || {}; } catch (e) { return {}; } }
  function segnaDaCancellare(id, sha) {
    var l = daCancellare();
    if (sha === null) delete l[id]; else l[id] = sha;
    try { localStorage.setItem(DA_CANCELLARE, JSON.stringify(l)); } catch (e) {}
  }
  async function cancellaBozza(id) {
    clearTimeout(timerInvio);
    var b = await leggiLocale(id);
    await archivioBozze("readwrite", function (s) { return s.delete(id); });
    if (b && (b.remoto || remoto.attivo)) {
      segnaDaCancellare(id, b.remoto ? b.remoto.sha : "");
      if (remoto.attivo) inCoda(cancellaRemoteOra).catch(function () {});
    }
  }
  async function cancellaRemoteOra() {
    var l = daCancellare(), ids = Object.keys(l);
    if (!ids.length) return;
    await commitB(function (m) {
      var f = [];
      ids.forEach(function (id) {
        var p = percorsi(id);
        if (l[id] && m[p.json] && m[p.json] !== l[id]) return;
        [p.json, p.foto].forEach(function (x) { if (m[x]) f.push({ percorso: x, cancella: true }); });
      });
      return f;
    }, "Bozze tolte");
    ids.forEach(function (id) { segnaDaCancellare(id, null); });
  }

  // All'apertura dell'elenco: prende da GitHub le bozze nuove o cambiate altrove, toglie quelle tolte
  // altrove, e dice quali bozze di qui vanno mandate.
  async function sincronizza() {
    await cancellaRemoteOra();
    var m = await mappaAlbero(remoto.ramo), su = {};
    Object.keys(m).forEach(function (p) {
      var x = /^bozze\/(.+)\.json$/.exec(p);
      if (x) su[x[1]] = { sha: m[p], foto: m["bozze/" + x[1] + ".jpg"] || null };
    });
    var locali = await tutteLocali(), qui = {}, daMandare = [], id;
    locali.forEach(function (b) { qui[b.id] = b; });
    for (id in su) {
      var r = su[id], b = qui[id];
      if (b && b.remoto && b.remoto.sha === r.sha) { if (b.daInviare || b.fotoDaInviare) daMandare.push(id); continue; }
      if (b && (b.daInviare || b.fotoDaInviare || !b.remoto)) { daMandare.push(id); continue; }   // cambiata qui e là: ci pensa invia
      var j = JSON.parse(daUtf8(await blobB(r.sha)));
      var nb = Object.assign(b || {}, j, { id: id, remoto: r, daInviare: false, fotoDaInviare: false, modificata: true, sporca: false });
      ["n", "pagina", "taglio"].forEach(function (k) { if (nb[k] === null) delete nb[k]; });
      if (!nb.taglio && !nb.pagina) nb.taglio = { z: 1, x: 0, y: 0 };
      if (!b || !b.remoto || b.remoto.foto !== r.foto) { delete nb.originale; if (r.foto) nb.fotoRemota = r.foto; else delete nb.fotoRemota; }
      await scriviLocale(nb);
    }
    for (var i = 0; i < locali.length; i++) {
      var l = locali[i];
      if (su[l.id]) continue;
      if (l.remoto && !l.daInviare && !l.fotoDaInviare) { await archivioBozze("readwrite", function (s) { return s.delete(l.id); }); continue; }
      if (l.remoto) { l.remoto = null; await scriviLocale(l); }   // tolta altrove ma cambiata qui: torna su GitHub
      daMandare.push(l.id);
    }
    return daMandare;
  }
  async function inviaTutte(ids) {
    for (var i = 0; i < ids.length; i++) { try { await invia(ids[i]); } catch (e) { break; } }
    if (!$("#elenco").hidden) { await disegnaBozze(); mostraAvviso(); }
    avvisoSync = "";
  }

  // Apre una bozza dell'elenco. Se la foto è rimasta su GitHub (bozza nata su un altro dispositivo),
  // prima la scarica. Si rilegge la bozza dentro la coda, così non si apre una copia vecchia.
  async function apriBozza(b, dove) {
    var msg = dove || $("#stato-elenco");
    b = (await inCoda(function () { return leggiLocale(b.id); })) || b;
    if (!b.originale && !b.pagina && (b.fotoRemota || b.n)) {
      testo(msg, "Scarico la foto…");
      try {
        b.originale = b.fotoRemota ? new Blob([await blobB(b.fotoRemota)], { type: "image/jpeg" }) : (await pezzoOnline(b.n)).originale;
        delete b.fotoRemota;
        await scriviLocale(b);
        testo(msg, "");
      } catch (e) {
        testo(msg, "Per aprire questa bozza serve la sua foto, che è su GitHub. " + spiegaErrore(e));
        return false;
      }
    }
    await apriEditor(b);
    return true;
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
  // Le cinque misure si toccano (fino a 40, 80, 200, 350, 500): c'è sempre una barra accesa.
  // Oltre 500 resta accesa "lungo" e accanto alle parole compare l'avviso.
  var MASSIMO = 500;

  // ---------------------------------------------------------------- editor

  var area = $("#testo"), specchio = $("#specchio"), titoloEl = $("#titolo");

  // ---------------------------------------------------------------- stili e link nello specchio

  var CORSIVO = /(?<![\p{L}\p{N}_*])\*(?=\S)([^*\n]*?\S)\*(?![\p{L}\p{N}_*])/gu;
  function escSpecchio(t) { return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  var LINK = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:|files\/)[^\s)]+)\)/g;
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
      inserisci(a - n, b + n, v.slice(a, b));
      area.setSelectionRange(a - n, b - n);
    } else {
      inserisci(a, b, segno + v.slice(a, b) + segno);
      area.setSelectionRange(a + n, b + n);
    }
  }
  // Scrive nel testo come se fosse battuto: così Ctrl+Z annulla anche gli stili e i link.
  function inserisci(da, a, nuovo) {
    area.focus();
    area.setSelectionRange(da, a);
    if (!document.execCommand("insertText", false, nuovo)) {
      area.setRangeText(nuovo, da, a, "end");
      area.dispatchEvent(new Event("input"));
    }
  }
  // Link: le parole selezionate tra quadre, e "https://" già selezionato, pronto per incollarci sopra l'indirizzo.
  function collega() {
    var a = area.selectionStart, b = area.selectionEnd, parole = area.value.slice(a, b) || "parole";
    inserisci(a, b, "[" + parole + "](https://)");
    if (a === b) area.setSelectionRange(a + 1, a + 1 + parole.length);
    else area.setSelectionRange(a + parole.length + 3, a + parole.length + 11);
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
    await cancellaBozza(bozza.id);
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
    var parole = (area.value.match(/\S+/g) || []).length;
    testo($("#num-parole"), parole);
    document.querySelectorAll("#scala li").forEach(function (li) {
      var ultima = !li.nextElementSibling;
      li.classList.toggle("qui", parole >= +li.dataset.da && (parole <= +li.dataset.a || ultima));
      li.classList.toggle("oltre", ultima && parole > MASSIMO);
    });
    testo($("#un-parole"), (parole === 1 ? "parola" : "parole") + (parole > MASSIMO ? " · oltre il lungo (massimo " + MASSIMO + ")" : ""));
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
    b.sporca = false;   // quello che si apre è già scritto (o è un pezzo nuovo vuoto)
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
    bozza.titolo = titoloEl.textContent; segnaModifica(); statoPezzo(); salvaBozza();
  });
  area.addEventListener("input", function () { bozza.testo = area.value; segnaModifica(); disegnaSpecchio(); salvaBozza(); });
  function segnaModifica() { bozza.modificata = true; bozza.sporca = true; bozza.giro = (bozza.giro || 0) + 1; }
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
  $("#alt").addEventListener("input", function () { bozza.alt = $("#alt").value; segnaModifica(); altezzaAlt(); statoPezzo(); salvaBozza(); });
  window.addEventListener("resize", function () { if (bozza) disegnaSpecchio(); });

  function scegliFoto() { $("#file-foto").click(); }
  $("#foto-vuota").addEventListener("click", scegliFoto);
  $("#cambia-foto").addEventListener("click", scegliFoto);
  $("#file-foto").addEventListener("change", function () {
    var f = this.files[0];
    this.value = "";
    if (f) usaFoto(f);
  });
  async function usaFoto(f) {
    testo($("#stato"), "Preparo la foto…");
    var prima = { originale: bozza.originale, taglio: bozza.taglio, fotoNuova: bozza.fotoNuova, fotoDaInviare: bozza.fotoDaInviare };
    try {
      bozza.originale = f.slice(0, f.size, f.type || "image/jpeg");
      bozza.taglio = { z: 1, x: 0, y: 0 };
      bozza.fotoNuova = true; bozza.fotoDaInviare = true; segnaModifica();
      await mostraFoto();
      statoPezzo();
      salvaBozza(true);
    } catch (e) {
      Object.assign(bozza, prima);
      await mostraFoto().catch(function () {});
      testo($("#stato"), "Non riesco a leggere questa foto: usa un JPG.");
    }
  }

  // regolare la foto: trascinare per spostarla, pizzicare o usare la rotella (o [ − ] [ + ]) per la misura
  var regolando = false, tocchi = {};
  function regola(si) {
    regolando = si && !!foto;
    $("#finestra").classList.toggle("regolando", regolando);
    $("#regola").hidden = $("#cambia-foto").hidden = regolando; $("#comandi-regola").hidden = !regolando;
  }
  function cambiaTaglio(fn) {
    fn(bozza.taglio); limita(bozza.taglio); disegnaTaglio();
    bozza.fotoNuova = true; segnaModifica(); scriviNote(); statoPezzo(); salvaBozza();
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

  // Foto trascinata dal computer: si lascia ovunque nell'editor, e la finestra della Polaroid lo mostra.
  // Fuori dall'editor (o su una pagina senza foto) la si ignora: il browser non deve aprirla al posto di /scrivi.
  function conFile(e) { return !!e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") >= 0; }
  function puoFoto() { return !$("#editor").hidden && !!bozza && !bozza.pagina && !regolando; }
  var trascina = 0;
  document.addEventListener("dragenter", function (e) {
    if (!conFile(e)) return;
    e.preventDefault();
    trascina++;
    fin.classList.toggle("arriva", puoFoto());
  });
  document.addEventListener("dragover", function (e) {
    if (!conFile(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = puoFoto() ? "copy" : "none";
  });
  document.addEventListener("dragleave", function (e) {
    if (!conFile(e)) return;
    if (--trascina <= 0) { trascina = 0; fin.classList.remove("arriva"); }
  });
  document.addEventListener("drop", function (e) {
    if (!conFile(e)) return;
    e.preventDefault();
    trascina = 0;
    fin.classList.remove("arriva");
    if (!puoFoto()) return;
    var f = Array.prototype.find.call(e.dataTransfer.files, function (x) { return /^image\//.test(x.type) || /\.jpe?g$/i.test(x.name); });
    if (f) usaFoto(f); else testo($("#stato"), "Qui si lascia solo una foto (JPG).");
  });

  // [ salva ]: mette da parte la bozza (qui e, se c'è, su GitHub) e torna all'elenco, dicendolo.
  $("#salva").addEventListener("click", async function () {
    var b = bozza, bottone = this;
    try { await salvaBozza(true); }
    catch (e) { testo($("#stato"), "Non riesco a salvare la bozza su questo dispositivo."); return; }
    var dove = "su questo dispositivo";
    if (b.modificata && remoto.attivo && (b.daInviare || b.fotoDaInviare || !b.remoto)) {
      clearTimeout(timerInvio);
      bottone.disabled = true;
      testo($("#stato"), "Salvo anche su GitHub…");
      var esito = await Promise.race([
        invia(b.id).then(function () { return "ok"; }, function () { return "no"; }),
        new Promise(function (ok) { setTimeout(function () { ok("tardi"); }, 15000); })]);
      bottone.disabled = false;
      dove = esito === "ok" ? "anche su GitHub" : esito === "tardi" ? "su questo dispositivo (su GitHub sta arrivando)"
                                                                     : "su questo dispositivo (su GitHub la mando appena c'è rete)";
    } else if (b.modificata && remoto.attivo) {
      dove = "anche su GitHub";
    }
    b = bozza;   // dopo un conflitto la bozza aperta può essere diventata una copia
    var cosa = !b.modificata ? "" :
      b.pagina ? "Modifiche alla pagina " + b.pagina + " salvate " + dove + ": non sono ancora online." :
      b.n ? "Correzioni al pezzo #" + b.n + " salvate " + dove + ": non sono ancora online." :
      "Bozza salvata " + dove + ".";
    testo($("#stato-elenco"), avvisoSync || cosa);
    avvisoSync = "";
    apriElenco();
  });

  // [ elimina ]: solo per un pezzo nuovo, mai pubblicato. Butta la bozza e torna all'elenco.
  $("#elimina-nuovo").addEventListener("click", async function () {
    if (bozza.n) return;
    var tit = (bozza.titolo || "").trim();
    if (!(await chiedi("Elimino definitivamente la bozza" + (tit ? " \"" + tit + "\"" : " di questo pezzo nuovo") + "?", "sì, elimina", "pericolo"))) return;
    var id = bozza.id;
    bozza.modificata = false;
    await cancellaBozza(id);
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
      await cancellaBozza(b.id);
      if (nuovo) pezziOnline.push({ n: n, titolo: b.titolo.trim() });
      else pezziOnline.forEach(function (p) { if (p.n === n) p.titolo = b.titolo.trim(); });
      bozza = Object.assign({}, b, { n: n, id: "online-" + n, fotoNuova: false, modificata: false, remoto: null, daInviare: false, fotoDaInviare: false });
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
    if (esistente) { if (await apriBozza(esistente)) testo($("#stato"), "Ho riaperto le modifiche non ancora pubblicate."); return; }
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
      await cancellaBozza(b.id);
      bozza = Object.assign({}, b, { modificata: false, remoto: null, daInviare: false });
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
      await cancellaBozza("online-" + n);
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
      var vecchia = await leggiLocale("online-" + n);   // se c'è già una bozza di correzioni, si tiene il suo stato su GitHub
      await apriEditor(Object.assign(t, { id: "online-" + n, n: n, originale: immagine, taglio: { z: 1, x: 0, y: 0 },
        fotoNuova: fotoDiversa, fotoDaInviare: fotoDiversa, modificata: true, sporca: true, aggiornata: Date.now(),
        remoto: vecchia ? vecchia.remoto : undefined }));
      segnaModifica();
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
    var daMandare = [];
    await controllaRemoto();
    if (remoto.attivo) {
      try { daMandare = await inCoda(sincronizza); }
      catch (e) { if (!problema) problema = "Non riesco a leggere le bozze su GitHub. " + spiegaErrore(e); }
    }
    await disegnaBozze();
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
    if (daMandare.length) inviaTutte(daMandare);
  }
  // Le bozze dell'elenco.
  async function disegnaBozze() {
    var tutte = await tutteLocali();
    tutte.sort(function (a, b) { return b.aggiornata - a.aggiornata; });
    var bozze = tutte;
    testo($("#dove-bozze"), remoto.attivo ? "anche su GitHub" : "su questo dispositivo");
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
      li.children[1].onclick = function (e) { e.preventDefault(); apriBozza(b); };
      li.children[3].onclick = async function () {
        if (await chiedi("Elimino definitivamente la bozza \"" + ((b.titolo || "").trim() || "senza titolo") + "\"?", "sì, elimina", "pericolo")) {
          await cancellaBozza(b.id);
          disegnaBozze();
        }
      };
      ulB.appendChild(li);
    });
    bozzeElenco = bozze;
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
    if (esistente) { if (await apriBozza(esistente)) testo($("#stato"), "Ho riaperto le correzioni non ancora pubblicate."); return; }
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
  function apriPrima(dimenticata) {
    testo($("#titolo-prima"), "Cambia password o chiave");
    $("#spiega-prima").hidden = true;
    $("#nota-dimenticata").hidden = !dimenticata;
    $("#prima-indietro").hidden = false;
    testo($("#msg-prima"), "");
    mostra("prima");
  }
  $("#cambia-chiave").addEventListener("click", function () { apriPrima(false); });
  $("#dimenticata").addEventListener("click", function () { apriPrima(true); });
  $("#prima-indietro").addEventListener("click", function () { if (token) apriElenco(); else mostra("accesso"); });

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
        sha: vecchio ? vecchio.sha : undefined, author: AUTORE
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
