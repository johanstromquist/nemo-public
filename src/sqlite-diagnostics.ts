/** Loads better-sqlite3 and adds Node ABI repair guidance only for native-module load failures. */
export function loadBetterSqlite<T>(load: () => T, nodeVersion = process.version): T {
  try { return load(); }
  catch (error) {
    const failure = error instanceof Error ? error as NodeJS.ErrnoException : null;
    if (failure?.code !== "ERR_DLOPEN_FAILED" && !failure?.message.includes("NODE_MODULE_VERSION")) throw error;
    const code = failure.code ? ` (${failure.code})` : "";
    throw new Error(`Nemo could not load better-sqlite3${code} with Node ${nodeVersion}. Rebuild it with the current Node version using \`npm rebuild better-sqlite3\` or \`npm ci\`, or switch back to the Node version used to install Nemo.`, { cause: error });
  }
}
