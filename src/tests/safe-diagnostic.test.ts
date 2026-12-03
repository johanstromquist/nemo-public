import assert from "node:assert/strict";
import test from "node:test";
import { safeDiagnostic } from "../provider/safe-diagnostic.js";

test("safe diagnostics redact short assignments, JSON credentials, and bearer values", () => {
  const input = [
    "api_key=x",
    '"access_token":"tiny"',
    "refresh-token: abc",
    'Authorization: "Bearer opaque-value"',
    "Bearer short-token",
    'client_secret = "s"',
    String.raw`"id_token":"with\"escaped-quote"`,
    "password:p",
    "AWS_SECRET_ACCESS_KEY=aws-secret",
    '"AWS_ACCESS_KEY_ID":"aws-id"',
    '"aws":{"accessKeyId":"aws-json-id","secretAccessKey":"aws-json-secret","sessionToken":"aws-json-session"}',
    "aws:session_token='aws-session'",
    String.raw`{\"AWS_SECRET_ACCESS_KEY\":\"short-value\"}`,
    String.raw`{\"awsSecretAccessKey\":\"escaped-camel-value\"}`,
  ].join("\n");
  const sanitized = safeDiagnostic(input);
  for (const secret of ["api_key=x", "tiny", "abc", "opaque-value", "short-token", '"s"', String.raw`with\"escaped-quote`, "password:p", "aws-secret", "aws-id", "aws-json-id", "aws-json-secret", "aws-json-session", "aws-session", "short-value", "escaped-camel-value"]) {
    assert.equal(sanitized.includes(secret), false, `diagnostic retained ${secret}`);
  }
  assert.equal((sanitized.match(/\[redacted\]/g) ?? []).length >= 15, true);
});

test("safe diagnostic truncation remains bounded after redaction", () => {
  const sanitized = safeDiagnostic(`token=secret ${"x".repeat(2000)}`, 128);
  assert.equal(sanitized.length <= 128, true);
  assert.equal(sanitized.includes("secret"), false);
});
