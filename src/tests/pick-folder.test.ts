import assert from "node:assert/strict";
import test from "node:test";
import { pickFolder } from "../pick-folder.js";

test("macOS picker uses osascript and returns the selected POSIX path", async () => {
  let invocation: { command: string; args: string[] } | undefined;
  const selected = await pickFolder("darwin", async (command, args) => {
    invocation = { command, args };
    return { stdout: "/tmp/a workspace/\n", stderr: "", exitCode: 0 };
  });
  assert.deepEqual(invocation, { command: "osascript", args: ["-e", 'try\nset pickedFolder to choose folder with prompt "Choose an agent workspace"\nreturn POSIX path of pickedFolder\non error number -128\nreturn ""\nend try'] });
  assert.equal(selected, "/tmp/a workspace/");
});

test("Windows picker uses PowerShell STA and returns the selected path", async () => {
  let invocation: { command: string; args: string[] } | undefined;
  const selected = await pickFolder("win32", async (command, args) => {
    invocation = { command, args };
    return { stdout: "C:\\Users\\Test User\\Project\r\n", stderr: "", exitCode: 0 };
  });
  assert.equal(invocation?.command, "powershell.exe");
  assert.deepEqual(invocation?.args.slice(0, 4), ["-NoProfile", "-NonInteractive", "-STA", "-Command"]);
  assert.match(invocation?.args[4] ?? "", /FolderBrowserDialog/);
  assert.equal(selected, "C:\\Users\\Test User\\Project");
});

test("native picker cancellation returns null on macOS and Windows", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    assert.equal(await pickFolder(platform, async () => ({ stdout: "\r\n", stderr: "", exitCode: 0 })), null);
  }
  assert.equal(await pickFolder("darwin", async () => ({ stdout: "", stderr: "execution error: User canceled. (-128)", exitCode: 1 })), null);
});
