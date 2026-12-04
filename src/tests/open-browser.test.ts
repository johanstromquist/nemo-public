import assert from "node:assert/strict";
import test from "node:test";
import { openExternalUrl } from "../open-browser.js";

for (const [platform, expectedCommand, expectedPrefix] of [
  ["darwin", "open", []],
  ["win32", "rundll32.exe", ["url.dll,FileProtocolHandler"]],
  ["linux", "xdg-open", []],
] as const) {
  test(`opens HTTPS sign-in URL safely on ${platform}`, async () => {
    let call: { command: string; args: string[] } | undefined;
    await openExternalUrl("https://auth.example.test/path?a=one&b=two", platform, async (command, args) => { call = { command, args }; });
    assert.equal(call?.command, expectedCommand);
    assert.deepEqual(call?.args, [...expectedPrefix, "https://auth.example.test/path?a=one&b=two"]);
  });
}

test("refuses non-HTTPS URLs before launching a browser", async () => {
  let launched = false;
  await assert.rejects(openExternalUrl("javascript:alert(1)", "linux", async () => { launched = true; }), /Only HTTPS/);
  assert.equal(launched, false);
});
