/**
 * 办公文档工具入口：暴露读/写能力，并提供可直接挂进工具注册表的 `OFFICE_TOOL` 定义。
 *
 * `runOfficeTool` 负责路径边界校验（复用 `resolvePath`）、参数与 spec 的运行时校验，
 * 再把执行交给 `readOfficeDocument` / `createDocx` / `createPptx` / `createXlsx` / `createPdf`。
 * 所有失败都返回 `{ ok: false, text }`，不向调用方抛异常。
 */

import fs from "node:fs";
import path from "node:path";

import type { ContentPart } from "../types.js";
import { errorText, resolvePath } from "../tools/paths.js";
import {
  createDocx,
  createPdf,
  createPptx,
  createXlsx,
  findCjkFont,
} from "./create.js";
import { detectOfficeFormat, readOfficeDocument } from "./read.js";
import {
  MAX_CREATE_CELL_CHARS,
  MAX_CREATE_COLUMNS,
  MAX_CREATE_ITEM_CHARS,
  MAX_CREATE_ITEMS_PER_SECTION,
  MAX_CREATE_ROWS_PER_SHEET,
  MAX_CREATE_SECTIONS,
  MAX_CREATE_SHEETS,
  MAX_CREATE_SLIDES,
  MAX_CREATE_TABLE_COLUMNS,
  MAX_CREATE_TABLE_ROWS,
  MAX_CREATE_TOTAL_CHARS,
  OFFICE_FORMATS,
  type DocxSectionSpec,
  type DocxSpec,
  type DocxTableSpec,
  type OfficeFormat,
  type OfficeWriteResult,
  type PdfSectionSpec,
  type PdfSpec,
  type PptxSlideSpec,
  type PptxSpec,
  type XlsxSheetSpec,
  type XlsxSpec,
} from "./types.js";

export * from "./types.js";
export * from "./read.js";
export * from "./create.js";
export { findCjkFont };

export interface OfficeToolOptions {
  workdir: string;
  /** Additional writable directories allowed outside the workdir. */
  extraDirs?: string[];
}

export interface OfficeToolOutcome {
  ok: boolean;
  text: string;
  parts?: ContentPart[];
}

const OFFICE_ACTIONS = ["read", "create"] as const;
type OfficeAction = (typeof OFFICE_ACTIONS)[number];

const INVALID_SHEET_CHARS = /[\\/?*[\]:]/;

export const OFFICE_TOOL = {
  type: "function",
  function: {
    name: "office",
    description:
      "Read or create office documents (办公文档、PDF、Word docx 文档、Excel xlsx 表格 spreadsheet、PowerPoint pptx 演示文稿 slides、幻灯片 PPT) inside the working directory. "
      + "action \"read\" extracts plain text (PDF pages with a page cap, DOCX paragraphs, XLSX sheets as Markdown tables, PPTX slide text) "
      + "and reports the file path, byte size, page count and whether output was truncated. "
      + "action \"create\" requires \"format\" and \"spec\": "
      + "docx/pdf spec = { title?, sections: [{ heading?, paragraphs?, bullets?, table? (docx only: { headers, rows }) }] }; "
      + "pptx spec = { title?, slides: [{ title?, bullets?, notes?, layout? (\"title\"|\"titleBullets\"|\"section\") }] }; "
      + "xlsx spec = { sheets: [{ name, rows: [[string|number|null]], header?, columnWidths? }] }. "
      + "Creation writes a real file; PDF embeds a detected CJK font and fails clearly if none is available. "
      + "Paths are relative to the working directory; paths outside the working directory or its added directories are refused.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...OFFICE_ACTIONS],
          description: "read or create.",
        },
        format: {
          type: "string",
          enum: [...OFFICE_FORMATS],
          description: "Document format. Required for create; optional for read (must match the file extension if given).",
        },
        path: {
          type: "string",
          description: "File path relative to the working directory (absolute paths only inside an added directory).",
        },
        spec: {
          type: "object",
          description:
            "Content for create: docx/pdf { title?, sections: [{ heading?, paragraphs?, bullets?, table? }] }; "
            + "pptx { title?, slides: [{ title?, bullets?, notes?, layout? }] }; "
            + "xlsx { sheets: [{ name, rows, header?, columnWidths? }] }.",
        },
      },
      required: ["action", "path"],
      additionalProperties: false,
    },
  },
};

class SpecError extends Error {}

function specFail(message: string): never {
  throw new SpecError(message);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) specFail(`${where} 必须是对象`);
  return record;
}

class TextBudget {
  private used = 0;

  take(value: unknown, where: string, maxLength: number): string {
    if (typeof value !== "string") specFail(`${where} 必须是字符串`);
    if (value.length > maxLength) specFail(`${where} 超过 ${maxLength} 字符上限`);
    this.used += value.length;
    if (this.used > MAX_CREATE_TOTAL_CHARS) {
      specFail(`spec 文本总量超过 ${MAX_CREATE_TOTAL_CHARS} 字符上限`);
    }
    return value;
  }

  optionalText(record: Record<string, unknown>, key: string, where: string, maxLength = MAX_CREATE_ITEM_CHARS): string | undefined {
    const value = record[key];
    if (value === undefined || value === null) return undefined;
    return this.take(value, `${where}.${key}`, maxLength);
  }
}

function requiredArray(record: Record<string, unknown>, key: string, where: string, maxItems: number): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) specFail(`${where}.${key} 必须是数组`);
  if (value.length > maxItems) specFail(`${where}.${key} 最多 ${maxItems} 项`);
  return value;
}

function optionalArray(record: Record<string, unknown>, key: string, where: string, maxItems: number): unknown[] | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) specFail(`${where}.${key} 必须是数组`);
  if (value.length > maxItems) specFail(`${where}.${key} 最多 ${maxItems} 项`);
  return value;
}

function textArray(
  record: Record<string, unknown>,
  key: string,
  where: string,
  budget: TextBudget,
  maxItems: number,
  required = false,
): string[] | undefined {
  const list = required
    ? requiredArray(record, key, where, maxItems)
    : optionalArray(record, key, where, maxItems);
  if (list === undefined) return undefined;
  return list.map((item, index) => budget.take(item, `${where}.${key}[${index}]`, MAX_CREATE_ITEM_CHARS));
}

function parseDocxTable(raw: unknown, where: string, budget: TextBudget): DocxTableSpec {
  const record = requireRecord(raw, where);
  const headerList = requiredArray(record, "headers", where, MAX_CREATE_TABLE_COLUMNS);
  if (headerList.length === 0) specFail(`${where}.headers 不能为空`);
  const headers = headerList.map((item, index) =>
    budget.take(item, `${where}.headers[${index}]`, MAX_CREATE_ITEM_CHARS));
  const rowList = requiredArray(record, "rows", where, MAX_CREATE_TABLE_ROWS);
  const rows = rowList.map((rawRow, rowIndex) => {
    const rowWhere = `${where}.rows[${rowIndex}]`;
    if (!Array.isArray(rawRow)) specFail(`${rowWhere} 必须是数组`);
    if (rawRow.length !== headers.length) {
      specFail(`${rowWhere} 有 ${rawRow.length} 列，与表头的 ${headers.length} 列不一致`);
    }
    return rawRow.map((cell, colIndex) =>
      budget.take(cell, `${rowWhere}[${colIndex}]`, MAX_CREATE_ITEM_CHARS));
  });
  return { headers, rows };
}

function parseDocxSection(raw: unknown, where: string, budget: TextBudget): DocxSectionSpec {
  const record = requireRecord(raw, where);
  const section: DocxSectionSpec = {};
  const heading = budget.optionalText(record, "heading", where);
  if (heading !== undefined) section.heading = heading;
  const paragraphs = textArray(record, "paragraphs", where, budget, MAX_CREATE_ITEMS_PER_SECTION);
  if (paragraphs !== undefined) section.paragraphs = paragraphs;
  const bullets = textArray(record, "bullets", where, budget, MAX_CREATE_ITEMS_PER_SECTION);
  if (bullets !== undefined) section.bullets = bullets;
  if (record.table !== undefined && record.table !== null) {
    section.table = parseDocxTable(record.table, `${where}.table`, budget);
  }
  return section;
}

function parseDocxSpec(raw: unknown): DocxSpec {
  const record = requireRecord(raw, "spec");
  const budget = new TextBudget();
  const spec: DocxSpec = { sections: [] };
  const title = budget.optionalText(record, "title", "spec");
  if (title !== undefined) spec.title = title;
  const sections = requiredArray(record, "sections", "spec", MAX_CREATE_SECTIONS);
  spec.sections = sections.map((section, index) =>
    parseDocxSection(section, `spec.sections[${index}]`, budget));
  return spec;
}

function parsePdfSection(raw: unknown, where: string, budget: TextBudget): PdfSectionSpec {
  const record = requireRecord(raw, where);
  const section: PdfSectionSpec = {};
  const heading = budget.optionalText(record, "heading", where);
  if (heading !== undefined) section.heading = heading;
  const paragraphs = textArray(record, "paragraphs", where, budget, MAX_CREATE_ITEMS_PER_SECTION);
  if (paragraphs !== undefined) section.paragraphs = paragraphs;
  const bullets = textArray(record, "bullets", where, budget, MAX_CREATE_ITEMS_PER_SECTION);
  if (bullets !== undefined) section.bullets = bullets;
  return section;
}

function parsePdfSpec(raw: unknown): PdfSpec {
  const record = requireRecord(raw, "spec");
  const budget = new TextBudget();
  const spec: PdfSpec = { sections: [] };
  const title = budget.optionalText(record, "title", "spec");
  if (title !== undefined) spec.title = title;
  const sections = requiredArray(record, "sections", "spec", MAX_CREATE_SECTIONS);
  spec.sections = sections.map((section, index) =>
    parsePdfSection(section, `spec.sections[${index}]`, budget));
  return spec;
}

function parsePptxSlide(raw: unknown, where: string, budget: TextBudget): PptxSlideSpec {
  const record = requireRecord(raw, where);
  const slide: PptxSlideSpec = {};
  const title = budget.optionalText(record, "title", where);
  if (title !== undefined) slide.title = title;
  const bullets = textArray(record, "bullets", where, budget, MAX_CREATE_ITEMS_PER_SECTION);
  if (bullets !== undefined) slide.bullets = bullets;
  const notes = budget.optionalText(record, "notes", where);
  if (notes !== undefined) slide.notes = notes;
  const layout = record.layout;
  if (layout !== undefined && layout !== null) {
    if (layout !== "title" && layout !== "titleBullets" && layout !== "section") {
      specFail(`${where}.layout 必须是 "title" | "titleBullets" | "section"`);
    }
    slide.layout = layout;
  }
  return slide;
}

function parsePptxSpec(raw: unknown): PptxSpec {
  const record = requireRecord(raw, "spec");
  const budget = new TextBudget();
  const spec: PptxSpec = { slides: [] };
  const title = budget.optionalText(record, "title", "spec");
  if (title !== undefined) spec.title = title;
  const slides = requiredArray(record, "slides", "spec", MAX_CREATE_SLIDES);
  if (slides.length === 0) specFail("spec.slides 至少需要 1 页");
  spec.slides = slides.map((slide, index) =>
    parsePptxSlide(slide, `spec.slides[${index}]`, budget));
  return spec;
}

function parseXlsxSheet(raw: unknown, where: string, budget: TextBudget, seenNames: Set<string>): XlsxSheetSpec {
  const record = requireRecord(raw, where);
  const nameValue = record.name;
  if (typeof nameValue !== "string" || nameValue.trim() === "") specFail(`${where}.name 必须是非空字符串`);
  if (nameValue.length > 31) specFail(`${where}.name 超过 31 个字符`);
  if (INVALID_SHEET_CHARS.test(nameValue)) {
    specFail(`${where}.name 含有 Excel 不允许的字符（\\ / ? * [ ] :）`);
  }
  const key = nameValue.toLowerCase();
  if (seenNames.has(key)) specFail(`${where}.name "${nameValue}" 与前面的工作表重名`);
  seenNames.add(key);

  const sheet: XlsxSheetSpec = { name: nameValue, rows: [] };
  const header = textArray(record, "header", where, budget, MAX_CREATE_COLUMNS);
  if (header !== undefined) {
    if (header.length === 0) specFail(`${where}.header 不能为空`);
    sheet.header = header;
  }
  const rawRows = requiredArray(record, "rows", where, MAX_CREATE_ROWS_PER_SHEET);
  sheet.rows = rawRows.map((rawRow, rowIndex) => {
    const rowWhere = `${where}.rows[${rowIndex}]`;
    if (!Array.isArray(rawRow)) specFail(`${rowWhere} 必须是数组`);
    if (rawRow.length > MAX_CREATE_COLUMNS) specFail(`${rowWhere} 超过 ${MAX_CREATE_COLUMNS} 列上限`);
    return rawRow.map((cell, colIndex) => {
      if (cell === null) return null;
      if (typeof cell === "string") {
        return budget.take(cell, `${rowWhere}[${colIndex}]`, MAX_CREATE_CELL_CHARS);
      }
      if (typeof cell === "number") {
        if (!Number.isFinite(cell)) specFail(`${rowWhere}[${colIndex}] 必须是有限数字`);
        return cell;
      }
      return specFail(`${rowWhere}[${colIndex}] 必须是字符串、数字或 null`);
    });
  });
  const widths = optionalArray(record, "columnWidths", where, MAX_CREATE_COLUMNS);
  if (widths !== undefined) {
    sheet.columnWidths = widths.map((widthValue, index) => {
      if (typeof widthValue !== "number" || !Number.isFinite(widthValue) || widthValue <= 0 || widthValue > 255) {
        specFail(`${where}.columnWidths[${index}] 必须是 0 到 255 之间的数字`);
      }
      return widthValue;
    });
  }
  return sheet;
}

function parseXlsxSpec(raw: unknown): XlsxSpec {
  const record = requireRecord(raw, "spec");
  const budget = new TextBudget();
  const seenNames = new Set<string>();
  const sheets = requiredArray(record, "sheets", "spec", MAX_CREATE_SHEETS);
  if (sheets.length === 0) specFail("spec.sheets 至少需要 1 个工作表");
  return {
    sheets: sheets.map((sheet, index) =>
      parseXlsxSheet(sheet, `spec.sheets[${index}]`, budget, seenNames)),
  };
}

function parseSpec(format: OfficeFormat, raw: unknown): DocxSpec | PdfSpec | PptxSpec | XlsxSpec {
  if (raw === undefined || raw === null) specFail("create 需要 spec 对象");
  switch (format) {
    case "docx":
      return parseDocxSpec(raw);
    case "pdf":
      return parsePdfSpec(raw);
    case "pptx":
      return parsePptxSpec(raw);
    case "xlsx":
      return parseXlsxSpec(raw);
  }
}

function isOfficeFormat(value: unknown): value is OfficeFormat {
  return typeof value === "string" && (OFFICE_FORMATS as readonly string[]).includes(value);
}

function readHeader(relative: string, format: OfficeFormat, result: Awaited<ReturnType<typeof readOfficeDocument>>): string[] {
  const lines = [`[office] read ${relative}`, `format: ${format}`];
  if (typeof result.meta?.bytes === "number") lines.push(`bytes: ${result.meta.bytes}`);
  if (typeof result.pages === "number") lines.push(`pages: ${result.pages}`);
  if (result.truncated !== undefined) lines.push(`truncated: ${result.truncated ? "yes" : "no"}`);
  if (result.meta?.sheets && result.meta.sheets.length > 0) {
    lines.push(`sheets: ${result.meta.sheets.join(", ")}`);
  }
  if (typeof result.meta?.paragraphs === "number") lines.push(`paragraphs: ${result.meta.paragraphs}`);
  return lines;
}

/**
 * 纯执行入口：校验 action / format / path / spec，调用对应实现。
 * 返回 `{ ok, text }`；read 与 create 的文本均包含路径、字节数、页数或截断情况。
 */
export async function runOfficeTool(rawArgs: unknown, options: OfficeToolOptions): Promise<OfficeToolOutcome> {
  const args = asRecord(rawArgs);
  if (!args) return { ok: false, text: "[office] 参数必须是对象。" };
  const action = args.action;
  if (typeof action !== "string" || !(OFFICE_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, text: '[office] action 必须是 "read" 或 "create"。' };
  }
  const workdir = typeof options?.workdir === "string" ? options.workdir : "";
  if (workdir.trim() === "") return { ok: false, text: "[office] 工作目录未配置。" };

  let resolved: ReturnType<typeof resolvePath>;
  try {
    resolved = resolvePath(workdir, args.path, options.extraDirs ?? []);
  } catch (err) {
    return { ok: false, text: `[office] 路径无效：${errorText(err)}` };
  }

  const rawFormat = args.format;
  if (rawFormat !== undefined && rawFormat !== null && !isOfficeFormat(rawFormat)) {
    return { ok: false, text: `[office] format 必须是 ${OFFICE_FORMATS.join(" | ")} 之一。` };
  }
  const givenFormat: OfficeFormat | undefined = isOfficeFormat(rawFormat) ? rawFormat : undefined;

  if ((action as OfficeAction) === "read") {
    const detected = detectOfficeFormat(resolved.absolute);
    if (givenFormat && detected && givenFormat !== detected) {
      return {
        ok: false,
        text: `[office] format "${givenFormat}" 与文件扩展名不符（${resolved.relative} 实际为 ${detected}）。`,
      };
    }
    const format = givenFormat ?? detected;
    if (!format) {
      return {
        ok: false,
        text: `[office] 不支持的文件类型 ${path.extname(resolved.absolute) || "(无扩展名)"}；支持：${OFFICE_FORMATS.map((item) => `.${item}`).join("、")}。`,
      };
    }
    const result = await readOfficeDocument(resolved.absolute);
    if (!result.ok) return { ok: false, text: result.text };
    const header = readHeader(resolved.relative, format, result);
    return { ok: true, text: `${header.join("\n")}\n---\n${result.text}` };
  }

  // create
  if (!givenFormat) return { ok: false, text: "[office] create 需要 format（pdf | docx | pptx | xlsx）。" };
  let outputPath = resolved.absolute;
  if (path.resolve(outputPath) === path.resolve(workdir) || resolved.relative === "." || resolved.relative === "") {
    return { ok: false, text: "[office] 输出路径不能是工作目录本身，请填写文件名。" };
  }
  const ext = path.extname(outputPath);
  if (ext === "") {
    outputPath = `${outputPath}.${givenFormat}`;
  } else if (ext.toLowerCase() !== `.${givenFormat}`) {
    return {
      ok: false,
      text: `[office] 输出路径扩展名 ${ext} 与 format "${givenFormat}" 不一致（应为 .${givenFormat}）。`,
    };
  }
  // Re-check the boundary on the final name, not only the parent: appending an extension to an
  // added directory root would otherwise place the file next to that root, outside it.
  const finalInput = path.isAbsolute(resolved.relative)
    ? outputPath
    : ext === "" ? `${resolved.relative}.${givenFormat}` : resolved.relative;
  let finalResolved;
  try {
    finalResolved = resolvePath(workdir, finalInput, options.extraDirs ?? []);
  } catch (err) {
    return { ok: false, text: `[office] 输出路径无效：${errorText(err)}` };
  }
  if (path.resolve(finalResolved.absolute) === path.resolve(workdir) || finalResolved.relative === "." || finalResolved.relative === "") {
    return { ok: false, text: "[office] 输出路径不能是工作目录本身，请填写文件名。" };
  }
  outputPath = finalResolved.absolute;
  try {
    const target = fs.lstatSync(outputPath);
    if (target.isSymbolicLink()) {
      return { ok: false, text: `[office] 输出路径是符号链接，拒绝写入：${outputPath}` };
    }
    if (!target.isFile()) {
      return { ok: false, text: `[office] 输出路径不是普通文件：${outputPath}` };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, text: `[office] 无法检查输出路径：${errorText(err)}` };
    }
  }
  let parsed: DocxSpec | PdfSpec | PptxSpec | XlsxSpec;
  try {
    parsed = parseSpec(givenFormat, args.spec);
  } catch (err) {
    if (err instanceof SpecError) return { ok: false, text: `[office] spec 无效：${err.message}。` };
    throw err;
  }
  let result: OfficeWriteResult;
  switch (givenFormat) {
    case "docx":
      result = await createDocx(outputPath, parsed as DocxSpec);
      break;
    case "pdf":
      result = await createPdf(outputPath, parsed as PdfSpec);
      break;
    case "pptx":
      result = await createPptx(outputPath, parsed as PptxSpec);
      break;
    case "xlsx":
      result = await createXlsx(outputPath, parsed as XlsxSpec);
      break;
  }
  if (!result.ok) return { ok: false, text: result.text };
  return { ok: true, text: result.text };
}
