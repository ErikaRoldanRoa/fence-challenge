/* Fence Challenge · shared camera stream for a visit (play/).
 *
 * Loaded only on the top-level visit page. Holds at most one live MediaStream
 * across iframe navigations:
 *   acquire()               -> Promise<MediaStream> (calls getUserMedia once
 *                              while the stream stays live)
 *   release(stream, {stop}) -> detaches one borrower; {stop: true} stops all
 *                              tracks immediately, otherwise tracks stop 60 s
 *                              after the last borrower detaches with none since
 *   isVisitPage: true
 * Hiding or unloading the visit page stops all tracks immediately.
 */
(function (root) {
  "use strict";

  try {
    if (root.self !== root.top) return;
  } catch (e) {
    return;
  }

  const IDLE_MS = 60000;
  const CONSTRAINTS = {
    audio: false,
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  };

  let current = null;
  let pending = null;
  let borrowers = 0;
  let idleTimer = 0;
  let gen = 0;

  function isLive(stream) {
    if (!stream) return false;
    const tracks = typeof stream.getVideoTracks === "function" ? stream.getVideoTracks() : stream.getTracks();
    return tracks.length > 0 && tracks.some((t) => t.readyState === "live");
  }

  function clearIdle() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = 0;
    }
  }

  function armIdle() {
    clearIdle();
    if (!current || !isLive(current)) return;
    idleTimer = setTimeout(() => {
      idleTimer = 0;
      if (borrowers <= 0) stopAll();
    }, IDLE_MS);
  }

  function rawStop(stream) {
    if (!stream || typeof stream.getTracks !== "function") return;
    stream.getTracks().forEach((tr) => {
      try {
        tr.stop();
      } catch (e) {
        /* already stopped */
      }
    });
  }

  function stopAll() {
    gen += 1;
    clearIdle();
    borrowers = 0;
    pending = null;
    const s = current;
    current = null;
    rawStop(s);
  }

  function acquire() {
    clearIdle();
    if (current && isLive(current)) {
      borrowers += 1;
      return Promise.resolve(current);
    }
    current = null;
    const md = typeof navigator !== "undefined" && navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== "function") {
      return Promise.reject(new Error("Camera API unavailable"));
    }
    borrowers += 1;
    if (pending) return pending;
    const myGen = ++gen;
    const req = md.getUserMedia(CONSTRAINTS).then(
      (stream) => {
        if (myGen !== gen) {
          rawStop(stream);
          throw new DOMException("Stream stopped", "AbortError");
        }
        pending = null;
        current = stream;
        const tracks = typeof stream.getTracks === "function" ? stream.getTracks() : [];
        tracks.forEach((tr) => {
          if (tr && typeof tr.addEventListener === "function") {
            tr.addEventListener("ended", () => {
              if (current === stream && !isLive(stream)) {
                current = null;
                clearIdle();
              }
            });
          }
        });
        if (borrowers <= 0) armIdle();
        return stream;
      },
      (err) => {
        if (myGen === gen) {
          pending = null;
          borrowers = 0;
          clearIdle();
        }
        throw err;
      }
    );
    pending = req;
    return req;
  }

  function release(stream, opts) {
    const stop = !!(opts && opts.stop);
    if (stop) {
      if (stream && stream !== current) rawStop(stream);
      stopAll();
      return;
    }
    if (stream && current && stream !== current) return;
    if (!current && !pending) return;
    if (borrowers > 0) borrowers -= 1;
    if (borrowers === 0 && current) armIdle();
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" || document.hidden) stopAll();
    });
  }
  if (typeof root.addEventListener === "function") {
    root.addEventListener("pagehide", stopAll);
  }

  root.FenceStream = {
    isVisitPage: true,
    acquire,
    release,
  };
})(typeof window !== "undefined" ? window : this);
