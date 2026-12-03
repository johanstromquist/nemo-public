/** Render the small markdown subset used in agent replies. All input is escaped before markup is added. */
export function renderMarkdown(source: string): string {
  const escaped = escapeHtml(source.replace(/\r\n?/g, "\n"));
  const blocks = escaped.split(/\n{2,}/);
  return blocks.map(block => {
    const fence = block.match(/^```(?:[^\n]*)\n([\s\S]*?)\n```$/);
    if (fence) return `<pre><code>${fence[1]}</code></pre>`;
    const lines = block.split("\n");
    const table = renderTable(lines);
    if (table) return table;
    const listMatches = lines.map(line => line.match(listPrefixPattern));
    const listMatch = listMatches[0];
    if (listMatch && listMatches.every(Boolean)) {
      const ordered = /^\s*\d/.test(listMatch[0]!);
      const tag = ordered ? "ol" : "ul";
      const items = lines.map((line, index) => `<li>${inline(line.slice(listMatches[index]![0].length))}</li>`).join("");
      return `<${tag}>${items}</${tag}>`;
    }
    const headingLines = lines.map(line => line.match(/^(#{1,6})(?:[ \t]+(.*)|$)/));
    if (headingLines.some(Boolean)) {
      return lines.map((line, index) => {
        const heading = headingLines[index];
        if (!heading) return `<p>${inline(line)}</p>`;
        const level = heading[1]!.length;
        const content = (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "");
        return `<h${level}>${inline(content)}</h${level}>`;
      }).join("");
    }
    return `<p>${lines.map(inline).join("<br>")}</p>`;
  }).join("");
}

const listPrefixPattern = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/;

function renderTable(lines: string[]): string | null {
  if (lines.length < 2) return null;
  const headers = splitTableRow(lines[0]!);
  const alignments = splitTableRow(lines[1]!);
  if (!headers || !alignments || headers.length !== alignments.length) return null;
  const parsedAlignments = alignments.map(cell => {
    const value = cell.trim();
    if (!/^:?-{3,}:?$/.test(value)) return null;
    if (value.startsWith(":") && value.endsWith(":")) return "center";
    if (value.endsWith(":")) return "right";
    if (value.startsWith(":")) return "left";
    return null;
  });
  if (parsedAlignments.some((alignment, index) => alignment === null && !/^:?-{3,}:?$/.test(alignments[index]!.trim()))) return null;
  if (lines.slice(2).some(line => !splitTableRow(line))) return null;

  const cell = (value: string, index: number, tag: "th" | "td") => {
    const alignment = parsedAlignments[index];
    const align = alignment ? ` style="text-align:${alignment}"` : "";
    return `<${tag}${align}>${inline(value.trim().replace(/\\\|/g, "|"))}</${tag}>`;
  };
  const head = `<thead><tr>${headers.map((value, index) => cell(value, index, "th")).join("")}</tr></thead>`;
  const rows = lines.slice(2).map(line => {
    const values = splitTableRow(line);
    if (!values) return "";
    return `<tr>${headers.map((_, index) => cell(values[index] ?? "", index, "td")).join("")}</tr>`;
  }).join("");
  return `<table>${head}<tbody>${rows}</tbody></table>`;
}

function splitTableRow(line: string): string[] | null {
  const cells: string[] = [];
  let start = 0;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index]!;
    if (character === "|" && !escaped) {
      cells.push(line.slice(start, index));
      start = index + 1;
    }
    if (character === "\\" && !escaped) escaped = true;
    else escaped = false;
  }
  if (cells.length === 0) return null;
  cells.push(line.slice(start));
  if (cells[0]!.trim() === "") cells.shift();
  if (cells.at(-1)!.trim() === "") cells.pop();
  return cells;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function inline(value: string): string {
  const tokens = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]+\]\([^\s)]+\))/g;
  let html = "";
  let last = 0;
  for (const match of value.matchAll(tokens)) {
    const token = match[0];
    const index = match.index;
    html += value.slice(last, index);
    if (token.startsWith("`")) html += `<code>${token.slice(1, -1)}</code>`;
    else if (token.startsWith("**") || token.startsWith("__")) html += `<strong>${token.slice(2, -2)}</strong>`;
    else if (token.startsWith("*") || token.startsWith("_")) html += `<em>${token.slice(1, -1)}</em>`;
    else {
      const link = token.match(/^\[([^\]]+)\]\(([^\s)]+)\)$/)!;
      let safeUrl: URL | null = null;
      try { safeUrl = new URL(link[2]!); } catch { /* Relative and malformed URLs are not allowed. */ }
      if (safeUrl && (safeUrl.protocol === "http:" || safeUrl.protocol === "https:")) {
        html += `<a href="${escapeHtml(safeUrl.href)}" rel="noopener noreferrer">${link[1]}</a>`;
      } else html += link[1]!;
    }
    last = index + token.length;
  }
  return html + value.slice(last);
}
