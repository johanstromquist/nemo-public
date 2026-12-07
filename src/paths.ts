import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { providerMetadata } from "./provider/metadata.js";

export async function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const isAbsolute = path.isAbsolute(name) || /^[A-Za-z]:[\\/]/.test(name);
  const candidates: string[] = [];
  if (isAbsolute) {
    candidates.push(name);
  } else {
    const extensions = process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
      : [""];
    for (const directory of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
      for (const extension of extensions) {
        const suffix = path.extname(name) || !extension ? "" : extension.toLowerCase();
        candidates.push(path.join(directory, name + suffix));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      return await realpath(candidate);
    } catch {
      // Keep searching; callers receive one stable diagnostic below.
    }
  }
  throw new Error(`Executable not found: ${name}`);
}

export type ExecutableFileSystem = {
  access(filePath: string, mode?: number): Promise<void>;
  realpath(filePath: string): Promise<string>;
};

export interface ProviderExecutableDiscoveryOptions {
  platform?: NodeJS.Platform;
  architecture?: NodeJS.Architecture;
  findExecutable?: (name: string, env: NodeJS.ProcessEnv) => Promise<string>;
  fileSystem?: ExecutableFileSystem;
}

export async function findProviderExecutable(
  provider: import("./types.js").Provider,
  env: NodeJS.ProcessEnv = process.env,
  options: ProviderExecutableDiscoveryOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  const fileSystem = options.fileSystem ?? { access, realpath };
  const locate = options.findExecutable ?? ((name: string, searchEnv: NodeJS.ProcessEnv) => findExecutable(name, searchEnv));
  const resolve = (executable: string): Promise<string> => resolveProviderPath(provider, executable, platform, architecture, fileSystem);
  const metadata = providerMetadata(provider);
  const executable = metadata?.executable;
  if (!executable) throw new Error(`Provider executable discovery is unavailable for ${provider}.`);
  const override = env[executable.overrideEnvironmentVariable];
  if (override) return resolve(await locate(override, env));
  let fromPath: string | undefined;
  try { fromPath = await locate(executable.command, env); } catch { /* try standard per-user install locations */ }
  if (fromPath) return resolve(fromPath);
  const home = env.USERPROFILE || env.HOME;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const windows = platform === "win32";
  const candidates = [
    ...(home ? executable.userInstallDirectories.map(directory => pathApi.join(home, directory, windows ? `${executable.command}.exe` : executable.command)) : []),
    ...(windows && provider === "antigravity" && home
      ? executable.userInstallDirectories.map(directory => path.win32.join(home, directory, `${executable.command}.cmd`)) : []),
    ...(windows && executable.windowsNpmShim && env.APPDATA ? [path.win32.join(env.APPDATA, "npm", `${executable.command}.cmd`)] : []),
    ...(windows ? [] : [...executable.homebrewFallbacks]),
  ];
  for (const candidate of candidates.filter(Boolean)) {
    let executable: string;
    try { executable = await locate(candidate, env); } catch { continue; }
    return resolve(executable);
  }
  throw new Error(`Provider executable not found for ${provider}; install its local CLI or add it to PATH.`);
}

/** Resolve the native Codex binary shipped beside the Windows npm command shim. */
export async function resolveWindowsCodexNpmShim(
  shimPath: string,
  architecture: NodeJS.Architecture = process.arch,
  fileSystem: ExecutableFileSystem = { access, realpath },
): Promise<string> {
  const nativePackage: readonly [string, string] | undefined = architecture === "x64"
    ? ["codex-win32-x64", "x86_64-pc-windows-msvc"]
    : architecture === "arm64"
      ? ["codex-win32-arm64", "aarch64-pc-windows-msvc"]
      : undefined;
  if (!nativePackage) {
    throw new Error(`Codex command shim found at ${shimPath}, but no native Codex package mapping exists for Windows architecture ${architecture}.`);
  }
  const shimDirectory = path.win32.dirname(shimPath);
  // Local npm shims live in node_modules/.bin. Global npm shims sit beside node_modules.
  const modules = path.win32.basename(shimDirectory).toLowerCase() === ".bin"
    ? path.win32.dirname(shimDirectory) : path.win32.join(shimDirectory, "node_modules");
  const launcherRoot = path.win32.join(modules, "@openai", "codex");
  const roots = [
    path.win32.join(launcherRoot, "node_modules", "@openai", nativePackage[0]),
    path.win32.join(modules, "@openai", nativePackage[0]),
    launcherRoot,
  ];
  const candidates = roots.map(root => path.win32.join(root, "vendor", nativePackage[1], "bin", "codex.exe"));
  for (const candidate of candidates) {
    try { await fileSystem.access(candidate, constants.F_OK); return await fileSystem.realpath(candidate); }
    catch { /* try the next supported npm layout */ }
  }
  throw new Error(`Codex npm launcher at ${shimPath} was found, but no native ${nativePackage[0]} executable was found. Checked: ${candidates.join(", ")}. Set NEMO_CODEX_PATH to codex.exe if installed elsewhere.`);
}

async function resolveProviderPath(
  provider: import("./types.js").Provider,
  executable: string,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  fileSystem: ExecutableFileSystem,
): Promise<string> {
  if (providerMetadata(provider)?.executable?.windowsNpmShim && platform === "win32" && [".cmd", ".bat"].includes(path.win32.extname(executable).toLowerCase())) {
    return resolveWindowsCodexNpmShim(executable, architecture, fileSystem);
  }
  return executable;
}

export function appDataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") {
    const base = env.LOCALAPPDATA || env.APPDATA;
    if (!base) throw new Error("Windows app-data directory is unavailable");
    return path.join(base, "Nemo");
  }
  const home = env.HOME;
  if (!home) throw new Error("User home directory is unavailable");
  return path.join(home, "Library", "Application Support", "Nemo");
}

/** Returns the absolute Codex home owned by one Nemo data directory. */
export function codexHomeDirectory(dataDirectory: string): string {
  return path.resolve(dataDirectory, "codex-home");
}

/** Includes the root itself and rejects relative traversal using platform-specific path rules. */
export function isWithinPath(candidate: string, root: string, platform = process.platform): boolean {
  const pathApi = platform === "win32" ? path.win32 : path;
  const relative = pathApi.relative(root, candidate);
  const normalized = platform === "win32" ? relative.toLowerCase() : relative;
  return normalized === "" || (!normalized.startsWith(`..${pathApi.sep}`) && normalized !== ".." && !pathApi.isAbsolute(relative));
}
