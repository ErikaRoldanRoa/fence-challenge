#!/usr/bin/env python3
"""Checks that a returning visitor whose browser and service worker cached the
previous live site receives the updated 2D lab footers and camera/forward.js,
and verifies with a negative control that restoring the old ?v= tags causes the
old footer text and old tri13 forward to persist. Where camera/?board=tri13 leads
in each tree is measured first in a fresh context with no service worker, so the
check follows whatever the tree under test does (the camera page, a lab, play/).

Usage:
  ENGINE=chromium|webkit|firefox python3 test/returning_visitor_check.py
Without ENGINE, runs chromium, webkit and firefox in turn.
"""
import http.server
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
from io import BytesIO
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError, sync_playwright

REPO = Path(__file__).resolve().parent.parent
ENGINES = [os.environ["ENGINE"]] if os.environ.get("ENGINE") else ["chromium", "webkit", "firefox"]
LABS = ("square-lab/", "hex-lab/", "triangle-lab/")
URL_TAG = re.compile(r'((?:src|href)="[^"#]+?\?v=)([^"&]+)(")')
# The site as it was live before these changes; FC_BEFORE_REF names another base.
BEFORE_REF = os.environ.get("FC_BEFORE_REF", "2db9e40")


def archive_ref(ref, dest):
    dest.mkdir(parents=True, exist_ok=True)
    raw = subprocess.check_output(["git", "archive", ref], cwd=REPO)
    with tarfile.open(fileobj=BytesIO(raw), mode="r:") as tf:
        tf.extractall(dest)


def build_trees(tmp):
    # 1. Returning-visitor baseline: BEFORE_REF, with camera/forward.js from
    # 721aa76 (the commit right before 415d6a0 changed forward.js without a new
    # ?v= tag, so a visitor who cached forward.js?v=20261111es had that file).
    before = tmp / "before" / "fence-challenge"
    archive_ref(BEFORE_REF, before)
    old_forward = subprocess.check_output(["git", "show", "721aa76:camera/forward.js"], cwd=REPO)
    (before / "camera" / "forward.js").write_bytes(old_forward)

    # 2. Current worktree.
    current = tmp / "current" / "fence-challenge"
    shutil.copytree(
        REPO,
        current,
        ignore=shutil.ignore_patterns(".git", "node_modules", "archive", "__pycache__"),
    )

    # 3. Negative-control tree: this worktree with the old ?v= tags and old
    # sw.js VERSION restored (as in an untagged asset edit like 415d6a0).
    untagged = tmp / "untagged" / "fence-challenge"
    shutil.copytree(current, untagged)
    (untagged / "sw.js").write_bytes((before / "sw.js").read_bytes())
    for rel in ("camera/index.html", "square-lab/index.html", "hex-lab/index.html", "triangle-lab/index.html"):
        old_html = (before / rel).read_text(encoding="utf-8")
        old_map = {}
        for m in re.finditer(r'(?:src|href)="([^"#]+?)\?v=([^"&]+)"', old_html):
            old_map[m.group(1)] = m.group(2)
        cur_html = (untagged / rel).read_text(encoding="utf-8")

        def restore_tag(match):
            prefix, tag, suffix = match.groups()
            asset_m = re.search(r'"([^"#]+?)\?v=$', prefix)
            if asset_m and asset_m.group(1) in old_map:
                return prefix + old_map[asset_m.group(1)] + suffix
            return match.group(0)

        (untagged / rel).write_text(URL_TAG.sub(restore_tag, cur_html), encoding="utf-8")

    return tmp / "before", tmp / "current", tmp / "untagged"


def serve_switchable(active_root_box):
    class SwitchHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(active_root_box[0]), **kwargs)

        def end_headers(self):
            # Match GitHub Pages static caching on versioned assets (?v=), while
            # pages and sw.js revalidate immediately.
            if "?v=" in self.path:
                self.send_header("Cache-Control", "public, max-age=600")
            else:
                self.send_header("Cache-Control", "no-cache")
            super().end_headers()

        def log_message(self, *args):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SwitchHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def footer_author(pg):
    txt = pg.evaluate(
        "() => { const el = document.querySelector('.side-brand'); return el ? el.textContent : ''; }"
    )
    lines = [ln.strip() for ln in txt.splitlines() if ln.strip()]
    return lines[-1] if lines else ""


def open_camera_tri13(ctx, base):
    cam_pg = ctx.new_page()
    try:
        cam_pg.goto(f"{base}/fence-challenge/camera/?board=tri13", wait_until="commit", timeout=15000)
        try:
            cam_pg.wait_for_function(
                "() => document.readyState === 'complete' && "
                "(location.pathname.includes('/triangle-lab/') || location.pathname.includes('/play/') || "
                "(location.pathname.includes('/camera/') && !!window.FenceForward))",
                timeout=30000,
            )
        except PlaywrightTimeoutError:
            pass  # a frame still loading (WebKit under load): the address reached decides, and the caller tries again
        cam_pg.wait_for_timeout(300)
        return cam_pg.url
    finally:
        cam_pg.close()


def dest(url):
    return urlparse(url).path


def fresh_destination(browser, base, active, root):
    # Where camera/?board=tri13 leads in this tree for a first-time visitor
    active[0] = root
    ctx = browser.new_context(service_workers="block")
    try:
        return dest(open_camera_tri13(ctx, base))
    finally:
        ctx.close()


def warm_returning_visitor(ctx, base):
    pg = ctx.new_page()
    pg.goto(f"{base}/fence-challenge/square-lab/", wait_until="load")
    pg.evaluate("navigator.serviceWorker.ready")
    pg.wait_for_function("() => !!navigator.serviceWorker.controller", timeout=15000)
    pg.reload(wait_until="load")
    pg.wait_for_function("() => !!navigator.serviceWorker.controller", timeout=15000)

    baseline_authors = {}
    for lab in LABS:
        pg.goto(f"{base}/fence-challenge/{lab}", wait_until="load")
        pg.wait_for_selector(".side-brand", timeout=10000)
        baseline_authors[lab] = footer_author(pg)

    baseline_cam_url = open_camera_tri13(ctx, base)
    pg.wait_for_timeout(200)

    # Ensure all four ?v= assets are stored in CacheStorage before switching trees.
    cached_urls = pg.evaluate(
        """() => caches.keys()
             .then(ks => Promise.all(ks.map(k => caches.open(k).then(c => c.keys()))))
             .then(all => all.flat().map(r => r.url))"""
    )
    pg.close()
    return baseline_authors, baseline_cam_url, cached_urls


def revisit_site(ctx, base, want_dest, max_reloads=3):
    authors = {}
    pg = ctx.new_page()
    # Trigger normal navigation first (as a returning visitor opening a link or QR),
    # allowing sw-register.js to check for updates, and up to max_reloads if needed.
    for lab in LABS:
        pg.goto(f"{base}/fence-challenge/{lab}", wait_until="load")
        pg.wait_for_selector(".side-brand", timeout=10000)
        got = footer_author(pg)
        for _ in range(max_reloads - 1):
            if got == "Dr. Erika Roldán Roa":
                break
            pg.wait_for_timeout(250)
            pg.goto(f"{base}/fence-challenge/{lab}", wait_until="load")
            pg.wait_for_selector(".side-brand", timeout=10000)
            got = footer_author(pg)
        authors[lab] = got
    pg.close()

    cam_url = ""
    for _ in range(max_reloads):
        cam_url = open_camera_tri13(ctx, base)
        if dest(cam_url) == want_dest:
            break
    return authors, cam_url


def main():
    failures = []
    total = 0

    def check(cond, msg):
        nonlocal total
        total += 1
        print(("  ok   " if cond else "  FAIL ") + msg)
        if not cond:
            failures.append(msg)

    tmp = Path(tempfile.mkdtemp(prefix="fc-returning-"))
    before_root, current_root, untagged_root = build_trees(tmp)
    active = [before_root]
    srv = serve_switchable(active)
    base = f"http://127.0.0.1:{srv.server_address[1]}"

    try:
        with sync_playwright() as p:
            for eng in ENGINES:
                probe = getattr(p, eng).launch()
                try:
                    dest_before = fresh_destination(probe, base, active, before_root)
                    dest_current = fresh_destination(probe, base, active, current_root)
                finally:
                    probe.close()
                check(
                    dest_before != dest_current,
                    f"[{eng}] camera/?board=tri13 leads elsewhere in the two trees, so it tells them apart "
                    f"(before {dest_before}, current {dest_current})",
                )

                # --- Positive path: returning visitor updates cleanly to current worktree ---
                active[0] = before_root
                browser = getattr(p, eng).launch()
                try:
                    ctx = browser.new_context()
                    base_authors, base_cam, cached = warm_returning_visitor(ctx, base)
                    check(
                        all(v == "Dr. Erika Roldán" for v in base_authors.values()),
                        f"[{eng}] baseline cached labs show previous footer ({base_authors})",
                    )
                    check(
                        dest(base_cam) == dest_before,
                        f"[{eng}] baseline cached camera/?board=tri13 leads to {dest_before} ({base_cam})",
                    )
                    check(
                        any("forward.js?v=" in u for u in cached)
                        and sum("/i18n.js?v=" in u for u in cached) >= 3,
                        f"[{eng}] service worker cached forward.js and lab i18n.js files ({len(cached)} entries)",
                    )

                    active[0] = current_root
                    new_authors, new_cam = revisit_site(ctx, base, dest_current, max_reloads=3)
                    for lab in LABS:
                        check(
                            new_authors[lab] == "Dr. Erika Roldán Roa",
                            f"[{eng}] updated {lab} footer reads 'Dr. Erika Roldán Roa' (got {new_authors[lab]!r})",
                        )
                    check(
                        dest(new_cam) == dest_current,
                        f"[{eng}] updated camera/?board=tri13 leads to {dest_current} (got {new_cam!r})",
                    )
                    ctx.close()
                finally:
                    browser.close()

                # --- Negative control: old ?v= tags restored -> old footer and old forward persist ---
                active[0] = before_root
                browser_neg = getattr(p, eng).launch()
                try:
                    ctx_neg = browser_neg.new_context()
                    warm_returning_visitor(ctx_neg, base)

                    active[0] = untagged_root
                    neg_authors, neg_cam = revisit_site(ctx_neg, base, dest_current, max_reloads=3)
                    old_footers_persist = all(v == "Dr. Erika Roldán" for v in neg_authors.values())
                    old_forward_persists = dest(neg_cam) == dest_before
                    check(
                        old_footers_persist and old_forward_persists,
                        f"[{eng} negative control] with old ?v= tags restored, old footer text ({neg_authors}) and old forward ({neg_cam}) persist",
                    )
                    ctx_neg.close()
                finally:
                    browser_neg.close()
    finally:
        srv.shutdown()
        srv.server_close()
        shutil.rmtree(tmp, ignore_errors=True)

    print(f"\nreturning-visitor: {total - len(failures)}/{total} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
