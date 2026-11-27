// Bildpipeline sowie PDF- und TIFF-Writer fuer CMYK-Daten. Keine externen Bibliotheken.
// Laeuft im Browser (Plugin-UI) und in Node (Tests).

/** Einheiten pro Zoll. Penpot rechnet mit CSS-Pixeln: 1 px = 1/96 Zoll. */
import { t } from "./i18n.js";

export const UNITS = { mm: 25.4, in: 1, px: 96 };
export const toInch = (v, unit) => v / UNITS[unit];
export const fromInch = (v, unit) => v * UNITS[unit];
export const MM = 72 / 25.4; // Punkt pro Millimeter

/**
 * Passt ein Bild (srcW x srcH) in eine Box ein.
 * mode "contain": ganz sichtbar, Restflaeche bleibt frei. mode "cover": fuellt die Box, Ueberstand wird mittig abgeschnitten.
 * exact = true, wenn das Ergebnis die Box bis auf Rundung (max. 1 px je Achse) trifft; dann wird die Box exakt gefuellt.
 */
export function fitImage(srcW, srcH, boxW, boxH, mode = "contain") {
  const s = mode === "cover" ? Math.max(boxW / srcW, boxH / srcH) : Math.min(boxW / srcW, boxH / srcH);
  const w = Math.max(1, Math.round(srcW * s));
  const h = Math.max(1, Math.round(srcH * s));
  if (Math.abs(w - boxW) <= 1 && Math.abs(h - boxH) <= 1) return { x: 0, y: 0, w: boxW, h: boxH, exact: true };
  return { x: Math.floor((boxW - w) / 2), y: Math.floor((boxH - h) / 2), w, h, exact: false };
}
export const fitContain = (srcW, srcH, boxW, boxH) => fitImage(srcW, srcH, boxW, boxH, "contain");

const nextTick = () => new Promise((r) => setTimeout(r, 0));

/**
 * Rechnet Pixel zeilenblockweise mit einer lcms-Transformation um, ohne das ganze Bild
 * auf einmal in den WASM-Speicher zu kopieren. Nutzt die exportierten Rohfunktionen
 * (_malloc, _free, _cmsDoTransform, HEAPU8).
 *  src/srcStride/inCh: Quelle, z. B. RGBA mit Stride 4, davon 3 Kanaele
 *  dst/outCh/dstOffset(y): Ziel, Zeile y beginnt bei dstOffset(y)
 */
export async function transformRows(lcms, xf, o) {
  const { src, srcStride, inCh, width, height, dst, outCh } = o;
  const dstOffset = o.dstOffset || ((y) => y * width * outCh);
  const rows = Math.max(1, Math.min(height, Math.floor((o.chunkPixels || 1 << 20) / width)));
  const inPtr = lcms._malloc(rows * width * inCh);
  const outPtr = lcms._malloc(rows * width * outCh);
  if (!inPtr || !outPtr) {
    if (inPtr) lcms._free(inPtr);
    if (outPtr) lcms._free(outPtr);
    throw new Error(t("export.err.memory"));
  }
  try {
    for (let y0 = 0; y0 < height; y0 += rows) {
      const y1 = Math.min(height, y0 + rows);
      const count = (y1 - y0) * width;
      let heap = lcms.HEAPU8; // nach jedem malloc neu lesen, der Speicher kann wachsen
      let s = y0 * width * srcStride;
      let d = inPtr;
      if (srcStride === inCh) {
        heap.set(src.subarray(s, s + count * inCh), inPtr);
      } else {
        for (let p = 0; p < count; p++, s += srcStride) {
          for (let c = 0; c < inCh; c++) heap[d++] = src[s + c];
        }
      }
      lcms._cmsDoTransform(xf, inPtr, outPtr, count);
      heap = lcms.HEAPU8;
      const rowBytes = width * outCh;
      for (let y = y0; y < y1; y++) {
        const from = outPtr + (y - y0) * rowBytes;
        dst.set(heap.subarray(from, from + rowBytes), dstOffset(y));
      }
      if (o.onProgress) o.onProgress(y1 / height);
      if (o.yieldEvery !== false && y1 < height) await nextTick();
      if (o.isCancelled && o.isCancelled()) return false;
    }
  } finally {
    lcms._free(inPtr);
    lcms._free(outPtr);
  }
  return true;
}

/**
 * Overrides: Pixel mit exakt dieser RGB-Farbe bekommen feste CMYK-Werte.
 * map: Map<rgbInt, Uint8Array(4)> mit Werten 0..255. Gibt eine Maske (1 = ersetzt) zurueck.
 */
export function applyOverrides(rgba, width, height, dst, map, dstOffset) {
  if (!map || map.size === 0) return null;
  const off = dstOffset || ((y) => y * width * 4);
  const mask = new Uint8Array(width * height);
  for (let y = 0, p = 0, s = 0; y < height; y++) {
    let d = off(y);
    for (let x = 0; x < width; x++, p++, s += 4, d += 4) {
      const v = map.get((rgba[s] << 16) | (rgba[s + 1] << 8) | rgba[s + 2]);
      if (v) { dst[d] = v[0]; dst[d + 1] = v[1]; dst[d + 2] = v[2]; dst[d + 3] = v[3]; mask[p] = 1; }
    }
  }
  return mask;
}

/**
 * Tabelle Grauwert (R=G=B, 0..255) -> K (0..255) fuer "Schwarz und Grau nur auf K".
 * Misst L* von C0 M0 Y0 Kk im Profil und waehlt je Grauwert das K, dessen L* der sRGB-Helligkeit entspricht,
 * skaliert auf den Umfang Papierweiss bis K100 (#000000 -> K100, #FFFFFF -> K0).
 */
export function buildKLut(lcms, profile) {
  const lab = lcms.cmsCreateLab4Profile(0);
  if (!lab) return null;
  const xf = lcms.cmsCreateTransform(profile, lcms.cmsFormatterForColorspaceOfProfile(profile, 1, 0),
    lab, lcms.cmsFormatterForColorspaceOfProfile(lab, 4, 1), 1, 0);
  if (!xf) { lcms.cmsCloseProfile(lab); return null; }
  const inp = new Uint8Array(256 * 4);
  for (let k = 0; k < 256; k++) inp[k * 4 + 3] = k;
  const out = lcms.cmsDoTransform(xf, inp, 256);
  lcms.cmsDeleteTransform(xf);
  lcms.cmsCloseProfile(lab);
  const Lk = new Float64Array(256); // L*(K), monoton fallend erzwungen
  for (let k = 0; k < 256; k++) Lk[k] = k ? Math.min(Lk[k - 1], out[k * 3]) : out[0];
  const Lw = Lk[0], Lb = Lk[255];
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const c = v / 255, y = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    const Ls = y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (24389 / 27) * y; // sRGB L* 0..100
    const Lt = Lb + (Ls / 100) * (Lw - Lb);
    let k = 0;
    while (k < 255 && Lk[k + 1] >= Lt) k++;
    const a = k < 255 && Lk[k] !== Lk[k + 1] ? (Lk[k] - Lt) / (Lk[k] - Lk[k + 1]) : 0;
    lut[v] = Math.round(Math.min(255, k + Math.max(0, Math.min(1, a))));
  }
  lut[0] = 255;
  lut[255] = 0;
  return lut;
}

/**
 * Neutrale Pixel (R=G=B) bekommen C=M=Y=0 und K aus kLut. Kantenpixel zwischen Schwarz und Weiss sind ebenfalls neutral.
 * Rueckgabe: Maske fuer blendEdges, 1 = Schwarz (#000000, Mischpartner fuer bunte Kanten), 3 = sonstiges Grau.
 */
export function applyKOnly(rgba, width, height, dst, kLut, dstOffset) {
  const off = dstOffset || ((y) => y * width * 4);
  const mask = new Uint8Array(width * height);
  for (let y = 0, p = 0, s = 0; y < height; y++) {
    let d = off(y);
    for (let x = 0; x < width; x++, p++, s += 4, d += 4) {
      const r = rgba[s];
      if (r === rgba[s + 1] && r === rgba[s + 2]) { dst[d] = dst[d + 1] = dst[d + 2] = 0; dst[d + 3] = kLut[r]; mask[p] = r ? 3 : 1; }
    }
  }
  return mask;
}

/**
 * Kantenpixel korrigierter Farben: Ein Pixel P, das nicht exakt eine Override-Farbe O ist, aber auf der Mischlinie
 * zwischen O und der Farbe B eines seiner 8 Nachbarn liegt (P = a*O + (1-a)*B, 0 < a < 1, Abweichung je Kanal <= 3),
 * ist ein kantengeglaetteter Mischpixel. Sein CMYK-Wert wird zu a*CMYK(O) + (1-a)*CMYK(B) gesetzt.
 * Rueckgabe: Maske je Pixel, 0 = unveraendert, 1 = gemischt, 2 = gemischt mit einer als "fixedKeys" markierten Farbe.
 * kMode (Schwarz nur K): auch fast reine O-Pixel mischen (a bis 1) und den Nachbarn mit dem kleinsten O-Anteil waehlen,
 * damit duenne Striche den reinen Hintergrund statt eines anderen Kantenpixels als Partner bekommen.
 */
export function blendEdges(rgba, width, height, dst, map, ovMask, dstOffset, fixedKeys, kMode = false) {
  if (!map || map.size === 0 || !ovMask) return null;
  const off = dstOffset || ((y) => y * width * 4);
  const ovs = [...map].map(([k, cmyk]) => ({ k, r: k >> 16, g: (k >> 8) & 255, b: k & 255, cmyk, fixed: fixedKeys ? fixedKeys.has(k) : true }));
  const mask = new Uint8Array(width * height);
  const upd = [];
  const TOL = 3;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (ovMask[p]) continue;
      const s = p * 4, r = rgba[s], g = rgba[s + 1], b = rgba[s + 2];
      let best = null, bestErr = kMode ? 0 : Infinity;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if ((!dx && !dy) || xx < 0 || xx >= width) continue;
          const q = yy * width + xx, qs = q * 4;
          const br = rgba[qs], bg = rgba[qs + 1], bb = rgba[qs + 2];
          if (br === r && bg === g && bb === b) continue;
          for (const o of ovs) {
            const dr = o.r - br, dg = o.g - bg, db = o.b - bb;
            const dd = dr * dr + dg * dg + db * db;
            if (!dd) continue;
            const a = ((r - br) * dr + (g - bg) * dg + (b - bb) * db) / dd;
            if (a <= 0.02 || a >= (kMode ? 1 : 0.98)) continue;
            const err = Math.max(Math.abs(r - br - a * dr), Math.abs(g - bg - a * dg), Math.abs(b - bb - a * db));
            if (err <= TOL && (kMode ? a > bestErr : err < bestErr)) { bestErr = kMode ? a : err; best = { o, a, q, qs, isOv: ovMask[q] === 1 }; }
          }
        }
      }
      if (!best) continue;
      const { o, a, q, isOv } = best;
      let bc;
      if (isOv) bc = map.get((rgba[best.qs] << 16) | (rgba[best.qs + 1] << 8) | rgba[best.qs + 2]);
      else { const d = off(Math.floor(q / width)) + (q % width) * 4; bc = [dst[d], dst[d + 1], dst[d + 2], dst[d + 3]]; }
      const d = off(y) + x * 4;
      upd.push(d, Math.round(a * o.cmyk[0] + (1 - a) * bc[0]), Math.round(a * o.cmyk[1] + (1 - a) * bc[1]), Math.round(a * o.cmyk[2] + (1 - a) * bc[2]), Math.round(a * o.cmyk[3] + (1 - a) * bc[3]));
      mask[p] = o.fixed ? 2 : 1;
    }
  }
  for (let i = 0; i < upd.length; i += 5) { const d = upd[i]; dst[d] = upd[i + 1]; dst[d + 1] = upd[i + 2]; dst[d + 2] = upd[i + 3]; dst[d + 3] = upd[i + 4]; }
  return mask;
}

/**
 * Erzeugt den Beschnitt, indem die Randpixel des Endformats nach aussen gespiegelt werden.
 * Ist der Beschnitt breiter als das Motiv, wird das letzte Pixel gestreckt.
 * buf: fullW x fullH x ch, Endformat liegt bei (b.l, b.t).
 */
export function mirrorBleed(buf, fullW, fullH, ch, b) {
  const tw = fullW - b.l - b.r, th = fullH - b.t - b.b;
  if (tw <= 0 || th <= 0) throw new Error(t("export.err.emptyTrim"));
  const row = fullW * ch;
  for (let y = b.t; y < b.t + th; y++) {
    const base = y * row;
    for (let x = 0; x < b.l; x++) {
      const sx = b.l + Math.min(b.l - 1 - x, tw - 1);
      buf.copyWithin(base + x * ch, base + sx * ch, base + sx * ch + ch);
    }
    for (let d = 0; d < b.r; d++) {
      const x = b.l + tw + d;
      const sx = b.l + tw - 1 - Math.min(d, tw - 1);
      buf.copyWithin(base + x * ch, base + sx * ch, base + sx * ch + ch);
    }
  }
  for (let y = 0; y < b.t; y++) {
    const sy = b.t + Math.min(b.t - 1 - y, th - 1);
    buf.copyWithin(y * row, sy * row, sy * row + row);
  }
  for (let d = 0; d < b.b; d++) {
    const y = b.t + th + d;
    const sy = b.t + th - 1 - Math.min(d, th - 1);
    buf.copyWithin(y * row, sy * row, sy * row + row);
  }
}

// ---------- PDF ----------

const latin = (s) => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};
const num = (v) => (Math.round(v * 1000) / 1000).toString();
const hex2 = (b) => b.toString(16).padStart(2, "0");

/** PDF-Textstring als UTF-16BE-Hexstring (Umlaute und Sonderzeichen sicher, kein Escaping noetig). */
export function pdfText(s) {
  let h = "FEFF";
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    if (cp > 0xffff) {
      const v = cp - 0x10000;
      h += (0xd800 + (v >> 10)).toString(16).padStart(4, "0") + (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, "0");
    } else h += cp.toString(16).padStart(4, "0");
  }
  return `<${h.toUpperCase()}>`;
}

/** zlib-Deflate ueber die Compression-Streams-API (Browser und Node 18+). */
export async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function pdfDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

/** Geometrie der PDF-Seite in Punkt (Ursprung unten links). Exportiert fuer Tests. */
export function pdfGeometry({ width, height, dpi, bleed, cropMarks }) {
  const k = 72 / dpi;
  const bl = bleed.l * k, br = bleed.r * k, bt = bleed.t * k, bb = bleed.b * k;
  const imgW = width * k, imgH = height * k;
  const trimW = imgW - bl - br, trimH = imgH - bt - bb;
  let mL = bl, mR = br, mT = bt, mB = bb, marks = null;
  if (cropMarks) {
    // Marken beginnen ausserhalb des Beschnitts (mind. 3 mm vom Endformat), 5 mm lang, 1 mm Rand
    const off = Math.max(bl, br, bt, bb, 3 * MM);
    const len = 5 * MM;
    mL = mR = mT = mB = off + len + 1 * MM;
    marks = { off, len };
  }
  const pageW = trimW + mL + mR, pageH = trimH + mT + mB;
  const trim = [mL, mB, mL + trimW, mB + trimH];
  return {
    pageW, pageH, imgW, imgH, trim, marks,
    media: [0, 0, pageW, pageH],
    bleedBox: [mL - bl, mB - bb, mL + trimW + br, mB + trimH + bt],
    imgX: mL - bl, imgY: mB - bb,
  };
}

/**
 * Baut ein einseitiges PDF mit einem CMYK-Bild.
 * cmyk: Uint8Array width*height*4 (inkl. Beschnitt), bleed in Pixeln {t,r,b,l}.
 * icc: Uint8Array des Ausgabeprofils (optional, sonst DeviceCMYK ohne OutputIntent).
 */
export async function buildPdf({ cmyk, width, height, dpi, bleed, cropMarks, icc, iccName, title, date = new Date() }) {
  if (cmyk.length !== width * height * 4) throw new Error(t("export.err.cmykSize"));
  const g = pdfGeometry({ width, height, dpi, bleed, cropMarks });
  const box = (a) => `[${a.map(num).join(" ")}]`;

  let content = `q\n${num(g.imgW)} 0 0 ${num(g.imgH)} ${num(g.imgX)} ${num(g.imgY)} cm\n/Im0 Do\nQ\n`;
  if (g.marks) {
    const [x0, y0, x1, y1] = g.trim;
    const { off, len } = g.marks;
    const L = (ax, ay, bx, by) => `${num(ax)} ${num(ay)} m ${num(bx)} ${num(by)} l S\n`;
    // Registrierfarbe C=M=Y=K=100 %, 0,25 pt
    content += "q\n0.25 w 0 J\n1 1 1 1 K\n";
    for (const y of [y0, y1]) {
      content += L(x0 - off - len, y, x0 - off, y); // links
      content += L(x1 + off, y, x1 + off + len, y); // rechts
    }
    for (const x of [x0, x1]) {
      content += L(x, y0 - off - len, x, y0 - off); // unten
      content += L(x, y1 + off, x, y1 + off + len); // oben
    }
    content += "Q\n";
  }

  const imgData = await deflate(cmyk);
  const iccData = icc ? await deflate(icc) : null;

  const objs = []; // [nr, parts[]]
  const ICC = 5;
  const cs = icc ? `[/ICCBased ${ICC} 0 R]` : "/DeviceCMYK";
  const intent = icc
    ? ` /OutputIntents [<< /Type /OutputIntent /S /GTS_PDFX /OutputConditionIdentifier (Custom) /Info ${pdfText(iccName || "CMYK")} /DestOutputProfile ${ICC} 0 R >>]`
    : "";
  objs.push([1, [`<< /Type /Catalog /Pages 2 0 R${intent} >>`]]);
  objs.push([2, ["<< /Type /Pages /Kids [3 0 R] /Count 1 >>"]]);
  objs.push([3, [`<< /Type /Page /Parent 2 0 R /MediaBox ${box(g.media)} /BleedBox ${box(g.bleedBox)} /TrimBox ${box(g.trim)} /Resources << /XObject << /Im0 4 0 R >> >> /Contents 6 0 R >>`]]);
  objs.push([4, [`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgData.length} >>\nstream\n`, imgData, "\nendstream"]]);
  if (icc) objs.push([ICC, [`<< /N 4 /Alternate /DeviceCMYK /Filter /FlateDecode /Length ${iccData.length} >>\nstream\n`, iccData, "\nendstream"]]);
  objs.push([6, [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`]]);
  objs.push([7, [`<< /Title ${pdfText(title || "CMYK-Export")} /Producer ${pdfText("CMYK-Export für Penpot (lcms2)")} /CreationDate (${pdfDate(date)}) >>`]]);
  objs.sort((a, b) => a[0] - b[0]);

  const parts = [];
  let pos = 0;
  const push = (p) => {
    const b = typeof p === "string" ? latin(p) : p;
    parts.push(b);
    pos += b.length;
  };
  push("%PDF-1.6\n");
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const size = Math.max(...objs.map((o) => o[0])) + 1;
  const offsets = new Array(size).fill(null);
  for (const [nr, body] of objs) {
    offsets[nr] = pos;
    push(`${nr} 0 obj\n`);
    for (const p of body) push(p);
    push("\nendobj\n");
  }
  const xref = pos;
  let x = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let i = 1; i < size; i++) {
    x += offsets[i] === null ? "0000000000 65535 f \n" : `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const idBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(idBytes);
  const id = Array.from(idBytes, hex2).join("");
  x += `trailer\n<< /Size ${size} /Root 1 0 R /Info 7 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  push(x);
  return new Blob(parts, { type: "application/pdf" });
}

// ---------- TIFF ----------

/**
 * Baut ein unkomprimiertes CMYK-TIFF (8 bit, PhotometricInterpretation 5, InkSet 1),
 * Little Endian, mit eingebettetem ICC-Profil (Tag 34675) und Aufloesung in dpi.
 */
export function buildTiff({ cmyk, width, height, dpi, icc, software = "CMYK-Export fuer Penpot" }) {
  if (cmyk.length !== width * height * 4) throw new Error(t("export.err.cmykSize"));
  const SHORT = 3, LONG = 4, RATIONAL = 5, ASCII = 2, UNDEFINED = 7;
  const rowBytes = width * 4;
  const rowsPerStrip = Math.max(1, Math.min(height, Math.floor(262144 / rowBytes)));
  const strips = Math.ceil(height / rowsPerStrip);
  const sw = latin(software + "\0");

  const entries = [
    [256, LONG, 1, width],
    [257, LONG, 1, height],
    [258, SHORT, 4, "bps"],
    [259, SHORT, 1, 1],
    [262, SHORT, 1, 5],
    [273, LONG, strips, "offsets"],
    [277, SHORT, 1, 4],
    [278, LONG, 1, rowsPerStrip],
    [279, LONG, strips, "counts"],
    [282, RATIONAL, 1, "xres"],
    [283, RATIONAL, 1, "yres"],
    [284, SHORT, 1, 1],
    [296, SHORT, 1, 2],
    [305, ASCII, sw.length, "sw"],
    [332, SHORT, 1, 1],
  ];
  if (icc) entries.push([34675, UNDEFINED, icc.length, "icc"]);

  const ifdSize = 2 + entries.length * 12 + 4;
  let p = 8 + ifdSize;
  const align = () => { p += p & 1; };
  const at = {};
  const reserve = (key, len) => { align(); at[key] = p; p += len; };
  reserve("bps", 8);
  reserve("xres", 8);
  reserve("yres", 8);
  if (sw.length > 4) reserve("sw", sw.length);
  if (strips > 1) { reserve("offsets", strips * 4); reserve("counts", strips * 4); }
  if (icc) reserve("icc", icc.length);
  align();
  const dataStart = p;

  const head = new Uint8Array(dataStart);
  const v = new DataView(head.buffer);
  head.set([0x49, 0x49, 42, 0]);
  v.setUint32(4, 8, true);
  v.setUint16(8, entries.length, true);
  const stripCount = (i) => Math.min(rowsPerStrip, height - i * rowsPerStrip) * rowBytes;

  entries.forEach(([tag, type, count, val], i) => {
    const e = 10 + i * 12;
    v.setUint16(e, tag, true);
    v.setUint16(e + 2, type, true);
    v.setUint32(e + 4, count, true);
    if (typeof val === "number") {
      if (type === SHORT) v.setUint16(e + 8, val, true);
      else v.setUint32(e + 8, val, true);
    } else if (val === "offsets" && strips === 1) v.setUint32(e + 8, dataStart, true);
    else if (val === "counts" && strips === 1) v.setUint32(e + 8, stripCount(0), true);
    else if (val === "sw" && sw.length <= 4) head.set(sw, e + 8);
    else v.setUint32(e + 8, at[val], true);
  });
  v.setUint32(10 + entries.length * 12, 0, true); // kein weiteres IFD

  for (let c = 0; c < 4; c++) v.setUint16(at.bps + c * 2, 8, true);
  for (const k of ["xres", "yres"]) { v.setUint32(at[k], Math.round(dpi * 100), true); v.setUint32(at[k] + 4, 100, true); }
  if (at.sw) head.set(sw, at.sw);
  if (strips > 1) {
    for (let i = 0; i < strips; i++) {
      v.setUint32(at.offsets + i * 4, dataStart + i * rowsPerStrip * rowBytes, true);
      v.setUint32(at.counts + i * 4, stripCount(i), true);
    }
  }
  if (icc) head.set(icc, at.icc);
  return new Blob([head, cmyk], { type: "image/tiff" });
}
