import { readFile, writeFile } from "node:fs/promises";
import JSZip from "jszip";
import {
  bodyParagraphs,
  bodyTables,
  findElements,
  findTopLevelElements,
  insideAny,
  rowCells,
  sliceSpan,
  spliceSpan,
  tableRows,
  type Span,
} from "./owpml-scan.js";

export interface MutationResult {
  total: number;
  perKey: Record<string, number>;
}

/**
 * Read a .hwpx file, apply text replacements inside `Contents/section*.xml`,
 * and write a new .hwpx. Operates on the raw OWPML XML, bypassing rhwp's
 * exportHwpx() (which currently does not preserve in-memory edits in 0.7.7).
 *
 * Limitations: a single hp:t text node holds the search target as a contiguous
 * substring. Splits across runs (e.g. "산업" in one <hp:t>, "AI" in the next)
 * are NOT joined and will not match. This mirrors hwpctl's text replace
 * semantics, which is acceptable for MCP-driven template fills.
 */
export async function mutateHwpxText(
  inputPath: string,
  outputPath: string,
  replacements: Record<string, string>
): Promise<MutationResult> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);

  const counts: Record<string, number> = {};
  let total = 0;

  // Mutate every XML carrying body content: section*.xml, header.xml (HF blocks),
  // and master pages. mimetype/content.hpf are excluded.
  const sectionFiles = Object.keys(zip.files).filter((n) =>
    /^Contents\/(section\d+|header)\.xml$/i.test(n)
  );

  for (const fname of sectionFiles) {
    const file = zip.files[fname];
    let xml = await file.async("string");
    for (const [key, value] of Object.entries(replacements)) {
      const escapedXml = xmlEscape(value);
      // Only replace inside <hp:t>...</hp:t> text nodes, to avoid touching
      // tag names or attribute values.
      const pattern = new RegExp(
        "(<hp:t(?:\\s[^>]*)?>)([^<]*)(" +
          escapeRegex(key) +
          ")([^<]*)(</hp:t>)",
        "g"
      );
      let didReplace = true;
      while (didReplace) {
        didReplace = false;
        xml = xml.replace(pattern, (_match, open, pre, _hit, post, close) => {
          counts[key] = (counts[key] ?? 0) + 1;
          total += 1;
          didReplace = true;
          return open + pre + escapedXml + post + close;
        });
        // Loop because a single node may contain multiple occurrences;
        // String.replace with /g consumes from current position, so one pass
        // catches all non-overlapping. Set didReplace=false after one pass.
        break;
      }
    }
    zip.file(fname, xml);
  }

  // mimetype must remain stored (uncompressed); JSZip preserves per-file
  // compression options if we re-set them.
  if (zip.files["mimetype"]) {
    const mt = await zip.files["mimetype"].async("string");
    zip.file("mimetype", mt, { compression: "STORE" });
  }

  const out = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  await writeFile(outputPath, out);

  for (const k of Object.keys(replacements)) {
    if (counts[k] === undefined) counts[k] = 0;
  }
  return { total, perKey: counts };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export interface ImageReplaceMap {
  /** Either "image1.bmp" (basename) or "BinData/image1.bmp" (full entry path).
   * Bytes from the new file fully replace the existing entry. */
  [target: string]: string; // value = path to source file on disk
}

export interface ImageReplaceResult {
  total: number;
  replaced: { entry: string; from: string; bytes: number }[];
  skipped: string[];
}

export async function replaceHwpxImages(
  inputPath: string,
  outputPath: string,
  replacements: ImageReplaceMap
): Promise<ImageReplaceResult> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);

  const entryNames = Object.keys(zip.files).filter((n) => n.startsWith("BinData/"));
  const result: ImageReplaceResult = { total: 0, replaced: [], skipped: [] };

  for (const [target, sourcePath] of Object.entries(replacements)) {
    const fullEntry = target.includes("/") ? target : `BinData/${target}`;
    const match = entryNames.find(
      (n) => n === fullEntry || n.endsWith("/" + target) || n === target
    );
    if (!match) {
      result.skipped.push(target);
      continue;
    }
    const newBytes = await readFile(sourcePath);
    zip.file(match, newBytes);
    result.replaced.push({ entry: match, from: sourcePath, bytes: newBytes.byteLength });
    result.total += 1;
  }

  if (zip.files["mimetype"]) {
    const mt = await zip.files["mimetype"].async("string");
    zip.file("mimetype", mt, { compression: "STORE" });
  }
  const out = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  await writeFile(outputPath, out);
  return result;
}

export async function listHwpxBinDataEntries(inputPath: string): Promise<string[]> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);
  return Object.keys(zip.files)
    .filter((n) => n.startsWith("BinData/"))
    .sort();
}

// ---------- Structured edits via XML clone-and-mutate ----------

async function loadSection(inputPath: string): Promise<{ zip: JSZip; sectionName: string; xml: string }> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);
  const sectionName = Object.keys(zip.files).find((n) => /^Contents\/section\d+\.xml$/i.test(n));
  if (!sectionName) throw new Error("No Contents/section*.xml found in .hwpx");
  const xml = await zip.files[sectionName].async("string");
  return { zip, sectionName, xml };
}

async function writeSection(zip: JSZip, sectionName: string, xml: string, outputPath: string): Promise<void> {
  zip.file(sectionName, xml);
  if (zip.files["mimetype"]) {
    const mt = await zip.files["mimetype"].async("string");
    zip.file("mimetype", mt, { compression: "STORE" });
  }
  const out = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  await writeFile(outputPath, out);
}

function freshId(): string {
  return String(Math.floor(Math.random() * 4_000_000_000));
}

// ---------- Paragraph / cell text helpers ----------

interface RunInfo {
  /** Span of the run inside the paragraph's inner XML. */
  span: Span;
  charPr: string;
  /** The run had direct <hp:t> children (text that belongs to this paragraph). */
  hadText: boolean;
  /** The run with its direct text removed, or null when nothing else is left. */
  rest: string | null;
}

/**
 * Split a paragraph body into its runs. A run's "direct" text is the <hp:t>
 * nodes that are not inside a nested <hp:subList> (table cell, header/footer,
 * text box, caption…); anything else in the run — section properties,
 * controls, tables, pictures — is an object that must be preserved.
 */
function analyzeRuns(inner: string): RunInfo[] {
  return findTopLevelElements(inner, "hp:run").map((span) => {
    const runXml = sliceSpan(inner, span);
    const open = runXml.match(/^<hp:run\b[^>]*?(\/?)>/);
    if (!open) throw new Error("Malformed <hp:run>");
    const charPr = open[0].match(/charPrIDRef="(\d+)"/)?.[1] ?? "0";
    if (open[1] === "/") return { span, charPr, hadText: false, rest: null };
    const body = runXml.slice(open[0].length, runXml.length - "</hp:run>".length);
    const nested = findTopLevelElements(body, "hp:subList");
    const texts = findElements(body, "hp:t").filter((t) => !insideAny(t.start, nested));
    let stripped = body;
    for (const t of [...texts].reverse()) stripped = spliceSpan(stripped, t, "");
    const rest = stripped.trim() === "" ? null : open[0] + stripped + "</hp:run>";
    return { span, charPr, hadText: texts.length > 0, rest };
  });
}

function splitParagraph(para: string): { open: string; inner: string } {
  const open = para.match(/^<hp:p\b[^>]*>/);
  if (!open || !para.endsWith("</hp:p>")) throw new Error("Malformed <hp:p>");
  return { open: open[0], inner: para.slice(open[0].length, para.length - "</hp:p>".length) };
}

const LINESEG_REGEX = /<hp:linesegarray\b[^>]*\/>|<hp:linesegarray\b[^>]*>[\s\S]*?<\/hp:linesegarray>/g;

/**
 * Replace a paragraph's own text with `text`, keeping everything else:
 * section properties (<hp:secPr>), header/footer and other controls, tables,
 * pictures, and the text inside them. The new text takes the place (and the
 * charPr) of the paragraph's first text run. The paragraph's own line-layout
 * cache (<hp:linesegarray>) is dropped so viewers re-flow it.
 */
export function replaceParagraphOwnText(para: string, text: string): string {
  const { open, inner } = splitParagraph(para);
  const runs = analyzeRuns(inner);
  const charPr =
    runs.find((r) => r.hadText)?.charPr ??
    runs.find((r) => r.rest === null)?.charPr ??
    runs[runs.length - 1]?.charPr ??
    "0";
  const newRun =
    text === ""
      ? `<hp:run charPrIDRef="${charPr}"/>`
      : `<hp:run charPrIDRef="${charPr}"><hp:t>${xmlEscape(text)}</hp:t></hp:run>`;

  let out = "";
  let cursor = 0;
  let inserted = false;
  for (const r of runs) {
    out += inner.slice(cursor, r.span.start).replace(LINESEG_REGEX, "");
    if (r.rest !== null) out += r.rest; // object run: keep it, minus its own text
    if (!inserted && (r.hadText || r.rest === null)) {
      out += newRun;
      inserted = true;
    }
    cursor = r.span.end;
  }
  if (!inserted) out += newRun;
  out += inner.slice(cursor).replace(LINESEG_REGEX, "");
  return open + out + "</hp:p>";
}

function paragraphHasObjects(para: string): boolean {
  return analyzeRuns(splitParagraph(para).inner).some((r) => r.rest !== null);
}

/**
 * Replace a table cell's text. The first paragraph receives `text`; further
 * paragraphs are removed when they hold only text, or keep their objects
 * (nested tables, pictures…) with their own text cleared.
 *
 * Works for empty cells too: Hancom writes an empty cell as a paragraph with a
 * bare `<hp:run charPrIDRef="N"/>` and no <hp:t> at all.
 */
function replaceCellText(cellXml: string, text: string): string {
  const sub = findTopLevelElements(cellXml, "hp:subList")[0];
  if (!sub) {
    // Not OWPML (cells always wrap their text in <hp:subList><hp:p>), but keep
    // the old behaviour for such input: replace the first text node.
    if (!/<hp:t>[^<]*<\/hp:t>/.test(cellXml)) throw new Error("Table cell has no <hp:subList>");
    return cellXml.replace(/<hp:t>[^<]*<\/hp:t>/, `<hp:t>${xmlEscape(text)}</hp:t>`);
  }
  const paras = findTopLevelElements(cellXml, "hp:p", sub.start, sub.end);
  if (paras.length === 0) throw new Error("Table cell has no paragraph");
  let out = cellXml;
  for (let i = paras.length - 1; i >= 0; i--) {
    const p = sliceSpan(cellXml, paras[i]);
    let replacement: string;
    if (i === 0) replacement = replaceParagraphOwnText(p, text);
    else replacement = paragraphHasObjects(p) ? replaceParagraphOwnText(p, "") : "";
    out = spliceSpan(out, paras[i], replacement);
  }
  return out;
}

function tableAt(xml: string, tableIndex: number): Span {
  const tables = bodyTables(xml);
  if (tableIndex < 0 || tableIndex >= tables.length) {
    throw new Error(`Table index out of range: ${tableIndex} (total ${tables.length})`);
  }
  return tables[tableIndex];
}

/** Clone a cell for a new row/column: new text, fresh ids, no stale layout cache. */
function cloneCell(cellXml: string, text: string): string {
  return replaceCellText(cellXml, text)
    .replace(/id="\d+"/g, () => `id="${freshId()}"`)
    .replace(LINESEG_REGEX, "");
}

// ---------- Paragraph edits ----------
// Paragraph indices count body paragraphs only (direct children of <hs:sec>),
// the same numbering rhwp uses. Paragraphs inside tables, headers/footers or
// text boxes are not counted; use the cell tools for table contents.

export async function appendHwpxParagraph(
  inputPath: string,
  outputPath: string,
  text: string
): Promise<{ inserted: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const paras = bodyParagraphs(xml);
  if (paras.length === 0) throw new Error("No <hp:p> paragraph found in section to clone");
  const last = sliceSpan(xml, paras[paras.length - 1]);
  // Extract <hp:p> attributes (paraPrIDRef, styleIDRef, etc.) — keep them,
  // but build a minimal body to avoid cloning embedded secPr/linesegarray/etc.
  const openTagMatch = last.match(/^<hp:p ([^>]*)>/);
  if (!openTagMatch) throw new Error("Could not parse <hp:p> opening tag");
  const attrs = openTagMatch[1].replace(/\s*id="\d+"\s*/, ` id="${freshId()}" `);
  // Find a charPrIDRef from any <hp:run ...> inside the cloned para; default 0.
  const charPrMatch = last.match(/<hp:run [^>]*charPrIDRef="(\d+)"/);
  const charPrId = charPrMatch ? charPrMatch[1] : "0";
  const newPara =
    `<hp:p ${attrs}>` +
    `<hp:run charPrIDRef="${charPrId}"><hp:t>${xmlEscape(text)}</hp:t></hp:run>` +
    `</hp:p>`;
  const newXml = xml.replace(/<\/hs:sec>\s*$/, newPara + "</hs:sec>");
  await writeSection(zip, sectionName, newXml, outputPath);
  return { inserted: 1 };
}

export async function deleteHwpxParagraph(
  inputPath: string,
  outputPath: string,
  index: number
): Promise<{ deleted: number; total: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const paras = bodyParagraphs(xml);
  if (index < 0 || index >= paras.length) {
    return { deleted: 0, total: paras.length };
  }
  const target = paras[index];
  if (/<hp:secPr\b/.test(sliceSpan(xml, target))) {
    throw new Error(
      `Paragraph ${index} holds the section properties (<hp:secPr>: page size, margins, header/footer); ` +
        "deleting it would break the document. Clear its text with set_hwp_paragraph_text instead."
    );
  }
  const newXml = spliceSpan(xml, target, "");
  await writeSection(zip, sectionName, newXml, outputPath);
  return { deleted: 1, total: paras.length };
}

// ---------- Table edits ----------
// Table indices follow read_hwp_tables: tables that are direct controls of body
// paragraphs, in document order. Rows/cells are those of the addressed table
// only — rows and cells of tables nested inside its cells are skipped.

export async function appendHwpxTableRow(
  inputPath: string,
  outputPath: string,
  tableIndex: number,
  cells: string[]
): Promise<{ inserted: number; tableCols: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const table = tableAt(xml, tableIndex);
  const rows = tableRows(xml, table);
  if (rows.length === 0) throw new Error("No <hp:tr> found in target table");
  const lastRow = rows[rows.length - 1];
  const lastTr = sliceSpan(xml, lastRow);
  const tcs = findTopLevelElements(lastTr, "hp:tc");
  const tableCols = tcs.length;
  // Clone the last row, putting the next cell text into each cell.
  let newTr = lastTr;
  for (let i = tcs.length - 1; i >= 0; i--) {
    newTr = spliceSpan(newTr, tcs[i], cloneCell(sliceSpan(lastTr, tcs[i]), cells[i] ?? ""));
  }
  newTr = newTr.replace(/^<hp:tr\b[^>]*>/, (open) => open.replace(/id="\d+"/g, () => `id="${freshId()}"`));
  const newXml = spliceSpan(xml, { start: lastRow.end, end: lastRow.end }, newTr);
  await writeSection(zip, sectionName, newXml, outputPath);
  return { inserted: 1, tableCols };
}

export async function deleteHwpxTableRow(
  inputPath: string,
  outputPath: string,
  tableIndex: number,
  rowIndex: number
): Promise<{ deleted: number; remaining: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const tables = bodyTables(xml);
  if (tableIndex < 0 || tableIndex >= tables.length) {
    return { deleted: 0, remaining: tables.length };
  }
  const rows = tableRows(xml, tables[tableIndex]);
  if (rowIndex < 0 || rowIndex >= rows.length) {
    return { deleted: 0, remaining: rows.length };
  }
  const newXml = spliceSpan(xml, rows[rowIndex], "");
  await writeSection(zip, sectionName, newXml, outputPath);
  return { deleted: 1, remaining: rows.length - 1 };
}

export async function setHwpxFieldValue(
  inputPath: string,
  outputPath: string,
  fieldName: string,
  value: string
): Promise<{ replaced: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  // OWPML field markers: <hp:fldBegin name="..." .../> ... text ... <hp:fldEnd .../>
  // Or as attribute on <hp:run>. Strategy: find each fldBegin/fldEnd pair where name matches,
  // then replace any <hp:t>...</hp:t> between them with new value (in the *first* such pair).
  // This is best-effort; full schema support comes in v0.3.
  const fldBeginRegex = new RegExp(
    `<hp:fldBegin[^/>]*name="${escapeRegex(fieldName)}"[^/>]*/?>`,
    "g"
  );
  const beginMatches = [...xml.matchAll(fldBeginRegex)];
  if (beginMatches.length === 0) {
    return { replaced: 0 };
  }
  // Take the first occurrence; find the next <hp:fldEnd .../> after it
  const begin = beginMatches[0];
  const startIdx = (begin.index ?? 0) + begin[0].length;
  const fldEndRegex = /<hp:fldEnd[^/>]*\/?>/g;
  fldEndRegex.lastIndex = startIdx;
  const endMatch = fldEndRegex.exec(xml);
  if (!endMatch) {
    return { replaced: 0 };
  }
  const before = xml.slice(0, startIdx);
  const between = xml.slice(startIdx, endMatch.index);
  const after = xml.slice(endMatch.index);
  const newBetween = between.replace(
    /<hp:t>[^<]*<\/hp:t>/g,
    `<hp:t>${xmlEscape(value)}</hp:t>`
  );
  const newXml = before + newBetween + after;
  await writeSection(zip, sectionName, newXml, outputPath);
  return { replaced: 1 };
}

export async function setHwpxParagraphText(
  inputPath: string,
  outputPath: string,
  index: number,
  text: string
): Promise<{ replaced: number; total: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const paras = bodyParagraphs(xml);
  if (index < 0 || index >= paras.length) {
    return { replaced: 0, total: paras.length };
  }
  // Only the paragraph's own text is replaced; section properties, controls,
  // tables and pictures anchored in it are kept.
  const target = paras[index];
  const newPara = replaceParagraphOwnText(sliceSpan(xml, target), text);
  const newXml = spliceSpan(xml, target, newPara);
  await writeSection(zip, sectionName, newXml, outputPath);
  return { replaced: 1, total: paras.length };
}

export async function setHwpxCellText(
  inputPath: string,
  outputPath: string,
  tableIndex: number,
  rowIndex: number,
  colIndex: number,
  text: string
): Promise<{ replaced: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const table = tableAt(xml, tableIndex);
  const rows = tableRows(xml, table);
  if (rowIndex < 0 || rowIndex >= rows.length) {
    throw new Error(`Row index out of range: ${rowIndex} (total ${rows.length})`);
  }
  const tcs = rowCells(xml, rows[rowIndex]);
  if (colIndex < 0 || colIndex >= tcs.length) {
    throw new Error(`Col index out of range: ${colIndex} (total ${tcs.length})`);
  }
  const cell = tcs[colIndex];
  const newXml = spliceSpan(xml, cell, replaceCellText(sliceSpan(xml, cell), text));
  await writeSection(zip, sectionName, newXml, outputPath);
  return { replaced: 1 };
}

export async function appendHwpxTableColumn(
  inputPath: string,
  outputPath: string,
  tableIndex: number,
  cellsTopToBottom: string[]
): Promise<{ inserted: number; rows: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const table = tableAt(xml, tableIndex);
  const rows = tableRows(xml, table);
  let newXml = xml;
  // Bottom-up, so the spans of earlier rows stay valid while splicing.
  for (let r = rows.length - 1; r >= 0; r--) {
    const tcs = rowCells(xml, rows[r]);
    if (tcs.length === 0) continue;
    const lastTc = tcs[tcs.length - 1];
    const newTc = cloneCell(sliceSpan(xml, lastTc), cellsTopToBottom[r] ?? "");
    newXml = spliceSpan(newXml, { start: lastTc.end, end: lastTc.end }, newTc);
  }
  await writeSection(zip, sectionName, newXml, outputPath);
  return { inserted: rows.length, rows: rows.length };
}

export async function deleteHwpxTableColumn(
  inputPath: string,
  outputPath: string,
  tableIndex: number,
  colIndex: number
): Promise<{ removed: number; rowsAffected: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const table = tableAt(xml, tableIndex);
  const rows = tableRows(xml, table);
  let newXml = xml;
  let affected = 0;
  for (let r = rows.length - 1; r >= 0; r--) {
    const tcs = rowCells(xml, rows[r]);
    if (colIndex < 0 || colIndex >= tcs.length) continue;
    newXml = spliceSpan(newXml, tcs[colIndex], "");
    affected++;
  }
  await writeSection(zip, sectionName, newXml, outputPath);
  return { removed: 1, rowsAffected: affected };
}

/** Pixel size of a PNG, JPEG, GIF or BMP, or null when it cannot be read. */
export function imagePixelSize(bytes: Uint8Array): { width: number; height: number } | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }; // PNG IHDR
  }
  if (b.length >= 10 && b.toString("latin1", 0, 3) === "GIF") {
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  if (b.length >= 26 && b.toString("latin1", 0, 2) === "BM") {
    return { width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the segments up to a start-of-frame marker (SOF0..SOF15 except DHT/JPG/DAC).
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/** HWP units per pixel at 96 dpi (7200 units per inch / 96). */
const HWPUNIT_PER_PX = 75;
const HWPUNIT_PER_MM = 7200 / 25.4;

/** Body text width of the section (paper width minus left/right margins and gutter). */
function bodyWidth(sectionXml: string): number | null {
  const pagePr = sectionXml.match(/<hp:pagePr\b[^>]*>/)?.[0];
  const margin = sectionXml.match(/<hp:margin\b[^>]*\/>/)?.[0];
  if (!pagePr || !margin) return null;
  const num = (tag: string, name: string) => Number(tag.match(new RegExp(`\\b${name}="(\\d+)"`))?.[1] ?? NaN);
  const landscape = /landscape="NARROWLY"/.test(pagePr);
  const paper = landscape ? num(pagePr, "height") : num(pagePr, "width");
  const w = paper - num(margin, "left") - num(margin, "right") - (num(margin, "gutter") || 0);
  return Number.isFinite(w) && w > 0 ? w : null;
}

/**
 * Insert a new image into an .hwpx by:
 *  1) adding the bytes as BinData/imageN.{ext}
 *  2) registering the entry in Contents/content.hpf manifest
 *  3) appending a new paragraph to section that contains an inline `<hp:pic>`
 *     referencing the new binary item
 *
 * The <hp:pic> follows the element layout Hancom itself writes (renderingInfo
 * matrices, <hc:img> before <hp:imgRect>, no empty caption): the previous,
 * shorter layout made Hancom Office quit while opening the file. The picture
 * keeps the image's aspect ratio: width is `widthMm` if given, else the
 * image's size at 96 dpi capped to the body text width.
 */
export async function insertHwpxImage(
  inputPath: string,
  outputPath: string,
  imageSourcePath: string,
  ext: "png" | "jpg" | "bmp" | "gif" = "png",
  widthMm?: number
): Promise<{ inserted: number; entry: string; itemId: string; width: number; height: number }> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);
  const imgBytes = await readFile(imageSourcePath);

  const existing = Object.keys(zip.files).filter((n) => n.startsWith("BinData/"));
  const manifest = zip.files["Contents/content.hpf"] ? await zip.files["Contents/content.hpf"].async("string") : "";
  let n = 1;
  while (
    existing.some((p) => /\/(image|img)(\d+)\./.exec(p)?.[2] === String(n)) ||
    manifest.includes(`id="image${n}"`)
  ) n++;
  const entry = `BinData/image${n}.${ext}`;
  const itemId = `image${n}`;
  zip.file(entry, imgBytes);

  const mimeMap: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    bmp: "image/bmp",
    gif: "image/gif",
  };
  const mime = mimeMap[ext];

  // Update manifest if present
  if (manifest) {
    const itemTag = `<opf:item id="${itemId}" href="${entry}" media-type="${mime}" isEmbeded="1"/>`;
    if (!manifest.includes(`href="${entry}"`)) {
      zip.file("Contents/content.hpf", manifest.replace(/<\/opf:manifest>/, `${itemTag}</opf:manifest>`));
    }
  }

  const sectionName = Object.keys(zip.files).find((s) => /^Contents\/section\d+\.xml$/i.test(s))!;
  const xml = await zip.files[sectionName].async("string");
  const paras = bodyParagraphs(xml);
  const last = sliceSpan(xml, paras[paras.length - 1]);
  const charPrId = last.match(/charPrIDRef="(\d+)"/)?.[1] ?? "0";
  const paraAttrs = (last.match(/^<hp:p ([^>]*)>/)?.[1] ?? "").replace(/\s*id="\d+"\s*/, ` id="${freshId()}" `);

  // Size: keep the aspect ratio of the source image.
  const px = imagePixelSize(imgBytes);
  const dimW = px ? px.width * HWPUNIT_PER_PX : 28350;
  const dimH = px ? px.height * HWPUNIT_PER_PX : 28350;
  const maxW = bodyWidth(xml) ?? 42520;
  const w = Math.round(widthMm ? widthMm * HWPUNIT_PER_MM : Math.min(dimW, maxW));
  const h = Math.round((w * dimH) / dimW);
  const zOrder = Math.max(-1, ...[...xml.matchAll(/\bzOrder="(\d+)"/g)].map((m) => Number(m[1]))) + 1;

  const pic =
    `<hp:pic id="${freshId()}" zOrder="${zOrder}" numberingType="PICTURE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${freshId()}" reverse="0">` +
    `<hp:offset x="0" y="0"/>` +
    `<hp:orgSz width="${w}" height="${h}"/>` +
    `<hp:curSz width="${w}" height="${h}"/>` +
    `<hp:flip horizontal="0" vertical="0"/>` +
    `<hp:rotationInfo angle="0" centerX="${Math.round(w / 2)}" centerY="${Math.round(h / 2)}" rotateimage="1"/>` +
    `<hp:renderingInfo>` +
    `<hc:transMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>` +
    `<hc:scaMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>` +
    `<hc:rotMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>` +
    `</hp:renderingInfo>` +
    `<hc:img binaryItemIDRef="${itemId}" bright="0" contrast="0" effect="REAL_PIC" alpha="0"/>` +
    `<hp:imgRect><hc:pt0 x="0" y="0"/><hc:pt1 x="${w}" y="0"/><hc:pt2 x="${w}" y="${h}"/><hc:pt3 x="0" y="${h}"/></hp:imgRect>` +
    `<hp:imgClip left="0" right="${dimW}" top="0" bottom="${dimH}"/>` +
    `<hp:inMargin left="0" right="0" top="0" bottom="0"/>` +
    `<hp:imgDim dimwidth="${dimW}" dimheight="${dimH}"/>` +
    `<hp:effects/>` +
    `<hp:sz width="${w}" widthRelTo="ABSOLUTE" height="${h}" heightRelTo="ABSOLUTE" protect="0"/>` +
    `<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="PARA" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>` +
    `<hp:outMargin left="0" right="0" top="0" bottom="0"/>` +
    `</hp:pic>`;
  const newPara =
    `<hp:p ${paraAttrs}>` +
    `<hp:run charPrIDRef="${charPrId}">${pic}</hp:run>` +
    `</hp:p>`;
  const newXml = xml.replace(/<\/hs:sec>\s*$/, newPara + "</hs:sec>");
  zip.file(sectionName, newXml);
  await saveZip(zip, outputPath);
  return { inserted: 1, entry, itemId, width: w, height: h };
}

/**
 * Apply a charPr-style change to a text occurrence. Strategy:
 *  1) Find the first <hp:run charPrIDRef="…"> whose <hp:t> contains TARGET.
 *  2) Clone *that run's* charPr in Contents/header.xml (so its font, size and
 *     colour are kept), change only the requested properties, and append the
 *     clone as a new <hh:charPr id="N"> at the end of <hh:charProperties>,
 *     keeping itemCnt in sync.
 *  3) Point the run at charPr N.
 *
 * Returns the number of runs retargeted (0 or 1). The whole run is restyled,
 * not just the matched substring.
 */
export interface TextStyle {
  color?: string;          // 6-digit hex e.g. "FF0000"
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  fontSize?: number;       // HWP units; 1300 ≈ 13pt
}

export interface ParaStyle {
  /** "LEFT" | "CENTER" | "RIGHT" | "JUSTIFY" | "DISTRIBUTE" */
  align?: string;
  /** First-line indent in HWP units (positive = indent, negative = hanging) */
  indent?: number;
  /** Line spacing percentage (e.g. 160 means 160%) */
  lineSpacing?: number;
}

// ---------- header.xml style lists (<hh:charProperties>, <hh:paraProperties>) ----------

function styleIdOf(item: string): string | undefined {
  return item.match(/^<[^>]*?\bid="(\d+)"/)?.[1];
}

interface StyleList {
  items: string[];
  /** Offset right after the last item: where a new item is appended. */
  insertAt: number;
  /** The list element (<hh:charProperties> / <hh:paraProperties>), if any. */
  list?: Span;
}

/**
 * Locate a style list in header.xml. OWPML uses <hh:charProperties> and
 * <hh:paraProperties> (with an itemCnt attribute); other list names are
 * accepted for hand-built files, and a header without a list element falls
 * back to its bare items.
 */
function styleList(header: string, listTags: string[], itemTag: string): StyleList {
  for (const tag of listTags) {
    const list = findTopLevelElements(header, tag)[0];
    if (!list) continue;
    const spans = findTopLevelElements(header, itemTag, list.start, list.end);
    if (spans.length === 0) continue;
    return {
      items: spans.map((sp) => sliceSpan(header, sp)),
      insertAt: spans[spans.length - 1].end,
      list,
    };
  }
  const spans = findTopLevelElements(header, itemTag);
  if (spans.length === 0) throw new Error(`No <${itemTag}> found in header.xml`);
  return { items: spans.map((sp) => sliceSpan(header, sp)), insertAt: spans[spans.length - 1].end };
}

/**
 * Append `item` after the last item of the list and keep the list's itemCnt
 * in sync. Appending (rather than inserting after id 0) keeps the list in id
 * order.
 */
function appendStyle(header: string, sl: StyleList, item: string): string {
  let out = header.slice(0, sl.insertAt) + item + header.slice(sl.insertAt);
  if (sl.list) {
    const open = out.slice(sl.list.start).match(/^<[^>]*>/)![0];
    const counted = open.replace(/(\bitemCnt=")\d+(")/, `$1${sl.items.length + 1}$2`);
    out = out.slice(0, sl.list.start) + counted + out.slice(sl.list.start + open.length);
  }
  return out;
}

/** <x a="1"/> → <x a="1"></x>, so children can be added. */
function expandSelfClosing(item: string): string {
  const m = item.match(/^<([\w:]+)\b([^>]*?)\/>$/);
  return m ? `<${m[1]}${m[2]}></${m[1]}>` : item;
}

function setOpenTagAttr(xml: string, name: string, value: string): string {
  const open = xml.match(/^<[^>]*>/)![0];
  const re = new RegExp(`\\s${name}="[^"]*"`);
  const newOpen = re.test(open)
    ? open.replace(re, ` ${name}="${value}"`)
    : open.replace(/^(<[\w:]+)/, `$1 ${name}="${value}"`);
  return newOpen + xml.slice(open.length);
}

function dropOpenTagAttr(xml: string, name: string): string {
  const open = xml.match(/^<[^>]*>/)![0];
  return open.replace(new RegExp(`\\s${name}="[^"]*"`, "g"), "") + xml.slice(open.length);
}

/** Insert `el` right after the first element matching one of `anchors`, else before `fallbackBefore`. */
function insertAfterFirst(xml: string, anchors: RegExp[], el: string, fallbackBefore: RegExp): string {
  for (const a of anchors) {
    const m = a.exec(xml);
    if (m) return xml.slice(0, m.index + m[0].length) + el + xml.slice(m.index + m[0].length);
  }
  const at = xml.search(fallbackBefore);
  return at >= 0 ? xml.slice(0, at) + el + xml.slice(at) : xml;
}

// OWPML <hh:charPr> children, in schema order:
//   fontRef, ratio, spacing, relSz, offset, italic, bold, underline, strikeout,
//   outline, shadow, emboss, engrave, supscript, subscript
// Bold and italic are empty child elements (<hh:bold/>, <hh:italic/>), not attributes.
function setCharFlag(charPr: string, flag: "bold" | "italic", on: boolean): string {
  const x = charPr.replace(new RegExp(`<hh:${flag}\\b[^>]*/>`, "g"), "");
  if (!on) return x;
  const anchors =
    flag === "bold" ? [/<hh:italic\b[^>]*\/>/, /<hh:offset\b[^>]*\/>/] : [/<hh:offset\b[^>]*\/>/];
  return insertAfterFirst(x, anchors, `<hh:${flag}/>`, /<hh:underline\b|<\/hh:charPr>/);
}

function setUnderline(charPr: string, on: boolean): string {
  const type = on ? "BOTTOM" : "NONE";
  if (/<hh:underline\b/.test(charPr)) {
    return charPr.replace(/(<hh:underline\b[^>]*?\btype=")[^"]*(")/, `$1${type}$2`);
  }
  if (!on) return charPr;
  return insertAfterFirst(
    charPr,
    [/<hh:bold\b[^>]*\/>/, /<hh:italic\b[^>]*\/>/, /<hh:offset\b[^>]*\/>/],
    `<hh:underline type="BOTTOM" shape="SOLID" color="#000000"/>`,
    /<\/hh:charPr>/
  );
}

function restyleCharPr(base: string, newId: string, style: TextStyle): string {
  let x = setOpenTagAttr(base, "id", newId);
  // OWPML has no bold/italic attributes; drop any an older hwp-mcp wrote.
  x = dropOpenTagAttr(dropOpenTagAttr(x, "bold"), "italic");
  if (style.color) x = setOpenTagAttr(x, "textColor", `#${style.color.toUpperCase()}`);
  if (style.fontSize) x = setOpenTagAttr(x, "height", String(Math.round(style.fontSize)));
  if (style.italic !== undefined) x = setCharFlag(x, "italic", style.italic);
  if (style.bold !== undefined) x = setCharFlag(x, "bold", style.bold);
  if (style.underline !== undefined) x = setUnderline(x, style.underline);
  return x;
}

// Hancom writes each paragraph margin twice, under <hp:switch>: the
// <hp:case hp:required-namespace="…/HwpUnitChar"> branch holds the value in
// HWP units (what Hancom shows: intent 1000 → 10pt), and <hp:default> holds
// twice that number for readers without that namespace (e.g. -744 vs -1488).
// Keep both branches consistent. Files without the switch (rhwp writes
// <hh:intent unit=… value=…> directly) get the value as is.
function setParaMargin(paraPr: string, child: string, value: number): string {
  const set = (block: string, v: number) =>
    block.replace(new RegExp(`(<h[ch]:${child}\\b[^>]*?\\bvalue=")-?\\d+(")`, "g"), `$1${v}$2`);
  if (!/<hp:switch\b/.test(paraPr)) return set(paraPr, value);
  return paraPr
    .replace(/<hp:case\b[^>]*>[\s\S]*?<\/hp:case>/g, (b) =>
      set(b, /HwpUnitChar/.test(b.match(/^<hp:case\b[^>]*>/)![0]) ? value : value * 2)
    )
    .replace(/<hp:default>[\s\S]*?<\/hp:default>/g, (b) => set(b, value * 2));
}

function restyleParaPr(base: string, newId: string, style: ParaStyle): string {
  let x = setOpenTagAttr(base, "id", newId);
  // OWPML has no align/indent attributes on <hh:paraPr>; drop any an older hwp-mcp wrote.
  x = dropOpenTagAttr(dropOpenTagAttr(x, "align"), "indent");
  if (style.align) {
    x = /<hh:align\b/.test(x)
      ? x.replace(/(<hh:align\b[^>]*?\bhorizontal=")[^"]*(")/, `$1${style.align}$2`)
      : x.replace(/^(<hh:paraPr\b[^>]*>)/, `$1<hh:align horizontal="${style.align}" vertical="BASELINE"/>`);
  }
  if (style.indent !== undefined) x = setParaMargin(x, "intent", Math.round(style.indent));
  if (style.lineSpacing !== undefined) {
    const v = Math.round(style.lineSpacing);
    x = x.replace(/<hh:lineSpacing\b[^>]*\/>/g, (el) =>
      el.replace(/\btype="[^"]*"/, 'type="PERCENT"').replace(/\bvalue="[^"]*"/, `value="${v}"`)
    );
  }
  return x;
}

async function saveZip(zip: JSZip, outputPath: string): Promise<void> {
  if (zip.files["mimetype"]) {
    const mt = await zip.files["mimetype"].async("string");
    zip.file("mimetype", mt, { compression: "STORE" });
  }
  const out = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  await writeFile(outputPath, out);
}

/**
 * Apply paragraph formatting to the Nth body paragraph: clone the paragraph's
 * current paraPr (so its spacing, margins and other settings are kept), change
 * align / indent (<hc:intent>) / line spacing (<hh:lineSpacing>), append it to
 * <hh:paraProperties> with itemCnt updated, and retarget the paragraph.
 */
export async function applyHwpxParaStyle(
  inputPath: string,
  outputPath: string,
  paragraphIndex: number,
  style: ParaStyle
): Promise<{ retargeted: number; paraPrId: string }> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);
  const headerName = Object.keys(zip.files).find((n) => /^Contents\/header\.xml$/i.test(n));
  if (!headerName) throw new Error("Contents/header.xml missing — cannot edit paraPr");
  const sectionName = Object.keys(zip.files).find((n) => /^Contents\/section\d+\.xml$/i.test(n));
  if (!sectionName) throw new Error("No Contents/section*.xml found in .hwpx");
  let header = await zip.files[headerName].async("string");
  const xml = await zip.files[sectionName].async("string");

  const paras = bodyParagraphs(xml);
  if (paragraphIndex < 0 || paragraphIndex >= paras.length) {
    return { retargeted: 0, paraPrId: "" };
  }
  const target = paras[paragraphIndex];
  const targetXml = sliceSpan(xml, target);
  const baseId = targetXml.match(/^<hp:p\b[^>]*?\bparaPrIDRef="(\d+)"/)?.[1] ?? "0";

  const sl = styleList(header, ["hh:paraProperties", "hh:paraPrList"], "hh:paraPr");
  const base = expandSelfClosing(sl.items.find((it) => styleIdOf(it) === baseId) ?? sl.items[0]);
  const newId = String(Math.max(...sl.items.map((it) => Number(styleIdOf(it) ?? 0))) + 1);
  header = appendStyle(header, sl, restyleParaPr(base, newId, style));
  zip.file(headerName, header);

  const retargeted = targetXml.replace(
    /^(<hp:p\b[^>]*?\bparaPrIDRef=")\d+(")/,
    `$1${newId}$2`
  );
  zip.file(sectionName, spliceSpan(xml, target, retargeted));
  await saveZip(zip, outputPath);
  return { retargeted: 1, paraPrId: newId };
}

/**
 * Insert a real OWPML table into the document by appending a paragraph that
 * contains a <hp:tbl> with the given headers and body rows. Each cell wraps
 * the text in a single <hp:p>/<hp:run>.
 */
export async function insertHwpxTable(
  inputPath: string,
  outputPath: string,
  headers: string[],
  rows: string[][]
): Promise<{ inserted: number; rows: number; cols: number }> {
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const paras = bodyParagraphs(xml);
  const last = paras.length > 0 ? sliceSpan(xml, paras[paras.length - 1]) : "";
  const charPrId = last.match(/charPrIDRef="(\d+)"/)?.[1] ?? "0";
  const paraAttrs = (last.match(/^<hp:p ([^>]*)>/)?.[1] ?? "").replace(/\s*id="\d+"\s*/, ` id="${freshId()}" `);

  const cols = headers.length;
  const totalRows = rows.length + 1;
  const allRows: string[][] = [headers, ...rows];

  function cellXml(text: string): string {
    return (
      "<hp:tc>" +
      `<hp:subList id="${freshId()}" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="TOP" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">` +
      `<hp:p id="${freshId()}" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">` +
      `<hp:run charPrIDRef="${charPrId}"><hp:t>${xmlEscape(text)}</hp:t></hp:run>` +
      "</hp:p>" +
      "</hp:subList>" +
      "</hp:tc>"
    );
  }
  function rowXml(cells: string[]): string {
    return "<hp:tr>" + cells.map((c) => cellXml(c ?? "")).join("") + "</hp:tr>";
  }

  const tblXml =
    `<hp:tbl id="${freshId()}" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="1" rowCnt="${totalRows}" colCnt="${cols}" cellSpacing="0" borderFillIDRef="2" noAdjust="0">` +
    `<hp:sz width="${40000}" widthRelTo="ABSOLUTE" height="${5000 * totalRows}" heightRelTo="ABSOLUTE" protect="0"/>` +
    `<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="PARA" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>` +
    `<hp:outMargin left="0" right="0" top="0" bottom="0"/>` +
    `<hp:inMargin left="510" right="510" top="141" bottom="141"/>` +
    allRows.map(rowXml).join("") +
    "</hp:tbl>";

  const newPara =
    `<hp:p ${paraAttrs}>` +
    `<hp:run charPrIDRef="${charPrId}">${tblXml}</hp:run>` +
    "</hp:p>";
  const newXml = xml.replace(/<\/hs:sec>\s*$/, newPara + "</hs:sec>");
  await writeSection(zip, sectionName, newXml, outputPath);
  return { inserted: 1, rows: totalRows, cols };
}

/**
 * Merge cells vertically (across rows) inside a single column.
 * Sets rowSpan on the first cell and removes absorbed cells from each
 * subsequent row. Assumes no prior merges.
 */
export async function mergeHwpxCellsVertical(
  inputPath: string,
  outputPath: string,
  tableIndex: number,
  rowStart: number,
  rowCount: number,
  colIndex: number
): Promise<{ merged: number }> {
  if (rowCount < 2) throw new Error("rowCount must be >= 2");
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const table = tableAt(xml, tableIndex);
  const trs = tableRows(xml, table);
  if (rowStart < 0 || rowStart + rowCount > trs.length) {
    throw new Error(`Row merge range out of bounds: ${rowStart}..${rowStart + rowCount - 1}`);
  }
  const firstTcs = rowCells(xml, trs[rowStart]);
  if (colIndex < 0 || colIndex >= firstTcs.length) {
    throw new Error(`Col index out of bounds: ${colIndex}`);
  }
  let newXml = xml;
  // Subsequent rows (bottom-up, so earlier spans stay valid): remove the cell at colIndex
  for (let i = rowCount - 1; i >= 1; i--) {
    const tcs = rowCells(xml, trs[rowStart + i]);
    if (colIndex < tcs.length) newXml = spliceSpan(newXml, tcs[colIndex], "");
  }
  // First row: set rowSpan on the cell at colIndex
  const firstTc = sliceSpan(xml, firstTcs[colIndex]);
  let mergedFirst: string;
  if (/^<hp:tc\b[^>]*rowSpan="\d+"/.test(firstTc)) {
    mergedFirst = firstTc.replace(/rowSpan="\d+"/, `rowSpan="${rowCount}"`);
  } else if (/^<hp:tc\s/.test(firstTc)) {
    mergedFirst = firstTc.replace(/^<hp:tc /, `<hp:tc rowSpan="${rowCount}" `);
  } else {
    mergedFirst = firstTc.replace(/^<hp:tc>/, `<hp:tc rowSpan="${rowCount}">`);
  }
  newXml = spliceSpan(newXml, firstTcs[colIndex], mergedFirst);
  await writeSection(zip, sectionName, newXml, outputPath);
  return { merged: rowCount };
}

/**
 * Merge cells horizontally inside a row by setting colSpan on the first cell
 * and removing the absorbed cells. Best-effort: assumes the table has no prior
 * merges in that row.
 */
export async function mergeHwpxCellsHorizontal(
  inputPath: string,
  outputPath: string,
  tableIndex: number,
  rowIndex: number,
  colStart: number,
  colCount: number
): Promise<{ merged: number }> {
  if (colCount < 2) throw new Error("colCount must be >= 2");
  const { zip, sectionName, xml } = await loadSection(inputPath);
  const table = tableAt(xml, tableIndex);
  const trs = tableRows(xml, table);
  if (rowIndex < 0 || rowIndex >= trs.length) {
    throw new Error(`Row index out of range: ${rowIndex}`);
  }
  const tcs = rowCells(xml, trs[rowIndex]);
  if (colStart < 0 || colStart + colCount > tcs.length) {
    throw new Error(`Column merge range out of bounds: ${colStart}..${colStart + colCount - 1}`);
  }
  let newXml = xml;
  for (let i = colCount - 1; i >= 1; i--) newXml = spliceSpan(newXml, tcs[colStart + i], "");
  const firstTc = sliceSpan(xml, tcs[colStart]);
  // Add or update colSpan on the first <hp:tc>
  let mergedFirst: string;
  if (/^<hp:tc\b[^>]*colSpan="\d+"/.test(firstTc)) {
    mergedFirst = firstTc.replace(/colSpan="\d+"/, `colSpan="${colCount}"`);
  } else if (/^<hp:tc\s/.test(firstTc)) {
    mergedFirst = firstTc.replace(/^<hp:tc /, `<hp:tc colSpan="${colCount}" `);
  } else {
    mergedFirst = firstTc.replace(/^<hp:tc>/, `<hp:tc colSpan="${colCount}">`);
  }
  newXml = spliceSpan(newXml, tcs[colStart], mergedFirst);
  await writeSection(zip, sectionName, newXml, outputPath);
  return { merged: colCount };
}

export async function applyHwpxTextStyle(
  inputPath: string,
  outputPath: string,
  targetText: string,
  style: TextStyle
): Promise<{ retargeted: number; charPrId: string }> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);
  const headerName = Object.keys(zip.files).find((n) => /^Contents\/header\.xml$/i.test(n));
  if (!headerName) throw new Error("Contents/header.xml missing — cannot edit charPr");
  const sectionName = Object.keys(zip.files).find((n) => /^Contents\/section\d+\.xml$/i.test(n));
  if (!sectionName) throw new Error("No Contents/section*.xml found in .hwpx");
  let header = await zip.files[headerName].async("string");
  const xml = await zip.files[sectionName].async("string");

  // 1) The first run carrying targetText, matched as it appears in the XML
  //    (so "R&D" is looked up as "R&amp;D").
  const runRegex = new RegExp(
    `<hp:run charPrIDRef="(\\d+)"(>[^<]*<hp:t>[^<]*${escapeRegex(
      xmlEscape(targetText)
    )}[^<]*</hp:t>)`
  );
  const hit = runRegex.exec(xml);
  if (!hit) return { retargeted: 0, charPrId: "" };

  // 2) Clone that run's charPr with the requested changes, appended to the list.
  const sl = styleList(header, ["hh:charProperties", "hh:charPrList"], "hh:charPr");
  const base = expandSelfClosing(sl.items.find((it) => styleIdOf(it) === hit[1]) ?? sl.items[0]);
  const newId = String(Math.max(...sl.items.map((it) => Number(styleIdOf(it) ?? 0))) + 1);
  header = appendStyle(header, sl, restyleCharPr(base, newId, style));
  zip.file(headerName, header);

  // 3) Retarget the run.
  const newXml =
    xml.slice(0, hit.index) +
    `<hp:run charPrIDRef="${newId}"${hit[2]}` +
    xml.slice(hit.index + hit[0].length);
  zip.file(sectionName, newXml);
  await saveZip(zip, outputPath);
  return { retargeted: 1, charPrId: newId };
}

export async function deleteHwpxImage(
  inputPath: string,
  outputPath: string,
  target: string
): Promise<{ deleted: string | null }> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);
  const fullEntry = target.includes("/") ? target : `BinData/${target}`;
  const entryNames = Object.keys(zip.files).filter((n) => n.startsWith("BinData/"));
  const match = entryNames.find(
    (n) => n === fullEntry || n.endsWith("/" + target) || n === target
  );
  if (!match) {
    if (zip.files["mimetype"]) {
      const mt = await zip.files["mimetype"].async("string");
      zip.file("mimetype", mt, { compression: "STORE" });
    }
    const out = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    await writeFile(outputPath, out);
    return { deleted: null };
  }
  zip.remove(match);
  if (zip.files["mimetype"]) {
    const mt = await zip.files["mimetype"].async("string");
    zip.file("mimetype", mt, { compression: "STORE" });
  }
  const out = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  await writeFile(outputPath, out);
  return { deleted: match };
}
