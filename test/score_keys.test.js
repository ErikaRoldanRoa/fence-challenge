/* Board-key contract: FenceBoards.scoreKey(id) maps every printed sheet to its
 * server key (or null when its pieces do not hand over), and the hub and three
 * labs derive their contest key from it without data-board attributes.
 *   node test/score_keys.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const FenceBoards = require("../camera/boards.js");

const ROOT = path.join(__dirname, "..");

const EXPECTED = {
  sq9: "sq",
  "sq9-v1": "sq",
  hex5: "hex",
  hex4: "hex",
  tri4: "tri",
  "tri4-v1": null,
  sq20: "sq20",
  "sq20-v1": "sq20",
  "sq20-classic": "sq20",
  hex6: "hex6",
  "hex6-v1": "hex6",
  tri8: "tri10",
  tri10: "tri10",
  tri13: "tri10",
};

function auditScoreKey(fn, boards) {
  const errors = [];
  if (typeof fn !== "function") {
    errors.push("scoreKey is not a function");
    return errors;
  }
  for (const b of boards) {
    if (!Object.prototype.hasOwnProperty.call(EXPECTED, b.id)) {
      errors.push("unexpected board in registry without expected scoreKey: " + b.id);
      continue;
    }
    const got = fn(b.id);
    if (got !== EXPECTED[b.id]) {
      errors.push(b.id + ": expected " + JSON.stringify(EXPECTED[b.id]) + ", got " + JSON.stringify(got));
    }
  }
  for (const id of Object.keys(EXPECTED)) {
    if (!boards.some((b) => b.id === id)) {
      errors.push("missing board from registry: " + id);
    }
  }
  for (const bad of [null, undefined, "", "unknown", "tri99"]) {
    if (fn(bad) !== null) {
      errors.push("unknown id " + JSON.stringify(bad) + " should return null, got " + JSON.stringify(fn(bad)));
    }
  }
  return errors;
}

let count = 0;
const failures = [];
function check(cond, msg) {
  count++;
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) failures.push(msg);
}

const exportedKeys = Object.keys(FenceBoards);
check(exportedKeys[0] === "scoreKey" && exportedKeys[1] === "BOARDS", "scoreKey is the first exported property before BOARDS: " + exportedKeys.slice(0, 3).join(", "));

const realErrors = auditScoreKey(FenceBoards.scoreKey, FenceBoards.BOARDS);
check(realErrors.length === 0, "every printed and v1 sheet maps to its expected server key (tri4-v1 -> null)" + (realErrors.length ? ": " + realErrors.join("; ") : ""));

for (const page of ["index.html", "square-lab/index.html", "hex-lab/index.html", "triangle-lab/index.html"]) {
  const html = fs.readFileSync(path.join(ROOT, page), "utf8");
  const hasContest = /<script\b[^>]*\bsrc="[^"]*contest\.js(?:\?[^"]*)?"[^>]*>/.test(html);
  const hasDataBoard = /<script\b[^>]*\bsrc="[^"]*contest\.js(?:\?[^"]*)?"[^>]*\bdata-board=/.test(html);
  check(hasContest && !hasDataBoard, page + " loads contest.js with no data-board attribute");
}

for (const [lab, cam, want] of [
  ["square-lab", "sq20", "sq20"],
  ["hex-lab", "hex6", "hex6"],
  ["triangle-lab", "tri8", "tri10"],
]) {
  const appSrc = fs.readFileSync(path.join(ROOT, lab, "app.js"), "utf8");
  const m = /const\s+CAMERA_BOARD\s*=\s*"([^"]+)"/.exec(appSrc);
  check(!!m && m[1] === cam && FenceBoards.scoreKey(m[1]) === want, lab + " CAMERA_BOARD=" + (m && m[1]) + " -> scoreKey " + want);
}

// Negative controls: wrong tables must fail auditScoreKey.
const wrongTri = (id) => (id === "tri8" || id === "tri10" || id === "tri13" ? "tri8" : FenceBoards.scoreKey(id));
const wrongTriErrs = auditScoreKey(wrongTri, FenceBoards.BOARDS);
check(wrongTriErrs.length === 3, "negative control (wrong tri8 table) fails as expected: " + wrongTriErrs.join(" | "));

const wrongV1 = (id) => (id === "tri4-v1" ? "tri" : FenceBoards.scoreKey(id));
const wrongV1Errs = auditScoreKey(wrongV1, FenceBoards.BOARDS);
check(wrongV1Errs.length === 1 && wrongV1Errs[0].includes("tri4-v1"), "negative control (tri4-v1 non-null) fails as expected: " + wrongV1Errs.join(" | "));

console.log("\nscore_keys: " + (count - failures.length) + "/" + count + " passed");
process.exit(failures.length ? 1 : 0);
