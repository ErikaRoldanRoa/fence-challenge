// Live scoreboard for any stand: reads the stand's public metadata (getStand, retried every 20 s until answered and kept
// per workshop in localStorage), then polls getFences every 15 s.
(function () {
  'use strict';

  var API = 'https://script.google.com/macros/s/AKfycbxR84v8EDB4bV5icuTFLuRPZn5g0fwYmQd9fm0vPKkOGERLzldZwkV0JTup3UxFX5g/exec';
  var KNOWN_BOARDS = ['sq', 'hex', 'tri', 'sq20', 'hex6', 'tri10'];
  var DEFAULT_BOARDS = ['sq20', 'hex6', 'tri10'];
  var LAB_BOARDS = { sq20: 1, hex6: 1, tri10: 1 };
  var SHEET_TO_KEY = {
    sq9: 'sq',
    'sq9-v1': 'sq',
    hex5: 'hex',
    hex4: 'hex',
    tri4: 'tri',
    'sq20-v1': 'sq20',
    'sq20-classic': 'sq20',
    'hex6-v1': 'hex6',
    tri8: 'tri10',
    tri13: 'tri10'
  };

  var I18N = {
    fr: {
      boards: {
        sq: 'Damier 9 × 9',
        hex: 'Nid d’abeilles',
        tri: 'Champ de triangles',
        sq20: 'Grand damier 20 × 20',
        hex6: 'Grand hexagone',
        tri10: 'Grand triangle'
      },
      closed: 'Stand fermé',
      partOne: 'participant·e',
      partMany: 'participant·es',
      record: 'Record : ',
      noFenceOpen: 'Pas encore de clôture',
      noFenceClosed: 'Aucune clôture',
      emptyOpen: 'À vous de jouer',
      emptyClosed: '–',
      doorTitle: 'Participer',
      doorSub: 'Scannez pour jouer et inscrire vos clôtures',
      doorAlt: 'Code QR d’entrée du stand',
      fbTitle: 'Votre avis',
      fbSub: 'Quelques questions en une minute',
      fbAlt: 'Code QR du questionnaire'
    },
    de: {
      boards: {
        sq: 'Schachbrett 9 × 9',
        hex: 'Bienenwabe',
        tri: 'Dreiecksfeld',
        sq20: 'Großes Brett 20 × 20',
        hex6: 'Großes Sechseck',
        tri10: 'Großes Dreieck'
      },
      closed: 'Stand geschlossen',
      partOne: 'Teilnehmer·in',
      partMany: 'Teilnehmer·innen',
      record: 'Rekord: ',
      noFenceOpen: 'Noch kein Zaun',
      noFenceClosed: 'Kein Zaun',
      emptyOpen: 'Jetzt mitspielen',
      emptyClosed: '–',
      doorTitle: 'Mitspielen',
      doorSub: 'Scannen, mitspielen und Zäune eintragen',
      doorAlt: 'QR-Code zum Mitspielen am Stand',
      fbTitle: 'Ihre Meinung',
      fbSub: 'Ein paar Fragen in einer Minute',
      fbAlt: 'QR-Code zum Fragebogen'
    },
    en: {
      boards: {
        sq: 'Checkerboard 9 × 9',
        hex: 'Honeycomb',
        tri: 'Triangle field',
        sq20: 'Big board 20 × 20',
        hex6: 'Big hexagon',
        tri10: 'Big triangle'
      },
      closed: 'Stand closed',
      partOne: 'participant',
      partMany: 'participants',
      record: 'Record: ',
      noFenceOpen: 'No fence yet',
      noFenceClosed: 'No fence',
      emptyOpen: 'Your turn to play',
      emptyClosed: '–',
      doorTitle: 'Join in',
      doorSub: 'Scan to play and record your fences',
      doorAlt: 'QR code to join the stand',
      fbTitle: 'Your feedback',
      fbSub: 'A few one-minute questions',
      fbAlt: 'QR code for the feedback survey'
    },
    es: {
      boards: {
        sq: 'Tablero 9 × 9',
        hex: 'Panal',
        tri: 'Campo de triángulos',
        sq20: 'Tablero grande 20 × 20',
        hex6: 'Hexágono grande',
        tri10: 'Triángulo grande'
      },
      closed: 'Stand cerrado',
      partOne: 'participante',
      partMany: 'participantes',
      record: 'Récord: ',
      noFenceOpen: 'Aún sin valla',
      noFenceClosed: 'Sin valla',
      emptyOpen: 'Te toca jugar',
      emptyClosed: '–',
      doorTitle: 'Participar',
      doorSub: 'Escanea para jugar y registrar tus vallas',
      doorAlt: 'Código QR para participar en el stand',
      fbTitle: 'Tu opinión',
      fbSub: 'Unas preguntas en un minuto',
      fbAlt: 'Código QR del cuestionario'
    }
  };

  // Pupils are addressed with « tu », adults with « vous » (as on the door); English needs no change, Spanish is « tú » throughout.
  var PUPILS = {
    fr: { emptyOpen: 'À toi de jouer', doorSub: 'Scanne pour jouer et inscrire tes clôtures', fbTitle: 'Ton avis' },
    de: { fbTitle: 'Deine Meinung' }
  };

  var searchParams = new URLSearchParams(window.location.search);
  var rawLang = (searchParams.get('lang') || '').trim().toLowerCase();
  var lang = (rawLang === 'de' || rawLang === 'en' || rawLang === 'es') ? rawLang : 'fr';
  var T = I18N[lang];
  document.documentElement.lang = lang;

  var rawWorkshop = (searchParams.get('w') || '').trim();
  var workshop = /^[A-Za-z0-9_-]{1,80}$/.test(rawWorkshop) ? rawWorkshop : '';

  var $ = function (id) { return document.getElementById(id); };

  function readKey() {
    var m = /(?:^#|&)k=([A-Za-z0-9_-]{1,64})(?:&|$)/.exec(window.location.hash || '');
    if (m) {
      if (workshop) {
        try { localStorage.setItem('fc-stand-key:' + workshop, m[1]); } catch (e) {}
      }
      return m[1];
    }
    if (workshop) {
      try {
        var kept = localStorage.getItem('fc-stand-key:' + workshop) || '';
        if (/^[A-Za-z0-9_-]{1,64}$/.test(kept)) return kept;
      } catch (e) {}
    }
    return '';
  }

  function mapBoardKey(id) {
    var s = String(id || '').trim();
    if (!s) return '';
    if (KNOWN_BOARDS.indexOf(s) >= 0) return s;
    if (window.FenceBoards && typeof window.FenceBoards.scoreKey === 'function') {
      var mapped = window.FenceBoards.scoreKey(s);
      if (mapped && KNOWN_BOARDS.indexOf(mapped) >= 0) return mapped;
    }
    return SHEET_TO_KEY[s] || '';
  }

  function parseBoards(raw) {
    var list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : []);
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < list.length && out.length < 6; i++) {
      var k = mapBoardKey(list[i]);
      if (k && !seen[k]) {
        seen[k] = 1;
        out.push(k);
      }
    }
    return out;
  }

  function parseShowMax(v) {
    return v === true || v === 'true' || v === 'yes' || v === 1;
  }

  function labMax(boardKey) {
    if (boardKey === 'sq20') return Number(window.PentominoMoves && window.PentominoMoves.best) || 0;
    if (boardKey === 'hex6') return Number(window.HexOrderData && window.HexOrderData.best) || 0;
    if (boardKey === 'tri10') return Number(window.HexiamondMoves && window.HexiamondMoves.best) || 0;
    return 0;
  }

  function normName(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function cmpAt(x, y) {
    var sx = String(x == null ? '' : x);
    var sy = String(y == null ? '' : y);
    var tx = Date.parse(sx);
    var ty = Date.parse(sy);
    if (!isNaN(tx) && !isNaN(ty) && tx !== ty) return tx - ty;
    return sx < sy ? -1 : sx > sy ? 1 : 0;
  }

  function compareRows(a, b) {
    return (Number(b.area) - Number(a.area)) || cmpAt(a.at, b.at);
  }

  var standStoreKey = workshop ? 'fc-stand:' + workshop : '';
  var stand = null;
  var closedByServer = false;
  var clockOffset = 0;
  var rows = [];
  var stationKey = readKey();
  var lastQrSig = '';

  function readKeptStand() {
    if (!standStoreKey) return null;
    try {
      var parsed = JSON.parse(localStorage.getItem(standStoreKey) || 'null');
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  function writeKeptStand(obj) {
    if (!standStoreKey) return;
    try { localStorage.setItem(standStoreKey, JSON.stringify(obj)); } catch (e) {}
  }

  function applyStandAnswer(j) {
    if (!j || typeof j !== 'object') return false;
    if (j.status === 'closed') {
      closedByServer = true;
      if (!stand) stand = readKeptStand() || {};
      if (typeof j.title === 'string' && j.title.trim()) stand.title = j.title.trim();
      if (j.boards != null) {
        var cb = parseBoards(j.boards);
        if (cb.length) stand.boards = cb;
      }
      if (typeof j.feedback === 'string' && j.feedback.trim()) stand.feedback = j.feedback.trim();
      if (j.showMax !== undefined) stand.showMax = parseShowMax(j.showMax);
      if (typeof j.closes === 'string' && j.closes.trim()) stand.closes = j.closes.trim();
      return true;
    }
    if (j.status !== 'ok') return false;
    closedByServer = false;
    var boards = parseBoards(j.boards);
    var next = {
      workshop: workshop,
      title: typeof j.title === 'string' && j.title.trim() ? j.title.trim() : 'Fence Challenge',
      opens: typeof j.opens === 'string' ? j.opens : '',
      closes: typeof j.closes === 'string' ? j.closes : '',
      boards: boards,
      feedback: typeof j.feedback === 'string' ? j.feedback.trim() : '',
      audience: typeof j.audience === 'string' ? j.audience : '',
      showMax: parseShowMax(j.showMax)
    };
    if (typeof j.now === 'string') {
      var srvNow = Date.parse(j.now);
      if (!isNaN(srvNow)) clockOffset = srvNow - Date.now();
    }
    stand = next;
    writeKeptStand(next);
    return true;
  }

  function isClosed() {
    if (closedByServer) return true;
    if (stand && stand.closes) {
      var endMs = Date.parse(stand.closes);
      if (!isNaN(endMs) && Date.now() + clockOffset >= endMs) return true;
    }
    return false;
  }

  function activeBoards() {
    if (stand && Array.isArray(stand.boards) && stand.boards.length) {
      return stand.boards.slice(0, 6);
    }
    var fromRows = [];
    for (var i = 0; i < KNOWN_BOARDS.length; i++) {
      var bk = KNOWN_BOARDS[i];
      if (rows.some(function (r) { return mapBoardKey(r.board) === bk; })) fromRows.push(bk);
    }
    return fromRows.length ? fromRows.slice(0, 6) : DEFAULT_BOARDS.slice();
  }

  function pupils() {
    return !!(stand && stand.audience === 'pupils');
  }

  function txt(k) {
    var p = pupils() ? PUPILS[lang] : null;
    return p && p[k] ? p[k] : T[k];
  }

  function setText(id, value) {
    var el = $(id);
    if (el.textContent !== value) el.textContent = value;
  }

  function renderStaticText() {
    setText('closed', T.closed);
    setText('doorTitle', T.doorTitle);
    setText('doorSub', txt('doorSub'));
    setText('fbTitle', txt('fbTitle'));
    setText('fbSub', T.fbSub);
  }

  function qrImg(box, text, avail, alt) {
    if (typeof window.qrcode !== 'function') return;
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      var n = qr.getModuleCount();
      var cell = Math.max(2, Math.min(4, Math.floor(avail / (n + 10))));
      var margin = cell === 4 ? 20 : cell * 4;
      var size = n * cell + margin * 2;
      box.classList.toggle('odd', size % 2 === 1);
      var path = '';
      var step = 'l' + cell + ',0 0,' + cell + ' -' + cell + ',0 0,-' + cell + 'z';
      for (var r = 0; r < n; r++) {
        var mr = r * cell + margin;
        for (var c = 0; c < n; c++) {
          if (qr.isDark(r, c)) {
            path += 'M' + (c * cell + margin) + ',' + mr + step;
          }
        }
      }
      var ns = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
      svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
      svg.setAttribute('shape-rendering', 'crispEdges');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', alt);
      var bg = document.createElementNS(ns, 'rect');
      bg.setAttribute('width', String(size));
      bg.setAttribute('height', String(size));
      bg.setAttribute('fill', '#ffffff');
      var fg = document.createElementNS(ns, 'path');
      fg.setAttribute('d', path);
      fg.setAttribute('fill', '#000000');
      svg.appendChild(bg);
      svg.appendChild(fg);
      box.textContent = '';
      box.appendChild(svg);
    } catch (e) {}
  }

  function doorHref() {
    if (!workshop || !stationKey) return '';
    return new URL('./?w=' + encodeURIComponent(workshop) + '#k=' + stationKey, window.location.href).href;
  }

  function feedbackHref() {
    var fb = stand && typeof stand.feedback === 'string' ? stand.feedback.trim() : '';
    if (!fb) return '';
    if (/^[?./]/.test(fb)) return new URL(fb, window.location.href).href;
    var cleanId = fb.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80);
    if (!cleanId) return '';
    // the questionnaire speaks to adults in « vous » with &w=stand, to pupils in « tu » by default
    return new URL('../retours/?e=' + encodeURIComponent(cleanId) + (pupils() ? '' : '&w=stand'), window.location.href).href;
  }

  function syncSideAndQr(force) {
    var closed = isClosed();
    var dUrl = (!closed && workshop && stationKey) ? doorHref() : '';
    var fUrl = feedbackHref();
    var doorBox = $('doorBox');
    var fbBox = $('fbBox');
    var side = $('side');
    var mainEl = $('main');

    doorBox.hidden = !dUrl;
    fbBox.hidden = !fUrl;
    var count = (dUrl ? 1 : 0) + (fUrl ? 1 : 0);
    side.hidden = count === 0;
    mainEl.classList.toggle('no-side', count === 0);
    if (!count) {
      lastQrSig = '';
      return;
    }

    var sideRect = side.getBoundingClientRect();
    var gapPx = count > 1 ? 18 : 0;
    var slotH = (sideRect.height - gapPx) / count;
    var availW = sideRect.width - 42;

    var dCopyH = dUrl ? $('doorCopy').getBoundingClientRect().height : 0;
    var fCopyH = fUrl ? $('fbCopy').getBoundingClientRect().height : 0;
    var dAvail = dUrl ? Math.floor(Math.max(96, Math.min(256, availW, slotH - dCopyH - 48))) : 0;
    var fAvail = fUrl ? Math.floor(Math.max(96, Math.min(256, availW, slotH - fCopyH - 48))) : 0;

    var sig = lang + '|' + dUrl + '@' + dAvail + '|' + fUrl + '@' + fAvail;
    if (!force && sig === lastQrSig) return;
    lastQrSig = sig;

    if (dUrl) {
      var qrDoor = $('qrDoor');
      qrDoor.href = dUrl;
      qrImg(qrDoor, dUrl, dAvail, T.doorAlt);
    }
    if (fUrl) {
      var qrFb = $('qrFb');
      qrFb.href = fUrl;
      qrImg(qrFb, fUrl, fAvail, T.fbAlt);
    }
  }

  function render() {
    renderStaticText();
    var closed = isClosed();
    var titleText = (stand && stand.title) ? stand.title : 'Fence Challenge';
    $('title').textContent = titleText;
    document.title = titleText === 'Fence Challenge' ? 'Fence Challenge' : titleText + ' · Fence Challenge';

    var closedEl = $('closed');
    closedEl.hidden = !closed;
    document.body.classList.toggle('is-closed', closed);

    var validRows = rows.filter(function (r) {
      return r && typeof r.name === 'string' && r.name.trim() !== '' && typeof r.board === 'string' && Number.isFinite(Number(r.area)) && Number(r.area) >= 1;
    });

    var distinct = Object.create(null);
    for (var i = 0; i < validRows.length; i++) {
      var nk = normName(validRows[i].name);
      if (nk) distinct[nk] = 1;
    }
    var partCount = Object.keys(distinct).length;
    var partsEl = $('parts');
    partsEl.textContent = '';
    var partNum = document.createElement('b');
    partNum.textContent = String(partCount);
    partsEl.appendChild(partNum);
    partsEl.appendChild(document.createTextNode(' ' + (partCount === 1 ? T.partOne : T.partMany)));

    var boards = activeBoards();
    var n = boards.length;
    var cols = n <= 1 ? 1 : (n === 2 || n === 4 ? 2 : 3);
    var gridRows = n <= 3 ? 1 : 2;
    var mainEl = $('main');
    mainEl.setAttribute('data-cols', String(cols));
    mainEl.setAttribute('data-rows', String(gridRows));

    var showMax = Boolean(stand && stand.showMax);
    var container = $('boards');
    container.textContent = '';

    for (var bIdx = 0; bIdx < n; bIdx++) {
      var bKey = boards[bIdx];
      var bRows = validRows.filter(function (r) {
        return mapBoardKey(r.board) === bKey;
      }).sort(compareRows);
      var lead = bRows[0] || null;
      var maxVal = showMax ? labMax(bKey) : 0;
      var reachedMax = Boolean(maxVal > 0 && lead && Number(lead.area) >= maxVal);

      var card = document.createElement('article');
      card.className = 'card' + (LAB_BOARDS[bKey] ? ' lab' : '') + (reachedMax ? ' is-max' : '');
      card.setAttribute('data-board', bKey);

      var head = document.createElement('div');
      head.className = 'bd-head';

      var h2 = document.createElement('h2');
      h2.className = 'bd-name';
      h2.textContent = T.boards[bKey] || bKey;
      head.appendChild(h2);

      var ar = document.createElement('span');
      ar.className = 'ar';
      ar.appendChild(document.createTextNode(lead ? String(Number(lead.area)) : '–'));
      if (maxVal > 0) {
        var sm = document.createElement('small');
        sm.textContent = ' / ' + maxVal;
        ar.appendChild(sm);
      }
      head.appendChild(ar);
      card.appendChild(head);

      var holder = document.createElement('p');
      holder.className = 'holder';
      if (lead) {
        holder.appendChild(document.createTextNode(T.record));
        var hb = document.createElement('b');
        hb.textContent = String(lead.name);
        holder.appendChild(hb);
      } else {
        holder.textContent = closed ? T.noFenceClosed : T.noFenceOpen;
      }
      card.appendChild(holder);

      var ol = document.createElement('ol');
      ol.className = 'top';
      var topFive = bRows.slice(0, 5);
      if (!topFive.length) {
        var empty = document.createElement('li');
        empty.className = 'empty';
        empty.textContent = closed ? T.emptyClosed : txt('emptyOpen');
        ol.appendChild(empty);
      } else {
        for (var k = 0; k < topFive.length; k++) {
          var item = topFive[k];
          var li = document.createElement('li');
          var rk = document.createElement('span');
          rk.className = 'rk';
          rk.textContent = String(k + 1);
          var nm = document.createElement('span');
          nm.className = 'nm';
          nm.textContent = String(item.name);
          var sc = document.createElement('span');
          sc.className = 'sc';
          sc.textContent = String(Number(item.area));
          li.appendChild(rk);
          li.appendChild(nm);
          li.appendChild(sc);
          ol.appendChild(li);
        }
      }
      card.appendChild(ol);
      container.appendChild(card);
    }

    syncSideAndQr(false);
  }

  var fencesBusy = false;
  var fencesTimer = 0;

  async function loadFences() {
    if (fencesBusy || !workshop) return;
    fencesBusy = true;
    try {
      var res = await fetch(API + '?action=getFences&workshop=' + encodeURIComponent(workshop), { cache: 'no-store' });
      if (!res.ok) return;
      var j = await res.json();
      if (j && j.status === 'ok' && Array.isArray(j.fences)) {
        var hasNamed = j.fences.some(function (r) {
          return r && typeof r.name === 'string' && r.name.trim() !== '' && Number(r.area) >= 1;
        });
        if (!isClosed() || !rows.length || hasNamed) {
          rows = j.fences;
          render();
        }
      }
    } catch (e) {
      // Keep the last records on a network error.
    } finally {
      fencesBusy = false;
    }
  }

  function startFencesPolling() {
    loadFences();
    if (!fencesTimer) {
      fencesTimer = setInterval(loadFences, 15000);
    }
  }

  var standAnswered = false;
  var standRetryTimer = 0;

  async function loadStand() {
    if (standAnswered || !workshop) return;
    try {
      var res = await fetch(API + '?action=getStand&workshop=' + encodeURIComponent(workshop), { cache: 'no-store' });
      if (res.ok) {
        var j = await res.json();
        if (applyStandAnswer(j)) {
          standAnswered = true;
          if (standRetryTimer) { clearTimeout(standRetryTimer); standRetryTimer = 0; }
          render();
          startFencesPolling();
          return;
        }
      }
    } catch (e) {}
    if (!standAnswered) {
      standRetryTimer = setTimeout(loadStand, 20000);
    }
  }

  renderStaticText();
  var kept = readKeptStand();
  if (kept) {
    stand = kept;
  }
  render();

  if (kept) {
    startFencesPolling();
  }
  loadStand();

  window.addEventListener('resize', function () { syncSideAndQr(true); });
  window.addEventListener('hashchange', function () {
    stationKey = readKey();
    render();
  });
  setInterval(function () {
    render();
  }, 5000);
})();
