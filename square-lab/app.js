/* Fence Challenge · square lab: 12 pentominoes on a 20 x 20 board. */
(function () {
  "use strict";

  const BOARD_SIZE = 20;
  // A pointer that travels less than this (CSS px) is a tap, not a drag.
  const TAP_SLOP_MOUSE = 6;
  const TAP_SLOP_TOUCH = 10;

  // "Continue on screen" from the camera page (see ../camera/view.js).
  const PAPER_IMPORT_KEY = "fc-paper-import";
  // Printed boards whose pieces can land here: the 20 x 20 kit with its own
  // corner marks, and the classic kit (corner ids 50 to 53).
  const PAPER_BOARDS = new Set(["sq20", "sq20-classic"]);
  const CAMERA_BOARD = "sq20";
  window.FC_CAMERA_BOARD = CAMERA_BOARD;

  // One column below this width; must match the media query in styles.css.
  const COMPACT_LAYOUT_QUERY = "(max-width: 1180px)";
  // Phones held sideways: board on the left, pieces on its right; must match
  // the media query in styles.css.
  const SIDEWAYS_LAYOUT_QUERY = "(orientation: landscape) and (max-height: 500px)";
  // Sideways sizes (see syncSidewaysLayout).
  const SIDE_EDGE = 10;
  const SIDE_STRIP = 56;
  const SIDE_GAP = 8;
  const SIDE_BOARD_GAP = 16;
  const SIDE_BAR = 56;
  const SIDE_BRAND_GAP = 16;
  const SIDE_MIN_CHIP = 44;
  const SIDE_BOARD_SHARE = 0.52;
  // The trophies (trophies.js): one for the configuration on the board, the order of the twelve pieces around the inside,
  // won by a closed fence that reaches the best area that configuration allows, and one for the best fence of all; dark
  // until won, then kept on the device. Nothing is written under them.
  // The area's room beside its neighbours, and its number's smallest size (as in play-ui.js).
  const AREA_GAP = 8;
  const AREA_NUM_MIN = 16;

  // Board cells for ../fence-analysis.js, built on first use.
  let fenceBoard = null;

  const PIECE_DEFINITIONS = {
    F: [
      [1, 0],
      [0, 1],
      [1, 1],
      [1, 2],
      [2, 2],
    ],
    I: [
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
      [0, 4],
    ],
    L: [
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 3],
    ],
    P: [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
      [0, 2],
    ],
    N: [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 2],
      [1, 3],
    ],
    T: [
      [0, 0],
      [1, 0],
      [2, 0],
      [1, 1],
      [1, 2],
    ],
    U: [
      [0, 0],
      [2, 0],
      [0, 1],
      [1, 1],
      [2, 1],
    ],
    V: [
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 2],
      [2, 2],
    ],
    W: [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 2],
      [2, 2],
    ],
    X: [
      [1, 0],
      [0, 1],
      [1, 1],
      [2, 1],
      [1, 2],
    ],
    Y: [
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 1],
    ],
    Z: [
      [0, 0],
      [1, 0],
      [1, 1],
      [1, 2],
      [2, 2],
    ],
  };

  // Each piece keeps its own colour.
  const PIECE_COLORS = {
    F: "#ff6b6b",
    I: "#f59f00",
    L: "#ffd43b",
    N: "#38d9a9",
    P: "#94d82d",
    T: "#22b8cf",
    U: "#4dabf7",
    V: "#748ffc",
    W: "#9775fa",
    X: "#da77f2",
    Y: "#f06595",
    Z: "#ffa8a8",
  };

  // Pieces are named by the letters used in the paper.
  const PENTOMINOES = Object.keys(PIECE_DEFINITIONS).map((id) => ({
    id,
    color: PIECE_COLORS[id],
    cells: PIECE_DEFINITIONS[id],
  }));

  // The enclosed inside glows neon green; cells the outside reaches through
  // a corner are tinted violet.
  const INSIDE_FILL = "rgba(46, 207, 153, 0.55)";
  const INSIDE_GLOW = "rgba(46, 207, 153, 0.85)";
  const INSIDE_GLOW_FILL = "rgba(46, 207, 153, 0.5)";
  const LEAK_FILL = "rgba(178, 120, 255, 0.35)";

  const PIECE_BY_ID = new Map(PENTOMINOES.map((piece) => [piece.id, piece]));

  const dom = {
    gamePanel: document.getElementById("panel-game"),
    pieceTray: document.getElementById("piece-tray"),
    gameStatus: document.getElementById("game-status"),
    areaValue: document.getElementById("area-value"),
    rotatePiece: document.getElementById("rotate-piece"),
    flipPiece: document.getElementById("flip-piece"),
    clearBoard: document.getElementById("clear-board"),
    detectGameArea: document.getElementById("detect-game-area"),
    gameBoard: document.getElementById("game-board"),
    gameToolbar: document.querySelector("#panel-game .game-toolbar"),
    cameraToggle: document.getElementById("camera-toggle"),
    shelf: document.getElementById("shelf"),
    trophyConfig: document.getElementById("trophy-config"),
    trophyGlobal: document.getElementById("trophy-global"),
    trophyStatus: document.getElementById("trophy-status"),
    case: document.getElementById("case"),
    casePanel: document.getElementById("case-panel"),
    caseClose: document.getElementById("case-close"),
    caseCount: document.getElementById("case-count"),
    caseSaved: document.getElementById("case-saved"),
    caseGlobals: document.getElementById("case-globals"),
    caseSeen: document.getElementById("case-seen"),
    caseGrid: document.getElementById("case-grid"),
    cameraFrame: document.getElementById("board-camera-frame"),
    cameraHost: document.getElementById("board-camera-host"),
  };

  const gameCtx = dom.gameBoard.getContext("2d");

  const gameState = {
    activePieceId: null,
    // A piece just placed from the tray: the next tap on it selects it instead of removing it.
    freshPieceId: null,
    placedPieces: new Map(),
    drag: null,
    occupiedBy: makeNullGrid(),
    interiorKeys: new Set(),
    leakKeys: new Set(),
    analysis: null,
    layout: null,
    status: null,
  };

  const pieceButtons = new Map();

  // What the player has won (kept on the device, trophies.js), the storage it lives in, whether this browser keeps it (there is a
  // storage and the last save went through: the saving icon of the case says so), and the configuration now on the board.
  const trophies = { state: null, storage: null, kept: false, order: null, opener: null, seen: null };

  // The camera view inside the board (../camera/inboard.js), while it is open.
  const cameraState = {
    view: null,
    frameKey: "",
    auto: false, // opened by the page (a printed sheet's QR code), not by a tap
    hushed: null, // a view closed without a message
  };

  init();

  function init() {
    buildPieceTray();
    initTrophies();
    bindLanguageButtons();
    bindGameControls();
    bindCamera();
    updatePieceTrayState();
    updateGameMetrics();
    setStatus("sq.s.start");
    relayout();

    window.addEventListener("resize", relayout);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(relayout);
    }
    // Sideways, the area moves aside when it grows (a longer word, more digits).
    if (window.ResizeObserver) {
      new ResizeObserver(() => {
        if (window.matchMedia(SIDEWAYS_LAYOUT_QUERY).matches) {
          centreSidewaysArea();
        }
      }).observe(dom.detectGameArea);
    }

    document.addEventListener("fc-langchange", () => {
      renderTrophies();
      if (!dom.case.hidden) renderCase();
      localizePieceTray();
      localizeCameraToggle();
      renderStatus();
      relayout();
    });

    window.addEventListener("hashchange", importFromPaper);
    importFromPaper();
    window.addEventListener("hashchange", cameraFromSheet);
    cameraFromSheet();
  }

  function relayout() {
    syncGameLayoutSize();
    renderGameBoard();
    placeCameraFrame();
  }

  function t(key, vars) {
    return window.i18n ? window.i18n.t(key, vars) : key;
  }

  function bindLanguageButtons() {
    for (const button of document.querySelectorAll("[data-lang-btn]")) {
      button.addEventListener("click", () => {
        if (window.i18n) window.i18n.setLang(button.getAttribute("data-lang-btn"));
      });
    }
  }

  function bindGameControls() {
    dom.rotatePiece.addEventListener("click", () => {
      rotateSelectedPiece();
    });

    dom.flipPiece.addEventListener("click", () => {
      flipSelectedPiece();
    });

    dom.clearBoard.addEventListener("click", () => {
      gameState.activePieceId = null;
      gameState.freshPieceId = null;
      gameState.placedPieces.clear();
      gameState.drag = null;
      gameState.occupiedBy = makeNullGrid();
      measureLive();
      updatePieceTrayState();
      updateGameMetrics();
      renderGameBoard();
      setStatus("sq.s.cleared");
    });

    dom.detectGameArea.addEventListener("click", () => {
      runGameAreaDetection();
    });

    dom.gameBoard.addEventListener("pointerdown", (event) => {
      const cell = eventToCell(event, dom.gameBoard, gameState.layout);
      if (!cell) {
        return;
      }

      const occupant = gameState.occupiedBy[cell.y][cell.x];
      if (!occupant || !gameState.placedPieces.has(occupant)) {
        return;
      }

      const wasActive = gameState.activePieceId === occupant && gameState.freshPieceId !== occupant;
      gameState.freshPieceId = null;
      gameState.activePieceId = occupant;
      startDraggingPiece(occupant, cell, event.pointerId);
      if (gameState.drag) {
        gameState.drag.downX = event.clientX;
        gameState.drag.downY = event.clientY;
        gameState.drag.slop = event.pointerType === "touch" ? TAP_SLOP_TOUCH : TAP_SLOP_MOUSE;
        gameState.drag.moved = false;
        gameState.drag.wasActive = wasActive;
      }
      dom.gameBoard.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    dom.gameBoard.addEventListener("pointermove", (event) => {
      if (gameState.drag && gameState.drag.pointerId === event.pointerId) {
        if (!gameState.drag.moved) {
          const mdx = event.clientX - gameState.drag.downX;
          const mdy = event.clientY - gameState.drag.downY;
          const slop = gameState.drag.slop;
          if (mdx * mdx + mdy * mdy > slop * slop) gameState.drag.moved = true;
        }
        gameState.drag.pointerCell = eventToCell(event, dom.gameBoard, gameState.layout);
        renderGameBoard();
        return;
      }

      if (!gameState.drag) {
        const cell = eventToCell(event, dom.gameBoard, gameState.layout);
        const overPiece = cell && gameState.placedPieces.has(gameState.occupiedBy[cell.y][cell.x]);
        dom.gameBoard.style.cursor = overPiece ? "grab" : "crosshair";
      }
    });

    dom.gameBoard.addEventListener("pointerup", (event) => {
      if (gameState.drag && gameState.drag.pointerId === event.pointerId) {
        gameState.drag.pointerCell = eventToCell(event, dom.gameBoard, gameState.layout);
        if (!gameState.drag.moved && gameState.drag.wasActive) {
          // A tap on the selected piece removes it (the touch equivalent of Delete).
          deleteDraggedPiece();
        } else if (!gameState.drag.moved) {
          // A tap on any other piece selects it and leaves it where it is.
          finishDraggingPiece(true, "sq.s.selected");
        } else {
          finishDraggingPiece();
        }
        if (dom.gameBoard.hasPointerCapture(event.pointerId)) {
          dom.gameBoard.releasePointerCapture(event.pointerId);
        }
      }
    });

    dom.gameBoard.addEventListener("pointercancel", () => {
      if (!gameState.drag) {
        return;
      }
      finishDraggingPiece(true);
    });

    window.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (!dom.case.hidden) {
        return; // the trophy case is open: the keys belong to it
      }
      const tag = document.activeElement ? document.activeElement.tagName : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        return;
      }

      const dir = window.FencePlay ? window.FencePlay.arrowOf(event, dom.gameBoard) : null;
      if (dir) {
        if (!gameState.activePieceId || gameState.drag) {
          return;
        }
        event.preventDefault();
        moveActivePiece(dir);
        return;
      }

      const key = event.key.toLowerCase();
      if (key === "r") {
        event.preventDefault();
        rotateSelectedPiece();
      } else if (key === "f") {
        event.preventDefault();
        flipSelectedPiece();
      } else if ((key === "delete" || key === "backspace") && !gameState.drag && gameState.activePieceId) {
        event.preventDefault();
        removeActivePiece();
      }
    });
  }

  function buildPieceTray() {
    dom.pieceTray.innerHTML = "";

    for (const piece of PENTOMINOES) {
      const button = document.createElement("button");
      button.className = "piece-btn";
      button.type = "button";
      button.setAttribute("data-piece-id", piece.id);

      const preview = document.createElement("canvas");
      preview.width = 64;
      preview.height = 64;
      preview.className = "piece-preview";
      preview.setAttribute("aria-hidden", "true");
      drawPiecePreview(preview, piece);

      button.append(preview);
      button.addEventListener("pointerdown", (event) => onChipDown(event, piece.id));
      button.addEventListener("click", () => {
        if (window.FencePlay && window.FencePlay.afterTrayDrag()) {
          return;
        }
        handlePieceSelection(piece.id);
      });

      pieceButtons.set(piece.id, button);
      dom.pieceTray.append(button);
    }
    localizePieceTray();
  }

  // A chip dragged onto the board: the piece lands under the finger, centred
  // on it, at the nearest free place, and follows it until release.
  function onChipDown(event, pieceId) {
    if (!window.FencePlay || gameState.drag || cameraState.view) {
      return;
    }
    let dragged = false;
    window.FencePlay.trayDrag(event, dom.gameBoard, (e) => {
      const cell = eventToCell(e, dom.gameBoard, gameState.layout);
      if (!cell) {
        return;
      }
      const piece = PIECE_BY_ID.get(pieceId);
      const placed = gameState.placedPieces.get(pieceId);
      const rotation = placed ? placed.rotation : 0;
      const flipped = placed ? placed.flipped : false;
      const relativeCells = getOrientedCells(piece.cells, rotation, flipped);
      const w = Math.max(...relativeCells.map((c) => c.x));
      const h = Math.max(...relativeCells.map((c) => c.y));
      const ax = cell.x - Math.floor(w / 2);
      const ay = cell.y - Math.floor(h / 2);
      if (placed) {
        gameState.placedPieces.delete(pieceId);
        rebuildGameOccupancy();
      }
      if (canPlaceCells(relativeCells, ax, ay)) {
        gameState.placedPieces.set(pieceId, buildPlacedPiece(piece, rotation, flipped, relativeCells, ax, ay));
        dragged = true;
      } else if (placed) {
        gameState.placedPieces.set(pieceId, placed);
      }
      if (gameState.placedPieces.has(pieceId)) {
        gameState.activePieceId = pieceId;
      }
      rebuildGameOccupancy();
      measureLive();
      updateGameMetrics();
      renderGameBoard();
    }, () => {
      if (!gameState.placedPieces.has(pieceId)) {
        return;
      }
      gameState.activePieceId = pieceId;
      if (dragged) {
        gameState.freshPieceId = pieceId; // the next tap on it only selects it
        setStatus("sq.s.added", { name: pieceId });
      }
      updatePieceTrayState();
      renderGameBoard();
    });
  }

  function localizePieceTray() {
    for (const [id, button] of pieceButtons) {
      const label = t("sq.piece", { name: id });
      button.setAttribute("aria-label", label);
      button.title = label;
    }
  }

  function drawPiecePreview(canvas, piece) {
    const ctx = canvas.getContext("2d");
    const cells = normalizeCells(piece.cells);
    const maxX = Math.max(...cells.map((cell) => cell.x));
    const maxY = Math.max(...cells.map((cell) => cell.y));
    // Every piece at the same scale, the longest (5 cells) filling the chip.
    const cellSize = Math.floor((canvas.width - 4) / 5);
    canvas.dataset.cell = String(cellSize);
    const pieceWidth = (maxX + 1) * cellSize;
    const pieceHeight = (maxY + 1) * cellSize;
    const ox = Math.floor((canvas.width - pieceWidth) / 2);
    const oy = Math.floor((canvas.height - pieceHeight) / 2);

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const cell of cells) {
      const px = ox + cell.x * cellSize;
      const py = oy + cell.y * cellSize;
      ctx.fillStyle = piece.color;
      ctx.fillRect(px + 1, py + 1, cellSize - 2, cellSize - 2);
      ctx.strokeStyle = "rgba(255,255,255,0.4)";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(px + 1.5, py + 1.5, cellSize - 3, cellSize - 3);
    }
  }

  function handlePieceSelection(pieceId) {
    if (gameState.drag) {
      setStatus("sq.s.releaseFirst");
      return;
    }

    if (gameState.placedPieces.has(pieceId)) {
      gameState.activePieceId = pieceId;
      gameState.freshPieceId = null;
      setStatus("sq.s.selected", { name: pieceId });
      updatePieceTrayState();
      renderGameBoard();
      return;
    }

    autoPlacePiece(pieceId);
  }

  function rotateSelectedPiece() {
    if (gameState.drag) {
      setStatus("sq.s.releaseFirst");
      return;
    }
    if (!tryTransformActivePiece({ rotate: true })) {
      setStatus("sq.s.selectFirst");
    }
  }

  function flipSelectedPiece() {
    if (gameState.drag) {
      setStatus("sq.s.releaseFirst");
      return;
    }
    if (!tryTransformActivePiece({ flip: true })) {
      setStatus("sq.s.selectFirst");
    }
  }

  function removeActivePiece() {
    const pieceId = gameState.activePieceId;
    if (!pieceId || !gameState.placedPieces.has(pieceId)) {
      return;
    }
    gameState.placedPieces.delete(pieceId);
    gameState.activePieceId = null;
    gameState.freshPieceId = null;
    rebuildGameOccupancy();
    measureLive();
    updatePieceTrayState();
    updateGameMetrics();
    renderGameBoard();
    setStatus("sq.s.removed", { name: pieceId });
  }

  function autoPlacePiece(pieceId) {
    const piece = PIECE_BY_ID.get(pieceId);
    if (!piece) {
      return;
    }

    const relativeCells = getOrientedCells(piece.cells, 0, false);
    const anchor = findCentralAnchorForCells(relativeCells);
    if (!anchor) {
      setStatus("sq.s.noSpace", { name: pieceId });
      return;
    }

    const placed = buildPlacedPiece(piece, 0, false, relativeCells, anchor.x, anchor.y);
    gameState.placedPieces.set(piece.id, placed);
    gameState.activePieceId = piece.id;
    gameState.freshPieceId = piece.id;
    rebuildGameOccupancy();
    measureLive();
    updatePieceTrayState();
    updateGameMetrics();
    renderGameBoard();
    setStatus("sq.s.added", { name: pieceId });
  }

  function findCentralAnchorForCells(relativeCells) {
    const maxX = Math.max(...relativeCells.map((cell) => cell.x));
    const maxY = Math.max(...relativeCells.map((cell) => cell.y));
    const center = (BOARD_SIZE - 1) / 2;
    let nearest = null;

    for (let y = 0; y < BOARD_SIZE; y += 1) {
      for (let x = 0; x < BOARD_SIZE; x += 1) {
        if (!canPlaceCells(relativeCells, x, y)) {
          continue;
        }
        const cx = x + maxX / 2;
        const cy = y + maxY / 2;
        const distance = Math.abs(cx - center) + Math.abs(cy - center);
        if (!nearest || distance < nearest.distance) {
          nearest = { x, y, distance };
        }
      }
    }

    return nearest ? { x: nearest.x, y: nearest.y } : null;
  }

  function tryTransformActivePiece({ rotate = false, flip = false }) {
    const pieceId = gameState.activePieceId;
    if (!pieceId) {
      return false;
    }
    const placed = gameState.placedPieces.get(pieceId);
    if (!placed) {
      return false;
    }

    const piece = PIECE_BY_ID.get(pieceId);
    const nextRotation = rotate ? (placed.rotation + 1) % 4 : placed.rotation;
    const nextFlipped = flip ? !placed.flipped : placed.flipped;
    const relativeCells = getOrientedCells(piece.cells, nextRotation, nextFlipped);
    const anchor = anchorFromPlacedPiece(placed);

    gameState.placedPieces.delete(pieceId);
    rebuildGameOccupancy();
    const canTransform = canPlaceCells(relativeCells, anchor.x, anchor.y);
    if (canTransform) {
      const updated = buildPlacedPiece(piece, nextRotation, nextFlipped, relativeCells, anchor.x, anchor.y);
      gameState.placedPieces.set(pieceId, updated);
      gameState.freshPieceId = pieceId; // the next tap on it only selects it
      setStatus(rotate ? "sq.s.rotated" : "sq.s.flipped", { name: pieceId });
    } else {
      gameState.placedPieces.set(pieceId, placed);
      setStatus(rotate ? "sq.s.cannotRotate" : "sq.s.cannotFlip", { name: pieceId });
    }

    rebuildGameOccupancy();
    measureLive();
    updatePieceTrayState();
    updateGameMetrics();
    renderGameBoard();
    return true;
  }

  // Arrow keys: the active piece goes to the nearest free place that way.
  function moveActivePiece(dir) {
    const pieceId = gameState.activePieceId;
    const placed = pieceId ? gameState.placedPieces.get(pieceId) : null;
    if (!placed) {
      return false;
    }
    const anchor = anchorFromPlacedPiece(placed);
    const relativeCells = placed.cells.map((cell) => ({ x: cell.x - anchor.x, y: cell.y - anchor.y }));
    gameState.placedPieces.delete(pieceId);
    rebuildGameOccupancy();
    let target = null;
    for (let k = 1; k < BOARD_SIZE && !target; k += 1) {
      const ax = anchor.x + dir.x * k;
      const ay = anchor.y + dir.y * k;
      if (canPlaceCells(relativeCells, ax, ay)) {
        target = { x: ax, y: ay };
      }
    }
    if (target) {
      const piece = PIECE_BY_ID.get(pieceId);
      gameState.placedPieces.set(pieceId, buildPlacedPiece(piece, placed.rotation, placed.flipped, relativeCells, target.x, target.y));
      gameState.freshPieceId = pieceId; // the next tap on it only selects it
      setStatus("sq.s.moved", { name: pieceId });
    } else {
      gameState.placedPieces.set(pieceId, placed);
    }
    rebuildGameOccupancy();
    if (target) {
      measureLive();
      updatePieceTrayState();
      updateGameMetrics();
      renderGameBoard();
    }
    return !!target;
  }

  function anchorFromPlacedPiece(placed) {
    return {
      x: Math.min(...placed.cells.map((cell) => cell.x)),
      y: Math.min(...placed.cells.map((cell) => cell.y)),
    };
  }

  function canPlaceCells(cells, anchorX, anchorY) {
    for (const cell of cells) {
      const x = anchorX + cell.x;
      const y = anchorY + cell.y;
      if (!isInsideBoard(x, y)) {
        return false;
      }
      if (gameState.occupiedBy[y][x]) {
        return false;
      }
    }
    return true;
  }

  function rebuildGameOccupancy() {
    gameState.occupiedBy = makeNullGrid();
    for (const placed of gameState.placedPieces.values()) {
      for (const cell of placed.cells) {
        gameState.occupiedBy[cell.y][cell.x] = placed.id;
      }
    }
  }

  function runGameAreaDetection() {
    measureLive();
    updateGameMetrics();
    renderGameBoard();
    setStatus(...areaStatus(gameState.analysis));
  }

  // The area is measured after every change to the board, as on the hub; a
  // tap on the area pill reads the verdict out.
  function measureLive() {
    const occupied = new Set();
    for (let y = 0; y < BOARD_SIZE; y += 1) {
      for (let x = 0; x < BOARD_SIZE; x += 1) {
        if (gameState.occupiedBy[y][x]) {
          occupied.add(keyOf(x, y));
        }
      }
    }
    const analysis = analyzeFence(occupied);
    gameState.analysis = analysis;
    gameState.interiorKeys = new Set(analysis.interiorKeys);
    gameState.leakKeys = new Set(analysis.leakKeys);
  }

  // The verdict uses the shared rule (../fence-analysis.js), the same one the
  // hub and the camera use, on the lab's occupancy.
  function analyzeFence(occupied) {
    const lattice = window.LatticeSquare;
    if (!fenceBoard) {
      fenceBoard = lattice.buildBoard({ size: BOARD_SIZE });
    }
    const result = window.FenceAnalysis.analyze({ board: fenceBoard, lattice, occupied });
    return {
      totalArea: result.area,
      regionCount: result.regionCount,
      interiorKeys: [...result.enclosedSet],
      leakKeys: [...result.leakCells],
      cornerLeak: result.cornerLeak,
    };
  }

  function areaStatus(analysis) {
    const area = analysis.totalArea;
    const count = analysis.regionCount;
    if (area === 0) {
      return analysis.cornerLeak ? ["sq.s.leak"] : ["sq.s.noArea"];
    }
    if (count === 1) {
      const key = analysis.cornerLeak ? "sq.s.fenceLeak" : "sq.s.fence";
      return [area === 1 ? key + "1" : key, { area }];
    }
    return [analysis.cornerLeak ? "sq.s.pocketsLeak" : "sq.s.pockets", { area, count }];
  }


  // Wide screens: the board is as large as the screen allows, with the
  // pieces on its left and a narrow margin on its right (sizes in styles.css).
  // Narrow screens stack everything in one column and need no sizes here.
  function syncGameLayoutSize() {
    const panel = dom.gamePanel;
    const toolbar = dom.gameToolbar;
    if (!panel || !toolbar) {
      return;
    }

    if (window.matchMedia(SIDEWAYS_LAYOUT_QUERY).matches) {
      panel.style.removeProperty("--toolbar-height");
      syncSidewaysLayout();
      return;
    }

    if (window.matchMedia(COMPACT_LAYOUT_QUERY).matches) {
      panel.style.removeProperty("--board-size");
      panel.style.removeProperty("--toolbar-height");
      return;
    }

    const panelRect = panel.getBoundingClientRect();
    if (!panelRect.width || !panelRect.height) {
      return;
    }

    const panelStyles = getComputedStyle(panel);
    const labelWidth = Number.parseFloat(panelStyles.getPropertyValue("--label-width")) || 26;
    const dockWidth = Number.parseFloat(panelStyles.getPropertyValue("--dock-width")) || 58;
    const dockGap = Number.parseFloat(panelStyles.getPropertyValue("--dock-gap")) || 6;
    const paddingX = (Number.parseFloat(panelStyles.paddingLeft) || 0) + (Number.parseFloat(panelStyles.paddingRight) || 0);
    const paddingY = (Number.parseFloat(panelStyles.paddingTop) || 0) + (Number.parseFloat(panelStyles.paddingBottom) || 0);

    const toolbarHeight = Math.ceil(toolbar.getBoundingClientRect().height) || 44;
    const bar = panel.querySelector(".game-bar");
    const barHeight = bar ? Math.ceil(bar.getBoundingClientRect().height) || 56 : 0;
    const rowGap = 8;
    const safetyPad = 6;
    const sideWidth = labelWidth + dockWidth + dockGap * 2;
    const availableWidth = panelRect.width - paddingX - sideWidth - safetyPad;
    const availableHeight = panelRect.height - paddingY - toolbarHeight - barHeight - rowGap * 2 - safetyPad;
    const boardSize = clamp(Math.floor(Math.min(availableWidth, availableHeight)), 320, 1200);

    panel.style.setProperty("--board-size", `${boardSize}px`);
    panel.style.setProperty("--toolbar-height", `${toolbarHeight}px`);
  }

  // Phones held sideways (styles.css): a strip 56 px tall on top; under it,
  // 10 px from the left edge, the board in a square box as tall as the room
  // allows and at most 52 % of the screen's width; 16 px to its right, the
  // pieces' column: the chips as large as they fit (8 px apart), then erase
  // and the camera, then the credit 16 px under them. Where chips of 44 px
  // cannot all fit beside that board, the board gives them the room.
  function syncSidewaysLayout() {
    const panel = dom.gamePanel;
    const rect = panel.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return;
    }
    const room = rect.height - SIDE_STRIP - SIDE_GAP - SIDE_EDGE;
    const columnWidth = (board) => rect.width - 2 * SIDE_EDGE - SIDE_BOARD_GAP - board;
    const brand = panel.querySelector(".side-brand");
    const chipsHeight = () => {
      const brandHeight = brand ? Math.ceil(brand.getBoundingClientRect().height) : 44;
      return room - SIDE_GAP - SIDE_BAR - SIDE_BRAND_GAP - Math.max(44, brandHeight);
    };

    let board = Math.max(0, Math.floor(Math.min(room, SIDE_BOARD_SHARE * rect.width)));
    panel.style.setProperty("--board-size", `${board}px`);
    let grid = chipGrid(columnWidth(board), chipsHeight());

    if (grid.size < SIDE_MIN_CHIP) {
      const height = chipsHeight();
      let roomier = 0;
      for (let cols = 1; cols <= PENTOMINOES.length; cols += 1) {
        const rows = Math.ceil(PENTOMINOES.length / cols);
        if (rows * SIDE_MIN_CHIP + (rows - 1) * SIDE_GAP > height) {
          continue;
        }
        const width = cols * SIDE_MIN_CHIP + (cols - 1) * SIDE_GAP;
        roomier = Math.max(roomier, Math.min(board, Math.floor(columnWidth(0) - width)));
      }
      if (roomier > 0) {
        board = roomier;
        panel.style.setProperty("--board-size", `${board}px`);
        grid = chipGrid(columnWidth(board), chipsHeight());
      }
    }

    panel.style.setProperty("--side-chip", `${Math.max(1, grid.size)}px`);
    panel.style.setProperty("--side-cols", String(grid.cols));
    centreSidewaysArea();
  }

  // The largest square chips that show all the pieces in a box, 8 px apart,
  // and how many go in a row.
  function chipGrid(width, height) {
    const count = PENTOMINOES.length;
    let best = { size: 0, cols: count };
    for (let cols = 1; cols <= count; cols += 1) {
      const rows = Math.ceil(count / cols);
      const size = Math.floor(Math.min((width - (cols - 1) * SIDE_GAP) / cols, (height - (rows - 1) * SIDE_GAP) / rows));
      if (size > best.size) {
        best = { size, cols };
      }
    }
    return best;
  }

  // Sideways, the area sits in the middle of the strip; it moves aside, just
  // enough, only where its number at its smallest (16 px) with room for three
  // digits, as play-ui.js sizes it, would come closer than 8 px to flip or to
  // back to the hub.
  function centreSidewaysArea() {
    const panel = dom.gamePanel;
    const pill = dom.detectGameArea;
    const num = dom.areaValue;
    const nav = panel.querySelector(".lab-nav");
    if (!pill || !num || !nav || !dom.flipPiece || !dom.gameToolbar) {
      return;
    }
    const strip = dom.gameToolbar.getBoundingClientRect();
    const p = pill.getBoundingClientRect();
    const n = num.getBoundingClientRect();
    const size = Number.parseFloat(getComputedStyle(num).fontSize) || 36;
    if (!strip.width || !p.width || !n.width) {
      return;
    }
    const digit = n.width / Math.max(1, num.textContent.length) / size;
    const widest = p.width - n.width + 3 * digit * AREA_NUM_MIN;
    const lo = dom.flipPiece.getBoundingClientRect().right + AREA_GAP;
    const hi = nav.getBoundingClientRect().left - AREA_GAP;
    const middle = (strip.left + strip.right) / 2;
    const centre = hi - lo >= widest ? clamp(middle, lo + widest / 2, hi - widest / 2) : (lo + hi) / 2;
    const shift = `${Math.round((centre - middle) * 10) / 10}px`;
    if (panel.style.getPropertyValue("--side-shift") !== shift) {
      panel.style.setProperty("--side-shift", shift);
    }
  }

  function renderGameBoard() {
    const view = prepareCanvas(dom.gameBoard, gameCtx, 320);
    // The frame around the grid is a fiftieth of the board's side: 14 px at most, 4 to 7 on a phone, where the cells need the room.
    const pad = Math.max(4, Math.min(14, Math.floor(view.width * 0.02)));
    const cellSize = Math.max(8, Math.floor(Math.min((view.width - pad * 2) / BOARD_SIZE, (view.height - pad * 2) / BOARD_SIZE)));
    const boardPx = cellSize * BOARD_SIZE;
    const originX = Math.floor((view.width - boardPx) / 2);
    const originY = Math.floor((view.height - boardPx) / 2);

    gameState.layout = { originX, originY, cellSize, boardPx, viewWidth: view.width, viewHeight: view.height };

    gameCtx.clearRect(0, 0, view.width, view.height);
    gameCtx.fillStyle = "#0f151f";
    gameCtx.fillRect(originX - 2, originY - 2, boardPx + 4, boardPx + 4);

    for (let y = 0; y < BOARD_SIZE; y += 1) {
      for (let x = 0; x < BOARD_SIZE; x += 1) {
        const px = originX + x * cellSize;
        const py = originY + y * cellSize;
        const key = keyOf(x, y);
        const occupant = gameState.occupiedBy[y][x];

        if (occupant) {
          const piece = PIECE_BY_ID.get(occupant);
          gameCtx.fillStyle = piece ? piece.color : "#888";
        } else if (gameState.interiorKeys.has(key)) {
          gameCtx.fillStyle = INSIDE_FILL;
        } else if (gameState.leakKeys.has(key)) {
          gameCtx.fillStyle = LEAK_FILL;
        } else {
          gameCtx.fillStyle = "#121a26";
        }

        gameCtx.fillRect(px + 1, py + 1, cellSize - 2, cellSize - 2);
      }
    }

    if (gameState.interiorKeys.size > 0) {
      gameCtx.save();
      gameCtx.shadowBlur = 10;
      gameCtx.shadowColor = INSIDE_GLOW;
      gameCtx.fillStyle = INSIDE_GLOW_FILL;
      for (const key of gameState.interiorKeys) {
        const [x, y] = key.split(",").map(Number);
        gameCtx.fillRect(originX + x * cellSize + 1, originY + y * cellSize + 1, cellSize - 2, cellSize - 2);
      }
      gameCtx.restore();
    }

    // grid lines at 3:1 against the cells; on a 1x screen the line is
    // spread over two pixels, so it gets more ink there
    gameCtx.strokeStyle = (window.devicePixelRatio || 1) < 1.5 ? "#6d86a8" : "#5a708f";
    gameCtx.lineWidth = 1;
    for (let i = 0; i <= BOARD_SIZE; i += 1) {
      const lineX = originX + i * cellSize + 0.5;
      const lineY = originY + i * cellSize + 0.5;

      gameCtx.beginPath();
      gameCtx.moveTo(lineX, originY);
      gameCtx.lineTo(lineX, originY + boardPx);
      gameCtx.stroke();

      gameCtx.beginPath();
      gameCtx.moveTo(originX, lineY);
      gameCtx.lineTo(originX + boardPx, lineY);
      gameCtx.stroke();
    }

    drawPieceOutlines();
    drawActivePieceOutline();
    drawDraggingPieceOnBoard();

    gameCtx.strokeStyle = "#5a708f";
    gameCtx.lineWidth = 1.6;
    gameCtx.strokeRect(originX + 0.5, originY + 0.5, boardPx, boardPx);
  }

  // A darker line around each piece (the sides of its cells it does not
  // share with itself), so two touching pieces stay apart whatever their colours.
  function drawPieceOutlines() {
    const { originX, originY, cellSize } = gameState.layout;
    gameCtx.save();
    gameCtx.beginPath();
    for (const placed of gameState.placedPieces.values()) {
      const own = new Set(placed.cells.map((c) => keyOf(c.x, c.y)));
      for (const c of placed.cells) {
        const x0 = originX + c.x * cellSize + 0.5;
        const y0 = originY + c.y * cellSize + 0.5;
        const x1 = x0 + cellSize;
        const y1 = y0 + cellSize;
        if (!own.has(keyOf(c.x, c.y - 1))) { gameCtx.moveTo(x0, y0); gameCtx.lineTo(x1, y0); }
        if (!own.has(keyOf(c.x, c.y + 1))) { gameCtx.moveTo(x0, y1); gameCtx.lineTo(x1, y1); }
        if (!own.has(keyOf(c.x - 1, c.y))) { gameCtx.moveTo(x0, y0); gameCtx.lineTo(x0, y1); }
        if (!own.has(keyOf(c.x + 1, c.y))) { gameCtx.moveTo(x1, y0); gameCtx.lineTo(x1, y1); }
      }
    }
    gameCtx.lineWidth = 2;
    gameCtx.lineCap = "square";
    gameCtx.strokeStyle = "rgba(4,10,20,0.9)";
    gameCtx.stroke();
    gameCtx.restore();
  }

  function drawActivePieceOutline() {
    if (!gameState.activePieceId || (gameState.drag && gameState.drag.pieceId === gameState.activePieceId)) {
      return;
    }
    const placed = gameState.placedPieces.get(gameState.activePieceId);
    if (!placed) {
      return;
    }

    const { originX, originY, cellSize } = gameState.layout;
    gameCtx.save();
    gameCtx.strokeStyle = "rgba(255,255,255,0.9)";
    gameCtx.lineWidth = 2;
    for (const cell of placed.cells) {
      const px = originX + cell.x * cellSize;
      const py = originY + cell.y * cellSize;
      gameCtx.strokeRect(px + 2, py + 2, cellSize - 4, cellSize - 4);
    }
    gameCtx.restore();
  }

  function drawDraggingPieceOnBoard() {
    if (!gameState.drag || !gameState.drag.pointerCell) {
      return;
    }

    const { originX, originY, cellSize } = gameState.layout;
    const anchorX = gameState.drag.pointerCell.x - gameState.drag.grabOffset.x;
    const anchorY = gameState.drag.pointerCell.y - gameState.drag.grabOffset.y;
    const canDrop = canPlaceCells(gameState.drag.relativeCells, anchorX, anchorY);

    gameCtx.save();
    gameCtx.globalAlpha = 0.62;
    gameCtx.fillStyle = canDrop ? gameState.drag.color : "#f36f6f";
    for (const cell of gameState.drag.relativeCells) {
      const x = anchorX + cell.x;
      const y = anchorY + cell.y;
      if (!isInsideBoard(x, y)) {
        continue;
      }
      const px = originX + x * cellSize;
      const py = originY + y * cellSize;
      gameCtx.fillRect(px + 1, py + 1, cellSize - 2, cellSize - 2);
    }
    gameCtx.restore();
  }

  function updatePieceTrayState() {
    for (const piece of PENTOMINOES) {
      const button = pieceButtons.get(piece.id);
      if (!button) {
        continue;
      }

      const selected = gameState.activePieceId === piece.id;
      const placed = gameState.placedPieces.has(piece.id) || (gameState.drag && gameState.drag.pieceId === piece.id);
      button.classList.toggle("selected", selected);
      button.classList.toggle("placed", Boolean(placed));
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    }
  }

  function updateGameMetrics() {
    const totalArea = gameState.analysis ? gameState.analysis.totalArea : 0;
    dom.areaValue.textContent = String(totalArea);
    updateTrophies();
  }

  function initTrophies() {
    if (!window.SqTrophies || !dom.shelf) {
      if (dom.shelf) dom.shelf.hidden = true;
      return;
    }
    try {
      trophies.storage = window.localStorage;
    } catch (e) {
      trophies.storage = null;
    }
    trophies.state = trophies.storage ? SqTrophies.load(trophies.storage) : SqTrophies.empty();
    trophies.kept = Boolean(trophies.storage);
    renderTrophies();
    dom.shelf.addEventListener("click", openCase);
    dom.caseClose.addEventListener("click", closeCase);
    dom.case.addEventListener("click", (e) => {
      if (e.target === dom.case) closeCase();
    });
    dom.case.addEventListener("keydown", onCaseKey);
    dom.caseGrid.addEventListener("click", (e) => {
      const cup = e.target.closest(".sc");
      if (cup) showSeen(Number(cup.dataset.key));
    });
  }

  // The twelve pieces around the one inside, in order, or null.
  function configurationOrder() {
    if (gameState.placedPieces.size !== PENTOMINOES.length) return null;
    const owner = new Map();
    for (let y = 0; y < BOARD_SIZE; y += 1) {
      for (let x = 0; x < BOARD_SIZE; x += 1) {
        const id = gameState.occupiedBy[y][x];
        if (id) owner.set(keyOf(x, y), id);
      }
    }
    return SqVerdict.configuration(owner, gameState.interiorKeys);
  }

  // After the area is measured: a closed fence of all twelve pieces, with one inside, may win a trophy.
  function updateTrophies() {
    if (!trophies.state) return;
    const analysis = gameState.analysis;
    trophies.order = analysis && analysis.totalArea >= 2 && analysis.regionCount === 1 ? configurationOrder() : null;
    let popConfig = false;
    let popGlobal = false;
    let said = null;
    if (trophies.order) {
      const r = SqTrophies.record(trophies.state, trophies.order, analysis.totalArea, !analysis.cornerLeak);
      if (r.wonConfig || r.wonGlobal) {
        trophies.state = r.state;
        trophies.kept = Boolean(trophies.storage) && SqTrophies.save(trophies.storage, r.state);
        popConfig = r.wonConfig;
        popGlobal = r.wonGlobal;
        said = r.wonGlobal ? "sq.t.won" : "sq.t.wonConfig";
      }
    }
    renderTrophies(popConfig, popGlobal);
    if (said) dom.trophyStatus.textContent = t(said);
  }

  function renderTrophies(popConfig, popGlobal) {
    if (!trophies.state) return;
    const lit = SqTrophies.lit(trophies.state, trophies.order);
    setTrophy(dom.trophyConfig, lit.config, lit.tier ? "tier-" + lit.tier : "", t(lit.config ? "sq.t.config.on" : "sq.t.config.off"), popConfig);
    setTrophy(dom.trophyGlobal, lit.global, "", t(lit.global ? "sq.t.on" : "sq.t.off"), popGlobal);
    const n = SqTrophies.counts(trophies.state);
    dom.shelf.setAttribute("aria-label", t("sq.t.case") + ": " + countText(n) + ". " + dom.trophyConfig.title + ". " + dom.trophyGlobal.title + ".");
    renderSaved();
  }

  // The saving icon of the case: the sentence that says whether this browser keeps what is won, and the strike through the disk when
  // it keeps nothing (no storage, or a save that failed).
  function renderSaved() {
    if (!dom.caseSaved) return;
    const key = trophies.kept ? "sq.t.saved" : "sq.t.unsaved";
    dom.caseSaved.classList.toggle("off", !trophies.kept);
    for (const attr of ["title", "aria-label"]) {
      dom.caseSaved.setAttribute("data-i18n-" + attr, key); // the language switch writes the same sentence again
      dom.caseSaved.setAttribute(attr, t(key));
    }
  }

  function numberText(n) {
    const lang = window.i18n && window.i18n.get ? window.i18n.get() : undefined;
    return n.toLocaleString(lang);
  }

  function countText(n) {
    return t("sq.t.count", { n: numberText(n.won), all: numberText(n.total) });
  }

  function setTrophy(el, on, tierClass, label, pop) {
    el.classList.toggle("on", on);
    for (const c of ["tier-gold", "tier-silver", "tier-bronze"]) el.classList.toggle(c, c === tierClass);
    el.title = label;
    if (pop) {
      el.classList.remove("pop");
      void el.offsetWidth; // restart the animation
      el.classList.add("pop");
      setTimeout(() => el.classList.remove("pop"), 800);
    }
  }

  /* ---------- the case ---------- */

  // One drawing of the cup, the shelf's own: the global cup's parts (everything but the engraved polyform) are copied
  // into the global cups of the case and, once, into a symbol the small cups and the chosen one point at.
  function cupParts() {
    return Array.from(dom.trophyGlobal.querySelectorAll("svg > :not(g)")).map((el) => el.outerHTML).join("");
  }

  function cupSymbol() {
    return '<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false"><symbol id="sq-cup" viewBox="0 0 24 24">' + cupParts() + "</symbol></svg>";
  }

  const MILESTONE_TONE = { 10: "bronze", 50: "silver", 100: "gold" }; // the others (1000) are gold too

  function esc(text) {
    return String(text).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  }

  function openCase() {
    if (!trophies.state) return;
    const here = document.activeElement; // Safari does not focus a button that is tapped or clicked
    trophies.opener = here && here !== document.body ? here : dom.shelf;
    // it opens on the configuration now on the board, when there is a closed fence of all twelve pieces
    trophies.seen = trophies.order ? PentominoBest.rank(trophies.order) : null;
    renderCase();
    dom.case.hidden = false;
    dom.casePanel.focus(); // the panel, not the cross: a tap does not leave a focus ring on the cross
    if (trophies.seen !== null && SqTrophies.entries(trophies.state).some((e) => e.key === trophies.seen)) selectCup(trophies.seen, false);
  }

  function closeCase() {
    dom.case.hidden = true;
    if (trophies.opener && trophies.opener.focus) trophies.opener.focus();
    trophies.opener = null;
  }

  // Escape closes; Tab goes round the cross and the grid (and the panel itself, where the focus lands); the arrows walk the grid.
  function onCaseKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeCase();
      return;
    }
    if (e.key === "Tab") {
      const first = dom.caseClose;
      const last = dom.caseGrid;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === dom.casePanel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (document.activeElement !== dom.caseGrid) return;
    const cups = Array.from(dom.caseGrid.querySelectorAll(".sc"));
    const columns = Math.max(1, getComputedStyle(dom.caseGrid).gridTemplateColumns.split(" ").length);
    const at = cups.findIndex((el) => Number(el.dataset.key) === trophies.seen);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }[e.key];
    let next = null;
    if (step !== undefined) next = at < 0 ? 0 : at + step;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = cups.length - 1;
    if (next === null) return;
    e.preventDefault();
    if (next >= 0 && next < cups.length) selectCup(Number(cups[next].dataset.key), true);
  }

  // A global cup: the best of all (the polyform engraved), a milestone (its number), a tier (its number). Never a word.
  function globalCup(g) {
    const tone = g.kind === "best" ? "gold" : g.kind === "milestone" ? MILESTONE_TONE[g.n] || "gold" : g.kind;
    const shown = g.n >= 10000 ? Math.round(g.n / 1000) + "k" : String(g.n); // five digits do not fit the cup
    const size = shown.length >= 4 ? " d4" : shown.length === 3 ? " d3" : "";
    const engraved =
      g.kind === "best"
        ? Array.from(dom.trophyGlobal.querySelectorAll("svg > g")).map((el) => el.outerHTML).join("")
        : '<text class="digits' + size + '" x="12" y="8.4">' + shown + "</text>";
    const what =
      g.kind === "best" ? t("sq.t.best") : g.kind === "milestone" ? t("sq.t.milestone", { n: g.n }) : t("sq.t.tier." + g.kind) + " (" + numberText(g.n) + ")";
    const label = esc(what + ": " + t(g.won ? "sq.t.state.on" : "sq.t.state.off"));
    return (
      '<span class="case-g tone-' + tone + (g.won ? " on" : "") + '" role="img" aria-label="' + label + '" title="' + label + '">' +
      '<span class="trophy' + (g.won ? " on" : "") + '"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + cupParts() + engraved + "</svg></span></span>"
    );
  }

  function renderCase() {
    const s = trophies.state;
    const n = SqTrophies.counts(s);
    dom.caseCount.textContent = numberText(n.won) + " / " + numberText(n.total);
    dom.caseCount.setAttribute("aria-label", countText(n));
    dom.caseGlobals.innerHTML = SqTrophies.globals(s).map(globalCup).join("");
    dom.caseGrid.setAttribute("aria-label", t("sq.t.grid") + ": " + countText(n));
    dom.caseGrid.innerHTML =
      cupSymbol() +
      SqTrophies.entries(s)
        .map((e) => '<span class="sc tier-' + e.tier + ' on" data-key="' + e.key + '"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="#sq-cup"/></svg></span>')
        .join("");
    showSeen(trophies.seen);
  }

  function selectCup(key, focusGrid) {
    showSeen(key);
    const cup = dom.caseGrid.querySelector('.sc[data-key="' + key + '"]');
    if (cup && cup.scrollIntoView) cup.scrollIntoView({ block: "nearest" });
    if (focusGrid) dom.caseGrid.focus();
  }

  // One configuration won, shown as its twelve pieces in order, each in its own colour, beside its cup. With none chosen,
  // twelve empty places wait where they will appear (the row keeps its height, so the grid never jumps).
  function showSeen(key) {
    trophies.seen = key === undefined || key === null ? null : key;
    dom.caseGrid.querySelectorAll(".sc.sel").forEach((el) => el.classList.remove("sel"));
    const entry = trophies.seen !== null ? SqTrophies.entries(trophies.state).find((e) => e.key === trophies.seen) : null;
    dom.caseSeen.textContent = "";
    if (!entry) {
      for (let i = 0; i < PENTOMINOES.length; i += 1) {
        const empty = document.createElement("span");
        empty.className = "pc empty";
        dom.caseSeen.append(empty);
      }
      dom.caseSeen.setAttribute("aria-hidden", "true");
      dom.caseSeen.removeAttribute("aria-label");
      return;
    }
    const cup = dom.caseGrid.querySelector('.sc[data-key="' + entry.key + '"]');
    if (cup) cup.classList.add("sel");
    dom.caseSeen.insertAdjacentHTML("beforeend", '<svg class="seen-cup on tone-' + entry.tier + '" viewBox="0 0 24 24" aria-hidden="true"><use href="#sq-cup"/></svg>');
    for (const name of entry.order) {
      const piece = PIECE_BY_ID.get(name);
      const holder = document.createElement("span");
      holder.className = "pc";
      if (piece) {
        const canvas = document.createElement("canvas");
        canvas.width = 64;
        canvas.height = 64;
        canvas.setAttribute("aria-hidden", "true");
        drawPiecePreview(canvas, piece);
        holder.append(canvas);
      }
      dom.caseSeen.append(holder);
    }
    dom.caseSeen.removeAttribute("aria-hidden");
    dom.caseSeen.setAttribute("aria-label", t("sq.t.seen") + ": " + entry.order.join(", ") + ". " + t("sq.t.state.on"));
  }

  // The status is kept as a key plus values so it can be shown again in another language.
  function setStatus(key, vars) {
    gameState.status = { key, vars: vars || null, prefix: null };
    renderStatus();
  }

  function renderStatus() {
    const status = gameState.status;
    if (!status) {
      dom.gameStatus.textContent = "";
      return;
    }
    const text = t(status.key, status.vars || undefined);
    const prefix = status.prefix ? t(status.prefix.key, status.prefix.vars) + " " : "";
    dom.gameStatus.textContent = prefix + text;
  }

  function buildPlacedPiece(piece, rotation, flipped, relativeCells, anchorX, anchorY) {
    return {
      id: piece.id,
      color: piece.color,
      rotation,
      flipped,
      cells: relativeCells.map((cell) => ({
        x: anchorX + cell.x,
        y: anchorY + cell.y,
      })),
    };
  }

  function startDraggingPiece(pieceId, grabbedCell, pointerId) {
    if (gameState.drag) {
      return;
    }

    const placed = gameState.placedPieces.get(pieceId);
    if (!placed) {
      return;
    }

    const anchorX = Math.min(...placed.cells.map((cell) => cell.x));
    const anchorY = Math.min(...placed.cells.map((cell) => cell.y));
    const relativeCells = placed.cells.map((cell) => ({
      x: cell.x - anchorX,
      y: cell.y - anchorY,
    }));

    gameState.placedPieces.delete(pieceId);
    gameState.activePieceId = pieceId;
    gameState.drag = {
      pointerId,
      pieceId: placed.id,
      color: placed.color,
      rotation: placed.rotation,
      flipped: placed.flipped,
      relativeCells,
      grabOffset: {
        x: grabbedCell.x - anchorX,
        y: grabbedCell.y - anchorY,
      },
      pointerCell: grabbedCell,
      originalPiece: placed,
    };

    rebuildGameOccupancy();
    measureLive();
    updatePieceTrayState();
    updateGameMetrics();
    dom.gameBoard.style.cursor = "grabbing";
    renderGameBoard();
    setStatus("sq.s.dragging", { name: placed.id });
  }

  function deleteDraggedPiece() {
    if (!gameState.drag) {
      return;
    }
    const drag = gameState.drag;
    // The piece was lifted off the board when the pointer went down; not putting
    // it back returns it to the tray.
    gameState.activePieceId = null;
    gameState.freshPieceId = null;
    gameState.drag = null;
    rebuildGameOccupancy();
    measureLive();
    updatePieceTrayState();
    updateGameMetrics();
    dom.gameBoard.style.cursor = "crosshair";
    setStatus("sq.s.removed", { name: drag.pieceId });
    renderGameBoard();
  }

  // Drops the dragged piece where the pointer is, or puts it back. A plain tap
  // (restoreKey given) puts it back untouched.
  function finishDraggingPiece(forceRevert = false, restoreKey = null) {
    if (!gameState.drag) {
      return;
    }

    const drag = gameState.drag;
    let dropped = false;

    if (!forceRevert && drag.pointerCell) {
      const anchorX = drag.pointerCell.x - drag.grabOffset.x;
      const anchorY = drag.pointerCell.y - drag.grabOffset.y;
      if (canPlaceCells(drag.relativeCells, anchorX, anchorY)) {
        const piece = PIECE_BY_ID.get(drag.pieceId);
        const placed = buildPlacedPiece(piece, drag.rotation, drag.flipped, drag.relativeCells, anchorX, anchorY);
        gameState.placedPieces.set(drag.pieceId, placed);
        dropped = true;
        // a piece just moved counts as new: the next tap on it only selects it
        gameState.freshPieceId = drag.pieceId;
        setStatus("sq.s.moved", { name: drag.pieceId });
      }
    }

    if (!dropped) {
      gameState.placedPieces.set(drag.pieceId, drag.originalPiece);
      setStatus(restoreKey || "sq.s.invalidDrop", { name: drag.pieceId });
    }

    gameState.activePieceId = drag.pieceId;
    gameState.drag = null;
    rebuildGameOccupancy();
    measureLive();
    updatePieceTrayState();
    updateGameMetrics();
    dom.gameBoard.style.cursor = "crosshair";
    renderGameBoard();
  }

  /* ------------------------------------------------ pieces from paper */

  // Reads what the camera page left in sessionStorage and, if every piece
  // checks out, replaces the board with it. Anything unexpected is ignored
  // and the current board stays as it is.
  function importFromPaper() {
    if (!/^#paper$/.test(window.location.hash)) {
      return;
    }
    let raw = null;
    try {
      raw = window.sessionStorage.getItem(PAPER_IMPORT_KEY);
      window.sessionStorage.removeItem(PAPER_IMPORT_KEY);
    } catch (e) {
      raw = null;
    }
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch (e) {
      /* the hash simply stays */
    }
    if (!raw) {
      return;
    }

    let placements = null;
    try {
      placements = placementsFromPaper(JSON.parse(raw));
    } catch (e) {
      placements = null;
    }
    if (!placements || placements.size === 0) {
      return;
    }
    showPaperPieces(placements);
  }

  // Replaces the board with the pieces read from paper, then measures.
  function showPaperPieces(placements) {
    if (gameState.drag) {
      finishDraggingPiece(true);
    }
    gameState.placedPieces = placements;
    gameState.activePieceId = null;
    gameState.freshPieceId = null;
    gameState.drag = null;
    rebuildGameOccupancy();
    runGameAreaDetection();
    updatePieceTrayState();
    if (placements.size > 0) {
      gameState.status.prefix = { key: "sq.s.imported", vars: { count: placements.size } };
      renderStatus();
    }
  }

  // payload = { boardId, placements: [{ typeId, variantIndex, marker: {x, y} }] }
  // Returns a Map pieceId -> placed piece, or null when anything does not fit.
  // An empty list is refused unless allowEmpty (the live camera may see an
  // empty board).
  function placementsFromPaper(payload, allowEmpty = false) {
    const Boards = window.FenceBoards;
    const lattice = window.LatticeSquare;
    if (!Boards || !lattice || !payload || typeof payload !== "object") return null;
    if (!PAPER_BOARDS.has(payload.boardId)) return null;
    const list = payload.placements;
    if (!Array.isArray(list) || list.length > PENTOMINOES.length) return null;
    if (list.length === 0 && !allowEmpty) return null;

    const types = new Map(Boards.pieceTypes(payload.boardId).map((type) => [type.id, type]));
    const usedTypes = new Set();
    const taken = new Set();
    const result = new Map();

    for (const item of list) {
      if (!item || typeof item !== "object") return null;
      const type = types.get(item.typeId);
      if (!type || usedTypes.has(item.typeId)) return null;
      usedTypes.add(item.typeId);

      const variants = lattice.buildVariants(type.cells.map((c) => ({ x: c.x, y: c.y }))).variants;
      const vi = item.variantIndex;
      if (!Number.isInteger(vi) || vi < 0 || vi >= variants.length) return null;
      const marker = item.marker;
      if (!marker || !Number.isInteger(marker.x) || !Number.isInteger(marker.y)) return null;

      const cells = variants[vi].cells.map((rel) => ({ x: rel.x + marker.x, y: rel.y + marker.y }));
      for (const cell of cells) {
        const key = keyOf(cell.x, cell.y);
        if (!isInsideBoard(cell.x, cell.y) || taken.has(key)) return null;
        taken.add(key);
      }

      const match = matchPentomino(cells);
      if (!match || result.has(match.piece.id)) return null;
      const anchorX = Math.min(...cells.map((cell) => cell.x));
      const anchorY = Math.min(...cells.map((cell) => cell.y));
      result.set(
        match.piece.id,
        buildPlacedPiece(match.piece, match.rotation, match.flipped, match.relativeCells, anchorX, anchorY),
      );
    }
    return result;
  }

  // Finds which of the 12 pieces covers exactly these cells, and in which
  // orientation (rotation, flip) the lab would draw it.
  function matchPentomino(cells) {
    const target = cellsSignature(normalizeCells(cells.map((cell) => [cell.x, cell.y])));
    for (const piece of PENTOMINOES) {
      for (const flipped of [false, true]) {
        for (let rotation = 0; rotation < 4; rotation += 1) {
          const relativeCells = getOrientedCells(piece.cells, rotation, flipped);
          if (cellsSignature(relativeCells) === target) {
            return { piece, rotation, flipped, relativeCells };
          }
        }
      }
    }
    return null;
  }

  function cellsSignature(cells) {
    return cells
      .map((cell) => keyOf(cell.x, cell.y))
      .sort()
      .join("|");
  }

  /* ------------------------------------------------ camera inside the board */

  // The camera chip turns the board itself into the camera window: the
  // printed board is straightened onto the drawn one, cell on cell, and once
  // the view is steady its pieces are put on the digital board. Tapping the
  // chip again closes the camera; the pieces stay.
  function cameraSupported() {
    try {
      return Boolean(
        window.FenceInboard &&
          typeof window.FenceInboard.open === "function" &&
          window.FenceInboard.supported() &&
          window.FenceBoards &&
          window.FenceBoards.get(CAMERA_BOARD),
      );
    } catch (e) {
      return false;
    }
  }

  function bindCamera() {
    const chip = dom.cameraToggle;
    if (!chip) {
      return;
    }
    chip.hidden = !cameraSupported();
    chip.addEventListener("click", () => {
      if (cameraState.view) {
        closeCamera();
      } else {
        openCamera();
      }
    });
    // Leaving the page always switches the camera off.
    window.addEventListener("pagehide", () => closeCamera(true));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        closeCamera(true);
      }
    });
  }

  // A printed sheet's QR code (camera/?board=<id>) lands here as
  // index.html#camera: the camera opens inside the board at once.
  function cameraFromSheet() {
    if (!/^#camera$/.test(window.location.hash)) {
      return;
    }
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch (e) {
      /* the hash simply stays */
    }
    if (!cameraState.view && cameraSupported()) {
      openCamera(true);
    }
  }

  // The camera opened by the page could not start by itself (blocked, or the
  // browser waits for a tap): it closes without a message and its chip is
  // lit for that tap.
  function waitForTap() {
    const view = cameraState.view;
    cameraState.hushed = view;
    closeCamera(true);
    dom.cameraToggle.classList.add("is-ready");
    setStatus("sq.cam.open"); // the lit chip, said for screen readers
  }

  function openCamera(auto = false) {
    if (cameraState.view || !cameraSupported()) {
      return;
    }
    dom.cameraToggle.classList.remove("is-ready");
    if (gameState.drag) {
      finishDraggingPiece(true);
    }
    dom.cameraFrame.hidden = false;
    cameraState.frameKey = "";
    placeCameraFrame();
    let view = null;
    try {
      view = window.FenceInboard.open({
        host: dom.cameraHost,
        announce: false, // the page reads the camera states out itself
        boardId: CAMERA_BOARD,
        worldToHost: cellToHost,
        onPlacements: cameraPlacements,
        onState: cameraStateChanged,
        onClose: () => {
          const quiet = cameraState.hushed === view;
          if (quiet) cameraState.hushed = null;
          cameraClosed(quiet);
        },
      });
    } catch (e) {
      view = null;
    }
    if (!view) {
      dom.cameraFrame.hidden = true;
      if (auto) {
        dom.cameraToggle.classList.add("is-ready");
        setStatus("sq.cam.open");
      }
      else setStatus("sq.s.camError");
      return;
    }
    cameraState.view = view;
    cameraState.auto = auto;
    document.body.dataset.fcCamera = "starting";
    localizeCameraToggle();
  }

  // quiet: the page is going away, no message.
  function closeCamera(quiet = false) {
    const view = cameraState.view;
    if (!view) {
      return;
    }
    cameraState.view = null;
    try {
      view.close();
    } catch (e) {
      /* already closed */
    }
    cameraClosed(quiet);
  }

  // Called when the camera view is gone, whoever closed it.
  function cameraClosed(quiet) {
    cameraState.view = null;
    dom.cameraFrame.hidden = true;
    document.body.dataset.fcCamera = "stopped";
    localizeCameraToggle();
    if (quiet !== true) {
      setStatus("sq.s.camClosed");
    }
  }

  function cameraStateChanged(state) {
    if (!cameraState.view) {
      return;
    }
    const value = String(state || "");
    if (value === "searching" || value === "locked") {
      cameraState.auto = false;
    }
    if (cameraState.auto && (value === "stopped" || value.indexOf("error") === 0)) {
      waitForTap();
      return;
    }
    document.body.dataset.fcCamera = value;
    if (value === "starting") {
      setStatus("sq.s.camStarting");
    } else if (value === "searching") {
      setStatus("sq.s.camSearching");
    } else if (value === "locked") {
      setStatus("sq.s.camLocked");
    } else if (value.indexOf("error") === 0) {
      setStatus("sq.s.camError");
    }
  }

  // A new steady set of pieces read on paper: checked with the same rules as
  // "Continue on screen", then put on the board and measured.
  function cameraPlacements(placements, result) {
    if (!cameraState.view) {
      return;
    }
    const boardId = result && result.boardId ? result.boardId : CAMERA_BOARD;
    const pieces = placementsFromPaper({ boardId, placements }, true);
    if (!pieces) {
      return;
    }
    showPaperPieces(pieces);
    document.body.dataset.fcArea = String(gameState.analysis ? gameState.analysis.totalArea : 0);
  }

  // World point of the square lattice (cell (x, y) is centred at (x, y)) to
  // CSS pixels inside the camera host, which covers the drawn grid exactly.
  function cellToHost(point) {
    const layout = gameState.layout;
    const size = layout ? cameraCellSize() : 0;
    return {
      x: (point.x + 0.5) * size,
      y: (point.y + 0.5) * size,
    };
  }

  // One cell in CSS pixels (the canvas is drawn at its CSS size).
  function cameraCellSize() {
    const layout = gameState.layout;
    const scale = layout.viewWidth ? dom.gameBoard.clientWidth / layout.viewWidth : 1;
    return layout.cellSize * scale;
  }

  // Lays the camera frame exactly over the drawn grid, and tells the camera
  // view when that place changes.
  function placeCameraFrame() {
    const layout = gameState.layout;
    if (!cameraState.view && dom.cameraFrame.hidden) {
      return;
    }
    if (!layout) {
      return;
    }
    const canvas = dom.gameBoard;
    const scale = layout.viewWidth ? canvas.clientWidth / layout.viewWidth : 1;
    const left = canvas.offsetLeft + canvas.clientLeft + layout.originX * scale;
    const top = canvas.offsetTop + canvas.clientTop + layout.originY * scale;
    const size = layout.boardPx * scale;
    const key = [left, top, size].map((v) => v.toFixed(2)).join(",");
    if (key === cameraState.frameKey) {
      return;
    }
    cameraState.frameKey = key;
    const style = dom.cameraFrame.style;
    style.left = `${left}px`;
    style.top = `${top}px`;
    style.width = `${size}px`;
    style.height = `${size}px`;
    if (cameraState.view && typeof cameraState.view.refresh === "function") {
      try {
        cameraState.view.refresh();
      } catch (e) {
        /* the next resize tries again */
      }
    }
  }

  function localizeCameraToggle() {
    const chip = dom.cameraToggle;
    if (!chip) {
      return;
    }
    const open = Boolean(cameraState.view);
    const key = open ? "sq.cam.close" : "sq.cam.open";
    chip.setAttribute("data-i18n-aria-label", key);
    chip.setAttribute("data-i18n-title", key);
    chip.setAttribute("aria-label", t(key));
    chip.title = t(key);
    chip.setAttribute("aria-pressed", open ? "true" : "false");
    chip.classList.toggle("active", open);
  }

  /* ------------------------------------------------ helpers */

  function getOrientedCells(cells, rotation, flipped) {
    const transformed = cells.map((cell) => {
      let x = cell[0];
      let y = cell[1];

      if (flipped) {
        x = -x;
      }

      for (let i = 0; i < rotation; i += 1) {
        const nextX = y;
        const nextY = -x;
        x = nextX;
        y = nextY;
      }

      return { x, y };
    });

    return normalizeCells(transformed.map((cell) => [cell.x, cell.y]));
  }

  function normalizeCells(cells) {
    const objects = cells.map((cell) => ({ x: cell[0], y: cell[1] }));
    const minX = Math.min(...objects.map((cell) => cell.x));
    const minY = Math.min(...objects.map((cell) => cell.y));
    return objects.map((cell) => ({ x: cell.x - minX, y: cell.y - minY }));
  }

  function eventToCell(event, canvas, layout) {
    if (!layout) {
      return null;
    }

    const point = canvasCssPointFromEvent(event, canvas, layout);
    if (!point) {
      return null;
    }

    const x = Math.floor((point.x - layout.originX) / layout.cellSize);
    const y = Math.floor((point.y - layout.originY) / layout.cellSize);
    if (!isInsideBoard(x, y)) {
      return null;
    }
    return { x, y };
  }

  // A pointer's place in the drawing's own units: a board shown smaller than
  // 320 px is drawn at 320 px (prepareCanvas) and scaled down.
  function canvasCssPointFromEvent(event, canvas, layout) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return null;
    }
    const scaleX = layout && layout.viewWidth && canvas.clientWidth ? layout.viewWidth / canvas.clientWidth : 1;
    const scaleY = layout && layout.viewHeight && canvas.clientHeight ? layout.viewHeight / canvas.clientHeight : 1;

    return {
      x: (event.clientX - rect.left - canvas.clientLeft) * scaleX,
      y: (event.clientY - rect.top - canvas.clientTop) * scaleY,
    };
  }

  function prepareCanvas(canvas, ctx, minSize) {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(minSize, Math.floor(rect.width));
    const height = Math.max(minSize, Math.floor(rect.height));
    const targetWidth = Math.floor(width * dpr);
    const targetHeight = Math.floor(height * dpr);

    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width, height };
  }

  function isInsideBoard(x, y) {
    return x >= 0 && x < BOARD_SIZE && y >= 0 && y < BOARD_SIZE;
  }

  function makeNullGrid() {
    return Array.from({ length: BOARD_SIZE }, () => Array.from({ length: BOARD_SIZE }, () => null));
  }

  function keyOf(x, y) {
    return `${x},${y}`;
  }

  function clamp(value, min, max) {
    if (value < min) {
      return min;
    }
    if (value > max) {
      return max;
    }
    return value;
  }
})();

// Opened from the hub of all the labs (?from=hub), the house leads back there, with that hub's bubble; opened from the
// missions page, a board's QR code or the stand, it keeps leading to the missions page, where an event's visitors stay.
(function () {
  "use strict";
  if (!/[?&]from=hub(?:&|$)/.test(window.location.search)) return;
  var home = document.querySelector('a[href="../index.html"][data-i18n-title="common.home"]');
  if (!home) return;
  home.setAttribute("href", "../hub/");
  home.setAttribute("data-i18n-title", "sq.allLabs");
  home.setAttribute("data-i18n-aria-label", "sq.allLabs");
  if (window.i18n) {
    home.setAttribute("aria-label", window.i18n.t("sq.allLabs"));
    home.setAttribute("title", window.i18n.t("sq.allLabs"));
  }
})();
