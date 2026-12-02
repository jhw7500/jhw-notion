import { MAX_RICH_TEXT_CHARS } from "./rich-text.js";

const SAFE_PARAGRAPH_CHARS = 1900; // 안전 마진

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

function splitLongParagraph(text: string, maxLen = SAFE_PARAGRAPH_CHARS): string[] {
  const result: string[] = [];
  let buf = text;
  while (buf.length > maxLen) {
    // 우선순위: 줄바꿈 → ". " → "; " → 공백 → 강제 슬라이스
    let cut = buf.lastIndexOf("\n", maxLen);
    if (cut < maxLen * 0.5) cut = buf.lastIndexOf(". ", maxLen);
    if (cut < maxLen * 0.5) cut = buf.lastIndexOf("; ", maxLen);
    if (cut < maxLen * 0.5) cut = buf.lastIndexOf(" ", maxLen);
    if (cut < maxLen * 0.5) cut = maxLen;
    const chunk = buf.slice(0, cut).trim();
    if (chunk) result.push(chunk);
    buf = buf.slice(cut).trim();
  }
  if (buf) result.push(buf);
  return result;
}

function textToParagraphBlocks(text: string): any[] {
  const paragraph = text.trim();
  if (!paragraph) return [];
  const chunks = paragraph.length > MAX_RICH_TEXT_CHARS
    ? splitLongParagraph(paragraph)
    : [paragraph];
  return chunks.map(para);
}

/** 프로젝트 템플릿의 본문을 빈 줄 기준으로 나누어 일반 문단에 저장한다. */
export function paragraphBlocks(content: string | undefined | null): any[] {
  return content?.split(/\n{2,}/).flatMap(textToParagraphBlocks) ?? [];
}

/** 저장 도구 본문의 2·3단계 제목과 목록을 Notion 블록으로 변환한다. */
export function markdownBlocks(content: string | undefined | null): any[] {
  if (!content || !content.trim()) return [];

  const children: any[] = [];
  let lines: string[] = [];
  let fence: string | undefined;
  function flushParagraph() {
    for (const paragraph of textToParagraphBlocks(lines.join("\n"))) children.push(paragraph);
    lines = [];
  }

  for (const line of content.split(/\r?\n/)) {
    const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      lines.push(line);
      if (fenceLine?.[1].startsWith(fence) && !fenceLine[2].trim()) fence = undefined;
      continue;
    }
    if (fenceLine && (fenceLine[1][0] === "~" || !fenceLine[2].includes("`"))) {
      fence = fenceLine[1];
      lines.push(line);
      continue;
    }
    if (!line) {
      flushParagraph();
      continue;
    }

    const matched = /^(#{2,3}|-|\d{1,9}\.)[ \t]+(\S.*)$/.exec(line);
    if (!matched) {
      lines.push(line);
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
