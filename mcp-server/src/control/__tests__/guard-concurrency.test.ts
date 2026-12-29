import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ControlConfig } from "../config.js";
import {
  createGuardServiceCompositionForTesting as createGuardServiceComposition,
  type GuardServiceOptions,
} from "../guard-service.js";
import { GuardRequestStore } from "../guard-state.js";
import { GuardJournal, type GuardJournalEvent, type GuardJournalPort } from "../guard-journal.js";
import { MutationLock, type MutationLockOptions, type MutationLockRuntime } from "../process.js";
import {
  ContractActiveClaimSchema,
  type ContractActiveClaim,
  type TaskRecord,
} from "../schemas.js";
import {
  normalizeWorkContract,
  workContractDigest,
  type WorkContract,
} from "../work-contract.js";

const runFile = promisify(execFile);
const roots: string[] = [];
const TASK_ID = "tsk-018f21e0-7b2c-7a00-8000-000000000001";
const CLAIM_ID = "clm-018f21e0-7b2c-7a00-8000-000000000002";
const SESSION_ID = "codex-guard-concurrency";
const HOST = "cantopsbuildserver";

class MemoryJournal implements GuardJournalPort {
  readonly events: GuardJournalEvent[] = [];

  async append(event: GuardJournalEvent): Promise<void> {
    this.events.push(structuredClone(event));
  }
}

function configFor(stateDir: string): ControlConfig {
  return {
    registryDir: "/srv/registry",
    registryRemote: "origin",
    registryBranch: "main",
    worktreeRoot: "/srv/worktrees",
    buildHost: HOST,
    githubOwner: "owner",
    projectNumber: 1,
    registryRepository: "owner/registry",
    preflightProjectItemId: "PVTI_guard",
    preflightRegistryIssueNumber: 1,
    stateDir,
    guardMode: "enforce",
  };
}

function contract(): WorkContract {
  return normalizeWorkContract({
    version: 1,
    task_id: TASK_ID,
    grants: [{
      capability: "repo.inspect",
      resource: { kind: "repository", id: "repo-guard" },
      coordination: "shared",
    }],
    dependencies: [],
  });
}

function task(workContract: WorkContract): TaskRecord {
  return {
    id: TASK_ID,
    kind: "temporary",
    project_id: "prj-guard",
    repo_id: "repo-guard",
    aliases: ["guard-concurrency"],
    goal: "Guard concurrency fixture",
    done_conditions: ["one permit consumer"],
    expected_scope: ["repository"],
    lifecycle: "active",
    task_role: "standalone",
    work_contract: workContract,
  };
}

function claim(workContract: WorkContract): ContractActiveClaim {
  return ContractActiveClaimSchema.parse({
    task_id: TASK_ID,
    task_alias: "guard-concurrency",
    project_id: "prj-guard",
    repo_id: "repo-guard",
    claim_id: CLAIM_ID,
    origin_adapter: "codex",
    session_id: SESSION_ID,
    host: HOST,
    branch: "task/guard-concurrency",
    worktree_ref: "wt-guard-concurrency",
    source_task_revision: "2026-08-25T00:00:00.000Z",
    started_at: "2026-08-25T00:00:00.000Z",
    work_contract: workContract,
    work_contract_digest: workContractDigest(workContract),
  });
}

function preTool(cwd: string, toolUseId: string): unknown {
  return {
    protocol_version: 1,
    adapter: "codex",
    event: "pre_tool_use",
    session_id: SESSION_ID,
    cwd,
    tool_name: "Edit",
    tool_input: { file_path: "src/file.ts", old_string: "a", new_string: "b" },
    tool_use_id: toolUseId,
  };
}

function prompt(command: string): unknown {
  return {
    protocol_version: 1,
    adapter: "codex",
    event: "user_prompt_submit",
    session_id: SESSION_ID,
    prompt: command,
  };
}

function postTool(toolUseId: string): unknown {
  return {
    protocol_version: 1,
    adapter: "codex",
    event: "post_tool_use",
    session_id: SESSION_ID,
    tool_use_id: toolUseId,
    ok: true,
  };
}

async function fixture(options: {
  afterGuardStateFileSync?: () => Promise<void>;
  afterDecisionJournalSync?: () => Promise<void>;
  registryLockRuntime?: MutationLockRuntime;
  registryLockOptions?: MutationLockOptions;
  serviceOverrides?: Partial<GuardServiceOptions>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "jhw-guard-concurrency-"));
  roots.push(root);
  const cwd = join(root, "src");
  await runFile("git", ["init", "--quiet", root]);
  await mkdir(cwd);
  await writeFile(join(cwd, "file.ts"), "a\n", "utf8");
  const stateDir = join(root, "state");
  const config = configFor(stateDir);
  const registryMutationLock = new MutationLock(
    config,
    {},
    options.registryLockRuntime,
    {},
    options.registryLockOptions,
  );
  const journal = new MemoryJournal();
  const requestStore = new GuardRequestStore(config, {
    journal,
    environment: {},
    ...(options.afterGuardStateFileSync
      ? { stateHooks: { afterStateFileSync: options.afterGuardStateFileSync } }
      : {}),
  });
  const currentContract = contract();
  const currentTask = task(currentContract);
  const currentClaim = claim(currentContract);
  const registryView = {
    withCommittedView: async <T>(read: () => Promise<T>) => read(),
    committedViewIsStale: async () => false,
  };
  const decisionJournal = new GuardJournal(stateDir, options.afterDecisionJournalSync
    ? { afterJournalSync: options.afterDecisionJournalSync }
    : {});
  const serviceOptions = {
    host: HOST,
    digest_key: Buffer.alloc(32, 7),
    claims: {
      resolveSessionClaim: async () => currentClaim,
      listActiveClaims: async () => [currentClaim],
    },
    tasks: {
      getTask: async () => currentTask,
      inspectForGuard: async () => ({
        active: currentClaim,
        worktree: {
          path: root,
          repository_path: root,
          branch: currentClaim.branch,
          worktree_ref: currentClaim.worktree_ref,
          head_sha: "a".repeat(40),
          dirty: false,
          dirty_files: [],
          ahead: 0,
          behind: 0,
        },
      }),
      sourceRevisionForGuard: async () => currentClaim.source_task_revision,
    },
    authority: { assertKnownRequirement: async () => undefined },
    registry_view: registryView,
    guard_request_store: requestStore,
    guard_journal: decisionJournal,
    ...options.serviceOverrides,
  } as Omit<GuardServiceOptions, "registry_mutation_barrier"> & { guard_journal: GuardJournal };
  const composition = createGuardServiceComposition(registryMutationLock, serviceOptions);
  return {
    root,
    cwd,
    stateDir,
    config,
    requestStore,
    journal,
    decisionJournal,
    registryView,
    serviceOptions,
    registryMutationLock,
    composition,
  };
}

async function observedRows(stateDir: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(join(stateDir, "guard-observe-journal.v1.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

function completedLockAcquisition(status = 0): ReturnType<MutationLockRuntime["spawn"]> {
  const emitter = new EventEmitter();
  queueMicrotask(() => emitter.emit("close", status));
  return emitter as ReturnType<MutationLockRuntime["spawn"]>;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("GuardService concurrency and Registry composition", () => {
  it("composes the Guard barrier from the exact Registry-writer MutationLock object", async () => {
    const { registryMutationLock, composition } = await fixture();

    expect(composition.registry_mutation_lock).toBe(registryMutationLock);
  });

  it("rejects a genuine decision journal on a different host state coordinate before it can write there", async () => {
    const fixtureValue = await fixture();
    const unrelatedStateDir = join(fixtureValue.root, "unrelated-state");

    expect(() => createGuardServiceComposition(fixtureValue.registryMutationLock, {
      ...fixtureValue.serviceOptions,
      guard_journal: new GuardJournal(unrelatedStateDir),
    })).toThrow(TypeError);
    await expect(readFile(join(unrelatedStateDir, "guard-journal.jsonl"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects genuine request state on a different host coordinate from Registry and decision journal", async () => {
    const fixtureValue = await fixture();
    const unrelatedConfig = configFor(join(fixtureValue.root, "unrelated-request-state"));
    const unrelatedStore = new GuardRequestStore(unrelatedConfig, {
      journal: new MemoryJournal(),
      environment: {},
    });

    expect(() => createGuardServiceComposition(fixtureValue.registryMutationLock, {
      ...fixtureValue.serviceOptions,
      guard_request_store: unrelatedStore,
    })).toThrow(TypeError);
  });

  it("captures an accessor-backed decision journal once and writes only through that verified identity", async () => {
    const fixtureValue = await fixture();
    const unrelatedStateDir = join(fixtureValue.root, "accessor-journal-state");
    const unrelatedJournal = new GuardJournal(unrelatedStateDir);
    let journalAccesses = 0;
    const options = new Proxy(fixtureValue.serviceOptions, {
      get(target, property, receiver) {
        if (property !== "guard_journal") return Reflect.get(target, property, receiver);
        journalAccesses += 1;
        return journalAccesses <= 2 ? fixtureValue.decisionJournal : unrelatedJournal;
      },
    });

    const composition = createGuardServiceComposition(
      fixtureValue.registryMutationLock,
      options,
    );
    await expect(composition.service.evaluatePreTool({ protocol_version: 2 }))
      .resolves.toMatchObject({ decision: "DENY", code: "GUARD_PROTOCOL_MISMATCH" });

    expect(journalAccesses).toBe(1);
    await expect(readFile(join(fixtureValue.stateDir, "guard-journal.jsonl"), "utf8"))
      .resolves.toContain('"decision_code":"GUARD_PROTOCOL_MISMATCH"');
    await expect(readFile(join(unrelatedStateDir, "guard-journal.jsonl"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("captures an accessor-backed request store once and mutates only that verified identity", async () => {
    const fixtureValue = await fixture();
    const unrelatedStateDir = join(fixtureValue.root, "accessor-request-state");
    const unrelatedStore = new GuardRequestStore(configFor(unrelatedStateDir), {
      journal: new MemoryJournal(),
      environment: {},
    });
    let storeAccesses = 0;
    const options = { ...fixtureValue.serviceOptions };
    Object.defineProperty(options, "guard_request_store", {
      configurable: true,
      enumerable: true,
      get() {
        storeAccesses += 1;
        return storeAccesses <= 4 ? fixtureValue.requestStore : unrelatedStore;
      },
    });

    const composition = createGuardServiceComposition(
      fixtureValue.registryMutationLock,
      options,
    );
    await expect(composition.service.evaluatePreTool(preTool(
      fixtureValue.cwd,
      "call-single-store-identity",
    ))).resolves.toMatchObject({ decision: "PERMIT_REQUIRED" });

    expect(storeAccesses).toBe(1);
    const state = JSON.parse(
      await readFile(join(fixtureValue.stateDir, "guard-requests.yaml"), "utf8"),
    ) as { requests: Array<{ state: string }> };
    expect(state.requests).toEqual([expect.objectContaining({ state: "PENDING" })]);
    await expect(readFile(join(unrelatedStateDir, "guard-requests.yaml"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("composes exact matching coordinates and writes the decision journal at that coordinate", async () => {
    const fixtureValue = await fixture();

    await expect(fixtureValue.composition.service.evaluatePreTool({ protocol_version: 2 }))
      .resolves.toMatchObject({ decision: "DENY", code: "GUARD_PROTOCOL_MISMATCH" });
    const rows = (await readFile(join(fixtureValue.stateDir, "guard-journal.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line) as GuardJournalEvent);
    expect(rows).toEqual([
      expect.objectContaining({ event: "decision", decision_code: "GUARD_PROTOCOL_MISMATCH" }),
    ]);
  });

  it("normalizes equivalent host coordinate spellings before composing all three authorities", async () => {
    const fixtureValue = await fixture();
    const spellingDirectory = join(fixtureValue.root, "coordinate-spelling");
    await mkdir(spellingDirectory);
    const equivalentStateDir = `${spellingDirectory}/../state`;
    const equivalentStore = new GuardRequestStore(configFor(equivalentStateDir), {
      journal: new MemoryJournal(),
      environment: {},
    });
    const composition = createGuardServiceComposition(fixtureValue.registryMutationLock, {
      ...fixtureValue.serviceOptions,
      guard_request_store: equivalentStore,
      guard_journal: new GuardJournal(equivalentStateDir),
    });

    await expect(composition.service.evaluatePreTool(preTool(
      fixtureValue.cwd,
      "call-normalized-coordinate",
    ))).resolves.toMatchObject({ decision: "PERMIT_REQUIRED" });
    await expect(readFile(join(fixtureValue.stateDir, "guard-journal.jsonl"), "utf8"))
      .resolves.toContain('"event":"decision"');
  });

  it("does not treat a symlink spelling as matching host coordinate authority", async () => {
    const fixtureValue = await fixture();
    const aliasStateDir = join(fixtureValue.root, "state-alias");
    await symlink(fixtureValue.stateDir, aliasStateDir, "dir");

    expect(() => createGuardServiceComposition(fixtureValue.registryMutationLock, {
      ...fixtureValue.serviceOptions,
      guard_journal: new GuardJournal(aliasStateDir),
    })).toThrow(TypeError);
  });

  it("pins Registry and request-state I/O against post-construction config retargeting", async () => {
    const fixtureValue = await fixture();
    const retargetedStateDir = join(fixtureValue.root, "retargeted-state");
    fixtureValue.config.stateDir = retargetedStateDir;

    await expect(fixtureValue.composition.service.evaluatePreTool(preTool(
      fixtureValue.cwd,
      "call-config-retarget",
    ))).resolves.toMatchObject({ decision: "PERMIT_REQUIRED" });
    const state = JSON.parse(
      await readFile(join(fixtureValue.stateDir, "guard-requests.yaml"), "utf8"),
    ) as { requests: Array<{ state: string }> };
    expect(state.requests).toEqual([expect.objectContaining({ state: "PENDING" })]);
    await expect(readFile(join(retargetedStateDir, "guard-requests.yaml"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("pins decision-journal I/O against a public-property retarget attempt", async () => {
    const fixtureValue = await fixture();
    const retargetedStateDir = join(fixtureValue.root, "retargeted-journal");
    (fixtureValue.decisionJournal as unknown as { stateDir: string }).stateDir = retargetedStateDir;

    await expect(fixtureValue.composition.service.evaluatePreTool({ protocol_version: 2 }))
      .resolves.toMatchObject({ decision: "DENY", code: "GUARD_PROTOCOL_MISMATCH" });
    await expect(readFile(join(fixtureValue.stateDir, "guard-journal.jsonl"), "utf8"))
      .resolves.toContain('"decision_code":"GUARD_PROTOCOL_MISMATCH"');
    await expect(readFile(join(retargetedStateDir, "guard-journal.jsonl"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects derived, overridden, and provenance-less journal authorities at composition", async () => {
    const fixtureValue = await fixture();
    class DerivedGuardJournal extends GuardJournal {}
    const overridden = new GuardJournal(fixtureValue.stateDir);
    Object.defineProperty(overridden, "append", { value: vi.fn(async () => undefined) });
    const provenanceLess = Object.create(GuardJournal.prototype) as GuardJournal;
    const candidates = [
      new DerivedGuardJournal(fixtureValue.stateDir),
      overridden,
      provenanceLess,
    ];

    for (const guardJournal of candidates) {
      expect(() => createGuardServiceComposition(fixtureValue.registryMutationLock, {
        ...fixtureValue.serviceOptions,
        guard_journal: guardJournal,
      })).toThrow(TypeError);
    }
  });

  it("rejects a provenance-less request store at composition", async () => {
    const fixtureValue = await fixture();
    const provenanceLess = Object.create(GuardRequestStore.prototype) as GuardRequestStore;

    expect(() => createGuardServiceComposition(fixtureValue.registryMutationLock, {
      ...fixtureValue.serviceOptions,
      guard_request_store: provenanceLess,
    })).toThrow(TypeError);
  });

  it("holds the Registry writer lock before entering the independent Guard state mutation", async () => {
    let stateMutationEntered!: () => void;
    const entered = new Promise<void>((resolve) => { stateMutationEntered = resolve; });
    let releaseStateMutation!: () => void;
    const release = new Promise<void>((resolve) => { releaseStateMutation = resolve; });
    const { cwd, composition } = await fixture({
      afterGuardStateFileSync: async () => {
        stateMutationEntered();
        await release;
      },
    });
    let writerEntered = false;
    const evaluation = composition.service.evaluatePreTool(preTool(cwd, "call-lock-order"));
    await entered;

    await expect(composition.registry_mutation_lock.run(async () => {
      writerEntered = true;
    })).rejects.toMatchObject({ code: "LOCK_CONTENDED" });
    expect(writerEntered).toBe(false);

    releaseStateMutation();
    await expect(evaluation).resolves.toMatchObject({ decision: "PERMIT_REQUIRED" });
  });

  it("allows exactly one of two simultaneous approved hook retries and stably denies the replay", async () => {
    const { cwd, composition, requestStore } = await fixture();
    const first = await composition.service.evaluatePreTool(preTool(cwd, "call-request"));
    if (first.decision !== "PERMIT_REQUIRED") throw new Error("expected permit request");
    await expect(composition.service.submitUserPrompt(prompt(first.approval_command)))
      .resolves.toMatchObject({ status: "APPROVED", request_id: first.request_id });

    const outcomes = await Promise.all([
      composition.service.evaluatePreTool(preTool(cwd, "call-race-a")),
      composition.service.evaluatePreTool(preTool(cwd, "call-race-b")),
    ]);

    expect(outcomes.filter((entry) => entry.decision === "ALLOW")).toHaveLength(1);
    expect(outcomes.filter((entry) => entry.decision === "DENY" && entry.code === "GUARD_PERMIT_CONSUMED"))
      .toHaveLength(1);
    const inspected = await requestStore.inspect();
    expect(inspected).toMatchObject({
      status: "ready",
      requests: [expect.objectContaining({
        request_id: first.request_id,
        state: "CONSUMED",
        correlation_id: expect.stringMatching(/^call-race-[ab]$/u),
      })],
    });
  });

  it("serializes exact retries across distinct concrete Registry locks and request stores on one host coordinate", async () => {
    let blockConsume = false;
    let consumeEntered!: () => void;
    const entered = new Promise<void>((resolve) => { consumeEntered = resolve; });
    let releaseConsume!: () => void;
    const release = new Promise<void>((resolve) => { releaseConsume = resolve; });
    const fixtureValue = await fixture({
      afterGuardStateFileSync: async () => {
        if (!blockConsume) return;
        consumeEntered();
        await release;
      },
    });
    const secondStore = new GuardRequestStore(fixtureValue.config, {
      journal: new MemoryJournal(),
      environment: {},
    });
    const secondLock = new MutationLock(fixtureValue.config, {});
    const secondComposition = createGuardServiceComposition(secondLock, {
      ...fixtureValue.serviceOptions,
      guard_request_store: secondStore,
      guard_journal: new GuardJournal(fixtureValue.stateDir),
    });
    const first = await fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-cross-object-request"),
    );
    if (first.decision !== "PERMIT_REQUIRED") throw new Error("expected permit request");
    await fixtureValue.composition.service.submitUserPrompt(prompt(first.approval_command));

    blockConsume = true;
    const firstRetry = fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-cross-object-a"),
    );
    await entered;
    const secondRetry = secondComposition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-cross-object-b"),
    );
    const beforeRelease = await Promise.race([
      secondRetry.then((decision) => ({ status: "settled" as const, decision })),
      new Promise<{ status: "waiting" }>((resolve) => setTimeout(() => resolve({ status: "waiting" }), 150)),
    ]);
    releaseConsume();
    const outcomes = await Promise.all([firstRetry, secondRetry]);

    expect(beforeRelease).toEqual({ status: "waiting" });
    expect(outcomes.filter((entry) => entry.decision === "ALLOW")).toHaveLength(1);
    expect(outcomes.filter((entry) => entry.decision === "DENY" && entry.code === "GUARD_PERMIT_CONSUMED"))
      .toHaveLength(1);
  });

  it("fails same-async-chain Guard reentrancy before enqueue without deadlocking the outer evaluation", async () => {
    const fixtureValue = await fixture();
    const originalView = fixtureValue.registryView.withCommittedView;
    let recursed = false;
    let nestedResult: unknown;
    let nestedCompletion: Promise<unknown> | undefined;
    fixtureValue.registryView.withCommittedView = async <T>(read: () => Promise<T>): Promise<T> => {
      if (!recursed) {
        recursed = true;
        const nested = fixtureValue.composition.service.evaluatePreTool(
          preTool(fixtureValue.cwd, "call-reentrant-inner"),
        );
        nestedCompletion = nested;
        nestedResult = await Promise.race([
          nested,
          new Promise((resolve) => setTimeout(() => resolve("timed-out"), 150)),
        ]);
      }
      return originalView(read);
    };

    const outer = await fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-reentrant-outer"),
    );
    await nestedCompletion;

    expect(nestedResult).toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE" });
    expect(outer).toMatchObject({ decision: "PERMIT_REQUIRED" });
  });

  it("bounds Guard waiters and cleans admission after the held evaluation drains", async () => {
    let stateMutationEntered!: () => void;
    const entered = new Promise<void>((resolve) => { stateMutationEntered = resolve; });
    let releaseStateMutation!: () => void;
    const release = new Promise<void>((resolve) => { releaseStateMutation = resolve; });
    const fixtureValue = await fixture({
      afterGuardStateFileSync: async () => {
        stateMutationEntered();
        await release;
      },
    });
    const held = fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-capacity-held"),
    );
    await entered;
    const contenders = Array.from({ length: 17 }, (_, index) =>
      fixtureValue.composition.service.evaluatePreTool(
        preTool(fixtureValue.cwd, `call-capacity-${index}`),
      ));
    const overflow = await Promise.race([
      Promise.any(contenders.map(async (result) => {
        const decision = await result;
        if (decision.decision === "DENY" && decision.code === "GUARD_UNAVAILABLE") return decision;
        return new Promise<never>(() => undefined);
      })),
      new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 200)),
    ]);

    releaseStateMutation();
    await Promise.all([held, ...contenders]);
    expect(overflow).toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE" });
    await expect(fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-capacity-after-drain"),
    )).resolves.toMatchObject({ decision: "PERMIT_REQUIRED" });
  });

  it("drains Guard admission after callback and acquisition failures", async () => {
    let acquisition = 0;
    const acquisitionStatuses = [75, 1, 0, 0, 0];
    const fixtureValue = await fixture({
      registryLockRuntime: {
        spawn: () => completedLockAcquisition(acquisitionStatuses[acquisition++] ?? 0),
      },
    });

    await expect(fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-acquire-contention"),
    )).resolves.toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE" });
    await expect(fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-acquire-nonzero"),
    )).resolves.toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE" });
    await expect(fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-after-acquire-failure"),
    )).resolves.toMatchObject({ decision: "PERMIT_REQUIRED" });

    const originalView = fixtureValue.registryView.withCommittedView;
    fixtureValue.registryView.withCommittedView = async () => {
      throw new Error("callback failed");
    };
    await expect(fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-callback-failure"),
    )).resolves.toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE" });
    fixtureValue.registryView.withCommittedView = originalView;
    await expect(fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-after-callback-failure"),
    )).resolves.toMatchObject({ decision: "PERMIT_REQUIRED" });
  });

  it("lets observe mode record and allow a Registry writer holding registry.lock, while enforce denies", async () => {
    // Status 75 is the flock helper's contention exit: another Registry writer
    // holds registry.lock past the bounded Guard wait (#241). Observe mode only
    // waits for it after an unlocked read it cannot trust (#390).
    const heldByWriter = { spawn: () => completedLockAcquisition(75) };
    const registryLockOptions: MutationLockOptions = { contendedReason: "registry_state_lock" };
    const recordsChanging = async (): Promise<never> => { throw new Error("Registry checkout disagrees with HEAD"); };
    const observeOverrides = {
      mode: "observe" as const,
      inspect_guard_state: async () => true,
      claims: { resolveSessionClaim: recordsChanging, listActiveClaims: recordsChanging },
    };

    const enforce = await fixture({ registryLockRuntime: heldByWriter, registryLockOptions });
    await expect(enforce.composition.service.evaluatePreTool(preTool(enforce.cwd, "call-busy-enforce")))
      .resolves.toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE", reason: "registry_state_lock" });

    const observe = await fixture({
      registryLockRuntime: heldByWriter,
      registryLockOptions,
      serviceOverrides: observeOverrides,
    });
    await expect(observe.composition.service.evaluatePreTool(preTool(observe.cwd, "call-busy-observe")))
      .resolves.toMatchObject({ decision: "ALLOW", observed_decision: "DENY" });
    // Only vocabulary an older release already knows, so a rollback still reads the journal.
    expect(JSON.parse(await readFile(join(observe.stateDir, "guard-observe-journal.v1.jsonl"), "utf8")))
      .toMatchObject({
        mode: "observe",
        observed_decision: "DENY",
        decision_code: "GUARD_UNAVAILABLE",
        error_reason: "registry_state_lock",
      });

    // Contention without the Registry writer's reason, or with another lock's
    // reason, is an ordinary Guard self-failure: observe records plain
    // GUARD_UNAVAILABLE (no reason) and allows; enforce keeps the deny.
    for (const [label, options] of [
      ["unlabeled", undefined],
      ["board", { contendedReason: "board_state_lock" } satisfies MutationLockOptions],
    ] as const) {
      const enforceOther = await fixture({
        registryLockRuntime: heldByWriter,
        ...(options ? { registryLockOptions: options } : {}),
      });
      const denied = await enforceOther.composition.service.evaluatePreTool(preTool(enforceOther.cwd, `call-busy-${label}`));
      expect(denied, label).toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE" });
      expect(denied, label).not.toHaveProperty("reason");

      const other = await fixture({
        registryLockRuntime: heldByWriter,
        ...(options ? { registryLockOptions: options } : {}),
        serviceOverrides: observeOverrides,
      });
      const decision = await other.composition.service.evaluatePreTool(preTool(other.cwd, `call-busy-${label}`));
      expect(decision, label).toMatchObject({ decision: "ALLOW", observed_decision: "DENY" });
      const row = JSON.parse(await readFile(join(other.stateDir, "guard-observe-journal.v1.jsonl"), "utf8"));
      expect(row, label).toMatchObject({ mode: "observe", observed_decision: "DENY", decision_code: "GUARD_UNAVAILABLE" });
      expect(row, label).not.toHaveProperty("error_reason");
    }
  });

  it("decides in observe mode without registry.lock while another process holds it", async () => {
    const acquisitions: string[][] = [];
    const value = await fixture({
      registryLockRuntime: {
        spawn: (_command, args) => {
          acquisitions.push([...args]);
          return completedLockAcquisition(75);
        },
      },
      serviceOverrides: { mode: "observe", inspect_guard_state: async () => true },
    });

    await expect(value.composition.service.evaluatePreTool(preTool(value.cwd, "call-unlocked")))
      .resolves.toMatchObject({ decision: "ALLOW", observed_decision: "PERMIT_REQUIRED" });

    expect(acquisitions).toEqual([]);
    expect(await observedRows(value.stateDir)).toEqual([
      expect.objectContaining({ observed_decision: "PERMIT_REQUIRED", task_id: TASK_ID, claim_id: CLAIM_ID }),
    ]);
  });

  it("reads again under registry.lock when the unlocked observe read cannot be trusted", async () => {
    const failOnce = <T>(value: () => T) => {
      let calls = 0;
      return async (): Promise<T> => {
        if (++calls === 1) throw new Error("Registry checkout disagrees with HEAD");
        return value();
      };
    };
    // The evaluation asks twice whether HEAD moved: after its last record read and right before it answers.
    const staleAt = (check: number) => {
      let checks = 0;
      return {
        withCommittedView: async <T>(read: () => Promise<T>) => read(),
        committedViewIsStale: async () => ++checks === check,
      };
    };
    const activeClaim = claim(contract());
    const untrusted: Record<string, Partial<GuardServiceOptions>> = {
      "record differs from the commit": {
        claims: { resolveSessionClaim: async () => activeClaim, listActiveClaims: failOnce(() => [activeClaim]) },
      },
      "HEAD moved during the read": { registry_view: staleAt(1) },
      "HEAD moved right before the answer": { registry_view: staleAt(2) },
      "resource authority could not be read": { authority: { assertKnownRequirement: failOnce(() => undefined) } },
      "commit could not be pinned": {
        registry_view: {
          withCommittedView: (() => {
            let calls = 0;
            return async <T>(read: () => Promise<T>) => {
              if (++calls === 1) throw new Error("Unable to resolve Registry HEAD");
              return read();
            };
          })(),
          committedViewIsStale: async () => false,
        },
      },
    };
    for (const [label, overrides] of Object.entries(untrusted)) {
      const acquisitions: string[][] = [];
      const value = await fixture({
        registryLockRuntime: {
          spawn: (_command, args) => {
            acquisitions.push([...args]);
            return completedLockAcquisition();
          },
        },
        serviceOverrides: { mode: "observe", inspect_guard_state: async () => true, ...overrides },
      });

      await expect(value.composition.service.evaluatePreTool(preTool(value.cwd, "call-read-again")), label)
        .resolves.toMatchObject({ decision: "ALLOW", observed_decision: "PERMIT_REQUIRED" });

      expect(acquisitions, label).toEqual([["-w", "5", "-E", "75", "3"]]);
      expect(await observedRows(value.stateDir), label).toEqual([
        expect.objectContaining({ observed_decision: "PERMIT_REQUIRED", task_id: TASK_ID, claim_id: CLAIM_ID }),
      ]);
    }
  });

  it("records nothing of a dropped unlocked read", async () => {
    const activeClaim = claim(contract());
    let reads = 0;
    const value = await fixture({
      serviceOverrides: {
        mode: "observe",
        inspect_guard_state: async () => true,
        // The Claim ends between the two reads, after the first one had already seen it.
        claims: { resolveSessionClaim: async () => undefined, listActiveClaims: async () => ++reads === 1 ? [activeClaim] : [] },
        authority: { assertKnownRequirement: async () => { throw new Error("Repository record is being replaced"); } },
      },
    });

    await expect(value.composition.service.evaluatePreTool(preTool(value.cwd, "call-dropped-read")))
      .resolves.toMatchObject({ decision: "ALLOW", observed_decision: "DENY" });

    expect(reads).toBe(2);
    const rows = await observedRows(value.stateDir);
    expect(rows).toEqual([expect.objectContaining({ observed_decision: "DENY", decision_code: "GUARD_CLAIM_REQUIRED" })]);
    for (const key of ["task_id", "claim_id", "operation_digest", "requirements"]) expect(rows[0]).not.toHaveProperty(key);
  });

  it("reads nothing before registry.lock in enforce mode or for an approval prompt", async () => {
    let views = 0;
    const value = await fixture({
      registryLockRuntime: { spawn: () => completedLockAcquisition(75) },
      serviceOverrides: {
        registry_view: {
          withCommittedView: async <T>(read: () => Promise<T>) => {
            views += 1;
            return read();
          },
          committedViewIsStale: async () => false,
        },
      },
    });

    await expect(value.composition.service.evaluatePreTool(preTool(value.cwd, "call-enforce-order")))
      .resolves.toMatchObject({ decision: "DENY", code: "GUARD_UNAVAILABLE" });
    await expect(value.composition.service.submitUserPrompt(prompt("/jhw:unlock req-018f21e0-7b2c-7a00-8000-000000000003")))
      .resolves.toMatchObject({ code: "GUARD_UNAVAILABLE" });
    expect(views).toBe(0);
  });

  it("appends the decision journal only after releasing the Registry writer lock", async () => {
    let journalEntered!: () => void;
    const entered = new Promise<void>((resolve) => { journalEntered = resolve; });
    let releaseJournal!: () => void;
    const release = new Promise<void>((resolve) => { releaseJournal = resolve; });
    const fixtureValue = await fixture({
      afterDecisionJournalSync: async () => {
        journalEntered();
        await release;
      },
    });
    const evaluation = fixtureValue.composition.service.evaluatePreTool(
      preTool(fixtureValue.cwd, "call-decision-journal-order"),
    );
    const reachedJournal = await Promise.race([
      entered.then(() => true),
      evaluation.then(() => false),
    ]);
    let writerEntered = false;
    if (reachedJournal) {
      await fixtureValue.registryMutationLock.run(async () => {
        writerEntered = true;
      });
      releaseJournal();
    }
    await evaluation;

    expect(reachedJournal).toBe(true);
    expect(writerEntered).toBe(true);
  });

  it("holds the Registry writer lock before completing consumed Guard state", async () => {
    let blockCompletion = false;
    let completionMutationEntered!: () => void;
    const entered = new Promise<void>((resolve) => { completionMutationEntered = resolve; });
    let releaseCompletionMutation!: () => void;
    const release = new Promise<void>((resolve) => { releaseCompletionMutation = resolve; });
    const { cwd, composition } = await fixture({
      afterGuardStateFileSync: async () => {
        if (!blockCompletion) return;
        completionMutationEntered();
        await release;
      },
    });
    const first = await composition.service.evaluatePreTool(preTool(cwd, "call-completion-request"));
    if (first.decision !== "PERMIT_REQUIRED") throw new Error("expected permit request");
    await composition.service.submitUserPrompt(prompt(first.approval_command));
    await composition.service.evaluatePreTool(preTool(cwd, "call-completion"));

    blockCompletion = true;
    const completion = composition.service.completePostTool(postTool("call-completion"));
    await entered;

    await expect(composition.registry_mutation_lock.run(async () => undefined))
      .rejects.toMatchObject({ code: "LOCK_CONTENDED" });

    releaseCompletionMutation();
    await expect(completion).resolves.toMatchObject({ status: "COMPLETED" });
  });
});
