import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const playwrightModule = process.env.PLAYWRIGHT_MODULE;
const playwright = playwrightModule
  ? await import(path.isAbsolute(playwrightModule) ? pathToFileURL(playwrightModule).href : playwrightModule)
  : await import("playwright");

const windowsRoots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
const candidates = [
  path.join(homedir(), "Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"),
  path.join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  ...windowsRoots.map(root => path.join(root, "Google/Chrome/Application/chrome.exe")),
].filter(existsSync);

export async function launchChromium(options = {}) {
  const override = process.env.CHROME_PATH?.trim();
  if (override && !existsSync(override)) throw new Error(`CHROME_PATH does not exist: ${override}`);
  const executablePath = override || candidates[0];
  return playwright.chromium.launch({
    ...options,
    ...(executablePath ? { executablePath } : {}),
  });
}
