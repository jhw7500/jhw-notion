import { describe, it, expect } from "vitest";
import { markdownBlocks } from "../blocks.js";
import { buildCloseRetro, buildStartBody } from "../templates.js";

describe("markdownBlocks", () => {
  const tables = { tables: true };

  it("returns empty array for empty/null content", () => {
    expect(markdownBlocks("")).toEqual([]);
    expect(markdownBlocks(null)).toEqual([]);
    expect(markdownBlocks(undefined)).toEqual([]);
    expect(markdownBlocks("   ")).toEqual([]);
  });

  it("creates single block for short content", () => {
    const blocks = markdownBlocks("Hello world");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("paragraph");
    expect(blocks[0].paragraph.rich_text[0].text.content).toBe("Hello world");
  });

  it("splits by \\n\\n into multiple blocks", () => {
    const blocks = markdownBlocks("Para A\n\nPara B\n\nPara C");
    expect(blocks).toHaveLength(3);
    expect(blocks.map((b) => b.paragraph.rich_text[0].text.content)).toEqual([
      "Para A",
      "Para B",
      "Para C",
    ]);
  });

  it("handles 3+ consecutive newlines as single separator", () => {
    const blocks = markdownBlocks("A\n\n\n\nB");
    expect(blocks).toHaveLength(2);
  });

  it("splits paragraph longer than 2000 chars into chunks ≤ 2000", () => {
    const long = "Sentence. ".repeat(300); // 3000 chars
    const blocks = markdownBlocks(long);
    expect(blocks.length).toBeGreaterThan(1);
    for (const b of blocks) {
      expect(b.paragraph.rich_text[0].text.content.length).toBeLessThanOrEqual(2000);
    }
  });

  it("prefers line-break boundary when splitting long paragraphs", () => {
    const long = "Line 1\n".repeat(400); // long content with frequent line breaks
    const blocks = markdownBlocks(long);
    for (const b of blocks) {
      const text = b.paragraph.rich_text[0].text.content;
      expect(text.length).toBeLessThanOrEqual(2000);
    }
  });

  it("converts second- and third-level headings in body order", () => {
    expect(markdownBlocks("Intro\n## Background\nDetails\n### Scope")).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: "Intro" } }] } },
      { type: "heading_2", heading_2: { rich_text: [{ text: { content: "Background" } }] } },
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: "Details" } }] } },
      { type: "heading_3", heading_3: { rich_text: [{ text: { content: "Scope" } }] } },
    ]);
  });

  it("turns adjacent bullet and numbered lines into individual list items", () => {
    expect(markdownBlocks("- apple\n- pear\n1. first\n2. second")).toMatchObject([
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ text: { content: "apple" } }] } },
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ text: { content: "pear" } }] } },
      { type: "numbered_list_item", numbered_list_item: { rich_text: [{ text: { content: "first" } }] } },
      { type: "numbered_list_item", numbered_list_item: { rich_text: [{ text: { content: "second" } }] } },
    ]);
  });

  it.each([
    ["````", "```"],
    ["~~~~", "~~~"],
  ])("leaves the contents of a %s fence as literal text", (fence, shorterFence) => {
    const fenced = [
      fence + "markdown", "## literal", shorterFence, "- literal", "",
      "| A | B |", "|---|---|", "| x | y |", "1. literal", fence,
    ].join("\n");
    expect(markdownBlocks(fenced + "\n### Heading", tables)).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: fenced } }] } },
      { type: "heading_3", heading_3: { rich_text: [{ text: { content: "Heading" } }] } },
    ]);
  });

  it("writes trimmed pipe cells with a column header in Markdown block order", () => {
    const content = [
      "Intro", " Metric | Result ", " :-: | ---: ", "| time | 42 |", "| memory | |",
      "## Next | section", "- follow | up", "Outro",
    ].join("\r\n");
    const blocks = markdownBlocks(content, tables);

    expect(blocks.map((block) => block.type)).toEqual([
      "paragraph", "table", "heading_2", "bulleted_list_item", "paragraph",
    ]);
    expect(blocks[1]).toEqual({
      object: "block",
      type: "table",
      table: {
        table_width: 2,
        has_column_header: true,
        has_row_header: false,
        children: [
          {
            object: "block", type: "table_row",
            table_row: {
              cells: [[{ type: "text", text: { content: "Metric" } }], [{ type: "text", text: { content: "Result" } }]],
            },
          },
          {
            object: "block", type: "table_row",
            table_row: {
              cells: [[{ type: "text", text: { content: "time" } }], [{ type: "text", text: { content: "42" } }]],
            },
          },
          {
            object: "block", type: "table_row",
            table_row: { cells: [[{ type: "text", text: { content: "memory" } }], []] },
          },
        ],
      },
    });
  });

  it("parses GFM Example 199 with a single hyphen in the first delimiter cell", () => {
    const content = "| abc | defghi |\n:-: | -----------:\nbar | baz";

    expect(markdownBlocks(content, tables)).toMatchObject([
      {
        object: "block",
        type: "table",
        table: {
          table_width: 2,
          has_column_header: true,
          children: [
            {
              type: "table_row",
              table_row: { cells: [[{ text: { content: "abc" } }], [{ text: { content: "defghi" } }]] },
            },
            {
              type: "table_row",
              table_row: { cells: [[{ text: { content: "bar" } }], [{ text: { content: "baz" } }]] },
            },
          ],
        },
      },
    ]);
  });

  it("accepts a header and delimiter as a table with one row", () => {
    expect(markdownBlocks("| A |\n| :---: |", tables)).toMatchObject([
      { type: "table", table: { table_width: 1, children: [{ type: "table_row" }] } },
    ]);
  });

  it("leaves a following blockquote with a pipe in the paragraph flow", () => {
    const quote = "> text | with a pipe";
    expect(markdownBlocks("| A | B |\n|---|---|\n| x | y |\n" + quote, tables)).toMatchObject([
      { type: "table", table: { children: [{ type: "table_row" }, { type: "table_row" }] } },
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: quote } }] } },
    ]);
  });

  it("keeps escaped pipes in cells and uses unescaped pipes as separators", () => {
    const content = "| A | B |\n|---|---|\nC\\|D | \\|\nE\\\\| F";
    expect(markdownBlocks(content, tables)).toMatchObject([
      {
        type: "table",
        table: {
          table_width: 2,
          children: [
            { table_row: { cells: [[{ text: { content: "A" } }], [{ text: { content: "B" } }]] } },
            { table_row: { cells: [[{ text: { content: "C|D" } }], [{ text: { content: "|" } }]] } },
            { table_row: { cells: [[{ text: { content: "E\\\\" } }], [{ text: { content: "F" } }]] } },
          ],
        },
      },
    ]);
  });

  it.each([
    ["missing delimiter", "| A | B |\n| x | y |"],
    ["invalid delimiter", "| A | B |\n|---|xx|\n| x | y |"],
    ["delimiter width mismatch", "| A | B |\n|---|\n| x | y |"],
    ["body width mismatch", "| A | B |\n|---|---|\n| x | y |\n| missing |"],
    ["body width mismatch past the row limit", ["| A | B |", "|---|---|", ...Array(100).fill("| x | y |"), "| missing |"].join("\n")],
    ["another delimiter inside a rejected table", "| A | B |\n|---|---|\n| only |\n|---|\n| tail |"],
    ["indented code", "    | A | B |\n    |---|---|\n    | x | y |"],
    ["first-level heading", "# A | B\n|---|---|\n| x | y |"],
  ])("preserves the original paragraph for %s", (_, content) => {
    const warnings: string[] = [];
    expect(markdownBlocks(content, { ...tables, warnings })).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: content.trim() } }] } },
    ]);
    expect(warnings).toEqual([]);
  });

  it("preserves Unicode at a paragraph boundary in a malformed long table without a warning", () => {
    const content = "| " + "x".repeat(1897) + "🙂" + "x".repeat(110) + " | B |\n|---|---|\n| missing |";
    const warnings: string[] = [];

    const blocks = markdownBlocks(content, { ...tables, warnings });
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "paragraph"]);
    const chunks = blocks.map((block) => block.paragraph.rich_text[0].text.content);
    expect(chunks[1].startsWith("🙂")).toBe(true);
    expect(chunks.join("")).toBe(content);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["pipe rows without a delimiter", "| " + "x".repeat(1897), " | B |\n| x | y |"],
    ["ordinary text", "x".repeat(1899), ""],
  ])("preserves Unicode in %s when table mode is enabled", (_, prefix, suffix) => {
    const content = prefix + "🙂" + "x".repeat(110) + suffix;
    const warnings: string[] = [];

    const blocks = markdownBlocks(content, { ...tables, warnings });
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "paragraph"]);
    const chunks = blocks.map((block) => block.paragraph.rich_text[0].text.content);
    expect(chunks.map((chunk) => /[\uD800-\uDFFF]/u.test(chunk))).toEqual([false, false]);
    expect(chunks[0]).toHaveLength(1899);
    expect(chunks.join("")).toBe(content);
    expect(warnings).toEqual([]);
  });

  it("falls back to paragraphs above the row limit including the header", () => {
    const withinLimit = ["| A |", "|---|", ...Array(99).fill("| z |")].join("\n");
    const tooManyRows = withinLimit + "\n| extra |";
    const warnings: string[] = [];

    const [table] = markdownBlocks(withinLimit, tables);
    expect(table.type).toBe("table");
    expect(table.table.children).toHaveLength(100);
    expect(markdownBlocks(tooManyRows, { ...tables, warnings })).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: tooManyRows } }] } },
    ]);
    expect(warnings).toEqual(["Notion 행 100개 한도를 넘어 표 원문을 문단으로 저장했습니다."]);
  });

  it("falls back to paragraphs above the column limit", () => {
    const row = (width: number, cell: string) => "|" + Array(width).fill(cell).join("|") + "|";
    const tooWide = [row(101, "A"), row(101, "---"), row(101, "z")].join("\n");
    const warnings: string[] = [];

    expect(markdownBlocks([row(100, "A"), row(100, "---"), row(100, "z")].join("\n"), tables)[0])
      .toMatchObject({ type: "table", table: { table_width: 100 } });
    expect(markdownBlocks(tooWide, { ...tables, warnings })).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: tooWide } }] } },
    ]);
    expect(warnings).toEqual(["Notion 열 100개 한도를 넘어 표 원문을 문단으로 저장했습니다."]);
  });

  it("splits a long table cell into rich text runs without splitting a Unicode character", () => {
    const prefix = "x".repeat(1999);
    const content = "| A |\n|---|\n| " + prefix + "🙂 end |";
    const warnings: string[] = [];

    expect(markdownBlocks(content, { ...tables, warnings })).toMatchObject([
      {
        type: "table",
        table: {
          children: [
            { type: "table_row", table_row: { cells: [[{ text: { content: "A" } }]] } },
            { type: "table_row", table_row: { cells: [[
              { text: { content: prefix } }, { text: { content: "🙂 end" } },
            ]] } },
          ],
        },
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it("stores a cell with exactly 100 rich text runs without a warning", () => {
    const chunk = "x".repeat(2000);
    const warnings: string[] = [];
    const [table] = markdownBlocks("| " + chunk.repeat(100) + " |\n|---|", { ...tables, warnings });

    expect(table.type).toBe("table");
    expect(table.table.children[0].table_row.cells[0]).toEqual(
      Array(100).fill({ type: "text", text: { content: chunk } }),
    );
    expect(warnings).toEqual([]);
  });

  it("preserves the source and Unicode characters when a cell needs more than 100 runs", () => {
    const beforeEmoji = "| " + "x".repeat(1897);
    const remaining = "🙂" + "x".repeat(198102) + " |\n|---|";
    const content = beforeEmoji + remaining;
    const warnings: string[] = [];

    const blocks = markdownBlocks(content, { ...tables, warnings });
    expect(blocks.every((block) => block.type === "paragraph")).toBe(true);
    const chunks = blocks.map((block) => block.paragraph.rich_text[0].text.content);
    expect(chunks[0]).toBe(beforeEmoji);
    expect(chunks[1].startsWith("🙂")).toBe(true);
    expect(chunks.join("")).toBe(content);
    expect(warnings).toEqual(["Notion 셀당 rich_text 100개 한도를 넘어 표 원문을 문단으로 저장했습니다."]);
  });

  it("preserves unsupported Markdown as paragraph text", () => {
    const text = "# Heading\n#### Detail\n  - indented\n**bold**\n| table |";
    expect(markdownBlocks(text)).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: text } }] } },
    ]);
  });

  it("preserves long list item text across bounded rich text runs", () => {
    const prefix = "x".repeat(1999);
    expect(markdownBlocks("- " + prefix + "🙂 end")).toMatchObject([
      {
        type: "bulleted_list_item",
        bulleted_list_item: { rich_text: [{ text: { content: prefix } }, { text: { content: "🙂 end" } }] },
      },
    ]);
  });
});

describe("project template paragraph boundaries", () => {
  const list = Array.from({ length: 100 }, (_, index) => "- " + index).join("\n");
  const originalParagraph = expect.objectContaining({
    type: "paragraph",
    paragraph: { rich_text: [{ type: "text", text: { content: list } }] },
  });

  it("keeps the project start description together in a single paragraph", () => {
    const body = buildStartBody({ description: list });
    expect(body).toContainEqual(originalParagraph);
    expect(body.length).toBeLessThanOrEqual(100);
  });

  it("keeps the project close retrospective within a single append request", () => {
    const body = buildCloseRetro({ today: "2026-12-01", achievement: list });
    expect(body).toContainEqual(originalParagraph);
    expect(body.length).toBeLessThanOrEqual(100);
  });
});

import { h2, h3, para, hint, todo, callout, divider } from "../blocks.js";

describe("block builders", () => {
  it("h2 prefixes emoji into heading_2 content", () => {
    const b = h2("목표", "🎯");
    expect(b.type).toBe("heading_2");
    expect(b.heading_2.rich_text[0].text.content).toBe("🎯 목표");
  });

  it("h2 without emoji keeps plain text", () => {
    expect(h2("범위").heading_2.rich_text[0].text.content).toBe("범위");
  });

  it("h3 prefixes emoji into heading_3 content", () => {
    expect(h3("달성한 것", "✅").heading_3.rich_text[0].text.content).toBe("✅ 달성한 것");
  });

  it("para('') yields empty rich_text (blank line)", () => {
    expect(para("").paragraph.rich_text).toEqual([]);
    expect(para("hi").paragraph.rich_text[0].text.content).toBe("hi");
  });

  it("hint is a gray italic paragraph", () => {
    const b = hint("(작업하며 작성)");
    expect(b.type).toBe("paragraph");
    expect(b.paragraph.rich_text[0].annotations).toEqual({ color: "gray", italic: true });
  });

  it("todo defaults to unchecked, accepts checked", () => {
    expect(todo("범위").to_do.checked).toBe(false);
    expect(todo("done", true).to_do.checked).toBe(true);
    expect(todo("범위").to_do.rich_text[0].text.content).toBe("범위");
  });

  it("callout puts emoji in icon slot, text in rich_text, gray bg default", () => {
    const b = callout("💡", "안내");
    expect(b.type).toBe("callout");
    expect(b.callout.icon).toEqual({ type: "emoji", emoji: "💡" });
    expect(b.callout.color).toBe("gray_background");
    expect(b.callout.rich_text[0].text.content).toBe("안내");
  });

  it("divider has empty divider object", () => {
    expect(divider()).toEqual({ object: "block", type: "divider", divider: {} });
  });
});
