/**
 * Depth-aware scanning helpers for OWPML (HWPX) section XML.
 *
 * OWPML nests elements of the same name: a body paragraph (<hp:p>) can hold a
 * table whose cells hold paragraphs, the first paragraph usually holds the
 * header/footer controls (whose bodies are paragraphs again), and a table cell
 * can hold another table. A lazy regex such as
 *
 *     /<hp:p [^>]*>[\s\S]*?<\/hp:p>/g
 *
 * stops at the first nested </hp:p>, so it cuts the containing element in
 * half — writing the edited half back produces malformed XML. These helpers
 * pair opening and closing tags by depth instead, and edits are applied by
 * offset (splice) rather than by searching for the matched text again.
 */

export interface Span {
  /** Offset of the "<" of the opening (or self-closing) tag. */
  start: number;
  /** Offset just past the ">" of the closing (or self-closing) tag. */
  end: number;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches <tag ...>, <tag .../> and </tag>, but not <tagX ...> (e.g. hp:p vs hp:pic). */
function tagRegex(tag: string): RegExp {
  return new RegExp(`<(/?)${escapeRegex(tag)}(?=[\\s/>])[^>]*?(/?)>`, "g");
}

/**
 * Every `tag` element inside xml[from, to), in document (pre-)order.
 * Throws if the range contains an unbalanced tag.
 */
export function findElements(
  xml: string,
  tag: string,
  from = 0,
  to = xml.length
): Span[] {
  const re = tagRegex(tag);
  re.lastIndex = from;
  const stack: number[] = [];
  const spans: Span[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null && m.index < to) {
    const [whole, slash, selfClose] = m;
    if (slash === "/") {
      const start = stack.pop();
      if (start === undefined) {
        throw new Error(`Unbalanced </${tag}> at offset ${m.index}`);
      }
      spans.push({ start, end: m.index + whole.length });
    } else if (selfClose === "/") {
      spans.push({ start: m.index, end: m.index + whole.length });
    } else {
      stack.push(m.index);
    }
  }
  if (stack.length > 0) {
    throw new Error(`Unclosed <${tag}> at offset ${stack[stack.length - 1]}`);
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** Only the outermost `tag` elements inside xml[from, to). */
export function findTopLevelElements(
  xml: string,
  tag: string,
  from = 0,
  to = xml.length
): Span[] {
  const out: Span[] = [];
  let coveredUntil = -1;
  for (const s of findElements(xml, tag, from, to)) {
    if (s.start >= coveredUntil) {
      out.push(s);
      coveredUntil = s.end;
    }
  }
  return out;
}

export function insideAny(offset: number, spans: Span[]): boolean {
  return spans.some((s) => offset > s.start && offset < s.end);
}

/** Replace xml[span.start, span.end) with `replacement`. */
export function spliceSpan(xml: string, span: Span, replacement: string): string {
  return xml.slice(0, span.start) + replacement + xml.slice(span.end);
}

export function sliceSpan(xml: string, span: Span): string {
  return xml.slice(span.start, span.end);
}

/**
 * Body-level paragraphs of a section: the paragraphs that are direct children
 * of <hs:sec>. Paragraphs nested in tables, headers/footers, footnotes or text
 * boxes are not counted, which matches rhwp's paragraph numbering
 * (HwpDocument.getParagraphCount / walkText).
 */
export function bodyParagraphs(sectionXml: string): Span[] {
  return findTopLevelElements(sectionXml, "hp:p");
}

/**
 * Tables that are direct controls of body paragraphs, in document order — the
 * same tables, in the same order, that rhwp's walkTables() (and therefore
 * read_hwp_tables) reports. Tables nested in table cells, headers/footers or
 * text boxes are skipped.
 */
export function bodyTables(sectionXml: string): Span[] {
  const out: Span[] = [];
  for (const p of bodyParagraphs(sectionXml)) {
    const subLists = findTopLevelElements(sectionXml, "hp:subList", p.start, p.end);
    for (const t of findTopLevelElements(sectionXml, "hp:tbl", p.start, p.end)) {
      if (!insideAny(t.start, subLists)) out.push(t);
    }
  }
  return out;
}

/** Rows of one table (rows of tables nested in its cells are skipped). */
export function tableRows(xml: string, table: Span): Span[] {
  return findTopLevelElements(xml, "hp:tr", table.start, table.end);
}

/** Cells of one row (cells of nested tables are skipped). */
export function rowCells(xml: string, row: Span): Span[] {
  return findTopLevelElements(xml, "hp:tc", row.start, row.end);
}
