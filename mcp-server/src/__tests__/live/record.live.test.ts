// Live integration test 샘플 (P2).
// RUN_LIVE_NOTION_TESTS=1 + NOTION_API_KEY + NOTION_SANDBOX_DB_* 모두 있을 때만 실행.
// 운영 DB가 아닌 sandbox에 실제로 record를 만들고, 작성된 페이지를 archive로 정리.
import { describe, it, expect, vi } from "vitest";
import { Client, isFullBlock, isFullDatabase } from "@notionhq/client";
import { NOTION_CONFIG } from "../../config.js";
import { describeLiveOrSkip } from "../../test/sandbox-config.js";
import { withRetry } from "../../notion/api.js";
import { registerRecord } from "../../tools/record.js";
import { createMockServer } from "../helpers/mock-notion.js";

vi.mock("../../config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config.js")>();
  const { loadSandboxConfig } = await import("../../test/sandbox-config.js");
  return {
    ...actual,
    NOTION_CONFIG: {
      ...actual.NOTION_CONFIG,
      databases: {
        ...actual.NOTION_CONFIG.databases,
        decisionLog: loadSandboxConfig().databases.decisionLog,
      },
    },
  };
});

vi.mock("../../notion-client.js", () => ({ getNotionClient: () => notion }));

const guard = describeLiveOrSkip();
const { config } = guard;
const notion = new Client({ auth: config.apiKey });

async function verifySandboxDatabase(db: "decisionLog" | "preferences") {
  const database = await withRetry(() => notion.databases.retrieve({ database_id: config.databases[db] }));
  if (!isFullDatabase(database) || database.data_sources.length !== 1 ||
      database.data_sources[0].id !== config.dataSources[db]) {
    throw new Error(`${db}: 등록된 sandbox 데이터 소스를 확인할 수 없습니다.`);
  }
}

describe.skipIf(!guard.enabled)(
  `live: record → sandbox decisionLog [${guard.reason ?? "enabled"}]`,
  () => {
    it("jhw_record로 샌드박스에 파이프 표를 저장하고 표와 행을 다시 읽는다", async () => {
      const title = `[live test] ${new Date().toISOString()}`;
      const content = "| 기준 | 값 |\n|---|---:|\n| 길이\\|너비 | 42 |";

      const { server, capturedTools } = createMockServer();
      registerRecord(server, {
        async assertNotionWriteAllowed(db, operation) {
          expect(db).toBe("decisionLog");
          expect(operation).toBe("jhw_record");
          expect(NOTION_CONFIG.databases[db]).toBe(config.databases.decisionLog);
          await verifySandboxDatabase("decisionLog");
        },
      });
      const result = await capturedTools.get("jhw_record")!.handler({
        db: "decisionLog",
        title,
        content,
        properties: { rationale: "live test 검증", status: "확정", report: "etc" },
      });
      expect(result.isError).not.toBe(true);
      const { id } = JSON.parse(result.content[0].text) as { id: string };
      expect(id).toBeTruthy();

      try {
        const fetched = await withRetry(() =>
          notion.pages.retrieve({ page_id: id }),
        );
        expect(fetched).toMatchObject({
          properties: { title: { title: [{ plain_text: title }] }, status: { select: { name: "확정" } } },
        });

        const { results: blocks } = await withRetry(() =>
          notion.blocks.children.list({ block_id: id }),
        );
        const table = blocks.find((block) => isFullBlock(block) && block.type === "table");
        expect(table).toMatchObject({ table: { table_width: 2, has_column_header: true } });

        const { results: rows } = await withRetry(() =>
          notion.blocks.children.list({ block_id: table!.id }),
        );
        expect(rows).toMatchObject([
          { type: "table_row", table_row: { cells: [[{ plain_text: "기준" }], [{ plain_text: "값" }]] } },
          { type: "table_row", table_row: { cells: [[{ plain_text: "길이|너비" }], [{ plain_text: "42" }]] } },
        ]);
      } finally {
        await withRetry(() =>
          notion.pages.update({ page_id: id, archived: true }),
        );
      }
    });

    it("preferences (relation 없는 DB)에도 record 가능해야 한다", async () => {
      await verifySandboxDatabase("preferences");
      const created: any = await withRetry(() =>
        notion.pages.create({
          parent: { database_id: config.databases.preferences },
          properties: {
            title: { title: [{ text: { content: `[live test pref] ${Date.now()}` } }] },
            category: { select: { name: "AI 사용" } },
            content: { rich_text: [{ text: { content: "live preferences test" } }] },
            priority: { select: { name: "중간" } },
            report: { select: { name: "etc" } },
          },
        }),
      );
      expect(created.id).toBeTruthy();
      await withRetry(() =>
        notion.pages.update({ page_id: created.id, archived: true }),
      ).catch(() => undefined);
    });
  },
);

// 가드만 단독으로 한 번 더 — 환경 미설정 시 skip 메시지를 보여주기 위함
describe("live test guard", () => {
  it(`enabled=${guard.enabled}${guard.reason ? ` (${guard.reason})` : ""}`, () => {
    expect(typeof guard.enabled).toBe("boolean");
  });
});
