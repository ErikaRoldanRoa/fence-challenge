#!/usr/bin/env python3
"""Checks for the Foire HEP stand pages (foire-hep/stats.html and foire-hep/ecran.html).

Usage:
  ENGINE=chromium|webkit|firefox python3 test/foire_hep_check.py [site-root]
Without ENGINE, runs chromium, webkit and firefox in turn.
"""
import functools
import http.server
import json
import os
import sys
import threading
from pathlib import Path

import cv2
import numpy as np
from playwright.sync_api import sync_playwright

ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
ENGINES = [os.environ["ENGINE"]] if os.environ.get("ENGINE") else ["chromium", "webkit", "firefox"]
FAIR_TIME = "2026-12-03T11:00:00+01:00"
KEY_SHORT = "abcdefghijkl0123456789"
KEY_LONG = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz"
assert len(KEY_LONG) == 64

FENCES = [
    {"board": "hex6", "area": 35, "name": "Atelier-Polygone-20c", "at": "2026-12-03T10:15:00Z"},
    {"board": "sq20", "area": 110, "name": "GroupePentomino", "at": "2026-12-03T10:20:00Z"},
    {"board": "sq", "area": 8, "name": "TableDamier", "at": "2026-12-03T10:25:00Z"},
    {"board": "tri", "area": 4, "name": "StandTriangle", "at": "2026-12-03T10:30:00Z"},
]
assert len(FENCES[0]["name"]) == 20


def serve(directory):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    srv = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(Quiet, directory=str(directory))
    )
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def decode_qr_bytes(png_bytes):
    arr = np.frombuffer(png_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None or img.size == 0:
        return ""
    up = cv2.resize(img, (img.shape[1] * 3, img.shape[0] * 3), interpolation=cv2.INTER_NEAREST)
    text, _, _ = cv2.QRCodeDetector().detectAndDecode(up)
    return text or ""


STATS_MEASURE = """() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const de = document.documentElement, bd = document.body;
  const boxOf = (el) => {
    if (!el || el.hidden) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const figs = [...document.querySelectorAll('#pics figure')].map((fig, idx) => {
    const img = fig.querySelector('img');
    const cap = fig.querySelector('figcaption');
    const ir = img.getBoundingClientRect();
    const cr = cap.getBoundingClientRect();
    const nw = img.naturalWidth, nh = img.naturalHeight;
    if (!nw || !nh || ir.width <= 0 || ir.height <= 0) {
      return { idx, empty: true, gap: cr.top - ir.bottom };
    }
    const scale = Math.min(ir.width / nw, ir.height / nh);
    const picH = nh * scale;
    const picBottom = ir.top + (ir.height + picH) / 2;
    return { idx, empty: false, gap: cr.top - picBottom, picH };
  });
  const recs = [...document.querySelectorAll('#rec li')].map((li) => {
    const ar = li.querySelector('.ar');
    const sm = ar ? ar.querySelector('small') : null;
    const numRange = document.createRange();
    numRange.selectNodeContents(ar.firstChild);
    const nr = numRange.getBoundingClientRect();
    const arRect = ar.getBoundingClientRect();
    let smSameLine = true;
    let topDiff = 0;
    if (sm) {
      const sr = sm.getBoundingClientRect();
      // Normalize for font-size difference (small is 0.5em on the same baseline)
      // by comparing line-box tops via an inline probe of equal font-size, plus
      // checking horizontal order and baseline alignment.
      const probe = document.createElement('span');
      probe.textContent = '0';
      ar.insertBefore(probe, sm);
      const pr = probe.getBoundingClientRect();
      const probeAfter = document.createElement('span');
      probeAfter.textContent = '0';
      ar.appendChild(probeAfter);
      const par = probeAfter.getBoundingClientRect();
      probe.remove();
      probeAfter.remove();
      topDiff = Math.abs(par.top - pr.top);
      smSameLine = topDiff <= 4 && sr.left >= nr.right - 2 && sm.getClientRects().length === 1;
    }
    const lr = li.getBoundingClientRect();
    return {
      text: ar.textContent,
      smSameLine,
      topDiff,
      rightGap: lr.right - arRect.right,
      scrollW: li.scrollWidth,
      clientW: li.clientWidth
    };
  });
  const bars = [...document.querySelectorAll('ul.bars li')].map((li) => {
    const v = li.querySelector('.v');
    const txt = v.firstChild;
    const spIdx = txt.textContent.indexOf(' ');
    let pctOneLine = v.getClientRects().length === 1;
    let pctTopDiff = 0;
    if (spIdx > 0) {
      const r1 = document.createRange();
      r1.setStart(txt, 0);
      r1.setEnd(txt, spIdx);
      const r2 = document.createRange();
      r2.setStart(txt, spIdx + 1);
      r2.setEnd(txt, txt.textContent.length);
      const b1 = r1.getBoundingClientRect();
      const b2 = r2.getBoundingClientRect();
      pctTopDiff = Math.abs(b2.top - b1.top);
      pctOneLine = pctOneLine && pctTopDiff <= 4 && b2.left >= b1.right - 2;
    }
    const lr = li.getBoundingClientRect();
    const vr = v.getBoundingClientRect();
    return {
      text: v.textContent,
      pctOneLine,
      pctTopDiff,
      rightGap: lr.right - vr.right,
      edgeGap: vw - vr.right,
      scrollW: li.scrollWidth,
      clientW: li.clientWidth
    };
  });
  return {
    vw, vh,
    docScrollH: de.scrollHeight, docScrollW: de.scrollWidth,
    bodyScrollH: bd.scrollHeight, bodyScrollW: bd.scrollWidth,
    picsHidden: getComputedStyle(document.getElementById('pics')).visibility === 'hidden',
    ask: boxOf(document.getElementById('ask')),
    join: boxOf(document.getElementById('join')),
    joinHidden: document.getElementById('join').hidden,
    figs, recs, bars
  };
}"""


def main():
    failures = []
    total = 0

    def check(cond, msg):
        nonlocal total
        total += 1
        print(("  ok   " if cond else "  FAIL ") + msg)
        if not cond:
            failures.append(msg)

    srv = serve(ROOT)
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        with sync_playwright() as p:
            for eng in ENGINES:
                sw_mode = "allow" if eng == "chromium" else "block"
                browser = getattr(p, eng).launch()
                try:
                    for w, h in ((1920, 1080), (1280, 720), (1180, 820)):
                        for keyed in (True, False):
                            label = f"{eng} {w}x{h} {'keyed' if keyed else 'unkeyed'}"
                            ctx = browser.new_context(
                                viewport={"width": w, "height": h},
                                service_workers=sw_mode,
                            )
                            ctx.route(
                                "https://script.google.com/**",
                                lambda route: route.fulfill(
                                    status=200,
                                    headers={
                                        "access-control-allow-origin": "*",
                                        "content-type": "application/json",
                                    },
                                    body=json.dumps({"status": "ok", "fences": FENCES}),
                                ),
                            )
                            pg = ctx.new_page()
                            pg.clock.set_fixed_time(FAIR_TIME)
                            url = f"{base}/foire-hep/stats.html" + (f"#k={KEY_SHORT}" if keyed else "")
                            pg.goto(url, wait_until="networkidle")
                            pg.wait_for_function(
                                "() => document.querySelectorAll('#rec li').length === 4 && "
                                "document.querySelectorAll('ul.bars li').length >= 4 && "
                                "[...document.querySelectorAll('#pics img')].every(i => i.complete && i.naturalWidth > 0)",
                                timeout=10000,
                            )
                            pg.evaluate("document.fonts && document.fonts.ready")
                            pg.wait_for_timeout(150)
                            m = pg.evaluate(STATS_MEASURE)

                            no_scroll = (
                                m["docScrollH"] <= h
                                and m["docScrollW"] <= w
                                and m["bodyScrollH"] <= h
                                and m["bodyScrollW"] <= w
                            )
                            check(no_scroll, f"[{label}] page does not scroll ({m['docScrollW']}x{m['docScrollH']})")

                            ask = m["ask"]
                            ask_in = bool(
                                ask
                                and ask["left"] >= 0
                                and ask["top"] >= 0
                                and ask["right"] <= w + 0.5
                                and ask["bottom"] <= h + 0.5
                            )
                            check(ask_in, f"[{label}] #ask fully inside viewport ({ask})")

                            if keyed:
                                join = m["join"]
                                join_in = bool(
                                    join
                                    and not m["joinHidden"]
                                    and join["left"] >= 0
                                    and join["top"] >= 0
                                    and join["right"] <= w + 0.5
                                    and join["bottom"] <= h + 0.5
                                )
                                check(join_in, f"[{label}] #join visible and fully inside viewport ({join})")
                            else:
                                check(m["joinHidden"], f"[{label}] #join hidden when opened without key")

                            if not m["picsHidden"] or not keyed:
                                bad_figs = [
                                    (f["idx"], round(f["gap"], 2))
                                    for f in m["figs"]
                                    if f["empty"] or f["gap"] < -1 or f["gap"] > 8
                                ]
                                check(
                                    not bad_figs,
                                    f"[{label}] each figcaption top within 8 px of picture bottom (gaps={[round(f['gap'], 1) for f in m['figs']]})",
                                )

                            bad_scores = [r for r in m["recs"] if not r["smSameLine"] or r["rightGap"] < 4]
                            check(
                                len(m["recs"]) == 4 and not bad_scores,
                                f"[{label}] every score and '/ max' on one line with edge gap ({[(r['text'], round(r['topDiff'], 1), round(r['rightGap'], 1)) for r in m['recs']]})",
                            )

                            bad_bars = [b for b in m["bars"] if not b["pctOneLine"] or b["rightGap"] < 2 or b["edgeGap"] < 8]
                            check(
                                len(m["bars"]) >= 4 and not bad_bars,
                                f"[{label}] every percentage on one line with edge gap ({[(b['text'], round(b['pctTopDiff'], 1), round(b['rightGap'], 1)) for b in m['bars']]})",
                            )

                            wide_items = [
                                x["text"]
                                for x in (m["recs"] + m["bars"])
                                if x["scrollW"] > x["clientW"]
                            ]
                            check(not wide_items, f"[{label}] no list item wider than its card ({wide_items})")
                            ctx.close()

                    # ecran.html QR checks (level M drawn by page, plus level H drawn with vendored qrcode-generator)
                    ctx = browser.new_context(viewport={"width": 1920, "height": 1080}, service_workers=sw_mode)
                    ctx.route(
                        "https://script.google.com/**",
                        lambda route: route.fulfill(
                            status=200,
                            headers={"access-control-allow-origin": "*", "content-type": "application/json"},
                            body=json.dumps({"status": "ok", "fences": FENCES}),
                        ),
                    )
                    pg = ctx.new_page()
                    pg.clock.set_fixed_time(FAIR_TIME)
                    pg.goto(f"{base}/foire-hep/ecran.html?test=1#k={KEY_LONG}", wait_until="networkidle")
                    pg.wait_for_timeout(300)
                    want_url = f"{base}/foire-hep/index.html?test=1#k={KEY_LONG}"

                    qr_loc = pg.locator("#qr")
                    decoded_m = decode_qr_bytes(qr_loc.screenshot()) if qr_loc.count() else ""
                    check(
                        decoded_m == want_url,
                        f"[{eng} ecran] level-M QR decodes to join URL (got {decoded_m!r})",
                    )

                    has_qrcode_gen = pg.evaluate(
                        """(url) => {
                          if (typeof window.qrcode !== 'function') return false;
                          const box = document.createElement('div');
                          box.id = 'qr-level-h';
                          box.className = 'qr';
                          box.style.display = 'inline-block';
                          document.querySelector('footer .join').appendChild(box);
                          const qr = window.qrcode(0, 'H');
                          qr.addData(url);
                          qr.make();
                          const n = qr.getModuleCount();
                          const cell = Math.max(2, Math.floor(216 / (n + 8)));
                          const img = document.createElement('img');
                          img.width = img.height = cell * (n + 8);
                          img.src = qr.createDataURL(cell, cell * 4);
                          box.appendChild(img);
                          return true;
                        }""",
                        want_url,
                    )
                    pg.wait_for_timeout(100)
                    decoded_h = decode_qr_bytes(pg.locator("#qr-level-h").screenshot()) if has_qrcode_gen else ""
                    check(
                        has_qrcode_gen and decoded_h == want_url,
                        f"[{eng} ecran] level-H QR from qrcode-generator decodes to join URL (has_fn={has_qrcode_gen}, got {decoded_h!r})",
                    )
                    ctx.close()
                finally:
                    browser.close()
    finally:
        srv.shutdown()
        srv.server_close()

    print(f"\nfoire-hep: {total - len(failures)}/{total} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
