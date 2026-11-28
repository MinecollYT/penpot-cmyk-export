// Runs in the Penpot sandbox: delivers selection, colors and PNG and PDF exports to the UI.
const ROOT_ID = "00000000-0000-0000-0000-000000000000";
const PREVIEW_MAX = 1400; // longest edge of the preview in pixels
const HIRES_MAX = 4096; // upper limit for the large view
const HIRES_PX = 16e6; // at most 16 MP (memory and compute time of the preview)
const WIN = { width: 900, height: 800 };
const MAX_COLORS = 24;
const DATA_KEY = "cmyk-export-v1"; // plugin data on the top-level board (settings per board)
const MAX_DATA = 8000;

const later = typeof setTimeout === "function" ? setTimeout : (fn) => { fn(); return 0; };
const cancel = typeof clearTimeout === "function" ? clearTimeout : () => {};

const state = { ready: false, wholeBoard: true, previewMax: PREVIEW_MAX };
let shapeListenerId = null;
let watchedId = null;
let timer = null;
let busy = false;
let pending = false;

penpot.ui.open("CMYK-Export", `index.html?theme=${encodeURIComponent(penpot.theme)}`, WIN);

function topLevel(shape) {
  let cur = shape;
  for (let i = 0; i < 100; i++) {
    const parent = cur.parent;
    if (!parent || parent.id === ROOT_ID || parent.id === cur.id) break;
    cur = parent;
  }
  return cur;
}

function getTarget() {
  const sel = penpot.selection;
  if (!sel || sel.length === 0) return null;
  return state.wholeBoard ? topLevel(sel[0]) : sel[0];
}

// Only opaque solid colors: only these end up 1:1 as RGB pixels in the export
function collectColors(shape, out, depth = 0) {
  if (!shape || out.size >= MAX_COLORS || depth > 30) return;
  const solid = (c, o) => typeof c === "string" && (o === undefined || o === null || o >= 1);
  if (Array.isArray(shape.fills)) {
    for (const f of shape.fills) if (solid(f.fillColor, f.fillOpacity) && !f.fillColorGradient && !f.fillImage) out.add(f.fillColor.toLowerCase());
  }
  if (Array.isArray(shape.strokes)) {
    for (const s of shape.strokes) if (solid(s.strokeColor, s.strokeOpacity) && !s.strokeColorGradient) out.add(s.strokeColor.toLowerCase());
  }
  if (Array.isArray(shape.children)) {
    for (const c of shape.children) collectColors(c, out, depth + 1);
  }
}

const describe = (t) => ({ id: t.id, name: String(t.name || ""), width: Number(t.width) || 0, height: Number(t.height) || 0 });
const errText = (e) => String((e && e.message) || e || "Unbekannter Fehler");

async function sendPreview() {
  if (!state.ready) return;
  if (busy) { pending = true; return; }
  const target = getTarget();
  if (!target) { penpot.ui.sendMessage({ type: "selection", target: null, colors: [] }); return; }
  busy = true;
  try {
    const colors = new Set();
    collectColors(target, colors);
    const info = describe(target);
    const board = topLevel(target);
    let saved = "";
    try { saved = String(board.getPluginData(DATA_KEY) || ""); } catch { /* no data readable */ }
    penpot.ui.sendMessage({ type: "selection", target: info, colors: [...colors].slice(0, MAX_COLORS), boardId: board.id, boardName: String(board.name || ""), saved });
    const max = state.previewMax;
    const area = Math.max(1, info.width * info.height);
    const scale = Math.min(max > PREVIEW_MAX ? 4 : 2, max / Math.max(1, info.width, info.height), Math.sqrt(HIRES_PX / area));
    const bytes = await target.export({ type: "png", scale });
    penpot.ui.sendMessage({ type: "preview", id: info.id, bytes });
  } catch (e) {
    penpot.ui.sendMessage({ type: "error", message: errText(e) });
  } finally {
    busy = false;
    if (pending) { pending = false; schedule(); }
  }
}

function schedule(delay = 350) {
  cancel(timer);
  timer = later(sendPreview, delay);
}

function watchTarget() {
  const target = getTarget();
  const id = target ? target.id : null;
  if (id === watchedId) return;
  if (shapeListenerId) { penpot.off(shapeListenerId); shapeListenerId = null; }
  watchedId = id;
  if (target) shapeListenerId = penpot.on("shapechange", () => schedule(), { shapeId: id });
}

async function handleExport(msg) {
  const reqId = Number(msg.reqId);
  const scale = Number(msg.scale);
  const fail = (message, code) => penpot.ui.sendMessage({ type: "export-error", reqId, message, code });
  if (!Number.isFinite(scale) || scale <= 0 || scale > 64) return fail("Ungültiger Skalierungsfaktor.", "badScale");
  const target = getTarget();
  if (!target || target.id !== msg.id) return fail("Die Auswahl hat sich geändert. Bitte erneut exportieren.", "selectionChanged");
  const hidden = msg.hideGuides ? hideGuides(target) : [];
  try {
    // "pdf": vector PDF (RGB) from Penpot, the UI converts it to CMYK
    const bytes = await target.export(msg.format === "pdf" ? { type: "pdf" } : { type: "png", scale });
    penpot.ui.sendMessage({ type: "export-result", reqId, bytes });
  } catch (e) {
    fail(errText(e));
  } finally {
    for (const s of hidden) { try { s.hidden = false; } catch { /* layer gone */ } }
  }
}

// ponytail: detection by layer name only, enough for templates with named helper layers
const GUIDE_NAME = /^(beschnitt|beschnittzugabe|sicherheitsabstand|hilfslinien?|hilfsebenen?|bleed( ?(area|zone))?|safe ?(area|zone)|safety ?(margin|zone)|trim ?(line|box)?|guides?|guide ?layers?)$/i;
function hideGuides(root) {
  const out = [];
  const walk = (s) => {
    for (const c of s.children || []) {
      if (!c.hidden && GUIDE_NAME.test(String(c.name || "").trim())) { c.hidden = true; out.push(c); }
      else walk(c);
    }
  };
  try { walk(root); } catch { /* no children readable */ }
  return out;
}

// Writes plugin data only, the design stays unchanged
function saveBoardData(msg) {
  const reply = (ok, message, empty, code) => penpot.ui.sendMessage({ type: "saved", boardId: msg.boardId, ok, message, empty, code });
  try {
    const data = typeof msg.data === "string" ? msg.data : "";
    if (data.length > MAX_DATA) return reply(false, "Daten zu groß.", false, "dataTooLarge");
    let board = null;
    const sel = penpot.selection;
    if (sel && sel.length) { const t = topLevel(sel[0]); if (t.id === msg.boardId) board = t; }
    if (!board && penpot.currentPage && typeof penpot.currentPage.getShapeById === "function") board = penpot.currentPage.getShapeById(msg.boardId);
    if (!board) return reply(false, "Board nicht gefunden.", false, "boardNotFound");
    board.setPluginData(DATA_KEY, data);
    reply(true, "", data === "");
  } catch (e) {
    reply(false, errText(e), false);
  }
}

penpot.on("selectionchange", () => { watchTarget(); schedule(150); });
// shapechange only fires for the observed element itself, changes to children arrive via contentsave
penpot.on("contentsave", () => schedule());
penpot.on("themechange", (theme) => penpot.ui.sendMessage({ type: "theme", theme }));

penpot.ui.onMessage((msg) => {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "ready":
    case "settings":
      if (msg.type === "ready") penpot.ui.sendMessage({ type: "caps", resize: typeof penpot.ui.resize === "function" });
      state.ready = true;
      state.wholeBoard = msg.wholeBoard !== false;
      watchedId = undefined; // re-register listener
      watchTarget();
      schedule(50);
      break;
    case "refresh":
      schedule(0);
      break;
    case "preview-size": {
      const max = Number(msg.max);
      state.previewMax = Number.isFinite(max) ? Math.min(HIRES_MAX, Math.max(PREVIEW_MAX, Math.round(max))) : PREVIEW_MAX;
      if (msg.refresh) schedule(0);
      break;
    }
    case "resize":
      // Penpot clamps to the window size minus margin, so request generously
      if (typeof penpot.ui.resize === "function") {
        if (msg.big) penpot.ui.resize(4000, 3000);
        else penpot.ui.resize(WIN.width, WIN.height);
      }
      break;
    case "export":
      handleExport(msg);
      break;
    case "save":
      saveBoardData(msg);
      break;
  }
});
