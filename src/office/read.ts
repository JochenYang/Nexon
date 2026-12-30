/**
 * 读取办公文档：pdf / docx / xlsx / pptx，统一返回 `{ ok, format, text, pages?, truncated?, meta? }`。
 *
 * 所有失败（文件不存在、扩展名不支持、文件损坏、超过体积上限）都转成可读的 `ok: false` 结果，
 * 不向调用方抛异常。每个格式都有明确的读取上限，并区分「截断」与「无内容」。
 */

import fs from "node:fs";
import path from "node:path";

import ExcelJS from "exceljs";
import JSZip from "jszip";
import mammoth from "mammoth";

import {
  DEFAULT_MAX_CHARS,
  MAX_OFFICE_FILE_BYTES,
  MAX_PDF_PAGES,
  MAX_PPTX_SLIDES_READ,
  MAX_SLIDE_XML_CHARS,
  MAX_XLSX_CELL_CHARS,
  MAX_XLSX_COLUMNS,
  MAX_XLSX_ROWS_PER_SHEET,
  MAX_XLSX_SHEETS,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_ENTRY_BYTES,
  MAX_ZIP_TOTAL_BYTES,
  type OfficeFormat,
  type OfficeMeta,
  type OfficeReadOptions,
  type OfficeReadResult,
} from "./types.js";

const EXTENSION_FORMATS: Record<string, OfficeFormat> = {
  ".pdf": "pdf",
  ".docx": "docx",
  ".xlsx": "xlsx",
  ".pptx": "pptx",
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), fallback);
}

/** 按扩展名识别办公格式；不认识的扩展名返回 null。 */
export function detectOfficeFormat(filePath: string): OfficeFormat | null {
  return EXTENSION_FORMATS[path.extname(filePath).toLowerCase()] ?? null;
}

/** 按字符上限截断文本，避免切开 UTF-16 代理对；返回是否发生截断。 */
function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = maxChars;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return { text: text.slice(0, cut), truncated: true };
}

function failure(format: OfficeFormat | null, text: string, meta?: OfficeMeta): OfficeReadResult {
  return { ok: false, format, text, meta };
}

/** 读取入口：按扩展名分派，任何异常都转成可读失败结果。 */
export async function readOfficeDocument(
  absolutePath: string,
  opts: OfficeReadOptions = {},
): Promise<OfficeReadResult> {
  if (typeof absolutePath !== "string" || absolutePath.trim() === "") {
    return failure(null, "[office] 读取失败：缺少文件路径。");
  }
  if (!path.isAbsolute(absolutePath)) {
    return failure(null, `[office] 读取失败：路径必须是绝对路径（收到 ${absolutePath}）。`);
  }
  const format = detectOfficeFormat(absolutePath);
  if (!format) {
    const ext = path.extname(absolutePath) || "(无扩展名)";
    return failure(
      null,
      `[office] 不支持的文件类型 ${ext}；支持：.pdf、.docx、.xlsx、.pptx。`,
    );
  }
  const maxBytes = positiveLimit(opts.maxBytes, MAX_OFFICE_FILE_BYTES);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolutePath);
  } catch (err) {
    return failure(format, `[office] 无法读取 ${absolutePath}：${errorText(err)}`);
  }
  if (!stat.isFile()) {
    return failure(
      format,
      `[office] 无法读取 ${absolutePath}：${stat.isDirectory() ? "该路径是目录" : "不是普通文件"}。`,
    );
  }
  if (stat.size > maxBytes) {
    return failure(
      format,
      `[office] ${absolutePath} 大小为 ${stat.size} 字节，超过 ${maxBytes} 字节的读取上限。`,
      { path: absolutePath, bytes: stat.size },
    );
  }
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(absolutePath);
  } catch (err) {
    return failure(format, `[office] 无法读取 ${absolutePath}：${errorText(err)}`, {
      path: absolutePath,
      bytes: stat.size,
    });
  }
  const baseMeta: OfficeMeta = { path: absolutePath, bytes: buffer.length };
  const maxChars = positiveLimit(opts.maxChars, DEFAULT_MAX_CHARS);

  try {
    switch (format) {
      case "pdf":
        return await readPdf(absolutePath, buffer, baseMeta, opts, maxChars);
      case "docx":
        return await readDocx(absolutePath, buffer, baseMeta, maxChars);
      case "xlsx":
        return await readXlsx(absolutePath, buffer, baseMeta, opts, maxChars);
      case "pptx":
        return await readPptx(absolutePath, buffer, baseMeta, opts, maxChars);
    }
  } catch (err) {
    return failure(format, `[office] 解析 ${absolutePath} 失败：${errorText(err)}`, baseMeta);
  }
}

async function readPdf(
  absolutePath: string,
  buffer: Buffer,
  baseMeta: OfficeMeta,
  opts: OfficeReadOptions,
  maxChars: number,
): Promise<OfficeReadResult> {
  const maxPages = positiveLimit(opts.maxPages, MAX_PDF_PAGES);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  let doc: Awaited<typeof loadingTask.promise> | null = null;
  try {
    doc = await loadingTask.promise;
    const totalPages = doc.numPages;
    const pageLimit = Math.min(totalPages, maxPages);
    const pageTexts: string[] = [];
    let truncated = totalPages > maxPages;
    for (let index = 1; index <= pageLimit; index += 1) {
      const page = await doc.getPage(index);
      const content = await page.getTextContent();
      const lines: string[] = [];
      let current = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        current += item.str;
        if (item.hasEOL) {
          lines.push(current);
          current = "";
        }
      }
      if (current !== "") lines.push(current);
      pageTexts.push(lines.join("\n").trim());
    }
    let text = pageTexts.length > 1
      ? pageTexts.map((body, index) => `--- Page ${index + 1} ---\n${body}`).join("\n\n")
      : (pageTexts[0] ?? "");
    const meta: OfficeMeta = { ...baseMeta, pages: totalPages };
    if (text.trim() === "") {
      const notes: string[] = ["该 PDF 没有可提取的文字（可能是扫描件）。"];
      if (truncated) notes.push(`已读取前 ${pageLimit} 页（共 ${totalPages} 页）。`);
      return {
        ok: true,
        format: "pdf",
        text: notes.join("\n"),
        pages: totalPages,
        truncated,
        meta: { ...meta, note: "no extractable text" },
      };
    }
    const capped = capText(text, maxChars);
    text = capped.text;
    if (capped.truncated) {
      truncated = true;
      text += `\n[office] 文本已截断到 ${maxChars} 字符。`;
    }
    if (totalPages > maxPages) {
      text += `\n[office] 页数已截断：只读取了前 ${maxPages} 页（共 ${totalPages} 页）。`;
    }
    return {
      ok: true,
      format: "pdf",
      text,
      pages: totalPages,
      truncated,
      meta: truncated ? { ...meta, note: "truncated" } : meta,
    };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const hint = name === "PasswordException" ? "PDF 已加密，无法读取。" : `PDF 解析失败：${errorText(err)}`;
    return failure("pdf", `[office] ${absolutePath}：${hint}`, baseMeta);
  } finally {
    if (doc) {
      try {
        await doc.destroy();
      } catch {
        // 文档已损坏时清理也可能报错，忽略。
      }
    }
    try {
      await loadingTask.destroy();
    } catch {
      // 同上。
    }
  }
}

async function readDocx(
  absolutePath: string,
  buffer: Buffer,
  baseMeta: OfficeMeta,
  maxChars: number,
): Promise<OfficeReadResult> {
  const result = await mammoth.extractRawText({ buffer });
  let text = result.value.replace(/\r\n/g, "\n").trim();
  const paragraphs = text === "" ? 0 : text.split(/\n+/).filter((line) => line.trim() !== "").length;
  const meta: OfficeMeta = { ...baseMeta, paragraphs };
  if (text === "") {
    return {
      ok: true,
      format: "docx",
      text: "该 DOCX 没有可提取的文字。",
      truncated: false,
      meta: { ...meta, note: "no extractable text" },
    };
  }
  const capped = capText(text, maxChars);
  text = capped.text;
  if (capped.truncated) text += `\n[office] 文本已截断到 ${maxChars} 字符。`;
  return {
    ok: true,
    format: "docx",
    text,
    truncated: capped.truncated,
    meta: capped.truncated ? { ...meta, note: "truncated" } : meta,
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 把 exceljs 单元格值转成可读文本，覆盖富文本、公式、超链接、日期、错误等形态。 */
function cellToText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())} `
      + `${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(value.getSeconds())}`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.richText)) {
      return record.richText
        .map((run) => (run && typeof run === "object" && typeof (run as Record<string, unknown>).text === "string"
          ? (run as Record<string, unknown>).text as string
          : ""))
        .join("");
    }
    if (typeof record.text === "string") return record.text;
    if ("result" in record && record.result !== undefined && record.result !== null) {
      return cellToText(record.result);
    }
    if ("error" in record) return `#${String(record.error)}`;
  }
  return "";
}

function markdownCell(text: string): string {
  const clipped = text.length > MAX_XLSX_CELL_CHARS
    ? `${text.slice(0, MAX_XLSX_CELL_CHARS)}…`
    : text;
  return clipped.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

async function readXlsx(
  absolutePath: string,
  buffer: Buffer,
  baseMeta: OfficeMeta,
  opts: OfficeReadOptions,
  maxChars: number,
): Promise<OfficeReadResult> {
  const maxSheets = positiveLimit(opts.maxSheets, MAX_XLSX_SHEETS);
  const maxRows = positiveLimit(opts.maxRowsPerSheet, MAX_XLSX_ROWS_PER_SHEET);
  const workbook = new ExcelJS.Workbook();
  // exceljs 的 d.ts 自带 shadow 的 Buffer 声明，与 Node 的 Buffer 类型不兼容；运行时接受 Node Buffer。
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const worksheets = workbook.worksheets;
  const totalSheets = worksheets.length;
  const picked = worksheets.slice(0, maxSheets);
  const sheetNames: string[] = [];
  const blocks: string[] = [];
  const notes: string[] = [];
  let truncated = totalSheets > maxSheets;
  if (truncated) notes.push(`共 ${totalSheets} 个工作表，只读取了前 ${maxSheets} 个。`);

  for (const sheet of picked) {
    sheetNames.push(sheet.name);
    const columns = Math.min(sheet.columnCount || 0, MAX_XLSX_COLUMNS);
    const rowCount = Math.min(sheet.rowCount || 0, maxRows);
    if ((sheet.columnCount || 0) > columns || (sheet.rowCount || 0) > rowCount) {
      truncated = true;
    }
    const lines: string[] = [`## 工作表: ${sheet.name}`];
    if (columns === 0 || rowCount === 0) {
      lines.push("（空工作表）");
    } else {
      const matrix: string[][] = [];
      for (let r = 1; r <= rowCount; r += 1) {
        const row = sheet.getRow(r);
        const cells: string[] = [];
        for (let c = 1; c <= columns; c += 1) {
          cells.push(markdownCell(cellToText(row.getCell(c).value)));
        }
        matrix.push(cells);
      }
      lines.push(`| ${matrix[0].join(" | ")} |`);
      lines.push(`| ${matrix[0].map(() => "---").join(" | ")} |`);
      for (let r = 1; r < matrix.length; r += 1) {
        lines.push(`| ${matrix[r].join(" | ")} |`);
      }
      if ((sheet.rowCount || 0) > rowCount) {
        lines.push(`（该工作表共 ${sheet.rowCount} 行，已截断到前 ${rowCount} 行）`);
      }
      if ((sheet.columnCount || 0) > columns) {
        lines.push(`（该工作表共 ${sheet.columnCount} 列，已截断到前 ${columns} 列）`);
      }
    }
    blocks.push(lines.join("\n"));
  }

  let text = blocks.join("\n\n");
  if (text.trim() === "") {
    return {
      ok: true,
      format: "xlsx",
      text: totalSheets === 0 ? "该 XLSX 没有工作表。" : "该 XLSX 没有可提取的单元格内容。",
      truncated: false,
      meta: { ...baseMeta, sheets: sheetNames, note: "no extractable text" },
    };
  }
  const capped = capText(text, maxChars);
  text = capped.text;
  if (capped.truncated) truncated = true;
  if (notes.length) text += `\n\n${notes.map((note) => `[office] ${note}`).join("\n")}`;
  if (capped.truncated) text += `\n[office] 文本已截断到 ${maxChars} 字符。`;
  return {
    ok: true,
    format: "xlsx",
    text,
    truncated,
    meta: truncated ? { ...baseMeta, sheets: sheetNames, note: "truncated" } : { ...baseMeta, sheets: sheetNames },
  };
}

const XML_ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return XML_ENTITIES[entity] ?? match;
  });
}

/**
 * 从 slide XML 提取文本：按 `<a:p>` 分段，段内按顺序收集 `<a:t>` 文本与 `<a:br/>` 换行。
 * 只处理纯文本，不含表格外的图形/备注。
 */
function extractSlideText(xml: string): string {
  const paragraphs: string[] = [];
  const paragraphRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  const tokenRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/g;
  let paragraphMatch: RegExpExecArray | null;
  while ((paragraphMatch = paragraphRe.exec(xml)) !== null) {
    const body = paragraphMatch[1];
    let line = "";
    let tokenMatch: RegExpExecArray | null;
    while ((tokenMatch = tokenRe.exec(body)) !== null) {
      if (tokenMatch[1] !== undefined) line += decodeXmlEntities(tokenMatch[1]);
      else line += "\n";
    }
    paragraphs.push(line);
  }
  if (paragraphs.length === 0) {
    let line = "";
    let tokenMatch: RegExpExecArray | null;
    while ((tokenMatch = tokenRe.exec(xml)) !== null) {
      if (tokenMatch[1] !== undefined) line += decodeXmlEntities(tokenMatch[1]);
    }
    if (line !== "") paragraphs.push(line);
  }
  return paragraphs.join("\n").trim();
}

interface ZipEntryInternals {
  _data?: { uncompressedSize?: number };
}

function zipEntrySize(entry: JSZip.JSZipObject): number | null {
  const internals = entry as unknown as ZipEntryInternals;
  const size = internals._data?.uncompressedSize;
  return typeof size === "number" && Number.isFinite(size) ? size : null;
}

async function readPptx(
  absolutePath: string,
  buffer: Buffer,
  baseMeta: OfficeMeta,
  opts: OfficeReadOptions,
  maxChars: number,
): Promise<OfficeReadResult> {
  const maxSlides = positiveLimit(opts.maxPages, MAX_PPTX_SLIDES_READ);
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: false });
  const entries = Object.values(zip.files);
  if (entries.length > MAX_ZIP_ENTRIES) {
    return failure(
      "pptx",
      `[office] ${absolutePath}：压缩包条目数 ${entries.length} 超过上限 ${MAX_ZIP_ENTRIES}。`,
      baseMeta,
    );
  }
  let totalSize = 0;
  const slides: Array<{ index: number; entry: JSZip.JSZipObject }> = [];
  for (const entry of entries) {
    const size = zipEntrySize(entry);
    if (size !== null) {
      if (size > MAX_ZIP_ENTRY_BYTES) {
        return failure(
          "pptx",
          `[office] ${absolutePath}：条目 ${entry.name} 解压后 ${size} 字节，超过单条目上限 ${MAX_ZIP_ENTRY_BYTES}。`,
          baseMeta,
        );
      }
      totalSize += size;
      if (totalSize > MAX_ZIP_TOTAL_BYTES) {
        return failure(
          "pptx",
          `[office] ${absolutePath}：解压后总大小超过上限 ${MAX_ZIP_TOTAL_BYTES} 字节（可能是压缩炸弹）。`,
          baseMeta,
        );
      }
    }
    const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(entry.name);
    if (match) slides.push({ index: Number(match[1]), entry });
  }
  if (slides.length === 0) {
    return failure("pptx", `[office] ${absolutePath}：不是有效的 PPTX（未找到 ppt/slides/slide*.xml）。`, baseMeta);
  }
  slides.sort((a, b) => a.index - b.index);
  const totalSlides = slides.length;
  const picked = slides.slice(0, maxSlides);
  let truncated = totalSlides > maxSlides;
  const blocks: string[] = [];
  for (let i = 0; i < picked.length; i += 1) {
    const slide = picked[i];
    const xml = await slide.entry.async("string");
    if (xml.length > MAX_SLIDE_XML_CHARS) {
      truncated = true;
      blocks.push(`--- Slide ${i + 1} ---\n[office] 该页 XML 过大（${xml.length} 字符），已跳过。`);
      continue;
    }
    const body = extractSlideText(xml);
    blocks.push(`--- Slide ${i + 1} ---\n${body === "" ? "（本页无文字）" : body}`);
  }
  let text = blocks.join("\n\n");
  const capped = capText(text, maxChars);
  text = capped.text;
  if (capped.truncated) truncated = true;
  if (capped.truncated) text += `\n[office] 文本已截断到 ${maxChars} 字符。`;
  if (totalSlides > maxSlides) text += `\n[office] 页数已截断：只读取了前 ${maxSlides} 页（共 ${totalSlides} 页）。`;
  return {
    ok: true,
    format: "pptx",
    text,
    pages: totalSlides,
    truncated,
    meta: truncated ? { ...baseMeta, pages: totalSlides, note: "truncated" } : { ...baseMeta, pages: totalSlides },
  };
}
