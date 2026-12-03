// The stand's TV page (03.12.2026): what today's visitors say in the questionnaire (stats.json, a snapshot of anonymous
// aggregates refreshed during the fair), the day's challenge numbers read live, and a QR to the questionnaire.
(function () {
  'use strict';

  var F = window.FOIRE;
  var W = F.pick().workshop;
  var $ = function (id) { return document.getElementById(id); };
  var BOARDS = { hex6: 'grand hexagone', sq20: 'grand damier 20 × 20', sq: 'damier 9 × 9', tri10: 'grand triangle', hex: "nid d'abeilles", tri: 'champ de triangles' };

  function ended() { return Date.now() >= F.ends; }
  function norm(s) { return String(s || '').trim().toLowerCase(); }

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

  function render(s) {
    var n = Number(s.n) || 0;
    $('n').textContent = String(n);
    $('nLbl').textContent = n === 1 ? 'avis donné' : 'avis donnés';
    var roles = Array.isArray(s.roles) ? s.roles : [];
    $('roles').textContent = roles.map(function (r) { return r[1] + ' ' + r[0]; }).join(' · ');
    var adj = Array.isArray(s.adjectives) ? s.adjectives : [], stm = Array.isArray(s.statements) ? s.statements : [];
    bars($('adj'), adj);
    bars($('stm'), stm);
    $('adjH').hidden = !adj.length;
    $('stmH').hidden = !stm.length;
    $('wait').hidden = !!adj.length;
    var u = s.understood, it = s.interest;
    $('und').textContent = '';
    $('int').textContent = '';
    if (u) {
      $('und').appendChild(document.createTextNode('Ont compris : '));
      var b1 = document.createElement('b'); b1.textContent = u.full + ' %'; $('und').appendChild(b1);
      $('und').appendChild(document.createTextNode(' entièrement, ' + u.partly + ' % en partie'));
    }
    if (it) {
      $('int').appendChild(document.createTextNode('Intéressé·es : '));
      var b2 = document.createElement('b'); b2.textContent = it.all + ' %'; $('int').appendChild(b2);
      $('int').appendChild(document.createTextNode(' (dont ' + it.very + ' % très intéressé·es)'));
    }
    $('upd').textContent = s.updated ? 'Questionnaires en ligne · mis à jour à ' + s.updated : '';
  }

  async function loadStats() {
    try {
      var r = await fetch('stats.json?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) render(await r.json());
    } catch (e) {}
  }

  // The day's challenge, read live (nicknames chosen for the stand's screen today).
  async function loadFences() {
    try {
      var r = await fetch(F.api + '?action=getFences&workshop=' + encodeURIComponent(W), { cache: 'no-store' });
      var j = await r.json();
      var rows = (j && Array.isArray(j.fences) ? j.fences : []).filter(function (x) { return x && x.name && Number(x.area) > 0; });
      var el = $('fence');
      el.textContent = '';
      if (!rows.length) { el.hidden = true; return; }
      var names = Object.create(null), best = Object.create(null);
      rows.forEach(function (x) {
        names[norm(x.name)] = 1;
        var a = Number(x.area);
        if (!best[x.board] || a > best[x.board].a) best[x.board] = { a: a, who: String(x.name).slice(0, 20) };
      });
      var count = Object.keys(names).length;
      el.appendChild(document.createTextNode('Défi de la clôture : '));
      var bn = document.createElement('b'); bn.textContent = String(count); el.appendChild(bn);
      el.appendChild(document.createTextNode(count === 1 ? ' participant·e' : ' participant·es'));
      Object.keys(best).filter(function (k) { return BOARDS[k]; }).sort(function (a, b) { return best[b].a - best[a].a; }).slice(0, 2).forEach(function (k) {
        el.appendChild(document.createTextNode(' · ' + BOARDS[k] + ' : '));
        var ba = document.createElement('b'); ba.textContent = best[k].a + ' cases'; el.appendChild(ba);
        el.appendChild(document.createTextNode(' (' + best[k].who + ')'));
      });
      el.hidden = false;
    } catch (e) {}
  }

  // The questionnaire, as a big QR with whole pixels per module and a white margin of four modules.
  var lastQr = 0;
  function drawQr() {
    var box = $('qr');
    if (typeof window.qrcode !== 'function' || !F.feedback) return;
    var col = box.closest('.col') || document.body;
    var avail = Math.round(Math.max(130, Math.min(280, col.clientWidth * 0.42, window.innerHeight * 0.2)));
    if (Math.abs(avail - lastQr) < 4 && box.firstChild) return;
    lastQr = avail;
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(new URL(F.feedback, location.href).href);
      qr.make();
      var n = qr.getModuleCount(), cell = Math.max(2, Math.floor(avail / (n + 8)));
      var img = document.createElement('img');
      img.alt = 'Code QR du questionnaire';
      img.width = img.height = cell * (n + 8);
      img.src = qr.createDataURL(cell, cell * 4);
      box.textContent = '';
      box.appendChild(img);
    } catch (e) {}
  }

  function closing() {
    if (!ended()) return;
    $('kicker').textContent = 'Fence Challenge · Foire aux maths · terminée';
    $('title').textContent = 'Merci ! Le bilan de la journée';
  }

  closing();
  drawQr();
  loadStats();
  loadFences();
  window.addEventListener('resize', drawQr);
  setInterval(loadStats, 60000);
  setInterval(loadFences, 30000);
  setInterval(closing, 10000);
})();
