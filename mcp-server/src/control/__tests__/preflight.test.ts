import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ControlConfig } from "../config.js";
import { ControlError } from "../errors.js";
import { PreflightService, type PreflightProjectPort, type PreflightRunner } from "../preflight.js";
import { createProductionMutationLock, type MutationLockPort } from "../process.js";
import { createSensitiveDataPolicy, type SensitiveDataPolicy } from "../sensitive-data.js";
import { isolatedRegistryGit } from "./helpers.js";

const PREFLIGHT_ISSUE = {
  node_id: "I_fixture",
  number: 9,
  html_url: "https://github.com/owner/registry/issues/9",
  title: "trial",
  body: "unchanged",
  labels: [{ name: "trial", color: "ededed" }],
};

function config(): ControlConfig {
  return {
    registryDir: "/srv/registry",
    registryRemote: "origin",
    registryBranch: "main",
    worktreeRoot: "/srv/worktrees",
    buildHost: "build-host",
    githubOwner: "owner",
    projectNumber: 7,
    registryRepository: "owner/registry",
    preflightProjectItemId: "PVTI_trial",
    preflightRegistryIssueNumber: 9,
    stateDir: "/srv/state",
    guardMode: "enforce",
  };
}

class QueuedRunner implements PreflightRunner {
  readonly ghCalls: Array<{ args: string[]; credential: "project" | "repo" }> = [];
  readonly calls: Array<{ command: string; args: string[]; cwd?: string; sharedSshDirectory?: string }> = [];
  private readonly ghResponses: Array<{ stdout: string }> = [];

  enqueueGh(...responses: Array<{ stdout: string }>): void {
    this.ghResponses.push(...responses);
  }

  async runGh(args: string[], credential: "project" | "repo") {
    this.ghCalls.push({ args, credential });
    const response = this.ghResponses.shift();
    if (!response) throw new Error("Queued preflight gh response exhausted");
    return { command: "gh", args, stdout: response.stdout, stderr: "", exitCode: 0 as const };
  }

  async run(command: string, args: string[], options?: { cwd?: string; sharedSshDirectory?: string }) {
    this.calls.push({ command, args, cwd: options?.cwd, sharedSshDirectory: options?.sharedSshDirectory });
    return { command, args, stdout: "", stderr: "", exitCode: 0 as const };
  }
}

function projectPort(overrides: Partial<PreflightProjectPort> = {}): PreflightProjectPort {
  let lastReviewed: string | undefined = "2026-08-12";
  return {
    verifyFields: async () => undefined,
    verifyPreflightItem: async () => undefined,
    readLastReviewed: async () => lastReviewed,
    writeLastReviewed: async (_itemId, date) => { lastReviewed = date; },
    clearLastReviewed: async () => { lastReviewed = undefined; },
    ...overrides,
  };
}

const openLock: MutationLockPort = { run: async (callback) => callback() };

/** Lets one section run at a time, like the real lock, and tells each step which section it runs in. */
function trackedLock() {
  const section = new AsyncLocalStorage<number>();
  const contexts: unknown[] = [];
  let last: Promise<unknown> = Promise.resolve();
  const registryLock: MutationLockPort = {
    run: (callback, context) => {
      const number = contexts.push(context);
      const result = last.then(() => section.run(number, callback));
      last = result.catch(() => undefined);
      return result;
    },
  };
  return { registryLock, contexts, current: () => section.getStore() };
}

/** Resolves once every member of the group has started, so checks that run one after another fail here. */
function meeting(size: number): () => Promise<void> {
  let arrived = 0;
  let open = () => {};
  const everyone = new Promise<void>((resolve) => { open = resolve; });
  return async () => {
    arrived += 1;
    if (arrived === size) open();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("the other checks of this group have not started")), 500);
    });
    try { await Promise.race([everyone, late]); } finally { clearTimeout(timer); }
  };
}

function service(input: {
  environment?: NodeJS.ProcessEnv;
  runner?: QueuedRunner;
  project?: PreflightProjectPort;
  remoteUrl?: string;
  pushRemoteUrl?: string;
  registryRoot?: string;
  authority?: { observeCommittedLegacy(): Promise<void> };
  notion?: { verifyReadOnlyRoutes(): Promise<void> };
  repository?: { verifyPrivateRepository(slug: string): Promise<void> };
  registry?: { assertReady(): Promise<unknown> };
  registryLock?: MutationLockPort;
  sensitiveData?: SensitiveDataPolicy;
}) {
  const runner = input.runner ?? new QueuedRunner();
  runner.enqueueGh(
    { stdout: "HTTP/2.0 200 OK\r\nx-oauth-scopes: project\r\n\r\n{}\n" },
    { stdout: `${JSON.stringify(PREFLIGHT_ISSUE)}\n` },
    { stdout: `${JSON.stringify(PREFLIGHT_ISSUE)}\n` },
  );
  return {
    runner,
    preflight: new PreflightService({
      config: config(),
      environment: input.environment ?? { GH_PROJECT_TOKEN: "project-secret", GH_REPO_TOKEN: "repo-secret" },
      runner,
      project: input.project ?? projectPort(),
      authority: input.authority ?? { observeCommittedLegacy: async () => undefined },
      notion: input.notion ?? { verifyReadOnlyRoutes: async () => undefined },
      repository: input.repository ?? { verifyPrivateRepository: async () => undefined },
      registry: input.registry ?? { assertReady: async () => undefined },
      registryLock: input.registryLock ?? openLock,
      sensitiveData: input.sensitiveData,
      remoteUrl: async () => input.remoteUrl ?? "git@github.com:owner/registry.git",
      pushRemoteUrl: async () => input.pushRemoteUrl ?? input.remoteUrl ?? "git@github.com:owner/registry.git",
      registryRoot: async () => input.registryRoot ?? config().registryDir,
      today: () => "2026-08-13",
    }),
  };
}

describe("PreflightService", () => {
  it("requires the exact Registry readiness authority port", () => {
    expect(() => new PreflightService({
      config: config(),
      environment: { GH_PROJECT_TOKEN: "project-secret", GH_REPO_TOKEN: "repo-secret" },
      runner: new QueuedRunner(),
      project: projectPort(),
      authority: { observeCommittedLegacy: async () => undefined },
      notion: { verifyReadOnlyRoutes: async () => undefined },
      repository: { verifyPrivateRepository: async () => undefined },
    } as any)).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });

  it("requires the Registry lock port", () => {
    expect(() => new PreflightService({
      config: config(),
      environment: { GH_PROJECT_TOKEN: "project-secret", GH_REPO_TOKEN: "repo-secret" },
      runner: new QueuedRunner(),
      project: projectPort(),
      authority: { observeCommittedLegacy: async () => undefined },
      notion: { verifyReadOnlyRoutes: async () => undefined },
      repository: { verifyPrivateRepository: async () => undefined },
      registry: { assertReady: async () => undefined },
    } as any)).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });

  it("holds the Registry lock only for the Registry section and the Project date probe", async () => {
    const { registryLock, contexts, current } = trackedLock();
    const steps: Array<{ name: string; section: number | undefined }> = [];
    const step = (name: string) => { steps.push({ name, section: current() }); };
    const stepsIn = (section: number | undefined) => steps.filter((entry) => entry.section === section).map((entry) => entry.name);
    const runner = new QueuedRunner();
    const runGh = runner.runGh.bind(runner);
    runner.runGh = async (args, credential) => {
      step(args.includes("PATCH") ? "issue write" : args.includes("/user") ? "token scope" : "issue read");
      return runGh(args, credential);
    };
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => {
      step(args.slice(0, 2).join(" "));
      return run(command, args, options);
    };
    const store = projectPort();
    const project = projectPort({
      verifyFields: async () => step("project fields"),
      verifyPreflightItem: async () => step("project item"),
      readLastReviewed: async (id) => { step("date read"); return store.readLastReviewed(id); },
      writeLastReviewed: async (id, date) => { step("date write"); return store.writeLastReviewed(id, date); },
    });

    await service({
      runner,
      project,
      repository: { verifyPrivateRepository: async () => step("private repository") },
      registry: { assertReady: async () => step("registry ready") },
      authority: { observeCommittedLegacy: async () => step("authority cache") },
      notion: { verifyReadOnlyRoutes: async () => step("notion routes") },
      registryLock,
    }).preflight.run();

    expect(stepsIn(1)).toEqual([
      "registry ready",
      "status --porcelain=v1",
      "rev-parse HEAD",
      "rev-parse origin/main",
      "authority cache",
    ]);
    expect(stepsIn(2)).toEqual(["date read", "date write", "date read", "date write", "date read"]);
    expect(stepsIn(undefined)).toEqual([
      "token scope",
      "private repository",
      "notion routes",
      "issue read",
      "project fields",
      "project item",
      "issue write",
      "push --dry-run",
    ]);
    expect(contexts).toEqual([{ command: "preflight" }, { command: "preflight" }]);
  });

  it("runs checks that do not use each other's result together", async () => {
    const [routes, reads, writes] = [meeting(2), meeting(3), meeting(3)];
    const runner = new QueuedRunner();
    const runGh = runner.runGh.bind(runner);
    runner.runGh = async (args, credential) => {
      if (credential === "repo") await (args.includes("PATCH") ? writes : reads)();
      return runGh(args, credential);
    };
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => {
      if (args[0] === "push") await writes();
      return run(command, args, options);
    };
    const store = projectPort();
    let dateReads = 0;

    const result = await service({
      runner,
      registry: { assertReady: routes },
      notion: { verifyReadOnlyRoutes: routes },
      project: projectPort({
        verifyFields: reads,
        verifyPreflightItem: reads,
        readLastReviewed: async (id) => {
          dateReads += 1;
          if (dateReads === 1) await writes();
          return store.readLastReviewed(id);
        },
        writeLastReviewed: store.writeLastReviewed,
      }),
    }).preflight.run();

    expect(result.status).toBe("ready");
  });

  it("touches no fixture when the Notion routes fail beside a passing Registry", async () => {
    let projectCalls = 0;
    let authorityCalls = 0;
    const { preflight, runner } = service({
      authority: { observeCommittedLegacy: async () => { authorityCalls += 1; } },
      notion: { verifyReadOnlyRoutes: async () => { throw new ControlError("NOTION_GUARD_INDETERMINATE", "routes"); } },
      project: projectPort({ verifyFields: async () => { projectCalls += 1; } }),
    });

    await expect(preflight.run()).rejects.toMatchObject({ code: "NOTION_GUARD_INDETERMINATE" });
    expect(authorityCalls).toBe(1);
    expect(projectCalls).toBe(0);
    expect(runner.ghCalls).toHaveLength(1);
  });

  it("reports the Registry failure even when the Notion routes fail sooner", async () => {
    const { preflight } = service({
      registry: { assertReady: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new ControlError("REGISTRY_DIRTY", "registry");
      } },
      notion: { verifyReadOnlyRoutes: async () => { throw new ControlError("NOTION_GUARD_INDETERMINATE", "routes"); } },
    });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REGISTRY_DIRTY" });
  });

  it("restores the Project date before it reports a failed Issue write", async () => {
    let stored = "2026-08-12";
    const written: string[] = [];
    const runner = new QueuedRunner();
    const runGh = runner.runGh.bind(runner);
    runner.runGh = async (args, credential) => {
      if (args.includes("PATCH")) throw new ControlError("COMMAND_FAILED", "issue write");
      return runGh(args, credential);
    };
    const { preflight } = service({
      runner,
      project: projectPort({
        readLastReviewed: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return stored; },
        writeLastReviewed: async (_id, date) => { written.push(date); stored = date; },
      }),
    });

    await expect(preflight.run()).rejects.toMatchObject({ code: "COMMAND_FAILED", message: "issue write" });
    expect(written).toEqual(["2026-08-13", "2026-08-12"]);
    expect(stored).toBe("2026-08-12");
  });

  it("fetches the Registry once with the real readiness check", async () => {
    const calls: string[] = [];
    const runner = new QueuedRunner();
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => {
      calls.push(args[0] ?? "");
      return run(command, args, options);
    };
    const registry = isolatedRegistryGit(config(), Object.assign(runner, { runRaw: async () => Buffer.alloc(0) }));

    await service({ runner, registry }).preflight.run();

    expect(calls.filter((call) => call === "fetch")).toHaveLength(1);
    expect(calls.lastIndexOf("fetch")).toBeLessThan(calls.lastIndexOf("rev-parse"));
  });

  it("keeps two preflights on one host from overlapping their date probes", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "jhw-preflight-lock-"));
    try {
      let stored = "2026-08-12";
      const one = () => service({
        project: projectPort({
          // Yielding here lets an unlocked second preflight read the first one's probe date.
          readLastReviewed: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return stored; },
          writeLastReviewed: async (_id, date) => { stored = date; },
        }),
        registryLock: createProductionMutationLock({ ...config(), stateDir }),
      }).preflight.run();

      const results = await Promise.all([one(), one()]);

      expect(results.map((result) => result.status)).toEqual(["ready", "ready"]);
      expect(stored).toBe("2026-08-12");
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  function dryRunFailures(failures: ControlError[]) {
    const { registryLock, current } = trackedLock();
    const attempts: boolean[] = [];
    const runner = new QueuedRunner();
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => {
      if (args[0] === "push") {
        attempts.push(current() !== undefined);
        const failure = failures.shift();
        if (failure) throw failure;
      }
      return run(command, args, options);
    };
    return { attempts, run: () => service({ runner, registryLock }).preflight.run() };
  }

  it("repeats a failed dry-run push once inside the Registry lock", async () => {
    const raced = dryRunFailures([new ControlError("COMMAND_FAILED", "non-fast-forward")]);
    await expect(raced.run()).resolves.toMatchObject({ status: "ready" });
    expect(raced.attempts).toEqual([false, true]);

    const rejected = dryRunFailures([
      new ControlError("COMMAND_FAILED", "first"),
      new ControlError("COMMAND_FAILED", "second"),
    ]);
    await expect(rejected.run()).rejects.toMatchObject({ code: "COMMAND_FAILED", message: "second" });
    expect(rejected.attempts).toEqual([false, true]);
  });

  it("does not repeat a dry-run push that timed out", async () => {
    const timedOut = dryRunFailures([new ControlError("COMMAND_TIMEOUT", "slow")]);

    await expect(timedOut.run()).rejects.toMatchObject({ code: "COMMAND_TIMEOUT" });
    expect(timedOut.attempts).toEqual([false]);
  });

  it("rejects protected Registry Issue content before an unchanged write or Project mutation", async () => {
    const secret = "unmistakably-fake-preflight-token";
    const runner = new QueuedRunner();
    runner.enqueueGh(
      { stdout: "HTTP/2.0 200 OK\r\nx-oauth-scopes: project\r\n\r\n{}\n" },
      { stdout: `${JSON.stringify({ ...PREFLIGHT_ISSUE, body: `contains ${secret}` })}\n` },
    );
    let projectWrites = 0;
    const project = projectPort({ writeLastReviewed: async () => { projectWrites += 1; } });
    const { preflight } = service({
      runner,
      project,
      sensitiveData: createSensitiveDataPolicy({ FAKE_API_TOKEN: secret }),
    });

    const error = await preflight.run().catch((cause) => cause);
    expect(error).toMatchObject({ code: "SENSITIVE_DATA_REJECTED" });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(projectWrites).toBe(0);
    expect(runner.ghCalls).toHaveLength(2);
  });

  it.each([
    [{ GH_PROJECT_TOKEN: "same", GH_REPO_TOKEN: "same" }, "CREDENTIALS_NOT_SEPARATE"],
    [{ GH_PROJECT_TOKEN: "only" }, "MISSING_CREDENTIAL"],
  ])("requires two distinct credentials without including them in errors", async (environment, code) => {
    const { preflight } = service({ environment });

    const error = await preflight.run().catch((cause: unknown) => cause);

    expect(error).toMatchObject({ code });
    expect(JSON.stringify(error)).not.toContain("same");
    expect(JSON.stringify(error)).not.toContain("only");
  });

  it("requires exact classic PAT project scope and rejects repo scope", async () => {
    const runner = new QueuedRunner();
    runner.enqueueGh({ stdout: "HTTP/2.0 200 OK\r\nx-oauth-scopes: project, repo\r\n\r\n{}\n" });
    const { preflight } = service({ runner });

    await expect(preflight.run()).rejects.toMatchObject({ code: "PROJECT_TOKEN_HAS_REPO_SCOPE" });
  });

  it.each(["read:user", "admin:org", "workflow", "delete_repo", "gist", "user"])(
    "rejects unexpected classic Project PAT scope %s",
    async (extraScope) => {
    const runner = new QueuedRunner();
    runner.enqueueGh({ stdout: `HTTP/2.0 200 OK\r\nx-oauth-scopes: project, ${extraScope}\r\n\r\n{}\n` });
    const { preflight } = service({ runner });

    await expect(preflight.run()).rejects.toMatchObject({ code: "PROJECT_SCOPE_NOT_EXACT" });
    },
  );

  it.each([
    ["authority", "AUTHORITY_UNAVAILABLE"],
    ["notion", "NOTION_GUARD_INDETERMINATE"],
    ["repository", "REPOSITORY_NOT_PRIVATE"],
  ] as const)("fails before every Project/Issue mutation when %s prerequisite is unavailable", async (failed, code) => {
    const project = projectPort({
      verifyPreflightItem: async () => { throw new Error("must not read Project fixture"); },
      writeLastReviewed: async () => { throw new Error("must not mutate"); },
      clearLastReviewed: async () => { throw new Error("must not mutate"); },
    });
    const reject = async () => { throw new ControlError(code, "safe prerequisite failure"); };
    const { preflight } = service({
      project,
      ...(failed === "authority" ? { authority: { observeCommittedLegacy: reject } } : {}),
      ...(failed === "notion" ? { notion: { verifyReadOnlyRoutes: reject } } : {}),
      ...(failed === "repository" ? { repository: { verifyPrivateRepository: reject } } : {}),
    });

    await expect(preflight.run()).rejects.toMatchObject({ code });
  });

  it.each([
    ["an ignored Registry path", "REGISTRY_DIRTY"],
    ["an assume-unchanged Registry index", "REGISTRY_INDEX_UNSAFE"],
  ])("rejects %s through the shared readiness proof before trial mutation", async (_label, code) => {
    let projectCalls = 0;
    const project = projectPort({ verifyPreflightItem: async () => { projectCalls += 1; } });
    const registry = { assertReady: async () => { throw new ControlError(code, "safe readiness failure"); } };
    const { preflight, runner } = service({ project, registry });

    await expect(preflight.run()).rejects.toMatchObject({ code });
    expect(projectCalls).toBe(0);
    expect(runner.ghCalls).toHaveLength(1);
  });

  it("requires committed legacy authority, read-only Notion guard routes, and a private Registry repository", async () => {
    const calls: string[] = [];
    const { preflight } = service({
      authority: { observeCommittedLegacy: async () => { calls.push("authority"); } },
      notion: { verifyReadOnlyRoutes: async () => { calls.push("notion"); } },
      repository: { verifyPrivateRepository: async (slug) => { calls.push(`repository:${slug}`); } },
    });

    const result = await preflight.run();

    expect(calls[0]).toBe("repository:owner/registry");
    expect(calls.slice(1).sort()).toEqual(["authority", "notion"]);
    expect(result.checks).toMatchObject({ authority: "ok", notion_guard: "ok", registry_repository: "ok" });
  });

  it("rejects a preflight fixture that is also labeled as a Project Record", async () => {
    const runner = new QueuedRunner();
    runner.enqueueGh(
      { stdout: "HTTP/2.0 200 OK\r\nx-oauth-scopes: project\r\n\r\n{}\n" },
      { stdout: `${JSON.stringify({
        ...PREFLIGHT_ISSUE,
        labels: [{ name: "trial" }, { name: "project-record" }],
      })}\n` },
    );
    const { preflight } = service({ runner });

    await expect(preflight.run()).rejects.toMatchObject({ code: "INVALID_PREFLIGHT_ISSUE" });
    expect(runner.ghCalls).toHaveLength(2);
  });

  it("rejects an unchanged-write response that no longer proves the trial-only label boundary", async () => {
    const runner = new QueuedRunner();
    runner.enqueueGh(
      { stdout: "HTTP/2.0 200 OK\r\nx-oauth-scopes: project\r\n\r\n{}\n" },
      { stdout: `${JSON.stringify(PREFLIGHT_ISSUE)}\n` },
      { stdout: `${JSON.stringify({
        ...PREFLIGHT_ISSUE,
        labels: [{ name: "trial", color: "ededed" }, { name: "project-record", color: "ffffff" }],
      })}\n` },
    );
    const { preflight } = service({ runner });

    await expect(preflight.run()).rejects.toMatchObject({ code: "INVALID_PREFLIGHT_ISSUE" });
    expect(runner.ghCalls).toHaveLength(3);
  });

  it.each([
    ["wrong issue number", { number: 10 }],
    ["wrong issue URL", { html_url: "https://github.com/owner/other/issues/9" }],
  ])("rejects %s before Project or Issue mutation", async (_label, override) => {
    const runner = new QueuedRunner();
    runner.enqueueGh(
      { stdout: "HTTP/2.0 200 OK\r\nx-oauth-scopes: project\r\n\r\n{}\n" },
      { stdout: `${JSON.stringify({ ...PREFLIGHT_ISSUE, ...override })}\n` },
    );
    let projectWrites = 0;
    const project = projectPort({ writeLastReviewed: async () => { projectWrites += 1; } });

    await expect(service({ runner, project }).preflight.run()).rejects.toMatchObject({ code: "INVALID_PREFLIGHT_ISSUE" });
    expect(projectWrites).toBe(0);
    expect(runner.ghCalls).toHaveLength(2);
  });

  it("rejects a REST label whose required name is blank", async () => {
    const runner = new QueuedRunner();
    runner.enqueueGh(
      { stdout: "HTTP/2.0 200 OK\r\nx-oauth-scopes: project\r\n\r\n{}\n" },
      { stdout: `${JSON.stringify({
        ...PREFLIGHT_ISSUE,
        labels: [{ name: "trial", color: "ededed" }, { name: "", color: "ffffff" }],
      })}\n` },
      { stdout: `${JSON.stringify(PREFLIGHT_ISSUE)}\n` },
    );
    const { preflight } = service({ runner });

    await expect(preflight.run()).rejects.toMatchObject({ code: "INVALID_PREFLIGHT_ISSUE" });
    expect(runner.ghCalls).toHaveLength(2);
  });

  it("restores Last Reviewed in finally when the write probe fails", async () => {
    const writes: string[] = [];
    const project = projectPort({
      writeLastReviewed: async (_itemId, date) => {
        writes.push(date);
        if (date === "2026-08-13") throw new ControlError("COMMAND_FAILED", "command failed", {
          stderr: "GraphQL: Resource not accessible by personal access token",
        });
      },
    });
    const { preflight } = service({ project });

    await expect(preflight.run()).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    expect(writes).toEqual(["2026-08-13", "2026-08-12"]);
  });

  it.each(["missing", "wrong-content"])("fails closed when the configured DraftIssue fixture is %s", async (_label) => {
    let writeCalls = 0;
    const { preflight, runner } = service({ project: projectPort({
      verifyPreflightItem: async () => { throw new ControlError("INVALID_PREFLIGHT_ITEM", "invalid fixed DraftIssue"); },
      writeLastReviewed: async () => { writeCalls += 1; },
    }) });

    await expect(preflight.run()).rejects.toMatchObject({ code: "INVALID_PREFLIGHT_ITEM" });
    expect(writeCalls).toBe(0);
    expect(runner.ghCalls.some((call) => call.args.includes("PATCH"))).toBe(false);
  });

  it("preserves Project transport failures instead of misclassifying them as scope", async () => {
    const project = projectPort({
      verifyPreflightItem: async () => { throw new ControlError("COMMAND_TIMEOUT", "bounded transport timeout"); },
    });

    await expect(service({ project }).preflight.run()).rejects.toMatchObject({ code: "COMMAND_TIMEOUT" });
  });

  it("rejects a no-op Last Reviewed probe after reading the field back", async () => {
    const writes: string[] = [];
    const project = projectPort({
      readLastReviewed: async () => "2026-08-12",
      writeLastReviewed: async (_itemId, date) => { writes.push(date); },
    });

    await expect(service({ project }).preflight.run()).rejects.toMatchObject({ code: "PREFLIGHT_PROJECT_INTEGRITY" });
    expect(writes).toEqual(["2026-08-13", "2026-08-12"]);
  });

  it("rejects a no-op restore after reading the original field back", async () => {
    let current = "2026-08-12";
    const project = projectPort({
      readLastReviewed: async () => current,
      writeLastReviewed: async (_itemId, date) => {
        if (date !== "2026-08-12") current = date;
      },
    });

    await expect(service({ project }).preflight.run()).rejects.toMatchObject({ code: "PREFLIGHT_RESTORE_FAILED" });
  });

  it("proves issue read/unchanged write and non-mutating dry-run push", async () => {
    const { preflight, runner } = service({});

    const result = await preflight.run();

    expect(result).toEqual({
      status: "ready",
      checks: {
        credentials: "ok", authority: "ok", notion_guard: "ok", project: "ok",
        registry_repository: "ok", registry_issue: "ok", registry_git: "ok",
      },
    });
    expect(runner.ghCalls.map((call) => call.credential)).toEqual(["project", "repo", "repo"]);
    expect(runner.ghCalls[1]?.args).toEqual([
      "api", "repos/owner/registry/issues/9",
      "-H", "Accept: application/vnd.github+json",
      "-H", "X-GitHub-Api-Version: 2026-03-10",
    ]);
    expect(runner.ghCalls[2]?.args).toEqual([
      "api", "--method", "PATCH", "repos/owner/registry/issues/9",
      "-H", "Accept: application/vnd.github+json",
      "-H", "X-GitHub-Api-Version: 2026-03-10",
      "--raw-field", "body=unchanged",
    ]);
    expect(runner.calls).toEqual([
      { command: "git", args: ["status", "--porcelain=v1", "--untracked-files=all"], cwd: "/srv/registry" },
      { command: "git", args: ["rev-parse", "HEAD"], cwd: "/srv/registry" },
      { command: "git", args: ["rev-parse", "origin/main"], cwd: "/srv/registry" },
      {
        command: "git", args: ["push", "--dry-run", "origin", "HEAD:main"], cwd: "/srv/registry",
        sharedSshDirectory: "/srv/state",
      },
    ]);
  });

  it("rejects a non-SSH Registry remote without invoking Git", async () => {
    const { preflight, runner } = service({ remoteUrl: "https://github.com/owner/registry.git" });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REGISTRY_REMOTE_NOT_SSH" });
    expect(runner.calls).toEqual([]);
  });

  it("rejects an SSH Registry remote for a different canonical repository", async () => {
    const project = projectPort({
      verifyPreflightItem: async () => { throw new Error("must not read Project fixture"); },
      writeLastReviewed: async () => { throw new Error("must not mutate"); },
    });
    const { preflight, runner } = service({ remoteUrl: "git@github.com:owner/other.git", project });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REGISTRY_REMOTE_MISMATCH" });
    expect(runner.calls).toEqual([]);
  });

  it("does not observe or persist authority before Registry identity is proven", async () => {
    let authorityCalls = 0;
    const { preflight } = service({
      remoteUrl: "git@github.com:owner/other.git",
      authority: { observeCommittedLegacy: async () => { authorityCalls += 1; } },
    });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REGISTRY_REMOTE_MISMATCH" });
    expect(authorityCalls).toBe(0);
  });

  it("rejects a different effective Registry push URL before trial mutations", async () => {
    let projectCalls = 0;
    const project = projectPort({ verifyPreflightItem: async () => { projectCalls += 1; } });
    const { preflight, runner } = service({
      pushRemoteUrl: "git@github.com:owner/other.git",
      project,
    });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REGISTRY_REMOTE_MISMATCH" });
    expect(projectCalls).toBe(0);
    expect(runner.ghCalls).toHaveLength(1);
  });

  it("rejects a Registry subdirectory before trial mutations", async () => {
    let projectCalls = 0;
    const project = projectPort({ verifyPreflightItem: async () => { projectCalls += 1; } });
    const { preflight, runner } = service({
      registryRoot: "/srv/registry-parent",
      project,
    });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REGISTRY_ROOT_MISMATCH" });
    expect(projectCalls).toBe(0);
    expect(runner.ghCalls).toHaveLength(1);
    expect(runner.calls).toHaveLength(0);
  });

  it("rejects a dirty Registry checkout before trial mutations", async () => {
    const runner = new QueuedRunner();
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => args[0] === "status"
      ? { command, args, stdout: "?? repositories/untracked.yaml\n", stderr: "", exitCode: 0 }
      : run(command, args, options);
    let projectCalls = 0;
    const project = projectPort({ verifyPreflightItem: async () => { projectCalls += 1; } });
    const { preflight } = service({ runner, project });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REGISTRY_DIRTY" });
    expect(projectCalls).toBe(0);
    expect(runner.ghCalls).toHaveLength(1);
  });

  it("rejects a locally ahead Registry checkout before trial mutations", async () => {
    const runner = new QueuedRunner();
    const run = runner.run.bind(runner);
    runner.run = async (command, args, options) => args[0] === "rev-parse"
      ? {
        command,
        args,
        stdout: args[1] === "HEAD" ? `${"a".repeat(40)}\n` : `${"b".repeat(40)}\n`,
        stderr: "",
        exitCode: 0,
      }
      : run(command, args, options);
    let projectCalls = 0;
    const project = projectPort({ verifyPreflightItem: async () => { projectCalls += 1; } });
    const { preflight } = service({ runner, project });

    await expect(preflight.run()).rejects.toMatchObject({ code: "REMOTE_DIVERGED" });
    expect(projectCalls).toBe(0);
    expect(runner.ghCalls).toHaveLength(1);
  });
});
