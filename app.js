// Plugin-Oberflaeche: Softproof, Overrides, Warnungen und Export als CMYK-PDF (Vektor oder Pixel) und TIFF.
import { instantiate } from "./lib/lcms.js";
import * as X from "./export.js";
import * as V from "./pdf-vector.js";
import { t, lang, locale, setLang, applyI18n } from "./i18n.js";

const FLAG_BPC = 0x2000;
const INTENT_RELATIVE = 1;
const INTENT_ABSOLUTE = 3;
const MAX_OUT_PX = 40e6; // Ausgabe inkl. Beschnitt (~160 MB RGBA + 160 MB CMYK)
const MAX_SRC_PX = 60e6; // PNG aus Penpot
const MAX_SIDE = 32767; // Canvas-Grenze der Browser
const EXPORT_TIMEOUT = 180000;
const DASH = "–";

const $ = (id) => document.getElementById(id);
const send = (msg) => parent.postMessage(msg, "*");
const fmt = (v, d = 1) => v.toLocaleString(locale(), { maximumFractionDigits: d });
const pct = (v) => t("pct", { n: v });

// ---------- Theme ----------
const setTheme = (t) => { document.documentElement.dataset.theme = t === "light" ? "light" : "dark"; };
setTheme(new URLSearchParams(location.search).get("theme"));

// ---------- Einstellungen ----------
const DEFAULTS = {
  intent: 1, bpc: true, kOnly: true, hideGuides: true, paper: false, unit: "mm", wholeBoard: true,
  bleed: { t: 3 / 25.4, b: 3 / 25.4, l: 3 / 25.4, r: 3 / 25.4 }, cropMarks: true,
  overlay: "none", overlayColor: "#00ff66", tolerance: 4, tacLimit: 300,
  dpi: 300, scaleFactor: 1, fmtVec: true, fmtPdf: false, fmtTiff: false, profileKey: "",
  fit: "contain", boardBleedOn: false, boardBleed: 3 / 25.4, boardBleedCrop: false,
};
const settings = { ...DEFAULTS, ...readStored() };
settings.bleed = { ...DEFAULTS.bleed, ...(settings.bleed || {}) };
if (!(settings.boardBleed > 0 && settings.boardBleed <= 1)) settings.boardBleed = DEFAULTS.boardBleed;
if (!X.UNITS[settings.unit]) settings.unit = "mm";

function readStored() {
  try { return JSON.parse(localStorage.getItem("cmyk-export-settings") || "{}") || {}; } catch { return {}; }
}
function store() {
  try { localStorage.setItem("cmyk-export-settings", JSON.stringify(settings)); } catch { /* privat */ }
}

// ---------- Zustand ----------
let lcms = null, srgb = 0;
let profile = null; // { handle, bytes, name }
let xf = null;
let kLut = null; // Grauwert -> K fuer "Schwarz und Grau nur auf K"
let target = null; // { id, name, width, height }
let preview = null; // { id, rgba, w, h }
let sizeIn = null; // { w, h } in Zoll, Ausgabegroesse ohne Beschnitt
let overrides = []; // { hex, cmyk:[c,m,y,k] in %, edited, auto }
let selColors = []; // Volltonfarben der aktuellen Auswahl (Hex)
let split = 50;
let renderToken = 0;
let exporting = false;
let reqSeq = 0;
const pendingExports = new Map();
let downloadUrls = [];

function setStatus(text, cls = "") {
  const el = $("status");
  el.textContent = text;
  el.className = "status " + cls;
}

// ---------- Farbmathematik ----------
const LIN = new Float32Array(256).map((_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
});
const fLab = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
function lab(r, g, b) {
  const R = LIN[r], G = LIN[g], B = LIN[b];
  const x = fLab((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047);
  const y = fLab(R * 0.2126 + G * 0.7152 + B * 0.0722);
  const z = fLab((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
function deltaE(r1, g1, b1, r2, g2, b2) {
  const a = lab(r1, g1, b1), b = lab(r2, g2, b2);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
function hexToRgb(hex) {
  let h = String(hex || "").replace("#", "").trim();
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (h.length === 8) h = h.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  const v = parseInt(h, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
const toHex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();

// ---------- Profil und Transformationen ----------
function openProfile(bytes) {
  // Ueber den WASM-Heap statt cwrap("array"): das legt die Daten auf den kleinen Stack
  const ptr = lcms._malloc(bytes.length);
  if (!ptr) return 0;
  lcms.HEAPU8.set(bytes, ptr);
  const handle = lcms._cmsOpenProfileFromMem(ptr, bytes.length);
  lcms._free(ptr);
  return handle;
}

function setProfile(bytes, fileName) {
  const handle = openProfile(bytes);
  if (!handle) throw new Error(t("profile.err.read"));
  if (lcms.cmsGetColorSpaceASCII(handle) !== "CMYK") {
    lcms.cmsCloseProfile(handle);
    throw new Error(t("profile.err.notCmyk"));
  }
  const name = (lcms.cmsGetProfileInfoASCII(handle, 0, "en", "US") || "").replace(/\0/g, "").trim() || fileName;
  const old = profile;
  profile = { handle, bytes, name };
  try {
    rebuildTransforms();
  } catch (e) {
    lcms.cmsCloseProfile(handle);
    profile = old;
    rebuildTransforms();
    throw e;
  }
  if (old) lcms.cmsCloseProfile(old.handle);
  $("profileName").textContent = t("profile.active", { name });
}

// ---------- Pro Board speichern (Plugin-Daten am Board in der Penpot-Datei) ----------
const SCHEMA = 1;
const BOARD_KEYS = ["intent", "bpc", "kOnly", "hideGuides", "paper", "unit", "cropMarks", "overlay", "overlayColor", "tolerance", "tacLimit", "dpi", "scaleFactor", "fmtVec", "fmtPdf", "fmtTiff", "fit", "boardBleedOn", "boardBleedCrop"];
let boardId = null, boardName = "", boardHasData = false, boardLoading = false, sizeCustom = false;
let boardMode = "default"; // default | loaded | saved | reset | error
let boardError = "";
let saveTimer = 0;
const r4 = (v) => Math.round(v * 1e4) / 1e4;

function serializeBoard() {
  const o = { v: SCHEMA };
  for (const k of BOARD_KEYS) o[k] = settings[k];
  o.bleed = {};
  for (const k of ["t", "b", "l", "r"]) o.bleed[k] = r4(settings.bleed[k] || 0);
  o.bb = r4(settings.boardBleed);
  const pk = keyOf(profileValue);
  if (PROFILES[pk]?.file) o.profile = pk;
  if (sizeCustom && sizeIn) o.size = [r4(sizeIn.w), r4(sizeIn.h)];
  o.ov = overrides.filter((x) => x.edited && hexToRgb(x.hex)).slice(0, 50)
    .map((x) => [x.hex, x.cmyk.map((v) => (Number.isFinite(v) ? Math.round(v) : null))]);
  return JSON.stringify(o);
}

// Validiert gespeicherte Daten; gibt nur geprueft gueltige Felder zurueck, kaputte Daten ergeben null
function parseBoard(str) {
  if (typeof str !== "string" || !str || str.length > 20000) return null;
  let o;
  try { o = JSON.parse(str); } catch { return null; }
  if (!o || typeof o !== "object" || o.v !== SCHEMA) return null;
  const out = {};
  for (const k of BOARD_KEYS) {
    const e = $(k);
    let v = o[k];
    if (e.type === "checkbox") { if (typeof v !== "boolean") continue; }
    else if (k === "overlayColor") { if (typeof v !== "string" || !/^#[0-9a-f]{6}$/i.test(v)) continue; }
    else if (e.tagName === "SELECT") {
      if ((typeof v !== "string" && typeof v !== "number") || ![...e.options].some((op) => op.value === String(v))) continue;
      if (typeof DEFAULTS[k] === "number") v = Number(v); else v = String(v);
    } else if (e.type === "number") {
      v = typeof v === "number" ? v : NaN;
      if (!Number.isFinite(v) || v < Number(e.min) || v > Number(e.max)) continue;
    } else continue;
    out[k] = v;
  }
  if (o.bleed && typeof o.bleed === "object") {
    out.bleed = {};
    for (const k of ["t", "b", "l", "r"]) { const v = o.bleed[k]; if (typeof v === "number" && v >= 0 && v <= 4) out.bleed[k] = v; }
  }
  if (typeof o.bb === "number" && o.bb > 0 && o.bb <= 1) out.boardBleed = o.bb;
  if (typeof o.profile === "string" && PROFILES[keyOf(o.profile)]?.file) out.profile = keyOf(o.profile);
  if (Array.isArray(o.size) && o.size.length === 2 && o.size.every((v) => typeof v === "number" && v > 0 && v <= 1000)) out.size = o.size;
  out.ov = [];
  if (Array.isArray(o.ov)) {
    for (const row of o.ov.slice(0, 50)) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || !Array.isArray(row[1]) || row[1].length !== 4) continue;
      const rgb = hexToRgb(row[0]);
      if (!rgb) continue;
      const cmyk = row[1].map((v) => (typeof v === "number" && v >= 0 && v <= 100 ? v : NaN));
      out.ov.push({ hex: toHex(rgb), cmyk, edited: true });
    }
  }
  return out;
}

function syncControls() {
  for (const k of BOARD_KEYS) {
    const e = $(k);
    if (e.type === "checkbox") e.checked = settings[k]; else e.value = settings[k];
  }
  showSizes();
}

function clearProfile() {
  ++profileSeq;
  freeTransforms();
  if (profile) lcms.cmsCloseProfile(profile.handle);
  profile = null;
  profileValue = "";
  settings.profileKey = "";
  $("profileSel").value = "";
  profileHint("");
  $("profileName").textContent = t("profile.none");
  store();
  updateExportButton();
}

async function applyBoard(d, { reset = false } = {}) {
  boardLoading = true;
  try {
    for (const k of BOARD_KEYS) settings[k] = DEFAULTS[k];
    settings.bleed = { ...DEFAULTS.bleed };
    settings.boardBleed = DEFAULTS.boardBleed;
    if (d) {
      for (const k of BOARD_KEYS) if (k in d) settings[k] = d[k];
      if (d.bleed) Object.assign(settings.bleed, d.bleed);
      if (d.boardBleed) settings.boardBleed = d.boardBleed;
    }
    overrides = d ? d.ov : [];
    sizeCustom = !!(d && d.size);
    if (sizeCustom) sizeIn = { w: d.size[0], h: d.size[1] };
    else sizeIn = target && target.width > 0 && target.height > 0 ? { w: target.width / 96, h: target.height / 96 } : null;
    syncControls();
    if (xf) { try { rebuildTransforms(); } catch (err) { setStatus(err.message, "bad"); } }
    const want = d && d.profile ? d.profile : reset ? "" : String(settings.profileKey || "");
    if (!lcms) { if (PROFILES[keyOf(want)]?.file) settings.profileKey = want; }
    else if (reset) clearProfile();
    else if (PROFILES[keyOf(want)]?.file && (!profile || profileValue !== want)) await chooseProfile(want);
    recomputeAutoOverrides();
    mergeSelectionColors();
    renderOverrides();
    updateInfo();
    updateExportButton();
    schedulePreview();
  } finally {
    boardLoading = false;
  }
}

function scheduleSave() {
  if (boardLoading || !boardId) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}
function flushSave() {
  if (!saveTimer || !boardId) return;
  clearTimeout(saveTimer);
  saveTimer = 0;
  send({ type: "save", boardId, data: serializeBoard() });
}

function updateBoardNote() {
  const box = $("boardBox");
  box.hidden = !boardId;
  if (!boardId) return;
  const state = {
    loaded: t("board.state.loaded"),
    saved: t("board.state.saved"),
    reset: t("board.state.reset"),
    error: t("board.state.error", { error: boardError }),
    default: t("board.state.default"),
  }[boardMode];
  $("boardState").textContent = state;
  $("boardNameTxt").textContent = boardName;
  $("boardNote").title = `${state} ${boardName}`;
  $("boardNote").className = "board-note" + (boardMode === "error" ? " bad" : "");
  $("boardStored").hidden = !boardHasData;
  $("resetBoard").disabled = !boardHasData;
}

function bindBoardUI() {
  const reset = $("resetBoard"), conf = $("resetConfirm");
  const closeConfirm = () => { conf.hidden = true; reset.hidden = false; };
  reset.addEventListener("click", () => { reset.hidden = true; conf.hidden = false; $("resetNo").focus(); });
  $("resetNo").addEventListener("click", () => { closeConfirm(); reset.focus(); });
  $("resetYes").addEventListener("click", async () => {
    closeConfirm();
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (boardId) send({ type: "save", boardId, data: "" });
    boardHasData = false;
    boardMode = "reset";
    updateBoardNote();
    await applyBoard(null, { reset: true });
    reset.focus();
  });
}

// ---------- Profilkatalog ----------
// file: liegt in profiles/ (Lizenzen siehe profiles/LICENSES.md, Dateien unveraendert mit Originalnamen).
// get: darf laut Lizenz nicht mitgeliefert werden, Nutzer laedt es selbst und waehlt die Datei aus.
const ECI = { links: [["ECI", "https://www.eci.org/doku.php?id=en:downloads"]] };
const ADOBE = { links: [["Adobe (Windows)", "https://www.adobe.com/support/downloads/iccprofiles/iccprofiles_win.html"], ["Adobe (Mac)", "https://www.adobe.com/support/downloads/iccprofiles/iccprofiles_mac.html"]] };
const PROFILES = {
  pso3c: { name: "PSO Coated v3 (FOGRA51)", get: { ...ECI, fileName: "PSOcoated_v3.icc" } },
  pso3u: { name: "PSO Uncoated v3 (FOGRA52)", get: { ...ECI, fileName: "PSOuncoated_v3_FOGRA52.icc" } },
  isoc2: { name: "ISO Coated v2 (ECI)", file: "ISOcoated_v2_eci.icc" },
  isoc2_300: { name: "ISO Coated v2 300% (ECI)", file: "ISOcoated_v2_300_eci.icc" },
  isow: { name: "ISO Web Coated (FOGRA28)", file: "ISOwebcoated.icc" },
  psoc: { name: "PSO Coated NPscreen (ECI)", file: "PSO_Coated_NPscreen_ISO12647_eci.icc" },
  psoc300: { name: "PSO Coated 300% NPscreen (ECI)", file: "PSO_Coated_300_NPscreen_ISO12647_eci.icc" },
  psou: { name: "PSO Uncoated (ECI)", file: "PSO_Uncoated_ISO12647_eci.icc" },
  psoun: { name: "PSO Uncoated NPscreen (ECI)", file: "PSO_Uncoated_NPscreen_ISO12647_eci.icc" },
  psolwci: { name: "PSO LWC Improved (ECI)", file: "PSO_LWC_Improved_eci.icc" },
  psolwcs: { name: "PSO LWC Standard (ECI)", file: "PSO_LWC_Standard_eci.icc" },
  scp: { name: "SC Paper (ECI)", file: "SC_paper_eci.icc" },
  isouy: { name: "ISO Uncoated Yellowish (ECI)", file: "ISOuncoatedyellowish.icc" },
  cf39: { name: "Coated FOGRA39 (VIGC)", file: "Coated_Fogra39L_VIGC_300.icc" },
  uf47: { name: "Uncoated FOGRA47 (VIGC)", file: "Uncoated_Fogra47L_VIGC_300.icc" },
  isou: { name: "ISO Uncoated (FOGRA29)", file: "ISOuncoated.icc" },
  gracol13: { name: "GRACoL 2013", file: "GRACoL2013_CRPC6.icc" },
  gracol13u: { name: "GRACoL 2013 Uncoated", file: "GRACoL2013UNC_CRPC3.icc" },
  gracol06: { name: "GRACoL 2006 Coated", file: "GRACoL2006_Coated1v2.icc" },
  swop13: { name: "SWOP 2013 Grade #3", file: "SWOP2013C3_CRPC5.icc" },
  swop3: { name: "SWOP 2006 Grade #3", file: "SWOP2006_Coated3v2.icc" },
  swop5: { name: "SWOP 2006 Grade #5", file: "SWOP2006_Coated5v2.icc" },
  usweb: { name: "US Web Uncoated", get: { ...ADOBE, fileName: "USWebUncoated.icc" } },
  jc11c: { name: "Japan Color 2011 Coated", file: "JapanColor2011Coated.icc" },
  jc01c: { name: "Japan Color 2001 Coated", get: { ...ADOBE, fileName: "JapanColor2001Coated.icc" } },
  jc01u: { name: "Japan Color 2001 Uncoated", get: { ...ADOBE, fileName: "JapanColor2001Uncoated.icc" } },
  jc02n: { name: "Japan Color 2002 Newspaper", get: { ...ADOBE, fileName: "JapanColor2002Newspaper.icc" } },
  jc03w: { name: "Japan Color 2003 Web Coated", get: { ...ADOBE, fileName: "JapanColor2003WebCoated.icc" } },
  jwad: { name: "Japan Web Coated (Ad)", get: { ...ADOBE, fileName: "JapanWebCoated.icc" } },
};
const QUICK = [
  ["profile.quick.euModern", "pso3c"],
  ["profile.quick.euUncoated", "uf47"],
  ["profile.quick.euClassic", "isoc2_300"],
  ["profile.quick.usModern", "gracol13"],
  ["profile.quick.usLegacy", "gracol06"],
  ["profile.quick.usMagazine", "swop5"],
  ["profile.quick.usWebLowInk", "swop3"],
  ["profile.quick.usUncoated", "gracol13u"],
];
const GROUPS = [
  ["profile.group.europe", ["pso3c", "pso3u", "isoc2", "isoc2_300", "isow", "isou", "isouy", "psoc", "psoc300", "psou", "psoun", "psolwci", "psolwcs", "scp", "cf39", "uf47"]],
  ["profile.group.northAmerica", ["gracol13", "gracol13u", "gracol06", "swop13", "swop3", "swop5", "usweb"]],
  ["profile.group.japan", ["jc11c", "jc01c", "jc01u", "jc02n", "jc03w", "jwad"]],
];
const CUSTOM = "custom";
const keyOf = (value) => String(value || "").replace(/^q:/, "");
const profileCache = new Map();
let profileSeq = 0;
let profileValue = ""; // zuletzt erfolgreich gewaehlter Eintrag (fuer Abbruch im Datei-Dialog)

function buildProfileSelect() {
  const sel = $("profileSel");
  const opt = (value, text) => el("option", { value }, text);
  const suffix = (k) => (PROFILES[k].file ? "" : t("profile.suffix.download"));
  sel.append(opt("", t("profile.placeholder")));
  sel.append(el("optgroup", { label: t("profile.group.quick") }, ...QUICK.map(([q, k]) => opt(`q:${k}`, `${t(q)}: ${PROFILES[k].name}${suffix(k)}`))));
  for (const [label, keys] of GROUPS) sel.append(el("optgroup", { label: t(label) }, ...keys.map((k) => opt(k, PROFILES[k].name + suffix(k)))));
  sel.append(el("optgroup", { label: t("profile.group.custom") }, opt(CUSTOM, t("profile.custom.option"))));
}

function profileHint(value) {
  const p = PROFILES[keyOf(value)];
  const hint = $("profileHint");
  hint.textContent = "";
  if (value === CUSTOM) hint.append(t("profile.hint.custom"));
  else if (p && !p.file && p.get) {
    const links = p.get.links.flatMap(([label, url], i) => [i ? t("profile.hint.or") : "", el("a", { href: url, target: "_blank", rel: "noopener" }, label)]);
    hint.append(t("profile.hint.license1", { name: p.name }), ...links,
      t("profile.hint.license2", { file: p.get.fileName }));
  }
  hint.hidden = !hint.textContent;
  $("loadProfile").hidden = !(value === CUSTOM || (p && !p.file));
}

async function chooseProfile(value, { fromUser = false } = {}) {
  const p = PROFILES[keyOf(value)];
  const sel = $("profileSel");
  profileHint(value);
  if (!p || !p.file) {
    ++profileSeq; // laufenden Download nicht mehr anwenden
    $("profileName").textContent = profile ? t("profile.active", { name: profile.name }) : t("profile.none");
    // Eigenes Profil: gleich den Datei-Dialog, bei Abbruch zurueck zur vorherigen Wahl.
    // Nicht enthaltenes Profil: erst Hinweis mit Bezugsquelle, Datei ueber den Button.
    if (fromUser && value === CUSTOM) $("profileFile").click();
    return;
  }
  const seq = ++profileSeq;
  try {
    $("profileName").textContent = t("profile.loading", { name: p.name });
    let bytes = profileCache.get(p.file);
    if (!bytes) {
      const res = await fetch(`./profiles/${encodeURIComponent(p.file)}`);
      if (!res.ok) throw new Error(t("profile.err.notFound", { status: res.status }));
      bytes = new Uint8Array(await res.arrayBuffer());
      profileCache.set(p.file, bytes);
    }
    if (seq !== profileSeq) return;
    setProfile(bytes, p.file);
    profileValue = sel.value = value;
    settings.profileKey = value;
    store();
    profileChanged();
    if (fromUser) scheduleSave();
  } catch (e) {
    if (seq !== profileSeq) return;
    setStatus(`${p.name}: ${e.message || e}`, "bad");
    sel.value = profileValue || value;
    profileHint(sel.value);
    $("profileName").textContent = profile ? t("profile.active", { name: profile.name }) : t("profile.none");
  }
}

function profileChanged() {
  recomputeAutoOverrides();
  renderOverrides();
  if ($("status").classList.contains("bad") || $("status").classList.contains("warn")) setStatus("");
  updateExportButton();
  schedulePreview();
}

function freeTransforms() {
  if (!xf) return;
  for (const t of Object.values(xf)) if (t) lcms.cmsDeleteTransform(t);
  xf = null;
  kLut = null;
}

function rebuildTransforms() {
  freeTransforms();
  if (!profile) return;
  const p = profile.handle;
  const RGB8 = lcms.cmsFormatterForColorspaceOfProfile(srgb, 1, 0);
  const CMYK8 = lcms.cmsFormatterForColorspaceOfProfile(p, 1, 0);
  const bpc = settings.bpc ? FLAG_BPC : 0;
  const t = {
    toCmyk: lcms.cmsCreateTransform(srgb, RGB8, p, CMYK8, settings.intent, bpc),
    toScreen: settings.paper
      ? lcms.cmsCreateTransform(p, CMYK8, srgb, RGB8, INTENT_ABSOLUTE, 0)
      : lcms.cmsCreateTransform(p, CMYK8, srgb, RGB8, INTENT_RELATIVE, FLAG_BPC),
    // Hin- und Rueckweg fuer die Gamut-Pruefung
    toCmykRel: lcms.cmsCreateTransform(srgb, RGB8, p, CMYK8, INTENT_RELATIVE, FLAG_BPC),
    toScreenRel: lcms.cmsCreateTransform(p, CMYK8, srgb, RGB8, INTENT_RELATIVE, FLAG_BPC),
  };
  xf = t;
  if (Object.values(t).some((v) => !v)) {
    freeTransforms();
    throw new Error(t("profile.err.transform"));
  }
  kLut = X.buildKLut(lcms, p);
}

// ---------- Overrides ----------
function overrideMap() {
  const map = new Map();
  for (const o of overrides) {
    const rgb = hexToRgb(o.hex);
    if (!rgb || o.cmyk.some((v) => !Number.isFinite(v))) continue;
    map.set((rgb[0] << 16) | (rgb[1] << 8) | rgb[2], Uint8Array.from(o.cmyk, (v) => Math.round(Math.min(100, Math.max(0, v)) * 2.55)));
  }
  return map;
}

function profileCmyk(rgb) {
  if (!xf) return [NaN, NaN, NaN, NaN];
  if (settings.kOnly && kLut && rgb[0] === rgb[1] && rgb[0] === rgb[2]) return [0, 0, 0, Math.round(kLut[rgb[0]] / 2.55)];
  const c = lcms.cmsDoTransform(xf.toCmyk, Uint8Array.from(rgb), 1);
  return [0, 1, 2, 3].map((i) => Math.round(c[i] / 2.55));
}

function isOutOfGamut(rgb) {
  if (!xf) return false;
  const rt = lcms.cmsDoTransform(xf.toScreenRel, lcms.cmsDoTransform(xf.toCmykRel, Uint8Array.from(rgb), 1), 1);
  return deltaE(rgb[0], rgb[1], rgb[2], rt[0], rt[1], rt[2]) > settings.tolerance;
}

// Schwarz/Grau nur auf K, Overrides und Kantenpixel auf die umgerechneten CMYK-Daten anwenden (Vorschau und Export)
function applyCorrections(rgba, w, h, cmyk, dstOffset, fixedKeys) {
  let map = overrideMap();
  const kMask = settings.kOnly && kLut ? X.applyKOnly(rgba, w, h, cmyk, kLut, dstOffset) : null;
  let mask = X.applyOverrides(rgba, w, h, cmyk, map, dstOffset);
  if (kMask) {
    // Schwarz als Mischpartner, damit Kanten von Schwarz auf Farbe auch nur K aus dem Schwarz bekommen
    if (!map.has(0)) { map = new Map(map); map.set(0, Uint8Array.of(0, 0, 0, 255)); }
    if (mask) for (let p = 0; p < mask.length; p++) { if (!mask[p]) mask[p] = kMask[p]; }
    else mask = kMask;
  }
  return X.blendEdges(rgba, w, h, cmyk, map, mask, dstOffset, fixedKeys, !!kMask);
}

// Korrigiert: Nutzer hat eigene CMYK-Werte gesetzt, die vom berechneten Profilwert abweichen
function isFixed(o) {
  const rgb = hexToRgb(o.hex);
  if (!o.edited || !rgb || o.cmyk.some((v) => !Number.isFinite(v))) return false;
  const calc = profileCmyk(rgb);
  return o.cmyk.some((v, i) => Math.round(v) !== calc[i]);
}

function fixedKeySet() {
  const set = new Set();
  for (const o of overrides) {
    const c = hexToRgb(o.hex);
    if (c && isFixed(o)) set.add((c[0] << 16) | (c[1] << 8) | c[2]);
  }
  return set;
}

function recomputeAutoOverrides() {
  for (const o of overrides) {
    const rgb = hexToRgb(o.hex);
    if (!o.edited && rgb) o.cmyk = profileCmyk(rgb);
  }
}

// Automatische Zeilen aus der Auswahl nur bei gesetztem Haken; manuelle und geaenderte Zeilen bleiben immer
function mergeSelectionColors() {
  const kept = overrides.filter((o) => o.edited);
  const seen = new Set(kept.map((o) => (o.hex || "").toUpperCase()));
  for (const c of $("selColors").checked ? selColors : []) {
    const rgb = hexToRgb(c);
    if (!rgb) continue;
    const hex = toHex(rgb);
    if (seen.has(hex)) continue;
    seen.add(hex);
    kept.push({ hex, cmyk: profileCmyk(rgb), edited: false, auto: true });
  }
  const sig = (list) => list.map((o) => o.hex + (o.edited ? "*" : "")).join();
  if (sig(kept) === sig(overrides)) return; // nichts neu, Eingaben nicht stoeren
  overrides = kept;
  renderOverrides();
}

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("aria-") || k === "role" || k === "for") e.setAttribute(k, v);
    else e[k] = v;
  }
  for (const c of children) e.append(c);
  return e;
}

function renderOverrides() {
  const list = $("ovList");
  list.textContent = "";
  overrides.forEach((o, i) => {
    const nr = i + 1;
    const rgb = hexToRgb(o.hex);
    const swatch = el("input", { type: "color", value: (rgb ? toHex(rgb) : "#000000").toLowerCase(), "aria-label": t("spot.swatch"), title: t("spot.swatch") });
    const hex = el("input", { type: "text", value: o.hex, maxLength: 7, spellcheck: false, autocomplete: "off", "aria-label": t("spot.hexAria", { nr }) });
    const setHex = (v, fromPicker) => {
      const c = hexToRgb(v);
      hex.setAttribute("aria-invalid", c ? "false" : "true");
      if (!c) return;
      o.hex = toHex(c);
      o.edited = true;
      if (fromPicker) hex.value = o.hex; // Hex-Feld nicht beim Tippen überschreiben
      swatch.value = o.hex.toLowerCase();
      updateGamutMark();
      schedulePreview();
      scheduleSave();
    };
    swatch.addEventListener("input", () => setHex(swatch.value, true));
    hex.addEventListener("input", () => setHex(hex.value, false));
    hex.addEventListener("blur", () => { if (hexToRgb(hex.value)) hex.value = o.hex; });

    const chans = ["C", "M", "Y", "K"].map((name, ci) => {
      const inp = el("input", { type: "number", min: 0, max: 100, step: 1, value: Number.isFinite(o.cmyk[ci]) ? o.cmyk[ci] : "", placeholder: DASH, "aria-label": t("spot.channelAria", { channel: name, nr }) });
      inp.addEventListener("input", () => {
        const v = inp.value === "" ? NaN : Math.min(100, Math.max(0, Number(inp.value)));
        o.cmyk[ci] = v;
        o.edited = true;
        updateGamutMark();
        schedulePreview();
        scheduleSave();
      });
      return el("label", { class: "ch" }, name, inp);
    });
    const del = el("button", { type: "button", class: "del", "aria-label": t("spot.removeAria", { nr }), title: t("spot.removeTitle") }, "×");
    del.addEventListener("click", () => {
      overrides = overrides.filter((x) => x !== o);
      renderOverrides();
      schedulePreview();
      scheduleSave();
      $("ovAdd").focus();
    });
    const mark = el("span", { class: "warnmark" });
    const updateGamutMark = () => {
      const c = hexToRgb(o.hex);
      const out = !!c && isOutOfGamut(c);
      const fixed = out && isFixed(o);
      mark.textContent = out ? (fixed ? t("spot.gamutMarkFixed") : t("spot.gamutMark")) : "";
      mark.className = fixed ? "warnmark fixed" : "warnmark";
    };
    updateGamutMark();
    const pip = el("button", { type: "button", class: "pip", "aria-label": t("spot.pipette"), title: t("spot.pipette") }, "⌖");
    pip.addEventListener("click", () => pickColor((h) => setHex(h, true), pip));
    list.append(el("li", { class: "ov" }, swatch, pip, hex, el("span", { class: "arrow", "aria-hidden": "true" }, "→"), ...chans, del, mark));
  });
}

// ---------- Vorschau ----------
let previewTimer = 0;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => renderPreview(), 120);
}

async function loadPreview(msg) {
  if (!target || msg.id !== target.id) return;
  Z.loading = false;
  const bmp = await createImageBitmap(new Blob([msg.bytes], { type: "image/png" }), { colorSpaceConversion: "none" });
  const w = bmp.width, h = bmp.height;
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff"; // Transparenz = Papier
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  preview = { id: msg.id, rgba: ctx.getImageData(0, 0, w, h).data, w, h };
  await renderPreview();
}

async function renderPreview() {
  const token = ++renderToken;
  if (!preview) return;
  const { rgba, w, h } = preview;
  const n = w * h;
  const orig = $("orig"), proof = $("proof");
  orig.width = proof.width = w;
  orig.height = proof.height = h;
  $("frame").hidden = false;
  $("empty").hidden = true;
  layoutFrame();
  orig.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);

  $("zoomOpen").disabled = false;
  if (!xf) {
    proof.getContext("2d").drawImage(orig, 0, 0);
    setStats(null);
    zoomSync();
    if (!exporting) setStatus(t("profile.status.loadForPreview"), "warn");
    return;
  }

  const cancelled = () => token !== renderToken;
  const cmyk = new Uint8Array(n * 4);
  if (!(await X.transformRows(lcms, xf.toCmyk, { src: rgba, srcStride: 4, inCh: 3, width: w, height: h, dst: cmyk, outCh: 4, isCancelled: cancelled }))) return;
  if (cancelled()) return;
  const fixedKeys = fixedKeySet();
  const edge = applyCorrections(rgba, w, h, cmyk, null, fixedKeys);
  const screen = new Uint8Array(n * 3);
  await X.transformRows(lcms, xf.toScreen, { src: cmyk, srcStride: 4, inCh: 4, width: w, height: h, dst: screen, outCh: 3, yieldEvery: false });

  // Farbauftrag
  const tacLimit255 = (settings.tacLimit / 100) * 255;
  const tacMask = settings.overlay === "tac" ? new Uint8Array(n) : null;
  let tacMax = 0;
  for (let p = 0, k = 0; p < n; p++, k += 4) {
    const t = cmyk[k] + cmyk[k + 1] + cmyk[k + 2] + cmyk[k + 3];
    if (t > tacMax) tacMax = t;
    if (tacMask && t > tacLimit255) tacMask[p] = 1;
  }

  // Gamut: Hin- und Rueckweg relativ farbmetrisch, Abweichung als Delta E
  const rel = new Uint8Array(n * 4), rt = new Uint8Array(n * 3);
  await X.transformRows(lcms, xf.toCmykRel, { src: rgba, srcStride: 4, inCh: 3, width: w, height: h, dst: rel, outCh: 4, yieldEvery: false });
  await X.transformRows(lcms, xf.toScreenRel, { src: rel, srcStride: 4, inCh: 4, width: w, height: h, dst: rt, outCh: 3, yieldEvery: false });
  if (cancelled()) return;
  const gamutMask = new Uint8Array(n);
  let edgeFixed = 0;
  const cache = new Map();
  let gamutOut = 0;
  for (let p = 0, i = 0, j = 0; p < n; p++, i += 4, j += 3) {
    const key = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
    if (fixedKeys.has(key)) continue; // vom Nutzer korrigiert (exakte Override-Farbe)
    if (edge && edge[p] === 2) { edgeFixed++; continue; } // Kantenpixel einer korrigierten Farbe
    let out = cache.get(key);
    if (out === undefined) {
      out = deltaE(rgba[i], rgba[i + 1], rgba[i + 2], rt[j], rt[j + 1], rt[j + 2]) > settings.tolerance;
      cache.set(key, out);
    }
    if (out) { gamutMask[p] = 1; gamutOut++; }
  }

  const mask = settings.overlay === "gamut" ? gamutMask : tacMask;
  const oc = hexToRgb(settings.overlayColor) || [0, 255, 102];
  const img = new ImageData(w, h);
  const d = img.data;
  for (let p = 0, i = 0, j = 0; p < n; p++, i += 4, j += 3) {
    if (mask && mask[p]) { d[i] = oc[0]; d[i + 1] = oc[1]; d[i + 2] = oc[2]; }
    else { d[i] = screen[j]; d[i + 1] = screen[j + 1]; d[i + 2] = screen[j + 2]; }
    d[i + 3] = 255;
  }
  proof.getContext("2d").putImageData(img, 0, 0);
  zoomSync();
  setStats({ tacMax: (tacMax / 255) * 100, gamutPct: (gamutOut / n) * 100, edgePct: (edgeFixed / n) * 100, hasFixed: fixedKeys.size > 0 });
  if (!exporting && $("status").classList.contains("warn")) setStatus("");
}

let lastStats = null;
function setStats(s) {
  lastStats = s;
  const tac = $("statTac"), gam = $("statGamut");
  if (!s) { tac.textContent = gam.textContent = DASH; tac.className = gam.className = ""; return; }
  tac.textContent = pct(Math.round(s.tacMax));
  tac.className = s.tacMax > settings.tacLimit ? "bad" : "";
  gam.textContent = s.gamutPct < 0.05 ? pct(0) : t("stat.gamutArea", { pct: fmt(s.gamutPct) });
  gam.className = s.gamutPct >= 0.05 ? "warn" : "";
  const note = $("gamutNote");
  const parts = [];
  if (s.edgePct >= 0.05) parts.push(t("stat.edgeNote", { pct: fmt(s.edgePct) }));
  if (s.gamutPct >= 0.05) parts.push(s.hasFixed ? t("stat.remainingFixed") : t("stat.remainingNone"));
  note.textContent = parts.join(" ");
  note.hidden = !parts.length;
}

function clearPreview(text) {
  preview = null;
  ++renderToken;
  $("frame").hidden = true;
  $("empty").hidden = false;
  $("empty").textContent = text;
  setStats(null);
  $("zoomOpen").disabled = true;
  if (!$("zoom").hidden) closeZoom();
}

// Bild in die Buehne einpassen
function layoutFrame() {
  if (!preview) return;
  const stage = $("stage");
  const sw = stage.clientWidth - 24, sh = stage.clientHeight - 24;
  if (sw <= 0 || sh <= 0) return;
  const s = Math.min(sw / preview.w, sh / preview.h);
  const f = $("frame");
  f.style.width = `${Math.max(1, Math.floor(preview.w * s))}px`;
  f.style.height = `${Math.max(1, Math.floor(preview.h * s))}px`;
}
new ResizeObserver(layoutFrame).observe($("stage"));

// ---------- Trenner ----------
function setSplit(v) {
  split = Math.round(Math.min(100, Math.max(0, v)));
  $("orig").style.clipPath = `inset(0 ${100 - split}% 0 0)`;
  $("zOrig").style.clipPath = `inset(0 ${100 - split}% 0 0)`;
  for (const d of [$("divider"), $("zDivider")]) {
    d.style.left = `${split}%`;
    d.setAttribute("aria-valuenow", String(split));
    d.setAttribute("aria-valuetext", t("preview.compareValue", { split, rest: 100 - split }));
  }
}

function sliderKeys(e) {
  const big = e.shiftKey ? 10 : 1;
  const map = { ArrowLeft: -big, ArrowDown: -big, ArrowRight: big, ArrowUp: big, PageDown: -10, PageUp: 10 };
  if (e.key in map) setSplit(split + map[e.key]);
  else if (e.key === "Home") setSplit(0);
  else if (e.key === "End") setSplit(100);
  else return false;
  e.preventDefault();
  e.stopPropagation();
  return true;
}

// Pipette: EyeDropper (ganzer Bildschirm, auch Penpot-Canvas), sonst Klick in die Vorschau
let pickCb = null;
async function pickColor(cb, btn) {
  if (window.EyeDropper) {
    try { const r = await new EyeDropper().open(); cb(r.sRGBHex); return; }
    catch (e) { if (e && e.name === "AbortError") return; } // im iframe evtl. gesperrt: Fallback
  }
  pickCb = (h) => { cb(h); btn.focus(); };
  $("frame").classList.add("picking");
  setStatus(t("spot.pickHint"));
}
function bindPicker() {
  const frame = $("frame"), stage = $("stage"), loupe = $("loupe");
  const N = 11, Z = 10; // 11x11 Bildpixel, je 10 px groß
  loupe.width = loupe.height = N * Z;
  const lctx = loupe.getContext("2d");
  const at = (e) => {
    const c = $("orig"), r = $("proof").getBoundingClientRect();
    return { c, x: Math.floor(((e.clientX - r.left) / r.width) * c.width), y: Math.floor(((e.clientY - r.top) / r.height) * c.height) };
  };
  const stop = () => { pickCb = null; frame.classList.remove("picking"); loupe.hidden = true; setStatus(""); };
  frame.addEventListener("pointermove", (e) => {
    if (!pickCb) return;
    const { c, x, y } = at(e);
    if (x < 0 || y < 0 || x >= c.width || y >= c.height) { loupe.hidden = true; return; }
    const h = (N - 1) / 2;
    lctx.imageSmoothingEnabled = false;
    lctx.fillStyle = "#808080"; lctx.fillRect(0, 0, N * Z, N * Z); // außerhalb des Bildes
    lctx.drawImage(c, x - h, y - h, N, N, 0, 0, N * Z, N * Z);
    lctx.lineWidth = 2;
    lctx.strokeStyle = "#000"; lctx.strokeRect(h * Z - 1, h * Z - 1, Z + 2, Z + 2);
    lctx.strokeStyle = "#fff"; lctx.strokeRect(h * Z + 1, h * Z + 1, Z - 2, Z - 2);
    const d = c.getContext("2d").getImageData(x, y, 1, 1).data;
    setStatus(toHex([d[0], d[1], d[2]]));
    // Lupe oben rechts vom Cursor, an Stage-Rändern umklappen
    const sr = stage.getBoundingClientRect(), L = N * Z + 4, gap = 16;
    let lx = e.clientX - sr.left + gap, ly = e.clientY - sr.top - gap - L;
    if (lx + L > sr.width) lx = e.clientX - sr.left - gap - L;
    if (ly < 0) ly = e.clientY - sr.top + gap;
    loupe.style.left = lx + "px"; loupe.style.top = ly + "px";
    loupe.hidden = false;
  });
  frame.addEventListener("pointerleave", () => { loupe.hidden = true; });
  frame.addEventListener("pointerdown", (e) => {
    if (!pickCb) return;
    e.stopImmediatePropagation(); e.preventDefault();
    const { c, x, y } = at(e);
    const cb = pickCb; stop();
    if (x < 0 || y < 0 || x >= c.width || y >= c.height) return;
    const d = c.getContext("2d").getImageData(x, y, 1, 1).data;
    cb(toHex([d[0], d[1], d[2]]));
  }, true);
  document.addEventListener("keydown", (e) => { if (pickCb && e.key === "Escape") stop(); });
}

function bindDivider() {
  const frame = $("frame"), d = $("divider");
  const fromEvent = (e) => {
    const r = frame.getBoundingClientRect();
    setSplit(((e.clientX - r.left) / r.width) * 100);
  };
  frame.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    frame.setPointerCapture(e.pointerId);
    d.focus({ preventScroll: true });
    fromEvent(e);
    e.preventDefault();
  });
  frame.addEventListener("pointermove", (e) => { if (frame.hasPointerCapture(e.pointerId)) fromEvent(e); });
  const end = (e) => { if (frame.hasPointerCapture(e.pointerId)) frame.releasePointerCapture(e.pointerId); };
  frame.addEventListener("pointerup", end);
  frame.addEventListener("pointercancel", end);
  d.addEventListener("keydown", sliderKeys);
  setSplit(split);
}

// ---------- Grosse Ansicht ----------
// zoom = Geraetepixel pro Bildpixel (1 = 100 %), ox/oy = Bildposition in CSS-Pixeln
const HIRES_MAX = 4096; // laengste Kante, gleiche Grenze wie in plugin.js
const PREVIEW_MAX = 1400;
const Z = { loading: false, zoom: 1, ox: 0, oy: 0, w: 0, h: 0, returnFocus: null, hires: false, bigWindow: false, canResize: false };
const dpr = () => window.devicePixelRatio || 1;

function zoomFitValue() {
  const v = $("zoomView");
  if (!Z.w || !Z.h || !v.clientWidth || !v.clientHeight) return 1;
  return Math.min((v.clientWidth - 32) / Z.w, (v.clientHeight - 32) / Z.h) * dpr();
}

function zoomLayout() {
  const v = $("zoomView"), f = $("zoomFrame");
  const vw = v.clientWidth, vh = v.clientHeight;
  const fw = (Z.w * Z.zoom) / dpr(), fh = (Z.h * Z.zoom) / dpr();
  // Kleiner als die Flaeche: zentrieren, sonst Raender nicht ins Leere ziehen lassen
  Z.ox = fw <= vw ? (vw - fw) / 2 : Math.min(0, Math.max(vw - fw, Z.ox));
  Z.oy = fh <= vh ? (vh - fh) / 2 : Math.min(0, Math.max(vh - fh, Z.oy));
  f.style.width = `${fw}px`;
  f.style.height = `${fh}px`;
  f.style.transform = `translate(${Math.round(Z.ox)}px, ${Math.round(Z.oy)}px)`;
  f.classList.toggle("pixel", Z.zoom >= 2);
  // Griff in der Mitte des sichtbaren Ausschnitts halten
  const top = Math.max(0, -Z.oy), bottom = Math.min(fh, vh - Z.oy);
  $("zGrip").style.top = `${(top + bottom) / 2}px`;
  $("zoomLevel").textContent = pct(Math.round(Z.zoom * 100));
  $("zoomOut").disabled = Z.zoom <= zoomMin() + 1e-6;
  $("zoomIn").disabled = Z.zoom >= 16 - 1e-6;
}

const zoomMin = () => Math.min(1, zoomFitValue()) / 2;

function zoomTo(z, cx, cy) {
  const v = $("zoomView");
  if (cx === undefined) { cx = v.clientWidth / 2; cy = v.clientHeight / 2; }
  const nz = Math.min(16, Math.max(zoomMin(), z));
  // Punkt unter dem Zeiger bleibt stehen
  const ix = (cx - Z.ox) / Z.zoom, iy = (cy - Z.oy) / Z.zoom;
  Z.ox = cx - ix * nz;
  Z.oy = cy - iy * nz;
  Z.zoom = nz;
  zoomLayout();
}

const zoomFit = () => { Z.zoom = zoomFitValue(); zoomLayout(); };

// Kopiert die aktuelle Vorschau in die grosse Ansicht
function zoomSync() {
  if ($("zoom").hidden || !preview) return;
  const a = $("zOrig"), b = $("zProof");
  const { w, h } = preview;
  if (Z.w && (Z.w !== w || Z.h !== h)) {
    // Neue Aufloesung: gleiche Darstellungsgroesse behalten
    Z.zoom *= Z.w / w;
  }
  const first = !Z.w;
  Z.w = w; Z.h = h;
  a.width = b.width = w;
  a.height = b.height = h;
  a.getContext("2d").drawImage($("orig"), 0, 0);
  b.getContext("2d").drawImage($("proof"), 0, 0);
  if (first) Z.zoom = zoomFitValue();
  zoomLayout();
  $("zoomInfo").textContent = t("zoom.info", { w, h }) + (Z.loading ? t("zoom.infoLoading") : "");
  $("zoomHires").disabled = Z.hires;
}

function openZoom() {
  if (!preview) return;
  Z.returnFocus = document.activeElement;
  Z.w = Z.h = 0;
  $("zoom").hidden = false;
  $("app").inert = true;
  zoomSync();
  $("zoomWin").hidden = !Z.canResize;
  $("zoomClose").focus();
}

function closeZoom() {
  $("zoom").hidden = true;
  $("app").inert = false;
  if (Z.hires) { Z.hires = false; send({ type: "preview-size", max: PREVIEW_MAX, refresh: false }); }
  if (Z.bigWindow) toggleWindow();
  const r = Z.returnFocus;
  Z.returnFocus = null;
  if (r && r.isConnected && !r.disabled) r.focus(); else $("exportBtn").focus();
}

function toggleWindow() {
  Z.bigWindow = !Z.bigWindow;
  // Penpot begrenzt selbst auf die Fenstergroesse minus Rand
  send({ type: "resize", big: Z.bigWindow });
  $("zoomWin").textContent = Z.bigWindow ? t("zoom.windowShrink") : t("zoom.windowEnlarge");
  $("zoomWin").setAttribute("aria-pressed", String(Z.bigWindow));
}

function bindZoom() {
  const v = $("zoomView"), d = $("zDivider");
  $("zoomOpen").addEventListener("click", openZoom);
  $("zoomClose").addEventListener("click", closeZoom);
  $("zoomIn").addEventListener("click", () => zoomTo(Z.zoom * 1.5));
  $("zoomOut").addEventListener("click", () => zoomTo(Z.zoom / 1.5));
  $("zoom100").addEventListener("click", () => zoomTo(1));
  $("zoomFit").addEventListener("click", zoomFit);
  $("zoomWin").addEventListener("click", toggleWindow);
  $("zoomHires").addEventListener("click", () => {
    Z.hires = Z.loading = true;
    send({ type: "preview-size", max: HIRES_MAX, refresh: true });
    zoomSync();
  });

  v.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = v.getBoundingClientRect();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomTo(Z.zoom * Math.pow(1.0015, -dy), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  // Ziehen am Trenner = Vergleich, sonst Ausschnitt verschieben
  let drag = null;
  v.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    drag = { mode: d.contains(e.target) ? "split" : "pan", x: e.clientX, y: e.clientY, ox: Z.ox, oy: Z.oy };
    v.setPointerCapture(e.pointerId);
    if (drag.mode === "split") d.focus({ preventScroll: true }); else { v.classList.add("panning"); v.focus({ preventScroll: true }); }
    e.preventDefault();
  });
  v.addEventListener("pointermove", (e) => {
    if (!drag || !v.hasPointerCapture(e.pointerId)) return;
    if (drag.mode === "split") {
      const r = $("zoomFrame").getBoundingClientRect();
      setSplit(((e.clientX - r.left) / r.width) * 100);
    } else {
      Z.ox = drag.ox + e.clientX - drag.x;
      Z.oy = drag.oy + e.clientY - drag.y;
      zoomLayout();
    }
  });
  const end = (e) => {
    if (v.hasPointerCapture(e.pointerId)) v.releasePointerCapture(e.pointerId);
    drag = null;
    v.classList.remove("panning");
  };
  v.addEventListener("pointerup", end);
  v.addEventListener("pointercancel", end);

  d.addEventListener("keydown", sliderKeys);
  v.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 200 : 40;
    const pan = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (pan) { Z.ox += pan[0]; Z.oy += pan[1]; zoomLayout(); e.preventDefault(); }
  });

  $("zoom").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeZoom(); return; }
    if (e.key === "Tab") {
      // Fokus in der Ansicht halten
      const items = [...$("zoom").querySelectorAll("button:not([disabled]):not([hidden]), [tabindex='0']")];
      const i = items.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) { items[items.length - 1].focus(); e.preventDefault(); }
      else if (!e.shiftKey && i === items.length - 1) { items[0].focus(); e.preventDefault(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.tagName === "BUTTON" && (e.key === " " || e.key === "Enter")) return;
    if (e.key === "+" || e.key === "=") { zoomTo(Z.zoom * 1.5); e.preventDefault(); }
    else if (e.key === "-") { zoomTo(Z.zoom / 1.5); e.preventDefault(); }
    else if (e.key === "0") { zoomFit(); e.preventDefault(); }
    else if (e.key === "1") { zoomTo(1); e.preventDefault(); }
  });
  new ResizeObserver(() => { if (!$("zoom").hidden) zoomLayout(); }).observe(v);
}

// ---------- Layout / Groessen ----------
const round = (v, unit) => {
  const d = unit === "px" ? 1 : unit === "in" ? 3 : 2;
  return Math.round(v * 10 ** d) / 10 ** d;
};

// Board enthaelt den Beschnitt schon: Endformat = Board minus 2x Beschnitt, keine Spiegelung
const boardBleedActive = () => !!(settings.boardBleedOn && target && target.width > 0 && target.height > 0);

/** Endformat in Zoll (ohne Beschnitt) oder null. */
function finalSize() {
  if (boardBleedActive()) {
    const w = target.width / 96 - 2 * settings.boardBleed, h = target.height / 96 - 2 * settings.boardBleed;
    return w > 0 && h > 0 ? { w, h } : null;
  }
  return sizeIn;
}

function showSizes() {
  const u = settings.unit, on = settings.boardBleedOn;
  const fs = finalSize();
  $("width").value = fs ? round(X.fromInch(fs.w, u), u) : "";
  $("height").value = fs ? round(X.fromInch(fs.h, u), u) : "";
  const bv = on ? (settings.boardBleedCrop ? 0 : settings.boardBleed) : null;
  for (const k of ["t", "b", "l", "r"]) {
    const e = $(`bleed${k.toUpperCase()}`);
    e.value = round(X.fromInch(bv ?? settings.bleed[k], u), u);
    e.disabled = on;
  }
  for (const id of ["width", "height", "resetSize", "fit"]) $(id).disabled = on;
  const bb = $("boardBleed");
  if (document.activeElement !== bb) bb.value = round(X.fromInch(settings.boardBleed, u), u);
  $("boardBleedOpts").hidden = !on;
  $("bleedHint").textContent = on
    ? (settings.boardBleedCrop
      ? t("bleed.hint.crop")
      : t("bleed.hint.board"))
    : t("bleed.hint.mirror");
  for (const s of document.querySelectorAll(".unitName")) s.textContent = u;
  updateInfo();
}

function sizeFromTarget() {
  sizeIn = target && target.width > 0 && target.height > 0 ? { w: target.width / 96, h: target.height / 96 } : null;
  showSizes();
}

/** Berechnet die Ausgabegeometrie in Pixeln. */
function outputPlan() {
  const fs = finalSize();
  if (!fs || !(fs.w > 0) || !(fs.h > 0)) return null;
  const dpi = settings.dpi;
  const inBoard = boardBleedActive();
  const bbPx = inBoard ? Math.max(0, Math.round(settings.boardBleed * dpi)) : 0;
  // Board-Modus: Seite = Board-Groesse in Pixeln, Endformat = Board minus 2x Beschnitt (pixelgenau)
  const trimW = inBoard ? Math.round((target.width / 96) * dpi) - 2 * bbPx : Math.max(1, Math.round(fs.w * dpi));
  const trimH = inBoard ? Math.round((target.height / 96) * dpi) - 2 * bbPx : Math.max(1, Math.round(fs.h * dpi));
  if (!(trimW > 0 && trimH > 0)) return null;
  const b = {};
  for (const k of ["t", "b", "l", "r"]) {
    b[k] = inBoard ? (settings.boardBleedCrop ? 0 : bbPx) : Math.max(0, Math.round((settings.bleed[k] || 0) * dpi));
  }
  const fullW = trimW + b.l + b.r, fullH = trimH + b.t + b.b;
  return { dpi, trimW, trimH, b, fullW, fullH, px: fullW * fullH, inBoard, bbPx };
}

const mmTxt = (inch) => fmt(inch * 25.4, 2);

/** Hinweis zum Einpassen/Beschneiden bei abweichendem Seitenverhaeltnis, "" wenn passend. */
function fitNote(plan) {
  if (!plan || plan.inBoard || !target || !(target.width > 0 && target.height > 0)) return "";
  const f = X.fitImage(target.width, target.height, plan.trimW, plan.trimH, settings.fit);
  if (f.exact) return "";
  const fs = finalSize(), sw = target.width / 96, sh = target.height / 96;
  const sc = settings.fit === "cover" ? Math.max(fs.w / sw, fs.h / sh) : Math.min(fs.w / sw, fs.h / sh);
  const dx = Math.abs(fs.w - sw * sc) / 2, dy = Math.abs(fs.h - sh * sc) / 2;
  const horiz = dx > dy;
  const side = horiz ? t("fit.sideLR") : t("fit.sideTB");
  const d = fmt(Math.max(dx, dy) * 25.4, 2);
  return settings.fit === "cover"
    ? t("fit.cover", { side, d })
    : t("fit.contain", { side, d });
}

function updateInfo() {
  const info = $("outputInfo"), hint = $("aspectHint");
  const plan = outputPlan();
  if (!plan) {
    info.textContent = boardBleedActive() ? t("output.boardBleedTooBig") : "";
    info.className = "hint output-info" + (info.textContent ? " bad" : "");
    hint.textContent = "";
    updateExportButton();
    return;
  }
  const tooBig = plan.px > MAX_OUT_PX || plan.fullW > MAX_SIDE || plan.fullH > MAX_SIDE;
  const d = plan.dpi, b = plan.b;
  const big = ["t", "b", "l", "r"].filter((k) => (b[k] / d) * 25.4 > 10);
  info.textContent = t("output.page", {
    pw: mmTxt(plan.fullW / d), ph: mmTxt(plan.fullH / d), tw: mmTxt(plan.trimW / d), th: mmTxt(plan.trimH / d),
    t: mmTxt(b.t / d), b: mmTxt(b.b / d), l: mmTxt(b.l / d), r: mmTxt(b.r / d),
    w: plan.fullW, h: plan.fullH, dpi: d, mp: fmt(plan.px / 1e6),
  }) +
    (big.length ? ". " + t("output.bigBleed", { sides: big.map((k) => t("side." + k)).join(", ") }) : "") +
    (tooBig ? ". " + t("output.tooBig", { limit: MAX_OUT_PX / 1e6 }) : "");
  info.className = "hint output-info" + (tooBig ? " bad" : big.length ? " warn" : "");
  hint.textContent = fitNote(plan);
  hint.className = "hint" + (hint.textContent ? " warn" : "");
  updateExportButton();
}

function updateExportButton() {
  const plan = outputPlan();
  const ok = !exporting && lcms && xf && target && plan && plan.px <= MAX_OUT_PX && plan.fullW <= MAX_SIDE && plan.fullH <= MAX_SIDE &&
    (settings.fmtVec || settings.fmtPdf || settings.fmtTiff);
  $("exportBtn").disabled = !ok;
  let why = "";
  if (!target) why = t("export.why.noSelection");
  else if (!xf) why = t("export.why.noProfile");
  else if (!settings.fmtVec && !settings.fmtPdf && !settings.fmtTiff) why = t("export.why.noFormat");
  $("exportBtn").title = why;
}

// ---------- Export ----------
function requestExport(id, scale, format = "png") {
  const reqId = ++reqSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pendingExports.delete(reqId); reject(new Error(t("export.err.timeout"))); }, EXPORT_TIMEOUT);
    pendingExports.set(reqId, { resolve, reject, timer });
    send({ type: "export", reqId, id, scale, format, hideGuides: settings.hideGuides !== false });
  });
}

function safeName(s) {
  return (String(s || "").replace(/[^\p{L}\p{N}._ -]+/gu, "_").replace(/\s+/g, " ").trim().slice(0, 80)) || "export";
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  downloadUrls.push(url);
  const a = el("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  return url;
}

// Vektor-PDF: Penpot liefert ein RGB-PDF, pdf-vector.js schreibt die Farben auf CMYK um
async function exportVector(target, prof) {
  setStatus(t("export.status.vecRender", { name: target.name }));
  let bytes;
  try { bytes = await requestExport(target.id, 1, "pdf"); } catch (e) { return { ok: false, reason: "penpot", detail: e.message || String(e) }; }
  setStatus(t("export.status.vecConvert"));
  const fs = finalSize();
  const pt = (inch) => (inch || 0) * 72;
  const layout = boardBleedActive()
    ? { mode: "board", boardBleed: pt(settings.boardBleed), crop: settings.boardBleedCrop, cropMarks: settings.cropMarks }
    : { mode: "fit", trimW: pt(fs.w), trimH: pt(fs.h), fit: settings.fit, cropMarks: settings.cropMarks, bleed: Object.fromEntries(["t", "r", "b", "l"].map((k) => [k, pt(settings.bleed[k])])) };
  return V.convertPdf(bytes, {
    lcms, srgb, dst: prof.handle, icc: prof.bytes, iccName: prof.name, intent: settings.intent, bpc: settings.bpc,
    neutralK: settings.kOnly === true, overrides: overrideMap(), layout, title: target.name, decodeImage: V.browserDecodeImage,
  });
}

function showDone(links, notes) {
  // Sichtbare Links als Rueckfall, falls der automatische Download blockiert wurde
  const st = $("status");
  st.textContent = [t("export.done"), ...new Set(notes), t("export.fallbackDownload") + " "].join(" ");
  st.className = "status ok";
  links.forEach(([url, name], i) => {
    if (i) st.append(", ");
    st.append(el("a", { href: url, download: name }, name));
  });
}

async function doExport() {
  const plan = outputPlan();
  if (!plan || !xf || !target || exporting) return;
  if (!(target.width > 0 && target.height > 0)) { setStatus(t("export.err.noArea"), "bad"); return; }
  exporting = true;
  updateExportButton();
  for (const u of downloadUrls) URL.revokeObjectURL(u);
  downloadUrls = [];
  const notes = [];
  const exportTarget = { ...target };
  const prof = profile;
  try {
    const { trimW, trimH, b, fullW, fullH, dpi, inBoard, bbPx } = plan;
    const base = safeName(exportTarget.name);
    const links = [];
    let rasterPdf = settings.fmtPdf;
    if (settings.fmtVec) {
      const r = await exportVector(exportTarget, prof);
      if (r.ok) {
        links.push([download(r.blob, `${base}_cmyk_vektor.pdf`), `${base}_cmyk_vektor.pdf`]);
        for (const n of r.notes) notes.push(t("vec.note." + n));
        if (!inBoard) { const n = fitNote(plan); if (n) notes.push(n); }
      } else {
        console.warn("Vektor-PDF:", r.reason, r.detail);
        const why = t("vec.why." + r.reason);
        notes.push(t("vec.fallback", { reason: why.startsWith("vec.why.") ? t("vec.why.error") : why }));
        rasterPdf = true;
      }
    }
    if (!rasterPdf && !settings.fmtTiff) return showDone(links, notes);
    // Board-Modus: das Board deckt Endformat + 2x bbPx ab und wird unveraendert skaliert.
    // Sonst wird es ins Endformat eingepasst bzw. beschnitten und der Beschnitt gespiegelt.
    const boardW = trimW + 2 * bbPx, boardH = trimH + 2 * bbPx;
    const fit0 = inBoard ? { w: boardW } : X.fitImage(exportTarget.width, exportTarget.height, trimW, trimH, settings.fit);
    let scale = (fit0.w / exportTarget.width) * settings.scaleFactor;
    const srcPx = exportTarget.width * exportTarget.height * scale * scale;
    if (srcPx > MAX_SRC_PX) {
      scale = Math.sqrt(MAX_SRC_PX / (exportTarget.width * exportTarget.height));
      notes.push(t("export.note.srcLimited", { mp: MAX_SRC_PX / 1e6 }));
    }
    scale = Math.max(0.01, Math.round(scale * 1000) / 1000);

    setStatus(t("export.status.render", { name: exportTarget.name, scale: fmt(scale, 2) }));
    const bytes = await requestExport(exportTarget.id, scale);

    setStatus(t("export.status.prepare"));
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }), { colorSpaceConversion: "none" });
    // Zeichenflaeche: Board-Modus = ganze Seite, sonst nur Endformat
    const cw = inBoard ? fullW : trimW, ch = inBoard ? fullH : trimH;
    const ox = inBoard ? 0 : b.l, oy = inBoard ? 0 : b.t;
    let rect;
    if (inBoard) {
      const cut = bbPx - b.l; // 0: Beschnitt ausgeben, bbPx: Beschnitt abschneiden
      rect = { x: -cut, y: -cut, w: boardW, h: boardH };
    } else {
      rect = X.fitImage(bmp.width, bmp.height, trimW, trimH, settings.fit);
      if (!rect.exact) { const n = fitNote(plan); if (n) notes.push(n); }
    }
    const canvas = new OffscreenCanvas(cw, ch);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, rect.x, rect.y, rect.w, rect.h);
    bmp.close();
    let rgba = ctx.getImageData(0, 0, cw, ch).data;
    canvas.width = canvas.height = 1; // Speicher freigeben

    const cmyk = new Uint8Array(fullW * fullH * 4);
    const dstOffset = (y) => ((y + oy) * fullW + ox) * 4;
    await X.transformRows(lcms, xf.toCmyk, {
      src: rgba, srcStride: 4, inCh: 3, width: cw, height: ch, dst: cmyk, outCh: 4, dstOffset,
      onProgress: (f) => setStatus(t("export.status.convert", { pct: Math.round(f * 100) })),
    });
    applyCorrections(rgba, cw, ch, cmyk, dstOffset, null);
    rgba = null;
    if (!inBoard) X.mirrorBleed(cmyk, fullW, fullH, 4, b);

    if (rasterPdf) {
      setStatus(t("export.status.pdf"));
      const pdf = await X.buildPdf({ cmyk, width: fullW, height: fullH, dpi, bleed: b, cropMarks: settings.cropMarks, icc: prof.bytes, iccName: prof.name, title: exportTarget.name });
      links.push([download(pdf, `${base}_cmyk.pdf`), `${base}_cmyk.pdf`]);
    }
    if (settings.fmtTiff) {
      setStatus(t("export.status.tiff"));
      const tif = X.buildTiff({ cmyk, width: fullW, height: fullH, dpi, icc: prof.bytes });
      links.push([download(tif, `${base}_cmyk.tif`), `${base}_cmyk.tif`]);
    }
    showDone(links, notes);
  } catch (e) {
    setStatus(t("export.failed", { error: e.message || e }), "bad");
  } finally {
    exporting = false;
    updateExportButton();
  }
}

// ---------- Bedienelemente ----------
function bindUI() {
  buildProfileSelect();
  const simple = ["intent", "bpc", "kOnly", "hideGuides", "paper", "wholeBoard", "cropMarks", "overlay", "overlayColor", "tolerance", "tacLimit", "dpi", "scaleFactor", "fmtVec", "fmtPdf", "fmtTiff", "unit", "fit", "boardBleedOn", "boardBleedCrop"];
  const numeric = new Set(["intent", "tolerance", "tacLimit", "dpi", "scaleFactor"]);
  for (const key of simple) {
    const e = $(key);
    const prop = e.type === "checkbox" ? "checked" : "value";
    e[prop] = settings[key];
    if (prop === "value" && e[prop] !== String(settings[key])) { settings[key] = DEFAULTS[key]; e[prop] = settings[key]; }
    e.addEventListener("change", () => {
      let v = numeric.has(key) ? Number(e[prop]) : e[prop];
      if (numeric.has(key) && !Number.isFinite(v)) v = DEFAULTS[key];
      settings[key] = v;
      store();
      if (key !== "wholeBoard") scheduleSave();
      if (key === "wholeBoard") { send({ type: "settings", wholeBoard: settings.wholeBoard }); return; }
      if (["unit", "boardBleedOn", "boardBleedCrop"].includes(key)) { showSizes(); return; }
      if (["intent", "bpc", "paper"].includes(key)) {
        try { rebuildTransforms(); } catch (err) { setStatus(err.message, "bad"); }
      }
      if (["intent", "bpc", "paper", "kOnly"].includes(key)) {
        recomputeAutoOverrides();
        renderOverrides();
      }
      if (key === "tolerance") renderOverrides();
      updateInfo();
      if (!["dpi", "scaleFactor", "fmtVec", "fmtPdf", "fmtTiff", "cropMarks", "fit"].includes(key)) schedulePreview();
    });
  }

  const readSize = () => {
    const u = settings.unit;
    const w = Number($("width").value), h = Number($("height").value);
    sizeIn = w > 0 && h > 0 ? { w: X.toInch(w, u), h: X.toInch(h, u) } : null;
    sizeCustom = !!sizeIn;
    updateInfo();
    scheduleSave();
  };
  $("width").addEventListener("input", readSize);
  $("height").addEventListener("input", readSize);
  $("resetSize").addEventListener("click", () => { sizeCustom = false; sizeFromTarget(); scheduleSave(); });
  for (const k of ["t", "b", "l", "r"]) {
    const inp = $(`bleed${k.toUpperCase()}`);
    inp.addEventListener("input", () => {
      const v = Number(inp.value);
      settings.bleed[k] = v >= 0 && Number.isFinite(v) ? X.toInch(v, settings.unit) : 0;
      store();
      scheduleSave();
      updateInfo();
    });
  }

  const bbIn = $("boardBleed");
  bbIn.addEventListener("input", () => {
    const v = X.toInch(Number(bbIn.value), settings.unit);
    if (!(v > 0 && v <= 1)) { bbIn.setAttribute("aria-invalid", "true"); return; }
    bbIn.removeAttribute("aria-invalid");
    settings.boardBleed = v;
    store();
    scheduleSave();
    showSizes();
  });
  bbIn.addEventListener("change", () => { bbIn.removeAttribute("aria-invalid"); showSizes(); });

  $("ovAdd").addEventListener("click", () => {
    overrides.push({ hex: "#000000", cmyk: [0, 0, 0, 100], edited: true });
    renderOverrides();
    schedulePreview();
    scheduleSave();
    const rows = $("ovList").querySelectorAll("input[type=text]");
    rows[rows.length - 1]?.focus();
  });
  $("selColors").addEventListener("change", () => { mergeSelectionColors(); schedulePreview(); });

  const sel = $("profileSel");
  sel.addEventListener("change", () => { if (lcms) chooseProfile(sel.value, { fromUser: true }); });
  $("loadProfile").addEventListener("click", () => $("profileFile").click());
  // Nur "Eigenes" zuruecksetzen; bei nicht enthaltenen Profilen bleibt der Hinweis stehen
  const revert = () => { if (sel.value === CUSTOM && profileValue) { sel.value = profileValue; profileHint(sel.value); } };
  $("profileFile").addEventListener("cancel", revert);
  $("profileFile").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file || !lcms) { revert(); return; }
    try {
      ++profileSeq; // laufende Ladevorgaenge verwerfen
      setProfile(new Uint8Array(await file.arrayBuffer()), file.name);
      // Eigene Dateien werden nicht gespeichert: beim naechsten Start gilt wieder das Standardprofil
      profileValue = sel.value;
      profileChanged();
    } catch (err) {
      setStatus(`${file.name}: ${err.message}`, "bad");
      revert();
    }
  });
  $("exportBtn").addEventListener("click", doExport);
  bindDivider();
  bindPicker();
  bindZoom();
  bindBoardUI();
}

function updateSelColorsLabel() {
  const name = target ? target.name.trim() : "";
  const short = name.length > 40 ? name.slice(0, 39) + "…" : name;
  $("selColorsLabel").textContent = short ? t("spot.showNamed", { name: short }) : t("spot.showSelection");
  $("selColors").disabled = !target;
}

// ---------- Nachrichten von Penpot ----------
window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return; // nur der Penpot-Rahmen darf senden
  const msg = event.data;
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
  switch (msg.type) {
    case "selection": {
      const t = msg.target;
      if (!t || typeof t.id !== "string") {
        target = null;
        $("targetName").textContent = "";
        clearPreview(t("preview.empty"));
        selColors = [];
        updateSelColorsLabel();
        mergeSelectionColors();
        sizeFromTarget();
        break;
      }
      const changed = !target || target.id !== t.id || target.width !== t.width || target.height !== t.height;
      target = { id: t.id, name: String(t.name || ""), width: Number(t.width) || 0, height: Number(t.height) || 0 };
      $("targetName").textContent = target.name;
      const bid = typeof msg.boardId === "string" ? msg.boardId : null;
      const newBoard = bid !== boardId;
      if (changed && !(sizeCustom && !newBoard)) sizeFromTarget();
      if (bid) boardName = String(msg.boardName || "");
      if (newBoard && bid) {
        flushSave(); // offene Aenderung noch am alten Board speichern
        boardId = bid;
        const d = parseBoard(msg.saved);
        boardHasData = !!d;
        boardMode = d ? "loaded" : "default";
        applyBoard(d);
      }
      updateBoardNote();
      selColors = Array.isArray(msg.colors) ? msg.colors.filter((c) => typeof c === "string").slice(0, 64) : [];
      updateSelColorsLabel();
      mergeSelectionColors();
      updateInfo();
      break;
    }
    case "saved":
      if (msg.boardId !== boardId) break;
      if (msg.ok) { boardHasData = !msg.empty; boardMode = msg.empty ? "reset" : "saved"; }
      else { boardMode = "error"; boardError = (pluginMsg(msg) || t("board.err.unknown")).slice(0, 120); }
      updateBoardNote();
      break;
    case "preview":
      if (msg.bytes instanceof Uint8Array) loadPreview(msg).catch((e) => setStatus(t("preview.err.load", { error: e.message || e }), "bad"));
      break;
    case "export-result":
    case "export-error": {
      const p = pendingExports.get(msg.reqId);
      if (!p) break;
      pendingExports.delete(msg.reqId);
      clearTimeout(p.timer);
      if (msg.type === "export-result" && msg.bytes instanceof Uint8Array) p.resolve(msg.bytes);
      else p.reject(new Error(pluginMsg(msg) || t("export.err.penpot")));
      break;
    }
    case "error":
      Z.loading = false;
      if (!exporting) setStatus(t("preview.err.penpot", { error: String(msg.message) }), "bad");
      break;
    case "theme":
      setTheme(msg.theme);
      break;
    case "caps":
      Z.canResize = msg.resize === true;
      if (!$("zoom").hidden) $("zoomWin").hidden = !Z.canResize;
      break;
  }
});

/** Fehlertext vom Plugin: bekannte Codes uebersetzen, sonst Originaltext. */
function pluginMsg(msg) {
  const k = "plugin.err." + msg.code;
  if (typeof msg.code === "string" && t(k) !== k) return t(k);
  return msg.message ? String(msg.message) : "";
}

/** Alle Texte nach Sprachwechsel neu setzen, ohne Zustand zu verlieren. */
function relabel() {
  applyI18n(document);
  document.title = t("app.title");
  $("lang").value = lang;
  const sel = $("profileSel"), v = sel.value;
  sel.replaceChildren();
  buildProfileSelect();
  sel.value = v;
  profileHint(v);
  $("profileName").textContent = profile ? t("profile.active", { name: profile.name }) : t("profile.none");
  updateBoardNote();
  updateSelColorsLabel();
  renderOverrides();
  setStats(lastStats);
  showSizes();
  setSplit(split);
  $("zoomWin").textContent = Z.bigWindow ? t("zoom.windowShrink") : t("zoom.windowEnlarge");
  if (!$("zoom").hidden) { zoomLayout(); zoomSync(); }
  if (!exporting) setStatus(profile || !lcms ? "" : t("profile.status.choose"), profile ? "" : "warn");
  updateExportButton();
}

async function init() {
  applyI18n(document);
  document.title = t("app.title");
  $("lang").value = lang;
  $("lang").addEventListener("change", () => { setLang($("lang").value); relabel(); });
  bindUI();
  showSizes();
  try {
    lcms = await instantiate({ locateFile: (file) => new URL(`./lib/${file}`, location.href).href });
  } catch {
    setStatus(t("app.err.lcms"), "bad");
    return;
  }
  srgb = lcms.cmsCreate_sRGBProfile();
  send({ type: "ready", wholeBoard: settings.wholeBoard });
  // Gemerkte Wahl nur, wenn sie ein mitgeliefertes Profil ist; eigene Dateien werden nicht gespeichert
  const stored = String(settings.profileKey || "");
  // ponytail: kein Standardprofil, der Nutzer entscheidet bewusst
  if (PROFILES[keyOf(stored)]?.file) await chooseProfile(stored);
  else { $("profileSel").value = ""; profileHint(""); }
  if (!profile) setStatus(t("profile.status.choose"), "warn");
  updateExportButton();
}

init();
