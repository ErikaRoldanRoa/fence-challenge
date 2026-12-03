#!/usr/bin/env python3
"""Browser checks for stand/ (visitor door), ticket expiry across pages, per-entry
score attribution across player switches, lab scoreKey derivation, and retours/
visitor linking, in Chromium, WebKit and Firefox at 390x844 and 1280x800; and the same visit in a browser that
refuses storage (the door, the visit page, the questionnaire and the queue's sender raise nothing), with its control.

Usage:
  python3 test/stand_check.py [base-url] [outdir]
  ENGINE=chromium|webkit|firefox   (default: all three)

Includes negative control against a clean archive of the site before these changes (BEFORE_REF), verifying that
both the ticket-expiry check and the queue-attribution check fail there.
"""
import functools
import http.server
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright

REPO = pathlib.Path(__file__).resolve().parent.parent
# The site as it was live before these changes; FC_BEFORE_REF names another base.
BEFORE_REF = os.environ.get("FC_BEFORE_REF", "2db9e40")
OUT = pathlib.Path(sys.argv[2] if len(sys.argv) > 2 else "/tmp/stand-check")
OUT.mkdir(parents=True, exist_ok=True)

ENV_ENGINE = os.environ.get("ENGINE", "").strip()
ENGINES = (ENV_ENGINE,) if ENV_ENGINE else ("chromium", "webkit", "firefox")
SIZES = ((390, 844), (1280, 800))

API_URL = "https://script.google.com/macros/s/AKfycbxR84v8EDB4bV5icuTFLuRPZn5g0fwYmQd9fm0vPKkOGERLzldZwkV0JTup3UxFX5g/exec"
OPEN_NOW = "2026-12-03T11:00:00+01:00"
AFTER_CLOSES = "2026-12-03T18:05:00+01:00"
IPHONE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
)

BIP_DISPATCH = """(() => {
  const ev = new Event('beforeinstallprompt', { cancelable: true });
  ev.prompt = () => { try { sessionStorage.setItem('__bip_called', '1'); } catch (e) {} return Promise.resolve(); };
  ev.userChoice = Promise.resolve({ outcome: 'dismissed' });
  window.dispatchEvent(ev);
})();"""

failures, count = [], 0


def check(cond, msg):
    global count
    count += 1
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        failures.append(msg)


def serve_dir(root):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(root)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}/"


def wait_js(pg, fn_src, timeout_ms=10000):
    deadline = time.monotonic() + timeout_ms / 1000
    while time.monotonic() < deadline:
        if pg.evaluate(fn_src):
            return
        pg.wait_for_timeout(50)
    raise TimeoutError(f"Timed out waiting for: {fn_src}")


def make_context(browser, engine_name, size=(390, 844), ua=None):
    w, h = size
    sw = "allow" if engine_name == "chromium" else "block"
    kwargs = {"viewport": {"width": w, "height": h}, "bypass_csp": False, "service_workers": sw}
    if engine_name != "firefox" and w < 600:
        kwargs["is_mobile"] = True
        kwargs["has_touch"] = True
    if ua:
        kwargs["user_agent"] = ua
    ctx = browser.new_context(**kwargs)
    errs = []

    def attach_errors(pg):
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.on(
            "console",
            lambda m: errs.append(m.text)
            if m.type == "error"
            and "ERR_" not in m.text
            and "Failed to load resource" not in m.text
            and "NetworkError" not in m.text
            and "CORS request did not succeed" not in m.text
            and "Load failed" not in m.text
            and "cancelled" not in m.text.lower()
            else None,
        )

    return ctx, errs, attach_errors


def fill_survey(pg):
    pg.click("[data-step='0'] [data-next]")
    pg.click("#adj .opt[data-v='amusant']")
    pg.click("[data-step='1'] [data-next]")
    pg.click("[data-one='understood'] .opt[data-v='yes']")
    pg.click("[data-step='2'] [data-next]")
    pg.click("[data-one='feeling'] .opt[data-v='interested']")
    pg.click("[data-step='3'] [data-next]")
    for i in range(5):
        pg.click(f"#likert .stmt:nth-child({i + 1}) .opt[data-v='{(i % 4) + 1}']")
    pg.click("[data-step='4'] [data-next]")
    pg.click("[data-one='age'] .opt[data-v='15-18']")
    pg.click("#send")
    pg.wait_for_timeout(500)


def probe_expiry_and_attribution(browser, engine_name, base_url):
    """Returns (expiry_passed, attribution_passed, detail_dict)."""
    ctx, _, attach = make_context(browser, engine_name, (390, 844))
    posts = []
    online = {"post": False}

    def route_api(route):
        req = route.request
        hdr = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "content-type": "application/json"}
        if req.method == "OPTIONS":
            route.fulfill(status=204, headers=hdr)
            return
        if req.method == "POST":
            if not online["post"]:
                route.abort()
                return
            body = json.loads(req.post_data or "{}")
            posts.append(body)
            route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok", "board": body.get("board"), "best": body.get("area"), "record": True, "top": 1, "leader": False}))
            return
        route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok"}))

    ctx.route("https://script.google.com/**", route_api)
    pg = ctx.new_page()
    attach(pg)

    # 1. Ticket expiry check: ticket with closes=18:00 visited at 18:05 must be removed and leave no badge
    expired_ticket = {
        "api": API_URL,
        "workshop": "probe-stand",
        "token": "tokprobe1",
        "device": "std-probe0001",
        "name": "tortue",
        "opens": "2026-12-03T09:00:00+01:00",
        "closes": "2026-12-03T18:00:00+01:00",
        "audience": "adults",
        "created": "2026-12-03T09:05:00+01:00",
    }
    pg.clock.set_fixed_time(AFTER_CLOSES)
    pg.goto(base_url + "favicon.svg", wait_until="domcontentloaded")
    pg.evaluate("t => localStorage.setItem('fc-contest', JSON.stringify(t))", expired_ticket)
    pg.goto(base_url + "square-lab/index.html", wait_until="domcontentloaded")
    pg.wait_for_timeout(300)
    kept_after = pg.evaluate("localStorage.getItem('fc-contest')")
    badge_count = pg.locator(".fc-contest").count()
    expiry_ok = (kept_after is None) and (badge_count == 0)

    # 2. Queue attribution check: Player 1 queues offline, Player 2 becomes active, sync flushes with Player 1
    ctx2, _, attach2 = make_context(browser, engine_name, (390, 844))
    ctx2.route("https://script.google.com/**", route_api)
    pg2 = ctx2.new_page()
    attach2(pg2)
    pg2.clock.set_fixed_time("2026-10-20T14:00:00+02:00")
    t_p1 = {
        "api": API_URL,
        "workshop": "probe-attr",
        "token": "tokattr1",
        "device": "std-player001",
        "name": "tortue",
        "closes": "2026-10-22T19:30:00+02:00",
        "created": "2026-10-20T09:00:00+02:00",
    }
    pg2.goto(base_url + "favicon.svg", wait_until="domcontentloaded")
    pg2.evaluate("t => localStorage.setItem('fc-contest', JSON.stringify(t))", t_p1)
    pg2.goto(base_url + "square-lab/index.html", wait_until="domcontentloaded")
    wait_js(pg2, "() => !!(window.FenceContest && typeof FenceContest.note === 'function')")
    pg2.evaluate("FenceContest.note('sq20', 42)")
    pg2.wait_for_timeout(300)
    q_before = pg2.evaluate("JSON.parse(localStorage.getItem('fc-contest-queue') || '[]')")
    # Switch active ticket to Player 2 before network comes back
    t_p2 = dict(t_p1, device="std-player002", name="renard", token="tokattr2")
    pg2.evaluate("t => localStorage.setItem('fc-contest', JSON.stringify(t))", t_p2)
    posts.clear()
    online["post"] = True
    pg2.goto(base_url + "square-lab/index.html", wait_until="domcontentloaded")
    pg2.wait_for_timeout(1200)
    sent_p1 = [p for p in posts if p.get("workshop") == "probe-attr" and p.get("area") == 42]
    entry_stamped = bool(q_before and q_before[0].get("device") == "std-player001" and q_before[0].get("name") == "tortue")
    sent_ok = bool(sent_p1 and sent_p1[0].get("device") == "std-player001" and sent_p1[0].get("name") == "tortue" and sent_p1[0].get("token") == "tokattr1")
    attr_ok = entry_stamped and sent_ok

    ctx.close()
    ctx2.close()
    return expiry_ok, attr_ok, {
        "kept_after_closes": kept_after is not None,
        "badge_count": badge_count,
        "queue_entry_keys": sorted(q_before[0].keys()) if q_before else [],
        "sent_as": (sent_p1[0].get("name"), sent_p1[0].get("device")) if sent_p1 else None,
    }


BLOCKED_STORAGE = "Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });"
GUARDED_LOCAL = 'try { return typeof localStorage !== "undefined" ? localStorage : null; } catch (e) { return null; }'
MEM_QUEUE_READ = "    if (memQueue) return memQueue.slice();\n"
MEM_QUEUE_WRITE = "memQueue = q.slice();"


def probe_storage_refused(browser, engine_name, base_url, unguarded=False, old_queue=False):
    """A browser that refuses storage (Safari with cookies blocked), where reading window.localStorage throws: the door
    still lets the visitor in, the visit page opens its lab, the questionnaire still sends, and the queue's sender page
    loads, none of them raising. unguarded=True serves stand/ticket.js with local() handing over the global as it is
    (how the pages read it before): the control. old_queue=True opens the questionnaire alone, served with its queue in
    storage only (as before): the control of its part."""
    ctx, errs, attach = make_context(browser, engine_name, (390, 844))
    ctx.add_init_script(BLOCKED_STORAGE)
    posts = []
    res = {"door": False, "play": False, "survey": False}

    def handle(route):
        req = route.request
        hdr = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "content-type": "application/json"}
        if req.method == "OPTIONS":
            route.fulfill(status=204, headers=hdr)
            return
        if req.method == "GET":
            qs = parse_qs(urlparse(req.url).query)
            if qs.get("action") == ["getStand"]:
                route.fulfill(status=200, headers=hdr, body=json.dumps({
                    "status": "ok", "workshop": "stand-refused", "title": "Stand Maths",
                    "opens": "2026-12-03T09:00:00+01:00", "closes": "2026-12-03T18:00:00+01:00",
                    "boards": ["hex6", "sq20"], "feedback": "stand-survey-2026", "audience": "adults",
                }))
                return
            route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok"}))
            return
        body = json.loads(req.post_data or "{}")
        if body.get("action") == "submitSurvey":
            posts.append(body)
            route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok", "survey_id": "sv-2"}))
            return
        route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok"}))

    ctx.route("https://script.google.com/**", handle)
    if unguarded:
        res["variant"] = False

        def ticket(route):
            resp = route.fetch()
            text = resp.text()
            res["variant"] = GUARDED_LOCAL in text
            route.fulfill(response=resp, body=text.replace(GUARDED_LOCAL, "return localStorage;"))

        ctx.route("**/stand/ticket.js*", ticket)
    if old_queue:
        res["variant"] = False

        def page(route):
            resp = route.fetch()
            text = resp.text()
            res["variant"] = MEM_QUEUE_READ in text and MEM_QUEUE_WRITE in text
            route.fulfill(response=resp, body=text.replace(MEM_QUEUE_READ, "").replace(MEM_QUEUE_WRITE, "memQueue = null;"))

        ctx.route(re.compile(r"/retours/(index\.html)?(\?|$)"), page)
    pg = ctx.new_page()
    attach(pg)
    pg.clock.set_fixed_time(OPEN_NOW)
    try:
        if not old_queue:
            pg.goto(base_url + "stand/?w=stand-refused#k=secretkey9", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'", 6000)
            pg.fill("#who", "loutre")
            with pg.expect_navigation(timeout=8000):
                pg.click("#go")
            res["door"] = "/play/?board=hex6" in pg.url
            pg.wait_for_timeout(1500)
            res["play"] = bool(pg.evaluate(
                "(() => { const f = document.getElementById('visit-frame'); try { return !!f && "
                "f.contentDocument.readyState === 'complete' && /\\/hex-lab\\/index\\.html$/.test(f.contentWindow.location.pathname); } "
                "catch (e) { return false; } })()"))
        pg.goto(base_url + "retours/?e=stand-survey-2026", wait_until="domcontentloaded")
        fill_survey(pg)
        pg.wait_for_timeout(600)
        res["survey"] = len(posts) == 1 and "visitor" not in posts[0]
        if not old_queue:
            pg.goto(base_url + "cigales/sync.html", wait_until="load")
            pg.wait_for_timeout(500)
    except Exception as e:
        res["stopped"] = str(e).splitlines()[0][:120]
    finally:
        ctx.close()
    return res, errs


def run_engine(pw, engine_name, base_url):
    print(f"\n=== stand_check: engine={engine_name} ===")
    browser = getattr(pw, engine_name).launch()
    try:
        for size in SIZES:
            tag = f"{engine_name} {size[0]}x{size[1]}"

            # ---- 1. Adults getStand, layout, install prompt, OK -> play/?board=..., Continuer, the change link ----
            ctx, errs, attach = make_context(browser, engine_name, size)
            stand_calls = []

            def handle_adults(route):
                req = route.request
                hdr = {"access-control-allow-origin": "*", "content-type": "application/json"}
                qs = parse_qs(urlparse(req.url).query)
                if qs.get("action") == ["getStand"]:
                    stand_calls.append(qs.get("workshop", [""])[0])
                    route.fulfill(
                        status=200,
                        headers=hdr,
                        body=json.dumps({
                            "status": "ok",
                            "workshop": "stand-adults",
                            "title": "Salon Geometrie",
                            "opens": "2026-12-03T09:00:00+01:00",
                            "closes": "2026-12-03T18:00:00+01:00",
                            "boards": ["hex6", "sq20"],
                            "feedback": "stand-event-2026",
                            "audience": "adults",
                            "showMax": False,
                            "now": OPEN_NOW,
                        }),
                    )
                    return
                route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok"}))

            ctx.route("https://script.google.com/**", handle_adults)
            pg = ctx.new_page()
            attach(pg)
            pg.clock.set_fixed_time(OPEN_NOW)
            pg.goto(base_url + "stand/?w=stand-adults#k=secretkey1", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")

            check(stand_calls == ["stand-adults"], f"[{tag}] getStand called for workshop: {stand_calls}")
            check("#k=" not in pg.url, f"[{tag}] workshop key stripped from address bar: {pg.url}")
            check(pg.inner_text("#title") == "Salon Geometrie", f"[{tag}] stand title shown: {pg.inner_text('#title')!r}")
            check(pg.inner_text("#who-label") == "Prénom ou pseudo", f"[{tag}] adults label: {pg.inner_text('#who-label')!r}")
            check(pg.text_content("#consent") == "Votre prénom ou un pseudo s’affiche sur l’écran du stand, pour le classement d’aujourd’hui.", f"[{tag}] adults consent line, in vous: {pg.text_content('#consent')!r}")
            check(pg.text_content("#go") == "C’est parti", f"[{tag}] submit button: {pg.text_content('#go')!r}")
            check(pg.locator("link[rel=manifest]").count() == 0, f"[{tag}] stand/ carries no manifest of its own")
            check(pg.locator("meta[name=darkreader-lock]").count() == 1, f"[{tag}] stand/ carries darkreader-lock")
            check("\u2014" not in pg.inner_text("body"), f"[{tag}] no em dash on stand/")
            check(pg.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), f"[{tag}] no horizontal overflow on step 1")
            check(
                pg.evaluate("['who', 'go'].every(id => document.getElementById(id).getBoundingClientRect().height >= 44)"),
                f"[{tag}] input and OK button at least 44 px tall",
            )

            pg.evaluate(BIP_DISPATCH)
            pg.fill("#who", "tortue")
            with pg.expect_navigation():
                pg.click("#go")
            check(pg.url.endswith("/play/?board=hex6"), f"[{tag}] OK navigates to ../play/?board=hex6: {pg.url}")
            check(pg.evaluate("sessionStorage.getItem('__bip_called')") == "1", f"[{tag}] OK triggers beforeinstallprompt.prompt() before opening play/")
            tk1 = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest') || 'null')")
            check(
                bool(
                    tk1
                    and tk1.get("workshop") == "stand-adults"
                    and tk1.get("token") == "secretkey1"
                    and tk1.get("name") == "tortue"
                    and tk1.get("opens") == "2026-12-03T09:00:00+01:00"
                    and tk1.get("closes") == "2026-12-03T18:00:00+01:00"
                    and tk1.get("audience") == "adults"
                    and re.fullmatch(r"std-[a-z0-9]{12}", tk1.get("device", ""))
                ),
                f"[{tag}] OK wrote valid ticket: {tk1 and (tk1.get('name'), tk1.get('device'), tk1.get('closes'))}",
            )

            # Return to stand/ with valid ticket -> Continuer + the change link
            pg.goto(base_url + "stand/?w=stand-adults", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
            check(
                pg.is_visible("#step2")
                and not pg.is_visible("#step1")
                and pg.inner_text("#name") == "tortue"
                and pg.inner_text("#continue") == "Continuer"
                and pg.get_attribute("#continue", "href") == "../play/?board=hex6"
                and pg.text_content("#change") == "Ce n’est pas moi\u202f: changer de nom",
                f"[{tag}] arrival with valid ticket shows Continuer and the change-of-name link",
            )
            check(pg.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), f"[{tag}] no horizontal overflow on step 2")
            check(
                pg.evaluate("['continue', 'change'].every(id => document.getElementById(id).getBoundingClientRect().height >= 44)"),
                f"[{tag}] Continuer and the change link at least 44 px tall",
            )
            check(not errs, f"[{tag}] no page/console errors on adults flow: {errs[:2]}")
            ctx.close()

            # ---- 2. Pupils getStand + closed getStand + network down with and without kept answer ----
            ctx, errs, attach = make_context(browser, engine_name, size)
            mode = {"kind": "pupils"}

            def handle_modes(route):
                hdr = {"access-control-allow-origin": "*", "content-type": "application/json"}
                if mode["kind"] == "offline":
                    route.abort()
                    return
                if mode["kind"] == "closed":
                    route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "closed"}))
                    return
                route.fulfill(
                    status=200,
                    headers=hdr,
                    body=json.dumps({
                        "status": "ok",
                        "workshop": "stand-pupils",
                        "title": "Journee Gymnase",
                        "opens": "2026-12-03T08:00:00+01:00",
                        "closes": "2026-12-03T16:00:00+01:00",
                        "boards": ["tri8", "sq20"],
                        "audience": "pupils",
                        "showMax": False,
                    }),
                )

            ctx.route("https://script.google.com/**", handle_modes)
            pg = ctx.new_page()
            attach(pg)
            pg.clock.set_fixed_time(OPEN_NOW)

            # Pupils
            pg.goto(base_url + "stand/?w=stand-pupils#k=pupilkey1", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
            check(
                pg.inner_text("#who-label") == "Choisis un pseudo (pas ton vrai nom)"
                and "prénom" not in pg.inner_text("body").lower(),
                f"[{tag}] pupils prompt asks for pseudonym only, never first name: {pg.inner_text('#who-label')!r}",
            )
            check(
                pg.text_content("#consent") == "Ton pseudo s’affiche sur l’écran du stand, pour le classement d’aujourd’hui." and "vous" not in pg.inner_text("body").lower(),
                f"[{tag}] pupils consent line in tu, no vous on the page: {pg.inner_text('#consent')!r}",
            )

            # Network down WITH kept answer for stand-pupils
            mode["kind"] = "offline"
            pg.goto(base_url + "stand/?w=stand-pupils", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
            check(
                pg.inner_text("#title") == "Journee Gymnase"
                and pg.inner_text("#who-label") == "Choisis un pseudo (pas ton vrai nom)",
                f"[{tag}] offline with kept answer restores title and pupils audience",
            )
            pg.fill("#who", "loutre")
            with pg.expect_navigation():
                pg.click("#go")
            tk_pup = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest') || 'null')")
            check(
                pg.url.endswith("/play/?board=tri8")
                and tk_pup
                and tk_pup.get("audience") == "pupils"
                and tk_pup.get("closes") == "2026-12-03T16:00:00+01:00",
                f"[{tag}] offline with kept answer writes pupils ticket and opens tri8: {pg.url}",
            )
            pg.goto(base_url + "stand/?w=stand-pupils", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
            check(
                pg.is_visible("#step2") and pg.text_content("#change") == "Ce n’est pas moi\u202f: changer de pseudo",
                f"[{tag}] a pupil coming back sees the change-of-pseudo link: {pg.text_content('#change')!r}",
            )

            # Network down WITHOUT kept answer (fresh workshop + title in link)
            pg.evaluate("localStorage.removeItem('fc-contest')")
            pg.goto(base_url + "stand/?w=stand-offline-new&title=Foire%20Locale#k=offkey1", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
            check(
                pg.inner_text("#title") == "Foire Locale"
                and pg.inner_text("#who-label") == "Prénom ou pseudo",
                f"[{tag}] offline without kept answer uses link title and default adults prompt",
            )
            pg.fill("#who", "hibou")
            with pg.expect_navigation():
                pg.click("#go")
            tk_off = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest') || 'null')")
            check(
                pg.url.endswith("/play/?board=sq9")
                and tk_off
                and tk_off.get("closes") == "2026-12-04T00:00:00+01:00",
                f"[{tag}] offline default closes at Zurich end-of-day and opens first printed board sq9: {tk_off and tk_off.get('closes')}",
            )

            # Closed getStand answer -> says closed, writes no ticket
            mode["kind"] = "closed"
            pg.goto(base_url + "stand/?w=stand-closed#k=closedkey1", wait_until="domcontentloaded")
            wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
            check(
                not pg.is_visible("#step1")
                and not pg.is_visible("#step2")
                and "fermé" in pg.inner_text("#status").lower(),
                f"[{tag}] closed getStand hides form and shows closed status: {pg.inner_text('#status')!r}",
            )
            pg.evaluate("localStorage.removeItem('fc-contest')")
            pg.evaluate("document.getElementById('who').value = 'intrus'; document.getElementById('form').dispatchEvent(new Event('submit', {cancelable: true}));")
            check(pg.evaluate("localStorage.getItem('fc-contest')") is None, f"[{tag}] closed stand writes no ticket")
            check(not errs, f"[{tag}] no page/console errors across pupils/offline/closed: {errs[:2]}")
            ctx.close()

        # ---- 3. Full player-switch, lab scoreKey, ticket expiry, iPhone no-install, and retours/ visitor check per engine ----
        ctx, errs, attach = make_context(browser, engine_name, (390, 844), ua=IPHONE_UA if engine_name == "webkit" else None)
        fence_posts, survey_posts = [], []
        net = {"fence_online": False}

        def handle_game(route):
            req = route.request
            hdr = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "content-type": "application/json"}
            if req.method == "OPTIONS":
                route.fulfill(status=204, headers=hdr)
                return
            if req.method == "GET":
                qs = parse_qs(urlparse(req.url).query)
                if qs.get("action") == ["getStand"]:
                    route.fulfill(
                        status=200,
                        headers=hdr,
                        body=json.dumps({
                            "status": "ok",
                            "workshop": "stand-live",
                            "title": "Stand Maths",
                            "opens": "2026-12-03T09:00:00+01:00",
                            "closes": "2026-12-03T18:00:00+01:00",
                            "boards": ["tri8", "sq20"],
                            "feedback": "stand-survey-2026",
                            "audience": "adults",
                        }),
                    )
                    return
                route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok"}))
                return
            body = json.loads(req.post_data or "{}")
            if body.get("action") == "submitSurvey":
                survey_posts.append(body)
                route.fulfill(status=200, headers=hdr, body=json.dumps({"status": "ok", "survey_id": "sv-1"}))
                return
            if not net["fence_online"]:
                route.abort()
                return
            fence_posts.append(body)
            route.fulfill(
                status=200,
                headers=hdr,
                body=json.dumps({"status": "ok", "board": body.get("board"), "best": body.get("area"), "record": True, "top": 1, "leader": False}),
            )

        ctx.route("https://script.google.com/**", handle_game)
        pg = ctx.new_page()
        attach(pg)
        pg.clock.set_fixed_time(OPEN_NOW)

        # Player 1 signs up on stand/
        pg.goto(base_url + "stand/?w=stand-live#k=livekey1", wait_until="domcontentloaded")
        wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
        if engine_name == "webkit":
            check(pg.locator("#install, .ios").count() == 0, f"[{engine_name}] iPhone shows no custom install prompt on stand/")
        pg.fill("#who", "tortue")
        with pg.expect_navigation():
            pg.click("#go")
        dev1 = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest')).device")

        # Open triangle-lab (CAMERA_BOARD='tri8' -> scoreKey='tri10') and trigger FenceAnalysis.analyze
        pg.goto(base_url + "triangle-lab/index.html", wait_until="domcontentloaded")
        wait_js(pg, "() => !!(window.FenceContest && window.FenceBoards && typeof FenceBoards.scoreKey === 'function')")
        pg.evaluate("""() => {
          const b = LatticeTriangular.buildBoard({ hexSide: 8 });
          const target = b.cells.find(c => c.i === 0 && c.j === 0 && c.o === 0);
          const tv = LatticeTriangular.cellWorldVertices(target);
          const occ = new Set();
          for (const c of b.cells) {
            if (c === target) continue;
            const cv = LatticeTriangular.cellWorldVertices(c);
            if (cv.some(p => tv.some(q => Math.hypot(p.x - q.x, p.y - q.y) < 1e-6))) {
              occ.add(LatticeTriangular.cellKey(c));
            }
          }
          FenceAnalysis.analyze({ board: b, lattice: LatticeTriangular, occupied: occ });
        }""")
        pg.wait_for_timeout(1100)
        q1 = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest-queue') || '[]')")
        check(
            len(q1) == 1
            and q1[0].get("board") == "tri10"
            and q1[0].get("name") == "tortue"
            and q1[0].get("device") == dev1
            and q1[0].get("token") == "livekey1"
            and q1[0].get("workshop") == "stand-live",
            f"[{engine_name}] triangle-lab notes fence under scoreKey 'tri10' with player 1's identity: {q1}",
        )

        # Return to stand/ and click the change link -> Player 2 ("renard")
        pg.goto(base_url + "stand/?w=stand-live", wait_until="domcontentloaded")
        wait_js(pg, "() => document.body && document.body.dataset.ready === '1'")
        pg.click("#change")
        check(pg.is_visible("#step1") and not pg.is_visible("#step2"), f"[{engine_name}] the change link opens sign-up step")
        pg.fill("#who", "renard")
        with pg.expect_navigation():
            pg.click("#go")
        tk2 = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest'))")
        dev2 = tk2["device"]
        q_after_switch = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest-queue') || '[]')")
        check(
            dev2 != dev1 and tk2["name"] == "renard" and len(q_after_switch) == 1 and q_after_switch[0]["device"] == dev1 and q_after_switch[0]["name"] == "tortue",
            f"[{engine_name}] the change link mints new device ({dev2} != {dev1}) and preserves player 1's queued score",
        )

        # Player 2 notes a fence in square-lab, then network comes online -> both scores sent under their own players
        pg.goto(base_url + "square-lab/index.html", wait_until="domcontentloaded")
        wait_js(pg, "() => !!(window.FenceContest && typeof FenceContest.note === 'function')")
        pg.evaluate("FenceContest.note('sq20', 55)")
        pg.wait_for_timeout(300)
        q_both = pg.evaluate("JSON.parse(localStorage.getItem('fc-contest-queue') || '[]')")
        check(
            len(q_both) == 2 and [(x["name"], x["device"], x["board"]) for x in q_both] == [("tortue", dev1, "tri10"), ("renard", dev2, "sq20")],
            f"[{engine_name}] queue holds each score with its own player: {[(x['name'], x['board']) for x in q_both]}",
        )
        net["fence_online"] = True
        pg.goto(base_url + "square-lab/index.html", wait_until="domcontentloaded")
        pg.wait_for_timeout(1200)
        check(
            [(p["name"], p["device"], p["board"]) for p in fence_posts] == [("tortue", dev1, "tri10"), ("renard", dev2, "sq20")],
            f"[{engine_name}] sync sends each queued score with its own player: {[(p['name'], p['board']) for p in fence_posts]}",
        )

        # retours/ WITH valid ticket sends visitor and updates step-0 disclosure
        pg.goto(base_url + "retours/?e=stand-survey-2026", wait_until="domcontentloaded")
        sub_with = pg.text_content("#w-sub0") or ""
        check(
            "Tes réponses sont reliées à tes parties par un code\u202f; ton pseudo n’y est pas enregistré." in sub_with
            and "jamais" not in sub_with and "anonyme : ni nom, ni adresse" not in sub_with,
            f"[{engine_name}] retours/ with ticket says the answers are tied to the games by a code and hold no pseudonym: {sub_with!r}",
        )
        fill_survey(pg)
        check(
            len(survey_posts) == 1 and survey_posts[0].get("visitor") == dev2,
            f"[{engine_name}] retours/ with ticket sends visitor={survey_posts[0].get('visitor') if survey_posts else None!r}",
        )
        # The same line on the adults' stand (vous), in German (du, and Sie on the stand) and in English: a code, no name in the answers
        for qs, want in (
            ("&w=stand", "Vos réponses sont reliées à vos parties par un code\u202f; votre nom n’y est pas enregistré."),
            ("&lang=de", "Deine Antworten werden über einen Code mit deinen Partien verknüpft; dein Pseudonym wird darin nicht gespeichert."),
            ("&w=stand&lang=de", "Ihre Antworten werden über einen Code mit Ihren Partien verknüpft; Ihr Name wird darin nicht gespeichert."),
            ("&lang=en", "Your answers are linked to your games by a code; your nickname is not stored with them."),
            ("&w=stand&lang=en", "Your answers are linked to your games by a code; your name is not stored with them."),
        ):
            pg.goto(base_url + "retours/?e=stand-survey-2026" + qs, wait_until="domcontentloaded")
            sub = pg.text_content("#w-sub0") or ""
            check(want in sub and not re.search(r"jamais|nie mit|never to", sub), f"[{engine_name}] retours/ {qs} with ticket: {sub!r}")

        # Advance past closes -> ticket is dropped on the next page, and retours/ without ticket omits visitor
        pg.clock.set_fixed_time(AFTER_CLOSES)
        pg.goto(base_url + "hex-lab/index.html", wait_until="domcontentloaded")
        pg.wait_for_timeout(250)
        check(
            pg.evaluate("localStorage.getItem('fc-contest')") is None and pg.locator(".fc-contest").count() == 0,
            f"[{engine_name}] ticket past closes is dropped on the next page and badge is gone",
        )

        survey_posts.clear()
        pg.goto(base_url + "retours/?e=stand-survey-2026", wait_until="domcontentloaded")
        sub_without = pg.inner_text("#w-sub0")
        check(
            "anonyme : ni nom, ni adresse" in sub_without,
            f"[{engine_name}] retours/ without ticket keeps baseline anonymous wording",
        )
        fill_survey(pg)
        check(
            len(survey_posts) == 1 and "visitor" not in survey_posts[0],
            f"[{engine_name}] retours/ without ticket sends no visitor key: {sorted(survey_posts[0].keys()) if survey_posts else []}",
        )
        check(not errs, f"[{engine_name}] no page/console errors in game/survey flow: {errs[:2]}")
        ctx.close()

        # Verify positive probe on current checkout
        exp_ok, attr_ok, _ = probe_expiry_and_attribution(browser, engine_name, base_url)
        check(exp_ok and attr_ok, f"[{engine_name}] probe_expiry_and_attribution passes on current branch")

        # Storage refused: nothing raises, the visit goes on without a ticket; the control serves local() unguarded
        res, serrs = probe_storage_refused(browser, engine_name, base_url)
        check(res["door"] and res["play"] and res["survey"] and "stopped" not in res and not serrs,
              f"[{engine_name}] storage refused: the door lets the visitor in, the visit page opens its lab, the questionnaire sends, no error {res} {serrs[:2]}")
        res, serrs = probe_storage_refused(browser, engine_name, base_url, unguarded=True)
        check(res.get("variant") and any("blocked" in e for e in serrs),
              f"[{engine_name}] control: with local() unguarded, the same visit raises 'blocked' {res} {serrs[:1]}")
        res, serrs = probe_storage_refused(browser, engine_name, base_url, old_queue=True)
        check(res.get("variant") and not res["survey"] and "stopped" not in res,
              f"[{engine_name}] control: with its queue in storage only, the questionnaire sends nothing {res}")
    finally:
        browser.close()


def run_negative_control(pw):
    print(f"\n=== stand_check: negative control against {BEFORE_REF} ===")
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="fc-origin-main-"))
    srv = None
    browser = None
    try:
        p1 = subprocess.Popen(["git", "-C", str(REPO), "archive", BEFORE_REF], stdout=subprocess.PIPE)
        p2 = subprocess.Popen(["tar", "-x", "-C", str(tmp)], stdin=p1.stdout)
        p1.stdout.close()
        rc2 = p2.wait()
        rc1 = p1.wait()
        if rc1 != 0 or rc2 != 0:
            check(False, f"git archive {BEFORE_REF} failed: rc=({rc1}, {rc2})")
            return
        srv, old_base = serve_dir(tmp)
        ctrl_engine = ENGINES[0]
        browser = getattr(pw, ctrl_engine).launch()
        exp_ok, attr_ok, detail = probe_expiry_and_attribution(browser, ctrl_engine, old_base)
        check(
            not exp_ok,
            f"[control {BEFORE_REF}] ticket-expiry check fails as expected on {BEFORE_REF}: kept_after_closes={detail['kept_after_closes']}, badge_count={detail['badge_count']}",
        )
        check(
            not attr_ok,
            f"[control {BEFORE_REF}] queue-attribution check fails as expected on {BEFORE_REF}: queue_keys={detail['queue_entry_keys']}, sent_as={detail['sent_as']}",
        )
    finally:
        if browser:
            browser.close()
        if srv:
            srv.shutdown()
            srv.server_close()
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    own_srv = None
    if len(sys.argv) > 1:
        base_url = sys.argv[1].rstrip("/") + "/"
    else:
        own_srv, base_url = serve_dir(REPO)
    try:
        with sync_playwright() as pw:
            for eng in ENGINES:
                run_engine(pw, eng, base_url)
            run_negative_control(pw)
    finally:
        if own_srv:
            own_srv.shutdown()
            own_srv.server_close()

    print(f"\nstand_check: {count - len(failures)}/{count} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
