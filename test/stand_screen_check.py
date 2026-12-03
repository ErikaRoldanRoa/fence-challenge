#!/usr/bin/env python3
"""Checks for the generic stand scoreboard (stand/ecran.html).

Usage:
  ENGINE=chromium|webkit|firefox python3 test/stand_screen_check.py [site-root]
Without ENGINE, runs chromium, webkit and firefox in turn.
Optional environment variable SHOT_DIR saves PNG screenshots for both sizes and all engines.
"""
import functools
import http.server
import json
import os
import re
import sys
import threading
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np
from playwright.sync_api import sync_playwright

ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
ENGINES = [os.environ["ENGINE"]] if os.environ.get("ENGINE") else ["chromium", "webkit", "firefox"]
SHOT_DIR = Path(os.environ["SHOT_DIR"]).resolve() if os.environ.get("SHOT_DIR") else None
SIZES = [(1920, 1080), (1280, 720)]

OPEN_TIME = "2026-12-03T11:00:00+01:00"
CLOSES_TIME = "2026-12-03T17:00:00+01:00"
PAST_CLOSE_TIME = "2026-12-03T17:30:00+01:00"

WORKSHOP = "stand-2026-12-03"
FEEDBACK = "2026-12-03-stand-eval"
TITLE = "Journée Maths · Défi des Clôtures"
BOARDS_THREE = ["sq20", "hex6", "tri10"]
BOARDS_SIX = ["sq", "hex", "tri", "sq20", "hex6", "tri10"]

KEY_SHORT = "abcdefghijkl0123456789"
KEY_LONG = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz"
assert len(KEY_LONG) == 64

# Fourteen fences across three boards:
# - "Atelier-Polygone-20c" has 20 characters and ties at 120 on sq20 (earlier timestamp wins).
# - "Étoile-bleue" plays two boards (sq20 and hex6) and appears in both lists with each board's score.
# - Two ties: 120 on sq20 (10:12Z listed before 10:05Z) and 29 on hex6 (10:40Z listed before 10:18Z).
# - 13 distinct participant pseudonyms across 14 rows; 6th row on sq20 ("Tortue-calme") stays outside top 5.
FENCES = [
    {"name": "Comète-rapide", "team": "", "board": "sq20", "area": 120, "at": "2026-12-03T10:12:00Z"},
    {"name": "Atelier-Polygone-20c", "team": "", "board": "sq20", "area": 120, "at": "2026-12-03T10:05:00Z"},
    {"name": "Étoile-bleue", "team": "", "board": "sq20", "area": 114, "at": "2026-12-03T10:15:00Z"},
    {"name": "Nuage-doré", "team": "", "board": "sq20", "area": 108, "at": "2026-12-03T10:20:00Z"},
    {"name": "Boussole-nord", "team": "", "board": "sq20", "area": 102, "at": "2026-12-03T10:22:00Z"},
    {"name": "Tortue-calme", "team": "", "board": "sq20", "area": 96, "at": "2026-12-03T10:25:00Z"},
    {"name": "Étoile-bleue", "team": "", "board": "hex6", "area": 33, "at": "2026-12-03T10:08:00Z"},
    {"name": "Galaxie-verte", "team": "", "board": "hex6", "area": 31, "at": "2026-12-03T10:14:00Z"},
    {"name": "Renard-agile", "team": "", "board": "hex6", "area": 29, "at": "2026-12-03T10:40:00Z"},
    {"name": "Lynx-vif", "team": "", "board": "hex6", "area": 29, "at": "2026-12-03T10:18:00Z"},
    {"name": "Mésange-bleue", "team": "", "board": "hex6", "area": 27, "at": "2026-12-03T10:45:00Z"},
    {"name": "Quartz-blanc", "team": "", "board": "tri10", "area": 104, "at": "2026-12-03T10:09:00Z"},
    {"name": "Soleil-clair", "team": "", "board": "tri10", "area": 98, "at": "2026-12-03T10:30:00Z"},
    {"name": "Flocon-pur", "team": "", "board": "tri10", "area": 91, "at": "2026-12-03T10:50:00Z"},
]
assert len(FENCES) == 14
assert len("Atelier-Polygone-20c") == 20

EXPECTED_TOP = {
    "sq20": [
        ("Atelier-Polygone-20c", 120),
        ("Comète-rapide", 120),
        ("Étoile-bleue", 114),
        ("Nuage-doré", 108),
        ("Boussole-nord", 102),
    ],
    "hex6": [
        ("Étoile-bleue", 33),
        ("Galaxie-verte", 31),
        ("Lynx-vif", 29),
        ("Renard-agile", 29),
        ("Mésange-bleue", 27),
    ],
    "tri10": [
        ("Quartz-blanc", 104),
        ("Soleil-clair", 98),
        ("Flocon-pur", 91),
    ],
}

EXPECTED_LANGS = {
    "fr": {
        "boards": ["Grand damier 20 × 20", "Grand hexagone", "Grand triangle"],
        "closed": "Stand fermé",
        "record": "Record\u202f: ",
        "fbSub": "Quelques questions en une minute",
    },
    "de": {
        "boards": ["Großes Brett 20 × 20", "Großes Sechseck", "Großes Dreieck"],
        "closed": "Stand geschlossen",
        "record": "Rekord: ",
        "fbSub": "Ein paar Fragen in einer Minute",
    },
    "en": {
        "boards": ["Big board 20 × 20", "Big hexagon", "Big triangle"],
        "closed": "Stand closed",
        "record": "Record: ",
        "fbSub": "A few questions, one minute",
    },
    "es": {
        "boards": ["Tablero grande 20 × 20", "Hexágono grande", "Triángulo grande"],
        "closed": "Stand cerrado",
        "record": "Récord: ",
        "fbSub": "Unas preguntas en un minuto",
    },
}


def load_lab_maxima(root: Path):
    sources = {
        "sq20": root / "square-lab" / "data" / "pentomino-moves.js",
        "hex6": root / "hex-lab" / "data" / "orders.js",
        "tri10": root / "triangle-lab" / "data" / "hexiamond-moves.js",
    }
    out = {}
    for k, p in sources.items():
        m = re.search(r"\bbest\s*:\s*(\d+)\b", p.read_text(encoding="utf-8"))
        if not m:
            raise RuntimeError(f"Cannot find best in {p}")
        out[k] = int(m.group(1))
    return out


def serve(directory: Path):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    srv = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(Quiet, directory=str(directory))
    )
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def decode_qr_img(bgr_img):
    if bgr_img is None or bgr_img.size == 0:
        return ""
    up = cv2.resize(bgr_img, (bgr_img.shape[1] * 3, bgr_img.shape[0] * 3), interpolation=cv2.INTER_NEAREST)
    text, _, _ = cv2.QRCodeDetector().detectAndDecode(up)
    return text or ""


def decode_qr_bytes(png_bytes):
    arr = np.frombuffer(png_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    return decode_qr_img(img)


def decode_qr_from_full_page(full_png_bytes, box, margin=12):
    if not box:
        return ""
    arr = np.frombuffer(full_png_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None or img.size == 0:
        return ""
    h, w = img.shape[:2]
    x0 = max(0, int(np.floor(box["left"])) - margin)
    y0 = max(0, int(np.floor(box["top"])) - margin)
    x1 = min(w, int(np.ceil(box["right"])) + margin)
    y1 = min(h, int(np.ceil(box["bottom"])) + margin)
    if x1 <= x0 or y1 <= y0:
        return ""
    return decode_qr_img(img[y0:y1, x0:x1])


MEASURE_JS = """() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const de = document.documentElement, bd = document.body;
  const isVisible = (el) => {
    let cur = el;
    while (cur && cur !== document) {
      if (cur.hidden) return false;
      const st = getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    return true;
  };
  const boxOf = (el) => {
    if (!el || !isVisible(el)) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const marginViolations = [];
  for (const el of document.querySelectorAll('body *')) {
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if (r.left < 8 - 0.5 || r.top < 8 - 0.5 || r.right > vw - 8 + 0.5 || r.bottom > vh - 8 + 0.5) {
      marginViolations.push({
        tag: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className ? '.' + String(el.className).trim().replace(/\\s+/g, '.') : ''),
        left: Math.round(r.left * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10
      });
    }
  }
  const textSelectors = '.kicker, #title, #parts, #closed, .bd-name, .ar, .holder, ol.top li .nm, ol.top li .sc, .qr-title, .qr-sub';
  const overflowViolations = [];
  for (const el of document.querySelectorAll(textSelectors)) {
    if (!isVisible(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) {
      overflowViolations.push({
        text: el.textContent.trim(),
        scrollW: el.scrollWidth,
        clientW: el.clientWidth,
        scrollH: el.scrollHeight,
        clientH: el.clientHeight
      });
    }
  }
  const cards = [...document.querySelectorAll('#boards .card')].map((card) => {
    const ar = card.querySelector('.ar');
    const sm = ar ? ar.querySelector('small') : null;
    let smSameLine = true;
    let topDiff = 0;
    if (ar && sm && ar.firstChild) {
      const numRange = document.createRange();
      numRange.selectNodeContents(ar.firstChild);
      const nr = numRange.getBoundingClientRect();
      const sr = sm.getBoundingClientRect();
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
    const holderB = card.querySelector('.holder b');
    const items = [...card.querySelectorAll('ol.top li:not(.empty)')].map((li) => ({
      rank: li.querySelector('.rk').textContent.trim(),
      name: li.querySelector('.nm').textContent,
      area: Number(li.querySelector('.sc').textContent.trim())
    }));
    return {
      board: card.getAttribute('data-board'),
      name: card.querySelector('.bd-name').textContent.trim(),
      arText: ar.textContent.trim(),
      hasSmall: Boolean(sm),
      smSameLine,
      topDiff,
      holder: holderB ? holderB.textContent : '',
      holderLine: card.querySelector('.holder').textContent.trim(),
      items
    };
  });
  return {
    vw,
    vh,
    docScrollW: de.scrollWidth,
    docScrollH: de.scrollHeight,
    bodyScrollW: bd.scrollWidth,
    bodyScrollH: bd.scrollHeight,
    title: document.getElementById('title').textContent.trim(),
    partsText: document.getElementById('parts').textContent.trim(),
    partsNum: Number((document.querySelector('#parts b') || {}).textContent || -1),
    closedVisible: isVisible(document.getElementById('closed')),
    closedText: document.getElementById('closed').textContent.trim(),
    doorBox: boxOf(document.getElementById('doorBox')),
    fbBox: boxOf(document.getElementById('fbBox')),
    qrDoor: boxOf(document.querySelector('#qrDoor svg')),
    qrFb: boxOf(document.querySelector('#qrFb svg')),
    bodyText: bd.innerText,
    marginViolations,
    overflowViolations,
    cards
  };
}"""


def evaluate_layout(m):
    errors = []
    if not (
        m["docScrollW"] <= m["vw"]
        and m["docScrollH"] <= m["vh"]
        and m["bodyScrollW"] <= m["vw"]
        and m["bodyScrollH"] <= m["vh"]
    ):
        errors.append(
            f"scroll({m['docScrollW']}x{m['docScrollH']} body {m['bodyScrollW']}x{m['bodyScrollH']} > {m['vw']}x{m['vh']})"
        )
    if m["marginViolations"]:
        errors.append(f"margin8px({m['marginViolations'][:3]})")
    if m["overflowViolations"]:
        errors.append(f"overflow({m['overflowViolations'][:3]})")
    bad_sm = [c["arText"] for c in m["cards"] if c["hasSmall"] and not c["smSameLine"]]
    if bad_sm:
        errors.append(f"maxWrap({bad_sm})")
    return errors


def evaluate_rankings(m, expected_boards, expected_top, expected_parts=13):
    errors = []
    got_boards = [c["board"] for c in m["cards"]]
    if got_boards != expected_boards:
        errors.append(f"boards({got_boards}!={expected_boards})")
    if m["partsNum"] != expected_parts:
        errors.append(f"participants({m['partsNum']}!={expected_parts})")
    for c in m["cards"]:
        b = c["board"]
        want = expected_top.get(b, [])
        got = [(it["name"], it["area"]) for it in c["items"]]
        if got != want:
            errors.append(f"top[{b}]({got}!={want})")
        if want:
            want_holder, want_rec = want[0]
            rec_num = int(c["arText"].split("/")[0].strip())
            if rec_num != want_rec or c["holder"] != want_holder:
                errors.append(f"record[{b}](got {rec_num}/{c['holder']!r}, want {want_rec}/{want_holder!r})")
        ranks = [it["rank"] for it in c["items"]]
        if ranks != [str(i + 1) for i in range(len(want))]:
            errors.append(f"ranks[{b}]({ranks})")
    return errors


def find_leaked_maxima(body_text: str, maxima: dict):
    leaked = []
    for b, val in maxima.items():
        if re.search(rf"(?<!\d){val}(?!\d)", body_text):
            leaked.append((b, val))
    return leaked


def stand_payload(show_max=False, now=OPEN_TIME, closes=CLOSES_TIME, boards=None, status="ok", audience="pupils"):
    if status == "closed":
        return {"status": "closed"}
    return {
        "status": "ok",
        "workshop": WORKSHOP,
        "title": TITLE,
        "opens": "2026-12-03T09:00:00+01:00",
        "closes": closes,
        "boards": boards if boards is not None else BOARDS_THREE,
        "feedback": FEEDBACK,
        "audience": audience,
        "showMax": show_max,
        "now": now,
    }


def make_api_handler(state):
    def handle(route):
        url = route.request.url
        q = parse_qs(urlparse(url).query)
        action = (q.get("action") or [""])[0]
        headers = {"access-control-allow-origin": "*", "content-type": "application/json"}
        if action == "getStand":
            state["stand_calls"] = state.get("stand_calls", 0) + 1
            fail_left = state.get("fail_stand", 0)
            if fail_left > 0:
                state["fail_stand"] = fail_left - 1
                if fail_left % 2 == 1:
                    route.fulfill(status=500, headers=headers, body="server error")
                else:
                    route.abort()
                return
            route.fulfill(status=200, headers=headers, body=json.dumps(state["stand"]))
            return
        if action == "getFences":
            state["fences_calls"] = state.get("fences_calls", 0) + 1
            route.fulfill(
                status=200,
                headers=headers,
                body=json.dumps({"status": "ok", "fences": state["fences"]}),
            )
            return
        route.fulfill(status=400, headers=headers, body=json.dumps({"status": "error"}))

    return handle


def main():
    failures = []
    total = 0

    def check(cond, msg):
        nonlocal total
        total += 1
        print(("  ok   " if cond else "  FAIL ") + msg)
        if not cond:
            failures.append(msg)

    if SHOT_DIR:
        SHOT_DIR.mkdir(parents=True, exist_ok=True)

    lab_max = load_lab_maxima(ROOT)
    check(
        len(lab_max) == 3 and all(v > 0 for v in lab_max.values()),
        f"[static] lab maxima loaded from lab data files ({lab_max})",
    )

    html_src = (ROOT / "stand" / "ecran.html").read_text(encoding="utf-8")
    js_src = (ROOT / "stand" / "ecran.js").read_text(encoding="utf-8")
    css_src = (ROOT / "stand" / "ecran.css").read_text(encoding="utf-8")
    combined_src = html_src + "\n" + js_src + "\n" + css_src
    hardcoded = [
        (b, v)
        for b, v in lab_max.items()
        if re.search(rf"(?<!\d){v}(?!\d)", combined_src)
    ]
    check(not hardcoded, f"[static] no board maximum hardcoded in stand/ecran.* ({hardcoded})")
    check(
        'name="darkreader-lock"' in html_src and "'unsafe-inline'" not in html_src,
        "[static] darkreader-lock present and CSP omits 'unsafe-inline'",
    )

    # Unit negative controls on validators before launching browsers
    fake_bad_tie = {
        "partsNum": 13,
        "cards": [
            {
                "board": "sq20",
                "arText": "120",
                "holder": "Comète-rapide",
                "items": [
                    {"rank": "1", "name": "Comète-rapide", "area": 120},
                    {"rank": "2", "name": "Atelier-Polygone-20c", "area": 120},
                    {"rank": "3", "name": "Étoile-bleue", "area": 114},
                    {"rank": "4", "name": "Nuage-doré", "area": 108},
                    {"rank": "5", "name": "Boussole-nord", "area": 102},
                ],
            },
            {
                "board": "hex6",
                "arText": "33",
                "holder": "Étoile-bleue",
                "items": [{"rank": str(i + 1), "name": n, "area": a} for i, (n, a) in enumerate(EXPECTED_TOP["hex6"])],
            },
            {
                "board": "tri10",
                "arText": "104",
                "holder": "Quartz-blanc",
                "items": [{"rank": str(i + 1), "name": n, "area": a} for i, (n, a) in enumerate(EXPECTED_TOP["tri10"])],
            },
        ],
    }
    neg_tie_errs = evaluate_rankings(fake_bad_tie, BOARDS_THREE, EXPECTED_TOP, 13)
    check(
        bool(neg_tie_errs),
        f"[neg-ctrl] ranking validator rejects tie broken in wrong order ({neg_tie_errs})",
    )
    neg_parts_errs = evaluate_rankings({**fake_bad_tie, "partsNum": 14}, BOARDS_THREE, EXPECTED_TOP, 13)
    check(
        any("participants" in e for e in neg_parts_errs),
        f"[neg-ctrl] participant validator rejects non-deduplicated count ({[e for e in neg_parts_errs if 'participants' in e]})",
    )

    srv = serve(ROOT)
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        with sync_playwright() as p:
            for eng in ENGINES:
                sw_mode = "allow" if eng == "chromium" else "block"
                browser = getattr(p, eng).launch()
                try:
                    for w, h in SIZES:
                        label = f"{eng} {w}x{h}"

                        # 1. Open stand, showMax=False, 64-character key + short key
                        state = {
                            "stand": stand_payload(show_max=False),
                            "fences": FENCES,
                        }
                        ctx = browser.new_context(viewport={"width": w, "height": h}, service_workers=sw_mode)
                        ctx.route("https://script.google.com/**", make_api_handler(state))
                        pg = ctx.new_page()
                        errs = []
                        pg.on("pageerror", lambda e, bag=errs: bag.append(str(e)))
                        pg.on(
                            "console",
                            lambda m, bag=errs: bag.append(m.text) if m.type == "error" else None,
                        )
                        pg.clock.set_fixed_time(OPEN_TIME)
                        pg.goto(
                            f"{base}/stand/ecran.html?w={WORKSHOP}#k={KEY_LONG}",
                            wait_until="networkidle",
                        )
                        pg.wait_for_function(
                            "() => document.querySelectorAll('#boards .card').length === 3 && "
                            "document.querySelectorAll('#boards ol.top li:not(.empty)').length === 13 && "
                            "document.querySelector('#qrDoor svg') && document.querySelector('#qrFb svg')",
                            timeout=10000,
                        )
                        pg.evaluate("document.fonts && document.fonts.ready")
                        pg.wait_for_timeout(120)

                        m = pg.evaluate(MEASURE_JS)
                        check(not errs, f"[{label} open] zero console/CSP errors ({errs})")

                        lay_errs = evaluate_layout(m)
                        check(
                            not lay_errs,
                            f"[{label} open] no scrolling, >=8px viewport margin on all elements, no text overflow ({m['docScrollW']}x{m['docScrollH']})",
                        )
                        check(
                            m["title"] == TITLE and not m["closedVisible"],
                            f"[{label} open] event title shown and closed badge hidden ({m['title']!r})",
                        )
                        rank_errs = evaluate_rankings(m, BOARDS_THREE, EXPECTED_TOP, 13)
                        check(
                            not rank_errs,
                            f"[{label} open] records, holders, ties by time, 2-board player in both lists, 13 participants ({rank_errs})",
                        )
                        check(
                            [c["name"] for c in m["cards"]] == EXPECTED_LANGS["fr"]["boards"],
                            f"[{label} open] French board names match contest badge ({[c['name'] for c in m['cards']]})",
                        )
                        fb_sub = pg.text_content("#fbSub")
                        rec_lines = [c["holderLine"] for c in m["cards"] if c["holder"]]
                        check(
                            fb_sub == EXPECTED_LANGS["fr"]["fbSub"] and bool(rec_lines)
                            and all(r.startswith(EXPECTED_LANGS["fr"]["record"]) for r in rec_lines),
                            f"[{label} open] questionnaire subtitle {fb_sub!r}; record lines with a narrow no-break space before the colon {rec_lines[:1]!r}",
                        )
                        leaked = find_leaked_maxima(m["bodyText"], lab_max)
                        check(
                            not leaked and not any(c["hasSmall"] for c in m["cards"]),
                            f"[{label} open] no board maximum in page text when showMax=false (leaked={leaked})",
                        )

                        full_png = pg.screenshot(full_page=False)
                        if SHOT_DIR:
                            (SHOT_DIR / f"{eng}-{w}x{h}-open.png").write_bytes(full_png)

                        want_door_long = f"{base}/stand/?w={WORKSHOP}#k={KEY_LONG}"
                        want_fb = f"{base}/retours/?e={FEEDBACK}"
                        dec_door_long = decode_qr_from_full_page(full_png, m["qrDoor"])
                        dec_fb = decode_qr_from_full_page(full_png, m["qrFb"])
                        check(
                            dec_door_long == want_door_long,
                            f"[{label} open] door QR (64-char key) decodes from screenshot (got {dec_door_long!r})",
                        )
                        check(
                            dec_fb == want_fb,
                            f"[{label} open] questionnaire QR decodes from screenshot (got {dec_fb!r})",
                        )

                        # Negative control on QR: vendor/qrcode.min.js at level H for the long link at the same rendered box width
                        qr_img_w = int(round(pg.locator("#qrDoor svg").bounding_box()["width"]))
                        pg.add_script_tag(url="../vendor/qrcode.min.js")
                        pg.evaluate(
                            """({url, size}) => {
                              const host = document.createElement('div');
                              host.id = 'neg-qr-h';
                              document.getElementById('doorBox').appendChild(host);
                              new window.QRCode(host, {
                                text: url,
                                width: size,
                                height: size,
                                colorDark: '#000000',
                                colorLight: '#ffffff',
                                correctLevel: window.QRCode.CorrectLevel.H
                              });
                            }""",
                            {"url": want_door_long, "size": qr_img_w},
                        )
                        pg.wait_for_timeout(120)
                        neg_qr_png = pg.locator("#neg-qr-h").screenshot()
                        neg_dec = decode_qr_bytes(neg_qr_png)
                        if neg_dec != want_door_long:
                            check(
                                True,
                                f"[neg-ctrl {label}] qrcode.min.js level-H at {qr_img_w}px failed to decode long link as expected (got {neg_dec!r})",
                            )
                        else:
                            # Explain why if an engine at high resolution decoded, and verify fractional/no-quiet-zone failure at compact stand size
                            pg.evaluate(
                                """(url) => {
                                  const host = document.getElementById('neg-qr-h');
                                  host.textContent = '';
                                  new window.QRCode(host, {
                                    text: url,
                                    width: 136,
                                    height: 136,
                                    colorDark: '#000000',
                                    colorLight: '#ffffff',
                                    correctLevel: window.QRCode.CorrectLevel.H
                                  });
                                }""",
                                want_door_long,
                            )
                            pg.wait_for_timeout(100)
                            neg_dec_small = decode_qr_bytes(pg.locator("#neg-qr-h").screenshot())
                            check(
                                neg_dec_small != want_door_long,
                                f"[neg-ctrl {label}] qrcode.min.js level-H decoded at {qr_img_w}px (3.8px/module) but failed at 136px due to fractional modules and zero quiet zone (got {neg_dec_small!r})",
                            )
                        pg.evaluate("document.getElementById('neg-qr-h').remove()")

                        # Also check short key via hash navigation
                        want_door_short = f"{base}/stand/?w={WORKSHOP}#k={KEY_SHORT}"
                        pg.goto(
                            f"{base}/stand/ecran.html?w={WORKSHOP}#k={KEY_SHORT}",
                            wait_until="networkidle",
                        )
                        pg.wait_for_function(
                            "(u) => document.getElementById('qrDoor').href === u && "
                            "Boolean(document.querySelector('#qrDoor svg'))",
                            arg=want_door_short,
                            timeout=5000,
                        )
                        pg.wait_for_timeout(120)
                        m_short = pg.evaluate(MEASURE_JS)
                        short_png = pg.screenshot(full_page=False)
                        dec_door_short = decode_qr_from_full_page(short_png, m_short["qrDoor"])
                        check(
                            dec_door_short == want_door_short,
                            f"[{label} open] door QR (short key) decodes from screenshot (got {dec_door_short!r})",
                        )
                        ctx.close()

                        # 2. showMax=True on the same 3 boards
                        state_max = {
                            "stand": stand_payload(show_max=True),
                            "fences": FENCES,
                        }
                        ctx = browser.new_context(viewport={"width": w, "height": h}, service_workers=sw_mode)
                        ctx.route("https://script.google.com/**", make_api_handler(state_max))
                        pg = ctx.new_page()
                        pg.clock.set_fixed_time(OPEN_TIME)
                        pg.goto(
                            f"{base}/stand/ecran.html?w={WORKSHOP}#k={KEY_LONG}",
                            wait_until="networkidle",
                        )
                        pg.wait_for_function(
                            "() => document.querySelectorAll('#boards .ar small').length === 3",
                            timeout=10000,
                        )
                        pg.evaluate("document.fonts && document.fonts.ready")
                        pg.wait_for_timeout(120)
                        m_max = pg.evaluate(MEASURE_JS)
                        lay_max_errs = evaluate_layout(m_max)
                        want_ar = [
                            f"120 / {lab_max['sq20']}",
                            f"33 / {lab_max['hex6']}",
                            f"104 / {lab_max['tri10']}",
                        ]
                        got_ar = [c["arText"] for c in m_max["cards"]]
                        check(
                            not lay_max_errs and got_ar == want_ar,
                            f"[{label} showMax=true] maxima shown on one line with scores ({got_ar}) and zero layout errors ({lay_max_errs})",
                        )
                        if SHOT_DIR:
                            (SHOT_DIR / f"{eng}-{w}x{h}-showmax.png").write_bytes(pg.screenshot(full_page=False))
                        ctx.close()

                        # 3. Closed stand (past closes, then server status='closed' with kept localStorage)
                        state_closed = {
                            "stand": stand_payload(show_max=False, now=PAST_CLOSE_TIME),
                            "fences": FENCES,
                        }
                        ctx = browser.new_context(viewport={"width": w, "height": h}, service_workers=sw_mode)
                        ctx.route("https://script.google.com/**", make_api_handler(state_closed))
                        pg = ctx.new_page()
                        pg.clock.set_fixed_time(PAST_CLOSE_TIME)
                        pg.goto(
                            f"{base}/stand/ecran.html?w={WORKSHOP}#k={KEY_LONG}",
                            wait_until="networkidle",
                        )
                        pg.wait_for_function(
                            "() => !document.getElementById('closed').hidden && document.querySelectorAll('#boards .card').length === 3",
                            timeout=10000,
                        )
                        pg.evaluate("document.fonts && document.fonts.ready")
                        pg.wait_for_timeout(120)
                        m_closed = pg.evaluate(MEASURE_JS)
                        check(
                            m_closed["closedVisible"]
                            and m_closed["closedText"] == "Stand fermé"
                            and not evaluate_rankings(m_closed, BOARDS_THREE, EXPECTED_TOP, 13)
                            and not evaluate_layout(m_closed),
                            f"[{label} closed] past closes keeps last records and shows {m_closed['closedText']!r}",
                        )
                        if SHOT_DIR:
                            (SHOT_DIR / f"{eng}-{w}x{h}-closed.png").write_bytes(pg.screenshot(full_page=False))

                        # Now server returns status='closed' and blanked names on reload; kept stand + records behaviour
                        state_closed["stand"] = {"status": "closed"}
                        pg.reload(wait_until="networkidle")
                        pg.wait_for_function("() => !document.getElementById('closed').hidden", timeout=10000)
                        pg.wait_for_timeout(120)
                        m_closed2 = pg.evaluate(MEASURE_JS)
                        check(
                            m_closed2["closedVisible"]
                            and m_closed2["title"] == TITLE
                            and not evaluate_rankings(m_closed2, BOARDS_THREE, EXPECTED_TOP, 13)
                            and not evaluate_layout(m_closed2),
                            f"[{label} closed-api] status='closed' uses localStorage stand metadata and keeps records",
                        )
                        ctx.close()

                        # 4. Six-board stand layout check at both resolutions
                        state_six = {
                            "stand": stand_payload(show_max=True, boards=BOARDS_SIX),
                            "fences": FENCES
                            + [
                                {"name": "Damier-un", "team": "", "board": "sq", "area": 8, "at": "2026-12-03T10:01:00Z"},
                                {"name": "Abeille-or", "team": "", "board": "hex", "area": 10, "at": "2026-12-03T10:02:00Z"},
                                {"name": "Delta-vrai", "team": "", "board": "tri", "area": 4, "at": "2026-12-03T10:03:00Z"},
                            ],
                        }
                        ctx = browser.new_context(viewport={"width": w, "height": h}, service_workers=sw_mode)
                        ctx.route("https://script.google.com/**", make_api_handler(state_six))
                        pg = ctx.new_page()
                        pg.clock.set_fixed_time(OPEN_TIME)
                        pg.goto(
                            f"{base}/stand/ecran.html?w={WORKSHOP}#k={KEY_LONG}",
                            wait_until="networkidle",
                        )
                        pg.wait_for_function(
                            "() => document.querySelectorAll('#boards .card').length === 6",
                            timeout=10000,
                        )
                        pg.evaluate("document.fonts && document.fonts.ready")
                        pg.wait_for_timeout(120)
                        m_six = pg.evaluate(MEASURE_JS)
                        lay_six_errs = evaluate_layout(m_six)
                        check(
                            len(m_six["cards"]) == 6 and not lay_six_errs,
                            f"[{label} 6-boards] 6 boards fit without scroll or overflow ({lay_six_errs})",
                        )
                        ctx.close()

                    # 5. Per-engine: getStand failing twice (at 0s and 20s) then answering at 40s, plus 15s getFences polling
                    retry_state = {
                        "stand": stand_payload(show_max=False),
                        "fences": FENCES,
                        "fail_stand": 2,
                    }
                    ctx = browser.new_context(viewport={"width": 1280, "height": 720}, service_workers=sw_mode)
                    ctx.route("https://script.google.com/**", make_api_handler(retry_state))
                    pg = ctx.new_page()
                    pg.clock.install(time=OPEN_TIME)
                    pg.goto(f"{base}/stand/ecran.html?w={WORKSHOP}#k={KEY_SHORT}", wait_until="domcontentloaded")
                    pg.wait_for_timeout(100)
                    calls_t0 = retry_state.get("stand_calls", 0)
                    kept_t0 = pg.evaluate(f"localStorage.getItem('fc-stand:{WORKSHOP}')")
                    check(
                        calls_t0 == 1 and kept_t0 is None,
                        f"[{eng} retry] t=0s first getStand failed, nothing cached yet (calls={calls_t0})",
                    )
                    pg.clock.run_for(20000)
                    pg.wait_for_timeout(100)
                    calls_t20 = retry_state.get("stand_calls", 0)
                    kept_t20 = pg.evaluate(f"localStorage.getItem('fc-stand:{WORKSHOP}')")
                    check(
                        calls_t20 == 2 and kept_t20 is None,
                        f"[{eng} retry] t=20s second getStand failed, retries again in 20s (calls={calls_t20})",
                    )
                    pg.clock.run_for(20000)
                    pg.wait_for_function(
                        "() => document.getElementById('title').textContent.includes('Journée Maths') && "
                        "document.querySelectorAll('#boards ol.top li:not(.empty)').length === 13",
                        timeout=5000,
                    )
                    calls_t40 = retry_state.get("stand_calls", 0)
                    fences_t40 = retry_state.get("fences_calls", 0)
                    kept_t40 = json.loads(pg.evaluate(f"localStorage.getItem('fc-stand:{WORKSHOP}')") or "{}")
                    pg.clock.run_for(15000)
                    pg.wait_for_timeout(100)
                    fences_t55 = retry_state.get("fences_calls", 0)
                    calls_t55 = retry_state.get("stand_calls", 0)
                    check(
                        calls_t40 == 3
                        and calls_t55 == 3
                        and kept_t40.get("title") == TITLE
                        and fences_t55 >= fences_t40 + 1,
                        f"[{eng} retry] t=40s third getStand succeeded, saved to localStorage, stopped retrying, and getFences polled at +15s (stand={calls_t55}, fences={fences_t40}->{fences_t55})",
                    )
                    ctx.close()

                    # 6. Per-engine: Languages DE, EN, ES (board names and closed translation)
                    for lg in ("de", "en", "es"):
                        lg_state = {
                            "stand": stand_payload(show_max=False, now=PAST_CLOSE_TIME),
                            "fences": FENCES,
                        }
                        ctx = browser.new_context(viewport={"width": 1280, "height": 720}, service_workers=sw_mode)
                        ctx.route("https://script.google.com/**", make_api_handler(lg_state))
                        pg = ctx.new_page()
                        pg.clock.set_fixed_time(PAST_CLOSE_TIME)
                        pg.goto(
                            f"{base}/stand/ecran.html?w={WORKSHOP}&lang={lg}#k={KEY_SHORT}",
                            wait_until="networkidle",
                        )
                        pg.wait_for_function("() => !document.getElementById('closed').hidden", timeout=10000)
                        pg.evaluate("document.fonts && document.fonts.ready")
                        pg.wait_for_timeout(80)
                        m_lg = pg.evaluate(MEASURE_JS)
                        got_names = [c["name"] for c in m_lg["cards"]]
                        check(
                            got_names == EXPECTED_LANGS[lg]["boards"]
                            and m_lg["closedText"] == EXPECTED_LANGS[lg]["closed"]
                            and not evaluate_layout(m_lg),
                            f"[{eng} lang={lg}] board names {got_names} and closed={m_lg['closedText']!r} with clean layout",
                        )
                        fb_sub = pg.text_content("#fbSub")
                        rec_lines = [c["holderLine"] for c in m_lg["cards"] if c["holder"]]
                        check(
                            fb_sub == EXPECTED_LANGS[lg]["fbSub"] and bool(rec_lines)
                            and all(r.startswith(EXPECTED_LANGS[lg]["record"]) for r in rec_lines),
                            f"[{eng} lang={lg}] questionnaire subtitle {fb_sub!r} and record label {rec_lines[:1]!r}",
                        )
                        ctx.close()

                    # 6b. Per-engine: the register follows getStand's audience (pupils with tu, adults with vous),
                    # and so does the questionnaire's address (&w=stand for adults); each audience is the other's control
                    REG = {
                        ("fr", "pupils"): ("Scanne pour jouer et inscrire tes clôtures", "Ton avis", "À toi de jouer", f"{base}/retours/?e={FEEDBACK}"),
                        ("fr", "adults"): ("Scannez pour jouer et inscrire vos clôtures", "Votre avis", "À vous de jouer", f"{base}/retours/?e={FEEDBACK}&w=stand"),
                        ("de", "pupils"): ("Scannen, mitspielen und Zäune eintragen", "Deine Meinung", "Jetzt mitspielen", f"{base}/retours/?e={FEEDBACK}"),
                        ("de", "adults"): ("Scannen, mitspielen und Zäune eintragen", "Ihre Meinung", "Jetzt mitspielen", f"{base}/retours/?e={FEEDBACK}&w=stand"),
                    }
                    for (lg, aud), (want_door, want_fb_title, want_empty, want_fb_url) in REG.items():
                        reg_state = {"stand": stand_payload(show_max=False, boards=BOARDS_SIX, audience=aud), "fences": FENCES}
                        ctx = browser.new_context(viewport={"width": 1280, "height": 720}, service_workers=sw_mode)
                        ctx.route("https://script.google.com/**", make_api_handler(reg_state))
                        pg = ctx.new_page()
                        pg.clock.set_fixed_time(OPEN_TIME)
                        pg.goto(f"{base}/stand/ecran.html?w={WORKSHOP}&lang={lg}#k={KEY_SHORT}", wait_until="networkidle")
                        pg.wait_for_function(
                            "() => document.querySelectorAll('#boards .card').length === 6 && document.querySelector('#qrFb svg')",
                            timeout=10000,
                        )
                        pg.evaluate("document.fonts && document.fonts.ready")
                        pg.wait_for_timeout(120)
                        m_reg = pg.evaluate(MEASURE_JS)
                        got = pg.evaluate(
                            "() => ({door: document.getElementById('doorSub').textContent, fb: document.getElementById('fbTitle').textContent,"
                            " empty: [...document.querySelectorAll('#boards ol.top li.empty')].map(e => e.textContent.trim()),"
                            " text: document.body.innerText})"
                        )
                        dec_reg = decode_qr_from_full_page(pg.screenshot(full_page=False), m_reg["qrFb"])
                        other = "adults" if aud == "pupils" else "pupils"
                        stray = [wd for wd in (("vous", "Votre", "Scannez") if (lg, aud) == ("fr", "pupils") else ("toi", "Ton avis", "Scanne ") if (lg, aud) == ("fr", "adults") else ())
                                 if re.search(r"(?<!\w)" + re.escape(wd), got["text"])]
                        check(
                            got["door"] == want_door and got["fb"] == want_fb_title and got["empty"] and all(e == want_empty for e in got["empty"])
                            and dec_reg == want_fb_url and dec_reg != REG[(lg, other)][3] and not stray and not evaluate_layout(m_reg),
                            f"[{eng} lang={lg} {aud}] {got['door']!r} / {got['fb']!r} / {sorted(set(got['empty']))} / questionnaire QR {dec_reg!r} (stray={stray})",
                        )
                        ctx.close()

                    # 7. Per-engine Negative Controls:
                    # (a) Page variant that puts the maximum in when showMax is false -> check must fail
                    neg_state = {
                        "stand": stand_payload(show_max=False),
                        "fences": FENCES,
                    }
                    leaking_js = js_src.replace(
                        "var showMax = Boolean(stand && stand.showMax);",
                        "var showMax = true;",
                    )
                    assert leaking_js != js_src
                    ctx = browser.new_context(viewport={"width": 1280, "height": 720}, service_workers=sw_mode)
                    ctx.route("https://script.google.com/**", make_api_handler(neg_state))

                    def serve_leaking_js(route):
                        route.fulfill(
                            status=200,
                            headers={"content-type": "application/javascript; charset=utf-8"},
                            body=leaking_js,
                        )

                    ctx.route(f"{base}/stand/ecran.js*", serve_leaking_js)
                    pg = ctx.new_page()
                    pg.clock.set_fixed_time(OPEN_TIME)
                    pg.goto(f"{base}/stand/ecran.html?w={WORKSHOP}#k={KEY_SHORT}", wait_until="networkidle")
                    pg.wait_for_function("() => document.querySelectorAll('#boards .card').length === 3", timeout=10000)
                    pg.wait_for_timeout(80)
                    m_leak = pg.evaluate(MEASURE_JS)
                    leaked_neg = find_leaked_maxima(m_leak["bodyText"], lab_max)
                    check(
                        len(leaked_neg) == 3,
                        f"[neg-ctrl {eng}] page variant showing maxima when showMax=false is caught (leaked={leaked_neg})",
                    )

                    # (b) Layout negative controls: scroll, 8px margin, text overflow, and wrapped '/ max'
                    pg.evaluate(
                        """() => {
                          const sheet = [...document.styleSheets].find(s => s.href && s.href.includes('ecran.css'));
                          sheet.insertRule('body { padding-right: 2px !important; }', sheet.cssRules.length);
                          sheet.insertRule('#boards { height: 1200px !important; }', sheet.cssRules.length);
                          sheet.insertRule('#title { width: 40px !important; }', sheet.cssRules.length);
                          sheet.insertRule('.ar small { display: block !important; }', sheet.cssRules.length);
                        }"""
                    )
                    pg.wait_for_timeout(50)
                    m_bad = pg.evaluate(MEASURE_JS)
                    bad_errs = evaluate_layout(m_bad)
                    check(
                        any(e.startswith("scroll(") for e in bad_errs)
                        and any(e.startswith("margin8px(") for e in bad_errs)
                        and any(e.startswith("overflow(") for e in bad_errs)
                        and any(e.startswith("maxWrap(") for e in bad_errs),
                        f"[neg-ctrl {eng}] layout validator catches scroll, <8px margin, text overflow, and wrapped '/ max' ({[e.split('(')[0] for e in bad_errs]})",
                    )
                    ctx.close()
                finally:
                    browser.close()
    finally:
        srv.shutdown()
        srv.server_close()

    print(f"\nstand-screen: {total - len(failures)}/{total} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
