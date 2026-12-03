// Stand ranking of the day (03.12.2026): hand score entry on phones and live ranking on the stand screen.
window.FOIRE = {
  api: 'https://script.google.com/macros/s/AKfycbxR84v8EDB4bV5icuTFLuRPZn5g0fwYmQd9fm0vPKkOGERLzldZwkV0JTup3UxFX5g/exec',
  live: { workshop: 'hep-2026-12-03', token: 'TOKEN_LIVE' },
  test: { workshop: 'hep-test-2026-12-03', token: 'TOKEN_TEST' },
  ends: Date.parse('2026-12-03T14:00:00+01:00'),
  feedback: '../retours/?e=2026-12-03-hep-foire-maths',
  pick: function () {
    return new URLSearchParams(window.location.search).get('test') === '1' ? window.FOIRE.test : window.FOIRE.live;
  }
};
