// The stand's phone sign-up (03.12.2026): a first name or a nickname, once; from then on the labs' contest mode (contest.js,
// unchanged) notes every closed fence the phone's camera reads, and cigales/sync.html sends it to the day's ranking under that name.
(function () {
  'use strict';

  var F = window.FOIRE;
  var W = F.pick().workshop;
  var isTest = new URLSearchParams(window.location.search).get('test') === '1';
  var key = F.key(true);
  var CTX = 'fc-contest', QUEUE = 'fc-contest-queue', DEVICES = 'fc-foire-devices';
  var memDevices = Object.create(null);
  var $ = function (id) { return document.getElementById(id); };

  function ended() { return Date.now() >= F.ends; }
  function read(k, d) { try { var v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } }
  function write(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function clean(s) { return String(s || '').replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20); }
  function status(t) { $('status').textContent = t || ''; }
  function ctx() { var c = read(CTX, null); return c && c.workshop === W && c.api && typeof c.name === 'string' && c.name ? c : null; }

  // One device id per name on this phone, shared with the score page (the server keeps one row per device and board).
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

  function show() {
    if (ended()) {
      // the day is over: the phone goes back to plain play, nothing more is sent
      var o = read(CTX, null);
      if (o && (o.workshop === F.live.workshop || o.workshop === F.test.workshop)) { try { localStorage.removeItem(CTX); } catch (e) {} }
      $('step1').hidden = true; $('step2').hidden = true;
      status('Le classement du jour est terminé.');
      return;
    }
    var c = ctx();
    $('step1').hidden = !!c;
    $('step2').hidden = !c;
    if (c) $('name').textContent = c.name;
    $('go').disabled = !key;
    status(key ? '' : 'Scannez le QR du stand.');
  }

  $('b-hand').setAttribute('href', isTest ? 'index.html?test=1' : 'index.html');

  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = clean($('who').value);
    if (!name || !key || ended()) return;
    var old = read(CTX, null), device = deviceFor(name);
    if (!old || old.workshop !== W || old.device !== device) {
      // another player on this phone: their own records start afresh, and a fence still waiting for the previous name is not sent under this one
      try { localStorage.removeItem('fc-contest-best-' + W); } catch (err) {}
      var q = read(QUEUE, []);
      if (Array.isArray(q)) write(QUEUE, q.filter(function (r) { return !(r && r.workshop === W); }));
    }
    write(CTX, { api: F.api, workshop: W, token: key, device: device, name: name, back: window.location.pathname + (isTest ? '?test=1' : '') });
    show();
  });
  $('change').addEventListener('click', function () {
    $('step1').hidden = false; $('step2').hidden = true;
    $('who').value = '';
    try { $('who').focus(); } catch (e) {}
  });
  window.addEventListener('hashchange', function () { window.location.reload(); });

  show();
  setInterval(function () { if (ended()) show(); }, 10000);
})();
