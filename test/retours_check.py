"""The questionnaire page (retours/index.html): the words of a workshop, of a contest and of an adult stand (HEP), the answer that is sent, the offline queue, an event id that is hostile, phone and desktop widths.

Usage: python3 test/retours_check.py <base-url> [--browser chromium|webkit|firefox] [--width 390|1280]

The network is faked: the contest's server is answered by this script, so every case is reached on purpose. Checked: the page says « atelier » for an ordinary event,
« concours » for the Cigales' event (or &w=concours), and « stand » in « vous » with role options for adult stand events (2026-12-03-hep-foire-maths); the default and
contest pages stay byte-identical in what they show and send; the one POST carries the instrument, the event, the answers (age or role, never both) and nothing else;
a send with no network is kept and goes out once the network is back, exactly once; an event id is reduced to letters, digits and dashes; nothing scrolls sideways on a
320 px screen or at the tested width at any step; the focus follows the question."""
import argparse, atexit, functools, http.server, json, os, pathlib, re, sys, threading

from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument("base_url", nargs="?")
ap.add_argument("--browser", default=os.environ.get("FC_BROWSER", "chromium"), choices=("chromium", "webkit", "firefox"))
ap.add_argument("--width", type=int, default=int(os.environ.get("FC_WIDTH", "390")))
args = ap.parse_args()

if args.base_url:
    BASE = args.base_url.rstrip("/") + "/"
else:
    class _Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass
    _srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(_Quiet, directory=str(pathlib.Path(__file__).resolve().parent.parent)))
    threading.Thread(target=_srv.serve_forever, daemon=True).start()
    atexit.register(lambda: (_srv.shutdown(), _srv.server_close()))
    BASE = f"http://127.0.0.1:{_srv.server_address[1]}/"
ENGINE = args.browser
MAIN_SIZE = (args.width, 900 if args.width >= 900 else 844)
failures, count = [], 0
CIGALES = "2026-10-22-cirm-cigales-enchivas"
CY = "2026-10-10-cy-fence-challenge"
HEP = "2026-12-03-hep-foire-maths"
print(f"retours_check: engine={ENGINE} viewport={MAIN_SIZE[0]}x{MAIN_SIZE[1]}")


def check(cond, msg):
    global count
    count += 1
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        failures.append(msg)


def page(browser, query, size=None, online=True):
    size = size or MAIN_SIZE
    ctx = browser.new_context(viewport={"width": size[0], "height": size[1]})
    pg = ctx.new_page()
    posts, errs = [], []
    state = {"online": online}
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.on("console", lambda m: errs.append(m.text) if m.type == "error" and "ERR_" not in m.text and "Failed to load resource" not in m.text and not ("CORS request did not succeed" in m.text and "script.google.com" in m.text) else None)

    def handle(route):
        if not state["online"]:
            route.abort()
            return
        posts.append(json.loads(route.request.post_data or "{}"))
        route.fulfill(status=200, headers={"access-control-allow-origin": "*", "content-type": "application/json"}, body=json.dumps({"status": "ok", "survey_id": "s-test"}))

    pg.route("https://script.google.com/**", handle)
    pg.goto(BASE + "retours/" + query, wait_until="domcontentloaded")
    pg.wait_for_timeout(250)
    return ctx, pg, posts, errs, state


def all_text(pg):
    """The words of every step, shown or not."""
    return pg.evaluate("[...document.querySelectorAll('main')].map(m => m.textContent).join(' ')")


def fill_in(pg):
    pg.click("[data-step='0'] [data-next]")
    for v in ("amusant", "fascinant"):
        pg.click(f"#adj .opt[data-v='{v}']")
    pg.click("[data-step='1'] [data-next]")
    pg.click("[data-one='understood'] .opt[data-v='yes']")
    pg.click("[data-step='2'] [data-next]")
    pg.click("[data-one='feeling'] .opt[data-v='interested']")
    pg.click("[data-step='3'] [data-next]")
    for i, k in enumerate(["time_flew", "relevant", "like_class", "more", "demanding"]):
        pg.click(f"#likert .stmt:nth-child({i + 1}) .opt[data-v='{(i % 4) + 1}']")
    pg.click("[data-step='4'] [data-next]")
    pg.click("[data-one='age'] .opt[data-v='15-18']")


def fill_in_hep(pg, role="etudiant_hep"):
    pg.click("[data-step='0'] [data-next]")
    for v in ("amusant", "fascinant"):
        pg.click(f"#adj .opt[data-v='{v}']")
    pg.click("[data-step='1'] [data-next]")
    pg.click("[data-one='understood'] .opt[data-v='yes']")
    pg.click("[data-step='2'] [data-next]")
    pg.click("[data-one='feeling'] .opt[data-v='interested']")
    pg.click("[data-step='3'] [data-next]")
    for i in range(5):
        pg.click(f"#likert .stmt:nth-child({i + 1}) .opt[data-v='{(i % 4) + 1}']")
    pg.click("[data-step='4'] [data-next]")
    pg.click(f"[data-one='role'] .opt[data-v='{role}']")


def snapshot_page(pg):
    """Exact visible wording of every step, option and statement on the page."""
    return pg.evaluate("""() => ({
      title: document.title,
      kicker: document.querySelector('.kicker span').textContent,
      steps: [...document.querySelectorAll('.step')].map(s => ({
        step: s.dataset.step,
        h: (s.querySelector('h1, h2') || {}).textContent || '',
        sub: (s.querySelector('p.sub') || {}).textContent || '',
        note: (s.querySelector('p.note') || {}).textContent || '',
        pending: (s.querySelector('#pending') || {}).textContent || '',
        buttons: [...s.querySelectorAll('.nav button')].map(b => [b.textContent, b.getAttribute('aria-label') || '']),
      })),
      adj: [...document.querySelectorAll('#adj .opt')].map(b => [b.dataset.v, b.textContent]),
      understood: [...document.querySelectorAll("[data-one='understood'] .opt")].map(b => [b.dataset.v, b.textContent]),
      feeling: [...document.querySelectorAll("[data-one='feeling'] .opt")].map(b => [b.dataset.v, b.querySelector('.t').textContent, b.querySelector('.d').textContent]),
      stmts: [...document.querySelectorAll('#likert .stmt p')].map(p => p.textContent),
      scale: [...document.querySelectorAll('#likert .stmt:first-child .scale .opt')].map(b => [b.dataset.v, b.textContent]),
      q5_key: (document.querySelector("[data-step='5'] [data-one]") || {}).dataset ? document.querySelector("[data-step='5'] [data-one]").dataset.one : '',
      q5_opts: [...document.querySelectorAll("[data-step='5'] [data-one] .opt")].map(b => [b.dataset.v, b.textContent]),
    })""")


EXPECTED_ADJ = [
    ["amusant", "Amusant"], ["captivant", "Captivant"], ["stressant", "Stressant"], ["rien-de-special", "Rien de spécial"],
    ["terne", "Terne"], ["acceptable", "Acceptable"], ["agreable", "Agréable"], ["fascinant", "Fascinant"],
    ["stimulant", "Stimulant"], ["extraordinaire", "Extraordinaire"], ["drole", "Drôle"], ["interessant", "Intéressant"],
    ["haletant", "Haletant"], ["ennuyeux", "Ennuyeux"], ["correct", "Correct"], ["surprenant", "Surprenant"],
]
EXPECTED_UNDERSTOOD = [["no", "Je n'ai pas compris"], ["partly", "J'ai compris en partie"], ["yes", "J'ai compris"]]
EXPECTED_SCALE = [["1", "Pas du tout d'accord"], ["2", "Pas d'accord"], ["3", "D'accord"], ["4", "Très en accord"]]
EXPECTED_AGES = [["6-9", "6 à 9 ans"], ["10-14", "10 à 14 ans"], ["15-18", "15 à 18 ans"], ["adult", "Plus de 18 ans"]]
EXPECTED_ROLES = [["etudiant_hep", "étudiant·e HEP"], ["enseignant", "enseignant·e"], ["formateur", "formateur·trice"], ["autre", "autre"]]


def expected_tu_snapshot(noun):
    is_c = noun == "concours"
    the_noun = "le concours" if is_c else "l'atelier"
    this_noun = "ce concours" if is_c else "cet atelier"
    next_noun = "concours" if is_c else "ateliers"
    return {
        "title": "Ton avis · Fence Challenge",
        "kicker": "Fence Challenge · questionnaire",
        "steps": [
            {"step": "0", "h": "Ton avis compte",
             "sub": f"Cinq petites questions sur {the_noun} du Fence Challenge. Une minute, et c'est anonyme : ni nom, ni adresse.",
             "note": f"Les réponses servent à améliorer les prochains {next_noun}.", "pending": "", "buttons": [["Commencer", ""]]},
            {"step": "1", "h": f"Comment s'est passé {this_noun} ?",
             "sub": "Choisis les adjectifs qui décrivent ton expérience, autant que tu veux.", "note": "", "pending": "",
             "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
            {"step": "2", "h": "Comment évalues-tu ton apprentissage ?", "sub": "Est-ce que tu estimes avoir bien compris le sujet ?", "note": "", "pending": "",
             "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
            {"step": "3", "h": f"Quel mot décrit le mieux ton ressenti pendant {the_noun} ?", "sub": "Un seul choix.", "note": "", "pending": "",
             "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
            {"step": "4", "h": "Es-tu d'accord ?", "sub": "Pour chaque phrase, choisis la réponse qui décrit le mieux à quel point tu es d'accord.", "note": "", "pending": "",
             "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
            {"step": "5", "h": "Pour finir : tu as…", "sub": "Un seul choix.", "note": "", "pending": "",
             "buttons": [["←", "Question précédente"], ["Envoyer", ""]]},
            {"step": "6", "h": "Merci\xa0!", "sub": f"Ta réponse est enregistrée. Elle nous aide à améliorer les prochains {next_noun}.",
             "note": "Retour au Fence Challenge", "pending": "Pas de réseau pour l'instant : ta réponse partira toute seule dès que la connexion revient.",
             "buttons": [["Nouvelle réponse", ""]]},
        ],
        "adj": EXPECTED_ADJ,
        "understood": EXPECTED_UNDERSTOOD,
        "feeling": [
            ["very_bored", "Très ennuyé·e", "Je me suis ennuyé·e et j'aurais souhaité faire autre chose à la place."],
            ["not_interested", "Pas intéressé·e", "J'ai suivi l'activité mais cela ne m'intéressait pas d'en savoir plus."],
            ["interested", "Intéressé·e", f"J'étais assez intéressé·e par ce que nous avons fait et {the_noun} était agréable."],
            ["very_interested", "Très intéressé·e", f"J'étais très intéressé·e et {the_noun} était bien amusant et/ou captivant."],
        ],
        "stmts": [
            "Le temps a filé.",
            f"Le contenu de {this_noun} était pertinent par rapport à ma vie quotidienne.",
            "L'activité de ce concours ressemble à ce qu'on fait tous les jours en classe." if is_c else "L'activité d'aujourd'hui ressemble à ce qu'on fait tous les jours en classe.",
            "J'aimerais réaliser plus d'activités comme celle-ci.",
            f"Le contenu de {this_noun} était exigeant pour moi.",
        ],
        "scale": EXPECTED_SCALE,
        "q5_key": "age",
        "q5_opts": EXPECTED_AGES,
    }


EXPECTED_HEP_SNAPSHOT = {
    "title": "Votre avis · Fence Challenge",
    "kicker": "Fence Challenge · questionnaire",
    "steps": [
        {"step": "0", "h": "Votre avis compte",
         "sub": "Cinq petites questions sur le stand du Fence Challenge. Une minute, et c'est anonyme : ni nom, ni adresse.",
         "note": "Les réponses servent à améliorer les prochains stands.", "pending": "", "buttons": [["Commencer", ""]]},
        {"step": "1", "h": "Comment s'est passé ce stand ?",
         "sub": "Choisissez les adjectifs qui décrivent votre expérience, autant que vous voulez.", "note": "", "pending": "",
         "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
        {"step": "2", "h": "Comment évaluez-vous votre apprentissage ?", "sub": "Estimez-vous avoir bien compris le sujet ?", "note": "", "pending": "",
         "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
        {"step": "3", "h": "Quel mot décrit le mieux votre ressenti pendant le stand ?", "sub": "Un seul choix.", "note": "", "pending": "",
         "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
        {"step": "4", "h": "Êtes-vous d'accord ?", "sub": "Pour chaque phrase, choisissez la réponse qui décrit le mieux à quel point vous êtes d'accord.", "note": "", "pending": "",
         "buttons": [["←", "Question précédente"], ["Suivant", ""]]},
        {"step": "5", "h": "Pour finir : vous êtes…", "sub": "Un seul choix.", "note": "", "pending": "",
         "buttons": [["←", "Question précédente"], ["Envoyer", ""]]},
        {"step": "6", "h": "Merci\xa0!", "sub": "Votre réponse est enregistrée. Elle nous aide à améliorer les prochains stands.",
         "note": "Retour au Fence Challenge", "pending": "Pas de réseau pour l'instant : votre réponse partira toute seule dès que la connexion revient.",
         "buttons": [["Nouvelle réponse", ""]]},
    ],
    "adj": EXPECTED_ADJ,
    "understood": EXPECTED_UNDERSTOOD,
    "feeling": [
        ["very_bored", "Très ennuyé·e", "Je me suis ennuyé·e et j'aurais souhaité faire autre chose à la place."],
        ["not_interested", "Pas intéressé·e", "J'ai suivi l'activité mais cela ne m'intéressait pas d'en savoir plus."],
        ["interested", "Intéressé·e", "J'étais assez intéressé·e par ce que nous avons fait et le stand était agréable."],
        ["very_interested", "Très intéressé·e", "J'étais très intéressé·e et le stand était bien amusant et/ou captivant."],
    ],
    "stmts": [
        "Le temps a filé.",
        "Le contenu de ce stand était pertinent par rapport à ma vie quotidienne.",
        "L'activité d'aujourd'hui ressemble à ce qu'on fait tous les jours en classe.",
        "J'aimerais réaliser plus d'activités comme celle-ci.",
        "Le contenu de ce stand était exigeant pour moi.",
    ],
    "scale": EXPECTED_SCALE,
    "q5_key": "role",
    "q5_opts": EXPECTED_ROLES,
}


with sync_playwright() as p:
    browser = getattr(p, ENGINE).launch()

    # ---- the words: a workshop says « atelier », a contest says « concours », never both ----
    ctx, pg, posts, errs, _ = page(browser, f"?e={CY}")
    t = all_text(pg)
    check("atelier" in t and "concours" not in t, "an ordinary event: « atelier » everywhere, no « concours »")
    check(pg.inner_text("#w-q1") == "Comment s'est passé cet atelier ?", f"the first question is the instrument's own: {pg.inner_text('#w-q1')!r}")
    ctx.close()

    ctx, pg, posts, errs, _ = page(browser, f"?e={CIGALES}")
    t = all_text(pg)
    check("concours" in t and "atelier" not in t, f"the Cigales' event: « concours » everywhere, no « atelier »: {re.findall(r'.{25}atelier.{15}', t)[:2]}")
    want = {"#w-sub0": "Cinq petites questions sur le concours du Fence Challenge.", "#w-q1": "Comment s'est passé ce concours ?", "#w-q3": "ressenti pendant le concours ?",
            "#w-feel-interested": "le concours était agréable.", "#w-feel-very": "le concours était bien amusant", "#w-done": "prochains concours.", "#w-note0": "prochains concours."}
    bad = [k for k, v in want.items() if v not in pg.inner_text(k) and v not in pg.text_content(k)]
    check(not bad, f"the questions, the two feelings and the thanks follow: {bad}")
    stm = pg.eval_on_selector_all("#likert .stmt p", "els => els.map(e => e.textContent)")
    check(stm[1] == "Le contenu de ce concours était pertinent par rapport à ma vie quotidienne." and stm[2] == "L'activité de ce concours ressemble à ce qu'on fait tous les jours en classe."
          and stm[4] == "Le contenu de ce concours était exigeant pour moi." and stm[0] == "Le temps a filé." and stm[3] == "J'aimerais réaliser plus d'activités comme celle-ci.", f"the five statements, the two without the noun untouched: {stm}")
    check(not errs, f"no console error {errs[:2]}")
    ctx.close()

    ctx, pg, posts, errs, _ = page(browser, "?e=un-autre-evenement&w=concours")
    check("concours" in all_text(pg) and "atelier" not in all_text(pg), "any event can ask for the contest's words with &w=concours")
    ctx.close()

    # ---- what is sent ----
    ctx, pg, posts, errs, _ = page(browser, f"?e={CIGALES}")
    check(pg.inner_text("#adjCount") == "0 choisi", "no adjective chosen yet")
    fill_in(pg)
    pg.click("#send")
    pg.wait_for_timeout(600)
    check(len(posts) == 1, f"one send, one POST: {len(posts)}")
    b = posts[0] if posts else {}
    check(b.get("action") == "submitSurvey" and b.get("instrument") == "les-adapted-v1" and b.get("event") == CIGALES and b.get("mode") == "online" and b.get("lang") == "fr", f"the action, the instrument, the event, the mode, the language: {({k: b.get(k) for k in ('action', 'instrument', 'event', 'mode', 'lang')})}")
    a = b.get("answers", {})
    check(sorted(a.get("adjectives", [])) == ["amusant", "fascinant"] and a.get("understood") == "yes" and a.get("feeling") == "interested" and a.get("age") == "15-18"
          and a.get("likert") == {"time_flew": 1, "relevant": 2, "like_class": 3, "more": 4, "demanding": 1}, f"the answers, key by key: {a}")
    check(set(b.keys()) == {"action", "instrument", "event", "mode", "lang", "origin", "client_id", "hp", "answers"} and b.get("hp") == "" and len(b.get("client_id", "")) >= 8, f"nothing else leaves the phone: {sorted(b.keys())}")
    check(pg.evaluate("JSON.parse(localStorage.getItem('fcSurveyQueue') || '[]').length") == 0, "and the queue is empty once the server said ok")
    check(pg.locator("[data-step='6'].show").count() == 1 and "Merci" in pg.inner_text("[data-step='6']"), "the thanks are shown")
    # a second answer from the same phone is another answer
    pg.click("#again")
    check(pg.locator("[data-step='0'].show").count() == 1 and pg.inner_text("#adjCount") == "0 choisi", "« Nouvelle réponse » starts again, empty")
    fill_in(pg)
    pg.click("#send")
    pg.wait_for_timeout(500)
    check(len(posts) == 2 and posts[0]["client_id"] != posts[1]["client_id"], "a new answer has its own idempotency key")
    check(not errs, f"no console error {errs[:2]}")
    ctx.close()

    # ---- no network: the answer is kept and goes out once, when the network is back ----
    ctx, pg, posts, errs, state = page(browser, f"?e={CIGALES}", online=False)
    fill_in(pg)
    pg.click("#send")
    pg.wait_for_timeout(900)
    q = pg.evaluate("JSON.parse(localStorage.getItem('fcSurveyQueue') || '[]')")
    check(len(q) == 1 and q[0]["event"] == CIGALES and len(posts) == 0, f"offline: the answer waits on the phone ({len(q)} in the queue, {len(posts)} sent)")
    check(pg.is_visible("#pending") and "Pas de réseau" in pg.inner_text("#pending"), "and the page says so")
    state["online"] = True
    pg.evaluate("window.dispatchEvent(new Event('online'))")
    pg.wait_for_timeout(900)
    check(len(posts) == 1 and pg.evaluate("JSON.parse(localStorage.getItem('fcSurveyQueue') || '[]').length") == 0, f"back online: it goes out once and the queue empties ({len(posts)} sent)")
    pg.evaluate("window.dispatchEvent(new Event('online'))")
    pg.wait_for_timeout(500)
    check(len(posts) == 1, "and a second « online » sends nothing more")
    ctx.close()

    # ---- an event id that is hostile is reduced to letters, digits and dashes ----
    ctx, pg, posts, errs, _ = page(browser, "?e=%3Cimg%20src%3Dx%3E%22%3EÉvè%20N%C3%A8me_2026%2F..%2F")
    fill_in(pg)
    pg.click("#send")
    pg.wait_for_timeout(500)
    ev = posts[0]["event"] if posts else None
    check(ev is not None and re.fullmatch(r"[a-z0-9-]+", ev) is not None and len(ev) <= 80, f"the event id is clean: {ev!r}")
    check(pg.locator("img").count() == 0, "and nothing was injected into the page")
    ctx.close()
    ctx, pg, posts, errs, _ = page(browser, "")
    fill_in(pg)
    pg.click("#send")
    pg.wait_for_timeout(500)
    check(posts and posts[0]["event"] == "fence-challenge", f"with no event the id is the default one: {posts[0]['event'] if posts else None}")
    ctx.close()

    # ---- a small phone: nothing scrolls sideways at any step, the focus follows the question ----
    ctx, pg, posts, errs, _ = page(browser, f"?e={CIGALES}", size=(320, 640))
    widths, focus = [], []
    pg.click("[data-step='0'] [data-next]")
    for n in range(1, 6):
        widths.append(pg.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"))
        focus.append(pg.evaluate("document.activeElement && document.activeElement.tagName") in ("H1", "H2"))
        if n == 1:
            pg.click("#adj .opt[data-v='amusant']")
        pg.click(f"[data-step='{n}'] [data-next]") if n < 5 else None
    check(all(widths), f"320 px: no sideways scroll at any of the five questions: {widths}")
    check(all(focus), f"the focus lands on the question's title at each step: {focus}")
    check(pg.evaluate("[...document.querySelectorAll('.opt')].every(b => b.getBoundingClientRect().height === 0 || b.getBoundingClientRect().height >= 40)"), "every choice is at least 40 px tall")
    check(not errs, f"no console error {errs[:2]}")
    ctx.close()

    # ---- byte-identical snapshot & payload check on default and Cigales pages ----
    for q_str, label, want_snap, want_ev in (("", "default page", expected_tu_snapshot("atelier"), "fence-challenge"),
                                             (f"?e={CY}", "CY atelier page", expected_tu_snapshot("atelier"), CY),
                                             (f"?e={CIGALES}", "Cigales contest page", expected_tu_snapshot("concours"), CIGALES)):
        ctx, pg, posts, errs, _ = page(browser, q_str)
        got_snap = snapshot_page(pg)
        check(got_snap == want_snap, f"{label}: visible snapshot is byte-identical to baseline")
        fill_in(pg)
        pg.click("#send")
        pg.wait_for_timeout(500)
        ans = posts[0].get("answers", {}) if posts else {}
        check(set(ans.keys()) == {"adjectives", "understood", "feeling", "likert", "age"} and "role" not in ans and posts[0].get("event") == want_ev,
              f"{label}: sent answers shape is byte-identical (has age, no role): {sorted(ans.keys())}")
        check(not errs, f"{label}: no console error {errs[:2]}")
        ctx.close()

    # ---- HEP adult stand variant (2026-12-03-hep-foire-maths): « vous », « stand », role options, no age ----
    ctx, pg, posts, errs, _ = page(browser, f"?e={HEP}")
    hep_snap = snapshot_page(pg)
    check(hep_snap == EXPECTED_HEP_SNAPSHOT, "HEP event: full visible snapshot matches « vous » + « stand » + role options")
    hep_text = all_text(pg) + " " + pg.title()
    check("stand" in hep_text and "atelier" not in hep_text.lower() and "concours" not in hep_text.lower(),
          "HEP event: « stand » everywhere, never « atelier » or « concours »")
    tu_hits = re.findall(r".{0,15}\b(?:tu|ton|ta|tes|te|choisis|évalues|estimes)\b.{0,15}", hep_text, re.I)
    check(not tu_hits, f"HEP event: zero tutoiement in page text and title: {tu_hits}")
    check("—" not in hep_text, "HEP event: no em dash anywhere")
    has_role_group = pg.locator("[data-one='age']").count() == 0 and pg.locator("[data-one='role'] .opt").count() == 4
    check(has_role_group, "HEP event: role group replaces age group")
    check(pg.locator("[data-step='0'] h1 .grad").text_content() == "compte", "HEP event: gradient span on « compte » preserved")

    # Layout at tested viewport (390 px or desktop) across all steps
    hep_widths, hep_focus = [], []
    pg.click("[data-step='0'] [data-next]")
    for n in range(1, 6):
        hep_widths.append(pg.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"))
        hep_focus.append(pg.evaluate("document.activeElement && document.activeElement.tagName") in ("H1", "H2"))
        if n == 1:
            pg.click("#adj .opt[data-v='amusant']")
            pg.click("#adj .opt[data-v='fascinant']")
        elif n == 2:
            pg.click("[data-one='understood'] .opt[data-v='yes']")
        elif n == 3:
            pg.click("[data-one='feeling'] .opt[data-v='interested']")
        elif n == 4:
            for i in range(5):
                pg.click(f"#likert .stmt:nth-child({i + 1}) .opt[data-v='{(i % 4) + 1}']")
        elif n == 5 and has_role_group:
            pg.click("[data-one='role'] .opt[data-v='etudiant_hep']")
        if n < 5:
            pg.click(f"[data-step='{n}'] [data-next]")
    check(all(hep_widths), f"HEP at {MAIN_SIZE[0]} px: no sideways scroll at any step: {hep_widths}")
    check(all(hep_focus), f"HEP at {MAIN_SIZE[0]} px: focus lands on question title at each step: {hep_focus}")
    check(pg.evaluate("[...document.querySelectorAll('.opt')].every(b => b.getBoundingClientRect().height === 0 || b.getBoundingClientRect().height >= 40)"),
          f"HEP at {MAIN_SIZE[0]} px: every choice is at least 40 px tall")
    pg.click("#send")
    pg.wait_for_timeout(600)
    check(len(posts) == 1, f"HEP: one send, one POST: {len(posts)}")
    hb = posts[0] if posts else {}
    ha = hb.get("answers", {})
    check(hb.get("action") == "submitSurvey" and hb.get("instrument") == "les-adapted-v1" and hb.get("event") == HEP and hb.get("mode") == "online" and hb.get("lang") == "fr",
          f"HEP: envelope fields: {({k: hb.get(k) for k in ('action', 'instrument', 'event', 'mode', 'lang')})}")
    check(set(ha.keys()) == {"adjectives", "understood", "feeling", "likert", "role"} and "age" not in ha
          and sorted(ha.get("adjectives", [])) == ["amusant", "fascinant"] and ha.get("understood") == "yes" and ha.get("feeling") == "interested"
          and ha.get("likert") == {"time_flew": 1, "relevant": 2, "like_class": 3, "more": 4, "demanding": 1} and ha.get("role") == "etudiant_hep",
          f"HEP: answers carry role=etudiant_hep and no age: {ha}")
    # Test the other three role values and « Nouvelle réponse » reset
    for rv in ("enseignant", "formateur", "autre"):
        if not has_role_group:
            check(False, f"HEP: role={rv} sent with no age (missing role group)")
            continue
        pg.click("#again")
        check(pg.locator("[data-step='0'].show").count() == 1 and pg.evaluate("[...document.querySelectorAll(\"[data-one='role'] .opt\")].every(b => b.getAttribute('aria-pressed') === 'false')"),
              f"HEP: « Nouvelle réponse » resets before role={rv}")
        fill_in_hep(pg, role=rv)
        pg.click("#send")
        pg.wait_for_timeout(500)
        got_a = posts[-1].get("answers", {}) if posts else {}
        check(got_a.get("role") == rv and "age" not in got_a, f"HEP: role={rv} sent with no age")
    check(not errs, f"HEP: no console error {errs[:2]}")
    ctx.close()

    # ---- HEP offline queue & 320 px phone check ----
    ctx, pg, posts, errs, state = page(browser, f"?e={HEP}", size=(320, 640), online=False)
    w320 = []
    pg.click("[data-step='0'] [data-next]")
    for n in range(1, 6):
        w320.append(pg.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"))
        if n == 5:
            if has_role_group:
                pg.click("[data-one='role'] .opt[data-v='enseignant']")
            else:
                pg.click("[data-one='age'] .opt[data-v='adult']")
        else:
            pg.click(f"[data-step='{n}'] [data-next]")
    check(all(w320), f"HEP 320 px: no sideways scroll at any step: {w320}")
    pg.click("#send")
    pg.wait_for_timeout(900)
    check(pg.is_visible("#pending") and "votre réponse" in pg.inner_text("#pending") and len(posts) == 0,
          "HEP offline: pending note in « vous » shown and answer queued")
    state["online"] = True
    pg.evaluate("window.dispatchEvent(new Event('online'))")
    pg.wait_for_timeout(900)
    check(len(posts) == 1 and posts[0].get("answers", {}).get("role") == "enseignant" and "age" not in posts[0].get("answers", {}),
          "HEP back online: queued role answer flushes once with no age")
    check(not errs, f"HEP offline/320px: no console error {errs[:2]}")
    sw_src = ctx.request.get(BASE + "sw.js").text()
    m_sw = re.search(r"const VERSION = '([^']+)';", sw_src)
    sw_ver = m_sw.group(1) if m_sw else ""
    check(sw_ver > "2026-11-11a", f"service worker cache VERSION bumped past 2026-11-11a: {sw_ver!r}")
    ctx.close()

    ctx, pg, posts, errs, _ = page(browser, "?e=autre-foire-adultes&w=stand")
    check(snapshot_page(pg) == EXPECTED_HEP_SNAPSHOT, "any event can ask for the adult stand variant with &w=stand")
    ctx.close()
    browser.close()

print(f"\nresults: {count - len(failures)}/{count} passed")
sys.exit(1 if failures else 0)
