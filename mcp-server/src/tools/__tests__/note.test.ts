import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockNotionClient, createMockServer } from "../../__tests__/helpers/mock-notion.js";
import type { MockNotionClient } from "../../__tests__/helpers/mock-notion.js";
import { ControlError } from "../../control/errors.js";

let mockClient: MockNotionClient;

vi.mock("../../notion-client.js", () => ({
  getNotionClient: () => mockClient,
}));

import { registerNote } from "../note.js";

const legacyAuthority = { assertNotionWriteAllowed: vi.fn(async () => undefined) };
const registryAuthority = { assertNotionWriteAllowed: vi.fn(async () => undefined) };
const disabledAuthority = {
  assertNotionWriteAllowed: vi.fn(async () => {
    throw new ControlError("NOTION_WRITES_DISABLED", "disabled");
  }),
};
import { defaultPageCache } from "../../cache/page-cache.js";

describe("jhw_note", () => {
  let handler: (args: any) => Promise<any>;

  beforeEach(() => {
    mockClient = createMockNotionClient();
    const { server, capturedTools } = createMockServer();
    legacyAuthority.assertNotionWriteAllowed.mockClear();
    registryAuthority.assertNotionWriteAllowed.mockClear();
    disabledAuthority.assertNotionWriteAllowed.mockClear();
    registerNote(server as any, legacyAuthority);
    handler = capturedTools.get("jhw_note")!.handler;
  });

  it("registry authority에서도 Knowledge Base note는 기존 경로로 생성한다", async () => {
    const { server, capturedTools } = createMockServer();
    registerNote(server as any, registryAuthority);
    mockClient.pages.create.mockResolvedValue({ id: "kb", url: "u" });

    const result = await capturedTools.get("jhw_note")!.handler({ title: "allowed", content: "note" });

    expect(JSON.parse(result.content[0].text).id).toBe("kb");
    expect(mockClient.pages.create).toHaveBeenCalledTimes(1);
  });

  it("local writes-disabled에서는 tag/schema/page 작업 전에 note를 거부한다", async () => {
    const { server, capturedTools } = createMockServer();
    registerNote(server as any, disabledAuthority);

    const result = await capturedTools.get("jhw_note")!.handler({
      title: "blocked",
      content: "note",
      tags: "new-tag",
      allowNewTags: true,
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).code).toBe("NOTION_WRITES_DISABLED");
    expect(mockClient.dataSources.retrieve).not.toHaveBeenCalled();
    expect(mockClient.dataSources.update).not.toHaveBeenCalled();
    expect(mockClient.pages.create).not.toHaveBeenCalled();
  });

  it("Knowledge Base DB에 메모를 생성한다 (parent.database_id 사용)", async () => {
    mockClient.pages.create.mockResolvedValue({
      id: "note-1",
      url: "https://notion.so/note-1",
    });

    const result = await handler({
      title: "ESM 팁",
      content: "| 위치 | 확장자 |\n|---|---|\n| import | .js |",
    });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.title).toBe("ESM 팁");
    const createCall = mockClient.pages.create.mock.calls[0][0];
    expect(createCall.parent.database_id).toBeDefined();
    expect(createCall.properties.title.title[0].text.content).toBe("ESM 팁");
    expect(createCall.children).toMatchObject([
      { type: "table", table: { table_width: 2, has_column_header: true } },
    ]);
  });

  it("행 한도를 넘는 표는 문단으로 저장하고 기존 경고에 사유를 덧붙인다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "note-large-table", url: "u" });
    const content = ["| A |", "|---|", ...Array(100).fill("| row |")].join("\n");

    const result = await handler({ title: "행이 많은 표", content, summary: "s".repeat(2001) });

    expect(mockClient.pages.create.mock.calls[0][0].children).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content } }] } },
    ]);
    expect(JSON.parse(result.content[0].text).warnings).toEqual([
      expect.stringContaining("summary:"),
      "Notion 행 100개 한도를 넘어 표 원문을 문단으로 저장했습니다.",
    ]);
  });

  it("열 수가 맞지 않는 표 형식은 경고 없이 일반 문단으로 저장한다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "note-malformed-table", url: "u" });
    const content = "| A | B |\n|---|---|\n| missing |";

    const result = await handler({ title: "열 수가 맞지 않는 행", content });

    expect(mockClient.pages.create.mock.calls[0][0].children).toMatchObject([
      { type: "paragraph", paragraph: { rich_text: [{ text: { content } }] } },
    ]);
    expect(JSON.parse(result.content[0].text)).not.toHaveProperty("warnings");
  });

  it("프로젝트 키워드를 projects DB에서 검색해 relation으로 연결한다", async () => {
    mockClient.dataSources.query.mockResolvedValue({
      results: [{ id: "proj-page-id" }],
    });
    mockClient.pages.create.mockResolvedValue({ id: "n", url: "u" });

    await handler({ title: "팁", content: "내용", project: "my-project" });

    const createCall = mockClient.pages.create.mock.calls[0][0];
    expect(createCall.properties.project).toEqual({
      relation: [{ id: "proj-page-id" }],
    });
  });

  it("본문의 목록 101개를 페이지 생성과 이어쓰기 요청으로 나눠 저장한다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "note-list", url: "u" });
    mockClient.blocks.children.append.mockResolvedValue({});
    const content = Array.from({ length: 101 }, (_, index) => "- 항목 " + (index + 1)).join("\n");

    const result = await handler({ title: "긴 목록", content });

    expect(JSON.parse(result.content[0].text).id).toBe("note-list");
    expect(mockClient.pages.create).toHaveBeenCalledTimes(1);
    const initial = mockClient.pages.create.mock.calls[0][0].children;
    expect(initial).toHaveLength(100);
    expect(initial[99]).toMatchObject({
      type: "bulleted_list_item",
      bulleted_list_item: { rich_text: [{ text: { content: "항목 100" } }] },
    });
    expect(mockClient.blocks.children.append).toHaveBeenCalledExactlyOnceWith({
      block_id: "note-list",
      children: [{
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: { rich_text: [{ type: "text", text: { content: "항목 101" } }] },
      }],
    });
  });

  it("여러 표의 행도 요청당 총 블록 수에 포함해 순서대로 나눠 저장한다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "note-tables", url: "u" });
    mockClient.blocks.children.append.mockResolvedValue({});
    const content = Array.from({ length: 10 }, (_, index) => [
      "| " + index + " |", "|---|", ...Array(99).fill("| row |"),
    ].join("\n")).join("\n\n");

    await handler({ title: "여러 표", content });

    expect(mockClient.pages.create).toHaveBeenCalledTimes(1);
    expect(mockClient.blocks.children.append).toHaveBeenCalledTimes(1);
    const initial = mockClient.pages.create.mock.calls[0][0].children;
    const appended = mockClient.blocks.children.append.mock.calls[0][0].children;
    expect(initial).toHaveLength(9);
    expect(appended).toHaveLength(1);
    const tables = [...initial, ...appended];
    expect(tables.map((block) => block.table.children.length)).toEqual(Array(10).fill(100));
    expect(tables.map((block) => block.table.children[0].table_row.cells[0][0].text.content))
      .toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  });

  it.each([
    { label: "짧은 본문의 503", content: "본문", status: 503 },
    { label: "101개 블록 본문의 503", content: "- 항목\n".repeat(101), status: 503 },
    { label: "HTTP 응답이 없는 오류", content: "본문", status: undefined },
  ])("$label 뒤에는 페이지를 다시 생성하지 않는다", async ({ content, status }) => {
    mockClient.pages.create
      .mockRejectedValueOnce(Object.assign(new Error("connection interrupted"), { status }))
      .mockResolvedValue({ id: "duplicate-page", url: "u" });

    await expect(handler({ title: "생성 결과 확인", content })).rejects.toMatchObject({
      message: expect.stringContaining("페이지 생성 여부를 확인하기 전에 같은 저장 요청을 다시 보내지 마세요"),
      retryable: false,
      status,
    });
    expect(mockClient.pages.create).toHaveBeenCalledTimes(1);
    expect(mockClient.blocks.children.append).not.toHaveBeenCalled();
  });

  it("category/tags/summary/report를 properties로 설정한다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "n", url: "u" });

    await handler({
      title: "메모",
      content: "내용",
      summary: "한줄 요약",
      category: "문제해결",
      tags: "보안, claude-config",
      report: "wlan-bsp",
    });

    const createCall = mockClient.pages.create.mock.calls[0][0];
    expect(createCall.properties.summary.rich_text[0].text.content).toBe(
      "한줄 요약"
    );
    expect(createCall.properties.category.select.name).toBe("문제해결");
    expect(createCall.properties.tags.multi_select).toEqual([
      { name: "보안" },
      { name: "claude-config" },
    ]);
    expect(createCall.properties.report.select.name).toBe("wlan-bsp");
  });

  it("미등록 tags는 drop하고 허용 태그만 저장한다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "n", url: "u" });

    await handler({
      title: "메모",
      content: "내용",
      tags: "iMX93, 절대없는태그zzz, BSP",
    });

    const createCall = mockClient.pages.create.mock.calls[0][0];
    expect(createCall.properties.tags.multi_select).toEqual([
      { name: "iMX93" },
      { name: "BSP" },
    ]);
  });

  it("생성한 KB 페이지를 로컬 캐시에 적재한다 (P0-3)", async () => {
    defaultPageCache.clear();
    mockClient.pages.create.mockResolvedValue({
      id: "note-cache-1",
      url: "https://notion.so/note-cache-1",
    });

    await handler({ title: "캐시 메모", content: "raw socket 키 정정 메모" });

    const hit = defaultPageCache.get("note-cache-1");
    expect(hit).toBeDefined();
    expect(hit!.db).toBe("knowledgeBase");
    // 본문 토큰으로 검색 가능 (title-only가 아님)
    expect(
      defaultPageCache.search("socket").some((r) => r.page.id === "note-cache-1")
    ).toBe(true);
  });

  it("drop된 tags가 있으면 응답 warnings에 포함한다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "n", url: "u" });

    const result = await handler({
      title: "메모",
      content: "내용",
      tags: "iMX93, 절대없는태그zzz",
    });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.warnings.join(" ")).toContain("절대없는태그zzz");
  });

  it("content가 없으면 category 맞춤 스캐폴드를 주입한다", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "n", url: "u" });

    await handler({ title: "디버그 노트", category: "디버깅" });

    const createCall = mockClient.pages.create.mock.calls[0][0];
    const h3s = createCall.children
      .filter((b: any) => b.type === "heading_3")
      .map((b: any) => b.heading_3.rich_text[0].text.content);
    expect(h3s).toEqual(["증상", "원인", "조치"]);
  });

  it("content가 있으면 기존대로 paragraph만 만든다 (회귀)", async () => {
    mockClient.pages.create.mockResolvedValue({ id: "n", url: "u" });

    await handler({ title: "t", content: "본문" });

    const createCall = mockClient.pages.create.mock.calls[0][0];
    expect(createCall.children.length).toBe(1);
    expect(createCall.children[0].type).toBe("paragraph");
  });
});
