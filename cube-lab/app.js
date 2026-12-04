/* Cube lab: build a wall of polycubes in space and watch what it shuts in.
 *
 * Two steps, the 8 tetracubes and the 29 pentacubes, and two ways to play
 * each: explore (shut in as much as you can; with the pentacubes, also open
 * the walls of walls.js, spread them, cut them open, take them apart) and
 * wrap the room (a room is given; build a wall that shuts it in; rooms.js).
 *
 * The space is a grid of cells [x, y, z], y up. Every placed piece is a list
 * of cells; all cubes are drawn by one instanced mesh, the shut-in room by
 * another, and the picture is drawn again only when something changed. The
 * room is recomputed after every change (geometry.js). Emptiness leaks
 * through faces, edges and corners (26 neighbours, the default);
 * ?conn=6 lets it leak through faces only, for comparison.
 *
 * A piece of the tray is "in hand" until it is placed: it shows at once,
 * see-through, in the middle of the floor; a mouse or the arrow keys move it
 * to where it would go; a click or tap on the floor or a face puts it there,
 * a tap on the piece itself puts it down where it is shown, when it fits (red
 * when it does not).
 * A placed piece is "selected" by a tap on it or on its chip: turn and tip
 * rotate it where it stands, the pad (in the tray's place), the arrow keys
 * and a drag move it, put back returns it to the tray; refused moves flash
 * red. A tap on empty floor lets go. Dragging elsewhere turns the view;
 * pinch or wheel zooms, never closer than the build allows.
 * Keys: arrows and PageUp/PageDown move, Enter places (and selects), Delete
 * puts back, R turns, T tips, Q/E turn the view, +/- zoom, [ and ] choose a
 * piece, L changes the look of the pieces (solid, shrunk a little, see-through,
 * both), Escape lets go, Ctrl+Z undoes. */
(function () {
  "use strict";
  var G = window.CubeGeometry, THREE = window.THREE, WALLS = window.CUBE_WALLS || [], ROOMS = window.CUBE_ROOMS || [];
  var t = function (k, v) { return window.i18n ? window.i18n.t(k, v) : k; };
  var $ = function (id) { return document.getElementById(id); };
  var reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  var CONN = /[?&]conn=6\b/.test(location.search) ? 6 : 26;
  // The steps are the cubes of a piece. The first two are for building with the pieces of the tray; the others (hexacubes: 166 pieces, heptacubes: 1023) are for looking at their wall
  // (view: no print, no rooms to wrap). The hexacubes keep a tray (list: the list of all 166, which also picks each piece of the wall); the heptacubes have none.
  // Either way what is on the screen is a wall built with the pieces that can be seen.
  var MODES = { tetra: { n: 4, space: 9 }, penta: { n: 5, space: 12 }, hexa: { n: 6, space: 12, view: true, list: true }, hepta: { n: 7, space: 12, view: true } };
  function hasTray(m) { return !MODES[m].view || !!MODES[m].list; }

  // Piece hues skip the gold band, which belongs to the room.
  function hueOf(i, n) { return (80 + (i / n) * 315) % 360; }

  // The flat pieces are polyominoes and have names (the 5 tetrominoes, the 12 pentominoes; a flat hexacube is only "flat"). The others are told apart
  // by their mirror image: a 3D piece is its own mirror image, or it has a twin.
  var POLYOMINOES = {
    4: { I: [[0, 0], [1, 0], [2, 0], [3, 0]], O: [[0, 0], [1, 0], [0, 1], [1, 1]], T: [[0, 0], [1, 0], [2, 0], [1, 1]], L: [[0, 0], [0, 1], [0, 2], [1, 0]], S: [[0, 0], [1, 0], [1, 1], [2, 1]] },
    5: {
      F: [[1, 0], [2, 0], [0, 1], [1, 1], [1, 2]], I: [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]], L: [[0, 0], [0, 1], [0, 2], [0, 3], [1, 0]],
      N: [[0, 0], [1, 0], [1, 1], [2, 1], [3, 1]], P: [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2]], T: [[0, 0], [1, 0], [2, 0], [1, 1], [1, 2]],
      U: [[0, 0], [2, 0], [0, 1], [1, 1], [2, 1]], V: [[0, 0], [0, 1], [0, 2], [1, 0], [2, 0]], W: [[0, 0], [0, 1], [1, 1], [1, 2], [2, 2]],
      X: [[1, 0], [0, 1], [1, 1], [2, 1], [1, 2]], Y: [[0, 0], [1, 0], [2, 0], [3, 0], [1, 1]], Z: [[0, 0], [1, 0], [1, 1], [1, 2], [2, 2]]
    }
  };
  // A planar piece as one string, the same under the 8 turns and flips of the plane.
  function form2D(cells) {
    var best = null;
    for (var k = 0; k < 8; k++) {
      var pts = cells.map(function (c) {
        var x = k & 1 ? -c[0] : c[0], y = c[1];
        for (var r = 0; r < k >> 1; r++) { var u = x; x = -y; y = u; }
        return [x, y];
      });
      var mx = Math.min.apply(null, pts.map(function (p) { return p[0]; })), my = Math.min.apply(null, pts.map(function (p) { return p[1]; }));
      var s = pts.map(function (p) { return (p[0] - mx) + "," + (p[1] - my); }).sort().join(";");
      if (best === null || s < best) best = s;
    }
    return best;
  }
  var POLY_NAMES = {};
  Object.keys(POLYOMINOES).forEach(function (n) {
    POLY_NAMES[n] = {};
    Object.keys(POLYOMINOES[n]).forEach(function (name) { POLY_NAMES[n][form2D(POLYOMINOES[n][name])] = name; });
  });
  // sh.cls: "flat", "sym" (3D, its own mirror image) or "twin" (3D, with a mirror twin); sh.name: the polyomino's letter, when it has one.
  function classify(sh) {
    var axis = -1;
    for (var a = 0; a < 3 && axis < 0; a++) if (sh.cells.every(function (c) { return c[a] === sh.cells[0][a]; })) axis = a;
    sh.name = null;
    if (axis >= 0) {
      var named = POLY_NAMES[sh.cells.length];
      if (named) sh.name = named[form2D(sh.cells.map(function (c) { return c.filter(function (v, i) { return i !== axis; }); }))] || null;
    }
    sh.cls = axis >= 0 ? "flat" : sh.mirror == null ? "sym" : "twin";
  }
  // The class in words: the colour of a frame is never the only cue. The screen reader gets it with the piece's number (classText), the bubble without (classTip).
  function classText(sh) {
    if (sh.cls === "flat") return sh.name ? t(sh.cells.length === 4 ? "cu.cls.flatT" : "cu.cls.flatP", { x: sh.name }) : t("cu.cls.flat");
    return sh.cls === "sym" ? t("cu.cls.sym") : t("cu.cls.twin", { m: sh.mirror + 1 });
  }
  function classTip(sh) {
    var w = sh.cls === "twin" ? t("cu.cls.twinTip") : classText(sh);
    return w.charAt(0).toUpperCase() + w.slice(1);
  }

  // ---------- state ----------
  var mode = "tetra", play = "explore";
  var boards = {}; // per step and way: { pieces: [{ shape, cells, hue }], hand, orient, sel, undo: [], space, room, opened }
  var shapes = {}; // per step: the n-cubes, each with its 24-orientation list
  Object.keys(MODES).forEach(function (m) {
    var list = hasTray(m) ? G.polycubes(MODES[m].n) : [];
    shapes[m] = list.map(function (cells, i) {
      return { index: i, cells: cells, canon: G.canon(cells), orients: G.orientations(cells), hue: hueOf(i, list.length), mirror: null };
    });
    // A piece that is not its own mirror image names its twin (the list of the pieces says it).
    var byName = {};
    shapes[m].forEach(function (sh) { byName[sh.canon] = sh.index; });
    shapes[m].forEach(function (sh) { var q = byName[G.canon(G.mirror(sh.cells))]; sh.mirror = q === sh.index ? null : q; });
    shapes[m].forEach(classify);
    ["explore", "wrap"].forEach(function (w) {
      boards[m + "/" + w] = { pieces: [], hand: null, orient: 0, sel: null, undo: [], space: MODES[m].space, room: null };
    });
  });
  function board() { return boards[mode + "/" + play]; }

  var spread = 0, cut = Infinity;
  // How the pieces are drawn. Bit 0: each piece shrunk a little, so that it stands apart from its neighbours (a cube keeps its face flush with a cube of
  // its own piece, so a piece stays one block). Bit 1: see-through (the faces faint, the border of every face bright, the room shows through).
  var look = 0;
  var INSET = 0.12; // a free face of a shrunk piece sits this far inside its cell
  var cursor = null; // where the piece in hand would go (mouse or keys)
  var busy = false; // a wall is being assembled, or a win is being shown
  var cast = 0, castGoal = 0; // 0 the wall, 1 the room alone
  var opened = null; // the wall of walls.js on screen, if any
  var solved = false;
  var foundTetra = false; // a room was shut in by hand with the tetracubes

  // Rooms already wrapped, remembered in this browser only.
  var solvedRooms = {};
  try { solvedRooms = JSON.parse(localStorage.getItem("fc-cube-rooms") || "{}") || {}; } catch (e) { solvedRooms = {}; }
  function rememberSolved(id) {
    solvedRooms[id] = true;
    try { localStorage.setItem("fc-cube-rooms", JSON.stringify(solvedRooms)); } catch (e) { /* private window */ }
  }
  // The ladder: the pentacube rooms from the smallest, then the tetracube
  // room, the hard one.
  var LADDER = ROOMS.filter(function (r) { return r.step === "penta"; }).concat(ROOMS.filter(function (r) { return r.step === "tetra"; }));

  // ---------- three.js scene ----------
  var canvas = $("space");
  var renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(38, 1, 0.1, 500);
  scene.add(new THREE.HemisphereLight(0xcfe9ff, 0x1a1020, 0.95));
  var sun = new THREE.DirectionalLight(0xffffff, 0.75);
  sun.position.set(0.6, 1, 0.35);
  scene.add(sun);
  var fill = new THREE.DirectionalLight(0x9fd8ff, 0.25);
  fill.position.set(-0.7, 0.3, -0.6);
  scene.add(fill);
  var world = new THREE.Group();
  scene.add(world);

  var CUBE = 0.9;
  var boxGeo = new THREE.BoxGeometry(CUBE, CUBE, CUBE);
  var edgeGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(0.97, 0.97, 0.97));
  var shellGeo = new THREE.BoxGeometry(1.06, 1.06, 1.06);
  var roomGeo = new THREE.BoxGeometry(0.62, 0.62, 0.62), roomCoreGeo = new THREE.BoxGeometry(0.4, 0.4, 0.4);
  var cubeMat = new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.05 });
  // See-through: the same material, its faces made faint and the border of every face kept bright (one uniform, no second mesh to build for 7161 cubes).
  var seeUniform = { value: 0 };
  cubeMat.onBeforeCompile = function (shader) {
    shader.uniforms.uSee = seeUniform;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vEdgeUv;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvEdgeUv = uv;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vEdgeUv;\nuniform float uSee;")
      .replace("#include <alphamap_fragment>", "#include <alphamap_fragment>\n" +
        "float edgeD = min(min(vEdgeUv.x, 1.0 - vEdgeUv.x), min(vEdgeUv.y, 1.0 - vEdgeUv.y));\n" +
        "float edgeK = 1.0 - smoothstep(0.03, 0.10, edgeD);\n" +
        "diffuseColor.a *= mix(1.0, mix(0.06, 0.95, edgeK), uSee);\n" +
        "diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), 0.3 * edgeK * uSee);");
  };
  // The thumbnails of the walls are drawn once, always solid: their own material.
  var thumbMat = new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.05 });
  // The room: white-gold light, a colour no piece wears.
  var roomMat = new THREE.MeshBasicMaterial({ color: 0xffcf5a, transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending });
  var roomCoreMat = new THREE.MeshBasicMaterial({ color: 0xfff3cf, transparent: true, opacity: 0.2, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending });
  var ghostBad = new THREE.MeshBasicMaterial({ color: 0xff5f8f, transparent: true, opacity: 0.45, depthWrite: false });
  var castMat = new THREE.MeshStandardMaterial({ color: 0xffd36e, emissive: 0x6b4a08, roughness: 0.35, metalness: 0.15, transparent: true, opacity: 1 });
  var solidMat = new THREE.MeshStandardMaterial({ color: 0xffd36e, emissive: 0x6b4a08, roughness: 0.35, metalness: 0.15 });
  var targetMat = new THREE.MeshBasicMaterial({ color: 0xffd36e, transparent: true, opacity: 0.28, depthWrite: false });
  var targetEdge = new THREE.LineBasicMaterial({ color: 0xffd36e, transparent: true, opacity: 0.9 });
  // The selected piece keeps its colour, ringed in the cyan of "chosen".
  var selLine = new THREE.LineBasicMaterial({ color: 0x8ff4ff, transparent: true, opacity: 0.95, depthTest: false });
  var selGlow = new THREE.MeshBasicMaterial({ color: 0x00d1ff, transparent: true, opacity: 0.22, side: THREE.BackSide, depthWrite: false });

  var cubes = null, room = null, roomCore = null, castMesh = null, target = null, ghost = null, outline = null, flash = null, burst = null, floor = null, grid = null;
  var instancePiece = [], instanceCell = [];
  var dummy = new THREE.Object3D();
  var colorTmp = new THREE.Color();

  function pieceColor(p, out) {
    var s = shapes[mode][p.shape];
    var hue = p.hue != null ? p.hue : s ? s.hue : 200;
    return out.setHSL(hue / 360, 0.78, 0.6);
  }
  function center() { var b = board(); return new THREE.Vector3(b.space / 2, 0, b.space / 2); }
  function cellPos(c, out) { var o = center(); return out.set(c[0] + 0.5 - o.x, c[1] + 0.5, c[2] + 0.5 - o.z); }

  function buildFloor() {
    if (floor) { world.remove(floor); world.remove(grid); }
    var s = board().space;
    floor = new THREE.Mesh(new THREE.PlaneGeometry(s, s), new THREE.MeshBasicMaterial({ color: 0x131c28, transparent: true, opacity: 0.9 }));
    floor.rotation.x = -Math.PI / 2;
    floor.renderOrder = -2; // before the cubes, which are drawn after it when they are see-through
    world.add(floor);
    grid = new THREE.GridHelper(s, s, 0x3a4a62, 0x2a3850);
    grid.material.transparent = true;
    grid.position.y = 0.002;
    grid.renderOrder = -1;
    world.add(grid);
  }

  // ---------- drawing, on demand ----------
  var dirty = true;
  function render() { dirty = true; }

  var last = { volume: 0, regions: 0, enclosed: [], all: [] };
  function allCells(skip) {
    var out = [];
    board().pieces.forEach(function (p, i) { if (i !== skip) p.cells.forEach(function (c) { out.push(c); }); });
    return out;
  }

  // The wall that counts: every piece but a held one that overlaps.
  function wallCells() {
    var out = [];
    board().pieces.forEach(function (p) { if (!p.clash) p.cells.forEach(function (c) { out.push(c); }); });
    return out;
  }

  function measure() {
    last = G.enclosed(wallCells(), CONN);
    var r = board().room, was = solved;
    if (r) {
      var inside = {};
      last.all.forEach(function (c) { inside[G.key(c)] = true; });
      solved = r.cells.every(function (c) { return inside[G.key(c)]; });
      if (solved && !was) win(r);
    } else solved = false;
    document.body.toggleAttribute("data-solved", solved);
    // The why behind the tetracubes' limit opens once a room was found by hand.
    if (mode === "tetra" && play === "explore" && last.volume > 0 && !foundTetra) { foundTetra = true; syncChips(); }
    var v = $("volume-value"), before = +v.textContent;
    v.textContent = String(last.volume);
    document.body.toggleAttribute("data-shut", last.volume > 0);
    if (last.volume !== before && last.volume > 0) {
      var pill = $("volume");
      pill.classList.remove("pop");
      void pill.offsetWidth;
      pill.classList.add("pop");
    }
  }

  var midCache = null;
  function wallMid() {
    if (midCache) return midCache;
    var cells = allCells(), m = [0, 0, 0];
    if (!cells.length) return (midCache = [board().space / 2, 0, board().space / 2]);
    cells.forEach(function (c) { m[0] += c[0] + 0.5; m[1] += c[1] + 0.5; m[2] += c[2] + 0.5; });
    return (midCache = [m[0] / cells.length, m[1] / cells.length, m[2] / cells.length]);
  }

  function ease(x) { return x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x); }

  // Where a piece is drawn: spread away from the middle, flown off in the cast.
  function pieceOffset(p, out) {
    out.set(0, 0, 0);
    var gone = ease(cast);
    if (!spread && !gone) return out;
    var cx = 0, cy = 0, cz = 0;
    p.cells.forEach(function (c) { cx += c[0] + 0.5; cy += c[1] + 0.5; cz += c[2] + 0.5; });
    var n = p.cells.length, mid = wallMid();
    var d = new THREE.Vector3(cx / n - mid[0], cy / n - mid[1], cz / n - mid[2]);
    out.addScaledVector(d, spread * 0.9);
    if (gone) out.addScaledVector(d.add(new THREE.Vector3(0, 0.5, 0)), gone * 2.2);
    return out;
  }

  // Which piece stands in each cell (a flat grid, filled again at every draw when the pieces are shrunk); -1 for none.
  var GRID = 64, ownerGrid = new Int32Array(GRID * GRID * GRID), reach = [0, 0, 0, 0, 0, 0];
  function fillOwners(pieces) {
    ownerGrid.fill(-1);
    pieces.forEach(function (p, pi) {
      if (p.clash) return;
      p.cells.forEach(function (c) {
        if (c[0] >= 0 && c[1] >= 0 && c[2] >= 0 && c[0] < GRID - 1 && c[1] < GRID - 1 && c[2] < GRID - 1) ownerGrid[(c[0] + 1) + GRID * ((c[1] + 1) + GRID * (c[2] + 1))] = pi;
      });
    });
  }
  function ownerAt(x, y, z) {
    return x < -1 || y < -1 || z < -1 || x >= GRID - 1 || y >= GRID - 1 || z >= GRID - 1 ? -1 : ownerGrid[(x + 1) + GRID * ((y + 1) + GRID * (z + 1))];
  }
  // How far the cube of piece `pi` at cell `c` reaches from the middle of its cell, toward -x, +x, -y, +y, -z, +z (the pieces shrunk): all the way to the
  // edge of the cell on a side shared with a cube of its own piece, INSET short of it on any other side.
  function reachOf(pi, c) {
    var x = c[0], y = c[1], z = c[2], f = 0.5 - INSET;
    reach[0] = ownerAt(x - 1, y, z) === pi ? 0.5 : f; reach[1] = ownerAt(x + 1, y, z) === pi ? 0.5 : f;
    reach[2] = ownerAt(x, y - 1, z) === pi ? 0.5 : f; reach[3] = ownerAt(x, y + 1, z) === pi ? 0.5 : f;
    reach[4] = ownerAt(x, y, z - 1) === pi ? 0.5 : f; reach[5] = ownerAt(x, y, z + 1) === pi ? 0.5 : f;
    return reach;
  }

  function draw() {
    midCache = null;
    var b = board(), count = 0;
    b.pieces.forEach(function (p) { count += p.cells.length; });
    if (cubes) { world.remove(cubes); cubes.dispose(); }
    cubes = new THREE.InstancedMesh(boxGeo, cubeMat, Math.max(1, count));
    instancePiece = [];
    instanceCell = [];
    var i = 0, off = new THREE.Vector3(), pos = new THREE.Vector3();
    var scale = Math.max(0, 1 - ease(cast) * 1.15);
    if (look & 1) fillOwners(b.pieces);
    b.pieces.forEach(function (p, pi) {
      pieceOffset(p, off);
      var col = pieceColor(p, colorTmp);
      p.cells.forEach(function (c) {
        cellPos(c, pos).add(off);
        dummy.position.copy(pos);
        // A held piece that overlaps is drawn as see-through red glass instead.
        if (c[1] >= cut || scale <= 0 || p.clash) dummy.scale.setScalar(0.0001);
        else if (look & 1) {
          var r = reachOf(pi, c);
          dummy.position.x += (r[1] - r[0]) / 2 * scale; dummy.position.y += (r[3] - r[2]) / 2 * scale; dummy.position.z += (r[5] - r[4]) / 2 * scale;
          dummy.scale.set((r[0] + r[1]) / CUBE * scale, (r[2] + r[3]) / CUBE * scale, (r[4] + r[5]) / CUBE * scale);
        } else dummy.scale.setScalar(scale);
        dummy.updateMatrix();
        cubes.setMatrixAt(i, dummy.matrix);
        cubes.setColorAt(i, col);
        instancePiece[i] = pi;
        instanceCell[i] = c;
        i++;
      });
    });
    cubes.count = count;
    // See-through: faint faces, nothing written to the depth buffer, both sides of every face.
    var see = (look & 2) !== 0;
    cubeMat.transparent = see;
    cubeMat.depthWrite = !see;
    cubeMat.side = see ? THREE.DoubleSide : THREE.FrontSide;
    seeUniform.value = see ? 1 : 0;
    // The first mesh had no colours; make three.js build the shader again.
    cubeMat.needsUpdate = true;
    cubes.instanceMatrix.needsUpdate = true;
    if (cubes.instanceColor) cubes.instanceColor.needsUpdate = true;
    world.add(cubes);
    drawOutline();
    drawRoom();
    drawCast();
    drawTarget();
    drawGhost();
    syncTray();
    syncControls();
    render();
  }

  // The room to wrap: gold glass while open, solid gold once shut in.
  function drawTarget() {
    if (target) { world.remove(target); target = null; }
    var r = board().room;
    if (!r) return;
    target = new THREE.Group();
    r.cells.forEach(function (c) {
      if (c[1] >= cut) return;
      var m = new THREE.Mesh(boxGeo, solved ? solidMat : targetMat);
      cellPos(c, m.position);
      target.add(m);
      if (!solved) {
        var l = new THREE.LineSegments(edgeGeo, targetEdge);
        cellPos(c, l.position);
        l.scale.setScalar(0.93);
        target.add(l);
      }
    });
    world.add(target);
  }

  // The room as a solid: it sets from glow to gold as the wall leaves.
  function drawCast() {
    if (castMesh) { world.remove(castMesh); castMesh.dispose(); castMesh = null; }
    var k = ease(cast), cells = last.enclosed.filter(function (c) { return c[1] < cut; });
    if (!k || !cells.length || board().room) return;
    castMesh = new THREE.InstancedMesh(boxGeo, castMat, cells.length);
    var pos = new THREE.Vector3();
    cells.forEach(function (c, i) {
      cellPos(c, pos);
      dummy.position.copy(pos);
      dummy.scale.setScalar((0.62 + 0.38 * k) / CUBE * 0.96);
      dummy.updateMatrix();
      castMesh.setMatrixAt(i, dummy.matrix);
    });
    castMat.opacity = k;
    castMat.transparent = k < 1;
    castMat.needsUpdate = true;
    world.add(castMesh);
  }

  function drawOutline() {
    if (outline) { world.remove(outline); outline = null; }
    var b = board(), p = b.pieces[b.sel];
    if (!p || cast) return;
    outline = new THREE.Group();
    var off = pieceOffset(p, new THREE.Vector3());
    // Among the bright edges of a see-through wall the glow of the chosen piece has to be stronger to be told apart.
    selGlow.opacity = look & 2 ? 0.5 : 0.22;
    if (look & 1) fillOwners(b.pieces);
    p.cells.forEach(function (c) {
      if (c[1] >= cut) return;
      var l = new THREE.LineSegments(edgeGeo, selLine), g = new THREE.Mesh(shellGeo, selGlow);
      cellPos(c, l.position).add(off);
      // The pieces shrunk: the ring and the glow hug the shrunk cube.
      if (look & 1) {
        var q = reachOf(b.sel, c);
        l.position.x += (q[1] - q[0]) / 2; l.position.y += (q[3] - q[2]) / 2; l.position.z += (q[5] - q[4]) / 2;
        l.scale.set((q[0] + q[1] + 0.07) / 0.97, (q[2] + q[3] + 0.07) / 0.97, (q[4] + q[5] + 0.07) / 0.97);
        g.scale.set((q[0] + q[1] + 0.16) / 1.06, (q[2] + q[3] + 0.16) / 1.06, (q[4] + q[5] + 0.16) / 1.06);
      }
      l.renderOrder = 4;
      outline.add(l);
      g.position.copy(l.position);
      outline.add(g);
      if (p.clash) {
        var r = new THREE.Mesh(boxGeo, ghostBad);
        r.position.copy(l.position);
        outline.add(r);
      }
    });
    world.add(outline);
  }

  function drawRoom() {
    [room, roomCore].forEach(function (m) { if (m) { world.remove(m); m.dispose(); } });
    room = roomCore = null;
    var cells = last.enclosed.filter(function (c) { return c[1] < cut; });
    if (!cells.length || board().room) return;
    var pos = new THREE.Vector3();
    // Through a see-through wall the room stands inside it as a solid, as in the cast: the shape of what the wall shuts in. It stays put while the wall spreads away from it.
    if (look & 2) {
      room = new THREE.InstancedMesh(boxGeo, solidMat, cells.length);
      cells.forEach(function (c, i) {
        cellPos(c, pos);
        dummy.position.copy(pos);
        dummy.scale.setScalar(0.96 / CUBE);
        dummy.updateMatrix();
        room.setMatrixAt(i, dummy.matrix);
      });
      world.add(room);
      return;
    }
    room = new THREE.InstancedMesh(roomGeo, roomMat, cells.length);
    roomCore = new THREE.InstancedMesh(roomCoreGeo, roomCoreMat, cells.length);
    cells.forEach(function (c, i) {
      cellPos(c, pos);
      dummy.position.copy(pos);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      room.setMatrixAt(i, dummy.matrix);
      roomCore.setMatrixAt(i, dummy.matrix);
    });
    // A big room glows as softly in total as a small one; it fades in the cast.
    var soft = Math.min(1, Math.sqrt(120 / cells.length)) * (1 - ease(cast) * 0.85);
    roomMat.opacity = 0.5 * soft;
    roomCoreMat.opacity = 0.2 * soft;
    room.renderOrder = 2;
    roomCore.renderOrder = 3;
    world.add(room);
    world.add(roomCore);
  }

  // ---------- fitting ----------
  function isPlaced(shapeIndex) { return board().pieces.some(function (p) { return p.shape === shapeIndex; }); }

  // Cells a piece may not take: other pieces, and the room to wrap.
  function occupied(skip) {
    var o = {}, r = board().room;
    allCells(skip).forEach(function (c) { o[G.key(c)] = true; });
    if (r) r.cells.forEach(function (c) { o[G.key(c)] = true; });
    return o;
  }
  function inSpace(c) { var s = board().space; return c[0] >= 0 && c[2] >= 0 && c[1] >= 0 && c[0] < s && c[2] < s && c[1] < s; }
  function fits(cells, skip) { var occ = occupied(skip); return cells.every(function (c) { return inSpace(c) && !occ[G.key(c)]; }); }

  function handCells() {
    var b = board();
    if (b.hand == null) return null;
    var s = shapes[mode][b.hand];
    return s.orients[b.orient % s.orients.length];
  }

  // Where the piece in hand goes when the cursor is cell `at`: the first of
  // its cells laid on `at` that fits, lowest cell first.
  function fitAt(at) {
    var shape = handCells();
    if (!shape || !at) return null;
    var anchors = shape.slice().sort(function (p, q) { return p[1] - q[1] || p[0] - q[0] || p[2] - q[2]; });
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i], cells = shape.map(function (c) { return [c[0] - a[0] + at[0], c[1] - a[1] + at[1], c[2] - a[2] + at[2]]; });
      if (fits(cells)) return cells;
    }
    return null;
  }

  // Where a piece just taken from the tray shows at once: the middle of the floor (where the arrow keys start), or the
  // free place nearest to it, on the lowest level that has one.
  function homeSpot() {
    var s = board().space, m = Math.floor(s / 2), best = null, bestD = Infinity;
    for (var y = 0; y < s && !best; y++) {
      for (var x = 0; x < s; x++) {
        for (var z = 0; z < s; z++) {
          var d = (x - m) * (x - m) + (z - m) * (z - m);
          if (d < bestD && fitAt([x, y, z])) { best = [x, y, z]; bestD = d; }
        }
      }
    }
    return best || [m, 0, m];
  }

  // The piece in hand, drawn in its own colour, see-through; red if blocked.
  function ghostOf(cells, bad, hue) {
    var g = new THREE.Group();
    var mat = bad ? ghostBad : new THREE.MeshBasicMaterial({ color: new THREE.Color().setHSL((hue == null ? 190 : hue) / 360, 0.85, 0.62), transparent: true, opacity: 0.5, depthWrite: false });
    cells.forEach(function (c) {
      var m = new THREE.Mesh(boxGeo, mat);
      cellPos(c, m.position);
      g.add(m);
    });
    return g;
  }

  var dragGhost = null; // cells shown while a selected piece is dragged
  var handShown = null; // the piece in hand as the scene shows it: its cells, and whether it fits there
  function drawGhost() {
    if (ghost) { world.remove(ghost); ghost = null; }
    handShown = null;
    if (busy || cast) return;
    var b = board();
    if (dragGhost) {
      ghost = ghostOf(dragGhost.cells, !dragGhost.ok, b.pieces[b.sel] && pieceColor(b.pieces[b.sel], new THREE.Color()).getHSL({}).h * 360);
      world.add(ghost);
      return;
    }
    if (!cursor || b.hand == null) return;
    var cells = fitAt(cursor);
    ghost = cells ? ghostOf(cells, false, shapes[mode][b.hand].hue) : ghostOf([cursor], true);
    handShown = { cells: cells || [cursor.slice()], fits: !!cells };
    world.add(ghost);
  }

  // A refused place, move or turn: its cells in red, for a moment.
  function showConflict(cells) {
    if (flash) world.remove(flash);
    flash = ghostOf(cells.filter(inSpace), true);
    world.add(flash);
    var mine = flash;
    render();
    window.setTimeout(function () { if (flash === mine) { world.remove(flash); flash = null; render(); } }, 650);
  }

  // ---------- the camera ----------
  var view = { theta: Math.PI * 0.27, phi: 1.02, r: 20, target: new THREE.Vector3(0, 2, 0), minR: 4 };

  // The sphere holding what is built (or the floor when nothing is), with
  // the spread and the room.
  function contentSphere() {
    var b = board(), box = new THREE.Box3(), p = new THREE.Vector3(), off = new THREE.Vector3(), any = false;
    // In the cast, the room alone is what there is to see.
    if (castGoal && last.enclosed.length && !b.room) {
      last.enclosed.forEach(function (c) { box.expandByPoint(cellPos(c, p)); });
      box.expandByScalar(0.8);
      var only = box.getBoundingSphere(new THREE.Sphere());
      only.radius = Math.max(only.radius, 3);
      return only;
    }
    b.pieces.forEach(function (pc) {
      pieceOffset(pc, off);
      pc.cells.forEach(function (c) { box.expandByPoint(cellPos(c, p).add(off)); any = true; });
    });
    if (b.room) b.room.cells.forEach(function (c) { box.expandByPoint(cellPos(c, p)); any = true; });
    var s = b.space;
    if (!any) box.set(new THREE.Vector3(-s / 2, 0, -s / 2), new THREE.Vector3(s / 2, 1, s / 2));
    box.expandByScalar(0.8);
    // Never so close that a single piece fills the space.
    var sphere = box.getBoundingSphere(new THREE.Sphere());
    sphere.radius = Math.max(sphere.radius, any ? 3.2 : 3);
    return sphere;
  }

  // Frame what is built: the camera keeps its direction and moves so the
  // content fills the space, the floor's middle never far off.
  function fit() {
    var sp = contentSphere();
    var vfov = camera.fov * Math.PI / 180, hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
    var fov = Math.min(vfov, hfov);
    view.r = sp.radius / Math.sin(fov / 2) * (board().pieces.length || board().room ? 1.02 : 0.82);
    view.minR = sp.radius + 1.5;
    view.target.copy(sp.center);
    placeCamera();
  }

  // Keep the camera still while editing; move it (smoothly) only when what
  // is built would leave the picture.
  var tween = null;
  function ensureVisible() {
    var sp = contentSphere(), v = new THREE.Vector3(), out = false;
    camera.updateMatrixWorld();
    var box = [[-1, -1, -1], [1, -1, -1], [-1, 1, -1], [1, 1, -1], [-1, -1, 1], [1, -1, 1], [-1, 1, 1], [1, 1, 1]];
    var rr = sp.radius * 0.58;
    box.forEach(function (d) {
      v.set(sp.center.x + d[0] * rr, sp.center.y + d[1] * rr, sp.center.z + d[2] * rr).project(camera);
      if (v.z > 1 || Math.abs(v.x) > 0.96 || Math.abs(v.y) > 0.96) out = true;
    });
    if (!out) return;
    var from = { r: view.r, t: view.target.clone() };
    fit();
    var to = { r: view.r, t: view.target.clone() };
    if (reduceMotion) return;
    view.r = from.r;
    view.target.copy(from.t);
    placeCamera();
    tween = { start: performance.now(), from: from, to: to };
  }

  function placeCamera() {
    view.phi = Math.max(0.12, Math.min(Math.PI - 0.12, view.phi));
    view.r = Math.max(view.minR, Math.min(200, view.r));
    camera.position.set(
      view.target.x + view.r * Math.sin(view.phi) * Math.sin(view.theta),
      view.target.y + view.r * Math.cos(view.phi),
      view.target.z + view.r * Math.sin(view.phi) * Math.cos(view.theta)
    );
    camera.lookAt(view.target);
    // From below, the floor steps aside so the bottom of the wall shows.
    var under = camera.position.y < 0.05;
    if (grid) grid.material.opacity = under ? 0.12 : 1;
    if (floor) floor.visible = !under;
    render();
  }

  // The grid direction the viewer looks along (x or z, signed): the arrows
  // move along it and across it.
  function facing() {
    var fx = -Math.sin(view.theta), fz = -Math.cos(view.theta);
    return Math.abs(fx) > Math.abs(fz) ? [Math.sign(fx), 0, 0] : [0, 0, Math.sign(fz)];
  }
  function arrow(dir) {
    var f = facing(), r = [-f[2], 0, f[0]];
    if (dir === "up") return f;
    if (dir === "down") return [-f[0], 0, -f[2]];
    if (dir === "right") return r;
    if (dir === "left") return [-r[0], 0, -r[2]];
    if (dir === "rise") return [0, 1, 0];
    return [0, -1, 0];
  }

  // ---------- words ----------
  var lastSaid = null;
  function say(key, vars) { lastSaid = [key, vars]; $("status").textContent = t(key, vars); }
  function sayVolume() {
    if (!last.volume) return;
    if (last.regions > 1) say("cu.s.volParts", { v: last.volume, k: last.regions });
    else if (last.volume === 1) say("cu.s.vol1");
    else say("cu.s.vol", { v: last.volume });
  }

  // ---------- actions ----------
  function snapshot() {
    var b = board();
    return { pieces: b.pieces.map(function (p) { return { shape: p.shape, hue: p.hue, cells: p.cells.map(function (c) { return c.slice(); }) }; }),
      opened: b.opened || null, space: b.space };
  }
  // The opened wall (if any) of the board on screen, and the space it needs.
  function syncOpened() {
    var b = board();
    opened = b.opened || null;
    document.body.toggleAttribute("data-opened", !!opened);
  }
  function setSpace(s) {
    var b = board();
    if (b.space === s) return;
    b.space = s;
    buildFloor();
    $("cut").max = String(s);
    $("cut").value = String(s);
    cut = Infinity;
  }
  function remember() {
    var b = board();
    b.undo.push(snapshot());
    if (b.undo.length > 200) b.undo.shift();
  }

  function chooseHand(i) {
    var b = board();
    // While the tray is dimmed, no piece can be taken (keys included).
    if (i != null && dimReason()) { say(dimReason()); return; }
    if (i == null || isPlaced(i)) b.hand = null;
    else if (b.hand !== i) { b.hand = i; b.orient = 0; }
    release();
    b.sel = null;
    // A piece taken from the tray shows in the scene at once, see-through, in the middle of the floor; the pointer, the
    // arrow keys or a tap then say where it goes.
    cursor = b.hand != null ? homeSpot() : null;
    draw();
    if (b.hand != null) say("cu.s.chosen", { n: i + 1 });
  }

  /* The selected piece is held: turns and moves always apply. If it then
   * overlaps another piece or leaves the space it shows red and does not
   * count; letting go of it there puts it back where it last fitted. */
  function where(cells) { return cells.map(G.key).sort().join(";"); }
  function hold(p) { p.fit = p.cells.map(function (c) { return c.slice(); }); p.clash = false; }

  // Let go of the held piece; true if it had to go back.
  function release() {
    var b = board(), p = b.sel != null ? b.pieces[b.sel] : null;
    if (!p) return false;
    var back = false;
    if (p.clash) {
      showConflict(p.cells);
      p.cells = p.fit;
      p.clash = false;
      back = true;
      say("cu.s.reverted");
    }
    if (b.selUndo && where(p.cells) === b.selUndo.at) {
      // Back where it started: nothing to undo.
      b.undo.pop();
    }
    b.selUndo = null;
    delete p.fit;
    if (back) measure();
    return back;
  }

  function select(pi) {
    var b = board();
    release();
    b.sel = pi != null && b.pieces[pi] ? pi : null;
    if (b.sel != null) hold(b.pieces[b.sel]);
    b.hand = null;
    cursor = null;
    draw();
    if (b.sel != null) {
      var sh = b.pieces[b.sel].shape;
      if (sh >= 0) say(MODES[mode].list ? "cu.s.selectedList" : "cu.s.selected", { n: sh + 1 }); else say("cu.s.selectedWall");
    }
  }

  function letGo() {
    var b = board();
    release();
    b.sel = null;
    b.hand = null;
    cursor = null;
    draw();
  }

  // Put the piece in hand at the cursor; by keys it stays selected.
  function place(keepSelected) {
    var cells = fitAt(cursor);
    if (!cells) {
      var shape = handCells();
      if (shape && cursor) showConflict(shape.map(function (c) { return [c[0] - shape[0][0] + cursor[0], c[1] - shape[0][1] + cursor[1], c[2] - shape[0][2] + cursor[2]]; }));
      say("cu.s.noRoom");
      return false;
    }
    remember();
    var b = board(), placedShape = b.hand;
    release();
    b.pieces.push({ shape: placedShape, cells: cells });
    b.hand = null;
    b.sel = keepSelected ? b.pieces.length - 1 : null;
    if (b.sel != null) hold(b.pieces[b.sel]);
    cursor = null;
    measure();
    draw();
    ensureVisible();
    if (b.pieces.length === shapes[mode].length) say("cu.s.allUsed", { n: shapes[mode].length });
    else say("cu.s.placed", { n: placedShape + 1 });
    sayVolume();
    return true;
  }

  function removeSelected() {
    var b = board();
    b.selUndo = null;
    if (b.sel == null || !b.pieces[b.sel]) { say("cu.s.selectFirst"); return; }
    remember();
    b.pieces.splice(b.sel, 1);
    b.sel = null;
    measure();
    draw();
    say(hasTray(mode) ? "cu.s.removed" : "cu.s.removedView");
  }

  // Apply a new pose to the held piece; it may overlap for now.
  function setHeld(cells, word) {
    var b = board(), p = b.pieces[b.sel];
    if (!p.fit) hold(p);
    if (!b.selUndo) {
      remember();
      b.selUndo = { at: where(p.cells) };
    }
    p.cells = cells;
    p.clash = !fits(cells, b.sel);
    if (!p.clash) p.fit = cells.map(function (c) { return c.slice(); });
    measure();
    draw();
    ensureVisible();
    if (p.clash) say("cu.s.overlap");
    else { say(word); sayVolume(); }
    return !p.clash;
  }

  function moveSelected(d) {
    var b = board(), p = b.pieces[b.sel];
    if (!p) return false;
    return setHeld(p.cells.map(function (c) { return [c[0] + d[0], c[1] + d[1], c[2] + d[2]]; }), "cu.s.moved");
  }

  // Turning: turn spins about the vertical (y), tip rolls about the
  // horizontal axis across the view; the two reach all 24 positions.
  function rot(axis) {
    if (axis === "y") return function (c) { return [c[2], c[1], -c[0]]; };
    var f = facing();
    return f[0] === 0 ? function (c) { return [c[0], -c[2], c[1]]; } : function (c) { return [c[1], -c[0], c[2]]; };
  }

  function turnBy(axis) {
    var b = board(), r = rot(axis);
    if (b.sel != null && b.pieces[b.sel]) {
      // Turn the placed piece about its middle cell, its lowest layer kept.
      var p = b.pieces[b.sel], mid = p.cells[Math.floor(p.cells.length / 2)];
      var turned = p.cells.map(function (c) { var q = r([c[0] - mid[0], c[1] - mid[1], c[2] - mid[2]]); return [q[0] + mid[0], q[1] + mid[1], q[2] + mid[2]]; });
      var lift = Math.min.apply(null, p.cells.map(function (c) { return c[1]; })) - Math.min.apply(null, turned.map(function (c) { return c[1]; }));
      turned = turned.map(function (c) { return [c[0], c[1] + lift, c[2]]; });
      setHeld(turned, "cu.s.turned");
      return;
    }
    var s = shapes[mode][b.hand];
    if (!s) { say("cu.s.pick"); return; }
    var sig = G.sig(s.orients[b.orient % s.orients.length].map(r));
    for (var i = 0; i < s.orients.length; i++) if (G.sig(s.orients[i]) === sig) { b.orient = i; break; }
    renderTrayPiece(b.hand);
    drawGhost();
    render();
    say("cu.s.turned");
  }

  function undo() {
    var b = board();
    if (!b.undo.length) { say("cu.s.nothingToUndo"); return; }
    var back = b.undo.pop();
    // Another space or wall comes back: frame it as when it was opened.
    var reframe = back.space !== b.space || (back.opened || null) !== (b.opened || null);
    b.pieces = back.pieces;
    b.opened = back.opened;
    setSpace(back.space);
    syncOpened();
    renderWalls();
    syncChips();
    b.sel = null;
    b.selUndo = null;
    if (b.hand != null && (isPlaced(b.hand) || (b.opened && b.opened.n !== 5))) b.hand = null;
    measure();
    draw();
    if (reframe) fit(); else ensureVisible();
    say("cu.s.undone");
  }

  function clearAll() {
    var b = board();
    if (!b.pieces.length) return;
    remember();
    b.pieces = [];
    b.sel = null;
    b.opened = null;
    syncOpened();
    setSpace(MODES[mode].space);
    measure();
    draw();
    fit();
    syncChips();
    renderWalls();
    say("cu.s.cleared");
  }

  // ---------- the cast: the wall lifts away, the room stays ----------
  var castAnim = null;
  function setCast(goal, quiet) {
    castGoal = goal;
    var b = board();
    release();
    b.sel = null; b.hand = null; cursor = null;
    document.body.toggleAttribute("data-cast", goal === 1);
    $("cast").setAttribute("aria-pressed", goal ? "true" : "false");
    if (!quiet) say(goal ? "cu.s.cast" : "cu.s.uncast");
    syncChips();
    castAnim = { start: performance.now(), from: cast };
    if (reduceMotion) { cast = goal; castAnim = null; draw(); }
    render();
  }
  function toggleCast() {
    if (busy) { say("cu.s.busy"); return; }
    if (!castGoal && !last.volume) { say("cu.s.castEmpty"); return; }
    setCast(castGoal ? 0 : 1);
  }

  // The look button says what the pieces look like now and what its next press does (its bubble, its label, its picture).
  function syncLook() {
    var btn = $("look"), s = t("cu.look." + look);
    btn.setAttribute("data-look", String(look));
    put(btn, "aria-label", s);
    put(btn, "data-lab-tip", s);
  }
  function setLook(v) {
    look = v & 3;
    syncLook();
    draw();
    say("cu.s.look" + look);
  }

  // ---------- a room wrapped: a burst of light, then a short cast ----------
  function win(r) {
    rememberSolved(r.id);
    say("cu.s.wrapped");
    renderRooms();
    if (reduceMotion) return;
    var pts = [], col = [], p = new THREE.Vector3(), mid = new THREE.Vector3();
    r.cells.forEach(function (c) { mid.add(cellPos(c, p)); });
    mid.divideScalar(r.cells.length);
    for (var i = 0; i < 260; i++) {
      var d = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.3, Math.random() - 0.5).normalize();
      pts.push(mid.x, mid.y, mid.z);
      col.push(d.x, d.y, d.z);
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    burst = new THREE.Points(geo, new THREE.PointsMaterial({ color: 0xffe08a, size: 0.18, transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending }));
    burst.userData = { start: performance.now(), dirs: col, mid: mid.clone() };
    world.add(burst);
    busy = true;
    document.body.setAttribute("data-busy", "");
    render();
  }

  // ---------- the walls of walls.js ----------
  // A link can open a wall at once: ?wall=1, 2, 3 (the walls of the paper, by the cubes of their pieces: 5, 6, 7) or 4 (the tetracubes'), the volume the wall of
  // the paper shuts in (52, 1331, 25872), or the wall's id.
  var WALL_LINKS = { "1": "penta_v52", "2": "hexa_v1331", "3": "hepta_greedy_25872", "4": "tetra_v1", "52": "penta_v52", "1331": "hexa_v1331", "25872": "hepta_greedy_25872" };
  function wallFromLink() {
    var m = /[?&]wall=([^&#]*)/.exec(location.search), q, id, k;
    if (!m) return null;
    try { q = decodeURIComponent(m[1]).trim().toLowerCase().replace(/\s+/g, ""); } catch (e) { return null; }
    id = Object.prototype.hasOwnProperty.call(WALL_LINKS, q) ? WALL_LINKS[q] : q;
    for (k = 0; k < WALLS.length; k++) if (WALLS[k].id.toLowerCase() === id) return WALLS[k];
    return null;
  }

  function loadWall(w) {
    if (busy) { say("cu.s.busy"); return; }
    play = "explore";
    mode = Object.keys(MODES).filter(function (m) { return MODES[m].n === w.n; })[0];
    refresh(true);
    var b = board();
    remember();
    var size = 0, height = 0;
    w.pieces.forEach(function (p) { p.forEach(function (c) { size = Math.max(size, c[0] + 1, c[2] + 1); height = Math.max(height, c[1] + 1); }); });
    var margin = 2;
    b.space = Math.max(MODES[mode].space, Math.max(size, height) + 2 * margin);
    var byCanon = {};
    shapes[mode].forEach(function (s) { byCanon[s.canon] = s.index; });
    var pieces = w.pieces.map(function (p, i) {
      var k = w.n === MODES[mode].n ? byCanon[G.canon(p)] : undefined;
      return { shape: k == null ? -1 : k, cells: p.map(function (c) { return [c[0] + margin, c[1], c[2] + margin]; }), hue: k == null ? hueOf((i * 0.618034) % 1, 1) : null };
    });
    // Bottom first, so the lid lands last and the room lights at the end.
    var low = function (p) { return Math.min.apply(null, p.cells.map(function (c) { return c[1]; })); };
    pieces.sort(function (p, q) { return low(p) - low(q); });
    b.pieces = [];
    b.hand = null;
    b.sel = null;
    b.opened = w;
    syncOpened();
    buildFloor();
    cut = Infinity;
    $("cut").max = String(b.space);
    $("cut").value = String(b.space);
    busy = true;
    document.body.setAttribute("data-busy", "");
    renderWalls();
    say("cu.s.loading");
    // Framed for the whole wall from the start.
    b.pieces = pieces;
    fit();
    b.pieces = [];
    var total = pieces.length, step = Math.max(1, Math.ceil(total / 40)), i = 0;
    function tick() {
      var upto = reduceMotion ? total : Math.min(total, i + step);
      for (; i < upto; i++) b.pieces.push(pieces[i]);
      measure();
      draw();
      if (i < total) window.setTimeout(tick, 70);
      else {
        busy = false;
        document.body.removeAttribute("data-busy");
        renderWalls();
        draw();
        syncChips();
        say("cu.s.paper");
        sayVolume();
      }
    }
    tick();
  }

  // ---------- tray ----------
  var tray = $("tray");

  // A small isometric drawing of a polycube, light from the top.
  function isoSvg(cells, hue) {
    var pts = function (x, y, z) { return [(x - z) * 0.866, -y + (x + z) * 0.5]; };
    var sorted = cells.slice().sort(function (p, q) { return (p[0] + p[2] + p[1]) - (q[0] + q[2] + q[1]); });
    var faces = [], minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    sorted.forEach(function (c) {
      var x = c[0], y = c[1], z = c[2];
      var quad = function (a, light) {
        var p = a.map(function (v) { var q = pts(v[0], v[1], v[2]); minX = Math.min(minX, q[0]); maxX = Math.max(maxX, q[0]); minY = Math.min(minY, q[1]); maxY = Math.max(maxY, q[1]); return q[0].toFixed(3) + "," + q[1].toFixed(3); });
        faces.push('<polygon points="' + p.join(" ") + '" fill="hsl(' + hue.toFixed(0) + ',78%,' + light + '%)" stroke="#0d1117" stroke-width="0.06" stroke-linejoin="round"/>');
      };
      quad([[x, y + 1, z], [x + 1, y + 1, z], [x + 1, y + 1, z + 1], [x, y + 1, z + 1]], 72);
      quad([[x, y, z + 1], [x + 1, y, z + 1], [x + 1, y + 1, z + 1], [x, y + 1, z + 1]], 52);
      quad([[x + 1, y, z], [x + 1, y, z + 1], [x + 1, y + 1, z + 1], [x + 1, y + 1, z]], 40);
    });
    var s = Math.max(maxX - minX, maxY - minY) + 0.3;
    var vb = [(minX + maxX) / 2 - s / 2, (minY + maxY) / 2 - s / 2, s, s].map(function (v) { return v.toFixed(3); }).join(" ");
    return '<svg viewBox="' + vb + '" aria-hidden="true" focusable="false">' + faces.join("") + "</svg>";
  }

  function renderTrayPiece(i) {
    var btn = tray.querySelector('[data-shape="' + i + '"]');
    if (!btn) return;
    var s = shapes[mode][i], b = board();
    // the picture changes only with the pose of the piece in hand: the list of 166 is not redrawn at every change
    var pose = mode + ":" + (i === b.hand ? b.orient % s.orients.length : -1);
    if (btn.getAttribute("data-pose") === pose) return;
    btn.setAttribute("data-pose", pose);
    btn.innerHTML = isoSvg(i === b.hand ? s.orients[b.orient % s.orients.length] : s.cells, s.hue);
  }

  function buildTray() {
    tray.innerHTML = "";
    chosenShown = "";
    scheduleFit();
    shapes[mode].forEach(function (s, i) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip k-" + s.cls;
      btn.setAttribute("data-shape", String(i));
      btn.addEventListener("click", function () {
        if (busy) { say("cu.s.busy"); return; }
        var b = board();
        if (isPlaced(i)) select(b.pieces.findIndex(function (p) { return p.shape === i; }));
        else if (b.hand === i) chooseHand(null);
        else chooseHand(i);
      });
      tray.appendChild(btn);
    });
    syncTray();
  }

  // One tab stop for the tray (the chosen piece, or the first); the arrows
  // walk along it.
  tray.addEventListener("keydown", function (e) {
    var chips = Array.prototype.slice.call(tray.querySelectorAll(".chip"));
    var at = chips.indexOf(document.activeElement);
    if (at < 0) return;
    var d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    var next = chips[(at + d + chips.length) % chips.length];
    chips.forEach(function (c) { c.tabIndex = -1; });
    next.tabIndex = 0;
    next.focus();
  });

  // While the tray is dimmed, its pieces say why in their bubble.
  function dimReason() {
    var d = document.body;
    if (d.hasAttribute("data-busy")) return "cu.dim.busy";
    if (d.hasAttribute("data-cast")) return "cu.dim.cast";
    return null;
  }
  // Set an attribute only when it changes: the list of 166 is looked at at every draw.
  function put(el, name, value) { if (el.getAttribute(name) !== value) el.setAttribute(name, value); }
  var chosenShown = "";
  // The list shows whole chips only: its height (its width, on a phone) is a whole number of rows (columns), and it scrolls by rows (columns).
  var fitting = 0;
  function fitTray() {
    fitting = 0;
    tray.style.maxHeight = ""; tray.style.maxWidth = "";
    var chip = tray.querySelector(".chip");
    if (!chip || !tray.clientHeight || !tray.clientWidth) return;     // no list, or a hidden one
    var cs = getComputedStyle(tray), r = chip.getBoundingClientRect(), along = cs.gridAutoFlow.indexOf("column") === 0;
    if (along) {
      var cg = parseFloat(cs.columnGap) || 0, px = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
      if (tray.scrollWidth <= tray.clientWidth + 1) return;
      tray.style.maxWidth = Math.ceil(Math.max(1, Math.floor((tray.clientWidth - px + cg) / (r.width + cg))) * (r.width + cg) - cg + px) + "px";
    } else {
      var rg = parseFloat(cs.rowGap) || 0, py = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      if (tray.scrollHeight <= tray.clientHeight + 1) return;
      tray.style.maxHeight = Math.ceil(Math.max(1, Math.floor((tray.clientHeight - py + rg) / (r.height + rg))) * (r.height + rg) - rg + py) + "px";
    }
  }
  function scheduleFit() { if (!fitting) fitting = window.requestAnimationFrame(fitTray); }
  window.addEventListener("resize", scheduleFit);
  if (window.ResizeObserver) { var dockWatch = new ResizeObserver(scheduleFit); document.querySelectorAll(".dock, .dock > *").forEach(function (el) { dockWatch.observe(el); }); }

  // The chip of the chosen piece lights up, and the list scrolls to its row (column) when the piece was chosen in the wall.
  function chipIntoView(el) {
    if (!tray.clientHeight || !tray.clientWidth) return;     // a hidden tray has nothing to scroll
    var cs = getComputedStyle(tray), along = cs.gridAutoFlow.indexOf("column") === 0, r = el.getBoundingClientRect();
    var t0 = tray.getBoundingClientRect(), i = +el.getAttribute("data-shape");
    if (along) {
      var pitch = r.width + (parseFloat(cs.columnGap) || 0), rowsN = cs.gridTemplateRows.split(" ").length, shown = Math.max(1, Math.round((tray.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) + (parseFloat(cs.columnGap) || 0)) / pitch));
      var col = Math.floor(i / rowsN), first = Math.round(tray.scrollLeft / pitch);
      if (col < first) tray.scrollLeft = col * pitch; else if (col > first + shown - 1) tray.scrollLeft = (col - shown + 1) * pitch;
    } else {
      var pv = r.height + (parseFloat(cs.rowGap) || 0), colsN = cs.gridTemplateColumns.split(" ").length, showv = Math.max(1, Math.round((tray.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) + (parseFloat(cs.rowGap) || 0)) / pv));
      var row = Math.floor(i / colsN), top = Math.round(tray.scrollTop / pv);
      if (row < top) tray.scrollTop = row * pv; else if (row > top + showv - 1) tray.scrollTop = (row - showv + 1) * pv;
    }
  }
  function syncTray() {
    var b = board(), any = false, dim = dimReason(), placed = {};
    var sel = b.sel != null && b.pieces[b.sel] ? b.pieces[b.sel].shape : -1;
    b.pieces.forEach(function (p) { placed[p.shape] = true; });
    tray.querySelectorAll(".chip").forEach(function (btn) {
      var i = +btn.getAttribute("data-shape"), used = !!placed[i], sh = shapes[mode][i];
      btn.classList.toggle("placed", used);
      btn.classList.toggle("chosen", i === sel);
      put(btn, "aria-pressed", i === b.hand ? "true" : "false");
      put(btn, "aria-label", t("cu.piece", { n: i + 1, k: sh.cells.length }) + ", " + classText(sh) + (used ? ", " + t("cu.placedHint") : ""));
      if (dim) { put(btn, "aria-disabled", "true"); put(btn, "data-lab-tip", t(dim)); }
      else { btn.removeAttribute("aria-disabled"); put(btn, "data-lab-tip", classTip(sh) + (used ? ", " + t("cu.placedHint") : "")); }
      if (btn.tabIndex === 0) any = true;
      renderTrayPiece(i);
    });
    if (!any || b.hand != null) {
      var chips = tray.querySelectorAll(".chip"), pick = b.hand != null ? b.hand : 0;
      chips.forEach(function (c, k) { c.tabIndex = k === pick ? 0 : -1; });
    }
    var key = mode + ":" + sel;
    if (key !== chosenShown) {
      chosenShown = key;
      var el = sel >= 0 ? tray.querySelector('[data-shape="' + sel + '"]') : null;
      if (el) chipIntoView(el);
    }
  }

  new MutationObserver(function () { syncTray(); }).observe(document.body, { attributes: true, attributeFilter: ["data-busy", "data-cast"] });

  // Controls that need something chosen, or something to undo, wake up then.
  function syncControls() {
    var b = board(), has = b.sel != null && !!b.pieces[b.sel], any = has || b.hand != null;
    document.body.toggleAttribute("data-selected", has);
    $("delete").setAttribute("aria-disabled", has ? "false" : "true");
    $("turn").setAttribute("aria-disabled", any ? "false" : "true");
    $("tip").setAttribute("aria-disabled", any ? "false" : "true");
    $("undo").setAttribute("aria-disabled", b.undo.length ? "false" : "true");
    // Nothing shut in, nothing to lift: the cast waits, dimmed (its bubble still explains it).
    $("cast").setAttribute("aria-disabled", !castGoal && !cast && !last.volume ? "true" : "false");
  }

  // A small picture of a wall or room, drawn once by its own renderer.
  var thumbs = {}, thumbRenderer = null;
  function thumb(w) {
    if (thumbs[w.id]) return thumbs[w.id];
    if (!thumbRenderer) {
      thumbRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
      thumbRenderer.setSize(96, 96);
    }
    var sc = new THREE.Scene();
    sc.add(new THREE.HemisphereLight(0xcfe9ff, 0x1a1020, 1));
    var l = new THREE.DirectionalLight(0xffffff, 0.7);
    l.position.set(0.6, 1, 0.35);
    sc.add(l);
    var n = 0, hi = [0, 0, 0];
    w.pieces.forEach(function (p) { n += p.length; p.forEach(function (c) { for (var a = 0; a < 3; a++) hi[a] = Math.max(hi[a], c[a] + 1); }); });
    var mesh = new THREE.InstancedMesh(boxGeo, thumbMat, n), i = 0, col = new THREE.Color();
    w.pieces.forEach(function (p, k) {
      if (w.gold) col.set(0xffd36e); else col.setHSL(hueOf((k * 0.618034) % 1, 1) / 360, 0.78, 0.6);
      p.forEach(function (c) {
        dummy.position.set(c[0] + 0.5 - hi[0] / 2, c[1] + 0.5 - hi[1] / 2, c[2] + 0.5 - hi[2] / 2);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        mesh.setColorAt(i, col);
        i++;
      });
    });
    sc.add(mesh);
    var size = Math.max(hi[0], hi[1], hi[2]) * 0.95;
    var cam = new THREE.OrthographicCamera(-size, size, size, -size, 0.1, size * 12);
    cam.position.set(size * 2, size * 1.6, size * 2);
    cam.lookAt(0, 0, 0);
    thumbRenderer.render(sc, cam);
    mesh.dispose();
    return (thumbs[w.id] = thumbRenderer.domElement.toDataURL("image/png"));
  }

  function renderWalls() {
    var row = $("walls"), list = WALLS.filter(function (w) { return w.n === MODES[mode].n; });
    // the same cube as on the buttons of the steps: the number is the cubes of a piece
    var cubeIcon = ($("mode-penta").querySelector("svg") || { outerHTML: "" }).outerHTML;
    row.parentNode.hidden = !list.length;
    row.innerHTML = "";
    list.forEach(function (w, i) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ctl wall";
      var on = opened === w;
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.classList.toggle("loading", on && busy);
      var name = t("cu.wall." + w.n, { p: w.pieces.length });
      if (list.length > 1) name = t("cu.wallOf", { w: name, k: i + 1, n: list.length });
      btn.setAttribute("aria-label", name);
      btn.title = name;
      btn.innerHTML = '<img alt="" src="' + thumb(w) + '"><span class="modeIcon wallN" aria-hidden="true">' + cubeIcon + '<b>' + w.n + '</b></span>' + (list.length > 1 ? '<i class="wallK" aria-hidden="true">' + (i + 1) + '</i>' : "");
      btn.addEventListener("click", function () { loadWall(w); });
      row.appendChild(btn);
    });
  }

  // ---------- steps and ways ----------
  function setMode(m) {
    if (m === mode && cubes) return;
    if (play === "wrap" && MODES[m].view) return;
    if (play === "wrap") {
      // In wrap, the step follows the room: back on a step, its board keeps
      // its room and pieces; the first visit starts on the step's first room.
      if (boards[m + "/wrap"].room) { mode = m; refresh(); return; }
      var r = LADDER.filter(function (x) { return x.step === m; })[0];
      if (r) { setRoom(r); return; }
    }
    mode = m;
    refresh();
  }

  function setPlay(w) {
    if (w === play && cubes) return;
    play = w;
    if (w === "wrap" && !board().room) {
      // The ladder starts with the easy pentacube rooms.
      var first = LADDER.filter(function (r) { return !solvedRooms[r.id] && r.step === "penta"; })[0] || LADDER[0];
      mode = first.step;
      setRoom(first, true);
    }
    refresh();
  }

  function refresh(keepView) {
    Object.keys(boards).forEach(function (k) {
      boards[k].pieces.forEach(function (p) { if (p.clash && p.fit) p.cells = p.fit; p.clash = false; delete p.fit; });
      boards[k].selUndo = null;
    });
    document.body.setAttribute("data-mode", mode);
    document.body.setAttribute("data-play", play);
    document.title = t("cu.docTitle." + mode);
    Object.keys(MODES).forEach(function (m) { $("mode-" + m).setAttribute("aria-pressed", mode === m ? "true" : "false"); });
    $("play-explore").setAttribute("aria-pressed", play === "explore" ? "true" : "false");
    $("play-wrap").setAttribute("aria-pressed", play === "wrap" ? "true" : "false");
    var b = board();
    if (castGoal || cast) { castGoal = 0; cast = 0; castAnim = null; document.body.removeAttribute("data-cast"); $("cast").setAttribute("aria-pressed", "false"); }
    // Each board keeps the wall it opened: back on it, the wall's chips and dimmed tray come back too.
    syncOpened();
    solved = false;
    cursor = null;
    buildFloor();
    $("cut").max = String(b.space);
    $("cut").value = String(b.space);
    cut = Infinity;
    buildTray();
    measure();
    draw();
    if (!keepView) fit();
    syncPrint();
    syncDeleteTip();
    renderRooms();
    renderWalls();
    syncChips();
  }

  // ---------- wrap the room ----------
  function setRoom(r, quiet) {
    if (mode !== r.step || play !== "wrap") { mode = r.step; play = "wrap"; }
    var b = board();
    if (b.room && b.room.id !== r.id) b.undo = [];
    var s = b.space, hi = [0, 1, 2].map(function (a) { return Math.max.apply(null, r.room.map(function (c) { return c[a]; })); });
    // In the middle of the floor, one layer up: the wall goes under it too.
    var off = [Math.floor((s - hi[0] - 1) / 2), 1, Math.floor((s - hi[2] - 1) / 2)];
    b.room = { id: r.id, def: r, cells: r.room.map(function (c) { return [c[0] + off[0], c[1] + off[1], c[2] + off[2]]; }) };
    b.pieces = [];
    b.sel = null;
    b.hand = null;
    if (!quiet) { refresh(); say(r.room.length === 1 ? "cu.s.room1" : "cu.s.room", { k: r.room.length }); }
  }

  // The ladder: a step back, the room on the floor, a step on, and a dot per
  // room (gold once wrapped; the last one, the hard tetracube room, a diamond).
  function renderRooms() {
    var row = $("rooms");
    row.innerHTML = "";
    var b = board();
    var at = b.room ? LADDER.findIndex(function (r) { return r.id === b.room.id; }) : -1;
    function stepBtn(to, key, path) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ctl roomStep";
      btn.setAttribute("aria-label", t(key));
      btn.title = t(key);
      if (!LADDER[to]) btn.setAttribute("aria-disabled", "true");
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="' + path + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      btn.addEventListener("click", function () { if (busy) { say("cu.s.busy"); return; } if (LADDER[to]) setRoom(LADDER[to]); });
      return btn;
    }
    // From the hard room, "on" goes back to the start of the ladder.
    var next = at === LADDER.length - 1 ? 0 : at + 1;
    row.appendChild(stepBtn(at - 1, "cu.roomPrev", "M14.5 6 8.5 12l6 6"));
    if (at >= 0) {
      var r = LADDER[at], pic = document.createElement("span");
      pic.className = "roomPic" + (solvedRooms[r.id] ? " done" : "") + (r.step === "tetra" ? " boss" : "");
      pic.setAttribute("role", "img");
      pic.setAttribute("aria-label", t(r.room.length === 1 ? "cu.room1" : "cu.room", { k: r.room.length, i: at + 1, n: LADDER.length }) + (solvedRooms[r.id] ? " · " + t("cu.roomDone") : ""));
      pic.innerHTML = '<img alt="" src="' + thumb({ id: "room-" + r.id, pieces: [r.room], gold: true }) + '">';
      row.appendChild(pic);
    }
    row.appendChild(stepBtn(next, "cu.roomNext", "M9.5 6l6 6-6 6"));
    var dots = document.createElement("span");
    dots.className = "roomDots";
    dots.setAttribute("aria-hidden", "true");
    LADDER.forEach(function (x, k) {
      var d = document.createElement("i");
      d.className = (solvedRooms[x.id] ? "done " : "") + (k === at ? "here " : "") + (x.step === "tetra" ? "boss" : "");
      dots.appendChild(d);
    });
    row.appendChild(dots);
  }

  // One download per context: the pieces of the step, or the rooms.
  function syncPrint() {
    var a = $("print"), rooms = play === "wrap";
    var label = rooms ? "cu.printRooms" : "cu.print", tip = rooms ? "cu.printRoomsTip" : "cu.printTip";
    a.hidden = !rooms && !!MODES[mode].view;
    a.setAttribute("href", rooms ? "print/rooms.zip" : mode === "tetra" ? "print/tetracubes.zip" : "print/pentacubes.zip");
    a.setAttribute("data-i18n-aria-label", label);
    a.setAttribute("data-i18n-title", tip);
    a.setAttribute("aria-label", t(label));
    a.setAttribute("title", t(tip));
  }

  // The steps without a tray take a piece out of the wall; the others put it back in the tray.
  function syncDeleteTip() {
    var d = $("delete"), key = hasTray(mode) ? "cu.deleteTip" : "cu.deleteViewTip";
    d.setAttribute("data-i18n-aria-label", key);
    d.setAttribute("data-i18n-title", key);
    d.setAttribute("aria-label", t(key));
    d.setAttribute("title", t(key));
  }

  // ---------- the math chips: only those that explain what is on screen ----------
  function syncChips() {
    var b = board(), casting = !!castGoal, tetra = mode === "tetra", wrap = play === "wrap";
    var pentaWall = !!opened && opened.n === 5;
    var paperRule = CONN === 26;
    var show = {
      "m.room": true,
      "m.tetra": tetra && !wrap && foundTetra && paperRule,
      "m.turn": mode === "penta" && !wrap && !opened,
      "m.wall": !casting && (tetra || wrap),
      "m.cast": casting,
      "m.wallinfo": !wrap && !!opened,
      "m.bound": !tetra && !wrap && pentaWall && paperRule,
      "m.cover": !tetra && !wrap && pentaWall && paperRule,
      "m.roominfo": wrap && !!b.room
    };
    // Where in the paper each card comes from (the paper's labels, pills in the card's footer). The faces-only variants of
    // the cards are the lab's own: the paper's rule is (26, 6).
    var FROM = { "m.room": "sec:3d-def sec:def-area", "m.turn": "sec:3d-def", "m.wall": "sec:3d-bound", "m.cast": "sec:3d", "m.roominfo": "sec:3d-bound",
      "m.bound": "sec:3d-bound sec:pentacubes", "m.cover": "sec:pentacubes eq:cell-cover tab:exact-cover-matrix", "m.wallinfo": "sec:3d" };
    document.querySelectorAll(".math-chip[data-math]").forEach(function (chip) {
      var k = chip.getAttribute("data-math");
      chip.hidden = !show[k];
      ["title", "body", "src", "vars"].forEach(function (a) { chip.removeAttribute("data-math-" + a); });
      chip.setAttribute("data-paper-label", !paperRule && (k === "m.room" || k === "m.wall" || k === "m.roominfo") ? "" : FROM[k] || "");
    });
    var chip = function (k) { return document.querySelector('.math-chip[data-math="' + k + '"]'); };
    if (!paperRule) {
      ["m.room", "m.wall"].forEach(function (k) { chip(k).setAttribute("data-math-title", k + ".f.title"); chip(k).setAttribute("data-math-body", k + ".f.body"); });
    }
    chip("m.tetra").setAttribute("data-math-src", "m.ours");
    if (opened) {
      var c = chip("m.wallinfo"), cubesN = 0;
      opened.pieces.forEach(function (p) { cubesN += p.length; });
      // Upper bounds of the paper under the corner rule: 1633 (hexacubes), 37446 (heptacubes).
      var ub = { 6: 1633, 7: 37446 }[opened.n], vol = G.enclosed([].concat.apply([], opened.pieces), CONN).volume;
      var best = opened.n === 5 && vol === 52 && paperRule, figure = opened.id === "penta_v52";
      c.setAttribute("data-math-vars", JSON.stringify({ k: WALLS.indexOf(opened) + 1, p: opened.pieces.length, n: opened.n, c: cubesN, v: vol, ub: ub }));
      var tetraWall = opened.n === 4;
      c.setAttribute("data-math-body", tetraWall ? (paperRule ? "m.wallinfo.tetra.body" : "m.wallinfo.plain.body") : best ? "m.wallinfo.best.body" : ub && paperRule ? "m.wallinfo.found.body" : "m.wallinfo.paper.body");
      c.setAttribute("data-paper-label", tetraWall ? "" : best && figure ? "sec:pentacubes fig:52" : best ? "sec:pentacubes" : ub && paperRule ? "sec:hexacubes" : "sec:3d");
      if (tetraWall) c.setAttribute("data-math-src", "m.ours");
      if (best) { chip("m.cast").setAttribute("data-math-body", "m.cast52.body"); chip("m.cast").setAttribute("data-paper-label", "sec:pentacubes"); }
    }
    if (b.room) {
      var r = b.room.def, rc = chip("m.roominfo");
      rc.setAttribute("data-math-vars", JSON.stringify({ k: r.room.length, w: r.wall26, w6: r.wall6, p: shapes[r.step].length, c: r.cubes, s: r.cubes - r.wall26, s6: r.cubes - r.wall6 }));
      if (r.room.length === 1) rc.setAttribute("data-math-title", "m.roominfo.title1");
      if (!paperRule) rc.setAttribute("data-math-body", "m.roominfo.f.body");
    }
    if (window.mathChip) window.mathChip.close();
  }

  // ---------- pointer ----------
  var ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  function aim(e) {
    var r = canvas.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
  }

  // What is under the pointer: a placed piece (and the cell beside the face
  // hit), the floor, or nothing.
  function pick(e) {
    aim(e);
    var targets = [cubes, floor].filter(Boolean);
    if (target) targets.push(target);
    var hits = ray.intersectObjects(targets, true);
    for (var i = 0; i < hits.length; i++) {
      var h = hits[i];
      if (h.object === cubes && h.instanceId != null && h.instanceId < cubes.count) {
        var c = instanceCell[h.instanceId];
        if (!c || c[1] >= cut) continue;
        var n = h.face.normal;
        return { piece: instancePiece[h.instanceId], cell: c, point: h.point, next: [c[0] + Math.round(n.x), c[1] + Math.round(n.y), c[2] + Math.round(n.z)] };
      }
      if (target && h.object.parent === target && h.object.isMesh) {
        // A face of the room: build against it.
        var rc = board().room.cells.filter(function (q) { return q[1] < cut; })[target.children.filter(function (o) { return o.isMesh; }).indexOf(h.object)];
        if (!rc) continue;
        var nn = h.face.normal;
        return { piece: null, cell: null, next: [rc[0] + Math.round(nn.x), rc[1] + Math.round(nn.y), rc[2] + Math.round(nn.z)] };
      }
      if (h.object === floor) {
        var o = center(), s = board().space;
        var x = Math.floor(h.point.x + o.x), z = Math.floor(h.point.z + o.z);
        if (x < 0 || z < 0 || x >= s || z >= s) return null;
        return { piece: null, cell: null, next: [x, 0, z] };
      }
    }
    return null;
  }

  // Where a pointer reaches the horizontal plane at height y (in cells).
  function onPlane(e, y) {
    aim(e);
    var plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -y), p = new THREE.Vector3();
    if (!ray.ray.intersectPlane(plane, p)) return null;
    var o = center();
    return [p.x + o.x, p.z + o.z];
  }

  var pointers = new Map(), downAt = null, moved = 0, pinch = 0, drag = null;

  canvas.addEventListener("pointerdown", function (e) {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      downAt = { x: e.clientX, y: e.clientY, type: e.pointerType };
      moved = 0;
      drag = null;
      // A press on the selected piece starts moving it.
      var b = board();
      if (!busy && !cast && !spread && b.sel != null) {
        var h = pick(e);
        // The piece follows the pointer on the level where it was grabbed.
        if (h && h.piece === b.sel) drag = { from: onPlane(e, h.point.y), y: h.point.y, cells: b.pieces[b.sel].cells };
      }
    }
    if (pointers.size === 2) { pinch = dist(); moved = 99; drag = null; dragGhost = null; }
  });
  canvas.addEventListener("pointermove", function (e) {
    var p = pointers.get(e.pointerId);
    if (!p) {
      if (e.pointerType === "mouse" && !busy) hover(e);
      return;
    }
    var dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 2) {
      var d = dist();
      if (pinch) { view.r *= pinch / d; placeCamera(); }
      pinch = d;
      return;
    }
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved <= 6) return;
    if (drag && drag.from) {
      var to = onPlane(e, drag.y);
      if (!to) return;
      var ox = Math.round(to[0] - drag.from[0]), oz = Math.round(to[1] - drag.from[1]);
      var cells = drag.cells.map(function (c) { return [c[0] + ox, c[1], c[2] + oz]; });
      dragGhost = { cells: cells, ok: fits(cells, board().sel), moved: ox || oz };
      drawGhost();
      render();
      return;
    }
    view.theta -= dx * 0.008;
    view.phi -= dy * 0.008;
    placeCamera();
  });
  function end(e) {
    var wasTap = pointers.size === 1 && moved <= 6 && downAt;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = 0;
    if (drag && dragGhost && e.type === "pointerup") {
      var b = board(), p = b.pieces[b.sel], cells = dragGhost.cells, go = dragGhost.moved;
      dragGhost = null;
      drag = null;
      // Dropped where it overlaps, it stays held, in red, like a turn.
      if (go && p) setHeld(cells, "cu.s.moved");
      else draw();
      return;
    }
    drag = null;
    dragGhost = null;
    if (wasTap && e.type === "pointerup") tap(e);
    if (!pointers.size) downAt = null;
  }
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  // The piece in hand stays where it is shown when the pointer leaves the scene, or passes over nothing to build on.
  canvas.addEventListener("wheel", function (e) {
    e.preventDefault();
    view.r *= Math.exp(e.deltaY * 0.0012);
    placeCamera();
  }, { passive: false });
  function dist() {
    var a = Array.from(pointers.values());
    return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1;
  }

  function hover(e) {
    if (cast || board().hand == null) return;
    var h = pick(e);
    if (!h) return;
    cursor = h.next;
    drawGhost();
    render();
  }

  // Whether the pointer is on the piece in hand, where the scene shows it.
  function onHand(e) {
    if (!ghost || !handShown) return false;
    aim(e);
    return ray.intersectObjects(ghost.children, false).length > 0;
  }

  function tap(e) {
    if (busy) { say("cu.s.busy"); return; }
    if (cast) return;
    var b = board(), h;
    if (b.hand != null) {
      // A tap on the piece in hand puts it down where it is shown; a tap on the floor or on a face, there.
      if (onHand(e)) { place(false); return; }
      h = pick(e);
      if (!h) return;
      cursor = h.next;
      place(false);
      if (e.pointerType === "mouse") hover(e);
      return;
    }
    // While the wall is spread, taps only look.
    if (spread) return;
    h = pick(e);
    if (h && h.piece != null) { select(h.piece); return; }
    letGo();
  }

  // ---------- keyboard ----------
  canvas.addEventListener("keydown", function (e) {
    if (busy || cast) return;
    var b = board(), dir = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", PageUp: "rise", PageDown: "sink" }[e.key];
    if (dir) {
      e.preventDefault();
      if (b.sel != null) { moveSelected(arrow(dir)); return; }
      if (b.hand == null) return;
      var s = b.space;
      if (!cursor) cursor = [Math.floor(s / 2), 0, Math.floor(s / 2)];
      var d = arrow(dir), c = [cursor[0] + d[0], cursor[1] + d[1], cursor[2] + d[2]];
      if (inSpace(c)) cursor = c;
      drawGhost();
      render();
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (b.hand != null) { if (!cursor) cursor = [Math.floor(b.space / 2), 0, Math.floor(b.space / 2)]; place(true); }
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName) && e.target.type !== "range") return;
    if (busy) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z")) { e.preventDefault(); undo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var k = e.key;
    if (k === "r" || k === "R") turnBy("y");
    else if (k === "t" || k === "T") turnBy("x");
    else if (k === "q" || k === "Q") { view.theta += 0.2; placeCamera(); }
    else if (k === "e" || k === "E") { view.theta -= 0.2; placeCamera(); }
    else if (k === "+" || k === "=") { view.r *= 0.88; placeCamera(); }
    else if (k === "-" || k === "_") { view.r /= 0.88; placeCamera(); }
    else if (k === "l" || k === "L") setLook(look + 1);
    else if (k === "Delete" || k === "Backspace") { if (board().sel != null) { e.preventDefault(); removeSelected(); } }
    else if (k === "Escape") letGo();
    else if (k === "[" || k === "]") {
      var b = board(), n = shapes[mode].length, i = b.hand == null ? (k === "]" ? n - 1 : 0) : b.hand;
      if (!n) return;
      for (var j = 0; j < n; j++) {
        i = (i + (k === "]" ? 1 : n - 1)) % n;
        if (!isPlaced(i)) { chooseHand(i); return; }
      }
    }
  });

  // ---------- controls ----------
  function guard(fn) { return function () { if (busy) { say("cu.s.busy"); return; } fn.apply(null, arguments); }; }
  $("mode-tetra").addEventListener("click", guard(function () { setMode("tetra"); }));
  $("mode-penta").addEventListener("click", guard(function () { setMode("penta"); }));
  $("mode-hexa").addEventListener("click", guard(function () { setMode("hexa"); }));
  $("mode-hepta").addEventListener("click", guard(function () { setMode("hepta"); }));
  $("play-explore").addEventListener("click", guard(function () { setPlay("explore"); }));
  $("play-wrap").addEventListener("click", guard(function () { setPlay("wrap"); }));
  $("turn").addEventListener("click", guard(function () { turnBy("y"); }));
  $("tip").addEventListener("click", guard(function () { turnBy("x"); }));
  $("delete").addEventListener("click", guard(removeSelected));
  $("undo").addEventListener("click", guard(undo));
  $("clear").addEventListener("click", guard(clearAll));
  $("cast").addEventListener("click", toggleCast);
  $("look").addEventListener("click", function () { setLook(look + 1); });
  document.querySelectorAll("[data-nudge]").forEach(function (btn) {
    btn.addEventListener("click", guard(function () { moveSelected(arrow(btn.getAttribute("data-nudge"))); }));
  });
  $("volume").addEventListener("click", function () { measure(); if (last.volume) sayVolume(); else say("cu.s.none"); });
  $("cut").addEventListener("input", function (e) {
    var v = +e.target.value;
    cut = v >= +e.target.max ? Infinity : v;
    draw();
  });
  $("spread").addEventListener("input", function (e) {
    spread = +e.target.value / 100;
    if (spread) { release(); board().sel = null; board().hand = null; cursor = null; }
    draw();
    ensureVisible();
  });
  document.querySelectorAll("[data-lang-btn]").forEach(function (btn) {
    btn.addEventListener("click", function () { if (window.i18n) window.i18n.setLang(btn.getAttribute("data-lang-btn")); });
  });
  document.addEventListener("fc-langchange", function () {
    document.title = t("cu.docTitle." + mode);
    syncLook();
    syncTray();
    renderWalls();
    renderRooms();
    if (lastSaid) say(lastSaid[0], lastSaid[1]);
  });

  // ---------- files in and out ----------
  // The current wall in the wall-file shape [id, x, y, z] (z up).
  function exportWall() {
    var rows = [[0, 0, 0]], hi = [0, 0, 0];
    board().pieces.forEach(function (p, i) {
      p.cells.forEach(function (c) {
        var r = [i + 1, c[0], c[2], c[1]];
        for (var a = 0; a < 3; a++) hi[a] = Math.max(hi[a], r[a + 1] + 1);
        rows.push(r);
      });
    });
    rows[0] = hi;
    return JSON.stringify(rows);
  }

  // A wall file dropped on the space opens like the walls of the dock.
  canvas.addEventListener("dragover", function (e) { e.preventDefault(); });
  canvas.addEventListener("drop", function (e) {
    e.preventDefault();
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    f.text().then(function (text) {
      var w = window.CubeSolutions.parse(JSON.parse(text));
      var all = [].concat.apply([], w.pieces), lo = [0, 1, 2].map(function (a) { return Math.min.apply(null, all.map(function (c) { return c[a]; })); });
      loadWall({ id: f.name, n: w.pieces[0].length, pieces: w.pieces.map(function (p) { return p.map(function (c) { return [c[0] - lo[0], c[2] - lo[2], c[1] - lo[1]]; }); }) });
    }).catch(function () { say("cu.s.noRoom"); });
  });

  // An SVG of the view: every visible face as a polygon, painter's order,
  // flat shading by face direction. which: "wall", "cast" (the room as a
  // solid) or "both" side by side; by default what the screen shows.
  function exportSvg(which) {
    which = which || (castGoal ? "cast" : "wall");
    if (which === "both") {
      var a = exportSvg("wall"), c = exportSvg("cast");
      var vb = a.match(/viewBox="0 0 (\d+) (\d+)"/), w = +vb[1], h = +vb[2];
      var inner = function (svg) { return svg.replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, ""); };
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + (2 * w) + " " + h + '"><g>' + inner(a) + '</g><g transform="translate(' + w + ' 0)">' + inner(c) + "</g></svg>";
    }
    var r = canvas.getBoundingClientRect(), W = r.width, H = r.height;
    var polys = [], v = new THREE.Vector3(), off = new THREE.Vector3(), pos = new THREE.Vector3();
    var dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    var shade = [0.62, 0.62, 1, 0.4, 0.8, 0.8];
    var keepCast = cast;
    cast = 0;
    var groups = which === "cast"
      ? [{ cells: last.enclosed, color: new THREE.Color(0xffd36e), still: true }]
      : board().pieces.map(function (p) { return { cells: p.cells, color: pieceColor(p, new THREE.Color()), piece: p }; });
    var occ = {};
    groups.forEach(function (g) { g.cells.forEach(function (q) { occ[G.key(q)] = true; }); });
    groups.forEach(function (gr) {
      if (gr.piece) pieceOffset(gr.piece, off); else off.set(0, 0, 0);
      gr.cells.forEach(function (q) {
        if (q[1] >= cut) return;
        cellPos(q, pos).add(off);
        dirs.forEach(function (d, di) {
          if ((!spread || gr.still) && occ[G.key([q[0] + d[0], q[1] + d[1], q[2] + d[2]])]) return;
          var normal = new THREE.Vector3(d[0], d[1], d[2]);
          var faceMid = pos.clone().addScaledVector(normal, CUBE / 2);
          if (camera.position.clone().sub(faceMid).dot(normal) <= 0) return;
          var ax = Math.abs(d[0]) ? [1, 2] : Math.abs(d[1]) ? [0, 2] : [0, 1];
          var corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(function (k) {
            var w2 = faceMid.clone();
            w2.setComponent(ax[0], w2.getComponent(ax[0]) + k[0] * CUBE / 2);
            w2.setComponent(ax[1], w2.getComponent(ax[1]) + k[1] * CUBE / 2);
            return w2;
          });
          var depth = camera.position.distanceTo(faceMid);
          var pts = corners.map(function (w2) { v.copy(w2).project(camera); return ((v.x + 1) / 2 * W).toFixed(2) + "," + ((1 - v.y) / 2 * H).toFixed(2); });
          var f = gr.color.clone().multiplyScalar(shade[di]);
          polys.push({ depth: depth, s: '<polygon points="' + pts.join(" ") + '" fill="#' + f.getHexString() + '" stroke="#0d1117" stroke-width="0.6" stroke-linejoin="round"/>' });
        });
      });
    });
    cast = keepCast;
    polys.sort(function (p, q) { return q.depth - p.depth; });
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W.toFixed(0) + " " + H.toFixed(0) + '">' + polys.map(function (p) { return p.s; }).join("") + "</svg>";
  }

  // Where a cell sits on the screen (its top face, its middle, or the
  // floor under it), for tests.
  function screenOf(c, where) {
    var r = canvas.getBoundingClientRect(), p = cellPos(c, new THREE.Vector3());
    if (where === "top") p.y += CUBE / 2;
    if (where === "floor") p.y = 0;
    p.project(camera);
    return { x: r.left + (p.x + 1) / 2 * r.width, y: r.top + (1 - p.y) / 2 * r.height };
  }

  window.cubeLab = {
    svg: exportSvg,
    exportWall: exportWall,
    conn: CONN,
    screenOf: screenOf,
    // For tests: what a press at (x, y) would hit.
    hit: function (x, y) { var h = pick({ clientX: x, clientY: y }); return h ? { piece: h.piece, next: h.next } : null; },
    setView: function (theta, phi, r) { view.theta = theta; view.phi = phi; if (r) view.r = r; placeCamera(); },
    loadWall: function (id) { var w = WALLS.find(function (x) { return x.id === id; }); if (w) loadWall(w); },
    setMode: setMode,
    setPlay: setPlay,
    select: function (i) { select(i); },
    toggleCast: toggleCast,
    setLook: setLook,
    // For tests: how the cubes are drawn. The widths of the cubes (in cells), whether the material lets the room show through; with `deep`, how far apart cubes of
    // different pieces stand, and the widest gap between two cubes of one piece that share a face.
    looks: function (deep) {
      var m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), widths = {}, boxes = [];
      for (var i = 0; i < cubes.count; i++) {
        cubes.getMatrixAt(i, m);
        m.decompose(p, q, sc);
        if (sc.x < 0.01) continue;
        [sc.x, sc.y, sc.z].forEach(function (v) { widths[(v * CUBE).toFixed(3)] = true; });
        if (deep) boxes.push({ piece: instancePiece[i], cell: instanceCell[i], c: [p.x, p.y, p.z], h: [sc.x * CUBE / 2, sc.y * CUBE / 2, sc.z * CUBE / 2] });
      }
      var out = { look: look, thumbOwnMaterial: thumbMat !== cubeMat && !thumbMat.transparent, roomSolid: room && room.material === solidMat ? room.count : 0, widths: Object.keys(widths).sort(), transparent: cubeMat.transparent, depthWrite: cubeMat.depthWrite, see: seeUniform.value, doubleSided: cubeMat.side === THREE.DoubleSide };
      if (deep) {
        var apart = Infinity, joined = 0, sharing = 0;
        for (var a = 0; a < boxes.length; a++) for (var b = a + 1; b < boxes.length; b++) {
          var A = boxes[a], B = boxes[b], gap = -Infinity, step = Math.abs(A.cell[0] - B.cell[0]) + Math.abs(A.cell[1] - B.cell[1]) + Math.abs(A.cell[2] - B.cell[2]);
          for (var k = 0; k < 3; k++) gap = Math.max(gap, Math.abs(A.c[k] - B.c[k]) - A.h[k] - B.h[k]);
          if (A.piece !== B.piece) apart = Math.min(apart, gap);
          else if (step === 1) { sharing++; joined = Math.max(joined, Math.abs(gap)); }
        }
        out.apart = apart;
        out.joined = joined;
        out.sharing = sharing;
      }
      return out;
    },
    rooms: function () { return ROOMS.map(function (r) { return { id: r.id, step: r.step, room: r.room, witness: r.witness }; }); },
    // For tests: put pieces (lists of cells, shifted by `off`) on the board.
    place: function (list, off) {
      var b = board(), byCanon = {};
      off = off || [0, 0, 0];
      shapes[mode].forEach(function (sh) { byCanon[sh.canon] = sh.index; });
      list.forEach(function (cells) {
        b.pieces.push({ shape: byCanon[G.canon(cells)], cells: cells.map(function (c) { return [c[0] + off[0], c[1] + off[1], c[2] + off[2]]; }) });
      });
      measure();
      draw();
      ensureVisible();
    },
    state: function () {
      var b = board(), dist = camera.position.distanceTo(view.target);
      return { play: play, room: b.room ? b.room.id : null, roomCells: b.room ? b.room.cells : null, solved: solved, busy: busy,
        cast: cast, castGoal: castGoal, mode: mode, hand: b.hand, sel: b.sel, orient: b.orient, cursor: cursor, shown: handShown,
        undo: b.undo.length, volume: last.volume, regions: last.regions, camR: dist, minR: view.minR, frames: frames, look: look,
        camTarget: view.target.toArray(), clash: b.sel != null && b.pieces[b.sel] ? !!b.pieces[b.sel].clash : false,
        pieces: b.pieces.map(function (p) { return { shape: p.shape, cells: p.cells }; }) };
    }
  };

  // ---------- size and loop ----------
  function resize() {
    var r = canvas.getBoundingClientRect();
    renderer.setSize(r.width, r.height, false);
    camera.aspect = r.width / Math.max(1, r.height);
    camera.updateProjectionMatrix();
    // Framed once; later (a phone's pad replacing the tray, a turned screen) the view
    // stays as the visitor left it unless what is built would leave the picture.
    var b = board();
    if (!framed || !(b.pieces.length || b.room)) { framed = true; fit(); } else ensureVisible();
  }
  var framed = false;
  window.addEventListener("resize", resize);
  if (window.ResizeObserver) new ResizeObserver(function () { resize(); }).observe(canvas);

  // Draw only when something changed or moves.
  var frames = 0;
  function loop(now) {
    if (tween) {
      var q = Math.min(1, (now - tween.start) / 380), e = q * q * (3 - 2 * q);
      view.r = tween.from.r + (tween.to.r - tween.from.r) * e;
      view.target.lerpVectors(tween.from.t, tween.to.t, e);
      placeCamera();
      if (q >= 1) tween = null;
    }
    if (castAnim) {
      var k = Math.min(1, (now - castAnim.start) / 1100);
      cast = castAnim.from + (castGoal - castAnim.from) * k;
      if (k >= 1) { castAnim = null; if (!busy) fit(); }
      draw();
    }
    if (burst) {
      var u = (now - burst.userData.start) / 900, pos = burst.geometry.attributes.position, dirs = burst.userData.dirs, m = burst.userData.mid;
      for (var i = 0; i < pos.count; i++) pos.setXYZ(i, m.x + dirs[3 * i] * u * 4, m.y + dirs[3 * i + 1] * u * 4, m.z + dirs[3 * i + 2] * u * 4);
      pos.needsUpdate = true;
      burst.material.opacity = Math.max(0, 1 - u);
      dirty = true;
      if (u >= 1) {
        world.remove(burst);
        burst = null;
        // A short look at the room alone, then the wall comes back.
        busy = false;
        document.body.removeAttribute("data-busy");
        castGoal = 1;
        castAnim = { start: now, from: 0 };
        busy = true;
        document.body.setAttribute("data-busy", "");
        window.setTimeout(function () {
          castGoal = 0;
          castAnim = { start: performance.now(), from: cast };
          window.setTimeout(function () { busy = false; document.body.removeAttribute("data-busy"); draw(); }, 1150);
        }, 1500);
      }
    }
    if (dirty) { renderer.render(scene, camera); frames++; dirty = false; }
    requestAnimationFrame(loop);
  }

  renderWalls();
  syncLook();
  refresh();
  resize();
  say("cu.s.start");
  requestAnimationFrame(loop);
  var linkedWall = wallFromLink();
  if (linkedWall) loadWall(linkedWall);
})();
