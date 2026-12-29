import { createHash } from "node:crypto";

import type {
  ClaimTaskInput,
  FinishOutcome,
  RecoveryAction,
  RecoveryResult,
} from "./claim-service.js";
import type { ControlConfig } from "./config.js";
import { RegistryRecordStore, type RegistryDirectoryEntry } from "./codec.js";
import { ControlError } from "./errors.js";
import {
  GuardJournal,
  type GuardSessionEndEvidence,
} from "./guard-journal.js";
import type { GuardAdapter } from "./guard-protocol.js";
import {
  buildHandoff,
  canonicalHandoffPath,
  assertValidHandoff,
  parseHandoffSections,
  LOCAL_HANDOFF_RELATIVE_PATH,
  MAX_HANDOFF_BYTES,
  writeRegistryHandoff,
  writeWorktreeHandoff,
  type HandoffInput,
} from "./handoff.js";
import type { RegistryMutationResult, RegistryTransactionResult } from "./registry-git.js";
import { taskRelativePath } from "./registry-paths.js";
import {
  ConflictingClaimSummarySchema,
  type ActiveClaim,
  type ClaimHistory,
  type ConflictingClaimSummary,
  type ContractActiveClaim,
  type ErrorReason,
  type FormalTask,
  REFUSED_LIST_FIELDS,
  REFUSED_SCALAR_FIELDS,
  type RepositoryRecord,
  RepositoryRecordSchema,
  type TaskRecord,
  TaskRecordSchema,
  type TaskRole,
  type TemporaryLifecycle,
} from "./schemas.js";
import { assertNoAbsoluteHostPaths, createSensitiveDataPolicy, type SensitiveDataPolicy } from "./sensitive-data.js";
import type { TaskCompletionEvidence, TaskCompletionEvidenceRecord } from "./task-completion.js";
import {
  worktreePlan,
  type ReleasedCleanupStatus,
  type RetainedWorktreeGeneration,
  type WorktreeCleanupOptions,
  type WorktreeCreateResult,
  type WorktreeInspection,
  type WorktreeMappingRepairInput,
  type WorktreeMappingRepairResult,
  type WorktreeRemovalResult,
} from "./worktree.js";

export interface ClaimServicePort {
  claimTask(input: ClaimTaskInput): Promise<ContractActiveClaim>;
  finishClaim(taskId: string, claimId: string, outcome: FinishOutcome): Promise<ClaimHistory>;
  recoverClaim(taskId: string, claimId: string, action: RecoveryAction): Promise<RecoveryResult>;
  assertOwner(taskId: string, claimId: string): Promise<ActiveClaim>;
  getClaimHistory(taskId: string, claimId: string): Promise<ClaimHistory>;
  latestClaimHistory(taskId: string): Promise<ClaimHistory>;
  latestHandoffHistory(taskId: string): Promise<ClaimHistory>;
  getActive(taskId: string): Promise<ActiveClaim | undefined>;
  listActiveClaims(): Promise<ActiveClaim[]>;
  markCompletionReady(
    taskId: string,
    claimId: string,
    evidence: TaskCompletionEvidence,
  ): Promise<TaskCompletionEvidenceRecord>;
  getCompletionEvidence(taskId: string, claimId: string): Promise<TaskCompletionEvidenceRecord>;
}

export interface WorktreeManagerPort {
  assertStartReady(
    taskId: string,
    taskAlias: string,
    retained?: RetainedWorktreeGeneration,
  ): Promise<void>;
  createOrReuse(claim: ActiveClaim, repositoryPath: string): Promise<WorktreeCreateResult>;
  inspect(claim: ActiveClaim): Promise<WorktreeInspection>;
  removeIfSafe(claim: ActiveClaim): Promise<WorktreeRemovalResult>;
  assertForceEndEligible(previous: ActiveClaim): Promise<{ mapped: boolean }>;
  assertTakeoverEligible(previous: ActiveClaim): Promise<void>;
  rebindTakeover(previous: ClaimHistory, successor: ActiveClaim): Promise<{ changed: boolean }>;
  repairOrphanedMapping(input: WorktreeMappingRepairInput): Promise<WorktreeMappingRepairResult>;
  cleanupReleased(history: ClaimHistory, options?: WorktreeCleanupOptions): Promise<WorktreeRemovalResult>;
  releasedCleanupStatus?(
    history: ClaimHistory, handoffContent?: string, forceEndedIssueClosed?: boolean,
  ): Promise<ReleasedCleanupStatus>;
  claimsMappedToCheckout(
    claims: readonly ActiveClaim[],
    repositoryPath: string,
    repositorySlug: string,
  ): Promise<ReadonlySet<string>>;
}

export type { ReleasedCleanupStatus } from "./worktree.js";

export interface RegistryGitPort {
  transact(message: string, mutate: () => Promise<RegistryMutationResult>): Promise<RegistryTransactionResult>;
  assertHeadRegularFile(relativePath: string): Promise<void>;
  readHeadRegularBlob(relativePath: string): Promise<Buffer>;
  listHeadDirectoryEntries(relativeDirectory: string, maximumEntries: number): Promise<RegistryDirectoryEntry[]>;
  readHeadRegularFile(relativePath: string): Promise<string>;
  headRegularBlobObjectId(relativePath: string): Promise<string>;
  assertReadyReadOnly(): Promise<string>;
}

export interface TaskStartInput {
  task_id: string;
  task_alias: string;
  project_id: string;
  repo_id: string;
  origin_adapter: GuardAdapter;
  session_id: string;
  repository_path: string;
}

export interface TaskStartResult {
  claim: ActiveClaim;
  worktree_ref: string;
  branch: string;
  reused: boolean;
}

export interface TaskStatusResult {
  active: ActiveClaim;
  worktree: Omit<WorktreeInspection, "path" | "repository_path">;
}

export type CurrentTaskSummary =
  | { task_id: string; kind: "formal"; issue_url: string; task_role?: TaskRole }
  | { task_id: string; kind: "temporary"; lifecycle: TemporaryLifecycle }
  | { task_id: string; kind: "child"; lifecycle: TemporaryLifecycle; parent_task_id: string };

export interface CurrentTaskContextInput {
  project_id: string;
  repo_id: string;
  repository_slug: string;
  repository_path: string;
  origin_adapter: GuardAdapter;
  session_id: string;
}

export type CurrentTaskContextResult =
  | { project_id: string; repo_id: string; match: "none" }
  | { project_id: string; repo_id: string; match: "ambiguous"; candidate_count: number }
  | {
      project_id: string;
      repo_id: string;
      match: "unique";
      task: CurrentTaskSummary;
      claim: ConflictingClaimSummary;
      relation: {
        session_match: boolean;
        worktree_match: boolean;
        owner: "current" | "mismatch" | "unverifiable";
      };
    };

/** Internal read-only Guard view. Host paths must never enter a decision envelope. */
export interface GuardTaskInspection {
  active: ActiveClaim;
  worktree: WorktreeInspection;
}


export interface TaskFinishInput {
  task_id: string;
  claim_id: string;
  status: "completed" | "handoff" | "abandoned";
  validation: string[];
  outcome?: string;
  source_task_revision?: string;
  progress?: HandoffInput["progress"];
  failures?: HandoffInput["failures"];
  next_step?: HandoffInput["next_step"];
  related_adr_and_evidence?: HandoffInput["related_adr_and_evidence"];
}

export interface TaskCompletionReadyInput {
  task_id: string;
  claim_id: string;
  integration_validation: string[];
  child_dispositions: TaskCompletionEvidence["child_dispositions"];
}

export interface TaskFinishHistory extends ClaimHistory {
  handoff_pointer?: string;
}

export interface TaskFinishResult {
  history: TaskFinishHistory;
  worktree_removed: boolean;
  cleanup_error?: string;
}

export interface TaskHandoffResult {
  handoff_pointer: string;
  task_id: string;
  claim_id: string;
  source_task_revision: string;
  generated_at: string;
  sections: ReturnType<typeof parseHandoffSections>;
}

export type TaskResumeContext =
  | { available: false }
  | { available: true; handoff: TaskHandoffResult };

export type TaskRecoveryDiscovery =
  | {
      state: "inactive";
      handoff: TaskResumeContext;
      released:
        | { available: false }
        | {
            available: true;
            unique_latest: true;
            claim_id: string;
            status: ClaimHistory["status"];
            released_at: string;
            host: string;
            branch: string;
            worktree_ref: string;
            repository_slug: string;
            registry_head: string;
            history_sha256: string;
            cleanup: ReleasedCleanupStatus;
          };
    }
  | {
      state: "active";
      claim: ConflictingClaimSummary;
      recovery: {
        process_exists: boolean;
        worktree_mapped: boolean;
        dirty: boolean;
        ahead: number;
        session_end: GuardSessionEndEvidence;
      };
    };

export interface TaskRecoverInput {
  task_id: string;
  claim_id: string;
  action: RecoveryAction | { kind: "cleanup"; cleanup_proof?: string } | { kind: "repair-mapping"; worktree_ref: string };
}

export interface TaskCleanupRecoveryResult {
  kind: "cleanup";
  history: ClaimHistory;
  worktree: WorktreeRemovalResult;
}

export type TaskRecoveryResult =
  | Exclude<RecoveryResult, { kind: "status" }>
  | (Extract<RecoveryResult, { kind: "status" }> & { session_end: GuardSessionEndEvidence })
  | TaskCleanupRecoveryResult
  | WorktreeMappingRepairResult;

export interface TaskServiceHooks {
  afterClaim?: (claim: ActiveClaim) => void | Promise<void>;
  readFormalIssueState?: (task: FormalTask, repository: RepositoryRecord) => Promise<"open" | "closed">;
}

const safeWorktreeCreateCodes = new Set([
  "COMMAND_FAILED",
  "HOST_MISMATCH",
  "INVALID_GIT_STATE",
  "INVALID_REPOSITORY_PATH",
  "UNSAFE_STATE_PATH",
  "UNSAFE_WORKTREE_PATH",
  "UNSAFE_WORKTREE_ROOT",
  "WORKTREE_BRANCH_MISMATCH",
  "WORKTREE_MAPPING_MISMATCH",
  "WORKTREE_PATH_EXISTS",
  "WORKTREE_REPOSITORY_MISMATCH",
]);

function worktreeCreateValidation(cause: unknown): string {
  const code = cause instanceof ControlError && safeWorktreeCreateCodes.has(cause.code) ? cause.code : "unknown";
  return `worktree_create_failed:${code}`;
}

const maximumReusableClaimGenerations = 64;

function releasedHistoryIdentity(history: ClaimHistory): string {
  return JSON.stringify({
    task_id: history.task_id,
    task_alias: history.task_alias,
    project_id: history.project_id,
    repo_id: history.repo_id,
    claim_id: history.claim_id,
    host: history.host,
    branch: history.branch,
    worktree_ref: history.worktree_ref,
    released_at: history.released_at,
    status: history.status,
    head_sha: history.head_sha,
  });
}

function releasedHistorySha256(history: ClaimHistory): string {
  return createHash("sha256").update(JSON.stringify(history), "utf8").digest("hex");
}

function reusableDisposition(history: ClaimHistory): Exclude<RetainedWorktreeGeneration["disposition"], "active"> | undefined {
  if (history.status === "handoff") return "handoff";
  if (history.status === "force-ended") return "force-ended";
  if (history.status === "abandoned" && history.outcome === "worktree_create_failed") return "create-failed";
  return undefined;
}

function currentTaskSummary(task: TaskRecord): CurrentTaskSummary {
  switch (task.kind) {
    case "formal":
      return {
        task_id: task.id,
        kind: task.kind,
        issue_url: task.issue_url,
        ...(task.task_role !== undefined ? { task_role: task.task_role } : {}),
      };
    case "temporary":
      return { task_id: task.id, kind: task.kind, lifecycle: task.lifecycle };
    case "child":
      return {
        task_id: task.id,
        kind: task.kind,
        lifecycle: task.lifecycle,
        parent_task_id: task.parent_task_id,
      };
  }
}

function assertValidation(validation: string[]): void {
  if (
    !Array.isArray(validation) ||
    validation.length === 0 ||
    validation.length > 64 ||
    validation.some((line) =>
      typeof line !== "string" || !line.trim() || Buffer.byteLength(line, "utf8") > 512)
  ) {
    throw new ControlError("INVALID_FINISH_OUTCOME", "Task finish validation is missing or exceeds its bounded schema");
  }
}

function assertFinishInput(input: TaskFinishInput): void {
  assertValidation(input.validation);
  if (input.outcome !== undefined && (!input.outcome.trim() || Buffer.byteLength(input.outcome, "utf8") > 4096)) {
    throw new ControlError("INVALID_FINISH_OUTCOME", "Task finish outcome is empty or exceeds its bounded schema");
  }
  if (input.status === "completed" && input.outcome === undefined) {
    throw new ControlError("INVALID_FINISH_OUTCOME", "Completed Task finish requires an outcome");
  }
  if (
    input.status !== "handoff" &&
    [input.source_task_revision, input.progress, input.failures, input.next_step, input.related_adr_and_evidence]
      .some((value) => value !== undefined)
  ) {
    throw new ControlError("INVALID_FINISH_OUTCOME", "Only Handoff finish accepts Handoff content fields");
  }
}

/** Names the first refused content field, never its text. The policies themselves stay the only judges. */
export function assertContentFields(input: object, check: (value: unknown) => void): void {
  const refused = (value: unknown, reason: string): void => {
    try {
      check(value);
    } catch (cause) {
      if (!(cause instanceof ControlError) || cause.code !== "SENSITIVE_DATA_REJECTED") throw cause;
      throw new ControlError(cause.code, cause.message, { reason });
    }
  };
  const fields = input as Record<string, unknown>;
  for (const field of REFUSED_SCALAR_FIELDS) {
    if (fields[field] !== undefined) refused(fields[field], `field_${field}`);
  }
  for (const field of REFUSED_LIST_FIELDS) {
    const list = fields[field];
    if (Array.isArray(list)) list.slice(0, 99).forEach((value, index) => refused(value, `field_${field}_${index + 1}`));
  }
  // The whole input keeps its shared scan bounds and covers everything not named above.
  check(input);
}

interface HandoffGitState {
  branch: string;
  head_sha: string;
  dirty_count: number;
  dirty_digest: string;
  ahead: number;
  behind: number;
}

function handoffRetryConflict(handoffPath: string, reason: ErrorReason): ControlError {
  return new ControlError("HANDOFF_RETRY_CONFLICT", "Committed Handoff conflicts with current Git evidence", {
    handoff_path: handoffPath,
    reason,
  });
}

function canonicalDirtyPaths(paths: readonly string[]): string {
  // JSON string encoding is unambiguous for arbitrary path characters; sorting
  // makes Git status enumeration order irrelevant without storing paths in the
  // bounded Handoff evidence.
  return JSON.stringify([...paths].sort());
}

function dirtyEvidence(paths: readonly string[]): Pick<HandoffGitState, "dirty_count" | "dirty_digest"> {
  return {
    dirty_count: paths.length,
    dirty_digest: createHash("sha256").update(canonicalDirtyPaths(paths), "utf8").digest("hex"),
  };
}

function assertUniqueDirtyFiles(inspection: WorktreeInspection): void {
  if (new Set(inspection.dirty_files).size !== inspection.dirty_files.length) {
    throw new ControlError(
      "INVALID_WORKTREE_INSPECTION",
      "Worktree inspection contains duplicate dirty-file entries",
      { reason: "duplicate_dirty_files" },
    );
  }
}

function withoutExpectedLocalHandoff(paths: readonly string[]): string[] {
  const index = paths.indexOf(LOCAL_HANDOFF_RELATIVE_PATH);
  if (index < 0) return [...paths];
  // Remove one precise expected retry delta. A duplicated entry remains part
  // of evidence and therefore fails closed rather than being silently hidden.
  //
  // This excuses the artifact by path, without asking whether Git considers it
  // tracked — deliberately looser than the removal tolerance in `worktree.ts`,
  // which requires the untracked status entry. The difference is what the two
  // decisions cost: this one only compares two inspections of the same
  // worktree, while that one deletes a file. Do not harmonize them.
  return paths.filter((_, current) => current !== index);
}

function parseHandoffGitState(value: string, handoffPath: string): HandoffGitState {
  const values = new Map<string, string>();
  for (const line of value.split("\n")) {
    const separator = line.indexOf(": ");
    if (separator <= 0) throw handoffRetryConflict(handoffPath, "invalid_git_state_line");
    const key = line.slice(0, separator);
    if (values.has(key)) throw handoffRetryConflict(handoffPath, "duplicate_git_state_key");
    values.set(key, line.slice(separator + 2));
  }
  const currentKeys = new Set(["branch", "head_sha", "dirty_count", "dirty_digest", "ahead", "behind"]);
  const legacyKeys = new Set(["branch", "head_sha", "dirty_files", "dirty_paths", "ahead", "behind"]);
  const hasCurrentEvidence = values.has("dirty_count") || values.has("dirty_digest");
  const allowed = hasCurrentEvidence ? currentKeys : legacyKeys;
  if ([...values.keys()].some((key) => !allowed.has(key))) {
    throw handoffRetryConflict(handoffPath, "unexpected_git_state_key");
  }
  const required = hasCurrentEvidence
    ? ["branch", "head_sha", "dirty_count", "dirty_digest", "ahead", "behind"]
    : ["branch", "head_sha", "dirty_files", "ahead", "behind"];
  if (required.some((key) => !values.has(key))) throw handoffRetryConflict(handoffPath, "missing_git_state_key");
  const count = (key: string): number => {
    const raw = values.get(key) ?? "";
    if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) throw handoffRetryConflict(handoffPath, "invalid_git_state_count");
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) throw handoffRetryConflict(handoffPath, "invalid_git_state_count");
    return parsed;
  };
  const branch = values.get("branch") ?? "";
  const head_sha = values.get("head_sha") ?? "";
  if (!branch || !head_sha) throw handoffRetryConflict(handoffPath, "missing_git_identity");
  if (hasCurrentEvidence) {
    const dirty_digest = values.get("dirty_digest") ?? "";
    if (!/^[0-9a-f]{64}$/.test(dirty_digest)) {
      throw handoffRetryConflict(handoffPath, "invalid_dirty_digest");
    }
    return {
      branch,
      head_sha,
      dirty_count: count("dirty_count"),
      dirty_digest,
      ahead: count("ahead"),
      behind: count("behind"),
    };
  }

  // Round-2 paths can be safely verified only for the empty original set.
  // Any nonempty legacy evidence is deliberately fail-closed rather than
  // retaining its unbounded/truncatable path list in the new contract.
  if (count("dirty_files") !== 0) throw handoffRetryConflict(handoffPath, "legacy_dirty_evidence_ambiguous");
  if (values.has("dirty_paths") && values.get("dirty_paths") !== "[]") {
    throw handoffRetryConflict(handoffPath, "legacy_dirty_evidence_ambiguous");
  }
  return {
    branch,
    head_sha,
    ...dirtyEvidence([]),
    ahead: count("ahead"),
    behind: count("behind"),
  };
}

/**
 * High-level Task lifecycle coordinator. Registry Claim changes remain the sole
 * source of release; host-local worktree removal is strictly post-release cleanup.
 */
export class TaskService {
  private readonly records: RegistryRecordStore;
  private readonly sensitiveData: SensitiveDataPolicy;
  private readonly guardJournal: GuardJournal;

  constructor(
    private readonly config: ControlConfig,
    private readonly claims: ClaimServicePort,
    private readonly worktrees: WorktreeManagerPort,
    private readonly registry: RegistryGitPort,
    private readonly now: () => Date = () => new Date(),
    sensitiveData?: SensitiveDataPolicy,
    private readonly hooks: TaskServiceHooks = {},
  ) {
    this.sensitiveData = sensitiveData ?? createSensitiveDataPolicy(process.env, [
      config.registryDir,
      config.stateDir,
      config.worktreeRoot,
    ]);
    this.records = new RegistryRecordStore(config.registryDir, registry, this.sensitiveData);
    this.guardJournal = new GuardJournal(config.stateDir, {}, this.sensitiveData);
  }

  async start(input: TaskStartInput): Promise<TaskStartResult> {
    const { repository_path: _repositoryPath, ...content } = input;
    this.sensitiveData.assertSafe(content);
    createSensitiveDataPolicy(process.env, [input.repository_path]).assertSafe(content);
    const currentActive = await this.claims.getActive(input.task_id);
    let latestHistory: ClaimHistory | undefined;
    try {
      latestHistory = await this.claims.latestClaimHistory(input.task_id);
    } catch (cause) {
      if (!(cause instanceof ControlError && cause.code === "CLAIM_HISTORY_NOT_FOUND")) throw cause;
    }
    const reusableHistory = latestHistory?.task_alias && reusableDisposition(latestHistory) ? latestHistory : undefined;
    const taskAlias = currentActive?.task_alias ?? reusableHistory?.task_alias ?? input.task_alias;
    const plan = worktreePlan(input.task_id, taskAlias);
    const reusableChain = reusableHistory
      ? await this.reusableClaimChain(reusableHistory, input, taskAlias, plan)
      : [];
    if (currentActive && (
      currentActive.task_id !== input.task_id ||
      currentActive.project_id !== input.project_id ||
      currentActive.repo_id !== input.repo_id ||
      currentActive.host !== this.config.buildHost ||
      currentActive.branch !== plan.branch ||
      currentActive.worktree_ref !== plan.worktree_ref
    )) {
      throw new ControlError("REGISTRY_CORRUPT", "Active Claim has inconsistent Task/worktree coordinates");
    }
    if (currentActive?.predecessor_claim_id && currentActive.predecessor_claim_id !== reusableHistory?.claim_id) {
      throw new ControlError("REGISTRY_CORRUPT", "Active Claim predecessor is not the exact latest reusable release");
    }
    const linkedPredecessors = reusableChain.slice(1).map((history) => ({
      claim_id: history.claim_id,
      disposition: reusableDisposition(history) as Exclude<RetainedWorktreeGeneration["disposition"], "active">,
    }));
    const retained: RetainedWorktreeGeneration | undefined = currentActive?.predecessor_claim_id && reusableHistory
      ? {
          claim_id: reusableHistory.claim_id,
          successor_claim_id: currentActive.claim_id,
          worktree_ref: reusableHistory.worktree_ref,
          disposition: reusableDisposition(reusableHistory) as Exclude<RetainedWorktreeGeneration["disposition"], "active">,
          ...(linkedPredecessors.length > 0 ? { linked_predecessors: linkedPredecessors } : {}),
        }
      : currentActive
        ? { claim_id: currentActive.claim_id, worktree_ref: currentActive.worktree_ref, disposition: "active" as const }
      : reusableHistory
        ? {
            claim_id: reusableHistory.claim_id,
            worktree_ref: reusableHistory.worktree_ref,
            disposition: reusableDisposition(reusableHistory) as Exclude<RetainedWorktreeGeneration["disposition"], "active">,
            ...(linkedPredecessors.length > 0 ? { linked_predecessors: linkedPredecessors } : {}),
          }
        : undefined;
    await this.worktrees.assertStartReady(
      input.task_id,
      taskAlias,
      retained,
    );
    const reusingCurrentClaim = currentActive?.session_id === input.session_id &&
      "origin_adapter" in currentActive && currentActive.origin_adapter === input.origin_adapter;
    const claim = reusingCurrentClaim
      ? currentActive
      : await this.claims.claimTask({
          task_id: input.task_id,
          task_alias: taskAlias,
          project_id: input.project_id,
          repo_id: input.repo_id,
          origin_adapter: input.origin_adapter,
          session_id: input.session_id,
          host: this.config.buildHost,
          branch: plan.branch,
          worktree_ref: plan.worktree_ref,
        });
    await this.hooks.afterClaim?.(claim);

    let created: WorktreeCreateResult;
    try {
      created = await this.worktrees.createOrReuse(claim, input.repository_path);
    } catch (cause) {
      // Do not leave an uncontended Claim after local allocation failed. If the
      // best-effort release fails, the caller must receive its retained Claim
      // coordinates without leaking the host-local allocation failure details.
      let claimState: "active" | "released" = "active";
      if (!reusingCurrentClaim) {
        await this.claims.finishClaim(claim.task_id, claim.claim_id, {
          status: "abandoned",
          outcome: "worktree_create_failed",
          branch: claim.branch,
          head_sha: "unavailable",
          validation: [worktreeCreateValidation(cause)],
        }).then(() => {
          claimState = "released";
        }).catch(() => undefined);
      }
      if (cause instanceof ControlError) {
        throw new ControlError(cause.code, "Worktree allocation failed", {
          task_id: claim.task_id,
          claim_id: claim.claim_id,
          claim_state: claimState,
        });
      }
      throw new ControlError("TASK_START_FAILED", "Worktree allocation failed", {
        task_id: claim.task_id,
        claim_id: claim.claim_id,
        claim_state: claimState,
      });
    }

    const owner = await this.claims.assertOwner(claim.task_id, claim.claim_id);
    return {
      claim: owner,
      worktree_ref: owner.worktree_ref,
      branch: owner.branch,
      reused: created.reused,
    };
  }

  /** Immutable source generation used only inside Guard's committed view. */
  async sourceRevisionForGuard(task: TaskRecord): Promise<string> {
    return task.kind === "formal"
      ? task.issue_revision
      : this.registry.headRegularBlobObjectId(taskRelativePath(task.id));
  }

  async assertOwner(taskId: string, claimId: string): Promise<ActiveClaim> {
    return this.claims.assertOwner(taskId, claimId);
  }

  /** Reuses the owner and audited worktree path without exposing it through CLI status. */
  async inspectForGuard(taskId: string, claimId: string): Promise<GuardTaskInspection> {
    const active = await this.claims.assertOwner(taskId, claimId);
    return { active, worktree: await this.worktrees.inspect(active) };
  }

  async markCompletionReady(input: TaskCompletionReadyInput): Promise<TaskCompletionEvidenceRecord> {
    this.assertContent(input);
    return this.claims.markCompletionReady(input.task_id, input.claim_id, {
      integration_validation: input.integration_validation,
      child_dispositions: input.child_dispositions,
    });
  }

  private assertContent(input: object): void {
    assertContentFields(input, (value) => {
      this.sensitiveData.assertSafe(value);
      assertNoAbsoluteHostPaths(value);
    });
  }

  async getCompletionEvidence(taskId: string, claimId: string): Promise<TaskCompletionEvidenceRecord> {
    return this.claims.getCompletionEvidence(taskId, claimId);
  }

  async status(taskId: string, claimId: string): Promise<TaskStatusResult> {
    const active = await this.assertOwner(taskId, claimId);
    const inspection = await this.worktrees.inspect(active);
    const { path: _path, repository_path: _repositoryPath, ...worktree } = inspection;
    const result = { active, worktree };
    this.sensitiveData.assertSafe(result);
    return result;
  }

  async currentContext(input: CurrentTaskContextInput): Promise<CurrentTaskContextResult> {
    const { repository_path: _repositoryPath, ...safeInput } = input;
    this.sensitiveData.assertSafe(safeInput);
    createSensitiveDataPolicy({}, [input.repository_path]).assertSafe(safeInput);

    const repositoryClaims = (await this.claims.listActiveClaims())
      .filter((claim) => claim.repo_id === input.repo_id);
    const repositoryClaimTasks = await Promise.all(repositoryClaims.map(async (claim) => {
      const task = await this.records.readJson(
        taskRelativePath(claim.task_id),
        TaskRecordSchema,
        { field: "id", value: claim.task_id },
      );
      if (
        task.project_id !== input.project_id ||
        task.repo_id !== input.repo_id ||
        claim.project_id !== input.project_id ||
        (task.kind !== "formal" && task.lifecycle !== "active")
      ) {
        throw new ControlError("REGISTRY_CORRUPT", "Current Task, Claim, and checkout context disagree");
      }
      return { claim, task };
    }));
    const worktreeMatches = await this.worktrees.claimsMappedToCheckout(
      repositoryClaims,
      input.repository_path,
      input.repository_slug,
    );
    const sessionMatches = new Set(repositoryClaims
      .filter((claim) => "origin_adapter" in claim &&
        claim.origin_adapter === input.origin_adapter &&
        claim.session_id === input.session_id &&
        claim.host === this.config.buildHost)
      .map((claim) => claim.claim_id));
    const candidateIds = new Set([...sessionMatches, ...worktreeMatches]);

    if (candidateIds.size === 0) {
      return { project_id: input.project_id, repo_id: input.repo_id, match: "none" };
    }
    const candidates = repositoryClaimTasks.filter(({ claim }) => candidateIds.has(claim.claim_id));
    if (candidates.length > 1) {
      return {
        project_id: input.project_id,
        repo_id: input.repo_id,
        match: "ambiguous",
        candidate_count: candidates.length,
      };
    }

    const [{ claim, task }] = candidates;
    if (!claim || !task) throw new ControlError("REGISTRY_CORRUPT", "Current-context candidate disappeared");

    const sessionMatch = sessionMatches.has(claim.claim_id);
    const worktreeMatch = worktreeMatches.has(claim.claim_id);
    const owner = !("origin_adapter" in claim)
      ? "unverifiable" as const
      : sessionMatch && worktreeMatch
        ? "current" as const
        : "mismatch" as const;
    return {
      project_id: input.project_id,
      repo_id: input.repo_id,
      match: "unique",
      task: currentTaskSummary(task),
      claim: ConflictingClaimSummarySchema.parse({
        task_id: claim.task_id,
        claim_id: claim.claim_id,
        host: claim.host,
        branch: claim.branch,
        worktree_ref: claim.worktree_ref,
        started_at: claim.started_at,
      }),
      relation: { session_match: sessionMatch, worktree_match: worktreeMatch, owner },
    };
  }

  async resumeContext(taskId: string): Promise<TaskResumeContext> {
    let latest: ClaimHistory;
    try {
      latest = await this.claims.latestClaimHistory(taskId);
    } catch (cause) {
      if (cause instanceof ControlError && cause.code === "CLAIM_HISTORY_NOT_FOUND") {
        return { available: false };
      }
      throw cause;
    }
    if (latest.status !== "handoff" || !latest.handoff_path) {
      return { available: false };
    }
    return {
      available: true,
      handoff: await this.handoff(taskId, latest.claim_id),
    };
  }

  async recoveryDiscovery(taskId: string, issueState?: "open" | "closed"): Promise<TaskRecoveryDiscovery> {
    const active = await this.claims.getActive(taskId);
    if (!active) {
      const registryHead = await this.registry.assertReadyReadOnly();
      let latest: ClaimHistory;
      try {
        latest = await this.claims.latestClaimHistory(taskId);
      } catch (cause) {
        if (cause instanceof ControlError && cause.code === "CLAIM_HISTORY_NOT_FOUND") {
          if (await this.registry.assertReadyReadOnly() !== registryHead) {
            throw new ControlError("REGISTRY_MOVED_DURING_READ", "Registry changed during empty recovery discovery");
          }
          return {
            state: "inactive",
            handoff: { available: false },
            released: { available: false },
          };
        }
        throw cause;
      }
      const exact = await this.claims.getClaimHistory(taskId, latest.claim_id);
      if (releasedHistoryIdentity(latest) !== releasedHistoryIdentity(exact)) {
        throw new ControlError("REGISTRY_CORRUPT", "Latest released Claim changed during recovery discovery");
      }
      const closedHandoff = exact.status === "handoff" && issueState === "closed";
      const handoff = exact.status === "handoff" && !closedHandoff && exact.handoff_path
        ? { available: true as const, handoff: await this.handoff(taskId, exact.claim_id) }
        : { available: false as const };
      if (handoff.available) {
        if (await this.registry.assertReadyReadOnly() !== registryHead) {
          throw new ControlError("REGISTRY_MOVED_DURING_READ", "Registry changed during Handoff recovery discovery");
        }
        return { state: "inactive", handoff, released: { available: false } };
      }
      if (!this.worktrees.releasedCleanupStatus) {
        throw new ControlError("INVALID_RECOVERY_RESULT", "Worktree discovery port is unavailable");
      }
      const cleanup = exact.status === "force-ended" && issueState !== undefined
        ? await this.worktrees.releasedCleanupStatus(exact, undefined, issueState === "closed")
        : closedHandoff
          ? await this.worktrees.releasedCleanupStatus(exact, (await this.readHandoff(exact)).content)
          : await this.worktrees.releasedCleanupStatus(exact);
      if (cleanup.dirty_files) {
        cleanup.dirty_files = cleanup.dirty_files.filter((path) => {
          try {
            this.sensitiveData.assertSafe(path);
            return true;
          } catch (cause) {
            if (cause instanceof ControlError &&
              ["SENSITIVE_DATA_REJECTED", "SENSITIVE_SCAN_TOO_LARGE"].includes(cause.code)) return false;
            throw cause;
          }
        });
      }
      const repository = await this.records.readJson(
        `repositories/${exact.repo_id}.yaml`,
        RepositoryRecordSchema,
        { field: "id", value: exact.repo_id },
      );
      if (await this.registry.assertReadyReadOnly() !== registryHead) {
        throw new ControlError("REGISTRY_MOVED_DURING_READ", "Registry changed during released recovery discovery");
      }
      return {
        state: "inactive",
        handoff,
        released: {
          available: true,
          unique_latest: true,
          claim_id: exact.claim_id,
          status: exact.status,
          released_at: exact.released_at,
          host: exact.host,
          branch: exact.branch,
          worktree_ref: exact.worktree_ref,
          repository_slug: repository.slug,
          registry_head: registryHead,
          history_sha256: releasedHistorySha256(exact),
          cleanup,
        },
      };
    }
    const status = await this.claims.recoverClaim(
      taskId,
      active.claim_id,
      { kind: "status" },
    );
    if (status.kind !== "status") {
      throw new ControlError(
        "INVALID_RECOVERY_RESULT",
        "Recovery discovery did not return status",
      );
    }
    const claim = ConflictingClaimSummarySchema.parse({
      task_id: active.task_id,
      claim_id: active.claim_id,
      host: active.host,
      branch: active.branch,
      worktree_ref: active.worktree_ref,
      started_at: active.started_at,
    });
    return {
      state: "active",
      claim,
      recovery: {
        process_exists: status.process_exists,
        worktree_mapped: status.worktree_mapped,
        dirty: status.dirty,
        ahead: status.ahead,
        session_end: await this.sessionEndEvidence(status.active, status),
      },
    };
  }

  async handoff(taskId: string, claimId?: string): Promise<TaskHandoffResult> {
    const history = claimId === undefined
      ? await this.claims.latestHandoffHistory(taskId)
      : await this.claims.getClaimHistory(taskId, claimId);
    if (history.task_id !== taskId || (claimId !== undefined && history.claim_id !== claimId)) {
      throw new ControlError("REGISTRY_CORRUPT", "Claim history and Handoff coordinates disagree");
    }
    return (await this.readHandoff(history)).result;
  }

  private async readHandoff(history: ClaimHistory): Promise<{ content: string; result: TaskHandoffResult }> {
    if (history.status !== "handoff" || !history.handoff_path || !history.source_task_revision) {
      throw new ControlError("HANDOFF_NOT_FOUND", "Released Claim does not contain canonical Handoff evidence");
    }
    const expectedPath = canonicalHandoffPath(history.task_id, history.claim_id);
    if (history.handoff_path !== expectedPath) {
      throw new ControlError("REGISTRY_CORRUPT", "Claim history and Handoff coordinates disagree");
    }
    await this.records.assertCommittedRegularFile(expectedPath);
    const content = await this.registry.readHeadRegularFile(expectedPath);
    assertNoAbsoluteHostPaths(content);
    if (Buffer.byteLength(content, "utf8") > MAX_HANDOFF_BYTES) {
      throw new ControlError("REGISTRY_CORRUPT", "Committed Handoff exceeds its byte boundary");
    }
    const metadata = assertValidHandoff(content);
    if (
      metadata.task_id !== history.task_id ||
      metadata.claim_id !== history.claim_id ||
      metadata.source_task_revision !== history.source_task_revision
    ) {
      throw new ControlError("REGISTRY_CORRUPT", "Committed Handoff metadata disagrees with Claim history");
    }
    const result = {
      handoff_pointer: expectedPath,
      task_id: metadata.task_id,
      claim_id: metadata.claim_id,
      source_task_revision: metadata.source_task_revision,
      generated_at: metadata.generated_at,
      sections: parseHandoffSections(content),
    };
    this.sensitiveData.assertSafe(result);
    return { content, result };
  }

  async finish(input: TaskFinishInput): Promise<TaskFinishResult> {
    this.assertContent(input);
    assertFinishInput(input);
    const active = await this.assertOwner(input.task_id, input.claim_id);
    const inspection = await this.worktrees.inspect(active);
    if (typeof inspection.repository_path !== "string") {
      throw new ControlError("WORKTREE_MAPPING_MISMATCH", "Worktree inspection lacks its trusted Repository root");
    }
    const repositoryPolicy = createSensitiveDataPolicy({}, [inspection.repository_path]);
    assertContentFields(input, (value) => repositoryPolicy.assertSafe(value));
    // Inspection is a port boundary. Duplicate entries turn the dirty digest
    // into multiset evidence and can make the two-candidate retry check
    // ambiguous, so reject them before either initial generation or retry.
    assertUniqueDirtyFiles(inspection);
    let handoffPath: string | undefined;
    let evidenceGitState: HandoffGitState | undefined;

    if (input.status === "handoff") {
      handoffPath = canonicalHandoffPath(active.task_id, active.claim_id);
      if (input.source_task_revision !== undefined && input.source_task_revision !== active.source_task_revision) {
        throw new ControlError("SOURCE_REVISION_MISMATCH", "Caller source revision disagrees with the active Claim");
      }
      const revision = active.source_task_revision;
      const committed = await this.committedHandoff(handoffPath);
      let handoff: string;
      if (committed) {
        const metadata = assertValidHandoff(committed);
        if (
          metadata.task_id !== active.task_id ||
          metadata.claim_id !== active.claim_id ||
          metadata.source_task_revision !== revision
        ) {
          throw new ControlError("HANDOFF_RETRY_CONFLICT", "Committed Handoff metadata conflicts with the requested release", {
            handoff_path: handoffPath,
            reason: "handoff_metadata_mismatch",
          });
        }
        const sections = parseHandoffSections(committed);
        evidenceGitState = parseHandoffGitState(sections["Git State"], handoffPath);
        this.assertRetryGitEvidence(inspection, evidenceGitState, handoffPath);
        // Reuse the committed Git snapshot while validating every
        // caller-controlled section against its immutable bytes.
        const requested = this.buildRequestedHandoff(
          active,
          inspection,
          input,
          metadata.generated_at,
          sections["Git State"],
        );
        if (requested !== committed) {
          throw new ControlError("HANDOFF_RETRY_CONFLICT", "Committed Handoff conflicts with requested retry fields", {
            handoff_path: handoffPath,
            reason: "retry_fields_changed",
          });
        }
        handoff = committed;
      } else {
        evidenceGitState = this.handoffGitState(inspection);
        handoff = this.buildRequestedHandoff(active, inspection, input, this.timestamp());
      }

      await writeWorktreeHandoff(inspection.path, handoff, this.sensitiveData);
      // This transaction must complete (including push verification) before the
      // Claim release transaction; a failed release intentionally leaves this copy.
      await this.registry.transact(`registry: handoff ${active.claim_id}`, async () => {
        const result = await writeRegistryHandoff(
          this.records, active.task_id, active.claim_id, handoff, committed, this.sensitiveData,
        );
        return { paths: result.changed ? [result.path] : [] };
      });
    }

    const history = await this.claims.finishClaim(active.task_id, active.claim_id, {
      status: input.status,
      ...(input.outcome ? { outcome: input.outcome } : {}),
      // The release history is bound to the committed evidence.  A retry was
      // already rejected if live state differs, but using evidence directly
      // keeps that invariant explicit at this critical boundary.
      branch: evidenceGitState?.branch ?? inspection.branch,
      head_sha: evidenceGitState?.head_sha ?? inspection.head_sha,
      validation: input.validation,
      ...(handoffPath ? { handoff_path: handoffPath } : {}),
    });

    if (input.status === "handoff") {
      return {
        history: { ...history, handoff_pointer: handoffPath },
        worktree_removed: false,
      };
    }

    try {
      await this.worktrees.removeIfSafe(active);
      return { history, worktree_removed: true };
    } catch (cause) {
      // The Claim was already durably released.  Retain an unsafe worktree for
      // recovery rather than falsely treating host cleanup as a Claim operation.
      return { history, worktree_removed: false, cleanup_error: "WORKTREE_CLEANUP_FAILED" };
    }
  }

  async recover(input: TaskRecoverInput): Promise<TaskRecoveryResult> {
    this.sensitiveData.assertSafe(input);
    if (input.action.kind === "repair-mapping") {
      const repairRef = input.action.worktree_ref;
      const task = await this.records.readJson(
        taskRelativePath(input.task_id),
        TaskRecordSchema,
        { field: "id", value: input.task_id },
      );
      const active = await this.claims.getActive(input.task_id);
      if (active) {
        throw new ControlError(
          "WORKTREE_ACTIVE_SUCCESSOR",
          "Refusing mapping repair while the Task has an active Claim generation",
          { task_id: input.task_id, active_claim_id: active.claim_id },
        );
      }

      let history: ClaimHistory | undefined;
      try {
        history = await this.claims.getClaimHistory(input.task_id, input.claim_id);
      } catch (cause) {
        if (!(cause instanceof ControlError && cause.code === "CLAIM_HISTORY_NOT_FOUND")) throw cause;
      }

      let branch: string | undefined;
      if (history) {
        if (
          history.task_id !== task.id ||
          history.claim_id !== input.claim_id ||
          history.project_id !== task.project_id ||
          history.repo_id !== task.repo_id ||
          history.host !== this.config.buildHost ||
          !history.task_alias ||
          !task.aliases.includes(history.task_alias)
        ) {
          throw new ControlError("REGISTRY_CORRUPT", "Released Claim and Task repair coordinates disagree");
        }
        const plan = worktreePlan(task.id, history.task_alias);
        if (history.branch !== plan.branch || history.worktree_ref !== plan.worktree_ref) {
          throw new ControlError("REGISTRY_CORRUPT", "Released Claim contains a noncanonical worktree plan");
        }
        if (repairRef !== plan.worktree_ref) {
          throw new ControlError("WORKTREE_PLAN_MISMATCH", "Repair ref does not match released Claim history", {
            worktree_ref: repairRef,
          });
        }
        branch = plan.branch;
      } else {
        const branches = new Set(task.aliases
          .map((alias) => worktreePlan(task.id, alias))
          .filter((plan) => plan.worktree_ref === repairRef)
          .map((plan) => plan.branch));
        if (branches.size !== 1) {
          throw new ControlError("WORKTREE_PLAN_MISMATCH", "Repair ref does not match a committed Task alias", {
            worktree_ref: repairRef,
          });
        }
        [branch] = branches;
      }
      if (!branch) throw new ControlError("WORKTREE_PLAN_MISMATCH", "Repair branch is unavailable");
      return this.worktrees.repairOrphanedMapping({
        task_id: task.id,
        project_id: task.project_id,
        repo_id: task.repo_id,
        claim_id: input.claim_id,
        branch,
        worktree_ref: repairRef,
      });
    }
    if (input.action.kind === "cleanup") {
      const history = await this.claims.getClaimHistory(input.task_id, input.claim_id);
      const active = await this.claims.getActive(input.task_id);
      if (active) {
        throw new ControlError(
          "WORKTREE_ACTIVE_SUCCESSOR",
          "Refusing archived cleanup while the Task has an active Claim generation",
          { task_id: input.task_id, active_claim_id: active.claim_id },
        );
      }
      if (history.status === "handoff" ||
        (history.status === "force-ended" && input.action.cleanup_proof === undefined)) {
        if (input.action.cleanup_proof !== undefined) {
          throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Handoff cleanup requires ancestor integration", {
            reason: "released_status",
          });
        }
        return this.cleanupClosedIssue(history);
      }
      if (input.action.cleanup_proof !== undefined) {
        const registryHead = await this.registry.assertReadyReadOnly();
        const historySha256 = releasedHistorySha256(history);
        const repository = await this.records.readJson(
          `repositories/${history.repo_id}.yaml`,
          RepositoryRecordSchema,
          { field: "id", value: history.repo_id },
        );
        const revalidate = async (): Promise<void> => {
          if (await this.registry.assertReadyReadOnly() !== registryHead) {
            throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Registry changed before historical cleanup", {
              reason: "snapshot_changed",
            });
          }
          const successor = await this.claims.getActive(input.task_id);
          if (successor) {
            throw new ControlError(
              "WORKTREE_ACTIVE_SUCCESSOR",
              "Refusing archived cleanup while the Task has an active Claim generation",
              { task_id: input.task_id, active_claim_id: successor.claim_id },
            );
          }
          const current = await this.claims.getClaimHistory(input.task_id, input.claim_id);
          if (releasedHistoryIdentity(current) !== releasedHistoryIdentity(history) || releasedHistorySha256(current) !== historySha256) {
            throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Released Claim changed before historical cleanup", {
              reason: "snapshot_changed",
            });
          }
        };
        return {
          kind: "cleanup",
          history,
          worktree: await this.worktrees.cleanupReleased(history, {
            proofPath: input.action.cleanup_proof,
            registryHead,
            historySha256,
            repositorySlug: repository.slug,
            revalidate,
          }),
        };
      }
      return {
        kind: "cleanup",
        history,
        worktree: await this.worktrees.cleanupReleased(history),
      };
    }
    if (input.action.kind === "status") {
      const recovered = await this.claims.recoverClaim(input.task_id, input.claim_id, input.action);
      if (recovered.kind !== "status") {
        throw new ControlError("INVALID_RECOVERY_RESULT", "Recovery status did not return status");
      }
      return {
        ...recovered,
        session_end: await this.sessionEndEvidence(recovered.active, recovered),
      };
    }
    if (input.action.kind === "force-end") {
      const previous = await this.claims.assertOwner(input.task_id, input.claim_id);
      const { mapped } = await this.worktrees.assertForceEndEligible(previous);
      const recovered = await this.claims.recoverClaim(input.task_id, input.claim_id, {
        kind: "force-end",
        ...(mapped ? {} : { outcome: "worktree_unmapped" as const }),
      });
      if (recovered.kind !== "force-end") {
        throw new ControlError("INVALID_RECOVERY_RESULT", "Force-end recovery did not return force-end");
      }
      return recovered;
    }
    if (input.action.kind !== "takeover") {
      throw new ControlError("INVALID_RECOVERY_ACTION", "Recovery action was not recognized");
    }

    let previous: ActiveClaim | undefined;
    try {
      previous = await this.claims.assertOwner(input.task_id, input.claim_id);
    } catch (cause) {
      if (!(cause instanceof ControlError && cause.code === "CLAIM_MISMATCH")) throw cause;
      // The only permitted reconciliation path is ClaimService's exact,
      // remotely authoritative old->direct-successor retry below.
    }
    if (previous) await this.worktrees.assertTakeoverEligible(previous);

    const recovered = await this.claims.recoverClaim(input.task_id, input.claim_id, input.action);
    if (recovered.kind !== "takeover") {
      throw new ControlError("INVALID_RECOVERY_RESULT", "Takeover recovery did not return a successor Claim");
    }
    await this.worktrees.rebindTakeover(recovered.history, recovered.active);
    return recovered;
  }

  private async sessionEndEvidence(
    active: ActiveClaim,
    observed: { worktree_mapped: boolean; dirty: boolean; ahead: number },
  ): Promise<GuardSessionEndEvidence> {
    if (
      !("origin_adapter" in active)
      || active.host !== this.config.buildHost
      || !observed.worktree_mapped
    ) {
      return { status: "unverified" };
    }
    try {
      const inspection = await this.worktrees.inspect(active);
      if (
        inspection.worktree_ref !== active.worktree_ref
        || inspection.branch !== active.branch
        || inspection.dirty !== observed.dirty
        || inspection.ahead !== observed.ahead
      ) {
        return { status: "unverified" };
      }
      return this.guardJournal.inspectSessionEndEvidence({
        origin_adapter: active.origin_adapter,
        task_id: active.task_id,
        claim_id: active.claim_id,
        worktree_ref: active.worktree_ref,
        branch: active.branch,
        head_sha: inspection.head_sha,
        dirty: inspection.dirty,
        ahead: inspection.ahead,
        behind: inspection.behind,
      });
    } catch {
      return { status: "unverified" };
    }
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new ControlError("INVALID_CLOCK", "Task clock must return a valid Date");
    }
    return value.toISOString();
  }

  private gitState(inspection: WorktreeInspection): string[] {
    const state = this.handoffGitState(inspection);
    return [
      `branch: ${state.branch}`,
      `head_sha: ${state.head_sha}`,
      `dirty_count: ${state.dirty_count}`,
      `dirty_digest: ${state.dirty_digest}`,
      `ahead: ${state.ahead}`,
      `behind: ${state.behind}`,
    ];
  }

  private handoffGitState(inspection: WorktreeInspection): HandoffGitState {
    return {
      branch: inspection.branch,
      head_sha: inspection.head_sha,
      // This runs before the local Handoff write, so it records the complete
      // original dirty set rather than an expected retry-only local delta.
      ...dirtyEvidence(inspection.dirty_files),
      ahead: inspection.ahead,
      behind: inspection.behind,
    };
  }

  private assertRetryGitEvidence(
    inspection: WorktreeInspection,
    evidence: HandoffGitState,
    handoffPath: string,
  ): void {
    if (
      inspection.branch !== evidence.branch ||
      inspection.head_sha !== evidence.head_sha ||
      inspection.ahead !== evidence.ahead ||
      inspection.behind !== evidence.behind
    ) {
      throw handoffRetryConflict(handoffPath, "git_identity_changed");
    }
    const current = dirtyEvidence(inspection.dirty_files);
    const withoutLocalHandoff = dirtyEvidence(withoutExpectedLocalHandoff(inspection.dirty_files));
    const matchesCommittedDirtyEvidence = (candidate: Pick<HandoffGitState, "dirty_count" | "dirty_digest">): boolean =>
      candidate.dirty_count === evidence.dirty_count && candidate.dirty_digest === evidence.dirty_digest;
    if (
      inspection.dirty !== (inspection.dirty_files.length > 0) ||
      (!matchesCommittedDirtyEvidence(current) && !matchesCommittedDirtyEvidence(withoutLocalHandoff))
    ) {
      throw handoffRetryConflict(handoffPath, "dirty_delta_changed");
    }
  }

  private async reusableClaimChain(
    latest: ClaimHistory,
    input: TaskStartInput,
    taskAlias: string,
    plan: { branch: string; worktree_ref: string },
  ): Promise<ClaimHistory[]> {
    const chain: ClaimHistory[] = [];
    const seen = new Set<string>();
    let current: ClaimHistory | undefined = latest;
    while (current) {
      if (chain.length >= maximumReusableClaimGenerations || seen.has(current.claim_id)) {
        throw new ControlError("REGISTRY_CORRUPT", "Reusable Claim predecessor chain is cyclic or exceeds its bound");
      }
      const disposition = reusableDisposition(current);
      if (!disposition || !current.task_alias ||
        current.task_id !== input.task_id ||
        current.task_alias !== taskAlias ||
        current.project_id !== input.project_id ||
        current.repo_id !== input.repo_id ||
        current.host !== this.config.buildHost ||
        current.branch !== plan.branch ||
        current.worktree_ref !== plan.worktree_ref) {
        throw new ControlError("REGISTRY_CORRUPT", "Released Claim history has inconsistent Task/worktree coordinates");
      }
      seen.add(current.claim_id);
      chain.push(current);
      if (disposition !== "create-failed" || !current.predecessor_claim_id) break;
      const predecessor = await this.claims.getClaimHistory(input.task_id, current.predecessor_claim_id);
      if (predecessor.claim_id !== current.predecessor_claim_id) {
        throw new ControlError("REGISTRY_CORRUPT", "Reusable Claim predecessor lookup returned a different generation");
      }
      current = predecessor;
    }
    return chain;
  }

  private buildRequestedHandoff(
    active: ActiveClaim,
    inspection: WorktreeInspection,
    input: TaskFinishInput,
    generatedAt: string,
    gitState: HandoffInput["git_state"] = this.gitState(inspection),
  ): string {
    return buildHandoff({
      task_id: active.task_id,
      source_task_revision: active.source_task_revision,
      claim_id: active.claim_id,
      generated_at: generatedAt,
      progress: input.progress,
      git_state: gitState,
      validation: input.validation,
      failures: input.failures,
      next_step: input.next_step,
      related_adr_and_evidence: input.related_adr_and_evidence,
    }, this.sensitiveData);
  }


  private async cleanupClosedIssue(history: ClaimHistory): Promise<TaskCleanupRecoveryResult> {
    const registryHead = await this.registry.assertReadyReadOnly();
    const task = await this.records.readJson(
      taskRelativePath(history.task_id),
      TaskRecordSchema,
      { field: "id", value: history.task_id },
    );
    if (task.kind !== "formal") {
      if (history.status === "force-ended") {
        return { kind: "cleanup", history, worktree: await this.worktrees.cleanupReleased(history) };
      }
      throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Handoff cleanup requires a formal Task", {
        reason: "released_status",
      });
    }
    if (task.project_id !== history.project_id || task.repo_id !== history.repo_id ||
      !history.task_alias || !task.aliases.includes(history.task_alias)) {
      throw new ControlError("REGISTRY_CORRUPT", "Released Claim and canonical Task coordinates disagree");
    }
    const repository = await this.records.readJson(
      `repositories/${task.repo_id}.yaml`,
      RepositoryRecordSchema,
      { field: "id", value: task.repo_id },
    );
    const readIssueState = this.hooks.readFormalIssueState;
    if (!readIssueState) {
      throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Live Issue verification is unavailable", {
        reason: "handoff_issue_unverified",
      });
    }
    const historySha256 = releasedHistorySha256(history);
    const assertLatest = async (): Promise<void> => {
      const active = await this.claims.getActive(history.task_id);
      if (active) {
        throw new ControlError(
          "WORKTREE_ACTIVE_SUCCESSOR",
          "Refusing archive cleanup while the Task has an active Claim generation",
          { task_id: history.task_id, active_claim_id: active.claim_id },
        );
      }
      const latest = await this.claims.latestClaimHistory(history.task_id);
      if (latest.claim_id !== history.claim_id) {
        throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Archive cleanup requires the latest released Claim", {
          reason: "handoff_not_latest",
        });
      }
      if (releasedHistorySha256(latest) !== historySha256 || await this.registry.assertReadyReadOnly() !== registryHead) {
        throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Registry changed during archive cleanup", {
          reason: "snapshot_changed",
        });
      }
    };

    const revalidate = async (): Promise<void> => {
      const issueState = await readIssueState(task, repository);
      await assertLatest();
      if (issueState !== "closed") {
        throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Archive cleanup requires a closed Issue", {
          reason: "handoff_issue_open",
        });
      }
    };

    const options = history.status === "handoff"
      ? { closedHandoff: { content: (await this.readHandoff(history)).content, revalidate } }
      : { closedForceEnded: { revalidate } };
    await assertLatest();
    return {
      kind: "cleanup",
      history,
      worktree: await this.worktrees.cleanupReleased(history, options),
    };
  }

  private async committedHandoff(relativePath: string): Promise<string | undefined> {
    try {
      await this.records.assertCommittedRegularFile(relativePath);
      const content = await this.registry.readHeadRegularFile(relativePath);
      assertNoAbsoluteHostPaths(content);
      return content;
    } catch (cause) {
      if (cause instanceof ControlError && cause.code === "HANDOFF_MISSING") return undefined;
      throw cause;
    }
  }
}
