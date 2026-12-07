import assert from "node:assert/strict";
import test from "node:test";
import { zipSync } from "fflate";
import sharp from "sharp";
import { enforceAttachmentBatch, MAX_EXTRACTED_TEXT_BYTES, validateChatAttachment } from "../chat-attachments.js";
import { stripNativeAttachmentPayloads } from "../provider/history.js";

function minimalPdf(text: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, "ascii")} >>\nstream\nBT /F1 12 Tf 72 720 Td (${text}) Tj ET\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "ascii");
}

test("validates image signatures and reads their dimensions", async () => {
  const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: { r: 12, g: 34, b: 56 } } }).png().toBuffer();
  const jpeg = await sharp({ create: { width: 5, height: 2, channels: 3, background: { r: 56, g: 34, b: 12 } } }).jpeg().toBuffer();
  assert.deepEqual(await validateChatAttachment("picture.png", png, "codex"), {
    kind: "image", mediaType: "image/png", extractedText: null, width: 4, height: 3,
  });
  assert.deepEqual(await validateChatAttachment("picture.jpg", jpeg, "codex"), {
    kind: "image", mediaType: "image/jpeg", extractedText: null, width: 5, height: 2,
  });
  await assert.rejects(() => validateChatAttachment("broken.png", Buffer.alloc(24), "claude"), /malformed/);
  await assert.rejects(() => validateChatAttachment("vector.svg", Buffer.from("<svg/>"), "claude"), /Choose a PNG, JPEG, PDF, DOCX, TXT, or Markdown/);
  await assert.rejects(() => validateChatAttachment("photo.heic", Buffer.from("ftypheic"), "claude"), /Choose a PNG, JPEG, PDF, DOCX, TXT, or Markdown/);
});

test("extracts bounded DOCX and UTF-8 text, rejecting malformed packages", async () => {
  const docx = zipSync({
    "[Content_Types].xml": Buffer.from("<Types/>", "utf8"),
    "word/document.xml": Buffer.from("<w:document><w:p><w:r><w:t>Field notes</w:t></w:r></w:p></w:document>", "utf8"),
  });
  const extracted = await validateChatAttachment("notes.docx", docx, "codex");
  assert.equal(extracted.extractedText, "Field notes");
  assert.equal((await validateChatAttachment("notes.txt", Buffer.from("line one\nline two"), "claude")).extractedText, "line one\nline two");
  await assert.rejects(() => validateChatAttachment("broken.docx", Buffer.from("not a zip"), "codex"), /malformed/);
  await assert.rejects(() => validateChatAttachment("notes.txt", Buffer.from([0xff]), "codex"), /UTF-8/);
});

test("extracts PDF text from the Buffer supplied by the HTTP upload reader", async () => {
  const bytes = minimalPdf("Buffer input works");
  assert.equal(Buffer.isBuffer(bytes), true);
  const result = await validateChatAttachment("notes.pdf", bytes, "codex");
  assert.equal(result.extractedText, "Buffer input works");
  await assert.rejects(() => validateChatAttachment("broken.pdf", Buffer.from("not a PDF"), "codex"), /malformed/);
});

test("awaits PDF loading-task cleanup and preserves the original load error", async () => {
  const loadError = new Error("corrupt PDF load");
  let firstDestroyFinished = false;
  const firstLoader = (() => ({
    promise: Promise.reject(loadError),
    destroy: async () => {
      await new Promise(resolve => setImmediate(resolve));
      firstDestroyFinished = true;
    },
  })) as unknown as typeof import("pdfjs-dist/legacy/build/pdf.mjs").getDocument;
  await assert.rejects(
    () => validateChatAttachment("corrupt.pdf", Buffer.from("%PDF-1.4\ncorrupt", "ascii"), "codex", { pdfDocumentLoader: firstLoader }),
    error => error === loadError,
  );
  assert.equal(firstDestroyFinished, true);

  const destroyError = new Error("destroy failed");
  const secondLoader = (() => ({
    promise: Promise.reject(loadError),
    destroy: async () => { throw destroyError; },
  })) as unknown as typeof import("pdfjs-dist/legacy/build/pdf.mjs").getDocument;
  await assert.rejects(
    () => validateChatAttachment("corrupt.pdf", Buffer.from("%PDF-1.4\ncorrupt", "ascii"), "codex", { pdfDocumentLoader: secondLoader }),
    error => error === loadError,
  );
});

test("enforces file count and combined extracted text limits", () => {
  assert.throws(() => enforceAttachmentBatch(Array.from({ length: 11 }, () => ({ kind: "image" as const, extractedText: null })), "claude"), /up to 10/);
  const tooMuch = "x".repeat(MAX_EXTRACTED_TEXT_BYTES + 1);
  assert.throws(() => enforceAttachmentBatch([{ kind: "document", extractedText: tooMuch }], "codex"), /32 KiB/);
  assert.doesNotThrow(() => enforceAttachmentBatch([{ kind: "document", mediaType: "application/pdf", extractedText: tooMuch }], "claude"));
});

test("strips native image and document payloads before JSON strings are decoded", () => {
  const payload = "A".repeat(1_500_000);
  const raw = Buffer.from(JSON.stringify({ type: "user", content: [
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: payload } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: payload } },
    { type: "text", data: "keep this unrelated value" },
  ] }));
  const stripped = stripNativeAttachmentPayloads(raw);
  assert.equal(stripped.includes(Buffer.from(payload)), false);
  const parsed = JSON.parse(stripped.toString("utf8")) as { content: Array<{ source?: { data?: string }; data?: string }> };
  assert.equal(parsed.content[0]!.source!.data, "");
  assert.equal(parsed.content[1]!.source!.data, "");
  assert.equal(parsed.content[2]!.data, "keep this unrelated value");
});
