(function () {
  'use strict';

  var F = window.FOIRE;
  var BOARDS = ['sq', 'hex', 'tri', 'sq20', 'hex6', 'tri10'];
  var qrEl = document.getElementById('qr');
  var finalEl = document.getElementById('final');

  var isTest = new URLSearchParams(window.location.search).get('test') === '1';
  // the stand's key comes in this screen's link (#k=...) and goes on to the phones in the QR; without it, no QR
  var stationKey = F && typeof F.key === 'function' ? F.key(false) : '';
  var joinUrl = stationKey ? new URL((isTest ? 'index.html?test=1' : 'index.html') + '#k=' + stationKey, window.location.href).href : '';
  var joinEl = document.querySelector('.join');
  var lastQrSize = 0;

  function drawQr() {
    if (!joinUrl) { if (joinEl) joinEl.hidden = true; return; }
    if (!qrEl || typeof window.qrcode !== 'function') return;
    var size = window.innerWidth >= 960
      ? Math.max(88, Math.round(Math.min(window.innerWidth * 0.12, window.innerHeight * 0.2)))
      : 120;
    if (Math.abs(size - lastQrSize) < 4 && qrEl.firstChild) return;
    lastQrSize = size;
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(joinUrl);
      qr.make();
      var n = qr.getModuleCount(), cell = Math.max(2, Math.floor(size / (n + 8)));
      var img = document.createElement('img');
      img.alt = 'Code QR pour inscrire votre score';
      img.width = img.height = cell * (n + 8);
      img.src = qr.createDataURL(cell, cell * 4);
      qrEl.textContent = '';
      qrEl.appendChild(img);
    } catch (e) {}
  }

  function syncEnded() {
    var over = !!(F && typeof F.ends === 'number' && Date.now() >= F.ends);
    if (finalEl) finalEl.hidden = !over;
    document.body.classList.toggle('over', over);
  }

  function cmpAt(x, y) {
    var sx = String(x == null ? '' : x);
    var sy = String(y == null ? '' : y);
    var tx = Date.parse(sx);
    var ty = Date.parse(sy);
    if (!Number.isNaN(tx) && !Number.isNaN(ty) && tx !== ty) return tx - ty;
    return sx < sy ? -1 : sx > sy ? 1 : 0;
  }

  function compareRows(a, b) {
    return (Number(b.area) - Number(a.area)) || cmpAt(a.at, b.at);
  }

  var seen = Object.create(null);
  var hasLoadedOnce = false;

  function renderRows(rows) {
    for (var i = 0; i < BOARDS.length; i++) {
      var b = BOARDS[i];
      var ol = document.getElementById('r-' + b);
      if (!ol) continue;
      var boardRows = rows.filter(function (r) {
        return r && r.board === b && Number.isFinite(Number(r.area)) && Number(r.area) >= 1;
      }).sort(compareRows);
      var list = boardRows.slice(0, 5);
      ol.innerHTML = '';
      if (!list.length) {
        var empty = document.createElement('li');
        empty.className = 'empty';
        empty.textContent = 'À vous de jouer';
        ol.appendChild(empty);
      } else {
        for (var k = 0; k < list.length; k++) {
          var r = list[k];
          var areaNum = Number(r.area);
          var dispName = String(r.name || '·');
          var seenKey = b + '\u0000' + dispName;
          var fresh = hasLoadedOnce && (seen[seenKey] === undefined || seen[seenKey] < areaNum);
          var li = document.createElement('li');
          if (fresh) li.className = 'new';
          var p = document.createElement('span');
          p.className = 'p';
          p.textContent = String(k + 1);
          var nm = document.createElement('span');
          nm.className = 'nm';
          nm.textContent = dispName;
          var a = document.createElement('span');
          a.className = 'a';
          a.textContent = areaNum + ' cases';
          li.appendChild(p);
          li.appendChild(nm);
          li.appendChild(a);
          ol.appendChild(li);
        }
      }
      for (var m = 0; m < boardRows.length; m++) {
        var row = boardRows[m];
        var kName = b + '\u0000' + String(row.name || '·');
        var rowArea = Number(row.area);
        if (seen[kName] === undefined || seen[kName] < rowArea) {
          seen[kName] = rowArea;
        }
      }
    }
    hasLoadedOnce = true;
  }

  var refreshing = false;

  async function refresh() {
    syncEnded();
    if (refreshing || !F || !F.api) return;
    refreshing = true;
    try {
      var cfg = F.pick();
      var url = F.api + '?action=getFences&workshop=' + encodeURIComponent(cfg.workshop);
      var res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return;
      var j = await res.json();
      if (!j || j.status !== 'ok' || !Array.isArray(j.fences)) return;
      renderRows(j.fences);
    } catch (e) {
      // Keep the last ranking on a network error.
    } finally {
      refreshing = false;
    }
  }

  drawQr();
  window.addEventListener('resize', drawQr);
  // a link opened over this page (a new #k=...) takes effect at once
  window.addEventListener('hashchange', function () { window.location.reload(); });
  syncEnded();
  refresh();
  setInterval(refresh, 5000);
})();
