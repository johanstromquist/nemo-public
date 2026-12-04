import assert from "node:assert/strict";
import test from "node:test";
import { zipSync } from "fflate";
import sharp from "sharp";
import { enforceAttachmentBatch, MAX_EXTRACTED_TEXT_BYTES, validateChatAttachment } from "../chat-attachments.js";
import { stripNativeAttachmentPayloads } from "../provider/history.js";

test("validates image signatures and reads their dimensions", async () => {
  const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: { r: 12, g: 34, b: 56 } } }).png().toBuffer();
  assert.deepEqual(await validateChatAttachment("picture.png", png, "codex"), {
    kind: "image", mediaType: "image/png", extractedText: null, width: 4, height: 3,
  });
  await assert.rejects(() => validateChatAttachment("broken.png", Buffer.alloc(24), "claude"), /malformed/);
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
