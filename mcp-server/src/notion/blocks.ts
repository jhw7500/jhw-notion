import type { BlockObjectRequest } from "@notionhq/client";
import { jsonByteLength, MAX_ITEMS_PER_ARRAY, MAX_REQUEST_BYTES } from "./request-limits.js";
import { MAX_RICH_TEXT_CHARS } from "./rich-text.js";

const SAFE_PARAGRAPH_CHARS = 1900; // 안전 마진
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MARKDOWN_BLOCK_LINE = /^(#{2,3}|-|\d{1,9}\.)[ \t]+(\S.*)$/;
const TABLE_ROW_BLOCK_START = /^ {0,3}(?:#{1,6}[ \t]|>|[-+*][ \t]|\d{1,9}[.)][ \t])/;

function textRun(content: string) {
  return { type: "text" as const, text: { content } };
}

function richText(text: string) {
  if (text.length <= MAX_RICH_TEXT_CHARS) return [textRun(text)];

  const runs: ReturnType<typeof textRun>[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + MAX_RICH_TEXT_CHARS, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    runs.push(textRun(text.slice(start, end)));
    start = end;
  }
  return runs;
}

function splitLongParagraph(text: string, preserveSurrogatePairs: boolean): string[] {
  const result: string[] = [];
  const maxLen = SAFE_PARAGRAPH_CHARS;
  let buf = text;
  while (buf.length > maxLen) {
    // 우선순위: 줄바꿈 → ". " → "; " → 공백 → 강제 슬라이스
    let cut = buf.lastIndexOf("\n", maxLen);
    if (cut < maxLen * 0.5) cut = buf.lastIndexOf(". ", maxLen);
    if (cut < maxLen * 0.5) cut = buf.lastIndexOf("; ", maxLen);
    if (cut < maxLen * 0.5) cut = buf.lastIndexOf(" ", maxLen);
    if (cut < maxLen * 0.5) cut = maxLen;
    if (preserveSurrogatePairs && /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(buf.slice(cut - 1, cut + 1))) cut--;
    const chunk = buf.slice(0, cut).trim();
    if (chunk) result.push(chunk);
    buf = buf.slice(cut).trim();
  }
  if (buf) result.push(buf);
  return result;
}

function textToParagraphBlocks(text: string, preserveSurrogatePairs = false): any[] {
  const paragraph = text.trim();
  if (!paragraph) return [];
  const chunks = paragraph.length > MAX_RICH_TEXT_CHARS
    ? splitLongParagraph(paragraph, preserveSurrogatePairs)
    : [paragraph];
  return chunks.map(para);
}

/** 프로젝트 템플릿의 본문을 빈 줄 기준으로 나누어 일반 문단에 저장한다. */
export function paragraphBlocks(content: string | undefined | null): any[] {
  return content?.split(/\n{2,}/).flatMap((paragraph) => textToParagraphBlocks(paragraph)) ?? [];
}

function isOpeningFence(match: RegExpExecArray | null): match is RegExpExecArray {
  return match !== null && (match[1][0] === "~" || !match[2].includes("`"));
}

function splitPipeRow(line: string): string[] | undefined {
  if (!line.includes("|") || /^(?: {4}| {0,3}\t)/.test(line)) return;
  const row = line.trim();
  const cells: string[] = [];
  let start = 0;
  let escaped = false;
  for (let index = 0; index < row.length; index++) {
    const char = row[index];
    if (char === "|" && !escaped) {
      if (index > 0) cells.push(row.slice(start, index));
      start = index + 1;
    }
    escaped = char === "\\" && !escaped;
  }
  if (start === 0) return;
  if (start < row.length) cells.push(row.slice(start));
  return cells.map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function readPipeTable(source: string[], start: number): { end: number; block?: BlockObjectRequest } | undefined {
  if (start + 1 >= source.length || TABLE_ROW_BLOCK_START.test(source[start])) return;
  const header = splitPipeRow(source[start]);
  if (!header?.length) return;
  const delimiter = splitPipeRow(source[start + 1]);
  if (!delimiter?.length || !delimiter.every((cell) => /^:?-+:?$/.test(cell))) return;

  const width = header.length;
  const fitsRow = (cells: string[]) =>
    cells.length === width && cells.every((cell) => cell.length <= MAX_RICH_TEXT_CHARS);
  const rows = [header];
  let valid = delimiter.length === width && width <= MAX_ITEMS_PER_ARRAY && fitsRow(header);
  let end = start + 2;
  for (; end < source.length; end++) {
    const line = source[end];
    if (TABLE_ROW_BLOCK_START.test(line) || isOpeningFence(FENCE_LINE.exec(line))) break;
    const cells = splitPipeRow(line);
    if (!cells) break;
    // Keep scanning after a rejection so the same input cannot become a smaller table.
    if (!valid) continue;
    valid = rows.length < MAX_ITEMS_PER_ARRAY && fitsRow(cells);
    if (valid) rows.push(cells);
  }
  if (!valid) return { end };

  const block: BlockObjectRequest = {
    object: "block",
    type: "table",
    table: {
      table_width: width,
      has_column_header: true,
      has_row_header: false,
      children: rows.map((cells) => ({
        object: "block",
        type: "table_row",
        table_row: { cells: cells.map((cell) => cell ? [textRun(cell)] : []) },
      })),
    },
  };
  return jsonByteLength({ children: [block] }) <= MAX_REQUEST_BYTES ? { end, block } : { end };
}

/** 본문의 2·3단계 제목과 목록을 변환하고, 표를 지원하는 저장 도구에서는 파이프 표도 변환한다. */
export function markdownBlocks(
  content: string | undefined | null,
  { tables = false }: { tables?: boolean } = {},
): any[] {
  if (!content || !content.trim()) return [];

  const children: any[] = [];
  let lines: string[] = [];
  let containsRejectedTable = false;
  let fence: string | undefined;
  function flushParagraph() {
    for (const paragraph of textToParagraphBlocks(lines.join("\n"), containsRejectedTable)) {
      children.push(paragraph);
    }
    lines = [];
    containsRejectedTable = false;
  }

  const source = content.split(/\r?\n/);
  for (let index = 0; index < source.length; index++) {
    const line = source[index];
    const fenceLine = FENCE_LINE.exec(line);
    if (fence) {
      lines.push(line);
      if (fenceLine?.[1].startsWith(fence) && !fenceLine[2].trim()) fence = undefined;
      continue;
    }
    if (isOpeningFence(fenceLine)) {
      fence = fenceLine[1];
      lines.push(line);
      continue;
    }
    if (!line) {
      flushParagraph();
      continue;
    }

    const matched = MARKDOWN_BLOCK_LINE.exec(line);
    if (!matched) {
      const table = tables ? readPipeTable(source, index) : undefined;
      if (!table) {
        lines.push(line);
        continue;
      }
      if (table.block) {
        flushParagraph();
        children.push(table.block);
      } else {
        for (let row = index; row < table.end; row++) lines.push(source[row]);
        containsRejectedTable = true;
      }
      index = table.end - 1;
      continue;
    }
    flushParagraph();
    const [, marker, rawText] = matched;
    const text = rawText.trimEnd();
    switch (marker) {
      case "##":
        children.push(h2(text));
        break;
      case "###":
        children.push(h3(text));
        break;
      case "-":
        children.push({
          object: "block",
          type: "bulleted_list_item",
          bulleted_list_item: { rich_text: richText(text) },
        });
        break;
      default:
        children.push({
          object: "block",
          type: "numbered_list_item",
          numbered_list_item: { rich_text: richText(text) },
        });
    }
  }
  flushParagraph();
  return children;
}

// ── 구조 가이드형 양식용 저수준 블록 빌더 ──
// heading은 icon 슬롯이 없어 이모지를 content prefix로, callout은 icon 슬롯 사용.

export function h2(text: string, emoji?: string): any {
  return {
    object: "block",
    type: "heading_2",
    heading_2: { rich_text: richText(emoji ? `${emoji} ${text}` : text) },
  };
}

export function h3(text: string, emoji?: string): any {
  return {
    object: "block",
    type: "heading_3",
    heading_3: { rich_text: richText(emoji ? `${emoji} ${text}` : text) },
  };
}

export function para(text = ""): any {
  return {
    object: "block",
    type: "paragraph",
    paragraph: { rich_text: text ? [textRun(text)] : [] },
  };
}

export function hint(text: string): any {
  return {
    object: "block",
    type: "paragraph",
    paragraph: { rich_text: [{ type: "text", text: { content: text }, annotations: { color: "gray", italic: true } }] },
  };
}

export function todo(text: string, checked = false): any {
  return {
    object: "block",
    type: "to_do",
    to_do: { checked, rich_text: [{ type: "text", text: { content: text } }] },
  };
}

export function callout(emoji: string, text: string, color = "gray_background"): any {
  return {
    object: "block",
    type: "callout",
    callout: { icon: { type: "emoji", emoji }, color, rich_text: [{ type: "text", text: { content: text } }] },
  };
}

export function divider(): any {
  return { object: "block", type: "divider", divider: {} };
}
