/* Printable boards check against FenceBoards.isPrintable and FenceKit.BOARD_IDS.
 *   node test/printable_boards.test.js
 * Printable triangle boards are exactly tri4 and tri8 (never tri10 or tri13),
 * and kit/kit.js offers only printable boards. */
"use strict";

const path = require("path");

const ROOT = path.join(__dirname, "..");
const FenceBoards = require(path.join(ROOT, "camera/boards.js"));
const FenceKit = require(path.join(ROOT, "kit/kit.js"));

let fails = 0;
function check(ok, msg) {
  if (!ok) {
    fails += 1;
    console.log("FAIL " + msg);
  } else {
    console.log("PASS " + msg);
  }
}

function validatePrintable(isPrintableFn, kitBoardIds) {
  const errors = [];
  const triBoards = FenceBoards.BOARDS.filter((b) => b.lattice === "triangular").map((b) => b.id);
  const printableTri = triBoards.filter((id) => isPrintableFn(id));
  if (JSON.stringify(printableTri) !== JSON.stringify(["tri4", "tri8"])) {
    errors.push(`printable triangle boards: got [${printableTri.join(", ")}], expected [tri4, tri8]`);
  }
  if (isPrintableFn("tri10")) errors.push("tri10 must not be printable");
  if (isPrintableFn("tri13")) errors.push("tri13 must not be printable");
  const nonPrintableInKit = kitBoardIds.filter((id) => !isPrintableFn(id));
  if (nonPrintableInKit.length > 0) {
    errors.push(`kit offers non-printable boards: ${nonPrintableInKit.join(", ")}`);
  }
  return errors;
}

const errs = validatePrintable(FenceBoards.isPrintable, FenceKit.BOARD_IDS);
check(
  errs.length === 0,
  `printable triangle boards are exactly tri4, tri8 (never tri10 or tri13) and kit offers only printable boards (${FenceKit.BOARD_IDS.join(", ")})${errs.length ? ": " + errs.join("; ") : ""}`
);
check(
  !FenceBoards.isPrintable("tri10") && !FenceBoards.isPrintable("tri13"),
  `isPrintable("tri10")=${FenceBoards.isPrintable("tri10")}, isPrintable("tri13")=${FenceBoards.isPrintable("tri13")}`
);

// Negative controls: marking tri10 printable or adding tri13 to kit BOARD_IDS fails.
const neg1 = validatePrintable((id) => id === "tri10" || FenceBoards.isPrintable(id), FenceKit.BOARD_IDS);
check(neg1.length > 0, `negative control (tri10 printable) fails as expected: ${neg1.join(" | ")}`);

const neg2 = validatePrintable(FenceBoards.isPrintable, FenceKit.BOARD_IDS.concat(["tri13"]));
check(neg2.length > 0, `negative control (tri13 in kit BOARD_IDS) fails as expected: ${neg2.join(" | ")}`);

console.log(fails ? `printable_boards: ${fails} failed` : "printable_boards: all assertions passed");
process.exit(fails ? 1 : 0);
