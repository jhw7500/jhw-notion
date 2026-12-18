import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockNotionClient, createMockServer } from "../../__tests__/helpers/mock-notion.js";
import type { MockNotionClient } from "../../__tests__/helpers/mock-notion.js";

import { getDatabaseId, getDataSourceId } from "../../schema.js";

let mockClient: MockNotionClient;

const PROJECTS_DB_ID = getDatabaseId("projects");
const PROJECTS_DATA_SOURCE_ID = getDataSourceId("projects");

function projectPage(id: string, title: string, startDate = "2026-01-01") {
  return {
    object: "page",
    id,
    parent: {
      type: "data_source_id",
      database_id: PROJECTS_DB_ID,
      data_source_id: PROJECTS_DATA_SOURCE_ID,
    },
    archived: false,
    in_trash: false,
    properties: {
      title: { title: [{ plain_text: title }] },
      start_date: { date: { start: startDate } },
    },
  };
}

function decisionPage(title: string, date = "2026-02-02", project?: string) {
  return {
    properties: {
      title: { title: [{ plain_text: title }] },
      date: { date: { start: date } },
      status: { select: { name: "확정" } },
      ...(project ? { project: { rich_text: [{ plain_text: project }] } } : {}),
    },
  };
}

vi.mock("../../notion-client.js", () => ({
  getNotionClient: () => mockClient,
}));

import { registerHistory } from "../history.js";

describe("jhw_history", () => {
  let handler: (args: any) => Promise<any>;
  let idHandler: (args: any) => Promise<any>;

  beforeEach(() => {
    mockClient = createMockNotionClient();
    const { server, capturedTools } = createMockServer();
    registerHistory(server as any);
    handler = capturedTools.get("jhw_history")!.handler;
    idHandler = capturedTools.get("jhw_history_by_id")!.handler;
  });

  it("기존 이름 조회 입력 계약과 별도 ID 조회 계약을 등록한다", () => {
    const { server, capturedTools } = createMockServer();
    registerHistory(server as any);

    expect(Object.keys(capturedTools.get("jhw_history")!.schema)).toEqual(["project"]);
    expect(capturedTools.get("jhw_history")!.schema.project.isOptional()).toBe(false);
    expect(capturedTools.get("jhw_history")!.schema.project.description).toBe("프로젝트명 (검색 키워드)");
    expect(Object.keys(capturedTools.get("jhw_history_by_id")!.schema)).toEqual(["project_id"]);
    expect(capturedTools.get("jhw_history_by_id")!.schema.project_id.isOptional()).toBe(false);
  });

  it("프로젝트를 찾을 수 없으면 메시지를 반환한다", async () => {
    mockClient.dataSources.query.mockResolvedValue({ results: [] });

    const result = await handler({ project: "없는프로젝트" });
    expect(result.content[0].text).toContain("찾을 수 없습니다");
  });

  it("타임라인을 날짜순으로 정렬하여 반환한다", async () => {
    mockClient.dataSources.query
      .mockResolvedValueOnce({
        results: [
          {
            id: "proj-1",
            url: "https://example.org/project",
            properties: {
              title: { title: [{ plain_text: "my-project" }] },
              start_date: { date: { start: "2026-04-01" } },
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            url: "https://example.org/decision",
            properties: {
              title: { title: [{ plain_text: "결정B" }] },
              date: { date: { start: "2026-04-05" } },
              status: { select: { name: "확정" } },
            },
          },
          {
            properties: {
              title: { title: [{ plain_text: "결정A" }] },
              date: { date: { start: "2026-04-03" } },
              status: { select: { name: "확정" } },
            },
          },
        ],
      });

    const result = await handler({ project: "my-project" });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.totalEvents).toBe(3);
    expect(parsed.timeline[0].url).toBe("https://example.org/project");
    expect(parsed.timeline[2].url).toBe("https://example.org/decision");
    expect(parsed.timeline[0].type).toBe("project");
    expect(parsed.timeline[0].date).toBe("2026-04-01");
    expect(parsed.timeline[1].title).toBe("결정A");
    expect(parsed.timeline[2].title).toBe("결정B");
  });

  it("정확 일치 프로젝트를 부분일치보다 우선 선택한다 (P1-2)", async () => {
    mockClient.dataSources.query
      .mockResolvedValueOnce({
        results: [
          {
            id: "p2",
            properties: {
              title: { title: [{ plain_text: "jhw-notion-v2" }] },
              start_date: { date: { start: "2026-05-01" } },
            },
          },
          {
            id: "p1",
            properties: {
              title: { title: [{ plain_text: "jhw-notion" }] },
              start_date: { date: { start: "2026-04-01" } },
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            properties: {
              title: { title: [{ plain_text: "결정A" }] },
              date: { date: { start: "2026-04-03" } },
              status: { select: { name: "확정" } },
            },
          },
        ],
      });

    const result = await handler({ project: "jhw-notion" });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.project).toBe("jhw-notion");
    expect(parsed.timeline[0].date).toBe("2026-04-01");
  });

  it("project_id로 동명 프로젝트 중 지정한 페이지의 이력만 조회한다", async () => {
    mockClient.pages.retrieve.mockResolvedValue(
      projectPage("22222222-2222-2222-2222-222222222222", "same-name", "2026-02-01")
    );
    mockClient.dataSources.query.mockResolvedValueOnce({
      results: [decisionPage("두 번째 프로젝트 결정")],
    });
    const result = await idHandler({ project_id: "22222222222222222222222222222222" });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.project_id).toBe("22222222-2222-2222-2222-222222222222");
    expect(parsed.timeline[0].date).toBe("2026-02-01");
    expect(parsed.timeline[1].title).toBe("두 번째 프로젝트 결정");
    expect(mockClient.pages.retrieve).toHaveBeenCalledWith({
      page_id: "22222222-2222-2222-2222-222222222222",
    });
    expect(mockClient.dataSources.query).toHaveBeenNthCalledWith(1, expect.objectContaining({
      filter: { property: "project", relation: { contains: "22222222-2222-2222-2222-222222222222" } },
    }));
  });

  it("project_id의 relation 결정이 없으면 제목 legacy fallback을 실행하지 않는다", async () => {
    mockClient.pages.retrieve.mockResolvedValue(
      projectPage("11111111-1111-1111-1111-111111111111", "same-name")
    );
    mockClient.dataSources.query.mockResolvedValueOnce({ results: [] });
    const parsed = JSON.parse((await idHandler({ project_id: "11111111111111111111111111111111" })).content[0].text);
    expect(parsed.totalEvents).toBe(1);
    expect(mockClient.dataSources.query).toHaveBeenCalledTimes(1);
  });

  it("Projects 데이터소스에 없는 project_id를 거부한다", async () => {
    mockClient.pages.retrieve.mockResolvedValue({
      ...projectPage("33333333-3333-3333-3333-333333333333", "foreign"),
      parent: { database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
    });
    const result = await idHandler({ project_id: "33333333-3333-3333-3333-333333333333" });
    expect(result.content[0].text).toContain("Projects DB에서 찾을 수 없습니다");
    expect(mockClient.dataSources.query).not.toHaveBeenCalled();
  });

  it.each([
    [
      "같은 database의 다른 data source",
      {
        parent: {
          type: "data_source_id",
          database_id: PROJECTS_DB_ID,
          data_source_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        },
      },
    ],
    ["보관된 페이지", { archived: true }],
    ["휴지통 페이지", { in_trash: true }],
  ])("project_id가 가리킨 %s 후보를 거부한다", async (_label, override) => {
    mockClient.pages.retrieve.mockResolvedValue({
      ...projectPage("33333333-3333-3333-3333-333333333333", "untrusted"),
      ...override,
    });

    const result = await idHandler({ project_id: "33333333-3333-3333-3333-333333333333" });

    expect(result.content[0].text).toContain("Projects DB에서 찾을 수 없습니다");
    expect(mockClient.dataSources.query).not.toHaveBeenCalled();
  });

  it("동일한 정확 제목의 프로젝트가 둘 이상이면 조회를 거부한다", async () => {
    mockClient.dataSources.query.mockResolvedValueOnce({ results: [
      { id: "p1", properties: { title: { title: [{ plain_text: "same-name" }] } } },
      { id: "p2", properties: { title: { title: [{ plain_text: "SAME-NAME" }] } } },
    ], next_cursor: null });
    const result = await handler({ project: "same-name" });
    expect(result.content[0].text).toContain("정확히 일치하는 프로젝트가 2개");
    expect(mockClient.dataSources.query).toHaveBeenCalledTimes(1);
  });

  it("부분 일치 후보가 둘 이상이면 조회를 거부한다", async () => {
    mockClient.dataSources.query.mockResolvedValueOnce({ results: [
      { id: "p1", properties: { title: { title: [{ plain_text: "alpha-one" }] } } },
      { id: "p2", properties: { title: { title: [{ plain_text: "alpha-two" }] } } },
    ], next_cursor: null });
    const result = await handler({ project: "alpha" });
    expect(result.content[0].text).toContain("부분 일치 프로젝트가 2개");
    expect(mockClient.dataSources.query).toHaveBeenCalledTimes(1);
  });

  it("제목 조회의 legacy 결정은 정확히 같은 프로젝트 제목만 포함한다", async () => {
    mockClient.dataSources.query
      .mockResolvedValueOnce({
        results: [projectPage("11111111-1111-1111-1111-111111111111", "alpha")],
        next_cursor: null,
      })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({
        results: [
          decisionPage("alpha 결정", "2026-02-02", "alpha"),
          decisionPage("다른 프로젝트 결정", "2026-02-03", "alpha-other"),
        ],
        next_cursor: "more-decisions",
      });

    const parsed = JSON.parse((await handler({ project: "alpha" })).content[0].text);

    expect(parsed.timeline.map((entry: any) => entry.title)).toEqual([
      "프로젝트 시작",
      "alpha 결정",
    ]);
    expect(mockClient.dataSources.query).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        filter: { property: "project", rich_text: { equals: "alpha" } },
        page_size: 20,
      })
    );
  });

  it.each([
    [{ results: [], next_cursor: null, request_status: { type: "incomplete" } }, "불완전"],
    [{ results: [], next_cursor: "cursor-after-limit" }, "완료하지 못했습니다"],
  ])("프로젝트 후보 조회가 불완전하면 선택하지 않는다", async (response, message) => {
    mockClient.dataSources.query.mockResolvedValue(response);
    expect((await handler({ project: "alpha" })).content[0].text).toContain(message);
    for (const [request] of mockClient.dataSources.query.mock.calls) {
      expect(request.data_source_id).toBe(PROJECTS_DATA_SOURCE_ID);
    }
  });

  it("제목 후보가 다음 페이지에 더 있으면 동명 후보까지 확인한다", async () => {
    mockClient.dataSources.query
      .mockResolvedValueOnce({ results: [projectPage("p1", "Alpha")], next_cursor: "next" })
      .mockResolvedValueOnce({ results: [projectPage("p2", "alpha")], next_cursor: null });
    const result = await handler({ project: "ALPHA" });
    expect(result.content[0].text).toContain("정확히 일치하는 프로젝트가 2개");
    expect(mockClient.dataSources.query).toHaveBeenCalledTimes(2);
  });

  it("제목이 보이지 않는 후보가 있으면 제목만으로 선택하지 않는다", async () => {
    mockClient.dataSources.query.mockResolvedValueOnce({
      results: [projectPage("p1", "Alpha"), { object: "page", id: "p2" }],
    });
    const result = await handler({ project: "Alpha" });
    expect(result.content[0].text).toContain("불완전");
    expect(mockClient.dataSources.query).toHaveBeenCalledTimes(1);
  });

  it("유효하지 않은 project_id를 거부한다", async () => {
    const result = await idHandler({ project_id: "not-a-page-id" });
    expect(result.content[0].text).toContain("유효한 Notion 페이지 URL 또는 UUID");
    expect(mockClient.pages.retrieve).not.toHaveBeenCalled();
  });
});
