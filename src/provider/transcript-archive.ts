import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { providerMetadata } from "./metadata.js";

export type TranscriptArchiveProvider = "claude" | "codex";

/** Owned writer and source binding required to rotate one native transcript safely. */
export interface TranscriptArchiveRotationOptions {
  dataDirectory: string;
  agentId: string;
  provider: TranscriptArchiveProvider;
  sessionId: string;
  sourcePath: string;
  stopWriter: () => Promise<void>;
  writerStopped: () => boolean;
  resumeWriter: () => Promise<void>;
  hooks?: { afterInstall?: () => void; afterResume?: () => Promise<void> };
}

/** Rotation outcome, including retained native bytes and cleanup deferred to recovery. */
export interface TranscriptArchiveRotationResult {
  rotated: boolean;
  archiveIndexPath: string | null;
  archivedBytes: number;
  retainedBytes: number;
  cleanupPending?: boolean;
}

const MAX_TRANSCRIPT_LINE_BYTES = 16 * 1024 * 1024;
const knownCodexRecordTypes = new Set([
  "session_meta", "event_msg", "response_item", "inter_agent_communication",
  "inter_agent_communication_metadata", "turn_context", "world_state", "compacted",
  "realtime_item", "retained_context", "security_risk_score", "token_usage_record",
]);

/** Returns the index only when at least one provider-bound archive segment is recorded. */
export async function transcriptArchiveIndexPath(dataDirectory: string, agentId: string, provider: TranscriptArchiveProvider,
  sessionId: string): Promise<string | null> {
  const directory = archiveDirectory(dataDirectory, agentId, provider, sessionId);
  try {
    const index = await readArchiveIndex(directory);
    return index.segments.length ? path.join(directory, "index.json") : null;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** Recovers one journal only after its provider/session transcript binding matches the caller's expected source path. */
export async function recoverTranscriptArchiveRotation(dataDirectory: string, agentId: string, provider: TranscriptArchiveProvider,
  sessionId: string, expectedSourcePath?: string): Promise<void> {
  const directory = archiveDirectory(dataDirectory, agentId, provider, sessionId);
  const journalPath = path.join(directory, "rotation.json");
  let journal: RotationJournal;
  try { journal = JSON.parse(await readFile(journalPath, "utf8")) as RotationJournal; }
  catch (error) { if (errorCode(error) === "ENOENT") return; throw new Error("Transcript archive recovery journal is unreadable."); }
  validateJournal(journal, directory, expectedSourcePath);
  if (journal.state === "committed") {
    await recoverCommittedRotation(directory, journal);
    return;
  }
  const activeHash = await hashFile(journal.sourcePath).catch(error => errorCode(error) === "ENOENT" ? null : Promise.reject(error));
  const backupPath = path.join(path.dirname(journal.sourcePath), journal.backupName);
  const hasBackup = await exists(backupPath);
  if (activeHash === journal.beforeHash || (activeHash === null && hasBackup)) {
    if (activeHash === null && hasBackup) {
      if (await hashFile(backupPath) !== journal.beforeHash) throw new Error("Transcript archive recovery found a changed rollback copy.");
      await rename(backupPath, journal.sourcePath);
    }
    await removeRotationFiles(directory, journal, true);
    return;
  }
  if (activeHash === journal.afterHash && hasBackup) {
    if (await hashFile(backupPath) !== journal.beforeHash) throw new Error("Transcript archive recovery found a changed rollback copy.");
    await rename(backupPath, journal.sourcePath);
    await removeRotationFiles(directory, journal, true);
    return;
  }
  if (activeHash === journal.afterHash && !hasBackup) {
    const archivePath = path.join(directory, journal.archiveName);
    if (!(await exists(archivePath)) || await hashFile(archivePath) !== journal.archiveHash) {
      throw new Error("Transcript archive recovery stopped because the committed archive is missing or changed.");
    }
    const index = await readArchiveIndex(directory);
    if (!index.segments.includes(journal.archiveName)) index.segments.push(journal.archiveName);
    await writeArchiveIndex(directory, index);
    await unlink(journalPath);
    return;
  }
  throw new Error("Transcript archive recovery stopped because the active file does not match the recorded rotation state.");
}

/** Archives records removed by the provider's safe checkpoint, verifies the writer stopped, then resumes the same native session. */
export async function rotateTranscriptArchive(options: TranscriptArchiveRotationOptions): Promise<TranscriptArchiveRotationResult> {
  validateOwnedPaths(options);
  const directory = archiveDirectory(options.dataDirectory, options.agentId, options.provider, options.sessionId);
  await recoverTranscriptArchiveRotation(options.dataDirectory, options.agentId, options.provider, options.sessionId, options.sourcePath);
  const beforeStop = await inspectTranscript(options.sourcePath, options.provider, options.sessionId);
  if (!beforeStop) return { rotated: false, archiveIndexPath: await transcriptArchiveIndexPath(options.dataDirectory, options.agentId, options.provider, options.sessionId), archivedBytes: 0, retainedBytes: 0 };
  let resumeAttempted = false;
  const resumeWriter = async () => { resumeAttempted = true; await options.resumeWriter(); };
  try {
    await options.stopWriter();
    if (!options.writerStopped()) throw new Error("Native transcript writer did not stop; rotation was not attempted.");
    const sourceSignature = await fileSignature(options.sourcePath);
    const plan = await inspectTranscript(options.sourcePath, options.provider, options.sessionId);
    if (!plan) {
      await resumeWriter();
      return { rotated: false, archiveIndexPath: await transcriptArchiveIndexPath(options.dataDirectory, options.agentId, options.provider, options.sessionId), archivedBytes: 0, retainedBytes: 0 };
    }
    if (sourceSignature !== await fileSignature(options.sourcePath)) throw new Error("Native transcript changed during archive preflight.");

    await mkdir(directory, { recursive: true, mode: 0o700 });
    const index = await readArchiveIndex(directory);
    const sequence = index.segments.length + 1;
    const archiveName = `${String(sequence).padStart(6, "0")}.jsonl`;
    const archivePath = path.join(directory, archiveName);
    if (await exists(archivePath)) throw new Error("Transcript archive sequence already exists outside its index.");
    const token = randomUUID();
    const archiveTemporary = `.${archiveName}.${token}.pending`;
    const retainedTemporary = `.${path.basename(options.sourcePath)}.${token}.retained`;
    const backupName = `.${path.basename(options.sourcePath)}.${token}.rollback`;
    const archiveTempPath = path.join(directory, archiveTemporary);
    const retainedTempPath = path.join(path.dirname(options.sourcePath), retainedTemporary);
    const backupPath = path.join(path.dirname(options.sourcePath), backupName);
    const journalPath = path.join(directory, "rotation.json");
    const beforeHash = await hashFile(options.sourcePath);
    const originalMode = (await lstat(options.sourcePath)).mode & 0o777;
    const staged = await writeSplitFiles(options.sourcePath, plan, archiveTempPath, retainedTempPath, originalMode);
    if (sourceSignature !== await fileSignature(options.sourcePath) || beforeHash !== staged.sourceHash || beforeHash !== await hashFile(options.sourcePath)) {
      await removePaths(archiveTempPath, retainedTempPath);
      throw new Error("Native transcript changed while archive files were staged.");
    }
    if (!staged.archivedBytes) {
      await removePaths(archiveTempPath, retainedTempPath);
      await resumeWriter();
      return { rotated: false, archiveIndexPath: await transcriptArchiveIndexPath(options.dataDirectory, options.agentId, options.provider, options.sessionId), archivedBytes: 0, retainedBytes: staged.retainedBytes };
    }

    const journal: RotationJournal = { version: 2, sourcePath: options.sourcePath, backupName, archiveName, archiveTemporary,
      retainedTemporary, state: "prepared", beforeHash, afterHash: staged.retainedHash, afterBytes: staged.retainedBytes,
      archiveHash: staged.archiveHash, previousSegments: [...index.segments] };
    await writeAtomicJournal(journalPath, journal, true);
    await link(options.sourcePath, backupPath);
    if (await hashFile(backupPath) !== beforeHash) throw new Error("Transcript rollback copy did not match the original.");
    if (!options.writerStopped()) throw new Error("Native transcript writer resumed before replacement.");
    await rename(retainedTempPath, options.sourcePath);
    await rename(archiveTempPath, archivePath);
    if (await hashFile(options.sourcePath) !== staged.retainedHash || await hashFile(archivePath) !== staged.archiveHash) {
      throw new Error("Installed transcript archive did not match its verified staged contents.");
    }
    options.hooks?.afterInstall?.();
    index.segments.push(archiveName);
    await writeArchiveIndex(directory, index);
    // Commit before reopening the writer so recovery never rolls back records appended after resume.
    await writeAtomicJournal(journalPath, { ...journal, state: "committed" }, false);
    await resumeWriter();
    await options.hooks?.afterResume?.();
    let cleanupPending = false;
    try { await unlink(backupPath); } catch { cleanupPending = true; }
    if (!cleanupPending) {
      try { await unlink(journalPath); } catch { cleanupPending = true; }
    }
    return { rotated: true, archiveIndexPath: path.join(directory, "index.json"), archivedBytes: staged.archivedBytes,
      retainedBytes: staged.retainedBytes, cleanupPending };
  } catch (error) {
    const journalPath = path.join(directory, "rotation.json");
    if (await exists(journalPath)) {
      let journal: RotationJournal;
      try {
        journal = JSON.parse(await readFile(journalPath, "utf8")) as RotationJournal;
        validateJournal(journal, directory, options.sourcePath);
      } catch (journalError) {
        throw new AggregateError([error, journalError], "Transcript rotation failed and its recovery journal could not be read.");
      }
      if (journal.state === "committed") {
        throw new Error("Transcript rotation committed; the active file was preserved and archive cleanup will recover on restart.", { cause: error });
      }
      try {
        if (!options.writerStopped()) {
          await options.stopWriter();
          if (!options.writerStopped()) throw new Error("Native transcript writer did not stop for rollback.");
        }
        await recoverTranscriptArchiveRotation(options.dataDirectory, options.agentId, options.provider, options.sessionId, options.sourcePath);
        if (options.writerStopped()) await options.resumeWriter();
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], "Transcript rotation failed and recovery or resume also failed.");
      }
    } else if (options.writerStopped() && !resumeAttempted) {
      await options.resumeWriter().catch(resumeError => { throw new AggregateError([error, resumeError], "Transcript inspection failed and the native session could not be resumed."); });
    }
    throw error;
  }
}

/** Recovers pending journals only after resolving each saved provider session's transcript path. */
export async function recoverAllTranscriptArchiveRotations(dataDirectory: string,
  sessions: readonly { agentId: string; provider: TranscriptArchiveProvider; sessionId: string; workspace: string }[],
  resolveSourcePath: (session: { agentId: string; provider: TranscriptArchiveProvider; sessionId: string; workspace: string }) => Promise<string>): Promise<void> {
  for (const session of sessions) {
    const directory = archiveDirectory(dataDirectory, session.agentId, session.provider, session.sessionId);
    if (!(await exists(path.join(directory, "rotation.json")))) continue;
    const sourcePath = await resolveSourcePath(session);
    await recoverTranscriptArchiveRotation(dataDirectory, session.agentId, session.provider, session.sessionId, sourcePath);
  }
}

function parseRecord(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

function asRecord(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function nonEmptyString(value: unknown): string | null { return typeof value === "string" && value.length ? value : null; }

interface FileArchivePlan {
  lineCount: number;
  checkpointLine: number;
  retain: (lineNumber: number) => boolean;
}
interface RotationJournal {
  version: 2;
  state: "prepared" | "committed";
  sourcePath: string;
  backupName: string;
  archiveName: string;
  archiveTemporary: string;
  retainedTemporary: string;
  beforeHash: string;
  afterHash: string;
  afterBytes: number;
  archiveHash: string;
  previousSegments: string[];
}
interface ArchiveIndex { version: 1; segments: string[]; }

async function inspectTranscript(file: string, provider: TranscriptArchiveProvider, sessionId: string): Promise<FileArchivePlan | null> {
  const before = await fileSignature(file);
  const records = async function* () {
    let lineNumber = 0;
    for await (const bytes of jsonlLines(file)) {
      lineNumber++;
      const record = parseRecord(bufferLine(bytes));
      if (!record) throw new Error("Native transcript contains a malformed record; rotation was refused.");
      yield { lineNumber, record, bytes };
    }
    if (lineNumber === 0) return;
  };

  let plan: FileArchivePlan | null = null;
  if (providerMetadata(provider)?.archiveStrategy === "claude-prefix") {
    let boundaryLine = 0;
    let boundaryRecord: Record<string, unknown> | null = null;
    let summaryParent: string | null = null;
    let summarySeen = false;
    let lineCount = 0;
    for await (const row of records()) {
      lineCount = row.lineNumber;
      if (row.record.type === "system" && row.record.subtype === "compact_boundary") {
        boundaryLine = row.lineNumber;
        boundaryRecord = row.record;
        summaryParent = null;
        summarySeen = false;
      } else if (boundaryLine && !summarySeen && row.record.isCompactSummary === true) {
        summarySeen = true;
        summaryParent = nonEmptyString(row.record.parentUuid);
      }
    }
    if (boundaryLine && boundaryRecord) {
      const metadata = asRecord(boundaryRecord.compactMetadata);
      const preservedMessages = asRecord(metadata.preservedMessages);
      const preservedSegment = asRecord(metadata.preservedSegment);
      const needed = new Set<string>();
      for (const list of [preservedMessages.uuids, preservedMessages.allUuids]) {
        if (!Array.isArray(list)) continue;
        for (const uuid of list) {
          const value = nonEmptyString(uuid);
          if (value) needed.add(value);
        }
      }
      const preservedAnchor = nonEmptyString(preservedMessages.anchorUuid);
      if (preservedAnchor) needed.add(preservedAnchor);
      for (const key of ["headUuid", "anchorUuid", "tailUuid"]) {
        const value = nonEmptyString(preservedSegment[key]);
        if (value) needed.add(value);
      }
      const logicalParentUuid = nonEmptyString(boundaryRecord.logicalParentUuid);
      if (logicalParentUuid) needed.add(logicalParentUuid);
      if (summaryParent) needed.add(summaryParent);
      // Claude can point to preserved records before the boundary and the summary after it.
      const found = new Set<string>();
      let cut = boundaryLine;
      for await (const row of records()) {
        const uuid = nonEmptyString(row.record.uuid);
        if (uuid && needed.has(uuid)) {
          found.add(uuid);
          cut = Math.min(cut, row.lineNumber);
        }
      }
      if (found.size === needed.size && cut > 1) {
        plan = { lineCount, checkpointLine: boundaryLine, retain: lineNumber => lineNumber >= cut };
      }
    }
  } else {
    let lineCount = 0;
    let checkpointLine = 0;
    let turnContextLine = 0;
    let worldStateLine = 0;
    let checkpointTurnContextLine = 0;
    let checkpointWorldStateLine = 0;
    let valid = true;
    for await (const row of records()) {
      lineCount = row.lineNumber;
      const type = row.record.type;
      if (typeof type !== "string" || !knownCodexRecordTypes.has(type)) { valid = false; break; }
      if (row.lineNumber === 1 && (type !== "session_meta" || !validTimestamp(row.record.timestamp))) { valid = false; break; }
      if (row.lineNumber === 1 && asRecord(row.record.payload).id !== sessionId) { valid = false; break; }
      if (type === "compacted") {
        const prefix = bufferLine(row.bytes);
        if (!/^\{"timestamp":"[^"]+",(?:"ordinal":[0-9]+,)?"type":"compacted"/.test(prefix)) { valid = false; break; }
        checkpointLine = row.lineNumber;
        checkpointTurnContextLine = turnContextLine;
        checkpointWorldStateLine = worldStateLine;
      } else if (type === "turn_context") turnContextLine = row.lineNumber;
      else if (type === "world_state") worldStateLine = row.lineNumber;
    }
    if (valid && checkpointLine > 1 && checkpointTurnContextLine > 0) {
      const keep = new Set([1, checkpointTurnContextLine, ...(checkpointWorldStateLine ? [checkpointWorldStateLine] : [])]);
      plan = { lineCount, checkpointLine, retain: lineNumber => keep.has(lineNumber) || lineNumber >= checkpointLine };
    }
  }
  if (before !== await fileSignature(file)) throw new Error("Native transcript changed while its checkpoint was inspected.");
  return plan;
}

async function* jsonlLines(file: string): AsyncGenerator<Buffer> {
  let pending = Buffer.alloc(0);
  for await (const chunkValue of createReadStream(file)) {
    const chunk = chunkValue as Buffer;
    let start = 0;
    let newline = chunk.indexOf(10, start);
    while (newline >= 0) {
      const line = pending.length ? Buffer.concat([pending, chunk.subarray(start, newline + 1)]) : chunk.subarray(start, newline + 1);
      if (line.length > MAX_TRANSCRIPT_LINE_BYTES) throw new Error("Native transcript record exceeds the archive scan limit.");
      yield line;
      pending = Buffer.alloc(0);
      start = newline + 1;
      newline = chunk.indexOf(10, start);
    }
    if (start < chunk.length) pending = pending.length ? Buffer.concat([pending, chunk.subarray(start)]) : Buffer.from(chunk.subarray(start));
    if (pending.length > MAX_TRANSCRIPT_LINE_BYTES) throw new Error("Native transcript record exceeds the archive scan limit.");
  }
  if (pending.length) throw new Error("Native transcript ended with an unterminated record; rotation was refused.");
}

function bufferLine(buffer: Buffer): string { return buffer.toString("utf8").replace(/\r?\n$/, ""); }

async function writeSplitFiles(source: string, plan: FileArchivePlan, archivePath: string, retainedPath: string, mode: number): Promise<{
  archiveHash: string; retainedHash: string; sourceHash: string; archivedBytes: number; retainedBytes: number;
}> {
  const archive = await open(archivePath, "wx", 0o600);
  let retained;
  try { retained = await open(retainedPath, "wx", mode); }
  catch (error) { await archive.close(); await unlink(archivePath).catch(() => {}); throw error; }
  const archiveHash = createHash("sha256");
  const retainedHash = createHash("sha256");
  const sourceHash = createHash("sha256");
  let archivedBytes = 0;
  let retainedBytes = 0;
  try {
    let lineNumber = 0;
    for await (const line of jsonlLines(source)) {
      sourceHash.update(line);
      const keep = plan.retain(++lineNumber);
      const handle = keep ? retained : archive;
      let offset = 0;
      while (offset < line.length) {
        const result = await handle.write(line, offset, line.length - offset, null);
        offset += result.bytesWritten;
      }
      if (keep) { retainedHash.update(line); retainedBytes += line.length; }
      else { archiveHash.update(line); archivedBytes += line.length; }
    }
    if (lineNumber !== plan.lineCount) throw new Error("Native transcript changed while archive files were written.");
    await archive.sync();
    await retained.sync();
  } catch (error) {
    await archive.close(); await retained.close();
    await removePaths(archivePath, retainedPath);
    throw error;
  }
  await archive.close(); await retained.close();
  return { archiveHash: archiveHash.digest("hex"), retainedHash: retainedHash.digest("hex"), sourceHash: sourceHash.digest("hex"), archivedBytes, retainedBytes };
}

async function recoverJournalIndex(directory: string, journal: RotationJournal): Promise<void> {
  await writeArchiveIndex(directory, { version: 1, segments: [...journal.previousSegments] });
}

async function recoverCommittedRotation(directory: string, journal: RotationJournal): Promise<void> {
  const activeStat = await lstat(journal.sourcePath).catch(error => errorCode(error) === "ENOENT" ? null : Promise.reject(error));
  if (!activeStat?.isFile() || activeStat.size < journal.afterBytes
    || await hashFilePrefix(journal.sourcePath, journal.afterBytes) !== journal.afterHash) {
    throw new Error("Committed transcript rotation found an active file without the verified retained prefix; recovery left all files intact.");
  }

  const archivePath = path.join(directory, journal.archiveName);
  if (!(await exists(archivePath)) || await hashFile(archivePath) !== journal.archiveHash) {
    throw new Error("Committed transcript rotation found a missing or changed archive; recovery left all files intact.");
  }

  const index = await readArchiveIndex(directory);
  const committedSegments = [...journal.previousSegments, journal.archiveName];
  if (sameStrings(index.segments, journal.previousSegments)) {
    await writeArchiveIndex(directory, { version: 1, segments: committedSegments });
  } else if (!sameStrings(index.segments, committedSegments)) {
    throw new Error("Committed transcript rotation found an unexpected archive index; recovery left all files intact.");
  }

  const backupPath = path.join(path.dirname(journal.sourcePath), journal.backupName);
  if (await exists(backupPath)) {
    if (await hashFile(backupPath) !== journal.beforeHash) {
      throw new Error("Committed transcript rotation found a changed rollback copy; recovery left all files intact.");
    }
    await unlink(backupPath);
  }
  await rm(path.join(directory, journal.archiveTemporary), { force: true });
  await rm(path.join(path.dirname(journal.sourcePath), journal.retainedTemporary), { force: true });
  await unlink(path.join(directory, "rotation.json"));
}

async function removeRotationFiles(directory: string, journal: RotationJournal, restoreIndex: boolean): Promise<void> {
  const sourceDirectory = path.dirname(journal.sourcePath);
  const backupPath = path.join(sourceDirectory, journal.backupName);
  await rm(path.join(directory, journal.archiveName), { force: true });
  await rm(path.join(directory, journal.archiveTemporary), { force: true });
  await rm(path.join(sourceDirectory, journal.retainedTemporary), { force: true });
  await rm(backupPath, { force: true });
  if (restoreIndex) await recoverJournalIndex(directory, journal);
  await rm(path.join(directory, "rotation.json"), { force: true });
}

function validateJournal(journal: RotationJournal, directory: string, expectedSourcePath?: string): void {
  if (journal.version !== 2 || !["prepared", "committed"].includes(journal.state) || !path.isAbsolute(journal.sourcePath)
    || !expectedSourcePath || journal.sourcePath !== expectedSourcePath
    || !Number.isSafeInteger(journal.afterBytes) || journal.afterBytes < 0 || !/^[A-Za-z0-9._-]+\.rollback$/.test(journal.backupName)
    || !/^[A-Za-z0-9._-]+\.jsonl$/.test(journal.archiveName) || !/^\.[A-Za-z0-9._-]+\.pending$/.test(journal.archiveTemporary)
    || !/^\.[A-Za-z0-9._-]+\.retained$/.test(journal.retainedTemporary) || !/^[a-f0-9]{64}$/.test(journal.beforeHash)
    || !/^[a-f0-9]{64}$/.test(journal.afterHash) || !/^[a-f0-9]{64}$/.test(journal.archiveHash)
    || !Array.isArray(journal.previousSegments) || journal.previousSegments.some((name, index) => !/^\d{6}\.jsonl$/.test(name)
      || (index > 0 && name <= journal.previousSegments[index - 1]!))) {
    throw new Error(`Transcript rotation journal is invalid for ${directory}.`);
  }
  const sourceName = path.basename(journal.sourcePath);
  const sequence = `${String(journal.previousSegments.length + 1).padStart(6, "0")}.jsonl`;
  const tokenPrefix = `.${sourceName}.`;
  if (!sourceName || journal.archiveName !== sequence || !journal.backupName.startsWith(tokenPrefix) || !journal.backupName.endsWith(".rollback")) {
    throw new Error(`Transcript rotation journal is invalid for ${directory}.`);
  }
  const token = journal.backupName.slice(tokenPrefix.length, -".rollback".length);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token)
    || journal.archiveTemporary !== `.${journal.archiveName}.${token}.pending`
    || journal.retainedTemporary !== `.${sourceName}.${token}.retained`) {
    throw new Error(`Transcript rotation journal is invalid for ${directory}.`);
  }
}

async function readArchiveIndex(directory: string): Promise<ArchiveIndex> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(directory, "index.json"), "utf8"));
    const value = asRecord(parsed);
    if (value.version !== 1 || !Array.isArray(value.segments) || value.segments.some(name => typeof name !== "string" || !/^\d{6}\.jsonl$/.test(name))) {
      throw new Error("Transcript archive index is invalid.");
    }
    const segments = value.segments as string[];
    if (new Set(segments).size !== segments.length) throw new Error("Transcript archive index contains duplicate segments.");
    if (segments.some((segment, index) => index > 0 && segment <= segments[index - 1]!)) throw new Error("Transcript archive index is not ordered.");
    for (const segment of segments) {
      let segmentStat;
      try { segmentStat = await lstat(path.join(directory, segment)); }
      catch (error) { if (errorCode(error) === "ENOENT") throw new Error("Transcript archive index references a missing segment."); throw error; }
      if (!segmentStat.isFile()) throw new Error("Transcript archive index references a non-file segment.");
    }
    return { version: 1, segments };
  } catch (error) { if (errorCode(error) === "ENOENT") return { version: 1, segments: [] }; throw error; }
}

async function writeArchiveIndex(directory: string, index: ArchiveIndex): Promise<void> {
  const temporary = path.join(directory, `.index-${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(index)}\n`, { mode: 0o600, flag: "wx" });
  const handle = await open(temporary, "r+");
  try { await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, path.join(directory, "index.json"));
}

async function writeAtomicJournal(file: string, journal: RotationJournal, createOnly: boolean): Promise<void> {
  const temporary = path.join(path.dirname(file), `.rotation-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(journal)}\n`);
    await handle.sync();
  } finally { await handle.close(); }
  try {
    if (createOnly) await link(temporary, file);
    else await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

async function fileSignature(file: string): Promise<string> {
  const value = await lstat(file, { bigint: true });
  if (!value.isFile()) throw new Error("Native transcript source is not a regular file; rotation was refused.");
  return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function hashFilePrefix(file: string, byteLength: number): Promise<string> {
  const hash = createHash("sha256");
  if (byteLength === 0) return hash.digest("hex");
  let remaining = byteLength;
  for await (const chunkValue of createReadStream(file, { start: 0, end: Math.max(0, byteLength - 1) })) {
    const chunk = chunkValue as Buffer;
    const prefix = chunk.subarray(0, remaining);
    hash.update(prefix);
    remaining -= prefix.length;
  }
  if (remaining !== 0) throw new Error("Active transcript ended before the committed retained prefix.");
  return hash.digest("hex");
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function exists(file: string): Promise<boolean> { try { await lstat(file); return true; } catch (error) { if (errorCode(error) === "ENOENT") return false; throw error; } }
async function removePaths(...files: string[]): Promise<void> { await Promise.all(files.map(file => rm(file, { force: true }))); }
function errorCode(error: unknown): string { return error && typeof error === "object" && "code" in error ? String((error as NodeJS.ErrnoException).code) : ""; }
function validTimestamp(value: unknown): boolean { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function archiveDirectory(dataDirectory: string, agentId: string, provider: TranscriptArchiveProvider, sessionId: string): string {
  if (!path.isAbsolute(dataDirectory) || !providerMetadata(provider)?.capabilities.archive || !safeArchiveId(agentId) || !safeArchiveId(sessionId)) {
    throw new Error("Transcript archive identity or data path is invalid.");
  }
  return path.join(path.resolve(dataDirectory), "transcript-archives", agentId, provider, sessionId);
}
function safeArchiveId(value: string): boolean { return /^[A-Za-z0-9._-]{1,128}$/.test(value) && value !== "." && value !== ".."; }
function validateOwnedPaths(options: TranscriptArchiveRotationOptions): void {
  if (!path.isAbsolute(options.sourcePath) || !safeArchiveId(options.agentId) || !safeArchiveId(options.sessionId)) throw new Error("Transcript archive source or identity is invalid.");
  archiveDirectory(options.dataDirectory, options.agentId, options.provider, options.sessionId);
}
