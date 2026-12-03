/* Ticket validity contract (stand/ticket.js) and contest.js board labels / date absence.
 *   node test/ticket.test.js
 *
 * Verifies:
 *   1. With opens/closes: opens <= now < closes, storage removal on expiry, freePlay state.
 *   2. Without closes: valid only on its created calendar day in Europe/Zurich across
 *      Zurich midnight (winter CET and summer CEST).
 *   3. Phone set to America/New_York (child process TZ=America/New_York): Zurich midnight
 *      still governs tickets without closes, and closes instants match across zones.
 *   4. Neither closes nor created (legacy Cigales / HEP tickets): invalid and removed.
 *   5. contest.js carries no hardcoded date and defines FR/DE/EN/ES labels for all 6 keys.
 *   6. Negative control: the old 22.10 contest.js rule fails the suite.
 */
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const FenceTicket = require("../stand/ticket.js");
const FenceBoards = require("../camera/boards.js");

const ROOT = path.join(__dirname, "..");

function makeStorage(initial) {
  const map = new Map();
  if (initial !== undefined) map.set("fc-contest", typeof initial === "string" ? initial : JSON.stringify(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    has: (k) => map.has(k),
  };
}

// Run assertions against any { isValid(ticket, now), read(storage, now, opts) } implementation
// so the exact same suite serves as negative control against the old 22.10 rule.
function runValiditySuite(impl) {
  const errs = [];
  const must = (cond, msg) => { if (!cond) errs.push(msg); };

  // 1. Ticket with opens and closes
  const timed = {
    api: "https://api.example.test/exec",
    workshop: "stand-2026-12",
    token: "tok12345",
    device: "std-abcd1234",
    name: "tortue",
    opens: "2026-12-03T09:00:00+01:00",
    closes: "2026-12-03T17:00:00+01:00",
    audience: "adults",
    created: "2026-12-03T09:05:00+01:00",
    back: "/stand/?w=stand-2026-12",
  };
  must(impl.isValid(timed, Date.parse("2026-12-03T08:59:59.999+01:00")) === false, "before opens must be invalid");
  must(impl.isValid(timed, Date.parse("2026-12-03T09:00:00.000+01:00")) === true, "at opens must be valid");
  must(impl.isValid(timed, Date.parse("2026-12-03T16:59:59.999+01:00")) === true, "1 ms before closes must be valid");
  must(impl.isValid(timed, Date.parse("2026-12-03T17:00:00.000+01:00")) === false, "at closes must be invalid");

  const stExpired = makeStorage(timed);
  const gotExpired = impl.read(stExpired, Date.parse("2026-12-03T17:00:00+01:00"));
  must(gotExpired === null && !stExpired.has("fc-contest"), "expired ticket must be removed from storage");

  const stOpen = makeStorage(timed);
  const gotOpen = impl.read(stOpen, Date.parse("2026-12-03T12:00:00+01:00"));
  must(gotOpen !== null && stOpen.has("fc-contest"), "open ticket in Dec 2026 must be kept in storage");

  // 2. Ticket without closes: valid only on its created calendar day in Europe/Zurich
  const dayOnlyWinter = {
    workshop: "stand-winter",
    device: "std-wint1234",
    name: "renard",
    created: "2026-12-03T08:15:00+01:00",
  };
  // 2026-12-03T22:59:59.999Z === 2026-12-03T23:59:59.999+01:00 in Zurich
  must(impl.isValid(dayOnlyWinter, Date.parse("2026-12-03T22:59:59.999Z")) === true, "no-closes ticket valid at 23:59:59.999 Zurich (winter)");
  // 2026-12-03T23:00:00.000Z === 2026-12-04T00:00:00.000+01:00 in Zurich (midnight)
  must(impl.isValid(dayOnlyWinter, Date.parse("2026-12-03T23:00:00.000Z")) === false, "no-closes ticket invalid at 00:00:00.000 Zurich midnight (winter)");

  const dayOnlySummer = {
    workshop: "stand-summer",
    device: "std-summ1234",
    name: "loutre",
    created: "2026-07-15T10:00:00+02:00",
  };
  // 2026-07-15T21:59:59.999Z === 2026-07-15T23:59:59.999+02:00 in Zurich
  must(impl.isValid(dayOnlySummer, Date.parse("2026-07-15T21:59:59.999Z")) === true, "no-closes ticket valid at 23:59:59.999 Zurich (summer)");
  // 2026-07-15T22:00:00.000Z === 2026-07-16T00:00:00.000+02:00 in Zurich
  must(impl.isValid(dayOnlySummer, Date.parse("2026-07-15T22:00:00.000Z")) === false, "no-closes ticket invalid at 00:00:00.000 Zurich midnight (summer)");

  // 3. Neither closes nor created (legacy Cigales and HEP tickets on phones)
  const legacyCigales = {
    api: "https://api.example.test/exec",
    workshop: "cigales-2026",
    token: "tok",
    device: "dev-cigales01",
    name: "hibou",
  };
  const legacyHep = {
    api: "https://api.example.test/exec",
    workshop: "hep-2026-12-03",
    token: "tok",
    device: "hep-01234567",
    name: "merle",
  };
  must(impl.isValid(legacyCigales, Date.parse("2026-10-20T12:00:00+02:00")) === false, "legacy Cigales ticket without closes/created must be invalid even before 22.10");
  must(impl.isValid(legacyHep, Date.parse("2026-12-03T11:00:00+01:00")) === false, "legacy HEP ticket without closes/created must be invalid");
  const stLegacy = makeStorage(legacyCigales);
  must(impl.read(stLegacy, Date.parse("2026-10-20T12:00:00+02:00"), { allowFreePlay: true }) === null && !stLegacy.has("fc-contest"),
    "legacy ticket without closes/created must be removed from storage");

  return errs;
}

if (process.env.TICKET_SUB_TZ === "1") {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Phone is in America/New_York (UTC-5 in December)
  // Created 2026-12-03T15:00:00Z = 16:00 Dec 3 Zurich = 10:00 Dec 3 New York
  const t1 = { workshop: "ny-check", device: "std-ny000001", name: "tortue", created: "2026-12-03T15:00:00Z" };
  // At 2026-12-03T22:59:59Z = 23:59:59 Dec 3 Zurich = 17:59:59 Dec 3 New York -> valid
  const okBefore = FenceTicket.isValid(t1, Date.parse("2026-12-03T22:59:59Z"));
  // At 2026-12-03T23:30:00Z = 00:30 Dec 4 Zurich = 18:30 Dec 3 New York (still Dec 3 locally!) -> invalid
  const dropAfter = !FenceTicket.isValid(t1, Date.parse("2026-12-03T23:30:00Z"));
  // Created 2026-12-03T23:30:00Z = 00:30 Dec 4 Zurich = 18:30 Dec 3 New York
  // Checked at 2026-12-04T12:00:00Z = 13:00 Dec 4 Zurich = 07:00 Dec 4 New York (next day in NY, same day in Zurich!) -> valid
  const t2 = { workshop: "ny-check-2", device: "std-ny000002", name: "renard", created: "2026-12-03T23:30:00Z" };
  const sameZurichDay = FenceTicket.isValid(t2, Date.parse("2026-12-04T12:00:00Z"));
  // With explicit closes, checked in New York
  const t3 = { workshop: "ny-closes", device: "std-ny000003", name: "loutre", opens: "2026-12-03T14:00:00+01:00", closes: "2026-12-03T18:00:00+01:00" };
  const closesOk = FenceTicket.isValid(t3, Date.parse("2026-12-03T16:59:59Z")) && !FenceTicket.isValid(t3, Date.parse("2026-12-03T17:00:00Z"));
  const eod = FenceTicket.endOfZurichDay(Date.parse("2026-12-03T15:00:00Z"));
  process.stdout.write(JSON.stringify({ tz, okBefore, dropAfter, sameZurichDay, closesOk, eod }));
  process.exit(0);
}

let count = 0;
const failures = [];
function check(cond, msg) {
  count++;
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) failures.push(msg);
}

const suiteErrs = runValiditySuite(FenceTicket);
check(suiteErrs.length === 0, "validity suite (with/without closes, Zurich midnight winter/summer, legacy drop, storage removal)" + (suiteErrs.length ? ": " + suiteErrs.join("; ") : ""));

// Free-play vs plain stand past closes
const freeTicket = { workshop: "cigales-like", device: "dev-free1234", name: "tortue", closes: "2026-12-03T18:00:00+01:00", freePlay: true };
const plainTicket = { workshop: "stand-plain", device: "dev-plain123", name: "renard", closes: "2026-12-03T18:00:00+01:00" };
const afterMs = Date.parse("2026-12-03T18:01:00+01:00");
check(FenceTicket.isValid(freeTicket, afterMs) === false && FenceTicket.state(freeTicket, afterMs) === "free", "past closes with freePlay: isValid=false, state='free'");
const stFree = makeStorage(freeTicket);
check(FenceTicket.read(stFree, afterMs, { allowFreePlay: true }) !== null && stFree.has("fc-contest"), "contest/sync reader keeps freePlay ticket after closes");
check(FenceTicket.read(stFree, afterMs) === null && !stFree.has("fc-contest"), "door/survey reader without allowFreePlay removes ticket past closes");
const stPlain = makeStorage(plainTicket);
check(FenceTicket.read(stPlain, afterMs, { allowFreePlay: true }) === null && !stPlain.has("fc-contest"), "plain ticket without freePlay is dropped past closes even with allowFreePlay");

// endOfZurichDay winter (+01:00) and summer (+02:00)
check(FenceTicket.endOfZurichDay(Date.parse("2026-12-03T14:00:00Z")) === "2026-12-04T00:00:00+01:00", "endOfZurichDay in winter CET: " + FenceTicket.endOfZurichDay(Date.parse("2026-12-03T14:00:00Z")));
check(FenceTicket.endOfZurichDay(Date.parse("2026-07-15T14:00:00Z")) === "2026-07-16T00:00:00+02:00", "endOfZurichDay in summer CEST: " + FenceTicket.endOfZurichDay(Date.parse("2026-07-15T14:00:00Z")));

// Child process with TZ=America/New_York
const nyRaw = execFileSync(process.execPath, [__filename], {
  env: Object.assign({}, process.env, { TZ: "America/New_York", TICKET_SUB_TZ: "1" }),
  encoding: "utf8",
});
const ny = JSON.parse(nyRaw);
check(ny.tz === "America/New_York" && ny.okBefore && ny.dropAfter && ny.sameZurichDay && ny.closesOk && ny.eod === "2026-12-04T00:00:00+01:00",
  "America/New_York phone obeys Zurich midnight and closes: " + nyRaw);

// contest.js checks: no hardcoded date, and board labels in FR/DE/EN/ES for all 6 server keys
const contestSrc = fs.readFileSync(path.join(ROOT, "contest.js"), "utf8");
check(!/202\d-\d{2}-\d{2}|22\.10/.test(contestSrc), "contest.js contains no hardcoded date");
const allServerKeys = [...new Set(FenceBoards.BOARDS.map((b) => FenceBoards.scoreKey(b.id)).filter(Boolean))].sort();
const mTxt = contestSrc.match(/const TXT_ALL = (\{[\s\S]*?\n  \});/);
const txtObj = mTxt ? vm.runInNewContext("(" + mTxt[1] + ")") : null;
const langLabelErrors = [];
for (const lang of ["fr", "de", "en", "es"]) {
  if (!txtObj || !txtObj[lang] || !txtObj[lang].boards) {
    langLabelErrors.push("missing lang " + lang);
    continue;
  }
  for (const k of allServerKeys) {
    if (typeof txtObj[lang].boards[k] !== "string" || !txtObj[lang].boards[k].trim()) {
      langLabelErrors.push(lang + " missing board label for " + k);
    }
  }
}
check(langLabelErrors.length === 0, "contest.js defines FR/DE/EN/ES labels for all server keys (" + allServerKeys.join(", ") + ")");

// Negative control: today's old contest.js rule (hardcoded end 2026-10-22T19:30:00+02:00, no removal)
const OLD_ENDS = Date.parse("2026-10-22T19:30:00+02:00");
const oldContestRule = {
  isValid(ticket, now) {
    return !!(ticket && ticket.workshop && ticket.device && ticket.name) && now < OLD_ENDS;
  },
  read(storage) {
    const raw = storage.getItem("fc-contest");
    if (!raw) return null;
    const c = JSON.parse(raw);
    return c && c.workshop && c.device && c.name ? c : null;
  },
};
const controlErrs = runValiditySuite(oldContestRule);
check(controlErrs.length >= 5, "negative control (old 22.10 contest.js rule) fails " + controlErrs.length + " checks: " + controlErrs.join(" | "));

// Storage refused (Safari with cookies blocked, a sandboxed frame): reading the global localStorage itself throws,
// before read, write or remove can catch it. local() hands them null instead, and every caller passes it.
{
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { get() { throw new Error("blocked"); }, configurable: true });
  let direct = "";
  try { void localStorage; } catch (e) { direct = e.message; }
  let viaLocal = "";
  try {
    FenceTicket.write(FenceTicket.local(), { workshop: "w", device: "d", name: "n", created: Date.now() });
    FenceTicket.remove(FenceTicket.local());
    viaLocal = String(FenceTicket.read(FenceTicket.local(), Date.now()));
  } catch (e) { viaLocal = "throws " + e.message; }
  if (saved) Object.defineProperty(globalThis, "localStorage", saved); else delete globalThis.localStorage;
  check(direct === "blocked" && viaLocal === "null",
    "storage refused: read, write and remove through local() raise nothing (" + viaLocal + "; control: reading localStorage itself throws '" + direct + "')");
}
const passStorage = ["contest.js", "stand/door.js", "retours/index.html", "cigales/sync.html"].filter(
  (f) => /\b(?:read|write|remove)\(\s*localStorage\b/.test(fs.readFileSync(path.join(ROOT, f), "utf8")));
check(passStorage.length === 0, "every ticket caller passes FenceTicket.local(), never localStorage itself " + JSON.stringify(passStorage));

console.log("\nticket: " + (count - failures.length) + "/" + count + " passed");
process.exit(failures.length ? 1 : 0);
