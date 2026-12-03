#!/usr/bin/env python3
"""Synthetic browser check for unexplained ('stray') piece guidance.

Usage (under verrou.py):
  ~/anaconda3/bin/python3 test/stray_check.py

Tests both:
  - stray scene: sq9 fence where the 4-cell 'i' piece at (2..5, 2) is shifted
    half a cell upward (dy = -0.5), straddling cells 2,1..5,1 and 2,2..5,2 ->
    camera/?board=sq9&stay sets html[data-stray] within 2.0 s to those exact
    8 sorted cell keys ("2,1 2,2 3,1 3,2 4,1 4,2 5,1 5,2"), shows cam.s.stray
    in #status, and keeps area 0;
  - straight control: the same sq9 scene with all three pieces straight on
    their cells -> reaches verdict "fence" (area 2) with html[data-stray] == "";
  - inboard live-region check: square-lab/#camera (which passes announce: false)
    writes cam.s.stray to #game-status while adding no visible text.

Runs in Chromium, WebKit, and Firefox at 390x844 and 1280x800. Outside Chromium,
replaces navigator.mediaDevices.getUserMedia in an init script with an offscreen
canvas drawing the still every 50 ms and returning canvas.captureStream(20).
All generated images/clips stay in a temporary directory outside the repository.
"""
from __future__ import annotations

import functools
import http.server
import json
import math
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import cv2
import numpy as np
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ARUCO_DICT = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_1000)

EXPECTED_STRAY_KEYS = "2,1 2,2 3,1 3,2 4,1 4,2 5,1 5,2"
VIEWPORTS = [
    ("390x844", 390, 844, True),
    ("1280x800", 1280, 800, False),
]
ENGINES = ["chromium", "webkit", "firefox"]


def load_board_geometry(board_id: str) -> dict:
    js = f"""
      const B = require({json.dumps(str(ROOT / "camera/boards.js"))});
      const C = require({json.dumps(str(ROOT / "camera/core.js"))});
      const g = B.geometry({json.dumps(board_id)});
      process.stdout.write(JSON.stringify({{
        extent: g.extent,
        markerSize: g.markerSize,
        cells: g.board.cells,
        markers: g.markers,
        inks: C.inkColours({json.dumps(board_id)}),
      }}));
    """
    return json.loads(subprocess.check_output(["node", "-e", js], text=True))


def hex_to_bgr(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return (int(h[4:6], 16), int(h[2:4], 16), int(h[0:2], 16))


def build_scene_png(geo: dict, out_png: Path, shift_i: tuple[float, float, float]) -> None:
    ext = geo["extent"]
    msize = geo["markerSize"] or 1.25
    margin = 0.9 * msize
    ppu = 56.0
    wu = ext["maxX"] - ext["minX"] + 2 * margin
    hu = ext["maxY"] - ext["minY"] + 2 * margin
    W = int(math.ceil(wu * ppu))
    H = int(math.ceil(hu * ppu))
    A = np.array(
        [[ppu, 0.0, (margin - ext["minX"]) * ppu], [0.0, ppu, (margin - ext["minY"]) * ppu], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    sheet = np.full((H, W, 3), (244, 249, 250), dtype=np.uint8)
    cells = {c["key"]: c for c in geo["cells"]}
    lw = max(1, int(round(0.03 * ppu)))
    for c in geo["cells"]:
        pts = np.array([[v["x"], v["y"], 1.0] for v in c["vertices"]]) @ A.T
        p = np.round(pts[:, :2] * 16).astype(np.int32).reshape(-1, 1, 2)
        cv2.polylines(sheet, [p], True, (190, 190, 190), lw, lineType=cv2.LINE_AA, shift=4)
    for corner in ("tl", "tr", "br", "bl"):
        mk = geo["markers"][corner]
        m_img = cv2.aruco.generateImageMarker(ARUCO_DICT, int(mk["id"]), 240, borderBits=1)
        src = np.float32([[0, 0], [240, 0], [240, 240], [0, 240]])
        dst_w = np.array([[p["x"], p["y"], 1.0] for p in mk["corners"]]) @ A.T
        Hm = cv2.getPerspectiveTransform(src, dst_w[:, :2].astype(np.float32))
        warped = cv2.warpPerspective(m_img, Hm, (W, H), flags=cv2.INTER_LINEAR, borderValue=255)
        mask = cv2.warpPerspective(np.full_like(m_img, 255), Hm, (W, H), flags=cv2.INTER_LINEAR, borderValue=0)
        a = (mask.astype(np.float32) / 255.0)[..., None]
        sheet[:] = (sheet * (1 - a) + np.repeat(warped[..., None], 3, axis=2).astype(np.float32) * a).astype(np.uint8)

    inks = geo["inks"]
    # Straight 'l' and 'o' pieces:
    for keys, color_hex in [
        (["3,4", "4,4", "5,4", "5,3"], inks[1]),
        (["1,3", "2,3", "1,4", "2,4"], inks[3]),
    ]:
        bgr = hex_to_bgr(color_hex)
        for k in keys:
            pts = np.array([[v["x"], v["y"], 1.0] for v in cells[k]["vertices"]]) @ A.T
            p = np.round(pts[:, :2] * 16).astype(np.int32).reshape(-1, 1, 2)
            cv2.fillPoly(sheet, [p], bgr, lineType=cv2.LINE_AA, shift=4)

    # 'i' piece at (2..5, 2), optionally shifted or rotated:
    polys = [np.array([[v["x"], v["y"]] for v in cells[k]["vertices"]]) for k in ["2,2", "3,2", "4,2", "5,2"]]
    cx, cy = np.vstack(polys).mean(axis=0)
    dx, dy, deg = shift_i
    th = math.radians(deg)
    R = np.array([[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]])
    bgr_i = hex_to_bgr(inks[0])
    for poly in polys:
        q = (poly - [cx, cy]) @ R.T + [cx + dx, cy + dy]
        pts = np.hstack([q, np.ones((len(q), 1))]) @ A.T
        p = np.round(pts[:, :2] * 16).astype(np.int32).reshape(-1, 1, 2)
        cv2.fillPoly(sheet, [p], bgr_i, lineType=cv2.LINE_AA, shift=4)

    frame = np.full((800, 1280, 3), (38, 40, 44), dtype=np.uint8)
    sh, sw = sheet.shape[:2]
    scale = 680.0 / max(sh, sw)
    nw, nh = int(round(sw * scale)), int(round(sh * scale))
    ox, oy = (1280 - nw) // 2, (800 - nh) // 2
    frame[oy : oy + nh, ox : ox + nw] = cv2.resize(sheet, (nw, nh), interpolation=cv2.INTER_AREA)
    cv2.imwrite(str(out_png), frame)


def build_y4m(png_path: Path, y4m_path: Path) -> None:
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-loglevel",
            "error",
            "-y",
            "-loop",
            "1",
            "-i",
            str(png_path),
            "-t",
            "3",
            "-r",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "yuv4mpegpipe",
            str(y4m_path),
        ],
        stdin=subprocess.DEVNULL,
        check=True,
    )


def capture_stream_init_script(still_data_url: str) -> str:
    return f"""
    (() => {{
      const STILL_URL = {json.dumps(still_data_url)};
      const makeStream = () => new Promise((resolve, reject) => {{
        const img = new Image();
        img.onload = () => {{
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth || 1280;
          canvas.height = img.naturalHeight || 800;
          const ctx = canvas.getContext("2d");
          let tick = 0;
          const draw = () => {{
            ctx.drawImage(img, 0, 0);
            // Toggle 1 corner background pixel by 1 level so every engine marks the canvas dirty.
            ctx.fillStyle = (tick++ & 1) ? "rgb(38,40,44)" : "rgb(39,40,44)";
            ctx.fillRect(0, 0, 1, 1);
          }};
          draw();
          const stream = canvas.captureStream ? canvas.captureStream(20) : canvas.mozCaptureStream(20);
          const track = stream.getVideoTracks()[0];
          const timer = setInterval(() => {{
            if (track && track.readyState === "ended") {{
              clearInterval(timer);
              return;
            }}
            draw();
            if (track && typeof track.requestFrame === "function") {{
              try {{ track.requestFrame(); }} catch (e) {{}}
            }}
          }}, 50);
          if (track) {{
            const origStop = track.stop.bind(track);
            track.stop = () => {{
              clearInterval(timer);
              return origStop();
            }};
          }}
          resolve(stream);
        }};
        img.onerror = () => reject(new Error("still load failed"));
        img.src = STILL_URL;
      }});
      const fakeDevices = async () => [{{
        kind: "videoinput",
        deviceId: "fake-rear",
        groupId: "fake",
        label: "Back Camera",
        getCapabilities: () => ({{ facingMode: ["environment"] }}),
      }}];
      if (!navigator.mediaDevices) {{
        Object.defineProperty(navigator, "mediaDevices", {{
          configurable: true,
          value: {{ getUserMedia: makeStream, enumerateDevices: fakeDevices, addEventListener() {{}} }},
        }});
      }} else {{
        navigator.mediaDevices.getUserMedia = makeStream;
        navigator.mediaDevices.enumerateDevices = fakeDevices;
      }}
    }})();
    """


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


def start_server(directory: Path):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    handler = functools.partial(QuietHandler, directory=str(directory))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    th = threading.Thread(target=httpd.serve_forever, daemon=True)
    th.start()
    return httpd, f"http://127.0.0.1:{port}"


def png_to_data_url(path: Path) -> str:
    import base64

    return "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def context_kwargs(engine: str, w: int, h: int, mobile: bool) -> dict:
    kw: dict = {"viewport": {"width": w, "height": h}}
    if engine == "chromium":
        kw["permissions"] = ["camera"]
    if mobile and engine != "firefox":
        kw["is_mobile"] = True
        kw["has_touch"] = True
    return kw


def run_camera_page_case(pw, base: str, engine: str, vp_label: str, w: int, h: int, mobile: bool, y4m: Path, data_url: str, mode: str) -> tuple[bool, str]:
    launch_args = []
    if engine == "chromium":
        launch_args = [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            f"--use-file-for-fake-video-capture={y4m}",
        ]
    browser = getattr(pw, engine).launch(headless=True, args=launch_args)
    errors: list[str] = []
    try:
        ctx = browser.new_context(**context_kwargs(engine, w, h, mobile))
        if engine != "chromium":
            ctx.add_init_script(capture_stream_init_script(data_url))
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"{base}/camera/?board=sq9&stay", wait_until="load")
        page.locator("#startBtn").click()
        page.wait_for_function("() => document.body.dataset.fcState === 'live'", timeout=10000)
        # Measure from the first frame where the board homography is read (fcMarkers >= 2)
        page.wait_for_function("() => Number(document.body.dataset.fcMarkers || '0') >= 2", timeout=8000)
        t_marks = time.monotonic()

        if mode == "stray":
            stray_at = None
            got = None
            while time.monotonic() - t_marks < 3.5:
                got = page.evaluate(
                    """() => ({
                      stray: document.documentElement.dataset.stray || "",
                      fcStatus: document.body.dataset.fcStatus || "",
                      fcArea: document.body.dataset.fcArea || "",
                      statusText: document.getElementById("status").textContent || "",
                      wantText: window.i18n ? window.i18n.t("cam.s.stray") : "",
                    })"""
                )
                if got["stray"]:
                    stray_at = time.monotonic() - t_marks
                    break
                page.wait_for_timeout(40)
            ctx.close()
            ok = (
                stray_at is not None
                and stray_at <= 2.0
                and got is not None
                and got["stray"] == EXPECTED_STRAY_KEYS
                and got["fcStatus"] == "stray"
                and got["fcArea"] == "0"
                and got["statusText"] == got["wantText"]
                and not errors
            )
            detail = (
                f"{engine} {vp_label} stray: at={None if stray_at is None else round(stray_at, 3)}s "
                f"data-stray={got['stray']!r} status={got['fcStatus']!r} area={got['fcArea']!r} errs={errors}"
            )
            return ok, detail

        # mode == "straight": must reach fence (area 2) and keep data-stray empty throughout
        verdict_at = None
        saw_stray = ""
        got = None
        while time.monotonic() - t_marks < 4.5:
            got = page.evaluate(
                """() => ({
                  stray: document.documentElement.dataset.stray || "",
                  fcStatus: document.body.dataset.fcStatus || "",
                  fcArea: document.body.dataset.fcArea || "",
                })"""
            )
            if got["stray"]:
                saw_stray = got["stray"]
            if got["fcStatus"] == "fence" and got["fcArea"] == "2":
                verdict_at = time.monotonic() - t_marks
                # Keep watching briefly past 1.8 s to confirm data-stray stays empty
                if verdict_at >= 1.8:
                    break
            page.wait_for_timeout(60)
        ctx.close()
        ok = verdict_at is not None and saw_stray == "" and got is not None and got["stray"] == "" and not errors
        detail = (
            f"{engine} {vp_label} straight control: fence(area=2) confirmed through {None if verdict_at is None else round(verdict_at, 2)}s "
            f"data-stray={saw_stray!r} errs={errors}"
        )
        return ok, detail
    finally:
        browser.close()


def run_inboard_sr_check(pw, base: str, y4m: Path) -> tuple[bool, str]:
    """Verify A2.2: inboard camera on square-lab (announce: false) announces cam.s.stray to #game-status with no visible text."""
    geo9 = load_board_geometry("sq20")
    with tempfile.TemporaryDirectory(prefix="fc-inboard-stray-") as td:
        png20 = Path(td) / "sq20_stray.png"
        y4m20 = Path(td) / "sq20_stray.y4m"
        # Render sq20 with 1 piece ('I' 5-cell pentomino at 4,4..8,4) shifted dy=-0.5:
        ext = geo9["extent"]
        msize = geo9["markerSize"] or 2.8
        margin = 0.9 * msize
        ppu = 36.0
        wu = ext["maxX"] - ext["minX"] + 2 * margin
        hu = ext["maxY"] - ext["minY"] + 2 * margin
        W, H = int(math.ceil(wu * ppu)), int(math.ceil(hu * ppu))
        A = np.array([[ppu, 0, (margin - ext["minX"]) * ppu], [0, ppu, (margin - ext["minY"]) * ppu], [0, 0, 1]], np.float64)
        sheet = np.full((H, W, 3), (244, 249, 250), dtype=np.uint8)
        cells = {c["key"]: c for c in geo9["cells"]}
        for c in geo9["cells"]:
            pts = np.array([[v["x"], v["y"], 1.0] for v in c["vertices"]]) @ A.T
            cv2.polylines(sheet, [np.round(pts[:, :2] * 16).astype(np.int32).reshape(-1, 1, 2)], True, (190, 190, 190), 1, cv2.LINE_AA, 4)
        for corner in ("tl", "tr", "br", "bl"):
            mk = geo9["markers"][corner]
            m_img = cv2.aruco.generateImageMarker(ARUCO_DICT, int(mk["id"]), 240, borderBits=1)
            dst_w = np.array([[p["x"], p["y"], 1.0] for p in mk["corners"]]) @ A.T
            Hm = cv2.getPerspectiveTransform(np.float32([[0, 0], [240, 0], [240, 240], [0, 240]]), dst_w[:, :2].astype(np.float32))
            warped = cv2.warpPerspective(m_img, Hm, (W, H), flags=cv2.INTER_LINEAR, borderValue=255)
            mask = cv2.warpPerspective(np.full_like(m_img, 255), Hm, (W, H), flags=cv2.INTER_LINEAR, borderValue=0)
            a = (mask.astype(np.float32) / 255.0)[..., None]
            sheet[:] = (sheet * (1 - a) + np.repeat(warped[..., None], 3, axis=2).astype(np.float32) * a).astype(np.uint8)
        bgr = hex_to_bgr(geo9["inks"][0])
        for k in ["5,5", "6,5", "7,5", "8,5", "9,5"]:
            poly = np.array([[v["x"], v["y"] - 0.5] for v in cells[k]["vertices"]])
            pts = np.hstack([poly, np.ones((len(poly), 1))]) @ A.T
            cv2.fillPoly(sheet, [np.round(pts[:, :2] * 16).astype(np.int32).reshape(-1, 1, 2)], bgr, cv2.LINE_AA, 4)
        frame = np.full((900, 1280, 3), (38, 40, 44), dtype=np.uint8)
        sh, sw = sheet.shape[:2]
        sc = 800.0 / max(sh, sw)
        nw, nh = int(round(sw * sc)), int(round(sh * sc))
        ox, oy = (1280 - nw) // 2, (900 - nh) // 2
        frame[oy : oy + nh, ox : ox + nw] = cv2.resize(sheet, (nw, nh), interpolation=cv2.INTER_AREA)
        cv2.imwrite(str(png20), frame)
        build_y4m(png20, y4m20)

        br = pw.chromium.launch(
            headless=True,
            args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-video-capture={y4m20}"],
        )
        try:
            ctx = br.new_context(permissions=["camera"], viewport={"width": 1280, "height": 800})
            page = ctx.new_page()
            page.goto(f"{base}/square-lab/index.html#camera", wait_until="load")
            page.wait_for_function("() => document.body.dataset.fcCamera === 'locked'", timeout=10000)
            t0 = time.monotonic()
            got = None
            while time.monotonic() - t0 < 3.5:
                got = page.evaluate(
                    """() => ({
                      sr: (document.getElementById("game-status") || {}).textContent || "",
                      guideHidden: (document.querySelector(".fc-inboard-guide") || { hidden: true }).hidden,
                      dataGuide: document.documentElement.dataset.guide || "",
                    })"""
                )
                if "blinks" in got["sr"] or "clignote" in got["sr"] or "blinkende" in got["sr"] or "parpadea" in got["sr"]:
                    break
                page.wait_for_timeout(60)
            ctx.close()
            ok = (
                got is not None
                and ("blinks" in got["sr"] or "clignote" in got["sr"] or "blinkende" in got["sr"] or "parpadea" in got["sr"])
                and got["guideHidden"] is True
                and got["dataGuide"] == ""
            )
            return ok, f"square-lab inboard SR check: sr={got['sr']!r} guideHidden={got['guideHidden']}"
        finally:
            br.close()


def main() -> int:
    geo = load_board_geometry("sq9")
    fails = 0

    def check(ok: bool, msg: str):
        nonlocal fails
        if not ok:
            fails += 1
            print("FAIL " + msg)
        else:
            print("PASS " + msg)

    with tempfile.TemporaryDirectory(prefix="fc-stray-") as tmpdir:
        tmp = Path(tmpdir)
        stray_png = tmp / "sq9_stray.png"
        stray_y4m = tmp / "sq9_stray.y4m"
        straight_png = tmp / "sq9_straight.png"
        straight_y4m = tmp / "sq9_straight.y4m"

        build_scene_png(geo, stray_png, (0.0, -0.5, 0.0))
        build_y4m(stray_png, stray_y4m)
        build_scene_png(geo, straight_png, (0.0, 0.0, 0.0))
        build_y4m(straight_png, straight_y4m)

        stray_url = png_to_data_url(stray_png)
        straight_url = png_to_data_url(straight_png)

        httpd, base = start_server(ROOT)
        try:
            with sync_playwright() as pw:
                for engine in ENGINES:
                    for vp_label, w, h, mobile in VIEWPORTS:
                        ok_s, msg_s = run_camera_page_case(pw, base, engine, vp_label, w, h, mobile, stray_y4m, stray_url, "stray")
                        check(ok_s, msg_s)
                        ok_c, msg_c = run_camera_page_case(pw, base, engine, vp_label, w, h, mobile, straight_y4m, straight_url, "straight")
                        check(ok_c, msg_c)
                ok_in, msg_in = run_inboard_sr_check(pw, base, stray_y4m)
                check(ok_in, msg_in)
        finally:
            httpd.shutdown()
            httpd.server_close()

    print("stray_check: FAIL" if fails else "stray_check: all assertions passed")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
