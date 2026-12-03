/* Forward table check against FenceBoards.place(id).
 *   node test/forward_place.test.js
 * Every id in FenceForward.PLACE maps to the address implied by FenceBoards.place(id),
 * every printed sheet whose pieces hand over to a non-camera place is present in PLACE,
 * and tri10 and tri13 both lead to the triangle lab. Includes negative controls where
 * tri13 is omitted or pointed at the camera page. */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const FenceBoards = require(path.join(ROOT, "camera/boards.js"));

function loadForward() {
  const src = fs.readFileSync(path.join(ROOT, "camera/forward.js"), "utf8");
  const win = { location: { search: "", replace() {} } };
  const doc = { head: { appendChild() {} }, createElement: () => ({}) };
  vm.runInNewContext(src, { window: win, document: doc, URLSearchParams });
  return win.FenceForward;
}

function addressForPlace(p) {
  if (!p || p.page === "camera") return null;
  if (p.page === "hub" && p.card) return "../index.html#camera=" + p.card;
  if (p.page) return "../" + p.page + "/index.html#camera";
  return null;
}

function expectedPlaceTable(FB) {
  const out = {};
  for (const b of FB.BOARDS) {
    const cur = FB.current(b.id);
    const curDef = cur ? FB.get(cur) : null;
    if (!curDef || !curDef.layout || curDef.layout.v !== 2) continue;
    if (b.current && !FB.handsOverTo(b.id)) continue;
    const addr = addressForPlace(FB.place(b.id));
    if (addr) out[b.id] = addr;
  }
  return out;
}

function validatePlaceTable(table, FB) {
  const errors = [];
  for (const [id, got] of Object.entries(table)) {
    const want = addressForPlace(FB.place(id));
    if (!want || got !== want) {
      errors.push(`${id}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
  }
  const expected = expectedPlaceTable(FB);
  for (const [id, want] of Object.entries(expected)) {
    if (!Object.prototype.hasOwnProperty.call(table, id)) {
      errors.push(`${id}: missing from PLACE (expected ${want})`);
    } else if (table[id] !== want) {
      errors.push(`${id}: PLACE has ${table[id]}, expected ${want}`);
    }
  }
  if (table.tri10 !== "../triangle-lab/index.html#camera") {
    errors.push(`tri10: expected ../triangle-lab/index.html#camera, got ${table.tri10}`);
  }
  if (table.tri13 !== "../triangle-lab/index.html#camera") {
    errors.push(`tri13: expected ../triangle-lab/index.html#camera, got ${table.tri13}`);
  }
  return errors;
}

let fails = 0;
function check(ok, msg) {
  if (!ok) {
    fails += 1;
    console.log("FAIL " + msg);
  } else {
    console.log("PASS " + msg);
  }
}

const fwd = loadForward();
const PLACE = (fwd && fwd.PLACE) || {};

check(typeof FenceBoards.place === "function", "FenceBoards exports place(boardId)");
check(FenceBoards.place("nope") === null, "place(unknown) returns null");

const liveErrors = validatePlaceTable(PLACE, FenceBoards);
check(
  liveErrors.length === 0 && Object.keys(PLACE).length > 0,
  `every id in PLACE (${Object.keys(PLACE).length}) equals the address implied by place(id)${liveErrors.length ? ": " + liveErrors.join("; ") : ""}`
);
check(
  PLACE.tri10 === "../triangle-lab/index.html#camera" && PLACE.tri13 === "../triangle-lab/index.html#camera",
  `tri10 (${PLACE.tri10}) and tri13 (${PLACE.tri13}) lead to the triangle lab`
);

// Negative control 1: copy without tri13 must fail.
const withoutTri13 = Object.assign({}, PLACE);
delete withoutTri13.tri13;
const negMissing = validatePlaceTable(withoutTri13, FenceBoards);
check(
  negMissing.length > 0 && negMissing.some((e) => e.includes("tri13")),
  `negative control (without tri13) fails as expected: ${negMissing.join(" | ")}`
);

// Negative control 2: copy with tri13 pointing at the camera page must fail.
const cameraTri13 = Object.assign({}, PLACE, { tri13: "./?board=tri13&stay" });
const negCamera = validatePlaceTable(cameraTri13, FenceBoards);
check(
  negCamera.length > 0 && negCamera.some((e) => e.includes("tri13")),
  `negative control (tri13 -> camera page) fails as expected: ${negCamera.join(" | ")}`
);

console.log(fails ? `forward_place: ${fails} failed` : "forward_place: all assertions passed");
process.exit(fails ? 1 : 0);
