/**
 * 办公文档模块的公共类型、容量上限与结果结构。
 *
 * 读、写两侧都做显式上限：外部文件与模型给出的 spec 都不可信，超限一律返回可读错误或截断标记，
 * 而不是把整份文档/整个压缩包读进内存。数值改动时同步更新 read/create/index 中的提示文本。
 */

export type OfficeFormat = "pdf" | "docx" | "pptx" | "xlsx";

export const OFFICE_FORMATS: readonly OfficeFormat[] = ["pdf", "docx", "pptx", "xlsx"];

/** 读取单个办公文件的最大字节数。 */
export const MAX_OFFICE_FILE_BYTES = 32 * 1024 * 1024;
/** PDF 最多读取的页数；超出时截断并在 meta 中说明。 */
export const MAX_PDF_PAGES = 400;
/** 单次读取输出文本的默认字符上限。 */
export const DEFAULT_MAX_CHARS = 200_000;
/** xlsx 最多读取的工作表数量。 */
export const MAX_XLSX_SHEETS = 50;
/** xlsx 每个工作表最多读取的行数（超出截断）。 */
export const MAX_XLSX_ROWS_PER_SHEET = 200;
/** xlsx 每个工作表最多读取的列数。 */
export const MAX_XLSX_COLUMNS = 50;
/** xlsx 单个单元格转文本后的字符上限。 */
export const MAX_XLSX_CELL_CHARS = 1_000;
/** pptx 最多读取的幻灯片数量。 */
export const MAX_PPTX_SLIDES_READ = 300;
/** zip 解压前按中央目录检查的条目数上限。 */
export const MAX_ZIP_ENTRIES = 5_000;
/** zip 所有条目解压后总字节上限（防 zip 炸弹）。 */
export const MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;
/** zip 单个条目解压后字节上限。 */
export const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
/** 单页 slide XML 文本上限。 */
export const MAX_SLIDE_XML_CHARS = 4 * 1024 * 1024;

/** 生成文档：每份文档的章节数上限。 */
export const MAX_CREATE_SECTIONS = 200;
/** 生成文档：每个章节的段落/条目数上限。 */
export const MAX_CREATE_ITEMS_PER_SECTION = 500;
/** 生成文档：表格列数上限。 */
export const MAX_CREATE_TABLE_COLUMNS = 50;
/** 生成文档：表格行数上限。 */
export const MAX_CREATE_TABLE_ROWS = 1_000;
/** 生成文档：单个文本项字符上限。 */
export const MAX_CREATE_ITEM_CHARS = 20_000;
/** 生成文档：一份 spec 的累计文本字符上限。 */
export const MAX_CREATE_TOTAL_CHARS = 1_000_000;
/** 生成 pptx：幻灯片数上限。 */
export const MAX_CREATE_SLIDES = 200;
/** 生成 xlsx：工作表数上限。 */
export const MAX_CREATE_SHEETS = 50;
/** 生成 xlsx：每个工作表行数上限。 */
export const MAX_CREATE_ROWS_PER_SHEET = 10_000;
/** 生成 xlsx：每个工作表列数上限。 */
export const MAX_CREATE_COLUMNS = 100;
/** 生成 xlsx：单个单元格文本字符上限。 */
export const MAX_CREATE_CELL_CHARS = 10_000;

export interface OfficeReadOptions {
  /** 最多读取的页数/幻灯片数；默认按格式使用上限常量。 */
  maxPages?: number;
  /** 输出文本字符上限；默认 DEFAULT_MAX_CHARS。 */
  maxChars?: number;
  /** 最多读取的工作表数；默认 MAX_XLSX_SHEETS。 */
  maxSheets?: number;
  /** 每个工作表最多读取的行数；默认 MAX_XLSX_ROWS_PER_SHEET。 */
  maxRowsPerSheet?: number;
  /** 单文件字节上限；默认 MAX_OFFICE_FILE_BYTES。 */
  maxBytes?: number;
}

export interface OfficeMeta {
  /** 绝对路径。 */
  path?: string;
  /** 文件字节数。 */
  bytes?: number;
  /** PDF 总页数 / pptx 总页数。 */
  pages?: number;
  /** pptx 幻灯片数。 */
  slides?: number;
  /** xlsx 工作表名（按读取顺序）。 */
  sheets?: string[];
  /** docx 段落数。 */
  paragraphs?: number;
  /** 文本内使用的字体路径（createPdf 返回）。 */
  font?: string;
  /** 额外的可读说明，例如截断原因。 */
  note?: string;
}

export interface OfficeReadResult {
  ok: boolean;
  format: OfficeFormat | null;
  /** 成功时为提取的正文；失败时为可读错误文本。 */
  text: string;
  /** 页数（pdf / pptx）。 */
  pages?: number;
  /** 是否因页数、行数、字符或体积上限被截断。 */
  truncated?: boolean;
  meta?: OfficeMeta;
}

export interface OfficeWriteResult {
  ok: boolean;
  path: string;
  bytes: number;
  /** 成功时为结果摘要（含路径、字节数、页数/字体等）；失败时为可读错误。 */
  text: string;
  error?: string;
}

export interface DocxTableSpec {
  headers: string[];
  rows: string[][];
}

export interface DocxSectionSpec {
  heading?: string;
  paragraphs?: string[];
  bullets?: string[];
  table?: DocxTableSpec;
}

export interface DocxSpec {
  title?: string;
  sections: DocxSectionSpec[];
}

export interface PptxSlideSpec {
  title?: string;
  bullets?: string[];
  notes?: string;
  layout?: "title" | "titleBullets" | "section";
}

export interface PptxSpec {
  title?: string;
  slides: PptxSlideSpec[];
}

export interface XlsxSheetSpec {
  name: string;
  rows: Array<Array<string | number | null>>;
  header?: string[];
  columnWidths?: number[];
}

export interface XlsxSpec {
  sheets: XlsxSheetSpec[];
}

export interface PdfSectionSpec {
  heading?: string;
  paragraphs?: string[];
  bullets?: string[];
}

export interface PdfSpec {
  title?: string;
  sections: PdfSectionSpec[];
}
