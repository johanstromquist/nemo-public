import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { createWriteStream } from "node:fs";
import type { Stats } from "node:fs";
import { chmod, mkdir, open, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { AgentRecord, ArtifactCategory, ArtifactPreview } from "./types.js";
import { isWithinPath } from "./paths.js";
import { AgentStore } from "./store.js";

const image = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"]);
const audio = new Set([".mp3", ".wav", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac", ".weba"]);
const video = new Set([".mp4", ".m4v", ".webm", ".mov", ".ogv"]);
const model = new Set([".stl", ".3mf", ".obj", ".glb", ".gltf", ".ply"]);
const code = new Set([
  ".c", ".cc", ".cpp", ".cs", ".css", ".go", ".h", ".hpp", ".java", ".js", ".jsx", ".mjs", ".cjs",
  ".php", ".py", ".rb", ".rs", ".sh", ".sql", ".swift", ".ts", ".tsx", ".vue", ".xml", ".yaml", ".yml",
  ".json", ".jsonc", ".toml", ".ini", ".cfg", ".conf", ".env", ".bat", ".cmd", ".ps1", ".psm1", ".dockerfile",
]);
const office = new Set([".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx"]);

const mimeTypes: Record<string, string> = {
  ".aac": "audio/aac", ".bmp": "image/bmp", ".csv": "text/csv; charset=utf-8", ".flac": "audio/flac",
  ".gif": "image/gif", ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".md": "text/markdown; charset=utf-8",
  ".m4a": "audio/mp4", ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".mp4": "video/mp4", ".oga": "audio/ogg",
  ".ogg": "audio/ogg", ".ogv": "video/ogg", ".opus": "audio/ogg; codecs=opus", ".pdf": "application/pdf",
  ".png": "image/png", ".svg": "image/svg+xml", ".tsv": "text/tab-separated-values; charset=utf-8", ".wav": "audio/wav",
  ".weba": "audio/webm", ".webm": "video/webm", ".webp": "image/webp", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** Browser preview and media response selected from a published file's extension. */
export interface ArtifactClassification {
  category: ArtifactCategory;
  preview: ArtifactPreview;
  mediaType: string;
}

/** Classifies a file for the dashboard's preview and download response. */
export function classifyArtifact(fileName: string): ArtifactClassification {
  const extension = path.extname(fileName).toLowerCase();
  const category: ArtifactCategory = image.has(extension) ? "image" : audio.has(extension) ? "audio" : video.has(extension) ? "video"
    : model.has(extension) ? "model" : extension === ".pdf" ? "pdf" : [".md", ".markdown"].includes(extension) ? "markdown"
      : [".html", ".htm"].includes(extension) ? "html" : [".csv", ".tsv"].includes(extension) ? "table"
        : [".txt", ".log"].includes(extension) || code.has(extension) ? "text" : office.has(extension) ? "office" : "other";
  const preview: ArtifactPreview = category === "image" && extension !== ".svg" ? "image" : category === "audio" ? "audio" : category === "video" ? "video"
    : category === "model" ? "model"
    : category === "pdf" ? "pdf" : category === "html" || extension === ".svg" ? "html" : category === "table" ? "table"
      : category === "markdown" || category === "text" ? "text" : "download";
  const mediaType = category === "text" || category === "markdown" || category === "table" ? "text/plain; charset=utf-8"
    : mimeTypes[extension] ?? "application/octet-stream";
  return { category, preview, mediaType };
}

/** Copies one agent-workspace file into Nemo storage after verifying the opened file remains inside that workspace. */
export async function publishWorkspaceArtifact(agent: AgentRecord, fileName: string, dataDirectory: string, store: AgentStore) {
  if (!fileName.trim()) throw new Error("Artifact path is required.");
  const workspace = await realpath(agent.workspace);
  const sourceFile = await openVerifiedWorkspaceFile(path.resolve(agent.workspace, fileName), workspace);
  const source = sourceFile.path;

  const id = randomUUID();
  const extension = path.extname(source).toLowerCase();
  const name = path.basename(source);
  const classification = classifyArtifact(name);
  const directory = path.join(dataDirectory, "artifacts", id);
  const destination = path.join(directory, name);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (extension === ".gltf") await copyGltfWithWorkspaceResources(sourceFile.handle, source, workspace, directory, destination);
    else await copyVerifiedWorkspaceFile(sourceFile.handle, destination);
    await chmod(destination, 0o600).catch(() => {});
    return store.recordArtifact({ id, agentId: agent.id, teamId: agent.teamId, name, extension, mediaType: classification.mediaType,
      category: classification.category, preview: classification.preview, sizeBytes: sourceFile.size, storagePath: destination,
      createdAt: new Date().toISOString() });
  } catch (error) {
    await rm(directory, { recursive: true }).catch(() => {});
    throw error;
  } finally {
    await sourceFile.handle.close();
  }
}

export interface VerifiedWorkspaceFile {
  path: string;
  handle: FileHandle;
  size: number;
}

/** @internal Open and verify the inode that will be copied from the workspace. */
export async function openVerifiedWorkspaceFile(candidate: string, workspace: string): Promise<VerifiedWorkspaceFile> {
  const canonicalWorkspace = await realpath(workspace);
  const resolved = await realpath(candidate);
  if (!isWithinPath(resolved, canonicalWorkspace)) throw new Error("Artifact path must resolve inside the agent workspace.");
  const before = await stat(resolved);
  if (!before.isFile()) throw new Error("Artifact path must point to a file.");

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(resolved, flags);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFileIdentity(before, opened)) {
      throw new Error("Artifact file changed during workspace validation.");
    }
    return { path: resolved, handle, size: opened.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** @internal Copy from the verified descriptor so a later pathname change cannot redirect the read. */
export async function copyVerifiedWorkspaceFile(handle: FileHandle, destination: string): Promise<void> {
  await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(destination, { flags: "wx", mode: 0o600 }));
}

async function copyGltfWithWorkspaceResources(sourceHandle: FileHandle, source: string, workspace: string, artifactDirectory: string, destination: string): Promise<void> {
  const manifest = JSON.parse(stripLeadingUtf8Bom(await sourceHandle.readFile("utf8"))) as { buffers?: Array<{ uri?: unknown }>; images?: Array<{ uri?: unknown }> };
  const references = [...(manifest.buffers ?? []), ...(manifest.images ?? [])];
  for (const reference of references) {
    if (typeof reference.uri !== "string" || reference.uri.startsWith("data:")) continue;
    const uri = reference.uri;
    if (/^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith("//")) throw new Error("glTF resources must be files inside the agent workspace.");
    let relativeUri: string;
    try { relativeUri = decodeURIComponent(uri.split(/[?#]/, 1)[0] ?? ""); }
    catch { throw new Error("glTF resource path is invalid."); }
    if (!relativeUri || path.posix.isAbsolute(relativeUri) || path.win32.isAbsolute(relativeUri) || relativeUri.includes("\\")) {
      throw new Error("glTF resource path must be relative to the agent workspace.");
    }
    const resourceFile = await openVerifiedWorkspaceFile(path.resolve(path.dirname(source), relativeUri), workspace);
    const workspaceRelative = path.relative(workspace, resourceFile.path);
    const assetPath = path.resolve(artifactDirectory, "files", workspaceRelative);
    const filesRoot = path.join(artifactDirectory, "files");
    try {
      if (!isWithinPath(assetPath, filesRoot)) throw new Error("glTF resource path is invalid.");
      await mkdir(path.dirname(assetPath), { recursive: true, mode: 0o700 });
      await copyVerifiedWorkspaceFile(resourceFile.handle, assetPath);
      await chmod(assetPath, 0o600).catch(() => {});
      reference.uri = `files/${workspaceRelative.split(path.sep).join("/")}`;
    } finally {
      await resourceFile.handle.close();
    }
  }
  await writeFile(destination, JSON.stringify(manifest), { mode: 0o600 });
}

function stripLeadingUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}
