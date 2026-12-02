import { describe, it, expect } from "vitest";
import { markdownBlocks } from "../blocks.js";
import { buildCloseRetro, buildStartBody } from "../templates.js";

describe("markdownBlocks", () => {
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
    const fenced = [fence + "markdown", "## literal", shorterFence, "- literal", "", "1. literal", fence].join("\n");
    expect(markdownBlocks(fenced + "\n### Heading")).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content: fenced } }] } },
      { type: "heading_3", heading_3: { rich_text: [{ text: { content: "Heading" } }] } },
    ]);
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
