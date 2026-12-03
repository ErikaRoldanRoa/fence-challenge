// The stand's TV page (03.12.2026): the day's challenge read live (records against each board's maximum, the participants,
// the phones' sign-up QR when the page's link carries the stand key), what today's visitors say in the questionnaire
// (stats.json, a snapshot of anonymous aggregates refreshed during the fair) and a QR to the questionnaire.
(function () {
  'use strict';

  var F = window.FOIRE;
  var W = F.pick().workshop;
  var isTest = new URLSearchParams(window.location.search).get('test') === '1';
  var key = F.key(true);
  var $ = function (id) { return document.getElementById(id); };
  // the boards of the stand, in the order shown; the maxima are the labs' own (hex-lab HexOrderData.best, square-lab's moves data)
  var BOARDS = [
    { id: 'hex6', label: 'Grand hexagone', max: 35, always: true },
    { id: 'sq20', label: 'Grand damier 20 × 20', max: 128, always: true },
    { id: 'sq', label: 'Damier 9 × 9' },
    { id: 'tri10', label: 'Grand triangle' },
    { id: 'hex', label: "Nid d'abeilles" },
    { id: 'tri', label: 'Champ de triangles' }
  ];

  // a larger area cannot be (the maximum, else the board's cell count): a mistyped hand score is not shown as a record
  var CAP = { hex6: 35, sq20: 128, sq: 81, tri10: 600 };

  function ended() { return Date.now() >= F.ends; }
  function norm(s) { return String(s || '').trim().toLowerCase(); }
  function txt(el, s) { el.appendChild(document.createTextNode(s)); }
  function bold(el, s, small) { var b = document.createElement(small ? 'small' : 'b'); b.textContent = s; el.appendChild(b); return b; }

  function bars(list, items) {
    list.textContent = '';
    items.forEach(function (it) {
      var p = Math.max(0, Math.min(100, Number(it[1]) || 0));
      var li = document.createElement('li');
      var t = document.createElement('span'); t.className = 't'; t.textContent = String(it[0]);
      var v = document.createElement('span'); v.className = 'v'; v.textContent = p + ' %';
      var b = document.createElement('span'); b.className = 'b';
      var i = document.createElement('i'); i.style.width = p + '%';
      b.appendChild(i); li.appendChild(t); li.appendChild(v); li.appendChild(b);
      list.appendChild(li);
    });
  }

  // The questionnaire's aggregates (the top words and statements only: the screen is shared with the challenge).
  function renderStats(s) {
    var n = Number(s.n) || 0;
    $('n').textContent = String(n);
    $('nLbl').textContent = n === 1 ? 'avis donné' : 'avis donnés';
    var roles = Array.isArray(s.roles) ? s.roles : [];
    $('roles').textContent = roles.map(function (r) { return r[1] + ' ' + r[0]; }).join(' · ');
    var adj = (Array.isArray(s.adjectives) ? s.adjectives : []).slice(0, 3), stm = (Array.isArray(s.statements) ? s.statements : []).slice(0, 2);
    bars($('adj'), adj.map(function (a) { return ['« ' + a[0] + ' »', a[1]]; }));
    bars($('stm'), stm);
    $('wait').hidden = !!adj.length;
    $('upd').textContent = s.updated ? 'Questionnaires en ligne · mis à jour à ' + s.updated : '';
  }

  async function loadStats() {
    try {
      var r = await fetch('stats.json?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) renderStats(await r.json());
    } catch (e) {}
  }

  // The day's challenge, read live (nicknames chosen for the stand's screen today).
  var rows = [];
  function renderFences() {
    var list = $('rec');
    list.textContent = '';
    var names = Object.create(null), best = Object.create(null);
    rows.forEach(function (x) {
      names[norm(x.name)] = 1;
      var a = Number(x.area);
      if (CAP[x.board] && a > CAP[x.board]) return;
      if (!best[x.board] || a > best[x.board].a) best[x.board] = { a: a, who: [] };
    });
    rows.forEach(function (x) {
      var b = best[x.board], nm = String(x.name).slice(0, 20);
      if (b && Number(x.area) === b.a && b.who.indexOf(nm) < 0) b.who.push(nm);
    });
    BOARDS.forEach(function (bd) {
      var b = best[bd.id];
      if (!b && !bd.always) return;
      var li = document.createElement('li');
      var t = document.createElement('span'); t.className = 'bd'; t.textContent = bd.label; li.appendChild(t);
      var ar = document.createElement('span'); ar.className = 'ar';
      txt(ar, b ? String(b.a) : '–');
      if (bd.max) bold(ar, ' / ' + bd.max, true);
      li.appendChild(ar);
      var who = document.createElement('span'); who.className = 'who';
      if (!b) who.textContent = ended() ? 'Pas de clôture enregistrée.' : 'Pas encore de clôture : à vous !';
      else if (bd.max && b.a >= bd.max) { who.textContent = '⭐ Le maximum, atteint par ' + b.who.join(', '); li.className = 'max'; }
      else who.textContent = 'Record : ' + b.who.join(', ') + (bd.max && !ended() ? ' · encore ' + (bd.max - b.a) + ' pour le maximum' : '');
      li.appendChild(who);
      list.appendChild(li);
    });
    var count = Object.keys(names).length, p = $('parts');
    p.textContent = '';
    if (count) { bold(p, String(count)); txt(p, count === 1 ? ' participant·e aujourd\'hui' : ' participant·es aujourd\'hui'); }
    fitPics();
  }
  async function loadFences() {
    try {
      var r = await fetch(F.api + '?action=getFences&workshop=' + encodeURIComponent(W), { cache: 'no-store' });
      var j = await r.json();
      if (j && Array.isArray(j.fences)) {
        rows = j.fences.filter(function (x) { return x && x.name && Number(x.area) > 0 && typeof x.board === 'string'; });
        renderFences();
      }
    } catch (e) {}
  }

  // Two QR codes, whole pixels per module and a white margin of four modules: the phones' sign-up, the questionnaire.
  function qrImg(box, text, avail, alt) {
    if (typeof window.qrcode !== 'function') return;
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      var n = qr.getModuleCount(), cell = Math.max(2, Math.floor(avail / (n + 8)));
      var img = document.createElement('img');
      img.alt = alt;
      img.width = img.height = cell * (n + 8);
      img.src = qr.createDataURL(cell, cell * 4);
      box.textContent = '';
      box.appendChild(img);
    } catch (e) {}
  }
  var lastSize = '';
  function drawQr() {
    var col = document.querySelector('.col') || document.body;
    var big = Math.round(Math.max(130, Math.min(260, col.clientWidth * 0.36, window.innerHeight * 0.24)));
    var small = Math.round(Math.max(150, Math.min(200, col.clientWidth * 0.28, window.innerHeight * 0.17)));
    var sig = big + '/' + small + '/' + (key ? 1 : 0);
    if (sig === lastSize) return;
    lastSize = sig;
    if (key) qrImg($('qrJ'), new URL((isTest ? 'jouer.html?test=1' : 'jouer.html') + '#k=' + key, location.href).href, big, 'Code QR pour vous inscrire sur votre téléphone');
    if (F.feedback) qrImg($('qr'), new URL(F.feedback, location.href).href, small, 'Code QR du questionnaire');
  }

  // The morning's photos (board-only crops) take the room the records leave; too little room, they step aside.
  function fitPics() {
    var p = $('pics'), img = p && p.querySelector('img');
    if (!p) return;
    p.style.visibility = '';
    p.style.visibility = img && img.getBoundingClientRect().height >= 80 ? '' : 'hidden';
  }

  function closing() {
    var over = ended();
    $('join').hidden = over || !key;
    if (over) {
      $('kicker').textContent = 'Foire aux maths · HEP Vaud · 3 décembre 2026 · terminée';
      $('title').textContent = 'Merci ! Le bilan de la journée';
      $('recH').textContent = 'Records de la journée';
      $('picsH').textContent = 'Les clôtures de ce matin';
    }
  }

  closing();
  drawQr();
  renderFences();
  loadStats();
  loadFences();
  window.addEventListener('resize', function () { drawQr(); fitPics(); });
  Array.prototype.forEach.call(document.querySelectorAll('#pics img'), function (im) { im.addEventListener('load', fitPics); });
  window.addEventListener('hashchange', function () { window.location.reload(); });
  setInterval(loadStats, 60000);
  setInterval(loadFences, 15000);
  setInterval(function () { closing(); renderFences(); }, 10000);
})();
