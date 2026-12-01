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

/**
 * Insert a new image into an .hwpx by:
 *  1) adding the bytes as BinData/imgN.{ext}
 *  2) registering the entry in Contents/content.hpf manifest
 *  3) appending a new paragraph to section that contains an inline `<hp:pic>`
 *     referencing the new binary item
 */
export async function insertHwpxImage(
  inputPath: string,
  outputPath: string,
  imageSourcePath: string,
  ext: "png" | "jpg" | "bmp" | "gif" = "png"
): Promise<{ inserted: number; entry: string; itemId: string }> {
  const bytes = await readFile(inputPath);
  const zip = await JSZip.loadAsync(bytes);
  const imgBytes = await readFile(imageSourcePath);

  const existing = Object.keys(zip.files).filter((n) => n.startsWith("BinData/"));
  let n = 1;
  while (existing.some((p) => p.endsWith(`/image${n}.${ext}`) || p.endsWith(`/img${n}.${ext}`))) n++;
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
  const hpfFile = zip.files["Contents/content.hpf"];
  if (hpfFile) {
    let hpf = await hpfFile.async("string");
    const itemTag = `<opf:item id="${itemId}" href="${entry}" media-type="${mime}" isEmbeded="1"/>`;
    if (!hpf.includes(`href="${entry}"`)) {
      hpf = hpf.replace(/<\/opf:manifest>/, `${itemTag}</opf:manifest>`);
      zip.file("Contents/content.hpf", hpf);
    }
  }

  // Build a paragraph that contains a minimal <hp:pic> referencing the new item.
  // Use 100x100 mm (about 28350x28350 hwpunit, 1mm = 283.5).
  const sectionName = Object.keys(zip.files).find((s) => /^Contents\/section\d+\.xml$/i.test(s))!;
  const xml = await zip.files[sectionName].async("string");
  const paras = bodyParagraphs(xml);
  const last = sliceSpan(xml, paras[paras.length - 1]);
  const charPrId = last.match(/charPrIDRef="(\d+)"/)?.[1] ?? "0";
  const paraAttrs = (last.match(/^<hp:p ([^>]*)>/)?.[1] ?? "").replace(/\s*id="\d+"\s*/, ` id="${freshId()}" `);
  const w = 28350, h = 28350; // ~100mm × 100mm
  const pic =
    `<hp:pic id="${freshId()}" zOrder="0" numberingType="PICTURE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${freshId()}" reverse="0">` +
    `<hp:offset x="0" y="0"/>` +
    `<hp:orgSz width="${w}" height="${h}"/>` +
    `<hp:curSz width="${w}" height="${h}"/>` +
    `<hp:flip horizontal="0" vertical="0"/>` +
    `<hp:rotationInfo angle="0" centerX="0" centerY="0" rotateimage="1"/>` +
    `<hp:imgRect><hc:pt0 x="0" y="0"/><hc:pt1 x="${w}" y="0"/><hc:pt2 x="${w}" y="${h}"/><hc:pt3 x="0" y="${h}"/></hp:imgRect>` +
    `<hp:imgClip left="0" right="${w}" top="0" bottom="${h}"/>` +
    `<hp:inMargin left="0" right="0" top="0" bottom="0"/>` +
    `<hp:imgDim dimwidth="${w}" dimheight="${h}"/>` +
    `<hc:img binaryItemIDRef="${itemId}" bright="0" contrast="0" effect="REAL_PIC" alpha="0"/>` +
    `<hp:effects/>` +
    `<hp:sz width="${w}" widthRelTo="ABSOLUTE" height="${h}" heightRelTo="ABSOLUTE" protect="0"/>` +
    `<hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="PARA" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>` +
    `<hp:outMargin left="0" right="0" top="0" bottom="0"/>` +
    `<hp:caption side="LEFT" fullSz="0" width="0" gap="0" lastWidth="${w}"/>` +
    `</hp:pic>`;
  const newPara =
    `<hp:p ${paraAttrs}>` +
    `<hp:run charPrIDRef="${charPrId}">${pic}</hp:run>` +
    `</hp:p>`;
  const newXml = xml.replace(/<\/hs:sec>\s*$/, newPara + "</hs:sec>");
  zip.file(sectionName, newXml);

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
  return { inserted: 1, entry, itemId };
}

/**
 * Apply a charPr-style change to a text occurrence. Strategy:
 *  1) Inspect Contents/header.xml to count existing charPr definitions.
 *  2) Append a new <hh:charPr id="N">…</hh:charPr> with the desired props
 *     (color, bold, italic, fontSize) as a copy of charPr id=0 mutated.
 *  3) Replace the first <hp:run charPrIDRef="…"><hp:t>TARGET</hp:t></hp:run>
 *     with <hp:run charPrIDRef="N"><hp:t>TARGET</hp:t></hp:run>.
 *
 * Returns the number of runs successfully retargeted (0 or 1) — best-effort
 * since OWPML charPr structure varies.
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
  let header = await zip.files[headerName].async("string");

  const paraPrRegex = /<hh:paraPr [^>]*>[\s\S]*?<\/hh:paraPr>|<hh:paraPr [^/]*\/>/g;
  const all = [...header.matchAll(paraPrRegex)];
  if (all.length === 0) throw new Error("No <hh:paraPr> found in header.xml");
  const baseParaPr = all[0][0];
  const baseId = baseParaPr.match(/id="(\d+)"/)?.[1] ?? "0";
  const maxId = Math.max(...all.map((m) => Number(m[0].match(/id="(\d+)"/)?.[1] ?? 0)));
  const newId = String(maxId + 1);

  // Mutate
  let mutated = baseParaPr.replace(/id="\d+"/, `id="${newId}"`);
  if (style.align) {
    if (/<hh:align [^>]*\/>/.test(mutated)) {
      mutated = mutated.replace(
        /<hh:align [^>]*\/>/,
        `<hh:align horizontal="${style.align}" vertical="BASELINE"/>`
      );
    } else if (/horizontal="[^"]*"/.test(mutated)) {
      mutated = mutated.replace(/horizontal="[^"]*"/, `horizontal="${style.align}"`);
    } else {
      // Inject as attribute on the paraPr
      mutated = mutated.replace(
        /<hh:paraPr /,
        `<hh:paraPr align="${style.align}" `
      );
    }
  }
  if (style.indent !== undefined) {
    if (/indent="[^"]*"/.test(mutated)) {
      mutated = mutated.replace(/indent="[^"]*"/, `indent="${style.indent}"`);
    } else {
      mutated = mutated.replace(/<hh:paraPr /, `<hh:paraPr indent="${style.indent}" `);
    }
  }

  const newHeader = header.replace(baseParaPr, baseParaPr + mutated);
  zip.file(headerName, newHeader);

  // Retarget the Nth paragraph
  const sectionName = Object.keys(zip.files).find((n) => /^Contents\/section\d+\.xml$/i.test(n))!;
  const xml = await zip.files[sectionName].async("string");
  const paras = bodyParagraphs(xml);
  if (paragraphIndex < 0 || paragraphIndex >= paras.length) {
    return { retargeted: 0, paraPrId: newId };
  }
  const target = paras[paragraphIndex];
  const retargeted = sliceSpan(xml, target).replace(/paraPrIDRef="\d+"/, `paraPrIDRef="${newId}"`);
  const newXml = spliceSpan(xml, target, retargeted);
  zip.file(sectionName, newXml);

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
  let header = await zip.files[headerName].async("string");

  // Find the existing <hh:charPrList> ... </hh:charPrList> if present, else the
  // last <hh:charPr id="..."> element block.
  const listMatch = /<hh:charPrList>([\s\S]*?)<\/hh:charPrList>/.exec(header);
  const charPrRegex = /<hh:charPr [^>]*>[\s\S]*?<\/hh:charPr>/g;
  const list = listMatch ? listMatch[1] : header;
  const all = [...list.matchAll(charPrRegex)];
  if (all.length === 0) throw new Error("No <hh:charPr> found in header.xml");
  const baseCharPr = all[0][0];
  const baseId = baseCharPr.match(/id="(\d+)"/)?.[1] ?? "0";
  const maxId = Math.max(
    ...all.map((m) => Number(m[0].match(/id="(\d+)"/)?.[1] ?? 0))
  );
  const newId = String(maxId + 1);

  // Mutate baseCharPr to a new charPr with the requested style
  let mutated = baseCharPr.replace(/id="\d+"/, `id="${newId}"`);
  if (style.color) {
    if (/<hc:color [^>]*>/.test(mutated)) {
      mutated = mutated.replace(/<hc:color [^>]*\/>/, `<hc:color val="#${style.color}"/>`);
    } else {
      mutated = mutated.replace(
        /<\/hh:charPr>/,
        `<hc:color val="#${style.color}"/></hh:charPr>`
      );
    }
  }
  // bold / italic / underline are usually attributes, not children
  if (style.bold !== undefined) {
    if (/bold="[^"]*"/.test(mutated)) {
      mutated = mutated.replace(/bold="[^"]*"/, `bold="${style.bold ? "1" : "0"}"`);
    } else {
      mutated = mutated.replace(/<hh:charPr /, `<hh:charPr bold="${style.bold ? "1" : "0"}" `);
    }
  }
  if (style.italic !== undefined) {
    if (/italic="[^"]*"/.test(mutated)) {
      mutated = mutated.replace(/italic="[^"]*"/, `italic="${style.italic ? "1" : "0"}"`);
    } else {
      mutated = mutated.replace(/<hh:charPr /, `<hh:charPr italic="${style.italic ? "1" : "0"}" `);
    }
  }
  if (style.fontSize) {
    if (/height="\d+"/.test(mutated)) {
      mutated = mutated.replace(/height="\d+"/, `height="${style.fontSize}"`);
    }
  }

  const newHeader = header.replace(baseCharPr, baseCharPr + mutated);
  zip.file(headerName, newHeader);

  // Now retarget the first run carrying targetText
  const sectionName = Object.keys(zip.files).find((n) => /^Contents\/section\d+\.xml$/i.test(n))!;
  const xml = await zip.files[sectionName].async("string");
  const runRegex = new RegExp(
    `(<hp:run )(charPrIDRef="\\d+")(>[^<]*<hp:t>[^<]*${escapeRegex(
      targetText
    )}[^<]*</hp:t>)`,
    "g"
  );
  let retargeted = 0;
  const newXml = xml.replace(runRegex, (_m, openPart, _ref, rest) => {
    if (retargeted > 0) return _m;
    retargeted = 1;
    return `${openPart}charPrIDRef="${newId}"${rest}`;
  });

  if (retargeted === 0) {
    return { retargeted: 0, charPrId: newId };
  }

  zip.file(sectionName, newXml);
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
  return { retargeted, charPrId: newId };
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
