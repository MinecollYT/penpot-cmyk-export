// Vektor-PDF nach CMYK: nimmt das RGB-PDF aus Penpot (Chromium/Skia) und schreibt die Farben um.
// Texte, Pfade und Schriften bleiben Vektor. Volltonfarben (rg/RG, sc/scn in RGB) werden per lcms
// mit dem Ausgabeprofil umgerechnet, Bilder (Flate, JPEG) pixelweise, Verlaeufe (Funktionstyp 2/3)
// ueber Stuetzstellen. Was sich nicht sicher umschreiben laesst, meldet { ok: false, reason } und
// die Oberflaeche faellt auf den Pixel-Export zurueck. Keine externen Bibliotheken.
// Laeuft im Browser (Plugin-UI) und in Node 18+ (Tests).
import { transformRows, pdfGeometry } from "./export.js";

// ---------- PDF-Objektmodell ----------
export class PName { constructor(n) { this.n = n; } }
export class PRef { constructor(n, g = 0) { this.n = n; this.g = g; } }
class PStr { constructor(s) { this.s = s; } } // Bytes als Latin-1-String
class PRaw { constructor(s) { this.s = s; } } // wird unveraendert geschrieben
class PStream { constructor(dict, data) { this.dict = dict; this.data = data; } }
class Unsupported extends Error { constructor(code, detail = "") { super(code + (detail ? ": " + detail : "")); this.code = code; this.detail = detail; } }

const isName = (v, n) => v instanceof PName && (n === undefined || v.n === n);
const isDict = (v) => v instanceof Map;
const WS = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
const DELIM = (c) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;

function latin1(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return s;
}
function toBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** Lexer ueber einen Latin-1-String (Datei oder dekodierter Inhaltsstrom). */
class Lexer {
  constructor(s, pos = 0) { this.s = s; this.pos = pos; }
  skip() {
    const s = this.s;
    for (;;) {
      while (this.pos < s.length && WS(s.charCodeAt(this.pos))) this.pos++;
      if (s.charCodeAt(this.pos) === 37) { // Kommentar
        while (this.pos < s.length && s[this.pos] !== "\n" && s[this.pos] !== "\r") this.pos++;
      } else return;
    }
  }
  /** Naechstes Token: { t, v, start, end } oder null am Ende. */
  next() {
    this.skip();
    const s = this.s, start = this.pos;
    if (start >= s.length) return null;
    const c = s.charCodeAt(start);
    const tok = (t, v, end) => { this.pos = end; return { t, v, start, end }; };
    if (c === 40) { // (Literal-String)
      let depth = 1, i = start + 1, out = "";
      while (i < s.length && depth) {
        const ch = s[i];
        if (ch === "\\") {
          const n = s[i + 1];
          const esc = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" }[n];
          if (esc !== undefined) { out += esc; i += 2; }
          else if (n >= "0" && n <= "7") {
            let j = i + 1, o = "";
            while (j < i + 4 && s[j] >= "0" && s[j] <= "7") o += s[j++];
            out += String.fromCharCode(parseInt(o, 8) & 0xff); i = j;
          } else if (n === "\r") { i += s[i + 2] === "\n" ? 3 : 2; }
          else if (n === "\n") { i += 2; }
          else { i += 1; }
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") { depth--; if (!depth) { i++; break; } }
        out += ch; i++;
      }
      return tok("str", out, i);
    }
    if (c === 60) {
      if (s.charCodeAt(start + 1) === 60) return tok("<<", null, start + 2);
      const end = s.indexOf(">", start);
      if (end < 0) throw new Unsupported("parse", "hex");
      let h = s.slice(start + 1, end).replace(/[^0-9a-fA-F]/g, "");
      if (h.length & 1) h += "0";
      let out = "";
      for (let i = 0; i < h.length; i += 2) out += String.fromCharCode(parseInt(h.substr(i, 2), 16));
      return tok("str", out, end + 1);
    }
    if (c === 62) {
      if (s.charCodeAt(start + 1) === 62) return tok(">>", null, start + 2);
      return tok("kw", ">", start + 1);
    }
    if (c === 91 || c === 93 || c === 123 || c === 125) return tok(s[start], null, start + 1);
    if (c === 47) { // /Name
      let i = start + 1;
      while (i < s.length && !WS(s.charCodeAt(i)) && !DELIM(s.charCodeAt(i))) i++;
      return tok("name", s.slice(start + 1, i), i);
    }
    let i = start;
    while (i < s.length && !WS(s.charCodeAt(i)) && !DELIM(s.charCodeAt(i))) i++;
    if (i === start) i++; // einzelnes unerwartetes Zeichen
    const w = s.slice(start, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) return tok("num", Number(w), i);
    return tok("kw", w, i);
  }
}

/** Liest ein Objekt ab dem aktuellen Token (fuer Dateiobjekte und Operanden). */
function parseValue(lx, tok) {
  if (!tok) throw new Unsupported("parse", "eof");
  switch (tok.t) {
    case "num": {
      // Referenz "n g R"?
      const save = lx.pos;
      if (Number.isInteger(tok.v) && tok.v >= 0) {
        const t2 = lx.next();
        if (t2 && t2.t === "num" && Number.isInteger(t2.v)) {
          const t3 = lx.next();
          if (t3 && t3.t === "kw" && t3.v === "R") return new PRef(tok.v, t2.v);
        }
      }
      lx.pos = save;
      return tok.v;
    }
    case "name": return new PName(tok.v);
    case "str": return new PStr(tok.v);
    case "[": {
      const arr = [];
      for (;;) {
        const t = lx.next();
        if (!t) throw new Unsupported("parse", "array");
        if (t.t === "]") return arr;
        arr.push(parseValue(lx, t));
      }
    }
    case "<<": {
      const d = new Map();
      for (;;) {
        const t = lx.next();
        if (!t) throw new Unsupported("parse", "dict");
        if (t.t === ">>") return d;
        if (t.t !== "name") throw new Unsupported("parse", "dict key");
        d.set(t.v, parseValue(lx, lx.next()));
      }
    }
    case "kw":
      if (tok.v === "true") return true;
      if (tok.v === "false") return false;
      if (tok.v === "null") return null;
      return new PRaw(tok.v); // Operator (nur in Inhaltsstroemen relevant)
    default:
      throw new Unsupported("parse", tok.t);
  }
}

// ---------- Datei lesen ----------

/** Liest alle Objekte eines klassischen PDFs (xref-Tabelle, notfalls Scan). */
export function parsePdf(bytes) {
  const s = latin1(bytes);
  if (!s.startsWith("%PDF-")) throw new Unsupported("parse", "header");
  const objs = new Map(); // nr -> value | PStream
  const offsets = new Map();
  let trailer = null;
  try {
    const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(s.slice(-1024));
    let pos = m ? Number(m[1]) : -1;
    const seen = new Set();
    while (pos >= 0 && !seen.has(pos)) {
      seen.add(pos);
      const lx = new Lexer(s, pos);
      const t0 = lx.next();
      if (!t0 || t0.v !== "xref") throw new Unsupported("structure", "xref stream");
      for (;;) {
        const a = lx.next();
        if (a.v === "trailer") break;
        const count = lx.next().v;
        lx.skip();
        for (let i = 0; i < count; i++) {
          const line = s.substr(lx.pos, 20);
          const mm = /^(\d{10}) (\d{5}) ([nf])/.exec(line);
          if (!mm) throw new Unsupported("parse", "xref");
          const nr = a.v + i;
          if (mm[3] === "n" && !offsets.has(nr)) offsets.set(nr, Number(mm[1]));
          lx.pos += 20;
          lx.skip();
        }
      }
      const tr = parseValue(lx, lx.next());
      if (!trailer) trailer = tr;
      pos = typeof tr.get("Prev") === "number" ? tr.get("Prev") : -1;
    }
  } catch (e) {
    if (e instanceof Unsupported && e.code === "structure") throw e;
    offsets.clear();
    trailer = null;
  }
  if (!trailer) { // Notfall: Objekte suchen
    const re = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = re.exec(s))) offsets.set(Number(m[1]), m.index + (m[0].length - m[0].trimStart().length));
    const ti = s.lastIndexOf("trailer");
    if (ti < 0) throw new Unsupported("parse", "trailer");
    const lx = new Lexer(s, ti + 7);
    trailer = parseValue(lx, lx.next());
  }
  if (trailer.has("Encrypt")) throw new Unsupported("structure", "encrypted");

  const lengthOf = (v) => (v instanceof PRef ? readObj(v.n, true) : v);
  const pendingLen = new Set();
  function readObj(nr, forLength = false) {
    if (objs.has(nr)) return objs.get(nr);
    const off = offsets.get(nr);
    if (off === undefined) return null;
    if (pendingLen.has(nr)) throw new Unsupported("parse", "loop");
    pendingLen.add(nr);
    const lx = new Lexer(s, off);
    const a = lx.next(), b = lx.next(), c = lx.next();
    if (!a || a.t !== "num" || !b || b.t !== "num" || !c || c.v !== "obj") throw new Unsupported("parse", "obj " + nr);
    let val = parseValue(lx, lx.next());
    const save = lx.pos;
    const t = lx.next();
    if (isDict(val) && t && t.t === "kw" && t.v === "stream") {
      let p = t.end;
      if (s[p] === "\r") p++;
      if (s[p] === "\n") p++;
      let len = lengthOf(val.get("Length"));
      if (typeof len !== "number" || len < 0 || p + len > s.length || !/^\s*endstream/.test(s.substr(p + len, 20))) {
        const e = s.indexOf("endstream", p);
        if (e < 0) throw new Unsupported("parse", "stream " + nr);
        len = e - p;
        if (s[p + len - 1] === "\n") len--;
        if (s[p + len - 1] === "\r") len--;
      }
      val = new PStream(val, bytes.subarray(p, p + len));
    } else lx.pos = save;
    pendingLen.delete(nr);
    if (!forLength || !(val instanceof PStream)) objs.set(nr, val);
    return val;
  }
  for (const nr of [...offsets.keys()].sort((x, y) => x - y)) readObj(nr);
  for (const v of objs.values()) {
    if (v instanceof PStream && isName(v.dict.get("Type"), "ObjStm")) throw new Unsupported("structure", "object streams");
  }
  return { objs, trailer, version: s.slice(5, 8) };
}

// ---------- Datei schreiben ----------
const fmtNum = (v) => {
  if (Number.isInteger(v)) return String(v);
  if (!Number.isFinite(v)) return "0";
  const r = Math.round(v * 1e6) / 1e6;
  if (r === 0) return "0";
  let t = r.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return t === "-0" ? "0" : t;
};
const hex2 = (n) => n.toString(16).padStart(2, "0");
function ser(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return fmtNum(v);
  if (typeof v === "boolean") return String(v);
  if (v instanceof PName) return "/" + v.n;
  if (v instanceof PRef) return `${v.n} ${v.g} R`;
  if (v instanceof PStr) { let h = "<"; for (let i = 0; i < v.s.length; i++) h += hex2(v.s.charCodeAt(i) & 0xff); return h + ">"; }
  if (v instanceof PRaw) return v.s;
  if (Array.isArray(v)) return "[" + v.map(ser).join(" ") + "]";
  if (isDict(v)) { let o = "<<"; for (const [k, x] of v) o += "/" + k + " " + ser(x) + " "; return o + ">>"; }
  throw new Error("ser");
}

/** UTF-16BE-Hexstring fuer Textfelder (Titel usw.). */
function textStr(str) {
  let h = "FEFF";
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    if (cp > 0xffff) { const v = cp - 0x10000; h += (0xd800 + (v >> 10)).toString(16).padStart(4, "0") + (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, "0"); }
    else h += cp.toString(16).padStart(4, "0");
  }
  return new PRaw(`<${h.toUpperCase()}>`);
}

// ---------- Kompression ----------
async function pipe(bytes, stream) {
  const s = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(s).arrayBuffer());
}
const deflate = (b) => pipe(b, new CompressionStream("deflate"));
async function inflate(b) {
  try { return await pipe(b, new DecompressionStream("deflate")); }
  catch { throw new Unsupported("filter", "FlateDecode (defekt)"); }
}

/** Dekodiert einen Strom (nur ohne Filter oder FlateDecode ohne Predictor). */
async function decodeStream(st) {
  let f = st.dict.get("Filter");
  if (Array.isArray(f)) { if (f.length > 1) throw new Unsupported("filter", f.map((x) => x.n).join("+")); f = f[0]; }
  if (f === undefined || f === null) return st.data;
  if (!isName(f, "FlateDecode")) throw new Unsupported("filter", f.n || "?");
  let p = st.dict.get("DecodeParms");
  if (Array.isArray(p)) p = p[0];
  if (isDict(p) && typeof p.get("Predictor") === "number" && p.get("Predictor") > 1) throw new Unsupported("filter", "Predictor");
  return inflate(st.data);
}

// ---------- Farbumrechnung (lcms) ----------
const SIG_RGB = 0x52474220, SIG_GRAY = 0x47524159, SIG_CMYK = 0x434d594b;
const FLAG_BPC = 0x2000;

class Colors {
  constructor(o) {
    this.l = o.lcms;
    this.srgb = o.srgb;
    this.dst = o.dst;
    this.intent = o.intent ?? 1;
    this.flags = o.bpc === false ? 0 : FLAG_BPC;
    this.neutralK = !!o.neutralK;
    this.overrides = o.overrides || null;
    this.profiles = new Map(); // key -> handle (eigene)
    this.xf = new Map(); // key -> { dbl, u8 }
    this.cache = new Map();
    this.kTable = null;
  }
  /** Quelle: "srgb" oder ICC-Bytes eines eingebetteten Profils (key = Objektnummer). */
  source(key, iccBytes) {
    if (key === "srgb" || this.profiles.has(key)) return key;
    const l = this.l;
    const ptr = l._malloc(iccBytes.length);
    l.HEAPU8.set(iccBytes, ptr);
    const h = l._cmsOpenProfileFromMem(ptr, iccBytes.length);
    l._free(ptr);
    if (!h) return "srgb";
    if (l._cmsGetColorSpace(h) !== SIG_RGB) { l._cmsCloseProfile(h); return "srgb"; }
    this.profiles.set(key, h);
    return key;
  }
  transforms(src) {
    let t = this.xf.get(src);
    if (t) return t;
    const l = this.l, h = src === "srgb" ? this.srgb : this.profiles.get(src);
    const mk = (nb, fl) => l._cmsCreateTransform(h, l._cmsFormatterForColorspaceOfProfile(h, nb, fl), this.dst, l._cmsFormatterForColorspaceOfProfile(this.dst, nb, fl), this.intent, this.flags);
    t = { dbl: mk(0, 1), u8: mk(1, 0) };
    if (!t.dbl || !t.u8) throw new Unsupported("colorspace", "Transformation");
    this.xf.set(src, t);
    return t;
  }
  /** RGB 0..1 -> CMYK 0..1 (Overrides, optional nur K bei Grau, sonst Profil). */
  cmyk(src, r, g, b) {
    const key = `${src}|${r}|${g}|${b}`;
    let c = this.cache.get(key);
    if (c) return c;
    const R = Math.round(r * 255), G = Math.round(g * 255), B = Math.round(b * 255);
    const exact = Math.abs(r * 255 - R) < 0.6 && Math.abs(g * 255 - G) < 0.6 && Math.abs(b * 255 - B) < 0.6;
    const ov = exact && this.overrides ? this.overrides.get((R << 16) | (G << 8) | B) : null;
    if (ov) c = [ov[0] / 255, ov[1] / 255, ov[2] / 255, ov[3] / 255];
    else if (this.neutralK && Math.abs(r - g) < 1e-3 && Math.abs(g - b) < 1e-3) c = [0, 0, 0, this.grayK(src, (r + g + b) / 3)];
    else {
      const l = this.l, t = this.transforms(src);
      const ptr = l._malloc(7 * 8);
      l.HEAPF64.set([r, g, b], ptr >> 3);
      l._cmsDoTransform(t.dbl, ptr, ptr + 24, 1);
      const o = l.HEAPF64.subarray((ptr + 24) >> 3, (ptr + 24 >> 3) + 4);
      c = Array.from(o, (v) => Math.min(1, Math.max(0, v / 100)));
      l._free(ptr);
    }
    c = c.map((v) => (v < 0.0005 ? 0 : v > 0.9995 ? 1 : v));
    this.cache.set(key, c);
    return c;
  }
  /**
   * Graustufe -> nur K: K so waehlen, dass die Helligkeit (L*) passt. Skala wie Tiefenkompensierung:
   * Weiss = Papier (K 0), Schwarz = K 100.
   */
  grayK(src, v) {
    if (v >= 1) return 0;
    if (v <= 0) return 1;
    const l = this.l;
    if (!this.kTable) {
      const lab = l._cmsCreateLab4Profile(0);
      const fLab = l._cmsFormatterForColorspaceOfProfile(lab, 0, 1);
      const toLab = l._cmsCreateTransform(this.dst, l._cmsFormatterForColorspaceOfProfile(this.dst, 0, 1), lab, fLab, 1, 0);
      const srgbLab = l._cmsCreateTransform(this.srgb, l._cmsFormatterForColorspaceOfProfile(this.srgb, 0, 1), lab, fLab, 1, 0);
      const N = 201;
      const inp = l._malloc(N * 4 * 8), out = l._malloc(N * 3 * 8);
      const f = l.HEAPF64;
      for (let i = 0; i < N; i++) f.set([0, 0, 0, (i / (N - 1)) * 100], (inp >> 3) + i * 4);
      l._cmsDoTransform(toLab, inp, out, N);
      const L = Array.from({ length: N }, (_, i) => l.HEAPF64[(out >> 3) + i * 3]);
      this.kTable = { L, srgbLab, inp, out };
      l._cmsDeleteTransform(toLab);
      l._cmsCloseProfile(lab);
    }
    const { L, srgbLab, inp, out } = this.kTable;
    l.HEAPF64.set([v, v, v], inp >> 3);
    l._cmsDoTransform(srgbLab, inp, out, 1);
    const Ls = l.HEAPF64[out >> 3];
    const Lt = L[L.length - 1] + (L[0] - L[L.length - 1]) * (Ls / 100);
    for (let i = 1; i < L.length; i++) {
      if (L[i] <= Lt) {
        const a = (L[i - 1] - Lt) / Math.max(1e-9, L[i - 1] - L[i]);
        return (i - 1 + a) / (L.length - 1);
      }
    }
    return 1;
  }
  /** 8-bit-Transformation fuer Bilder. */
  imageXf(src) { return this.transforms(src).u8; }
  free() {
    const l = this.l;
    for (const t of this.xf.values()) { l._cmsDeleteTransform(t.dbl); l._cmsDeleteTransform(t.u8); }
    for (const h of this.profiles.values()) l._cmsCloseProfile(h);
    if (this.kTable) { l._cmsDeleteTransform(this.kTable.srgbLab); l._free(this.kTable.inp); l._free(this.kTable.out); }
    this.xf.clear(); this.profiles.clear(); this.kTable = null;
  }
}

// ---------- Umschreiben ----------
const n4 = (v) => fmtNum(Math.round(v * 1e4) / 1e4);

class Converter {
  constructor(pdf, colors, opts) {
    this.pdf = pdf;
    this.colors = colors;
    this.opts = opts;
    this.done = new Set(); // bearbeitete Objekte (Formulare, Bilder, Shadings, Pattern, Fonts)
    this.newStreams = []; // Promises fuer Kompression
    this.notes = new Set();
    this.transparency = false;
  }
  get(v) {
    let guard = 0;
    while (v instanceof PRef) { v = this.pdf.objs.get(v.n) ?? null; if (++guard > 32) throw new Unsupported("parse", "ref loop"); }
    return v;
  }
  key(v) { return v instanceof PRef ? "o" + v.n : v; } // Objektnummer oder das Objekt selbst
  res(resources, cat, name) {
    const r = this.get(resources);
    const d = r && this.get(r.get(cat));
    return d ? d.get(name) : undefined;
  }

  /** Farbraum einordnen: { kind: "rgb"|"gray"|"cmyk"|"pattern"|"indexed", src, ... } */
  space(cs, resources) {
    if (cs instanceof PName) {
      switch (cs.n) {
        case "DeviceRGB": case "RGB": return { kind: "rgb", src: "srgb" };
        case "DeviceGray": case "G": return { kind: "gray" };
        case "DeviceCMYK": case "CMYK": return { kind: "cmyk" };
        case "Pattern": return { kind: "pattern" };
      }
      const named = resources !== undefined ? this.res(resources, "ColorSpace", cs.n) : undefined;
      if (named !== undefined) return this.space(named, undefined);
      throw new Unsupported("colorspace", cs.n);
    }
    const ref = cs;
    cs = this.get(cs);
    if (cs instanceof PName) return this.space(cs, undefined);
    if (Array.isArray(cs) && cs.length) {
      const fam = this.get(cs[0]);
      if (isName(fam, "ICCBased")) {
        const st = this.get(cs[1]);
        const n = st && st.dict ? this.get(st.dict.get("N")) : 0;
        if (n === 1) return { kind: "gray" };
        if (n === 4) return { kind: "cmyk" };
        if (n === 3) return { kind: "rgb", iccRef: cs[1] };
        throw new Unsupported("colorspace", "ICCBased N=" + n);
      }
      if (isName(fam, "Indexed")) return { kind: "indexed", base: this.space(cs[1], undefined), hival: this.get(cs[2]), lookup: cs[3], arr: cs, ref };
      if (isName(fam, "Pattern")) { if (cs.length > 1) throw new Unsupported("colorspace", "Pattern mit Grundfarbraum"); return { kind: "pattern" }; }
      if (isName(fam, "CalGray")) return { kind: "gray" };
      throw new Unsupported("colorspace", fam && fam.n ? fam.n : "?");
    }
    throw new Unsupported("colorspace", "?");
  }
  async srcOf(sp) {
    if (sp.src) return sp.src;
    const st = this.get(sp.iccRef);
    const key = sp.iccRef instanceof PRef ? "icc" + sp.iccRef.n : "icc-inline";
    if (!this.colors.profiles.has(key)) {
      const bytes = await decodeStream(st);
      sp.src = this.colors.source(key, bytes);
    } else sp.src = key;
    return sp.src;
  }

  /** Inhaltsstrom umschreiben. state: { fill, stroke } als Farbraum-Beschreibungen. */
  async content(text, resources, inherited) {
    const lx = new Lexer(text);
    const edits = [];
    let ops = [], opStart = -1;
    let gs = { fill: inherited ? inherited.fill : { kind: "gray" }, stroke: inherited ? inherited.stroke : { kind: "gray" } };
    const stack = [];
    for (;;) {
      const tok = lx.next();
      if (!tok) break;
      if (tok.t !== "kw" || tok.v === "true" || tok.v === "false" || tok.v === "null") {
        if (opStart < 0) opStart = tok.start;
        ops.push(parseValue(lx, tok));
        continue;
      }
      const op = tok.v;
      const span = [opStart < 0 ? tok.start : opStart, tok.end];
      const put = (s) => edits.push([span[0], span[1], s]);
      switch (op) {
        case "q": stack.push({ ...gs }); break;
        case "Q": if (stack.length) gs = stack.pop(); break;
        case "rg": case "RG": {
          if (ops.length !== 3) throw new Unsupported("parse", op);
          const c = this.colors.cmyk("srgb", ...ops);
          put(`${c.map(n4).join(" ")} ${op === "rg" ? "k" : "K"}`);
          gs[op === "rg" ? "fill" : "stroke"] = { kind: "cmyk" };
          break;
        }
        case "g": case "G": gs[op === "g" ? "fill" : "stroke"] = { kind: "gray" }; break;
        case "k": case "K": gs[op === "k" ? "fill" : "stroke"] = { kind: "cmyk" }; break;
        case "cs": case "CS": {
          const sp = this.space(ops[0], resources);
          if (sp.kind === "indexed") throw new Unsupported("colorspace", "Indexed (Vektor)");
          if (sp.kind === "rgb") { await this.srcOf(sp); put(`/DeviceCMYK ${op}`); }
          gs[op === "cs" ? "fill" : "stroke"] = sp;
          break;
        }
        case "sc": case "scn": case "SC": case "SCN": {
          const sp = gs[op.startsWith("s") ? "fill" : "stroke"];
          if (sp.kind === "rgb") {
            if (ops.length !== 3) throw new Unsupported("parse", op);
            const c = this.colors.cmyk(await this.srcOf(sp), ...ops);
            put(`${c.map(n4).join(" ")} ${op}`);
          } else if (sp.kind === "pattern") {
            if (ops.length !== 1 || !(ops[0] instanceof PName)) throw new Unsupported("pattern", "ungefaerbtes Muster");
            await this.pattern(this.res(resources, "Pattern", ops[0].n), resources);
          }
          break;
        }
        case "sh": await this.shading(this.res(resources, "Shading", ops[0] && ops[0].n)); break;
        case "Do": {
          const ref = this.res(resources, "XObject", ops[0] && ops[0].n);
          await this.xobject(ref, resources, gs);
          break;
        }
        case "gs": await this.extGState(this.res(resources, "ExtGState", ops[0] && ops[0].n), resources); break;
        case "Tf": await this.font(this.res(resources, "Font", ops[0] && ops[0].n)); break;
        case "BI": throw new Unsupported("inlineImage");
      }
      ops = []; opStart = -1;
    }
    if (!edits.length) return null;
    let out = "", last = 0;
    for (const [a, b, s] of edits) { out += text.slice(last, a) + s; last = b; }
    return out + text.slice(last);
  }

  /** Strom mit Inhalt neu schreiben (deflate). */
  async rewriteStream(st, text) {
    st.data = await deflate(toBytes(text));
    st.dict.set("Filter", new PName("FlateDecode"));
    st.dict.delete("DecodeParms");
    st.dict.set("Length", st.data.length);
  }

  /** Formular-XObject oder Kachelmuster: eigenen Inhalt umschreiben. */
  async formLike(ref, parentRes, gs) {
    const k = this.key(ref);
    if (this.done.has(k)) return;
    this.done.add(k);
    const st = this.get(ref);
    if (!(st instanceof PStream)) throw new Unsupported("parse", "Formular");
    this.group(st.dict, false);
    const res = st.dict.has("Resources") ? st.dict.get("Resources") : parentRes;
    const text = latin1(await decodeStream(st));
    const out = await this.content(text, res, gs);
    if (out !== null) await this.rewriteStream(st, out);
  }

  /** Transparenzgruppe: Mischfarbraum auf CMYK setzen bzw. bei Luminanz-Masken auf RGB lassen. */
  group(dict, lumMask) {
    const g = this.get(dict.get("Group"));
    if (!isDict(g) || !isName(this.get(g.get("S")), "Transparency")) return;
    this.transparency = true;
    if (lumMask) { if (!g.has("CS")) g.set("CS", new PName("DeviceRGB")); return; }
    const cs = g.get("CS");
    if (cs === undefined) return;
    const sp = this.space(cs, undefined);
    if (sp.kind === "rgb") g.set("CS", new PName("DeviceCMYK"));
  }

  async xobject(ref, resources, gs) {
    const st = this.get(ref);
    if (!(st instanceof PStream)) throw new Unsupported("parse", "XObject");
    const sub = this.get(st.dict.get("Subtype"));
    if (isName(sub, "Form")) return this.formLike(ref, resources, gs);
    if (isName(sub, "Image")) return this.image(ref);
    if (isName(sub, "PS")) throw new Unsupported("colorspace", "PostScript-XObject");
  }

  async extGState(ref) {
    const d = this.get(ref);
    if (!isDict(d)) return;
    const k = this.key(ref);
    const bm = this.get(d.get("BM"));
    const bmName = Array.isArray(bm) ? this.get(bm[0]) : bm;
    if (bmName instanceof PName && bmName.n !== "Normal" && bmName.n !== "Compatible") { this.notes.add("blend"); this.transparency = true; }
    for (const key of ["ca", "CA"]) { const v = this.get(d.get(key)); if (typeof v === "number" && v < 1) this.transparency = true; }
    if (this.done.has(k)) return;
    this.done.add(k);
    const sm = this.get(d.get("SMask"));
    if (!isDict(sm)) return;
    this.transparency = true;
    const kind = this.get(sm.get("S"));
    const gref = sm.get("G");
    const gst = this.get(gref);
    if (!(gst instanceof PStream)) return;
    if (isName(kind, "Luminosity")) {
      // Maske wirkt nur als Deckkraft: Inhalt bleibt RGB, damit die Luminanz exakt gleich bleibt
      this.group(gst.dict, true);
      this.notes.add("rgbMask");
      return;
    }
    await this.formLike(gref, undefined, null);
  }

  async font(ref) {
    const f = this.get(ref);
    if (!isDict(f) || !isName(this.get(f.get("Subtype")), "Type3")) return;
    const k = this.key(ref);
    if (this.done.has(k)) return;
    this.done.add(k);
    const procs = this.get(f.get("CharProcs"));
    if (!isDict(procs)) return;
    for (const p of procs.values()) await this.formLike(p, f.get("Resources"), null);
  }

  async pattern(ref, resources) {
    const p = this.get(ref);
    if (p === undefined || p === null) throw new Unsupported("pattern", "fehlt");
    const dict = p instanceof PStream ? p.dict : p;
    const type = this.get(dict.get("PatternType"));
    if (type === 2) {
      const k = this.key(ref);
      if (this.done.has(k)) return;
      this.done.add(k);
      const shRef = dict.get("Shading");
      await this.shading(shRef);
      const eg = dict.get("ExtGState");
      if (eg) await this.extGState(eg);
      return;
    }
    if (type === 1) {
      if (this.get(dict.get("PaintType")) !== 1) throw new Unsupported("pattern", "ungefaerbtes Kachelmuster");
      return this.formLike(ref, resources, null);
    }
    throw new Unsupported("pattern", String(type));
  }

  // ----- Verlaeufe -----
  evalFn(fnRef, x) {
    const f = this.get(fnRef);
    const d = f instanceof PStream ? f.dict : f;
    if (!isDict(d)) throw new Unsupported("shading", "Funktion");
    const type = this.get(d.get("FunctionType"));
    const dom = (this.get(d.get("Domain")) || [0, 1]).map((v) => this.get(v));
    x = Math.min(dom[1], Math.max(dom[0], x));
    if (type === 2) {
      const c0 = (this.get(d.get("C0")) || [0]).map((v) => this.get(v));
      const c1 = (this.get(d.get("C1")) || [1]).map((v) => this.get(v));
      const N = this.get(d.get("N"));
      const xn = Math.pow(x, N);
      return c0.map((v, i) => v + xn * (c1[i] - v));
    }
    if (type === 3) {
      const fns = this.get(d.get("Functions")).map((v) => v);
      const bounds = (this.get(d.get("Bounds")) || []).map((v) => this.get(v));
      const enc = this.get(d.get("Encode")).map((v) => this.get(v));
      let i = 0;
      while (i < bounds.length && x >= bounds[i]) i++;
      const lo = i === 0 ? dom[0] : bounds[i - 1];
      const hi = i === bounds.length ? dom[1] : bounds[i];
      const e0 = enc[2 * i], e1 = enc[2 * i + 1];
      const xe = hi === lo ? e0 : e0 + ((x - lo) / (hi - lo)) * (e1 - e0);
      return this.evalFn(fns[i], xe);
    }
    throw new Unsupported("shading", "Funktionstyp " + type);
  }

  async shading(ref) {
    const sh = this.get(ref);
    if (sh === undefined || sh === null) throw new Unsupported("shading", "fehlt");
    const k = this.key(ref);
    if (this.done.has(k)) return;
    this.done.add(k);
    if (sh instanceof PStream) throw new Unsupported("shading", "Gitter-Verlauf");
    const type = this.get(sh.get("ShadingType"));
    if (type !== 2 && type !== 3) throw new Unsupported("shading", "Typ " + type);
    const sp = this.space(sh.get("ColorSpace"), undefined);
    if (sp.kind === "gray" || sp.kind === "cmyk") return;
    if (sp.kind !== "rgb") throw new Unsupported("shading", "Farbraum");
    const src = await this.srcOf(sp);
    let fn = sh.get("Function");
    if (Array.isArray(this.get(fn))) throw new Unsupported("shading", "Funktionsliste");
    const dom = (this.get(sh.get("Domain")) || [0, 1]).map((v) => this.get(v));
    // Stuetzstellen: Grenzen der Teilfunktionen plus gleichmaessiges Raster, damit der CMYK-Verlauf dem RGB-Verlauf folgt
    const pts = new Set();
    const SEG = 16;
    for (let i = 0; i <= SEG; i++) pts.add(dom[0] + ((dom[1] - dom[0]) * i) / SEG);
    const fd = this.get(fn);
    const fdict = fd instanceof PStream ? fd.dict : fd;
    if (isDict(fdict) && this.get(fdict.get("FunctionType")) === 3) for (const b of this.get(fdict.get("Bounds")) || []) pts.add(this.get(b));
    const xs = [...pts].sort((a, b) => a - b);
    const sample = (x) => { const c = this.evalFn(fn, x); if (c.length !== 3) throw new Unsupported("shading", "Komponenten"); return this.colors.cmyk(src, ...c.map((v) => Math.min(1, Math.max(0, v)))); };
    // An Grenzen (Bounds) beide Seiten getrennt auswerten, damit harte Stopps erhalten bleiben
    const funcs = [], bounds = [], encode = [];
    for (let i = 0; i < xs.length - 1; i++) {
      const a = xs[i], b = xs[i + 1];
      if (b - a < 1e-9) continue;
      const eps = (b - a) * 1e-6;
      const ca = sample(a + eps), cb = sample(b - eps);
      funcs.push(new Map([["FunctionType", 2], ["Domain", [0, 1]], ["C0", ca.map((v) => Math.round(v * 1e4) / 1e4)], ["C1", cb.map((v) => Math.round(v * 1e4) / 1e4)], ["N", 1]]));
      if (funcs.length > 1) bounds.push(a);
      encode.push(0, 1);
    }
    sh.set("Function", new Map([["FunctionType", 3], ["Domain", dom], ["Functions", funcs], ["Bounds", bounds], ["Encode", encode]]));
    sh.set("ColorSpace", new PName("DeviceCMYK"));
    const bg = this.get(sh.get("Background"));
    if (Array.isArray(bg)) sh.set("Background", this.colors.cmyk(src, ...bg.map((v) => this.get(v))).map((v) => Math.round(v * 1e4) / 1e4));
  }

  // ----- Bilder -----
  async image(ref) {
    const k = this.key(ref);
    if (this.done.has(k)) return;
    this.done.add(k);
    const st = this.get(ref);
    const d = st.dict;
    if (this.get(d.get("ImageMask")) === true) return;
    const csv = d.get("ColorSpace");
    if (csv === undefined) { // JPX bringt den Farbraum selbst mit
      throw new Unsupported("image", "ohne Farbraum");
    }
    const sp = this.space(csv, undefined);
    const sm = d.get("SMask");
    if (sm) { const s = this.get(sm); if (s instanceof PStream) this.transparency = true; }
    if (sp.kind === "gray" || sp.kind === "cmyk") return;
    if (Array.isArray(this.get(d.get("Mask")))) throw new Unsupported("image", "Farbschluessel-Maske");
    if (sp.kind === "indexed") return this.indexed(st, sp);
    if (sp.kind !== "rgb") throw new Unsupported("image", "Farbraum");
    if (this.get(d.get("BitsPerComponent")) !== 8) throw new Unsupported("image", "Bittiefe");
    const dec = this.get(d.get("Decode"));
    if (Array.isArray(dec) && dec.some((v, i) => this.get(v) !== (i & 1))) throw new Unsupported("image", "Decode");
    const W = this.get(d.get("Width")), H = this.get(d.get("Height"));
    let f = this.get(d.get("Filter"));
    if (Array.isArray(f)) { if (f.length !== 1) throw new Unsupported("filter", "Filterkette"); f = this.get(f[0]); }
    const src = await this.srcOf(sp);
    let px, stride;
    if (isName(f, "DCTDecode")) {
      if (!this.opts.decodeImage) throw new Unsupported("image", "JPEG");
      const img = await this.opts.decodeImage(st.data, "image/jpeg");
      if (!img || img.width !== W || img.height !== H) throw new Unsupported("image", "JPEG-Groesse");
      px = img.data; stride = 4;
    } else {
      px = await decodeStream(st); stride = 3;
      if (px.length < W * H * 3) throw new Unsupported("image", "Datenlaenge");
    }
    const out = new Uint8Array(W * H * 4);
    await transformRows(this.colors.l, this.colors.imageXf(src), { src: px, srcStride: stride, inCh: 3, width: W, height: H, dst: out, outCh: 4, yieldEvery: false });
    st.data = await deflate(out);
    d.set("ColorSpace", new PName("DeviceCMYK"));
    d.set("Filter", new PName("FlateDecode"));
    d.delete("DecodeParms"); d.delete("ColorTransform"); d.delete("Decode");
    d.set("Length", st.data.length);
  }

  async indexed(st, sp) {
    if (sp.base.kind === "gray" || sp.base.kind === "cmyk") return;
    if (sp.base.kind !== "rgb") throw new Unsupported("image", "Indexed");
    const src = await this.srcOf(sp.base);
    let lut = this.get(sp.lookup);
    lut = lut instanceof PStream ? await decodeStream(lut) : lut instanceof PStr ? toBytes(lut.s) : null;
    const n = sp.hival + 1;
    if (!lut || lut.length < n * 3) throw new Unsupported("image", "Indexed-Tabelle");
    const out = new Uint8Array(n * 4);
    await transformRows(this.colors.l, this.colors.imageXf(src), { src: lut, srcStride: 3, inCh: 3, width: n, height: 1, dst: out, outCh: 4, yieldEvery: false });
    st.dict.set("ColorSpace", [new PName("Indexed"), new PName("DeviceCMYK"), sp.hival, new PStr(latin1(out))]);
  }
}

// ---------- Seitenaufbau ----------

/**
 * Berechnet die Ausgabeseite in Punkt.
 * srcW/srcH: Groesse der Penpot-Seite (pt). opt.mode:
 *  "board": Board enthaelt Beschnitt boardBleed (pt) rundum; crop = Beschnitt abschneiden.
 *  "fit": Endformat trimW x trimH (pt), Beschnitt bleed {t,r,b,l} (pt) wird gespiegelt, fit "contain"|"cover".
 */
export function vectorLayout(srcW, srcH, opt) {
  if (opt.mode === "board") {
    const bb = Math.max(0, opt.boardBleed || 0);
    const trimW = srcW - 2 * bb, trimH = srcH - 2 * bb;
    if (!(trimW > 0 && trimH > 0)) throw new Unsupported("layout", "Beschnitt zu gross");
    const b = opt.crop ? 0 : bb;
    const bleed = { t: b, r: b, b, l: b };
    const g = pdfGeometry({ width: trimW + 2 * b, height: trimH + 2 * b, dpi: 72, bleed, cropMarks: !!opt.cropMarks });
    const cut = bb - b;
    return { g, trimW, trimH, place: [1, 0, 0, 1, g.imgX - cut, g.imgY - cut], clip: g.bleedBox, mirror: null };
  }
  const trimW = opt.trimW, trimH = opt.trimH;
  if (!(trimW > 0 && trimH > 0)) throw new Unsupported("layout", "Endformat");
  const bleed = { t: 0, r: 0, b: 0, l: 0, ...opt.bleed };
  for (const k of ["t", "r", "b", "l"]) bleed[k] = Math.max(0, bleed[k] || 0);
  const g = pdfGeometry({ width: trimW + bleed.l + bleed.r, height: trimH + bleed.t + bleed.b, dpi: 72, bleed, cropMarks: !!opt.cropMarks });
  const s = opt.fit === "cover" ? Math.max(trimW / srcW, trimH / srcH) : Math.min(trimW / srcW, trimH / srcH);
  let sx = s, sy = s, w = srcW * s, h = srcH * s;
  // wie fitImage: bis 0,75 pt (1 px) Abweichung exakt fuellen
  if (Math.abs(w - trimW) <= 0.75 && Math.abs(h - trimH) <= 0.75) { sx = trimW / srcW; sy = trimH / srcH; w = trimW; h = trimH; }
  const [x0, y0] = g.trim;
  return { g, trimW, trimH, inner: [sx, 0, 0, sy, (trimW - w) / 2, (trimH - h) / 2], origin: [x0, y0], bleed, mirror: true };
}

function cropMarkOps(g) {
  if (!g.marks) return "";
  const [x0, y0, x1, y1] = g.trim;
  const { off, len } = g.marks;
  const L = (ax, ay, bx, by) => `${fmtNum(ax)} ${fmtNum(ay)} m ${fmtNum(bx)} ${fmtNum(by)} l S\n`;
  let c = "q\n0.25 w 0 J\n1 1 1 1 K\n";
  for (const y of [y0, y1]) { c += L(x0 - off - len, y, x0 - off, y); c += L(x1 + off, y, x1 + off + len, y); }
  for (const x of [x0, x1]) { c += L(x, y0 - off - len, x, y0 - off); c += L(x, y1 + off, x, y1 + off + len); }
  return c + "Q\n";
}

/** Bildet (Rect) auf Seitenoperatoren ab. */
const rect = (x0, y0, x1, y1) => `${fmtNum(x0)} ${fmtNum(y0)} ${fmtNum(x1 - x0)} ${fmtNum(y1 - y0)} re W n\n`;
const cm = (m) => m.map(fmtNum).join(" ") + " cm\n";

/**
 * Hauptfunktion. pdfBytes: Uint8Array aus penpot shape.export({ type: "pdf" }).
 * opts: { lcms, srgb, dst (Profil-Handle), icc (Bytes), iccName, intent, bpc, neutralK, overrides (Map rgbInt -> Uint8Array(4) 0..255),
 *         layout (siehe vectorLayout), title, decodeImage(bytes, mime) -> { data: RGBA, width, height } }
 * Rueckgabe: { ok: true, blob, notes: string[] } oder { ok: false, reason, detail }
 */
export async function convertPdf(pdfBytes, opts) {
  const colors = new Colors(opts);
  try {
    return await convertInner(pdfBytes, opts, colors);
  } catch (e) {
    if (e instanceof Unsupported) return { ok: false, reason: e.code, detail: e.detail };
    return { ok: false, reason: "error", detail: String((e && e.message) || e) };
  } finally {
    colors.free();
  }
}

async function convertInner(pdfBytes, opts, colors) {
  const pdf = parsePdf(pdfBytes);
  const conv = new Converter(pdf, colors, opts);
  const get = (v) => conv.get(v);
  const root = get(pdf.trailer.get("Root"));
  if (!isDict(root)) throw new Unsupported("parse", "Root");

  // Erste Seite, geerbte Attribute einsammeln
  const inh = {};
  let node = get(root.get("Pages"));
  let pages = 0;
  for (let i = 0; i < 64 && node; i++) {
    for (const k of ["Resources", "MediaBox", "CropBox", "Rotate"]) if (node.has(k)) inh[k] = node.get(k);
    if (isName(get(node.get("Type")), "Page")) break;
    const kids = get(node.get("Kids"));
    if (typeof get(node.get("Count")) === "number" && !pages) pages = get(node.get("Count"));
    node = kids && kids.length ? get(kids[0]) : null;
  }
  if (!node || !isName(get(node.get("Type")), "Page")) throw new Unsupported("parse", "Seite");
  const page = node;
  const rot = get(inh.Rotate);
  if (rot && rot % 360) throw new Unsupported("layout", "gedrehte Seite");
  const box = (get(inh.CropBox) || get(inh.MediaBox) || []).map((v) => get(v));
  if (box.length !== 4) throw new Unsupported("parse", "MediaBox");
  const [bx0, by0, bx1, by1] = [Math.min(box[0], box[2]), Math.min(box[1], box[3]), Math.max(box[0], box[2]), Math.max(box[1], box[3])];
  const srcW = bx1 - bx0, srcH = by1 - by0;

  // Inhalt der Seite (ein oder mehrere Stroeme) zusammenfuegen
  let contents = get(page.get("Contents"));
  contents = contents == null ? [] : contents instanceof PStream ? [contents] : contents.map(get);
  const parts = [];
  for (const c of contents) parts.push(latin1(await decodeStream(c)));
  const resources = inh.Resources || new Map();
  const pageText = parts.join("\n");
  const newText = await conv.content(pageText, resources, null);
  const pg = get(page.get("Group"));
  const srcDict = new Map([["Type", new PName("XObject")], ["Subtype", new PName("Form")], ["BBox", [bx0, by0, bx1, by1]], ["Resources", resources]]);
  if (isDict(pg)) { srcDict.set("Group", pg); conv.group(srcDict, false); }
  const objs = pdf.objs;
  let next = Math.max(0, ...objs.keys()) + 1;
  const add = (v) => { const n = next++; objs.set(n, v); return new PRef(n); };
  const srcForm = new PStream(srcDict, null);
  await conv.rewriteStream(srcForm, newText ?? pageText);
  const srcRef = add(srcForm);

  // Seite aufbauen
  const L = vectorLayout(srcW, srcH, opts.layout || { mode: "board", boardBleed: 0 });
  const g = L.g;
  const xobj = new Map([["Src", srcRef]]);
  let content = "", pageRes;
  const toOrigin = [1, 0, 0, 1, -bx0, -by0];
  if (L.mirror) {
    // Endformat als eigenes Formular (weiss hinterlegt, Quelle eingepasst), Beschnitt durch gespiegelte Kopien
    const { trimW: tw, trimH: th } = L;
    const inner = `q\n0 0 ${fmtNum(tw)} ${fmtNum(th)} re W n\n0 0 0 0 k\n0 0 ${fmtNum(tw)} ${fmtNum(th)} re f\n${cm(L.inner)}${cm(toOrigin)}/Src Do\nQ\n`;
    const trimForm = new PStream(new Map([["Type", new PName("XObject")], ["Subtype", new PName("Form")], ["BBox", [0, 0, tw, th]], ["Resources", new Map([["XObject", xobj]])]]), null);
    await conv.rewriteStream(trimForm, inner);
    const trimRef = add(trimForm);
    const [x0, y0, x1, y1] = g.trim;
    const b = L.bleed;
    const cols = [[x0 - b.l, x0, -1, x0], [x0, x1, 1, x0], [x1, x1 + b.r, -1, 2 * x1 - x0]];
    const rows = [[y0 - b.b, y0, -1, y0], [y0, y1, 1, y0], [y1, y1 + b.t, -1, 2 * y1 - y0]];
    for (const [cx0, cx1, sx, tx] of cols) {
      for (const [cy0, cy1, sy, ty] of rows) {
        if (cx1 - cx0 <= 1e-6 || cy1 - cy0 <= 1e-6) continue;
        content += `q\n${rect(cx0, cy0, cx1, cy1)}${cm([sx, 0, 0, sy, tx, ty])}/T Do\nQ\n`;
      }
    }
    pageRes = new Map([["XObject", new Map([["T", trimRef]])]]);
  } else {
    const [cx0, cy0, cx1, cy1] = L.clip;
    content += `q\n${rect(cx0, cy0, cx1, cy1)}${cm(L.place)}${cm(toOrigin)}/Src Do\nQ\n`;
    pageRes = new Map([["XObject", xobj]]);
  }
  content += cropMarkOps(g);
  const contentStream = new PStream(new Map(), null);
  await conv.rewriteStream(contentStream, content);
  const contentRef = add(contentStream);

  // Ausgabeprofil als OutputIntent
  const iccData = await deflate(opts.icc);
  const iccRef = add(new PStream(new Map([["N", 4], ["Alternate", new PName("DeviceCMYK")], ["Filter", new PName("FlateDecode")], ["Length", iccData.length]]), iccData));
  const pagesRef = new PRef(next++);
  const pageDict = new Map([
    ["Type", new PName("Page")], ["Parent", pagesRef], ["MediaBox", g.media], ["BleedBox", g.bleedBox], ["TrimBox", g.trim],
    ["Resources", pageRes], ["Contents", contentRef],
  ]);
  if (conv.transparency) pageDict.set("Group", new Map([["Type", new PName("Group")], ["S", new PName("Transparency")], ["CS", new PName("DeviceCMYK")]]));
  const pageRef = add(pageDict);
  objs.set(pagesRef.n, new Map([["Type", new PName("Pages")], ["Kids", [pageRef]], ["Count", 1]]));
  const intent = new Map([["Type", new PName("OutputIntent")], ["S", new PName("GTS_PDFX")], ["OutputConditionIdentifier", new PStr("Custom")], ["Info", textStr(opts.iccName || "CMYK")], ["DestOutputProfile", iccRef]]);
  const catRef = add(new Map([["Type", new PName("Catalog")], ["Pages", pagesRef], ["OutputIntents", [intent]]]));
  const d = opts.date || new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const date = `D:${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
  const infoRef = add(new Map([["Title", textStr(opts.title || "CMYK-Export")], ["Producer", textStr("CMYK-Export für Penpot (Vektor, lcms2)")], ["CreationDate", new PStr(date)], ["Trapped", new PName("False")]]));

  const notes = [...conv.notes];
  if (pages > 1) notes.push("pages");
  const blob = writePdf(objs, catRef, infoRef);
  return { ok: true, blob, notes };
}

/** Schreibt nur die von Root und Info erreichbaren Objekte (alte Seite, Strukturbaum usw. entfallen). */
function writePdf(objs, rootRef, infoRef) {
  const keep = new Set();
  const walk = (v) => {
    if (v instanceof PRef) { if (keep.has(v.n) || !objs.has(v.n)) return; keep.add(v.n); walk(objs.get(v.n)); return; }
    if (v instanceof PStream) return walk(v.dict);
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (isDict(v)) for (const x of v.values()) walk(x);
  };
  walk(rootRef); walk(infoRef);
  const nums = [...keep].sort((a, b) => a - b);
  // Kompakt neu nummerieren
  const map = new Map(nums.map((n, i) => [n, i + 1]));
  const remap = (v) => {
    if (v instanceof PRef) return map.has(v.n) ? new PRef(map.get(v.n)) : null;
    if (Array.isArray(v)) return v.map(remap);
    if (isDict(v)) { const d = new Map(); for (const [k, x] of v) d.set(k, remap(x)); return d; }
    return v;
  };
  const parts = [];
  let pos = 0;
  const push = (p) => { const b = typeof p === "string" ? toBytes(p) : p; parts.push(b); pos += b.length; };
  push("%PDF-1.6\n");
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const offsets = [];
  for (const n of nums) {
    const nr = map.get(n);
    offsets[nr] = pos;
    const v = objs.get(n);
    push(`${nr} 0 obj\n`);
    if (v instanceof PStream) {
      const d = remap(v.dict);
      d.set("Length", v.data.length);
      push(ser(d) + "\nstream\n");
      push(v.data);
      push("\nendstream");
    } else push(ser(remap(v)));
    push("\nendobj\n");
  }
  const size = nums.length + 1;
  const xref = pos;
  let x = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let i = 1; i < size; i++) x += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  const idBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(idBytes);
  const id = Array.from(idBytes, hex2).join("");
  x += `trailer\n<< /Size ${size} /Root ${map.get(rootRef.n)} 0 R /Info ${map.get(infoRef.n)} 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  push(x);
  return new Blob(parts, { type: "application/pdf" });
}

/** JPEG im Browser dekodieren (ohne Farbmanagement, Rohwerte wie im PDF). */
export async function browserDecodeImage(bytes, mime) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: mime }), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  try {
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    return { data: ctx.getImageData(0, 0, bmp.width, bmp.height).data, width: bmp.width, height: bmp.height };
  } finally { bmp.close(); }
}
