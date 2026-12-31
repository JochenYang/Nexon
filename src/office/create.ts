/**
 * 生成办公文档：docx / pptx / xlsx / pdf。
 *
 * 每个生成函数接收已解析的绝对路径与调用方校验过的 spec，返回 `{ ok, path, bytes, text }`；
 * 失败（目录不存在、扩展名不符、字体缺失、写入错误等）一律转为可读结果，不抛异常。
 * 路径边界校验由 `runOfficeTool` 通过 `resolvePath` 完成，这里只检查输出路径本身是否可写。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  AlignmentType,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";

import type {
  DocxSpec,
  OfficeFormat,
  OfficeWriteResult,
  PdfSpec,
  PptxSpec,
  XlsxSpec,
} from "./types.js";

/** 生成的 Word/PPT 使用的中文字体名；由 Office 打开时按系统字体解析。 */
export const DOCX_FONT = "Microsoft YaHei";
export const PPTX_FONT = "Microsoft YaHei";
/** 单个 PDF 页面尺寸与边距（A4 点）。 */
const PDF_PAGE_MARGIN = 56;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function failed(absolutePath: string, message: string): OfficeWriteResult {
  return { ok: false, path: absolutePath, bytes: 0, text: message, error: message };
}

/** 检查输出路径：必须是绝对路径、扩展名匹配、父目录存在、目标不是目录。 */
function checkOutputPath(absolutePath: string, format: OfficeFormat): string | null {
  if (typeof absolutePath !== "string" || absolutePath.trim() === "") return "输出路径为空";
  if (!path.isAbsolute(absolutePath)) return `输出路径必须是绝对路径（收到 ${absolutePath}）`;
  const ext = path.extname(absolutePath).toLowerCase();
  if (ext !== `.${format}`) {
    return `输出路径扩展名必须为 .${format}（收到 ${ext || "无扩展名"}）`;
  }
  const parent = path.dirname(absolutePath);
  let parentStat: fs.Stats;
  try {
    parentStat = fs.statSync(parent);
  } catch {
    return `目标目录不存在：${parent}`;
  }
  if (!parentStat.isDirectory()) return `目标目录不是文件夹：${parent}`;
  try {
    // lstat, not stat: writing through an existing symlink would escape the folder boundary.
    const target = fs.lstatSync(absolutePath);
    if (target.isSymbolicLink()) return `目标路径是符号链接，拒绝写入：${absolutePath}`;
    if (target.isDirectory()) return `目标路径是一个目录：${absolutePath}`;
    if (!target.isFile()) return `目标路径不是普通文件：${absolutePath}`;
  } catch {
    // 目标不存在是常态，继续。
  }
  return null;
}

function okResult(absolutePath: string, bytes: number, text: string): OfficeWriteResult {
  return { ok: true, path: absolutePath, bytes, text };
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

/** 生成 .docx，支持标题、章节标题、段落、项目符号与表格，默认中文字体 Microsoft YaHei。 */
export async function createDocx(absolutePath: string, spec: DocxSpec): Promise<OfficeWriteResult> {
  const pathError = checkOutputPath(absolutePath, "docx");
  if (pathError) return failed(absolutePath, `[office] 生成 DOCX 失败：${pathError}。`);
  try {
    const font = { ascii: DOCX_FONT, hAnsi: DOCX_FONT, eastAsia: DOCX_FONT };
    const children: Array<Paragraph | Table> = [];
    if (typeof spec.title === "string" && spec.title.trim() !== "") {
      children.push(
        new Paragraph({
          heading: HeadingLevel.TITLE,
          alignment: AlignmentType.CENTER,
          children: [new TextRun({ text: spec.title, font, bold: true })],
        }),
      );
    }
    let tableCount = 0;
    for (const section of spec.sections) {
      if (typeof section.heading === "string" && section.heading.trim() !== "") {
        children.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_1,
            spacing: { before: 240, after: 120 },
            children: [new TextRun({ text: section.heading, font, bold: true })],
          }),
        );
      }
      for (const paragraph of section.paragraphs ?? []) {
        children.push(new Paragraph({ children: [new TextRun({ text: paragraph, font })] }));
      }
      for (const bullet of section.bullets ?? []) {
        children.push(
          new Paragraph({
            bullet: { level: 0 },
            children: [new TextRun({ text: bullet, font })],
          }),
        );
      }
      if (section.table) {
        tableCount += 1;
        const headerRow = new TableRow({
          tableHeader: true,
          children: section.table.headers.map(
            (header) => new TableCell({
              children: [
                new Paragraph({
                  children: [new TextRun({ text: header, font, bold: true })],
                }),
              ],
            }),
          ),
        });
        const bodyRows = section.table.rows.map(
          (row) => new TableRow({
            children: row.map(
              (cell) => new TableCell({
                children: [new Paragraph({ children: [new TextRun({ text: cell, font })] })],
              }),
            ),
          }),
        );
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [headerRow, ...bodyRows],
          }),
        );
        // 表格与后续内容之间留一个空段落，避免 Word 把相邻表格合并。
        children.push(new Paragraph({ children: [] }));
      }
    }
    if (children.length === 0) {
      children.push(new Paragraph({ children: [new TextRun({ text: "", font })] }));
    }
    const doc = new Document({
      creator: "Nexon",
      title: spec.title ?? "Document",
      styles: { default: { document: { run: { font, size: 22 } } } },
      sections: [{ children }],
    });
    const buffer = await Packer.toBuffer(doc);
    fs.writeFileSync(absolutePath, buffer);
    const summary = `已生成 DOCX：${absolutePath}（${buffer.length} 字节，`
      + `${spec.sections.length} 个章节，${tableCount} 张表格，字体 ${DOCX_FONT}）。`;
    return okResult(absolutePath, buffer.length, summary);
  } catch (err) {
    return failed(absolutePath, `[office] 生成 DOCX 失败（${absolutePath}）：${errorText(err)}`);
  }
}

// ---------------------------------------------------------------------------
// PPTX
// ---------------------------------------------------------------------------

/** 只声明实际用到的 pptxgenjs 表面；其自带 d.ts 的默认导出在 NodeNext 下无法直接构造。 */
interface PptxTextItem {
  text: string;
  options?: Record<string, unknown>;
}

interface PptxSlideLike {
  addText(text: string | PptxTextItem[], options?: Record<string, unknown>): PptxSlideLike;
  addNotes(notes: string): PptxSlideLike;
}

interface PptxPresentationLike {
  layout: string;
  title: string;
  author: string;
  addSlide(): PptxSlideLike;
  write(props?: { outputType?: string }): Promise<unknown>;
}

type PptxConstructor = new () => PptxPresentationLike;

async function loadPptxConstructor(): Promise<PptxConstructor> {
  const mod = await import("pptxgenjs");
  const candidate = (mod as unknown as { default?: PptxConstructor }).default ?? mod;
  if (typeof candidate !== "function") throw new Error("pptxgenjs 模块没有导出构造函数");
  return candidate as unknown as PptxConstructor;
}

function asBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === "string") return Buffer.from(data, "binary");
  throw new Error("pptxgenjs 返回了无法识别的二进制类型");
}

/** 生成 16:9 的 .pptx，支持标题页、章节页、标题+要点页与演讲者备注。 */
export async function createPptx(absolutePath: string, spec: PptxSpec): Promise<OfficeWriteResult> {
  const pathError = checkOutputPath(absolutePath, "pptx");
  if (pathError) return failed(absolutePath, `[office] 生成 PPTX 失败：${pathError}。`);
  try {
    const PptxGenJS = await loadPptxConstructor();
    const pres = new PptxGenJS();
    pres.layout = "LAYOUT_16x9";
    pres.title = spec.title ?? "Presentation";
    pres.author = "Nexon";
    const width = 10;
    const height = 5.625;
    const accent = "1F4E79";
    const textColor = "1F2937";

    spec.slides.forEach((slideSpec, index) => {
      const slide = pres.addSlide();
      const layout = slideSpec.layout ?? (slideSpec.bullets?.length ? "titleBullets" : "title");
      const title = slideSpec.title ?? (index === 0 ? spec.title ?? "" : "");
      const bullets = slideSpec.bullets ?? [];

      if (layout === "title" || layout === "section") {
        if (title !== "") {
          slide.addText(title, {
            x: 0.6,
            y: 1.7,
            w: width - 1.2,
            h: 1.4,
            fontFace: PPTX_FONT,
            fontSize: layout === "section" ? 30 : 34,
            bold: true,
            color: accent,
            align: "center",
            valign: "middle",
            fit: "shrink",
          });
        }
        if (bullets.length > 0) {
          slide.addText(
            bullets.map((bullet) => ({
              text: bullet,
              options: { align: "center", breakLine: true },
            })),
            {
              x: 0.8,
              y: 3.2,
              w: width - 1.6,
              h: height - 3.6,
              fontFace: PPTX_FONT,
              fontSize: 16,
              color: textColor,
              valign: "top",
              fit: "shrink",
            },
          );
        }
      } else {
        if (title !== "") {
          slide.addText(title, {
            x: 0.5,
            y: 0.35,
            w: width - 1.0,
            h: 0.75,
            fontFace: PPTX_FONT,
            fontSize: 26,
            bold: true,
            color: accent,
            align: "left",
            valign: "middle",
            fit: "shrink",
          });
        }
        if (bullets.length > 0) {
          slide.addText(
            bullets.map((bullet) => ({
              text: bullet,
              options: { bullet: true, breakLine: true },
            })),
            {
              x: 0.7,
              y: 1.3,
              w: width - 1.4,
              h: height - 1.75,
              fontFace: PPTX_FONT,
              fontSize: 18,
              color: textColor,
              valign: "top",
              fit: "shrink",
              paraSpaceAfter: 6,
            },
          );
        } else {
          slide.addText("（无内容）", {
            x: 0.7,
            y: 2.3,
            w: width - 1.4,
            h: 0.6,
            fontFace: PPTX_FONT,
            fontSize: 16,
            color: "6B7280",
            align: "left",
          });
        }
      }
      if (typeof slideSpec.notes === "string" && slideSpec.notes.trim() !== "") {
        slide.addNotes(slideSpec.notes);
      }
    });

    const data = await pres.write({ outputType: "nodebuffer" });
    const buffer = asBuffer(data);
    fs.writeFileSync(absolutePath, buffer);
    const summary = `已生成 PPTX：${absolutePath}（${buffer.length} 字节，`
      + `${spec.slides.length} 页，16:9，字体 ${PPTX_FONT}）。`;
    return okResult(absolutePath, buffer.length, summary);
  } catch (err) {
    return failed(absolutePath, `[office] 生成 PPTX 失败（${absolutePath}）：${errorText(err)}`);
  }
}

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

const INVALID_SHEET_CHARS = /[\\/?*[\]:]/;

/** 生成 .xlsx；表头加粗，支持自定义列宽与多工作表。 */
export async function createXlsx(absolutePath: string, spec: XlsxSpec): Promise<OfficeWriteResult> {
  const pathError = checkOutputPath(absolutePath, "xlsx");
  if (pathError) return failed(absolutePath, `[office] 生成 XLSX 失败：${pathError}。`);
  try {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Nexon";
    workbook.created = new Date();
    const seenNames = new Set<string>();
    for (const sheetSpec of spec.sheets) {
      const name = sheetSpec.name;
      if (typeof name !== "string" || name.trim() === "") {
        return failed(absolutePath, "[office] 生成 XLSX 失败：工作表名不能为空。");
      }
      if (name.length > 31) {
        return failed(absolutePath, `[office] 生成 XLSX 失败：工作表名 "${name}" 超过 31 个字符。`);
      }
      if (INVALID_SHEET_CHARS.test(name)) {
        return failed(absolutePath, `[office] 生成 XLSX 失败：工作表名 "${name}" 含有 Excel 不允许的字符。`);
      }
      const key = name.toLowerCase();
      if (seenNames.has(key)) {
        return failed(absolutePath, `[office] 生成 XLSX 失败：工作表名 "${name}" 重复。`);
      }
      seenNames.add(key);
      const sheet = workbook.addWorksheet(name);
      if (sheetSpec.header && sheetSpec.header.length > 0) {
        const headerRow = sheet.addRow(sheetSpec.header);
        headerRow.font = { bold: true };
      }
      for (const row of sheetSpec.rows) {
        sheet.addRow(row);
      }
      if (sheetSpec.columnWidths) {
        sheetSpec.columnWidths.forEach((widthValue, index) => {
          if (Number.isFinite(widthValue) && widthValue > 0) {
            sheet.getColumn(index + 1).width = Math.min(widthValue, 255);
          }
        });
      }
    }
    const data = await workbook.xlsx.writeBuffer();
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    fs.writeFileSync(absolutePath, buffer);
    const rowCount = spec.sheets.reduce(
      (sum, sheetSpec) => sum + sheetSpec.rows.length + (sheetSpec.header?.length ? 1 : 0),
      0,
    );
    const summary = `已生成 XLSX：${absolutePath}（${buffer.length} 字节，`
      + `${spec.sheets.length} 个工作表，${rowCount} 行）。`;
    return okResult(absolutePath, buffer.length, summary);
  } catch (err) {
    return failed(absolutePath, `[office] 生成 XLSX 失败（${absolutePath}）：${errorText(err)}`);
  }
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

/** PDFKit 只会内嵌单文件 TTF/OTF；.ttc/.otf 字体集合无法被 fontkit 直接子集化，刻意跳过。 */
function cjkFontCandidates(): string[] {
  const candidates: string[] = [];
  const override = process.env.NEXON_CJK_FONT?.trim();
  if (override) candidates.push(override);
  if (process.platform === "win32") {
    // Windows：msyh.ttc / simsun.ttc 是字体集合，PDFKit 不支持，改用单文件 TTF。
    const windir = process.env.WINDIR ?? "C:\\Windows";
    for (const name of ["simhei.ttf", "Deng.ttf", "simfang.ttf", "simkai.ttf", "simsunb.ttf"]) {
      candidates.push(path.join(windir, "Fonts", name));
    }
  } else if (process.platform === "darwin") {
    // macOS：PingFang.ttc 是集合；Arial Unicode.ttf 是单文件且含中文。
    candidates.push(
      "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
      "/Library/Fonts/Arial Unicode.ttf",
    );
  } else {
    candidates.push(
      "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
      "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf",
      "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttf",
      "/usr/share/fonts/truetype/arphic/uming.ttf",
    );
  }
  // 仓库自带字体兜底：打包产物只包含 `desktop/renderer/dist`（asar 内路径可读），开发环境再兼容 `public`。
  for (const dir of ["dist", "public"]) {
    try {
      candidates.push(fileURLToPath(new URL(`../../desktop/renderer/${dir}/fonts/MiSansVF.ttf`, import.meta.url)));
    } catch {
      // 无法解析模块路径时忽略该候选。
    }
  }
  return candidates;
}

/**
 * 探测可内嵌的中文 TTF/OTF 字体；找不到返回 null。
 * 本机（Windows）实际探测命中 `C:\WINDOWS\Fonts\simhei.ttf`；msyh.ttc / simsun.ttc 是字体集合，被跳过。
 */
export function findCjkFont(): string | null {
  for (const candidate of cjkFontCandidates()) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.size > 0) return path.resolve(candidate);
    } catch {
      // 候选不存在，继续探测下一个。
    }
  }
  return null;
}

/** 生成 A4 .pdf，必须找到并内嵌支持中文的字体，否则拒绝生成以免输出乱码。 */
export async function createPdf(absolutePath: string, spec: PdfSpec): Promise<OfficeWriteResult> {
  const pathError = checkOutputPath(absolutePath, "pdf");
  if (pathError) return failed(absolutePath, `[office] 生成 PDF 失败：${pathError}。`);
  const fontPath = findCjkFont();
  if (!fontPath) {
    return failed(
      absolutePath,
      "[office] 生成 PDF 失败：未找到可内嵌的中文 TTF/OTF 字体（已探测常见系统路径与仓库自带 MiSansVF.ttf；"
        + "PDFKit 不支持 .ttc 字体集合）。可通过环境变量 NEXON_CJK_FONT 指定字体文件路径。",
    );
  }
  try {
    const doc = new PDFDocument({
      size: "A4",
      margin: PDF_PAGE_MARGIN,
      info: { Title: spec.title ?? "Document", Producer: "Nexon" },
    });
    const chunks: Buffer[] = [];
    let pageCount = 1;
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("pageAdded", () => {
      pageCount += 1;
    });
    const done = new Promise<void>((resolve, reject) => {
      doc.on("end", resolve);
      doc.on("error", reject);
    });
    doc.font(fontPath);
    const contentWidth = doc.page.width - PDF_PAGE_MARGIN * 2;

    if (typeof spec.title === "string" && spec.title.trim() !== "") {
      doc.fontSize(22).text(spec.title, { align: "center", width: contentWidth });
      doc.moveDown(1);
    }
    for (const section of spec.sections) {
      if (typeof section.heading === "string" && section.heading.trim() !== "") {
        doc.fontSize(15).text(section.heading, { width: contentWidth });
        doc.moveDown(0.4);
      }
      for (const paragraph of section.paragraphs ?? []) {
        doc.fontSize(11).text(paragraph, { width: contentWidth, lineGap: 3 });
        doc.moveDown(0.4);
      }
      for (const bullet of section.bullets ?? []) {
        doc.fontSize(11).text(`• ${bullet}`, { width: contentWidth, indent: 14, lineGap: 3 });
        doc.moveDown(0.25);
      }
      doc.moveDown(0.4);
    }
    doc.end();
    await done;
    const buffer = Buffer.concat(chunks);
    fs.writeFileSync(absolutePath, buffer);
    const summary = `已生成 PDF：${absolutePath}（${buffer.length} 字节，`
      + `${pageCount} 页，内嵌字体 ${fontPath}）。`;
    return okResult(absolutePath, buffer.length, summary);
  } catch (err) {
    return failed(absolutePath, `[office] 生成 PDF 失败（${absolutePath}）：${errorText(err)}`);
  }
}
