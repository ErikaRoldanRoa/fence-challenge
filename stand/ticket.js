/* Shared contest/stand ticket contract (localStorage "fc-contest").
 * Used by stand/door.js, contest.js, cigales/sync.html, retours/index.html,
 * and node tests.
 *
 * A ticket is valid while opens <= now < closes; a ticket without closes is
 * valid only on its created calendar day in Europe/Zurich; a ticket with
 * neither closes nor created is invalid. Every reader removes an invalid
 * ticket from storage.
 *
 * Callers pass FenceTicket.local(), never the global localStorage, whose
 * getter throws where the browser refuses storage.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.FenceTicket = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var KEY = "fc-contest";

  var zurichDateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  var zurichDateTimeFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  function parseInstant(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
    if (typeof value === "string") {
      var trimmed = value.trim();
      if (!trimmed) return NaN;
      return Date.parse(trimmed);
    }
    return NaN;
  }

  function zurichDay(value) {
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
      return value.trim();
    }
    var ms = parseInstant(value);
    if (!Number.isFinite(ms)) return "";
    var parts = zurichDateFmt.formatToParts(new Date(ms));
    var y = "", m = "", d = "";
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p.type === "year") y = p.value;
      else if (p.type === "month") m = p.value;
      else if (p.type === "day") d = p.value;
    }
    return y && m && d ? y + "-" + m + "-" + d : "";
  }

  function zurichOffsetMinutes(utcMs) {
    var parts = zurichDateTimeFmt.formatToParts(new Date(utcMs));
    var map = {};
    for (var i = 0; i < parts.length; i++) map[parts[i].type] = parts[i].value;
    var hr = Number(map.hour);
    if (hr === 24) hr = 0;
    var asUtc = Date.UTC(
      Number(map.year),
      Number(map.month) - 1,
      Number(map.day),
      hr,
      Number(map.minute),
      Number(map.second)
    );
    var wholeSec = Math.floor(utcMs / 1000) * 1000;
    return Math.round((asUtc - wholeSec) / 60000);
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  /* End of the Europe/Zurich calendar day containing `now` (i.e. 00:00:00 of
   * the next Zurich calendar day, formatted as ISO with offset). */
  function endOfZurichDay(now) {
    var ms = now === undefined ? Date.now() : parseInstant(now);
    if (!Number.isFinite(ms)) return "";
    var day = zurichDay(ms);
    if (!day) return "";
    var seg = day.split("-");
    var y = Number(seg[0]), m = Number(seg[1]), d = Number(seg[2]);
    var nextNoonUtc = Date.UTC(y, m - 1, d + 1, 12, 0, 0);
    var nextDay = new Date(nextNoonUtc).toISOString().slice(0, 10);
    var guess0 = Date.UTC(y, m - 1, d + 1, 0, 0, 0);
    var guess1 = guess0 - zurichOffsetMinutes(guess0) * 60000;
    var offMin = zurichOffsetMinutes(guess1);
    var exactUtc = guess0 - offMin * 60000;
    offMin = zurichOffsetMinutes(exactUtc);
    var sign = offMin >= 0 ? "+" : "-";
    var abs = Math.abs(offMin);
    return nextDay + "T00:00:00" + sign + pad2(Math.floor(abs / 60)) + ":" + pad2(abs % 60);
  }

  /* Returns "open" when valid, "free" when past closes on a freePlay ticket,
   * or null when invalid. */
  function state(ticket, now) {
    if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) return null;
    if (typeof ticket.workshop !== "string" || !ticket.workshop.trim()) return null;
    if (typeof ticket.device !== "string" || !ticket.device.trim()) return null;
    if (typeof ticket.name !== "string" || !ticket.name.trim()) return null;

    var nowMs = now === undefined ? Date.now() : parseInstant(now);
    if (!Number.isFinite(nowMs)) return null;

    var hasOpens = ticket.opens !== undefined && ticket.opens !== null && String(ticket.opens).trim() !== "";
    if (hasOpens) {
      var opensMs = parseInstant(ticket.opens);
      if (!Number.isFinite(opensMs) || nowMs < opensMs) return null;
    }

    var hasCloses = ticket.closes !== undefined && ticket.closes !== null && String(ticket.closes).trim() !== "";
    var hasCreated = ticket.created !== undefined && ticket.created !== null && String(ticket.created).trim() !== "";

    if (!hasCloses && !hasCreated) return null;

    if (hasCloses) {
      var closesMs = parseInstant(ticket.closes);
      if (!Number.isFinite(closesMs)) return null;
      if (nowMs < closesMs) return "open";
      return ticket.freePlay === true ? "free" : null;
    }

    var cDay = zurichDay(ticket.created);
    var nDay = zurichDay(nowMs);
    if (!cDay || cDay !== nDay) return null;
    return "open";
  }

  function isValid(ticket, now) {
    return state(ticket, now) === "open";
  }

  function remove(storage) {
    if (!storage) return;
    try { storage.removeItem(KEY); } catch (e) {}
  }

  function read(storage, now, opts) {
    if (!storage) return null;
    var raw = null;
    try { raw = storage.getItem(KEY); } catch (e) { return null; }
    if (!raw) return null;
    var parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) { remove(storage); return null; }
    var st = state(parsed, now);
    var allowFree = !!(opts && opts.allowFreePlay);
    if (st !== "open" && !(allowFree && st === "free")) {
      remove(storage);
      return null;
    }
    return opts && opts.withState ? { ticket: parsed, state: st } : parsed;
  }

  function write(storage, ticket) {
    if (!storage) return;
    try { storage.setItem(KEY, JSON.stringify(ticket)); } catch (e) {}
  }

  /* The page's localStorage, or null where the browser refuses storage: there,
   * reading window.localStorage itself throws, before read, write or remove
   * could catch anything. */
  function local() {
    try { return typeof localStorage !== "undefined" ? localStorage : null; } catch (e) { return null; }
  }

  return {
    KEY: KEY,
    parseInstant: parseInstant,
    zurichDay: zurichDay,
    endOfZurichDay: endOfZurichDay,
    state: state,
    isValid: isValid,
    read: read,
    write: write,
    remove: remove,
    local: local,
  };
});
