import assert from "node:assert/strict";
import test from "node:test";
import { findProviderExecutable } from "../paths.js";

test("Windows default Codex discovery resolves the npm shim to its native package binary", async () => {
  const shimPath = String.raw`C:\Users\ce\AppData\Roaming\npm\codex.cmd`;
  const nativePath = String.raw`C:\Users\ce\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe`;
  const checked: string[] = [];
  const env: NodeJS.ProcessEnv = { PATH: String.raw`C:\Users\ce\AppData\Roaming\npm` };
  assert.equal(env.NEMO_CODEX_PATH, undefined);
  const presentFileSystem = {
    access: async (candidate: string): Promise<void> => {
      checked.push(candidate);
      if (candidate !== nativePath) throw new Error("ENOENT");
    },
    realpath: async (candidate: string): Promise<string> => candidate,
  };
  const npmShimOnPath = async (name: string): Promise<string> => {
    if (name === "codex") return shimPath;
    throw new Error(`Not found: ${name}`);
  };

  assert.equal(await findProviderExecutable("codex", env, {
    platform: "win32",
    architecture: "x64",
    findExecutable: npmShimOnPath,
    fileSystem: presentFileSystem,
  }), nativePath);
  assert.deepEqual(checked, [nativePath]);

  const absentFileSystem = {
    access: async (): Promise<void> => { throw new Error("ENOENT"); },
    realpath: async (candidate: string): Promise<string> => candidate,
  };
  await assert.rejects(
    findProviderExecutable("codex", env, {
      platform: "win32",
      architecture: "x64",
      findExecutable: npmShimOnPath,
      fileSystem: absentFileSystem,
    }),
    error => error instanceof Error && error.message.includes(shimPath) && error.message.includes(nativePath),
  );
});

test("Windows Codex discovery handles a flattened npm .bin layout and an APPDATA fallback", async () => {
  const localShim = String.raw`C:\0. Miguel\6. VSCode\node_modules\.bin\codex.cmd`;
  const localExe = String.raw`C:\0. Miguel\6. VSCode\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe`;
  const appData = String.raw`C:\Users\Miguel\AppData\Roaming`;
  const globalShim = String.raw`C:\Users\Miguel\AppData\Roaming\npm\codex.cmd`;
  const globalExe = String.raw`C:\Users\Miguel\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-arm64\vendor\aarch64-pc-windows-msvc\bin\codex.exe`;
  const fileSystem = {
    access: async (candidate: string) => {
      if (![localExe, globalExe].includes(candidate)) throw new Error("ENOENT");
    },
    realpath: async (candidate: string) => candidate,
  };
  assert.equal(await findProviderExecutable("codex", {}, {
    platform: "win32", architecture: "x64", fileSystem,
    findExecutable: async () => localShim,
  }), localExe);
  assert.equal(await findProviderExecutable("codex", { APPDATA: appData }, {
    platform: "win32", architecture: "arm64", fileSystem,
    findExecutable: async (name) => {
      if (name === globalShim) return name;
      throw new Error("ENOENT");
    },
  }), globalExe);
});
