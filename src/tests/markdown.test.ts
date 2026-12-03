import assert from "node:assert/strict";
import test from "node:test";
import { renderMarkdown } from "../markdown.js";

test("renders supported markdown while escaping HTML and rejecting unsafe links", () => {
  const html = renderMarkdown([
    '<script>alert(1)</script> <img src=x onerror="alert(1)">',
    "**bold** and `code`",
    "- first\n- second",
    "## Shell check results\n###### Final detail\ntext with # in the middle",
    "```js\nconst value = 1;\n```",
    "[unsafe](javascript:alert(1))",
  ].join("\n\n"));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<ul><li>first<\/li><li>second<\/li><\/ul>/);
  assert.match(html, /<pre><code>const value = 1;<\/code><\/pre>/);
  assert.match(html, /<h2>Shell check results<\/h2>/);
  assert.match(html, /<h6>Final detail<\/h6>/);
  assert.match(html, /<p>text with # in the middle<\/p>/);
  assert.match(html, /unsafe/);
  assert.doesNotMatch(html, /href="javascript:/);
});

test("renders pipe tables with alignment and inline markdown", () => {
  const html = renderMarkdown([
    "| Model | Status | Notes |",
    "| :--- | ---: | :---: |",
    "| **Nemo** | 2 | `ready` |",
    "| [Docs](https://example.com) | 3 | left \\| right |",
  ].join("\n"));

  assert.equal(html, '<table><thead><tr><th style="text-align:left">Model</th><th style="text-align:right">Status</th><th style="text-align:center">Notes</th></tr></thead><tbody><tr><td style="text-align:left"><strong>Nemo</strong></td><td style="text-align:right">2</td><td style="text-align:center"><code>ready</code></td></tr><tr><td style="text-align:left"><a href="https://example.com/" rel="noopener noreferrer">Docs</a></td><td style="text-align:right">3</td><td style="text-align:center">left | right</td></tr></tbody></table>');
});

test("escapes table cell HTML and leaves ordinary pipe text as a paragraph", () => {
  const html = renderMarkdown([
    "Name | Value",
    "--- | ---",
    "<img src=x onerror=alert(1)> | **safe**",
    "",
    "A | B without a separator is plain text",
  ].join("\n"));

  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<strong>safe<\/strong>/);
  assert.match(html, /<p>A \| B without a separator is plain text<\/p>/);
  assert.doesNotMatch(html, /<img src=/);
});
