#!/usr/bin/env python3
"""Single-camera visit checks for play/ and FenceStream across Playwright engines.

Usage:
  ENGINE=chromium|webkit|firefox python3 test/visit_check.py
  python3 test/visit_check.py                # runs chromium, webkit, firefox in turn

Sheet stills are rendered at startup using camera-tests/lib/render.py (draw_sheet)
and camera-tests/lib/scene.js against this repository's camera/boards.js.
Every HTML document served by the local 127.0.0.1 server loads /__fake_cam.js first
(same-origin script-src 'self', plus context init script), replacing
navigator.mediaDevices.getUserMedia in every frame with a counting fake backed by
canvas.captureStream() drawing the active sheet still.

Checks at phone viewport 390 x 844:
  1. Full visit (camera/?board=hex6 -> play/?board=hex6 -> hex-lab locks ->
     switch still to sq20 -> square-lab locks -> switch still to tri13 ->
     triangle-lab locks on its side-8 board): getUserMedia count across all
     frames = 1. Negative control on a patched copy with VIA_PLAY = false:
     same visit counts >= 3.
  2. Fallback: when the visit page's stream produces no frames, the lab falls
     back to its own getUserMedia and locks within ~3 s.
  3. Privacy: hiding the visit page (visibilitychange) stops every track at
     once; navigating from camera/ via Continue to the digital board stops
     every track after 60 s (checked at 61 s).
  4. Refusal: a lab (and camera/) framed by a non-visit page at the same origin
     never starts the camera (0 getUserMedia calls).
  5. Layout in the frame (WebKit and Chromium at 390 x 844 and 375 x 553):
     no scrollbar on the visit page itself, and the lab's toolbars and camera
     chip sit inside the viewport.
"""
from __future__ import annotations

import http.server
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np
from datetime import datetime, timedelta, timezone

from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parent.parent


def find_camera_tests() -> Path:
    env_dir = os.environ.get("FC_CAMERA_TESTS")
    cands = ([Path(env_dir)] if env_dir else []) + [
        REPO.parent / "camera-tests",
        REPO.parent.parent / "camera-tests",
        REPO.parent.parent.parent / "camera-tests",
    ]
    for cand in cands:
        if (cand / "lib" / "render.py").is_file() and (cand / "lib" / "scene.js").is_file():
            return cand
    raise SystemExit("camera-tests/lib/render.py not found")


CAM_TESTS = find_camera_tests()
sys.path.insert(0, str(CAM_TESTS / "lib"))
import render as sheet_render  # noqa: E402


def find_shots_dir() -> Path:
    arg_dir = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else os.environ.get("VISIT_SHOTS_DIR")
    if arg_dir:
        p = Path(arg_dir)
        p.mkdir(parents=True, exist_ok=True)
        return p
    scratch = REPO.parent / "scratch"
    if scratch.is_dir():
        found = sorted(scratch.glob("*-b-shots"))
        target = found[0] if found else (scratch / "visit-shots")
        target.mkdir(parents=True, exist_ok=True)
        return target
    return Path(tempfile.mkdtemp(prefix="fc-visit-shots-"))


SHOTS_DIR = find_shots_dir()

GIF_1X1 = (
    b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!"
    b"\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"
)

def _iso(t):
    return t.isoformat(timespec="seconds").replace("+00:00", "Z")


_NOW = datetime.now(timezone.utc)
# A ticket as the door writes it: stand/ticket.js drops one with neither closes nor created.
TICKET = {
    "api": "https://script.google.com/macros/s/TEST/exec",
    "workshop": "test-visit",
    "token": "x",
    "device": "test-dev",
    "name": "Test",
    "opens": _iso(_NOW - timedelta(hours=1)),
    "closes": _iso(_NOW + timedelta(hours=3)),
    "created": _iso(_NOW),
}

NOT_VISIT_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><script src="/__fake_cam.js"></script><title>Not Visit</title>
<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0}</style>
</head><body>
<iframe id="f" allow="camera; fullscreen"></iframe>
<script>
const p = new URLSearchParams(location.search).get("src") || "/hex-lab/index.html#camera";
document.getElementById("f").src = p;
</script>
</body></html>
""".encode("utf-8")


def scene_node(*args: str) -> dict | list:
    env = dict(os.environ, FC_REPO=str(REPO))
    res = subprocess.run(
        ["node", str(CAM_TESTS / "lib" / "scene.js"), *args],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    return json.loads(res.stdout)


def build_sheet_stills(dst_dir: Path) -> dict[str, Path]:
    """Render crisp flat stills of hex6, sq20, tri13, and tri8 with camera-tests/lib/render.py."""
    rng = np.random.default_rng(20261203)
    stills: dict[str, Path] = {}
    specs = [
        ("hex6", ["generate", "hex6", "1", "42", "1.0", "--unique"]),
        ("sq20", ["generate", "sq20", "1", "42", "1.0", "--unique"]),
        ("tri13", ["generate", "tri13", "1", "42", "1.0", "--within", "tri8", "--unique"]),
        ("tri8", ["generate", "tri8", "1", "42", "1.0", "--unique"]),
    ]
    for board_id, gen_args in specs:
        geo = scene_node("geometry", board_id)
        scenes = scene_node(*gen_args)
        pieces = []
        if scenes:
            for i, p in enumerate(scenes[0]["pieces"]):
                col = sheet_render.PIECE_COLORS[i % len(sheet_render.PIECE_COLORS)]
                pieces.append(sheet_render.PieceDraw(cells=p["cells"], color=col))
        sh = sheet_render.draw_sheet(geo, pieces, rng, target_long=980, title=False, grid_gray=188)
        W, H = 1280, 960
        sw, sh_h = sh.size
        scale = min((W - 140) / sw, (H - 120) / sh_h, 1.0)
        nw, nh = max(1, int(round(sw * scale))), max(1, int(round(sh_h * scale)))
        resized = cv2.resize(sh.image, (nw, nh), interpolation=cv2.INTER_AREA)
        canvas = np.full((H, W, 3), (62, 60, 58), dtype=np.uint8)
        x0 = (W - nw) // 2
        y0 = (H - nh) // 2
        canvas[y0 : y0 + nh, x0 : x0 + nw] = resized
        out_png = dst_dir / f"{board_id}.png"
        cv2.imwrite(str(out_png), cv2.cvtColor(canvas, cv2.COLOR_RGB2BGR))
        stills[board_id] = out_png
    return stills


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def build_fake_cam_js(run_id: str, initial_still: str, top_no_frame: bool) -> str:
    cfg = json.dumps({"run": run_id, "still": initial_still, "topNoFrame": top_no_frame})
    return f"""
(() => {{
  "use strict";
  if (window.__fakeCamInstalled) return;
  window.__fakeCamInstalled = true;
  const CFG = {cfg};
  const isTop = (() => {{ try {{ return window.self === window.top; }} catch (e) {{ return false; }} }})();
  const state = (window.__fakeCam = {{
    calls: 0,
    still: CFG.still,
    tracks: [],
    canvases: [],
    events: [],
    imgs: {{}},
    ready: {{}},
  }});

  function loadStill(name) {{
    if (state.imgs[name]) return state.ready[name];
    const img = new Image();
    const p = new Promise((resolve) => {{
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
    }});
    img.src = "/__stills/" + name + ".png";
    state.imgs[name] = img;
    state.ready[name] = p;
    return p;
  }}

  loadStill(state.still);
  window.__setStill = (name) => {{
    state.still = name;
    return loadStill(name);
  }};

  function pingServer() {{
    return new Promise((resolve) => {{
      const im = new Image();
      const done = () => resolve();
      im.onload = done;
      im.onerror = done;
      setTimeout(done, 300);
      im.src = "/__gum_ping?run=" + encodeURIComponent(CFG.run) +
        "&top=" + (isTop ? "1" : "0") +
        "&frame=" + encodeURIComponent(location.pathname) +
        "&r=" + Math.random();
    }});
  }}

  async function fakeGetUserMedia(constraints) {{
    state.calls += 1;
    state.events.push("gum:" + state.calls);
    await pingServer();

    if (CFG.topNoFrame && isTop) {{
      const blank = document.createElement("canvas");
      blank.width = 640;
      blank.height = 480;
      const bctx = blank.getContext("2d");
      bctx.fillStyle = "#141413";
      bctx.fillRect(0, 0, 640, 480);
      state.canvases.push(blank);
      const stream = blank.captureStream(20);
      for (const tr of stream.getTracks()) state.tracks.push(tr);
      window.__noFrameIds = window.__noFrameIds || {{}};
      window.__noFrameIds[stream.id] = true;
      return stream;
    }}

    await loadStill(state.still);
    const cv = document.createElement("canvas");
    cv.width = 1280;
    cv.height = 960;
    const ctx = cv.getContext("2d");
    state.canvases.push(cv);
    let tick = 0;
    const draw = () => {{
      const im = state.imgs[state.still];
      if (im && im.complete && im.naturalWidth > 0) {{
        ctx.drawImage(im, 0, 0, cv.width, cv.height);
      }} else {{
        ctx.fillStyle = "#3e3c3a";
        ctx.fillRect(0, 0, cv.width, cv.height);
      }}
      tick = (tick + 1) & 1;
      ctx.fillStyle = tick ? "rgb(62,60,58)" : "rgb(63,60,58)";
      ctx.fillRect(0, 0, 2, 2);
    }};
    draw();
    const stream = cv.captureStream(20);
    const timer = setInterval(() => {{
      const live = stream.getTracks().some((t) => t.readyState === "live");
      if (!live) {{
        clearInterval(timer);
        return;
      }}
      draw();
    }}, 50);
    for (const tr of stream.getTracks()) {{
      const origStop = tr.stop.bind(tr);
      tr.stop = () => {{
        clearInterval(timer);
        origStop();
      }};
      state.tracks.push(tr);
    }}
    return stream;
  }}

  for (const Proto of [
    typeof HTMLMediaElement !== "undefined" ? HTMLMediaElement.prototype : null,
    typeof HTMLVideoElement !== "undefined" ? HTMLVideoElement.prototype : null,
  ]) {{
    const desc = Proto && Object.getOwnPropertyDescriptor(Proto, "srcObject");
    if (desc && desc.set && desc.get) {{
      Object.defineProperty(Proto, "srcObject", {{
        configurable: true,
        get() {{ return this.__stalledStream || desc.get.call(this); }},
        set(val) {{
          let noFrame = false;
          try {{
            noFrame = !!(val && val.id && window.top && window.top.__noFrameIds && window.top.__noFrameIds[val.id]);
          }} catch (e) {{
            noFrame = false;
          }}
          state.events.push("srcObj:" + (val ? val.id : "null") + ":noFrame=" + noFrame);
          if (noFrame) {{
            this.__stalledStream = val;
            desc.set.call(this, null);
            return;
          }}
          delete this.__stalledStream;
          desc.set.call(this, val);
        }},
      }});
    }}
  }}
  if (typeof HTMLMediaElement !== "undefined") {{
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {{
      state.events.push("play:stalled=" + !!this.__stalledStream);
      if (this.__stalledStream) return new Promise(() => {{}});
      return origPlay.apply(this, arguments);
    }};
  }}

  document.addEventListener("securitypolicyviolation", (e) => {{
    (window.__cspv = window.__cspv || []).push(e.violatedDirective + " " + e.blockedURI);
  }});

  window.__fakeGumFn = fakeGetUserMedia;
  if (typeof MediaDevices !== "undefined" && MediaDevices.prototype) {{
    try {{
      Object.defineProperty(MediaDevices.prototype, "getUserMedia", {{
        configurable: true,
        writable: true,
        value: fakeGetUserMedia,
      }});
    }} catch (e) {{
      state.events.push("mdProtoErr:" + e);
    }}
  }}
  if (!navigator.mediaDevices) {{
    try {{
      Object.defineProperty(navigator, "mediaDevices", {{
        configurable: true,
        value: {{ getUserMedia: fakeGetUserMedia }},
      }});
    }} catch (e) {{
      state.events.push("navMdCreateErr:" + e);
    }}
  }} else {{
    try {{
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {{
        configurable: true,
        writable: true,
        value: fakeGetUserMedia,
      }});
    }} catch (e) {{
      state.events.push("navMdDefErr:" + e);
    }}
  }}
}})();
"""


HEAD_RE = re.compile(rb"(<head\b[^>]*>)", re.I)


class VisitServer:
    """Local 127.0.0.1 server injecting /__fake_cam.js into HTML responses so every frame in every engine runs it."""

    def __init__(self, root: Path, stills_dir: Path):
        self.root = root
        self.stills_dir = stills_dir
        self.lock = threading.Lock()
        self.gum_pings: dict[str, list[dict]] = {}
        self.run_id = "default"
        self.current_still = "hex6"
        self.top_no_frame = False
        self.port = free_port()
        parent = self

        class Handler(http.server.SimpleHTTPRequestHandler):
            def __init__(self, *a, **kw):
                super().__init__(*a, directory=str(parent.root), **kw)

            def log_message(self, *a):
                pass

            def end_headers(self):
                self.send_header("Cache-Control", "no-store")
                super().end_headers()

            def do_GET(self):
                try:
                    self._do_get()
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def _send_bytes(self, body: bytes, content_type: str):
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _do_get(self):
                parsed = urlparse(self.path)
                if parsed.path == "/__fake_cam.js":
                    with parent.lock:
                        js = build_fake_cam_js(parent.run_id, parent.current_still, parent.top_no_frame).encode("utf-8")
                    self._send_bytes(js, "text/javascript; charset=utf-8")
                    return
                if parsed.path == "/__gum_ping":
                    qs = parse_qs(parsed.query)
                    run = (qs.get("run") or ["default"])[0]
                    entry = {
                        "frame": (qs.get("frame") or [""])[0],
                        "top": (qs.get("top") or [""])[0] == "1",
                        "t": time.time(),
                    }
                    with parent.lock:
                        parent.gum_pings.setdefault(run, []).append(entry)
                    self._send_bytes(GIF_1X1, "image/gif")
                    return
                if parsed.path.startswith("/__stills/"):
                    name = Path(parsed.path).name
                    f = parent.stills_dir / name
                    if f.is_file():
                        self._send_bytes(f.read_bytes(), "image/png")
                        return
                if parsed.path == "/__not_visit.html":
                    self._send_bytes(NOT_VISIT_HTML, "text/html; charset=utf-8")
                    return
                # Inject <script src="/__fake_cam.js"></script> right after <head> on served HTML files
                # (except sw.js / assets), so subframes in WebKit/Firefox/Chromium always install the fake camera first.
                local = Path(self.translate_path(self.path))
                if local.is_dir():
                    idx = local / "index.html"
                    if idx.is_file():
                        local = idx
                if local.is_file() and local.suffix.lower() == ".html":
                    raw = local.read_bytes()
                    patched = HEAD_RE.sub(rb'\1<script src="/__fake_cam.js"></script>', raw, count=1)
                    self._send_bytes(patched, "text/html; charset=utf-8")
                    return
                super().do_GET()

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def configure(self, run_id: str, still: str = "hex6", top_no_frame: bool = False):
        with self.lock:
            self.run_id = run_id
            self.current_still = still
            self.top_no_frame = top_no_frame

    def set_still(self, still: str):
        with self.lock:
            self.current_still = still

    def count(self, run: str) -> int:
        with self.lock:
            return len(self.gum_pings.get(run, []))

    def pings(self, run: str) -> list[dict]:
        with self.lock:
            return list(self.gum_pings.get(run, []))

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


def new_phone_context(browser, engine: str, base: str, width: int = 390, height: int = 844, with_ticket: bool = False):
    kw: dict = {
        "viewport": {"width": width, "height": height},
        "has_touch": True,
        "device_scale_factor": 2,
        "service_workers": "allow" if engine == "chromium" else "block",
    }
    if engine != "firefox":
        kw["is_mobile"] = True
    ctx = browser.new_context(**kw)
    sink = {"google": [], "external": [], "errors": []}

    def handle_google(route):
        sink["google"].append(route.request.url)
        hdr = {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "*",
            "content-type": "application/json",
        }
        if route.request.method == "OPTIONS":
            route.fulfill(status=204, headers=hdr)
        else:
            route.fulfill(status=200, headers=hdr, body='{"status":"ok"}')

    def handle_any(route):
        u = route.request.url
        if u.startswith(base) or u.startswith("data:") or u.startswith("blob:"):
            route.continue_()
        elif u.startswith("https://script.google.com/"):
            handle_google(route)
        else:
            sink["external"].append(u)
            route.abort()

    ctx.route("**/*", handle_any)
    if with_ticket:
        ctx.add_init_script(
            f"try {{ localStorage.setItem('fc-contest', {json.dumps(json.dumps(TICKET))}); }} catch (e) {{}}"
        )
    return ctx, sink


def visit_frame(page):
    el = page.query_selector("#visit-frame")
    f = el.content_frame() if el else None
    if not f or f.url in ("", "about:blank"):
        return None
    return f


def switch_still(srv: VisitServer, page, still_name: str):
    srv.set_still(still_name)
    for f in page.frames:
        try:
            f.evaluate("(n) => window.__setStill && window.__setStill(n)", still_name)
        except Exception:
            pass


def wait_lab_locked(page, expected_lab: str, via_play: bool, timeout_s: float = 20.0):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        tgt = visit_frame(page) if via_play else page
        if tgt and f"/{expected_lab}/" in tgt.url:
            try:
                st = tgt.evaluate("document.body && document.body.dataset.fcCamera")
                if st == "locked":
                    return tgt, round(time.time() - t0, 2)
            except Exception:
                pass
        page.wait_for_timeout(100)
    return None, round(time.time() - t0, 2)


def all_track_states(page) -> list[str]:
    states: list[str] = []
    for f in page.frames:
        try:
            st = f.evaluate("window.__fakeCam ? window.__fakeCam.tracks.map(t => t.readyState) : []")
            states.extend(st)
        except Exception:
            pass
    return states


def collect_csp(page) -> list[str]:
    out: list[str] = []
    for f in page.frames:
        try:
            out.extend(f.evaluate("window.__cspv || []"))
        except Exception:
            pass
    return out


def run_visit_flow(browser, engine: str, srv: VisitServer, run_id: str, via_play: bool) -> dict:
    srv.configure(run_id, still="hex6", top_no_frame=False)
    ctx, sink = new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=True)
    page = ctx.new_page()
    page.on("pageerror", lambda e: sink["errors"].append(str(e)))
    try:
        page.goto(f"{srv.base}/camera/?board=hex6", wait_until="load", timeout=20000)
        if via_play:
            page.wait_for_url(lambda u: "/play/" in u, timeout=10000)
        else:
            page.wait_for_url(lambda u: "/hex-lab/" in u, timeout=10000)

        f_hex, t_hex = wait_lab_locked(page, "hex-lab", via_play)
        top_after_hex = urlparse(page.url).path + ("?" + urlparse(page.url).query if urlparse(page.url).query else "")

        # Switch still to 20 x 20 square sheet -> contest.js onSheet moves to square-lab.
        switch_still(srv, page, "sq20")
        f_sq, t_sq = wait_lab_locked(page, "square-lab", via_play)

        # Switch still to side-13 triangle sheet -> moves to triangle-lab (played on its side-8 board, 384 cells).
        switch_still(srv, page, "tri13")
        f_tri, t_tri = wait_lab_locked(page, "triangle-lab", via_play)
        tri_info = None
        if f_tri:
            t_wait = time.time()
            while time.time() - t_wait < 6.0:
                tri_info = f_tri.evaluate(
                    "() => typeof state === 'object' && state.boardCells ? "
                    "{ cells: state.boardCells.length, pieces: state.placedPieces.length, area: state.area } : null"
                )
                if tri_info and tri_info["pieces"] > 0:
                    break
                page.wait_for_timeout(150)

        csp = collect_csp(page)
        top_end = urlparse(page.url).path + ("?" + urlparse(page.url).query if urlparse(page.url).query else "")
    finally:
        ctx.close()

    gum_calls = srv.count(run_id)
    return {
        "gumCalls": gum_calls,
        "topAfterHex": top_after_hex,
        "topEnd": top_end,
        "hexLocked": f_hex is not None,
        "sqLocked": f_sq is not None,
        "triLocked": f_tri is not None,
        "times": {"hex": t_hex, "sq": t_sq, "tri": t_tri},
        "triBoard": tri_info,
        "external": sink["external"],
        "errors": sink["errors"],
        "csp": csp,
    }


def run_fallback_check(browser, engine: str, srv: VisitServer, run_id: str) -> dict:
    srv.configure(run_id, still="hex6", top_no_frame=True)
    ctx, sink = new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=False)
    page = ctx.new_page()
    page.on("pageerror", lambda e: sink["errors"].append(str(e)))
    try:
        t0 = time.time()
        page.goto(f"{srv.base}/play/?board=hex6", wait_until="load", timeout=20000)
        f_hex, _ = wait_lab_locked(page, "hex-lab", via_play=True, timeout_s=6.0)
        elapsed = round(time.time() - t0, 2)
        csp = collect_csp(page)
    finally:
        ctx.close()
    pings = srv.pings(run_id)
    return {
        "locked": f_hex is not None,
        "elapsed": elapsed,
        "gumCalls": len(pings),
        "topCalls": sum(1 for p in pings if p["top"]),
        "childCalls": sum(1 for p in pings if not p["top"]),
        "errors": sink["errors"],
        "external": sink["external"],
        "csp": csp,
    }


def run_privacy_checks(browser, engine: str, srv: VisitServer) -> dict:
    run_off = f"{engine}-priv-off"
    srv.configure(run_off, still="hex6", top_no_frame=False)
    ctx_off, sink_off = new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=False)
    p_off = ctx_off.new_page()
    p_off.on("pageerror", lambda e: sink_off["errors"].append(str(e)))
    try:
        p_off.goto(f"{srv.base}/camera/?board=hex6", wait_until="load", timeout=20000)
        f_hex, _ = wait_lab_locked(p_off, "hex-lab", via_play=True)
        before_off = all_track_states(p_off)
        if f_hex:
            f_hex.locator("#camera-chip").click()
        p_off.wait_for_timeout(150)
        after_off = all_track_states(p_off)
    finally:
        ctx_off.close()

    run_vis = f"{engine}-priv-vis"
    srv.configure(run_vis, still="hex6", top_no_frame=False)
    ctx1, sink1 = new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=False)
    p1 = ctx1.new_page()
    p1.on("pageerror", lambda e: sink1["errors"].append(str(e)))
    try:
        p1.goto(f"{srv.base}/camera/?board=hex6", wait_until="load", timeout=20000)
        wait_lab_locked(p1, "hex-lab", via_play=True)
        before_hide = all_track_states(p1)
        p1.evaluate(
            """() => {
              Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
              Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
              document.dispatchEvent(new Event('visibilitychange'));
            }"""
        )
        p1.wait_for_timeout(150)
        after_hide = all_track_states(p1)
    finally:
        ctx1.close()

    run_cont = f"{engine}-priv-cont"
    srv.configure(run_cont, still="sq20", top_no_frame=False)
    ctx2, sink2 = new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=False)
    p2 = ctx2.new_page()
    p2.clock.install()
    p2.on("pageerror", lambda e: sink2["errors"].append(str(e)))
    try:
        p2.goto(f"{srv.base}/play/?board=sq20", wait_until="load", timeout=20000)
        wait_lab_locked(p2, "square-lab", via_play=True)
        p2.evaluate("document.getElementById('visit-frame').src = '../camera/?board=sq20&stay&start'")
        t0 = time.time()
        cont_ready = False
        while time.time() - t0 < 20.0:
            fc = visit_frame(p2)
            if fc and "/camera/" in fc.url:
                try:
                    if fc.evaluate("document.body && document.body.dataset.fcContinue === '1'"):
                        cont_ready = True
                        break
                except Exception:
                    pass
            p2.wait_for_timeout(150)
        if cont_ready:
            fc = visit_frame(p2)
            fc.locator("#continueBtn").click()
            t1 = time.time()
            while time.time() - t1 < 15.0:
                fc2 = visit_frame(p2)
                if fc2 and "/square-lab/" in fc2.url:
                    break
                p2.wait_for_timeout(100)
            p2.wait_for_timeout(500)
        states_at_1s = all_track_states(p2)
        fc_digital = visit_frame(p2)
        cam_on_digital = fc_digital.evaluate("document.body && document.body.dataset.fcCamera || ''") if fc_digital else ""
        p2.clock.fast_forward(61000)
        p2.wait_for_timeout(150)
        states_at_61s = all_track_states(p2)
    finally:
        ctx2.close()

    return {
        "beforeOff": before_off,
        "afterOff": after_off,
        "beforeHide": before_hide,
        "afterHide": after_hide,
        "continueReady": cont_ready,
        "digitalCameraState": cam_on_digital,
        "at1s": states_at_1s,
        "at61s": states_at_61s,
        "continueGumCalls": srv.count(run_cont),
        "errors": sink_off["errors"] + sink1["errors"] + sink2["errors"],
        "external": sink_off["external"] + sink1["external"] + sink2["external"],
    }


def run_refusal_check(browser, engine: str, srv: VisitServer) -> dict:
    run_lab = f"{engine}-refuse-lab"
    srv.configure(run_lab, still="hex6", top_no_frame=False)
    ctx, sink = new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=False)
    page = ctx.new_page()
    page.on("pageerror", lambda e: sink["errors"].append(str(e)))
    try:
        page.goto(f"{srv.base}/__not_visit.html?src=/hex-lab/index.html%23camera", wait_until="load", timeout=20000)
        page.wait_for_timeout(1500)
        el = page.query_selector("#f")
        fr = el.content_frame() if el else None
        lab_info = fr.evaluate(
            """() => ({
              supported: !!(window.FenceInboard && window.FenceInboard.supported()),
              chipHidden: document.getElementById('camera-chip') ? document.getElementById('camera-chip').hidden : null,
              inboardCount: document.querySelectorAll('.fc-inboard').length,
            })"""
        ) if fr else None
        lab_gum = srv.count(run_lab)

        run_cam = f"{engine}-refuse-cam"
        srv.configure(run_cam, still="hex6", top_no_frame=False)
        ctx2, sink2 = new_phone_context(browser, engine, srv.base, 390, 844, with_ticket=False)
        page2 = ctx2.new_page()
        page2.on("pageerror", lambda e: sink2["errors"].append(str(e)))
        page2.goto(f"{srv.base}/__not_visit.html?src=/camera/%3Fboard%3Dhex6%26stay%26start", wait_until="load", timeout=20000)
        page2.wait_for_timeout(1500)
        el2 = page2.query_selector("#f")
        fr2 = el2.content_frame() if el2 else None
        cam_info = fr2.evaluate(
            """() => ({
              fcFramed: document.body ? document.body.dataset.fcFramed : null,
              startHidden: document.getElementById('startBtn') ? document.getElementById('startBtn').hidden : null,
            })"""
        ) if fr2 else None
        cam_gum = srv.count(run_cam)
        ctx2.close()

        run_unk = f"{engine}-refuse-unk"
        srv.configure(run_unk, still="hex6", top_no_frame=False)
        page.goto(f"{srv.base}/play/?board=not_a_board", wait_until="load", timeout=20000)
        t_u = time.time()
        while time.time() - t_u < 5.0 and "/play/" in page.url:
            page.wait_for_timeout(80)
        unk_path = urlparse(page.url).path
        unk_gum = srv.count(run_unk)

        run_nest = f"{engine}-refuse-nest"
        srv.configure(run_nest, still="sq20", top_no_frame=False)
        page.goto(f"{srv.base}/play/?board=hex6", wait_until="load", timeout=20000)
        page.evaluate("document.getElementById('visit-frame').src = '../play/?board=sq20'")
        f_nest, _ = wait_lab_locked(page, "square-lab", via_play=True, timeout_s=10.0)
        nest_inner = urlparse(f_nest.url).path if f_nest else ""
        nest_frames = len(page.frames)
    finally:
        ctx.close()

    return {
        "labGum": lab_gum,
        "labInfo": lab_info,
        "camGum": cam_gum,
        "camInfo": cam_info,
        "unkPath": unk_path,
        "unkGum": unk_gum,
        "nestInner": nest_inner,
        "nestFrames": nest_frames,
        "errors": sink["errors"] + sink2["errors"],
    }


LAYOUT_OUTER_JS = """() => {
  const se = document.scrollingElement;
  const vw = window.innerWidth, vh = window.innerHeight;
  const fr = document.getElementById('visit-frame');
  const r = fr ? fr.getBoundingClientRect() : null;
  const hs = getComputedStyle(document.documentElement);
  const bs = getComputedStyle(document.body);
  return {
    vw, vh,
    scrollW: se.scrollWidth,
    scrollH: se.scrollHeight,
    htmlOverflow: hs.overflow,
    bodyOverflow: bs.overflow,
    frameRect: r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null,
  };
}"""

LAYOUT_INNER_JS = """() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const se = document.scrollingElement;
  const tb = document.querySelector('.toolbar, .game-toolbar');
  const bb = document.querySelector('.boardbar');
  const cam = document.querySelector('#camera-chip, #camera-toggle');
  const box = (el) => {
    if (!el || el.hidden) return null;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || r.width <= 0 || r.height <= 0) return null;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom),
      width: round(r.width), height: round(r.height),
      inside: r.left >= -0.5 && r.top >= -0.5 && r.right <= vw + 0.5 && r.bottom <= vh + 0.5,
      reachable: !!(hit && (hit === el || el.contains(hit))),
    };
  };
  function round(v) { return Math.round(v * 100) / 100; }
  return {
    vw, vh,
    scrollW: se.scrollWidth,
    toolbar: box(tb),
    boardbar: box(bb),
    cameraChip: box(cam),
  };
}"""


def run_layout_checks(browser, engine: str, srv: VisitServer) -> list[dict]:
    results = []
    for w, h in ((390, 844), (375, 553)):
        for board, lab_name in (("hex6", "hex-lab"), ("sq20", "square-lab"), ("tri8", "triangle-lab")):
            run_id = f"{engine}-layout-{board}-{w}x{h}"
            srv.configure(run_id, still=board, top_no_frame=False)
            ctx, sink = new_phone_context(browser, engine, srv.base, w, h, with_ticket=False)
            page = ctx.new_page()
            page.on("pageerror", lambda e: sink["errors"].append(str(e)))
            try:
                page.goto(f"{srv.base}/play/?board={board}", wait_until="load", timeout=20000)
                fr, _ = wait_lab_locked(page, lab_name, via_play=True)
                page.wait_for_timeout(300)
                outer = page.evaluate(LAYOUT_OUTER_JS)
                inner = fr.evaluate(LAYOUT_INNER_JS) if fr else None
                csp = collect_csp(page)
                shot = SHOTS_DIR / f"visit_{engine}_{lab_name}_{w}x{h}.png"
                page.screenshot(path=str(shot))
            finally:
                ctx.close()
            outer_ok = bool(
                outer
                and outer["scrollW"] <= w
                and outer["scrollH"] <= h
                and outer["htmlOverflow"] == "hidden"
                and outer["bodyOverflow"] == "hidden"
                and outer["frameRect"]
                and abs(outer["frameRect"]["width"] - w) <= 1
                and abs(outer["frameRect"]["height"] - h) <= 1
            )
            inner_ok = bool(
                inner
                and inner["scrollW"] <= w + 1
                and inner["toolbar"]
                and inner["toolbar"]["inside"]
                and inner["boardbar"]
                and inner["boardbar"]["inside"]
                and inner["cameraChip"]
                and inner["cameraChip"]["inside"]
                and inner["cameraChip"]["reachable"]
            )
            results.append(
                {
                    "engine": engine,
                    "size": f"{w}x{h}",
                    "lab": lab_name,
                    "outerOk": outer_ok,
                    "innerOk": inner_ok,
                    "outer": outer,
                    "inner": inner,
                    "shot": str(shot),
                    "errors": sink["errors"],
                    "csp": csp,
                    "pass": outer_ok and inner_ok and not sink["errors"] and not csp,
                }
            )
    return results


def make_patched_no_play_copy(src_repo: Path, dst_repo: Path):
    shutil.copytree(src_repo, dst_repo, ignore=shutil.ignore_patterns(".git", "node_modules", "archive"))
    fwd = dst_repo / "camera" / "forward.js"
    text = fwd.read_text(encoding="utf-8")
    patched = text.replace("const VIA_PLAY = true;", "const VIA_PLAY = false;", 1)
    if patched == text:
        raise RuntimeError("Could not patch VIA_PLAY = true -> false in camera/forward.js")
    fwd.write_text(patched, encoding="utf-8")


def main() -> int:
    env_engine = os.environ.get("ENGINE", "").strip()
    engines = [env_engine] if env_engine else ["chromium", "webkit", "firefox"]

    tmp_root = Path(tempfile.mkdtemp(prefix="fc-visit-"))
    stills_dir = tmp_root / "stills"
    stills_dir.mkdir(parents=True, exist_ok=True)
    patched_repo = tmp_root / "no-play-repo"

    print(f"visit_check: rendering sheet stills via camera-tests/lib/render.py into {stills_dir}", flush=True)
    build_sheet_stills(stills_dir)
    make_patched_no_play_copy(REPO, patched_repo)

    srv_play = VisitServer(REPO, stills_dir)
    srv_direct = VisitServer(patched_repo, stills_dir)

    failures: list[str] = []
    summary_counts: dict[str, dict] = {}

    def check(cond: bool, msg: str):
        print(("  ok   " if cond else "  FAIL ") + msg, flush=True)
        if not cond:
            failures.append(msg)

    try:
        with sync_playwright() as pw:
            for eng in engines:
                print(f"\n=== Engine: {eng} ===", flush=True)
                launcher = getattr(pw, eng)
                launch_args = ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] if eng == "chromium" else []
                browser = launcher.launch(args=launch_args)
                try:
                    # 1. Full visit WITH play/ (VIA_PLAY = true)
                    v_on = run_visit_flow(browser, eng, srv_play, f"{eng}-visit-on", via_play=True)
                    tri_b = v_on["triBoard"] or {}
                    check(
                        v_on["topAfterHex"] == "/play/?board=hex6" and v_on["topEnd"] == "/play/?board=hex6",
                        f"{eng} [1] QR camera/?board=hex6 stays on /play/?board=hex6 ({v_on['topEnd']})",
                    )
                    check(
                        v_on["hexLocked"] and v_on["sqLocked"] and v_on["triLocked"],
                        f"{eng} [1] frames lock in order hex-lab -> square-lab -> triangle-lab ({v_on['times']})",
                    )
                    check(
                        tri_b.get("cells") == 384 and (tri_b.get("pieces") or 0) > 0 and (tri_b.get("area") or 0) > 0,
                        f"{eng} [1] triangle-lab reads tri13 on its side-8 board (384 cells): {tri_b}",
                    )
                    check(
                        v_on["gumCalls"] == 1,
                        f"{eng} [1] getUserMedia calls across full visit with play/: {v_on['gumCalls']} (want 1)",
                    )
                    check(
                        not v_on["external"] and not v_on["errors"] and not v_on["csp"],
                        f"{eng} [1] clean network/console/CSP (ext={v_on['external']}, err={v_on['errors']}, csp={v_on['csp']})",
                    )

                    # 1b. Negative control WITHOUT play/ (patched copy VIA_PLAY = false)
                    v_off = run_visit_flow(browser, eng, srv_direct, f"{eng}-visit-off", via_play=False)
                    check(
                        v_off["hexLocked"] and v_off["sqLocked"] and v_off["triLocked"] and v_off["gumCalls"] >= 3,
                        f"{eng} [1-ctrl] VIA_PLAY = false negative control getUserMedia calls: {v_off['gumCalls']} "
                        f"(want >= 3, locked={[v_off['hexLocked'], v_off['sqLocked'], v_off['triLocked']]})",
                    )
                    summary_counts[eng] = {"with_play": v_on["gumCalls"], "without_play": v_off["gumCalls"]}

                    # 2. Fallback: visit stream gives no frame -> lab takes its own stream within ~3 s and locks
                    fb = run_fallback_check(browser, eng, srv_play, f"{eng}-fallback")
                    check(
                        fb["locked"] and 1.8 <= fb["elapsed"] <= 5.0 and fb["topCalls"] == 1 and fb["childCalls"] == 1,
                        f"{eng} [2] no-frame fallback locked={fb['locked']} in {fb['elapsed']}s "
                        f"(top={fb['topCalls']}, lab={fb['childCalls']})",
                    )
                    check(
                        not fb["errors"] and not fb["external"] and not fb["csp"],
                        f"{eng} [2] fallback clean (err={fb['errors']}, csp={fb['csp']})",
                    )

                    # 3. Privacy: explicit camera-off, visibilitychange, and Continue digital board after 61 s
                    pr = run_privacy_checks(browser, eng, srv_play)
                    check(
                        len(pr["beforeOff"]) >= 1
                        and all(s == "live" for s in pr["beforeOff"])
                        and len(pr["afterOff"]) >= 1
                        and all(s == "ended" for s in pr["afterOff"]),
                        f"{eng} [3a] visitor camera-off button stops tracks immediately: {pr['beforeOff']} -> {pr['afterOff']}",
                    )
                    check(
                        len(pr["beforeHide"]) >= 1
                        and all(s == "live" for s in pr["beforeHide"])
                        and len(pr["afterHide"]) >= 1
                        and all(s == "ended" for s in pr["afterHide"]),
                        f"{eng} [3b] visibilitychange stops tracks: {pr['beforeHide']} -> {pr['afterHide']}",
                    )
                    check(
                        pr["continueReady"]
                        and pr["continueGumCalls"] == 1
                        and len(pr["at1s"]) >= 1
                        and all(s == "live" for s in pr["at1s"])
                        and all(s == "ended" for s in pr["at61s"]),
                        f"{eng} [3c] Continue digital board stops tracks at 61 s: "
                        f"1s={pr['at1s']} -> 61s={pr['at61s']} (gum={pr['continueGumCalls']})",
                    )
                    check(
                        not pr["errors"] and not pr["external"],
                        f"{eng} [3] privacy checks clean (err={pr['errors']}, ext={pr['external']})",
                    )

                    # 4. Refusal & guards: non-visit frame refused, unknown board -> root, play/ never nests
                    rf = run_refusal_check(browser, eng, srv_play)
                    li = rf["labInfo"] or {}
                    ci = rf["camInfo"] or {}
                    check(
                        rf["labGum"] == 0
                        and li.get("supported") is False
                        and li.get("chipHidden") is True
                        and li.get("inboardCount") == 0,
                        f"{eng} [4a] non-visit same-origin frame refuses lab camera: gum={rf['labGum']}, {li}",
                    )
                    check(
                        rf["camGum"] == 0 and ci.get("fcFramed") == "1" and ci.get("startHidden") is True,
                        f"{eng} [4b] non-visit same-origin frame refuses camera/ page: gum={rf['camGum']}, {ci}",
                    )
                    check(
                        rf["unkPath"] in ("/", "/index.html")
                        and rf["unkGum"] == 0
                        and "/square-lab/" in rf["nestInner"]
                        and rf["nestFrames"] == 2,
                        f"{eng} [4c] unknown board -> {rf['unkPath']} (gum={rf['unkGum']}); nested play/ -> {rf['nestInner']} (frames={rf['nestFrames']})",
                    )

                    # 5. Layout in the frame (WebKit and Chromium at 390x844 and 375x553)
                    if eng in ("chromium", "webkit"):
                        lay = run_layout_checks(browser, eng, srv_play)
                        for item in lay:
                            check(
                                item["pass"],
                                f"{eng} [5] layout {item['lab']} {item['size']}: "
                                f"outerOk={item['outerOk']} innerOk={item['innerOk']} err={item['errors']} csp={item['csp']} -> {Path(item['shot']).name}",
                            )
                finally:
                    browser.close()
    finally:
        srv_play.close()
        srv_direct.close()
        shutil.rmtree(tmp_root, ignore_errors=True)

    print(
        f"\nvisit_check summary: getUserMedia counts = {json.dumps(summary_counts)}; "
        f"{'all checks pass' if not failures else f'{len(failures)} failed'}",
        flush=True,
    )
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
