import assert from "node:assert/strict";
import test from "node:test";
import { providerFailure, StderrTail } from "../provider/diagnostics.js";

test("stderr tail joins chunk boundaries before redaction and caps retained bytes", () => {
  const tail = new StderrTail();
  tail.append(Buffer.from(`old output\n${"x".repeat(4088)}\napi_key=secret-value\n`));
  assert.ok(Buffer.byteLength(tail.diagnostic(), "utf8") <= 4096);
  assert.match(tail.diagnostic(), /api_key=\[redacted\]/);

  tail.clear();
  tail.append("provider refused sk-ant-abcdefghijkl");
  tail.append("mnopqrstu\n");
  assert.equal(tail.diagnostic(), "provider refused [redacted]");
  assert.doesNotMatch(tail.diagnostic(), /sk-ant-/);

  tail.clear();
  tail.append(`${"token=x ".repeat(900)}`);
  assert.ok(Buffer.byteLength(tail.diagnostic(), "utf8") <= 4096);
  assert.doesNotMatch(tail.diagnostic(), /token=x/);
});

test("stderr overflow never presents a partial first line", () => {
  const tail = new StderrTail();
  tail.append("partial-secret-line-".repeat(300));
  assert.equal(tail.diagnostic(), "");
  tail.append("\ncomplete diagnostic\n");
  assert.equal(tail.diagnostic(), "complete diagnostic");
});

test("provider failure preserves useful error text, redacts it, and does not reuse cleared stderr", () => {
  const tail = new StderrTail();
  tail.append("access_token=secret-value\nchild failed\n");
  const failure = providerFailure(new Error("request failed bearer BearerValue"), tail);
  assert.match(failure.message, /request failed/);
  assert.match(failure.message, /access_token=\[redacted\]/);
  assert.match(failure.message, /child failed/);
  assert.doesNotMatch(failure.message, /secret-value|BearerValue/);

  tail.clear();
  assert.equal(providerFailure(new Error("next operation failed"), tail).message, "next operation failed");
});

test("redacts namespaced short credential assignments split across chunks", () => {
  const tail = new StderrTail();
  tail.append("ANTHROPIC_API_");
  tail.append("KEY=x OPENAI_API_KEY='s' NEMO_AGENT_");
  tail.append('TOKEN:"t"\n');
  const detail = providerFailure(new Error("provider failed"), tail).message;
  assert.match(detail, /ANTHROPIC_API_KEY=\[redacted\]/);
  assert.match(detail, /OPENAI_API_KEY=\[redacted\]/);
  assert.match(detail, /NEMO_AGENT_TOKEN:\[redacted\]/);
  assert.doesNotMatch(detail, /KEY=x|KEY='s'|TOKEN:"t"/);
});

test("redacts suffixed AWS secret, access-key, and session-token assignments with short values", () => {
  const tail = new StderrTail();
  tail.append("AWS_SECRET_ACCESS_KEY=short-value AWS_ACCESS_KEY_ID='id' ");
  tail.append('AWS_SESSION_TOKEN:"s" AWS_SECRET_ACCESS_KEY_SUFFIX=x\n');
  const detail = providerFailure(new Error("provider failed"), tail).message;
  assert.match(detail, /AWS_SECRET_ACCESS_KEY=\[redacted\]/);
  assert.match(detail, /AWS_ACCESS_KEY_ID=\[redacted\]/);
  assert.match(detail, /AWS_SESSION_TOKEN:\[redacted\]/);
  assert.match(detail, /AWS_SECRET_ACCESS_KEY_SUFFIX=\[redacted\]/);
  assert.doesNotMatch(detail, /short-value|'id'|\"s\"|SUFFIX=x/);
});

test("redacts JSON-quoted and escaped JSON credential keys with short values", () => {
  const tail = new StderrTail();
  tail.append('{"AWS_SECRET_ACCESS_KEY":"short-value","token":"short-token"}\n');
  tail.append(String.raw`{\"AWS_SECRET_ACCESS_KEY\":\"escaped-short\",\"token\":\"escaped-token\"}`);
  const detail = providerFailure(new Error("provider failed"), tail).message;
  assert.ok(detail.includes(String.raw`{"AWS_SECRET_ACCESS_KEY":"[redacted]","token":"[redacted]"}`));
  assert.ok(detail.includes(String.raw`{\"AWS_SECRET_ACCESS_KEY\":\"[redacted]\",\"token\":\"[redacted]\"}`));
  assert.doesNotMatch(detail, /short-value|short-token|escaped-short|escaped-token/);
});
