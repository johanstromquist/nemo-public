import assert from "node:assert/strict";
import test from "node:test";
import { loadBetterSqlite } from "../sqlite-diagnostics.js";

test("better-sqlite3 ABI errors include the active Node version and repair steps", () => {
  const nativeError = Object.assign(new Error("Module compiled for NODE_MODULE_VERSION 127; runtime requires 141"), { code: "ERR_DLOPEN_FAILED" });
  assert.throws(() => loadBetterSqlite(() => { throw nativeError; }, "v25.9.0"), error => {
    assert.match((error as Error).message, /ERR_DLOPEN_FAILED/);
    assert.match((error as Error).message, /Node v25\.9\.0/);
    assert.match((error as Error).message, /npm rebuild better-sqlite3/);
    assert.match((error as Error).message, /npm ci/);
    assert.equal((error as Error).cause, nativeError);
    return true;
  });
});

test("better-sqlite3 loader rethrows unrelated errors unchanged", () => {
  const failure = new Error("ordinary load failure");
  assert.throws(() => loadBetterSqlite(() => { throw failure; }), error => error === failure);
});
