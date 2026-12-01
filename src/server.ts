#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readHwp, readHwpText, readHwpTables } from "./tools/read.js";
import { listHwpImages, extractHwpImages } from "./tools/images.js";
import {
  replaceHwpText,
  fillHwpTemplate,
  createHwpxDocument,
} from "./tools/write.js";
import { renderHwpPage, renderHwpAllPages } from "./tools/render.js";
import { replaceHwpImage, listHwpBinData } from "./tools/replace-image.js";
import { getHwpInfo, listHwpFields, getHwpFieldValue, getHwpPageDef } from "./tools/info.js";
import {
  appendHwpParagraph,
  deleteHwpParagraph,
  appendHwpTableRow,
  deleteHwpTableRow,
  appendHwpTableColumn,
  deleteHwpTableColumn,
  insertHwpImage,
  insertHwpTable,
  applyHwpTextStyle,
  applyHwpParagraphStyle,
  mergeHwpCellsHorizontal,
  mergeHwpCellsVertical,
  deleteHwpImage,
  setHwpFieldValue,
  setHwpParagraphText,
  setHwpCellText,
} from "./tools/edit.js";
import { renderHwpHtml, renderHwpEquationSvg } from "./tools/render-extra.js";
import { convertHwpMarkdown } from "./tools/convert.js";
import { RhwpProxy } from "./rhwp/proxy.js";
import { profileFromEnv, selectTools } from "./rhwp/profile.js";
import { RHWP_VERSION } from "./rhwp/bin.js";

/** package.json 과 어긋나면 사용자가 버전을 두 군데서 다르게 본다.
 *  2026-11-19 에 실제로 어긋나 있었다 (서버 0.2.0 대 패키지 0.3.0). */
const SERVER_VERSION = "0.4.0";

/** rhwp 가 늦게 붙으므로, 엔진 상태를 물어볼 창구를 로컬 도구로 하나 둔다. */
const ENGINE_STATUS_TOOL = {
  name: "hwp_engine_status",
  description:
    "Report hwp-mcp engine status: local tool count, rhwp binary version/source, "
    + "how many rhwp tools are available vs exposed, active profile, and any error. No args.",
  inputSchema: { type: "object", properties: {}, required: [] as string[] },
};

const TOOLS = [
  {
    name: "read_hwp",
    description:
      "Read full HWP/HWPX document content as text + tables (markdown) + image listing. Args: file_path (absolute path).",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "read_hwp_text",
    description:
      "Extract plain body text from an HWP/HWPX file (no tables, no images). Args: file_path.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "read_hwp_tables",
    description:
      "Extract every table from an HWP/HWPX file as GitHub-flavored markdown. Args: file_path.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "convert_hwp_markdown",
    description:
      "Convert an HWP/HWPX document to Markdown preserving document flow order: tables as GFM in place, images extracted with relative links, equations inline ($…$), footnotes at end. If output_path is omitted, the Markdown string is returned inline with image placeholders. Args: file_path, output_path (optional .md path), image_dir (optional, default <md name>_images/ next to output).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        output_path: { type: "string" },
        image_dir: { type: "string" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "list_hwp_images",
    description:
      "List embedded images (mime, byte length, locator) in an HWP/HWPX file. Args: file_path.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "extract_hwp_images",
    description:
      "Save every embedded image to disk. Args: file_path, output_dir (optional; defaults to <file>_images/).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        output_dir: { type: "string" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "replace_hwp_text",
    description:
      "Find and replace text in an HWPX file. v0.2: only .hwpx is supported as input/output. Args: file_path, old_text, new_text, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "old_text", "new_text"],
    },
  },
  {
    name: "fill_hwp_template",
    description:
      "Fill multiple placeholders in an HWPX template. `replacements` is a JSON object string, e.g. {\"{{name}}\":\"Kim\",\"{{company}}\":\"Acme\"}. v0.2: .hwpx only. Args: file_path, replacements, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        replacements: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "replacements"],
    },
  },
  {
    name: "get_hwp_info",
    description:
      "Get document metadata (version, page count, section count, fonts used, totals for tables/images/footnotes/equations/headers/footers). Args: file_path.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "get_hwp_page_def",
    description:
      "Get per-section page definition (paper size, margins, columns) and section properties. Useful for understanding document layout. Args: file_path.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "get_hwp_field_value",
    description:
      "Get a Hancom field's current value by name. Args: file_path, name.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        name: { type: "string" },
      },
      required: ["file_path", "name"],
    },
  },
  {
    name: "list_hwp_fields",
    description:
      "List Hancom-style fields (`<hp:fldBegin>`/end pairs) in the document, with name and type when available. Useful before fill_hwp_template. Args: file_path.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "list_hwp_bindata",
    description:
      "List ZIP entries under BinData/ inside an .hwpx (image and binary attachments). Useful before replace_hwp_image. Args: file_path.",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "replace_hwp_image",
    description:
      "Replace an embedded image inside an .hwpx by overwriting its BinData/ ZIP entry with new file contents. `target` accepts either basename ('image1.bmp') or full entry path ('BinData/image1.bmp'). Args: file_path, target, source_path, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        target: { type: "string" },
        source_path: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "target", "source_path"],
    },
  },
  {
    name: "render_hwp_page",
    description:
      "Render a single page of an HWP/HWPX document as SVG. If output_path is omitted, the raw SVG string is returned inline (useful for direct LLM consumption). Args: file_path, page (0-based, default 0), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        page: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "render_hwp_all_pages",
    description:
      "Render every page of an HWP/HWPX as SVG files in a directory. Args: file_path, output_dir (default <file>_pages/), max_pages (optional limit).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        output_dir: { type: "string" },
        max_pages: { type: "number" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "append_hwp_paragraph",
    description:
      "Append a new paragraph to the end of an .hwpx document body. Clones the last paragraph's structure (paraPr/charPr/style refs) and replaces text. Args: file_path, text, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        text: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "text"],
    },
  },
  {
    name: "delete_hwp_paragraph",
    description:
      "Delete the Nth body paragraph (0-based) from an .hwpx. Paragraphs inside tables, headers/footers or text boxes are not counted; deleting a paragraph that holds a table removes the table. The paragraph holding the section properties (usually #0) cannot be deleted. Args: file_path, index, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        index: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "index"],
    },
  },
  {
    name: "append_hwp_table_row",
    description:
      "Append a new row to the Nth table (0-based) in an .hwpx. `cells` is a JSON string array of cell texts (length should match table column count). Args: file_path, table_index, cells, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        table_index: { type: "number" },
        cells: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "table_index", "cells"],
    },
  },
  {
    name: "delete_hwp_table_row",
    description:
      "Delete the Mth row (0-based) from the Nth table (0-based) in an .hwpx. Args: file_path, table_index, row_index, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        table_index: { type: "number" },
        row_index: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "table_index", "row_index"],
    },
  },
  {
    name: "set_hwp_paragraph_text",
    description:
      "Replace the text of the Nth body paragraph (0-based) in an .hwpx. Paragraphs inside tables, headers/footers or text boxes are not counted (use set_hwp_cell_text for table cells). The paragraph attributes are preserved, and so are section properties, controls, tables and pictures anchored in the paragraph; only its own text runs are replaced by a single run. Args: file_path, index, text, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        index: { type: "number" },
        text: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "index", "text"],
    },
  },
  {
    name: "set_hwp_cell_text",
    description:
      "Replace a single cell's text in a table inside an .hwpx (empty cells included). table_index follows read_hwp_tables; row/col are the Nth <hp:tr>/<hp:tc> (0-based). The cell's first paragraph receives the text, other text-only paragraphs in the cell are removed, and nested tables/pictures are kept. Args: file_path, table_index, row, col, text, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        table_index: { type: "number" },
        row: { type: "number" },
        col: { type: "number" },
        text: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "table_index", "row", "col", "text"],
    },
  },
  {
    name: "set_hwp_field_value",
    description:
      "Set a Hancom field's value by name in an .hwpx (writes the new text between the matching `<hp:fldBegin name=...>` and `<hp:fldEnd>`). Use list_hwp_fields first to discover names. Args: file_path, name, value, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        name: { type: "string" },
        value: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "name", "value"],
    },
  },
  {
    name: "append_hwp_table_column",
    description:
      "Append a new column to the Nth table in an .hwpx. `cells` is a JSON string array of cell texts (one per row, top-to-bottom). Args: file_path, table_index, cells, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        table_index: { type: "number" },
        cells: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "table_index", "cells"],
    },
  },
  {
    name: "delete_hwp_table_column",
    description:
      "Delete the Mth column (0-based) from the Nth table in an .hwpx (removes one <hp:tc> from every row). Args: file_path, table_index, col_index, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        table_index: { type: "number" },
        col_index: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "table_index", "col_index"],
    },
  },
  {
    name: "insert_hwp_image",
    description:
      "Insert a new image into an .hwpx — adds the file to BinData/, registers it in content.hpf, and appends a paragraph with an inline <hp:pic> at the end of the body. The picture keeps the image's aspect ratio; width_mm sets its width (default: the image's size at 96 dpi, capped to the text width). Args: file_path, source_path, ext (png/jpg/bmp/gif; auto from source_path if omitted), width_mm (optional), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        source_path: { type: "string" },
        ext: { type: "string" },
        width_mm: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "source_path"],
    },
  },
  {
    name: "apply_hwp_paragraph_style",
    description:
      "Apply paragraph formatting (alignment·indent·line_spacing) to the Nth body paragraph in an .hwpx. Clones the paragraph's current paraPr in header.xml (other settings are kept), applies the changes, and retargets the paragraph. align: LEFT|CENTER|RIGHT|JUSTIFY|DISTRIBUTE; indent: first-line indent in HWP units (1pt = 100, negative = hanging); line_spacing: percent (e.g. 160). Args: file_path, paragraph_index, align/indent/line_spacing (any subset), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        paragraph_index: { type: "number" },
        align: { type: "string" },
        indent: { type: "number" },
        line_spacing: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "paragraph_index"],
    },
  },
  {
    name: "insert_hwp_table",
    description:
      "Insert a real OWPML table at the end of an .hwpx body (proper <hp:tbl>/<hp:tr>/<hp:tc>). headers and rows are both JSON string arrays — `headers` is a single-row array of strings, `rows` is an array of row arrays. Args: file_path, headers, rows, output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        headers: { type: "string" },
        rows: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "headers", "rows"],
    },
  },
  {
    name: "merge_hwp_cells_vertical",
    description:
      "Merge vertical cells across rows in a single column by setting rowSpan on the first cell and removing absorbed cells in following rows. Args: file_path, table_index, col, row_start, row_count (>=2), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        table_index: { type: "number" },
        col: { type: "number" },
        row_start: { type: "number" },
        row_count: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "table_index", "col", "row_start", "row_count"],
    },
  },
  {
    name: "merge_hwp_cells_horizontal",
    description:
      "Merge horizontal cells in a row of a table by setting colSpan on the first cell and removing the absorbed cells. Args: file_path, table_index, row, col_start, col_count (>=2), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        table_index: { type: "number" },
        row: { type: "number" },
        col_start: { type: "number" },
        col_count: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "table_index", "row", "col_start", "col_count"],
    },
  },
  {
    name: "apply_hwp_text_style",
    description:
      "Apply formatting (color/bold/italic/underline/font_size) to the first run that contains target_text. Clones that run's charPr in header.xml (its font, size and colour are kept), applies the changes, and retargets the run; the whole run is restyled. Color is a 6-digit hex (e.g. 'FF0000'); font_size is in points (e.g. 12; values above 200 are read as HWP units). Args: file_path, target_text, color/bold/italic/underline/font_size (any subset), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        target_text: { type: "string" },
        color: { type: "string" },
        bold: { type: "boolean" },
        italic: { type: "boolean" },
        underline: { type: "boolean" },
        font_size: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path", "target_text"],
    },
  },
  {
    name: "delete_hwp_image",
    description:
      "Delete a BinData/ ZIP entry inside an .hwpx (effectively removes the embedded image bytes). Args: file_path, target (basename or full entry), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        target: { type: "string" },
        output_path: { type: "string" },
      },
      required: ["file_path", "target"],
    },
  },
  {
    name: "render_hwp_html",
    description:
      "Render a single page of an HWP/HWPX as HTML. Useful for AI consumption when SVG isn't ideal. Args: file_path, page (0-based, default 0), output_path (optional).",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        page: { type: "number" },
        output_path: { type: "string" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "render_hwp_equation_svg",
    description:
      "Render an OWPML equation script (e.g. 'TIMES LEFT ( {a} over {b} RIGHT )') to SVG. Args: script, font_size (HWP units, default 1300), color (default 0).",
    inputSchema: {
      type: "object",
      properties: {
        script: { type: "string" },
        font_size: { type: "number" },
        color: { type: "number" },
      },
      required: ["script"],
    },
  },
  {
    name: "create_hwpx_document",
    description:
      "Create a new .hwpx file from a JSON content list of {type:'text',text} items. Tables (type:'table',headers,rows) are rendered as flat text rows in v0.2. Args: output_path (must end with .hwpx), content (JSON string of items).",
    inputSchema: {
      type: "object",
      properties: {
        output_path: { type: "string" },
        content: { type: "string" },
      },
      required: ["output_path", "content"],
    },
  },
  ENGINE_STATUS_TOOL,
];

const HANDLERS: Record<string, (args: any) => Promise<string>> = {
  read_hwp: readHwp,
  read_hwp_text: readHwpText,
  read_hwp_tables: readHwpTables,
  convert_hwp_markdown: convertHwpMarkdown,
  list_hwp_images: listHwpImages,
  extract_hwp_images: extractHwpImages,
  replace_hwp_text: replaceHwpText,
  fill_hwp_template: fillHwpTemplate,
  create_hwpx_document: createHwpxDocument,
  render_hwp_page: renderHwpPage,
  render_hwp_all_pages: renderHwpAllPages,
  get_hwp_info: getHwpInfo,
  get_hwp_page_def: getHwpPageDef,
  list_hwp_fields: listHwpFields,
  get_hwp_field_value: getHwpFieldValue,
  list_hwp_bindata: listHwpBinData,
  replace_hwp_image: replaceHwpImage,
  append_hwp_paragraph: appendHwpParagraph,
  delete_hwp_paragraph: deleteHwpParagraph,
  append_hwp_table_row: appendHwpTableRow,
  delete_hwp_table_row: deleteHwpTableRow,
  append_hwp_table_column: appendHwpTableColumn,
  delete_hwp_table_column: deleteHwpTableColumn,
  insert_hwp_image: insertHwpImage,
  insert_hwp_table: insertHwpTable,
  apply_hwp_text_style: applyHwpTextStyle,
  apply_hwp_paragraph_style: applyHwpParagraphStyle,
  merge_hwp_cells_horizontal: mergeHwpCellsHorizontal,
  merge_hwp_cells_vertical: mergeHwpCellsVertical,
  set_hwp_paragraph_text: setHwpParagraphText,
  set_hwp_cell_text: setHwpCellText,
  set_hwp_field_value: setHwpFieldValue,
  delete_hwp_image: deleteHwpImage,
  render_hwp_html: renderHwpHtml,
  render_hwp_equation_svg: renderHwpEquationSvg,
};

/** 서버 기동을 막지 않고 rhwp 에 붙는다 — 첫 실행의 30MB 다운로드가
 *  MCP 호스트의 기동 타임아웃(보통 30초)을 때리지 않게 하려는 것이다.
 *  준비되면 `notifications/tools/list_changed` 로 호스트에게 목록을 다시 받게 한다. */
const toStderr = (s: string) => process.stderr.write(`[hwp-mcp] ${s}\n`);

export function buildServer(proxy: RhwpProxy = new RhwpProxy(toStderr)): Server {
  const server = new Server(
    { name: "hwp-mcp", version: SERVER_VERSION },
    // listChanged: rhwp 도구는 나중에 합류한다 — 이 표지가 없으면 호스트가 다시 묻지 않는다.
    { capabilities: { tools: { listChanged: true } } }
  );
  const profile = profileFromEnv();

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...TOOLS, ...selectTools(proxy.listedTools(), profile)],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;

    if (name === "hwp_engine_status") {
      const info = proxy.info();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                hwpMcp: SERVER_VERSION,
                profile,
                localTools: TOOLS.length,
                rhwp: {
                  state: proxy.state,
                  expectedVersion: RHWP_VERSION,
                  ...(info ?? {}),
                  toolsAvailable: proxy.listedTools().length,
                  toolsExposed: selectTools(proxy.listedTools(), profile).length,
                  error: proxy.lastError,
                },
                hint:
                  profile === "curated"
                    ? "HWP_MCP_PROFILE=full 로 두면 rhwp 도구를 전부 노출합니다."
                    : "full 프로필입니다 — rhwp 가 주는 도구를 전부 노출합니다.",
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const handler = HANDLERS[name];
    if (!handler) {
      // 로컬에 없으면 rhwp 로 넘긴다. 아직 안 떠 있으면 여기서 기다린다 —
      // 호출은 기동과 달리 늦어도 되고, 조용히 Unknown tool 로 끝내면 안 된다.
      try {
        await proxy.start();
      } catch {
        /* 아래에서 상태와 함께 보고한다 */
      }
      if (proxy.has(name)) {
        try {
          return { content: [{ type: "text", text: await proxy.call(name, args) }] };
        } catch (e) {
          return { content: [{ type: "text", text: `오류 (error): ${(e as Error).message}` }], isError: true };
        }
      }
      const why =
        proxy.state === "failed"
          ? ` rhwp 를 쓸 수 없습니다: ${proxy.lastError}. hwp_engine_status 로 확인하세요.`
          : "";
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}.${why}` }],
        isError: true,
      };
    }
    try {
      const text = await handler(args);
      return { content: [{ type: "text", text }] };
    } catch (e) {
      return {
        content: [{ type: "text", text: `오류 (error): ${(e as Error).message}` }],
        isError: true,
      };
    }
  });

  return server;
}

export async function runServer(): Promise<void> {
  const proxy = new RhwpProxy(toStderr);
  const server = buildServer(proxy);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // 연결 **뒤에** 띄운다. 실패해도 로컬 도구 24개는 그대로 쓸 수 있어야 한다.
  proxy
    .start()
    .then(() => server.sendToolListChanged())
    .catch(() => {
      /* 실패 사유는 proxy 가 stderr 로 이미 남겼다 — 서버는 계속 돈다 */
    });
}

// Resolve argv[1] through realpath so we correctly detect "run as main" when
// invoked via the bin symlink (e.g. /opt/homebrew/bin/hwp-mcp -> dist/server.js).
// Without this, npx/global-install launches would no-op and exit silently.
const isMain =
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  runServer().catch((e) => {
    process.stderr.write(`fatal: ${e?.message ?? e}\n`);
    process.exit(1);
  });
}
