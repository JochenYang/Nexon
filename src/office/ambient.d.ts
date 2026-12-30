/**
 * 本目录只用到的第三方库没有自带类型声明时，在这里给出最小可用声明。
 * 只声明实际调用的成员，避免用 `any` 穿透整个模块。
 */

declare module "pdfkit" {
  interface PDFDocumentOptions {
    size?: string | [number, number];
    margin?: number;
    bufferPages?: boolean;
    info?: Record<string, string>;
  }

  interface PDFTextOptions {
    align?: "left" | "center" | "right" | "justify";
    lineGap?: number;
    paragraphGap?: number;
    indent?: number;
    width?: number;
    continued?: boolean;
  }

  class PDFDocument {
    constructor(options?: PDFDocumentOptions);
    readonly page: { width: number; height: number };
    font(src: string | Buffer, size?: number): this;
    fontSize(size: number): this;
    text(text: string, options?: PDFTextOptions): this;
    moveDown(lines?: number): this;
    addPage(options?: PDFDocumentOptions): this;
    end(): void;
    on(event: "data", listener: (chunk: Buffer) => void): this;
    on(event: "end", listener: () => void): this;
    on(event: "pageAdded", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
  }

  export default PDFDocument;
}
