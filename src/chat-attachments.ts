import { unzipSync } from "fflate";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import sharp from "sharp";
import type { Provider } from "./types.js";
import { providerMetadata } from "./provider/metadata.js";

export type ChatAttachmentKind = "image" | "document";
export interface ValidatedChatAttachment {
  kind: ChatAttachmentKind;
  mediaType: string;
  extractedText: string | null;
  pageCount?: number;
  width?: number;
  height?: number;
}

export const MAX_CHAT_ATTACHMENTS = 10;
export const MAX_IMAGE_BYTES = 20_000_000;
export const MAX_PDF_BYTES = 32_000_000;
export const MAX_DOCUMENT_BYTES = 10_000_000;
export const MAX_PDF_PAGES = 100;
export const MAX_EXTRACTED_TEXT_BYTES = 32 * 1024;
const MAX_DOCX_EXPANDED_BYTES = 20_000_000;

export async function validateChatAttachment(
  name: string,
  bytes: Uint8Array,
  provider: Provider,
  dependencies: { pdfDocumentLoader?: typeof getDocument } = {},
): Promise<ValidatedChatAttachment> {
  const extension = name.toLowerCase().split(".").pop() ?? "";
  if (!bytes.byteLength) throw new Error("The file is empty.");
  if (extension === "png" || extension === "jpg" || extension === "jpeg") {
    if (!providerMetadata(provider)?.image) throw new Error(`${providerMetadata(provider)?.displayName ?? provider} does not currently support image attachments.`);
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("Images can be up to 20 MB each.");
    const dimensions = imageDimensions(bytes, extension);
    if (dimensions.width * dimensions.height > 100_000_000) throw new Error("Image dimensions exceed the supported local processing limit.");
    try { await sharp(bytes, { limitInputPixels: 100_000_000, sequentialRead: true }).resize(1, 1, { fit: "inside" }).toBuffer(); }
    catch { throw new Error(`The ${extension.toUpperCase()} image is malformed or unreadable.`); }
    return { kind: "image", mediaType: extension === "png" ? "image/png" : "image/jpeg", extractedText: null, ...dimensions };
  }
  if (extension === "pdf") {
    if (bytes.byteLength > MAX_PDF_BYTES) throw new Error("PDFs can be up to 32 MB.");
    if (!startsWith(bytes, "%PDF-")) throw new Error("The PDF file is malformed.");
    // Keep PDF actions and XFA disabled. PDF.js 6 removed isEvalSupported from
    // DocumentInitParameters, but retain the false value for compatibility with
    // versions that still consume it. The dashboard CSP also blocks eval.
    const pdfOptions = {
      data: Uint8Array.from(bytes),
      useSystemFonts: true,
      enableXfa: false,
      isEvalSupported: false,
    } as Parameters<typeof getDocument>[0];
    const loadingTask = (dependencies.pdfDocumentLoader ?? getDocument)(pdfOptions);
    try {
      const document = await loadingTask.promise;
      if (document.numPages > MAX_PDF_PAGES) throw new Error("PDFs can have up to 100 pages.");
      if (providerMetadata(provider)?.documents?.nativePdf) return { kind: "document", mediaType: "application/pdf", extractedText: null, pageCount: document.numPages };
      const text: string[] = [];
      let total = 0;
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
        const page = await document.getPage(pageNumber);
        const content = await page.getTextContent();
        for (const item of content.items) {
          if ("str" in item && item.str) {
            const value = `${item.str} `;
            total += Buffer.byteLength(value, "utf8");
            if (total > MAX_EXTRACTED_TEXT_BYTES) throw new Error("Combined document text exceeds 32 KiB.");
            text.push(value);
          }
        }
        page.cleanup();
      }
      const extractedText = normalizeText(text.join(""));
      if (!extractedText) throw new Error(`Can’t extract text from this PDF for ${providerMetadata(provider)?.displayName ?? provider}. Attach the relevant pages as PNG or JPEG.`);
      return { kind: "document", mediaType: "application/pdf", extractedText, pageCount: document.numPages };
    } finally { await loadingTask.destroy().catch(() => undefined); }
  }
  if (["docx", "txt", "md", "markdown"].includes(extension)) {
    if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error("DOCX, TXT, and Markdown files can be up to 10 MB each.");
    let text: string;
    if (extension === "docx") text = extractDocxText(bytes);
    else {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new Error("The text file is not valid UTF-8."); }
    }
    text = normalizeText(text);
    if (!text) throw new Error("No text could be extracted from the file.");
    if (Buffer.byteLength(text, "utf8") > MAX_EXTRACTED_TEXT_BYTES) throw new Error("Combined document text exceeds 32 KiB.");
    return { kind: "document", mediaType: extension === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "text/plain", extractedText: text };
  }
  throw new Error("Choose a PNG, JPEG, PDF, DOCX, TXT, or Markdown file.");
}

export function enforceAttachmentBatch(attachments: Array<{ kind: ChatAttachmentKind; mediaType?: string; extractedText: string | null; pageCount?: number }>, provider: Provider): void {
  if (attachments.length > MAX_CHAT_ATTACHMENTS) throw new Error("You can attach up to 10 files per message.");
  const textBytes = attachments.reduce((sum, item) => sum + (item.kind === "document" && item.extractedText
    && (item.mediaType !== "application/pdf" || !providerMetadata(provider)?.documents?.nativePdf) ? Buffer.byteLength(item.extractedText, "utf8") : 0), 0);
  if (textBytes > MAX_EXTRACTED_TEXT_BYTES) throw new Error("Combined document text exceeds 32 KiB.");
  const maxPdfPages = providerMetadata(provider)?.documents?.maxPdfPages;
  if (maxPdfPages !== null && maxPdfPages !== undefined && attachments.reduce((sum, item) => sum + (item.mediaType === "application/pdf" ? item.pageCount ?? 0 : 0), 0) > maxPdfPages) {
    throw new Error("Claude accepts up to 100 PDF pages in one message. Remove pages and try again.");
  }
}

function extractDocxText(bytes: Uint8Array): string {
  if (bytes.byteLength < 22) throw new Error("The DOCX file is malformed.");
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset--) {
    if (readU32(bytes, offset) === 0x06054b50) { end = offset; break; }
  }
  if (end < 0) throw new Error("The DOCX file is malformed.");
  const entries = readU16(bytes, end + 10);
  const directorySize = readU32(bytes, end + 12);
  const directoryOffset = readU32(bytes, end + 16);
  if (directoryOffset + directorySize > bytes.length) throw new Error("The DOCX file is malformed.");
  const central = new Map<string, { expanded: number }>();
  let cursor = directoryOffset;
  let expandedTotal = 0;
  for (let i = 0; i < entries; i++) {
    if (readU32(bytes, cursor) !== 0x02014b50) throw new Error("The DOCX file is malformed.");
    const compressed = readU32(bytes, cursor + 20);
    const expanded = readU32(bytes, cursor + 24);
    const nameLength = readU16(bytes, cursor + 28);
    const extraLength = readU16(bytes, cursor + 30);
    const commentLength = readU16(bytes, cursor + 32);
    const name = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    central.set(name, { expanded });
    expandedTotal += expanded;
    if (expandedTotal > MAX_DOCX_EXPANDED_BYTES || compressed > bytes.length) throw new Error("The DOCX expands beyond the supported size.");
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (!central.has("[Content_Types].xml") || !central.has("word/document.xml") || !central.get("word/document.xml")!.expanded) {
    throw new Error("The DOCX file is not a readable Word document.");
  }
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(bytes, { filter: file => file.name === "[Content_Types].xml" || file.name === "word/document.xml" }); }
  catch { throw new Error("The DOCX file is malformed."); }
  const xml = files["word/document.xml"];
  if (!xml || xml.byteLength > MAX_DOCX_EXPANDED_BYTES) throw new Error("The DOCX document content is unavailable.");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(xml);
  return decodeXml(source.replace(/<w:tab\b[^>]*\/>/g, "\t").replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\n")
    .replace(/<\/w:p\s*>/g, "\n").replace(/<[^>]*>/g, " "));
}

function imageDimensions(bytes: Uint8Array, extension: string): { width: number; height: number } {
  if (extension === "png") {
    if (bytes.length < 24 || !startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || readU32BE(bytes, 12) !== 0x49484452) throw new Error("The PNG file is malformed.");
    const width = readU32BE(bytes, 16); const height = readU32BE(bytes, 20);
    if (!width || !height) throw new Error("The PNG dimensions are invalid.");
    return { width, height };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("The JPEG file is malformed.");
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) { offset++; continue; }
    const marker = bytes[offset + 1]!; offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const size = readU16BE(bytes, offset);
    if (size < 2 || offset + size > bytes.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      const height = readU16BE(bytes, offset + 3); const width = readU16BE(bytes, offset + 5);
      if (width && height) return { width, height };
      break;
    }
    offset += size;
  }
  throw new Error("The JPEG dimensions are unavailable.");
}

function normalizeText(value: string): string { return value.replace(/\r\n?/g, "\n").replace(/[\t\u00a0 ]+/g, " ").trim(); }
function decodeXml(value: string): string { return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n))).replace(/&#x([\da-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16))); }
function startsWith(value: Uint8Array, text: string): boolean { return Buffer.from(value.subarray(0, Buffer.byteLength(text))).equals(Buffer.from(text)); }
function startsWithBytes(value: Uint8Array, bytes: number[]): boolean { return bytes.every((byte, index) => value[index] === byte); }
function readU16(value: Uint8Array, offset: number): number { return new DataView(value.buffer, value.byteOffset, value.byteLength).getUint16(offset, true); }
function readU16BE(value: Uint8Array, offset: number): number { return new DataView(value.buffer, value.byteOffset, value.byteLength).getUint16(offset, false); }
function readU32(value: Uint8Array, offset: number): number { return new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(offset, true); }
function readU32BE(value: Uint8Array, offset: number): number { return new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(offset, false); }
