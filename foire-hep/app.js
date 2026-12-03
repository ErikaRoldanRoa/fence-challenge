(function () {
  'use strict';

  var F = window.FOIRE;
  var STORAGE_KEY = 'fc-foire-devices';
  var BOARD_LABELS = {
    sq: 'Damier 9 × 9',
    hex: "Nid d'abeilles",
    tri: 'Champ de triangles',
    sq20: 'Grand damier 20 × 20',
    hex6: 'Grand hexagone',
    tri10: 'Grand triangle'
  };

  var form = document.getElementById('score-form');
  var nameInput = document.getElementById('name');
  var boardSelect = document.getElementById('board');
  var areaInput = document.getElementById('area');
  var sendBtn = document.getElementById('send');
  var statusEl = document.getElementById('status');
  var linkRanking = document.getElementById('link-ranking');
  var linkFeedback = document.getElementById('link-feedback');

  var memDevices = Object.create(null);
  var sending = false;

  var isTest = new URLSearchParams(window.location.search).get('test') === '1';
  // the stand's key, from the QR's link (#k=...), kept on this phone; without it nothing is sent
  var stationKey = F.key(true);
  if (linkRanking) {
    linkRanking.setAttribute('href', isTest ? 'ecran.html?test=1' : 'ecran.html');
  }
  if (linkFeedback && F && F.feedback) {
    linkFeedback.setAttribute('href', F.feedback);
  }

  function setStatus(msg, tone) {
    statusEl.textContent = msg;
    if (tone) statusEl.setAttribute('data-tone', tone);
    else statusEl.removeAttribute('data-tone');
  }

  function isEnded() {
    return !!(F && typeof F.ends === 'number' && Date.now() >= F.ends);
  }

  function syncEnded() {
    if (isEnded()) {
      sendBtn.disabled = true;
      setStatus('Le classement du jour est terminé.', 'closed');
      return true;
    }
    return false;
  }

  function randomDeviceId() {
    var alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var out = 'hep-';
    if (window.crypto && window.crypto.getRandomValues) {
      var buf = new Uint8Array(24);
      while (out.length < 16) {
        window.crypto.getRandomValues(buf);
        for (var i = 0; i < buf.length && out.length < 16; i++) {
          if (buf[i] < 252) out += alphabet[buf[i] % 36];
        }
      }
      return out;
    }
    while (out.length < 16) {
      out += alphabet[Math.floor(Math.random() * 36)];
    }
    return out;
  }

  function deviceFor(name) {
    var key = name.toLowerCase();
    var map = Object.create(null);
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        var keys = Object.keys(parsed);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          var v = parsed[k];
          if (typeof v === 'string' && v.length >= 8 && /^[A-Za-z0-9-]+$/.test(v) && !/^test-/i.test(v)) {
            map[k] = v;
          }
        }
      }
    } catch (e) {}
    var id = map[key] || memDevices[key];
    if (!id) {
      id = randomDeviceId();
    }
    memDevices[key] = id;
    map[key] = id;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    } catch (e) {}
    return id;
  }

  syncEnded();
  if (!stationKey && !isEnded()) {
    sendBtn.disabled = true;
    setStatus('Scannez le QR du stand.', 'closed');
  }
  setInterval(syncEnded, 5000);
  // the QR scanned again over an open page: read its key at once
  window.addEventListener('hashchange', function () { window.location.reload(); });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) syncEnded();
  });

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    if (sending) return;
    if (syncEnded()) return;
    if (!stationKey) {
      setStatus('Scannez le QR du stand.', 'closed');
      return;
    }

    var cleanName = nameInput.value.replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (!cleanName) {
      nameInput.value = '';
      if (typeof form.reportValidity === 'function') form.reportValidity();
      nameInput.focus();
      return;
    }

    var board = boardSelect.value;
    var rawArea = areaInput.value.trim();
    var area = Number(rawArea);
    if (!Object.prototype.hasOwnProperty.call(BOARD_LABELS, board) || !rawArea || !Number.isInteger(area) || area < 1 || area > 5000) {
      setStatus("Vérifiez le plateau et l'aire.", 'error');
      return;
    }

    var cfg = F.pick();
    var device = deviceFor(cleanName);

    sending = true;
    sendBtn.disabled = true;
    try {
      var res = await fetch(F.api, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
          action: 'submitFence',
          workshop: cfg.workshop,
          token: stationKey,
          device: device,
          name: cleanName,
          team: '',
          board: board,
          area: area
        })
      });
      if (!res.ok) {
        setStatus('Pas de réseau : réessayez.', 'warn');
        return;
      }
      var j = await res.json();
      if (!j || typeof j.status !== 'string') {
        setStatus('Pas de réseau : réessayez.', 'warn');
        return;
      }
      if (j.status === 'ok') {
        var best = typeof j.best === 'number' ? j.best : area;
        var label = BOARD_LABELS[j.board] || BOARD_LABELS[board];
        var tail = j.leader
          ? 'Vous êtes en tête de ce plateau !'
          : 'Le record du plateau : ' + (typeof j.top === 'number' ? j.top : best) + ' cases.';
        setStatus('Enregistré : ' + best + ' cases sur ' + label + '. ' + tail, 'ok');
        areaInput.value = '';
      } else if (j.status === 'closed') {
        setStatus('Le classement du jour est terminé.', 'closed');
      } else if (j.status === 'error') {
        setStatus("Vérifiez le plateau et l'aire.", 'error');
      } else {
        setStatus('Pas de réseau : réessayez.', 'warn');
      }
    } catch (err) {
      setStatus('Pas de réseau : réessayez.', 'warn');
    } finally {
      sending = false;
      sendBtn.disabled = isEnded() || !stationKey;
      if (isEnded()) {
        setStatus('Le classement du jour est terminé.', 'closed');
      }
    }
  });
})();
