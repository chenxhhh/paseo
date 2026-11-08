import { Parser } from "htmlparser2";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { decodeString } from "micromark-util-decode-string";
import type { Nodes } from "mdast";

const ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?`;
const TAG = String.raw`<(?:[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>`;
const HTML = new RegExp(
  String.raw`(?<!\\)(?:<!--[\s\S]*?-->|<code\b[^>]*>[\s\S]*?<\/code\s*>|<summary\b[^>]*>[\s\S]*?<\/summary\s*>|${TAG})`,
  "gi",
);
const BLOCK_TAGS = new Set([
  "div",
  "p",
  "table",
  "tr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
]);
const EMPHASIS: Readonly<Record<string, string>> = { b: "**", strong: "**", i: "*", em: "*" };

/** Convert comment HTML to Markdown while preserving the original spelling of code. */
export function normalizeMarkdownHtml(source: string): string {
  if (!source.includes("<")) return source;
  const hasPipe = source.includes("|");
  const htmlRanges: { start: number; end: number; inTable: boolean }[] = [];
  function findHtml(node: Nodes, inTable = false) {
    if (node.type === "html" && node.position) {
      htmlRanges.push({
        start: node.position.start.offset!,
        end: node.position.end.offset!,
        inTable,
      });
    } else if ("children" in node) {
      const insideTable = inTable || node.type === "table";
      node.children.forEach((child) => findHtml(child, insideTable));
    }
  }
  findHtml(
    fromMarkdown(
      source,
      hasPipe ? { extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()] } : undefined,
    ),
  );
  const codeRanges: { start: number; end: number }[] = [];
  // Disable HTML parsing so code inside <details> remains visible to the Markdown parser.
  const tree = fromMarkdown(source, {
    extensions: [...(hasPipe ? [gfmTable()] : []), { disable: { null: ["htmlFlow", "htmlText"] } }],
    ...(hasPipe ? { mdastExtensions: [gfmTableFromMarkdown()] } : {}),
  });
  function protectCode(node: Nodes) {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) codeRanges.push({ start, end });
    } else if ("children" in node) node.children.forEach(protectCode);
  }
  protectCode(tree);
  const links: (string | undefined)[] = [];
  let previousTag: { name: string; end: number } | null = null;
  const convert = (raw: string, offset: number, inTable: boolean): string => {
    if (codeRanges.some(({ start, end }) => offset >= start && offset < end)) return raw;
    if (raw.startsWith("<!--")) return "";
    const summary = /^<summary\b[^>]*>([\s\S]*?)<\/summary\s*>$/i.exec(raw);
    if (summary) {
      previousTag = { name: "summary", end: offset + raw.length };
      return convertSummary(summary[1], source, offset + raw.length, inTable);
    }
    const code = /^<code\b[^>]*>([\s\S]*?)<\/code\s*>$/i.exec(raw);
    if (code)
      return inlineCode(
        code[1].replace(/&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);/g, (entity) =>
          decodeString(entity),
        ),
      );
    const closing = raw.startsWith("</");
    const name = /^<\/?([\w-]+)/.exec(raw)?.[1].toLowerCase() ?? "";
    const startsAfterBoundary = isAfterBlockBoundary(previousTag, source, offset, inTable);
    previousTag = { name, end: offset + raw.length };
    if (EMPHASIS[name]) return EMPHASIS[name];
    const boundary = layoutBoundary(
      name,
      source,
      raw,
      offset,
      closing,
      startsAfterBoundary,
      inTable,
    );
    if (boundary !== null) return boundary;
    if (name === "a") return markdownAnchor(raw, closing, links);
    if (name === "img" && !closing) return convertImage(raw);
    return "";
  };
  let result = "";
  let cursor = 0;
  for (const range of htmlRanges) {
    if (range.start < cursor) continue;
    result += source.slice(cursor, range.start);
    // Inline HTML code has separate opening/closing AST nodes. Convert the pair
    // together so its contents keep backslashes and get a safe backtick delimiter.
    const pairedPattern = range.inTable
      ? /^<(code|summary)\b[^>]*>(?:\\.|[^|\r\n])*?<\/\1\s*>/i
      : /^<(code|summary)\b[^>]*>[\s\S]*?<\/\1\s*>/i;
    const paired = pairedPattern.exec(source.slice(range.start));
    const end = paired ? Math.max(range.end, range.start + paired[0].length) : range.end;
    result += source
      .slice(range.start, end)
      .replace(HTML, (raw, offset) => convert(raw, range.start + offset, range.inTable));
    cursor = end;
  }
  return result + source.slice(cursor);
}

function attributes(tag: string): Record<string, string> {
  let result: Record<string, string> = {};
  const parser = new Parser({
    onopentag: (_name, value) => {
      result = value;
    },
  });
  parser.end(tag);
  return result;
}

function markdownUrl(url: string): string {
  return url.replace(/[<>\r\n]/g, (character) => encodeURIComponent(character));
}

function inlineCode(content: string): string {
  const runs = content.match(/`+/g) ?? [];
  const marker = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${marker}${padding}${content}${padding}${marker}`;
}

function markdownAnchor(raw: string, closing: boolean, links: (string | undefined)[]): string {
  if (closing) {
    const href = links.pop();
    return href === undefined ? "" : `](<${markdownUrl(href)}>)`;
  }
  const { href } = attributes(raw);
  links.push(href);
  return href === undefined ? "" : "[";
}

function tableCellPrefix(source: string, offset: number): string {
  let index = offset - 1;
  while (index >= 0) {
    const ch = source[index];
    if (ch === "\n" || ch === "\r") break;
    if (ch === "|") {
      let backslashes = 0;
      for (let b = index - 1; b >= 0 && source[b] === "\\"; b--) backslashes++;
      if (backslashes % 2 === 0) break;
    }
    index--;
  }
  return source.slice(index + 1, offset);
}

function tableCellSuffix(source: string, endOffset: number): string {
  let index = endOffset;
  while (index < source.length) {
    const ch = source[index];
    if (ch === "\n" || ch === "\r") break;
    if (ch === "|") {
      let backslashes = 0;
      for (let b = index - 1; b >= 0 && source[b] === "\\"; b--) backslashes++;
      if (backslashes % 2 === 0) break;
    }
    index++;
  }
  return source.slice(endOffset, index);
}

const EMPTY_CELL_BOUNDARY =
  /^(?:\s|<!--[\s\S]*?-->|<(?!img\b|code\b|summary\b)\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^>]*)?>)*$/i;

function isAtTableCellStart(source: string, offset: number): boolean {
  return EMPTY_CELL_BOUNDARY.test(tableCellPrefix(source, offset));
}

function isAtTableCellEnd(source: string, endOffset: number): boolean {
  return EMPTY_CELL_BOUNDARY.test(tableCellSuffix(source, endOffset));
}

function tableBlockBoundary(
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
): string {
  const endOffset = offset + raw.length;
  if (closing) {
    if (isAtTableCellEnd(source, endOffset)) return "";
    const following = tableCellSuffix(source, endOffset);
    const nextClosingTag = /^\s*<\/([\w-]+)/.exec(following);
    if (
      nextClosingTag &&
      (BLOCK_TAGS.has(nextClosingTag[1].toLowerCase()) ||
        nextClosingTag[1].toLowerCase() === "details")
    ) {
      return "";
    }
  } else if (startsAfterBoundary || isAtTableCellStart(source, offset)) {
    return "";
  }
  return "\v";
}

function blockBoundary(
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
): string {
  if (closing) {
    const following = source.slice(offset + raw.length);
    if (/^\s*$/.test(following) || following.startsWith("\n\n")) return "";
    const nextClosingTag = /^\s*<\/([\w-]+)/.exec(following);
    if (nextClosingTag && BLOCK_TAGS.has(nextClosingTag[1].toLowerCase())) return "";
  } else if (startsAfterBoundary) {
    return "";
  }
  return "\n\n";
}

const TABLE_BOUNDARY_TAGS = new Set(["br", "summary", "details"]);

function isAfterBlockBoundary(
  previousTag: { name: string; end: number } | null,
  source: string,
  offset: number,
  inTable: boolean,
): boolean {
  // Each gap is inspected once, rather than searching the complete prefix
  // for a preceding tag on every table row or nested block.
  if (!previousTag) return /^\s*$/.test(source.slice(0, offset));
  const isBoundary =
    BLOCK_TAGS.has(previousTag.name) || (inTable && TABLE_BOUNDARY_TAGS.has(previousTag.name));
  return isBoundary && /^\s*$/.test(source.slice(previousTag.end, offset));
}

function convertSummary(
  content: string,
  source: string,
  endOffset: number,
  inTable: boolean,
): string {
  const title = normalizeMarkdownHtml(content).trim();
  // A summary is one bold paragraph, even when its HTML title uses headings
  // or several block wrappers. Slice AST blocks so inline code stays literal.
  const inline = fromMarkdown(title)
    .children.map(({ position }) => title.slice(position!.start.offset!, position!.end.offset!))
    .join(" ");
  if (!inTable) return `**${inline}**\n\n`;
  const cleanInline = inline.replace(/\s*\r?\n\s*/g, " ");
  const trailing = isAtTableCellEnd(source, endOffset) ? "" : "\v";
  return cleanInline ? `**${cleanInline}**${trailing}` : trailing;
}

function convertImage(raw: string): string {
  const { src, alt = "" } = attributes(raw);
  return src ? `![${alt.replace(/[[\]\\]/g, "\\$&")}](<${markdownUrl(src)}>)` : alt;
}

function tableLayoutBoundary(
  name: string,
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
): string | null {
  const endOffset = offset + raw.length;
  if (name === "br") {
    return closing || isAtTableCellStart(source, offset) || isAtTableCellEnd(source, endOffset)
      ? ""
      : "\v";
  }
  if (name === "summary") {
    if (!closing) return "**";
    return isAtTableCellEnd(source, endOffset) ? "**" : "**\v";
  }
  if (name === "details") {
    const atBoundary =
      startsAfterBoundary ||
      isAtTableCellStart(source, offset) ||
      isAtTableCellEnd(source, endOffset);
    return atBoundary ? "" : "\v";
  }
  if (BLOCK_TAGS.has(name)) {
    return tableBlockBoundary(source, raw, offset, closing, startsAfterBoundary);
  }
  if ((name === "td" || name === "th") && closing) {
    return /^<t[dh]\b/i.test(source.slice(endOffset)) ? " " : "";
  }
  return null;
}

function layoutBoundary(
  name: string,
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
  inTable: boolean,
): string | null {
  if (inTable) {
    return tableLayoutBoundary(name, source, raw, offset, closing, startsAfterBoundary);
  }
  if (name === "br") return closing ? "" : "  \n";
  if (name === "summary") return closing ? "**\n\n" : "**";
  if (name === "details")
    return (closing ? offset + raw.length === source.length : offset === 0) ? "" : "\n\n";
  if (BLOCK_TAGS.has(name)) return blockBoundary(source, raw, offset, closing, startsAfterBoundary);
  if ((name === "td" || name === "th") && closing)
    return /^<t[dh]\b/i.test(source.slice(offset + raw.length)) ? " " : "";
  return null;
}
