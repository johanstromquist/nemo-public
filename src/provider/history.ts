import { open, realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { redactSecretShaped } from "./diagnostics.js";
import { renderToolCallUpdate } from "../tool-call.js";
import { sanitizeToolCallData } from "../tool-call-data.js";
import { parseNemoInboundMessage, type NemoMessageMarker } from "../message-marker.js";
import type { ChatAttachmentSummary, NativeHistoryItem, NativeHistoryPage, Provider, ToolCallRecord, ToolCallUpdate } from "../types.js";
import { claudeDocumentInputBlock, codexDocumentInputSuffix } from "./native-message.js";
import { providerMetadata } from "./metadata.js";

export type { NativeHistoryItem, NativeHistoryPage } from "../types.js";

export function visibleAttachmentMessageText(item: NativeHistoryItem, attachments: Array<ChatAttachmentSummary & { extractedText: string | null }>, provider: Provider): string {
  const documents = attachments.filter(attachment => attachment.kind === "document"
    && (!providerMetadata(provider)?.documents?.nativePdf || attachment.mediaType !== "application/pdf"));
  if (!documents.length) return item.text;
  let text = item.text;
  if (provider === "claude" && item.providerDocumentBlocks?.length) {
    const remainingAttachments = [...documents];
    for (const block of [...item.providerDocumentBlocks].reverse()) {
      const attachmentIndex = remainingAttachments.findIndex(attachment => attachment.name === block.name && attachment.extractedText
        && block.text === redactSecretShaped(claudeDocumentInputBlock(attachment)));
      if (attachmentIndex < 0 || !text.endsWith(block.text)) return item.text;
      text = text.slice(0, -block.text.length);
      remainingAttachments.splice(attachmentIndex, 1);
    }
    return text;
  }
  if (providerMetadata(provider)?.attachmentPolicy === "codex" || providerMetadata(provider)?.attachmentPolicy === "antigravity") {
    const remainingAttachments = documents.filter(attachment => attachment.extractedText);
    while (remainingAttachments.length) {
      const attachmentIndex = remainingAttachments.findIndex(attachment => text.endsWith(redactSecretShaped(codexDocumentInputSuffix(attachment))));
      if (attachmentIndex < 0) return item.text;
      text = text.slice(0, -redactSecretShaped(codexDocumentInputSuffix(remainingAttachments[attachmentIndex]!)).length);
      remainingAttachments.splice(attachmentIndex, 1);
    }
  }
  return text;
}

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

interface HistoryProgressState {
  provider: Provider;
  sessionId: string;
  file: string;
  fileSize: number;
  decoderKey: string;
  phase: "locate" | "parse";
  rowEnd: number;
  scanOffset: number;
  rowStart: number | null;
  parseOffset: number;
  parser: StreamingJsonLineParser | null;
  partialItemCount?: number;
  continuationOffset: number;
}

type RecordDecoder = (row: unknown) => NativeHistoryItem[];
interface JsonlReaderOptions {
  file: string;
  provider: Provider;
  sessionId: string;
  cursor: string | null;
  pageSize: number;
  decode: RecordDecoder;
  decoderKey?: string;
}

const HISTORY_READ_BUDGET_BYTES = 1024 * 1024;
const HISTORY_PHYSICAL_SCAN_BUDGET_BYTES = 1024 * 1024;
const HISTORY_CHUNK_BYTES = 8_192;
const HISTORY_PROGRESS_MAX_STATES = 16;
const HISTORY_PROGRESS_TTL_MS = 5 * 60_000;
const historyProgress = new Map<string, { state: HistoryProgressState; touchedAt: number }>();
const activeHistoryProgress = new Map<string, number>();
const historyDecoderKeys = new WeakMap<RecordDecoder, number>();
let nextHistoryDecoderKey = 1;
const historyProgressRequests = new Map<string, {
  provider: Provider;
  sessionId: string;
  file: string;
  pageSize: number;
  decoderKey: string;
  promise: Promise<JsonlHistoryRead>;
}>();

class OversizedHistoryRecordError extends Error {
  constructor() {
    super("Native history row exceeds the 1 MiB logical page limit; no record was skipped.");
    this.name = "OversizedHistoryRecordError";
  }
}

class PhysicalHistoryScanLimitError extends Error {
  constructor() { super("Native history page exceeded its 1 MiB physical scan limit."); }
}

/** Reads backward under separate logical and physical page budgets without skipping a row. */
export async function readJsonlHistoryPage(options: JsonlReaderOptions): Promise<JsonlHistoryRead> {
  validatePageSize(options.pageSize);
  const progressLease: { id: string | null } = { id: null };
  const requestCursor = options.cursor;
  if (requestCursor?.startsWith("hp:")) {
    const match = /^hp:([0-9a-f-]{36})$/.exec(requestCursor);
    if (match) claimProgress(progressLease, match[1]!);
  }
  try {
    const canonicalOptions = { ...options, file: await realpath(options.file), decoderKey: options.decoderKey ?? historyDecoderKey(options.decode) };
    const cursor = canonicalOptions.cursor;
    if (!cursor?.startsWith("hp:")) return await readJsonlHistoryPageInternal(canonicalOptions, progressLease);
    assertProgressContext(cursor, canonicalOptions.provider, canonicalOptions.sessionId, canonicalOptions.file,
      canonicalOptions.decoderKey);
    const existing = historyProgressRequests.get(cursor);
    if (existing) {
      if (existing.provider !== canonicalOptions.provider || existing.sessionId !== canonicalOptions.sessionId
        || existing.file !== canonicalOptions.file || existing.pageSize !== canonicalOptions.pageSize
        || existing.decoderKey !== canonicalOptions.decoderKey) throw new Error("Native history continuation cursor does not belong to this request.");
      return await existing.promise;
    }
    if (historyProgressRequests.size >= HISTORY_PROGRESS_MAX_STATES) {
      throw new Error("Too many native history continuations are being read at once.");
    }
    const request = readJsonlHistoryPageInternal(canonicalOptions, progressLease);
    const context = { provider: canonicalOptions.provider, sessionId: canonicalOptions.sessionId, file: canonicalOptions.file,
      pageSize: canonicalOptions.pageSize, decoderKey: canonicalOptions.decoderKey, promise: request };
    historyProgressRequests.set(cursor, context);
    const clear = () => { if (historyProgressRequests.get(cursor) === context) historyProgressRequests.delete(cursor); };
    void request.then(clear, clear);
    return await request;
  } finally {
    if (progressLease.id) releaseProgress(progressLease.id);
  }
}

async function readJsonlHistoryPageInternal(options: JsonlReaderOptions, progressLease: { id: string | null }): Promise<JsonlHistoryRead> {
  const { file, provider, sessionId, cursor, pageSize, decode } = options;
  validatePageSize(pageSize);
  const started = performance.now();
  let handle: Awaited<ReturnType<typeof open>>;
  handle = await open(file, "r");
  let bytesRead = 0;
  let logicalBytesRead = 0;
  let ignoredTrailingBytes = 0;
  let activeProgress: { id: string; state: HistoryProgressState } | null = null;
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
    const info = await handle.stat();
    const fileSize = info.size;
    const absoluteFile = path.resolve(file);
    const descending: NativeHistoryItem[] = [];
    let boundary = fileSize;
    let scanCacheBuffer: Buffer | null = null;
    let scanCacheOffset = 0;
    let nextCursor: string | null = null;
    let partial: HistoryCursor["partial"];
    if (cursor?.startsWith("hp:")) {
      activeProgress = getProgress(cursor, provider, sessionId, absoluteFile, fileSize, options.decoderKey!);
      claimProgress(progressLease, activeProgress.id);
      boundary = activeProgress.state.continuationOffset;
    } else if (cursor) {
      const state = decodeCursor(cursor, provider, sessionId, fileSize);
      boundary = state.offset;
      partial = state.partial;
      if (partial) {
        activeProgress = createProgress(absoluteFile, fileSize, {
          provider, sessionId, file: absoluteFile, fileSize, decoderKey: options.decoderKey!, phase: "parse", rowEnd: partial.lineEnd,
          scanOffset: partial.lineEnd, rowStart: boundary, parseOffset: boundary, parser: new StreamingJsonLineParser(HISTORY_READ_BUDGET_BYTES),
          partialItemCount: partial.itemCount, continuationOffset: boundary,
        });
        claimProgress(progressLease, activeProgress.id);
      }
    }

    while (true) {
      if (activeProgress) {
        const completed = await advanceProgress(activeProgress.state, readAt, () => HISTORY_PHYSICAL_SCAN_BUDGET_BYTES - bytesRead,
          scanCacheBuffer ? { buffer: scanCacheBuffer, offset: scanCacheOffset } : undefined);
        if (!completed) {
          nextCursor = touchProgress(activeProgress.id, activeProgress.state, progressLease);
          activeProgress = { id: progressId(nextCursor), state: activeProgress.state };
          break;
        }
        const { parsed, rowStart, rowEnd, partialItemCount, scanCache } = completed;
        if (logicalBytesRead + parsed.logicalBytes > HISTORY_READ_BUDGET_BYTES) {
          deleteProgress(activeProgress.id);
          if (logicalBytesRead === 0) throw new OversizedHistoryRecordError();
          nextCursor = encodeCursor({ version: 1, provider, sessionId, offset: activeProgress.state.continuationOffset });
          break;
        }
        logicalBytesRead += parsed.logicalBytes;
        deleteProgress(activeProgress.id);
        if (scanCache) { scanCacheBuffer = scanCache.buffer; scanCacheOffset = scanCache.offset; }
        if (parsed.value === null) ignoredTrailingBytes += rowEnd - rowStart;
        else {
          const recordItems = decode(parsed.value);
          if (partialItemCount !== undefined) {
            if (partialItemCount > recordItems.length) throw new Error("Native history cursor no longer matches the transcript.");
            const remainder = appendDecodedItems(descending, recordItems, partialItemCount - 1, 0, pageSize);
            if (remainder !== null) { nextCursor = cursorBeforeRecord(provider, sessionId, rowStart, rowEnd, remainder); break; }
          } else {
            const remainder = appendDecodedItems(descending, recordItems, recordItems.length - 1, 0, pageSize);
            if (remainder !== null) { nextCursor = cursorBeforeRecord(provider, sessionId, rowStart, rowEnd, remainder); break; }
          }
        }
        boundary = rowStart;
        activeProgress = null;
        if (descending.length >= pageSize) {
          nextCursor = boundary > 0 ? encodeCursor({ version: 1, provider, sessionId, offset: boundary }) : null;
          break;
        }
        continue;
      }

      if (boundary <= 0) break;
      if (bytesRead >= HISTORY_PHYSICAL_SCAN_BUDGET_BYTES) {
        nextCursor = boundary > 0 ? encodeCursor({ version: 1, provider, sessionId, offset: boundary }) : null;
        break;
      }
      let rowEnd = boundary;
      const cachedByte = scanCacheBuffer && boundary > scanCacheOffset && boundary <= scanCacheOffset + scanCacheBuffer.length
        ? scanCacheBuffer[boundary - scanCacheOffset - 1] : undefined;
      if ((cachedByte ?? (await readAt(boundary - 1, 1))[0]) === 10) rowEnd--;
      if (rowEnd === 0) { boundary = 0; break; }
      activeProgress = createProgress(absoluteFile, fileSize, {
        provider, sessionId, file: absoluteFile, fileSize, decoderKey: options.decoderKey!, phase: "locate", rowEnd, scanOffset: rowEnd,
        rowStart: null, parseOffset: 0, parser: null, continuationOffset: boundary,
      });
      claimProgress(progressLease, activeProgress.id);
      const completed = await advanceProgress(activeProgress.state, readAt, () => HISTORY_PHYSICAL_SCAN_BUDGET_BYTES - bytesRead,
        scanCacheBuffer ? { buffer: scanCacheBuffer, offset: scanCacheOffset } : undefined);
      if (!completed) {
        nextCursor = touchProgress(activeProgress.id, activeProgress.state, progressLease);
        activeProgress = { id: progressId(nextCursor), state: activeProgress.state };
        break;
      }
      const { parsed, rowStart, rowEnd: completedEnd, scanCache } = completed;
      if (logicalBytesRead + parsed.logicalBytes > HISTORY_READ_BUDGET_BYTES) {
        deleteProgress(activeProgress.id);
        if (logicalBytesRead === 0) throw new OversizedHistoryRecordError();
        nextCursor = encodeCursor({ version: 1, provider, sessionId, offset: activeProgress.state.continuationOffset });
        break;
      }
      logicalBytesRead += parsed.logicalBytes;
      deleteProgress(activeProgress.id);
      if (scanCache) { scanCacheBuffer = scanCache.buffer; scanCacheOffset = scanCache.offset; }
      if (parsed.value === null) ignoredTrailingBytes += completedEnd - rowStart;
      else {
        const recordItems = decode(parsed.value);
        const remainder = appendDecodedItems(descending, recordItems, recordItems.length - 1, 0, pageSize);
        if (remainder !== null) { nextCursor = cursorBeforeRecord(provider, sessionId, rowStart, completedEnd, remainder); break; }
      }
      boundary = rowStart;
      activeProgress = null;
      if (descending.length >= pageSize) {
        nextCursor = boundary > 0 ? encodeCursor({ version: 1, provider, sessionId, offset: boundary }) : null;
        break;
      }
    }

    return { items: mergeOrderedHistoryItems(descending.reverse()), nextCursor, bytesRead,
      elapsedMs: Number((performance.now() - started).toFixed(3)), ignoredTrailingBytes, fileSize };
  } catch (error) {
    if (activeProgress) deleteProgress(activeProgress.id);
    throw error;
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

function createProgress(file: string, fileSize: number, state: HistoryProgressState): { id: string; state: HistoryProgressState } {
  pruneProgress();
  while (historyProgress.size >= HISTORY_PROGRESS_MAX_STATES) {
    const abandoned = [...historyProgress.entries()].filter(([id]) => !activeHistoryProgress.has(id))
      .sort((left, right) => left[1].touchedAt - right[1].touchedAt)[0];
    if (!abandoned) throw new Error("Too many native history scans are active to open another continuation.");
    historyProgress.delete(abandoned[0]);
  }
  const id = randomUUID();
  historyProgress.set(id, { state, touchedAt: Date.now() });
  return { id, state: { ...state, file, fileSize } };
}

function getProgress(cursor: string, provider: Provider, sessionId: string, file: string, fileSize: number,
  decoderKey: string): { id: string; state: HistoryProgressState } {
  pruneProgress();
  const match = /^hp:([0-9a-f-]{36})$/.exec(cursor);
  const id = match?.[1];
  const stored = id ? historyProgress.get(id) : undefined;
  if (!id || !stored || stored.state.provider !== provider || stored.state.sessionId !== sessionId || stored.state.file !== file
    || stored.state.fileSize > fileSize || stored.state.rowEnd > stored.state.fileSize
    || stored.state.decoderKey !== decoderKey) throw new Error("Native history continuation cursor is invalid or expired.");
  stored.touchedAt = Date.now();
  return { id, state: stored.state };
}

function assertProgressContext(cursor: string, provider: Provider, sessionId: string, file: string, decoderKey: string): void {
  const match = /^hp:([0-9a-f-]{36})$/.exec(cursor);
  const stored = match ? historyProgress.get(match[1]!) : undefined;
  if (!stored) throw new Error("Native history continuation cursor is invalid or expired. Reload history and retry.");
  if (stored.state.provider !== provider || stored.state.sessionId !== sessionId || stored.state.file !== file
    || stored.state.decoderKey !== decoderKey) {
    throw new Error("Native history continuation cursor does not belong to this request.");
  }
}

function historyDecoderKey(decode: RecordDecoder): string {
  let key = historyDecoderKeys.get(decode);
  if (key === undefined) { key = nextHistoryDecoderKey++; historyDecoderKeys.set(decode, key); }
  return `decoder-${key}`;
}

function touchProgress(id: string, state: HistoryProgressState, lease: { id: string | null }): string {
  historyProgress.delete(id);
  const nextId = randomUUID();
  historyProgress.set(nextId, { state, touchedAt: Date.now() });
  if (lease.id === id) {
    releaseProgress(id);
    activeHistoryProgress.set(nextId, (activeHistoryProgress.get(nextId) ?? 0) + 1);
    lease.id = nextId;
  }
  return `hp:${nextId}`;
}

function progressId(cursor: string): string {
  const match = /^hp:([0-9a-f-]{36})$/.exec(cursor);
  if (!match) throw new Error("Native history progress cursor could not be created.");
  return match[1]!;
}

function deleteProgress(id: string): void {
  historyProgress.delete(id);
}

function pruneProgress(): void {
  const cutoff = Date.now() - HISTORY_PROGRESS_TTL_MS;
  for (const [id, value] of historyProgress) {
    if (!activeHistoryProgress.has(id) && value.touchedAt < cutoff) historyProgress.delete(id);
  }
}

function claimProgress(lease: { id: string | null }, id: string): void {
  if (lease.id === id) return;
  if (lease.id) releaseProgress(lease.id);
  activeHistoryProgress.set(id, (activeHistoryProgress.get(id) ?? 0) + 1);
  lease.id = id;
}

function releaseProgress(id: string): void {
  const count = activeHistoryProgress.get(id) ?? 0;
  if (count <= 1) activeHistoryProgress.delete(id);
  else activeHistoryProgress.set(id, count - 1);
}

async function advanceProgress(state: HistoryProgressState, readAt: (position: number, length: number) => Promise<Buffer>,
  remaining: () => number,
  scanCache?: { buffer: Buffer; offset: number }): Promise<{ parsed: { value: unknown | null; logicalBytes: number }; rowStart: number; rowEnd: number;
    partialItemCount?: number; scanCache?: { buffer: Buffer; offset: number } } | null> {
  if (state.phase === "locate") {
    while (state.scanOffset > 0) {
      if (scanCache && state.scanOffset > scanCache.offset && state.scanOffset <= scanCache.offset + scanCache.buffer.length) {
        const localEnd = state.scanOffset - scanCache.offset;
        const newline = scanCache.buffer.lastIndexOf(10, localEnd - 1);
        if (newline >= 0) {
          state.rowStart = scanCache.offset + newline + 1;
          if (state.rowEnd <= scanCache.offset + scanCache.buffer.length) {
            const rowStart = state.rowStart;
            const line = scanCache.buffer.subarray(rowStart - scanCache.offset, state.rowEnd - scanCache.offset);
            return { parsed: parseLineData(line), rowStart, rowEnd: state.rowEnd, scanCache,
              ...(state.partialItemCount !== undefined ? { partialItemCount: state.partialItemCount } : {}) };
          }
          break;
        }
        state.scanOffset = scanCache.offset;
        scanCache = undefined;
        continue;
      }
      const budget = remaining();
      if (budget <= 0) return null;
      const length = Math.min(HISTORY_CHUNK_BYTES, state.scanOffset, budget);
      const start = state.scanOffset - length;
      const chunk = await readAt(start, length);
      scanCache = { buffer: chunk, offset: start };
      const newline = chunk.lastIndexOf(10);
      if (newline >= 0) state.rowStart = start + newline + 1;
      else state.scanOffset = start;
      if (newline >= 0) {
        if (state.rowEnd <= start + chunk.length) {
          const rowStart = state.rowStart!;
          const line = chunk.subarray(rowStart - start, state.rowEnd - start);
          return { parsed: parseLineData(line), rowStart, rowEnd: state.rowEnd,
            scanCache,
            ...(state.partialItemCount !== undefined ? { partialItemCount: state.partialItemCount } : {}) };
        }
        break;
      }
    }
    if (state.rowStart === null) state.rowStart = 0;
    state.phase = "parse";
    state.parseOffset = state.rowStart;
    state.parser = new StreamingJsonLineParser(HISTORY_READ_BUDGET_BYTES);
  }
  const rowStart = state.rowStart ?? 0;
  while (state.parseOffset < state.rowEnd) {
    const budget = remaining();
    if (budget <= 0) return null;
    const length = Math.min(HISTORY_CHUNK_BYTES, state.rowEnd - state.parseOffset, budget);
    const chunk = await readAt(state.parseOffset, length);
    state.parser!.push(chunk);
    state.parseOffset += length;
  }
  return { parsed: state.parser!.finish(), rowStart, rowEnd: state.rowEnd,
    ...(state.partialItemCount !== undefined ? { partialItemCount: state.partialItemCount } : {}) };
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
    decoderKey: "claude-native-history-v1",
    decode: row => decodeClaudeRecord(sessionId, row) });
}

export async function antigravityTranscriptPath(conversationId: string, home = homedir()): Promise<string> {
  if (!safeSessionId(conversationId)) throw new Error("Antigravity history conversation id is invalid.");
  return path.join(home, ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

export async function readAntigravityHistoryPage(conversationId: string, _workspace: string, cursor: string | null, pageSize: number): Promise<JsonlHistoryRead> {
  const file = await antigravityTranscriptPath(conversationId);
  return readJsonlHistoryPage({ file, provider: "antigravity", sessionId: conversationId, cursor, pageSize,
    decoderKey: "antigravity-native-history-v1", decode: row => decodeAntigravityRecord(conversationId, row) });
}

export function decodeAntigravityRecord(conversationId: string, raw: unknown): NativeHistoryItem[] {
  const row = asRecord(raw);
  const type = typeof row.type === "string" ? row.type : typeof row.event === "string" ? row.event : "";
  const payload = asRecord(row[type]);
  const createdAtMs = timestamp(row.timestamp ?? row.created_at ?? payload.timestamp ?? payload.created_at);
  if (type === "init") return [];
  if (type === "USER_INPUT") {
    const text = antigravityUserRequestText(typeof row.content === "string" ? row.content : textContent(row.content));
    const step = historyStepIndex(row.step_index);
    if (!text) return [];
    return [{ id: `antigravity:user:${conversationId}:${step ?? createHash("sha256").update(text).digest("hex")}`, sessionId: conversationId,
      role: "user", kind: "message", text: redactSecretShaped(text), createdAtMs, toolCall: null }];
  }
  if (type === "PLANNER_RESPONSE") {
    const items: NativeHistoryItem[] = [];
    const text = typeof row.content === "string" ? row.content : "";
    const step = historyStepIndex(row.step_index);
    if (text) items.push({ id: `antigravity:planner:${conversationId}:${step ?? createHash("sha256").update(text).digest("hex")}`,
      sessionId: conversationId, role: "assistant", kind: "message", text: redactSecretShaped(text), createdAtMs, toolCall: null });
    if (step !== null && Array.isArray(row.tool_calls)) {
      row.tool_calls.forEach((value, index) => {
        const call = asRecord(value);
        if (typeof call.name !== "string") return;
        const update: ToolCallUpdate = { callId: `agy:${conversationId}:${step + index + 1}`, name: call.name,
          arguments: call.args ?? {}, result: null, status: "running" };
        const rendered = renderToolCallUpdate({ ...update, provider: "antigravity", eventType: "PLANNER_RESPONSE" });
        const toolCall = sanitizeToolCallData(rendered);
        items.push({ id: `antigravity:step:${conversationId}:${step + index + 1}`, sessionId: conversationId,
          role: "assistant", kind: "tool_call", text: toolCall.name, createdAtMs, toolCall });
      });
    }
    return items;
  }
  if (type === "GENERIC") {
    const step = historyStepIndex(row.step_index);
    if (step === null || (row.status !== "DONE" && row.status !== "ERROR")) return [];
    const failed = row.status === "ERROR";
    const update: ToolCallUpdate = { callId: `agy:${conversationId}:${step}`, name: "Tool result", arguments: null,
      result: failed ? row.error ?? row.content ?? null : row.content ?? null, status: failed ? "failed" : "done" };
    const rendered = renderToolCallUpdate({ ...update, provider: "antigravity", eventType: "GENERIC" });
    const toolCall = sanitizeToolCallData(rendered);
    return [{ id: `antigravity:step:${conversationId}:${step}`, sessionId: conversationId,
      role: "assistant", kind: "tool_call", text: toolCall.name, createdAtMs, toolCall }];
  }
  if (type === "step_update") {
    if (payload.step_type !== "tool" || !payload.tool_info) return [];
    const info = asRecord(payload.tool_info);
    const index = payload.step_index;
    const callId = `agy:${conversationId}:${String(index ?? "unknown")}`;
    const error = asRecord(info.error);
    const failed = Object.keys(error).length > 0;
    const update: ToolCallUpdate = { callId, name: typeof info.name === "string" ? info.name : "Antigravity tool",
      arguments: info.parameters ?? {}, result: failed ? error : info.output ?? null,
      status: failed ? "failed" : payload.state === "ACTIVE" ? "running" : "done" };
    const rendered = renderToolCallUpdate({ ...update, provider: "antigravity", eventType: "step_update" });
    const toolCall = sanitizeToolCallData(rendered);
    return [{ id: `antigravity:step:${conversationId}:${String(index ?? "unknown")}`, sessionId: conversationId,
      role: "assistant", kind: "tool_call", text: toolCall.name, createdAtMs, toolCall }];
  }
  if (type === "result") {
    const text = typeof row.response === "string" ? row.response : typeof payload.response === "string" ? payload.response : "";
    if (!text) return [];
    const turn = String(row.num_turns ?? payload.num_turns ?? row.turn_id ?? payload.turn_id ?? createHash("sha256").update(JSON.stringify(payload)).digest("hex"));
    return [{ id: `antigravity:result:${turn}`, sessionId: conversationId,
      role: "assistant", kind: "message", text: redactSecretShaped(text), createdAtMs, toolCall: null }];
  }
  return [];
}

function historyStepIndex(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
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
  if (type === "user" && isImageDocumentCompanion(row, message)) return [];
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
  let providerDocumentBlocks: Array<{ name: string; text: string }> = [];
  let textIndex = 0;
  const appendText = () => {
    if (!text.trim()) { text = ""; return; }
    rows.push({ id: delivery && textIndex === 0 ? `nemo:message:${delivery.id}` : `claude:message:${uuid}:${textIndex}`,
      sessionId, role: type, kind: "message", text: redactSecretShaped(text), createdAtMs, toolCall: null,
      ...(delivery && textIndex === 0 ? { delivery } : {}),
      ...(type === "user" && textIndex === 0 ? { clientMessageId: uuid } : {}),
      ...(providerDocumentBlocks.length ? { providerDocumentBlocks } : {}) });
    textIndex++;
    text = "";
    providerDocumentBlocks = [];
  };
  for (const value of content) {
    if (typeof value === "string") { text += value; continue; }
    const block = asRecord(value);
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
      const injectedDocument = /^Attached document: ([^\r\n]+)\n/.exec(block.text);
      if (injectedDocument) providerDocumentBlocks.push({ name: injectedDocument[1]!, text: redactSecretShaped(block.text) });
    }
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
  const hasAttachmentContent = content.some(value => ["image", "document"].includes(String(asRecord(value).type)));
  if (type === "user" && rows.length === 0 && hasAttachmentContent) {
    rows.push({ id: `claude:message:${uuid}:0`, sessionId, role: "user", kind: "message", text: "", createdAtMs,
      toolCall: null, ...(delivery ? { delivery } : {}), clientMessageId: uuid });
  }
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
    const hasImage = type === "UserMessage" && Array.isArray(item.content)
      && item.content.some(value => ["image", "input_image", "localImage"].includes(String(asRecord(value).type)));
    if (!text && !hasImage) return [];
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

class StreamingJsonLineParser {
  private readonly output: Buffer[] = [];
  private outputLength = 0;
  private readonly frames: Array<{ kind: "object" | "array"; key: string; attachment: boolean }> = [];
  private mode: "normal" | "string" | "skip-data" | "image-url-probe" = "normal";
  private escaped = false;
  private imageUrlProbe: number[] = [];
  private imageUrlFrame: { kind: "object" | "array"; key: string; attachment: boolean } | null = null;
  private tokenFrame: { kind: "object" | "array"; key: string; attachment: boolean } | null = null;
  private token: number[] = [];
  private tokenValid = true;
  private pending: { frame: { kind: "object" | "array"; key: string; attachment: boolean } | null; value: string | null } | null = null;

  constructor(private readonly logicalLimit: number) {}

  push(chunk: Buffer): void {
    let copyStart = 0;
    for (let index = 0; index < chunk.length;) {
      const byte = chunk[index]!;
      if (this.mode === "image-url-probe") {
        const prefix = "data:";
        if (byte === prefix.charCodeAt(this.imageUrlProbe.length)) {
          this.imageUrlProbe.push(byte);
          index++;
          if (this.imageUrlProbe.length === prefix.length) {
            this.append(Buffer.from([0x22]), 0, 1);
            this.mode = "skip-data";
            this.escaped = false;
            this.imageUrlProbe = [];
            this.imageUrlFrame = null;
          }
          continue;
        }
        if (byte === 0x22) {
          const value = Buffer.from([0x22, ...this.imageUrlProbe, 0x22]);
          this.append(value, 0, value.length);
          copyStart = index + 1;
          this.mode = "normal";
          if (this.imageUrlFrame?.kind === "object") this.imageUrlFrame.key = "";
          this.imageUrlProbe = [];
          this.imageUrlFrame = null;
          index++;
          continue;
        }
        const value = Buffer.from([0x22, ...this.imageUrlProbe, byte]);
        this.append(value, 0, value.length);
        copyStart = index + 1;
        this.mode = "string";
        this.tokenFrame = this.imageUrlFrame?.kind === "object" ? this.imageUrlFrame : null;
        this.token = [...this.imageUrlProbe, byte];
        this.tokenValid = byte !== 0x5c;
        this.escaped = byte === 0x5c;
        this.imageUrlProbe = [];
        this.imageUrlFrame = null;
        index++;
        continue;
      }
      if (this.mode === "skip-data") {
        if (this.escaped) this.escaped = false;
        else if (byte === 0x5c) this.escaped = true;
        else if (byte === 0x22) {
          this.append(chunk, index, index + 1);
          copyStart = index + 1;
          this.mode = "normal";
          const frame = this.frames.at(-1);
          if (frame?.kind === "object") frame.key = "";
        }
        index++;
        continue;
      }
      if (this.mode === "string") {
        if (this.escaped) { this.tokenValid = false; this.escaped = false; }
        else if (byte === 0x5c) { this.tokenValid = false; this.escaped = true; }
        else if (byte === 0x22) {
          this.mode = "normal";
          this.pending = { frame: this.tokenFrame, value: this.tokenValid ? Buffer.from(this.token).toString("ascii") : null };
          this.tokenFrame = null;
          this.token = [];
        } else if (this.token.length <= 32) this.token.push(byte);
        else this.tokenValid = false;
        index++;
        continue;
      }

      if (this.pending && !isJsonSpace(byte)) this.flushPending(byte);
      if (byte === 0x22) {
        const parent = this.frames.at(-1);
        if (parent?.kind === "object" && parent.key === "data" && this.frames.some(frame => frame.attachment)) {
          this.append(chunk, copyStart, index + 1);
          copyStart = index + 1;
          this.mode = "skip-data";
          this.escaped = false;
        } else if (parent?.kind === "object" && parent.key === "image_url" && this.frames.some(frame => frame.attachment)) {
          this.append(chunk, copyStart, index);
          copyStart = index + 1;
          this.mode = "image-url-probe";
          this.imageUrlProbe = [];
          this.imageUrlFrame = parent;
        } else {
          this.mode = "string";
          this.tokenFrame = parent?.kind === "object" ? parent : null;
          this.token = [];
          this.tokenValid = true;
          this.escaped = false;
        }
      } else if (byte === 0x7b || byte === 0x5b) {
        const parent = this.frames.at(-1);
        if (parent?.kind === "object") parent.key = "";
        this.frames.push({ kind: byte === 0x7b ? "object" : "array", key: "", attachment: false });
      } else if (byte === 0x7d || byte === 0x5d) this.frames.pop();
      else if (byte === 0x2c) {
        const frame = this.frames.at(-1);
        if (frame?.kind === "object") frame.key = "";
      } else if (!isJsonSpace(byte) && byte !== 0x3a) {
        const frame = this.frames.at(-1);
        if (frame?.kind === "object") frame.key = "";
      }
      index++;
    }
    if (this.mode !== "skip-data" && this.mode !== "image-url-probe") this.append(chunk, copyStart, chunk.length);
  }

  finish(): { value: unknown | null; logicalBytes: number } {
    const sanitized = Buffer.concat(this.output, this.outputLength);
    const text = sanitized[0] === 0xef && sanitized[1] === 0xbb && sanitized[2] === 0xbf
      ? sanitized.subarray(3).toString("utf8") : sanitized.toString("utf8");
    try { return { value: JSON.parse(text), logicalBytes: sanitized.length }; }
    catch { return { value: null, logicalBytes: sanitized.length }; }
  }

  private append(chunk: Buffer, from: number, to: number): void {
    if (to <= from) return;
    const length = to - from;
    if (this.outputLength + length > this.logicalLimit) throw new OversizedHistoryRecordError();
    this.output.push(Buffer.from(chunk.subarray(from, to)));
    this.outputLength += length;
  }

  private flushPending(next: number): void {
    const pending = this.pending;
    if (!pending) return;
    const frame = pending.frame;
    if (next === 0x3a && frame?.kind === "object") frame.key = pending.value ?? "";
    else {
      if (frame?.kind === "object" && frame.key === "type"
        && (pending.value === "image" || pending.value === "document" || pending.value === "input_image")) frame.attachment = true;
      if (frame?.kind === "object") frame.key = "";
    }
    this.pending = null;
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
        } else if (key === "image_url" && stack.some(value => value.attachment)
          && source.subarray(index + 1, index + 6).toString("ascii") === "data:") {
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

function isImageDocumentCompanion(row: Record<string, unknown>, message: Record<string, unknown>): boolean {
  if (row.isMeta !== true || row.turnCompanion !== true || !Array.isArray(message.content)) return false;
  return message.content.some(value => {
    const text = typeof value === "string" ? value : asRecord(value).type === "text" ? asRecord(value).text : undefined;
    return typeof text === "string" && /^\[(?:Image|Document): source: (?:\/|[A-Za-z]:[\\/])/.test(text);
  });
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

function antigravityUserRequestText(content: string): string {
  // Antigravity wraps submitted text in USER_REQUEST and appends generated metadata to the same field.
  const opening = "<USER_REQUEST>\n";
  const closing = "\n</USER_REQUEST>";
  if (!content.startsWith(opening)) return content;
  const end = content.indexOf(closing, opening.length);
  if (end < 0) return content;
  let suffix = content.slice(end + closing.length);
  while (suffix) {
    const match = suffix.match(/^\r?\n<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>\r?\n/);
    if (!match) return content;
    const ending = `\n</${match[1]}>`;
    const blockEnd = suffix.indexOf(ending, match[0].length);
    if (blockEnd < 0) return content;
    suffix = suffix.slice(blockEnd + ending.length);
  }
  return content.slice(opening.length, end);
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
