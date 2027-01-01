import { PassThrough } from "node:stream";
import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NOTION_CONFIG } from "../config.js";
import { getNotionClient } from "../notion-client.js";

vi.mock("../notion-client.js", () => ({
  getNotionClient: vi.fn(),
}));

describe("server", () => {
  it("createServer가 McpServer 인스턴스를 반환한다", async () => {
    const { createServer } = await import("../server.js");
    const server = createServer();
    expect(server).toBeDefined();
    expect(server).toHaveProperty("connect");
  });

  it("MCP tools/list 응답에 jhw_fetch를 공개한다", async () => {
    const { createServer } = await import("../server.js");
    const server = createServer();
    const client = new Client({ name: "server-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toContain("jhw_fetch");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("검색을 함께 불러도 Notion 요청은 3개까지만 겹치고 결과가 섞이지 않는다", async () => {
    let active = 0;
    let peak = 0;
    const search = vi.fn(async ({ query, start_cursor }: any) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      const page = start_cursor ? 2 : 1;
      return {
        results: [
          {
            id: `${query}-${page}`,
            parent: { database_id: NOTION_CONFIG.databases.decisionLog },
            properties: { title: { title: [{ plain_text: query }] } },
          },
        ],
        has_more: page === 1,
        next_cursor: page === 1 ? "next" : null,
      };
    });
    vi.mocked(getNotionClient).mockReturnValue({ search } as any);
    const { createServer } = await import("../server.js");
    const server = createServer();
    const client = new Client({ name: "server-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const queries = ["a", "b", "c", "d", "e", "f", "g", "h"];
      const answers = await Promise.all(
        queries.map((query) =>
          client.callTool({ name: "jhw_search", arguments: { query, db: "decisionLog" } })
        )
      );
      const ids = answers.map((answer: any) =>
        JSON.parse(answer.content[0].text).results.map((result: any) => result.id)
      );
      expect(ids).toEqual(queries.map((query) => [`${query}-1`, `${query}-2`]));
      expect(search).toHaveBeenCalledTimes(16);
      expect(peak).toBe(3);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("크기 한도를 넘는 메시지로 연결이 닫히면 내용 없이 이유만 stderr에 남긴다", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { createServer } = await import("../server.js");
      const server = createServer();
      const stdin = new PassThrough();
      await server.connect(new StdioServerTransport(stdin, new PassThrough()));

      // 읽을 수 없는 줄은 연결을 닫지 않으므로 남기지 않는다.
      stdin.write("private text\n");
      await new Promise((resolve) => setImmediate(resolve));
      expect(logged).not.toHaveBeenCalled();

      stdin.write(Buffer.alloc(10 * 1024 * 1024 + 1, "private text"));
      await vi.waitFor(() => expect(logged).toHaveBeenCalled());
      expect(logged.mock.calls).toEqual([
        ["MCP 연결을 닫습니다:", "ReadBuffer exceeded maximum size of 10485760 bytes"],
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("연결이 정상으로 닫히면 stderr에 아무것도 남기지 않는다", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { createServer } = await import("../server.js");
      const server = createServer();
      const stdin = new PassThrough();
      await server.connect(new StdioServerTransport(stdin, new PassThrough()));
      stdin.write("private text\n");
      await new Promise((resolve) => setImmediate(resolve));
      await server.close();
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  // 표시가 없는 도구는 Claude Code가 한 번에 하나씩만 실행한다. 새 도구는 어느 쪽인지 여기에 적는다.
  it("입력 규격의 모든 객체가 모르는 필드를 막는다고 표시하고, 실제로는 버린다", async () => {
    vi.mocked(getNotionClient).mockReturnValue({
      search: vi.fn(async () => ({ results: [], has_more: false, next_cursor: null })),
    } as any);
    const { createServer } = await import("../server.js");
    const server = createServer();
    const client = new Client({ name: "server-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const unmarked = (path: string, schema: any): string[] => [
      ...(schema.type === "object" && schema.additionalProperties !== false ? [path] : []),
      ...Object.entries(schema.properties ?? {}).flatMap(([key, value]) =>
        unmarked(`${path}.${key}`, value)
      ),
    ];

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      expect(tools.flatMap((tool) => unmarked(tool.name, tool.inputSchema))).toEqual([]);
      const answer = await client.callTool({
        name: "jhw_search",
        arguments: { query: "a", unknown: true },
      });
      expect(answer.isError).toBeFalsy();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("조회 도구에만 readOnlyHint를 붙인다", async () => {
    const { createServer } = await import("../server.js");
    const server = createServer();
    const client = new Client({ name: "server-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const named = (readOnly: boolean) =>
        tools
          .filter((tool) => (tool.annotations?.readOnlyHint === true) === readOnly)
          .map((tool) => tool.name)
          .sort();
      expect(named(true)).toEqual([
        "jhw_context",
        "jhw_fetch",
        "jhw_history",
        "jhw_history_by_id",
        "jhw_recall",
        "jhw_report_preview",
        "jhw_retrieve",
        "jhw_search",
        "jhw_status",
      ]);
      expect(named(false)).toEqual([
        "jhw_append",
        "jhw_close",
        "jhw_delete",
        "jhw_note",
        "jhw_record",
        "jhw_report_export",
        "jhw_start",
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
