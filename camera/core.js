/* Fence Challenge · camera core.
 *
 * Reads a printed board from camera frames and says which cells are covered:
 *   1. find the square corner marks (ArUco 4x4 markers, only the ids our
 *      boards use, at most one wrong bit);
 *   2. fit a homography from the board's world coordinates to the image,
 *      using every corner of every mark in view;
 *   3. look at each cell through that map, a little inside its outline, and
 *      compare it with the paper around it (brightness, and colour once the
 *      colour of the light is removed);
 *   4. smooth the result over time and accept a new state only when the
 *      board has been still for a moment, so a hand over the board holds the
 *      last picture instead of changing it;
 *   5. read the covered cells as whole pieces of the board's set where they
 *      can be (which also drops the colour a piece spills onto the cells
 *      next to it), then judge them with FenceAnalysis, the rule the screen
 *      uses. Whole pieces that do not look like cut pieces (a fingertip or a
 *      hand resting on them) are accepted only after a long still moment,
 *      and never as pieces. Covered cells that no set of the board's pieces
 *      explains (a pen or a scrap of paper on the board, a piece well off
 *      its cells) are never judged: the last state explained is kept.
 * A kit printed in colour, each piece type in its own ink, is read by its
 * colours instead of step 5: each piece is found where its ink lies on the
 * paper, turned or pushed as the child left it, and snaps to the cells it
 * lies nearest (see colourPieces). A piece half way between two places,
 * and colour that no piece explains (a pencil, a scrap, a pen), give no
 * verdict. A kit whose colours do not tell its pieces apart (printed in
 * black and white, pieces coloured by hand) is read by its cells.
 * The classic 20 x 20 kit (corner ids 50-53, one mark on every tile) is
 * located by its printed grid lines, checked against the print, and its
 * tiles are read from their marks.
 *
 * Requires the globals AR and CV (js-aruco2), FenceBoards and FenceAnalysis.
 * World coordinates are the lattice modules' (y down). Image coordinates are
 * pixels of the image passed in ({ width, height, data } with RGBA bytes),
 * pixel centres at whole numbers. A homography is an array of 9 numbers,
 * row by row, and maps world points to image points unless said otherwise.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(true);
  } else {
    root.FenceCamera = factory(false);
  }
})(typeof self !== "undefined" ? self : this, function (isNode) {
  "use strict";

  const scope = typeof globalThis !== "undefined" ? globalThis : {};

  function dep(name) {
    if (scope[name]) return scope[name];
    if (isNode) {
      if (name === "AR") {
        const AR = require("../vendor/js-aruco2/aruco.js").AR;
        require("../vendor/js-aruco2/dictionaries/aruco_4x4_1000.js");
        return AR;
      }
      if (name === "CV") return require("../vendor/js-aruco2/cv.js").CV;
      if (name === "FenceBoards") return require("./boards.js");
      if (name === "FenceAnalysis") return require("../fence-analysis.js");
    }
    throw new Error("FenceCamera needs " + name + " to be loaded first.");
  }

  const clock = () =>
    typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();

  // Tuning. Distances are in cell units unless noted.
  const TUNING = {
    shrink: 0.65, // cells are sampled inside their outline shrunk toward the centre
    chromaLow: 0.06, // colour (after white balance) that still counts as paper
    chromaHigh: 0.14, // colour that surely is a piece
    darkLow: 0.25, // darkness relative to the local paper that still counts as paper (soft shadows stay below)
    darkHigh: 0.45, // darkness that surely is a piece
    cellOn: 0.5, // share of a cell that must look like a piece (single frame)
    cellMaybe: 0.3, // below cellOn but enough for a whole-piece reading to use it
    emaTau: 90, // ms, time constant of the per-cell smoothing
    holdOn: 0.5, // smoothed level that turns a cell on
    holdOff: 0.38, // smoothed level that turns it off again
    settleSmall: 250, // ms of stillness before the first state, or a few cells taken away, are accepted
    settleLarge: 600, // ms of stillness before new covered cells (or many taken away) are accepted
    doubtMs: 2500, // new covered cells that do not look like whole pieces wait this long unchanged
    pieceChecks: 2, // frames in a row a new piece must look like a cut piece of the kit
    trustSupport: 0.7, // and the mean reading of its cells (a pen along a row of large cells reads less)
    paperInk: 0.5, // reading above which a sample next to a piece is not paper
    sameColour: 0.2, // a sample that close to a piece's colour (divided by the paper's) is that piece's
    rimOut: 0.3, // how far beyond the board's rim that paper is looked for (world units)
    motionJump: 0.35, // per-frame score jump that counts as movement (in two cells side by side)
    motionQuiet: 300, // ms without movement before changes may settle
    switchFrames: 3, // frames in a row another board must win before the tracker follows it
    coverFrames: 4, // a corner mark not read this many frames in a row,
    coverMs: 150, // and for this long, may be covered by a hand
    forgetMs: 1500, // one not read for longer is left out (glare, a spare piece, a poor print)
    handsMotionMs: 1000, // a covered mark means hands this long after the last movement, or after it went out of sight
    steadyMs: 300, // a mark going out of sight counts as a movement only after being read without a break this long
    holdPx: 2, // one mark alone keeps the last map while it moves less than this (per 640 px)
    tileMemory: 2000, // ms a classic tile stays known after its mark was last read
    lockFrames: 5, // classic board: frames in a row its grid must be found the same way before its marks' places are learned
    lockMiss: 3, // frames in a row the print must disagree before they are forgotten
    minValidShare: 0.6, // share of a cell's samples that must fall inside the image
    paperChroma: 0.08, // colour below which a cell may be (shaded) paper
    shadeRank: 0.6, // which of the nearby paper shades sets the local white (0 darkest, 1 lightest)
    triShrink: 0.5, // the same for triangles, whose sides are much closer to the centre
    // Faint colour with no shade at all is what a coloured piece spills onto
    // the paper next to it (blur, the colour blocks of JPEG): without
    // darkness, a sample needs stronger colour to count as a piece.
    bareChromaLow: 0.16, // chromaLow for a sample that is not darker than the paper
    bareChromaHigh: 0.3, // chromaHigh for such a sample
    bareDark: 0.05, // up to this darkness the bare thresholds apply
    fullDark: 0.2, // from this darkness on the usual ones (linear in between)
    cellStrong: 0.75, // a cell this covered is surely under a piece
    pieceSupport: 0.6, // mean reading of the cells under a piece that is placed
    searchMs: 100, // time for one search for whole pieces (reconstruct's default)
    optionalShare: 4, // a search looks at most at this many times the pieces' area in optional cells
    photoSearchMs: 250, // all the searches for one photo together (again once if they run out of time)
    liveSearchMs: 25, // the same for a live frame that accepts a new state
    coverCheckSteps: 5000, // search steps to look for a second set of pieces covering the same cells (the same answer on every device)
    coverCheckMs: 60, // and a time limit for a very slow device, never reached otherwise
    searchTries: 3, // searches for a live state waiting to be accepted, while they run out of time
    // Reading pieces by their colour (see readColours, fitPose and colourPieces).
    colourPoints: 64, // points read per cell (before those near its outline are left out)
    colourLine: 0.05, // half a grid line's width, and a little more (world units)
    colourOutline: 0.08, // the same for the board's outline
    colourBlur: 2, // pixels a frame blurs the grid lines over
    colourFewest: 8, // points read in a cell however blurred the frame (the innermost)
    colourRim: 1, // width of the paper read around the board (cells side by side)
    colourSolidReach: 2.2, // a point's neighbours lie this many point spacings around it
    colourSolid: 0.45, // share of them that must show its colour (else it is a thin line)
    colourRaster: 20, // points per world unit of the map from points to cells
    colourFloor: 9, // chroma (L*a*b*, after white balance) below which a point is paper or grey
    colourDark: 50, // L* below which such a point is dark
    hueSpread: 8, // degrees of hue an ink's points spread over
    hueOther: 26, // a point this far in hue from the inks is as likely another colour
    hueReach: 40, // an ink never takes a point further in hue
    hueGroup: 18, // inks closer in hue than this are told apart by the shape of their pieces only
    hueLine: 20, // inks closer in hue than this to the blue of the kit's lines may be taken for them
    colourStrength: 0.45, // share of an ink's chroma at which a point counts as fully that ink
    colourNoise: 0.06, // a cell's share in an ink below this is left out
    colourPresent: 0.35, // ink of a type worth this share of its piece: the piece is on the board
    colourWhole: 0.7, // share of a piece's ink in view that shows the whole piece
    colourMisfit: 0.6, // and a piece fitting its whole ink worse than this is not that piece (coloured by hand)
    colourHand: 0.6, // colour beyond the pieces worth this share of the smallest piece: not a kit read by its colours
    colourStray: 0.3, // share of a cell in colour no piece explains that stops the reading
    colourDarkShare: 0.4, // the same for colourless dark
    colourChoices: 6, // places weighed per piece when taking the pieces together
    colourFit: 0.6, // overlap of a piece found on the paper with its ink that it needs
    colourMargin: 0.12, // the next place must be this much farther (cells side by side)
    colourSharp: 8, // pixels across a cell below which a frame is coarse
    poseTurn: 0.45, // radians a piece may be found turned
    poseShift: 0.8, // and shifted (cells side by side)
    poseStarts: 4, // variants of a piece's shape its place is fitted from
    poseStartShare: 0.75, // a variant whose best placement covers less ink than this share of the best one's is not fitted
    poseNeat: 0.92, // a placement overlapping its piece's ink this much is where the piece lies (no fit)
    poseGood: 0.94, // a fit this good is not tried again from another start
    poseTolerance: 0.05, // a variant fitting worse than the best by this much does not show the piece
    poseSamples: 12, // points per cell a piece's fit needs (every so many of those read)
    poseHidden: 0.3, // a point of another piece's ink under a piece found counts this little against it (that piece may lie on top)
    poseMate: 0.5, // how much a point of an ink of close hue counts as the piece's own
    poseFar: 0.75, // a piece farther than this from every place (cells side by side) is not snapped
    poseFarCoarse: 0.55, // the same on a coarse frame
    poseRim: 0, // how far beyond the rim a cell's centre may be pushed (cells side by side)
    poseSlack: 0.1, // ink beyond a piece found on the paper that still counts as its own (share of a cell)
    poseNear: 0.25, // and next to a piece of that colour, this much more
    coverClear: 0.1, // a cell read below this is bare paper, one read above 1 minus this is surely covered
    faintCellPx: 3.5, // cells fewer pixels across than this: a faint reading never completes a piece
  };

  // ---------------------------------------------------------------------------
  // Homographies

  function project(H, p) {
    const w = H[6] * p.x + H[7] * p.y + H[8];
    return {
      x: (H[0] * p.x + H[1] * p.y + H[2]) / w,
      y: (H[3] * p.x + H[4] * p.y + H[5]) / w,
    };
  }

  function multiply(A, B) {
    const out = new Array(9);
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 3; c += 1) {
        out[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
      }
    }
    return out;
  }

  function normalizeH(H) {
    const s = H[8];
    if (Math.abs(s) > 1e-12) return H.map((v) => v / s);
    const n = Math.hypot.apply(null, H) || 1;
    return H.map((v) => v / n);
  }

  function invert(H) {
    const [a, b, c, d, e, f, g, h, i] = H;
    const A = e * i - f * h;
    const B = f * g - d * i;
    const C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (!det || !Number.isFinite(det)) return null;
    return normalizeH([
      A / det, (c * h - b * i) / det, (b * f - c * e) / det,
      B / det, (a * i - c * g) / det, (c * d - a * f) / det,
      C / det, (b * g - a * h) / det, (a * e - b * d) / det,
    ]);
  }

  // Similarity that moves the points' centroid to 0 and their mean distance to sqrt(2).
  function normalizer(pts) {
    let cx = 0;
    let cy = 0;
    for (const p of pts) {
      cx += p.x;
      cy += p.y;
    }
    cx /= pts.length;
    cy /= pts.length;
    let d = 0;
    for (const p of pts) d += Math.hypot(p.x - cx, p.y - cy);
    d /= pts.length;
    return { cx, cy, s: d > 1e-12 ? Math.SQRT2 / d : 1 };
  }

  // Eigenvector of the smallest eigenvalue of a symmetric n x n matrix (cyclic Jacobi).
  function smallestEigenvector(M, n) {
    const a = Float64Array.from(M);
    const v = new Float64Array(n * n);
    for (let i = 0; i < n; i += 1) v[i * n + i] = 1;
    let scale = 0;
    for (let i = 0; i < n * n; i += 1) scale += a[i] * a[i];
    for (let sweep = 0; sweep < 64; sweep += 1) {
      let off = 0;
      for (let p = 0; p < n; p += 1) for (let q = p + 1; q < n; q += 1) off += a[p * n + q] * a[p * n + q];
      if (off <= 1e-30 * scale) break;
      for (let p = 0; p < n; p += 1) {
        for (let q = p + 1; q < n; q += 1) {
          const apq = a[p * n + q];
          if (Math.abs(apq) < 1e-300) continue;
          const theta = (a[q * n + q] - a[p * n + p]) / (2 * apq);
          const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
          const c = 1 / Math.sqrt(t * t + 1);
          const s = t * c;
          for (let k = 0; k < n; k += 1) {
            const akp = a[k * n + p];
            const akq = a[k * n + q];
            a[k * n + p] = c * akp - s * akq;
            a[k * n + q] = s * akp + c * akq;
          }
          for (let k = 0; k < n; k += 1) {
            const apk = a[p * n + k];
            const aqk = a[q * n + k];
            a[p * n + k] = c * apk - s * aqk;
            a[q * n + k] = s * apk + c * aqk;
          }
          for (let k = 0; k < n; k += 1) {
            const vkp = v[k * n + p];
            const vkq = v[k * n + q];
            v[k * n + p] = c * vkp - s * vkq;
            v[k * n + q] = s * vkp + c * vkq;
          }
        }
      }
    }
    let best = 0;
    for (let i = 1; i < n; i += 1) if (a[i * n + i] < a[best * n + best]) best = i;
    const out = new Array(n);
    for (let k = 0; k < n; k += 1) out[k] = v[k * n + best];
    return out;
  }

  /* Normalized direct linear transform, least squares over all pairs (>= 4).
   * Returns H with dst ~ H * src. */
  function homography(src, dst) {
    const n = Math.min(src.length, dst.length);
    if (n < 4) throw new Error("FenceCamera.homography: at least 4 point pairs are needed.");
    const ns = normalizer(src.slice(0, n));
    const nd = normalizer(dst.slice(0, n));
    const M = new Float64Array(81);
    const row = new Float64Array(9);
    const add = () => {
      for (let i = 0; i < 9; i += 1) {
        const ri = row[i];
        if (ri === 0) continue;
        for (let j = 0; j < 9; j += 1) M[i * 9 + j] += ri * row[j];
      }
    };
    for (let i = 0; i < n; i += 1) {
      const x = (src[i].x - ns.cx) * ns.s;
      const y = (src[i].y - ns.cy) * ns.s;
      const u = (dst[i].x - nd.cx) * nd.s;
      const v = (dst[i].y - nd.cy) * nd.s;
      row[0] = -x; row[1] = -y; row[2] = -1; row[3] = 0; row[4] = 0; row[5] = 0;
      row[6] = u * x; row[7] = u * y; row[8] = u;
      add();
      row[0] = 0; row[1] = 0; row[2] = 0; row[3] = -x; row[4] = -y; row[5] = -1;
      row[6] = v * x; row[7] = v * y; row[8] = v;
      add();
    }
    const h = smallestEigenvector(M, 9);
    const Ts = [ns.s, 0, -ns.s * ns.cx, 0, ns.s, -ns.s * ns.cy, 0, 0, 1];
    const TdInv = [1 / nd.s, 0, nd.cx, 0, 1 / nd.s, nd.cy, 0, 0, 1];
    return normalizeH(multiply(TdInv, multiply(h, Ts)));
  }

  function scaleH(H, s) {
    return normalizeH(multiply([s, 0, 0, 0, s, 0, 0, 0, 1], H));
  }

  // ---------------------------------------------------------------------------
  // Image helpers

  function lumAt(d, w, h, x, y) {
    if (x < 0) x = 0;
    else if (x > w - 1.001) x = w - 1.001;
    if (y < 0) y = 0;
    else if (y > h - 1.001) y = h - 1.001;
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const i = (y0 * w + x0) * 4;
    const j = i + w * 4;
    const l00 = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const l10 = 0.299 * d[i + 4] + 0.587 * d[i + 5] + 0.114 * d[i + 6];
    const l01 = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    const l11 = 0.299 * d[j + 4] + 0.587 * d[j + 5] + 0.114 * d[j + 6];
    return (l00 * (1 - fx) + l10 * fx) * (1 - fy) + (l01 * (1 - fx) + l11 * fx) * fy;
  }

  function greyAt(g, w, h, x, y) {
    if (x < 0) x = 0;
    else if (x > w - 1.001) x = w - 1.001;
    if (y < 0) y = 0;
    else if (y > h - 1.001) y = h - 1.001;
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const i = y0 * w + x0;
    return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy;
  }

  // Area-averaging downscale of an RGBA image by factor s (0 < s < 1).
  function downscale(img, s) {
    const W = img.width;
    const H = img.height;
    const w = Math.max(1, Math.round(W * s));
    const h = Math.max(1, Math.round(H * s));
    const src = img.data;
    const out = new Uint8ClampedArray(w * h * 4);
    const fx = W / w;
    const fy = H / h;
    for (let y = 0; y < h; y += 1) {
      const y0 = Math.floor(y * fy);
      const y1 = Math.max(y0 + 1, Math.min(H, Math.floor((y + 1) * fy)));
      for (let x = 0; x < w; x += 1) {
        const x0 = Math.floor(x * fx);
        const x1 = Math.max(x0 + 1, Math.min(W, Math.floor((x + 1) * fx)));
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let yy = y0; yy < y1; yy += 1) {
          let i = (yy * W + x0) * 4;
          for (let xx = x0; xx < x1; xx += 1, i += 4) {
            r += src[i];
            g += src[i + 1];
            b += src[i + 2];
            a += src[i + 3];
          }
        }
        const n = (y1 - y0) * (x1 - x0);
        const o = (y * w + x) * 4;
        out[o] = r / n;
        out[o + 1] = g / n;
        out[o + 2] = b / n;
        out[o + 3] = a / n;
      }
    }
    return { width: w, height: h, data: out };
  }

  // ---------------------------------------------------------------------------
  // Marker detection

  const DICTIONARY = "FENCE_CHALLENGE_4X4";
  let dictionaryIds = null;

  // A js-aruco2 dictionary holding only the ids our boards use, with the codes
  // of the standard ARUCO_4X4_1000 dictionary (so any ArUco tool reads the kit).
  function ensureDictionary(AR) {
    if (dictionaryIds && AR.DICTIONARIES[DICTIONARY]) return dictionaryIds;
    const base = AR.DICTIONARIES.ARUCO_4X4_1000;
    if (!base) throw new Error("FenceCamera needs the ARUCO_4X4_1000 dictionary to be loaded first.");
    const ids = dep("FenceBoards").markerIds();
    AR.DICTIONARIES[DICTIONARY] = { nBits: 16, tau: 2, codeList: ids.map((id) => base.codeList[id]) };
    dictionaryIds = ids;
    return ids;
  }

  function quadArea(q) {
    let s = 0;
    for (let i = 0; i < 4; i += 1) {
      const a = q[i];
      const b = q[(i + 1) % 4];
      s += a.x * b.y - b.x * a.y;
    }
    return Math.abs(s) / 2;
  }

  function quadCenter(q) {
    return { x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4, y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4 };
  }

  function insideQuad(q, p) {
    let sign = 0;
    for (let i = 0; i < 4; i += 1) {
      const a = q[i];
      const b = q[(i + 1) % 4];
      const cr = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
      if (cr === 0) continue;
      const s = cr > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (s !== sign) return false;
    }
    return true;
  }

  // Point of a quad at marker coordinates (u, v) in [0, 1] (bilinear, fine for small quads).
  function quadPoint(q, u, v) {
    const ax = q[0].x + (q[1].x - q[0].x) * u;
    const ay = q[0].y + (q[1].y - q[0].y) * u;
    const bx = q[3].x + (q[2].x - q[3].x) * u;
    const by = q[3].y + (q[2].y - q[3].y) * u;
    return { x: ax + (bx - ax) * v, y: ay + (by - ay) * v };
  }

  /* Cheap test before decoding: a mark has a dark ring (its black border)
   * inside a lighter quiet zone. Rejects the many white grid cells. */
  const RING = [0.25, 0.5, 0.75];
  function darkRing(g, w, h, q) {
    let ring = 0;
    let out = 0;
    let n = 0;
    for (const t of RING) {
      const pts = [
        [t, 1 / 12, t, -1 / 12],
        [t, 11 / 12, t, 13 / 12],
        [1 / 12, t, -1 / 12, t],
        [11 / 12, t, 13 / 12, t],
      ];
      for (const [ui, vi, uo, vo] of pts) {
        const a = quadPoint(q, ui, vi);
        const b = quadPoint(q, uo, vo);
        ring += greyAt(g, w, h, a.x, a.y);
        out += greyAt(g, w, h, b.x, b.y);
        n += 1;
      }
    }
    ring /= n;
    out /= n;
    return out - ring > Math.max(12, 0.2 * out);
  }

  function fitLine(xs, ys, n) {
    let mx = 0;
    let my = 0;
    for (let i = 0; i < n; i += 1) {
      mx += xs[i];
      my += ys[i];
    }
    mx /= n;
    my /= n;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let i = 0; i < n; i += 1) {
      const dx = xs[i] - mx;
      const dy = ys[i] - my;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }
    const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    let err = 0;
    for (let i = 0; i < n; i += 1) {
      const d = (xs[i] - mx) * -dy + (ys[i] - my) * dx;
      err += d * d;
    }
    return { x: mx, y: my, dx, dy, rms: Math.sqrt(err / n) };
  }

  function intersect(a, b) {
    const den = a.dx * b.dy - a.dy * b.dx;
    if (Math.abs(den) < 1e-9) return null;
    const t = ((b.x - a.x) * b.dy - (b.y - a.y) * b.dx) / den;
    return { x: a.x + a.dx * t, y: a.y + a.dy * t };
  }

  /* Sub-pixel corners: along each side, find the strongest dark-to-light step
   * going outward, fit a line through those points, and intersect the lines.
   * Keeps the original corners whenever the fit is not convincing. */
  const EDGE_XS = new Float64Array(16);
  const EDGE_YS = new Float64Array(16);
  const PROFILE = new Float64Array(64);
  function refineCorners(g, w, h, c) {
    const lines = [];
    let reachMax = 0;
    for (let k = 0; k < 4; k += 1) {
      const a = c[k];
      const b = c[(k + 1) % 4];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 12) return c;
      const nx = dy / len; // outward normal of a clockwise quad (y down)
      const ny = -dx / len;
      const reach = Math.min(6, Math.max(1.5, len / 12));
      reachMax = Math.max(reachMax, reach);
      const step = 0.5;
      const J = Math.ceil(reach / step);
      let m = 0;
      for (let s = 0; s < 9; s += 1) {
        const t = 0.18 + s * 0.08;
        const px = a.x + dx * t;
        const py = a.y + dy * t;
        for (let j = -J - 1; j <= J + 1; j += 1) {
          PROFILE[j + J + 1] = greyAt(g, w, h, px + nx * j * step, py + ny * j * step);
        }
        let best = 0;
        let bestVal = 20; // minimum step, in grey levels over one pixel
        let found = false;
        for (let j = -J; j <= J; j += 1) {
          const grad = PROFILE[j + J + 2] - PROFILE[j + J];
          if (grad > bestVal) {
            bestVal = grad;
            best = j;
            found = true;
          }
        }
        if (!found) continue;
        let sub = 0;
        if (best > -J && best < J) {
          const g0 = PROFILE[best + J + 1] - PROFILE[best + J - 1];
          const g2 = PROFILE[best + J + 3] - PROFILE[best + J + 1];
          const den = g0 - 2 * bestVal + g2;
          if (den < 0) sub = (0.5 * (g0 - g2)) / den;
        }
        const off = (best + sub) * step;
        EDGE_XS[m] = px + nx * off;
        EDGE_YS[m] = py + ny * off;
        m += 1;
      }
      if (m < 5) return c;
      const line = fitLine(EDGE_XS, EDGE_YS, m);
      if (line.rms > 0.8) return c;
      lines.push(line);
    }
    const out = [];
    for (let k = 0; k < 4; k += 1) {
      const p = intersect(lines[(k + 3) % 4], lines[k]);
      if (!p || Math.hypot(p.x - c[k].x, p.y - c[k].y) > reachMax + 1.5) return c;
      out.push(p);
    }
    return out;
  }

  // Drop detections nested inside a larger one (the same mark found twice).
  function dedupe(list) {
    const sorted = list
      .map((m) => ({ m, area: quadArea(m.corners) }))
      .sort((a, b) => b.area - a.area);
    const keep = [];
    for (const s of sorted) {
      const c = quadCenter(s.m.corners);
      if (keep.some((k) => insideQuad(k.m.corners, c))) continue;
      keep.push(s);
    }
    return keep.map((k) => k.m).sort((a, b) => a.id - b.id);
  }

  /* createDetector() -> { detect(image) }
   * detect returns [{ id, corners: [4 points], hamming }] with the corners in
   * the mark's own reading order (top-left, top-right, bottom-right,
   * bottom-left of the printed code), in image pixels. */
  function createDetector(options) {
    const opts = Object.assign({ refine: true }, options);
    const AR = dep("AR");
    const CV = dep("CV");
    const ids = ensureDictionary(AR);
    const det = new AR.Detector({ dictionaryName: DICTIONARY, maxHammingDistance: 2 });
    let bw = 0;
    let bh = 0;

    // Reusable buffers, sized once per frame size.
    function buffers(w, h) {
      if (w === bw && h === bh) return;
      det.grey = new CV.Image(w, h, new Uint8Array(w * h));
      det.thres = new CV.Image(w, h, new Uint8Array(w * h));
      det.binary = new Int32Array((w + 2) * (h + 2));
      det.homography = new CV.Image(0, 0, new Uint8Array(49 * 49));
      bw = w;
      bh = h;
    }

    function detect(image) {
      const w = image.width;
      const h = image.height;
      buffers(w, h);
      CV.grayscale(image, det.grey);
      CV.adaptiveThreshold(det.grey, det.thres, 2, 7);
      const contours = CV.findContours(det.thres, det.binary);
      let candidates = det.findCandidates(contours, Math.max(w, h) * 0.01, 0.05, 10);
      candidates = det.clockwiseCorners(candidates);
      candidates = det.notTooNear(candidates, 10);
      const g = det.grey.data;
      candidates = candidates.filter((q) => darkRing(g, w, h, q));
      const found = det.findMarkers(det.grey, candidates, 49);
      const out = [];
      for (const m of found) {
        let corners = m.corners.map((p) => ({ x: p.x, y: p.y }));
        if (opts.refine) corners = refineCorners(g, w, h, corners);
        out.push({ id: ids[m.id], corners, hamming: m.hammingDistance });
      }
      return dedupe(out);
    }

    return { detect, ids: ids.slice() };
  }

  // ---------------------------------------------------------------------------
  // The classic kit's tiles

  /* Cells of each classic tile relative to its mark, in the mark's own reading
   * frame (x toward the mark's right, y down, the mark's cell at 0,0). Read
   * from the printed tile sheet; the square lab's marker table gives the same
   * cells once its rotations are undone. Fronts 20-31, backs 32-43. */
  const TILE_CELLS = {
    20: [[-1, 0], [0, -1], [0, 0], [0, 1], [1, -1]],
    21: [[0, -2], [0, -1], [0, 0], [0, 1], [0, 2]],
    22: [[0, -2], [0, -1], [0, 0], [0, 1], [1, 1]],
    23: [[0, 0], [0, 1], [0, 2], [1, -1], [1, 0]],
    24: [[0, -1], [0, 0], [0, 1], [1, -1], [1, 0]],
    25: [[-1, 0], [0, 0], [0, 1], [0, 2], [1, 0]],
    26: [[-1, -1], [-1, 0], [0, 0], [1, -1], [1, 0]],
    27: [[0, -2], [0, -1], [0, 0], [1, 0], [2, 0]],
    28: [[-1, -1], [-1, 0], [0, 0], [0, 1], [1, 1]],
    29: [[-1, 0], [0, -1], [0, 0], [0, 1], [1, 0]],
    30: [[-1, 0], [0, -1], [0, 0], [0, 1], [0, 2]],
    31: [[-1, -1], [0, -1], [0, 0], [0, 1], [1, 1]],
    32: [[-1, -1], [0, -1], [0, 0], [0, 1], [1, 0]],
    33: [[0, -2], [0, -1], [0, 0], [0, 1], [0, 2]],
    34: [[-1, 1], [0, -2], [0, -1], [0, 0], [0, 1]],
    35: [[-1, -1], [-1, 0], [0, 0], [0, 1], [0, 2]],
    36: [[-1, -1], [-1, 0], [0, -1], [0, 0], [0, 1]],
    37: [[-1, 0], [0, 0], [0, 1], [0, 2], [1, 0]],
    38: [[-1, -1], [-1, 0], [0, 0], [1, -1], [1, 0]],
    39: [[-2, 0], [-1, 0], [0, -2], [0, -1], [0, 0]],
    40: [[-1, 1], [0, 0], [0, 1], [1, -1], [1, 0]],
    41: [[-1, 0], [0, -1], [0, 0], [0, 1], [1, 0]],
    42: [[0, -1], [0, 0], [0, 1], [0, 2], [1, 0]],
    43: [[-1, 1], [0, -1], [0, 0], [0, 1], [1, -1]],
  };

  // Quarter turns (clockwise on paper, y down) that bring the mark's reading
  // frame onto the board: 0 when the mark reads upright on the board.
  function quarterTurns(wc) {
    const ex = wc[1].x - wc[0].x + (wc[2].x - wc[3].x);
    const ey = wc[1].y - wc[0].y + (wc[2].y - wc[3].y);
    const fx = wc[3].x - wc[0].x + (wc[2].x - wc[1].x);
    const fy = wc[3].y - wc[0].y + (wc[2].y - wc[1].y);
    if (ex * fy - ey * fx <= 0) return -1; // seen mirrored: not a real tile
    const ax = ex + fy;
    const ay = ey - fx;
    return (((Math.round(Math.atan2(ay, ax) / (Math.PI / 2)) % 4) + 4) % 4);
  }

  /* A classic tile seen at world corners wc -> its cells on the board, or
   * null when the mark cannot be a tile lying on the grid (wrong size, not
   * square with the grid, or far from a cell centre). */
  function tileFromWorld(id, wc, board) {
    const rel = TILE_CELLS[id];
    if (!rel) return null;
    const info = dep("FenceBoards").lookupMarker(id);
    const turns = quarterTurns(wc);
    if (turns < 0) return null;
    let side = 0;
    let tilt = 0;
    for (let k = 0; k < 4; k += 1) {
      const a = wc[k];
      const b = wc[(k + 1) % 4];
      side += Math.hypot(b.x - a.x, b.y - a.y) / 4;
      const ang = Math.abs(Math.atan2(b.y - a.y, b.x - a.x)) % (Math.PI / 2);
      tilt = Math.max(tilt, Math.min(ang, Math.PI / 2 - ang));
    }
    if (side < 0.55 || side > 1.35 || tilt > 0.35) return null;
    const c = quadCenter(wc);
    const mx = Math.round(c.x);
    const my = Math.round(c.y);
    if (Math.abs(c.x - mx) > 0.45 || Math.abs(c.y - my) > 0.45) return null;
    const cells = rel.map(([x, y]) => {
      let rx = x;
      let ry = y;
      for (let i = 0; i < turns; i += 1) {
        const t = rx;
        rx = -ry;
        ry = t;
      }
      return (mx + rx) + "," + (my + ry);
    });
    if (!cells.every((k) => board.map.has(k))) return null;
    return {
      id,
      piece: info ? info.piece : null,
      side: info ? info.side : null,
      cells,
      center: c,
      offset: Math.max(Math.abs(c.x - mx), Math.abs(c.y - my)),
    };
  }

  // ---------------------------------------------------------------------------
  // Boards: sample layouts, paper anchors, marker geometry

  const CLASSIC_MARK_SIDE = 2.04; // side of a classic corner mark, in cells (measured on prints)
  const MARK_CORNERS = ["tl", "tr", "br", "bl"];

  function vertexKey(v) {
    return Math.round(v.x * 1000) + ":" + Math.round(v.y * 1000);
  }

  const boardCache = new Map();

  function boardInfo(boardId) {
    const cached = boardCache.get(boardId);
    if (cached) return cached;
    const FB = dep("FenceBoards");
    const geometry = FB.geometry(boardId);
    const cells = geometry.board.cells;
    const n = cells.length;

    // Sample points: the centre, and for every vertex and every edge midpoint
    // of the shrunk cell, one point on its outline and one half way in.
    const pts = [];
    const start = new Int32Array(n + 1);
    cells.forEach((cell, i) => {
      start[i] = pts.length / 2;
      const c = cell.centroid;
      const v = cell.vertices;
      const S = geometry.lattice.name === "triangular" ? TUNING.triShrink : TUNING.shrink;
      pts.push(c.x, c.y);
      for (let k = 0; k < v.length; k += 1) {
        const a = v[k];
        const b = v[(k + 1) % v.length];
        const corner = { x: c.x + S * (a.x - c.x), y: c.y + S * (a.y - c.y) };
        const mid = { x: c.x + S * ((a.x + b.x) / 2 - c.x), y: c.y + S * ((a.y + b.y) / 2 - c.y) };
        for (const p of [corner, mid]) {
          pts.push(p.x, p.y);
          pts.push(c.x + 0.5 * (p.x - c.x), c.y + 0.5 * (p.y - c.y));
        }
      }
    });
    start[n] = pts.length / 2;

    const ext = geometry.extent;
    const norm = {
      cx: (ext.minX + ext.maxX) / 2,
      cy: (ext.minY + ext.maxY) / 2,
      sx: Math.max(1e-6, (ext.maxX - ext.minX) / 2),
      sy: Math.max(1e-6, (ext.maxY - ext.minY) / 2),
    };
    const basis = new Float64Array(6 * n);
    cells.forEach((cell, i) => quadBasis(basis, i * 6, (cell.centroid.x - norm.cx) / norm.sx, (cell.centroid.y - norm.cy) / norm.sy));

    // Cells around each cell (centroids within a radius holding about 14
    // cells), for the local shading estimate.
    const outline = cells[0].vertices;
    let area = 0;
    for (let k = 0; k < outline.length; k += 1) {
      const a = outline[k];
      const b = outline[(k + 1) % outline.length];
      area += a.x * b.y - b.x * a.y;
    }
    const radius = Math.max(1.8, Math.sqrt((14 * Math.abs(area / 2)) / Math.PI));
    // (centroids sorted into square buckets one radius wide: only the 3 x 3
    // buckets around a cell can hold its neighbours)
    const buckets = new Map();
    const bucketOf = (p) => Math.floor(p.x / radius) + ":" + Math.floor(p.y / radius);
    cells.forEach((cell, j) => {
      const key = bucketOf(cell.centroid);
      let list = buckets.get(key);
      if (!list) buckets.set(key, (list = []));
      list.push(j);
    });
    const nearList = [];
    const nearStart = new Int32Array(n + 1);
    const found = [];
    for (let i = 0; i < n; i += 1) {
      nearStart[i] = nearList.length;
      const ci = cells[i].centroid;
      const bx = Math.floor(ci.x / radius);
      const by = Math.floor(ci.y / radius);
      found.length = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const list = buckets.get(bx + dx + ":" + (by + dy));
          if (!list) continue;
          for (const j of list) {
            const cj = cells[j].centroid;
            if (Math.hypot(ci.x - cj.x, ci.y - cj.y) <= radius) found.push(j);
          }
        }
      }
      found.sort((a, b) => a - b);
      for (const j of found) nearList.push(j);
    }
    nearStart[n] = nearList.length;
    const indexOf = new Map(cells.map((c, i) => [c.key, i]));
    const adjList = [];
    const adjStart = new Int32Array(n + 1);
    cells.forEach((cell, i) => {
      adjStart[i] = adjList.length;
      for (const nb of geometry.lattice.cellNeighbors(cell)) {
        const j = indexOf.get(geometry.lattice.cellKey(nb));
        if (j !== undefined) adjList.push(j);
      }
    });
    adjStart[n] = adjList.length;
    // Cells sharing at least a corner.
    const byVertex = new Map();
    cells.forEach((cell, i) => {
      for (const v of cell.vertices) {
        const vk = vertexKey(v);
        let list = byVertex.get(vk);
        if (!list) byVertex.set(vk, (list = []));
        list.push(i);
      }
    });
    const touchList = [];
    const touchStart = new Int32Array(n + 1);
    cells.forEach((cell, i) => {
      touchStart[i] = touchList.length;
      const seen = new Set([i]);
      for (const v of cell.vertices) {
        for (const j of byVertex.get(vertexKey(v))) {
          if (seen.has(j)) continue;
          seen.add(j);
          touchList.push(j);
        }
      }
    });
    touchStart[n] = touchList.length;

    const classic = geometry.def.geometry === "measured";
    const info = {
      id: boardId,
      geometry,
      board: geometry.board,
      lattice: geometry.lattice,
      classic,
      n,
      keys: cells.map((c) => c.key),
      samples: Float64Array.from(pts),
      sampleStart: start,
      norm,
      basis,
      near: Int32Array.from(nearList),
      nearStart,
      adj: Int32Array.from(adjList),
      adjStart,
      touch: Int32Array.from(touchList),
      touchStart,
      byVertex,
      rims: null, // rim edges of each cell (see rimEdges)
      index: indexOf,
      nominal: classic ? classicNominal(geometry) : printedMarkers(geometry),
      types: FB.pieceTypes(boardId),
      pieceArea: 0,
      ready: false, // prepare() has run
    };
    info.pieceArea = info.types.reduce((sum, t) => sum + t.cells.length, 0);
    boardCache.set(boardId, info);
    return info;
  }

  function printedMarkers(geometry) {
    const out = {};
    for (const c of ["tl", "tr", "br", "bl"]) out[c] = geometry.markers[c].corners.map((p) => ({ x: p.x, y: p.y }));
    return out;
  }

  // Where the classic corner marks usually are, from the registry's grid prior.
  function classicNominal(geometry) {
    const p = geometry.def.gridPrior;
    const size = geometry.def.spec.size;
    const su = size / (p.u1 - p.u0);
    const sv = size / (p.v1 - p.v0);
    const x0 = -0.5 - p.u0 * su;
    const y0 = -0.5 - p.v0 * sv;
    const half = CLASSIC_MARK_SIDE / 2;
    const square = (cx, cy) => [
      { x: cx - half, y: cy - half },
      { x: cx + half, y: cy - half },
      { x: cx + half, y: cy + half },
      { x: cx - half, y: cy + half },
    ];
    return { tl: square(x0, y0), tr: square(x0 + su, y0), br: square(x0 + su, y0 + sv), bl: square(x0, y0 + sv) };
  }

  /* World points that are plain paper: half a module outside every mark, the
   * white band between the marks and the board (printed boards), or the
   * margin just outside the grid (classic board). */
  function paperAnchors(info, markerWorld) {
    const pts = [];
    for (const corner of ["tl", "tr", "br", "bl"]) {
      const q = markerWorld[corner];
      if (!q) continue;
      const side = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y);
      const out = side / 12;
      for (let k = 0; k < 4; k += 1) {
        const a = q[k];
        const b = q[(k + 1) % 4];
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const nx = (b.y - a.y) / len;
        const ny = -(b.x - a.x) / len;
        for (const t of [0.2, 0.5, 0.8]) {
          pts.push({ x: a.x + (b.x - a.x) * t + nx * out, y: a.y + (b.y - a.y) * t + ny * out });
        }
      }
    }
    const b = info.board.bounds;
    if (info.classic) {
      const size = info.geometry.def.spec.size;
      for (let t = 0; t < size; t += 1) {
        pts.push({ x: t, y: -1.05 }, { x: t, y: size + 0.05 }, { x: -1.05, y: t }, { x: size + 0.05, y: t });
      }
    } else {
      const gap = info.geometry.markerGap != null ? info.geometry.markerGap : dep("FenceBoards").markerLayout(b).gap;
      const count = Math.max(4, Math.round(b.maxX - b.minX));
      for (let i = 0; i < count; i += 1) {
        const x = b.minX + ((i + 0.5) * (b.maxX - b.minX)) / count;
        pts.push({ x, y: b.minY - gap / 2 }, { x, y: b.maxY + gap / 2 });
      }
    }
    return pts;
  }

  function pieceTypesFor(info) {
    return info.types;
  }

  /* prepare(boardId) builds ahead of time what the camera needs for one
   * board: where each cell is sampled, which cells are near each other, the
   * fence rule's tables and the shapes of the pieces. Then the frame on
   * which the board is first recognised costs no more than the next ones.
   * The tracker does it for the board it is given as a hint; a page can
   * call it earlier, before the camera starts. Returns false for an
   * unknown board. */
  function prepare(boardId) {
    if (!dep("FenceBoards").get(boardId)) return false;
    const info = boardInfo(boardId);
    if (!info.ready) {
      emptyAnalysis(info);
      boardLandings(info.board, info.lattice);
      for (const t of info.types) variantsOf(info.lattice, t);
      rimEdges(info);
      if (inkTable(info)) colourSamples(info);
      ensureDictionary(dep("AR"));
      info.ready = true;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Finding the board in a frame

  // Corner marks of each board among the detections: Map boardId -> Map corner -> marker.
  // When two or more copies of a printed sheet appear in one frame, group the
  // corner detections that agree under one homography of the sheet's known mark
  // positions; keep the group with the most marks, then the larger copy in the
  // frame, and never mix copies.
  const PRINTED_MARK_META = new Map();

  function printedMarkMeta(boardId) {
    if (PRINTED_MARK_META.has(boardId)) return PRINTED_MARK_META.get(boardId);
    const FB = dep("FenceBoards");
    const def = FB.get(boardId);
    if (!def || def.geometry !== "printed") {
      PRINTED_MARK_META.set(boardId, null);
      return null;
    }
    const g = FB.geometry(boardId);
    const nominal = {};
    for (const c of MARK_CORNERS) if (g.markers[c]) nominal[c] = g.markers[c].corners;
    const b = g.board.bounds;
    const extentQuad = [
      { x: b.minX, y: b.minY },
      { x: b.maxX, y: b.minY },
      { x: b.maxX, y: b.maxY },
      { x: b.minX, y: b.maxY },
    ];
    const meta = { nominal, extentQuad };
    PRINTED_MARK_META.set(boardId, meta);
    return meta;
  }

  function groupCopyFit(used, extentQuad) {
    const src = [];
    const dst = [];
    for (const u of used) {
      for (let k = 0; k < 4; k += 1) {
        src.push(u.world[k]);
        dst.push(u.marker.corners[k]);
      }
    }
    const H = homography(src, dst);
    if (!H) return null;
    let sum = 0;
    for (const u of used) {
      let err = 0;
      for (let k = 0; k < 4; k += 1) {
        const p = project(H, u.world[k]);
        const e = Math.hypot(p.x - u.marker.corners[k].x, p.y - u.marker.corners[k].y);
        if (!isFinite(e)) return null;
        sum += e * e;
        err = Math.max(err, e);
      }
      const side = Math.sqrt(quadArea(u.marker.corners));
      const tol = Math.max(2.5, 0.25 * side);
      if (err > tol) return null;
    }
    if (!orientationOk(H, used)) return null;
    const boardPts = extentQuad.map((p) => project(H, p));
    const area = boardPts.every((p) => isFinite(p.x) && isFinite(p.y)) ? quadArea(boardPts) : 0;
    return { rms: Math.sqrt(sum / (used.length * 4)), area };
  }

  function cornersOfOneCopy(boardId, cornerLists, single) {
    const meta = printedMarkMeta(boardId);
    if (!meta) return single;
    let maxPerCorner = 0;
    for (const arr of cornerLists.values()) maxPerCorner = Math.max(maxPerCorner, arr.length);
    if (cornerLists.size <= 1 && maxPerCorner <= 1) return single;
    if (maxPerCorner === 1) {
      const used = [];
      for (const c of MARK_CORNERS) {
        const m = single.get(c);
        if (m && meta.nominal[c]) used.push({ corner: c, marker: m, world: meta.nominal[c] });
      }
      if (used.length < 2 || groupCopyFit(used, meta.extentQuad)) return single;
    }
    const corners = MARK_CORNERS.filter((c) => cornerLists.has(c) && meta.nominal[c]);
    const capped = new Map();
    for (const c of corners) {
      const sorted = cornerLists.get(c).slice().sort((a, b) => quadArea(b.corners) - quadArea(a.corners));
      capped.set(c, sorted.slice(0, 6));
    }
    const chooseSubsets = (arr, k, start, acc, out) => {
      if (acc.length === k) {
        out.push(acc.slice());
        return;
      }
      for (let i = start; i <= arr.length - (k - acc.length); i += 1) {
        acc.push(arr[i]);
        chooseSubsets(arr, k, i + 1, acc, out);
        acc.pop();
      }
    };
    for (let k = corners.length; k >= 2; k -= 1) {
      const subsets = [];
      chooseSubsets(corners, k, 0, [], subsets);
      let best = null;
      const evalPick = (subset, idx, used) => {
        if (idx === subset.length) {
          const fit = groupCopyFit(used, meta.extentQuad);
          if (!fit) return;
          const maxArea = best ? Math.max(fit.area, best.area) : 0;
          const better =
            !best ||
            (Math.abs(fit.area - best.area) > 0.02 * maxArea ? fit.area > best.area : fit.rms < best.rms);
          if (better) best = { used: used.slice(), area: fit.area, rms: fit.rms };
          return;
        }
        const c = subset[idx];
        const world = meta.nominal[c];
        for (const m of capped.get(c)) {
          used.push({ corner: c, marker: m, world });
          evalPick(subset, idx + 1, used);
          used.pop();
        }
      };
      for (const subset of subsets) evalPick(subset, 0, []);
      if (best) {
        const out = new Map();
        for (const u of best.used) out.set(u.corner, u.marker);
        return out;
      }
    }
    // No two marks agree under one copy: keep only the single largest mark, never a mixed pair.
    let bestCorner = null;
    let bestMarker = null;
    let bestArea = -1;
    for (const [c, m] of single) {
      const a = quadArea(m.corners);
      if (a > bestArea) {
        bestArea = a;
        bestCorner = c;
        bestMarker = m;
      }
    }
    const out = new Map();
    if (bestCorner && bestMarker) out.set(bestCorner, bestMarker);
    return out;
  }

  function cornersByBoard(markers) {
    const FB = dep("FenceBoards");
    const singleByBoard = new Map();
    const listsByBoard = new Map();
    for (const m of markers) {
      const info = FB.lookupMarker(m.id);
      if (!info || info.kind !== "corner") continue;
      let byCorner = singleByBoard.get(info.boardId);
      if (!byCorner) {
        byCorner = new Map();
        singleByBoard.set(info.boardId, byCorner);
      }
      const prev = byCorner.get(info.corner);
      if (!prev || quadArea(m.corners) > quadArea(prev.corners)) byCorner.set(info.corner, m);
      let lists = listsByBoard.get(info.boardId);
      if (!lists) {
        lists = new Map();
        listsByBoard.set(info.boardId, lists);
      }
      let arr = lists.get(info.corner);
      if (!arr) {
        arr = [];
        lists.set(info.corner, arr);
      }
      arr.push(m);
    }
    const byBoard = new Map();
    for (const [boardId, single] of singleByBoard) {
      byBoard.set(boardId, cornersOfOneCopy(boardId, listsByBoard.get(boardId), single));
    }
    return byBoard;
  }

  function pickBoard(byBoard, prefer) {
    let best = null;
    let bestScore = -1;
    for (const [id, byCorner] of byBoard) {
      let score = byCorner.size;
      prefer.forEach((p, i) => {
        if (p === id) score += 0.5 / (i + 1);
      });
      if (score > bestScore) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  /* Fit the world -> image homography from the visible corner marks of one
   * board, dropping a mark that disagrees with the others (only when the
   * marks' world positions are exact, i.e. `strict`). */
  function fitMarks(byCorner, markerWorld, strict) {
    let used = [];
    for (const corner of ["tl", "tr", "br", "bl"]) {
      const m = byCorner.get(corner);
      if (m && markerWorld[corner]) used.push({ corner, marker: m, world: markerWorld[corner] });
    }
    if (used.length === 0) return null;
    for (;;) {
      const src = [];
      const dst = [];
      for (const u of used) {
        for (let k = 0; k < 4; k += 1) {
          src.push(u.world[k]);
          dst.push(u.marker.corners[k]);
        }
      }
      const H = homography(src, dst);
      let worst = -1;
      let worstErr = 0;
      let sum = 0;
      used.forEach((u, i) => {
        let err = 0;
        for (let k = 0; k < 4; k += 1) {
          const p = project(H, u.world[k]);
          const e = Math.hypot(p.x - u.marker.corners[k].x, p.y - u.marker.corners[k].y);
          sum += e * e;
          err = Math.max(err, e);
        }
        const side = Math.sqrt(quadArea(u.marker.corners));
        // (loose enough for a sheet that is not quite flat, whose marks do
        // not lie on one plane; a mark read in the wrong place is still dropped)
        const tol = Math.max(2.5, 0.25 * side);
        if (err > tol && err / tol > worstErr) {
          worstErr = err / tol;
          worst = i;
        }
      });
      if (strict && worst >= 0) {
        if (used.length > 2) {
          used = used.filter((_, i) => i !== worst);
          continue;
        }
        return null;
      }
      if (!orientationOk(H, used)) return null;
      return { H, used, reprojError: Math.sqrt(sum / (used.length * 4)) };
    }
  }

  /* Classic board, before its marks are measured: the registry's grid prior
   * is given relative to the four mark centres, so fit from those (exact),
   * or from the nominal mark squares when a mark is missing. */
  function fitClassicPrior(byCorner, nominal) {
    if (byCorner.size < 4) return fitMarks(byCorner, nominal, false);
    const src = [];
    const dst = [];
    const used = [];
    for (const corner of ["tl", "tr", "br", "bl"]) {
      const m = byCorner.get(corner);
      src.push(quadCenter(nominal[corner]));
      dst.push(quadCenter(m.corners));
      used.push({ corner, marker: m, world: nominal[corner] });
    }
    const H = homography(src, dst);
    if (!orientationOk(H, used)) return null;
    return { H, used, reprojError: 0 };
  }

  /* Locate a board: exact marks for printed boards; for the classic board the
   * marks measured so far (or the prior), then its grid lines. For the
   * classic board the fit also says whether the grid found agrees with the
   * print (`structure`: true, false, or null when that could not be told;
   * see refineClassicGrid and refineGridProjective) and with the tile marks
   * read in the same image (`markers`, optional): most of them near a cell
   * centre, and none that the grid moved by a whole cell would keep on the
   * board while this one loses it. */
  function locate(image, info, byCorner, learned, markers) {
    if (!info.classic) {
      const fit = fitMarks(byCorner, info.nominal, true);
      if (fit) fit.world = info.nominal;
      return fit;
    }
    const fit = learned ? fitMarks(byCorner, learned, true) : fitClassicPrior(byCorner, info.nominal);
    if (!fit) return null;
    fit.world = learned || info.nominal;
    const size = info.geometry.def.spec.size;
    let H = fit.H;
    let rms = null;
    let structure = null;
    // Once the marks are measured the map is already close: one look along
    // the lines is enough. Otherwise start with the straight-line stage.
    for (let pass = 0; pass < (learned ? 0 : 2); pass += 1) {
      const g = refineClassicGrid(image, H, size);
      if (!g.ok) break;
      H = g.H;
      rms = Math.max(g.fits[0].rms, g.fits[1].rms);
      structure = g.structure;
    }
    // a wider first look when the straight-line stage could not settle
    for (let pass = 0; pass < (learned ? 1 : 3); pass += 1) {
      const g = refineGridProjective(image, H, size, pass === 0 && rms === null && !learned ? 0.45 : 0.3);
      if (!g.ok) break;
      H = g.H;
      rms = g.rms;
      structure = g.structure;
    }
    fit.gridOk = rms !== null;
    fit.structure = fit.gridOk ? structure : null;
    if (fit.gridOk) {
      fit.H = H;
      // residual of the fitted grid lines, in pixels (cell size near the board centre)
      const c = size / 2;
      const a = project(H, { x: c, y: c });
      const b = project(H, { x: c + 1, y: c });
      fit.reprojError = Math.hypot(b.x - a.x, b.y - a.y) * rms;
      if (markers) {
        const t = tileEvidence(H, markers, info.board);
        if (t.total && (t.better || 2 * t.near < t.total)) fit.structure = false;
      }
    }
    return fit;
  }

  /* Classic board: the tile marks read in an image, against a grid map: how
   * many sit near a cell centre, and whether the grid moved by a whole cell
   * in some direction would keep more of the tiles on the board (it would,
   * were the grid locked one cell off next to tiles at the rim). */
  function tileEvidence(H, markers, board) {
    const out = { total: 0, near: 0, better: false };
    const Hinv = invert(H);
    if (!Hinv) return out;
    const kept = new Array(9).fill(0);
    for (const m of markers) {
      if (!TILE_CELLS[m.id]) continue;
      const wc = m.corners.map((p) => project(Hinv, p));
      out.total += 1;
      const c = quadCenter(wc);
      if (Math.abs(c.x - Math.round(c.x)) <= 0.45 && Math.abs(c.y - Math.round(c.y)) <= 0.45) out.near += 1;
      for (let s = 0; s < 9; s += 1) {
        const dx = (s % 3) - 1;
        const dy = Math.floor(s / 3) - 1;
        if (tileFromWorld(m.id, wc.map((p) => ({ x: p.x + dx, y: p.y + dy })), board)) kept[s] += 1;
      }
    }
    out.better = kept.some((v) => v > kept[4]);
    return out;
  }

  // The map must keep the paper's orientation (a mirror means a wrong fit).
  function orientationOk(H, used) {
    const w = used[0].world;
    const a = project(H, w[0]);
    const b = project(H, w[1]);
    const c = project(H, w[3]);
    return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 0;
  }

  /* Classic board: find the 21 + 21 printed grid lines around where the
   * current map puts them and correct the map so line k sits at -0.5 + k.
   * The comb of 21 lines is looked for within about a third of a cell of
   * where the map puts it. When the map is off by half a cell or more (the
   * sheets are not always taped the same way), the comb lands on the
   * neighbouring lines and still matches 20 of the 21. So the comb one cell
   * to each side is tried as well, and the one that fits the print is kept:
   * its two outer lines are strong (the grid's border) and one cell beyond
   * them there is only margin. Returns { H, ok, fits, structure } with the
   * corrected map (structure: true when on each axis exactly one comb
   * fitted, null when that could not be told). */
  const GRID_BINS = 20;
  const GRID_REACH = 3.5; // the profiles run this many cells beyond the grid on each side
  const GRID_EDGE = 0.5; // an outer line is at least this strong, as a share of a typical line
  const GRID_MARGIN = 0.2; // one cell beyond it, no line stronger than this share
  const GRID_CONTRAST = 8; // grey levels a typical line must stand out by for these tests
  function refineClassicGrid(img, H, size) {
    const d = img.data;
    const w = img.width;
    const h = img.height;
    const X0 = -GRID_REACH;
    const nb = (size + 2 * GRID_REACH) * GRID_BINS;
    const prof = new Float64Array(nb);
    const hp = new Float64Array(nb);
    const tmp = new Float64Array(size);
    const fits = [];
    for (let axis = 0; axis < 2; axis += 1) {
      for (let b = 0; b < nb; b += 1) {
        const t = X0 + (b + 0.5) / GRID_BINS;
        let m = 0;
        for (let j = 0; j < size; j += 1) {
          const X = axis === 0 ? t : j;
          const Y = axis === 0 ? j : t;
          const iw = H[6] * X + H[7] * Y + H[8];
          const x = (H[0] * X + H[1] * Y + H[2]) / iw;
          const y = (H[3] * X + H[4] * Y + H[5]) / iw;
          if (x < 0 || y < 0 || x > w - 1 || y > h - 1) continue;
          tmp[m] = 255 - lumAt(d, w, h, x, y);
          m += 1;
        }
        if (m < size * 0.5) {
          prof[b] = NaN;
          continue;
        }
        // mean of the lighter 70 % (pieces are dark everywhere, lines only here)
        const view = tmp.subarray(0, m).sort();
        const keep = Math.max(1, Math.round(m * 0.7));
        let s = 0;
        for (let i = 0; i < keep; i += 1) s += view[i];
        prof[b] = s / keep;
      }
      const half = GRID_BINS / 2;
      for (let b = 0; b < nb; b += 1) {
        if (Number.isNaN(prof[b])) {
          hp[b] = 0;
          continue;
        }
        let s = 0;
        let c = 0;
        for (let k = Math.max(0, b - half); k <= Math.min(nb - 1, b + half); k += 1) {
          if (!Number.isNaN(prof[k])) {
            s += prof[k];
            c += 1;
          }
        }
        hp[b] = Math.max(0, prof[b] - s / c);
      }
      const at = (pos) => {
        const f = (pos - X0) * GRID_BINS - 0.5;
        const i = Math.floor(f);
        if (i < 0 || i >= nb - 1) return 0;
        const r = f - i;
        return hp[i] * (1 - r) + hp[i + 1] * r;
      };
      // coarse search over offset and pitch
      let comb = { score: -1, a: -0.5, p: 1 };
      for (let p = 0.97; p <= 1.0301; p += 0.002) {
        for (let a = -0.85; a <= -0.15; a += 0.5 / GRID_BINS) {
          let s = 0;
          for (let k = 0; k <= size; k += 1) s += at(a + p * k);
          if (s > comb.score) comb = { score: s, a, p };
        }
      }
      // the same comb one cell to each side, against the print
      const peakNear = (pos) => {
        const lo = Math.max(0, Math.floor((pos - 0.2 - X0) * GRID_BINS));
        const hi = Math.min(nb - 1, Math.ceil((pos + 0.2 - X0) * GRID_BINS));
        let v = 0;
        for (let i = lo; i <= hi; i += 1) if (hp[i] > v) v = hp[i];
        return v;
      };
      const fitting = [];
      for (const shift of [0, -1, 1]) {
        const a0 = comb.a + shift * comb.p;
        const inner = [];
        for (let k = 1; k < size; k += 1) inner.push(peakNear(a0 + comb.p * k));
        inner.sort((x, y) => x - y);
        const typical = inner[inner.length >> 1];
        const edge = Math.min(peakNear(a0), peakNear(a0 + comb.p * size));
        const margin = Math.max(peakNear(a0 - comb.p), peakNear(a0 + comb.p * (size + 1)));
        if (typical >= GRID_CONTRAST && edge >= GRID_EDGE * typical && margin <= GRID_MARGIN * typical) fitting.push({ a0, gap: edge - margin });
      }
      if (fitting.length) comb.a = fitting.sort((x, y) => y.gap - x.gap)[0].a0;
      // refine every line locally, then least squares with outlier rejection
      const pos = [];
      for (let k = 0; k <= size; k += 1) {
        const c = comb.a + comb.p * k;
        let bi = -1;
        let bv = 0;
        const lo = Math.max(1, Math.floor((c - 0.2 - X0) * GRID_BINS));
        const hi = Math.min(nb - 2, Math.ceil((c + 0.2 - X0) * GRID_BINS));
        for (let i = lo; i <= hi; i += 1) {
          if (hp[i] > bv) {
            bv = hp[i];
            bi = i;
          }
        }
        if (bi < 0) continue;
        const den = hp[bi - 1] - 2 * hp[bi] + hp[bi + 1];
        const sub = den < 0 ? (0.5 * (hp[bi - 1] - hp[bi + 1])) / den : 0;
        pos.push({ k, x: X0 + (bi + 0.5 + sub) / GRID_BINS, wgt: bv });
      }
      let a = comb.a;
      let p = comb.p;
      let rms = 1;
      let kept = pos;
      for (let it = 0; it < 3 && kept.length >= 4; it += 1) {
        let sw = 0;
        let sk = 0;
        let sx = 0;
        let skk = 0;
        let skx = 0;
        for (const q of kept) {
          sw += q.wgt;
          sk += q.wgt * q.k;
          sx += q.wgt * q.x;
          skk += q.wgt * q.k * q.k;
          skx += q.wgt * q.k * q.x;
        }
        const det = sw * skk - sk * sk;
        if (!(det > 0)) break;
        p = (sw * skx - sk * sx) / det;
        a = (sx - p * sk) / sw;
        let e = 0;
        for (const q of kept) e += (q.x - a - p * q.k) ** 2;
        rms = Math.sqrt(e / kept.length);
        const next = kept.filter((q) => Math.abs(q.x - a - p * q.k) < 0.12);
        if (next.length === kept.length) break;
        kept = next;
      }
      // contrast: line peaks against the level between lines
      let peak = 0;
      for (const q of kept) peak += q.wgt;
      peak /= Math.max(1, kept.length);
      let between = 0;
      let nbetween = 0;
      for (let b = 0; b < nb; b += 1) {
        const u = (X0 + (b + 0.5) / GRID_BINS - a) / p;
        if (u < 0 || u > size || Math.abs(u - Math.round(u)) * p < 0.25) continue;
        between += hp[b];
        nbetween += 1;
      }
      between /= Math.max(1, nbetween);
      fits.push({ a, p, rms, lines: kept.length, contrast: peak / (between + 1), structure: fitting.length === 1 ? true : null });
    }
    const ok = fits.every((f) => f.lines >= size * 0.6 && f.rms < 0.08 && f.contrast > 3 && Math.abs(f.p - 1) < 0.03);
    const A = [fits[0].p, 0, fits[0].a + 0.5 * fits[0].p, 0, fits[1].p, fits[1].a + 0.5 * fits[1].p, 0, 0, 1];
    return { H: normalizeH(multiply(H, A)), ok, fits, structure: fits.every((f) => f.structure) ? true : null };
  }

  /* Classic board, second stage: measure every grid line along its length
   * (in pieces a few cells long), then fit the homography C that puts all
   * those measured points back on their lines. Each point on a vertical line
   * x = x_k gives the linear condition c1.P - x_k c3.P = 0 (c1, c2, c3 the
   * rows of C), and similarly for horizontal lines, so C comes from one
   * homogeneous least squares problem. Corrects the perspective error that
   * an approximate mark geometry leaves. The places one cell beyond the two
   * outer lines are looked at too: there the print has only margin, and the
   * outer lines are strong (`structure`: false when the map is a whole cell
   * off, see below). Returns { H, ok, rms, structure }. */
  function refineGridProjective(img, H, size, half) {
    const d = img.data;
    const w = img.width;
    const h = img.height;
    const SEG = 4; // cells per piece of line
    const HALF = half || 0.3; // search half width, in cells
    const STEPS = Math.round(2 * HALF * GRID_BINS);
    const prof = new Float64Array(STEPS + 1);
    const obs = []; // { axis, P: {x, y}, target, wgt }
    // line strengths per axis: [inner lines], [outer lines low, high], [margins low, high]
    const inner = [[], []];
    const outer = [[[], []], [[], []]];
    const margin = [[[], []], [[], []]];
    for (let axis = 0; axis < 2; axis += 1) {
      for (let k = -1; k <= size + 1; k += 1) {
        const line = -0.5 + k;
        for (let s0 = 0; s0 < size; s0 += SEG) {
          const s1 = Math.min(size, s0 + SEG);
          for (let i = 0; i <= STEPS; i += 1) {
            const t = line - HALF + i / GRID_BINS;
            let sum = 0;
            let cnt = 0;
            for (let j = s0; j < s1; j += 1) {
              const X = axis === 0 ? t : j;
              const Y = axis === 0 ? j : t;
              const iw = H[6] * X + H[7] * Y + H[8];
              const x = (H[0] * X + H[1] * Y + H[2]) / iw;
              const y = (H[3] * X + H[4] * Y + H[5]) / iw;
              if (x < 0 || y < 0 || x > w - 1 || y > h - 1) continue;
              sum += 255 - lumAt(d, w, h, x, y);
              cnt += 1;
            }
            prof[i] = cnt ? sum / cnt : NaN;
          }
          let mean = 0;
          let n = 0;
          for (let i = 0; i <= STEPS; i += 1) {
            if (!Number.isNaN(prof[i])) {
              mean += prof[i];
              n += 1;
            }
          }
          if (n < STEPS * 0.8) continue;
          mean /= n;
          let bi = -1;
          let bv = 0;
          for (let i = 1; i < STEPS; i += 1) {
            const v = prof[i] - mean;
            if (v > bv) {
              bv = v;
              bi = i;
            }
          }
          if (k < 0 || k > size) {
            margin[axis][k < 0 ? 0 : 1].push(bv);
            continue;
          }
          if (k === 0 || k === size) outer[axis][k === 0 ? 0 : 1].push(bv);
          else inner[axis].push(bv);
          if (bi < 0 || bv < 12) continue; // no clear line here (covered by a piece)
          const y0 = prof[bi - 1];
          const y1 = prof[bi];
          const y2 = prof[bi + 1];
          const den = y0 - 2 * y1 + y2;
          const sub = den < 0 ? (0.5 * (y0 - y2)) / den : 0;
          const at = line - HALF + (bi + sub) / GRID_BINS;
          const mid = (s0 + s1 - 1) / 2;
          obs.push({ axis, P: axis === 0 ? { x: at, y: mid } : { x: mid, y: at }, target: line, wgt: Math.min(bv, 80) });
        }
      }
    }
    const perAxis = [0, 0];
    for (const o of obs) perAxis[o.axis] += 1;
    if (perAxis[0] < size || perAxis[1] < size) return { H, ok: false, rms: null };
    // normalise world coordinates around the board centre
    const c0 = (size - 1) / 2;
    const sc = 2 / size;
    let kept = obs;
    let C = null;
    let rms = null;
    const limits = [0.3, 0.15, 0.1, 0.1]; // outlier limits, tightened as the fit improves
    for (let it = 0; it < limits.length; it += 1) {
      const M = new Float64Array(81);
      const row = new Float64Array(9);
      for (const o of kept) {
        const px = (o.P.x - c0) * sc;
        const py = (o.P.y - c0) * sc;
        const tg = (o.target - c0) * sc;
        row.fill(0);
        const base = o.axis === 0 ? 0 : 3;
        row[base] = px;
        row[base + 1] = py;
        row[base + 2] = 1;
        row[6] = -tg * px;
        row[7] = -tg * py;
        row[8] = -tg;
        for (let a = 0; a < 9; a += 1) {
          if (row[a] === 0) continue;
          for (let b = 0; b < 9; b += 1) M[a * 9 + b] += o.wgt * row[a] * row[b];
        }
      }
      const cn = smallestEigenvector(M, 9);
      // back to world units: C = N^-1 * Cn * N with N(p) = (p - c0) * sc
      const N = [sc, 0, -sc * c0, 0, sc, -sc * c0, 0, 0, 1];
      const Ninv = [1 / sc, 0, c0, 0, 1 / sc, c0, 0, 0, 1];
      C = normalizeH(multiply(Ninv, multiply(cn, N)));
      let e = 0;
      const next = [];
      for (const o of kept) {
        const q = project(C, o.P);
        const r = (o.axis === 0 ? q.x : q.y) - o.target;
        e += r * r;
        if (Math.abs(r) < limits[it]) next.push(o);
      }
      rms = Math.sqrt(e / kept.length);
      if (next.length < 2 * size) break;
      if (next.length === kept.length && it >= 2) break;
      kept = next;
    }
    // the correction must be small: board corners move by less than a cell
    let move = 0;
    for (const p of [{ x: -0.5, y: -0.5 }, { x: size - 0.5, y: -0.5 }, { x: size - 0.5, y: size - 0.5 }, { x: -0.5, y: size - 0.5 }]) {
      const q = project(C, p);
      move = Math.max(move, Math.hypot(q.x - p.x, q.y - p.y));
    }
    const Cinv = invert(C);
    const ok = !!Cinv && rms !== null && rms < 0.06 && move < 1.5;
    // Against the print: true when every side agrees, false when one
    // disagrees, null when a side could not be measured (out of the picture,
    // too little contrast). Medians: a piece may hide a stretch of a line.
    const mid = (list) => (list.length ? list.slice().sort((a, b) => a - b)[list.length >> 1] : NaN);
    let structure = true;
    for (let axis = 0; axis < 2; axis += 1) {
      const typical = mid(inner[axis]);
      for (let side = 0; side < 2; side += 1) {
        const e = mid(outer[axis][side]);
        const m = mid(margin[axis][side]);
        if (!(typical >= GRID_CONTRAST) || Number.isNaN(e) || Number.isNaN(m)) {
          if (structure === true) structure = null;
        } else if (e < GRID_EDGE * typical || m > GRID_MARGIN * typical) {
          structure = false;
        }
      }
    }
    return { H: ok ? normalizeH(multiply(H, Cinv)) : H, ok, rms, structure };
  }

  // ---------------------------------------------------------------------------
  // Measuring the cells

  function quadBasis(out, o, X, Y) {
    out[o] = 1;
    out[o + 1] = X;
    out[o + 2] = Y;
    out[o + 3] = X * X;
    out[o + 4] = X * Y;
    out[o + 5] = Y * Y;
  }

  // Weighted least squares of a quadratic surface (6 coefficients) by Gaussian elimination.
  const NE = new Float64Array(42);
  function solveQuad(m, basis, values, weights, coef) {
    NE.fill(0);
    for (let i = 0; i < m; i += 1) {
      const wgt = weights[i];
      if (!(wgt > 0)) continue;
      const o = i * 6;
      const v = values[i];
      for (let r = 0; r < 6; r += 1) {
        const br = basis[o + r] * wgt;
        for (let c = r; c < 6; c += 1) NE[r * 7 + c] += br * basis[o + c];
        NE[r * 7 + 6] += br * v;
      }
    }
    for (let r = 0; r < 6; r += 1) {
      for (let c = 0; c < r; c += 1) NE[r * 7 + c] = NE[c * 7 + r];
      NE[r * 7 + r] += 1e-6; // tiny ridge keeps a flat fit when data is thin
    }
    for (let col = 0; col < 6; col += 1) {
      let piv = col;
      for (let r = col + 1; r < 6; r += 1) if (Math.abs(NE[r * 7 + col]) > Math.abs(NE[piv * 7 + col])) piv = r;
      if (piv !== col) {
        for (let c = 0; c < 7; c += 1) {
          const t = NE[col * 7 + c];
          NE[col * 7 + c] = NE[piv * 7 + c];
          NE[piv * 7 + c] = t;
        }
      }
      const div = NE[col * 7 + col];
      if (Math.abs(div) < 1e-12) return false;
      for (let r = 0; r < 6; r += 1) {
        if (r === col) continue;
        const f = NE[r * 7 + col] / div;
        if (f === 0) continue;
        for (let c = col; c < 7; c += 1) NE[r * 7 + c] -= f * NE[col * 7 + c];
      }
    }
    for (let r = 0; r < 6; r += 1) coef[r] = NE[r * 7 + 6] / NE[r * 7 + r];
    return true;
  }

  function evalQuad(coef, basis, o) {
    return coef[0] * basis[o] + coef[1] * basis[o + 1] + coef[2] * basis[o + 2] +
      coef[3] * basis[o + 3] + coef[4] * basis[o + 4] + coef[5] * basis[o + 5];
  }

  // Per-board scratch buffers for measureCells (allocated once per board).
  function scratchFor(info, holder) {
    if (holder.scratch && holder.scratch.id === info.id) return holder.scratch;
    const total = info.sampleStart[info.n];
    const maxPts = info.n + 256;
    holder.scratch = {
      id: info.id,
      rgb: new Float32Array(total * 3),
      valid: new Uint8Array(total),
      lums: new Float64Array(64),
      fitBasis: new Float64Array(maxPts * 6),
      fitL: new Float64Array(maxPts),
      fitR: new Float64Array(maxPts),
      fitG: new Float64Array(maxPts),
      fitB: new Float64Array(maxPts),
      fitW: new Float64Array(maxPts),
      fitCell: new Int32Array(maxPts),
      cellR: new Float64Array(info.n),
      cellG: new Float64Array(info.n),
      cellB: new Float64Array(info.n),
      shade: new Float64Array(info.n),
      medL: new Float64Array(info.n),
      spreadL: new Float64Array(info.n),
      shadeMed: new Float64Array(info.n),
      grey: new Uint8Array(info.n),
      queue: new Int32Array(info.n),
      paperLike: new Uint8Array(info.n),
      factor: new Float64Array(info.n),
      tint: new Float64Array(info.n), // the same with grey cells kept (see readColours)
      vals: new Float64Array(256),
      valsAll: new Float64Array(256),
      scores: new Float32Array(info.n),
      cR: null, // the paper's colour surfaces of the last frame (see inkAt)
      cG: null,
      cB: null,
    };
    return holder.scratch;
  }

  function readRGB(d, w, h, x, y, out, o) {
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const i = (y0 * w + x0) * 4;
    const j = i + w * 4;
    const a = (1 - fx) * (1 - fy);
    const b = fx * (1 - fy);
    const c = (1 - fx) * fy;
    const e = fx * fy;
    out[o] = d[i] * a + d[i + 4] * b + d[j] * c + d[j + 4] * e;
    out[o + 1] = d[i + 1] * a + d[i + 5] * b + d[j + 1] * c + d[j + 5] * e;
    out[o + 2] = d[i + 2] * a + d[i + 6] * b + d[j + 2] * c + d[j + 6] * e;
  }

  /* Score every cell: the share of its samples that do not look like the
   * paper around it. The paper's local colour is a smooth surface fitted to
   * the cells and anchors that look like paper (robust, iterated). Returns
   * the scratch's Float32Array of scores (NaN where too little is visible). */
  function measureCells(img, info, H, anchors, holder) {
    const sc = scratchFor(info, holder);
    const d = img.data;
    const w = img.width;
    const h = img.height;
    const n = info.n;
    const S = info.samples;
    const start = info.sampleStart;
    const total = start[n];
    const xmax = w - 1.001;
    const ymax = h - 1.001;
    const { rgb, valid } = sc;
    for (let i = 0; i < total; i += 1) {
      const X = S[2 * i];
      const Y = S[2 * i + 1];
      const iw = H[6] * X + H[7] * Y + H[8];
      const x = (H[0] * X + H[1] * Y + H[2]) / iw;
      const y = (H[3] * X + H[4] * Y + H[5]) / iw;
      if (!(iw > 0 && x >= 0 && y >= 0 && x <= xmax && y <= ymax)) {
        valid[i] = 0;
        continue;
      }
      valid[i] = 1;
      readRGB(d, w, h, x, y, rgb, i * 3);
    }

    // Paper candidates: each cell's brighter half, then the anchors.
    const { fitBasis, fitL, fitR, fitG, fitB, fitW, fitCell, lums, cellR, cellG, cellB } = sc;
    let m = 0;
    for (let c = 0; c < n; c += 1) {
      cellR[c] = NaN;
      sc.medL[c] = NaN;
      let cnt = 0;
      for (let i = start[c]; i < start[c + 1]; i += 1) {
        if (!valid[i]) continue;
        lums[cnt] = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
        cnt += 1;
      }
      if (cnt < (start[c + 1] - start[c]) * TUNING.minValidShare) continue;
      const med = median(lums, cnt);
      sc.medL[c] = med;
      sc.spreadL[c] = lums[Math.floor(0.8 * (cnt - 1))] - lums[Math.floor(0.2 * (cnt - 1))];
      let r = 0;
      let g = 0;
      let b = 0;
      let k = 0;
      for (let i = start[c]; i < start[c + 1]; i += 1) {
        if (!valid[i]) continue;
        const l = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
        if (l < med - 1e-9) continue;
        r += rgb[i * 3];
        g += rgb[i * 3 + 1];
        b += rgb[i * 3 + 2];
        k += 1;
      }
      for (let q = 0; q < 6; q += 1) fitBasis[m * 6 + q] = info.basis[c * 6 + q];
      fitR[m] = r / k;
      fitG[m] = g / k;
      fitB[m] = b / k;
      fitL[m] = 0.299 * fitR[m] + 0.587 * fitG[m] + 0.114 * fitB[m];
      fitCell[m] = c;
      cellR[c] = fitR[m];
      cellG[c] = fitG[m];
      cellB[c] = fitB[m];
      m += 1;
    }
    const norm = info.norm;
    const tmp = [0, 0, 0];
    for (const p of anchors) {
      if (m >= fitW.length) break;
      const q = project(H, p);
      if (!(q.x >= 0 && q.y >= 0 && q.x <= xmax && q.y <= ymax)) continue;
      readRGB(d, w, h, q.x, q.y, tmp, 0);
      quadBasis(fitBasis, m * 6, (p.x - norm.cx) / norm.sx, (p.y - norm.cy) / norm.sy);
      fitR[m] = tmp[0];
      fitG[m] = tmp[1];
      fitB[m] = tmp[2];
      fitL[m] = 0.299 * tmp[0] + 0.587 * tmp[1] + 0.114 * tmp[2];
      fitCell[m] = -1;
      m += 1;
    }
    const scores = sc.scores;
    if (m < 3) {
      scores.fill(NaN);
      sc.cR = sc.cG = sc.cB = null;
      return scores;
    }

    // Robust fit of the paper's brightness: cells darker than the surface
    // (pieces) and much brighter (glare) lose their weight.
    const cL = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < m; i += 1) fitW[i] = 1;
    let ok = true;
    for (let it = 0; it < 5 && ok; it += 1) {
      ok = solveQuad(m, fitBasis, fitL, fitW, cL);
      if (!ok) break;
      for (let i = 0; i < m; i += 1) {
        const f = Math.max(1, evalQuad(cL, fitBasis, i * 6));
        const r = fitL[i] / f - 1;
        fitW[i] = r < -0.12 ? 0 : r < -0.05 ? (r + 0.12) / 0.07 : r > 0.15 ? 0.25 : 1;
      }
    }
    let wsum = 0;
    for (let i = 0; i < m; i += 1) wsum += fitW[i];
    const cR = [0, 0, 0, 0, 0, 0];
    const cG = [0, 0, 0, 0, 0, 0];
    const cB = [0, 0, 0, 0, 0, 0];
    if (!ok || wsum < 6 || !solveQuad(m, fitBasis, fitR, fitW, cR) ||
        !solveQuad(m, fitBasis, fitG, fitW, cG) || !solveQuad(m, fitBasis, fitB, fitW, cB)) {
      // Too little paper to fit a surface: use the brightest cells' colour everywhere.
      const order = Array.from({ length: m }, (_, i) => i).sort((a, b) => fitL[b] - fitL[a]);
      const top = order.slice(0, Math.max(1, Math.round(m * 0.3)));
      const avg = (arr) => top.reduce((s, i) => s + arr[i], 0) / top.length;
      cR.fill(0);
      cG.fill(0);
      cB.fill(0);
      cR[0] = avg(fitR);
      cG[0] = avg(fitG);
      cB[0] = avg(fitB);
    }

    // Local shading: a soft shadow is narrower than the smooth surface can
    // follow. Around each cell, the paper-like cells (colourless, not black)
    // say how much darker the paper is there than the surface says.
    // Grey pieces (a kit printed in black and white) are colourless too, but
    // meet white paper with a sharp step, where a shadow fades in: dark
    // colourless cells next to bright paper, and the same grey joined to
    // them, are left out.
    const { shade, shadeMed, medL, spreadL, grey, queue, paperLike, factor, vals } = sc;
    for (let c = 0; c < n; c += 1) {
      paperLike[c] = 0;
      grey[c] = 0;
      if (Number.isNaN(cellR[c])) continue;
      const o = c * 6;
      const wr = Math.max(8, evalQuad(cR, info.basis, o));
      const wg = Math.max(8, evalQuad(cG, info.basis, o));
      const wb = Math.max(8, evalQuad(cB, info.basis, o));
      const nr = cellR[c] / wr;
      const ng = cellG[c] / wg;
      const nb = cellB[c] / wb;
      const hi = Math.max(nr, ng, nb);
      const lo = Math.min(nr, ng, nb);
      shade[c] = 0.299 * nr + 0.587 * ng + 0.114 * nb;
      const wl = 0.299 * wr + 0.587 * wg + 0.114 * wb;
      shadeMed[c] = medL[c] / wl;
      spreadL[c] /= wl;
      if (hi - lo < TUNING.paperChroma && shade[c] > 0.3) paperLike[c] = 1;
    }
    const adj = info.adj;
    const adjStart = info.adjStart;
    let qn = 0;
    // (a shadow edge running through a cell leaves that cell uneven; a step
    // counts as sharp only between two even cells)
    for (let c = 0; c < n; c += 1) {
      if (!paperLike[c] || shadeMed[c] >= 0.72 || spreadL[c] > 0.1) continue;
      for (let k = adjStart[c]; k < adjStart[c + 1]; k += 1) {
        const j = adj[k];
        if (paperLike[j] && spreadL[j] <= 0.1 && shadeMed[j] >= 0.85 && shadeMed[j] - shadeMed[c] >= 0.25) {
          grey[c] = 1;
          queue[qn] = c;
          qn += 1;
          break;
        }
      }
    }
    for (let qi = 0; qi < qn; qi += 1) {
      const c = queue[qi];
      for (let k = adjStart[c]; k < adjStart[c + 1]; k += 1) {
        const j = adj[k];
        if (grey[j] || !paperLike[j] || shadeMed[j] >= 0.72 || Math.abs(shadeMed[j] - shadeMed[c]) > 0.08) continue;
        grey[j] = 1;
        queue[qn] = j;
        qn += 1;
      }
    }
    // All the pieces together cover only so many cells: a larger grey patch
    // is a shadow after all.
    if (qn > info.pieceArea) {
      for (let c0 = 0; c0 < n; c0 += 1) {
        if (grey[c0] !== 1) continue;
        let head = 0;
        let tail = 0;
        queue[tail++] = c0;
        grey[c0] = 2;
        while (head < tail) {
          const c = queue[head++];
          for (let k = adjStart[c]; k < adjStart[c + 1]; k += 1) {
            const j = adj[k];
            if (grey[j] !== 1) continue;
            grey[j] = 2;
            queue[tail++] = j;
          }
        }
        const keep = tail <= info.pieceArea ? 3 : 0;
        for (let i = 0; i < tail; i += 1) grey[queue[i]] = keep;
      }
    }
    // (on a colour kit a dark patch without colour is never a piece: the
    // colour reading takes its local white from every paper-like cell, grey
    // ones included, in `tint`)
    const near = info.near;
    const nearStart = info.nearStart;
    const { tint, valsAll } = sc;
    const localWhite = (list, cnt) => {
      median(list, cnt); // sorts the first cnt values
      const f = list[Math.floor(TUNING.shadeRank * (cnt - 1))];
      return f < 0.5 ? 0.5 : f > 1.05 ? 1.05 : f;
    };
    for (let c = 0; c < n; c += 1) {
      let cnt = 0;
      let all = 0;
      for (let k = nearStart[c]; k < nearStart[c + 1] && all < vals.length; k += 1) {
        const j = near[k];
        if (!paperLike[j]) continue;
        valsAll[all] = shade[j];
        all += 1;
        if (!grey[j]) {
          vals[cnt] = shade[j];
          cnt += 1;
        }
      }
      factor[c] = cnt < 4 ? 1 : localWhite(vals, cnt);
      tint[c] = all < 4 ? 1 : localWhite(valsAll, all);
    }

    // (inkOf's rule, written out: this loop runs for every sample of every frame)
    const { chromaLow, chromaHigh, darkLow, darkHigh, minValidShare, bareDark, fullDark } = TUNING;
    const bareChromaLow = info.classic ? chromaLow : TUNING.bareChromaLow;
    const bareChromaHigh = info.classic ? chromaHigh : TUNING.bareChromaHigh;
    for (let c = 0; c < n; c += 1) {
      const o = c * 6;
      const wr = Math.max(8, evalQuad(cR, info.basis, o) * factor[c]);
      const wg = Math.max(8, evalQuad(cG, info.basis, o) * factor[c]);
      const wb = Math.max(8, evalQuad(cB, info.basis, o) * factor[c]);
      let sum = 0;
      let cnt = 0;
      for (let i = start[c]; i < start[c + 1]; i += 1) {
        if (!valid[i]) continue;
        const nr = rgb[i * 3] / wr;
        const ng = rgb[i * 3 + 1] / wg;
        const nb = rgb[i * 3 + 2] / wb;
        const dark = 1 - (0.299 * nr + 0.587 * ng + 0.114 * nb);
        const hi = nr > ng ? (nr > nb ? nr : nb) : ng > nb ? ng : nb;
        const lo = nr < ng ? (nr < nb ? nr : nb) : ng < nb ? ng : nb;
        const shaded = dark <= bareDark ? 0 : dark >= fullDark ? 1 : (dark - bareDark) / (fullDark - bareDark);
        const cLow = bareChromaLow + (chromaLow - bareChromaLow) * shaded;
        const cHigh = bareChromaHigh + (chromaHigh - bareChromaHigh) * shaded;
        let ink = (hi - lo - cLow) / (cHigh - cLow);
        const byDark = (dark - darkLow) / (darkHigh - darkLow);
        if (byDark > ink) ink = byDark;
        sum += ink < 0 ? 0 : ink > 1 ? 1 : ink;
        cnt += 1;
      }
      scores[c] = cnt >= (start[c + 1] - start[c]) * minValidShare ? sum / cnt : NaN;
    }
    sc.cR = cR;
    sc.cG = cG;
    sc.cB = cB;
    return scores;
  }

  /* How much one sample looks like a piece, from 0 (paper) to 1, given its
   * colour divided by the colour of the paper around it: the rule of
   * measureCells (which writes it out in its loop), for single samples. */
  function inkOf(nr, ng, nb, classic) {
    const dark = 1 - (0.299 * nr + 0.587 * ng + 0.114 * nb);
    const hi = nr > ng ? (nr > nb ? nr : nb) : ng > nb ? ng : nb;
    const lo = nr < ng ? (nr < nb ? nr : nb) : ng < nb ? ng : nb;
    // (the classic kit's tiles carry printed pictures with pale parts: there,
    // faint colour keeps counting as it did)
    const bareLow = classic ? INK_CHROMA_LOW : INK_BARE_LOW;
    const bareHigh = classic ? INK_CHROMA_HIGH : INK_BARE_HIGH;
    const shaded = dark <= INK_BARE_DARK ? 0 : dark >= INK_FULL_DARK ? 1 : (dark - INK_BARE_DARK) / (INK_FULL_DARK - INK_BARE_DARK);
    const cLow = bareLow + (INK_CHROMA_LOW - bareLow) * shaded;
    const cHigh = bareHigh + (INK_CHROMA_HIGH - bareHigh) * shaded;
    let ink = (hi - lo - cLow) / (cHigh - cLow);
    const byDark = (dark - INK_DARK_LOW) / (INK_DARK_HIGH - INK_DARK_LOW);
    if (byDark > ink) ink = byDark;
    return ink < 0 ? 0 : ink > 1 ? 1 : ink;
  }
  const INK_CHROMA_LOW = TUNING.chromaLow;
  const INK_CHROMA_HIGH = TUNING.chromaHigh;
  const INK_BARE_LOW = TUNING.bareChromaLow;
  const INK_BARE_HIGH = TUNING.bareChromaHigh;
  const INK_DARK_LOW = TUNING.darkLow;
  const INK_DARK_HIGH = TUNING.darkHigh;
  const INK_BARE_DARK = TUNING.bareDark;
  const INK_FULL_DARK = TUNING.fullDark;

  /* One more sample, anywhere on the board's plane (world X, Y): the same
   * reading as a cell's samples, against the paper found by the last
   * measureCells on this scratch, with the local shading of cell c. NaN
   * outside the image. */
  const INK_RGB = [0, 0, 0];
  const INK_BASIS = new Float64Array(6);
  const INK_NORM = [0, 0, 0]; // that sample's colour divided by the paper's
  function inkAt(img, info, sc, H, X, Y, c) {
    if (!sc.cR) return NaN;
    const iw = H[6] * X + H[7] * Y + H[8];
    const x = (H[0] * X + H[1] * Y + H[2]) / iw;
    const y = (H[3] * X + H[4] * Y + H[5]) / iw;
    if (!(iw > 0 && x >= 0 && y >= 0 && x <= img.width - 1.001 && y <= img.height - 1.001)) return NaN;
    readRGB(img.data, img.width, img.height, x, y, INK_RGB, 0);
    const norm = info.norm;
    quadBasis(INK_BASIS, 0, (X - norm.cx) / norm.sx, (Y - norm.cy) / norm.sy);
    const f = sc.factor[c];
    const wr = Math.max(8, evalQuad(sc.cR, INK_BASIS, 0) * f);
    const wg = Math.max(8, evalQuad(sc.cG, INK_BASIS, 0) * f);
    const wb = Math.max(8, evalQuad(sc.cB, INK_BASIS, 0) * f);
    INK_NORM[0] = INK_RGB[0] / wr;
    INK_NORM[1] = INK_RGB[1] / wg;
    INK_NORM[2] = INK_RGB[2] / wb;
    return inkOf(INK_NORM[0], INK_NORM[1], INK_NORM[2], info.classic);
  }

  function median(arr, n) {
    // insertion sort of a short prefix
    for (let i = 1; i < n; i += 1) {
      const v = arr[i];
      let j = i - 1;
      while (j >= 0 && arr[j] > v) {
        arr[j + 1] = arr[j];
        j -= 1;
      }
      arr[j + 1] = v;
    }
    return n % 2 ? arr[(n - 1) >> 1] : 0.5 * (arr[n / 2 - 1] + arr[n / 2]);
  }

  // ---------------------------------------------------------------------------
  // Pieces from covered cells

  // The variants of a piece shape (lattice.buildVariants), made once.
  const variantCache = new WeakMap(); // lattice -> Map(shape -> variants)
  function variantsOf(lattice, type) {
    let byShape = variantCache.get(lattice);
    if (!byShape) variantCache.set(lattice, (byShape = new Map()));
    const shape = type.cells.map((c) => lattice.cellKey(c)).join("|");
    let variants = byShape.get(shape);
    if (!variants) {
      variants = lattice.buildVariants(type.cells.map((c) => Object.assign({}, c))).variants;
      byShape.set(shape, variants);
    }
    return { shape, variants };
  }

  /* Per board, kept between searches: cell indices, side neighbours, and for
   * each piece shape where each of its variants lands from each anchor cell
   * (filled in anchor by anchor, the first time a search needs it). */
  const landingCache = new WeakMap(); // board -> { index, adj, byShape }
  function boardLandings(board, lattice) {
    let bl = landingCache.get(board);
    if (!bl) {
      const index = new Map(board.cells.map((c, i) => [c.key, i]));
      const adj = board.cells.map((c) => {
        const out = [];
        for (const nb of lattice.cellNeighbors(c)) {
          const j = index.get(lattice.cellKey(nb));
          if (j !== undefined) out.push(j);
        }
        return out;
      });
      bl = { index, adj, byShape: new Map() };
      landingCache.set(board, bl);
    }
    return bl;
  }

  function landingsOf(bl, board, shape, variants) {
    let table = bl.byShape.get(shape);
    if (!table) {
      const n = board.cells.length;
      const V = variants.length;
      const size = variants[0].cells.length;
      table = {
        V,
        size,
        done: new Uint8Array(n),
        fits: new Uint8Array(n * V),
        cells: n < 32768 ? new Int16Array(n * V * size) : new Int32Array(n * V * size),
      };
      bl.byShape.set(shape, table);
    }
    return table;
  }

  function fillLandings(table, a, board, lattice, variants, index) {
    const entry = board.cells[a];
    const { V, size } = table;
    for (let vi = 0; vi < V; vi += 1) {
      const variant = variants[vi];
      let ok = lattice.markerConstraint(variant, entry);
      const o = (a * V + vi) * size;
      for (let k = 0; ok && k < size; k += 1) {
        const b = index.get(lattice.cellKey(lattice.translateCell(variant.cells[k], entry)));
        if (b === undefined) ok = false;
        else table.cells[o + k] = b;
      }
      table.fits[a * V + vi] = ok ? 1 : 0;
    }
    table.done[a] = 1;
  }

  /* reconstruct(geometry, occupied, pieceTypes, { maxEachType }) -> placements
   * [{ typeId, variantIndex, marker, cells }] in the piece engine's format
   * (variant indices from lattice.buildVariants, marker = the placed copy of
   * the variant's anchor cell) covering exactly the occupied cells, each type
   * used at most maxEachType times; null when no such cover exists, or when
   * none is found within the search budget (`budget` search steps, and
   * `timeLimit` milliseconds, or until the clock reaches `deadline`; the
   * clock is watched from the start, preparation included).
   * Option `optional`: cells that may be covered but need not be. Only those
   * a piece touching an occupied cell can reach are used, nearest first, and
   * at most `optionalShare` times the area of all the pieces (the clearest
   * first when there are more). A cover that uses none of them is looked
   * for first (unless `exactFirst` is false); otherwise, among the covers
   * found in time, the one that needs the fewest and clearest of them wins
   * (`score(key)`, a cell's reading in [0, 1], says how covered a cell
   * looks).
   * Option `countTo`: count the distinct exact covers instead (distinct sets
   * of types on cells, no optional cell), up to that many, and return
   * { count, sure }, where `sure` is false when the search ran out of time
   * before it could tell. */
  function reconstruct(geometry, occupied, pieceTypes, options) {
    const opts = options || {};
    const countTo = opts.countTo > 1 ? opts.countTo : 0;
    const maxEach = opts.maxEachType == null ? 1 : opts.maxEachType;
    const budget = opts.budget || 200000;
    const deadline = opts.deadline != null ? opts.deadline : clock() + (opts.timeLimit == null ? TUNING.searchMs : opts.timeLimit);
    const lattice = geometry.lattice;
    const board = geometry.board;
    const required = [...new Set(occupied)];
    for (const k of required) if (!board.map.has(k)) return null;
    if (required.length === 0) return countTo ? { count: 1, sure: true } : [];
    // More covered cells than all the pieces can cover: no need to search.
    const capacity = pieceTypes.reduce((sum, t) => sum + maxEach * t.cells.length, 0);
    if (required.length > capacity) return null;
    const bl = boardLandings(board, lattice);
    const bIndex = bl.index;
    // The usable cells, as board indices: the occupied ones, then optional
    // ones outward from them.
    const usable = required.map((k) => bIndex.get(k));
    if (opts.optional) {
      const optional = new Set();
      const isReq = new Set(usable);
      for (const k of opts.optional) {
        const b = bIndex.get(k);
        if (b !== undefined && !isReq.has(b)) optional.add(b);
      }
      const reach = Math.max(0, ...pieceTypes.map((t) => t.cells.length - 1));
      const cap = TUNING.optionalShare * capacity;
      let added = 0;
      let front = usable.slice();
      for (let step = 0; step < reach && front.length && optional.size && added < cap; step += 1) {
        if (clock() > deadline) return null;
        let next = [];
        for (const b of front) {
          for (const nb of bl.adj[b]) {
            if (!optional.has(nb)) continue;
            optional.delete(nb);
            next.push(nb);
          }
        }
        if (added + next.length > cap) {
          if (opts.score) {
            const s = new Map(next.map((b) => [b, opts.score(board.cells[b].key)]));
            next.sort((x, y) => s.get(y) - s.get(x));
          }
          next = next.slice(0, cap - added);
        }
        for (const b of next) usable.push(b);
        added += next.length;
        front = next;
      }
    }
    const nK = usable.length;
    const keys = usable.map((b) => board.cells[b].key);
    const kIdx = new Int32Array(board.cells.length).fill(-1); // board index -> usable index
    usable.forEach((b, j) => (kIdx[b] = j));
    const isRequired = new Uint8Array(nK);
    isRequired.fill(1, 0, required.length);
    // Cost of covering a cell that need not be covered: how empty it looks.
    const cellCost = new Float64Array(nK);
    keys.forEach((k, j) => {
      if (isRequired[j]) return;
      const s = opts.score ? opts.score(k) : 0;
      cellCost[j] = 1 - (s > 0 ? (s < 1 ? s : 1) : 0);
    });

    const types = [];
    const cands = [];
    const byCell = keys.map(() => []);
    let steps = 0;
    for (let t = 0; t < pieceTypes.length; t += 1) {
      const type = pieceTypes[t];
      const { shape, variants } = variantsOf(lattice, type);
      types.push({ id: type.id, name: type.name, variants });
      const table = landingsOf(bl, board, shape, variants);
      const { V, size } = table;
      for (let vi = 0; vi < V; vi += 1) {
        for (let j0 = 0; j0 < nK; j0 += 1) {
          if ((++steps & 63) === 0 && clock() > deadline) return null;
          const a = usable[j0];
          if (!table.done[a]) fillLandings(table, a, board, lattice, variants, bIndex);
          if (!table.fits[a * V + vi]) continue;
          const o = (a * V + vi) * size;
          const cells = [];
          let fits = true;
          let needed = false;
          let cost = 0;
          for (let k = 0; k < size; k += 1) {
            const j = kIdx[table.cells[o + k]];
            if (j < 0) {
              fits = false;
              break;
            }
            if (isRequired[j]) needed = true;
            cost += cellCost[j];
            cells.push(j);
          }
          if (!fits || !needed) continue;
          const ci = cands.length;
          cands.push({ t, vi, marker: lattice.bareCell(board.cells[a]), cells, cost });
          for (const j of cells) byCell[j].push(ci);
        }
      }
    }
    // Try the placements that need the fewest doubtful cells first.
    const hasCost = cands.some((c) => c.cost > 0);
    if (hasCost) {
      const costOf = Float64Array.from(cands, (c) => c.cost);
      for (const list of byCell) if (list.length > 1) list.sort((a, b) => costOf[a] - costOf[b]);
    }

    // Cells next to each other among the usable ones, for the region test.
    const nbStart = new Int32Array(nK + 1);
    const nbList = [];
    for (let j = 0; j < nK; j += 1) {
      nbStart[j] = nbList.length;
      for (const b of bl.adj[usable[j]]) {
        const i = kIdx[b];
        if (i >= 0) nbList.push(i);
      }
    }
    nbStart[nK] = nbList.length;
    const sizes = types.map((t) => t.variants[0].cells.length);
    const kMin = Math.min(...sizes);
    const kMax = Math.max(...sizes);
    const oneSize = kMin === kMax;

    // Exact cover, most constrained cell first; once a cover is found, only
    // cheaper ones are looked for.
    const covered = new Uint8Array(keys.length);
    const used = new Int32Array(types.length);
    const seen = new Int32Array(keys.length);
    const queue = new Int32Array(keys.length);
    let stamp = 0;
    let piecesLeft = maxEach * types.length;
    const chosen = [];
    let cover = null;
    let coverCost = Infinity;
    let nodes = 0;
    let stopped = false;
    let stopAt = deadline;
    const distinct = new Set(); // (countTo) the covers found, as sets of types on cells
    const viable = (ci) => {
      const c = cands[ci];
      if (used[c.t] >= maxEach) return false;
      for (const j of c.cells) if (covered[j]) return false;
      return true;
    };
    // Each group of free cells holding a required cell must still fit whole
    // pieces, and all the groups together must not need more pieces than
    // are left.
    const regionsOk = () => {
      stamp += 1;
      let need = 0;
      for (let j0 = 0; j0 < keys.length; j0 += 1) {
        if (!isRequired[j0] || covered[j0] || seen[j0] === stamp) continue;
        let head = 0;
        let tail = 0;
        let u = 0;
        let r = 0;
        queue[tail++] = j0;
        seen[j0] = stamp;
        while (head < tail) {
          const j = queue[head++];
          u += 1;
          if (isRequired[j]) r += 1;
          for (let q = nbStart[j]; q < nbStart[j + 1]; q += 1) {
            const i = nbList[q];
            if (covered[i] || seen[i] === stamp) continue;
            seen[i] = stamp;
            queue[tail++] = i;
          }
        }
        if (u < kMin || (oneSize && u === r && r % kMin !== 0)) return false;
        need += Math.ceil(r / kMax);
        if (need > piecesLeft) return false;
      }
      return true;
    };
    const solve = (cost) => {
      nodes += 1;
      // (the clock is read at every step: on a big board one step can take a
      // millisecond)
      if (nodes > budget || clock() > stopAt) {
        stopped = true;
        return;
      }
      if (!regionsOk()) return;
      let bestList = null;
      let bestCount = Infinity;
      for (let j = 0; j < keys.length; j += 1) {
        if (!isRequired[j] || covered[j]) continue;
        const list = [];
        for (const ci of byCell[j]) {
          if (viable(ci) && cost + cands[ci].cost < coverCost) {
            list.push(ci);
            if (list.length >= bestCount) break;
          }
        }
        if (list.length === 0) return;
        if (list.length < bestCount) {
          bestCount = list.length;
          bestList = list;
          if (bestCount === 1) break;
        }
      }
      if (!bestList) {
        if (countTo) {
          distinct.add(chosen.map((ci) => cands[ci].t + ":" + cands[ci].cells.slice().sort((a, b) => a - b).join(",")).sort().join("|"));
          if (distinct.size >= countTo) stopped = true;
          return;
        }
        if (!cover) {
          // A first cover: look a little longer for a cheaper one.
          const now = clock();
          stopAt = Math.min(deadline, now + 2 * (now - phaseStart) + 2);
        }
        cover = chosen.slice();
        coverCost = Math.min(coverCost, cost);
        return;
      }
      for (const ci of bestList) {
        const c = cands[ci];
        if (cost + c.cost >= coverCost) continue;
        used[c.t] += 1;
        piecesLeft -= 1;
        for (const j of c.cells) covered[j] = 1;
        chosen.push(ci);
        solve(cost + c.cost);
        chosen.pop();
        for (const j of c.cells) covered[j] = 0;
        piecesLeft += 1;
        used[c.t] -= 1;
        if (stopped || coverCost <= 0) return;
      }
    };
    if (countTo) {
      coverCost = 1e-9;
      solve(0);
      return { count: distinct.size, sure: distinct.size >= countTo || !stopped };
    }
    // First a cover that needs no optional cell at all (with part of the
    // time), then any cover.
    let phaseStart = clock();
    if (opts.exactFirst !== false || !hasCost) {
      coverCost = 1e-9;
      stopAt = hasCost ? phaseStart + 0.4 * (deadline - phaseStart) : deadline;
      solve(0);
    }
    if (!cover && hasCost && clock() < deadline) {
      coverCost = Infinity;
      stopped = false;
      phaseStart = clock();
      stopAt = deadline;
      solve(0);
    }
    if (!cover) return null;
    return cover.map((ci) => {
      const c = cands[ci];
      const out = {
        typeId: types[c.t].id,
        variantIndex: c.vi,
        marker: c.marker,
        cells: c.cells.map((j) => keys[j]),
      };
      if (types[c.t].name) out.name = types[c.t].name;
      return out;
    });
  }

  // The engine placement of a known set of absolute cells, if it is one of the types.
  function placementForCells(geometry, pieceTypes, cells, exclude, deadline) {
    const set = new Set(cells);
    for (const type of pieceTypes) {
      if (exclude && exclude.has(type.id)) continue;
      if (type.cells.length !== cells.length) continue;
      const found = reconstruct(geometry, set, [type], { maxEachType: 1, budget: 2000, deadline });
      if (found && found.length === 1) return found[0];
    }
    return null;
  }

  // Pentomino letters by shape, from the classic tile table (fronts 20-31).
  let letterByShape = null;
  function shapeKey(cells) {
    let best = null;
    for (let f = 0; f < 2; f += 1) {
      for (let r = 0; r < 4; r += 1) {
        const pts = cells.map(([x, y]) => {
          let px = f ? -x : x;
          let py = y;
          for (let i = 0; i < r; i += 1) {
            const t = px;
            px = -py;
            py = t;
          }
          return [px, py];
        });
        const mx = Math.min(...pts.map((p) => p[0]));
        const my = Math.min(...pts.map((p) => p[1]));
        const key = pts
          .map((p) => (p[0] - mx) + ":" + (p[1] - my))
          .sort()
          .join("|");
        if (best === null || key < best) best = key;
      }
    }
    return best;
  }
  function letterFor(cellKeys) {
    if (!letterByShape) {
      letterByShape = new Map();
      const FB = dep("FenceBoards");
      for (let id = 20; id <= 31; id += 1) letterByShape.set(shapeKey(TILE_CELLS[id]), FB.lookupMarker(id).piece);
    }
    if (cellKeys.length !== 5) return null;
    return letterByShape.get(shapeKey(cellKeys.map((k) => k.split(",").map(Number)))) || null;
  }

  /* Whole pieces for a set of covered cells. Tiles that were read come
   * first; the other covered cells must then be covered exactly by the
   * board's other pieces, each used once. In order of preference:
   *   1. the covered cells as they are;
   *   2. without the weak cells that touch a clearly covered one (colour or
   *      shadow spilling over from the piece next to them), in small groups
   *      only, so a pale piece is never dropped whole; some of them may stay;
   *   3. with borderline cells (`maybe`) added, so a pale corner of a piece
   *      is not lost;
   *   4. both.
   * Within a step, the cover needing the fewest and clearest extra cells
   * wins, and every piece placed must lie mostly on cells that look covered
   * (printed boards; the classic kit skips step 2 and this rule).
   * No cell is ever added that does not look at least borderline. When no
   * step gives such a cover, a cover of exactly the covered cells (step 1)
   * is taken even if some of its pieces read faintly: it adds and drops no
   * cell, and each of its cells already looks covered. `score(key)` is a
   * cell's reading in [0, 1]; all the searches share `timeLimit`
   * milliseconds. Returns { occupied, pieces, complete, coverAmbiguous, unexplained, late }
   * (`coverAmbiguous`: another set of the board's pieces covers the same cells):
   * without a cover (`complete` false), `occupied` holds the covered cells as
   * they were read, `unexplained` those of them no tile explains (empty when
   * complete), and `late` is true when a search ran out of time before it
   * could tell. */
  function wholePieces(info, onSet, maybe, tiles, score, timeLimit) {
    const deadline = clock() + timeLimit;
    const types = pieceTypesFor(info);
    const placed = [];
    const usedTypes = new Set();
    const taken = new Set();
    for (const t of tiles) {
      if (t.cells.some((k) => taken.has(k))) continue;
      const p = placementForCells(info.geometry, types, t.cells, usedTypes, deadline);
      if (!p) continue;
      p.tile = t.id;
      placed.push(p);
      usedTypes.add(p.typeId);
      for (const k of t.cells) taken.add(k);
    }
    const free = types.filter((t) => !usedTypes.has(t.id));
    const rest = new Set([...onSet].filter((k) => !taken.has(k)));
    const extra = [...maybe].filter((k) => !taken.has(k) && !onSet.has(k));
    // (the classic kit's tiles carry pictures with pale parts and are read by
    // their marks: there, no covered cell is left out, and a piece placed
    // needs no minimum reading)
    const printed = !info.classic;
    const soft = printed ? spilledCells(info, rest, taken, score, Math.min(...free.map((t) => t.cells.length))) : new Set();
    const hard = soft.size ? new Set([...rest].filter((k) => !soft.has(k))) : rest;
    const attempts = [[rest, [], true]];
    if (soft.size) attempts.push([hard, [...soft], true]);
    if (extra.length) attempts.push([rest, extra, false]);
    if (soft.size && extra.length) attempts.push([hard, [...soft].concat(extra), false]);
    let others = null;
    let exact = null; // step 1's cover when some of its pieces read faintly
    let late = false;
    for (let i = 0; i < attempts.length; i += 1) {
      const [required, optional, exactFirst] = attempts[i];
      const now = clock();
      if (now > deadline) {
        late = true;
        break;
      }
      // the first step (the usual one) may take half the time; the others
      // share what is left
      const until = now + (deadline - now) * (i === 0 && attempts.length > 1 ? 0.5 : 1 / (attempts.length - i));
      const found = reconstruct(info.geometry, required, free, { maxEachType: 1, optional, score, deadline: until, exactFirst });
      if (!found) {
        if (clock() >= until) late = true;
        continue;
      }
      if (!printed || found.every((p) => p.cells.reduce((sum, k) => sum + score(k), 0) >= TUNING.pieceSupport * p.cells.length)) {
        others = found;
        break;
      }
      if (i === 0) exact = found;
    }
    if (!others && exact) others = exact;
    const complete = others !== null;
    // Several sets of pieces may cover the same cells (two tetrominoes
    // swapped for two others, a piece turned into another): the shape is
    // then right, but which pieces lie there cannot be told from it.
    let coverAmbiguous = false;
    if (others && others.length > 1) {
      const n = reconstruct(info.geometry, others.flatMap((p) => p.cells), free, {
        maxEachType: 1,
        countTo: 2,
        budget: TUNING.coverCheckSteps,
        timeLimit: TUNING.coverCheckMs,
      });
      coverAmbiguous = !!n && n.count >= 2;
    }
    const pieces = complete || placed.length ? placed.concat(others || []) : null;
    namePieces(info, pieces);
    const occupied = new Set(taken);
    const unexplained = new Set();
    if (others) {
      for (const p of others) for (const k of p.cells) occupied.add(k);
    } else {
      for (const k of onSet) occupied.add(k);
      for (const k of rest) unexplained.add(k);
    }
    return { occupied, pieces, complete, coverAmbiguous, unexplained, late: !complete && late };
  }

  /* Weak covered cells that touch a clearly covered cell (or a tile), in
   * groups (cells sharing a side) smaller than the smallest piece: what a
   * piece spills onto its neighbours, never a whole piece. */
  function spilledCells(info, rest, taken, score, smallest) {
    const { index, touch, touchStart, adj, adjStart, keys } = info;
    const weak = new Set();
    for (const k of rest) {
      if (score(k) >= TUNING.cellStrong) continue;
      const c = index.get(k);
      for (let t = touchStart[c]; t < touchStart[c + 1]; t += 1) {
        const nk = keys[touch[t]];
        if (taken.has(nk) || (rest.has(nk) && score(nk) >= TUNING.cellStrong)) {
          weak.add(k);
          break;
        }
      }
    }
    const soft = new Set();
    const done = new Set();
    for (const k0 of weak) {
      if (done.has(k0)) continue;
      const group = [k0];
      done.add(k0);
      for (let g = 0; g < group.length; g += 1) {
        const c = index.get(group[g]);
        for (let a = adjStart[c]; a < adjStart[c + 1]; a += 1) {
          const nk = keys[adj[a]];
          if (!weak.has(nk) || done.has(nk)) continue;
          done.add(nk);
          group.push(nk);
        }
      }
      if (group.length < smallest) for (const k of group) soft.add(k);
    }
    return soft;
  }

  function namePieces(info, placements) {
    if (!placements) return placements;
    const square5 = info.lattice.name === "square" && pieceTypesFor(info).every((t) => t.cells.length === 5);
    for (const p of placements) {
      if (square5) {
        const letter = letterFor(p.cells);
        if (letter) p.name = letter;
      }
    }
    return placements;
  }

  // ---------------------------------------------------------------------------
  // Pieces read by their colour

  /* The printable kit (kit/kit.js) prints each piece type in an ink of its
   * own, all at the same lightness: a hub set in its types' own hues, a
   * lab set in hues spread for the eye. Its rule, written again here so the
   * camera needs only the board registry. */
  function hexToHsl(hex) {
    const n = parseInt(hex.slice(1), 16);
    const r = ((n >> 16) & 255) / 255;
    const g = ((n >> 8) & 255) / 255;
    const b = (n & 255) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return { h: 0, s: 0, l };
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
    return { h, s, l };
  }

  function hslToHex(h, s, l) {
    const f = (n) => {
      const k = (n + h / 30) % 12;
      const a = s * Math.min(l, 1 - l);
      const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
      return Math.round(v * 255).toString(16).padStart(2, "0");
    };
    return "#" + f(0) + f(8) + f(4);
  }

  // sRGB (0..1 per channel) -> CIE L*a*b* (D65; white 1, 1, 1 gives L* 100)
  const SRGB_LINEAR = new Float32Array(1537); // index: value * 1024, up to 1.5
  for (let i = 0; i < SRGB_LINEAR.length; i += 1) {
    const v = i / 1024;
    SRGB_LINEAR[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  function linear(v) {
    const x = v * 1024;
    if (!(x > 0)) return 0;
    if (x >= 1536) return SRGB_LINEAR[1536];
    const i = x | 0;
    return SRGB_LINEAR[i] + (SRGB_LINEAR[i + 1] - SRGB_LINEAR[i]) * (x - i);
  }
  const LAB = [0, 0, 0];
  function toLab(r, g, b, out) {
    const R = linear(r);
    const G = linear(g);
    const B = linear(b);
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047);
    const fy = f(0.2126 * R + 0.7152 * G + 0.0722 * B);
    const fz = f((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
    out[0] = 116 * fy - 16;
    out[1] = 500 * (fx - fy);
    out[2] = 200 * (fy - fz);
    return out;
  }

  function hexLab(hex) {
    const n = parseInt(hex.slice(1), 16);
    return toLab(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, [0, 0, 0]);
  }

  // CIE L* (0 black .. 100 white) of an sRGB colour.
  function lightnessOf(hex) {
    const n = parseInt(hex.slice(1), 16);
    const lin = (v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const y = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
    return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
  }

  // Strong, mid-dark ink for white paper: every hue at the same perceived lightness.
  const INK_LIGHTNESS = 47;
  function inkForHue(h) {
    let lo = 0.05;
    let hi = 0.6;
    for (let i = 0; i < 30; i += 1) {
      const mid = (lo + hi) / 2;
      if (lightnessOf(hslToHex(h, 0.85, mid)) < INK_LIGHTNESS) lo = mid;
      else hi = mid;
    }
    return hslToHex(h, 0.85, (lo + hi) / 2);
  }

  // The pure blue the kit prints its lines and marks in.
  const LINE_INK = "#0000ff";

  // Hues of a set without colours of its own, spread for the eye.
  const INK_HUES = [0, 24, 45, 80, 135, 170, 195, 215, 245, 275, 300, 330];

  function kitColours(types) {
    const n = types.length;
    return types.map((t, i) => {
      if (t.color) return inkForHue(hexToHsl(t.color).h);
      return inkForHue(INK_HUES[Math.floor((i * INK_HUES.length) / n) % INK_HUES.length]);
    });
  }

  /* A board's inks in L*a*b* (hue h in degrees), made once per board; null
   * for the classic kit, whose tiles carry pictures. */
  function inkTable(info) {
    if (info.inks !== undefined) return info.inks;
    let inks = null;
    if (!info.classic) {
      const hexes = kitColours(info.types);
      const T = hexes.length;
      inks = { T, hex: hexes, L: new Float64Array(T), C: new Float64Array(T), h: new Float64Array(T), size: new Int32Array(T) };
      hexes.forEach((hex, t) => {
        const [L, a, b] = hexLab(hex);
        inks.L[t] = L;
        inks.C[t] = Math.hypot(a, b);
        inks.h[t] = (Math.atan2(b, a) * 180) / Math.PI;
        inks.size[t] = info.types[t].cells.length;
      });
      inks.smallest = Math.min(...inks.size);
      // inks of close hues, which a camera cannot always tell apart
      inks.group = Int32Array.from({ length: T }, (_, t) => t);
      const root = (t) => (inks.group[t] === t ? t : (inks.group[t] = root(inks.group[t])));
      for (let a = 0; a < T; a += 1) {
        for (let b = a + 1; b < T; b += 1) {
          let dh = Math.abs(inks.h[a] - inks.h[b]);
          if (dh > 180) dh = 360 - dh;
          if (dh < TUNING.hueGroup) inks.group[root(b)] = root(a);
        }
      }
      for (let t = 0; t < T; t += 1) inks.group[t] = root(t);
      // inks close in hue to the blue the kit prints its lines in (cut
      // lines, marks, grid): a thin line of that blue can pass for them
      const line = hexLab(LINE_INK);
      const lineHue = (Math.atan2(line[2], line[1]) * 180) / Math.PI;
      inks.lineLike = Uint8Array.from(inks.h, (h) => {
        let dh = Math.abs(h - lineHue);
        if (dh > 180) dh = 360 - dh;
        return dh < TUNING.hueLine ? 1 : 0;
      });
    }
    info.inks = inks;
    return inks;
  }

  /* Points spread evenly over each cell, with their distance to its
   * outline (where the grid lines are printed: readColours leaves out the
   * points too close to it for the frame's sharpness): world x, y pairs,
   * each cell's first point, `edge` the distances. Then points on the
   * paper just around the board, each given to the nearest cell on the rim
   * (`rimStart`, `rim`; `edge` their distance to the board): a piece partly
   * off the board shows there where it lies. */
  function colourSamples(info) {
    if (info.colourPts) return info.colourPts;
    let seed = 12345;
    const jitter = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const toSegment = (x, y, a, b) => {
      const ex = b.x - a.x;
      const ey = b.y - a.y;
      const u = Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / (ex * ex + ey * ey)));
      return Math.hypot(x - a.x - u * ex, y - a.y - u * ey);
    };
    const pts = [];
    const edge = [];
    const start = new Int32Array(info.n + 1);
    const rims = rimEdges(info);
    const widen = TUNING.colourOutline - TUNING.colourLine;
    info.board.cells.forEach((cell, i) => {
      start[i] = pts.length / 2;
      const v = cell.vertices;
      let area = 0;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let k = 0; k < v.length; k += 1) {
        const a = v[k];
        const b = v[(k + 1) % v.length];
        area += a.x * b.y - b.x * a.y;
        x0 = Math.min(x0, a.x);
        y0 = Math.min(y0, a.y);
        x1 = Math.max(x1, a.x);
        y1 = Math.max(y1, a.y);
      }
      const sign = area > 0 ? 1 : -1;
      const step = Math.sqrt(Math.abs(area / 2) / TUNING.colourPoints);
      const inside = (x, y) => {
        for (let k = 0; k < v.length; k += 1) {
          const a = v[k];
          const b = v[(k + 1) % v.length];
          if (sign * ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x)) < 0) return false;
        }
        return true;
      };
      // (the grid is centred on the cell so that no cell gets a thin row,
      // and each point is moved at random within its square of the grid,
      // the same way every time: a piece moved a little then covers a few
      // points more or less, never a whole row at once)
      const nx = Math.floor((x1 - x0) / step);
      const ny = Math.floor((y1 - y0) / step);
      const ox = (x0 + x1) / 2 - (nx / 2) * step;
      const oy = (y0 + y1) / 2 - (ny / 2) * step;
      const mine = [];
      for (let iy = 0; iy <= ny; iy += 1) {
        for (let ix = 0; ix <= nx; ix += 1) {
          const x = ox + (ix + 0.8 * (jitter() - 0.5)) * step;
          const y = oy + (iy + 0.8 * (jitter() - 0.5)) * step;
          if (!inside(x, y)) continue;
          // (the board's outline is printed wider than the grid lines)
          let d = Infinity;
          for (let k = 0; k < v.length; k += 1) d = Math.min(d, toSegment(x, y, v[k], v[(k + 1) % v.length]));
          for (const e of rims[i]) d = Math.min(d, toSegment(x, y, e.a, e.b) - widen);
          mine.push([x, y, d]);
        }
      }
      // (innermost first: a frame too blurred for the cell's size still
      // reads its few innermost points)
      mine.sort((p, q) => q[2] - p[2]);
      for (const [x, y, d] of mine) {
        pts.push(x, y);
        edge.push(d);
      }
    });
    start[info.n] = pts.length / 2;
    // around the board: a grid of the same spacing as the cells' points
    const R = cellRaster(info);
    const onBoard = (x, y) => {
      const px = Math.floor((x - R.x0) * R.ppu);
      const py = Math.floor((y - R.y0) * R.ppu);
      return px >= 0 && py >= 0 && px < R.w && py < R.h && R.idx[py * R.w + px] > 0;
    };
    const spacing = Math.sqrt(Math.abs(cellArea(info.board.cells[0])) / TUNING.colourPoints);
    const band = TUNING.colourRim * R.step;
    const b = info.board.bounds;
    // (the rim's edges in squares one band wide: a point near the board has
    // its nearest edge in its own square)
    const buckets = new Map();
    const bkey = (i, j) => i * 100003 + j;
    rims.forEach((edges, c) => {
      for (const e of edges) {
        const i0 = Math.floor((Math.min(e.a.x, e.b.x) - band) / band);
        const i1 = Math.floor((Math.max(e.a.x, e.b.x) + band) / band);
        const j0 = Math.floor((Math.min(e.a.y, e.b.y) - band) / band);
        const j1 = Math.floor((Math.max(e.a.y, e.b.y) + band) / band);
        for (let i = i0; i <= i1; i += 1) {
          for (let j = j0; j <= j1; j += 1) {
            let list = buckets.get(bkey(i, j));
            if (!list) buckets.set(bkey(i, j), (list = []));
            list.push([c, e]);
          }
        }
      }
    });
    // (not on the corner marks, printed dark or in a strong blue)
    const marks = Object.values(info.nominal).map((q) => ({
      x0: Math.min(...q.map((p) => p.x)) - TUNING.colourOutline,
      y0: Math.min(...q.map((p) => p.y)) - TUNING.colourOutline,
      x1: Math.max(...q.map((p) => p.x)) + TUNING.colourOutline,
      y1: Math.max(...q.map((p) => p.y)) + TUNING.colourOutline,
    }));
    const onMark = (x, y) => marks.some((m) => x >= m.x0 && x <= m.x1 && y >= m.y0 && y <= m.y1);
    const owners = [];
    const extra = [];
    for (let yy = b.minY - band; yy <= b.maxY + band; yy += spacing) {
      for (let xx = b.minX - band; xx <= b.maxX + band; xx += spacing) {
        const x = xx + 0.8 * (jitter() - 0.5) * spacing;
        const y = yy + 0.8 * (jitter() - 0.5) * spacing;
        const list = buckets.get(bkey(Math.floor(x / band), Math.floor(y / band)));
        if (!list || onBoard(x, y) || onMark(x, y)) continue;
        let bestD = Infinity;
        let owner = -1;
        for (const [c, e] of list) {
          const d = toSegment(x, y, e.a, e.b);
          if (d < bestD) {
            bestD = d;
            owner = c;
          }
        }
        if (bestD > band) continue;
        extra.push(x, y);
        edge.push(bestD);
        owners.push(owner);
      }
    }
    const rimStart = new Int32Array(info.n + 1);
    for (const o of owners) rimStart[o + 1] += 1;
    for (let i = 0; i < info.n; i += 1) rimStart[i + 1] += rimStart[i];
    const base = pts.length / 2;
    const rim = new Int32Array(owners.length);
    const fill = rimStart.slice(0, info.n);
    owners.forEach((o, k) => {
      rim[fill[o]] = base + k;
      fill[o] += 1;
    });
    for (const x of extra) pts.push(x);
    // each point's neighbours (points within a few spacings, rim ones too)
    const total = pts.length / 2;
    const reach = TUNING.colourSolidReach * spacing;
    const grid = new Map();
    const gkey = (x, y) => Math.floor(x / reach) * 100003 + Math.floor(y / reach);
    for (let i = 0; i < total; i += 1) {
      const k = gkey(pts[2 * i], pts[2 * i + 1]);
      let list = grid.get(k);
      if (!list) grid.set(k, (list = []));
      list.push(i);
    }
    const nbStart = new Int32Array(total + 1);
    const nb = [];
    for (let i = 0; i < total; i += 1) {
      nbStart[i] = nb.length;
      const x = pts[2 * i];
      const y = pts[2 * i + 1];
      const gx = Math.floor(x / reach);
      const gy = Math.floor(y / reach);
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          const list = grid.get((gx + dx) * 100003 + gy + dy);
          if (!list) continue;
          for (const j of list) if (j !== i && Math.hypot(pts[2 * j] - x, pts[2 * j + 1] - y) <= reach) nb.push(j);
        }
      }
    }
    nbStart[total] = nb.length;
    info.colourPts = { pts: Float64Array.from(pts), edge: Float32Array.from(edge), start, rimStart, rim, total, nb: Int32Array.from(nb), nbStart };
    return info.colourPts;
  }

  // How many pixels across a cell is in the image, on average (a sample of
  // the board's cells through the map H).
  function cellPixels(info, H) {
    const cells = info.board.cells;
    const step = Math.max(1, Math.floor(cells.length / 24));
    let sum = 0;
    let k = 0;
    for (let i = 0; i < cells.length; i += step) {
      sum += Math.abs(cellArea({ vertices: cells[i].vertices.map((p) => project(H, p)) }));
      k += 1;
    }
    return Math.sqrt(sum / k);
  }

  function cellArea(cell) {
    const v = cell.vertices;
    let area = 0;
    for (let k = 0; k < v.length; k += 1) {
      const a = v[k];
      const b = v[(k + 1) % v.length];
      area += a.x * b.y - b.x * a.y;
    }
    return area / 2;
  }

  /* Each cell's share in each of the board's inks, in colours that are not
   * the kit's, and in colourless dark (a shadow, a pencil line, a sleeve),
   * read at the points of colourSamples against the paper found by the
   * last measureCells on this scratch (its colour of the light removed, and
   * its local shading with grey cells kept: see `tint`). A point is paper
   * or grey when it has little colour; otherwise it goes to the ink nearest
   * in hue (with the share of all the inks of that one's group, see
   * inkTable), unless it is as likely another colour; and an ink only takes
   * a point that is no brighter for its colour than the ink thinned with
   * paper (a yellow pencil is far brighter than the kit's ochre). A point
   * few of whose neighbours show the same (a thin line: a cut line printed
   * in blue, a pencil stroke) counts as paper, unless it shows an ink unlike
   * that blue. Also sets each point's ink (`sampleInk`: its index, -1 none,
   * -2 not read), weight (`sampleW`) and kind (`sampleKind`) for fitPose,
   * rim points included. Returns a
   * Float32Array of n * (T + 2) shares (T inks, then other colours, then
   * dark), NaN in the first slot of a cell too little of which is in the
   * image; null without the paper's colour or on the classic kit. */
  function readColours(img, info, sc, H) {
    const inks = inkTable(info);
    if (!inks || !sc.cR) return null;
    const { pts, edge, start, rimStart, rim, total, nb, nbStart } = colourSamples(info);
    const T = inks.T;
    const W = T + 2;
    const n = info.n;
    if (!sc.colour || sc.colour.length !== n * W) {
      sc.colour = new Float32Array(n * W);
      sc.colourE = new Float64Array(T);
      sc.sampleInk = new Int8Array(total);
      sc.sampleW = new Float32Array(total);
      sc.sampleKind = new Uint8Array(total);
    }
    const out = sc.colour;
    const E = sc.colourE;
    const sampleInk = sc.sampleInk;
    const sampleW = sc.sampleW;
    const kind = sc.sampleKind; // 0 paper or grey, 1 an ink, 2 another colour, 3 dark, 4 a thin line
    out.fill(0);
    sampleInk.fill(-2);
    sampleW.fill(0);
    kind.fill(0);
    const d = img.data;
    const w = img.width;
    const h = img.height;
    const xmax = w - 1.001;
    const ymax = h - 1.001;
    const { colourFloor, colourDark, hueSpread, hueOther, hueReach, colourStrength } = TUNING;
    const eOther = Math.exp(-0.5 * (hueOther / hueSpread) * (hueOther / hueSpread));
    const inkL = inks.L;
    const inkC = inks.C;
    const inkH = inks.h;
    const group = inks.group;
    const px = INK_RGB;
    let wr = 0;
    let wg = 0;
    let wb = 0;
    // one point: what it shows; false outside the image
    const sample = (i) => {
      const X = pts[2 * i];
      const Y = pts[2 * i + 1];
      const iw = H[6] * X + H[7] * Y + H[8];
      const x = (H[0] * X + H[1] * Y + H[2]) / iw;
      const y = (H[3] * X + H[4] * Y + H[5]) / iw;
      if (!(iw > 0 && x >= 0 && y >= 0 && x <= xmax && y <= ymax)) return false;
      sampleInk[i] = -1;
      readRGB(d, w, h, x, y, px, 0);
      toLab(px[0] / wr, px[1] / wg, px[2] / wb, LAB);
      const L = LAB[0];
      const C = Math.hypot(LAB[1], LAB[2]);
      if (C < colourFloor) {
        if (L < colourDark) kind[i] = 3;
        return true;
      }
      const hue = (Math.atan2(LAB[2], LAB[1]) * 180) / Math.PI;
      let sum = eOther;
      for (let t = 0; t < T; t += 1) {
        E[t] = 0;
        let dh = Math.abs(hue - inkH[t]);
        if (dh > 180) dh = 360 - dh;
        if (dh > hueReach) continue;
        const room = L > inkL[t] ? (100 - L) / (100 - inkL[t]) : 1;
        if (C > 1.4 * inkC[t] * room + 12) continue;
        const z = dh / hueSpread;
        E[t] = Math.exp(-0.5 * z * z);
        sum += E[t];
      }
      // (the point goes to the ink nearest in hue, with the share of all
      // the inks of its group, or else to another colour)
      let top = -1;
      for (let t = 0; t < T; t += 1) if (E[t] > eOther && (top < 0 || E[t] > E[top])) top = t;
      if (top >= 0) {
        let share = 0;
        for (let t = 0; t < T; t += 1) if (group[t] === group[top]) share += E[t];
        const r = C / (colourStrength * inkC[top]);
        sampleInk[i] = top;
        sampleW[i] = (share / sum) * (r < 1 ? r : 1);
        kind[i] = 1;
      } else {
        const so = (C - colourFloor) / 15;
        sampleW[i] = so < 1 ? so : 1;
        kind[i] = 2;
      }
      return true;
    };
    // Points closer to a cell's outline than a grid line's half width and
    // the blur of this frame (a few pixels, in world units at the board's
    // centre) are left out: there the grid's blue could pass for an ink.
    const bx = info.norm.cx;
    const by = info.norm.cy;
    const p0 = project(H, { x: bx, y: by });
    const px1 = project(H, { x: bx + 1, y: by });
    const py1 = project(H, { x: bx, y: by + 1 });
    const scale = Math.sqrt(Math.abs((px1.x - p0.x) * (py1.y - p0.y) - (px1.y - p0.y) * (py1.x - p0.x))) || 1;
    sc.colourScale = scale;
    const blur = TUNING.colourBlur / scale;
    const clearCell = TUNING.colourLine + blur;
    const clearRim = TUNING.colourOutline + blur;
    const used = sc.colourUsed && sc.colourUsed.length === n ? sc.colourUsed : (sc.colourUsed = new Int32Array(n));
    for (let c = 0; c < n; c += 1) {
      const o = c * 6;
      const f = sc.tint[c];
      wr = Math.max(8, evalQuad(sc.cR, info.basis, o) * f);
      wg = Math.max(8, evalQuad(sc.cG, info.basis, o) * f);
      wb = Math.max(8, evalQuad(sc.cB, info.basis, o) * f);
      let u = 0;
      for (let i = start[c]; i < start[c + 1]; i += 1) {
        if (edge[i] < clearCell && u >= TUNING.colourFewest) break;
        u += 1;
        sample(i);
      }
      used[c] = u;
      for (let r = rimStart[c]; r < rimStart[c + 1]; r += 1) if (edge[rim[r]] >= clearRim) sample(rim[r]);
    }
    // Thin lines are not pieces: a point whose colour few of its neighbours
    // share (a cut line printed in blue, a pencil stroke, the edge of a
    // shadow) is taken for paper, unless it shows an ink unlike the lines'
    // blue (then it may be the corner of a piece turned a little).
    const lineLike = inks.lineLike;
    for (let i = 0; i < total; i += 1) {
      const k = kind[i];
      if (!k || (k === 1 && !lineLike[sampleInk[i]])) continue;
      let same = 0;
      let read = 0;
      let beside = false;
      for (let q = nbStart[i]; q < nbStart[i + 1]; q += 1) {
        const j = nb[q];
        if (sampleInk[j] === -2) continue;
        read += 1;
        if (kind[j] === k && (k !== 1 || group[sampleInk[j]] === group[sampleInk[i]])) same += 1;
        else if (kind[j] === 1 && sampleInk[j] >= 0) beside = true;
      }
      // (an ink like the lines' blue only when it runs along another ink:
      // the cut line around a piece; the tip of a piece of that ink stays)
      if (read && same < TUNING.colourSolid * read && (k !== 1 || beside)) kind[i] = 4;
    }
    // (such a point still says something lies there: a piece's fit counts
    // it as it counts another piece's ink)
    for (let i = 0; i < total; i += 1) {
      if (kind[i] === 4) {
        sampleInk[i] = -1;
        sampleW[i] = 0;
      }
    }
    for (let c = 0; c < n; c += 1) {
      const base = c * W;
      let seen = 0;
      for (let i = start[c]; i < start[c] + used[c]; i += 1) {
        if (sampleInk[i] === -2) continue;
        seen += 1;
        const k = kind[i];
        if (k === 1) out[base + sampleInk[i]] += sampleW[i];
        else if (k === 2) out[base + T] += sampleW[i];
        else if (k === 3) out[base + T + 1] += 1;
      }
      if (!used[c] || seen < used[c] * TUNING.minValidShare) {
        out[base] = NaN;
        continue;
      }
      for (let k = 0; k < W; k += 1) out[base + k] /= seen;
    }
    return out;
  }


  /* The board's cells drawn on a grid of world points (`colourRaster` per
   * unit): which cell holds a point, in one look. Cell index + 1, 0 off the
   * board. Also the distance between the centres of two cells side by side. */
  function cellRaster(info) {
    if (info.raster) return info.raster;
    const ppu = TUNING.colourRaster;
    const b = info.board.bounds;
    const x0 = b.minX - 1;
    const y0 = b.minY - 1;
    const w = Math.ceil((b.maxX - b.minX + 2) * ppu);
    const h = Math.ceil((b.maxY - b.minY + 2) * ppu);
    const idx = new Int32Array(w * h);
    info.board.cells.forEach((cell, i) => {
      const v = cell.vertices;
      let area = 0;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < v.length; k += 1) {
        const a = v[k];
        const q = v[(k + 1) % v.length];
        area += a.x * q.y - q.x * a.y;
        minX = Math.min(minX, a.x);
        minY = Math.min(minY, a.y);
        maxX = Math.max(maxX, a.x);
        maxY = Math.max(maxY, a.y);
      }
      const sign = area > 0 ? 1 : -1;
      for (let py = Math.max(0, Math.floor((minY - y0) * ppu)); py < Math.min(h, Math.ceil((maxY - y0) * ppu)); py += 1) {
        const Y = y0 + (py + 0.5) / ppu;
        for (let px = Math.max(0, Math.floor((minX - x0) * ppu)); px < Math.min(w, Math.ceil((maxX - x0) * ppu)); px += 1) {
          const X = x0 + (px + 0.5) / ppu;
          let inside = true;
          for (let k = 0; k < v.length && inside; k += 1) {
            const a = v[k];
            const q = v[(k + 1) % v.length];
            if (sign * ((q.x - a.x) * (Y - a.y) - (q.y - a.y) * (X - a.x)) < 0) inside = false;
          }
          if (inside) idx[py * w + px] = i + 1;
        }
      }
    });
    const c0 = info.board.cells[0];
    const nb = info.adj[info.adjStart[0]];
    const step = Math.hypot(info.board.cells[nb].centroid.x - c0.centroid.x, info.board.cells[nb].centroid.y - c0.centroid.y);
    info.raster = { x0, y0, ppu, w, h, idx, step, mark: new Uint8Array(info.n), region: new Int32Array(1024) };
    return info.raster;
  }

  /* Where a piece lies on the paper: its placement `cells` (board indices)
   * turned by `a` radians about its centre and shifted by dx, dy (world
   * units), chosen so that the piece covers as many of the samples of its
   * ink t near it and as few others as it can (their overlap, as in
   * colourPieces; a sample of another piece's ink counts little, as that
   * piece may lie on top). A few starts, then steps that shrink. Returns
   * { a, dx, dy, cx, cy, fit } (cx, cy: the placement's centre). */
  function fitPose(info, sc, t, cells) {
    const R = cellRaster(info);
    const { pts, start, rimStart, rim } = colourSamples(info);
    const ink = sc.sampleInk;
    const wt = sc.sampleW;
    const thin = sc.sampleKind;
    const mark = R.mark;
    const board = info.board.cells;
    let cx = 0;
    let cy = 0;
    for (const c of cells) {
      cx += board[c].centroid.x;
      cy += board[c].centroid.y;
    }
    cx /= cells.length;
    cy /= cells.length;
    // the samples near the piece (its cells, the cells touching them, the
    // paper beyond the rim next to them), every other one
    const near = new Set(cells);
    for (const c of cells) for (let k = info.touchStart[c]; k < info.touchStart[c + 1]; k += 1) near.add(info.touch[k]);
    let count = 0;
    for (const c of near) count += start[c + 1] - start[c] + rimStart[c + 1] - rimStart[c];
    if (!R.rx || R.rx.length < count) {
      R.rx = new Float64Array(2 * count);
      R.ry = new Float64Array(2 * count);
      R.rv = new Float32Array(2 * count); // the sample's weight in its ink
      R.rk = new Uint8Array(2 * count); // 1 ink t, 2 an ink of t's group, 3 another piece's ink, 0 none
    }
    const { rx, ry, rv, rk } = R;
    const group = info.inks.group;
    let m = 0;
    let mass = 0;
    // (enough samples per cell for the fit, not more: every so many)
    let usable = 0;
    for (const c of cells) for (let s = start[c]; s < start[c + 1]; s += 1) if (ink[s] !== -2) usable += 1;
    const stride = Math.max(1, Math.floor(usable / cells.length / TUNING.poseSamples));
    const add = (s) => {
      const k = ink[s];
      if (k === -2) return;
      rx[m] = pts[2 * s] - cx;
      ry[m] = pts[2 * s + 1] - cy;
      rv[m] = k >= 0 ? wt[s] : 0;
      rk[m] = k === t ? 1 : k >= 0 ? (group[k] === group[t] ? 2 : 3) : thin[s] === 4 ? 3 : 0;
      if (k === t) mass += wt[s];
      m += 1;
    };
    let skip = 0;
    for (const c of near) {
      for (let s = start[c]; s < start[c + 1]; s += 1) if (ink[s] !== -2 && (skip = (skip + 1) % stride) === 0) add(s);
      for (let r = rimStart[c]; r < rimStart[c + 1]; r += 1) if (ink[rim[r]] !== -2 && (skip = (skip + 1) % stride) === 0) add(rim[r]);
    }
    for (const c of cells) mark[c] = 1;
    const ox = (cx - R.x0) * R.ppu;
    const oy = (cy - R.y0) * R.ppu;
    const ppu = R.ppu;
    const W = R.w;
    const Hh = R.h;
    const idx = R.idx;
    const hidden = TUNING.poseHidden;
    const mate = TUNING.poseMate;
    const score = (a, dx, dy) => {
      // (each sample taken back to where it sat before the piece moved)
      const cos = Math.cos(a) * ppu;
      const sin = Math.sin(a) * ppu;
      let inside = 0;
      let own = 0;
      let covered = 0;
      for (let i = 0; i < m; i += 1) {
        const X = rx[i] - dx;
        const Y = ry[i] - dy;
        const x = cos * X + sin * Y + ox;
        const y = cos * Y - sin * X + oy;
        if (!(x >= 0 && y >= 0 && x < W && y < Hh)) continue;
        const k = idx[(y | 0) * W + (x | 0)] - 1;
        if (k < 0 || !mark[k]) continue;
        const kind = rk[i];
        if (kind === 1) {
          inside += rv[i];
          own += rv[i];
          covered += 1;
        } else if (kind === 2) {
          // (an ink of close hue may be this piece's, read a little off, or
          // the piece of that hue next to it)
          inside += mate * rv[i];
          covered += 1;
        } else {
          // (another piece may lie on top of this one there)
          covered += kind === 3 ? hidden : 1;
        }
      }
      return inside / (covered + mass - own);
    };
    const step = R.step;
    const maxA = TUNING.poseTurn;
    const maxD = TUNING.poseShift * step;
    let best = null;
    const tryPose = (a, dx, dy) => {
      if (Math.abs(a) > maxA || Math.hypot(dx, dy) > maxD) return false;
      const v = score(a, dx, dy);
      if (best && v <= best.fit + 1e-9) return false;
      best = { a, dx, dy, fit: v };
      return true;
    };
    // (moves in eight directions: on a triangular grid a piece pushed
    // aslant can read worse when moved along either axis alone)
    const DIRS = [[1, 0], [0.7071, 0.7071], [0, 1], [-0.7071, 0.7071], [-1, 0], [-0.7071, -0.7071], [0, -1], [0.7071, -0.7071]];
    const climb = (start) => {
      best = start;
      let sa = 0.12;
      let sd = 0.15 * step;
      for (let it = 0; it < 60 && (sa > 0.015 || sd > 0.02 * step); it += 1) {
        const b = best;
        let moved = tryPose(b.a + sa, b.dx, b.dy) || tryPose(b.a - sa, b.dx, b.dy);
        for (let k = 0; k < 8 && !moved; k += 1) moved = tryPose(b.a, b.dx + DIRS[k][0] * sd, b.dy + DIRS[k][1] * sd);
        if (!moved) {
          sa /= 2;
          sd /= 2;
        }
      }
      return best;
    };
    // Starts: turned either way, or pushed; the pose climbs from the best,
    // and again from the best start turned otherwise (a piece turned one
    // way can first look better pushed, or turned the other way).
    // (and from the ink's own centre and slant against the placement's:
    // for a lone piece this is nearly where it lies)
    let im = 0;
    let ix = 0;
    let iy = 0;
    let pm = 0;
    let qx = 0;
    let qy = 0;
    for (let i = 0; i < m; i += 1) {
      if (rk[i] === 1) {
        im += rv[i];
        ix += rv[i] * rx[i];
        iy += rv[i] * ry[i];
      }
      const x = rx[i] * ppu + ox;
      const y = ry[i] * ppu + oy;
      if (x >= 0 && y >= 0 && x < W && y < Hh && mark[idx[(y | 0) * W + (x | 0)] - 1]) {
        pm += 1;
        qx += rx[i];
        qy += ry[i];
      }
    }
    const moments = [];
    if (im > 0 && pm > 0) {
      ix /= im;
      iy /= im;
      qx /= pm;
      qy /= pm;
      let a1 = 0;
      let b1 = 0;
      let c1 = 0;
      let a2 = 0;
      let b2 = 0;
      let c2 = 0;
      for (let i = 0; i < m; i += 1) {
        if (rk[i] === 1) {
          const u = rx[i] - ix;
          const v = ry[i] - iy;
          a1 += rv[i] * u * u;
          b1 += rv[i] * u * v;
          c1 += rv[i] * v * v;
        }
        const x = rx[i] * ppu + ox;
        const y = ry[i] * ppu + oy;
        if (x >= 0 && y >= 0 && x < W && y < Hh && mark[idx[(y | 0) * W + (x | 0)] - 1]) {
          const u = rx[i] - qx;
          const v = ry[i] - qy;
          a2 += u * u;
          b2 += u * v;
          c2 += v * v;
        }
      }
      // (the slant only when the placement is clearly longer one way)
      const spread = Math.hypot(a2 - c2, 2 * b2) / (a2 + c2 || 1);
      let turn = 0;
      if (spread > 0.25) {
        turn = 0.5 * (Math.atan2(2 * b1, a1 - c1) - Math.atan2(2 * b2, a2 - c2));
        while (turn > Math.PI / 2) turn -= Math.PI;
        while (turn <= -Math.PI / 2) turn += Math.PI;
      }
      moments.push([turn, ix - qx, iy - qy], [0, ix - qx, iy - qy]);
    }
    const s0 = 0.3 * step;
    const starts = [];
    for (const [a, dx, dy] of moments) {
      if (Math.abs(a) <= maxA && Math.hypot(dx, dy) <= maxD) starts.push({ a, dx, dy, fit: score(a, dx, dy) });
    }
    for (const a of [-0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3]) starts.push({ a, dx: 0, dy: 0, fit: score(a, 0, 0) });
    for (const [ux, uy] of DIRS) starts.push({ a: 0, dx: ux * s0, dy: uy * s0, fit: score(0, ux * s0, uy * s0) });
    starts.sort((x, y) => y.fit - x.fit);
    let top = climb(Object.assign({}, starts[0]));
    const other = starts.find((q) => Math.abs(q.a - top.a) >= 0.15 && q.fit >= starts[0].fit - 0.15);
    if (other && top.fit < TUNING.poseGood) {
      const again = climb(Object.assign({}, other));
      if (again.fit > top.fit) top = again;
    }
    best = top;
    for (const c of cells) mark[c] = 0;
    return Object.assign(best, { cx, cy, from: cells });
  }

  /* How far a piece lying at `pose` (fitted to a placement of one variant
   * of its shape, see fitPose) is from placement `to` of the same variant:
   * the root mean square distance between the centres of its cells and
   * those of `to` (cells in the same order), in cells side by side. */
  function poseDistance(info, pose, to) {
    const board = info.board.cells;
    const from = pose.from;
    const cos = Math.cos(pose.a);
    const sin = Math.sin(pose.a);
    let sum = 0;
    for (let k = 0; k < from.length; k += 1) {
      const p = board[from[k]].centroid;
      const q = board[to[k]].centroid;
      const X = p.x - pose.cx;
      const Y = p.y - pose.cy;
      const dx = cos * X - sin * Y + pose.cx + pose.dx - q.x;
      const dy = sin * X + cos * Y + pose.cy + pose.dy - q.y;
      sum += dx * dx + dy * dy;
    }
    return Math.sqrt(sum / from.length) / cellRaster(info).step;
  }

  /* Whole pieces from the inks (readColours: each cell's share f in each
   * ink, and each sample's ink). For each piece type whose ink is on the
   * board:
   *   1. the placements of its shape (variant and anchor, as the engine
   *      places them) that cover most of its ink, by the overlap
   *        sum of f over the placement's cells
   *        / (cells of the piece + all of its ink - that sum);
   *   2. where the paper piece really lies: one of those placements turned
   *      a little and shifted (fitPose), from each shape among them that
   *      is not just another place of the same one; the best overlap wins;
   *   3. how far that is from each placement (poseDistance): the piece
   *      snaps to the nearest, the place the child meant.
   * The pieces are then taken together (no two on one cell), the nearest
   * set first. A piece is ambiguous when another place is nearly as near
   * (a piece pushed half a cell), when it lies far from every place, or
   * when its ink does not look like the piece (fit too low).
   * Returns null when the colours cannot tell the pieces apart (no ink of
   * the kit in view, or much colour that is not the kit's: pieces coloured
   * by hand, or a kit printed in black and white), otherwise
   *   { pieces, occupied, complete, unexplained, ambiguous }:
   * `ambiguous` lists the ambiguous pieces ({ typeId, cells, other }: its
   * nearest place and the next one, which the child may have meant),
   * `unexplained` their cells and the cells showing colour that no piece
   * lying where it was found explains (ink of a piece beyond it, a second
   * piece of one type, another colour, or much colourless dark, such as a
   * sleeve), and `complete` is true when both are empty: only then are the
   * pieces a reading of the board. */
  function colourPieces(info, frac, sc) {
    const inks = info.inks;
    const T = inks.T;
    const W = T + 2;
    const n = info.n;
    const types = info.types;
    const { colourNoise, colourPresent, colourFit, colourMargin, colourStray, colourHand } = TUNING;
    let kit = 0;
    let other = 0;
    for (let c = 0; c < n; c += 1) {
      const base = c * W;
      if (Number.isNaN(frac[base])) return null;
      for (let t = 0; t < T; t += 1) kit += frac[base + t];
      // (a little colour in every cell is noise, not a thing on the board)
      other += Math.max(0, frac[base + T] - colourNoise);
    }
    if (kit < colourPresent * inks.smallest || other > colourHand * inks.smallest) return null;

    const lattice = info.lattice;
    const board = info.board;
    const bl = boardLandings(board, lattice);
    const found = []; // per piece found: { t, pose, list: [{ cells, sum, d, vi, a }] }
    const seen = new Int32Array(n).fill(-1);
    for (let t = 0; t < T; t += 1) {
      const size = inks.size[t];
      const seeds = [];
      let mass = 0;
      for (let c = 0; c < n; c += 1) {
        const f = frac[c * W + t];
        if (f < colourNoise) continue;
        mass += f;
        if (f >= 0.3) seeds.push(c);
      }
      if (mass < colourPresent * size || !seeds.length) continue;
      // anchors of every placement that reaches a cell well inked
      const anchors = seeds.slice();
      for (const c of seeds) seen[c] = t;
      for (let head = 0, depth = 0, end = anchors.length; depth < size - 1; depth += 1) {
        for (; head < end; head += 1) {
          for (const j of bl.adj[anchors[head]]) {
            if (seen[j] === t) continue;
            seen[j] = t;
            anchors.push(j);
          }
        }
        end = anchors.length;
      }
      const { shape, variants } = variantsOf(lattice, types[t]);
      const table = landingsOf(bl, board, shape, variants);
      const V = table.V;
      const list = [];
      for (const a of anchors) {
        if (!table.done[a]) fillLandings(table, a, board, lattice, variants, bl.index);
        for (let vi = 0; vi < V; vi += 1) {
          if (!table.fits[a * V + vi]) continue;
          const o = (a * V + vi) * size;
          let sum = 0;
          for (let k = 0; k < size; k += 1) {
            const f = frac[table.cells[o + k] * W + t];
            if (f >= colourNoise) sum += f;
          }
          if (sum > 0) list.push({ sum, a, vi, o });
        }
      }
      list.sort((x, y) => y.sum - x.sum);
      const keep = [];
      const keys = new Set();
      for (const p of list) {
        if (keep.length >= TUNING.colourChoices) break;
        const cells = Array.from(table.cells.subarray(p.o, p.o + size));
        const key = cells.slice().sort((x, y) => x - y).join(",");
        if (keys.has(key)) continue;
        keys.add(key);
        keep.push({ sum: p.sum, a: p.a, vi: p.vi, cells, iou: p.sum / (size + mass - p.sum) });
      }
      if (!keep.length) continue;
      // Where the paper piece lies, fitted from the best placement of each
      // of the first few variants of its shape (another place of one
      // variant gives the same fit). A variant that fits clearly worse
      // than the best does not show the piece as it lies (another turn, the
      // piece flipped); the places of the others are measured from their
      // fit (see poseDistance).
      const poses = new Map();
      let pose = null;
      // (a piece lying neatly on its cells needs no fit: it lies there)
      if (keep[0].iou >= TUNING.poseNeat) {
        const p = keep[0];
        let cx = 0;
        let cy = 0;
        for (const c of p.cells) {
          cx += board.cells[c].centroid.x;
          cy += board.cells[c].centroid.y;
        }
        pose = { a: 0, dx: 0, dy: 0, fit: p.iou, cx: cx / size, cy: cy / size, from: p.cells };
        poses.set(p.vi, pose);
      }
      for (const p of keep) {
        if (poses.size && pose.fit >= TUNING.poseNeat && !pose.a && !pose.dx && !pose.dy) break;
        if (poses.has(p.vi) || poses.size >= TUNING.poseStarts || p.sum < TUNING.poseStartShare * keep[0].sum) continue;
        const q = fitPose(info, sc, t, p.cells);
        poses.set(p.vi, q);
        if (!pose || q.fit > pose.fit) pose = q;
      }
      const places = [];
      for (const p of keep) {
        const q = poses.get(p.vi);
        if (!q || q.fit < pose.fit - TUNING.poseTolerance) continue;
        p.d = poseDistance(info, q, p.cells);
        places.push(p);
      }
      // (and every other place of those variants near the piece, so the
      // next place is always weighed)
      for (const [vi, q] of poses) {
        if (q.fit < pose.fit - TUNING.poseTolerance) continue;
        const from = keep.find((p) => p.vi === vi);
        const around = [from.a];
        const near = new Set(around);
        for (let ring = 0, head = 0; ring < 2; ring += 1) {
          const end = around.length;
          for (; head < end; head += 1) {
            for (const j of bl.adj[around[head]]) {
              if (near.has(j)) continue;
              near.add(j);
              around.push(j);
            }
          }
        }
        for (const a of around) {
          if (!table.done[a]) fillLandings(table, a, board, lattice, variants, bl.index);
          if (!table.fits[a * V + vi]) continue;
          const o = (a * V + vi) * size;
          const cells = Array.from(table.cells.subarray(o, o + size));
          const key = cells.slice().sort((x, y) => x - y).join(",");
          if (keys.has(key)) continue;
          keys.add(key);
          places.push({ sum: 0, a, vi, cells, d: poseDistance(info, q, cells) });
        }
      }
      places.sort((x, y) => x.d - y.d);
      places.length = Math.min(places.length, TUNING.colourChoices);
      // (all of a piece's ink in view, in a shape unlike the piece: the
      // colours do not tell which piece this is, as on pieces coloured by
      // hand)
      if (pose.fit < TUNING.colourMisfit && mass >= TUNING.colourWhole * size) return null;
      found.push({ t, pose, from: pose.from, list: places });
    }

    // The set of places, one per piece found and no two on one cell, that
    // lies nearest the pieces; then, for each piece, the nearest set in which
    // it lies elsewhere: how much farther that is says how sure its place is.
    const F = found.length;
    const taken = new Uint8Array(n);
    const pick = new Int32Array(F);
    const bound = new Float64Array(F + 1);
    for (let i = F - 1; i >= 0; i -= 1) bound[i] = bound[i + 1] + found[i].list[0].d;
    const bestSet = (ban, banK) => {
      let top = null;
      let topCost = Infinity;
      const walk = (i, cost) => {
        if (cost + bound[i] >= topCost) return;
        if (i === F) {
          top = Int32Array.from(pick);
          topCost = cost;
          return;
        }
        const list = found[i].list;
        for (let k = 0; k < list.length; k += 1) {
          if (i === ban && k === banK) continue;
          const cells = list[k].cells;
          let free = true;
          for (const c of cells) if (taken[c]) free = false;
          if (!free) continue;
          for (const c of cells) taken[c] = 1;
          pick[i] = k;
          walk(i + 1, cost + list[k].d);
          for (const c of cells) taken[c] = 0;
        }
      };
      walk(0, 0);
      return top ? { pick: top, cost: topCost } : null;
    };
    const best = bestSet(-1, -1);

    // (a piece pushed over the board's rim, a cell of it more off the board
    // than on it: the child may be taking it away; a piece only turned
    // keeps its cells where they were)
    const R0 = cellRaster(info);
    const offBoard = (pose) => {
      const len = Math.hypot(pose.dx, pose.dy);
      if (len <= 0) return false;
      const back = Math.max(0, len - TUNING.poseRim * R0.step) / len;
      for (const c of pose.from) {
        const q = board.cells[c].centroid;
        const px = Math.floor((q.x + back * pose.dx - R0.x0) * R0.ppu);
        const py = Math.floor((q.y + back * pose.dy - R0.y0) * R0.ppu);
        if (!(px >= 0 && py >= 0 && px < R0.w && py < R0.h) || !R0.idx[py * R0.w + px]) return true;
      }
      return false;
    };
    // (cells only a few pixels wide in this frame: a piece must lie nearer
    // its place, and further from the next, to be snapped)
    const cellPx = sc.colourScale * Math.sqrt(Math.abs(cellArea(board.cells[0])));
    const coarse = cellPx < TUNING.colourSharp;
    const needMargin = coarse ? 2 * colourMargin : colourMargin;
    // (and colour there is read with less certainty)
    const strayLimit = coarse ? 1.5 * colourStray : colourStray;
    const farthest = coarse ? TUNING.poseFarCoarse : TUNING.poseFar;
    const unexplained = new Set();
    const ambiguous = [];
    const pieces = [];
    const occupied = new Set();
    if (!best) {
      // no set of places without overlaps: every piece's ink is in doubt
      for (const { t } of found) for (let c = 0; c < n; c += 1) if (frac[c * W + t] >= colourStray) unexplained.add(info.keys[c]);
      return { pieces: null, occupied, complete: false, unexplained, ambiguous };
    }
    // (a piece far from every place of its shape, however it is turned,
    // is not a piece of that shape: the colours do not tell the pieces apart)
    if (found.some(({ list }, i) => list[best.pick[i]].d > TUNING.poseFar)) return null;
    found.forEach(({ t, pose, list }, i) => {
      const p = list[best.pick[i]];
      const type = types[t];
      const placement = { typeId: type.id, variantIndex: p.vi, marker: lattice.bareCell(board.cells[p.a]), cells: p.cells.map((c) => info.keys[c]) };
      if (type.name) placement.name = type.name;
      pieces.push(placement);
      for (const k of placement.cells) occupied.add(k);
      const alt = bestSet(i, best.pick[i]);
      const margin = alt ? alt.cost - best.cost : Infinity;
      const other = alt ? list[alt.pick[i]].cells : null;
      if (pose.fit < colourFit || p.d > farthest || margin < needMargin || offBoard(pose)) {
        ambiguous.push({ typeId: type.id, cells: placement.cells, other: other ? other.map((c) => info.keys[c]) : null });
        for (const k of placement.cells) unexplained.add(k);
        if (other) for (const c of other) unexplained.add(info.keys[c]);
      }
    });

    // Colour no piece explains: each cell's ink beyond what the pieces,
    // lying where they were found, cover of it; other colours; and much
    // colourless dark where no piece lies.
    const cover = new Float32Array(n * T);
    const R = cellRaster(info);
    const { pts, start } = colourSamples(info);
    const ink = sc.sampleInk;
    for (const { t, pose, from } of found) {
      const mark = R.mark;
      for (const c of from) mark[c] = 1;
      const cos = Math.cos(pose.a);
      const sin = Math.sin(pose.a);
      const reach = (TUNING.poseShift + 2) * R.step;
      for (let c = 0; c < n; c += 1) {
        const q = board.cells[c].centroid;
        if (Math.hypot(q.x - pose.cx - pose.dx, q.y - pose.cy - pose.dy) > reach + 3 * R.step) continue;
        let inside = 0;
        let used = 0;
        for (let s = start[c]; s < start[c + 1]; s += 1) {
          if (ink[s] === -2) continue;
          used += 1;
          const X = pts[2 * s] - pose.cx - pose.dx;
          const Y = pts[2 * s + 1] - pose.cy - pose.dy;
          const x = (cos * X + sin * Y + pose.cx - R.x0) * R.ppu;
          const y = (-sin * X + cos * Y + pose.cy - R.y0) * R.ppu;
          if (!(x >= 0 && y >= 0 && x < R.w && y < R.h)) continue;
          const k = R.idx[(y | 0) * R.w + (x | 0)] - 1;
          if (k >= 0 && mark[k]) inside += 1;
        }
        cover[c * T + t] = inside / Math.max(1, used);
      }
      for (const c of from) mark[c] = 0;
    }
    const group = inks.group;
    const placedG = new Uint8Array(T);
    for (const { t } of found) placedG[group[t]] = 1;
    // (the cells each group's pieces lie on, for the ink they leave next to them)
    const onG = new Int32Array(n).fill(-1);
    for (const { t, list } of found) for (const c of list[0].cells) onG[c] = group[t];
    for (let c = 0; c < n; c += 1) for (let t = 0; t < T; t += 1) if (cover[c * T + t] >= 0.5) onG[c] = group[t];
    const inkG = new Float64Array(T);
    const coverG = new Float64Array(T);
    let strayInk = 0;
    let foreign = 0;
    for (let c = 0; c < n; c += 1) {
      const base = c * W;
      let stray = 0;
      let covered = 0;
      for (let t = 0; t < T; t += 1) covered += cover[c * T + t];
      // (where a piece lies, another's colour at its edge is the two
      // pieces meeting or one lying a little on the other)
      const slack = TUNING.poseSlack + (covered >= 0.5 ? TUNING.poseSlack : 0);
      inkG.fill(0);
      coverG.fill(0);
      for (let t = 0; t < T; t += 1) {
        const f = frac[base + t];
        if (f >= colourNoise) inkG[group[t]] += f;
        coverG[group[t]] += cover[c * T + t];
      }
      for (let g = 0; g < T; g += 1) {
        if (inkG[g] <= 0) continue;
        if (!placedG[g]) {
          // (where a piece lies, a little of a colour between its own and
          // a neighbour's is the two meeting)
          stray += Math.max(0, inkG[g] - (covered >= 0.5 ? slack : 0));
          continue;
        }
        // (next to a piece of this colour, a little more of it is that piece
        // found a little off where it lies)
        let near = false;
        for (let k = info.touchStart[c]; k < info.touchStart[c + 1] && !near; k += 1) near = onG[info.touch[k]] === g;
        stray += Math.max(0, inkG[g] - coverG[g] - slack - (near ? TUNING.poseNear : 0));
      }
      strayInk += stray;
      foreign += Math.max(0, frac[base + T] + frac[base + T + 1] - colourNoise) * Math.max(0, 1 - covered);
      if (stray + frac[base + T] >= strayLimit || (frac[base + T + 1] >= TUNING.colourDarkShare && covered < 0.5)) unexplained.add(info.keys[c]);
    }
    // (as much colour beyond the pieces found as a whole piece, in the
    // kit's inks or not, or colourless and dark: pieces coloured by hand,
    // more pieces of one colour than the kit has, a kit printed in black
    // and white)
    if (strayInk + foreign >= colourHand * inks.smallest) return null;
    const complete = ambiguous.length === 0 && unexplained.size === 0;
    return { pieces, occupied, complete, unexplained, ambiguous };
  }

  /* inkColours(boardId) -> the colour the printable kit gives each piece
   * type of the board, in the order of FenceBoards.pieceTypes ("#rrggbb");
   * null for the classic kit or an unknown board. */
  function inkColours(boardId) {
    if (!dep("FenceBoards").get(boardId)) return null;
    const inks = inkTable(boardInfo(boardId));
    return inks ? inks.hex.slice() : null;
  }

  // The pieces read by their colours must not lie on cells read as bare
  // paper: that means the colours were matched to the wrong places (inks of
  // close hue are told apart by the shape of their pieces only). (A cell
  // read covered that none of them lies on is often a piece lying turned,
  // its corner over the next cell, which the colours place right.)
  // `level(c)`: a cell's reading, null where it was not measured.
  function coverAgrees(info, occupied, level) {
    for (let c = 0; c < info.n; c += 1) {
      if (!occupied.has(info.keys[c])) continue;
      const v = level(c);
      if (v !== null && v < TUNING.coverClear) return false;
    }
    return true;
  }

  // A reading by the colours whose only doubt is where some pieces lie,
  // between places the cells read settle: both places of each such piece
  // lie on cells read surely covered (the cells are the same either way),
  // or the cells read tell them apart (the cells of one read surely
  // covered, those of the other bare). The cells read then decide, as they
  // do when the colours cannot tell the pieces apart.
  function cellsSettle(info, cw, level) {
    if (!cw.ambiguous.length) return false;
    const sure = (k, on) => {
      const v = level(info.index.get(k));
      return v !== null && (on ? v > 1 - TUNING.coverClear : v < TUNING.coverClear);
    };
    const places = new Set();
    for (const a of cw.ambiguous) {
      if (!a.other) return false;
      for (const k of a.cells) places.add(k);
      for (const k of a.other) places.add(k);
      const same = a.cells.every((k) => sure(k, true)) && a.other.every((k) => sure(k, true));
      const told = a.cells.every((k) => a.other.includes(k) || sure(k, true)) && a.other.every((k) => a.cells.includes(k) || sure(k, false));
      if (!same && !told) return false;
    }
    // (and colour no piece explains only on cells read surely covered)
    for (const k of cw.unexplained) if (!places.has(k) && !sure(k, true)) return false;
    return true;
  }

  // The pieces of a coloured kit read by their colours in one image, or null
  // (the classic kit, colours that cannot tell the pieces apart).
  function colourWhole(img, info, sc, H) {
    if (info.classic) return null;
    const frac = readColours(img, info, sc, H);
    return frac ? colourPieces(info, frac, sc) : null;
  }

  // ---------------------------------------------------------------------------
  // Does a new piece look like a cut piece of the kit?

  /* Edges of each cell that no other cell of the board shares (its rim
   * edges), with their outward normals; an empty list for inner cells. */
  function rimEdges(info) {
    if (info.rims) return info.rims;
    info.rims = info.board.cells.map((cell, i) => {
      const v = cell.vertices;
      const c = cell.centroid;
      const out = [];
      for (let k = 0; k < v.length; k += 1) {
        const a = v[k];
        const b = v[(k + 1) % v.length];
        const onA = info.byVertex.get(vertexKey(a));
        const onB = info.byVertex.get(vertexKey(b));
        if (onA.some((j) => j !== i && onB.includes(j))) continue;
        let nx = b.y - a.y;
        let ny = a.x - b.x;
        const len = Math.hypot(nx, ny) || 1;
        nx /= len;
        ny /= len;
        if (((a.x + b.x) / 2 - c.x) * nx + ((a.y + b.y) / 2 - c.y) * ny < 0) {
          nx = -nx;
          ny = -ny;
        }
        out.push({ a, b, nx, ny });
      }
      return out;
    });
    return info.rims;
  }

  /* A cut piece lies on its own cells and nowhere else. So, in this frame:
   *   - where its outline turns inward (a corner where the piece takes more
   *     than half the turn), the cells in that notch that no other piece
   *     covers do not show the piece's colour near the corner;
   *   - beyond its edges on the board's rim, the margin does not show the
   *     piece's colour.
   * A round thing such as a fingertip cannot cover a piece's cells without
   * spilling into its notches, and a finger, a hand or a pen reaching in
   * from outside the board runs on over the margin. Something else next to
   * a piece (a shadow, a hand beside it, another piece) has another colour
   * and does not count. `cells` are the piece's board indices, `covered`
   * those of every covered cell (other pieces may fill the notches). */
  function looksLikePiece(img, info, sc, H, cells, covered) {
    const board = info.board.cells;
    const depths = NOTCH_DEPTHS[info.lattice.name] || NOTCH_DEPTHS.square;
    const ref = pieceColour(info, sc, cells);
    const mine = new Set(cells);
    const done = new Set();
    // the piece's colour at a world point near it
    const spills = (X, Y, c) => {
      if (!(inkAt(img, info, sc, H, X, Y, c) > TUNING.paperInk)) return false;
      if (!ref) return true;
      const d = Math.max(Math.abs(INK_NORM[0] - ref[0]), Math.abs(INK_NORM[1] - ref[1]), Math.abs(INK_NORM[2] - ref[2]));
      return d <= TUNING.sameColour;
    };
    for (const c of cells) {
      const cell = board[c];
      const nv = cell.vertices.length;
      for (const v of cell.vertices) {
        const vk = vertexKey(v);
        if (done.has(vk)) continue;
        done.add(vk);
        const around = info.byVertex.get(vk);
        let count = 0;
        for (const j of around) if (mine.has(j)) count += 1;
        // the piece's angle at v (count * (nv - 2) / nv half turns) is at most half a turn
        if (count * (nv - 2) <= nv) continue;
        for (const j of around) {
          if (mine.has(j) || covered.has(j)) continue;
          const o = board[j].centroid;
          for (const q of depths) if (spills(v.x + (o.x - v.x) * q, v.y + (o.y - v.y) * q, j)) return false;
        }
      }
      for (const e of rimEdges(info)[c]) {
        for (const t of RIM_STEPS) {
          if (spills(e.a.x + (e.b.x - e.a.x) * t + e.nx * TUNING.rimOut, e.a.y + (e.b.y - e.a.y) * t + e.ny * TUNING.rimOut, c)) return false;
        }
      }
    }
    return true;
  }
  // how far into a notch cell its samples go, as a share of the way from the
  // corner to that cell's centre (a triangle's centre is close to its sides:
  // there the samples go deeper, clear of a piece cut a little large)
  const NOTCH_DEPTHS = { square: [0.4, 0.6], hexagonal: [0.4, 0.6], triangular: [0.8, 1] };
  const RIM_STEPS = [0.25, 0.5, 0.75];

  /* The colour of a piece (divided by the paper's), per channel the median
   * over the samples of its cells that surely show a piece; null when there
   * are too few. */
  function pieceColour(info, sc, cells) {
    const r = [];
    const g = [];
    const b = [];
    const { rgb, valid } = sc;
    for (const c of cells) {
      const o = c * 6;
      const wr = Math.max(8, evalQuad(sc.cR, info.basis, o) * sc.factor[c]);
      const wg = Math.max(8, evalQuad(sc.cG, info.basis, o) * sc.factor[c]);
      const wb = Math.max(8, evalQuad(sc.cB, info.basis, o) * sc.factor[c]);
      for (let i = info.sampleStart[c]; i < info.sampleStart[c + 1]; i += 1) {
        if (!valid[i]) continue;
        const nr = rgb[i * 3] / wr;
        const ng = rgb[i * 3 + 1] / wg;
        const nb = rgb[i * 3 + 2] / wb;
        if (inkOf(nr, ng, nb, info.classic) < 0.8) continue;
        r.push(nr);
        g.push(ng);
        b.push(nb);
      }
    }
    if (r.length < 3) return null;
    const mid = (list) => list.sort((x, y) => x - y)[list.length >> 1];
    return [mid(r), mid(g), mid(b)];
  }

  function pieceKey(p) {
    return p.cells.slice().sort().join("|");
  }

  // ---------------------------------------------------------------------------
  // Live tracking

  function emptyAnalysis(info) {
    return dep("FenceAnalysis").analyze({ board: info.board, lattice: info.lattice, occupied: new Set() });
  }

  function isInside(img, pts, margin) {
    return pts.every((p) => p.x >= margin && p.y >= margin && p.x <= img.width - 1 - margin && p.y <= img.height - 1 - margin);
  }

  /* createTracker({ boardId }) -> { process(image, { now }), reset(), boardId }
   * boardId is only a hint: any board is recognised by its corner marks (two
   * are needed to recognise a board, one is enough to keep following it).
   * The hinted board is prepared at once (see prepare).
   *
   * process(image, { now }) takes one frame (640 px on the long side is
   * plenty; `now` in milliseconds, as from performance.now()) and returns:
   *   boardId, geometry  the board followed (kept while it is out of view)
   *   markers            its corner marks read in this frame [{ id, corner, imageCorners }]
   *   tiles              classic tiles known [{ id, piece, side, cells, imageCorners }]
   *   H, Hinv            world -> image for this frame and its inverse:
   *                        - two corner marks or more read: fitted to them
   *                          (fresh is true);
   *                        - one mark only: the map of the last frame read from
   *                          two marks or more, while this mark has moved by
   *                          less than `holdPx` since then (the camera is
   *                          still; fresh is false);
   *                        - otherwise null (no mark, or one mark that moved):
   *                          nothing can be drawn over the paper in this frame.
   *                      Whatever H is, boardId, occupied, analysis and pieces
   *                      are those of the board followed.
   *   quality            { markerCount, reprojError } (error in pixels; with
   *                      the map kept from before, the error of the one mark)
   *   cells              Map key -> { score: this frame (null when not seen), p: smoothed };
   *                      empty when H is null
   *   raw                cells that look covered in this frame alone
   *   occupied           the accepted cells. A new state is accepted once the
   *                      board has been still for a moment (`settleSmall`
   *                      for the first state and a few cells taken away,
   *                      `settleLarge` for new covered cells), when it is
   *                      made of whole pieces of the board's set and its new
   *                      pieces look like cut pieces in `pieceChecks` frames
   *                      in a row (well covered, and nothing of their colour
   *                      in their notches or beyond the rim: see
   *                      looksLikePiece). On a kit printed in colour the
   *                      pieces are read by their colours instead (see
   *                      colourPieces): the same pieces in `pieceChecks`
   *                      frames in a row are accepted, as the cells they
   *                      snap to, and vouched for; a reading with a piece
   *                      that could lie on two places, or with colour no
   *                      piece explains, is never accepted, and a reading
   *                      with the pieces accepted leaves them as they are
   *                      (the cells read only flickered). A new state made
   *                      of whole pieces that do not look like cut pieces
   *                      is accepted only
   *                      once it has not changed for `doubtMs` (the first
   *                      state excepted: nothing was accepted before). A
   *                      state that no set of the kit's pieces explains (a
   *                      pen, a scrap of paper or a piece well off its
   *                      cells) is never accepted, however long it lasts:
   *                      the last state accepted stays, and `stable` is
   *                      false while it is in view, so the page holds that
   *                      state.
   *   analysis           FenceAnalysis of `occupied` (so never of cells the
   *                      kit's pieces do not explain), or null when the
   *                      accepted state has no verdict: no set of the kit's
   *                      pieces explains it and cells of the state accepted
   *                      before it are empty (a piece of the fence moved away
   *                      or turned), so the old verdict could not be kept
   *   pieces             whole pieces for `occupied` (see reconstruct) that
   *                      the camera vouches for, or null
   *   piecesComplete     true when `pieces` cover `occupied` exactly and the
   *                      camera vouches for all of them (only then may they
   *                      be carried on screen). Pieces accepted in doubt are
   *                      vouched for later, once they look right. Never true
   *                      when another set of the kit's pieces covers the same
   *                      cells: the cells are known then, not the pieces.
   *   doubtful           a new state is waiting because it does not look like
   *                      whole pieces of the kit (it is accepted only after
   *                      `doubtMs`, and without those pieces), or because no
   *                      set of the kit's pieces explains it (see unexplained)
   *   unexplained        the covered cells of the latest state waiting that no
   *                      set of the kit's pieces explains (for the classic kit:
   *                      those no tile read explains; read by colour: the
   *                      cells of the ambiguous pieces and of colour no piece
   *                      explains), until a state is accepted or the view is
   *                      back to the accepted one; empty otherwise
   *   ambiguous          read by colour: the pieces of that state that could
   *                      lie on two places [{ typeId, cells, other }], the
   *                      cells of the nearest place and of the next one (null
   *                      when there is none); empty otherwise
   *   stable             this frame agrees with `occupied` and nothing moves
   *   handsLikely        something moved over the board a moment ago; while a
   *                      corner mark has been hidden for a few frames in a row,
   *                      that moment lasts longer (`handsMotionMs`, counted
   *                      from the last movement or from when the mark, read
   *                      steadily until then, went out of sight). A mark
   *                      missing in single frames, read only now and then, or
   *                      missing for long with nothing moving, is not taken
   *                      for a hand.
   *   fresh              H was fitted in this frame (two marks or more); new
   *                      states are accepted only from such frames
   *   changed            `occupied` was accepted anew on this frame
   */
  function createTracker(options) {
    const opts = Object.assign({}, options);
    const detector = createDetector();
    let st = null;
    // (the board given as a hint is made ready now rather than on the frame
    // that first finds it)
    if (opts.boardId) prepare(opts.boardId);

    function reset() {
      st = {
        boardId: null,
        info: null,
        holder: {},
        learned: null, // classic board: world corners of its marks, measured on the prints
        lock: null, // classic board: { frames, marks } while its grid is being found the same way
        lockMiss: 0, // classic board: frames in a row the print disagreed with the learned marks
        p: null,
        on: null,
        last: null,
        jumped: null,
        lastTime: null,
        committed: new Set(),
        committedOn: null,
        analysis: null,
        hasCommit: false,
        pendingKey: null,
        pendingSince: 0,
        pendingWhole: null, // whole pieces found for the pending state (see wholeFor)
        pendingTries: 0, // searches made for it
        pendingChecks: 0, // frames in a row its new pieces looked like cut pieces
        lastMotion: -Infinity,
        seen: new Map(), // corner -> last time it was read
        missing: new Map(), // corner -> frames in a row it was not read
        readSince: new Map(), // corner -> start of its current run of frames read
        leftAt: new Map(), // corner -> when, read steadily until then, it went out of sight
        lastMap: null, // { H, Hinv, corners: Map corner -> image corners } of the last frame read from two marks or more
        tiles: new Map(), // classic tile id -> { tile, lastSeen }
        pieces: null,
        piecesComplete: false,
        trusted: new Set(), // pieces accepted as cut pieces of the kit (pieceKey)
        doubt: null, // { pieces, covered, checks }: whole pieces accepted without trusting the new ones
        unexplained: new Set(), // cells of the latest state waiting that no set of pieces explains
        unknown: null, // the unexplained cells of the accepted state when it has no verdict
        ambiguous: [], // pieces of the latest state waiting that could lie on two places
        pendingSig: null, // the pieces the colours gave for it in the last frame
        switchTo: null,
        switchCount: 0,
      };
    }
    reset();

    function useBoard(boardId) {
      const info = boardInfo(boardId);
      st.boardId = boardId;
      st.info = info;
      st.learned = null;
      st.lock = null;
      st.lockMiss = 0;
      st.p = new Float32Array(info.n);
      st.on = new Uint8Array(info.n);
      st.last = new Float32Array(info.n).fill(NaN);
      st.jumped = new Uint8Array(info.n);
      st.lastTime = null;
      st.committed = new Set();
      st.committedOn = new Uint8Array(info.n);
      st.analysis = emptyAnalysis(info);
      st.hasCommit = false;
      st.pendingKey = null;
      st.pendingWhole = null;
      st.pendingTries = 0;
      st.pendingChecks = 0;
      st.trusted = new Set();
      st.doubt = null;
      st.unexplained = new Set();
      st.unknown = null;
      st.ambiguous = [];
      st.pendingSig = null;
      st.seen = new Map();
      st.missing = new Map();
      st.readSince = new Map();
      st.leftAt = new Map();
      st.lastMap = null;
      st.tiles = new Map();
      st.pieces = null;
      st.piecesComplete = false;
      st.switchTo = null;
      st.switchCount = 0;
    }

    function result(extra) {
      const info = st.info;
      return Object.assign(
        {
          boardId: st.boardId,
          geometry: info ? info.geometry : null,
          markers: [],
          tiles: [],
          H: null,
          Hinv: null,
          quality: { markerCount: 0, reprojError: null },
          cells: new Map(),
          occupied: new Set(st.committed),
          raw: new Set(),
          analysis: st.analysis,
          pieces: st.pieces,
          piecesComplete: st.piecesComplete,
          stable: false,
          handsLikely: false,
          fresh: false,
          changed: false,
          doubtful: st.unexplained.size > 0,
          unexplained: new Set(st.unexplained),
          ambiguous: st.ambiguous.slice(),
        },
        extra
      );
    }

    // Classic board: the places of its marks on the board are learned once
    // its grid has been found the same way, in agreement with the print, in
    // several frames in a row; later frames start from them and only look
    // near there. They are forgotten when the print disagrees for a few
    // frames in a row (the grid would be locked a whole cell off). A frame
    // that cannot tell (a hand on the grid, its margin out of the picture)
    // counts for neither.
    function classicLock(fit, H) {
      if (st.learned) {
        if (fit.structure === true) {
          st.lockMiss = 0;
          if (fit.used.length === 4) st.learned = learnMarks(st.learned, fit.used, H);
        } else if (fit.structure === false && (st.lockMiss += 1) >= TUNING.lockMiss) {
          st.learned = null;
          st.lock = null;
          st.lockMiss = 0;
        }
        return;
      }
      if (fit.structure !== true || fit.used.length < 4) {
        st.lock = null;
        return;
      }
      const marks = learnMarks(null, fit.used, H);
      if (st.lock && sameMarks(st.lock.marks, marks)) {
        st.lock.frames += 1;
        st.lock.marks = learnMarks(st.lock.marks, fit.used, H);
      } else {
        st.lock = { frames: 1, marks };
      }
      if (st.lock.frames >= TUNING.lockFrames) {
        st.learned = st.lock.marks;
        st.lock = null;
        st.lockMiss = 0;
      }
    }

    // The whole pieces of the state waiting to be accepted (at most once per
    // state: the search takes a few milliseconds). On cells only a few
    // pixels across (`coarse`), a faint reading is no evidence of a piece:
    // only the cells read covered are used.
    function wholeFor(info, tiles, coarse) {
      const n = info.n;
      const onSet = new Set();
      const maybe = new Set();
      for (let c = 0; c < n; c += 1) {
        if (st.on[c]) onSet.add(info.keys[c]);
        else if (!coarse && st.p[c] >= TUNING.cellMaybe) maybe.add(info.keys[c]);
      }
      const p = st.p;
      const index = info.index;
      const tileCells = new Set();
      for (const t of tiles) for (const k of t.cells) tileCells.add(k);
      const score = (k) => (tileCells.has(k) ? 1 : p[index.get(k)]);
      const whole = wholePieces(info, onSet, maybe, tiles, score, TUNING.liveSearchMs);
      whole.covered = new Set([...whole.occupied].map((k) => index.get(k)));
      return whole;
    }

    // Do the pieces the camera does not vouch for yet look like cut pieces
    // in this frame: well covered, and nothing of theirs beyond their cells?
    // (tiles are vouched for by their marks)
    function newPiecesLookRight(image, info, H, pieces, covered) {
      for (const p of pieces) {
        if (p.tile != null || st.trusted.has(pieceKey(p))) continue;
        const cells = p.cells.map((k) => info.index.get(k));
        let sum = 0;
        for (const c of cells) sum += st.p[c];
        if (sum < TUNING.trustSupport * cells.length) return false;
        if (!looksLikePiece(image, info, st.holder.scratch, H, cells, covered)) return false;
      }
      return true;
    }

    function hasNewPieces(pieces) {
      return pieces.some((p) => p.tile == null && !st.trusted.has(pieceKey(p)));
    }

    // Accept the pending state (one that whole pieces of the kit explain).
    // Without `trust`, only the pieces the camera vouched for before (and
    // tiles) are kept, piecesComplete is false, and the whole cover waits in
    // `doubt` until its new pieces look right.
    function commit(info, w, trust) {
      st.committedOn.set(st.on);
      st.committed = w.occupied;
      if (trust && !w.coverAmbiguous) {
        st.pieces = w.pieces;
        st.piecesComplete = true;
        st.trusted = new Set(w.pieces.map(pieceKey));
        st.doubt = null;
      } else {
        const kept = w.pieces.filter((p) => p.tile != null || st.trusted.has(pieceKey(p)));
        st.pieces = kept.length ? kept : null;
        st.piecesComplete = false;
        st.trusted = new Set(kept.map(pieceKey));
        // (pieces another set could replace are never vouched for later)
        st.doubt = w.coverAmbiguous ? null : { pieces: w.pieces, covered: w.covered, checks: 0 };
      }
      st.analysis = dep("FenceAnalysis").analyze({ board: info.board, lattice: info.lattice, occupied: st.committed });
      st.pendingKey = null;
      st.pendingWhole = null;
      st.pendingTries = 0;
      st.pendingChecks = 0;
      st.pendingSig = null;
      st.hasCommit = true;
      st.unexplained = new Set();
      st.unknown = null;
      st.ambiguous = [];
    }

    // Accept, without a verdict, a state that no set of the kit's pieces
    // explains once cells of the accepted state are empty in it (a piece of
    // the fence was moved away, turned or lifted): the old verdict no longer
    // holds and none can be given for the new state. Its unexplained cells
    // stay reported while it is in view; the next state that the kit's
    // pieces explain is accepted as usual.
    function commitUnknown(w, unexplained) {
      st.committedOn.set(st.on);
      st.committed = w.occupied;
      st.pieces = null;
      st.piecesComplete = false;
      st.trusted = new Set();
      st.doubt = null;
      st.analysis = null;
      st.pendingKey = null;
      st.pendingWhole = null;
      st.pendingTries = 0;
      st.pendingChecks = 0;
      st.pendingSig = null;
      st.hasCommit = true;
      st.unexplained = unexplained;
      st.unknown = unexplained;
      st.ambiguous = [];
    }

    function process(image, frameOptions) {
      const now = frameOptions && frameOptions.now != null ? frameOptions.now : clock();
      const markers = detector.detect(image);
      const byBoard = cornersByBoard(markers);

      // Which board: the one whose corner marks are seen, sticking to the
      // current one unless another wins clearly for a few frames in a row.
      const prefer = [st.boardId, opts.boardId].filter(Boolean);
      const best = pickBoard(byBoard, prefer);
      // A board is first recognised from two of its corner marks (one mark
      // read with a corrected bit could be chance); once tracked, one is enough.
      let clear = false;
      if (best && best !== st.boardId) {
        const cur = st.boardId ? byBoard.get(st.boardId) : null;
        clear = byBoard.get(best).size >= 2 && (!cur || byBoard.get(best).size > cur.size);
      }
      if (clear) {
        st.switchCount = st.switchTo === best ? st.switchCount + 1 : 1;
        st.switchTo = best;
        if (!st.boardId || st.switchCount >= TUNING.switchFrames) useBoard(best);
      } else {
        // any frame that does not clearly favour that board starts the count again
        st.switchTo = null;
        st.switchCount = 0;
      }
      if (!st.boardId) return result({});
      const info = st.info;
      const byCorner = byBoard.get(st.boardId) || new Map();
      // Each corner mark: when it was last read, how many frames in a row it
      // has not been, and when, after being read without a break for a
      // while, it went out of sight (a glimpse now and then does not count).
      for (const corner of MARK_CORNERS) {
        const missed = st.missing.get(corner);
        if (byCorner.has(corner)) {
          if (missed !== 0) st.readSince.set(corner, now);
          st.seen.set(corner, now);
          st.missing.set(corner, 0);
        } else {
          if (missed === 0) {
            const last = st.seen.get(corner);
            if (last - st.readSince.get(corner) >= TUNING.steadyMs) st.leftAt.set(corner, last);
          }
          st.missing.set(corner, (missed || 0) + 1);
        }
      }
      if (byCorner.size === 0) return result({});

      const fit = locate(image, info, byCorner, st.learned, markers);
      if (!fit) return result({});
      const markerWorld = fit.world;
      const trusted = fit.used.length >= 2;
      const marks = fit.used.map((u) => ({ id: u.marker.id, corner: u.corner, imageCorners: u.marker.corners }));
      let H = fit.H;
      let Hinv = null;
      let reprojError = fit.reprojError;
      if (trusted) {
        if (info.classic) classicLock(fit, H);
        Hinv = invert(H);
        if (!Hinv) return result({});
        st.lastMap = { H, Hinv, corners: new Map(fit.used.map((u) => [u.corner, u.marker.corners])) };
      } else {
        // One mark alone cannot place the board: a map fitted to one small
        // square is off by whole cells at the far side. The map of the last
        // frame read from two marks or more is kept while this mark stays
        // where it was then (the camera has not moved); otherwise this frame
        // has no map, and the board and its state are simply kept.
        const u = fit.used[0];
        const then = st.lastMap && st.lastMap.corners.get(u.corner);
        const tol = TUNING.holdPx * Math.max(1, Math.max(image.width, image.height) / 640);
        let moved = !then;
        let sum = 0;
        for (let k = 0; k < 4 && !moved; k += 1) {
          const d = Math.hypot(u.marker.corners[k].x - then[k].x, u.marker.corners[k].y - then[k].y);
          if (d > tol) moved = true;
          const q = project(st.lastMap.H, u.world[k]);
          sum += (q.x - u.marker.corners[k].x) ** 2 + (q.y - u.marker.corners[k].y) ** 2;
        }
        reprojError = Math.sqrt(sum / 4);
        if (moved) {
          st.pendingKey = null;
          return result({
            markers: marks,
            quality: { markerCount: 1, reprojError: null },
            handsLikely: now - st.lastMotion < TUNING.motionQuiet,
          });
        }
        H = st.lastMap.H;
        Hinv = st.lastMap.Hinv;
      }

      const anchors = paperAnchors(info, markerWorld);
      const scores = measureCells(image, info, H, anchors, st.holder);

      // Classic tiles: their cells are covered. A tile read in a recent frame
      // keeps its cells while its cells still look covered (its small mark is
      // not read in every frame).
      const tiles = [];
      if (info.classic) {
        const index = info.index;
        for (const m of markers) {
          if (!TILE_CELLS[m.id]) continue;
          const tile = tileFromWorld(m.id, m.corners.map((p) => project(Hinv, p)), info.board);
          if (!tile) continue;
          tile.imageCorners = m.corners;
          st.tiles.set(m.id, { tile, lastSeen: now });
        }
        for (const [id, mem] of st.tiles) {
          const idx = mem.tile.cells.map((k) => index.get(k));
          let sum = 0;
          let cnt = 0;
          for (const i of idx) {
            if (!Number.isNaN(scores[i])) {
              sum += scores[i];
              cnt += 1;
            }
          }
          const seenNow = mem.lastSeen === now;
          const gone = cnt && sum / cnt < TUNING.cellMaybe;
          if (!seenNow && (now - mem.lastSeen > TUNING.tileMemory || gone)) {
            st.tiles.delete(id);
            // (a tile only forgotten, its cells still covered, is no movement)
            if (!gone) for (const i of idx) st.last[i] = NaN;
            continue;
          }
          tiles.push(mem.tile);
          for (const i of idx) scores[i] = 1;
        }
      }

      // Smoothing, movement and hysteresis.
      const n = info.n;
      const dt = st.lastTime == null ? Infinity : Math.max(1, now - st.lastTime);
      const alpha = 1 - Math.exp(-dt / TUNING.emaTau);
      const jumped = st.jumped;
      const jumps = [];
      const cells = new Map();
      const raw = new Set();
      for (let c = 0; c < n; c += 1) {
        const s = scores[c];
        const key = info.keys[c];
        if (Number.isNaN(s)) {
          cells.set(key, { score: null, p: st.p[c] });
          continue;
        }
        if (s >= TUNING.cellOn) raw.add(key);
        if (!Number.isNaN(st.last[c]) && Math.abs(s - st.last[c]) > TUNING.motionJump) {
          jumped[c] = 1;
          jumps.push(c);
        }
        st.last[c] = s;
        if (trusted) {
          st.p[c] = st.lastTime == null ? s : st.p[c] + alpha * (s - st.p[c]);
          if (st.on[c]) {
            if (st.p[c] < TUNING.holdOff) st.on[c] = 0;
          } else if (st.p[c] >= TUNING.holdOn) {
            st.on[c] = 1;
          }
        }
        cells.set(key, { score: s, p: st.p[c] });
      }
      if (trusted) st.lastTime = now;
      // Movement: the readings of two cells side by side jumped in this
      // frame. (One cell alone is noise; a share of the whole board would
      // miss something as small as a fingertip arriving.)
      let motion = false;
      for (let i = 0; i < jumps.length && !motion; i += 1) {
        const c = jumps[i];
        for (let k = info.adjStart[c]; k < info.adjStart[c + 1]; k += 1) {
          if (jumped[info.adj[k]]) {
            motion = true;
            break;
          }
        }
      }
      for (const c of jumps) jumped[c] = 0;
      if (motion) st.lastMotion = now;

      // A corner mark read before that should be in view, but has not been
      // read for a few frames in a row: something may cover it. One missed
      // read is not enough (blur), and a mark left unread much longer
      // (glare, a spare piece on it, a poor print) is left out, so the
      // board keeps settling from its other marks.
      let covered = false;
      let coveredAt = -Infinity; // when the latest covered mark went out of sight
      for (const corner of MARK_CORNERS) {
        if (byCorner.has(corner) || !markerWorld[corner]) continue;
        const last = st.seen.get(corner);
        if (last === undefined) continue;
        if (now - last > TUNING.forgetMs) {
          st.seen.delete(corner);
          continue;
        }
        if (st.missing.get(corner) < TUNING.coverFrames || now - last < TUNING.coverMs) continue;
        const q = markerWorld[corner].map((p) => project(H, p));
        if (isInside(image, q, 2)) {
          covered = true;
          const left = st.leftAt.get(corner);
          if (left !== undefined) coveredAt = Math.max(coveredAt, left);
        }
      }
      // Hands: something moved over the board just now. While a mark is
      // covered, that moment lasts longer, counted from the last movement or
      // from when the mark, steadily read until then, went out of sight (a
      // hand coming to rest on it).
      const moment = now - Math.max(st.lastMotion, coveredAt);
      const handsLikely = now - st.lastMotion < TUNING.motionQuiet || (covered && moment < TUNING.handsMotionMs);

      // Accept a new state once it has held still long enough: the first one
      // and a few cells taken away soon, new covered cells a little later.
      // The new state must also be made of whole pieces of the kit, and its
      // new pieces must look like cut pieces (looksLikePiece) in frames in a
      // row. Whole pieces that do not look cut (a fingertip or a hand resting
      // on a piece's cells) are accepted only once they have not changed for
      // `doubtMs`, and then without the pieces the camera cannot vouch for
      // (piecesComplete false), so nothing of them is carried on screen. The
      // first state has nothing to keep instead: it is accepted at once, with
      // the same caution about its pieces. A state that no set of the kit's
      // pieces explains (a pen, a scrap, a hand, which may also hide pieces
      // or be read as paper) is never accepted: its cells are reported as
      // `unexplained` and the last state accepted stays.
      let diff = 0;
      let added = 0;
      for (let c = 0; c < n; c += 1) {
        if (st.on[c] === st.committedOn[c]) continue;
        diff += 1;
        if (st.on[c]) added += 1;
      }
      let changed = false;
      let doubtful = false;
      if (!trusted || handsLikely) {
        st.pendingKey = null;
      } else if (diff === 0) {
        st.pendingKey = null;
        st.unexplained = st.unknown || new Set();
        st.ambiguous = [];
        if (!st.hasCommit) {
          st.hasCommit = true;
          st.pieces = [];
          st.piecesComplete = true;
          changed = true;
        } else if (st.doubt) {
          // pieces accepted in doubt are vouched for once they look right
          // (for instance once a piece has been put straight)
          const d = st.doubt;
          d.checks = newPiecesLookRight(image, info, H, d.pieces, d.covered) ? d.checks + 1 : 0;
          if (d.checks >= TUNING.pieceChecks) {
            st.pieces = d.pieces;
            st.piecesComplete = true;
            st.trusted = new Set(d.pieces.map(pieceKey));
            st.doubt = null;
            changed = true;
          }
        }
      } else {
        const key = onKey(st.on);
        if (key !== st.pendingKey) {
          st.pendingKey = key;
          st.pendingSince = now;
          st.pendingWhole = null;
          st.pendingTries = 0;
          st.pendingChecks = 0;
          st.pendingSig = null;
        } else {
          const maxOrder = Math.max(...pieceTypesFor(info).map((t) => t.cells.length));
          const large = diff > 2 * maxOrder + 2;
          const wait = !st.hasCommit ? TUNING.settleSmall : added > 0 || large ? TUNING.settleLarge : TUNING.settleSmall;
          // A coloured kit is read by its colours, in every frame of the
          // wait (a few milliseconds): the same pieces in `pieceChecks`
          // frames in a row are accepted, vouched for by their colours; the
          // same pieces as the state accepted leave it as it is (the cells
          // read only flickered); pieces that could lie on two places, or
          // colour no piece explains, are never accepted. A reading the cells
          // read contradict (coverAgrees), or one whose doubt the cells read
          // settle (cellsSettle), gives way to the cells read when they make
          // whole pieces of the kit.
          const level = (c) => (Number.isNaN(scores[c]) ? null : st.p[c]);
          let cw = now - st.pendingSince >= wait ? colourWhole(image, info, st.holder.scratch, H) : null;
          if (cw && (cw.complete ? !coverAgrees(info, cw.occupied, level) : cellsSettle(info, cw, level))) {
            // (when they make whole pieces of the kit)
            if (!st.pendingWhole) {
              st.pendingWhole = wholeFor(info, tiles, cellPixels(info, H) < TUNING.faintCellPx);
              st.pendingTries += 1;
            }
            if (st.pendingWhole.complete) cw = null;
          }
          if (cw) {
            const sig = cw.complete ? cw.pieces.map(pieceKey).sort().join("/") : null;
            st.pendingChecks = sig === null ? 0 : sig === st.pendingSig ? st.pendingChecks + 1 : 1;
            st.pendingSig = sig;
            // (cells of accepted pieces still lying in place are not the
            // unexplained part: what was moved or added is)
            // (the cells read, as they are, when the colours explain them not)
            const onCells = new Set();
            if (!cw.complete) for (let c = 0; c < n; c += 1) if (st.on[c]) onCells.add(info.keys[c]);
            if (cw.complete) st.unexplained = cw.unexplained;
            else {
              const still = new Set();
              for (const p of st.pieces || []) if (p.cells.every((k) => onCells.has(k))) for (const k of p.cells) still.add(k);
              st.unexplained = new Set([...cw.unexplained].filter((k) => !still.has(k)));
            }
            st.ambiguous = cw.ambiguous;
            const same = sig !== null && st.piecesComplete && st.pieces && st.pieces.map(pieceKey).sort().join("/") === sig;
            if (same) {
              st.committedOn.set(st.on);
              st.pendingKey = null;
              st.pendingSig = null;
              st.pendingChecks = 0;
              diff = 0;
            } else if (sig !== null && st.pendingChecks >= TUNING.pieceChecks) {
              commit(info, cw, true);
              changed = true;
            } else if (sig === null && st.hasCommit && diff > added) {
              // cells of the accepted state are empty now: its verdict is gone
              commitUnknown({ occupied: onCells }, st.unexplained);
              changed = true;
            } else {
              doubtful = sig === null;
            }
          } else if (now - st.pendingSince >= wait) {
            // (a search that ran out of time is made again on the next
            // frames, a few times: the first ones on a board also fill the
            // tables the later ones use)
            if (!st.pendingWhole || (st.pendingWhole.late && st.pendingTries < TUNING.searchTries)) {
              st.pendingWhole = wholeFor(info, tiles, cellPixels(info, H) < TUNING.faintCellPx);
              st.pendingTries += 1;
            }
            const w = st.pendingWhole;
            // (the cells a state leaves unexplained are reported until a
            // state is accepted or the view is back to the accepted one, so
            // they do not blink while the cells read flicker)
            // (cells of accepted pieces still lying in place are not the
            // unexplained part: what was moved or added is)
            if (w.complete) st.unexplained = new Set();
            else {
              const still = new Set();
              for (const p of st.pieces || []) if (p.cells.every((k) => w.occupied.has(k))) for (const k of p.cells) still.add(k);
              st.unexplained = new Set([...w.unexplained].filter((k) => !still.has(k)));
            }
            if (w.complete) {
              const fresh = hasNewPieces(w.pieces);
              const looks = !fresh || newPiecesLookRight(image, info, H, w.pieces, w.covered);
              st.pendingChecks = looks ? st.pendingChecks + 1 : 0;
              const trust = looks && (!fresh || st.pendingChecks >= TUNING.pieceChecks);
              if (trust || (!st.hasCommit && !looks) || now - st.pendingSince >= TUNING.doubtMs) {
                commit(info, w, trust);
                changed = true;
              } else {
                doubtful = !looks;
              }
            } else if (st.hasCommit && diff > added) {
              // cells of the accepted state are empty now: its verdict is gone
              commitUnknown(w, st.unexplained);
              changed = true;
            }
          }
        }
      }

      return result({
        markers: marks,
        tiles,
        H,
        Hinv,
        quality: { markerCount: fit.used.length, reprojError },
        cells,
        raw,
        stable: trusted && !handsLikely && diff === 0,
        handsLikely,
        fresh: trusted,
        changed,
        doubtful: doubtful || st.unexplained.size > 0,
      });
    }

    return {
      process,
      reset,
      get boardId() {
        return st.boardId;
      },
    };
  }

  function onKey(on) {
    let s = "";
    for (let i = 0; i < on.length; i += 1) if (on[i]) s += i + ",";
    return s;
  }

  // The same places for the marks in two measurements, within a fraction of a
  // cell (a grid locked one cell off moves them by a whole cell).
  function sameMarks(a, b) {
    for (const corner of MARK_CORNERS) {
      if (!a[corner] || !b[corner]) return false;
      for (let k = 0; k < 4; k += 1) {
        if (Math.hypot(a[corner][k].x - b[corner][k].x, a[corner][k].y - b[corner][k].y) > 0.3) return false;
      }
    }
    return true;
  }

  // Classic board: remember where its marks sit in world coordinates.
  function learnMarks(prev, used, H) {
    const Hinv = invert(H);
    if (!Hinv) return prev;
    const next = prev ? Object.assign({}, prev) : {};
    for (const u of used) {
      const w = u.marker.corners.map((p) => project(Hinv, p));
      const old = prev && prev[u.corner];
      next[u.corner] = old ? old.map((p, k) => ({ x: p.x + 0.3 * (w[k].x - p.x), y: p.y + 0.3 * (w[k].y - p.y) })) : w;
    }
    return next;
  }

  // ---------------------------------------------------------------------------
  // One careful look at a still image

  function mergeScales(list) {
    // same id found at several scales: keep the detection from the finest one
    const out = [];
    for (const m of list.sort((a, b) => b.scale - a.scale)) {
      const c = quadCenter(m.corners);
      const side = Math.sqrt(quadArea(m.corners));
      if (out.some((o) => o.id === m.id && Math.hypot(quadCenter(o.corners).x - c.x, quadCenter(o.corners).y - c.y) < side * 0.5)) continue;
      out.push(m);
    }
    return out;
  }

  // Resample the board area into an upright image (ppu pixels per cell).
  function rectify(img, H, x0, y0, x1, y1, ppu) {
    const w = Math.round((x1 - x0) * ppu);
    const h = Math.round((y1 - y0) * ppu);
    const data = new Uint8ClampedArray(w * h * 4);
    const d = img.data;
    const W = img.width;
    const Hh = img.height;
    const px = [0, 0, 0];
    for (let j = 0; j < h; j += 1) {
      const Y = y0 + (j + 0.5) / ppu;
      for (let i = 0; i < w; i += 1) {
        const X = x0 + (i + 0.5) / ppu;
        const iw = H[6] * X + H[7] * Y + H[8];
        let x = (H[0] * X + H[1] * Y + H[2]) / iw;
        let y = (H[3] * X + H[4] * Y + H[5]) / iw;
        const o = (j * w + i) * 4;
        data[o + 3] = 255;
        if (!(x >= 0 && y >= 0 && x <= W - 1.001 && y <= Hh - 1.001)) {
          data[o] = data[o + 1] = data[o + 2] = 255;
          continue;
        }
        readRGB(d, W, Hh, x, y, px, 0);
        data[o] = px[0];
        data[o + 1] = px[1];
        data[o + 2] = px[2];
      }
    }
    return { width: w, height: h, data };
  }

  /* snapshot(image, { boardId }) -> the same fields as a tracker frame, from
   * one image at full resolution (marks read at several sizes; for the
   * classic kit every tile mark is read on an upright copy of the board).
   * `pieces` are placements for the digital board (see reconstruct), null
   * when the covered cells are not whole pieces; for the classic kit they
   * hold the tiles read even when the other cells are not whole pieces
   * (`piecesComplete` false). A piece no tile mark vouches for must also
   * look like a cut piece (see looksLikePiece), or it is left out and
   * `piecesComplete` is false. When no set of the kit's pieces explains the
   * covered cells, `analysis` is null (no verdict: the page asks for another
   * photo), `occupied` holds the cells as they were read and `unexplained`
   * those of them no tile explains; otherwise `unexplained` is empty. A kit
   * printed in colour is read by its colours (see colourPieces): `pieces`
   * are the pieces snapped to the cells they lie nearest; with a piece that
   * could lie on two places (listed in `ambiguous`, as for a tracker) or
   * colour no piece explains, there is no verdict either, `pieces` is null
   * and `unexplained` holds those cells. */
  function snapshot(image, options) {
    const opts = options || {};
    const stillDetector = createDetector(); // its buffers go with it once the photo is read
    // Marks are read at several sizes: large for the small tile marks, small
    // when the photo is blurred (the detector looks at edges a few pixels wide).
    const L = Math.max(image.width, image.height);
    let found = [];
    let work = null;
    const done = [];
    const pass = (target) => {
      const s = Math.min(1, target / L);
      if (done.some((x) => Math.abs(x - s) < 0.05)) return;
      done.push(s);
      const img = s < 1 ? downscale(image, s) : image;
      if (!work) work = { img, s };
      for (const m of stillDetector.detect(img)) {
        found.push({ id: m.id, hamming: m.hamming, scale: s, corners: m.corners.map((p) => ({ x: p.x / s, y: p.y / s })) });
      }
    };
    const enough = () => {
      const v = cornersByBoard(mergeScales(found.slice()));
      for (const byCorner of v.values()) if (byCorner.size === 4) return true;
      return false;
    };
    pass(1920);
    pass(1280);
    if (!enough()) pass(800);
    if (!enough()) pass(560);
    found = mergeScales(found);

    const byBoard = cornersByBoard(found);
    for (const [id, byCorner] of byBoard) if (byCorner.size < 2) byBoard.delete(id);
    const boardId = pickBoard(byBoard, [opts.boardId].filter(Boolean));
    const base = {
      boardId: boardId || null,
      geometry: null,
      markers: [],
      tiles: [],
      H: null,
      Hinv: null,
      quality: { markerCount: 0, reprojError: null },
      cells: new Map(),
      occupied: new Set(),
      raw: new Set(),
      analysis: null,
      stable: false,
      handsLikely: false,
      fresh: false,
      changed: false,
      pieces: null,
      unexplained: new Set(),
      ambiguous: [],
    };
    if (!boardId) return base;
    const info = boardInfo(boardId);
    base.geometry = info.geometry;
    base.analysis = emptyAnalysis(info);
    const byCorner = new Map();
    for (const [corner, m] of byBoard.get(boardId)) {
      byCorner.set(corner, Object.assign({}, m, { corners: m.corners.map((p) => ({ x: p.x * work.s, y: p.y * work.s })) }));
    }
    // locate in the working copy, then express the map in the input's pixels
    const inWork = (m) => ({ id: m.id, corners: m.corners.map((p) => ({ x: p.x * work.s, y: p.y * work.s })) });
    const fit = locate(work.img, info, byCorner, null, info.classic ? found.filter((m) => TILE_CELLS[m.id]).map(inWork) : null);
    if (!fit) return base;
    const H = scaleH(fit.H, 1 / work.s);
    fit.reprojError /= work.s;
    fit.used.forEach((u) => {
      u.marker = byBoard.get(boardId).get(u.corner);
    });
    const markerWorld = info.classic ? learnMarks(null, fit.used, H) : info.nominal;
    const Hinv = invert(H);
    if (!Hinv) return base;
    // A corner mark that should be in the photo but was not read: something covers it.
    let covered = false;
    for (const corner of ["tl", "tr", "br", "bl"]) {
      if (byCorner.has(corner)) continue;
      const q = (markerWorld[corner] || info.nominal[corner]).map((p) => project(H, p));
      if (isInside(image, q, 2)) covered = true;
    }

    const holder = {};
    const Hw = scaleH(H, work.s);
    const scores = measureCells(work.img, info, Hw, paperAnchors(info, markerWorld), holder);

    const tiles = [];
    const tileCells = new Set();
    if (info.classic) {
      // Tiles from the image passes, then from an upright copy of the board
      // where every tile mark is square and large.
      const byId = new Map();
      for (const m of found) {
        const t = tileFromWorld(m.id, m.corners.map((p) => project(Hinv, p)), info.board);
        if (t) {
          t.imageCorners = m.corners;
          byId.set(m.id, t);
        }
      }
      const size = info.geometry.def.spec.size;
      const ppu = 48;
      const r0 = -1.5;
      const r1 = size + 0.5;
      const rect = rectify(image, H, r0, r0, r1, r1, ppu);
      for (const m of stillDetector.detect(rect)) {
        if (!TILE_CELLS[m.id]) continue;
        const wc = m.corners.map((p) => ({ x: r0 + (p.x + 0.5) / ppu, y: r0 + (p.y + 0.5) / ppu }));
        const t = tileFromWorld(m.id, wc, info.board);
        if (!t) continue;
        t.imageCorners = wc.map((p) => project(H, p));
        byId.set(m.id, t);
      }
      for (const t of [...byId.values()].sort((a, b) => a.id - b.id)) {
        tiles.push(t);
        for (const k of t.cells) tileCells.add(k);
      }
    }

    const cells = new Map();
    const raw = new Set();
    const maybe = new Set();
    // (cells only a few pixels across: a faint reading completes no piece)
    const coarse = cellPixels(info, Hw) < TUNING.faintCellPx;
    info.keys.forEach((key, c) => {
      const s = scores[c];
      const tile = tileCells.has(key);
      cells.set(key, { score: Number.isNaN(s) ? null : s, p: tile ? 1 : Number.isNaN(s) ? 0 : s });
      if (tile || s >= TUNING.cellOn) raw.add(key);
      else if (!coarse && s >= TUNING.cellMaybe) maybe.add(key);
    });

    // Pieces for the digital board (pale corners of pieces recovered, colour
    // spilled next to a piece left out).
    const score = (k) => {
      if (tileCells.has(k)) return 1;
      const s = scores[info.index.get(k)];
      return Number.isNaN(s) ? 0 : s;
    };
    let cellsWhole = null;
    const wholeOfCells = () => {
      if (!cellsWhole) {
        cellsWhole = wholePieces(info, raw, maybe, tiles, score, TUNING.photoSearchMs);
        // (once more when the search ran out of time)
        if (cellsWhole.late) cellsWhole = wholePieces(info, raw, maybe, tiles, score, TUNING.photoSearchMs);
      }
      return cellsWhole;
    };

    // A coloured kit: the pieces read by their colours (see colourPieces),
    // unless the cells read contradict them or settle their doubt, and make
    // whole pieces of the kit.
    const level = (c) => (Number.isNaN(scores[c]) ? null : scores[c]);
    let cw = colourWhole(work.img, info, holder.scratch, Hw);
    if (cw && (cw.complete ? !coverAgrees(info, cw.occupied, level) : cellsSettle(info, cw, level)) && wholeOfCells().complete) cw = null;
    if (cw) {
      return Object.assign(base, {
        markers: fit.used.map((u) => ({ id: u.marker.id, corner: u.corner, imageCorners: u.marker.corners })),
        tiles,
        H,
        Hinv,
        quality: { markerCount: fit.used.length, reprojError: fit.reprojError },
        cells,
        occupied: cw.complete ? cw.occupied : raw,
        raw,
        analysis: cw.complete ? dep("FenceAnalysis").analyze({ board: info.board, lattice: info.lattice, occupied: cw.occupied }) : null,
        stable: !covered,
        handsLikely: covered,
        fresh: true,
        changed: true,
        pieces: cw.complete ? cw.pieces : null,
        piecesComplete: cw.complete,
        unexplained: cw.unexplained,
        ambiguous: cw.ambiguous,
      });
    }

    // The pieces read from the cells.
    const whole = wholeOfCells();
    const occupied = whole.occupied;
    let pieces = whole.pieces;
    // (when another set of pieces covers the same cells, the pieces are not
    // known, only the cells)
    let piecesComplete = whole.complete && !whole.coverAmbiguous;
    // Pieces no tile mark vouches for must look like cut pieces: a fingertip
    // or a pen in the photo is never carried on screen as a piece.
    if (whole.complete) {
      const covered = new Set([...occupied].map((k) => info.index.get(k)));
      const looks = (p) => p.cells.reduce((sum, k) => sum + score(k), 0) >= TUNING.trustSupport * p.cells.length &&
        looksLikePiece(work.img, info, holder.scratch, Hw, p.cells.map((k) => info.index.get(k)), covered);
      const doubted = pieces.filter((p) => p.tile == null && !looks(p));
      if (doubted.length) {
        piecesComplete = false;
        pieces = pieces.filter((p) => !doubted.includes(p));
        if (!pieces.length) pieces = null;
      }
    }
    // (cells no set of the kit's pieces explains are never judged)
    const analysis = whole.complete ? dep("FenceAnalysis").analyze({ board: info.board, lattice: info.lattice, occupied }) : null;

    return Object.assign(base, {
      markers: fit.used.map((u) => ({ id: u.marker.id, corner: u.corner, imageCorners: u.marker.corners })),
      tiles,
      H,
      Hinv,
      quality: { markerCount: fit.used.length, reprojError: fit.reprojError },
      cells,
      occupied,
      raw,
      analysis,
      stable: !covered,
      handsLikely: covered,
      fresh: true,
      changed: true,
      pieces,
      piecesComplete,
      unexplained: whole.unexplained,
    });
  }

  return {
    createDetector,
    homography,
    project,
    invert,
    prepare,
    createTracker,
    snapshot,
    reconstruct,
    inkColours,
    TILE_CELLS,
  };
});
