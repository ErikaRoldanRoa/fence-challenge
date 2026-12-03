#!/usr/bin/env python3
"""One visitor's whole visit at a stand, phone 390 x 844, in Chromium, WebKit and Firefox.

The door once (stand/?w=<workshop>#k=<key>), then the visit page (play/) with two printed boards,
then a board's QR opened later in a new tab. The server is faked (Playwright routes for
https://script.google.com/**: getStand answers a stand with the boards sq and sq20, every
submitFence is recorded); the camera is test/visit_check.py's fake (a canvas showing a sheet).

Checks:
 1. the door, a name, OK -> play/?board=sq9, the hub's 9 x 9 card in the visit frame;
 2. the 9 x 9 sheet's fence is sent under the key sq, with the door's key, device and name;
 3. the 20 x 20 sheet: the frame moves to the square lab, its fence is sent under sq20 with the
    same device and name; one getUserMedia call for the whole visit;
 4. later, a printed board's QR (camera/?board=hex6) in a new tab: its fence is sent under hex6
    with the same device and name; that tab calls getUserMedia once more (on an iPhone, one more
    camera question);
 5. in every camera home inside play/ (hub card, square, hex and triangle labs) the visitor's
    camera-off button stops every track at once, and the page's active language button (also
    aria-pressed="true") does not.
Negative controls: without the door (no ticket) the same boards send nothing; a second visitor
on another phone sends with their own device and name, never the first visitor's.

Usage: ENGINE=chromium|webkit|firefox python3 test/visit_flow_check.py   (default: all three)
Needs the private camera-tests harness next to the repository (as test/visit_check.py).
"""
from __future__ import annotations

import json
import os
import secrets
import shutil
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import visit_check as vc  # noqa: E402

ENGINES = [os.environ["ENGINE"]] if os.environ.get("ENGINE") else ["chromium", "webkit", "firefox"]
WORKSHOP = "test-visit-flow"
# (board, scene seed): closed fences of different areas, so that a score sent under the wrong board shows
SHEETS = {"sq9": 42, "sq20": 7, "hex6": 23, "tri8": 42}
HOMES = [("sq9", None, '[data-cam="sq"]', "sq"), ("sq20", "square-lab", "#camera-toggle", None),
         ("hex6", "hex-lab", "#camera-chip", None), ("tri8", "triangle-lab", "#camera-chip", None)]

STATE_JS = """(card) => {
  const q = (s, r) => (r || document).querySelector(s);
  const host = card ? document.getElementById('engine-' + card) : (q('#camera-host') || q('#board-camera-host'));
  const w = host ? q('.fc-inboard', host) : null;
  return w ? w.dataset.state : null;
}"""


def build_stills(dst: Path) -> dict[str, int]:
    """Flat renders of each sheet with its seed's closed fence; returns each sheet's fence area."""
    rng = np.random.default_rng(20261203)
    areas = {}
    for board, seed in SHEETS.items():
        geo = vc.scene_node("geometry", board)
        scene = vc.scene_node("generate", board, "1", str(seed), "1.0", "--unique")[0]
        a = scene["analysis"]
        assert a["regionCount"] == 1 and not a["cornerLeak"] and a["area"] >= 1, (board, a)
        areas[board] = a["area"]
        pieces = [vc.sheet_render.PieceDraw(cells=p["cells"], color=vc.sheet_render.PIECE_COLORS[i % len(vc.sheet_render.PIECE_COLORS)])
                  for i, p in enumerate(scene["pieces"])]
        sh = vc.sheet_render.draw_sheet(geo, pieces, rng, target_long=980, title=False, grid_gray=188)
        W, H = 1280, 960
        scale = min((W - 140) / sh.size[0], (H - 120) / sh.size[1], 1.0)
        nw, nh = max(1, round(sh.size[0] * scale)), max(1, round(sh.size[1] * scale))
        canvas = np.full((H, W, 3), (62, 60, 58), dtype=np.uint8)
        x0, y0 = (W - nw) // 2, (H - nh) // 2
        canvas[y0:y0 + nh, x0:x0 + nw] = cv2.resize(sh.image, (nw, nh), interpolation=cv2.INTER_AREA)
        cv2.imwrite(str(dst / f"{board}.png"), cv2.cvtColor(canvas, cv2.COLOR_RGB2BGR))
    return areas


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def stand_face() -> dict:
    now = datetime.now(timezone.utc)
    return {"status": "ok", "workshop": WORKSHOP, "title": "Stand test", "opens": iso(now - timedelta(hours=1)),
            "closes": iso(now + timedelta(hours=3)), "boards": ["sq", "sq20"], "feedback": "", "audience": "adults",
            "showMax": False, "now": iso(now)}


def phone(browser, engine, srv, posts):
    """A phone: B's context (every other host refused), plus the faked server: getStand, submitFence recorded."""
    ctx, sink = vc.new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=False)
    hdr = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "content-type": "application/json"}

    def api(route):
        req = route.request
        if req.method == "OPTIONS":
            route.fulfill(status=204, headers=hdr)
            return
        if parse_qs(urlparse(req.url).query).get("action") == ["getStand"]:
            route.fulfill(status=200, headers=hdr, body=json.dumps(stand_face()))
            return
        try:
            body = json.loads(req.post_data or "{}")
        except ValueError:
            body = {}
        if body.get("action") == "submitFence":
            posts.append(body)
            route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok", "best": body.get("area"), "top": body.get("area"),
                                                                    "leader": False, "record": True}))
            return
        route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok"}))

    ctx.route("https://script.google.com/**", api)  # registered last: it answers before B's catch-all
    return ctx, sink


def wait_for(pred, timeout_s, step_page):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        v = pred()
        if v:
            return v
        step_page.wait_for_timeout(150)
    return None


def frame_at(page, lab):
    f = vc.visit_frame(page)
    if not f:
        return None
    path = urlparse(f.url).path
    if lab is None:  # the hub: the site's root page
        return f if path in ("/", "/index.html") else None
    return f if f"/{lab}/" in path else None


def through_door(page, srv, name):
    key = secrets.token_hex(8)  # made at run time: no fixed key in the repository
    page.goto(f"{srv.base}/stand/?w={WORKSHOP}#k={key}", wait_until="domcontentloaded", timeout=20000)
    page.wait_for_function("() => document.body && document.body.dataset.ready === '1'", timeout=15000)
    page.fill("#who", name)
    with page.expect_navigation(timeout=15000):
        page.click("#go")
    page.wait_for_url(lambda u: "/play/" in u, timeout=15000)
    ticket = page.evaluate("JSON.parse(localStorage.getItem('fc-contest') || 'null')") or {}
    return key, ticket


def sent_for(posts, board):
    return [p for p in posts if p.get("board") == board]


def run_visit(browser, engine, srv, areas):
    out = {}
    posts: list[dict] = []
    run1, run2 = f"{engine}-flow-visit", f"{engine}-flow-qr"
    srv.configure(run1, still="sq9")
    ctx, sink = phone(browser, engine, srv, posts)
    page = ctx.new_page()
    page.on("pageerror", lambda e: sink["errors"].append(str(e)))
    try:
        key, ticket = through_door(page, srv, "Ana")
        out["key"], out["ticket"] = key, ticket
        out["landed"] = urlparse(page.url).path + "?" + urlparse(page.url).query
        out["hubLocked"] = bool(wait_for(lambda: (f := frame_at(page, None)) and f.evaluate(STATE_JS, "sq") == "locked", 25, page))
        out["sqSent"] = bool(wait_for(lambda: sent_for(posts, "sq"), 20, page))
        vc.switch_still(srv, page, "sq20")
        out["labLocked"] = bool(wait_for(lambda: (f := frame_at(page, "square-lab")) and f.evaluate(STATE_JS, None) == "locked", 25, page))
        out["sq20Sent"] = bool(wait_for(lambda: sent_for(posts, "sq20"), 20, page))
        out["gumVisit"] = srv.count(run1)
        out["topEnd"] = urlparse(page.url).path + "?" + urlparse(page.url).query
        # Later: a printed board's QR read by the phone's own camera app opens a new tab
        srv.configure(run2, still="hex6")
        tab = ctx.new_page()
        tab.on("pageerror", lambda e: sink["errors"].append(str(e)))
        tab.goto(f"{srv.base}/camera/?board=hex6", wait_until="load", timeout=20000)
        out["qrLocked"] = bool(wait_for(lambda: (f := frame_at(tab, "hex-lab")) and f.evaluate(STATE_JS, None) == "locked", 25, tab))
        out["hex6Sent"] = bool(wait_for(lambda: sent_for(posts, "hex6"), 20, tab))
        out["gumQrTab"] = srv.count(run2)
        out["csp"] = vc.collect_csp(page) + vc.collect_csp(tab)
    finally:
        ctx.close()
    out["posts"], out["external"], out["errors"] = posts, sink["external"], sink["errors"]
    return out


def run_no_door(browser, engine, srv):
    posts: list[dict] = []
    srv.configure(f"{engine}-flow-nodoor", still="sq9")
    ctx, sink = phone(browser, engine, srv, posts)
    page = ctx.new_page()
    try:
        page.goto(f"{srv.base}/play/?board=sq9", wait_until="load", timeout=20000)
        locked = bool(wait_for(lambda: (f := frame_at(page, None)) and f.evaluate(STATE_JS, "sq") == "locked", 25, page))
        page.wait_for_timeout(4000)
        vc.switch_still(srv, page, "sq20")
        page.wait_for_timeout(5000)
    finally:
        ctx.close()
    return {"locked": locked, "posts": posts}


def run_second_visitor(browser, engine, srv, first_device):
    posts: list[dict] = []
    srv.configure(f"{engine}-flow-second", still="sq9")
    ctx, sink = phone(browser, engine, srv, posts)
    page = ctx.new_page()
    try:
        _, ticket = through_door(page, srv, "Ben")
        wait_for(lambda: sent_for(posts, "sq"), 30, page)
    finally:
        ctx.close()
    return {"ticket": ticket, "posts": posts, "firstDevice": first_device}


def run_camera_off(browser, engine, srv, board, lab, button, card):
    """Inside play/: the active language button leaves every track live; the camera-off button stops them all at once."""
    srv.configure(f"{engine}-flow-off-{board}", still=board)
    ctx, sink = phone(browser, engine, srv, [])
    page = ctx.new_page()
    res = {"board": board}
    try:
        page.goto(f"{srv.base}/play/?board={board}", wait_until="load", timeout=20000)
        f = wait_for(lambda: (fr := frame_at(page, lab)) and fr.evaluate(STATE_JS, card) in ("searching", "locked") and fr, 25, page)
        res["open"] = bool(f)
        if not f:
            return res
        wait_for(lambda: f.locator(button).first.get_attribute("aria-pressed") == "true", 5, page)
        res["pressed"] = f.locator(button).first.get_attribute("aria-pressed")
        lang = f.locator('[data-lang-btn][aria-pressed="true"]')
        res["control"] = None
        if lang.count():
            lang.first.click()
            page.wait_for_timeout(400)
            res["control"] = vc.all_track_states(page)
        res["before"] = vc.all_track_states(page)
        f.locator(button).first.click()
        page.wait_for_timeout(150)
        res["after"] = vc.all_track_states(page)
    finally:
        ctx.close()
    return res


def main() -> int:
    failures: list[str] = []

    def check(cond, msg):
        print(("  ok   " if cond else "  FAIL ") + msg, flush=True)
        if not cond:
            failures.append(msg)

    tmp = Path(tempfile.mkdtemp(prefix="fc-visit-flow-"))
    stills = tmp / "stills"
    stills.mkdir()
    areas = build_stills(stills)
    print("fence areas of the sheets:", areas, flush=True)
    srv = vc.VisitServer(vc.REPO, stills)
    try:
        with sync_playwright() as pw:
            for eng in ENGINES:
                print(f"\n=== {eng} ===", flush=True)
                args = ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] if eng == "chromium" else []
                browser = getattr(pw, eng).launch(args=args)
                try:
                    v = run_visit(browser, eng, srv, areas)
                    tk = v["ticket"]
                    dev, posts = tk.get("device", ""), v["posts"]
                    check(v["landed"] == "/play/?board=sq9" and tk.get("name") == "Ana" and tk.get("token") == v["key"]
                          and tk.get("workshop") == WORKSHOP, f"[{eng} 1] door -> {v['landed']}, ticket for Ana with the door's key")
                    check(v["hubLocked"], f"[{eng} 1] the hub's 9 x 9 card reads the sheet inside play/")
                    for board, sheet, ok in (("sq", "sq9", v["sqSent"]), ("sq20", "sq20", v["sq20Sent"]), ("hex6", "hex6", v["hex6Sent"])):
                        mine = sent_for(posts, board)
                        good = bool(ok and mine and all(p.get("area") == areas[sheet] and p.get("device") == dev and p.get("name") == "Ana"
                                                        and p.get("token") == v["key"] and p.get("workshop") == WORKSHOP for p in mine))
                        check(good, f"[{eng} 2-4] {sheet} fence sent under {board}: area {areas[sheet]}, Ana's device and key "
                                    f"({len(mine)} sent: {[(p.get('area'), p.get('name'), p.get('device') == dev) for p in mine]})")
                    check(sorted({p.get("board") for p in posts}) == ["hex6", "sq", "sq20"], f"[{eng} 2-4] no other board: {sorted({p.get('board') for p in posts})}")
                    check(v["labLocked"] and v["topEnd"] == "/play/?board=sq9", f"[{eng} 3] square lab reads the 20 x 20 in the same visit page ({v['topEnd']})")
                    check(v["gumVisit"] == 1, f"[{eng} 3] getUserMedia calls for the visit (door, 9 x 9, 20 x 20): {v['gumVisit']} (want 1)")
                    check(v["qrLocked"] and v["gumQrTab"] == 1, f"[{eng} 4] the QR tab reads hex6 with one more getUserMedia call: {v['gumQrTab']} (the iPhone limit)")
                    check(not v["external"] and not v["errors"] and not v["csp"], f"[{eng}] clean: ext={v['external']} err={v['errors']} csp={v['csp']}")

                    nd = run_no_door(browser, eng, srv)
                    check(nd["locked"] and not nd["posts"], f"[{eng} ctrl] without the door: camera reads ({nd['locked']}), nothing sent ({len(nd['posts'])})")

                    sv = run_second_visitor(browser, eng, srv, dev)
                    t2, p2 = sv["ticket"], sv["posts"]
                    check(bool(p2) and t2.get("device") and t2.get("device") != dev
                          and all(p.get("device") == t2.get("device") and p.get("name") == "Ben" for p in p2),
                          f"[{eng} ctrl] a second visitor sends as Ben with their own device ({len(p2)} sent, devices differ: {t2.get('device') != dev})")

                    for board, lab, button, card in HOMES:
                        r = run_camera_off(browser, eng, srv, board, lab, button, card)
                        ctrl = r.get("control")
                        check(r.get("open") and r.get("pressed") == "true" and r.get("before") and all(s == "live" for s in r["before"])
                              and (ctrl is None or (ctrl and all(s == "live" for s in ctrl)))
                              and r.get("after") and all(s == "ended" for s in r["after"]),
                              f"[{eng} 5] {board} in play/: language button keeps {ctrl}, camera-off {r.get('before')} -> {r.get('after')}")
                finally:
                    browser.close()
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\nvisit flow: {'all checks pass' if not failures else str(len(failures)) + ' failed'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
