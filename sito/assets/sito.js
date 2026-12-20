/* JavaScript del sito: serve solo a "una a caso", alle frecce della tastiera, alla foto in grande,
   a "mostra altri" nell'archivio, a preparare in anticipo i pezzi vicini e a [ COPIA ] in "segui".
   Senza JavaScript le pagine funzionano lo stesso.
   NUMERI e FOTO li scrive il programma che costruisce il sito. */
(function () {
  "use strict";
  var NUMERI = [1,2,3,4,5];
  var FOTO = {"1":["37c48a97",1600],"2":["dcc4b02e",1600],"3":["7a0d6429",1600],"4":["1d897e71",1600],"5":["2f6c9eec",1600]};      // numero -> [versione della foto, lato più grande]
  var EST = "";
  var TAGLI = [480, 800, 1200, 1600];

  function leggi(chiave, ripiego) {
    try { var v = sessionStorage.getItem(chiave); return v === null ? ripiego : JSON.parse(v); }
    catch (e) { return ripiego; }
  }
  function scrivi(chiave, valore) {
    try { sessionStorage.setItem(chiave, JSON.stringify(valore)); } catch (e) { /* niente memoria: pazienza */ }
  }

  var corpo = document.body;
  var n = parseInt(corpo.getAttribute("data-n"), 10);
  var visti = leggi("visti", []);
  if (!Array.isArray(visti)) visti = [];

  // Pagina del pezzo: lo segno come visto e come ultimo letto. Se il browser la sta preparando
  // in anticipo (prerender), aspetto che la pagina venga davvero aperta.
  function segna() {
    visti = leggi("visti", []);
    if (!Array.isArray(visti)) visti = [];
    if (visti.indexOf(n) < 0) { visti.push(n); scrivi("visti", visti); }
    scrivi("ultimo", n);
  }
  if (!isNaN(n)) {
    if (document.prerendering) document.addEventListener("prerenderingchange", segna, { once: true });
    else segna();
  }

  // [ TORNA AL PEZZO ]: riporta all'ultimo pezzo letto in questa visita.
  var ultimo = leggi("ultimo", null);
  var torna = document.querySelector("[data-torna]");
  if (torna && typeof ultimo === "number" && NUMERI.indexOf(ultimo) >= 0) {
    torna.setAttribute("href", ultimo + EST);
  }

  // [ UNA A CASO ]: mai un pezzo già visto nella stessa visita; finiti tutti, si ricomincia.
  // Il pezzo si sceglie subito, così il browser può prepararlo mentre leggi.
  var caso = document.querySelector("[data-caso]");
  var scelto = null;
  function scegli() {
    var nuovi = NUMERI.filter(function (x) { return x !== n && visti.indexOf(x) < 0; });
    if (!nuovi.length) nuovi = NUMERI.filter(function (x) { return x !== n; });
    return nuovi.length ? nuovi[Math.floor(Math.random() * nuovi.length)] : null;
  }
  if (caso && NUMERI.length > 1) {
    scelto = scegli();
    if (scelto !== null) caso.setAttribute("href", scelto + EST);
    caso.addEventListener("click", function () {
      var nuovi = NUMERI.filter(function (x) { return x !== n && visti.indexOf(x) < 0; });
      if (!nuovi.length) scrivi("visti", isNaN(n) ? [] : [n]);   // visti tutti: si ricomincia
    });
  }

  // Una foto non ancora arrivata resta nascosta e poi compare con la dissolvenza; se è già pronta, niente.
  function attendi(img) {
    if (img.complete) return;
    img.classList.add("attesa");
    img.addEventListener("load", function () { img.classList.remove("attesa"); }, { once: true });
  }

  // [ MOSTRA ALTRI ] nell'archivio: senza JavaScript porta alla pagina dopo; con JavaScript
  // le Polaroid della pagina dopo si aggiungono sotto a queste, e il pulsante passa alla successiva.
  var altri = document.querySelector("[data-altri]");
  if (altri && window.fetch && window.DOMParser) {
    altri.addEventListener("click", function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || altri.getAttribute("aria-busy") === "true") return;
      e.preventDefault();
      altri.setAttribute("aria-busy", "true");
      fetch(altri.href).then(function (r) {
        if (!r.ok) throw new Error(r.status);
        return r.text();
      }).then(function (html) {
        var doc = new DOMParser().parseFromString(html, "text/html");
        var griglia = document.querySelector(".griglia");
        var nuove = doc.querySelectorAll(".griglia > a");
        var prima = griglia.children.length;
        nuove.forEach(function (a) {
          var tessera = griglia.appendChild(document.importNode(a, true));
          tessera.querySelectorAll("img.sfuma").forEach(attendi);
        });
        var dopo = doc.querySelector("[data-altri]");
        var quanti = document.querySelector(".altri .quanti");
        if (dopo) {
          altri.href = dopo.getAttribute("href");
          altri.removeAttribute("aria-busy");
          if (quanti) quanti.textContent = griglia.children.length + " di " + quanti.getAttribute("data-totale");
        } else {
          altri.parentNode.remove();
        }
        var prossima = griglia.children[prima];
        if (prossima) prossima.focus({ preventScroll: true });
      }).catch(function () {
        location.href = altri.href;   // qualcosa non va: si apre la pagina dopo, come senza JavaScript
      });
    });
  }

  // Foto in grande: un clic apre, un clic (o Esc) chiude.
  var apri = document.querySelector("[data-zoom]");
  var zoom = null, chiusura = null;
  var senzaMoto = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  // si chiude come si apre, al contrario: la foto rimpicciolisce appena e il fondo sfuma
  function chiudi() {
    if (!zoom || zoom.hidden || !zoom.classList.contains("aperto")) return;
    zoom.classList.remove("aperto");
    clearTimeout(chiusura);
    chiusura = setTimeout(function () {
      zoom.hidden = true;
      document.documentElement.classList.remove("zoom-aperto");
    }, senzaMoto ? 0 : 260);
    apri.focus({ preventScroll: true });
  }
  if (apri) {
    apri.addEventListener("click", function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      var piccola = apri.querySelector("img");
      if (!zoom) {
        zoom = document.createElement("button");
        zoom.type = "button";
        zoom.className = "zoom";
        zoom.setAttribute("aria-label", "Chiudi la foto");
        var img = document.createElement("img");
        img.alt = piccola.alt;
        // Subito la foto che è già sulla pagina (niente attesa, niente testo alternativo);
        // la misura grande arriva dietro e prende il suo posto quando è pronta.
        img.src = piccola.currentSrc || piccola.src;
        zoom.appendChild(img);
        zoom.addEventListener("click", chiudi);
        corpo.appendChild(zoom);
        var grande = new Image();
        grande.sizes = "(orientation: portrait) calc(100vw - 32px), calc(100vh - 32px)";
        grande.srcset = piccola.getAttribute("srcset");
        grande.src = apri.getAttribute("href");
        var metti = function () { img.sizes = grande.sizes; img.srcset = grande.srcset; img.src = grande.currentSrc || grande.src; };
        if (grande.decode) grande.decode().then(metti, function () {});
        else grande.onload = metti;
      }
      clearTimeout(chiusura);
      zoom.hidden = false;
      document.documentElement.classList.add("zoom-aperto");
      requestAnimationFrame(function () { requestAnimationFrame(function () { zoom.classList.add("aperto"); }); });
      zoom.focus();
    });
  }

  // Frecce: pezzo precedente e successivo.
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { chiudi(); return; }
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (zoom && zoom.classList.contains("aperto")) return;
    var dove = e.key === "ArrowLeft" ? "[data-prec]" : e.key === "ArrowRight" ? "[data-succ]" : null;
    var link = dove && document.querySelector(dove);
    if (link) location.href = link.getAttribute("href");
  });

  // Prepara in anticipo il pezzo precedente, il successivo e quello a caso: pagina e foto,
  // nella stessa misura che il browser ha scelto per questa foto. Così, al clic, sono già qui.
  function prepara() {
    if (isNaN(n)) return;
    var conn = navigator.connection;
    if (conn && (conn.saveData || /2g/.test(conn.effectiveType || ""))) return;
    var mia = document.querySelector(".pezzo-foto img");
    var m = mia && /-(\d+)\.jpg/.exec(mia.currentSrc || "");
    var misura = m ? parseInt(m[1], 10) : 800;
    var vicini = [];
    ["[data-prec]", "[data-succ]"].forEach(function (s) {
      var a = document.querySelector(s);
      var x = a && parseInt(a.getAttribute("href"), 10);
      if (x) vicini.push(x);
    });
    if (scelto !== null) vicini.push(scelto);
    vicini.forEach(function (x) {
      var f = FOTO[x];
      if (!f) return;
      var adatti = TAGLI.filter(function (t) { return t <= f[1]; });
      var t = adatti.filter(function (m) { return m >= misura; })[0] || adatti[adatti.length - 1] || f[1];
      new Image().src = "foto/" + x + "-" + t + ".jpg?v=" + f[0];
      var l = document.createElement("link");
      l.rel = "prefetch";
      l.href = x + EST;
      document.head.appendChild(l);
    });
  }
  function quandoLibero() {
    if ("requestIdleCallback" in window) requestIdleCallback(prepara, { timeout: 2000 });
    else setTimeout(prepara, 600);
  }
  // Pagina "segui": [ COPIA ] copia l'indirizzo del feed e per due secondi dice "copiato".
  document.querySelectorAll("[data-copia]").forEach(function (b) {
    var etichetta = b.innerHTML;
    b.hidden = false;
    b.addEventListener("click", function () {
      var fatto = function () {
        b.innerHTML = '<span aria-hidden="true">[ </span>copiato<span aria-hidden="true"> ]</span>';
        setTimeout(function () { b.innerHTML = etichetta; }, 2000);
      };
      var aMano = function () {   // senza appunti: seleziono l'indirizzo, così basta "Copia"
        var r = document.createRange();
        r.selectNodeContents(b.previousElementSibling);
        var sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(b.getAttribute("data-copia")).then(fatto, aMano);
      } else aMano();
    });
  });

  if (document.prerendering) document.addEventListener("prerenderingchange", quandoLibero, { once: true });
  else if (document.readyState === "complete") quandoLibero();
  else window.addEventListener("load", quandoLibero);
})();
