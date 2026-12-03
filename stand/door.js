// Visitor door for a stand (stand/?w=<workshop>#k=<key>).
// Fetches the stand's public face via getStand, caches the last answer per
// workshop for offline resilience, writes an expiring fc-contest ticket,
// offers the browser's install prompt when available, and opens ../play/.
(function () {
  "use strict";

  var API = "https://script.google.com/macros/s/AKfycbxR84v8EDB4bV5icuTFLuRPZn5g0fwYmQd9fm0vPKkOGERLzldZwkV0JTup3UxFX5g/exec";
  var DEFAULT_TITLE = "Le Défi de la Clôture";
  var T = window.FenceTicket;
  var B = window.FenceBoards;
  var $ = function (id) { return document.getElementById(id); };

  var deferredInstall = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    deferredInstall = e;
  });

  function readJson(k, fallback) {
    try {
      var raw = localStorage.getItem(k);
      if (!raw) return fallback;
      var v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function writeJson(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
  }

  function cleanId(s) {
    var v = String(s || "").trim();
    return /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : "";
  }

  function cleanTitle(s) {
    return String(s || "").replace(/[<>"'`\\\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  }

  function cleanName(s) {
    return String(s || "").replace(/[<>"'`\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
  }

  function printableBoards() {
    if (B && Array.isArray(B.BOARDS) && typeof B.isPrintable === "function") {
      var list = B.BOARDS.filter(function (b) { return b.geometry === "printed" && B.isPrintable(b.id); })
        .map(function (b) { return b.id; });
      if (list.length) return list;
    }
    return ["sq9", "hex5", "tri4", "sq20", "hex6", "tri8"];
  }

  function mapBoardToSheet(raw) {
    var id = String(raw || "").trim();
    if (!id) return "";
    if (B && typeof B.get === "function") {
      if (B.get(id)) return typeof B.current === "function" ? (B.current(id) || id) : id;
      if (typeof B.scoreKey === "function") {
        var all = printableBoards();
        for (var i = 0; i < all.length; i++) {
          if (B.scoreKey(all[i]) === id) return all[i];
        }
      }
    }
    var fallbackMap = { sq: "sq9", hex: "hex5", tri: "tri4", sq20: "sq20", hex6: "hex6", tri10: "tri8", tri8: "tri8", sq9: "sq9", hex5: "hex5", tri4: "tri4" };
    return fallbackMap[id] || "";
  }

  function resolveBoards(rawBoards) {
    var arr = Array.isArray(rawBoards)
      ? rawBoards
      : typeof rawBoards === "string"
        ? rawBoards.split(",")
        : [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var mapped = mapBoardToSheet(arr[i]);
      if (mapped && out.indexOf(mapped) < 0) out.push(mapped);
    }
    return out.length ? out : printableBoards();
  }

  function randomDeviceId(avoid) {
    var alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    var id = "";
    for (var tries = 0; tries < 8; tries++) {
      var out = "std-";
      if (window.crypto && window.crypto.getRandomValues) {
        var buf = new Uint8Array(24);
        while (out.length < 16) {
          window.crypto.getRandomValues(buf);
          for (var i = 0; i < buf.length && out.length < 16; i++) {
            if (buf[i] < 252) out += alphabet[buf[i] % 36];
          }
        }
      } else {
        while (out.length < 16) out += alphabet[Math.floor(Math.random() * 36)];
      }
      id = out;
      if (!avoid || id !== avoid) break;
    }
    return id;
  }

  var params = new URLSearchParams(window.location.search);
  var initialValid = T ? T.read(localStorage, Date.now()) : null;
  var W = cleanId(params.get("w")) || (initialValid ? cleanId(initialValid.workshop) : "");
  var linkTitle = cleanTitle(params.get("title") || params.get("t"));
  var keptKey = "";

  function pickKey(workshop, currentTicket) {
    if (!workshop) return "";
    var store = "fc-stand-key:" + workshop;
    var m = /(?:^#|&)k=([A-Za-z0-9_-]{6,64})(?:&|$)/.exec(window.location.hash || "");
    var k = "";
    if (m) {
      k = m[1];
      keptKey = k;
      try { localStorage.setItem(store, k); } catch (e) {}
      try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch (e) {}
    } else {
      try { k = localStorage.getItem(store) || ""; } catch (e) {}
      if (!k && keptKey) k = keptKey;
      if (!k && currentTicket && currentTicket.workshop === workshop && typeof currentTicket.token === "string") {
        k = currentTicket.token;
      }
    }
    return /^[A-Za-z0-9_-]{6,64}$/.test(k) ? k : "";
  }

  var key = pickKey(W, initialValid);
  var face = null;
  var switching = false;

  function defaultFace(workshop) {
    return {
      status: "ok",
      workshop: workshop,
      title: linkTitle || DEFAULT_TITLE,
      opens: "",
      closes: T ? T.endOfZurichDay(Date.now()) : "",
      boards: printableBoards(),
      feedback: "",
      audience: "adults",
      showMax: false,
      freePlay: false,
    };
  }

  function normalizeFace(j, workshop) {
    if (!j || typeof j !== "object") return null;
    if (j.status === "closed") {
      return {
        status: "closed",
        workshop: workshop,
        title: cleanTitle(j.title) || linkTitle || DEFAULT_TITLE,
      };
    }
    if (j.status !== "ok") return null;
    return {
      status: "ok",
      workshop: workshop,
      title: cleanTitle(j.title) || linkTitle || DEFAULT_TITLE,
      opens: typeof j.opens === "string" ? j.opens.trim() : "",
      closes: typeof j.closes === "string" ? j.closes.trim() : "",
      boards: resolveBoards(j.boards),
      feedback: typeof j.feedback === "string" ? j.feedback.trim() : "",
      audience: j.audience === "pupils" ? "pupils" : "adults",
      showMax: j.showMax === true || j.showMax === "yes",
      freePlay: j.freePlay === true || j.freePlay === "yes",
    };
  }

  function loadStand(workshop) {
    if (!workshop) return Promise.resolve(null);
    var storeKey = "fc-stand-face:" + workshop;
    var ac = typeof AbortController === "function" ? new AbortController() : null;
    var timer = ac ? setTimeout(function () { ac.abort(); }, 3500) : 0;
    return fetch(API + "?action=getStand&workshop=" + encodeURIComponent(workshop), {
      cache: "no-store",
      signal: ac ? ac.signal : undefined,
    })
      .then(function (r) {
        if (timer) clearTimeout(timer);
        if (!r.ok) throw new Error("http " + r.status);
        return r.json();
      })
      .then(function (j) {
        var norm = normalizeFace(j, workshop);
        if (!norm) throw new Error("bad getStand");
        writeJson(storeKey, norm);
        return norm;
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        var kept = normalizeFace(readJson(storeKey, null), workshop);
        return kept || defaultFace(workshop);
      });
  }

  function isStandClosed(f, nowMs) {
    if (!f || f.status === "closed") return true;
    if (f.opens) {
      var oMs = T.parseInstant(f.opens);
      if (!Number.isFinite(oMs) || nowMs < oMs) return true;
    }
    if (f.closes) {
      var cMs = T.parseInstant(f.closes);
      if (!Number.isFinite(cMs) || nowMs >= cMs) return true;
    }
    return false;
  }

  function playHref() {
    var list = face && Array.isArray(face.boards) && face.boards.length ? face.boards : printableBoards();
    return "../play/?board=" + encodeURIComponent(list[0]);
  }

  function setStatus(msg) {
    $("status").textContent = msg || "";
  }

  function render() {
    var now = Date.now();
    var active = T ? T.read(localStorage, now) : null;
    if (!W) {
      $("step1").hidden = true;
      $("step2").hidden = true;
      setStatus("Scannez le QR du stand.");
      return;
    }
    if (!face) return;
    // adults: vous; pupils: tu, and a pseudo only
    var pupils = face.audience === "pupils";

    $("title").textContent = face.title || linkTitle || DEFAULT_TITLE;
    document.title = "Fence Challenge · " + $("title").textContent;

    if (isStandClosed(face, now)) {
      if (active && active.workshop === W && T) T.remove(localStorage);
      $("step1").hidden = true;
      $("step2").hidden = true;
      setStatus("Ce stand est fermé.");
      return;
    }

    var current = active && active.workshop === W ? active : null;
    key = key || pickKey(W, current);

    if (current && !switching) {
      $("step1").hidden = true;
      $("step2").hidden = false;
      $("name").textContent = current.name;
      $("change").textContent = pupils ? "Ce n'est pas moi : changer de pseudo" : "Ce n'est pas moi : changer de nom";
      $("continue").setAttribute("href", playHref());
      setStatus("");
      return;
    }

    $("who-label").textContent = pupils ? "Choisis un pseudo (pas ton vrai nom)" : "Prénom ou pseudo";
    $("consent").textContent = pupils
      ? "Ton pseudo s'affiche sur l'écran du stand, pour le classement d'aujourd'hui."
      : "Votre prénom ou un pseudo s'affiche sur l'écran du stand, pour le classement d'aujourd'hui.";
    $("who").setAttribute("autocapitalize", pupils ? "none" : "words");

    $("step1").hidden = false;
    $("step2").hidden = true;
    $("go").disabled = !key;
    setStatus(key ? "" : pupils ? "Scanne le QR du stand." : "Scannez le QR du stand.");
  }

  $("change").addEventListener("click", function (e) {
    e.preventDefault();
    switching = true;
    render();
    $("who").value = "";
    try { $("who").focus(); } catch (err) {}
  });

  $("form").addEventListener("submit", function (e) {
    e.preventDefault();
    var now = Date.now();
    var name = cleanName($("who").value);
    if (!W || !face || isStandClosed(face, now)) {
      render();
      return;
    }
    var active = T ? T.read(localStorage, now) : null;
    var current = active && active.workshop === W ? active : null;
    key = key || pickKey(W, current);
    if (!name || !key) return;

    var device = randomDeviceId(current ? current.device : "");
    var closesValue = face.closes || (T ? T.endOfZurichDay(now) : "");
    var ticket = {
      api: API,
      workshop: W,
      token: key,
      device: device,
      name: name,
      opens: face.opens || "",
      closes: closesValue,
      audience: face.audience === "pupils" ? "pupils" : "adults",
      created: new Date(now).toISOString(),
      back: window.location.pathname + window.location.search,
    };
    if (face.freePlay) ticket.freePlay = true;
    if (T) T.write(localStorage, ticket);
    switching = false;

    var target = playHref();
    if (deferredInstall && typeof deferredInstall.prompt === "function") {
      var d = deferredInstall;
      deferredInstall = null;
      var promptRes = null;
      try { promptRes = d.prompt(); } catch (err) { promptRes = null; }
      var wait = d.userChoice && typeof d.userChoice.then === "function" ? d.userChoice : promptRes;
      if (wait && typeof wait.then === "function") {
        var done = false;
        var go = function () {
          if (done) return;
          done = true;
          window.location.assign(target);
        };
        var guard = setTimeout(go, 1500);
        wait.then(function () { clearTimeout(guard); go(); }, function () { clearTimeout(guard); go(); });
        return;
      }
    }
    window.location.assign(target);
  });

  window.addEventListener("hashchange", function () {
    key = pickKey(W, T ? T.read(localStorage, Date.now()) : null) || key;
    render();
  });

  loadStand(W).then(function (loaded) {
    face = loaded;
    render();
    document.body.dataset.ready = "1";
  });

  setInterval(function () {
    if (face && isStandClosed(face, Date.now())) render();
  }, 10000);
})();
