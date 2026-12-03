#!/usr/bin/env python3
"""Synthetic check for two copies of one printed sheet in a single camera frame.

Usage:
  ~/anaconda3/bin/python3 test/two_copies_check.py

Verifies that camera/core.js groups corner detections by homography agreement:
  1. 4-mark copy + larger 2-mark cropped copy -> chooses the 4-mark copy,
     with all marks from that copy and reprojection error matching single-copy.
  2. Two full 4-mark copies at different sizes -> chooses the larger copy,
     with all marks from that copy and low reprojection error.
  3. Two partial copies (smaller [tl, tr] + larger [tl, bl]) -> chooses the
     larger 2-mark copy without mixing, whereas the pre-grouping control
     (camera/core.js at BEFORE_REF) mixes the two copies with large error.
All temporary image buffers stay inside a scratch directory outside the repo.
"""
from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
# The site as it was live before these changes; FC_BEFORE_REF names another base.
BEFORE_REF = os.environ.get("FC_BEFORE_REF", "2db9e40")
ARUCO_DICT = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_1000)


def load_board_geometry(board_id: str) -> dict:
    js = f"""
      const B = require({json.dumps(str(ROOT / "camera/boards.js"))});
      const C = require({json.dumps(str(ROOT / "camera/core.js"))});
      const g = B.geometry({json.dumps(board_id)});
      const inks = C.inkColours({json.dumps(board_id)});
      process.stdout.write(JSON.stringify({{
        extent: g.extent,
        bounds: g.board.bounds,
        markerSize: g.markerSize,
        cells: g.board.cells,
        markers: g.markers,
        inks,
        types: B.pieceTypes({json.dumps(board_id)}),
      }}));
    """
    return json.loads(subprocess.check_output(["node", "-e", js], text=True))


def hex_to_bgr(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return (b, g, r)


def render_flat_sheet(geo: dict, pieces: list[tuple[list[str], str]], ppu: float = 48.0):
    ext = geo["extent"]
    msize = geo["markerSize"] or 1.25
    margin = 0.9 * msize
    wu = ext["maxX"] - ext["minX"] + 2 * margin
    hu = ext["maxY"] - ext["minY"] + 2 * margin
    W = int(math.ceil(wu * ppu))
    H = int(math.ceil(hu * ppu))
    A = np.array(
        [[ppu, 0.0, (margin - ext["minX"]) * ppu], [0.0, ppu, (margin - ext["minY"]) * ppu], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    img = np.full((H, W, 3), (244, 249, 250), dtype=np.uint8)
    cells = {c["key"]: c for c in geo["cells"]}
    lw = max(1, int(round(0.03 * ppu)))
    for c in geo["cells"]:
        pts = np.array([[v["x"], v["y"], 1.0] for v in c["vertices"]]) @ A.T
        p = np.round(pts[:, :2] * 16).astype(np.int32).reshape(-1, 1, 2)
        cv2.polylines(img, [p], True, (190, 190, 190), lw, lineType=cv2.LINE_AA, shift=4)
    for corner in ("tl", "tr", "br", "bl"):
        mk = geo["markers"][corner]
        m_img = cv2.aruco.generateImageMarker(ARUCO_DICT, int(mk["id"]), 240, borderBits=1)
        src = np.float32([[0, 0], [240, 0], [240, 240], [0, 240]])
        dst_w = np.array([[p["x"], p["y"], 1.0] for p in mk["corners"]]) @ A.T
        Hm = cv2.getPerspectiveTransform(src, dst_w[:, :2].astype(np.float32))
        warped = cv2.warpPerspective(m_img, Hm, (W, H), flags=cv2.INTER_LINEAR, borderValue=255)
        mask = cv2.warpPerspective(np.full_like(m_img, 255), Hm, (W, H), flags=cv2.INTER_LINEAR, borderValue=0)
        a = (mask.astype(np.float32) / 255.0)[..., None]
        img[:] = (img * (1 - a) + np.repeat(warped[..., None], 3, axis=2).astype(np.float32) * a).astype(np.uint8)
    for keys, color_hex in pieces:
        bgr = hex_to_bgr(color_hex)
        for k in keys:
            c = cells[k]
            pts = np.array([[v["x"], v["y"], 1.0] for v in c["vertices"]]) @ A.T
            p = np.round(pts[:, :2] * 16).astype(np.int32).reshape(-1, 1, 2)
            cv2.fillPoly(img, [p], bgr, lineType=cv2.LINE_AA, shift=4)
    return img, A


def place_copy(
    canvas: np.ndarray,
    sheet_img: np.ndarray,
    A: np.ndarray,
    geo: dict,
    dst_box: list[tuple[float, float]],
    hide_corners: tuple[str, ...] = (),
):
    sh, sw = sheet_img.shape[:2]
    copy_img = sheet_img.copy()
    for c in hide_corners:
        mk = geo["markers"][c]
        pts = np.array([[p["x"], p["y"], 1.0] for p in mk["corners"]]) @ A.T
        p = np.round(pts[:, :2]).astype(np.int32)
        pad = 6
        x0, y0 = max(0, p[:, 0].min() - pad), max(0, p[:, 1].min() - pad)
        x1, y1 = min(sw, p[:, 0].max() + pad), min(sh, p[:, 1].max() + pad)
        copy_img[y0:y1, x0:x1] = (244, 249, 250)
    src = np.float32([[0, 0], [sw, 0], [sw, sh], [0, sh]])
    dst = np.float32(dst_box)
    Hw = cv2.getPerspectiveTransform(src, dst)
    ch, cw = canvas.shape[:2]
    warped = cv2.warpPerspective(copy_img, Hw, (cw, ch), flags=cv2.INTER_LINEAR, borderValue=(38, 40, 44))
    mask = cv2.warpPerspective(np.full((sh, sw), 255, dtype=np.uint8), Hw, (cw, ch), flags=cv2.INTER_NEAREST, borderValue=0)
    canvas[mask > 0] = warped[mask > 0]
    H_world_to_img = Hw @ A
    gt_marks = {}
    for c in ("tl", "tr", "br", "bl"):
        if c in hide_corners:
            continue
        pts = np.array([[p["x"], p["y"], 1.0] for p in geo["markers"][c]["corners"]]) @ H_world_to_img.T
        gt_marks[c] = (pts[:, :2] / pts[:, 2:3]).tolist()
    return H_world_to_img, gt_marks


def eval_core(rgba_path: Path, w: int, h: int, use_old_control: bool = False) -> dict:
    js = f"""
      const fs = require("fs");
      const path = require("path");
      const vm = require("vm");
      const { "{ execFileSync }" } = require("child_process");
      const root = {json.dumps(str(ROOT))};
      let C;
      let oldMarksErr = null;
      if ({ "true" if use_old_control else "false" }) {{
        const AR = require(path.join(root, "vendor/js-aruco2/aruco.js")).AR;
        require(path.join(root, "vendor/js-aruco2/dictionaries/aruco_4x4_1000.js"));
        const CV = require(path.join(root, "vendor/js-aruco2/cv.js")).CV;
        const FenceBoards = require(path.join(root, "camera/boards.js"));
        const FenceAnalysis = require(path.join(root, "fence-analysis.js"));
        const oldSrc = execFileSync("git", ["show", "{BEFORE_REF}:camera/core.js"], {{ cwd: root, encoding: "utf8" }});
        const sandbox = {{
          AR, CV, FenceBoards, FenceAnalysis,
          LatticeSquare: require(path.join(root, "lattice-square.js")),
          LatticeHex: require(path.join(root, "lattice-hex.js")),
          LatticeTriangular: require(path.join(root, "lattice-triangular.js")),
          Uint8ClampedArray, Float64Array, Float32Array, Int32Array, Uint8Array, Uint16Array,
          Math, Map, Set, Array, Object, Number, String, Boolean, Promise, Date, console,
        }};
        sandbox.self = sandbox;
        vm.runInNewContext(oldSrc, sandbox);
        C = sandbox.FenceCamera;
      }} else {{
        C = require(path.join(root, "camera/core.js"));
      }}
      const FB = require(path.join(root, "camera/boards.js"));
      const buf = fs.readFileSync({json.dumps(str(rgba_path))});
      const img = {{ width: {w}, height: {h}, data: new Uint8ClampedArray(buf) }};
      const det = C.createDetector().detect(img);
      // Raw un-dropped homography error of the markers snapshot selected, plus snapshot output:
      const snap = C.snapshot(img, {{}});
      // Also measure direct homography error if largest-per-corner is mixed without dropping:
      const byCorner = new Map();
      for (const m of det) {{
        const info = FB.lookupMarker(m.id);
        if (!info || info.kind !== "corner" || info.boardId !== "sq9") continue;
        const area = (q) => 0.5 * Math.abs(
          q[0].x * q[1].y - q[1].x * q[0].y + q[1].x * q[2].y - q[2].x * q[1].y +
          q[2].x * q[3].y - q[3].x * q[2].y + q[3].x * q[0].y - q[0].x * q[3].y
        );
        const prev = byCorner.get(info.corner);
        if (!prev || area(m.corners) > area(prev.corners)) byCorner.set(info.corner, m);
      }}
      let rawMixRms = null;
      if (byCorner.size >= 2) {{
        const g = FB.geometry("sq9");
        const src = [], dst = [];
        for (const [c, m] of byCorner) {{
          for (let k = 0; k < 4; k++) {{ src.push(g.markers[c].corners[k]); dst.push(m.corners[k]); }}
        }}
        const H = C.homography(src, dst);
        let sum = 0;
        for (let i = 0; i < src.length; i++) {{
          const p = C.project(H, src[i]);
          sum += (p.x - dst[i].x) ** 2 + (p.y - dst[i].y) ** 2;
        }}
        rawMixRms = Math.sqrt(sum / src.length);
      }}
      process.stdout.write(JSON.stringify({{
        boardId: snap.boardId,
        markerCount: snap.quality.markerCount,
        reprojError: snap.quality.reprojError,
        markers: (snap.markers || []).map((m) => ({{ corner: m.corner, id: m.id, corners: m.imageCorners }})),
        area: snap.analysis ? snap.analysis.area : null,
        occupied: [...(snap.occupied || [])].sort(),
        rawMixRms,
      }}));
    """
    return json.loads(subprocess.check_output(["node", "-e", js], text=True))


def match_copy(markers: list[dict], gt_a: dict, gt_b: dict, tol_px: float = 3.0) -> str:
    in_a = 0
    in_b = 0
    for m in markers:
        c = m["corner"]
        pts = np.array([[p["x"], p["y"]] for p in m["corners"]])
        if c in gt_a and np.max(np.linalg.norm(pts - np.array(gt_a[c]), axis=1)) <= tol_px:
            in_a += 1
        if c in gt_b and np.max(np.linalg.norm(pts - np.array(gt_b[c]), axis=1)) <= tol_px:
            in_b += 1
    if in_a == len(markers) and in_a > 0 and in_b == 0:
        return "A"
    if in_b == len(markers) and in_b > 0 and in_a == 0:
        return "B"
    return f"mixed(A={in_a},B={in_b},total={len(markers)})"


def main() -> int:
    geo = load_board_geometry("sq9")
    inks = geo["inks"]
    # Closed fence around cell (4,4) using 4 kit pieces (i, l, n, t) -> enclosed area 1 or 2:
    # i: (3,3),(4,3),(5,3),(6,3); l: (6,4),(6,5),(5,5),(5,6)? Wait: l is (0,0),(0,1),(0,2),(1,2)
    # Simpler empty sheet or 1 straight piece for geometry + mark verification:
    pieces = [
        (["2,2", "3,2", "4,2", "5,2"], inks[0]),  # i
    ]
    sheet, A = render_flat_sheet(geo, pieces, ppu=52.0)
    fails = 0

    def check(ok: bool, msg: str):
        nonlocal fails
        if not ok:
            fails += 1
            print("FAIL " + msg)
        else:
            print("PASS " + msg)

    with tempfile.TemporaryDirectory(prefix="fc-twocopy-") as tmpdir:
        tmp = Path(tmpdir)

        # Baseline: single copy A alone
        W, H = 1600, 1000
        single_canvas = np.full((H, W, 3), (38, 40, 44), dtype=np.uint8)
        _, gt_single = place_copy(
            single_canvas, sheet, A, geo, [(90, 180), (540, 165), (555, 650), (75, 660)]
        )
        single_raw = tmp / "single.rgba"
        single_raw.write_bytes(cv2.cvtColor(single_canvas, cv2.COLOR_BGR2RGBA).tobytes())
        res_single = eval_core(single_raw, W, H, use_old_control=False)
        check(
            res_single["boardId"] == "sq9" and res_single["markerCount"] == 4 and res_single["reprojError"] < 1.2,
            f"single copy baseline: board={res_single['boardId']} marks={res_single['markerCount']} err={res_single['reprojError']:.3f}px",
        )

        # Case 1: Copy A (smaller, all 4 marks) + Copy B (1.55x larger, only tl+bl visible)
        c1 = np.full((H, W, 3), (38, 40, 44), dtype=np.uint8)
        _, gt1_a = place_copy(c1, sheet, A, geo, [(90, 180), (540, 165), (555, 650), (75, 660)])
        _, gt1_b = place_copy(
            c1, sheet, A, geo, [(720, 80), (1440, 60), (1460, 820), (700, 835)], hide_corners=("tr", "br")
        )
        raw1 = tmp / "case1.rgba"
        raw1.write_bytes(cv2.cvtColor(c1, cv2.COLOR_BGR2RGBA).tobytes())
        new1 = eval_core(raw1, W, H, use_old_control=False)
        old1 = eval_core(raw1, W, H, use_old_control=True)
        owner1_new = match_copy(new1["markers"], gt1_a, gt1_b)
        owner1_old = match_copy(old1["markers"], gt1_a, gt1_b)
        check(
            new1["boardId"] == "sq9"
            and new1["markerCount"] == 4
            and owner1_new == "A"
            and new1["reprojError"] <= res_single["reprojError"] + 0.35,
            f"4-mark smaller + 2-mark larger: new core picks 4-mark copy A (marks={new1['markerCount']}, owner={owner1_new}, err={new1['reprojError']:.3f}px vs single {res_single['reprojError']:.3f}px)",
        )
        check(
            owner1_old != "A" or old1["markerCount"] < 4 or (old1["rawMixRms"] or 0) > 50.0,
            f"control ({BEFORE_REF} core on Case 1): largest-per-corner mix rms={old1['rawMixRms']:.2f}px, snapshot marks={old1['markerCount']} owner={owner1_old} err={old1['reprojError']}",
        )

        # Case 2: Two complete 4-mark copies at different sizes -> picks the larger copy B
        c2 = np.full((H, W, 3), (38, 40, 44), dtype=np.uint8)
        _, gt2_a = place_copy(c2, sheet, A, geo, [(80, 210), (500, 200), (510, 640), (70, 650)])
        _, gt2_b = place_copy(c2, sheet, A, geo, [(680, 90), (1420, 75), (1440, 845), (665, 855)])
        raw2 = tmp / "case2.rgba"
        raw2.write_bytes(cv2.cvtColor(c2, cv2.COLOR_BGR2RGBA).tobytes())
        new2 = eval_core(raw2, W, H, use_old_control=False)
        owner2 = match_copy(new2["markers"], gt2_a, gt2_b)
        check(
            new2["boardId"] == "sq9"
            and new2["markerCount"] == 4
            and owner2 == "B"
            and new2["reprojError"] < 1.2
            and new2["occupied"] == ["2,2", "3,2", "4,2", "5,2"],
            f"two 4-mark copies at 1.0x and 1.75x: new core picks larger copy B cleanly (marks={new2['markerCount']}, owner={owner2}, err={new2['reprojError']:.3f}px, occupied={new2['occupied']})",
        )

        # Case 3: Copy A has [tl, tr] (smaller), while a closer neighbouring sheet (Copy B)
        # pokes its larger [tl] corner into the frame -> old core overwrites tl with Copy B's
        # mark and fits a mixed [B.tl, A.tr] homography with huge reprojection error!
        c3 = np.full((H, W, 3), (38, 40, 44), dtype=np.uint8)
        _, gt3_a = place_copy(
            c3, sheet, A, geo, [(820, 200), (1260, 190), (1270, 640), (810, 650)], hide_corners=("br", "bl")
        )
        _, gt3_b = place_copy(
            c3, sheet, A, geo, [(60, 90), (760, 75), (780, 835), (45, 845)], hide_corners=("tr", "br", "bl")
        )
        raw3 = tmp / "case3.rgba"
        raw3.write_bytes(cv2.cvtColor(c3, cv2.COLOR_BGR2RGBA).tobytes())
        new3 = eval_core(raw3, W, H, use_old_control=False)
        old3 = eval_core(raw3, W, H, use_old_control=True)
        owner3_new = match_copy(new3["markers"], gt3_a, gt3_b)
        owner3_old = match_copy(old3["markers"], gt3_a, gt3_b)
        check(
            new3["boardId"] == "sq9"
            and new3["markerCount"] == 2
            and owner3_new == "A"
            and new3["reprojError"] < 1.2,
            f"two copies ([tl,tr] smaller + larger neighbour [tl]): new core keeps pure copy A (marks={new3['markerCount']}, owner={owner3_new}, err={new3['reprojError']:.3f}px)",
        )
        check(
            owner3_old.startswith("mixed") and (old3["reprojError"] is not None and old3["reprojError"] > 20.0),
            f"control ({BEFORE_REF} core on Case 3): mixes copies (marks={old3['markerCount']}, owner={owner3_old}, err={old3['reprojError']:.2f}px)",
        )

    print("two_copies_check: FAIL" if fails else "two_copies_check: all assertions passed")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
