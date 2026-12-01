import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { HwpDocument } from "@rhwp/core";
import { initRhwp } from "../src/core/wasm-init.js";
import { bodyParagraphs, bodyTables, findElements, sliceSpan } from "../src/core/owpml-scan.js";
import {
  applyHwpParagraphStyle,
  applyHwpTextStyle,
  deleteHwpParagraph,
  setHwpCellText,
  setHwpParagraphText,
  fontSizeToHwpUnits,
  insertHwpImage,
} from "../src/tools/edit.js";
import { imagePixelSize } from "../src/core/hwpx-mutate.js";

// A synthetic .hwpx shaped like the files Hancom writes:
//  - body paragraph 0 holds the section properties and a header control whose
//    body is another <hp:p> (so <hp:p> nests inside <hp:p>),
//  - body paragraph 1 holds a 2x2 table; cell (0,1) is empty the way Hancom
//    writes it (a bare <hp:run charPrIDRef="N"/>, no <hp:t>), and cell (1,1)
//    holds a nested 1x1 table,
//  - body paragraph 2 is plain text.
const fix = join(tmpdir(), `hwp-mcp-owpml-${process.pid}.hwpx`);
const out = join(tmpdir(), `hwp-mcp-owpml-out-${process.pid}.hwpx`);

const P = (inner: string, paraPr = 0) =>
  `<hp:p id="2147483648" paraPrIDRef="${paraPr}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">${inner}</hp:p>`;
const T = (text: string, charPr = 0) => `<hp:run charPrIDRef="${charPr}"><hp:t>${text}</hp:t></hp:run>`;
const EMPTY_RUN = `<hp:run charPrIDRef="0"/>`;
const LSEG = `<hp:linesegarray><hp:lineseg textpos="0" vertpos="0" vertsize="1000" textheight="1000" baseline="850" spacing="600" horzpos="0" horzsize="42520" flags="393216"/></hp:linesegarray>`;
const cell = (row: number, col: number, body: string) =>
  `<hp:tc name="" header="0" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="2">` +
  `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">${body}</hp:subList>` +
  `<hp:cellAddr colAddr="${col}" rowAddr="${row}"/><hp:cellSpan colSpan="1" rowSpan="1"/>` +
  `<hp:cellSz width="21260" height="1282"/><hp:cellMargin left="510" right="510" top="141" bottom="141"/></hp:tc>`;
const table = (rows: string[][], id: number) =>
  `<hp:tbl id="${id}" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="1" rowCnt="${rows.length}" colCnt="${rows[0].length}" cellSpacing="0" borderFillIDRef="2" noAdjust="0">` +
  `<hp:sz width="42520" widthRelTo="ABSOLUTE" height="2564" heightRelTo="ABSOLUTE" protect="0"/>` +
  `<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>` +
  `<hp:outMargin left="283" right="283" top="283" bottom="283"/><hp:inMargin left="510" right="510" top="141" bottom="141"/>` +
  rows.map((r, ri) => `<hp:tr>${r.map((body, ci) => cell(ri, ci, body)).join("")}</hp:tr>`).join("") +
  `</hp:tbl>`;
const HEADER_CTRL =
  `<hp:ctrl><hp:header id="1" applyPageType="BOTH">` +
  `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="TOP" linkListIDRef="0" linkListNextIDRef="0" textWidth="42520" textHeight="4252" hasTextRef="0" hasNumRef="0">` +
  P(T("머리말 텍스트") + LSEG) +
  `</hp:subList></hp:header></hp:ctrl>`;
// Hancom-style paraPr: margins and line spacing under <hp:switch>, with the
// HwpUnitChar <hp:case> holding half of the <hp:default> margin values.
const HANCOM_PARAPR = (id: number) =>
  `<hh:paraPr id="${id}" tabPrIDRef="0" condense="0" fontLineHeight="0" snapToGrid="0" suppressLineNumbers="0" checked="0">` +
  `<hh:align horizontal="JUSTIFY" vertical="BASELINE"/><hh:heading type="NONE" idRef="0" level="0"/>` +
  `<hh:breakSetting breakLatinWord="KEEP_WORD" breakNonLatinWord="BREAK_WORD" widowOrphan="0" keepWithNext="0" keepLines="0" pageBreakBefore="0" lineWrap="BREAK"/>` +
  `<hh:autoSpacing eAsianEng="0" eAsianNum="0"/>` +
  `<hp:switch><hp:case hp:required-namespace="http://www.hancom.co.kr/hwpml/2016/HwpUnitChar">` +
  `<hh:margin><hc:intent value="0" unit="HWPUNIT"/><hc:left value="1752" unit="HWPUNIT"/><hc:right value="0" unit="HWPUNIT"/><hc:prev value="424" unit="HWPUNIT"/><hc:next value="0" unit="HWPUNIT"/></hh:margin>` +
  `<hh:lineSpacing type="PERCENT" value="165" unit="HWPUNIT"/></hp:case>` +
  `<hp:default><hh:margin><hc:intent value="0" unit="HWPUNIT"/><hc:left value="3504" unit="HWPUNIT"/><hc:right value="0" unit="HWPUNIT"/><hc:prev value="848" unit="HWPUNIT"/><hc:next value="0" unit="HWPUNIT"/></hh:margin>` +
  `<hh:lineSpacing type="PERCENT" value="165" unit="HWPUNIT"/></hp:default></hp:switch>` +
  `<hh:border borderFillIDRef="2" offsetLeft="0" offsetRight="0" offsetTop="0" offsetBottom="0" connect="0" ignoreMargin="0"/></hh:paraPr>`;

beforeAll(async () => {
  await initRhwp();
  const doc = HwpDocument.createEmpty();
  doc.createBlankDocument();
  doc.insertText(0, 0, 0, "첫 문단");
  const base = doc.exportHwpx();
  doc.free();

  const zip = await JSZip.loadAsync(base);
  let sec = await zip.file("Contents/section0.xml")!.async("string");
  // Put a header control (with its own nested paragraph) into paragraph 0.
  sec = sec.replace("</hp:ctrl></hp:run>", "</hp:ctrl>" + HEADER_CTRL + "</hp:run>");
  const nested = table([[P(T("안쪽 표") + LSEG)]], 300);
  const body =
    P(
      `<hp:run charPrIDRef="0">` +
        table(
          [
            [P(T("이름") + LSEG), P(EMPTY_RUN + LSEG)],
            [P(T("소속") + LSEG), P(`<hp:run charPrIDRef="0">${nested}</hp:run>`) + P(T("바깥 셀 둘째 문단"))],
          ],
          200
        ) +
        `</hp:run>` +
        LSEG
    ) + P(T("마지막 문단") + LSEG);
  sec = sec.replace(/<\/hs:sec>\s*$/, body + "</hs:sec>");
  zip.file("Contents/section0.xml", sec);

  // Give the text runs a real-looking charPr to clone (id 1: 20pt, distinct
  // border fill) and swap in a Hancom-style paraPr for paraPr 1.
  let header = await zip.file("Contents/header.xml")!.async("string");
  header = header.replace(
    /<hh:charPr id="1"[^>]*>/,
    (open) => open.replace(/height="\d+"/, 'height="2000"').replace(/borderFillIDRef="\d+"/, 'borderFillIDRef="7"')
  );
  header = header.replace(/<hh:paraPr id="1"[\s\S]*?<\/hh:paraPr>/, HANCOM_PARAPR(1));
  zip.file("Contents/header.xml", header);
  sec = sec.replace(T("마지막 문단"), T("마지막 문단", 1));
  sec = sec.replace(P(T("마지막 문단", 1) + LSEG), P(T("마지막 문단", 1) + LSEG, 1));
  zip.file("Contents/section0.xml", sec);
  writeFileSync(fix, await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
});

afterEach(() => {
  if (existsSync(out)) rmSync(out);
});

async function part(file: string, name: string): Promise<string> {
  return (await JSZip.loadAsync(readFileSync(file))).file(name)!.async("string");
}

/** Minimal well-formedness check: every start tag is closed in order. */
function expectBalanced(xml: string): void {
  const stack: string[] = [];
  for (const m of xml.matchAll(/<(\/?)([\w:]+)[^>]*?(\/?)>/g)) {
    const [, close, name, self] = m;
    if (self) continue;
    if (close) expect(stack.pop(), `unexpected </${name}>`).toBe(name);
    else stack.push(name);
  }
  expect(stack).toEqual([]);
}

describe("owpml-scan", () => {
  it("counts body paragraphs and body tables like rhwp does", async () => {
    const sec = await part(fix, "Contents/section0.xml");
    expect(bodyParagraphs(sec)).toHaveLength(3);
    // the nested 1x1 table is not a body table
    expect(bodyTables(sec)).toHaveLength(1);
    expect(findElements(sec, "hp:tbl")).toHaveLength(2);
    // paragraph 0 is the whole paragraph, header control included
    const p0 = sliceSpan(sec, bodyParagraphs(sec)[0]);
    expect(p0).toContain("<hp:secPr");
    expect(p0).toContain("머리말 텍스트");
    expect(p0.endsWith("</hp:p>")).toBe(true);
  });
});

describe("paragraph edits on paragraphs that contain nested paragraphs", () => {
  it("deletes a table paragraph as a whole and keeps the XML well-formed", async () => {
    const r = await deleteHwpParagraph({ file_path: fix, index: 1, output_path: out });
    expect(r).toMatch(/삭제|deleted/);
    const sec = await part(out, "Contents/section0.xml");
    expectBalanced(sec);
    expect(sec).not.toContain("<hp:tbl");
    expect(sec).toContain("마지막 문단");
    expect(sec).toContain("머리말 텍스트");
  });

  it("refuses to delete the paragraph holding the section properties", async () => {
    const r = await deleteHwpParagraph({ file_path: fix, index: 0, output_path: out });
    expect(r).toMatch(/secPr/);
    expect(existsSync(out)).toBe(false);
  });

  it("sets paragraph 0's text without dropping secPr or the header control", async () => {
    await setHwpParagraphText({ file_path: fix, index: 0, text: "바뀐 첫 문단", output_path: out });
    const sec = await part(out, "Contents/section0.xml");
    expectBalanced(sec);
    const p0 = sliceSpan(sec, bodyParagraphs(sec)[0]);
    expect(p0).toContain("<hp:secPr");
    expect(p0).toContain("머리말 텍스트");
    expect(p0).toContain("바뀐 첫 문단");
    expect(p0).not.toContain(">첫 문단<"); // the old text is gone
  });

  it("sets a table paragraph's text without dropping the table", async () => {
    await setHwpParagraphText({ file_path: fix, index: 1, text: "표 앞 글", output_path: out });
    const sec = await part(out, "Contents/section0.xml");
    expectBalanced(sec);
    expect(bodyTables(sec)).toHaveLength(1);
    expect(sec).toContain("이름");
    expect(sec).toContain("표 앞 글");
  });
});

describe("setHwpCellText", () => {
  it("fills an empty Hancom-style cell", async () => {
    const r = await setHwpCellText({ file_path: fix, table_index: 0, row: 0, col: 1, text: "홍길동", output_path: out });
    expect(r).toMatch(/설정|saved/);
    const sec = await part(out, "Contents/section0.xml");
    expectBalanced(sec);
    expect(sec).toContain("<hp:t>홍길동</hp:t>");
  });

  it("replaces a cell's text but keeps a nested table, and ignores the nested table's rows", async () => {
    await setHwpCellText({ file_path: fix, table_index: 0, row: 1, col: 1, text: "새 셀 글", output_path: out });
    const sec = await part(out, "Contents/section0.xml");
    expectBalanced(sec);
    expect(sec).toContain("안쪽 표"); // nested table kept
    expect(sec).toContain("새 셀 글");
    expect(sec).not.toContain("바깥 셀 둘째 문단"); // text-only extra paragraph removed
    expect(findElements(sec, "hp:tbl")).toHaveLength(2);
  });
});

describe("style tools write OWPML that Hancom reads", () => {
  it("applyHwpTextStyle clones the run's own charPr, uses <hh:bold/>, and keeps itemCnt in sync", async () => {
    const r = await applyHwpTextStyle({
      file_path: fix,
      target_text: "마지막 문단",
      bold: true,
      underline: true,
      color: "ff0000",
      font_size: 14,
      output_path: out,
    });
    expect(r).toMatch(/적용|applied/);
    const header = await part(out, "Contents/header.xml");
    const list = header.match(/<hh:charProperties itemCnt="(\d+)">([\s\S]*?)<\/hh:charProperties>/)!;
    const items = [...list[2].matchAll(/<hh:charPr\b[^>]*\bid="(\d+)"[^>]*>[\s\S]*?<\/hh:charPr>/g)];
    expect(Number(list[1])).toBe(items.length);
    const added = items[items.length - 1]; // appended last, ids stay in order
    expect(items.map((m) => Number(m[1]))).toEqual([...items.map((m) => Number(m[1]))].sort((a, b) => a - b));
    const open = added[0].match(/^<hh:charPr[^>]*>/)![0];
    expect(open).toContain('height="1400"'); // 14pt
    expect(open).toContain('textColor="#FF0000"');
    expect(open).toContain('borderFillIDRef="7"'); // cloned from charPr 1, not charPr 0
    expect(open).not.toMatch(/\bbold=/);
    expect(added[0]).toContain("<hh:bold/>");
    expect(added[0]).toMatch(/<hh:underline type="BOTTOM"/);
    const sec = await part(out, "Contents/section0.xml");
    expect(sec).toContain(`<hp:run charPrIDRef="${added[1]}"><hp:t>마지막 문단</hp:t>`);
  });

  it("applyHwpTextStyle matches targets containing XML-escaped characters", async () => {
    const mid = join(tmpdir(), `hwp-mcp-owpml-mid-${process.pid}.hwpx`);
    await setHwpParagraphText({ file_path: fix, index: 2, text: "R&D 예산", output_path: mid });
    const r = await applyHwpTextStyle({ file_path: mid, target_text: "R&D", italic: true, output_path: out });
    rmSync(mid);
    expect(r).toMatch(/적용|applied/);
    expect(await part(out, "Contents/header.xml")).toContain("<hh:italic/>");
  });

  it("font_size is read as points, with HWP units still accepted", () => {
    expect(fontSizeToHwpUnits(12)).toBe(1200);
    expect(fontSizeToHwpUnits(10.5)).toBe(1050);
    expect(fontSizeToHwpUnits(1300)).toBe(1300);
  });

  it("applyHwpParagraphStyle clones the paragraph's paraPr and sets indent and line spacing in both switch branches", async () => {
    const r = await applyHwpParagraphStyle({
      file_path: fix,
      paragraph_index: 2,
      align: "CENTER",
      indent: 1000,
      line_spacing: 200,
      output_path: out,
    });
    expect(r).toMatch(/적용|applied/);
    const header = await part(out, "Contents/header.xml");
    const list = header.match(/<hh:paraProperties itemCnt="(\d+)">([\s\S]*?)<\/hh:paraProperties>/)!;
    const items = [...list[2].matchAll(/<hh:paraPr\b[^>]*\bid="(\d+)"[^>]*>[\s\S]*?<\/hh:paraPr>/g)];
    expect(Number(list[1])).toBe(items.length);
    const added = items[items.length - 1][0];
    expect(added).toContain('<hh:align horizontal="CENTER" vertical="BASELINE"/>');
    expect([...added.matchAll(/<hh:lineSpacing [^>]*value="(\d+)"/g)].map((m) => m[1])).toEqual(["200", "200"]);
    // HwpUnitChar case holds the value in HWP units (Hancom shows 10pt);
    // the default branch holds twice that, as Hancom writes it
    expect([...added.matchAll(/<hc:intent value="(-?\d+)"/g)].map((m) => m[1])).toEqual(["1000", "2000"]);
    // other settings of the original paraPr (left margin, spacing) are kept
    expect(added).toContain('<hc:left value="3504"');
    expect(added).not.toMatch(/<hh:paraPr[^>]*\b(indent|align)=/);
    const sec = await part(out, "Contents/section0.xml");
    const p2 = sliceSpan(sec, bodyParagraphs(sec)[2]);
    expect(p2).toContain(`paraPrIDRef="${items[items.length - 1][1]}"`);
  });
});

/** A solid-colour RGB PNG of the given size. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("insertHwpImage", () => {
  const wide = join(tmpdir(), `hwp-mcp-owpml-wide-${process.pid}.png`);
  beforeAll(() => writeFileSync(wide, png(400, 100)));

  it("reads pixel sizes", () => {
    expect(imagePixelSize(png(400, 100))).toEqual({ width: 400, height: 100 });
    expect(imagePixelSize(Buffer.from("not an image"))).toBeNull();
  });

  it("keeps the aspect ratio and writes the <hp:pic> layout Hancom uses", async () => {
    const r = await insertHwpImage({ file_path: fix, source_path: wide, output_path: out });
    expect(r).toMatch(/삽입|inserted/);
    const sec = await part(out, "Contents/section0.xml");
    expectBalanced(sec);
    const pic = sec.match(/<hp:pic [\s\S]*?<\/hp:pic>/)![0];
    const sz = pic.match(/<hp:sz width="(\d+)"[^>]*height="(\d+)"/)!;
    expect(Number(sz[1]) / Number(sz[2])).toBeCloseTo(4, 2);
    expect(Number(sz[1])).toBe(400 * 75); // natural size at 96 dpi, narrower than the text width
    expect(pic).toContain("<hp:renderingInfo>");
    expect(pic.indexOf("<hc:img ")).toBeLessThan(pic.indexOf("<hp:imgRect>"));
    expect(pic).not.toContain("<hp:caption");
    expect(pic).toContain('<hp:imgDim dimwidth="30000" dimheight="7500"/>');
  });

  it("gives the new picture an id no existing binary item uses", async () => {
    // The document already holds image1.gif; the old code only looked for
    // image1.png, reused id "image1", and Hancom Office quit on open.
    const withGif = join(tmpdir(), `hwp-mcp-owpml-gif-${process.pid}.hwpx`);
    const zip = await JSZip.loadAsync(readFileSync(fix));
    zip.file("BinData/image1.gif", Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1"));
    const hpf = await zip.file("Contents/content.hpf")!.async("string");
    zip.file(
      "Contents/content.hpf",
      hpf.replace("</opf:manifest>", '<opf:item id="image1" href="BinData/image1.gif" media-type="image/gif" isEmbeded="1"/></opf:manifest>')
    );
    writeFileSync(withGif, await zip.generateAsync({ type: "uint8array" }));
    await insertHwpImage({ file_path: withGif, source_path: wide, output_path: out });
    rmSync(withGif);
    const manifest = await part(out, "Contents/content.hpf");
    const ids = [...manifest.matchAll(/<opf:item id="(image\d+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("image2");
    expect(await part(out, "Contents/section0.xml")).toContain('binaryItemIDRef="image2"');
  });

  it("honours width_mm", async () => {
    await insertHwpImage({ file_path: fix, source_path: wide, width_mm: 100, output_path: out });
    const sec = await part(out, "Contents/section0.xml");
    const sz = sec.match(/<hp:pic [\s\S]*?<hp:sz width="(\d+)"[^>]*height="(\d+)"/)!;
    expect(Number(sz[1])).toBe(Math.round(100 * (7200 / 25.4)));
    expect(Number(sz[2])).toBe(Math.round(Number(sz[1]) / 4));
  });
});
