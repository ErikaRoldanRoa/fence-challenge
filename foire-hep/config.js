// Stand ranking of the day (03.12.2026): hand score entry on phones and live ranking on the stand screen.
// No workshop key lives in this repository: the stand screen's link carries it (#k=...), its QR passes it on to the phones,
// and each device keeps it for its workshop.
window.FOIRE = {
  api: 'https://script.google.com/macros/s/AKfycbxR84v8EDB4bV5icuTFLuRPZn5g0fwYmQd9fm0vPKkOGERLzldZwkV0JTup3UxFX5g/exec',
  live: { workshop: 'hep-2026-12-03' },
  test: { workshop: 'hep-test-2026-12-03' },
  ends: Date.parse('2026-12-03T14:00:00+01:00'),
  feedback: '../retours/?e=2026-12-03-hep-foire-maths',
  pick: function () {
    return new URLSearchParams(window.location.search).get('test') === '1' ? window.FOIRE.test : window.FOIRE.live;
  },
  // The key of the workshop in use: taken from the link (#k=...) and kept on this device, else the one kept; '' when none.
  // strip: take it out of the address bar once kept (the phones), so that a shared link does not carry it.
  key: function (strip) {
    var store = 'fc-foire-key:' + window.FOIRE.pick().workshop, k = '';
    var m = /(?:^#|&)k=([A-Za-z0-9_-]{6,64})(?:&|$)/.exec(window.location.hash || '');
    if (m) {
      k = m[1];
      window.FOIRE.kept = k;
      try { localStorage.setItem(store, k); } catch (e) {}
      if (strip) { try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch (e) {} }
    } else {
      try { k = localStorage.getItem(store) || ''; } catch (e) {}
      if (!k && window.FOIRE.kept) k = window.FOIRE.kept;
    }
    return /^[A-Za-z0-9_-]{6,64}$/.test(k) ? k : '';
  }
};
