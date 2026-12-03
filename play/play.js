/* Fence Challenge · single-document visit shell (play/?board=<id>).
 *
 * Resolves the board's place via FenceBoards.place(id), opens it full-viewport
 * in #visit-frame, and warms the shared camera stream once at load. Unknown
 * boards redirect to the root page; nested loads inside a frame replace
 * themselves with their target URL so play/ never nests inside play/.
 */
(function () {
  "use strict";

  function targetUrl(boardId) {
    const B = window.FenceBoards;
    if (!boardId || !B || typeof B.place !== "function") return null;
    const home = B.place(boardId);
    if (!home || !home.page) return null;
    if (home.page === "hub" && home.card) {
      return "../index.html#camera=" + encodeURIComponent(home.card);
    }
    if (home.page === "camera") {
      return "../camera/?board=" + encodeURIComponent(boardId) + "&stay&start";
    }
    return "../" + home.page + "/index.html#camera";
  }

  let asked = "";
  try {
    asked = new URLSearchParams(window.location.search).get("board") || "";
  } catch (e) {
    asked = "";
  }

  const target = targetUrl(asked);

  let inFrame = false;
  try {
    inFrame = window.self !== window.top;
  } catch (e) {
    inFrame = true;
  }

  if (inFrame) {
    window.location.replace(target || "../");
    return;
  }

  if (!target) {
    window.location.replace("../");
    return;
  }

  const frame = document.getElementById("visit-frame");
  if (!frame) {
    window.location.replace(target);
    return;
  }

  frame.addEventListener("load", () => {
    try {
      const cw = frame.contentWindow;
      if (!cw || cw === window) return;
      const loc = cw.location;
      if (/\/play\/(?:index\.html)?$/.test(loc.pathname)) {
        const innerId = new URLSearchParams(loc.search).get("board") || "";
        cw.location.replace(targetUrl(innerId) || "../");
      }
    } catch (e) {
      /* cross-origin or mid-navigation */
    }
  });

  if (window.FenceStream && typeof window.FenceStream.acquire === "function") {
    const fs = window.FenceStream;
    fs.acquire().then(
      (s) => fs.release(s),
      () => {}
    );
  }

  frame.src = target;
})();
