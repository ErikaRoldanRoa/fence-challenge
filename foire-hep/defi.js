// The stand's challenge of the day (03.12.2026): the big-hexagon lab beside a live panel (the record, the board's maximum
// and who reached it, how many took part, the ranking). Each visitor gives a first name or a nickname; the lab's contest mode
// (contest.js, unchanged) notes every closed fence, and this page sends it to the day's ranking under that visitor's name.
(function () {
  'use strict';

  var F = window.FOIRE;
  var BOARD = 'hex6';
  var LAB_URL = '../hex-lab/index.html';
  var DEVICES = 'fc-foire-devices';
  var CTX = 'fc-contest';
  var QUEUE = 'fc-contest-queue';
  var PENDING = 'fc-defi-pending';
  var LABELS = { sq20: 'Grand damier 20 × 20', tri10: 'Grand triangle', sq: 'Damier 9 × 9', hex: "Nid d'abeilles", tri: 'Champ de triangles' };
  var isTest = new URLSearchParams(window.location.search).get('test') === '1';

  var W = F.pick().workshop;
  var key = F.key(true);
  var MAX = 0;                       // the board's largest possible area, read from the lab's own data once it is loaded
  var bestByDevice = Object.create(null);
  var rows = [];
  var seen = Object.create(null);
  var loadedOnce = false;
  var memDevices = Object.create(null);

  var lab = document.getElementById('lab');
  var $ = function (id) { return document.getElementById(id); };
  var ask = $('ask'), askForm = $('askForm'), who = $('who'), go = $('go'), cancel = $('cancel'), askWarn = $('askWarn');

  function ended() { return Date.now() >= F.ends; }
  function read(k, d) { try { var v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } }
  function write(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase(); }
  function clean(s) { return String(s || '').replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20); }
  function cases(n) { return n + (n === 1 ? ' case' : ' cases'); }
  function setStatus(t) { $('status').textContent = t || ''; }

  // The current player: the lab's contest context, when it is this workshop's.
  function ctx() {
    var c = read(CTX, null);
    return c && c.workshop === W && typeof c.device === 'string' && typeof c.name === 'string' && c.name ? c : null;
  }

  // One device id per name on this tablet, shared with the score page (the server keeps one row per device and board).
  function randomDeviceId() {
    var alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789', out = 'hep-';
    if (window.crypto && window.crypto.getRandomValues) {
      var buf = new Uint8Array(24);
      while (out.length < 16) {
        window.crypto.getRandomValues(buf);
        for (var i = 0; i < buf.length && out.length < 16; i++) if (buf[i] < 252) out += alphabet[buf[i] % 36];
      }
      return out;
    }
    while (out.length < 16) out += alphabet[Math.floor(Math.random() * 36)];
    return out;
  }
  function deviceFor(name) {
    var k = name.toLowerCase(), map = Object.create(null), parsed = read(DEVICES, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      Object.keys(parsed).forEach(function (n) {
        var v = parsed[n];
        if (typeof v === 'string' && v.length >= 8 && /^[A-Za-z0-9-]+$/.test(v) && !/^test-/i.test(v)) map[n] = v;
      });
    }
    var id = map[k] || memDevices[k] || randomDeviceId();
    memDevices[k] = id; map[k] = id;
    write(DEVICES, map);
    return id;
  }

  // What the lab queued (contest.js: {workshop, board, area}) becomes this page's to send, under the player of that moment.
  function absorb() {
    var q = read(QUEUE, []);
    if (!Array.isArray(q)) return;
    var mine = q.filter(function (r) { return r && r.workshop === W; });
    if (!mine.length) return;
    write(QUEUE, q.filter(function (r) { return !(r && r.workshop === W); }));
    var c = ctx();
    if (!c || ended()) return;
    var p = read(PENDING, []);
    if (!Array.isArray(p)) p = [];
    mine.forEach(function (r) {
      var area = parseInt(r.area, 10);
      if (typeof r.board !== 'string' || !(area >= 1 && area <= 5000)) return;
      if (p.some(function (x) { return x.device === c.device && x.board === r.board && x.area === area; })) return;
      p.push({ workshop: W, device: c.device, name: c.name, board: r.board, area: area });
    });
    write(PENDING, p);
    pump();
  }

  async function post(item) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = ctl ? setTimeout(function () { ctl.abort(); }, 50000) : 0;
    try {
      var res = await fetch(F.api, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ action: 'submitFence', workshop: item.workshop, token: key, device: item.device, name: item.name, team: '', board: item.board, area: item.area }),
        signal: ctl ? ctl.signal : undefined
      });
      return await res.json();
    } catch (e) {
      return null;
    } finally {
      if (t) clearTimeout(t);
    }
  }

  // The lab celebrates what the server says (contest.js: a trophy when this fence leads its board).
  function tellLab(j, item) {
    try {
      lab.contentWindow.postMessage({ fcRank: { board: item.board, area: Number(j.best), top: Number(j.top), leader: !!j.leader, record: !!j.record } }, location.origin);
    } catch (e) {}
  }

  var pumping = false;
  async function pump() {
    if (pumping || !key || ended()) return;
    pumping = true;
    try {
      for (;;) {
        var item = read(PENDING, []).filter(function (x) { return x && x.workshop === W; })[0];
        if (!item) break;
        var known = bestByDevice[item.device] || 0, j = null;
        if (item.area > known) {
          setStatus('Envoi du score…');
          j = await post(item);
          if (!j || j.status === 'busy') { setStatus('Pas de réseau : le score part dès que possible.'); break; }
        }
        write(PENDING, read(PENDING, []).filter(function (x) {
          return !(x && x.workshop === item.workshop && x.device === item.device && x.board === item.board && x.area === item.area);
        }));
        if (j && j.status === 'ok') {
          bestByDevice[item.device] = Math.max(known, Number(j.best) || 0);
          var c = ctx();
          if (c && c.device === item.device) tellLab(j, item);
          setStatus('');
          render();
          refresh();
        } else if (j) {
          setStatus(j.status === 'closed' ? 'Le classement du jour est terminé.' : 'Score refusé : ouvrez à nouveau le lien du stand.');
        }
      }
    } finally {
      pumping = false;
    }
  }

  // The lab, in a frame of its own; a fresh frame for each player.
  function makeFrame() {
    var f = document.createElement('iframe');
    f.id = 'lab';
    f.title = 'Fence Challenge · Grand hexagone';
    f.setAttribute('allow', 'camera');   // the lab's camera reads the printed board, as outside the frame
    f.addEventListener('load', onLabLoad);
    return f;
  }
  function onLabLoad(e) {
    var f = e.currentTarget, w, d, path = '';
    if (f !== lab) return;
    try { w = f.contentWindow; d = f.contentDocument; path = w.location.pathname; } catch (err) { return; }
    if (!w || !d || w.location.href === 'about:blank') return;
    // Another page of the site opened inside the frame: back to the lab.
    if (path.indexOf('/hex-lab/') < 0) { try { w.location.replace(new URL(LAB_URL, location.href).href); } catch (err) {} return; }
    // contest.js's badge still speaks of the October contest (« jeu libre »): this page shows the player instead.
    if (d.head && !d.getElementById('fc-defi-css')) {
      var s = d.createElement('style');
      s.id = 'fc-defi-css';
      s.textContent = '.fc-contest{display:none!important}';
      d.head.appendChild(s);
    }
    try { var b = Number(w.HexOrderData && w.HexOrderData.best); if (b > 0) MAX = b; } catch (err) {}
    render();
  }
  function loadLab() { lab.src = new URL(LAB_URL, location.href).href; }

  function startPlayer(name) {
    var fresh = makeFrame();
    lab.replaceWith(fresh);   // the previous player's lab is gone at once: nothing more is noted under their name
    lab = fresh;
    absorb();                 // and what it had queued goes out under their name
    write(CTX, { workshop: W, device: deviceFor(name), name: name, back: new URL(LAB_URL, location.href).pathname });
    try { localStorage.removeItem('fc-contest-best-' + W); } catch (e) {}
    loadLab();
    closeAsk();
    render();
  }

  function openAsk() {
    if (ended()) return;
    ask.hidden = false;
    who.value = '';
    cancel.hidden = !ctx();
    askWarn.hidden = !!key;
    askWarn.textContent = key ? '' : 'Il manque la clé du stand : ouvrez le lien du stand sur cette tablette.';
    go.disabled = !key;
    try { who.focus(); } catch (e) {}
  }
  function closeAsk() { ask.hidden = true; }

  askForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var name = clean(who.value);
    if (!name || !key || ended()) return;
    startPlayer(name);
  });
  cancel.addEventListener('click', closeAsk);
  $('next').addEventListener('click', openAsk);

  // The ranking of the day.
  function cmpAt(x, y) {
    var tx = Date.parse(String(x || '')), ty = Date.parse(String(y || ''));
    if (!isNaN(tx) && !isNaN(ty) && tx !== ty) return tx - ty;
    return String(x || '') < String(y || '') ? -1 : String(x || '') > String(y || '') ? 1 : 0;
  }
  function valid(r) { return r && typeof r.board === 'string' && Number(r.area) >= 1; }

  function render() {
    var over = ended();
    $('final').hidden = !over;
    $('goal').hidden = over;
    var all = rows.filter(valid);
    var board = all.filter(function (r) { return r.board === BOARD; }).sort(function (a, b) { return (Number(b.area) - Number(a.area)) || cmpAt(a.at, b.at); });
    var lead = board[0];

    $('recArea').textContent = lead ? String(Number(lead.area)) : '–';
    $('recUnit').textContent = lead && Number(lead.area) === 1 ? 'case' : 'cases';
    $('recWho').textContent = lead ? String(lead.name || '·') : 'À vous de jouer !';

    var maxEl = $('max');
    if (MAX) {
      var atMax = board.filter(function (r) { return Number(r.area) >= MAX; }).map(function (r) { return String(r.name || '·'); });
      maxEl.textContent = '';
      var b = document.createElement('b');
      if (atMax.length) {
        maxEl.appendChild(document.createTextNode('⭐ Le maximum possible, '));
        b.textContent = cases(MAX);
        maxEl.appendChild(b);
        var names = atMax.slice(0, 4).join(', ') + (atMax.length > 4 ? ' et ' + (atMax.length - 4) + ' autres' : '');
        maxEl.appendChild(document.createTextNode(', atteint par : ' + names));
      } else {
        maxEl.appendChild(document.createTextNode('Le maximum possible : '));
        b.textContent = cases(MAX);
        maxEl.appendChild(b);
        maxEl.appendChild(document.createTextNode(over ? '. Pas atteint aujourd\'hui.' : '. Pas encore atteint aujourd\'hui : à vous !'));
      }
      maxEl.hidden = false;
    } else {
      maxEl.hidden = true;
    }

    var people = Object.create(null);
    all.forEach(function (r) { people[norm(r.name)] = 1; });
    var n = Object.keys(people).length, stats = $('stats');
    stats.textContent = '';
    if (n) {
      var nb = document.createElement('b');
      nb.textContent = String(n);
      stats.appendChild(nb);
      stats.appendChild(document.createTextNode(n === 1 ? ' participant aujourd\'hui' : ' participants aujourd\'hui'));
    } else {
      stats.textContent = over ? '' : 'Personne encore : ouvrez le classement !';
    }

    // the other boards' records of the day (phones at the tables, the score page)
    var oth = $('others');
    oth.textContent = '';
    Object.keys(LABELS).forEach(function (bd) {
      var best = all.filter(function (r) { return r.board === bd; }).sort(function (a, b) { return (Number(b.area) - Number(a.area)) || cmpAt(a.at, b.at); })[0];
      if (!best) return;
      if (oth.childNodes.length) oth.appendChild(document.createTextNode(' · '));
      oth.appendChild(document.createTextNode(LABELS[bd] + ' : '));
      var ob = document.createElement('b');
      ob.textContent = cases(Number(best.area));
      oth.appendChild(ob);
      oth.appendChild(document.createTextNode(' (' + String(best.name || '·') + ')'));
    });
    oth.hidden = !oth.childNodes.length;
    $('join').hidden = over || !key;

    var c = over ? null : ctx(), meKey = c ? norm(c.name) : null;
    var ol = $('top');
    ol.textContent = '';
    if (!board.length) {
      var li0 = document.createElement('li');
      li0.className = 'empty';
      li0.textContent = 'À vous de jouer';
      ol.appendChild(li0);
    }
    board.slice(0, 8).forEach(function (r, i) {
      var area = Number(r.area), nm = String(r.name || '·'), sk = nm + '\u0000' + area;
      var li = document.createElement('li');
      var cls = [];
      if (meKey && norm(nm) === meKey) cls.push('me');
      if (loadedOnce && !seen[sk]) cls.push('new');
      li.className = cls.join(' ');
      var p = document.createElement('span'); p.className = 'p'; p.textContent = String(i + 1);
      var s = document.createElement('span'); s.className = 'nm'; s.textContent = nm;
      var a = document.createElement('span'); a.className = 'a'; a.textContent = (MAX && area >= MAX ? '⭐ ' : '') + cases(area);
      li.appendChild(p); li.appendChild(s); li.appendChild(a);
      ol.appendChild(li);
    });
    board.forEach(function (r) { seen[String(r.name || '·') + '\u0000' + Number(r.area)] = 1; });
    if (rows.length) loadedOnce = true;

    var box = $('mebox');
    box.hidden = !c;
    if (c) {
      $('meName').textContent = c.name;
      var mine = bestByDevice[c.device] || 0;
      board.forEach(function (r) { if (norm(r.name) === meKey) mine = Math.max(mine, Number(r.area)); });
      $('meLine').textContent = meLine(c, mine, lead);
    }
  }

  function meLine(c, mine, lead) {
    if (!mine) return 'Fermez votre première clôture !';
    var s = 'Votre meilleur : ' + cases(mine) + '. ';
    if (MAX && mine >= MAX) return s + '⭐ Le maximum : bravo !';
    var rec = lead ? Number(lead.area) : mine;
    var leads = mine > rec || (lead && norm(lead.name) === norm(c.name) && Number(lead.area) === mine);
    if (leads) return s + '🏆 En tête !' + (MAX ? ' Le maximum : ' + cases(MAX) + '.' : '');
    if (MAX && rec >= MAX) return s + 'Encore ' + cases(MAX - mine) + ' pour atteindre le maximum.';
    if (mine === rec) return s + 'À égalité avec le record : encore une case pour passer devant !';
    return s + 'Encore ' + cases(rec - mine + 1) + ' pour battre le record !';
  }

  var refreshing = false;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      var res = await fetch(F.api + '?action=getFences&workshop=' + encodeURIComponent(W), { cache: 'no-store' });
      var j = await res.json();
      if (j && j.status === 'ok' && Array.isArray(j.fences)) { rows = j.fences; render(); }
    } catch (e) {
      // keep the last ranking on a network error
    } finally {
      refreshing = false;
    }
  }

  function tick() {
    if (ended()) {
      var c = read(CTX, null);
      if (c && (c.workshop === F.live.workshop || c.workshop === F.test.workshop)) { try { localStorage.removeItem(CTX); } catch (e) {} }
      closeAsk();
    }
    render();
  }

  // The phones' sign-up, as a QR on the panel (and so on the stand's TV).
  var lastQr = 0;
  function drawQr() {
    var box = $('qr');
    if (!key || typeof window.qrcode !== 'function') return;
    var sw = (document.querySelector('.side') || box).clientWidth || 300;
    var avail = Math.round(Math.max(120, Math.min(210, sw * 0.5, window.innerHeight * 0.27)));
    if (Math.abs(avail - lastQr) < 4 && box.firstChild) return;
    lastQr = avail;
    try {
      // whole pixels per module and a white margin of four modules, so that phones read it on the iPad and on the TV
      var qr = window.qrcode(0, 'M');
      qr.addData(new URL((isTest ? 'jouer.html?test=1' : 'jouer.html') + '#k=' + key, location.href).href);
      qr.make();
      var n = qr.getModuleCount(), cell = Math.max(2, Math.floor(avail / (n + 8)));
      var img = document.createElement('img');
      img.alt = 'Code QR pour vous inscrire sur votre téléphone';
      img.width = img.height = cell * (n + 8);
      img.src = qr.createDataURL(cell, cell * 4);
      box.textContent = '';
      box.appendChild(img);
    } catch (e) {}
  }
  drawQr();
  window.addEventListener('resize', drawQr);

  lab.addEventListener('load', onLabLoad);
  window.addEventListener('storage', function (e) { if (e.key === QUEUE || e.key === null) absorb(); });
  window.addEventListener('hashchange', function () { window.location.reload(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { absorb(); pump(); refresh(); } });

  tick();
  loadLab();
  if (!ended()) {
    if (key && ctx()) { absorb(); pump(); } else openAsk();
  }
  refresh();
  setInterval(refresh, 6000);
  setInterval(absorb, 1500);
  setInterval(pump, 10000);
  setInterval(tick, 5000);
})();
