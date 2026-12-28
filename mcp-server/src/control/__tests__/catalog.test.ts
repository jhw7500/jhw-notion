import { cp, link, mkdir, readFile, readdir, rename, symlink, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Catalog } from "../catalog.js";
import type { SourceCatalogPort } from "../github-source.js";
import { sourceIndexKey } from "../ids.js";
import { ProcessRunner } from "../process.js";
import { RegistryGit, type ProcessRunnerLike } from "../registry-git.js";
import type { FormalTask, RepositoryRecord } from "../schemas.js";
import { createSensitiveDataPolicy, type SensitiveDataPolicy } from "../sensitive-data.js";
import {
  commitFile,
  configFor,
  emptyTaskContractIntent,
  git,
  isolatedRegistryGit,
  makeRegistryFixture,
  type RegistryFixture,
} from "./helpers.js";

const fixtures: RegistryFixture[] = [];

type Assert<T extends true> = T;
type SourceCatalogPortPinnedRepositoryContract = Assert<SourceCatalogPort extends {
  withPinnedRepositoryByGitHubNode<T>(
    githubNodeId: string,
    use: (repository: RepositoryRecord) => Promise<T>,
  ): Promise<T>;
} ? true : false>;
type CatalogPinnedFormalTaskContract = Assert<Catalog extends {
  withPinnedFormalTaskByGitHubNode<T>(
    githubNodeId: string,
    use: (task: FormalTask) => Promise<T>,
  ): Promise<T>;
} ? true : false>;

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function catalogFixture(
  sensitiveData?: SensitiveDataPolicy,
  adaptLegacyCallers = true,
): Promise<{ fixture: RegistryFixture; catalog: Catalog }> {
  const fixture = await makeRegistryFixture();
  fixtures.push(fixture);
  const config = configFor(fixture.registryDir);
  const rawCatalog = new Catalog(config, isolatedRegistryGit(config, new ProcessRunner()), sensitiveData);
  const catalog = adaptLegacyCallers
    ? new Proxy(rawCatalog, {
      get(target, property, receiver) {
        if (property === "registerFormalTask" || property === "registerTemporaryTask") {
          return (input: Record<string, unknown>) => Reflect.apply(target[property], target, [{ ...emptyTaskContractIntent(), ...input }]);
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })
    : rawCatalog;
  return {
    fixture,
    catalog,
  };
}

const repositoryInput = {
  repo_id: "repo-wlan",
  github_node_id: "R_kwDOExample",
  slug: "jhw7500/wlan",
};

const issueInput = {
  project_id: "prj-wlan",
  repo_id: "repo-wlan",
  issue_node_id: "I_kwDOExample",
  issue_revision: "2026-08-13T00:00:00Z",
  issue_url: "https://github.com/jhw7500/wlan/issues/1",
  alias: "jhw7500/wlan#1",
};

describe("Catalog", () => {
  it("rejects protected content before a Task record or commit is created", async () => {
    const secret = "unmistakably-fake-catalog-token";
    const { catalog, fixture } = await catalogFixture(createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }));
    await catalog.registerRepository(repositoryInput);
    const before = await git(fixture.registryDir, "rev-parse", "HEAD");

    const error = await catalog.registerTemporaryTask({
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: `do not persist ${secret}`,
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
    }).catch((cause) => cause);

    expect(error).toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(await git(fixture.registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(await readdir(join(fixture.registryDir, "tasks")).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return [];
      throw cause;
    })).toEqual([]);
  });

  it("scans raw Catalog keys before strict-schema diagnostics", async () => {
    const secret = "unmistakably-fake-catalog-key-token";
    const { catalog, fixture } = await catalogFixture(createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }));
    await catalog.registerRepository(repositoryInput);
    const before = await git(fixture.registryDir, "rev-parse", "HEAD");
    const input = {
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:raw-key",
      goal: "safe", done_conditions: ["safe"], expected_scope: ["src/control"],
      [secret]: true,
    };

    const error = await catalog.registerTemporaryTask(input as never).catch((cause) => cause);

    expect(error).toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(await git(fixture.registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("enforces protected-content policy inside the shared Registry store", async () => {
    const secret = "unmistakably-fake-store-token";
    const { catalog, fixture } = await catalogFixture(createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }));

    await expect(catalog.records.writeJson("scratch/protected.yaml", { value: secret }))
      .rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    await expect(readFile(join(fixture.registryDir, "scratch", "protected.yaml"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects protected restored Repository content during reverse-index audit", async () => {
    const secret = "unmistakably-fake-repository-token";
    const { catalog, fixture } = await catalogFixture(createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }));
    const registered = await catalog.registerRepository(repositoryInput);
    await commitFile(fixture.registryDir, `repositories/${registered.repository.id}.yaml`, `${JSON.stringify({
      ...registered.repository, slug: `owner/${secret}`,
    })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: registered.repository.id, alias: "wlan:protected-repository",
      goal: "safe", done_conditions: ["safe"], expected_scope: ["src/control"],
    })).rejects.toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
  });

  it("rejects protected raw bytes hidden behind a duplicate JSON key", async () => {
    const secret = "unmistakably-fake-overwritten-node-token";
    const { catalog, fixture } = await catalogFixture(createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }));
    await catalog.registerRepository(repositoryInput);
    const path = `repositories/${repositoryInput.repo_id}.yaml`;
    await commitFile(fixture.registryDir, path, [
      "{",
      `  \"id\": \"${repositoryInput.repo_id}\",`,
      `  \"github_node_id\": \"${secret}\",`,
      `  \"github_node_id\": \"${repositoryInput.github_node_id}\",`,
      `  \"slug\": \"${repositoryInput.slug}\"`,
      "}",
      "",
    ].join("\n"));
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.getRepository(repositoryInput.repo_id)).rejects.toMatchObject({
      code: "SENSITIVE_DATA_REJECTED",
    });
  });

  it("rejects restored noncanonical Repository slugs and formal aliases for another Issue number", async () => {
    const { catalog, fixture } = await catalogFixture();
    const repository = (await catalog.registerRepository(repositoryInput)).repository;
    const formal = (await catalog.registerFormalTask(issueInput)).task;

    await commitFile(fixture.registryDir, `repositories/${repository.id}.yaml`, `${JSON.stringify({
      ...repository, slug: "not-a-slug",
    })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    await expect(catalog.getRepository(repository.id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });

    await commitFile(fixture.registryDir, `repositories/${repository.id}.yaml`, `${JSON.stringify(repository)}\n`);
    await commitFile(fixture.registryDir, `tasks/${formal.id}.yaml`, `${JSON.stringify({
      ...formal, aliases: ["evil/repository#2", ...formal.aliases],
    })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    await expect(catalog.getTask(formal.id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
  });

  it("binds formal Issue URL and alias coordinates to the referenced Repository slug", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const foreignSource = {
      ...issueInput,
      issue_url: "https://github.com/other-owner/other-repository/issues/1",
      alias: "other-owner/other-repository#1",
    };

    await expect(catalog.registerFormalTask(foreignSource)).rejects.toMatchObject({
      code: "ISSUE_REPOSITORY_MISMATCH",
    });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);

    const formal = (await catalog.registerFormalTask(issueInput)).task;
    await commitFile(fixture.registryDir, `tasks/${formal.id}.yaml`, `${JSON.stringify({
      ...formal,
      issue_url: foreignSource.issue_url,
      aliases: [foreignSource.alias],
    })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    await expect(catalog.getTask(formal.id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
  });

  it("registers a Repository and its GitHub source index in one transaction", async () => {
    const { catalog, fixture } = await catalogFixture();

    const result = await catalog.registerRepository(repositoryInput);
    const sourcePath = join(
      fixture.registryDir,
      "repositories/by-source/github",
      `${sourceIndexKey(repositoryInput.github_node_id)}.yaml`,
    );

    expect(result).toEqual({
      repository: { id: "repo-wlan", github_node_id: "R_kwDOExample", slug: "jhw7500/wlan" },
      created: true,
    });
    expect(JSON.parse(await readFile(sourcePath, "utf8"))).toEqual({ repo_id: "repo-wlan" });
  });

  it("maps one Repository node ID to one repo_id without restricting Project references", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);

    await expect(catalog.registerRepository({ ...repositoryInput, repo_id: "repo-other" })).rejects.toMatchObject({
      code: "SOURCE_ALREADY_MAPPED",
    });
    await expect(catalog.registerRepository(repositoryInput)).resolves.toMatchObject({
      created: false,
      repository: { id: "repo-wlan" },
    });
  });

  it("updates only a verified same-node Repository slug rename", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);

    await expect(catalog.registerRepository({ ...repositoryInput, slug: "jhw7500/wlan-renamed" })).resolves.toEqual({
      created: false,
      repository: {
        id: repositoryInput.repo_id,
        github_node_id: repositoryInput.github_node_id,
        slug: "jhw7500/wlan-renamed",
      },
    });
    await expect(catalog.getRepository(repositoryInput.repo_id)).resolves.toMatchObject({ slug: "jhw7500/wlan-renamed" });
  });

  it("atomically migrates dependent formal Task locators on a verified same-node Repository rename", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const temporaryAlias = "wlan:pre-rename-work";
    const temporary = await catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: temporaryAlias,
      goal: "preserve the existing alias across a verified rename",
      done_conditions: ["rename remains resumable"],
      expected_scope: ["src/control"],
    });
    const formal = { task: await catalog.promoteTemporaryTask(temporary.id, issueInput) };
    const renamedSlug = "jhw7500/wlan-renamed";
    const renamedIssue = {
      ...issueInput,
      issue_url: `https://github.com/${renamedSlug}/issues/1`,
      alias: `${renamedSlug}#1`,
    };

    await expect(catalog.registerRepository({
      ...repositoryInput,
      slug: renamedSlug,
    })).resolves.toMatchObject({ repository: { slug: renamedSlug }, created: false });

    await expect(catalog.getTask(formal.task.id)).resolves.toMatchObject({
      id: formal.task.id,
      repo_id: repositoryInput.repo_id,
      issue_node_id: issueInput.issue_node_id,
      issue_url: renamedIssue.issue_url,
      aliases: [renamedIssue.alias, temporaryAlias, issueInput.alias],
    });
    await expect(catalog.registerFormalTask(renamedIssue)).resolves.toMatchObject({
      task: {
        id: formal.task.id,
        issue_url: renamedIssue.issue_url,
        aliases: [renamedIssue.alias, temporaryAlias, issueInput.alias],
      },
      created: false,
    });
  });

  it("fails a same-node Repository rename before mutation when its target alias belongs to another Task", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = await catalog.registerFormalTask(issueInput);
    const renamedSlug = "jhw7500/wlan-renamed";
    await catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: `${renamedSlug}#1`,
      goal: "reserve the target alias",
      done_conditions: ["rename fails closed"],
      expected_scope: ["src/control"],
    });
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerRepository({ ...repositoryInput, slug: renamedSlug }))
      .rejects.toMatchObject({ code: "TASK_ALIAS_CONFLICT" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
    await expect(catalog.getRepository(repositoryInput.repo_id)).resolves.toMatchObject({ slug: repositoryInput.slug });
    await expect(catalog.getTask(formal.task.id)).resolves.toMatchObject({ aliases: [issueInput.alias] });
  });

  it("requires a canonical Repository record before creating any Task", async () => {
    const { catalog } = await catalogFixture();

    await expect(catalog.registerFormalTask(issueInput)).rejects.toMatchObject({ code: "REPOSITORY_NOT_FOUND" });
    await expect(catalog.registerTemporaryTask({
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: "fix roaming regression",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
    })).rejects.toMatchObject({ code: "REPOSITORY_NOT_FOUND" });
  });

  it("rejects immutable formal adoption drift and explicitly advances only its verified revision", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const first = await catalog.registerFormalTask(issueInput);

    await expect(catalog.registerFormalTask({ ...issueInput, project_id: "prj-other" })).rejects.toMatchObject({
      code: "FORMAL_TASK_SOURCE_MISMATCH",
    });
    await expect(catalog.registerFormalTask({ ...issueInput, issue_url: "https://github.com/jhw7500/wlan/issues/2" })).rejects.toMatchObject({
      code: "FORMAL_TASK_SOURCE_MISMATCH",
    });
    await expect(catalog.registerFormalTask({ ...issueInput, issue_revision: "2026-08-14T00:00:00Z" })).resolves.toMatchObject({
      created: false,
      task: { id: first.task.id, issue_revision: "2026-08-14T00:00:00Z" },
    });
  });

  it("blocks an active formal source revision advance without moving Registry authority", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    const taskPath = `tasks/${formal.id}.yaml`;
    await commitFile(fixture.registryDir, `claims/active/${formal.id}.yaml`, "{}\n");
    await git(fixture.registryDir, "push", "origin", "main");
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const beforeTaskRevision = (await git(fixture.registryDir, "rev-parse", `HEAD:${taskPath}`)).trim();

    await expect(catalog.registerFormalTask({
      ...issueInput,
      issue_revision: "2026-08-14T00:00:00Z",
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_ACTIVE" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    expect((await git(fixture.registryDir, "rev-parse", `HEAD:${taskPath}`)).trim()).toBe(beforeTaskRevision);
  });

  it("keeps an active formal source revision retry idempotent at the same revision", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    const taskPath = `tasks/${formal.id}.yaml`;
    await commitFile(fixture.registryDir, `claims/active/${formal.id}.yaml`, "{}\n");
    await git(fixture.registryDir, "push", "origin", "main");
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const beforeTaskRevision = (await git(fixture.registryDir, "rev-parse", `HEAD:${taskPath}`)).trim();

    await expect(catalog.registerFormalTask(issueInput)).resolves.toMatchObject({
      task: formal,
      created: false,
    });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    expect((await git(fixture.registryDir, "rev-parse", `HEAD:${taskPath}`)).trim()).toBe(beforeTaskRevision);
  });

  it("preserves active formal source identity during an equal-instant alias update", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    const alternateRevision = "2026-08-13T01:00:00+01:00";
    const historicalAlias = "jhw7500/wlan-legacy#1";
    const taskPath = `tasks/${formal.id}.yaml`;
    const activePath = `claims/active/${formal.id}.yaml`;
    await commitFile(fixture.registryDir, activePath, `${JSON.stringify({
      source_task_revision: issueInput.issue_revision,
    })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const beforeTaskRevision = (await git(fixture.registryDir, "rev-parse", `HEAD:${taskPath}`)).trim();
    const beforeActiveRevision = (await git(fixture.registryDir, "rev-parse", `HEAD:${activePath}`)).trim();
    const beforeActiveBytes = await readFile(join(fixture.registryDir, activePath), "utf8");
    expect(alternateRevision).not.toBe(issueInput.issue_revision);
    expect(Date.parse(alternateRevision)).toBe(Date.parse(issueInput.issue_revision));

    const updated = await catalog.registerFormalTask({
      ...issueInput,
      alias: historicalAlias,
      issue_revision: alternateRevision,
    });

    const afterHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const afterTaskRevision = (await git(fixture.registryDir, "rev-parse", `HEAD:${taskPath}`)).trim();
    const stored = JSON.parse(await readFile(join(fixture.registryDir, taskPath), "utf8"));
    const storedActive = JSON.parse(await readFile(join(fixture.registryDir, activePath), "utf8"));
    expect(updated.created).toBe(false);
    expect(updated.task.aliases).toEqual([issueInput.alias, historicalAlias]);
    expect(afterHead).not.toBe(beforeHead);
    expect(afterTaskRevision).not.toBe(beforeTaskRevision);
    expect(updated.task.issue_revision).toBe(issueInput.issue_revision);
    expect(stored.issue_revision).toBe(issueInput.issue_revision);
    expect(stored.aliases).toEqual([issueInput.alias, historicalAlias]);
    expect(await readFile(join(fixture.registryDir, activePath), "utf8")).toBe(beforeActiveBytes);
    expect(storedActive.source_task_revision).toBe(issueInput.issue_revision);
    expect((await git(fixture.registryDir, "rev-parse", `HEAD:${activePath}`)).trim()).toBe(beforeActiveRevision);
  });

  it("makes a bounded temporary alias idempotent and rejects conflicting reuse", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const input = {
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: "fix roaming regression",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
    };
    const first = await catalog.registerTemporaryTask(input);

    await expect(catalog.registerTemporaryTask(input)).resolves.toEqual(first);
    await expect(catalog.registerTemporaryTask({ ...input, goal: "different work" })).rejects.toMatchObject({
      code: "TEMPORARY_ALIAS_CONFLICT",
    });
  });

  it("never lets a formal Issue alias identify a different temporary Task", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    await catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: issueInput.alias,
      goal: "temporary collision",
      done_conditions: ["collision rejected"],
      expected_scope: ["src/control"],
    });
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerFormalTask(issueInput)).rejects.toMatchObject({ code: "TASK_ALIAS_CONFLICT" });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
  });

  it("derives a new temporary Task lifecycle as active instead of accepting a caller state", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: "wlan:caller-lifecycle",
      goal: "must begin active",
      done_conditions: ["caller state rejected"],
      expected_scope: ["src/control"],
      lifecycle: "completed",
    } as any)).rejects.toMatchObject({ code: "INVALID_TEMPORARY_TASK" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
  });

  it("exposes a narrowly validated canonical Repository lookup", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);

    await expect(catalog.getRepository("repo-wlan")).resolves.toEqual({
      id: "repo-wlan",
      github_node_id: "R_kwDOExample",
      slug: "jhw7500/wlan",
    });
    await expect(catalog.getRepository("repo-missing")).rejects.toMatchObject({ code: "REPOSITORY_NOT_FOUND" });
    await expect(catalog.getRepository("../escape")).rejects.toMatchObject({ code: "INVALID_REPOSITORY_ID" });
  });

  it("resolves a Repository source inside one pinned callback", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository({
      repo_id: "repo-control",
      github_node_id: "R_control",
      slug: "example/control",
    });

    const result = await catalog.withPinnedRepositoryByGitHubNode("R_control", async (repository) => ({
      repo_id: repository.id,
      slug: repository.slug,
    }));

    expect(result).toEqual({ repo_id: "repo-control", slug: "example/control" });
  });

  it("rejects a missing Repository source index before entering the pinned callback", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const sourcePath = `repositories/by-source/github/${sourceIndexKey(repositoryInput.github_node_id)}.yaml`;
    await git(fixture.registryDir, "rm", "--", sourcePath);
    await git(fixture.registryDir, "commit", "-m", "Remove Repository source index");

    await expect(catalog.withPinnedRepositoryByGitHubNode(repositoryInput.github_node_id, async () => undefined))
      .rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
  });

  it.each([
    ["malformed", async (fixture: RegistryFixture, sourcePath: string) => {
      await commitFile(fixture.registryDir, sourcePath, "not JSON\n");
    }],
    ["reverse-mismatched", async (fixture: RegistryFixture) => {
      await commitFile(fixture.registryDir, "repositories/repo-wlan.yaml", `${JSON.stringify({
        ...repositoryInput,
        id: "repo-wlan",
        github_node_id: "R_other",
      })}\n`);
    }],
    ["duplicate", async (fixture: RegistryFixture) => {
      await commitFile(
        fixture.registryDir,
        `repositories/by-source/github/${sourceIndexKey("R_duplicate")}.yaml`,
        `${JSON.stringify({ repo_id: "repo-wlan" })}\n`,
      );
    }],
  ])("rejects a %s Repository source index before entering the pinned callback", async (_kind, corrupt) => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const sourcePath = `repositories/by-source/github/${sourceIndexKey(repositoryInput.github_node_id)}.yaml`;
    await corrupt(fixture, sourcePath);

    await expect(catalog.withPinnedRepositoryByGitHubNode(repositoryInput.github_node_id, async () => undefined))
      .rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
  });

  it("preserves a pinned callback exception even when the callback moves Registry HEAD", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const callbackError = new Error("callback failed");

    await expect(catalog.withPinnedRepositoryByGitHubNode(repositoryInput.github_node_id, async () => {
      await commitFile(fixture.registryDir, "repositories/changed-during-callback.yaml", "{}\n");
      throw callbackError;
    })).rejects.toBe(callbackError);
  });

  it("rejects a Repository source result when Registry HEAD moves during the pinned callback", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);

    await expect(catalog.withPinnedRepositoryByGitHubNode(repositoryInput.github_node_id, async () => {
      await commitFile(fixture.registryDir, "repositories/changed-during-callback.yaml", "{}\n");
      return undefined;
    })).rejects.toMatchObject({ code: "REGISTRY_MOVED_DURING_READ" });
  });

  it("resolves one formal Task from its Issue source without changing Registry HEAD", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    const selected = await catalog.withPinnedFormalTaskByGitHubNode(
      issueInput.issue_node_id,
      async (task) => ({ id: task.id, kind: task.kind }),
    );

    expect(selected).toEqual({ id: formal.id, kind: "formal" });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
  });

  it("fails closed when the verified Issue source is not registered", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);

    await expect(catalog.withPinnedFormalTaskByGitHubNode(
      "I_unregistered",
      async (task) => task.id,
    )).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  });

  it("rejects a dirty Registry before invoking the formal Task callback", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    await catalog.registerFormalTask(issueInput);
    await writeFile(join(fixture.registryDir, "dirty-untracked"), "dirty\n", "utf8");
    let entered = false;

    await expect(catalog.withPinnedFormalTaskByGitHubNode(
      issueInput.issue_node_id,
      async (task) => {
        entered = true;
        return task.id;
      },
    )).rejects.toMatchObject({ code: "REGISTRY_DIRTY" });
    expect(entered).toBe(false);
  });

  it.each([
    ["malformed", async (fixture: RegistryFixture, sourcePath: string) => {
      await commitFile(fixture.registryDir, sourcePath, "not JSON\n");
    }],
    ["reverse-mismatched", async (fixture: RegistryFixture, _sourcePath: string, formal: FormalTask) => {
      await commitFile(
        fixture.registryDir,
        `tasks/${formal.id}.yaml`,
        `${JSON.stringify({ ...formal, issue_node_id: "I_other" })}\n`,
      );
    }],
    ["duplicate", async (fixture: RegistryFixture, _sourcePath: string, formal: FormalTask) => {
      await commitFile(
        fixture.registryDir,
        `tasks/by-source/github/${sourceIndexKey("I_duplicate")}.yaml`,
        `${JSON.stringify({ task_id: formal.id })}\n`,
      );
    }],
  ])("rejects a %s formal Task source index before entering the pinned callback", async (_kind, corrupt) => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    const sourcePath = `tasks/by-source/github/${sourceIndexKey(issueInput.issue_node_id)}.yaml`;
    await corrupt(fixture, sourcePath, formal);
    await git(fixture.registryDir, "push", "origin", "main");
    let entered = false;

    await expect(catalog.withPinnedFormalTaskByGitHubNode(issueInput.issue_node_id, async () => {
      entered = true;
    })).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
    expect(entered).toBe(false);
  });

  it("preserves a formal Task callback exception even when the callback moves Registry HEAD", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    await catalog.registerFormalTask(issueInput);
    const callbackError = new Error("callback failed");

    await expect(catalog.withPinnedFormalTaskByGitHubNode(issueInput.issue_node_id, async () => {
      await commitFile(fixture.registryDir, "tasks/changed-during-callback.yaml", "{}\n");
      throw callbackError;
    })).rejects.toBe(callbackError);
  });

  it("rejects a formal Task source result when Registry HEAD moves during the pinned callback", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    await catalog.registerFormalTask(issueInput);

    await expect(catalog.withPinnedFormalTaskByGitHubNode(issueInput.issue_node_id, async () => {
      await commitFile(fixture.registryDir, "tasks/changed-during-callback.yaml", "{}\n");
      return undefined;
    })).rejects.toMatchObject({ code: "REGISTRY_MOVED_DURING_READ" });
  });

  it("rejects a malformed repo_id before resolving a Registry path", async () => {
    const { catalog, fixture } = await catalogFixture();
    await commitFile(
      fixture.registryDir,
      "escaped.yaml",
      `${JSON.stringify({ id: "repo-wlan", github_node_id: repositoryInput.github_node_id, slug: repositoryInput.slug })}\n`,
    );
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.registerRepository({ ...repositoryInput, repo_id: "../escaped" })).rejects.toMatchObject({
      code: "INVALID_REPOSITORY",
    });
    expect(await git(fixture.registryDir, "ls-tree", "-r", "--name-only", "HEAD", "repositories/by-source/github")).toBe("");
  });

  it("adopts the existing Task ID for an already indexed Issue", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const a = await catalog.registerFormalTask(issueInput);
    const b = await catalog.registerFormalTask(issueInput);

    expect(b.task.id).toBe(a.task.id);
    expect(b.created).toBe(false);
  });

  it("keeps formal Task records limited to source identity and aliases", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const { task } = await catalog.registerFormalTask(issueInput);

    const record = JSON.parse(await readFile(join(fixture.registryDir, "tasks", `${task.id}.yaml`), "utf8"));
    expect(record).toEqual({
      id: task.id,
      kind: "formal",
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      aliases: ["jhw7500/wlan#1"],
      issue_node_id: "I_kwDOExample",
      issue_revision: "2026-08-13T00:00:00Z",
      issue_url: "https://github.com/jhw7500/wlan/issues/1",
      task_role: "standalone",
      work_contract: { version: 1, task_id: task.id, grants: [], dependencies: [] },
    });
  });

  it("creates a temporary Task with mutable-work lifecycle fields", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const task = await catalog.registerTemporaryTask({
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: "fix roaming regression",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
    });

    expect(task).toMatchObject({
      kind: "temporary",
      aliases: ["wlan:tmp-20260813-01-fix"],
      goal: "fix roaming regression",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
      lifecycle: "active",
    });
  });

  it("round-trips records above the Handoff cap and rejects over-bound records before mutation", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const task = await catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:large-record",
      goal: "x".repeat(13 * 1024), done_conditions: ["bounded"], expected_scope: ["src/control"],
    });
    await expect(catalog.getTask(task.id)).resolves.toEqual(task);
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:oversized-record",
      goal: "x".repeat(70 * 1024), done_conditions: ["bounded"], expected_scope: ["src/control"],
    })).rejects.toMatchObject({ code: "INVALID_TEMPORARY_TASK" });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
    expect((await git(fixture.registryDir, "rev-parse", "origin/main")).trim()).toBe(before);
    expect(await git(fixture.registryDir, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("refuses promotion when the Issue maps to another Task", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const temp = await catalog.registerTemporaryTask({
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: "fix roaming regression",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
    });
    await catalog.registerFormalTask(issueInput);

    await expect(catalog.promoteTemporaryTask(temp.id, issueInput)).rejects.toMatchObject({
      code: "SOURCE_ALREADY_MAPPED",
    });
    await expect(catalog.getTask(temp.id)).resolves.toEqual(temp);
  });

  it("promotes a temporary Task and source index together, preserving its prior alias", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const temp = await catalog.registerTemporaryTask({
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: "fix roaming regression",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
    });

    const promoted = await catalog.promoteTemporaryTask(temp.id, issueInput);
    const sourcePath = join(
      fixture.registryDir,
      "tasks/by-source/github",
      `${sourceIndexKey(issueInput.issue_node_id)}.yaml`,
    );

    expect(promoted).toEqual({
      id: temp.id,
      kind: "formal",
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      aliases: ["wlan:tmp-20260813-01-fix", "jhw7500/wlan#1"],
      issue_node_id: "I_kwDOExample",
      issue_revision: "2026-08-13T00:00:00Z",
      issue_url: "https://github.com/jhw7500/wlan/issues/1",
      task_role: "standalone",
      work_contract: { version: 1, task_id: temp.id, grants: [], dependencies: [] },
    });
    expect(JSON.parse(await readFile(sourcePath, "utf8"))).toEqual({ task_id: temp.id });
    await expect(catalog.promoteTemporaryTask(temp.id, issueInput)).resolves.toEqual(promoted);

    await expect(catalog.registerTemporaryTask({
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: "different canonical work",
      done_conditions: ["new test"],
      expected_scope: ["src/new.ts"],
    })).rejects.toMatchObject({ code: "TEMPORARY_ALIAS_CONFLICT" });
  });

  it("refuses promotion when the verified formal alias belongs to another Task", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    await catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: issueInput.alias,
      goal: "alias owner",
      done_conditions: ["stay distinct"],
      expected_scope: ["src/owner"],
    });
    const target = await catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: "wlan:promotion-target",
      goal: "promotion target",
      done_conditions: ["promotion checked"],
      expected_scope: ["src/target"],
    });
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.promoteTemporaryTask(target.id, issueInput)).rejects.toMatchObject({
      code: "TASK_ALIAS_CONFLICT",
    });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
  });

  it("applies formal immutable-coordinate and monotonic-revision rules on promotion retry", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    await catalog.registerRepository({ repo_id: "repo-other", github_node_id: "R_other", slug: "jhw7500/other" });
    const temp = await catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:tmp-20260813-01-fix",
      goal: "fix roaming regression", done_conditions: ["targeted test passes"], expected_scope: ["src/roaming.ts"],
    });
    await catalog.promoteTemporaryTask(temp.id, issueInput);

    for (const drift of [
      { project_id: "prj-other" },
      { repo_id: "repo-other" },
      { issue_url: "https://github.com/jhw7500/wlan/issues/2" },
    ]) {
      await expect(catalog.promoteTemporaryTask(temp.id, { ...issueInput, ...drift })).rejects.toMatchObject({
        code: "FORMAL_TASK_SOURCE_MISMATCH",
      });
    }
    await expect(catalog.promoteTemporaryTask(temp.id, {
      ...issueInput, issue_revision: "2026-08-12T00:00:00Z",
    })).rejects.toMatchObject({ code: "STALE_SOURCE_REVISION" });

    await expect(catalog.promoteTemporaryTask(temp.id, {
      ...issueInput,
      issue_revision: "2026-08-14T00:00:00Z",
    })).resolves.toMatchObject({
      id: temp.id,
      issue_revision: "2026-08-14T00:00:00Z",
      aliases: ["wlan:tmp-20260813-01-fix", "jhw7500/wlan#1"],
    });
  });
});

describe("Catalog Registry integrity and public input boundaries", () => {
  it("rejects valid-looking dirty working bytes instead of trusting them over HEAD", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const path = join(fixture.registryDir, "repositories", `${repositoryInput.repo_id}.yaml`);
    await writeFile(path, `${JSON.stringify({
      id: repositoryInput.repo_id,
      github_node_id: repositoryInput.github_node_id,
      slug: "jhw7500/forged",
    })}\n`, "utf8");

    await expect(catalog.getRepository(repositoryInput.repo_id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
    expect(await git(fixture.registryDir, "show", `HEAD:repositories/${repositoryInput.repo_id}.yaml`)).toContain(repositoryInput.slug);
  });

  it("rejects a FIFO record leaf without blocking in descriptor open", async () => {
    const { catalog, fixture } = await catalogFixture();
    await mkdir(join(fixture.registryDir, "tasks"), { recursive: true });
    await new ProcessRunner().run("mkfifo", [join(fixture.registryDir, "tasks", "fifo.yaml")]);

    await expect(catalog.records.assertAbsent("tasks/fifo.yaml")).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
  });

  it("refuses a committed repositories ancestor symlink before touching its outside target", async () => {
    const { catalog, fixture } = await catalogFixture();
    const outside = join(fixture.root, "outside-repositories");
    const sentinel = join(outside, "sentinel.txt");
    await mkdir(outside);
    await writeFile(sentinel, "outside-sentinel\n", "utf8");
    await symlink(outside, join(fixture.registryDir, "repositories"));
    await git(fixture.registryDir, "add", "--", "repositories");
    await git(fixture.registryDir, "commit", "-m", "Add hostile repositories symlink");
    await git(fixture.registryDir, "push", "origin", "main");
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const beforeRemote = (await git(fixture.registryDir, "rev-parse", "origin/main")).trim();

    await expect(catalog.registerRepository(repositoryInput)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });

    expect(await readFile(sentinel, "utf8")).toBe("outside-sentinel\n");
    expect(await readdir(outside)).toEqual(["sentinel.txt"]);
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    expect((await git(fixture.registryDir, "rev-parse", "origin/main")).trim()).toBe(beforeRemote);
    expect(await git(fixture.registryDir, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("refuses a committed Repository leaf symlink even when its outside bytes parse", async () => {
    const { catalog, fixture } = await catalogFixture();
    const outside = join(fixture.root, "outside-repository.yaml");
    await writeFile(outside, `${JSON.stringify({
      id: repositoryInput.repo_id,
      github_node_id: repositoryInput.github_node_id,
      slug: repositoryInput.slug,
    }, null, 2)}\n`, "utf8");
    await mkdir(join(fixture.registryDir, "repositories"));
    await symlink(outside, join(fixture.registryDir, "repositories", `${repositoryInput.repo_id}.yaml`));
    await git(fixture.registryDir, "add", "--", "repositories");
    await git(fixture.registryDir, "commit", "-m", "Add hostile Repository leaf symlink");
    await git(fixture.registryDir, "push", "origin", "main");
    const before = await readFile(outside, "utf8");

    await expect(catalog.registerRepository(repositoryInput)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });

    expect(await readFile(outside, "utf8")).toBe(before);
    expect(await git(fixture.registryDir, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("refuses a multi-link Repository record before trusting canonical identity", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const record = join(fixture.registryDir, "repositories", `${repositoryInput.repo_id}.yaml`);
    const outside = join(fixture.root, "repository-hardlink.yaml");
    await unlink(outside).catch(() => undefined);
    await link(record, outside);
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.getRepository(repositoryInput.repo_id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    expect(await git(fixture.registryDir, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("fails closed when a Repository source index points to a record for another GitHub node", async () => {
    const { catalog, fixture } = await catalogFixture();
    const sourcePath = `repositories/by-source/github/${sourceIndexKey(repositoryInput.github_node_id)}.yaml`;
    await commitFile(
      fixture.registryDir,
      "repositories/repo-wlan.yaml",
      `${JSON.stringify({ id: "repo-wlan", github_node_id: "R_kwDOOther", slug: repositoryInput.slug })}\n`,
    );
    await commitFile(fixture.registryDir, sourcePath, `${JSON.stringify({ repo_id: "repo-wlan" })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.registerRepository(repositoryInput)).rejects.toMatchObject({
      code: "REGISTRY_CORRUPT",
      details: expect.objectContaining({ sourceIndexPath: sourcePath }),
    });
  });

  it("fails closed when a Repository source index points to a missing record", async () => {
    const { catalog, fixture } = await catalogFixture();
    const sourcePath = `repositories/by-source/github/${sourceIndexKey(repositoryInput.github_node_id)}.yaml`;
    await commitFile(fixture.registryDir, sourcePath, `${JSON.stringify({ repo_id: "repo-missing" })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.registerRepository(repositoryInput)).rejects.toMatchObject({
      code: "REGISTRY_CORRUPT",
      details: expect.objectContaining({ expectedRecordId: "repo-missing" }),
    });
  });

  it("fails closed when a Repository source index record path and embedded ID differ", async () => {
    const { catalog, fixture } = await catalogFixture();
    const sourcePath = `repositories/by-source/github/${sourceIndexKey(repositoryInput.github_node_id)}.yaml`;
    await commitFile(
      fixture.registryDir,
      "repositories/repo-wlan.yaml",
      `${JSON.stringify({ id: "repo-other", github_node_id: repositoryInput.github_node_id, slug: repositoryInput.slug })}\n`,
    );
    await commitFile(fixture.registryDir, sourcePath, `${JSON.stringify({ repo_id: "repo-wlan" })}\n`);
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.registerRepository(repositoryInput)).rejects.toMatchObject({
      code: "REGISTRY_CORRUPT",
      details: expect.objectContaining({ expectedRecordId: "repo-wlan" }),
    });
  });

  it("fails closed when a formal Task source index points to another Issue node", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const taskId = "tsk-0181f8f0-0000-7000-8000-000000000001";
    await commitFile(
      fixture.registryDir,
      `tasks/${taskId}.yaml`,
      `${JSON.stringify({
        id: taskId,
        kind: "formal",
        project_id: issueInput.project_id,
        repo_id: issueInput.repo_id,
        aliases: [issueInput.alias],
        issue_node_id: "I_kwDOOther",
        issue_revision: issueInput.issue_revision,
        issue_url: issueInput.issue_url,
      })}\n`,
    );
    await commitFile(
      fixture.registryDir,
      `tasks/by-source/github/${sourceIndexKey(issueInput.issue_node_id)}.yaml`,
      `${JSON.stringify({ task_id: taskId })}\n`,
    );
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.registerFormalTask(issueInput)).rejects.toMatchObject({
      code: "REGISTRY_CORRUPT",
      details: expect.objectContaining({ sourceIndexPath: expect.stringContaining("tasks/by-source/github/") }),
    });
  });

  it("validates repository, formal, and temporary public inputs before existing-index paths", async () => {
    const { catalog } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    await catalog.registerFormalTask(issueInput);

    await expect(catalog.registerRepository({ ...repositoryInput, slug: "" })).rejects.toMatchObject({
      code: "INVALID_REPOSITORY",
    });
    await expect(catalog.registerRepository({ ...repositoryInput, github_node_id: "" })).rejects.toMatchObject({
      code: "INVALID_REPOSITORY",
    });
    await expect(catalog.registerFormalTask({ ...issueInput, issue_revision: "" })).rejects.toMatchObject({
      code: "INVALID_FORMAL_TASK",
    });
    await expect(catalog.registerFormalTask({ ...issueInput, issue_url: "not-a-url" })).rejects.toMatchObject({
      code: "INVALID_FORMAL_TASK",
    });
    await expect(catalog.registerFormalTask({ ...issueInput, alias: "" })).rejects.toMatchObject({
      code: "INVALID_FORMAL_TASK",
    });
    await expect(catalog.registerFormalTask({ ...issueInput, repo_id: "bad" })).rejects.toMatchObject({
      code: "INVALID_FORMAL_TASK",
    });
    await expect(catalog.registerFormalTask({ ...issueInput, issue_node_id: "" })).rejects.toMatchObject({
      code: "INVALID_FORMAL_TASK",
    });
    await expect(catalog.registerTemporaryTask({
      project_id: "bad",
      repo_id: "repo-wlan",
      alias: "",
      goal: "",
      done_conditions: [],
      expected_scope: [],
    })).rejects.toMatchObject({ code: "INVALID_TEMPORARY_TASK" });
  });

  it("rejects an overlong source node ID before any primary record or index mutation", async () => {
    const { catalog, fixture } = await catalogFixture();
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerRepository({
      ...repositoryInput,
      github_node_id: `R_${"x".repeat(200)}`,
    })).rejects.toMatchObject({ code: "INVALID_REPOSITORY" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
    expect((await git(fixture.registryDir, "rev-parse", "origin/main")).trim()).toBe(before);
    expect(await git(fixture.registryDir, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("rejects canonical Repository and formal Task records whose reverse source index is missing", async () => {
    const repositoryCase = await catalogFixture();
    await repositoryCase.catalog.registerRepository(repositoryInput);
    const repositoryIndex = `repositories/by-source/github/${sourceIndexKey(repositoryInput.github_node_id)}.yaml`;
    await git(repositoryCase.fixture.registryDir, "rm", "--", repositoryIndex);
    await git(repositoryCase.fixture.registryDir, "commit", "-m", "Remove Repository source index");
    await git(repositoryCase.fixture.registryDir, "push", "origin", "main");
    const repositoryHead = (await git(repositoryCase.fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(repositoryCase.catalog.registerRepository({
      ...repositoryInput,
      repo_id: "repo-other",
    })).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
    expect((await git(repositoryCase.fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(repositoryHead);

    const taskCase = await catalogFixture();
    await taskCase.catalog.registerRepository(repositoryInput);
    await taskCase.catalog.registerFormalTask(issueInput);
    const taskIndex = `tasks/by-source/github/${sourceIndexKey(issueInput.issue_node_id)}.yaml`;
    await git(taskCase.fixture.registryDir, "rm", "--", taskIndex);
    await git(taskCase.fixture.registryDir, "commit", "-m", "Remove Task source index");
    await git(taskCase.fixture.registryDir, "push", "origin", "main");
    const taskHead = (await git(taskCase.fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(taskCase.catalog.registerFormalTask(issueInput)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
    expect((await git(taskCase.fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(taskHead);
  });

  it("fails closed when promotion reads a Task record whose path and embedded ID differ", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const temp = await catalog.registerTemporaryTask({
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:tmp-20260813-01-fix",
      goal: "fix roaming regression",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/roaming.ts"],
    });
    const otherTaskId = "tsk-0181f8f0-0000-7000-8000-000000000002";
    await commitFile(
      fixture.registryDir,
      `tasks/${temp.id}.yaml`,
      `${JSON.stringify({ ...temp, id: otherTaskId })}\n`,
    );
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.promoteTemporaryTask(temp.id, issueInput)).rejects.toMatchObject({
      code: "REGISTRY_CORRUPT",
      details: expect.objectContaining({ expectedRecordId: temp.id }),
    });
  });

  it("fails closed when restored Task records duplicate a canonical alias", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const first = await catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:first",
      goal: "first", done_conditions: ["first"], expected_scope: ["src/first"],
    });
    const second = await catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:second",
      goal: "second", done_conditions: ["second"], expected_scope: ["src/second"],
    });
    await commitFile(
      fixture.registryDir,
      `tasks/${second.id}.yaml`,
      `${JSON.stringify({ ...second, aliases: [first.aliases[0]] })}\n`,
    );
    await git(fixture.registryDir, "push", "origin", "main");

    await expect(catalog.getTask(first.id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
  });

  it("rejects promotion of a completed temporary Task", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const temp = await catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:promotion-eligibility",
      goal: "eligible only without authority conflict", done_conditions: ["checked"], expected_scope: ["src/control"],
    });
    await commitFile(
      fixture.registryDir,
      `tasks/${temp.id}.yaml`,
      `${JSON.stringify({ ...temp, lifecycle: "completed" })}\n`,
    );
    await git(fixture.registryDir, "push", "origin", "main");
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.promoteTemporaryTask(temp.id, issueInput)).rejects.toMatchObject({ code: "TASK_COMPLETED" });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
  });

  it("lists Repository records sorted by ID for portfolio derivation", async () => {
    const { catalog } = await catalogFixture();
    await expect(catalog.listRepositories()).resolves.toEqual([]);

    await catalog.registerRepository({ ...repositoryInput, allow_public: true });
    await catalog.registerRepository({ repo_id: "repo-alpha", github_node_id: "R_alpha", slug: "jhw7500/alpha" });

    const listed = await catalog.listRepositories();
    expect(listed.map((repository) => repository.id)).toEqual(["repo-alpha", "repo-wlan"]);
    expect(listed[1]).toMatchObject({ slug: "jhw7500/wlan", allow_public: true });
    expect(listed[0]?.allow_public).toBeUndefined();
  });

  it("persists the public opt-in on the record and drops it on re-register without the flag", async () => {
    const { catalog } = await catalogFixture();

    await catalog.registerRepository({ ...repositoryInput, allow_public: true });
    await expect(catalog.getRepository("repo-wlan")).resolves.toMatchObject({ allow_public: true });

    const second = await catalog.registerRepository(repositoryInput);
    expect(second.created).toBe(false);
    const cleared = await catalog.getRepository("repo-wlan");
    expect(cleared.allow_public).toBeUndefined();
  });

  it("commits the Registry when re-registration only toggles the public opt-in", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository({ ...repositoryInput, allow_public: true });
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    const cleared = await catalog.registerRepository(repositoryInput);
    expect(cleared.created).toBe(false);
    const after = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    expect(after).not.toBe(before);

    const idempotent = await catalog.registerRepository(repositoryInput);
    expect(idempotent.created).toBe(false);
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(after);
  });

  it("applies a rename and a public opt-in change as one Registry commit", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository({ ...repositoryInput, allow_public: true });
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    const combined = await catalog.registerRepository({ ...repositoryInput, slug: "jhw7500/wlan-renamed" });
    expect(combined.created).toBe(false);
    expect(combined.repository.slug).toBe("jhw7500/wlan-renamed");
    expect(combined.repository.allow_public).toBeUndefined();

    const record = await catalog.getRepository("repo-wlan");
    expect(record.slug).toBe("jhw7500/wlan-renamed");
    expect(record.allow_public).toBeUndefined();
    const after = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    expect(after).not.toBe(before);
    expect((await git(fixture.registryDir, "rev-parse", "HEAD~1")).trim()).toBe(before);
  });

  it("fails closed instead of toggling the opt-in when the record has no source index", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository({ ...repositoryInput, allow_public: true });
    const sourcePath = `repositories/by-source/github/${sourceIndexKey(repositoryInput.github_node_id)}.yaml`;
    await git(fixture.registryDir, "rm", "--quiet", "--", sourcePath);
    await git(fixture.registryDir, "commit", "-m", `Remove ${sourcePath}`);
    await git(fixture.registryDir, "push", "origin", "main");
    const before = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerRepository(repositoryInput)).rejects.toMatchObject({
      code: "REGISTRY_CORRUPT",
      details: expect.objectContaining({ repo_id: "repo-wlan" }),
    });
    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(before);
  });
});

describe("Catalog Task contracts and one-level child topology", () => {
  const repositoryGrant = {
    capability: "repo.modify" as const,
    resource: { kind: "repository" as const, id: "repo-wlan" },
    coordination: "exclusive" as const,
  };
  const notionGrant = {
    capability: "notion.mutate" as const,
    resource: { kind: "notion_database" as const, id: "projects" as const },
    coordination: "shared" as const,
  };
  const contractIntent = { grants: [repositoryGrant], dependencies: [] };

  async function registerParent(catalog: Catalog) {
    await catalog.registerRepository(repositoryInput);
    return (await catalog.registerFormalTask({
      ...issueInput,
      ...contractIntent,
      task_role: "parent",
    })).task;
  }

  it("requires explicit contract intent and stores new formal and temporary Tasks as standalone", async () => {
    const { catalog } = await catalogFixture(undefined, false);
    await catalog.registerRepository(repositoryInput);

    await expect(catalog.registerFormalTask(issueInput)).rejects.toMatchObject({ code: "TASK_CONTRACT_REQUIRED" });
    await expect(catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:no-contract",
      goal: "missing contract", done_conditions: ["rejected"], expected_scope: ["src/control"],
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_REQUIRED" });

    const formal = (await catalog.registerFormalTask({ ...issueInput, ...contractIntent })).task;
    const temporary = await catalog.registerTemporaryTask({
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:contracted",
      goal: "bounded work", done_conditions: ["done"], expected_scope: ["src/control"],
      ...contractIntent,
    });

    expect(formal).toMatchObject({ task_role: "standalone", work_contract: { version: 1, task_id: formal.id, ...contractIntent } });
    expect(temporary).toMatchObject({ task_role: "standalone", work_contract: { version: 1, task_id: temporary.id, ...contractIntent } });
  });

  it("creates a child from a formal parent without a source index or inherited grants", async () => {
    const { catalog, fixture } = await catalogFixture(undefined, false);
    const parent = await registerParent(catalog);
    const child = await catalog.registerChildTask({
      parent_task_id: parent.id,
      alias: "wlan:child-contract-tests",
      required_for_parent: true,
      goal: "implement contract tests",
      done_conditions: ["tests pass"],
      grants: [notionGrant],
      dependencies: [{ task_id: parent.id, relation: "observes" }],
    });

    expect(child).toEqual({
      id: child.id,
      kind: "child",
      parent_task_id: parent.id,
      required_for_parent: true,
      project_id: parent.project_id,
      repo_id: parent.repo_id,
      aliases: ["wlan:child-contract-tests"],
      goal: "implement contract tests",
      done_conditions: ["tests pass"],
      lifecycle: "active",
      work_contract: {
        version: 1,
        task_id: child.id,
        grants: [notionGrant],
        dependencies: [{ task_id: parent.id, relation: "observes" }],
      },
    });
    expect(child.work_contract.grants).not.toContainEqual(repositoryGrant);
    const issueSourceIndex = JSON.parse(await readFile(join(
      fixture.registryDir,
      "tasks/by-source/github",
      `${sourceIndexKey(parent.issue_node_id)}.yaml`,
    ), "utf8"));
    expect(issueSourceIndex).toEqual({ task_id: parent.id });
    await expect(catalog.getTask(issueSourceIndex.task_id)).resolves.toEqual(parent);
    expect((await catalog.listChildren(parent.id)).map((task) => task.id)).toEqual([child.id]);
    await expect(catalog.getTask(child.id)).resolves.toEqual(child);
    await expect(catalog.configureInactiveTask({
      task_id: child.id,
      task_role: "standalone",
      work_contract: child.work_contract,
    })).rejects.toMatchObject({ code: "TASK_CHILD_ROLE_IMMUTABLE" });
  });

  it.each(["active", "completed"] as const)(
    "rejects parent demotion while a %s child still references it without changing Registry authority",
    async (lifecycle) => {
      const { catalog, fixture } = await catalogFixture(undefined, false);
      const parent = await registerParent(catalog);
      const child = await catalog.registerChildTask({
        parent_task_id: parent.id,
        alias: `wlan:${lifecycle}-demotion-child`,
        required_for_parent: true,
        goal: "keep the formal parent topology valid",
        done_conditions: ["parent role remains parent"],
        grants: [notionGrant],
        dependencies: [],
      });
      if (lifecycle === "completed") {
        await commitFile(
          fixture.registryDir,
          `tasks/${child.id}.yaml`,
          `${JSON.stringify({ ...child, lifecycle })}\n`,
        );
        await git(fixture.registryDir, "push", "origin", "main");
      }
      const taskPath = join(fixture.registryDir, "tasks", `${parent.id}.yaml`);
      const sourcePath = join(
        fixture.registryDir,
        "tasks/by-source/github",
        `${sourceIndexKey(parent.issue_node_id)}.yaml`,
      );
      const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
      const beforeTask = await readFile(taskPath, "utf8");
      const beforeSource = await readFile(sourcePath, "utf8");

      await expect(catalog.configureInactiveTask({
        task_id: parent.id,
        task_role: "standalone",
        work_contract: { version: 1, task_id: parent.id, grants: [notionGrant], dependencies: [] },
      })).rejects.toMatchObject({ code: "PARENT_ROLE_DEMOTION_BLOCKED" });

      expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
      expect(await readFile(taskPath, "utf8")).toBe(beforeTask);
      expect(await readFile(sourcePath, "utf8")).toBe(beforeSource);
      expect(JSON.parse(beforeSource)).toEqual({ task_id: parent.id });
      const config = configFor(fixture.registryDir);
      const freshCatalog = new Catalog(config, isolatedRegistryGit(config, new ProcessRunner()));
      await expect(freshCatalog.getTask(parent.id)).resolves.toMatchObject({ task_role: "parent" });
      await expect(freshCatalog.getTask(child.id)).resolves.toMatchObject({ parent_task_id: parent.id, lifecycle });
    },
  );

  it("still permits parent contract replacement and standalone-to-parent promotion", async () => {
    const { catalog } = await catalogFixture(undefined, false);
    const parent = await registerParent(catalog);
    await catalog.registerChildTask({
      parent_task_id: parent.id,
      alias: "wlan:replacement-child",
      required_for_parent: true,
      goal: "keep topology while replacing the parent contract",
      done_conditions: ["replacement succeeds"],
      grants: [],
      dependencies: [],
    });

    await expect(catalog.configureInactiveTask({
      task_id: parent.id,
      task_role: "parent",
      work_contract: { version: 1, task_id: parent.id, grants: [notionGrant], dependencies: [] },
    })).resolves.toMatchObject({ task_role: "parent", work_contract: { grants: [notionGrant] } });

    const standalone = (await catalog.registerFormalTask({
      ...issueInput,
      issue_node_id: "I_kwDOSecond",
      issue_url: "https://github.com/jhw7500/wlan/issues/2",
      alias: "jhw7500/wlan#2",
      ...contractIntent,
    })).task;
    await expect(catalog.configureInactiveTask({
      task_id: standalone.id,
      task_role: "parent",
      work_contract: standalone.work_contract!,
    })).resolves.toMatchObject({ task_role: "parent" });
  });

  it("rejects children of children and unknown or self dependencies", async () => {
    const { catalog } = await catalogFixture(undefined, false);
    const parent = await registerParent(catalog);
    const child = await catalog.registerChildTask({
      parent_task_id: parent.id, alias: "wlan:first-child", required_for_parent: true,
      goal: "first child", done_conditions: ["done"], grants: [], dependencies: [],
    });

    await expect(catalog.registerChildTask({
      parent_task_id: child.id, alias: "wlan:grandchild", required_for_parent: true,
      goal: "too deep", done_conditions: ["rejected"], grants: [], dependencies: [],
    })).rejects.toMatchObject({ code: "TASK_CHILD_DEPTH_EXCEEDED" });
    await expect(catalog.registerChildTask({
      parent_task_id: parent.id, alias: "wlan:unknown-dependency", required_for_parent: true,
      goal: "unknown dependency", done_conditions: ["rejected"], grants: [],
      dependencies: [{ task_id: "tsk-0181f8f0-0000-7000-8000-000000000002", relation: "blocked_by" }],
    })).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  });

  it("configures a legacy inactive Task while preserving source fields and refuses active Claims", async () => {
    const { catalog, fixture } = await catalogFixture(undefined, false);
    const parent = await registerParent(catalog);
    const legacy = { ...parent } as Record<string, unknown>;
    delete legacy.task_role;
    delete legacy.work_contract;
    await commitFile(fixture.registryDir, `tasks/${parent.id}.yaml`, `${JSON.stringify(legacy)}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    const sourcePath = `tasks/by-source/github/${sourceIndexKey(issueInput.issue_node_id)}.yaml`;
    const sourceIndexBefore = await readFile(join(fixture.registryDir, sourcePath), "utf8");

    await expect(catalog.getTask(parent.id)).resolves.toEqual(legacy);
    const configured = await catalog.configureInactiveTask({
      task_id: parent.id,
      task_role: "parent",
      work_contract: { version: 1, task_id: parent.id, ...contractIntent },
    });
    expect(configured).toEqual({ ...legacy, task_role: "parent", work_contract: { version: 1, task_id: parent.id, ...contractIntent } });
    expect(await readFile(join(fixture.registryDir, sourcePath), "utf8")).toBe(sourceIndexBefore);

    const legacyTemporaryId = "tsk-0181f8f0-0000-7000-8000-000000000005";
    const legacyTemporary = {
      id: legacyTemporaryId,
      kind: "temporary",
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      aliases: ["wlan:legacy-temporary"],
      goal: "preserve legacy temporary work",
      done_conditions: ["configured"],
      expected_scope: ["src/legacy"],
      lifecycle: "handoff",
    };
    await commitFile(fixture.registryDir, `tasks/${legacyTemporaryId}.yaml`, `${JSON.stringify(legacyTemporary)}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    await expect(catalog.getTask(legacyTemporaryId)).resolves.toEqual(legacyTemporary);
    await expect(catalog.configureInactiveTask({
      task_id: legacyTemporaryId,
      task_role: "standalone",
      work_contract: { version: 1, task_id: legacyTemporaryId, grants: [], dependencies: [] },
    })).resolves.toEqual({
      ...legacyTemporary,
      task_role: "standalone",
      work_contract: { version: 1, task_id: legacyTemporaryId, grants: [], dependencies: [] },
    });
    await expect(catalog.configureInactiveTask({
      task_id: legacyTemporaryId,
      task_role: "parent",
      work_contract: { version: 1, task_id: legacyTemporaryId, grants: [], dependencies: [] },
    })).rejects.toMatchObject({ code: "TASK_PARENT_FORMAL_REQUIRED" });

    await commitFile(fixture.registryDir, `claims/active/${parent.id}.yaml`, "{}\n");
    await git(fixture.registryDir, "push", "origin", "main");
    await expect(catalog.configureInactiveTask({
      task_id: parent.id,
      task_role: "standalone",
      work_contract: { version: 1, task_id: parent.id, grants: [], dependencies: [] },
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_ACTIVE" });
  });

  it("preserves TASK_CONTRACT_REQUIRED before an active formal source revision refresh", async () => {
    const { catalog, fixture } = await catalogFixture(undefined, false);
    const parent = await registerParent(catalog);
    const legacy = { ...parent } as Record<string, unknown>;
    delete legacy.task_role;
    delete legacy.work_contract;
    const taskPath = `tasks/${parent.id}.yaml`;
    await commitFile(fixture.registryDir, taskPath, `${JSON.stringify(legacy)}\n`);
    await git(fixture.registryDir, "push", "origin", "main");
    await commitFile(fixture.registryDir, `claims/active/${parent.id}.yaml`, "{}\n");
    await git(fixture.registryDir, "push", "origin", "main");
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const beforeBytes = await readFile(join(fixture.registryDir, taskPath), "utf8");

    await expect(catalog.registerFormalTask(issueInput)).resolves.toMatchObject({
      task: legacy,
      created: false,
    });
    await expect(catalog.registerFormalTask({
      ...issueInput,
      task_role: "parent",
      ...contractIntent,
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_MISMATCH" });

    await expect(catalog.registerFormalTask({
      ...issueInput,
      issue_revision: "2026-08-14T00:00:00Z",
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_REQUIRED" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    expect(await readFile(join(fixture.registryDir, taskPath), "utf8")).toBe(beforeBytes);
  });

  it("rejects explicit formal source contract drift before source refresh or Claim acquisition", async () => {
    const { catalog, fixture } = await catalogFixture(undefined, false);
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask({
      ...issueInput,
      task_role: "parent",
      ...contractIntent,
    })).task;
    const taskPath = join(fixture.registryDir, "tasks", `${formal.id}.yaml`);
    const sourcePath = join(
      fixture.registryDir,
      "tasks/by-source/github",
      `${sourceIndexKey(formal.issue_node_id)}.yaml`,
    );
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const beforeTask = await readFile(taskPath, "utf8");
    const beforeSource = await readFile(sourcePath, "utf8");

    await expect(catalog.registerFormalTask({
      ...issueInput,
      issue_revision: "2026-08-14T00:00:00Z",
      task_role: "standalone",
      grants: [repositoryGrant, notionGrant],
      dependencies: [],
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_MISMATCH" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    expect(await readFile(taskPath, "utf8")).toBe(beforeTask);
    expect(await readFile(sourcePath, "utf8")).toBe(beforeSource);
    expect(await readdir(join(fixture.registryDir, "claims", "active")).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return [];
      throw cause;
    })).toEqual([]);
  });

  it("rejects explicit temporary alias contract drift without changing Task bytes or Registry HEAD", async () => {
    const { catalog, fixture } = await catalogFixture(undefined, false);
    await catalog.registerRepository(repositoryInput);
    const input = {
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:contract-reuse",
      goal: "reuse only the stored semantic contract",
      done_conditions: ["contract matches"],
      expected_scope: ["src/control"],
    };
    const temporary = await catalog.registerTemporaryTask({ ...input, ...contractIntent });
    const taskPath = join(fixture.registryDir, "tasks", `${temporary.id}.yaml`);
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();
    const beforeTask = await readFile(taskPath, "utf8");

    await expect(catalog.registerTemporaryTask({
      ...input,
      grants: [{ ...repositoryGrant, coordination: "shared" }],
      dependencies: [],
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_MISMATCH" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    expect(await readFile(taskPath, "utf8")).toBe(beforeTask);
    expect(await readdir(join(fixture.registryDir, "claims", "active")).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return [];
      throw cause;
    })).toEqual([]);
  });

  it("accepts explicit source reuse when differently ordered contract intent normalizes identically", async () => {
    const { catalog } = await catalogFixture(undefined, false);
    await catalog.registerRepository(repositoryInput);
    const grants = [repositoryGrant, notionGrant];
    const formal = (await catalog.registerFormalTask({
      ...issueInput,
      task_role: "parent",
      grants,
      dependencies: [],
    })).task;
    const temporaryInput = {
      project_id: "prj-wlan",
      repo_id: "repo-wlan",
      alias: "wlan:normalized-reuse",
      goal: "accept normalized equality",
      done_conditions: ["reuse succeeds"],
      expected_scope: ["src/control"],
    };
    const temporary = await catalog.registerTemporaryTask({
      ...temporaryInput,
      grants,
      dependencies: [],
    });

    await expect(catalog.registerFormalTask({
      ...issueInput,
      issue_revision: "2026-08-14T00:00:00Z",
      task_role: "parent",
      grants: [...grants].reverse(),
      dependencies: [],
    })).resolves.toMatchObject({
      created: false,
      task: { id: formal.id, issue_revision: "2026-08-14T00:00:00Z" },
    });
    await expect(catalog.registerTemporaryTask({
      ...temporaryInput,
      grants: [...grants].reverse(),
      dependencies: [],
    })).resolves.toEqual(temporary);
  });

  it("rejects partial explicit contract intent on existing source reuse", async () => {
    const { catalog, fixture } = await catalogFixture(undefined, false);
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask({ ...issueInput, ...contractIntent })).task;
    const temporaryInput = {
      project_id: "prj-wlan", repo_id: "repo-wlan", alias: "wlan:partial-contract",
      goal: "reject half an intent", done_conditions: ["rejected"], expected_scope: ["src/control"],
    };
    const temporary = await catalog.registerTemporaryTask({ ...temporaryInput, ...contractIntent });
    const beforeHead = (await git(fixture.registryDir, "rev-parse", "HEAD")).trim();

    await expect(catalog.registerFormalTask({
      ...issueInput,
      task_role: "standalone",
      grants: contractIntent.grants,
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_MISMATCH" });
    await expect(catalog.registerTemporaryTask({
      ...temporaryInput,
      dependencies: [],
    })).rejects.toMatchObject({ code: "TASK_CONTRACT_MISMATCH" });

    expect((await git(fixture.registryDir, "rev-parse", "HEAD")).trim()).toBe(beforeHead);
    await expect(catalog.getTask(formal.id)).resolves.toEqual(formal);
    await expect(catalog.getTask(temporary.id)).resolves.toEqual(temporary);
  });
});

describe("Catalog at Registry scale", () => {
  it("asks Git for each distinct record once while listing active Claims", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    const temporary = await catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: "wlan:scale-seed",
      goal: "seed a Registry at production scale",
      done_conditions: ["audit stays bounded"],
      expected_scope: ["src/control"],
    });

    // 950 formal Tasks with their source indexes and 200 temporary ones, on top
    // of the two registered above: 1,152 Tasks and 951 indexes in one commit.
    const generated = new Map<string, string>();
    const taskId = (n: number) => `tsk-00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
    for (let n = 1; n <= 1_150; n += 1) {
      const id = taskId(n);
      if (n <= 950) {
        const nodeId = `I_kwDOScale${n}`;
        generated.set(`tasks/${id}.yaml`, `${JSON.stringify({
          ...formal,
          id,
          issue_node_id: nodeId,
          issue_url: `https://github.com/jhw7500/wlan/issues/${n + 1}`,
          aliases: [`jhw7500/wlan#${n + 1}`],
          // A contract names the one Task it belongs to; the clones go without.
          work_contract: undefined,
        }, null, 2)}\n`);
        generated.set(`tasks/by-source/github/${sourceIndexKey(nodeId)}.yaml`, `${JSON.stringify({ task_id: id }, null, 2)}\n`);
      } else {
        generated.set(`tasks/${id}.yaml`, `${JSON.stringify({
          ...temporary,
          id,
          aliases: [`wlan:scale-${n}`],
          work_contract: undefined,
        }, null, 2)}\n`);
      }
    }
    for (const [path, content] of generated) await writeFile(join(fixture.registryDir, path), content, "utf8");
    await git(fixture.registryDir, "add", "--", "tasks");
    await git(fixture.registryDir, "commit", "-m", "Registry at scale");
    await git(fixture.registryDir, "push", "origin", "main");

    // Generated blobs are answered from their own bytes, looked up by the
    // object name Git committed them under, so the test counts reads without
    // paying for two thousand cat-file spawns. Anything else asks real Git.
    const blobs = new Map<string, Buffer>();
    for (const row of (await git(fixture.registryDir, "ls-tree", "-r", "-z", "HEAD", "--", "tasks")).split("\0")) {
      const content = generated.get(row.slice(row.indexOf("\t") + 1));
      if (content !== undefined) blobs.set(row.split(" ")[2] as string, Buffer.from(content, "utf8"));
    }
    expect(blobs.size).toBe(generated.size);
    const calls: string[][] = [];
    const batched: string[] = [];
    const runner = new ProcessRunner();
    const counting: ProcessRunnerLike = {
      run: async (command, args, options) => {
        calls.push(args);
        return runner.run(command, args, options);
      },
      runRaw: async (command, args, options, maximumBytes) => {
        calls.push(args);
        if (args[0] === "cat-file" && args[1] === "--batch") {
          batched.push(...(options?.input?.toString("utf8").split("\n").filter(Boolean) ?? []));
        }
        const held = args[0] === "cat-file" && args[1] === "blob" ? blobs.get(args[2] as string) : undefined;
        return held ?? runner.runRaw(command, args, options, maximumBytes);
      },
    };
    const config = configFor(fixture.registryDir);
    const registry = isolatedRegistryGit(config, counting);
    const scaled = new Catalog(config, registry);
    const recordReads = vi.spyOn(scaled.records, "readOptionalJson");

    // What listing active Claims does: one full Task lookup per active Claim.
    const claimed = [taskId(1), taskId(1_150)];
    for (const id of claimed) await expect(scaled.getTask(id)).resolves.toMatchObject({ id });

    // One batch asks Git for each record at most once and no record is read one
    // blob at a time. The audit reads every record, so with no single-blob read
    // the batch plus blobs this process already remembered served all of them.
    const blobReads = calls.filter((args) => args[0] === "cat-file");
    expect(blobReads.filter((args) => args[1] === "blob")).toHaveLength(0);
    expect(blobReads.filter((args) => args[1] === "--batch")).toHaveLength(1);
    expect(batched).toHaveLength(new Set(batched).size);
    // Everything else is a fixed number of tree listings and HEAD lookups per
    // audit, independent of how many records the Registry holds.
    expect(calls.length).toBeLessThanOrEqual(blobReads.length + 8 * claimed.length);

    // Outside a view each lookup reads every Task and index record again.
    const outsideView = recordReads.mock.calls.length;
    expect(outsideView).toBeGreaterThanOrEqual(claimed.length * generated.size);

    // One Guard decision reads inside one committed view, opened the way
    // ClaimService.withCommittedView opens it. The audit runs once there, so
    // twice as many active Claims add only their own records.
    recordReads.mockClear();
    const manyClaimed = [taskId(1), taskId(2), taskId(1_149), taskId(1_150)];
    await registry.withCommittedTree(["tasks", "repositories", "claims/active"], () =>
      scaled.withTaskAuditView(async () => {
        for (const id of manyClaimed) await expect(scaled.getTask(id)).resolves.toMatchObject({ id });
      }));
    const insideView = recordReads.mock.calls.length;
    expect(insideView).toBeGreaterThanOrEqual(generated.size);
    expect(insideView).toBeLessThanOrEqual(outsideView / claimed.length + manyClaimed.length);
  }, 120_000);

  const seededTaskId = (n: number) => `tsk-00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

  /** Commits formal Tasks `from`..`to` with their source indexes in one commit. */
  async function seedFormalTasks(fixture: RegistryFixture, formal: FormalTask, from: number, to: number): Promise<void> {
    for (let n = from; n <= to; n += 1) {
      const id = seededTaskId(n);
      // Unique to this fixture: a blob an earlier test left remembered would skip a read here.
      const nodeId = `I_kwDOSeeded${n}_${formal.id}`;
      await writeFile(join(fixture.registryDir, `tasks/${id}.yaml`), `${JSON.stringify({
        ...formal,
        id,
        issue_node_id: nodeId,
        issue_url: `https://github.com/jhw7500/wlan/issues/${n + 100}`,
        aliases: [`jhw7500/wlan#${n + 100}`],
        // A contract names the one Task it belongs to; the clones go without.
        work_contract: undefined,
      }, null, 2)}\n`, "utf8");
      await writeFile(
        join(fixture.registryDir, `tasks/by-source/github/${sourceIndexKey(nodeId)}.yaml`),
        `${JSON.stringify({ task_id: id }, null, 2)}\n`,
        "utf8",
      );
    }
    await git(fixture.registryDir, "add", "--", "tasks");
    await git(fixture.registryDir, "commit", "-m", `Seed Tasks ${from} to ${to}`);
    await git(fixture.registryDir, "push", "origin", "main");
  }

  it.each<[string, (catalog: Catalog, round: number) => Promise<unknown>]>([
    ["a Task read inside a pinned Repository view", (catalog) =>
      catalog.withPinnedRepositoryByGitHubNode(repositoryInput.github_node_id, () => catalog.getTask(seededTaskId(1)))],
    ["a Task read inside a read-only pinned Repository view", (catalog) =>
      catalog.withPinnedRepositoryByGitHubNodeReadOnly(repositoryInput.github_node_id, () => catalog.getTask(seededTaskId(1)))],
    ["registering a new formal Task", (catalog, round) =>
      catalog.registerFormalTask({
        ...emptyTaskContractIntent(),
        ...issueInput,
        issue_node_id: `I_kwDONew${round}`,
        issue_url: `https://github.com/jhw7500/wlan/issues/${9_000 + round}`,
        alias: `jhw7500/wlan#${9_000 + round}`,
      })],
    ["registering an existing formal Task again", (catalog) =>
      catalog.registerFormalTask({ ...emptyTaskContractIntent(), ...issueInput })],
    ["registering a new temporary Task", (catalog, round) =>
      catalog.registerTemporaryTask({
        ...emptyTaskContractIntent(),
        project_id: issueInput.project_id,
        repo_id: issueInput.repo_id,
        alias: `wlan:seeded-${round}`,
        goal: "look the alias up among many Tasks",
        done_conditions: ["bounded"],
        expected_scope: ["src/control"],
      })],
  ])("starts no more git processes for %s when the Registry holds more Tasks", async (_label, work) => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    const config = configFor(fixture.registryDir);
    const runner = new ProcessRunner();

    const processes: number[] = [];
    for (const [round, [from, to]] of ([[1, 5], [6, 45]] as const).entries()) {
      await seedFormalTasks(fixture, formal, from, to);
      let started = 0;
      const counting: ProcessRunnerLike = {
        run: async (command, args, options) => {
          started += 1;
          return runner.run(command, args, options);
        },
        runRaw: async (command, args, options, maximumBytes) => {
          started += 1;
          return runner.runRaw(command, args, options, maximumBytes);
        },
      };
      await work(new Catalog(config, isolatedRegistryGit(config, counting)), round);
      processes.push(started);
    }

    expect(processes[0]).toBeGreaterThan(0);
    expect(processes[1]).toBe(processes[0]);
  }, 60_000);

  it("still compares every Task with the checkout inside a pinned Repository view", async () => {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const formal = (await catalog.registerFormalTask(issueInput)).task;
    await seedFormalTasks(fixture, formal, 1, 2);
    const other = join(fixture.registryDir, `tasks/${seededTaskId(2)}.yaml`);

    await expect(catalog.withPinnedRepositoryByGitHubNode(repositoryInput.github_node_id, async () => {
      await expect(catalog.getTask(seededTaskId(1))).resolves.toMatchObject({ id: seededTaskId(1) });
      await writeFile(other, `${await readFile(other, "utf8")} `, "utf8");
      return catalog.getTask(seededTaskId(1));
    })).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
  });
});

describe("one Task audit", () => {
  const taskPath = (id: string) => `tasks/${id}.yaml`;

  /** Two formal Tasks, a child and a temporary one, read through a fresh Catalog. */
  async function auditedRegistry() {
    const { catalog, fixture } = await catalogFixture();
    await catalog.registerRepository(repositoryInput);
    const parent = (await catalog.registerFormalTask({ ...issueInput, task_role: "parent" })).task;
    const formal = (await catalog.registerFormalTask({
      ...issueInput,
      issue_node_id: "I_kwDOAuditSecond",
      issue_url: "https://github.com/jhw7500/wlan/issues/4242",
      alias: "jhw7500/wlan#4242",
    })).task;
    const temporary = await catalog.registerTemporaryTask({
      project_id: issueInput.project_id,
      repo_id: issueInput.repo_id,
      alias: "wlan:audit-reads",
      goal: "stay readable while another record is damaged",
      done_conditions: ["read"],
      expected_scope: ["src/control"],
    });
    const config = configFor(fixture.registryDir);
    const fresh = new Catalog(config, isolatedRegistryGit(config, new ProcessRunner()));
    const roots: FileHandle[] = [];
    const store = fresh.records as unknown as { openRoot(): Promise<FileHandle> };
    const openRoot = store.openRoot.bind(store);
    vi.spyOn(store, "openRoot").mockImplementation(async () => {
      const root = await openRoot();
      roots.push(root);
      return root;
    });
    return { fixture, fresh, parent, formal, temporary, roots, reads: vi.spyOn(fresh.records, "readOptionalJson") };
  }

  it("reads each record once and walks to the Registry root a fixed number of times", async () => {
    const { fresh, temporary, roots, reads } = await auditedRegistry();

    await expect(fresh.getTask(temporary.id)).resolves.toEqual(temporary);

    // The Task that was asked for is read again after the audit; every other record is read once.
    const paths = reads.mock.calls.map(([path]) => path);
    expect(paths.filter((path) => path === taskPath(temporary.id))).toHaveLength(2);
    const others = paths.filter((path) => path !== taskPath(temporary.id));
    expect(others).toHaveLength(new Set(others).size);
    expect(others).toEqual(expect.arrayContaining(["repositories/repo-wlan.yaml"]));
    // One walk for the audit, one to check its directories at the end, one for the Task that was asked for.
    expect(roots).toHaveLength(3);
    expect(roots.map((root) => root.fd)).toEqual([-1, -1, -1]);
  });

  it("reads the requested Task again after the audit of the open view", async () => {
    const { fixture, fresh, temporary } = await auditedRegistry();
    const path = join(fixture.registryDir, taskPath(temporary.id));

    await fresh.withTaskAuditView(async () => {
      await expect(fresh.getTask(temporary.id)).resolves.toEqual(temporary);
      await writeFile(path, `${await readFile(path, "utf8")} `, "utf8");
      await expect(fresh.getTask(temporary.id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
    });
  });

  it.each<[string, (registryDir: string, victim: string) => Promise<void>]>([
    ["edited", async (dir, victim) => writeFile(join(dir, victim), `${await readFile(join(dir, victim), "utf8")} `, "utf8")],
    ["deleted", async (dir, victim) => unlink(join(dir, victim))],
    ["a symbolic link", async (dir, victim) => {
      await rename(join(dir, victim), join(dir, "..", "moved-record"));
      await symlink(join(dir, "..", "moved-record"), join(dir, victim));
    }],
    ["linked twice", async (dir, victim) => link(join(dir, victim), join(dir, "..", "second-link"))],
  ])("refuses an unrelated read when another record is %s", async (_label, damage) => {
    const { fixture, fresh, formal, temporary, roots } = await auditedRegistry();
    const index = `tasks/by-source/github/${sourceIndexKey(formal.issue_node_id)}.yaml`;

    for (const victim of [taskPath(formal.id), index, "repositories/repo-wlan.yaml"]) {
      const kept = join(fixture.registryDir, "..", "kept-registry");
      await cp(fixture.registryDir, kept, { recursive: true });
      await damage(fixture.registryDir, victim);
      await expect(fresh.getTask(temporary.id), victim).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
      await rename(fixture.registryDir, join(fixture.registryDir, "..", `damaged-${victim.replaceAll("/", "-")}`));
      await rename(kept, fixture.registryDir);
      for (const leftover of ["moved-record", "second-link"]) {
        await unlink(join(fixture.registryDir, "..", leftover)).catch(() => undefined);
      }
    }
    // A refused audit leaves no directory open.
    expect(roots.every((root) => root.fd === -1)).toBe(true);
    await expect(fresh.getTask(temporary.id)).resolves.toEqual(temporary);
  });

  it.each(["tasks", "tasks/by-source/github", "repositories", "."])(
    "refuses the audit when %s is replaced by a changed copy after its first read",
    async (directory) => {
      const { fixture, fresh, parent, formal, temporary, roots, reads } = await auditedRegistry();
      const target = join(fixture.registryDir, directory);
      const indexes = [parent, formal].map((task) => `tasks/by-source/github/${sourceIndexKey(task.issue_node_id)}.yaml`);
      const readRecord = (Object.getPrototypeOf(fresh.records) as typeof fresh.records).readOptionalJson;
      let changed: string | undefined;
      reads.mockImplementation(async (...args) => {
        const value = await readRecord.apply(fresh.records, args);
        const [path] = args;
        if (changed || !(directory === "." || path.slice(0, path.lastIndexOf("/")) === directory)) return value;
        // A record of that directory that is still to be read: the audit must not go on with the directory it opened first.
        changed = directory === "repositories" ? path
          : directory === "tasks/by-source/github" ? indexes.find((index) => index !== path) as string
          : [parent, formal].map((task) => taskPath(task.id)).find((record) => record !== path) as string;
        await cp(target, `${target}.copy`, { recursive: true });
        await rename(target, join(fixture.registryDir, "..", "replaced-directory"));
        await rename(`${target}.copy`, target);
        await writeFile(join(fixture.registryDir, changed), "{}\n", "utf8");
        return value;
      });

      await expect(fresh.getTask(temporary.id)).rejects.toMatchObject({ code: "REGISTRY_CORRUPT" });
      expect(changed).toBeDefined();
      expect(roots.every((root) => root.fd === -1)).toBe(true);
    },
  );
});
