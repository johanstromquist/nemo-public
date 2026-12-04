import { spawn } from "node:child_process";

/** Opens a validated HTTPS URL in the operating system browser without shell interpolation. */
export async function openExternalUrl(value: string, platform = process.platform,
  launch: (command: string, args: string[]) => Promise<void> = spawnDetached): Promise<void> {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Only HTTPS sign-in URLs can be opened externally.");
  const [command, args] = platform === "darwin" ? ["open", [url.toString()]]
    : platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url.toString()]]
      : platform === "linux" ? ["xdg-open", [url.toString()]]
        : ["", []];
  if (!command) throw new Error(`Opening a browser is unsupported on ${platform}.`);
  await launch(command, args);
}

function spawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, shell: false });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
