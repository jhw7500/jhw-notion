import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getNotionClient } from "../notion-client.js";
import { callNotion, queryDataSource } from "../notion/api.js";
import { normalizePageId } from "../notion/page-id.js";
import { getDatabaseId, getDataSourceId } from "../schema.js";
import { CLOSED_INPUT, READ_ONLY } from "./annotations.js";

const HistoryInput = z.object({
  project: z.string().describe("프로젝트명 (검색 키워드)"),
}).meta(CLOSED_INPUT);

const HistoryByIdInput = z.object({
  project_id: z
    .string()
    .describe("Projects DB 페이지 URL 또는 UUID"),
}).meta(CLOSED_INPUT);

function sameId(left: unknown, right: string): boolean {
  return (
    typeof left === "string" &&
    left.replaceAll("-", "").toLowerCase() === right.replaceAll("-", "").toLowerCase()
  );
}

function isProjectsPage(page: any): boolean {
  if (
    page?.object !== "page" ||
    !page.properties ||
    page.archived === true ||
    page.in_trash === true
  ) return false;
  const parent = page.parent;
  if (
    !parent ||
    !sameId(parent.database_id, getDatabaseId("projects"))
  ) return false;
  return (
    parent.type === "database_id" ||
    (parent.type === "data_source_id" &&
      sameId(parent.data_source_id, getDataSourceId("projects")))
  );
}

function pageTitle(page: any): string {
  return (page.properties?.["title"]?.title ?? [])
    .map((part: any) => part.plain_text ?? "")
    .join("");
}

function legacyProjectTitle(page: any): string {
  return (page.properties?.["project"]?.rich_text ?? [])
    .map((part: any) => part.plain_text ?? "")
    .join("");
}

function textContent(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function registerHistory(server: McpServer) {
  server.registerTool(
    "jhw_history",
    {
      description: "특정 프로젝트의 시간순 활동 타임라인 조회",
      inputSchema: HistoryInput,
      annotations: READ_ONLY,
    },
    async ({ project }) => {
      const notion = getNotionClient();
      const trimmedProject = project.trim();
      if (!trimmedProject) return textContent("프로젝트명을 입력해야 합니다.");
      const projectsRes = await queryDataSource(
        notion,
        "projects",
        {
          filter: {
            property: "title",
            title: { contains: trimmedProject },
          },
          page_size: 100,
        },
        { operation: "history.projects.query", paginate: true }
      );
      const pages = projectsRes.results as any[];
      if (projectsRes.incomplete || pages.some(page => !Array.isArray(page.properties?.title?.title))) {
        return textContent("Projects DB 후보 조회가 불완전하여 프로젝트를 안전하게 선택할 수 없습니다.");
      }
      if (projectsRes.nextCursor) {
        return textContent("Projects DB 후보 조회를 완료하지 못했습니다. 프로젝트를 선택하지 않았습니다.");
      }
      const projects = [...new Map(pages.map(page => [page.id, page])).values()];
      const lower = trimmedProject.toLowerCase();
      const exact = projects.filter(
        (page) => pageTitle(page).trim().toLowerCase() === lower
      );
      let projectPage: any;
      if (exact.length > 1) {
        return textContent(
          `제목 "${trimmedProject}"과 정확히 일치하는 프로젝트가 ${exact.length}개라 선택할 수 없습니다.`
        );
      }
      if (exact.length === 1) {
        projectPage = exact[0];
      } else if (projects.length > 1) {
        return textContent(
          `제목 "${trimmedProject}"의 부분 일치 프로젝트가 ${projects.length}개라 선택할 수 없습니다.`
        );
      } else {
        projectPage = projects[0];
      }
      if (!projectPage) {
        return textContent(`프로젝트 "${trimmedProject}"를 찾을 수 없습니다.`);
      }
      return historyContent(notion, projectPage, true);
    }
  );

  server.registerTool(
    "jhw_history_by_id",
    {
      description: "Projects DB 페이지 ID로 시간순 활동 타임라인 조회",
      inputSchema: HistoryByIdInput,
      annotations: READ_ONLY,
    },
    async ({ project_id }) => {
      const notion = getNotionClient();
      let normalizedId: string;
      try {
        normalizedId = normalizePageId(project_id);
      } catch {
        return textContent("project_id는 유효한 Notion 페이지 URL 또는 UUID여야 합니다.");
      }
      const projectPage: any = await callNotion(
        () => notion.pages.retrieve({ page_id: normalizedId }),
        { operation: "history.projects.retrieve" }
      );
      if (!isProjectsPage(projectPage) || !sameId(projectPage.id, normalizedId)) {
        return textContent(`project_id "${normalizedId}"를 Projects DB에서 찾을 수 없습니다.`);
      }
      return historyContent(notion, projectPage, false);
    }
  );
}

async function historyContent(notion: any, projectPage: any, allowLegacyFallback: boolean) {
  const resolvedTitle = pageTitle(projectPage);
  const startDate = projectPage.properties["start_date"]?.date?.start || "";

  // Decision Log에서 관련 결정 — relation filter 우선, legacy rich_text fallback
  let decisionsRes = await queryDataSource(
    notion,
    "decisionLog",
    {
      filter: {
        property: "project",
        relation: { contains: projectPage.id },
      },
      sorts: [{ property: "date", direction: "ascending" }],
      page_size: 20,
    },
    { operation: "history.decisions.query.relation" }
  );
  if (allowLegacyFallback && decisionsRes.results.length === 0) {
    try {
      decisionsRes = await queryDataSource(
        notion,
        "decisionLog",
        {
          filter: {
            property: "project",
            rich_text: { equals: resolvedTitle },
          },
          sorts: [{ property: "date", direction: "ascending" }],
          page_size: 20,
        },
        { operation: "history.decisions.query.legacy", attempts: 1 }
      );
      decisionsRes.results = decisionsRes.results.filter(
        (page: any) =>
          legacyProjectTitle(page).trim().toLowerCase() ===
          resolvedTitle.trim().toLowerCase()
      );
    } catch {
      // schema가 이미 relation-only면 rich_text filter는 에러. 무시.
    }
  }

  const timeline: Array<{ date: string; type: string; title: string; url?: string; status?: string }> = [];
  if (startDate) {
    timeline.push({ date: startDate, type: "project", title: "프로젝트 시작", url: projectPage.url });
  }
  for (const page of decisionsRes.results as any[]) {
    timeline.push({
      date: page.properties["date"]?.date?.start || "",
      type: "decision",
      url: page.url,
      title: page.properties["title"]?.title?.[0]?.plain_text || "",
      status: page.properties["status"]?.select?.name || "",
    });
  }
  timeline.sort((a, b) => a.date.localeCompare(b.date));
  return {
    content: [{
      type: "text" as const,
      text: JSON.stringify({
        project: resolvedTitle,
        project_id: projectPage.id,
        totalEvents: timeline.length,
        timeline,
      }, null, 2),
    }],
  };
}
