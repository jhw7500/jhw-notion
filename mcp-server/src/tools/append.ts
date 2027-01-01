import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getNotionClient } from "../notion-client.js";
import { appendPageChildren } from "../notion/api.js";
import { h3, markdownBlocks } from "../notion/blocks.js";
import { normalizePageId } from "../notion/page-id.js";
import { defaultPageCache } from "../cache/page-cache.js";
import {
  authorityMcpError,
  assertTargetWriteAllowed,
  defaultNotionAuthorityGuard,
  resolveTargetDatabase,
  type NotionAuthorityGuard,
  type NotionWriteTarget,
} from "../notion/authority-guard.js";
import { CLOSED_INPUT } from "./annotations.js";

const AppendInput = z.object({
  pageId: z
    .string()
    .describe("보강할 Notion 페이지 URL 또는 UUID"),
  content: z
    .string()
    .describe("페이지 끝에 추가할 본문 Markdown. ##·### 제목과 -·1. 목록을 지원합니다."),
  heading: z
    .string()
    .max(200, "heading은 200자 이내여야 합니다.")
    .optional()
    .describe("본문 앞에 추가할 heading_3 제목 (예: 2026-07-16 보강)"),
}).meta(CLOSED_INPUT);

export function registerAppend(server: McpServer, authority: NotionAuthorityGuard = defaultNotionAuthorityGuard) {
  server.registerTool(
    "jhw_append",
    {
      description: "기존 Notion 페이지 끝에 heading과 본문 블록을 추가 (properties 유지)",
      inputSchema: AppendInput,
    },
    async ({ pageId, content, heading }) => {
      if (!content.trim()) {
        throw new Error("append할 content가 비어 있습니다.");
      }

      const notion = getNotionClient();
      const normalizedPageId = normalizePageId(pageId);
      let targetDatabase: NotionWriteTarget = "page";
      try {
        targetDatabase = await resolveTargetDatabase(normalizedPageId, notion);
        await assertTargetWriteAllowed(authority, targetDatabase, "jhw_append");
      } catch (cause) {
        const denied = authorityMcpError(cause, targetDatabase, "jhw_append");
        if (denied) return denied;
        throw cause;
      }
      const normalizedHeading = heading?.trim();
      const children = [
        ...(normalizedHeading ? [h3(normalizedHeading)] : []),
        ...markdownBlocks(content),
      ];

      // 첫 배치부터 원격 상태가 바뀔 수 있으므로 부분 실패 시에도 stale 캐시를 남기지 않는다.
      defaultPageCache.delete(normalizedPageId);

      const { appendedBlocks, batches } = await appendPageChildren(
        notion, normalizedPageId, children, "append.blocks.append",
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                pageId: normalizedPageId,
                target: pageId,
                heading: normalizedHeading || null,
                appendedBlocks,
                batches,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );
}
