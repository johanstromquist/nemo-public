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
interface JsonlRecord { start: number; lineEnd: number; value: unknown; }
interface JsonlReaderOptions {
  file: string;
  provider: Provider;
  sessionId: string;
  cursor: string | null;
  pageSize: number;
  decode: RecordDecoder;
}

const HISTORY_READ_BUDGET_BYTES = 1024 * 1024;
const HISTORY_CHUNK_BYTES = 8_192;

class OversizedHistoryRecordError extends Error {
  constructor() {
    super("Native history could not be safely bounded within the 1 MiB per-request read limit; no record was skipped.");
    this.name = "OversizedHistoryRecordError";
  }
}

/** Reads backward under a per-request byte cap without skipping an oversized complete record. */
export async function readJsonlHistoryPage(options: JsonlReaderOptions): Promise<JsonlHistoryRead> {
  const { file, provider, sessionId, cursor, pageSize, decode } = options;
  validatePageSize(pageSize);
  const started = performance.now();
  const handle = await open(file, "r");
  let bytesRead = 0;
  let ignoredTrailingBytes = 0;
  const readAt = async (position: number, length: number): Promise<Buffer> => {
    if (length < 0) throw new Error("Native history read length is invalid.");
    if (bytesRead + length > HISTORY_READ_BUDGET_BYTES) throw new OversizedHistoryRecordError();
    const bytes = Buffer.alloc(length);
    if (length === 0) return bytes;
    const result = await handle.read(bytes, 0, length, position);
    bytesRead += result.bytesRead;
    if (result.bytesRead !== length) throw new Error("Native history changed while reading a page.");
    return bytes;
  };
  try {
    const fileSize = (await handle.stat()).size;
    let inputOffset = fileSize;
    let end = fileSize;
    let partial: HistoryCursor["partial"];
    if (cursor) {
      const state = decodeCursor(cursor, provider, sessionId, fileSize);
      end = state.offset;
      inputOffset = state.offset;
      partial = state.partial;
    }

    const descending: NativeHistoryItem[] = [];
    let nextCursor: string | null = null;
    let finished = false;
    if (!cursor && fileSize > 0) {
      const tail = await readUnterminatedTail(readAt, () => HISTORY_READ_BUDGET_BYTES - bytesRead, fileSize);
      end = tail.end;
      ignoredTrailingBytes = tail.ignoredTrailingBytes;
      if (tail.record) {
        const items = decode(tail.record.value);
        const remainder = appendDecodedItems(descending, items, items.length - 1, 0, pageSize);
        if (remainder !== null) {
          nextCursor = cursorBeforeRecord(provider, sessionId, tail.record.start, tail.record.lineEnd, remainder);
          finished = true;
        }
      }
    }
    if (partial) {
      const bytes = await readAt(end, partial.lineEnd - end);
      const items = decode(parseLine(bytes));
      if (partial.itemCount > items.length) throw new Error("Native history cursor no longer matches the transcript.");
      const remainder = appendDecodedItems(descending, items, partial.itemCount - 1, 0, pageSize);
      if (remainder !== null) {
        nextCursor = cursorBeforeRecord(provider, sessionId, end, partial.lineEnd, remainder);
        finished = true;
      }
    }

    finished ||= Boolean(nextCursor);
    let readEnd = end;
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let continuationOffset = end;
    const chunkSize = Math.max(HISTORY_CHUNK_BYTES, pageSize * 128);
    while (!finished && readEnd > 0) {
      const remainingBudget = HISTORY_READ_BUDGET_BYTES - bytesRead;
      if (remainingBudget === 0) break;
      const length = Math.min(readEnd, chunkSize, remainingBudget);
      const start = readEnd - length;
      const chunk = await readAt(start, length);
      const combined = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let completeStart = start;
      let complete = combined;
      if (start > 0) {
        const newline = combined.indexOf(10);
        if (newline < 0) {
          carry = combined;
          readEnd = start;
          if (bytesRead === HISTORY_READ_BUDGET_BYTES) {
            const madeProgress = continuationOffset < inputOffset || (partial !== undefined && continuationOffset === end) || end < inputOffset;
            if (!madeProgress) throw new OversizedHistoryRecordError();
            break;
          }
          continue;
        }
        carry = combined.subarray(0, newline + 1);
        completeStart += newline + 1;
        complete = combined.subarray(newline + 1);
        continuationOffset = completeStart;
      } else {
        carry = Buffer.alloc(0);
        continuationOffset = 0;
      }

      const records = parseRecords(complete, completeStart);
      if (start === 0) {
        const lastNewline = complete.lastIndexOf(10);
        const finalStart = lastNewline + 1;
        if (finalStart < complete.length) {
          const line = complete.subarray(finalStart);
          try {
            records.push({ start: completeStart + finalStart, lineEnd: completeStart + complete.length, value: parseLine(line) });
          } catch { ignoredTrailingBytes += line.length; }
        }
      }
      for (let index = records.length - 1; index >= 0; index--) {
        const record = records[index]!;
        const items = decode(record.value);
        if (items.length === 0) continue;
        const remainder = appendDecodedItems(descending, items, items.length - 1, 0, pageSize);
        if (remainder !== null) {
          nextCursor = cursorBeforeRecord(provider, sessionId, record.start, record.lineEnd, remainder);
          finished = true;
          break;
        }
      }
      if (finished) break;
      readEnd = start;
    }

    if (!finished && readEnd > 0 && bytesRead === HISTORY_READ_BUDGET_BYTES) {
      const madeProgress = continuationOffset < inputOffset || (partial !== undefined && continuationOffset === end) || end < inputOffset;
      if (!madeProgress || continuationOffset <= 0) throw new OversizedHistoryRecordError();
      nextCursor = encodeCursor({ version: 1, provider, sessionId, offset: continuationOffset });
    }

    const items = mergeOrderedHistoryItems(descending.reverse());
    return { items, nextCursor, bytesRead, elapsedMs: Number((performance.now() - started).toFixed(3)), ignoredTrailingBytes, fileSize };
  } finally {
    await handle.close();
  }
}

async function readUnterminatedTail(readAt: (position: number, length: number) => Promise<Buffer>, remainingBudget: () => number, fileSize: number): Promise<{
  end: number;
  record: JsonlRecord | null;
  ignoredTrailingBytes: number;
}> {
  const last = await readAt(fileSize - 1, 1);
  if (last[0] === 10) return { end: fileSize, record: null, ignoredTrailingBytes: 0 };

  let scanEnd = fileSize - 1;
  const newerChunks = [last];
  while (scanEnd > 0) {
    const length = Math.min(HISTORY_CHUNK_BYTES, scanEnd, remainingBudget());
    if (length === 0) throw new OversizedHistoryRecordError();
    const start = scanEnd - length;
    const chunk = await readAt(start, length);
    const newline = chunk.lastIndexOf(10);
    if (newline >= 0) {
      const tailStart = start + newline + 1;
      const tail = Buffer.concat([chunk.subarray(newline + 1), ...newerChunks]);
      try {
        return { end: tailStart, record: { start: tailStart, lineEnd: fileSize, value: parseLine(tail) }, ignoredTrailingBytes: 0 };
      } catch {
        return { end: tailStart, record: null, ignoredTrailingBytes: fileSize - tailStart };
      }
    }
    newerChunks.unshift(chunk);
    scanEnd = start;
  }
  const tail = Buffer.concat(newerChunks);
  try { return { end: 0, record: { start: 0, lineEnd: fileSize, value: parseLine(tail) }, ignoredTrailingBytes: 0 }; }
  catch { return { end: 0, record: null, ignoredTrailingBytes: fileSize }; }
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

function parseRecords(buffer: Buffer, baseOffset: number): JsonlRecord[] {
  const records: JsonlRecord[] = [];
  let start = 0;
  while (start < buffer.length) {
    const newline = buffer.indexOf(10, start);
    if (newline < 0) break;
    const lineEnd = newline > start && buffer[newline - 1] === 13 ? newline - 1 : newline;
    if (lineEnd > start) {
      try { records.push({ start: baseOffset + start, lineEnd: baseOffset + lineEnd, value: parseLine(buffer.subarray(start, lineEnd)) }); }
      catch { }
    }
    start = newline + 1;
  }
  return records;
}

function parseLine(line: Buffer): unknown {
  const text = line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf ? line.subarray(3).toString("utf8") : line.toString("utf8");
  return JSON.parse(text);
}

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
