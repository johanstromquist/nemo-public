import { spawn } from "node:child_process";

export interface FolderPickerResult { stdout: string; stderr: string; exitCode: number | null; }
export type FolderPickerLauncher = (command: string, args: string[]) => Promise<FolderPickerResult>;

/** Opens a native folder picker without invoking a shell. Cancel returns null. */
export async function pickFolder(platform = process.platform,
  launch: FolderPickerLauncher = launchPicker): Promise<string | null> {
  let command: string;
  let args: string[];
  if (platform === "darwin") {
    command = "osascript";
    args = ["-e", 'try\nset pickedFolder to choose folder with prompt "Choose an agent workspace"\nreturn POSIX path of pickedFolder\non error number -128\nreturn ""\nend try'];
  } else if (platform === "win32") {
    command = "powershell.exe";
    args = ["-NoProfile", "-NonInteractive", "-STA", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = 'Choose an agent workspace'; $dialog.ShowNewFolderButton = $false; if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }"];
  } else {
    throw new Error(`Native folder selection is unsupported on ${platform}.`);
  }

  const result = await launch(command, args);
  if (result.exitCode !== 0) {
    if (platform === "darwin" && /-128/.test(result.stderr)) return null;
    throw new Error("The folder picker could not be opened.");
  }
  const selected = result.stdout.trim();
  return selected || null;
}

function launchPicker(command: string, args: string[]): Promise<FolderPickerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", () => reject(new Error("The folder picker could not be started.")));
    child.once("close", exitCode => resolve({ stdout, stderr, exitCode }));
  });
}
