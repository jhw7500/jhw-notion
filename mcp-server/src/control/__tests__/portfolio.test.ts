import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PortfolioService, type ProjectSnapshotSource } from "../portfolio.js";
import { BoundedPortfolioPayloadSchema } from "../schemas.js";
import { createSensitiveDataPolicy } from "../sensitive-data.js";

const roots: string[] = [];
const execFile = promisify(execFileCallback);

const emptyRepositories = { listRepositories: async () => [] };

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function item(index: number) {
  return {
    project_item_id: `PVTI_${index}`,
    source_node_id: `I_${index}`,
    project_id: `prj-project-${index}`,
    title: `Project ${index}`,
    objective: `Objective ${index}`,
    repo_ids: ["repo-control"],
    fields: {
      status: "active" as const,
      priority: "P2" as const,
      health: "on-track" as const,
      next_action: "wait:fixture",
      last_reviewed: "2026-08-13",
    },
    stale: false,
  };
}

function source(count = 23): ProjectSnapshotSource {
  return {
    project_node_id: "PVT_project",
    source_revision: "2026-08-13T00:00:00Z",
    field_definitions: [
      { id: "PVTF_status", name: "Status", data_type: "SINGLE_SELECT", options: [{ id: "status-active", name: "active" }] },
      { id: "PVTF_priority", name: "Priority", data_type: "SINGLE_SELECT", options: [{ id: "priority-P2", name: "P2" }] },
      { id: "PVTF_health", name: "Health", data_type: "SINGLE_SELECT", options: [{ id: "health-on-track", name: "on-track" }] },
      { id: "PVTF_next", name: "Next Action", data_type: "TEXT" },
      { id: "PVTF_reviewed", name: "Last Reviewed", data_type: "DATE" },
    ],
    items: Array.from({ length: count }, (_, index) => item(index + 1)),
    total_count: count,
  };
}

const repositoryRecords = [
  { id: "repo-zeta", github_node_id: "R_zeta", slug: "jhw7500/zeta", allow_public: true as const },
  { id: "repo-alpha", github_node_id: "R_alpha", slug: "jhw7500/alpha" },
];

function mixedSource(): ProjectSnapshotSource {
  const base = source(3);
  base.items = [
    { ...item(1), project_id: "prj-c-low", fields: { ...item(1).fields, priority: "P3" as const } },
    { ...item(2), project_id: "prj-b-top", fields: { ...item(2).fields, priority: "P1" as const } },
    { ...item(3), project_id: "prj-a-top", fields: { ...item(3).fields, priority: "P1" as const } },
  ];
  return base;
}

describe("PortfolioService", () => {
  it("exposes Registry repository summaries with the public opt-in on every page payload", async () => {
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source() },
      stateDir: "/unused",
      repositories: { listRepositories: async () => repositoryRecords },
    });

    const first = await portfolio.status();
    expect(first.repositories).toEqual([
      { repo_id: "repo-alpha", slug: "jhw7500/alpha", allow_public: false },
      { repo_id: "repo-zeta", slug: "jhw7500/zeta", allow_public: true },
    ]);
    expect(first.markdown).toContain("## Repositories");
    expect(first.markdown).toContain("repo-zeta | jhw7500/zeta | yes");
    expect(first.markdown).toContain("repo-alpha | jhw7500/alpha | no");

    const second = await portfolio.status(undefined, "page-2");
    expect(second.repositories).toEqual(first.repositories);
    expect(second.markdown).not.toContain("## Repositories");
  });

  it("orders items by priority then project ID and groups markdown by priority", async () => {
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => mixedSource() },
      stateDir: "/unused",
      repositories: { listRepositories: async () => [] },
    });

    const output = await portfolio.status();
    expect(output.items.map((entry) => entry.project_id)).toEqual(["prj-a-top", "prj-b-top", "prj-c-low"]);
    const markdown = output.markdown;
    expect(markdown).toContain("## P1");
    expect(markdown).toContain("## P3");
    expect(markdown.indexOf("## P1")).toBeLessThan(markdown.indexOf("## P3"));
    expect(markdown).toContain(
      "Project ID | Title | Objective | Repositories | Status | Health | Next Action | Last Reviewed | Warning",
    );
    expect(markdown).toContain("prj-a-top | Project 3 | Objective 3 | repo-control | active");
  });

  it("exports the versioned snapshot with repository summaries and priority-sorted items", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => mixedSource() },
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      repositories: { listRepositories: async () => repositoryRecords },
    });

    await portfolio.exportSnapshot();
    const snapshotDir = join(stateDir, "snapshots", "2026-08-13T12-34-56.000Z");
    const parsed = JSON.parse(await readFile(join(snapshotDir, "portfolio.json"), "utf8"));
    expect(parsed.schema_version).toBe(2);
    expect(parsed.repositories).toEqual([
      { repo_id: "repo-alpha", slug: "jhw7500/alpha", allow_public: false },
      { repo_id: "repo-zeta", slug: "jhw7500/zeta", allow_public: true },
    ]);
    expect((parsed.items as Array<{ project_id: string }>).map((entry) => entry.project_id))
      .toEqual(["prj-a-top", "prj-b-top", "prj-c-low"]);
    const markdown = await readFile(join(snapshotDir, "portfolio.md"), "utf8");
    expect(markdown).toContain("## Repositories");
    expect(markdown).toContain("repo-zeta | jhw7500/zeta | yes");
    expect(markdown.indexOf("## P1")).toBeLessThan(markdown.indexOf("## P3"));
  });

  it("accepts a bounded payload carrying more than 64 repository summaries", () => {
    const payload = {
      page_id: "page-1",
      markdown: "# Portfolio\n",
      items: [],
      repositories: Array.from({ length: 65 }, (_, index) => ({
        repo_id: `repo-r${index}`,
        slug: `jhw7500/r${index}`,
        allow_public: false,
      })),
      truncated: false,
      total_items: 0,
    };

    expect(BoundedPortfolioPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("blames the repository summary, not an item, when the summary alone overflows a page", async () => {
    const oversized = Array.from({ length: 400 }, (_, index) => ({
      id: `repo-r${String(index).padStart(3, "0")}`,
      github_node_id: `R_${index}`,
      slug: `jhw7500/repository-${String(index).padStart(3, "0")}`,
    }));
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      stateDir: "/unused",
      repositories: { listRepositories: async () => oversized },
    });

    await expect(portfolio.status()).rejects.toMatchObject({ code: "PORTFOLIO_REPOSITORY_SECTION_TOO_LARGE" });
  });

  it("fails the export instead of writing an unbounded page when an empty portfolio cannot fit the summary", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const oversized = Array.from({ length: 400 }, (_, index) => ({
      id: `repo-r${String(index).padStart(3, "0")}`,
      github_node_id: `R_${index}`,
      slug: `jhw7500/repository-${String(index).padStart(3, "0")}`,
    }));
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(0) },
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      repositories: { listRepositories: async () => oversized },
    });

    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "PORTFOLIO_REPOSITORY_SECTION_TOO_LARGE" });
    await expect(lstat(join(stateDir, "snapshots", "current"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("renders the repository summary only on the first exported markdown page", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source() },
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      repositories: { listRepositories: async () => repositoryRecords },
    });

    await portfolio.exportSnapshot();
    const snapshotDir = join(stateDir, "snapshots", "2026-08-13T12-34-56.000Z");
    expect(await readFile(join(snapshotDir, "portfolio.md"), "utf8")).toContain("## Repositories");
    expect(await readFile(join(snapshotDir, "portfolio.page-2.md"), "utf8")).not.toContain("## Repositories");
  });

  it("rejects a protected repository record before any snapshot persistence", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const secret = "unmistakably-fake-repository-token";
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      stateDir,
      sensitiveData: createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }),
      repositories: {
        listRepositories: async () => [{ id: "repo-poison", github_node_id: "R_poison", slug: `jhw7500/${secret}` }],
      },
    });

    await expect(portfolio.status()).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    await expect(lstat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("syncs the state parent before each snapshot namespace publication", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    let parentSyncs = 0;
    const first = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      afterSnapshotsParentSync: () => { parentSyncs += 1; },
    });
    const second = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:35:56.000Z"),
      afterSnapshotsParentSync: () => { parentSyncs += 1; },
    });

    await first.exportSnapshot();
    await second.exportSnapshot();

    expect(parentSyncs).toBe(2);
  });

  it("fails before snapshot publication when the first namespace parent sync fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    let reportedSynced = false;
    const service = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      syncSnapshotsParent: async () => { throw new Error("injected parent sync failure"); },
      afterSnapshotsParentSync: () => { reportedSynced = true; },
    });

    await expect(service.exportSnapshot()).rejects.toMatchObject({ code: "SNAPSHOT_SYNC_FAILED" });

    expect(reportedSynced).toBe(false);
    await expect(readFile(join(stateDir, "snapshots", "current"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries the parent sync after an earlier first-creation sync failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    let syncAttempts = 0;
    const service = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      syncSnapshotsParent: async () => {
        syncAttempts += 1;
        if (syncAttempts === 1) throw new Error("injected first parent sync failure");
      },
    });

    await expect(service.exportSnapshot()).rejects.toMatchObject({ code: "SNAPSHOT_SYNC_FAILED" });
    await expect(service.exportSnapshot()).resolves.toMatchObject({
      jsonPath: "2026-08-13T12-34-56.000Z/portfolio.json",
    });

    expect(syncAttempts).toBe(2);
    await expect(readFile(join(stateDir, "snapshots", "current"), "utf8"))
      .resolves.toBe("2026-08-13T12-34-56.000Z\n");
  });

  it("rejects protected source fields before output or snapshot persistence", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const secret = "unmistakably-fake-portfolio-token";
    const protectedSource = source(1);
    protectedSource.items[0] = { ...protectedSource.items[0]!, objective: `contains ${secret}` };
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => protectedSource },
      repositories: emptyRepositories,
      stateDir,
      sensitiveData: createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }),
    });

    const statusError = await portfolio.status().catch((cause) => cause);
    expect(statusError).toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    expect(JSON.stringify(statusError)).not.toContain(secret);
    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    await expect(lstat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("scans an invalid source port value before schema diagnostics can reflect it", async () => {
    const secret = "unmistakably-fake-invalid-source-token";
    const invalid = source(1) as unknown as Record<string, unknown>;
    invalid[secret] = true;
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => invalid as never },
      repositories: emptyRepositories,
      stateDir: "/unused",
      sensitiveData: createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }),
    });

    const error = await portfolio.status().catch((cause) => cause);
    expect(error).toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    expect(JSON.stringify(error)).not.toContain(secret);
  });

  it("rejects absolute source-checkout paths in restored snapshot text and Project outbound text", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const sourceCheckout = join(root, "source-checkout");
    const protectedSource = source(1);
    protectedSource.items[0] = { ...protectedSource.items[0]!, objective: `do not export ${sourceCheckout}` };
    const registerProject = vi.fn();
    const updateProject = vi.fn();
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => protectedSource, registerProject, updateProject },
      repositories: emptyRepositories,
      stateDir: join(root, "state"),
    });

    await expect(portfolio.status()).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    await expect(portfolio.registerProject({
      project_id: "prj-control",
      title: "Control Trial",
      objective: `do not send ${sourceCheckout}`,
      repo_ids: ["repo-control"],
      fields: {
        status: "proposed", priority: "P2", health: "unknown",
        next_action: "wait:fixture", last_reviewed: "2026-08-13",
      },
    })).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    await expect(portfolio.updateProject({
      project_id: "prj-control",
      fields: { next_action: `wait:${sourceCheckout}` },
    })).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    expect(registerProject).not.toHaveBeenCalled();
    expect(updateProject).not.toHaveBeenCalled();
    await expect(lstat(join(root, "state"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("delegates an approved operating-field patch and fails closed without reader support", async () => {
    const updateProject = vi.fn(async (input: { project_id: string }) => ({
      project_id: input.project_id,
      project_item_id: "PVTI_control",
      source_node_id: "DI_control",
      fields: item(1).fields,
    }));
    const patch = { project_id: "prj-control", fields: { priority: "P1" as const } };

    await expect(new PortfolioService({
      projectClient: { readAll: async () => source(), updateProject },
      repositories: emptyRepositories,
      stateDir: "/unused",
    }).updateProject(patch)).resolves.toMatchObject({ project_id: "prj-control", fields: item(1).fields });
    expect(updateProject).toHaveBeenCalledWith(patch);

    await expect(new PortfolioService({
      projectClient: { readAll: async () => source() },
      repositories: emptyRepositories,
      stateDir: "/unused",
    }).updateProject(patch)).rejects.toMatchObject({ code: "PROJECT_UPDATE_UNAVAILABLE" });
  });

  it("caps portfolio markdown and CLI-safe payload at 12 KiB or 20 items and emits page IDs", async () => {
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source() },
      repositories: emptyRepositories,
      stateDir: "/unused",
      now: () => new Date("2026-08-13T00:00:00Z"),
    });

    const output = await portfolio.status(undefined, undefined);

    expect(Buffer.byteLength(output.markdown)).toBeLessThanOrEqual(12 * 1024);
    expect(output.items).toHaveLength(20);
    expect(output).toMatchObject({ truncated: true, total_items: 23, next_page_id: "page-2" });
    expect(Buffer.byteLength(`${JSON.stringify({ command: "portfolio status", result: output })}\n`)).toBeLessThanOrEqual(12 * 1024);
    expect(output.items[0]).toEqual(expect.objectContaining({ project_id: "prj-project-1", project_item_id: "PVTI_1", source_node_id: "I_1" }));
  });

  it("filters by project before paging and rejects unknown page IDs", async () => {
    const portfolio = new PortfolioService({ repositories: emptyRepositories, projectClient: { readAll: async () => source() }, stateDir: "/unused" });

    const one = await portfolio.status("prj-project-21", undefined);
    expect(one.items.map((entry) => entry.project_id)).toEqual(["prj-project-21"]);
    await expect(portfolio.status(undefined, "page-99")).rejects.toMatchObject({ code: "INVALID_PAGE_ID" });
  });

  it("paginates before the serialized CLI envelope exceeds the byte cap", async () => {
    const large = source();
    large.items = large.items.map((entry) => ({ ...entry, objective: "x".repeat(1_000) }));
    const portfolio = new PortfolioService({ repositories: emptyRepositories, projectClient: { readAll: async () => large }, stateDir: "/unused" });

    const first = await portfolio.status();

    expect(first.items.length).toBeLessThan(20);
    expect(first.next_page_id).toBe("page-2");
    expect(Buffer.byteLength(`${JSON.stringify({ command: "portfolio status", result: first })}\n`)).toBeLessThanOrEqual(12 * 1024);
  });

  describe("a project that cannot fit one page by itself", () => {
    const registry = (count: number) => ({
      listRepositories: async () => Array.from({ length: count }, (_, index) => ({
        id: `repo-r${index}`,
        github_node_id: `R_${index}`,
        slug: `jhw7500/repository-${index}`,
      })),
    });
    function service(objectives: string[], repositoryCount: number, stateDir = "/unused") {
      const large = source(objectives.length);
      large.items = large.items.map((entry, index) => ({ ...entry, objective: objectives[index] as string }));
      return new PortfolioService({
        projectClient: { readAll: async () => large },
        repositories: registry(repositoryCount),
        stateDir,
        now: () => new Date("2026-08-13T12:34:56.000Z"),
      });
    }
    const row = (markdown: string, projectId: string) =>
      markdown.split("\n").find((line) => line.startsWith(`${projectId} | `)) ?? "";

    it.each([
      ["three-byte text", "가".repeat(4_096), "가".repeat(200)],
      ["escaped table separators", "|".repeat(4_096), "|".repeat(200)],
      ["surrogate pairs", `a${"😀".repeat(2_047)}`, `a${"😀".repeat(199)}`],
    ])("lists every project and shortens only the oversized objective: %s", async (_label, oversized, kept) => {
      const output = await service([oversized, "Short objective"], 21).status();

      expect(output.items.map((entry) => entry.project_id)).toEqual(["prj-project-1", "prj-project-2"]);
      expect(output.items[0]?.objective).toBe(`${kept}… [shortened to fit one page]`);
      expect(output.items[1]?.objective).toBe("Short objective");
      expect(row(output.markdown, "prj-project-1")).toMatch(/ \| SHORTENED$/);
      expect(row(output.markdown, "prj-project-2")).toMatch(/ \| $/);
      // The host launcher rejects a page that carries half a character or an unknown field.
      expect(output.items[0]?.objective).not.toMatch(/\p{Surrogate}/u);
      expect(BoundedPortfolioPayloadSchema.safeParse(output).success).toBe(true);
      expect(Buffer.byteLength(`${JSON.stringify({ command: "portfolio status", result: output })}\n`)).toBeLessThanOrEqual(12 * 1024);
    });

    it("marks an oversized project that is also stale with both warnings", async () => {
      const large = source(1);
      large.items = [{ ...item(1), objective: "가".repeat(4_096), stale: true }];
      const output = await new PortfolioService({ projectClient: { readAll: async () => large }, repositories: registry(21), stateDir: "/unused" }).status();

      expect(row(output.markdown, "prj-project-1")).toMatch(/ \| STALE, SHORTENED$/);
    });

    it("shortens a stored objective once the growing repository summary leaves no room for it", async () => {
      const objective = "a".repeat(4_096);

      expect((await service([objective], 21).status()).items[0]?.objective).toBe(objective);
      expect((await service([objective], 60).status()).items[0]?.objective).toBe(`${"a".repeat(200)}… [shortened to fit one page]`);
    });

    it("keeps an objective that fits the page it lands on", async () => {
      // Too large beside the first page's repository table, but not on a later page.
      const objective = "가".repeat(1_500);
      const portfolio = service([objective, objective], 21);

      expect((await portfolio.status()).items[0]?.objective).toContain("[shortened to fit one page]");
      expect((await portfolio.status(undefined, "page-2")).items.map((entry) => entry.objective)).toEqual([objective]);
    });

    it("still fails closed when even a short project does not fit beside the repository summary", async () => {
      await expect(service(["Short objective"], 100).status()).rejects.toMatchObject({ code: "PORTFOLIO_ITEM_TOO_LARGE" });
      await expect(service(["가".repeat(4_096)], 100).status()).rejects.toMatchObject({ code: "PORTFOLIO_ITEM_TOO_LARGE" });
    });

    it("exports a shortened Markdown row beside the full objective in the JSON snapshot", async () => {
      const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
      roots.push(root);
      const stateDir = join(root, "state");
      const objective = "가".repeat(4_096);

      const exported = await service([objective, "Short objective"], 21, stateDir).exportSnapshot();

      const json = JSON.parse(await readFile(join(stateDir, "snapshots", exported.jsonPath), "utf8"));
      expect(json.items.map((entry: { objective: string }) => entry.objective)).toEqual([objective, "Short objective"]);
      const markdown = await readFile(join(stateDir, "snapshots", exported.markdownPath), "utf8");
      expect(row(markdown, "prj-project-1")).toContain(` | ${"가".repeat(200)}… [shortened to fit one page] | `);
      expect(row(markdown, "prj-project-1")).toMatch(/ \| SHORTENED$/);
      expect(row(markdown, "prj-project-2")).toMatch(/ \| $/);
    });
  });

  it("fails closed when a project source contains non-allowlisted data", async () => {
    const invalid = source(1) as ProjectSnapshotSource & { token?: string };
    invalid.token = "must-not-enter-output";
    const portfolio = new PortfolioService({ repositories: emptyRepositories, projectClient: { readAll: async () => invalid }, stateDir: "/unused" });

    await expect(portfolio.status()).rejects.toMatchObject({ code: "INVALID_PROJECT_SOURCE" });
  });

  it("writes a private deterministic snapshot and advances a relative current pointer only after validation", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source() },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
    });

    const exported = await portfolio.exportSnapshot();
    const generatedAt = "2026-08-13T12-34-56.000Z";
    const snapshotDir = join(stateDir, "snapshots", generatedAt);
    const parsed = JSON.parse(await readFile(join(snapshotDir, "portfolio.json"), "utf8"));
    const { checksum, ...withoutChecksum } = parsed;

    expect(exported).toEqual({
      jsonPath: `${generatedAt}/portfolio.json`,
      markdownPath: `${generatedAt}/portfolio.md`,
      checksum,
    });
    expect(checksum).toBe(createHash("sha256").update(JSON.stringify(withoutChecksum)).digest("hex"));
    expect(await readFile(join(stateDir, "snapshots", "current"), "utf8")).toBe(`${generatedAt}\n`);
    expect((await lstat(snapshotDir)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(snapshotDir, "portfolio.json"))).mode & 0o777).toBe(0o600);
    expect((await lstat(join(snapshotDir, "portfolio.md"))).mode & 0o777).toBe(0o600);
    expect((await lstat(join(snapshotDir, "portfolio.page-2.md"))).isFile()).toBe(true);
    expect(await readFile(join(snapshotDir, "portfolio.md"), "utf8")).toContain("Next Page: page-2");
    expect(parsed).toMatchObject({ schema_version: 2, total_count: 23, project_node_id: "PVT_project" });
  });

  it("atomically replaces a symbolic current pointer without touching its target", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const snapshots = join(stateDir, "snapshots");
    const external = join(root, "external-current");
    await mkdir(snapshots, { recursive: true });
    await writeFile(external, "outside\n", "utf8");
    await symlink(external, join(snapshots, "current"));
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
    });

    await expect(portfolio.exportSnapshot()).resolves.toMatchObject({ checksum: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await readFile(external, "utf8")).toBe("outside\n");
    expect((await lstat(join(snapshots, "current"))).isFile()).toBe(true);
    expect(await readFile(join(snapshots, "current"), "utf8")).toBe("2026-08-13T12-34-56.000Z\n");
  });

  it("reopens actual artifacts and refuses promotion after portfolio JSON is tampered", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      beforeSnapshotValidation: async (snapshotDirectory) => {
        await writeFile(join(snapshotDirectory, "portfolio.json"), "{}\n", "utf8");
      },
    });

    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "SNAPSHOT_VALIDATION_FAILED" });
    await expect(lstat(join(stateDir, "snapshots", "current"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a FIFO snapshot component without blocking its type check", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    let fifoPath = "";
    let markFifoReady = (): void => undefined;
    const fifoReady = new Promise<void>((resolve) => { markFifoReady = resolve; });
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      beforeSnapshotValidation: async (snapshotDirectory) => {
        fifoPath = join(await realpath(snapshotDirectory), "portfolio.json");
        await unlink(fifoPath);
        await execFile("mkfifo", [fifoPath]);
        markFifoReady();
      },
    });
    const pending = portfolio.exportSnapshot().catch((cause: unknown) => cause);
    const hung = Symbol("hung");
    // The setup before the FIFO exists may be slow on a busy host, so only the time after it counts.
    const outcome = await Promise.race([
      pending,
      fifoReady.then(() => new Promise<typeof hung>((resolve) => setTimeout(() => resolve(hung), 5_000).unref())),
    ]);
    if (outcome === hung) {
      await Promise.all([
        execFile("sh", ["-c", "printf x > \"$1\"", "sh", fifoPath]),
        pending,
      ]);
    }

    expect(outcome).not.toBe(hung);
    expect(outcome).toMatchObject({ code: "SNAPSHOT_VALIDATION_FAILED" });
  });

  it("recomputes the checksum from the actual on-disk portfolio JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      beforeSnapshotValidation: async (snapshotDirectory) => {
        const path = join(snapshotDirectory, "portfolio.json");
        const payload = JSON.parse(await readFile(path, "utf8")) as { items: Array<{ objective: string }> };
        payload.items[0]!.objective = "tampered after write";
        await writeFile(path, `${JSON.stringify(payload)}\n`, "utf8");
      },
    });

    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "SNAPSHOT_VALIDATION_FAILED" });
    await expect(lstat(join(stateDir, "snapshots", "current"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reopens and verifies actual on-disk Markdown page content", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(1) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      beforeSnapshotValidation: async (snapshotDirectory) => {
        await writeFile(join(snapshotDirectory, "portfolio.md"), "tampered after write\n", "utf8");
      },
    });

    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "SNAPSHOT_VALIDATION_FAILED" });
    await expect(lstat(join(stateDir, "snapshots", "current"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("verifies the exact on-disk page set and content before current promotion", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-portfolio-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => source(23) },
      repositories: emptyRepositories,
      stateDir,
      now: () => new Date("2026-08-13T12:34:56.000Z"),
      beforeSnapshotValidation: async (snapshotDirectory) => {
        await writeFile(join(snapshotDirectory, "portfolio.page-3.md"), "unexpected\n", "utf8");
      },
    });

    await expect(portfolio.exportSnapshot()).rejects.toMatchObject({ code: "SNAPSHOT_VALIDATION_FAILED" });
    await expect(lstat(join(stateDir, "snapshots", "current"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
