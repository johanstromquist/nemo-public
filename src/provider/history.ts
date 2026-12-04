import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { redactSecretShaped } from "./diagnostics.js";
import { renderToolCallUpdate } from "../tool-call.js";
import { sanitizeToolCallData } from "../tool-call-data.js";
import { parseNemoInboundMessage, type NemoMessageMarker } from "../message-marker.js";
import type { NativeHistoryItem, NativeHistoryPage, Provider, ToolCallRecord, ToolCallUpdate } from "../types.js";

export type { NativeHistoryItem, NativeHistoryPage } from "../types.js";

export interface JsonlHistoryRead extends NativeHistoryPage {
  bytesRead: number;
  elapsedMs: number;
  ignoredTrailingBytes: number;
  fileSize: number;
}

interface HistoryCursor {
  version: 1;
  provider: Provider;
  sessionId: string;
  offset: number;
  partial?: { lineEnd: number; itemCount: number };
}

type RecordDecoder = (row: unknown) => NativeHistoryItem[];
interface JsonlReaderOptions {
  file: string;
  provider: Provider;
  sessionId: string;
  cursor: string | null;
  pageSize: number;
  decode: RecordDecoder;
}

const HISTORY_READ_BUDGET_BYTES = 1024 * 1024;
const HISTORY_PHYSICAL_SCAN_BUDGET_BYTES = 1024 * 1024 * 1024;
const HISTORY_CHUNK_BYTES = 8_192;

class OversizedHistoryRecordError extends Error {
  constructor() {
    super("Native history row exceeds the 1 MiB logical page limit; no record was skipped.");
    this.name = "OversizedHistoryRecordError";
  }
}

class PhysicalHistoryScanLimitError extends Error {
  constructor() { super("Native history exceeded the 1 GiB physical scan limit."); }
}

/** Reads backward under a 1 MiB logical page budget and 1 GiB physical scan cap without skipping a row. */
export async function readJsonlHistoryPage(options: JsonlReaderOptions): Promise<JsonlHistoryRead> {
  const { file, provider, sessionId, cursor, pageSize, decode } = options;
  validatePageSize(pageSize);
  const started = performance.now();
  const handle = await open(file, "r");
  let bytesRead = 0;
  let logicalBytesRead = 0;
  let ignoredTrailingBytes = 0;
  const readAt = async (position: number, length: number): Promise<Buffer> => {
    if (length < 0) throw new Error("Native history read length is invalid.");
    if (bytesRead + length > HISTORY_PHYSICAL_SCAN_BUDGET_BYTES) throw new PhysicalHistoryScanLimitError();
    const bytes = Buffer.alloc(length);
    if (length === 0) return bytes;
    const result = await handle.read(bytes, 0, length, position);
    bytesRead += result.bytesRead;
    if (result.bytesRead !== length) throw new Error("Native history changed while reading a page.");
    return bytes;
  };
  try {
    const fileSize = (await handle.stat()).size;
    let boundary = fileSize;
    let partial: HistoryCursor["partial"];
    if (cursor) {
      const state = decodeCursor(cursor, provider, sessionId, fileSize);
      boundary = state.offset;
      partial = state.partial;
    }

    const descending: NativeHistoryItem[] = [];
    let nextCursor: string | null = null;
    let finished = false;
    if (partial) {
      const parsed = await parseLineFromRange(readAt, boundary, partial.lineEnd, HISTORY_READ_BUDGET_BYTES);
      if (logicalBytesRead + parsed.logicalBytes > HISTORY_READ_BUDGET_BYTES) throw new OversizedHistoryRecordError();
      logicalBytesRead += parsed.logicalBytes;
      const items = parsed.value === null ? [] : decode(parsed.value);
      if (partial.itemCount > items.length) throw new Error("Native history cursor no longer matches the transcript.");
      const remainder = appendDecodedItems(descending, items, partial.itemCount - 1, 0, pageSize);
      if (remainder !== null) {
        nextCursor = cursorBeforeRecord(provider, sessionId, boundary, partial.lineEnd, remainder);
        finished = true;
      }
    }

    let scanBuffer: Buffer | null = null;
    let scanStart = 0;
    let scanEnd = 0;
    while (!finished && boundary > 0) {
      const byteBefore = boundary > scanStart && boundary <= scanEnd
        ? scanBuffer?.[boundary - scanStart - 1]
        : (await readAt(boundary - 1, 1))[0];
      if (byteBefore === 10) boundary--;
      if (boundary === 0) break;

      let rowStart = -1;
      let rowBuffer: Buffer | null = null;
      let rowBufferOffset = 0;
      let scanPosition = boundary;
      while (scanPosition > 0 && rowStart < 0) {
        if (scanBuffer && scanPosition > scanStart && scanPosition <= scanEnd) {
          const localEnd = scanPosition - scanStart;
          const newline = scanBuffer.lastIndexOf(10, localEnd - 1);
          if (newline >= 0) {
            rowStart = scanStart + newline + 1;
            rowBuffer = scanBuffer;
            rowBufferOffset = scanStart;
            break;
          }
          scanPosition = scanStart;
          continue;
        }
        const remainingPhysical = HISTORY_PHYSICAL_SCAN_BUDGET_BYTES - bytesRead;
        if (remainingPhysical === 0) throw new PhysicalHistoryScanLimitError();
        const length = Math.min(HISTORY_CHUNK_BYTES, scanPosition, remainingPhysical);
        scanStart = scanPosition - length;
        scanEnd = scanPosition;
        scanBuffer = await readAt(scanStart, length);
        const newline = scanBuffer.lastIndexOf(10);
        if (newline >= 0) {
          rowStart = scanStart + newline + 1;
          rowBuffer = scanBuffer;
          rowBufferOffset = scanStart;
          break;
        }
        scanPosition = scanStart;
      }
      if (rowStart < 0) rowStart = 0;
      const rowEnd = boundary;
      if (rowEnd <= rowStart) { boundary = rowStart; continue; }
      const parsed = rowBuffer && rowStart >= rowBufferOffset && rowEnd <= rowBufferOffset + rowBuffer.length
        ? parseLineData(rowBuffer.subarray(rowStart - rowBufferOffset, rowEnd - rowBufferOffset))
        : await parseLineFromRange(readAt, rowStart, rowEnd, HISTORY_READ_BUDGET_BYTES);
      if (logicalBytesRead + parsed.logicalBytes > HISTORY_READ_BUDGET_BYTES) {
        if (logicalBytesRead === 0) throw new OversizedHistoryRecordError();
        nextCursor = encodeCursor({ version: 1, provider, sessionId, offset: rowEnd });
        finished = true;
        break;
      }
      logicalBytesRead += parsed.logicalBytes;
      if (parsed.value === null) ignoredTrailingBytes += rowEnd - rowStart;
      else {
        const items = decode(parsed.value);
        const remainder = appendDecodedItems(descending, items, items.length - 1, 0, pageSize);
        if (remainder !== null) {
          nextCursor = cursorBeforeRecord(provider, sessionId, rowStart, rowEnd, remainder);
          finished = true;
          break;
        }
      }
      boundary = rowStart;
      if (descending.length >= pageSize) {
        nextCursor = boundary > 0 ? encodeCursor({ version: 1, provider, sessionId, offset: boundary }) : null;
        finished = true;
      }
    }

    const items = mergeOrderedHistoryItems(descending.reverse());
    return { items, nextCursor, bytesRead, elapsedMs: Number((performance.now() - started).toFixed(3)), ignoredTrailingBytes, fileSize };
  } finally {
    await handle.close();
  }
}

function appendDecodedItems(descending: NativeHistoryItem[], items: NativeHistoryItem[], fromIndex: number,
  minimumIndex: number, pageSize: number): number | null {
  for (let index = fromIndex; index >= minimumIndex; index--) {
    const item = items[index]!;
    const priorIndex = descending.findIndex(value => value.id === item.id);
    if (priorIndex < 0) descending.push(item);
    else {
      const priorNewer = descending[priorIndex]!;
      descending.splice(priorIndex, 1);
      descending.push(mergeHistoryPair(item, priorNewer));
    }
    if (descending.length >= pageSize) return index;
  }
  return null;
}

function cursorBeforeRecord(provider: Provider, sessionId: string, offset: number, lineEnd: number, olderItemCount: number): string | null {
  if (olderItemCount > 0) return encodeCursor({ version: 1, provider, sessionId, offset, partial: { lineEnd, itemCount: olderItemCount } });
  return offset > 0 ? encodeCursor({ version: 1, provider, sessionId, offset }) : null;
}

export async function claudeTranscriptPath(sessionId: string, workspace: string,
  configDir = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude")): Promise<string> {
  if (!safeSessionId(sessionId)) throw new Error("Claude history session id is invalid.");
  let projectPath = path.resolve(workspace);
  try { projectPath = await realpath(projectPath); } catch { }
  const encoded = projectPath.replace(/[^a-zA-Z0-9]/g, "-");
  const projectName = encoded.length <= 200 ? encoded : `${encoded.slice(0, 200)}-${projectPathHash(projectPath)}`;
  return path.join(configDir, "projects", projectName, `${sessionId}.jsonl`);
}

export async function readClaudeHistoryPage(sessionId: string, workspace: string, cursor: string | null, pageSize: number): Promise<JsonlHistoryRead> {
  const file = await claudeTranscriptPath(sessionId, workspace);
  return readJsonlHistoryPage({ file, provider: "claude", sessionId, cursor, pageSize,
    decode: row => decodeClaudeRecord(sessionId, row) });
}

export function decodeClaudeRecord(sessionId: string, raw: unknown): NativeHistoryItem[] {
  const row = asRecord(raw);
  const uuid = typeof row.uuid === "string" ? row.uuid : "";
  const type = row.type;
  if (!uuid) return [];
  const createdAtMs = timestamp(row.timestamp ?? asRecord(row.message).timestamp);
  if (type === "attachment") {
    const attachment = asRecord(row.attachment);
    if (attachment.type !== "queued_command") return [];
    const prompt = textContent(attachment.prompt);
    const delivered = isEligibleInboundRecord(row) ? parseNemoInboundMessage(prompt, uuid) : null;
    if (!delivered) return [];
    return [{ id: `nemo:message:${delivered.marker.id}`, sessionId, role: "user", kind: "message", text: redactSecretShaped(delivered.text), createdAtMs,
      toolCall: null, delivery: delivered.marker, clientMessageId: delivered.marker.id }];
  }
  if (type !== "user" && type !== "assistant" && type !== "system") return [];
  const message = asRecord(row.message);
  if (type === "system") {
    return message.subtype === "compact_boundary" || row.subtype === "compact_boundary"
      ? [{ id: `claude:message:${uuid}`, sessionId, role: "system", kind: "message", text: "Context compacted", createdAtMs, toolCall: null }]
      : [];
  }
  const content = Array.isArray(message.content) ? [...message.content] : typeof message.content === "string" ? [message.content] : [];
  let delivery: NemoMessageMarker | undefined;
  if (type === "user" && isEligibleInboundRecord(row)) {
    const firstTextIndex = content.findIndex(value => typeof value === "string" || asRecord(value).type === "text");
    if (firstTextIndex >= 0) {
      const value = content[firstTextIndex];
      const source = typeof value === "string" ? value : typeof asRecord(value).text === "string" ? asRecord(value).text as string : "";
      const delivered = parseNemoInboundMessage(source, uuid);
      if (delivered) {
        delivery = delivered.marker;
        content[firstTextIndex] = typeof value === "string" ? delivered.text : { ...asRecord(value), text: delivered.text };
      }
    }
  }
  const rows: NativeHistoryItem[] = [];
  let text = "";
  let textIndex = 0;
  const appendText = () => {
    if (!text.trim()) { text = ""; return; }
    rows.push({ id: delivery && textIndex === 0 ? `nemo:message:${delivery.id}` : `claude:message:${uuid}:${textIndex}`,
      sessionId, role: type, kind: "message", text: redactSecretShaped(text), createdAtMs, toolCall: null,
      ...(delivery && textIndex === 0 ? { delivery } : {}),
      ...(type === "user" && textIndex === 0 ? { clientMessageId: uuid } : {}) });
    textIndex++;
    text = "";
  };
  for (const value of content) {
    if (typeof value === "string") { text += value; continue; }
    const block = asRecord(value);
    if (block.type === "text" && typeof block.text === "string") text += block.text;
    if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      appendText();
      rows.push(claudeToolItem(sessionId, block.id, block.name, block.input ?? {}, null, "running", createdAtMs));
    }
    if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
      appendText();
      rows.push(claudeToolItem(sessionId, block.tool_use_id, "Tool result", null, block.content ?? null,
        block.is_error === true ? "failed" : "done", createdAtMs));
    }
  }
  appendText();
  return mergeOrderedHistoryItems(rows);
}

export function decodeCodexRecord(sessionId: string, raw: unknown): NativeHistoryItem[] {
  const row = asRecord(raw);
  const payload = asRecord(row.payload);
  if (row.type !== "event_msg" || !["item_started", "item_completed", "item_failed"].includes(String(payload.type)) || !payload.item) return [];
  const item = asRecord(payload.item);
  const id = typeof item.id === "string" ? item.id : "";
  const type = typeof item.type === "string" ? item.type : "";
  if (!id) return [];
  const createdAtMs = timestamp(row.timestamp ?? row.completed_at ?? row.started_at);
  if (type === "ContextCompaction") {
    return [{ id: `codex:item:${id}`, sessionId, role: "system", kind: "message", text: "Context compacted", createdAtMs, toolCall: null }];
  }
  if (type === "UserMessage" || type === "AgentMessage") {
    const text = type === "UserMessage" ? textContent(item.content) : textContent(item.content ?? item.text);
    if (!text) return [];
    const nativeMessageId = typeof item.client_id === "string" ? item.client_id
      : typeof item.clientUserMessageId === "string" ? item.clientUserMessageId : id;
    const delivered = type === "UserMessage" ? parseNemoInboundMessage(text, nativeMessageId) : null;
    return [{ id: delivered ? `nemo:message:${delivered.marker.id}` : `codex:item:${id}`, sessionId, role: type === "UserMessage" ? "user" : "assistant", kind: "message",
      text: redactSecretShaped(delivered?.text ?? text), createdAtMs, toolCall: null, ...(delivered ? { delivery: delivered.marker } : {}),
      ...(type === "UserMessage" ? { clientMessageId: nativeMessageId } : {}) }];
  }
  const update = codexToolUpdate(id, type, item, String(payload.type));
  if (!update) return [];
  const rendered = renderToolCallUpdate({ ...update, provider: "codex", eventType: type,
    ...(type === "CommandExecution" && typeof item.command === "string" ? { command: item.command } : {}) });
  const toolCall = sanitizeToolCallData(rendered);
  return [{ id: `codex:item:${id}`, sessionId, role: "assistant", kind: "tool_call", text: toolCall.name, createdAtMs, toolCall }];
}

export function mergeOrderedHistoryItems(items: NativeHistoryItem[]): NativeHistoryItem[] {
  const merged: NativeHistoryItem[] = [];
  const byId = new Map<string, number>();
  for (const value of items) {
    const index = byId.get(value.id);
    if (index === undefined) {
      byId.set(value.id, merged.length);
      merged.push(value);
      continue;
    }
    merged[index] = mergeHistoryPair(merged[index]!, value);
  }
  return merged;
}

function mergeHistoryPair(older: NativeHistoryItem, newer: NativeHistoryItem): NativeHistoryItem {
  if (!older.toolCall || !newer.toolCall) return older;
  const olderIsResult = older.toolCall.name === "Tool result";
  const newerIsResult = newer.toolCall.name === "Tool result";
  const call = olderIsResult && !newerIsResult ? newer : older;
  const result = newerIsResult || (!olderIsResult && newer.toolCall.status !== "running") ? newer : older;
  return { ...call, toolCall: sanitizeToolCallData({ ...call.toolCall!,
    ...(result.toolCall!.result !== null && result.toolCall!.result !== undefined ? { result: result.toolCall!.result } : {}),
    status: result.toolCall!.status }) };
}

function parseLineData(line: Buffer): { value: unknown | null; logicalBytes: number } {
  const sanitized = stripNativeAttachmentPayloads(line);
  const text = sanitized[0] === 0xef && sanitized[1] === 0xbb && sanitized[2] === 0xbf
    ? sanitized.subarray(3).toString("utf8") : sanitized.toString("utf8");
  try { return { value: JSON.parse(text), logicalBytes: sanitized.length }; }
  catch { return { value: null, logicalBytes: sanitized.length }; }
}

async function parseLineFromRange(readAt: (position: number, length: number) => Promise<Buffer>, start: number, end: number,
  logicalLimit: number): Promise<{ value: unknown | null; logicalBytes: number }> {
  const output: Buffer[] = [];
  let outputLength = 0;
  const append = (chunk: Buffer, from: number, to: number) => {
    if (to <= from) return;
    const length = to - from;
    if (outputLength + length > logicalLimit) throw new OversizedHistoryRecordError();
    output.push(Buffer.from(chunk.subarray(from, to)));
    outputLength += length;
  };
  type Frame = { kind: "object" | "array"; key: string; attachment: boolean };
  let frames: Frame[] = [];
  let mode: "normal" | "string" | "skip-data" = "normal";
  let escaped = false;
  let tokenFrame: Frame | null = null;
  let token: number[] = [];
  let tokenValid = true;
  let pending: { frame: Frame | null; value: string | null } | null = null;
  const flushPending = (next: number) => {
    if (!pending) return;
    const frame = pending.frame;
    if (next === 0x3a && frame?.kind === "object") frame.key = pending.value ?? "";
    else {
      if (frame?.kind === "object" && frame.key === "type"
        && (pending.value === "image" || pending.value === "document" || pending.value === "input_image")) frame.attachment = true;
      if (frame?.kind === "object") frame.key = "";
    }
    pending = null;
  };

  for (let position = start; position < end;) {
    const chunk = await readAt(position, Math.min(HISTORY_CHUNK_BYTES, end - position));
    let copyStart = 0;
    for (let index = 0; index < chunk.length;) {
      const byte = chunk[index]!;
      if (mode === "skip-data") {
        if (escaped) escaped = false;
        else if (byte === 0x5c) escaped = true;
        else if (byte === 0x22) {
          append(chunk, index, index + 1);
          copyStart = index + 1;
          mode = "normal";
          const frame = frames.at(-1);
          if (frame?.kind === "object") frame.key = "";
        }
        index++;
        continue;
      }
      if (mode === "string") {
        if (escaped) { tokenValid = false; escaped = false; }
        else if (byte === 0x5c) { tokenValid = false; escaped = true; }
        else if (byte === 0x22) {
          mode = "normal";
          pending = { frame: tokenFrame, value: tokenValid ? Buffer.from(token).toString("ascii") : null };
          tokenFrame = null;
          token = [];
        } else if (token.length <= 32) token.push(byte);
        else tokenValid = false;
        index++;
        continue;
      }

      if (pending && !isJsonSpace(byte)) flushPending(byte);
      if (byte === 0x22) {
        const parent = frames.at(-1);
        if (parent?.kind === "object" && parent.key === "data" && frames.some(frame => frame.attachment)) {
          append(chunk, copyStart, index + 1);
          copyStart = index + 1;
          mode = "skip-data";
          escaped = false;
        } else {
          mode = "string";
          tokenFrame = parent?.kind === "object" ? parent : null;
          token = [];
          tokenValid = true;
          escaped = false;
        }
      } else if (byte === 0x7b || byte === 0x5b) {
        const parent = frames.at(-1);
        if (parent?.kind === "object") parent.key = "";
        frames.push({ kind: byte === 0x7b ? "object" : "array", key: "", attachment: false });
      } else if (byte === 0x7d || byte === 0x5d) frames.pop();
      else if (byte === 0x2c) {
        const frame = frames.at(-1);
        if (frame?.kind === "object") frame.key = "";
      } else if (!isJsonSpace(byte) && byte !== 0x3a) {
        const frame = frames.at(-1);
        if (frame?.kind === "object") frame.key = "";
      }
      index++;
    }
    if (mode !== "skip-data") append(chunk, copyStart, chunk.length);
    position += chunk.length;
  }
  const sanitized = Buffer.concat(output, outputLength);
  const text = sanitized[0] === 0xef && sanitized[1] === 0xbb && sanitized[2] === 0xbf
    ? sanitized.subarray(3).toString("utf8") : sanitized.toString("utf8");
  try {
    const value: unknown = JSON.parse(text);
    return { value, logicalBytes: sanitized.length };
  } catch {
    return { value: null, logicalBytes: sanitized.length };
  }
}

/** Removes provider attachment bytes before any transcript JSON string is materialized. */
export function stripNativeAttachmentPayloads(line: Uint8Array): Buffer {
  const source = Buffer.from(line.buffer, line.byteOffset, line.byteLength);
  const stack: Array<{ kind: "object" | "array"; key: string; attachment: boolean }> = [];
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < source.length) {
    const byte = source[index]!;
    if (byte === 0x7b || byte === 0x5b) {
      const parent = stack.at(-1);
      if (parent?.kind === "object") parent.key = "";
      stack.push({ kind: byte === 0x7b ? "object" : "array", key: "", attachment: false }); index++; continue;
    }
    if (byte === 0x7d || byte === 0x5d) { stack.pop(); index++; continue; }
    if (byte === 0x22) {
      const end = jsonStringEnd(source, index);
      const frame = stack.at(-1);
      let next = end + 1; while (next < source.length && isJsonSpace(source[next]!)) next++;
      const isKey = frame?.kind === "object" && source[next] === 0x3a;
      if (isKey) {
        frame.key = end - index <= 128 ? source.subarray(index + 1, end).toString("utf8") : "";
      } else if (frame?.kind === "object") {
        const key = frame.key;
        if (key === "type" && end - index <= 32) {
          const value = source.subarray(index + 1, end).toString("utf8");
          if (value === "image" || value === "document" || value === "input_image") frame.attachment = true;
        } else if (key === "data" && stack.some(value => value.attachment) && end > index + 1) {
          ranges.push([index + 1, end]);
        }
        frame.key = "";
      }
      index = end + 1; continue;
    }
    if (byte === 0x2c || byte === 0x3a || isJsonSpace(byte)) { index++; continue; }
    const frame = stack.at(-1);
    if (frame?.kind === "object") {
      if (frame.key === "type" && (source.subarray(index, index + 5).toString("ascii") === "image"
        || source.subarray(index, index + 8).toString("ascii") === "document"
        || source.subarray(index, index + 11).toString("ascii") === "input_image")) {
        const value = source.subarray(index, Math.min(source.length, index + 11)).toString("ascii").split(/[\s,}\]]/, 1)[0];
        if (value === "image" || value === "document" || value === "input_image") frame.attachment = true;
      }
      frame.key = "";
    }
    index++;
  }
  if (!ranges.length) return Buffer.from(source);
  const output: Buffer[] = [];
  let offset = 0;
  for (const [start, end] of ranges) { output.push(source.subarray(offset, start)); offset = end; }
  output.push(source.subarray(offset));
  return Buffer.concat(output);
}

function jsonStringEnd(bytes: Buffer, quote: number): number {
  let index = quote + 1;
  while (index < bytes.length) {
    if (bytes[index] === 0x5c) { index += 2; continue; }
    if (bytes[index] === 0x22) return index;
    index++;
  }
  return bytes.length - 1;
}

function isJsonSpace(value: number): boolean { return value === 0x20 || value === 0x09 || value === 0x0a || value === 0x0d; }

function isEligibleInboundRecord(row: Record<string, unknown>): boolean {
  return row.isSidechain !== true && row.isMeta !== true && row.isVisibleInTranscriptOnly !== true;
}

function codexToolUpdate(callId: string, type: string, item: Record<string, unknown>, eventType: string): ToolCallUpdate | null {
  const statusValue = eventType === "item_started" ? "inProgress" : eventType === "item_failed" ? "failed" : item.status;
  if (type === "CommandExecution") {
    const result = item.aggregated_output ?? item.aggregatedOutput ?? null;
    const exitCode = item.exit_code ?? item.exitCode;
    return { callId, name: "Run command", arguments: { command: item.command, cwd: item.cwd }, result,
      status: toolStatus(statusValue, exitCode === undefined || exitCode === 0), resultTruncated: false };
  }
  if (type === "McpToolCall") {
    const result = asRecord(item.result);
    return { callId, name: typeof item.tool === "string" ? item.tool : "MCP tool", arguments: item.arguments ?? {},
      result: item.result ?? null, status: toolStatus(statusValue, result.isError !== true), resultTruncated: false };
  }
  if (type === "DynamicToolCall") {
    return { callId, name: typeof item.tool === "string" ? item.tool : "Dynamic tool", arguments: item.arguments ?? {},
      result: item.contentItems ?? null, status: toolStatus(statusValue, item.success !== false), resultTruncated: false };
  }
  if (type === "FileChange") {
    return { callId, name: "File changes", arguments: item.changes ?? [], result: statusValue ?? null,
      status: toolStatus(statusValue, statusValue !== "failed"), resultTruncated: false };
  }
  if (type === "CollabAgentToolCall") {
    return { callId, name: typeof item.tool === "string" ? item.tool : "Agent tool", arguments: { receiverThreadIds: item.receiverThreadIds ?? [] },
      result: statusValue ?? null, status: toolStatus(statusValue, true), resultTruncated: false };
  }
  return null;
}

function claudeToolItem(sessionId: string, callId: string, name: string, args: unknown, result: unknown,
  status: ToolCallRecord["status"], createdAtMs: number | null): NativeHistoryItem {
  const toolCall = sanitizeToolCallData({ callId, name, arguments: args, result, status, resultTruncated: false });
  return { id: `claude:tool:${callId}`, sessionId, role: "assistant", kind: "tool_call", text: toolCall.name, createdAtMs, toolCall };
}

function toolStatus(value: unknown, success: boolean): ToolCallRecord["status"] {
  if (value === "failed" || value === "declined" || !success) return "failed";
  if (value === "inProgress" || value === "running") return "running";
  return "done";
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(part => typeof part === "object" && part !== null && typeof (part as Record<string, unknown>).text === "string"
    ? String((part as Record<string, unknown>).text) : "").join("");
}

function timestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : null; }
  return null;
}

function validatePageSize(pageSize: number): void {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error("Native history page size must be from 1 to 100.");
}

function encodeCursor(value: HistoryCursor): string { return Buffer.from(JSON.stringify(value), "utf8").toString("base64url"); }

function decodeCursor(cursor: string, provider: Provider, sessionId: string, fileSize: number): HistoryCursor {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as HistoryCursor;
    if (value.version !== 1 || value.provider !== provider || value.sessionId !== sessionId
      || !Number.isSafeInteger(value.offset) || value.offset < 0 || value.offset > fileSize
      || (value.partial && (!Number.isSafeInteger(value.partial.lineEnd) || value.partial.lineEnd <= value.offset
        || value.partial.lineEnd > fileSize || !Number.isInteger(value.partial.itemCount) || value.partial.itemCount < 1))) throw new Error();
    return value;
  } catch { throw new Error("Native history cursor does not belong to this provider transcript."); }
}

function safeSessionId(value: string): boolean { return /^[a-zA-Z0-9-]+$/.test(value); }

function projectPathHash(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index++) hash = (hash << 5) - hash + value.charCodeAt(index) | 0;
  return Math.abs(hash).toString(36);
}

function asRecord(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; }
