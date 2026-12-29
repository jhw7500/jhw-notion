import { mkdtempSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readlink, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createCliDependencies, controlErrorResult, requiresMutationLock, runCli, type CliDependencies } from "../cli.js";
import type { ContractAuthorityPort } from "../contract-authority.js";
import { ControlError } from "../errors.js";
import { GuardDigestKey, GuardRequestStore, type GuardRequestInspection } from "../guard-state.js";
import { PortfolioService, type ProjectSnapshotSource } from "../portfolio.js";
import { MutationLock, type MutationLockRuntime } from "../process.js";
import { loadControlConfig, type ControlConfig } from "../config.js";
import type { ContractActiveClaim, GuardRequest, GuardRequestLifecycle } from "../schemas.js";
import { workContractDigest } from "../work-contract.js";

const TASK_ID = "tsk-0198e748-3a00-7000-8000-000000000001";
const CLAIM_ID = "clm-0198e748-3a00-7000-8000-000000000002";
const CHILD_TASK_ID = "tsk-0198e748-3a00-7000-8000-000000000003";
const PROJECT_ID = "prj-control";
const REPO_ID = "repo-control";

const temporaryDirectories: string[] = [];

/** Creates a private directory that is removed after the test that asked for it. */
function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function currentStatusArgs(): string[] {
  return [
    "task", "status",
    "--resolve-from-checkout", "true",
    "--repo-path", "/srv/jhw/control-worktree",
    "--origin-adapter", "codex",
    "--session", "private-session-value",
  ];
}

type Task3CodexHookMetadataCommon = {
  eventName: string;
  matcher: string | null;
  timeoutSec: number;
  source: string;
  sourcePath: string;
  isManaged: boolean;
  enabled: boolean;
  trustStatus: "managed" | "untrusted" | "trusted" | "modified";
  currentHash: string;
  displayOrder: number;
};

type Task3CodexCommandHookMetadata = Task3CodexHookMetadataCommon & {
  handlerType: "command";
  async: boolean;
  command: string;
};

type Task3CodexMcpToolHookMetadata = Task3CodexHookMetadataCommon & {
  handlerType: "mcpTool";
  server: string;
  tool: string;
};

type Task3CodexHookMetadata = Task3CodexCommandHookMetadata | Task3CodexMcpToolHookMetadata;

type Task3CodexHookProbeResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
};

type Task3CodexHookRuntimeInventory = {
  cwd: string;
  hooks: Task3CodexHookMetadata[];
};

function lockConfig(stateDir: string): ControlConfig {
  return {
    registryDir: "/srv/registry",
    registryRemote: "origin",
    registryBranch: "main",
    worktreeRoot: "/srv/worktrees",
    buildHost: "build-host",
    githubOwner: "owner",
    projectNumber: 1,
    registryRepository: "owner/registry",
    preflightProjectItemId: "PVTI_trial",
    preflightRegistryIssueNumber: 1,
    stateDir,
    guardMode: "enforce",
  };
}

function immediateContentionRuntime(): MutationLockRuntime {
  return {
    spawn: () => {
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end();
        child.emit("close", 75);
      });
      return child;
    },
  };
}

const activeClaim = {
  task_id: TASK_ID,
  task_alias: "control-task",
  project_id: PROJECT_ID,
  repo_id: REPO_ID,
  claim_id: CLAIM_ID,
  session_id: "codex-123",
  host: "build-host",
  branch: "task/000000000001-control-task",
  worktree_ref: "wt-000000000001-control-task",
  source_task_revision: "2026-08-13T00:00:00Z",
  started_at: "2026-08-13T00:00:00.000Z",
};

const started = {
  claim: activeClaim,
  branch: activeClaim.branch,
  worktree_ref: activeClaim.worktree_ref,
  reused: false,
};

const conflictingClaim = {
  task_id: TASK_ID,
  claim_id: CLAIM_ID,
  host: activeClaim.host,
  branch: activeClaim.branch,
  worktree_ref: activeClaim.worktree_ref,
  started_at: activeClaim.started_at,
};

function handoffResult(sections: Record<string, string> = { "Progress Since Last Checkpoint": "bounded" }) {
  return {
    handoff_pointer: `handoffs/${TASK_ID}/${CLAIM_ID}.md`,
    task_id: TASK_ID,
    claim_id: CLAIM_ID,
    source_task_revision: "2026-08-13T00:00:00Z",
    generated_at: "2026-08-13T00:01:00Z",
    sections,
  };
}

function formalTask() {
  return {
    id: TASK_ID,
    kind: "formal" as const,
    project_id: PROJECT_ID,
    repo_id: REPO_ID,
    aliases: ["I_control"],
    issue_node_id: "I_control",
    issue_revision: "2026-08-13T00:00:00Z",
    issue_url: "https://github.com/example/control/issues/1",
  };
}

function temporaryTask() {
  return {
    id: TASK_ID,
    kind: "temporary" as const,
    project_id: PROJECT_ID,
    repo_id: REPO_ID,
    aliases: ["control-temp"],
    goal: "do not echo this goal",
    done_conditions: ["targeted test passes"],
    expected_scope: ["src/control"],
    lifecycle: "active",
  };
}

function childTask() {
  return {
    id: CHILD_TASK_ID,
    kind: "child" as const,
    parent_task_id: TASK_ID,
    required_for_parent: true,
    project_id: PROJECT_ID,
    repo_id: REPO_ID,
    aliases: ["local-hardening"],
    goal: "Harden local package changes",
    done_conditions: ["host tests pass"],
    lifecycle: "active" as const,
    work_contract: {
      version: 1 as const,
      task_id: CHILD_TASK_ID,
      grants: [{
        capability: "repo.modify" as const,
        resource: { kind: "repository" as const, id: REPO_ID },
        coordination: "shared" as const,
      }],
      dependencies: [],
    },
  };
}

type Overrides = {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  taskService?: Record<string, unknown>;
  source?: Record<string, unknown>;
  catalog?: Record<string, unknown>;
  portfolio?: Record<string, unknown>;
  preflight?: Record<string, unknown>;
  // vitest erases the generic on `run`, so a behaviourally correct fake cannot
  // satisfy MutationLockPort structurally. Accept either and bridge once below.
  mutationLock?: CliDependencies['mutationLock'] | { run: ReturnType<typeof vi.fn> };
  journal?: { append: ReturnType<typeof vi.fn> };
  boardJournal?: { append: ReturnType<typeof vi.fn> };
  guardMode?: "enforce" | "observe";
  guardRequests?: Pick<GuardRequestStore, "inspect">;
  guardDigestKey?: Pick<GuardDigestKey, "inspect">;
  guardClaims?: Record<string, unknown>;
  codexRepositoryRoot?: string;
  codexHookRuntime?: {
    list(): Promise<Task3CodexHookRuntimeInventory>;
    probe(home: string, command: string, cwd: string): Promise<Task3CodexHookProbeResult>;
  };
  claudeHookRuntime?: {
    probePrompt(home: string): Promise<Task3CodexHookProbeResult>;
    probeCommand(home: string, command: string): Promise<Task3CodexHookProbeResult>;
  };
  registrationRecordWarning?: CliDependencies["registrationRecordWarning"];
};

function makeCliDependencies(overrides: Overrides = {}): CliDependencies {
  const taskService = {
    start: vi.fn().mockResolvedValue(started),
    status: vi.fn().mockResolvedValue({
      active: activeClaim,
      worktree: {
        branch: activeClaim.branch,
        worktree_ref: activeClaim.worktree_ref,
        head_sha: "0123456789abcdef",
        dirty: false,
        dirty_files: [],
        ahead: 0,
        behind: 0,
      },
    }),
    currentContext: vi.fn().mockResolvedValue({
      project_id: PROJECT_ID,
      repo_id: REPO_ID,
      match: "unique",
      task: { task_id: TASK_ID, kind: "temporary", lifecycle: "active" },
      claim: {
        task_id: TASK_ID,
        claim_id: CLAIM_ID,
        host: "build-host",
        branch: activeClaim.branch,
        worktree_ref: activeClaim.worktree_ref,
        started_at: activeClaim.started_at,
        session_id: "must-not-project",
      },
      relation: { session_match: true, worktree_match: true, owner: "current" },
      repository_path: "/private/service-result",
    }),
    finish: vi.fn().mockResolvedValue({
      history: { ...activeClaim, status: "completed", released_at: "2026-08-13T00:01:00.000Z" },
      worktree_removed: true,
    }),
    handoff: vi.fn().mockResolvedValue(handoffResult()),
    resumeContext: vi.fn().mockResolvedValue({ available: true, handoff: handoffResult() }),
    recoveryDiscovery: vi.fn().mockResolvedValue({
      state: "inactive",
      handoff: { available: false },
      released: { available: false },
    }),
    recover: vi.fn().mockResolvedValue({
      kind: "status",
      active: activeClaim,
      process_exists: false,
      worktree_mapped: true,
      dirty: false,
      ahead: 0,
      session_end: { status: "absent" },
    }),
    assertOwner: vi.fn().mockResolvedValue(activeClaim),
    markCompletionReady: vi.fn().mockResolvedValue({
      version: 1,
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      work_contract_digest: "a".repeat(64),
      recorded_at: "2026-08-13T00:01:00.000Z",
      evidence: { integration_validation: ["integration passes"], child_dispositions: [] },
    }),
    ...overrides.taskService,
  };
  const claimService = {
    getActive: vi.fn().mockResolvedValue(activeClaim),
  };
  const catalog = {
    registerFormalTask: vi.fn().mockResolvedValue({ task: formalTask(), created: true }),
    registerTemporaryTask: vi.fn().mockResolvedValue(temporaryTask()),
    registerChildTask: vi.fn().mockResolvedValue(childTask()),
    configureInactiveTask: vi.fn(async (input) => ({ ...formalTask(), task_role: input.task_role, work_contract: input.work_contract })),
    ...overrides.catalog,
  };
  const source = {
    registerRepository: vi.fn().mockResolvedValue({ repository: { id: REPO_ID, github_node_id: "R_control", slug: "example/control" }, created: true }),
    registerFormalTask: vi.fn().mockResolvedValue({ task: formalTask(), created: true }),
    registerTemporaryTask: vi.fn().mockResolvedValue(temporaryTask()),
    prepareExistingTask: vi.fn().mockResolvedValue({ task: formalTask(), alias: "example/control#1", source_task_revision: "2026-08-13T00:00:00Z" }),
    withResolvedExistingFormalTask: vi.fn(async (
      _input: { repository_path: string; issue_url: string },
      use: (resolved: { task: ReturnType<typeof formalTask>; alias: string }) => Promise<unknown>,
    ) => use({ task: formalTask(), alias: "example/control#1" })),
    withResolvedExistingFormalTaskReadOnly: vi.fn(async (
      _input: { repository_path: string; issue_url: string },
      use: (resolved: { task: ReturnType<typeof formalTask>; alias: string; issue_state: "open" }) => Promise<unknown>,
    ) => use({ task: formalTask(), alias: "example/control#1", issue_state: "open" })),
    withResolvedTaskStatusContext: vi.fn(async <T>(
      _input: { repository_path: string },
      use: (context: { project_id: string; repo_id: string; repository_slug: string }) => Promise<T>,
    ): Promise<T> => use({ project_id: PROJECT_ID, repo_id: REPO_ID, repository_slug: "example/control" })),
    promoteTemporaryTask: vi.fn().mockResolvedValue(formalTask()),
    ...overrides.source,
  };
  const portfolio = {
    status: vi.fn().mockResolvedValue({
      page_id: "page-1",
      markdown: "# Portfolio\n",
      items: [],
      repositories: [],
      truncated: false,
      total_items: 0,
    }),
    exportSnapshot: vi.fn().mockResolvedValue({
      jsonPath: "2026-08-13T00-00-00.000Z/portfolio.json",
      markdownPath: "2026-08-13T00-00-00.000Z/portfolio.md",
      checksum: "a".repeat(64),
    }),
    registerProject: vi.fn(async (input: { project_id: string }) => ({
      project_id: input.project_id,
      project_item_id: "PVTI_control",
      source_node_id: "DI_control",
    })),
    updateProject: vi.fn(async (input: { project_id: string }) => ({
      project_id: input.project_id,
      project_item_id: "PVTI_control",
      source_node_id: "DI_control",
      fields: updatedFields(),
    })),
    ...overrides.portfolio,
  };
  const preflight = {
    run: vi.fn().mockResolvedValue({
      status: "ready",
      checks: {
        credentials: "ok", authority: "ok", notion_guard: "ok", project: "ok",
        registry_repository: "ok", registry_issue: "ok", registry_git: "ok",
      },
    }),
    ...overrides.preflight,
  };
  const mutationLock = (overrides.mutationLock ?? {
    run: vi.fn(async <T>(callback: () => Promise<T>) => callback()),
  }) as CliDependencies['mutationLock'];
  const guardClaims = {
    withCommittedView: async <T>(read: () => Promise<T>) => read(),
    listActiveClaims: vi.fn().mockResolvedValue([]),
    ...overrides.guardClaims,
  };

  return {
    stateDir: overrides.stateDir ?? temporaryDirectory("jhw-control-cli-state-"),
    env: overrides.env ?? {},
    now: () => new Date("2026-08-13T00:00:00.000Z"),
    taskService,
    claimService,
    catalog,
    source,
    portfolio,
    preflight,
    mutationLock,
    guardMode: overrides.guardMode ?? "enforce",
    guardRequests: overrides.guardRequests ?? { inspect: vi.fn().mockResolvedValue({ status: "ready", requests: [] }) },
    guardDigestKey: overrides.guardDigestKey ?? { inspect: vi.fn().mockResolvedValue({ status: "ready" }) },
    guardClaims,
    ...(overrides.codexRepositoryRoot ? { codexRepositoryRoot: overrides.codexRepositoryRoot } : {}),
    ...(overrides.codexHookRuntime ? { codexHookRuntime: overrides.codexHookRuntime } : {}),
    ...(overrides.claudeHookRuntime ? { claudeHookRuntime: overrides.claudeHookRuntime } : {}),
    ...(overrides.journal ? { journal: overrides.journal } : {}),
    boardJournal: overrides.boardJournal ?? { append: vi.fn().mockResolvedValue(undefined) },
    ...(overrides.registrationRecordWarning ? { registrationRecordWarning: overrides.registrationRecordWarning } : {}),
  } as unknown as CliDependencies;
}

function controlEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: "/fixture/home",
    JHW_REGISTRY_DIR: "/fixture/registry",
    JHW_WORKTREE_ROOT: "/fixture/worktrees",
    JHW_BUILD_HOST: "fixture-host",
    JHW_GITHUB_OWNER: "fixture-owner",
    JHW_PROJECT_NUMBER: "7",
    JHW_REGISTRY_REPOSITORY: "fixture-owner/registry",
    JHW_PREFLIGHT_PROJECT_ITEM_ID: "PVTI_trial",
    JHW_PREFLIGHT_REGISTRY_ISSUE_NUMBER: "1",
    ...overrides,
  };
}

const requestContract = {
  version: 1 as const,
  task_id: TASK_ID,
  grants: [{
    capability: "repo.modify" as const,
    resource: { kind: "repository" as const, id: REPO_ID },
    coordination: "shared" as const,
  }],
  dependencies: [],
};

function contractClaim(
  sessionId: string,
  sequence = 1,
): ContractActiveClaim {
  const taskId = `tsk-0198e748-3a00-7000-8000-${String(sequence).padStart(12, "0")}`;
  const claimId = `clm-0198e748-3a00-7000-8000-${String(sequence).padStart(12, "0")}`;
  const workContract = { ...requestContract, task_id: taskId };
  return {
    task_id: taskId,
    task_alias: `guard-task-${sequence}`,
    project_id: PROJECT_ID,
    repo_id: REPO_ID,
    claim_id: claimId,
    origin_adapter: sequence % 2 === 0 ? "gemini" : "codex",
    session_id: sessionId,
    host: `guard-host-${sequence}`,
    branch: `task/${sequence}-guard-task`,
    worktree_ref: `wt-${sequence}-guard-task`,
    source_task_revision: "2026-08-13T00:00:00Z",
    started_at: "2026-08-13T00:00:00.000Z",
    work_contract: workContract,
    work_contract_digest: workContractDigest(workContract),
  };
}

function guardRequest(state: GuardRequestLifecycle, sequence: number): GuardRequest {
  const requestedAt = "2026-08-13T00:00:00.000Z";
  const approvalExpiresAt = "2026-08-13T00:10:00.000Z";
  const approvedAt = "2026-08-13T00:01:00.000Z";
  const startBy = "2026-08-13T00:11:00.000Z";
  const consumedAt = "2026-08-13T00:02:00.000Z";
  const base = {
    request_id: `req-0198e748-3a00-7000-8000-${String(sequence).padStart(12, "0")}`,
    state,
    origin_adapter: "codex" as const,
    session_id: `guard-session-${sequence}`,
    task_id: TASK_ID,
    claim_id: CLAIM_ID,
    cwd_worktree_ref: `wt-guard-${sequence}`,
    requirements: [{
      capability: "repo.modify" as const,
      resource: { kind: "repository" as const, id: REPO_ID },
    }],
    operation_digest: sequence.toString(16).padStart(64, "0"),
    summary: `bounded operation ${sequence}`,
    requested_at: requestedAt,
    approval_expires_at: approvalExpiresAt,
  };
  if (state === "PENDING") return base;
  if (state === "EXPIRED") return { ...base, finished_at: approvalExpiresAt };
  const approved = { ...base, approved_at: approvedAt, start_by: startBy };
  if (state === "APPROVED") return approved;
  const consumed = { ...approved, consumed_at: consumedAt, correlation_id: `tool-use-${sequence}` };
  if (state === "CONSUMED") return consumed;
  return { ...consumed, finished_at: "2026-08-13T00:03:00.000Z" };
}

const task3HookEvents = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionEnd"] as const;
const task3RuntimeEventNames = {
  UserPromptSubmit: "userPromptSubmit",
  PreToolUse: "preToolUse",
  PostToolUse: "postToolUse",
  SessionEnd: "sessionEnd",
} as const;

function task3HookTimeout(event: typeof task3HookEvents[number]): number {
  return event === "SessionEnd" ? 3 : 12;
}

function task3OwnedHookGroup(event: typeof task3HookEvents[number]) {
  return {
    hooks: [{
      type: "command",
      command: `"$HOME/.local/bin/jhw-control-hook" --adapter codex --event ${event}`,
      timeout: task3HookTimeout(event),
    }],
  };
}

async function task3CodexHome(
  hooks: "exact" | "missing" | "malformed" | "foreign",
  artifact: "owned" | "missing" | "regular" | "foreign-symlink" |
    "same-target-different-link-text" | "resolved-nonregular" | "resolved-nonexecutable" |
    "core-missing" | "core-nonregular" | "core-nonexecutable" = "owned",
): Promise<{
  home: string;
  hooksPath: string;
  launcherPath: string;
  repositoryRoot: string;
  expectedLauncherPath: string;
  corePath: string;
  foreignLauncherTarget?: string;
}> {
  const home = temporaryDirectory(`jhw-hook-preflight-${hooks}-`);
  const hooksPath = join(home, ".codex", "hooks.json");
  const launcherPath = join(home, ".local", "bin", "jhw-control-hook");
  const repositoryRoot = join(home, "repository");
  const expectedLauncherPath = join(repositoryRoot, "scripts", "jhw-control-hook");
  const corePath = join(repositoryRoot, "mcp-server", "dist", "control", "hook-adapter.js");
  await mkdir(join(home, ".local", "bin"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(dirname(expectedLauncherPath), { recursive: true });
  await mkdir(dirname(corePath), { recursive: true });
  for (const directory of [
    home,
    join(home, ".local"),
    join(home, ".local", "bin"),
    join(home, ".codex"),
    repositoryRoot,
    dirname(expectedLauncherPath),
    join(repositoryRoot, "mcp-server"),
    join(repositoryRoot, "mcp-server", "dist"),
    dirname(corePath),
  ]) await chmod(directory, 0o700);

  if (artifact === "resolved-nonregular") {
    await mkdir(expectedLauncherPath);
  } else {
    await writeFile(expectedLauncherPath, "#!/bin/sh\nexit 0\n", {
      mode: artifact === "resolved-nonexecutable" ? 0o600 : 0o700,
    });
  }
  if (artifact === "core-nonregular") {
    await mkdir(corePath);
  } else if (artifact !== "core-missing") {
    await writeFile(corePath, "#!/usr/bin/env node\n", {
      mode: artifact === "core-nonexecutable" ? 0o600 : 0o700,
    });
  }

  let foreignLauncherTarget: string | undefined;
  if (artifact === "missing") {
    // The canonical launcher is intentionally absent.
  } else if (artifact === "regular") {
    await writeFile(launcherPath, "private-regular-launcher-marker", { mode: 0o700 });
  } else if (artifact === "foreign-symlink") {
    foreignLauncherTarget = join(home, "private-foreign-launcher-target");
    await writeFile(foreignLauncherTarget, "private-foreign-launcher-marker", { mode: 0o700 });
    await symlink(foreignLauncherTarget, launcherPath);
  } else if (artifact === "same-target-different-link-text") {
    await symlink(`${repositoryRoot}/scripts/../scripts/jhw-control-hook`, launcherPath);
  } else {
    await symlink(expectedLauncherPath, launcherPath);
  }
  const fixture = {
    home,
    hooksPath,
    launcherPath,
    repositoryRoot,
    expectedLauncherPath,
    corePath,
    ...(foreignLauncherTarget ? { foreignLauncherTarget } : {}),
  };
  if (hooks === "missing") return fixture;
  if (hooks === "malformed") {
    await writeFile(hooksPath, '{"hooks":{"PreToolUse":["private-secret-marker"],', { mode: 0o600 });
    return fixture;
  }
  const document = hooks === "exact"
    ? { hooks: Object.fromEntries(task3HookEvents.map((event) => [event, [task3OwnedHookGroup(event)]])) }
    : {
      hooks: Object.fromEntries(task3HookEvents.map((event) => [event, [{
        hooks: [{
          type: "command",
          command: `/private/foreign-secret --event ${event}`,
          timeout: task3HookTimeout(event),
        }],
      }]])),
  };
  const exactText = `${JSON.stringify(document, null, 2)}\n`;
  await writeFile(hooksPath, exactText, { mode: 0o600 });
  return fixture;
}

function task3AdapterCoverage(result: Awaited<ReturnType<typeof runCli>>): Record<string, Record<string, unknown>> {
  const output = result.stdout || result.stderr;
  const payload = JSON.parse(output) as { result: { diagnostics: { adapter_coverage: Record<string, Record<string, unknown>> } } };
  return payload.result.diagnostics.adapter_coverage;
}

function task3RuntimeEntries(hooksPath: string): Task3CodexCommandHookMetadata[] {
  return task3HookEvents.map((event, index) => ({
    eventName: task3RuntimeEventNames[event],
    handlerType: "command",
    async: false,
    command: `"$HOME/.local/bin/jhw-control-hook" --adapter codex --event ${event}`,
    matcher: null,
    timeoutSec: task3HookTimeout(event),
    source: "user",
    sourcePath: hooksPath,
    isManaged: false,
    enabled: true,
    trustStatus: "trusted",
    // hooks/list owns the hash semantics. Preflight treats this as opaque,
    // bounded metadata and relies on trustStatus rather than re-hashing files.
    currentHash: `opaque-runtime-${task3RuntimeEventNames[event]}-v1`,
    displayOrder: (index + 1) * 10,
  }));
}

function task3McpRuntimeEntry(
  base: Task3CodexCommandHookMetadata,
  overrides: Partial<Omit<Task3CodexMcpToolHookMetadata, "handlerType">> = {},
): Task3CodexMcpToolHookMetadata {
  return {
    eventName: base.eventName,
    handlerType: "mcpTool",
    server: "fixture-server",
    tool: "fixture-tool",
    matcher: base.matcher,
    timeoutSec: base.timeoutSec,
    source: "project",
    sourcePath: "/private/project-hooks.json",
    isManaged: false,
    enabled: true,
    trustStatus: "untrusted",
    currentHash: "opaque-runtime-mcp-tool-v1",
    displayOrder: 100,
    ...overrides,
  };
}

function task3SuccessfulProbe(): Task3CodexHookProbeResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: Buffer.from('{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"GUARD_PROTOCOL_MISMATCH"},"systemMessage":"GUARD_PROTOCOL_MISMATCH"}\n'),
    stderr: Buffer.alloc(0),
  };
}

function task3Runtime(
  metadata: Task3CodexHookMetadata[],
  probeResult: Task3CodexHookProbeResult = task3SuccessfulProbe(),
  cwd: string = dirname(dirname(metadata[0]?.sourcePath ?? "/private/.codex/hooks.json")),
) {
  return {
    list: vi.fn().mockResolvedValue({ cwd, hooks: metadata }),
    probe: vi.fn().mockResolvedValue(probeResult),
  };
}

async function task3ClaudeHome(): Promise<Awaited<ReturnType<typeof task3CodexHome>> & { settingsPath: string }> {
  const fixture = await task3CodexHome("missing");
  const settingsPath = join(fixture.home, ".claude", "settings.json");
  await mkdir(dirname(settingsPath), { recursive: true });
  await chmod(dirname(settingsPath), 0o700);
  const hooks = Object.fromEntries(task3HookEvents.map((event) => [event, [{
    hooks: [{
      type: "command",
      command: `"$HOME/.local/bin/jhw-control-hook" --adapter claude --event ${event}`,
      timeout: task3HookTimeout(event),
    }],
  }]]));
  await writeFile(settingsPath, `${JSON.stringify({ hooks }, null, 2)}\n`, { mode: 0o600 });
  return { ...fixture, settingsPath };
}

const task3ClaudeUncheckedInputEvents = ["PreToolUse", "PostToolUse", "SessionEnd"];
const task3HealthyClaudePromptContext = "NO_STATE_CHANGE\nPrompt did not change Guard authority";

function task3SuccessfulClaudePromptProbe(
  additionalContext: string = task3HealthyClaudePromptContext,
  systemMessage: string = additionalContext,
): Task3CodexHookProbeResult {
  const native = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext,
    },
    systemMessage,
  });
  const lines = [
    {
      type: "system",
      subtype: "hook_response",
      hook_id: "owned-hook-response",
      hook_name: "UserPromptSubmit",
      hook_event: "UserPromptSubmit",
      output: `${native}\n`,
      stdout: `${native}\n`,
      stderr: "",
      exit_code: 0,
      outcome: "success",
    },
    {
      type: "system",
      subtype: "hook_response",
      hook_id: "blocking-probe-response",
      hook_name: "UserPromptSubmit",
      hook_event: "UserPromptSubmit",
      output: "jhw-claude-preflight-stop\n",
      stdout: "",
      stderr: "jhw-claude-preflight-stop\n",
      exit_code: 2,
      outcome: "error",
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_api_ms: 0,
      num_turns: 0,
      total_cost_usd: 0,
      modelUsage: {},
    },
  ];
  return {
    exitCode: 0,
    signal: null,
    stdout: Buffer.from(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`),
    stderr: Buffer.alloc(0),
  };
}

function mutateClaudePromptProbe(
  mutate: (lines: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
): Task3CodexHookProbeResult {
  const original = task3SuccessfulClaudePromptProbe();
  const lines = Buffer.from(original.stdout).toString("utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    ...original,
    stdout: Buffer.from(`${mutate(lines).map((line) => JSON.stringify(line)).join("\n")}\n`),
  };
}

function task3ClaudeRuntime() {
  return {
    probePrompt: vi.fn().mockResolvedValue(task3SuccessfulClaudePromptProbe()),
    probeCommand: vi.fn().mockResolvedValue(task3SuccessfulProbe()),
  };
}

function formalStartArgs(): string[] {
  return [
    "task", "start",
    "--project", PROJECT_ID,
    "--repo-id", REPO_ID,
    "--repo-path", "/private/source/control",
    "--issue-node-id", "I_control",
    "--issue-url", "https://github.com/example/control/issues/1",
    "--issue-revision", "2026-08-13T00:00:00Z",
    "--grant", `repo.modify:repository:${REPO_ID}:shared`,
    "--origin-adapter", "codex",
    "--session", "codex-123",
  ];
}

function resolvedFormalStartArgs(): string[] {
  return [
    "task", "start",
    "--resolve-from-checkout", "true",
    "--repo-path", "/private/source/control",
    "--issue-url", "https://github.com/example/control/issues/1",
    "--origin-adapter", "codex",
    "--session", "codex-resolved",
  ];
}

function resolvedTemporaryStartArgs(): string[] {
  return [
    "task", "start",
    "--resolve-from-checkout", "true",
    "--repo-path", "/private/source/control",
    "--temp-alias", "resolved-temp",
    "--goal", "complete the resolved task",
    "--done", "targeted test passes",
    "--scope", "src/control",
    "--origin-adapter", "codex",
    "--session", "codex-resolved",
  ];
}

function recoveryDiscoveryArgs(): string[] {
  return [
    "task", "recover",
    "--action", "status",
    "--resolve-from-checkout", "true",
    "--repo-path", "/private/source/control",
    "--issue-url", "https://github.com/example/control/issues/1",
  ];
}

function childStartArgs(): string[] {
  return [
    "task", "child-start",
    "--parent", TASK_ID,
    "--alias", "local-hardening",
    "--repo-path", "/srv/src/wlan-package",
    "--goal", "Harden local package changes",
    "--done", "host tests pass",
    "--required-for-parent", "true",
    "--grant", `repo.modify:repository:${REPO_ID}:shared`,
    "--origin-adapter", "codex",
    "--session", "codex-local-hardening",
  ];
}

function registerArgs(): string[] {
  return [
    "project", "register",
    "--project", PROJECT_ID,
    "--title", "Control Trial",
    "--objective", "Prove the control flow",
    "--repo-id", REPO_ID,
    "--status", "proposed",
    "--priority", "P2",
    "--health", "unknown",
    "--next-action", "wait:select-first-task",
    "--last-reviewed", "2026-08-13",
  ];
}

function updatedFields() {
  return {
    status: "active" as const,
    priority: "P2" as const,
    health: "unknown" as const,
    next_action: `task:${TASK_ID}`,
    last_reviewed: "2026-08-13",
  };
}

function updateArgs(): string[] {
  return ["project", "update", "--project", PROJECT_ID, "--status", "active", "--next-action", `task:${TASK_ID}`];
}

function nearCliLimitPortfolioSource(): ProjectSnapshotSource {
  const items = Array.from({ length: 23 }, (_, index) => ({
    project_item_id: `PVTI_${index + 1}`,
    source_node_id: `I_${index + 1}`,
    project_id: `prj-project-${index + 1}`,
    title: `Project ${index + 1}`,
    objective: "x".repeat(487),
    repo_ids: [REPO_ID],
    fields: {
      status: "active" as const,
      priority: "P2" as const,
      health: "on-track" as const,
      next_action: "wait:fixture",
      last_reviewed: "2026-08-13",
    },
    stale: false,
  }));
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
    items,
    total_count: items.length,
  };
}

describe("Guard runtime configuration", () => {
  it.each([
    ["missing", {}],
    ["empty", { JHW_GUARD_MODE: "" }],
    ["enforce", { JHW_GUARD_MODE: "enforce" }],
  ])("defaults or accepts exact enforce mode for %s input", (_name, overrides) => {
    expect(loadControlConfig(controlEnv(overrides)).guardMode).toBe("enforce");
  });

  it.each(["invalid", " enforce ", "OBSERVE", "true"])('rejects non-canonical mode %j', (guardMode) => {
    expect(() => loadControlConfig(controlEnv({ JHW_GUARD_MODE: guardMode })))
      .toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });

  it.each([undefined, "", "TRUE", "true "])(
    "rejects observe without exact opt-in %j",
    (allowObserve) => {
      const env = controlEnv({ JHW_GUARD_MODE: "observe" });
      if (allowObserve !== undefined) env.JHW_GUARD_ALLOW_OBSERVE = allowObserve;
      expect(() => loadControlConfig(env)).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
    },
  );

  it("accepts observe only with exact development opt-in", () => {
    expect(loadControlConfig(controlEnv({
      JHW_GUARD_MODE: "observe",
      JHW_GUARD_ALLOW_OBSERVE: "true",
    })).guardMode).toBe("observe");
  });
});

describe("runCli", () => {
  it("registers a Repository through verified source authority under the mutation lock", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "repository", "register", "--repo-id", REPO_ID, "--slug", "example/control", "--repo-path", "/srv/source/control",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.source.registerRepository).toHaveBeenCalledWith({
      repo_id: REPO_ID, slug: "example/control", repository_path: "/srv/source/control",
    });
    expect(dependencies.mutationLock.run).toHaveBeenCalledTimes(1);
    expect(result.stdout).not.toContain("/srv/source/control");
  });

  it("accepts the public opt-in only as the exact literal true", async () => {
    const dependencies = makeCliDependencies();
    const accepted = await runCli([
      "repository", "register", "--repo-id", REPO_ID, "--slug", "example/control",
      "--repo-path", "/srv/source/control", "--allow-public", "true",
    ], dependencies);
    expect(accepted.exitCode).toBe(0);
    expect(dependencies.source.registerRepository).toHaveBeenCalledWith({
      repo_id: REPO_ID, slug: "example/control", repository_path: "/srv/source/control", allow_public: true,
    });

    const rejected = await runCli([
      "repository", "register", "--repo-id", REPO_ID, "--slug", "example/control",
      "--repo-path", "/srv/source/control", "--allow-public", "yes",
    ], makeCliDependencies());
    expect(rejected.exitCode).toBe(2);
  });

  it("exposes the persisted public opt-in state in the registration result", async () => {
    const dependencies = makeCliDependencies();
    vi.mocked(dependencies.source.registerRepository).mockResolvedValueOnce({
      repository: { id: REPO_ID, github_node_id: "R_control", slug: "example/control", allow_public: true },
      created: true,
    });
    const optIn = await runCli([
      "repository", "register", "--repo-id", REPO_ID, "--slug", "example/control",
      "--repo-path", "/srv/source/control", "--allow-public", "true",
    ], dependencies);
    expect(optIn.exitCode).toBe(0);
    expect(JSON.parse(optIn.stdout).result).toMatchObject({ allow_public: true });

    const revoked = await runCli([
      "repository", "register", "--repo-id", REPO_ID, "--slug", "example/control",
      "--repo-path", "/srv/source/control",
    ], dependencies);
    expect(revoked.exitCode).toBe(0);
    expect(JSON.parse(revoked.stdout).result).toMatchObject({ allow_public: false });
  });

  it("resumes an existing immutable Task only after source context validation", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "start", "--task", TASK_ID, "--repo-path", "/srv/source/control", "--session", "codex-resume", "--origin-adapter", "codex",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.source.prepareExistingTask).toHaveBeenCalledWith({
      task_id: TASK_ID, repository_path: "/srv/source/control",
    });
    expect(dependencies.taskService.start).toHaveBeenCalledWith(expect.objectContaining({
      task_id: TASK_ID, task_alias: "example/control#1", session_id: "codex-resume",
    }));
    expect(dependencies.source.registerFormalTask).not.toHaveBeenCalled();
    expect(dependencies.source.registerTemporaryTask).not.toHaveBeenCalled();
  });

  it("starts a checkout-resolved Formal Task with the canonical Task coordinates", async () => {
    const canonicalTask = { ...formalTask(), project_id: "prj-resolved", repo_id: "repo-resolved" };
    const dependencies = makeCliDependencies({
      source: { registerFormalTask: vi.fn().mockResolvedValue({ task: canonicalTask, created: true }) },
    });

    const result = await runCli(resolvedFormalStartArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.source.registerFormalTask).toHaveBeenCalledWith({
      resolve_from_checkout: true,
      repository_path: "/private/source/control",
      issue_url: "https://github.com/example/control/issues/1",
      task_role: "standalone",
    });
    expect(dependencies.taskService.start).toHaveBeenCalledWith(expect.objectContaining({
      task_id: TASK_ID,
      project_id: "prj-resolved",
      repo_id: "repo-resolved",
      session_id: "codex-resolved",
    }));
    expect(dependencies.mutationLock.run).toHaveBeenCalledTimes(1);
  });

  it("starts a checkout-resolved Temporary Task with the canonical Task coordinates", async () => {
    const canonicalTask = { ...temporaryTask(), project_id: "prj-resolved", repo_id: "repo-resolved" };
    const dependencies = makeCliDependencies({
      source: { registerTemporaryTask: vi.fn().mockResolvedValue(canonicalTask) },
    });

    const result = await runCli(resolvedTemporaryStartArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.source.registerTemporaryTask).toHaveBeenCalledWith({
      resolve_from_checkout: true,
      repository_path: "/private/source/control",
      alias: "resolved-temp",
      goal: "complete the resolved task",
      done_conditions: ["targeted test passes"],
      expected_scope: ["src/control"],
    });
    expect(dependencies.taskService.start).toHaveBeenCalledWith(expect.objectContaining({
      task_id: TASK_ID,
      project_id: "prj-resolved",
      repo_id: "repo-resolved",
      session_id: "codex-resolved",
    }));
    expect(dependencies.mutationLock.run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Formal", "--grant", "notion.mutate:notion_database:knowledgeBase:shared", resolvedFormalStartArgs],
    ["Formal", "--depends", `observes:${CHILD_TASK_ID}`, resolvedFormalStartArgs],
    ["Temporary", "--grant", "notion.mutate:notion_database:knowledgeBase:shared", resolvedTemporaryStartArgs],
    ["Temporary", "--depends", `observes:${CHILD_TASK_ID}`, resolvedTemporaryStartArgs],
  ] as const)("rejects checkout-resolved %s caller contract flag %s before source or Claim mutation", async (
    _kind,
    flag,
    value,
    args,
  ) => {
    const dependencies = makeCliDependencies();

    const result = await runCli([...args(), flag, value], dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.source.registerFormalTask).not.toHaveBeenCalled();
    expect(dependencies.source.registerTemporaryTask).not.toHaveBeenCalled();
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it.each(["PROJECT_REPOSITORY_NOT_FOUND", "PROJECT_REPOSITORY_AMBIGUOUS"] as const)(
    "projects checkout resolver association failure %s before Claim creation",
    async (code) => {
      const dependencies = makeCliDependencies();
      vi.mocked(dependencies.source.registerFormalTask).mockRejectedValueOnce(new ControlError(code, "safe"));

      const result = await runCli(resolvedFormalStartArgs(), dependencies);

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr)).toEqual({ error: { code } });
      expect(dependencies.taskService.start).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["rejects false resolver", ["task", "start", "--resolve-from-checkout", "false", "--repo-path", "/private/source/control", "--issue-url", "https://github.com/example/control/issues/1", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects yes resolver", ["task", "start", "--resolve-from-checkout", "yes", "--repo-path", "/private/source/control", "--issue-url", "https://github.com/example/control/issues/1", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects empty resolver", ["task", "start", "--resolve-from-checkout", "", "--repo-path", "/private/source/control", "--issue-url", "https://github.com/example/control/issues/1", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects resolver plus Project", [...resolvedFormalStartArgs(), "--project", PROJECT_ID]],
    ["rejects resolver plus Repository", [...resolvedFormalStartArgs(), "--repo-id", REPO_ID]],
    ["rejects partial Project coordinates", ["task", "start", "--project", PROJECT_ID, "--repo-path", "/private/source/control", "--issue-url", "https://github.com/example/control/issues/1", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects partial Repository coordinates", ["task", "start", "--repo-id", REPO_ID, "--repo-path", "/private/source/control", "--issue-url", "https://github.com/example/control/issues/1", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects no coordinate mode", ["task", "start", "--repo-path", "/private/source/control", "--issue-url", "https://github.com/example/control/issues/1", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects resolver on resume", ["task", "start", "--task", TASK_ID, "--resolve-from-checkout", "true", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects issue node registration on resume", ["task", "start", "--task", TASK_ID, "--issue-node-id", "I_control", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects issue URL registration on resume", ["task", "start", "--task", TASK_ID, "--issue-url", "https://github.com/example/control/issues/1", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects issue revision registration on resume", ["task", "start", "--task", TASK_ID, "--issue-revision", "2026-08-13T00:00:00Z", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects Temporary alias registration on resume", ["task", "start", "--task", TASK_ID, "--temp-alias", "resolved-temp", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects Temporary goal registration on resume", ["task", "start", "--task", TASK_ID, "--goal", "complete the resolved task", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects Temporary done registration on resume", ["task", "start", "--task", TASK_ID, "--done", "targeted test passes", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects Temporary scope registration on resume", ["task", "start", "--task", TASK_ID, "--scope", "src/control", "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects Project coordinates on resume", ["task", "start", "--task", TASK_ID, "--project", PROJECT_ID, "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
    ["rejects Repository coordinates on resume", ["task", "start", "--task", TASK_ID, "--repo-id", REPO_ID, "--repo-path", "/private/source/control", "--session", "codex-invalid", "--origin-adapter", "codex"]],
  ] as const)("%s before source registration or Claim creation", async (_name, argv) => {
    const dependencies = makeCliDependencies();

    const result = await runCli([...argv], dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.source.registerFormalTask).not.toHaveBeenCalled();
    expect(dependencies.source.registerTemporaryTask).not.toHaveBeenCalled();
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it("requires and forwards an exact origin adapter for start, child-start, and takeover", async () => {
    const startDependencies = makeCliDependencies();
    const missing = await runCli([
      "task", "start", "--task", TASK_ID, "--repo-path", "/srv/source/control", "--session", "shared-session",
    ], startDependencies);
    const started = await runCli([
      "task", "start", "--task", TASK_ID, "--repo-path", "/srv/source/control",
      "--session", "shared-session", "--origin-adapter", "codex",
    ], startDependencies);
    const childDependencies = makeCliDependencies();
    const childArgs = childStartArgs();
    childArgs[childArgs.indexOf("--origin-adapter") + 1] = "claude";
    const child = await runCli(childArgs, childDependencies);
    const recoverDependencies = makeCliDependencies();
    const takeover = await runCli([
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "takeover",
      "--session", "shared-session", "--origin-adapter", "gemini",
    ], recoverDependencies);

    expect(missing.exitCode).toBe(2);
    expect(started.exitCode).toBe(0);
    expect(startDependencies.taskService.start).toHaveBeenLastCalledWith(expect.objectContaining({
      origin_adapter: "codex",
      session_id: "shared-session",
    }));
    expect(child.exitCode).toBe(0);
    expect(childDependencies.taskService.start).toHaveBeenLastCalledWith(expect.objectContaining({
      origin_adapter: "claude",
    }));
    expect(takeover.exitCode).toBe(0);
    expect(recoverDependencies.taskService.recover).toHaveBeenLastCalledWith({
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      action: { kind: "takeover", origin_adapter: "gemini", session_id: "shared-session" },
    });
  });

  it("validates the exact resume context before an existing Task can acquire a Claim", async () => {
    const dependencies = makeCliDependencies({
      taskService: {
        resumeContext: vi.fn().mockRejectedValue(new ControlError("REGISTRY_CORRUPT", "invalid committed Handoff")),
      },
    });

    const result = await runCli([
      "task", "start", "--task", TASK_ID, "--repo-path", "/fixture/private-source/control", "--session", "codex-resume", "--origin-adapter", "codex",
    ], dependencies);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "REGISTRY_CORRUPT" } });
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it("does not query historical Handoff generations when exact resume context is unavailable", async () => {
    const historicalHandoff = vi.fn().mockRejectedValue(new Error("historical Handoff lookup must not run"));
    const dependencies = makeCliDependencies({
      taskService: {
        handoff: historicalHandoff,
        resumeContext: vi.fn().mockResolvedValue({ available: false }),
      },
    });

    const result = await runCli([
      "task", "start", "--task", TASK_ID,
      "--repo-path", "/fixture/private-source/control",
      "--session", "codex-resume", "--origin-adapter", "codex",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).not.toHaveProperty("latest_handoff");
    expect(historicalHandoff).not.toHaveBeenCalled();
  });

  it("promotes a temporary Task only through verified Issue authority", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "promote", "--task", TASK_ID, "--repo-path", "/srv/source/control",
      "--issue-url", "https://github.com/example/control/issues/1",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.source.promoteTemporaryTask).toHaveBeenCalledWith({
      task_id: TASK_ID,
      repository_path: "/srv/source/control",
      issue_url: "https://github.com/example/control/issues/1",
    });
    expect(vi.mocked(dependencies.source.promoteTemporaryTask).mock.calls[0]?.[0]).not.toHaveProperty("resolve_from_checkout");
    expect(dependencies.mutationLock.run).toHaveBeenCalledTimes(1);
  });

  it("retrieves bounded Handoff evidence explicitly without acquiring the mutation lock", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli(["task", "handoff", "--task", TASK_ID, "--claim", CLAIM_ID], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.taskService.handoff).toHaveBeenCalledWith(TASK_ID, CLAIM_ID);
    expect(dependencies.mutationLock.run).not.toHaveBeenCalled();
    expect(JSON.parse(result.stdout)).toMatchObject({
      result: { task_id: TASK_ID, claim_id: CLAIM_ID, handoff_pointer: `handoffs/${TASK_ID}/${CLAIM_ID}.md` },
    });
  });

  it("returns a bounded active recovery discovery snapshot without acquiring the mutation lock", async () => {
    const dependencies = makeCliDependencies({
      taskService: {
        recoveryDiscovery: vi.fn().mockResolvedValue({
          state: "active",
          claim: conflictingClaim,
          recovery: {
            process_exists: false,
            worktree_mapped: true,
            dirty: false,
            ahead: 0,
          },
        }),
      },
    });

    const result = await runCli(recoveryDiscoveryArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      command: "task recover",
      result: {
        kind: "resolved",
        task_id: TASK_ID,
        state: "active",
        claim: conflictingClaim,
        recovery: {
          process_exists: false,
          worktree_mapped: true,
          dirty: false,
          ahead: 0,
        },
      },
    });
    expect(dependencies.source.withResolvedExistingFormalTaskReadOnly).toHaveBeenCalledWith({
      repository_path: "/private/source/control",
      issue_url: "https://github.com/example/control/issues/1",
    }, expect.any(Function));
    expect(dependencies.taskService.recoveryDiscovery).toHaveBeenCalledWith(TASK_ID, "open");
    expect(dependencies.mutationLock.run).not.toHaveBeenCalled();
    expect(result.stdout).not.toContain(activeClaim.session_id);
    expect(result.stdout).not.toContain(activeClaim.project_id);
    expect(result.stdout).not.toContain(activeClaim.repo_id);
    expect(result.stdout).not.toContain("/private/source/control");
  });

  it("returns explicit inactive Handoff absence from checkout discovery", async () => {
    const dependencies = makeCliDependencies({
      taskService: {
        recoveryDiscovery: vi.fn().mockResolvedValue({
          state: "inactive",
          handoff: { available: false },
          released: { available: false },
        }),
      },
    });

    const result = await runCli(recoveryDiscoveryArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).toEqual({
      kind: "resolved",
      task_id: TASK_ID,
      state: "inactive",
      handoff: { available: false },
      released: { available: false },
    });
  });

  it("projects released-generation discovery through the read-only resolver without journaling", async () => {
    const released = {
      available: true as const,
      unique_latest: true as const,
      repository_slug: "example/control",
      claim_id: CLAIM_ID,
      status: "completed" as const,
      released_at: "2026-08-13T00:01:00.000Z",
      host: "build-host",
      branch: activeClaim.branch,
      worktree_ref: activeClaim.worktree_ref,
      registry_head: "a".repeat(40),
      history_sha256: "b".repeat(64),
      cleanup: {
        target: "matched" as const,
        snapshot_sha256: "c".repeat(64),
        source_ref: "refs/heads/main",
        source_head: "d".repeat(40),
        worktree_head: "e".repeat(40),
      },
    };
    const journal = { append: vi.fn().mockRejectedValue(new Error("must not write")) };
    const dependencies = makeCliDependencies({
      journal,
      taskService: { recoveryDiscovery: vi.fn().mockResolvedValue({
        state: "inactive", handoff: { available: false }, released,
      }) },
    });
    const result = await runCli(recoveryDiscoveryArgs(), dependencies);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).toEqual({
      kind: "resolved", task_id: TASK_ID, state: "inactive", handoff: { available: false }, released,
    });
    expect(dependencies.source.withResolvedExistingFormalTaskReadOnly).toHaveBeenCalledOnce();
    expect(dependencies.source.withResolvedExistingFormalTask).not.toHaveBeenCalled();
    expect(journal.append).not.toHaveBeenCalled();
    expect(dependencies.boardJournal.append).not.toHaveBeenCalled();
    expect(dependencies.mutationLock.run).not.toHaveBeenCalled();
  });

  it.each(["source", "discovery"] as const)("keeps failed recovery discovery read-only at the %s boundary", async (boundary) => {
    const journal = { append: vi.fn() };
    const dependencies = makeCliDependencies({
      journal,
      ...(boundary === "source" ? { source: {
        withResolvedExistingFormalTaskReadOnly: vi.fn().mockRejectedValue(new ControlError("REGISTRY_MOVED_DURING_READ", "private diagnostic")),
      } } : { taskService: {
        recoveryDiscovery: vi.fn().mockRejectedValue(new ControlError("REGISTRY_MOVED_DURING_READ", "private diagnostic")),
      } }),
    });
    const result = await runCli(recoveryDiscoveryArgs(), dependencies);
    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stderr).error.code).toBe("REGISTRY_MOVED_DURING_READ");
    expect(journal.append).not.toHaveBeenCalled();
    expect(dependencies.boardJournal.append).not.toHaveBeenCalled();
  });

  it.each([
    { available: true, unique_latest: false },
    { available: false, session_id: "private-session" },
    { available: false, repository_path: "/private/backup" },
  ])("rejects malformed released discovery metadata without leaking or journaling it", async (released) => {
    const journal = { append: vi.fn() };
    const dependencies = makeCliDependencies({ journal, taskService: {
      recoveryDiscovery: vi.fn().mockResolvedValue({ state: "inactive", handoff: { available: false }, released }),
    } });
    const result = await runCli(recoveryDiscoveryArgs(), dependencies);
    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stderr).error.code).toBe("INVALID_RECOVERY_RESULT");
    expect(result.stdout + result.stderr).not.toContain("private");
    expect(journal.append).not.toHaveBeenCalled();
  });

  it("bounds inactive discovery Handoff sections and excludes internal Handoff fields", async () => {
    const sections = Object.fromEntries([
      "Progress Since Last Checkpoint",
      "Git State",
      "Validation",
      "Failures and Dead Ends",
      "Exact Next Step",
      "Related ADR and Evidence",
    ].map((name) => [name, "\\".repeat(2_000)]));
    const dependencies = makeCliDependencies({
      taskService: {
        recoveryDiscovery: vi.fn().mockResolvedValue({
          state: "inactive",
          handoff: { available: true, handoff: handoffResult(sections) },
          released: { available: false },
        }),
      },
    });

    const result = await runCli(recoveryDiscoveryArgs(), dependencies);
    const handoff = JSON.parse(result.stdout).result.handoff;

    expect(result.exitCode).toBe(0);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(12 * 1024);
    expect(handoff.truncated).toBe(true);
    expect(Object.keys(handoff).sort()).toEqual([
      "available", "claim_id", "generated_at", "handoff_pointer", "sections", "truncated",
    ]);
    expect(Object.keys(handoff.sections)).toEqual(Object.keys(sections));
    expect(result.stdout).not.toContain("source_task_revision");
  });

  it.each([
    ["false resolver", [
      "task", "recover", "--action", "status", "--resolve-from-checkout", "false",
      "--repo-path", "/private/source/control", "--issue-url", "https://github.com/example/control/issues/1",
    ]],
    ["missing resolver", [
      "task", "recover", "--action", "status", "--repo-path", "/private/source/control",
      "--issue-url", "https://github.com/example/control/issues/1",
    ]],
    ["missing checkout", [
      "task", "recover", "--action", "status", "--resolve-from-checkout", "true",
      "--issue-url", "https://github.com/example/control/issues/1",
    ]],
    ["missing Issue", [
      "task", "recover", "--action", "status", "--resolve-from-checkout", "true",
      "--repo-path", "/private/source/control",
    ]],
    ["exact Task mixed in", [...recoveryDiscoveryArgs(), "--task", TASK_ID]],
    ["exact Claim mixed in", [...recoveryDiscoveryArgs(), "--expect", CLAIM_ID]],
    ["session mixed in", [...recoveryDiscoveryArgs(), "--session", "private-session"]],
    ["adapter mixed in", [...recoveryDiscoveryArgs(), "--origin-adapter", "codex"]],
    ["worktree ref mixed in", [...recoveryDiscoveryArgs(), "--worktree-ref", activeClaim.worktree_ref]],
    ["takeover action", recoveryDiscoveryArgs().map((value) => value === "status" ? "takeover" : value)],
    ["force-end action", recoveryDiscoveryArgs().map((value) => value === "status" ? "force-end" : value)],
  ] as const)("rejects recovery discovery with %s before calling source or Task ports", async (_name, argv) => {
    const dependencies = makeCliDependencies();

    const result = await runCli([...argv], dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.source.withResolvedExistingFormalTaskReadOnly).not.toHaveBeenCalled();
    expect(dependencies.taskService.recoveryDiscovery).not.toHaveBeenCalled();
  });

  it.each(["handoff", "resume"] as const)("keeps escaped %s Handoff JSON within the 12 KiB CLI envelope", async (kind) => {
    const sections = Object.fromEntries([
      "Progress Since Last Checkpoint",
      "Git State",
      "Validation",
      "Failures and Dead Ends",
      "Exact Next Step",
      "Related ADR and Evidence",
    ].map((name) => [name, "\\".repeat(2_000)]));
    const journal = { append: vi.fn().mockRejectedValue(new Error("injected journal gap")) };
    const bounded = handoffResult(sections);
    const dependencies = makeCliDependencies({
      journal,
      taskService: {
        handoff: vi.fn().mockResolvedValue(bounded),
        resumeContext: vi.fn().mockResolvedValue({ available: true, handoff: bounded }),
      },
    });
    const argv = kind === "handoff"
      ? ["task", "handoff", "--task", TASK_ID, "--claim", CLAIM_ID]
      : ["task", "start", "--task", TASK_ID, "--repo-path", "/fixture/private-source/control", "--session", "codex-resume", "--origin-adapter", "codex"];

    const result = await runCli(argv, dependencies);
    const payload = JSON.parse(result.stdout);
    const summary = kind === "handoff" ? payload.result : payload.result.latest_handoff;

    expect(result.exitCode).toBe(0);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(12 * 1024);
    expect(summary.truncated).toBe(true);
    expect(Object.keys(summary.sections)).toEqual(Object.keys(sections));
    expect(payload.journal_warning).toEqual({ code: "JOURNAL_WRITE_FAILED" });
  });

  // The branch and worktree ref here carry slashes on purpose: they are the
  // only diagnosis a Claim conflict gives anyone, and redaction that reached
  // them would leave the operator with a code and nothing to act on.
  it("returns stable JSON and exit code 4 for a Claim conflict", async () => {
    const stateDir = temporaryDirectory("jhw-cli-conflict-");
    const conflictingClaim = {
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      host: "build-host",
      branch: "task/000000000001-control-task",
      worktree_ref: "wt-000000000001-control-task",
      started_at: "2026-08-13T00:00:00.000Z",
    };
    const dependencies = makeCliDependencies({
      stateDir,
      taskService: {
        start: async () => {
          throw new ControlError("TASK_ALREADY_CLAIMED", "occupied with raw-secret-message", {
            conflicting_claim: conflictingClaim,
            session_id: "codex-secret-session",
            repository_path: "/private/source/control",
            token: "secret-token",
          });
        },
      },
    });

    const result = await runCli(formalStartArgs(), dependencies);
    const journal = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");

    expect(result.exitCode).toBe(4);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "TASK_ALREADY_CLAIMED", conflicting_claim: conflictingClaim },
    });
    expect(`${result.stderr}${journal}`).not.toContain("codex-secret-session");
    expect(`${result.stderr}${journal}`).not.toContain("secret-token");
    expect(`${result.stderr}${journal}`).not.toContain("raw-secret-message");
    expect(`${result.stderr}${journal}`).not.toContain("/private/source/control");
    expect(JSON.parse(journal)).toMatchObject({ ok: false, error_code: "TASK_ALREADY_CLAIMED" });
    expect(JSON.parse(journal)).not.toHaveProperty("error_reason");
  });

  it("returns bounded owner coordinates and exit code 4 for exact session occupancy", () => {
    const conflictingClaim = {
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      host: "build-host",
      branch: "task/000000000001-control-task",
      worktree_ref: "wt-000000000001-control-task",
      started_at: "2026-08-13T00:00:00.000Z",
    };
    const result = controlErrorResult(new ControlError(
      "TASK_SESSION_BUSY",
      "occupied with raw-secret-message",
      {
        conflicting_claim: conflictingClaim,
        session_id: "codex-secret-session",
        repository_path: "/private/source/control",
        token: "secret-token",
      },
    ), "task start");

    expect(result.exitCode).toBe(4);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "TASK_SESSION_BUSY", conflicting_claim: conflictingClaim },
    });
    expect(result.stderr).not.toContain("codex-secret-session");
    expect(result.stderr).not.toContain("secret-token");
    expect(result.stderr).not.toContain("raw-secret-message");
    expect(result.stderr).not.toContain("/private/source/control");
  });

  it("emits only the bounded Registry lock holder summary", () => {
    const result = controlErrorResult(new ControlError("LOCK_CONTENDED", "private diagnostic", {
      reason: "registry_state_lock",
      lock_holder: {
        command: "preflight",
        acquired_at: "2026-08-29T00:00:00.000Z",
        elapsed_ms: 30_012,
        pid_state: "alive",
      },
      pid: 12345,
      session_id: "private-session",
      repository_path: "/private/repository",
    }));

    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "LOCK_CONTENDED",
        reason: "registry_state_lock",
        lock_holder: {
          command: "preflight",
          acquired_at: "2026-08-29T00:00:00.000Z",
          elapsed_ms: 30_012,
          pid_state: "alive",
        },
      },
    });
    expect(result.stderr).not.toContain("12345");
    expect(result.stderr).not.toContain("private-session");
    expect(result.stderr).not.toContain("/private/repository");
  });

  it("drops a malformed Registry lock holder instead of forwarding extra fields", () => {
    const result = controlErrorResult(new ControlError("LOCK_CONTENDED", "private diagnostic", {
      reason: "registry_state_lock",
      lock_holder: {
        command: "preflight",
        acquired_at: "2026-08-29T00:00:00.000Z",
        elapsed_ms: 30_012,
        pid_state: "alive",
        pid: 12345,
      },
    }));

    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "LOCK_CONTENDED", reason: "registry_state_lock" },
    });
  });

  it.each([
    ["TASK_ALREADY_CLAIMED", "missing", undefined],
    ["TASK_SESSION_BUSY", "missing", undefined],
    ["TASK_ALREADY_CLAIMED", "extra-field", {
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      host: "build-host",
      branch: "task/control",
      worktree_ref: "wt-control",
      started_at: "2026-08-13T00:00:00.000Z",
      session_id: "must-reject-extra-field",
    }],
    ["TASK_SESSION_BUSY", "extra-field", {
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      host: "build-host",
      branch: "task/control",
      worktree_ref: "wt-control",
      started_at: "2026-08-13T00:00:00.000Z",
      session_id: "must-reject-extra-field",
    }],
  ] as const)("fails closed for %s when Claim-conflict coordinates are %s", async (code, _shape, conflicting_claim) => {
    const result = await runCli(formalStartArgs(), makeCliDependencies({
      taskService: {
        start: async () => {
          throw new ControlError(code, "occupied", {
            ...(conflicting_claim ? { conflicting_claim } : {}),
          });
        },
      },
    }));

    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code } });
    expect(result.stderr).not.toContain("must-reject-extra-field");
  });

  it("emits the schema-pinned reason for a Handoff retry conflict and journals it", async () => {
    const stateDir = temporaryDirectory("jhw-cli-reason-");
    const result = await runCli([
      "task", "finish", "--task", TASK_ID, "--claim", CLAIM_ID, "--status", "handoff", "--validation", "npm test: pass",
    ], makeCliDependencies({
      stateDir,
      taskService: {
        finish: async () => {
          throw new ControlError("HANDOFF_RETRY_CONFLICT", "Committed Handoff conflicts with current Git evidence", {
            handoff_path: "/registry/handoffs/committed.md",
            reason: "git_identity_changed",
          });
        },
      },
    }));
    const journal = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "HANDOFF_RETRY_CONFLICT", reason: "git_identity_changed" },
    });
    expect(result.stderr).not.toContain("registry");
    expect(JSON.parse(journal)).toMatchObject({
      ok: false,
      error_code: "HANDOFF_RETRY_CONFLICT",
      error_reason: "git_identity_changed",
    });
  });

  it("carries the reason that tells a malformed handoff copy apart from operator work", () => {
    const result = controlErrorResult(new ControlError(
      "WORKTREE_DIRTY",
      "Refusing to remove a worktree whose handoff copy is not a plain file",
      {
        worktree_ref: "wt-000000000001-control-task",
        dirty_files: [".ai/handoff.md"],
        reason: "handoff_copy_not_plain_file",
      },
    ));

    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "WORKTREE_DIRTY", reason: "handoff_copy_not_plain_file" },
    });
  });

  it("emits a safe offending worktree ref for a mapped-worktree ambiguity", () => {
    const result = controlErrorResult(new ControlError(
      "WORKTREE_MAPPING_AMBIGUOUS",
      "private diagnostic",
      {
        reason: "mapping_duplicate",
        worktree_ref: "wt-duplicate-takeover",
        path: "/private/repository",
      },
    ));

    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "WORKTREE_MAPPING_AMBIGUOUS",
        reason: "mapping_duplicate",
        worktree_ref: "wt-duplicate-takeover",
      },
    });
    expect(result.stderr).not.toContain("/private/repository");
  });

  it.each([
    ["missing reason", { worktree_ref: "wt-missing-reason" }],
    ["foreign registered reason", { reason: "git_identity_changed", worktree_ref: "wt-foreign-reason" }],
    ["missing worktree ref", { reason: "mapping_duplicate" }],
    ["absolute worktree ref", { reason: "mapping_target_invalid", worktree_ref: "/private/repository" }],
    ["control character in worktree ref", { reason: "mapping_target_invalid", worktree_ref: "wt-control\nforged" }],
    ["wrong worktree ref prefix", { reason: "mapping_target_invalid", worktree_ref: "not-a-worktree-ref" }],
  ])("omits the whole ambiguity diagnostic for an invalid pair: %s", (_label, details) => {
    const result = controlErrorResult(new ControlError(
      "WORKTREE_MAPPING_AMBIGUOUS",
      "private diagnostic",
      details,
    ));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "WORKTREE_MAPPING_AMBIGUOUS" } });
  });

  it("does not emit a worktree ref for an unrelated error code", () => {
    const result = controlErrorResult(new ControlError(
      "WORKTREE_DIRTY",
      "private diagnostic",
      { worktree_ref: "wt-safe-but-unrelated" },
    ));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "WORKTREE_DIRTY" } });
  });

  it.each([
    42,
    "worktree moved underneath",
    "task/branch-moved",
    "GIT_IDENTITY_CHANGED",
    "x",
    "_leading_underscore",
    "git_identity_change", // a plausible typo: the shape allows it, only membership rejects it
  ])("fails closed instead of emitting a reason that is not in the registered vocabulary: %s", (reason) => {
    const result = controlErrorResult(new ControlError("HANDOFF_RETRY_CONFLICT", "conflict", { reason }));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "HANDOFF_RETRY_CONFLICT" } });
  });

  it("emits only a bounded diagnostic summary for COMMAND_FAILED", () => {
    const result = controlErrorResult(new ControlError(
      "COMMAND_FAILED",
      "raw internal message",
      {
        command: "git",
        args: ["status", "--porcelain"],
        exitCode: 128,
        stdout: "not-for-operator",
        stderr: `fatal: cannot open /private/repository\n${"한".repeat(300)}`,
        cause: "low-level-cause",
      },
    ));

    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "COMMAND_FAILED",
        detail: {
          command: "git",
          exit_code: 128,
          stderr_head: `fatal: cannot open [REDACTED]\n${"한".repeat(160)}`,
        },
      },
    });
    expect(Buffer.byteLength(JSON.parse(result.stderr).error.detail.stderr_head, "utf8")).toBe(510);
    expect(result.stderr).not.toContain("--porcelain");
    expect(result.stderr).not.toContain("not-for-operator");
    expect(result.stderr).not.toContain("low-level-cause");
    expect(result.stderr).not.toContain("/private/repository");
  });

  it.each([512, 513])("caps COMMAND_FAILED stderr at 512 UTF-8 bytes for a %i-byte input", (length) => {
    const result = controlErrorResult(new ControlError("COMMAND_FAILED", "git failed", {
      command: "git",
      args: [],
      exitCode: 1,
      stdout: "",
      stderr: "x".repeat(length),
    }));
    const detail = JSON.parse(result.stderr).error.detail;

    expect(detail.stderr_head).toBe("x".repeat(Math.min(length, 512)));
    expect(Buffer.byteLength(detail.stderr_head, "utf8")).toBe(Math.min(length, 512));
  });

  it.each([
    { command: "git", exitCode: 128, stderr: "untrusted stderr" },
    { command: "git", args: ["status"], exitCode: 128, stderr: "untrusted stderr" },
    { command: "git", args: ["status"], exitCode: null },
  ])("does not project COMMAND_FAILED detail without a complete ProcessRunner failure shape: %j", (details) => {
    const result = controlErrorResult(new ControlError("COMMAND_FAILED", "generic failure", details));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "COMMAND_FAILED" } });
    expect(result.stderr).not.toContain("untrusted stderr");
  });

  it("emits command and null exit code for a complete ProcessRunner spawn failure", () => {
    const result = controlErrorResult(new ControlError("COMMAND_FAILED", "spawn failure", {
      command: "git",
      args: ["status"],
      exitCode: null,
      cause: "spawn ENOENT",
    }));

    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "COMMAND_FAILED",
        detail: { command: "git", exit_code: null },
      },
    });
    expect(result.stderr).not.toContain("status");
    expect(result.stderr).not.toContain("spawn ENOENT");
  });

  it("journals the emitted COMMAND_FAILED diagnostic summary", async () => {
    const stateDir = temporaryDirectory("jhw-cli-command-failed-");
    const privatePaths = [
      String.raw`\\build-host\private\repository`,
      String.raw`\\?\C:\private\repository`,
      "//build-host/private/repository",
    ];
    const result = await runCli(["portfolio", "status"], makeCliDependencies({
      stateDir,
      portfolio: {
        status: vi.fn().mockRejectedValue(new ControlError("COMMAND_FAILED", "git failed", {
          command: "git",
          args: ["status", "--porcelain"],
          exitCode: 128,
          stdout: "",
          stderr: `fatal: ${privatePaths.join(" ")}`,
        })),
      },
    }));
    const journal = JSON.parse(await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8"));
    const detail = {
      command: "git",
      exit_code: 128,
      stderr_head: "fatal: [REDACTED] [REDACTED] [REDACTED]",
    };

    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "COMMAND_FAILED", detail },
    });
    expect(journal).toMatchObject({
      command: "portfolio status",
      ok: false,
      error_code: "COMMAND_FAILED",
      error_detail: detail,
    });
    for (const privatePath of privatePaths) {
      expect(`${result.stderr}${JSON.stringify(journal)}`).not.toContain(privatePath);
    }
  });

  it("keeps the escaped COMMAND_FAILED journal row within the 4 KiB line limit", async () => {
    const stateDir = temporaryDirectory("jhw-cli-command-failed-escaping-");
    const result = await runCli(["portfolio", "status"], makeCliDependencies({
      stateDir,
      portfolio: {
        status: vi.fn().mockRejectedValue(new ControlError("COMMAND_FAILED", "git failed", {
          command: "git",
          args: [],
          exitCode: 1,
          stdout: "",
          stderr: "\u0000".repeat(512),
        })),
      },
    }));
    const rawJournal = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");
    const journal = JSON.parse(rawJournal);

    expect(result.stderr).not.toContain("journal_warning");
    expect(Buffer.byteLength(rawJournal, "utf8")).toBeLessThanOrEqual(4096);
    expect(journal.error_detail.stderr_head).toBe("\u0000".repeat(512));
  });

  it("emits only the six bounded coordinates of an unmapped Claim that blocks a lookup", async () => {
    const blocking = {
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      host: "build-host",
      branch: "task/control",
      worktree_ref: "wt-control",
      started_at: "2026-08-13T00:00:00.000Z",
    };
    const throwing = (conflicting_claim: Record<string, unknown>) => makeCliDependencies({
      taskService: {
        start: async () => {
          throw new ControlError("WORKTREE_NOT_MAPPED", "raw-secret-message", { conflicting_claim });
        },
      },
    });

    const result = await runCli(formalStartArgs(), throwing(blocking));
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "WORKTREE_NOT_MAPPED", conflicting_claim: blocking } });
    const widened = await runCli(formalStartArgs(), throwing({ ...blocking, session_id: "private-session" }));
    expect(JSON.parse(widened.stderr)).toEqual({ error: { code: "WORKTREE_NOT_MAPPED" } });
  });

  it("never emits conflicting_claim for unrelated errors", async () => {
    const result = await runCli(formalStartArgs(), makeCliDependencies({
      taskService: {
        start: async () => {
          throw new ControlError("COMMAND_FAILED", "raw-secret-message", {
            conflicting_claim: {
              task_id: TASK_ID,
              claim_id: CLAIM_ID,
              host: "build-host",
              branch: "task/control",
              worktree_ref: "wt-control",
              started_at: "2026-08-13T00:00:00.000Z",
            },
          });
        },
      },
    }));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "COMMAND_FAILED" } });
    expect(result.stderr).not.toContain("conflicting_claim");
  });

  it("never writes tokens to output or the measurement journal", async () => {
    const stateDir = temporaryDirectory("jhw-cli-");
    const result = await runCli(["portfolio", "status"], makeCliDependencies({
      stateDir,
      env: { GH_PROJECT_TOKEN: "secret-token" },
    }));

    const journal = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");
    expect(`${result.stdout}${result.stderr}${journal}`).not.toContain("secret-token");
    expect((await stat(join(stateDir, "pilot-journal.jsonl"))).mode & 0o777).toBe(0o600);
  });

  // The record is deliberately allowed to fail without failing registration,
  // so the only way an operator learns the store stopped working is here.
  it("rides a registration-record warning out on the successful result", async () => {
    for (const code of [
      "REGISTRATION_RECORD_UNREADABLE",
      "REGISTRATION_RECORD_UNWRITABLE",
      "REGISTRATION_RECORD_AT_CAPACITY",
    ] as const) {
      const dependencies = makeCliDependencies({ registrationRecordWarning: { code } });

      const result = await runCli(registerArgs(), dependencies);

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        result: { project_id: PROJECT_ID },
        registration_record_warning: { code },
      });
    }
  });

  // The record is written before the field writes, so a registration that fails
  // afterwards has already lost its coordinates — and the retry the runbook
  // prescribes is the one that would pay for it.
  it("rides the warning out on a failed registration too", async () => {
    const dependencies = makeCliDependencies({
      registrationRecordWarning: { code: "REGISTRATION_RECORD_UNREADABLE" },
      portfolio: {
        registerProject: vi.fn().mockRejectedValue(
          new ControlError("PROJECT_REGISTRATION_UNSETTLED", "did not settle"),
        ),
      },
    });

    const result = await runCli(registerArgs(), dependencies);

    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "PROJECT_REGISTRATION_UNSETTLED" },
      registration_record_warning: { code: "REGISTRATION_RECORD_UNREADABLE" },
    });
    expect(result.stdout).toBe("");
  });

  it("leaves a successful registration unmarked when the record did its job", async () => {
    const result = await runCli(registerArgs(), makeCliDependencies());

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).not.toHaveProperty("registration_record_warning");
  });

  // Both warnings ride the same result, and the journal one must not drop the
  // other while rewriting the payload.
  it("keeps both warnings when the journal fails during a degraded registration", async () => {
    const dependencies = makeCliDependencies({
      registrationRecordWarning: { code: "REGISTRATION_RECORD_AT_CAPACITY" },
      journal: { append: vi.fn().mockRejectedValue(new Error("injected journal failure")) },
    });

    const result = await runCli(registerArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      registration_record_warning: { code: "REGISTRATION_RECORD_AT_CAPACITY" },
      journal_warning: { code: "JOURNAL_WRITE_FAILED" },
    });
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });

  it("keeps authoritative success coordinates when the derived journal append fails", async () => {
    const dependencies = makeCliDependencies({
      journal: { append: vi.fn().mockRejectedValue(new Error("injected journal failure")) },
    });

    const result = await runCli(formalStartArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.taskService.start).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      result: { claim: { task_id: TASK_ID, claim_id: CLAIM_ID } },
      journal_warning: { code: "JOURNAL_WRITE_FAILED" },
    });
    expect(`${result.stdout}${result.stderr}`).not.toContain("injected journal failure");
  });

  it("reserves enough portfolio output for a journal-gap warning without crossing 12 KiB", async () => {
    const portfolio = new PortfolioService({
      projectClient: { readAll: async () => nearCliLimitPortfolioSource() },
      repositories: { listRepositories: async () => [] },
      stateDir: "/unused",
    });
    const dependencies = makeCliDependencies({
      portfolio: { status: portfolio.status.bind(portfolio) },
      journal: { append: vi.fn().mockRejectedValue(new Error("injected journal failure")) },
    });

    const result = await runCli(["portfolio", "status"], dependencies);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ journal_warning: { code: "JOURNAL_WRITE_FAILED" } });
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });

  it("keeps the original command error when its derived journal append also fails", async () => {
    const dependencies = makeCliDependencies({
      taskService: { status: vi.fn().mockRejectedValue(new ControlError("CLAIM_MISMATCH", "untrusted detail")) },
      journal: { append: vi.fn().mockRejectedValue(new Error("injected journal failure")) },
    });

    const result = await runCli(["task", "status", "--task", TASK_ID, "--claim", CLAIM_ID], dependencies);

    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "CLAIM_MISMATCH" },
      journal_warning: { code: "JOURNAL_WRITE_FAILED" },
    });
    expect(`${result.stdout}${result.stderr}`).not.toContain("untrusted detail");
    expect(`${result.stdout}${result.stderr}`).not.toContain("injected journal failure");
  });

  it("rejects unknown flags and mixed formal/temporary task inputs before calling services", async () => {
    const dependencies = makeCliDependencies();

    const unknown = await runCli(["task", "status", "--task", TASK_ID, "--bogus", "x"], dependencies);
    const mixed = await runCli([
      ...formalStartArgs(),
      "--temp-alias", "control-temp",
      "--goal", "do not persist",
      "--done", "test",
      "--scope", "src/control",
    ], dependencies);
    const invalidId = await runCli(["task", "status", "--task", "tsk-a"], dependencies);

    expect(unknown.exitCode).toBe(2);
    expect(mixed.exitCode).toBe(2);
    expect(invalidId.exitCode).toBe(2);
    expect(dependencies.taskService.status).not.toHaveBeenCalled();
    expect(dependencies.catalog.registerFormalTask).not.toHaveBeenCalled();
    expect(dependencies.catalog.registerTemporaryTask).not.toHaveBeenCalled();
  });

  it("starts a formal task without echoing its repository path or issue input", async () => {
    const stateDir = temporaryDirectory("jhw-cli-");
    const dependencies = makeCliDependencies({ stateDir });

    const result = await runCli(formalStartArgs(), dependencies);
    const journal = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");

    expect(result.exitCode).toBe(0);
    expect(dependencies.source.registerFormalTask).toHaveBeenCalledWith(expect.objectContaining({
      project_id: PROJECT_ID,
      repo_id: REPO_ID,
      expected_issue_node_id: "I_control",
      task_role: "standalone",
      grants: [{
        capability: "repo.modify",
        resource: { kind: "repository", id: REPO_ID },
        coordination: "shared",
      }],
      dependencies: [],
    }));
    expect(dependencies.taskService.start).toHaveBeenCalledWith(expect.objectContaining({
      task_id: TASK_ID,
      repository_path: "/private/source/control",
    }));
    expect(`${result.stdout}${result.stderr}${journal}`).not.toContain("/private/source/control");
    expect(`${result.stdout}${result.stderr}${journal}`).not.toContain("I_control");
  });

  it("composes Catalog board contracts with the production BoardService authority port", async () => {
    const stateDir = temporaryDirectory("jhw-cli-authority-");
    const dependencies = createCliDependencies({
      HOME: stateDir,
      JHW_REGISTRY_DIR: join(stateDir, "registry"),
      JHW_WORKTREE_ROOT: join(stateDir, "worktrees"),
      JHW_CONTROL_STATE_DIR: join(stateDir, "state"),
      JHW_BUILD_HOST: "build-host",
      JHW_GITHUB_OWNER: "example",
      JHW_PROJECT_NUMBER: "1",
      JHW_REGISTRY_REPOSITORY: "example/registry",
      JHW_PREFLIGHT_PROJECT_ITEM_ID: "PVTI_trial",
      JHW_PREFLIGHT_REGISTRY_ISSUE_NUMBER: "1",
    });
    await dependencies.boardService.register({
      board_id: "wlan-target-board",
      interfaces: [],
      session: "codex-authority",
    });
    const contract = {
      version: 1 as const,
      task_id: TASK_ID,
      grants: [{
        capability: "board.execute" as const,
        resource: { kind: "board" as const, id: "wlan-target-board" },
        coordination: "exclusive" as const,
      }],
      dependencies: [],
    };
    const authority = (dependencies.catalog as unknown as { contractAuthority: ContractAuthorityPort }).contractAuthority;

    await expect(authority.assertKnownContract({ ...formalTask(), work_contract: contract }, contract)).resolves.toBeUndefined();
  });

  it("rejects a new Task without grants before registration or Claim mutation", async () => {
    const dependencies = makeCliDependencies();
    const args = formalStartArgs();
    args.splice(args.indexOf("--grant"), 2);

    const result = await runCli(args, dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.source.registerFormalTask).not.toHaveBeenCalled();
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it("registers a child through Catalog and immediately claims its generated identity", async () => {
    const child = childTask();
    const childClaim = { ...activeClaim, task_id: child.id, task_alias: child.aliases[0] };
    const dependencies = makeCliDependencies({
      taskService: { start: vi.fn().mockResolvedValue({ ...started, claim: childClaim }) },
    });

    const result = await runCli([
      "task", "child-start",
      "--parent", TASK_ID,
      "--alias", "local-hardening",
      "--repo-path", "/srv/src/wlan-package",
      "--goal", "Harden local package changes",
      "--done", "host tests pass",
      "--required-for-parent", "true",
      "--grant", `repo.modify:repository:${REPO_ID}:shared`,
      "--grant", `git.commit:repository:${REPO_ID}:shared`,
      "--origin-adapter", "codex",
      "--session", "codex-local-hardening",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.catalog.registerChildTask).toHaveBeenCalledWith({
      parent_task_id: TASK_ID,
      alias: "local-hardening",
      required_for_parent: true,
      goal: "Harden local package changes",
      done_conditions: ["host tests pass"],
      grants: [
        {
          capability: "git.commit",
          resource: { kind: "repository", id: REPO_ID },
          coordination: "shared",
        },
        {
          capability: "repo.modify",
          resource: { kind: "repository", id: REPO_ID },
          coordination: "shared",
        },
      ],
      dependencies: [],
    });
    expect(dependencies.taskService.start).toHaveBeenCalledWith({
      task_id: CHILD_TASK_ID,
      task_alias: "local-hardening",
      project_id: PROJECT_ID,
      repo_id: REPO_ID,
      origin_adapter: "codex",
      session_id: "codex-local-hardening",
      repository_path: "/srv/src/wlan-package",
    });
    expect(JSON.parse(result.stdout).result.task).toMatchObject({ task_id: CHILD_TASK_ID, parent_task_id: TASK_ID });
  });

  it("retains the registered child coordinate alongside worktree Claim recovery coordinates", async () => {
    const secretPath = "/private/worktree/secret";
    const dependencies = makeCliDependencies({
      taskService: {
        start: vi.fn().mockRejectedValue(new ControlError("WORKTREE_PATH_EXISTS", "failed", {
          task_id: CHILD_TASK_ID,
          claim_id: CLAIM_ID,
          claim_state: "released",
          path: secretPath,
        })),
      },
    });

    const result = await runCli(childStartArgs(), dependencies);

    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "WORKTREE_PATH_EXISTS",
        retained_claim: { task_id: CHILD_TASK_ID, claim_id: CLAIM_ID, state: "released" },
        retained_task: { task_id: CHILD_TASK_ID },
      },
    });
    expect(result.stderr).not.toContain(secretPath);
  });

  it("does not emit retained_task when child registration itself fails", async () => {
    const dependencies = makeCliDependencies({
      catalog: {
        registerChildTask: vi.fn().mockRejectedValue(new ControlError("TASK_PARENT_REQUIRED", "missing parent", {
          path: "/private/registry/task",
          retained_task: { task_id: CHILD_TASK_ID },
        })),
      },
    });

    const result = await runCli(childStartArgs(), dependencies);

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "TASK_PARENT_REQUIRED" } });
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it("fails closed instead of emitting an invalid retained_task coordinate", () => {
    const result = controlErrorResult(new ControlError("TASK_SESSION_BUSY", "busy", {
      retained_task: { task_id: "../not-a-task" },
    }));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "TASK_SESSION_BUSY" } });
  });

  it("does not call TaskService.start when source reuse rejects explicit contract intent", async () => {
    const dependencies = makeCliDependencies({
      source: {
        registerFormalTask: vi.fn().mockRejectedValue(new ControlError("TASK_CONTRACT_MISMATCH", "stored contract differs")),
      },
    });

    const result = await runCli(formalStartArgs(), dependencies);

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "TASK_CONTRACT_MISMATCH" } });
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it("defaults an omitted required-for-parent flag to true before child registration", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "child-start",
      "--parent", TASK_ID,
      "--alias", "local-hardening",
      "--repo-path", "/srv/src/wlan-package",
      "--goal", "Harden local package changes",
      "--done", "host tests pass",
      "--grant", `repo.modify:repository:${REPO_ID}:shared`,
      "--origin-adapter", "codex",
      "--session", "codex-local-hardening",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.catalog.registerChildTask).toHaveBeenCalledWith(expect.objectContaining({
      required_for_parent: true,
    }));
  });

  it.each([
    ["256-byte", "s".repeat(256)],
    ["multibyte-overflow", "가".repeat(86)],
    ["control-character", "codex\u0007child"],
  ])("rejects a %s child session before Registry or Claim mutation", async (_case, session) => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "child-start",
      "--parent", TASK_ID,
      "--alias", "local-hardening",
      "--repo-path", "/srv/src/wlan-package",
      "--goal", "Harden local package changes",
      "--done", "host tests pass",
      "--required-for-parent", "true",
      "--grant", `repo.modify:repository:${REPO_ID}:shared`,
      "--session", session,
    ], dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.catalog.registerChildTask).not.toHaveBeenCalled();
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it("rejects missing or malformed child fields before Catalog mutation", async () => {
    for (const tail of [
      [],
      ["--required-for-parent", "yes", "--grant", `repo.modify:repository:${REPO_ID}:shared`],
    ]) {
      const dependencies = makeCliDependencies();
      const result = await runCli([
        "task", "child-start", "--parent", TASK_ID, "--alias", "local-hardening",
        "--repo-path", "/srv/src/wlan-package", "--goal", "Harden local package changes",
        "--done", "host tests pass", "--session", "codex-local-hardening", ...tail,
      ], dependencies);
      expect(result.exitCode).toBe(2);
      expect(dependencies.catalog.registerChildTask).not.toHaveBeenCalled();
      expect(dependencies.taskService.start).not.toHaveBeenCalled();
    }
  });

  it("rejects a missing child session before the child record is written", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "child-start", "--parent", TASK_ID, "--alias", "local-hardening",
      "--repo-path", "/srv/src/wlan-package", "--goal", "Harden local package changes",
      "--done", "host tests pass", "--required-for-parent", "true",
      "--grant", `repo.modify:repository:${REPO_ID}:shared`,
    ], dependencies);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr)).not.toHaveProperty("error.retained_task");
    expect(dependencies.catalog.registerChildTask).not.toHaveBeenCalled();
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it.each([
    ["--project", PROJECT_ID],
    ["--repo-id", REPO_ID],
    ["--issue-node-id", "I_control"],
    ["--issue-url", "https://github.com/example/control/issues/1"],
    ["--issue-revision", "2026-08-13T00:00:00Z"],
    ["--temp-alias", "control-temp"],
    ["--goal", "goal"],
    ["--done", "done"],
    ["--scope", "src/control"],
    ["--role", "standalone"],
    ["--grant", `repo.modify:repository:${REPO_ID}:shared`],
    ["--depends", `observes:${CHILD_TASK_ID}`],
  ])("rejects registration/contract flag %s on existing Task start", async (flag, input) => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "start", "--task", TASK_ID, "--repo-path", "/srv/source/control",
      "--session", "codex-resume", "--origin-adapter", "codex", flag, input,
    ], dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.source.prepareExistingTask).not.toHaveBeenCalled();
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
  });

  it("configures an inactive Task contract without inventing a Task identity", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "contract", "--task", TASK_ID, "--role", "parent",
      "--grant", `repo.modify:repository:${REPO_ID}:shared`,
      "--depends", `observes:${CHILD_TASK_ID}`,
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.catalog.configureInactiveTask).toHaveBeenCalledWith({
      task_id: TASK_ID,
      task_role: "parent",
      work_contract: {
        version: 1,
        task_id: TASK_ID,
        grants: [{
          capability: "repo.modify",
          resource: { kind: "repository", id: REPO_ID },
          coordination: "shared",
        }],
        dependencies: [{ relation: "observes", task_id: CHILD_TASK_ID }],
      },
    });
  });

  it("surfaces active-Claim contract replacement refusal without starting or releasing a Claim", async () => {
    const dependencies = makeCliDependencies({
      catalog: { configureInactiveTask: vi.fn().mockRejectedValue(new ControlError("TASK_CONTRACT_ACTIVE", "active")) },
    });
    const result = await runCli([
      "task", "contract", "--task", TASK_ID, "--role", "standalone",
      "--grant", `repo.modify:repository:${REPO_ID}:shared`,
    ], dependencies);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "TASK_CONTRACT_ACTIVE" } });
    expect(dependencies.taskService.start).not.toHaveBeenCalled();
    expect(dependencies.taskService.finish).not.toHaveBeenCalled();
  });

  it("records structured completion readiness without closing or releasing the Claim", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "task", "completion-ready", "--task", TASK_ID, "--claim", CLAIM_ID,
      "--integration-validation", "host tests pass",
      "--integration-validation", "integration smoke passes",
      "--child-disposition", `${CHILD_TASK_ID}:accepted-risk`,
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.taskService.markCompletionReady).toHaveBeenCalledWith({
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      integration_validation: ["host tests pass", "integration smoke passes"],
      child_dispositions: [{ task_id: CHILD_TASK_ID, disposition: "accepted-risk" }],
    });
    expect(dependencies.taskService.finish).not.toHaveBeenCalled();
  });

  it.each([
    ["task", "finish", "--task", TASK_ID, "--claim", CLAIM_ID, "--status", "completed", "--outcome", "shipped", "--validation", "pass", "--integration-validation", "must reject"],
    ["task", "status", "--task", TASK_ID, "--claim", CLAIM_ID, "--child-disposition", `${CHILD_TASK_ID}:superseded`],
  ])("rejects completion evidence fields outside completion-ready", async (...args) => {
    const dependencies = makeCliDependencies();
    const result = await runCli(args, dependencies);
    expect(result.exitCode).toBe(2);
    expect(dependencies.taskService.markCompletionReady).not.toHaveBeenCalled();
    expect(dependencies.taskService.finish).not.toHaveBeenCalled();
  });

  it("preserves the same-Claim completion evidence refusal from TaskService", async () => {
    const dependencies = makeCliDependencies({
      taskService: { finish: vi.fn().mockRejectedValue(new ControlError("COMPLETION_EVIDENCE_REQUIRED", "missing")) },
    });
    const result = await runCli([
      "task", "finish", "--task", TASK_ID, "--claim", CLAIM_ID,
      "--status", "completed", "--outcome", "shipped", "--validation", "pass",
    ], dependencies);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "COMPLETION_EVIDENCE_REQUIRED" } });
  });

  it("resolves an omitted status Claim through ClaimService without exposing host paths", async () => {
    const dependencies = makeCliDependencies();

    const result = await runCli(["task", "status", "--task", TASK_ID], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.claimService.getActive).toHaveBeenCalledWith(TASK_ID);
    expect(dependencies.taskService.status).toHaveBeenCalledWith(TASK_ID, CLAIM_ID);
    expect(result.stdout).not.toContain("/private");
  });

  it.each([
    [
      "none",
      { project_id: PROJECT_ID, repo_id: REPO_ID, match: "none", repository_path: "/private/none" },
      { kind: "resolved", project_id: PROJECT_ID, repo_id: REPO_ID, match: "none" },
    ],
    [
      "unique current owner",
      {
        project_id: PROJECT_ID,
        repo_id: REPO_ID,
        match: "unique",
        task: { task_id: TASK_ID, kind: "temporary", lifecycle: "active" },
        claim: {
          task_id: TASK_ID,
          claim_id: CLAIM_ID,
          host: "build-host",
          branch: activeClaim.branch,
          worktree_ref: activeClaim.worktree_ref,
          started_at: activeClaim.started_at,
          session_id: "must-not-project",
        },
        relation: { session_match: true, worktree_match: true, owner: "current" },
        repository_path: "/private/current",
      },
      {
        kind: "resolved",
        project_id: PROJECT_ID,
        repo_id: REPO_ID,
        match: "unique",
        task: { task_id: TASK_ID, kind: "temporary", lifecycle: "active" },
        claim: {
          task_id: TASK_ID,
          claim_id: CLAIM_ID,
          host: "build-host",
          branch: activeClaim.branch,
          worktree_ref: activeClaim.worktree_ref,
          started_at: activeClaim.started_at,
        },
        relation: { session_match: true, worktree_match: true, owner: "current" },
      },
    ],
    [
      "unique mismatch owner",
      {
        project_id: PROJECT_ID,
        repo_id: REPO_ID,
        match: "unique",
        task: { task_id: TASK_ID, kind: "formal", issue_url: "https://github.com/example/control/issues/1", task_role: "standalone" },
        claim: {
          task_id: TASK_ID,
          claim_id: CLAIM_ID,
          host: "build-host",
          branch: activeClaim.branch,
          worktree_ref: activeClaim.worktree_ref,
          started_at: activeClaim.started_at,
        },
        relation: { session_match: false, worktree_match: true, owner: "mismatch" },
      },
      {
        kind: "resolved",
        project_id: PROJECT_ID,
        repo_id: REPO_ID,
        match: "unique",
        task: { task_id: TASK_ID, kind: "formal", issue_url: "https://github.com/example/control/issues/1", task_role: "standalone" },
        claim: {
          task_id: TASK_ID,
          claim_id: CLAIM_ID,
          host: "build-host",
          branch: activeClaim.branch,
          worktree_ref: activeClaim.worktree_ref,
          started_at: activeClaim.started_at,
        },
        relation: { session_match: false, worktree_match: true, owner: "mismatch" },
      },
    ],
    [
      "ambiguous",
      { project_id: PROJECT_ID, repo_id: REPO_ID, match: "ambiguous", candidate_count: 2, claim: activeClaim },
      { kind: "resolved", project_id: PROJECT_ID, repo_id: REPO_ID, match: "ambiguous", candidate_count: 2 },
    ],
  ])("projects checkout-resolved current status %s without service extras", async (_label, currentContext, expected) => {
    const dependencies = makeCliDependencies({
      taskService: { currentContext: vi.fn().mockResolvedValue(currentContext) },
    });

    const result = await runCli(currentStatusArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).toEqual(expected);
    expect(JSON.parse(result.stdout).result).not.toHaveProperty("repository_path");
    expect(JSON.parse(result.stdout).result).not.toHaveProperty("repository_slug");
    expect(JSON.parse(result.stdout).result).not.toHaveProperty("claim.session_id");
    expect(dependencies.taskService.currentContext).toHaveBeenCalledWith(expect.objectContaining({
      repository_slug: "example/control",
    }));
  });

  it.each([
    ["missing session", currentStatusArgs().slice(0, -2)],
    ["false resolver", currentStatusArgs().map((v) => v === "true" ? "false" : v)],
    ["mixed exact mode", [...currentStatusArgs(), "--task", TASK_ID]],
    ["mixed claim", [...currentStatusArgs(), "--claim", CLAIM_ID]],
    ["relative root", currentStatusArgs().map((v) => v === "/srv/jhw/control-worktree" ? "relative" : v)],
  ])("rejects current status mode: %s", async (_label, argv) => {
    const dependencies = makeCliDependencies();

    const result = await runCli(argv, dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.taskService.currentContext).not.toHaveBeenCalled();
  });

  it("does not expose current status session or private paths", async () => {
    const result = await runCli(currentStatusArgs(), makeCliDependencies());
    const output = `${result.stdout}${result.stderr}`;

    expect(output).not.toContain("private-session-value");
    expect(output).not.toContain("/srv/jhw/control-worktree");
    expect(output).not.toContain("/private/service-result");
    expect(output).not.toContain("must-not-project");
  });

  it("classifies only lifecycle mutations for host locking", () => {
    expect(requiresMutationLock(["task", "start"])).toBe(true);
    expect(requiresMutationLock(["task", "child-start"])).toBe(true);
    expect(requiresMutationLock(["task", "contract"])).toBe(true);
    expect(requiresMutationLock(["task", "completion-ready"])).toBe(true);
    expect(requiresMutationLock(["task", "finish"])).toBe(true);
    expect(requiresMutationLock(["task", "recover", "--action", "takeover"])).toBe(true);
    expect(requiresMutationLock(["task", "recover", "--action", "cleanup"])).toBe(true);
    expect(requiresMutationLock(["task", "recover", "--action", "repair-mapping"])).toBe(true);
    expect(requiresMutationLock(["project", "register"])).toBe(true);
    expect(requiresMutationLock(["project", "update"])).toBe(true);
    expect(requiresMutationLock(["preflight"])).toBe(false);
    expect(requiresMutationLock(["task", "status"])).toBe(false);
    expect(requiresMutationLock(currentStatusArgs())).toBe(false);
    expect(requiresMutationLock(["task", "recover", "--action", "status"])).toBe(false);
    expect(requiresMutationLock(["portfolio", "status"])).toBe(false);
    expect(requiresMutationLock(["portfolio", "export"])).toBe(true);
  });

  it("locks portfolio export, but neither portfolio status nor the whole preflight", async () => {
    const mutationLock = { run: vi.fn(async <T>(callback: () => Promise<T>) => callback()) };
    const dependencies = makeCliDependencies({ mutationLock });

    const preflight = await runCli(["preflight"], dependencies);
    const status = await runCli(["portfolio", "status"], dependencies);
    const exported = await runCli(["portfolio", "export"], dependencies);

    expect(preflight.exitCode).toBe(0);
    expect(status.exitCode).toBe(0);
    expect(exported.exitCode).toBe(0);
    expect(mutationLock.run).toHaveBeenCalledTimes(1);
    expect(mutationLock.run).toHaveBeenCalledWith(expect.any(Function), { command: "portfolio export" });
  });

  it("reports Registry lock contention inside preflight with the lock exit code and its holder", async () => {
    const journal = { append: vi.fn() };
    const holder = {
      command: "task start", acquired_at: "2026-08-13T00:00:00.000Z", elapsed_ms: 30_012, pid_state: "alive",
    };
    const result = await runCli(["preflight"], makeCliDependencies({
      journal,
      preflight: {
        run: async () => {
          throw new ControlError("LOCK_CONTENDED", "private diagnostic", { reason: "registry_state_lock", lock_holder: holder });
        },
      },
    }));

    expect(result.exitCode).toBe(75);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "LOCK_CONTENDED", reason: "registry_state_lock", lock_holder: holder },
    });
    expect(journal.append).toHaveBeenCalledWith(expect.objectContaining({
      command: "preflight", ok: false, error_code: "LOCK_CONTENDED", error_reason: "registry_state_lock",
    }));
  });

  it.each([
    ["LOCK_CONTENDED", 75],
    ["LOCK_SPAWN_FAILED", 1],
    ["LOCK_ACQUIRE_FAILED", 1],
  ] as const)("journals stable %s lock failures before a mutation runs", async (code, expectedExit) => {
    const journal = { append: vi.fn() };
    const mutationLock = {
      run: vi.fn(async () => { throw new ControlError(code, "untrusted lock diagnostic"); }),
    };
    const dependencies = makeCliDependencies({ mutationLock, journal });

    const result = await runCli(registerArgs(), dependencies);

    expect(result.exitCode).toBe(expectedExit);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code } });
    expect(dependencies.portfolio.registerProject).not.toHaveBeenCalled();
    expect(journal.append).toHaveBeenCalledWith(expect.objectContaining({ command: "project register", ok: false, error_code: code }));
  });

  it("maps immediate contention to exit 75 and appends one complete journal event per concurrent command", async () => {
    const stateDir = temporaryDirectory("jhw-cli-contention-");
    const mutationLock = new MutationLock(lockConfig(stateDir), {}, immediateContentionRuntime());
    const dependencies = makeCliDependencies({ stateDir, mutationLock });
    const args = registerArgs();

    const results = await Promise.all(Array.from({ length: 20 }, () => runCli(args, dependencies)));
    const lines = (await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8")).trim().split("\n");

    expect(results).toHaveLength(20);
    for (const result of results) {
      expect(result.exitCode).toBe(75);
      expect(JSON.parse(result.stderr)).toEqual({ error: { code: "LOCK_CONTENDED" } });
    }
    expect(lines).toHaveLength(20);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ command: "project register", error_code: "LOCK_CONTENDED" });
    }
  });

  it("requires a non-unknown revision for Handoff and an outcome for completion", async () => {
    const dependencies = makeCliDependencies();
    const common = ["task", "finish", "--task", TASK_ID, "--claim", CLAIM_ID, "--validation", "npm test: pass"];

    const handoff = await runCli([...common, "--status", "handoff", "--source-task-revision", "unknown"], dependencies);
    const completed = await runCli([...common, "--status", "completed", "--outcome", "  "], dependencies);

    expect(handoff.exitCode).toBe(2);
    expect(completed.exitCode).toBe(2);
    expect(dependencies.taskService.finish).not.toHaveBeenCalled();
  });

  it.each(["0", "-1", "NaN", "Infinity"])("rejects invalid active-work-minutes %s before service or journal mutation", async (minutes) => {
    const journal = { append: vi.fn() };
    const dependencies = makeCliDependencies({ journal });

    const result = await runCli([
      "task", "finish",
      "--task", TASK_ID,
      "--claim", CLAIM_ID,
      "--status", "completed",
      "--outcome", "shipped",
      "--validation", "targeted test",
      "--active-work-minutes", minutes,
    ], dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.taskService.finish).not.toHaveBeenCalled();
    expect(journal.append).not.toHaveBeenCalled();
  });

  it("records active work minutes without writing validation text to the journal", async () => {
    const stateDir = temporaryDirectory("jhw-cli-");
    const dependencies = makeCliDependencies({ stateDir });
    const validation = "validation must not enter journal";

    const result = await runCli([
      "task", "finish",
      "--task", TASK_ID,
      "--claim", CLAIM_ID,
      "--status", "completed",
      "--outcome", "shipped",
      "--validation", validation,
      "--active-work-minutes", "12.5",
    ], dependencies);
    const journal = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(journal)).toMatchObject({
      command: "task finish",
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      active_work_minutes: 12.5,
      ok: true,
    });
    expect(journal).not.toContain(validation);
  });

  it("retains active-work minutes in the journal when finish fails after parsing", async () => {
    const stateDir = temporaryDirectory("jhw-cli-");
    const result = await runCli([
      "task", "finish",
      "--task", TASK_ID,
      "--claim", CLAIM_ID,
      "--status", "completed",
      "--outcome", "shipped",
      "--validation", "targeted test",
      "--active-work-minutes", "9",
    ], makeCliDependencies({
      stateDir,
      taskService: { finish: async () => { throw new ControlError("REMOTE_DIVERGED", "stale remote"); } },
    }));
    const journal = JSON.parse(await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8"));

    expect(result.exitCode).toBe(75);
    expect(journal).toMatchObject({
      command: "task finish",
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      active_work_minutes: 9,
      ok: false,
      error_code: "REMOTE_DIVERGED",
    });
  });

  it.each([
    ["resume source", "source", "prepareExistingTask", [
      "task", "start", "--task", TASK_ID, "--repo-path", "/private/checkout",
      "--origin-adapter", "codex", "--session", "private-resume-session",
    ], false],
    ["resume context", "taskService", "resumeContext", [
      "task", "start", "--task", TASK_ID, "--repo-path", "/private/checkout",
      "--origin-adapter", "codex", "--session", "private-resume-session",
    ], false],
    ["resume start", "taskService", "start", [
      "task", "start", "--task", TASK_ID, "--repo-path", "/private/checkout",
      "--origin-adapter", "codex", "--session", "private-resume-session",
    ], false],
    ["status", "taskService", "status", ["task", "status", "--task", TASK_ID, "--claim", CLAIM_ID], true],
    ["handoff", "taskService", "handoff", ["task", "handoff", "--task", TASK_ID, "--claim", CLAIM_ID], true],
    ["recovery status", "taskService", "recover", [
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "status",
    ], true],
    ["takeover", "taskService", "recover", [
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "takeover",
      "--origin-adapter", "codex", "--session", "private-resume-session",
    ], true],
    ["assert-owner", "taskService", "assertOwner", ["task", "assert-owner", "--task", TASK_ID, "--claim", CLAIM_ID], true],
    ["contract", "catalog", "configureInactiveTask", [
      "task", "contract", "--task", TASK_ID, "--role", "standalone",
      "--grant", "repo.modify:repository:repo-control:shared",
    ], false],
    ["completion-ready", "taskService", "markCompletionReady", [
      "task", "completion-ready", "--task", TASK_ID, "--claim", CLAIM_ID,
      "--integration-validation", "private-validation-text",
    ], true],
    ["promotion", "source", "promoteTemporaryTask", [
      "task", "promote", "--task", TASK_ID, "--repo-path", "/private/checkout",
      "--issue-url", "https://github.com/example/control/issues/1",
    ], false],
  ] as const)("retains parsed failure journal coordinates for %s", async (_name, port, method, args, hasClaim) => {
    const stateDir = temporaryDirectory("jhw-cli-failure-journal-");
    const result = await runCli([...args], makeCliDependencies({
      stateDir,
      [port]: { [method]: async () => { throw new ControlError("REMOTE_DIVERGED", "private-error-text"); } },
    }));

    expect(result.exitCode).toBe(75);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "REMOTE_DIVERGED" } });
    const text = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");
    const rows = text.trim().split("\n").map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      command: `task ${args[1]}`,
      started_at: "2026-08-13T00:00:00.000Z",
      finished_at: "2026-08-13T00:00:00.000Z",
      elapsed_ms: 0,
      ok: false,
      error_code: "REMOTE_DIVERGED",
      payload_bytes: Buffer.byteLength(result.stderr),
      task_id: TASK_ID,
      ...(hasClaim ? { claim_id: CLAIM_ID } : {}),
    });
    for (const privateValue of ["/private/checkout", "private-resume-session", "private-validation-text", "private-error-text"]) {
      expect(text).not.toContain(privateValue);
    }
  });

  it.each([
    ["unknown flag", ["--unexpected", "value"]],
    ["duplicate task", ["--task", TASK_ID]],
    ["invalid claim", ["--claim", "not-a-claim"]],
  ] as const)("does not journal rejected Task arguments: %s", async (_name, extra) => {
    const stateDir = temporaryDirectory("jhw-cli-rejected-journal-");
    const result = await runCli(["task", "status", "--task", TASK_ID, ...extra], makeCliDependencies({ stateDir }));

    expect(result.exitCode).toBe(2);
    await expect(readFile(join(stateDir, "pilot-journal.jsonl"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not retain journal coordinates before sensitive-data validation", async () => {
    const stateDir = temporaryDirectory("jhw-cli-sensitive-journal-");
    const result = await runCli([
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID,
      "--action", "takeover", "--origin-adapter", "codex", "--session", "configured-private-value",
    ], makeCliDependencies({ stateDir, env: { GH_TOKEN: "configured-private-value" } }));

    expect(result.exitCode).toBe(1);
    const text = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");
    const row = JSON.parse(text);
    expect(row.ok).toBe(false);
    expect(row).not.toHaveProperty("task_id");
    expect(row).not.toHaveProperty("claim_id");
    expect(text).not.toContain("configured-private-value");
  });

  // The CLI checks the flags before any service runs, so it has to name the field
  // itself: otherwise a protected value is refused without a reason.
  const finishArgs = ["task", "finish", "--task", TASK_ID, "--claim", CLAIM_ID, "--status"];
  const readyArgs = ["task", "completion-ready", "--task", TASK_ID, "--claim", CLAIM_ID];
  it.each([
    ["field_outcome", [...finishArgs, "completed", "--validation", "ok", "--outcome", "VALUE"]],
    ["field_source_task_revision", [...finishArgs, "handoff", "--validation", "ok", "--source-task-revision", "VALUE"]],
    ["field_progress", [...finishArgs, "handoff", "--validation", "ok", "--progress", "VALUE"]],
    ["field_failures", [...finishArgs, "handoff", "--validation", "ok", "--failures", "VALUE"]],
    ["field_next_step", [...finishArgs, "handoff", "--validation", "ok", "--next-step", "VALUE"]],
    ["field_related_adr_and_evidence", [...finishArgs, "handoff", "--validation", "ok", "--related-adr-and-evidence", "VALUE"]],
    ["field_validation_1", [...finishArgs, "abandoned", "--validation", "VALUE"]],
    ["field_validation_2", [...finishArgs, "abandoned", "--validation", "ok", "--validation", "VALUE"]],
    ["field_validation_2", [...finishArgs, "abandoned", "--validation", " ", "--validation", "ok", "--validation", "VALUE"]],
    ["field_integration_validation_2", [...readyArgs, "--integration-validation", "ok", "--integration-validation", "VALUE"]],
  ])("names %s when a protected value reaches the CLI", async (reason, argv) => {
    const finish = vi.fn();
    const markCompletionReady = vi.fn();
    const stateDir = temporaryDirectory("jhw-cli-refused-field-");
    const secret = "configured-private-value";
    const dependencies = makeCliDependencies({ stateDir, env: { GH_TOKEN: secret } });

    const result = await runCli(argv.map((entry) => entry.replace("VALUE", `has ${secret} inside`)), {
      ...dependencies,
      taskService: { ...dependencies.taskService, finish, markCompletionReady } as unknown as CliDependencies["taskService"],
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "SENSITIVE_DATA_REJECTED", reason } });
    const text = await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8");
    expect(JSON.parse(text)).toMatchObject({ ok: false, error_code: "SENSITIVE_DATA_REJECTED", error_reason: reason });
    expect(text + result.stdout + result.stderr).not.toContain(secret);
    expect(finish).not.toHaveBeenCalled();
    expect(markCompletionReady).not.toHaveBeenCalled();
  });

  it("names the field that holds the operator's state directory", async () => {
    const stateDir = temporaryDirectory("jhw-cli-refused-state-");
    const result = await runCli([...finishArgs, "abandoned", "--validation", "ok", "--validation", `see ${stateDir}/a`],
      makeCliDependencies({ stateDir }));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "SENSITIVE_DATA_REJECTED", reason: "field_validation_2" } });
    expect(result.stderr).not.toContain(stateDir);
  });

  it("keeps a protected value in a coordinate flag free of a field name", async () => {
    const stateDir = temporaryDirectory("jhw-cli-refused-coordinate-");
    const result = await runCli([
      "task", "finish", "--task", "configured-private-value", "--claim", CLAIM_ID, "--status", "abandoned", "--validation", "ok",
    ], makeCliDependencies({ stateDir, env: { GH_TOKEN: "configured-private-value" } }));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "SENSITIVE_DATA_REJECTED" } });
  });

  it("keeps lock failure precedence without journaling unparsed Task coordinates", async () => {
    const stateDir = temporaryDirectory("jhw-cli-lock-journal-");
    const result = await runCli([
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "cleanup",
    ], makeCliDependencies({
      stateDir,
      mutationLock: { run: async () => { throw new ControlError("LOCK_CONTENDED", "busy"); } },
    }));

    expect(result.exitCode).toBe(75);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "LOCK_CONTENDED" } });
    const row = JSON.parse(await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8"));
    expect(row).toMatchObject({ command: "task recover", ok: false, error_code: "LOCK_CONTENDED" });
    expect(row).not.toHaveProperty("task_id");
    expect(row).not.toHaveProperty("claim_id");
  });

  it("surfaces only retained Claim coordinates when task start reports a retained Claim", async () => {
    const dependencies = makeCliDependencies({
      taskService: {
        start: async () => {
          throw new ControlError("COMMAND_FAILED", "git failed at /private/secret", {
            task_id: TASK_ID,
            claim_id: CLAIM_ID,
            claim_state: "active",
            path: "/private/secret",
          });
        },
      },
    });

    const result = await runCli(formalStartArgs(), dependencies);
    const parsed = JSON.parse(result.stderr);

    expect(parsed).toMatchObject({ error: { code: "COMMAND_FAILED", retained_claim: { task_id: TASK_ID, claim_id: CLAIM_ID, state: "active" } } });
    expect(result.stderr).not.toContain("/private/secret");
  });

  it("passes one explicit approved registration payload without hidden defaults", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([
      "project", "register",
      "--project", "prj-example",
      "--title", "Example",
      "--objective", "Prove the trial flow",
      "--repo-id", "repo-example",
      "--status", "proposed",
      "--priority", "P2",
      "--health", "unknown",
      "--next-action", "wait:select-first-task",
      "--last-reviewed", "2026-08-13",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.portfolio.registerProject).toHaveBeenCalledWith({
      project_id: "prj-example",
      title: "Example",
      objective: "Prove the trial flow",
      repo_ids: ["repo-example"],
      fields: {
        status: "proposed",
        priority: "P2",
        health: "unknown",
        next_action: "wait:select-first-task",
        last_reviewed: "2026-08-13",
      },
    });
    expect(result.stdout).not.toContain("Prove the trial flow");
  });

  it("rejects oversized Project coordinates at the result schema boundary", async () => {
    const dependencies = makeCliDependencies({
      portfolio: {
        registerProject: vi.fn().mockResolvedValue({
          project_id: PROJECT_ID,
          project_item_id: `PVTI_${"a".repeat(20_000)}`,
          source_node_id: `DI_${"b".repeat(20_000)}`,
        }),
      },
    });

    const result = await runCli(registerArgs(), dependencies);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "INVALID_PROJECT_REGISTRATION_RESULT" } });
    expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });

  it("rejects any remaining oversized read-only command envelope", async () => {
    const dependencies = makeCliDependencies({
      taskService: {
        status: vi.fn().mockResolvedValue({
          active: { ...activeClaim, host: "h".repeat(20_000) },
          worktree: {
            branch: activeClaim.branch,
            worktree_ref: activeClaim.worktree_ref,
            head_sha: "0123456789abcdef",
            dirty: false,
            dirty_files: [],
            ahead: 0,
            behind: 0,
          },
        }),
      },
    });

    const result = await runCli(["task", "status", "--task", TASK_ID, "--claim", CLAIM_ID], dependencies);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "CLI_OUTPUT_TOO_LARGE" } });
    expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });

  // Each argument list is paired with a label so vitest passes the list as one
  // value instead of spreading it, and so a failure names the case.
  it.each([
    ["a missing required flag", registerArgs().filter((_, index) => index < 4 || index > 5)],
    ["an unknown flag", [...registerArgs(), "--base-sha", "a".repeat(40)]],
    ["an invalid calendar date", [...registerArgs().slice(0, -1), "2026-02-30"]],
  ])("rejects registration input with %s before the port", async (_label, args) => {
    const dependencies = makeCliDependencies();
    const result = await runCli(args, dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.portfolio.registerProject).not.toHaveBeenCalled();
  });

  it("passes only the explicitly supplied operating fields to the update port", async () => {
    const dependencies = makeCliDependencies();

    const result = await runCli(updateArgs(), dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.portfolio.updateProject).toHaveBeenCalledWith({
      project_id: PROJECT_ID,
      fields: { status: "active", next_action: `task:${TASK_ID}` },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      command: "project update",
      result: {
        project_id: PROJECT_ID,
        project_item_id: "PVTI_control",
        source_node_id: "DI_control",
        fields: updatedFields(),
      },
    });
  });

  it.each([
    ["project", "update", "--project", PROJECT_ID],
    ["project", "update", "--project", PROJECT_ID, "--title", "Renamed"],
    ["project", "update", "--project", PROJECT_ID, "--last-reviewed", "2026-02-30"],
    ["project", "update", "--status", "active"],
    ["project", "update", "--project", PROJECT_ID, "--status", ""],
    ["project", "update", "--project", PROJECT_ID, "--next-action", "   "],
    ["project", "update", "--project", PROJECT_ID, "--priority", "P1", "--priority", "P2"],
    ["project", "update", "--project", PROJECT_ID, "--next-action", "--status"],
  ])("rejects an empty, identity-bearing, or invalid update patch before the port", async (...args) => {
    const dependencies = makeCliDependencies();

    const result = await runCli(args, dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.portfolio.updateProject).not.toHaveBeenCalled();
  });

  it("rejects an update result that is oversized or names another Project", async () => {
    for (const invalid of [
      { project_id: PROJECT_ID, project_item_id: `PVTI_${"a".repeat(20_000)}`, source_node_id: "DI_control", fields: updatedFields() },
      { project_id: "prj-other", project_item_id: "PVTI_control", source_node_id: "DI_control", fields: updatedFields() },
    ]) {
      const dependencies = makeCliDependencies({
        portfolio: { updateProject: vi.fn().mockResolvedValue(invalid) },
      });

      const result = await runCli(updateArgs(), dependencies);

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr)).toEqual({ error: { code: "INVALID_PROJECT_UPDATE_RESULT" } });
      expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(12 * 1024);
    }
  });

  it("allows an optional session for status/force-end recovery without echoing a takeover session", async () => {
    const replacement = {
      ...activeClaim,
      claim_id: "clm-0198e748-3a00-7000-8000-000000000003",
      session_id: "codex-new",
      host: "new-host",
    };
    const dependencies = makeCliDependencies({
      taskService: {
        recover: vi.fn()
          .mockResolvedValueOnce({
            kind: "status",
            active: activeClaim,
            process_exists: false,
            worktree_mapped: true,
            dirty: false,
            ahead: 0,
            session_end: {
              status: "recorded",
              origin_adapter: "codex",
              occurred_at: "2026-08-25T01:02:00.000Z",
            },
          })
          .mockResolvedValueOnce({ kind: "force-end", history: { ...activeClaim, status: "force-ended", released_at: "2026-08-13T00:01:00.000Z" } })
          .mockResolvedValueOnce({ kind: "takeover", active: replacement, history: { ...replacement, status: "taken-over", released_at: "2026-08-13T00:01:00.000Z" } }),
      },
    });

    const status = await runCli(["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "status", "--session", "optional-session"], dependencies);
    const forceEnd = await runCli(["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "force-end", "--session", "optional-session"], dependencies);
    const takeover = await runCli([
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "takeover",
      "--session", "codex-new", "--origin-adapter", "codex",
    ], dependencies);
    const newClaim = JSON.parse(takeover.stdout).result.active.claim_id;
    const owner = await runCli(["task", "assert-owner", "--task", TASK_ID, "--claim", newClaim], dependencies);

    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout).result.session_end).toEqual({
      status: "recorded",
      origin_adapter: "codex",
      occurred_at: "2026-08-25T01:02:00.000Z",
    });
    expect(forceEnd.exitCode).toBe(0);
    expect(takeover.exitCode).toBe(0);
    expect(dependencies.taskService.recover).toHaveBeenNthCalledWith(1, { task_id: TASK_ID, claim_id: CLAIM_ID, action: { kind: "status" } });
    expect(dependencies.taskService.recover).toHaveBeenNthCalledWith(2, { task_id: TASK_ID, claim_id: CLAIM_ID, action: { kind: "force-end" } });
    expect(dependencies.taskService.recover).toHaveBeenNthCalledWith(3, {
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      action: { kind: "takeover", origin_adapter: "codex", session_id: "codex-new" },
    });
    expect(JSON.parse(takeover.stdout)).toMatchObject({
      result: { kind: "takeover", active: { task_id: TASK_ID, claim_id: replacement.claim_id } },
    });
    expect(takeover.stdout).not.toContain("codex-new");
    expect(takeover.stdout).not.toContain("new-host");
    expect(newClaim).toBe(replacement.claim_id);
    expect(owner.exitCode).toBe(0);
    expect(dependencies.taskService.assertOwner).toHaveBeenLastCalledWith(TASK_ID, replacement.claim_id);
  });

  it("routes exact released-generation cleanup through locked Task recovery", async () => {
    const cleanup = {
      kind: "cleanup" as const,
      history: { ...activeClaim, status: "completed", released_at: "2026-08-13T00:01:00.000Z" },
      worktree: { removed: true, recovered: true, lifecycle: "removed" as const },
    };
    const mutationLock = { run: vi.fn(async <T>(callback: () => Promise<T>) => callback()) };
    const dependencies = makeCliDependencies({
      mutationLock,
      taskService: { recover: vi.fn().mockResolvedValue(cleanup) },
    });

    const result = await runCli([
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "cleanup",
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.taskService.recover).toHaveBeenCalledWith({
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      action: { kind: "cleanup" },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ result: { kind: "cleanup", task_id: TASK_ID } });
    expect(mutationLock.run).toHaveBeenCalledTimes(1);
  });

  it("passes a private cleanup proof only to the locked service and projects safe cleanup evidence", async () => {
    const proofPath = "/private/cleanup evidence/proof.json";
    const journal = { append: vi.fn() };
    const dependencies = makeCliDependencies({ journal, taskService: {
      recover: vi.fn().mockResolvedValue({
        kind: "cleanup", history: { ...activeClaim, status: "completed", released_at: "2026-08-13T00:01:00.000Z" },
        worktree: { removed: true, recovered: false, lifecycle: "removed", cleanup_policy: "historical-exact-patch-v1",
          branch_preserved: true, proof_sha256: "a".repeat(64), private_path: proofPath },
      }),
    } });
    const result = await runCli(["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID,
      "--action", "cleanup", "--cleanup-proof", proofPath], dependencies);
    expect(result.exitCode).toBe(0);
    expect(dependencies.taskService.recover).toHaveBeenCalledWith({
      task_id: TASK_ID, claim_id: CLAIM_ID, action: { kind: "cleanup", cleanup_proof: proofPath },
    });
    expect(JSON.parse(result.stdout).result).toEqual({
      kind: "cleanup", task_id: TASK_ID, claim_id: CLAIM_ID, worktree_ref: activeClaim.worktree_ref,
      removed: true, recovered: false, lifecycle: "removed", cleanup_policy: "historical-exact-patch-v1",
      branch_preserved: true, proof_sha256: "a".repeat(64),
    });
    expect(dependencies.mutationLock.run).toHaveBeenCalledOnce();
    expect(journal.append).toHaveBeenCalledOnce();
    expect(result.stdout + result.stderr + JSON.stringify(journal.append.mock.calls)).not.toContain(proofPath);
  });

  it.each(["status", "takeover", "force-end", "repair-mapping"])("rejects cleanup proof for %s before a service call", async (action) => {
    const dependencies = makeCliDependencies();
    const result = await runCli(["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID,
      "--action", action, "--cleanup-proof", "/private/proof.json"], dependencies);
    expect(result.exitCode).toBe(2);
    expect(dependencies.taskService.recover).not.toHaveBeenCalled();
  });

  it.each(["relative.json", "", "relative/../proof.json"])("rejects nonabsolute cleanup proof %j", async (path) => {
    const dependencies = makeCliDependencies();
    const result = await runCli(["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID,
      "--action", "cleanup", "--cleanup-proof", path], dependencies);
    expect(result.exitCode).toBe(2);
    expect(dependencies.taskService.recover).not.toHaveBeenCalled();
  });

  it("rejects cleanup proof combined with checkout discovery", async () => {
    const dependencies = makeCliDependencies();
    const result = await runCli([...recoveryDiscoveryArgs(), "--cleanup-proof", "/private/proof.json"], dependencies);
    expect(result.exitCode).toBe(2);
    expect(dependencies.source.withResolvedExistingFormalTaskReadOnly).not.toHaveBeenCalled();
  });

  it("routes exact orphan mapping repair through the mutation lock and journals its bounded outcome", async () => {
    const repair = {
      kind: "repair-mapping" as const,
      claim_id: CLAIM_ID,
      worktree_ref: activeClaim.worktree_ref,
      lifecycle: "removed" as const,
      changed: true,
    };
    const mutationLock = { run: vi.fn(async <T>(callback: () => Promise<T>) => callback()) };
    const journal = { append: vi.fn().mockResolvedValue(undefined) };
    const dependencies = makeCliDependencies({
      mutationLock,
      journal,
      taskService: { recover: vi.fn().mockResolvedValue(repair) },
    });

    const result = await runCli([
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID,
      "--action", "repair-mapping", "--worktree-ref", activeClaim.worktree_ref,
    ], dependencies);

    expect(result.exitCode).toBe(0);
    expect(dependencies.taskService.recover).toHaveBeenCalledWith({
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      action: { kind: "repair-mapping", worktree_ref: activeClaim.worktree_ref },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      command: "task recover",
      result: {
        kind: "repair-mapping",
        task_id: TASK_ID,
        claim_id: CLAIM_ID,
        worktree_ref: activeClaim.worktree_ref,
        lifecycle: "removed",
        changed: true,
      },
    });
    expect(mutationLock.run).toHaveBeenCalledTimes(1);
    expect(journal.append).toHaveBeenCalledWith(expect.objectContaining({
      command: "task recover",
      task_id: TASK_ID,
      claim_id: CLAIM_ID,
      worktree_ref: activeClaim.worktree_ref,
      recovery_action: "repair-mapping",
      mapping_changed: true,
      ok: true,
    }));
    expect(result.stdout).not.toContain("/srv/");
    expect(result.stdout).not.toContain(activeClaim.session_id);
  });

  it.each([
    ["missing exact ref", ["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "repair-mapping"]],
    ["invalid exact ref", ["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "repair-mapping", "--worktree-ref", "../unsafe"]],
    ["session authority", ["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "repair-mapping", "--worktree-ref", activeClaim.worktree_ref, "--session", "stale"]],
    ["origin authority", ["task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID, "--action", "repair-mapping", "--worktree-ref", activeClaim.worktree_ref, "--origin-adapter", "codex"]],
  ] as const)("rejects repair-mapping with %s", async (_label, argv) => {
    const dependencies = makeCliDependencies();

    const result = await runCli([...argv], dependencies);

    expect(result.exitCode).toBe(2);
    expect(dependencies.taskService.recover).not.toHaveBeenCalled();
  });

  it("emits only a registered bounded repair refusal reason and worktree ref", async () => {
    const result = await runCli([
      "task", "recover", "--task", TASK_ID, "--expect", CLAIM_ID,
      "--action", "repair-mapping", "--worktree-ref", activeClaim.worktree_ref,
    ], makeCliDependencies({
      taskService: {
        recover: vi.fn().mockRejectedValue(new ControlError(
          "WORKTREE_MAPPING_REPAIR_UNSAFE",
          "private /srv/path changed",
          { reason: "repair_state_changed", worktree_ref: activeClaim.worktree_ref, private_path: "/srv/path" },
        )),
      },
    }));

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "WORKTREE_MAPPING_REPAIR_UNSAFE",
        reason: "repair_state_changed",
        worktree_ref: activeClaim.worktree_ref,
      },
    });
    expect(result.stderr).not.toContain("/srv/path");
  });

  it.each(['"', "error", "a"])("keeps JSON valid for hostile ambient secret value %j", async (secret) => {
    const result = await runCli(["preflight"], makeCliDependencies({
      env: { GH_PROJECT_TOKEN: secret },
      preflight: { run: async () => { throw new ControlError("PREFLIGHT_UNAVAILABLE", `untrusted ${secret}`); } },
    }));

    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "PREFLIGHT_UNAVAILABLE" } });
    expect(Object.keys(JSON.parse(result.stderr).error)).toEqual(["code"]);
  });

  it("maps an ownership Claim conflict to exit code 4", async () => {
    const result = await runCli(["task", "assert-owner", "--task", TASK_ID, "--claim", CLAIM_ID], makeCliDependencies({
      taskService: { assertOwner: async () => { throw new ControlError("CLAIM_MISMATCH", "stale owner"); } },
    }));

    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: "CLAIM_MISMATCH" } });
  });

  it("maps unavailable authority and remote divergence to stable exit codes", async () => {
    const unavailable = await runCli(["preflight"], makeCliDependencies({
      preflight: { run: async () => { throw new ControlError("PREFLIGHT_UNAVAILABLE", "not wired"); } },
    }));
    const diverged = await runCli(["portfolio", "export"], makeCliDependencies({
      portfolio: { exportSnapshot: async () => { throw new ControlError("REMOTE_DIVERGED", "fetch failed"); } },
    }));

    expect(unavailable.exitCode).toBe(78);
    expect(diverged.exitCode).toBe(75);
  });

  it.each([
    "CREDENTIALS_NOT_SEPARATE",
    "PROJECT_SCOPE_UNVERIFIABLE",
    "PROJECT_TOKEN_HAS_REPO_SCOPE",
    "PROJECT_SCOPE_MISSING",
    "UNSUPPORTED_REGISTRY_OWNER",
    "REGISTRY_REMOTE_NOT_SSH",
    "COMMAND_TIMEOUT",
  ])("maps preflight policy-unavailable error %s to exit 78", async (code) => {
    const result = await runCli(["preflight"], makeCliDependencies({
      preflight: { run: async () => { throw new ControlError(code, "untrusted policy diagnostic"); } },
    }));

    expect(result.exitCode).toBe(78);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code } });
  });

  it.each([
    "PREFLIGHT_RESTORE_FAILED",
    "PREFLIGHT_PROJECT_INTEGRITY",
    "INVALID_PREFLIGHT_ISSUE",
    "INVALID_PREFLIGHT_ITEM",
    "INVALID_PROJECT_FIELDS",
    "INVALID_PROJECT_RESPONSE",
    "INVALID_REPOSITORY_RESPONSE",
    "COMMAND_ABORTED",
    "SENSITIVE_DATA_REJECTED",
  ])("maps malformed or indeterminate preflight error %s to exit 78", async (code) => {
    const result = await runCli(["preflight"], makeCliDependencies({
      preflight: { run: async () => { throw new ControlError(code, "untrusted diagnostic"); } },
    }));

    expect(result.exitCode).toBe(78);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code } });
  });

  it("maps a preflight lock-acquisition timeout to retryable exit 75", async () => {
    const result = await runCli(["preflight"], makeCliDependencies({
      preflight: { run: async () => { throw new ControlError("LOCK_ACQUIRE_TIMEOUT", "untrusted diagnostic"); } },
    }));

    expect(result.exitCode).toBe(75);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "LOCK_ACQUIRE_TIMEOUT" } });
  });

  it("lists every Phase 1A command in JSON help output", async () => {
    const result = await runCli(["--help"], makeCliDependencies());
    const help = result.stdout;

    expect(result.exitCode).toBe(0);
    for (const command of [
      "task start",
      "task child-start",
      "task contract",
      "task completion-ready",
      "task status",
      "task finish",
      "task recover",
      "task assert-owner",
      "portfolio status",
      "portfolio export",
      "project register",
      "preflight",
      "guard status",
      "guard preflight",
    ]) expect(help).toContain(command);
  });

  it("parses only the exact Guard diagnostic command surfaces", async () => {
    const dependencies = makeCliDependencies();
    const validStatus = await runCli(["guard", "status"], dependencies);
    const validSessionStatus = await runCli(["guard", "status", "--session", "exact-session"], dependencies);
    const validPreflight = await runCli(["guard", "preflight"], dependencies);

    expect(validStatus.exitCode).toBe(0);
    expect(validSessionStatus.exitCode).toBe(0);
    expect(validPreflight.exitCode).toBe(78);
    for (const invalid of [
      ["guard"],
      ["guard", "status", "--session"],
      ["guard", "status", "--session", "first", "--session", "second"],
      ["guard", "status", "--extra", "value"],
      ["guard", "status", "trailing"],
      ["guard", "status", "--session", "bad\nsession"],
      ["guard", "preflight", "--session", "exact-session"],
      ["guard", "preflight", "trailing"],
    ]) {
      expect((await runCli(invalid, dependencies)).exitCode).toBe(2);
    }
  });

  it("keeps Guard diagnostics lock-free", () => {
    expect(requiresMutationLock(["guard", "status"])).toBe(false);
    expect(requiresMutationLock(["guard", "status", "--session", "exact-session"])).toBe(false);
    expect(requiresMutationLock(["guard", "preflight"])).toBe(false);
  });

  it("reports exact adapter axes and requires trusted enabled Codex runtime evidence for enforcement", async () => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const runtime = task3Runtime(metadata);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));
    const coverage = task3AdapterCoverage(result);
    const exactAxes = [
      "prompt_origin",
      "pre_tool_block",
      "post_tool_correlation",
      "execution_recheck",
      "enforced",
    ].sort();

    expect(Object.keys(coverage).sort()).toEqual(["claude", "codex", "gemini", "opencode"]);
    for (const [name, adapter] of Object.entries(coverage)) {
      expect(Object.keys(adapter).sort()).toEqual(
        name === "claude" ? [...exactAxes, "unchecked_input_events"].sort() : exactAxes,
      );
    }
    expect(coverage).toEqual({
      claude: {
        prompt_origin: "missing",
        pre_tool_block: "missing",
        post_tool_correlation: "missing",
        execution_recheck: "pending",
        enforced: false,
        unchecked_input_events: task3ClaudeUncheckedInputEvents,
      },
      codex: {
        prompt_origin: "ok",
        pre_tool_block: "ok",
        post_tool_correlation: "ok",
        execution_recheck: "pending",
        enforced: true,
      },
      gemini: {
        prompt_origin: "unsupported",
        pre_tool_block: "unsupported",
        post_tool_correlation: "unsupported",
        execution_recheck: "pending",
        enforced: false,
      },
      opencode: {
        prompt_origin: "unsupported",
        pre_tool_block: "unsupported",
        post_tool_correlation: "unsupported",
        execution_recheck: "pending",
        enforced: false,
      },
    });
    expect(runtime.probe).toHaveBeenCalledOnce();
    expect(runtime.probe).toHaveBeenCalledWith(
      fixture.home,
      '"$HOME/.local/bin/jhw-control-hook" --adapter codex --event PreToolUse',
      fixture.home,
    );
    expect(Buffer.byteLength(result.stdout || result.stderr, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });

  it("reports exact Claude hooks enforced only after zero-token runtime and direct PreTool probes", async () => {
    const fixture = await task3ClaudeHome();
    const document = JSON.parse(await readFile(fixture.settingsPath, "utf8"));
    document.hooks.UserPromptSubmit.push({
      hooks: [{ type: "command", command: "/foreign/must-not-run", timeout: 9 }],
    });
    document.hooks.PreToolUse.push({
      hooks: [{ type: "command", command: "/foreign/must-not-copy", timeout: 9 }],
    });
    await writeFile(fixture.settingsPath, `${JSON.stringify(document)}\n`, { mode: 0o600 });
    const runtime = task3ClaudeRuntime();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.home);
    let result;
    try { result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      claudeHookRuntime: runtime,
    })); } finally { cwd.mockRestore(); }

    expect(runtime.probePrompt).toHaveBeenCalledWith(fixture.home);
    expect(runtime.probeCommand).toHaveBeenCalledWith(
      fixture.home,
      '"$HOME/.local/bin/jhw-control-hook" --adapter claude --event PreToolUse',
    );
    expect(task3AdapterCoverage(result).claude).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: true,
      unchecked_input_events: task3ClaudeUncheckedInputEvents,
    });
  });

  it("does not claim the standard Claude settings path when CLAUDE_CONFIG_DIR selects another root", async () => {
    const fixture = await task3ClaudeHome();
    const runtime = task3ClaudeRuntime();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.home);
    let result;
    try { result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home, CLAUDE_CONFIG_DIR: join(fixture.home, "other-claude-root") },
      codexRepositoryRoot: fixture.repositoryRoot,
      claudeHookRuntime: runtime,
    })); } finally { cwd.mockRestore(); }

    expect(task3AdapterCoverage(result).claude).toEqual({
      prompt_origin: "missing",
      pre_tool_block: "missing",
      post_tool_correlation: "missing",
      execution_recheck: "pending",
      enforced: false,
      unchecked_input_events: task3ClaudeUncheckedInputEvents,
    });
    expect(runtime.probePrompt).not.toHaveBeenCalled();
    expect(runtime.probeCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["nonzero model cost", () => mutateClaudePromptProbe((lines) => lines.map((line) =>
      line.type === "result" ? { ...line, total_cost_usd: 0.01 } : line))],
    ["one model turn", () => mutateClaudePromptProbe((lines) => lines.map((line) =>
      line.type === "result" ? { ...line, num_turns: 1 } : line))],
    ["API duration", () => mutateClaudePromptProbe((lines) => lines.map((line) =>
      line.type === "result" ? { ...line, duration_api_ms: 1 } : line))],
    ["missing blocker", () => mutateClaudePromptProbe((lines) => lines.filter((line) =>
      line.hook_id !== "blocking-probe-response"))],
    ["extra prompt handler", () => mutateClaudePromptProbe((lines) => [
      ...lines,
      { ...lines[0], hook_id: "foreign-extra-response" },
    ])],
    ["stderr output", () => ({
      ...task3SuccessfulClaudePromptProbe(),
      stderr: Buffer.from("private-claude-probe-error"),
    })],
  ] as const)("keeps exact Claude hooks unenforced when the runtime probe has %s", async (_name, probe) => {
    const fixture = await task3ClaudeHome();
    const runtime = {
      probePrompt: vi.fn().mockResolvedValue(probe()),
      probeCommand: vi.fn().mockResolvedValue(task3SuccessfulProbe()),
    };
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.home);
    let result;
    try { result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      claudeHookRuntime: runtime,
    })); } finally { cwd.mockRestore(); }

    expect(task3AdapterCoverage(result).claude).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
      unchecked_input_events: task3ClaudeUncheckedInputEvents,
    });
    expect(runtime.probePrompt).toHaveBeenCalledOnce();
    expect(runtime.probeCommand).not.toHaveBeenCalled();
    expect(`${result.stdout}${result.stderr}`).not.toContain("private-claude-probe-error");
  });

  async function claudePromptProbeCoverage(probe: Task3CodexHookProbeResult) {
    const fixture = await task3ClaudeHome();
    const runtime = {
      probePrompt: vi.fn().mockResolvedValue(probe),
      probeCommand: vi.fn().mockResolvedValue(task3SuccessfulProbe()),
    };
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.home);
    let result;
    try { result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      claudeHookRuntime: runtime,
    })); } finally { cwd.mockRestore(); }
    return { runtime, result, claude: task3AdapterCoverage(result).claude };
  }

  it.each([
    "GUARD_PROTOCOL_MISMATCH",
    "GUARD_UNAVAILABLE",
    "GUARD_HOOK_TIMEOUT",
    "GUARD_PROMPT_ORIGIN_UNSUPPORTED",
    "GUARD_DEADLINE_EXCEEDED",
  ])("does not trust an owned Claude prompt response carrying %s and reports it as probe_code", async (code) => {
    const { runtime, result, claude } = await claudePromptProbeCoverage(task3SuccessfulClaudePromptProbe(code));

    expect(claude).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
      probe_code: code,
      unchecked_input_events: task3ClaudeUncheckedInputEvents,
    });
    expect(result.exitCode).toBe(78);
    expect(JSON.parse(result.stdout || result.stderr)).toMatchObject({ result: { status: "NO-GO" } });
    expect(runtime.probeCommand).not.toHaveBeenCalled();
  });

  it("does not trust a response whose systemMessage alone carries the failure code", async () => {
    const { claude } = await claudePromptProbeCoverage(
      task3SuccessfulClaudePromptProbe(task3HealthyClaudePromptContext, "GUARD_PROTOCOL_MISMATCH"),
    );
    expect(claude).toMatchObject({ enforced: false, probe_code: "GUARD_PROTOCOL_MISMATCH" });
  });

  it("reports only the first line of a multi-line failure output as the code", async () => {
    const { claude } = await claudePromptProbeCoverage(
      task3SuccessfulClaudePromptProbe("GUARD_UNAVAILABLE\nPrivate detail line"),
    );
    expect(claude).toMatchObject({ enforced: false, probe_code: "GUARD_UNAVAILABLE" });
    expect(JSON.stringify(claude)).not.toContain("Private detail line");
  });

  it.each(["hello", "guard_unavailable", "GUARD_", "APPROVED\nrequest"])(
    "keeps Claude unenforced without a probe_code when the first line %j is not a Guard failure code",
    async (context) => {
      const { claude } = await claudePromptProbeCoverage(task3SuccessfulClaudePromptProbe(context));
      expect(claude).toMatchObject({ enforced: false });
      expect(claude).not.toHaveProperty("probe_code");
    },
  );

  it("keeps a healthy owned Claude prompt response trusted without a probe_code", async () => {
    const { runtime, claude } = await claudePromptProbeCoverage(task3SuccessfulClaudePromptProbe(
      `${task3HealthyClaudePromptContext}\nTask: guard-task\nTask ID: tsk-x`,
    ));
    expect(claude).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: true,
      unchecked_input_events: task3ClaudeUncheckedInputEvents,
    });
    expect(runtime.probeCommand).toHaveBeenCalledOnce();
  });

  it("keeps exact Claude hooks unenforced when the direct PreTool probe fails", async () => {
    const fixture = await task3ClaudeHome();
    const runtime = task3ClaudeRuntime();
    runtime.probeCommand.mockResolvedValue({ ...task3SuccessfulProbe(), exitCode: 17 });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.home);
    let result;
    try { result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      claudeHookRuntime: runtime,
    })); } finally { cwd.mockRestore(); }

    expect(task3AdapterCoverage(result).claude.enforced).toBe(false);
    expect(runtime.probeCommand).toHaveBeenCalledOnce();
  });

  it.each([
    ["project settings", "settings.json", '{"disableAllHooks":true}\n'],
    ["local settings", "settings.local.json", '{"disableAllHooks":true}\n'],
    ["duplicate disable setting", "settings.local.json", '{"disableAllHooks":false,"disableAllHooks":false}\n'],
  ] as const)("keeps exact Claude hooks unenforced when ancestor %s disables trustworthy discovery", async (
    _name,
    fileName,
    content,
  ) => {
    const fixture = await task3ClaudeHome();
    const projectRoot = join(fixture.home, "project");
    const projectCwd = join(projectRoot, "nested");
    await mkdir(join(projectRoot, ".claude"), { recursive: true });
    await mkdir(projectCwd, { recursive: true });
    await writeFile(join(projectRoot, ".claude", fileName), content, { mode: 0o600 });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(projectCwd);
    const runtime = task3ClaudeRuntime();
    try {
      const result = await runCli(["guard", "preflight"], makeCliDependencies({
        env: { HOME: fixture.home },
        codexRepositoryRoot: fixture.repositoryRoot,
        claudeHookRuntime: runtime,
      }));

      expect(task3AdapterCoverage(result).claude).toEqual({
        prompt_origin: "ok",
        pre_tool_block: "ok",
        post_tool_correlation: "ok",
        execution_recheck: "pending",
        enforced: false,
        unchecked_input_events: task3ClaudeUncheckedInputEvents,
      });
      expect(runtime.probePrompt).not.toHaveBeenCalled();
      expect(runtime.probeCommand).not.toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
    }
  });

  it("keeps exact Claude hooks unenforced when an ancestor .claude directory is a symlink", async () => {
    const fixture = await task3ClaudeHome();
    const projectRoot = join(fixture.home, "project");
    const projectCwd = join(projectRoot, "nested");
    const settingsTarget = join(fixture.home, "project-settings-target");
    await mkdir(projectRoot, { recursive: true });
    await mkdir(projectCwd, { recursive: true });
    await mkdir(settingsTarget);
    await symlink(settingsTarget, join(projectRoot, ".claude"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(projectCwd);
    const runtime = task3ClaudeRuntime();
    try {
      const result = await runCli(["guard", "preflight"], makeCliDependencies({
        env: { HOME: fixture.home },
        codexRepositoryRoot: fixture.repositoryRoot,
        claudeHookRuntime: runtime,
      }));

      expect(task3AdapterCoverage(result).claude.enforced).toBe(false);
      expect(runtime.probePrompt).not.toHaveBeenCalled();
      expect(runtime.probeCommand).not.toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
    }
  });

  it.each([
    ["settings file", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(fixture.settingsPath, 0o622);
    }],
    ["settings directory", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(dirname(fixture.settingsPath), 0o777);
    }],
  ] as const)("fails closed when the global Claude %s is writable outside the probe cwd", async (
    _name,
    makeWritable,
  ) => {
    const fixture = await task3ClaudeHome();
    const outsideCwd = temporaryDirectory("jhw-claude-probe-cwd-");
    await makeWritable(fixture);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(outsideCwd);
    const runtime = task3ClaudeRuntime();
    try {
      const result = await runCli(["guard", "preflight"], makeCliDependencies({
        env: { HOME: fixture.home },
        codexRepositoryRoot: fixture.repositoryRoot,
        claudeHookRuntime: runtime,
      }));

      expect(task3AdapterCoverage(result).claude).toEqual({
        prompt_origin: "missing",
        pre_tool_block: "missing",
        post_tool_correlation: "missing",
        execution_recheck: "pending",
        enforced: false,
        unchecked_input_events: task3ClaudeUncheckedInputEvents,
      });
      expect(runtime.probePrompt).not.toHaveBeenCalled();
      expect(runtime.probeCommand).not.toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
    }
  });

  it.each([
    ["launcher target file is writable", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(fixture.expectedLauncherPath, 0o722);
    }],
    ["core file is writable", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(fixture.corePath, 0o722);
    }],
    ["launcher parent is writable", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(dirname(fixture.launcherPath), 0o777);
    }],
    ["launcher ancestor is writable", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(join(fixture.home, ".local"), 0o777);
    }],
    ["launcher target parent is writable", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(dirname(fixture.expectedLauncherPath), 0o777);
    }],
    ["repository root is writable", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(fixture.repositoryRoot, 0o777);
    }],
    ["core parent is writable", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await chmod(dirname(fixture.corePath), 0o777);
    }],
    ["launcher target is a symlink", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      const target = join(fixture.home, "foreign-launcher-target");
      await writeFile(target, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      await unlink(fixture.expectedLauncherPath);
      await symlink(target, fixture.expectedLauncherPath);
    }],
  ] as const)("fails closed when Claude executable artifact %s", async (_name, makeUnsafe) => {
    const fixture = await task3ClaudeHome();
    await makeUnsafe(fixture);
    const runtime = task3ClaudeRuntime();
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      claudeHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).claude).toEqual({
      prompt_origin: "missing",
      pre_tool_block: "missing",
      post_tool_correlation: "missing",
      execution_recheck: "pending",
      enforced: false,
      unchecked_input_events: task3ClaudeUncheckedInputEvents,
    });
    expect(runtime.probePrompt).not.toHaveBeenCalled();
    expect(runtime.probeCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["disabled hooks setting", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      const document = JSON.parse(await readFile(fixture.settingsPath, "utf8"));
      document.disableAllHooks = true;
      await writeFile(fixture.settingsPath, `${JSON.stringify(document)}\n`, { mode: 0o600 });
    }],
    ["duplicate owned group", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      const document = JSON.parse(await readFile(fixture.settingsPath, "utf8"));
      document.hooks.PreToolUse.push(document.hooks.PreToolUse[0]);
      await writeFile(fixture.settingsPath, `${JSON.stringify(document)}\n`, { mode: 0o600 });
    }],
    ["malformed JSON", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      await writeFile(fixture.settingsPath, '{"hooks":{"PreToolUse":["private-claude-marker"],', { mode: 0o600 });
    }],
    ["settings symlink", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      const target = join(fixture.home, "private-claude-settings-target.json");
      await writeFile(target, await readFile(fixture.settingsPath), { mode: 0o600 });
      await unlink(fixture.settingsPath);
      await symlink(target, fixture.settingsPath);
    }],
    ["duplicate disable setting", async (fixture: Awaited<ReturnType<typeof task3ClaudeHome>>) => {
      const document = JSON.parse(await readFile(fixture.settingsPath, "utf8"));
      await writeFile(
        fixture.settingsPath,
        `{"disableAllHooks":false,"disableAllHooks":false,"hooks":${JSON.stringify(document.hooks)}}\n`,
        { mode: 0o600 },
      );
    }],
  ] as const)("fails closed on Claude %s without probing or mutating settings", async (_name, mutate) => {
    const fixture = await task3ClaudeHome();
    await mutate(fixture);
    const before = await readFile(fixture.settingsPath);
    const beforeInfo = await lstat(fixture.settingsPath);
    const runtime = task3ClaudeRuntime();
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      claudeHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).claude).toEqual({
      prompt_origin: "missing",
      pre_tool_block: "missing",
      post_tool_correlation: "missing",
      execution_recheck: "pending",
      enforced: false,
      unchecked_input_events: task3ClaudeUncheckedInputEvents,
    });
    expect(runtime.probePrompt).not.toHaveBeenCalled();
    expect(runtime.probeCommand).not.toHaveBeenCalled();
    expect(await readFile(fixture.settingsPath)).toEqual(before);
    const afterInfo = await lstat(fixture.settingsPath);
    expect(afterInfo.isSymbolicLink()).toBe(beforeInfo.isSymbolicLink());
    expect(afterInfo.mtimeMs).toBe(beforeInfo.mtimeMs);
    expect(`${result.stdout}${result.stderr}`).not.toContain("private-claude-marker");
  });

  it.each(["relative", "missing"] as const)(
    "does not probe trusted Codex hooks from a %s inventory cwd",
    async (scenario) => {
      const fixture = await task3CodexHome("exact");
      const cwd = scenario === "relative" ? "relative-runtime-cwd" : join(fixture.home, "missing-runtime-cwd");
      const runtime = task3Runtime(task3RuntimeEntries(fixture.hooksPath), task3SuccessfulProbe(), cwd);
      const result = await runCli(["guard", "preflight"], makeCliDependencies({
        env: { HOME: fixture.home },
        codexRepositoryRoot: fixture.repositoryRoot,
        codexHookRuntime: runtime,
      }));

      expect(task3AdapterCoverage(result).codex.enforced).toBe(false);
      expect(runtime.probe).not.toHaveBeenCalled();
      expect(`${result.stdout}${result.stderr}`).not.toContain(cwd);
    },
  );

  it("never reports trusted exact Codex hooks as enforced while runtime mode is observe", async () => {
    const fixture = await task3CodexHome("exact");
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      guardMode: "observe",
      codexHookRuntime: task3Runtime(task3RuntimeEntries(fixture.hooksPath)),
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
    });
  });

  it("does not turn fixture-proven contract evidence and exact hooks bytes into enforcement by themselves", async () => {
    const fixture = await task3CodexHome("exact");
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
    });
  });

  it.each(["missing", "regular", "foreign-symlink"] as const)(
    "reports all Codex installed axes missing when the exact launcher is %s",
    async (launcher) => {
      const fixture = await task3CodexHome("exact", launcher);
      const hooksBefore = await readFile(fixture.hooksPath);
      const hooksStatBefore = await stat(fixture.hooksPath);
      const launcherBytesBefore = launcher === "missing" ? undefined : await readFile(fixture.launcherPath);
      const launcherStatBefore = launcher === "missing" ? undefined : await lstat(fixture.launcherPath);
      const launcherTargetBefore = launcher === "foreign-symlink" ? await readlink(fixture.launcherPath) : undefined;
      const result = await runCli(["guard", "preflight"], makeCliDependencies({
        env: { HOME: fixture.home },
        codexRepositoryRoot: fixture.repositoryRoot,
        codexHookRuntime: task3Runtime(task3RuntimeEntries(fixture.hooksPath)),
      }));

      expect(task3AdapterCoverage(result).codex).toEqual({
        prompt_origin: "missing",
        pre_tool_block: "missing",
        post_tool_correlation: "missing",
        execution_recheck: "pending",
        enforced: false,
      });
      expect(await readFile(fixture.hooksPath)).toEqual(hooksBefore);
      expect((await stat(fixture.hooksPath)).mtimeMs).toBe(hooksStatBefore.mtimeMs);
      if (launcher === "missing") {
        await expect(lstat(fixture.launcherPath)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(await readFile(fixture.launcherPath)).toEqual(launcherBytesBefore);
        expect((await lstat(fixture.launcherPath)).mtimeMs).toBe(launcherStatBefore?.mtimeMs);
      }
      if (launcher === "foreign-symlink") {
        expect((await lstat(fixture.launcherPath)).isSymbolicLink()).toBe(true);
        expect(await readlink(fixture.launcherPath)).toBe(launcherTargetBefore);
      }
      expect(`${result.stdout}${result.stderr}`).not.toContain(fixture.home);
      expect(`${result.stdout}${result.stderr}`).not.toContain("private-regular-launcher-marker");
      expect(`${result.stdout}${result.stderr}`).not.toContain("private-foreign-launcher-marker");
    },
  );

  it.each([
    "same-target-different-link-text",
    "resolved-nonregular",
    "resolved-nonexecutable",
    "core-missing",
    "core-nonregular",
    "core-nonexecutable",
  ] as const)("rejects isolated Codex artifact state %s without mutating it", async (artifact) => {
    const fixture = await task3CodexHome("exact", artifact);
    const hooksBefore = await readFile(fixture.hooksPath);
    const hooksBeforeStat = await stat(fixture.hooksPath);
    const linkBefore = await readlink(fixture.launcherPath);
    const linkBeforeStat = await lstat(fixture.launcherPath);
    const inspectedPath = artifact.startsWith("core-") ? fixture.corePath : fixture.expectedLauncherPath;
    const inspectedBefore = await lstat(inspectedPath).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return undefined;
      throw cause;
    });
    const inspectedBytesBefore = inspectedBefore?.isFile() ? await readFile(inspectedPath) : undefined;
    if (artifact === "same-target-different-link-text") {
      expect(await realpath(fixture.launcherPath)).toBe(await realpath(fixture.expectedLauncherPath));
      expect(linkBefore).not.toBe(fixture.expectedLauncherPath);
    }

    const runtime = task3Runtime(task3RuntimeEntries(fixture.hooksPath));
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "missing",
      pre_tool_block: "missing",
      post_tool_correlation: "missing",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(runtime.list).not.toHaveBeenCalled();
    expect(runtime.probe).not.toHaveBeenCalled();
    expect(await readFile(fixture.hooksPath)).toEqual(hooksBefore);
    expect((await stat(fixture.hooksPath)).ino).toBe(hooksBeforeStat.ino);
    expect(await readlink(fixture.launcherPath)).toBe(linkBefore);
    const linkAfterStat = await lstat(fixture.launcherPath);
    expect({ dev: linkAfterStat.dev, ino: linkAfterStat.ino, mode: linkAfterStat.mode }).toEqual({
      dev: linkBeforeStat.dev,
      ino: linkBeforeStat.ino,
      mode: linkBeforeStat.mode,
    });
    if (inspectedBefore) {
      const inspectedAfter = await lstat(inspectedPath);
      expect({ dev: inspectedAfter.dev, ino: inspectedAfter.ino, mode: inspectedAfter.mode, size: inspectedAfter.size }).toEqual({
        dev: inspectedBefore.dev,
        ino: inspectedBefore.ino,
        mode: inspectedBefore.mode,
        size: inspectedBefore.size,
      });
      if (inspectedBytesBefore) expect(await readFile(inspectedPath)).toEqual(inspectedBytesBefore);
    } else {
      await expect(lstat(inspectedPath)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(`${result.stdout}${result.stderr}`).not.toContain(fixture.home);
  });

  it.each(task3HookEvents)("requires the canonical %s group to be first in local config", async (event) => {
    const fixture = await task3CodexHome("exact");
    const document = JSON.parse(await readFile(fixture.hooksPath, "utf8")) as {
      hooks: Record<typeof event, Array<Record<string, unknown>>>;
    };
    document.hooks[event].unshift({
      hooks: [{ type: "command", command: "/private/foreign-first", timeout: 12 }],
    });
    await writeFile(fixture.hooksPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    const before = await readFile(fixture.hooksPath);
    const runtime = task3Runtime(task3RuntimeEntries(fixture.hooksPath));
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "missing",
      pre_tool_block: "missing",
      post_tool_correlation: "missing",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(runtime.list).not.toHaveBeenCalled();
    expect(runtime.probe).not.toHaveBeenCalled();
    expect(await readFile(fixture.hooksPath)).toEqual(before);
    expect(`${result.stdout}${result.stderr}`).not.toContain("/private/foreign-first");
  });

  it.each(task3HookEvents)("rejects duplicate exact %s config groups as non-exact", async (event) => {
    const fixture = await task3CodexHome("exact");
    const document = JSON.parse(await readFile(fixture.hooksPath, "utf8")) as {
      hooks: Record<typeof event, ReturnType<typeof task3OwnedHookGroup>[]>;
    };
    document.hooks[event].push(task3OwnedHookGroup(event));
    await writeFile(fixture.hooksPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    const before = await readFile(fixture.hooksPath);
    const beforeStat = await stat(fixture.hooksPath);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: task3Runtime(task3RuntimeEntries(fixture.hooksPath)),
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "missing",
      pre_tool_block: "missing",
      post_tool_correlation: "missing",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(await readFile(fixture.hooksPath)).toEqual(before);
    expect((await stat(fixture.hooksPath)).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(`${result.stdout}${result.stderr}`).not.toContain(fixture.home);
  });

  it("rejects a hooks.json symlink without reading through or mutating it", async () => {
    const fixture = await task3CodexHome("exact");
    const foreignTarget = join(fixture.home, "private-foreign-hooks-target.json");
    const exactBytes = await readFile(fixture.hooksPath);
    await writeFile(foreignTarget, exactBytes, { mode: 0o640 });
    await unlink(fixture.hooksPath);
    await symlink(foreignTarget, fixture.hooksPath);
    const targetBefore = await readFile(foreignTarget);
    const targetStatBefore = await stat(foreignTarget);
    const linkBefore = await readlink(fixture.hooksPath);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: task3Runtime(task3RuntimeEntries(fixture.hooksPath)),
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "missing",
      pre_tool_block: "missing",
      post_tool_correlation: "missing",
      execution_recheck: "pending",
      enforced: false,
    });
    expect((await lstat(fixture.hooksPath)).isSymbolicLink()).toBe(true);
    expect(await readlink(fixture.hooksPath)).toBe(linkBefore);
    expect(await readFile(foreignTarget)).toEqual(targetBefore);
    expect((await stat(foreignTarget)).mtimeMs).toBe(targetStatBefore.mtimeMs);
    expect(`${result.stdout}${result.stderr}`).not.toContain(fixture.home);
  });

  it("keeps installed axes ok but enforcement false for a duplicate exact runtime handler", async () => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const runtime = task3Runtime([...metadata, { ...metadata[0] as Task3CodexCommandHookMetadata }]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(runtime.probe).not.toHaveBeenCalled();
  });

  it.each(task3HookEvents)("ignores an untrusted synchronous foreign %s executor before Guard", async (event) => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const guard = metadata.find((entry) => entry.eventName === task3RuntimeEventNames[event]) as Task3CodexCommandHookMetadata;
    const foreign = {
      ...guard,
      command: "/private/foreign-first-runtime",
      source: "project",
      sourcePath: "/private/project-hooks.json",
      trustStatus: "untrusted" as const,
      displayOrder: guard.displayOrder - 1,
    };
    const runtime = task3Runtime([...metadata, foreign]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex.enforced).toBe(true);
    expect(runtime.probe).toHaveBeenCalledOnce();
    expect(`${result.stdout}${result.stderr}`).not.toContain("/private/foreign-first-runtime");
  });

  it.each(task3HookEvents)("rejects a trusted synchronous foreign %s command after Guard", async (event) => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const guard = metadata.find((entry) => entry.eventName === task3RuntimeEventNames[event]) as Task3CodexCommandHookMetadata;
    const foreign = {
      ...guard,
      command: "/private/foreign-after-runtime",
      source: "project",
      sourcePath: "/private/project-hooks.json",
      trustStatus: "trusted" as const,
      displayOrder: 100,
    };
    const runtime = task3Runtime([...metadata, foreign]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex.enforced).toBe(false);
    expect(runtime.probe).not.toHaveBeenCalled();
  });

  it("allows a trusted asynchronous foreign command before Guard", async () => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const guard = metadata[0] as Task3CodexCommandHookMetadata;
    const foreign = {
      ...guard,
      async: true,
      command: "/private/foreign-async-runtime",
      source: "project",
      sourcePath: "/private/project-hooks.json",
      displayOrder: guard.displayOrder - 1,
    };
    const runtime = task3Runtime([...metadata, foreign]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex.enforced).toBe(true);
    expect(runtime.probe).toHaveBeenCalledOnce();
  });

  it.each([
    ["trusted", { isManaged: false, trustStatus: "trusted" as const }],
    ["managed", { isManaged: true, trustStatus: "managed" as const, source: "managed" }],
  ] as const)("rejects a %s synchronous foreign MCP tool after Guard", async (_scenario, overrides) => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const foreign = task3McpRuntimeEntry(metadata[1] as Task3CodexCommandHookMetadata, overrides);
    const runtime = task3Runtime([...metadata, foreign]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex.enforced).toBe(false);
    expect(runtime.probe).not.toHaveBeenCalled();
  });

  it.each([
    ["untrusted", { trustStatus: "untrusted" as const }],
    ["modified", { trustStatus: "modified" as const }],
    ["disabled managed", { isManaged: true, trustStatus: "managed" as const, source: "managed", enabled: false }],
  ] as const)("allows a foreign MCP tool in %s state", async (_scenario, overrides) => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const foreign = task3McpRuntimeEntry(metadata[1] as Task3CodexCommandHookMetadata, overrides);
    const runtime = task3Runtime([...metadata, foreign]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex.enforced).toBe(true);
    expect(runtime.probe).toHaveBeenCalledOnce();
  });

  it("rejects an unknown MCP-style handler discriminator", async () => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const malformed = {
      ...(metadata[1] as Task3CodexCommandHookMetadata),
      handlerType: "mcp_tool",
      async: true,
      command: "foreign-server/foreign-tool",
    } as unknown as Task3CodexHookMetadata;
    const runtime = task3Runtime([...metadata, malformed]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex.enforced).toBe(false);
    expect(runtime.probe).not.toHaveBeenCalled();
  });

  it.each([
    ["missing server", (entry: Task3CodexMcpToolHookMetadata) => {
      const changed = { ...entry } as Partial<Task3CodexMcpToolHookMetadata>;
      delete changed.server;
      return changed as Task3CodexHookMetadata;
    }],
    ["missing tool", (entry: Task3CodexMcpToolHookMetadata) => {
      const changed = { ...entry } as Partial<Task3CodexMcpToolHookMetadata>;
      delete changed.tool;
      return changed as Task3CodexHookMetadata;
    }],
    ["numeric server", (entry: Task3CodexMcpToolHookMetadata) =>
      ({ ...entry, server: 7 }) as unknown as Task3CodexHookMetadata],
    ["null tool", (entry: Task3CodexMcpToolHookMetadata) =>
      ({ ...entry, tool: null }) as unknown as Task3CodexHookMetadata],
  ] as const)("rejects MCP runtime metadata with %s", async (_scenario, mutate) => {
    const fixture = await task3CodexHome("exact");
    const metadata = task3RuntimeEntries(fixture.hooksPath);
    const foreign = task3McpRuntimeEntry(metadata[1] as Task3CodexCommandHookMetadata);
    const runtime = task3Runtime([...metadata, mutate(foreign)]);
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex.enforced).toBe(false);
    expect(runtime.probe).not.toHaveBeenCalled();
  });

  it.each([
    ["asynchronous exact Guard", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) =>
      index === 0 ? { ...entry, async: true } : entry)],
    ["missing async mode", (entries: Task3CodexCommandHookMetadata[]) => {
      const changed = entries.map((entry) => ({ ...entry })) as Array<Partial<Task3CodexCommandHookMetadata>>;
      delete changed[0]?.async;
      return changed as Task3CodexCommandHookMetadata[];
    }],
    ["string async mode", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) =>
      index === 0 ? { ...entry, async: "false" as unknown as boolean } : entry)],
    ["numeric async mode", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) =>
      index === 0 ? { ...entry, async: 0 as unknown as boolean } : entry)],
    ["null async mode", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) =>
      index === 0 ? { ...entry, async: null as unknown as boolean } : entry)],
    ["missing display order", (entries: Task3CodexCommandHookMetadata[]) => {
      const changed = entries.map((entry) => ({ ...entry })) as Array<Partial<Task3CodexCommandHookMetadata>>;
      delete changed[0]?.displayOrder;
      return changed as Task3CodexCommandHookMetadata[];
    }],
    ["non-integer display order", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) =>
      index === 0 ? { ...entry, displayOrder: 10.5 } : entry)],
  ] as const)("rejects runtime inventory with %s", async (_scenario, mutate) => {
    const fixture = await task3CodexHome("exact");
    const runtime = task3Runtime(mutate(task3RuntimeEntries(fixture.hooksPath)));
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(runtime.probe).not.toHaveBeenCalled();
  });

  it.each([
    ["missing handler", (entries: Task3CodexCommandHookMetadata[]) => entries.slice(0, 2)],
    ["wrong event", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, eventName: "sessionStart" } : entry)],
    ["wrong handler type", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, handlerType: "prompt" as unknown as "command" } : entry)],
    ["wrong command", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, command: "/private/foreign-command" } : entry)],
    ["non-null matcher", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, matcher: "Bash" } : entry)],
    ["wrong timeout", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, timeoutSec: 13 } : entry)],
    ["wrong source path", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, sourcePath: "/private/foreign-hooks.json" } : entry)],
    ["non-user source", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, source: "project" } : entry)],
    ["managed hook", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, isManaged: true } : entry)],
    ["disabled", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, enabled: false } : entry)],
    ["managed trust status", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, trustStatus: "managed" as const } : entry)],
    ["untrusted", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, trustStatus: "untrusted" as const } : entry)],
    ["modified", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, trustStatus: "modified" as const } : entry)],
    ["empty opaque hash", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, currentHash: "" } : entry)],
    ["unbounded opaque hash", (entries: Task3CodexCommandHookMetadata[]) => entries.map((entry, index) => index === 0 ? { ...entry, currentHash: "x".repeat(4_097) } : entry)],
  ] as const)("keeps exact Codex hooks unenforced when runtime inventory has a %s", async (_scenario, mutate) => {
    const fixture = await task3CodexHome("exact");
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: task3Runtime(mutate(task3RuntimeEntries(fixture.hooksPath))),
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(`${result.stdout}${result.stderr}`).not.toContain("/private/foreign");
  });

  it.each([
    ["timeout", () => Promise.reject(new Error("/private/probe-timeout secret-probe-token"))],
    ["nonzero exit", () => Promise.resolve({ ...task3SuccessfulProbe(), exitCode: 17 })],
    ["signal", () => Promise.resolve({ ...task3SuccessfulProbe(), exitCode: null, signal: "SIGTERM" })],
    ["malformed stdout", () => Promise.resolve({ ...task3SuccessfulProbe(), stdout: Buffer.from("{\n") })],
    ["multiple stdout objects", () => {
      const success = task3SuccessfulProbe();
      return Promise.resolve({ ...success, stdout: Buffer.concat([Buffer.from(success.stdout), Buffer.from(success.stdout)]) });
    }],
    ["oversized stdout", () => Promise.resolve({ ...task3SuccessfulProbe(), stdout: Buffer.alloc(12 * 1024 + 1, 0x61) })],
    ["stderr bytes", () => Promise.resolve({ ...task3SuccessfulProbe(), stderr: Buffer.from("private-probe-stderr-marker") })],
    ["wrong native event", () => Promise.resolve({
      ...task3SuccessfulProbe(),
      stdout: Buffer.from('{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"GUARD_PROTOCOL_MISMATCH"},"systemMessage":"GUARD_PROTOCOL_MISMATCH"}\n'),
    })],
  ] as const)("keeps enforcement false when the Codex shell probe has %s", async (_scenario, probe) => {
    const fixture = await task3CodexHome("exact");
    const runtime = {
      list: vi.fn().mockResolvedValue({ cwd: fixture.home, hooks: task3RuntimeEntries(fixture.hooksPath) }),
      probe: vi.fn(probe),
    };
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: runtime,
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(runtime.probe).toHaveBeenCalledOnce();
    expect(`${result.stdout}${result.stderr}`).not.toContain("private-probe");
    expect(`${result.stdout}${result.stderr}`).not.toContain("secret-probe-token");
  });

  it("fails closed and redacts a rejected Codex runtime inventory inspector", async () => {
    const fixture = await task3CodexHome("exact");
    const result = await runCli(["guard", "preflight"], makeCliDependencies({
      env: { HOME: fixture.home },
      codexRepositoryRoot: fixture.repositoryRoot,
      codexHookRuntime: {
        list: vi.fn().mockRejectedValue(new Error("/private/runtime-hooks.json secret-runtime-token")),
        probe: vi.fn().mockRejectedValue(new Error("probe must not run")),
      },
    }));

    expect(task3AdapterCoverage(result).codex).toEqual({
      prompt_origin: "ok",
      pre_tool_block: "ok",
      post_tool_correlation: "ok",
      execution_recheck: "pending",
      enforced: false,
    });
    expect(`${result.stdout}${result.stderr}`).not.toContain("/private/runtime-hooks.json");
    expect(`${result.stdout}${result.stderr}`).not.toContain("secret-runtime-token");
    expect(Buffer.byteLength(result.stdout || result.stderr, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });

  it.each(["missing", "malformed", "foreign"] as const)(
    "fails closed and leaves %s Codex hook state untouched",
    async (scenario) => {
      const fixture = await task3CodexHome(scenario);
      const before = scenario === "missing" ? undefined : await readFile(fixture.hooksPath);
      const beforeStat = scenario === "missing" ? undefined : await stat(fixture.hooksPath);
      const result = await runCli(["guard", "preflight"], makeCliDependencies({
        env: { HOME: fixture.home },
        codexRepositoryRoot: fixture.repositoryRoot,
        codexHookRuntime: task3Runtime(task3RuntimeEntries(fixture.hooksPath)),
      }));

      expect(task3AdapterCoverage(result).codex).toEqual({
        prompt_origin: "missing",
        pre_tool_block: "missing",
        post_tool_correlation: "missing",
        execution_recheck: "pending",
        enforced: false,
      });
      if (before && beforeStat) {
        expect(await readFile(fixture.hooksPath)).toEqual(before);
        expect((await stat(fixture.hooksPath)).mtimeMs).toBe(beforeStat.mtimeMs);
      } else {
        await expect(readFile(fixture.hooksPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(`${result.stdout}${result.stderr}`).not.toContain("private-secret-marker");
      expect(`${result.stdout}${result.stderr}`).not.toContain("/private/foreign-secret");
      expect(Buffer.byteLength(result.stdout || result.stderr, "utf8")).toBeLessThanOrEqual(12 * 1024);
    },
  );

  it("keeps guard status on fixed pending coverage while preflight owns installed-state evidence", async () => {
    const requests = (["PENDING", "APPROVED", "CONSUMED", "COMPLETED", "FAILED", "EXPIRED"] as const)
      .map((state, index) => ({
        ...guardRequest(state, index + 1),
        summary: index === 0 ? "secret-token /private/raw-command --argv" : `bounded operation ${index + 1}`,
      }));
    const result = await runCli(["guard", "status"], makeCliDependencies({
      guardMode: "observe",
      guardRequests: { inspect: vi.fn().mockResolvedValue({ status: "ready", requests }) },
      guardDigestKey: { inspect: vi.fn().mockResolvedValue({ status: "ready" }) },
      guardClaims: { listActiveClaims: vi.fn().mockResolvedValue([]) },
    }));

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      command: "guard status",
      result: {
        protocol_version: 1,
        runtime_mode: "observe",
        request_state: {
          safety: "ready",
          counts: { PENDING: 1, APPROVED: 1, CONSUMED: 1, COMPLETED: 1, FAILED: 1, EXPIRED: 1, total: 6 },
        },
        digest_key: { safety: "ready" },
        registry_claims: { availability: "available" },
        adapter_coverage: {
          claude: { prompt_origin: "pending", pre_tool_blocking: "pending", execution_recheck: "pending" },
          codex: { prompt_origin: "pending", pre_tool_blocking: "pending", execution_recheck: "pending" },
          gemini: { prompt_origin: "pending", pre_tool_blocking: "pending", execution_recheck: "pending" },
          opencode: { prompt_origin: "pending", pre_tool_blocking: "pending", execution_recheck: "pending" },
        },
      },
    });
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(12 * 1024);
    expect(result.stdout).not.toContain("secret-token");
    expect(result.stdout).not.toContain("/private/raw-command");
    expect(result.stdout).not.toContain("--argv");
  });

  it("reports safe uninitialized state and never creates request or digest-key files", async () => {
    const stateDir = temporaryDirectory("jhw-guard-status-uninitialized-");
    const before = await stat(stateDir);
    const result = await runCli(["guard", "status"], makeCliDependencies({
      stateDir,
      guardRequests: new GuardRequestStore(lockConfig(stateDir), { environment: {} }),
      guardDigestKey: new GuardDigestKey(stateDir),
    }));
    const after = await stat(stateDir);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).toMatchObject({
      request_state: {
        safety: "not_initialized",
        counts: { PENDING: 0, APPROVED: 0, CONSUMED: 0, COMPLETED: 0, FAILED: 0, EXPIRED: 0, total: 0 },
      },
      digest_key: { safety: "not_initialized" },
    });
    expect(after.mtimeMs).toBe(before.mtimeMs);
    await expect(readFile(join(stateDir, "guard-requests.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(stateDir, "guard-digest.key"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("counts an expired-by-clock persisted PENDING snapshot without cleanup or byte/mtime changes", async () => {
    const stateDir = temporaryDirectory("jhw-guard-status-persisted-");
    const statePath = join(stateDir, "guard-requests.yaml");
    const keyPath = join(stateDir, "guard-digest.key");
    await writeFile(statePath, JSON.stringify({ version: 1, requests: [guardRequest("PENDING", 1)] }), { mode: 0o600 });
    await writeFile(keyPath, Buffer.alloc(32, 0x6b), { mode: 0o600 });
    const beforeBytes = await readFile(statePath);
    const beforeState = await stat(statePath);
    const beforeKey = await stat(keyPath);

    const result = await runCli(["guard", "status"], makeCliDependencies({
      stateDir,
      guardRequests: new GuardRequestStore(lockConfig(stateDir), { environment: {} }),
      guardDigestKey: new GuardDigestKey(stateDir),
    }));

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).toMatchObject({
      request_state: { safety: "ready", counts: { PENDING: 1, EXPIRED: 0, total: 1 } },
      digest_key: { safety: "ready" },
    });
    expect(await readFile(statePath)).toEqual(beforeBytes);
    expect((await stat(statePath)).mtimeMs).toBe(beforeState.mtimeMs);
    expect((await stat(keyPath)).mtimeMs).toBe(beforeKey.mtimeMs);
    expect(result.stdout).not.toContain(Buffer.alloc(32, 0x6b).toString("hex"));
  });

  it("keeps corrupt Guard state byte-for-byte untouched, status available, and preflight fail-closed", async () => {
    const stateDir = temporaryDirectory("jhw-guard-status-corrupt-");
    const statePath = join(stateDir, "guard-requests.yaml");
    const raw = '{"raw_operation":"secret-token /private/worktree --force"}';
    await writeFile(statePath, raw, { mode: 0o600 });
    const before = await stat(statePath);
    const dependencies = makeCliDependencies({
      stateDir,
      guardRequests: new GuardRequestStore(lockConfig(stateDir), { environment: {} }),
      guardDigestKey: new GuardDigestKey(stateDir),
    });

    const statusResult = await runCli(["guard", "status"], dependencies);
    const preflightResult = await runCli(["guard", "preflight"], dependencies);

    expect(statusResult.exitCode).toBe(0);
    expect(JSON.parse(statusResult.stdout).result.request_state).toEqual({ safety: "unavailable" });
    expect(preflightResult.exitCode).toBe(78);
    expect(JSON.parse(preflightResult.stderr)).toMatchObject({
      command: "guard preflight",
      result: {
        status: "NO-GO",
        code: "GUARD_UNAVAILABLE",
        diagnostics: {
          protocol_version: 1,
          runtime_mode: "enforce",
          request_state: { safety: "unavailable" },
          digest_key: { safety: "not_initialized" },
          registry_claims: { availability: "available" },
        },
      },
    });
    expect(await readFile(statePath, "utf8")).toBe(raw);
    expect((await stat(statePath)).mtimeMs).toBe(before.mtimeMs);
    expect(`${statusResult.stdout}${preflightResult.stderr}`).not.toContain("secret-token");
    expect(`${statusResult.stdout}${preflightResult.stderr}`).not.toContain("/private/worktree");
    expect(`${statusResult.stdout}${preflightResult.stderr}`).not.toContain("--force");
  });

  it("reports digest-key ready, missing, or unsafe without creation or repair", async () => {
    for (const scenario of ["ready", "missing", "unsafe"] as const) {
      const stateDir = temporaryDirectory(`jhw-guard-key-${scenario}-`);
      const keyPath = join(stateDir, "guard-digest.key");
      if (scenario !== "missing") {
        await writeFile(keyPath, Buffer.alloc(32, 0x73), { mode: 0o600 });
        if (scenario === "unsafe") await chmod(keyPath, 0o644);
      }
      const before = scenario === "missing" ? undefined : await stat(keyPath);
      const result = await runCli(["guard", "status"], makeCliDependencies({
        stateDir,
        guardRequests: new GuardRequestStore(lockConfig(stateDir), { environment: {} }),
        guardDigestKey: new GuardDigestKey(stateDir),
      }));

      expect(JSON.parse(result.stdout).result.digest_key.safety).toBe(
        scenario === "ready" ? "ready" : scenario === "missing" ? "not_initialized" : "unavailable",
      );
      if (before) {
        const after = await stat(keyPath);
        expect(after.mode & 0o777).toBe(before.mode & 0o777);
        expect(after.mtimeMs).toBe(before.mtimeMs);
      } else {
        await expect(readFile(keyPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(result.stdout).not.toContain(Buffer.alloc(32, 0x73).toString("hex"));
    }
  });

  it("distinguishes Registry unavailable from empty available and reports only bounded exact-session matches", async () => {
    const empty = await runCli(["guard", "status", "--session", "missing-session"], makeCliDependencies());
    const uniqueClaim = contractClaim("exact-session", 1);
    const unique = await runCli(["guard", "status", "--session", "exact-session"], makeCliDependencies({
      guardClaims: { listActiveClaims: vi.fn().mockResolvedValue([uniqueClaim]) },
    }));
    const ambiguous = await runCli(["guard", "status", "--session", "exact-session"], makeCliDependencies({
      guardClaims: { listActiveClaims: vi.fn().mockResolvedValue([uniqueClaim, contractClaim("exact-session", 2)]) },
    }));
    const unavailable = await runCli(["guard", "status", "--session", "exact-session"], makeCliDependencies({
      guardClaims: { withCommittedView: async () => { throw new Error("/private/registry secret-token"); } },
    }));

    expect(JSON.parse(empty.stdout).result).toMatchObject({
      registry_claims: { availability: "available" },
      session_claim: { match: "none" },
    });
    expect(JSON.parse(unique.stdout).result.session_claim).toEqual({
      match: "unique",
      work_contract_digest: uniqueClaim.work_contract_digest,
    });
    expect(JSON.parse(ambiguous.stdout).result.session_claim).toEqual({ match: "ambiguous" });
    expect(JSON.parse(unavailable.stdout).result).toMatchObject({
      registry_claims: { availability: "unavailable" },
      session_claim: { match: "unavailable" },
    });
    expect(`${unique.stdout}${ambiguous.stdout}${unavailable.stdout}`).not.toContain("guard-host");
    expect(`${unique.stdout}${ambiguous.stdout}${unavailable.stdout}`).not.toContain("task/");
    expect(unavailable.stdout).not.toContain("/private/registry");
    expect(unavailable.stdout).not.toContain("secret-token");
  });

  it("fails closed on malformed inspector values instead of exposing extra fields", async () => {
    const result = await runCli(["guard", "status"], makeCliDependencies({
      guardRequests: {
        inspect: vi.fn().mockResolvedValue({
          status: "ready",
          requests: [],
          raw_path: "/private/state",
          credential: "secret-token",
        }) as unknown as () => Promise<GuardRequestInspection>,
      },
      guardDigestKey: { inspect: vi.fn().mockResolvedValue({ status: "ready", key: "secret-key" }) },
      guardClaims: { listActiveClaims: vi.fn().mockResolvedValue([{ path: "/private/claim" }]) },
    }));

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).toMatchObject({
      request_state: { safety: "unavailable" },
      digest_key: { safety: "unavailable" },
      registry_claims: { availability: "unavailable" },
    });
    expect(result.stdout).not.toContain("/private");
    expect(result.stdout).not.toContain("secret");
  });

  it("bypasses both Pilot and Board measurement journals for both Guard diagnostics", async () => {
    const journal = { append: vi.fn().mockRejectedValue(new Error("pilot journal must not run")) };
    const boardJournal = { append: vi.fn().mockRejectedValue(new Error("board journal must not run")) };
    const mutationLock = { run: vi.fn(async <T>(callback: () => Promise<T>) => callback()) };
    const dependencies = makeCliDependencies({ journal, boardJournal, mutationLock });

    const statusResult = await runCli(["guard", "status"], dependencies);
    const preflightResult = await runCli(["guard", "preflight"], dependencies);

    expect(statusResult.exitCode).toBe(0);
    expect(statusResult.stdout).not.toContain("journal_warning");
    expect(preflightResult.exitCode).toBe(78);
    expect(preflightResult.stderr).not.toContain("journal_warning");
    expect(mutationLock.run).not.toHaveBeenCalled();
    expect(journal.append).not.toHaveBeenCalled();
    expect(boardJournal.append).not.toHaveBeenCalled();
  });

  it("keeps concurrent read-only journal events as complete redacted lines", async () => {
    const stateDir = temporaryDirectory("jhw-cli-");
    const dependencies = makeCliDependencies({
      stateDir,
      env: { GH_PROJECT_TOKEN: "journal-token" },
    });

    await Promise.all(Array.from({ length: 24 }, () => runCli(["portfolio", "status"], dependencies)));
    const lines = (await readFile(join(stateDir, "pilot-journal.jsonl"), "utf8")).trim().split("\n");

    expect(lines).toHaveLength(24);
    expect(lines.map((line) => JSON.parse(line))).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "portfolio status", ok: true }),
    ]));
    expect(lines.join("\n")).not.toContain("journal-token");
  });

  it("returns the bounded actual portfolio result and rejects an untrusted deferred-port response", async () => {
    const dependencies = makeCliDependencies({
      portfolio: {
        status: vi.fn()
          .mockResolvedValueOnce({ page_id: "page-1", markdown: "# Portfolio\n", items: [], repositories: [], truncated: false, total_items: 0 })
          .mockResolvedValueOnce({ page_id: "raw-page-input", nested: { path: "/private/portfolio" } }),
      },
    });

    const valid = await runCli(["portfolio", "status"], dependencies);
    const invalid = await runCli(["portfolio", "status", "--page", "raw-page-input"], dependencies);

    expect(valid.exitCode).toBe(0);
    expect(JSON.parse(valid.stdout)).toMatchObject({ result: { page_id: "page-1", total_items: 0 } });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).not.toContain("raw-page-input");
    expect(invalid.stderr).not.toContain("/private/portfolio");
  });

  it("rejects non-snapshot-relative export paths from an injected portfolio port", async () => {
    const result = await runCli(["portfolio", "export"], makeCliDependencies({
      portfolio: {
        exportSnapshot: async () => ({
          jsonPath: "../portfolio.json",
          markdownPath: "../portfolio.md",
          checksum: "a".repeat(64),
        }),
      },
    }));

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "INVALID_SNAPSHOT_RESULT" } });
    expect(`${result.stdout}${result.stderr}`).not.toContain("../");
  });

  it("rejects swapped JSON/Markdown snapshot paths from an injected portfolio port", async () => {
    const prefix = "2026-08-13T00-00-00.000Z";
    const result = await runCli(["portfolio", "export"], makeCliDependencies({
      portfolio: {
        exportSnapshot: async () => ({
          jsonPath: `${prefix}/portfolio.md`,
          markdownPath: `${prefix}/portfolio.json`,
          checksum: "a".repeat(64),
        }),
      },
    }));

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "INVALID_SNAPSHOT_RESULT" } });
  });
});


describe("managed deployment hook trust", () => {
  it("accepts the exact manifested bootstrap and refuses tampered helper, manifest, and core bytes", async () => {
    const fixture = await task3ClaudeHome();
    const root = fixture.repositoryRoot;
    const source = resolve(import.meta.dirname, "../../../..");
    const store = await import(pathToFileURL(join(source, "scripts/runtime-store.mjs")).href);
    const entry = await import(pathToFileURL(join(source, "scripts/runtime-entry.mjs")).href);
    const cleanup = await import(pathToFileURL(join(source, "scripts/test-support/runtime-fixture-cleanup.mjs")).href);
    for (const name of ["runtime-entry.mjs", "runtime-safety.mjs", "runtime-store.mjs", "jhw-runtime-entry", "jhw-runtime-control", "jhw-runtime-hook"]) {
      await writeFile(join(root, "scripts", name), await readFile(join(source, "scripts", name)), {mode: name.startsWith("jhw-") ? 0o755 : 0o644});
      await chmod(join(root, "scripts", name), name.startsWith("jhw-") ? 0o755 : 0o644);
    }
    await mkdir(join(root, "mcp-server/src"), {recursive:true,mode:0o755});
    await mkdir(join(root, "skills/claude"), {recursive:true,mode:0o755});
    for (const [name, text] of [["mcp-server/package.json", '{"type":"module"}'], ["mcp-server/package-lock.json", '{"lockfileVersion":3}'], ["mcp-server/tsconfig.json", '{}'], ["mcp-server/src/index.ts", 'export {};'], ["skills/claude/task.md", 'fixture'], [".gitignore", '.jhw-runtime/\n']]) {
      await writeFile(join(root, name as string), text as string, {mode:0o644});
    }
    for (const args of [["init","-q"],["add","."],["-c","user.name=Fixture","-c","user.email=f@example.invalid","commit","-qm","fixture"]]) {
      expect(spawnSync("git", args, {cwd:root}).status).toBe(0);
    }
    const release = await store.prepareRelease({repositoryRoot:root, build:async ({stagingRoot}:{stagingRoot:string}) => {
      await mkdir(join(stagingRoot,"mcp-server/dist/control"),{recursive:true,mode:0o755});
      await mkdir(join(stagingRoot,"mcp-server/dist/runtime"),{recursive:true,mode:0o755});
      await mkdir(join(stagingRoot,"mcp-server/node_modules"),{mode:0o755});
      for (const file of ["index.js","control/cli.js","control/hook-adapter.js"]) await writeFile(join(stagingRoot,"mcp-server/dist",file),'#!/usr/bin/env node\n',{mode:0o755});
      for (const file of ["mcp.cjs","control.cjs","hook.cjs"]) await writeFile(join(stagingRoot,"mcp-server/dist/runtime",file),'#!/usr/bin/env node\n',{mode:file === "mcp.cjs" ? 0o644 : 0o755});
    }});
    await entry.installBootstrap({repositoryRoot:root,releaseId:release.releaseId});
    const selected = join(root,".jhw-runtime/releases",release.releaseId);
    await unlink(fixture.launcherPath);
    await symlink(join(root,".jhw-runtime/bootstrap/jhw-runtime-hook"),fixture.launcherPath);
    const cwd=vi.spyOn(process,"cwd").mockReturnValue(fixture.home);
    try {
      const inspect = async () => task3AdapterCoverage(await runCli(["guard","preflight"],makeCliDependencies({env:{HOME:fixture.home},codexRepositoryRoot:selected,claudeHookRuntime:task3ClaudeRuntime()}))).claude;
      expect((await inspect()).enforced).toBe(true);
      for(const target of [join(root,".jhw-runtime/bootstrap/jhw-runtime-hook"),join(root,".jhw-runtime/bootstrap/manifest.json"),join(selected,"mcp-server/dist/runtime/hook.cjs"),join(selected,"scripts/runtime-entry.mjs")]) {
        const bytes=await readFile(target);await writeFile(target,Buffer.concat([bytes,Buffer.from("tampered")]));
        expect((await inspect()).enforced).toBe(false);await writeFile(target,bytes);
      }
      expect((await inspect()).enforced).toBe(true);
    } finally {
      cwd.mockRestore();
      // A prepared release keeps its skill directories read-only.
      cleanup.makeRuntimeFixtureRemovable(fixture.home, { repositories: ["repository"] });
    }
  });
});
