import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  ActiveClaimSchema, ArchiveResiduePathSchema, ClaimHistorySchema, MAX_ARCHIVE_RESIDUE_PATHS,
  type ActiveClaim, type ClaimHistory,
} from "./schemas.js";
import { LOCAL_HANDOFF_DIRECTORY, LOCAL_HANDOFF_RELATIVE_PATH, MAX_HANDOFF_BYTES } from "./handoff.js";
import {
  inspectSecureStateDirectory,
  openSecureStateDirectory,
  type SecureStateDirectory,
} from "./journal.js";
import type { ControlConfig } from "./config.js";
import { ControlError } from "./errors.js";
import { githubSlugFromCheckout } from "./github-source.js";
import { ProcessRunner, type ProcessResult, type ProcessRunOptions } from "./process.js";
import {
  readCleanupSourceRef,
  withVerifiedHistoricalCleanupBackupOnly,
  withVerifiedHistoricalCleanupProof,
  type SourceTrustPort,
  type VerifiedHistoricalCleanupProof,
} from "./worktree-cleanup-proof.js";

const STATE_VERSION = 2;
const WORKTREE_STATE_FILE = "worktrees.json";
const HANDOFF_ARCHIVE_DIRECTORY = ".handoff-archive";
const stateReadFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const stateCreateFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
// Removal tolerates exactly the tool's own local handoff copy: its durable
// copy lives in the Registry, so it is not evidence worth blocking on, while
// any other residue keeps the fail-stop. The tolerance is limited to the
// untracked status entry — a tracked `.ai/handoff.md`, or tracked changes to
// it, are repository content and keep blocking like any other file.
//
// This is deliberately stricter than the retry-evidence tolerance in
// `task-service.ts`, which excuses the same artifact by path alone. That one
// only decides whether two inspections describe the same worktree; this one
// decides whether to delete a file. Only one of them can lose an operator's
// work, so only one insists the file be untracked. Do not harmonize them.
const EXPECTED_LOCAL_HANDOFF_ENTRY = `?? ${LOCAL_HANDOFF_RELATIVE_PATH}`;
const IGNORED_LOCAL_HANDOFF_ENTRY = `!! ${LOCAL_HANDOFF_RELATIVE_PATH}`;

function removalBlockingEntries(statusEntries: readonly string[]): string[] {
  const index = statusEntries.indexOf(EXPECTED_LOCAL_HANDOFF_ENTRY);
  if (index < 0) return [...statusEntries];
  return statusEntries.filter((_, current) => current !== index);
}
const canonicalTaskId = /^tsk-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const canonicalClaimId = /^clm-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const canonicalProjectId = /^prj-[a-z0-9][a-z0-9-]{1,62}$/;
const canonicalRepositoryId = /^repo-[a-z0-9][a-z0-9-]{1,62}$/;
const canonicalGitObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const logicalRef = /^wt-[a-z0-9][a-z0-9-]{1,120}$/;

export type WorktreeLifecycle = "pending-create" | "active" | "pending-remove" | "pending-remove-equivalent" | "removed";

export interface WorktreePlan {
  branch: string;
  worktree_ref: string;
}

export interface WorktreeCreateResult {
  path: string;
  branch: string;
  worktree_ref: string;
  reused: boolean;
}

interface FullWorktreeInspection {
  inspection: WorktreeInspection;
  // Raw porcelain entries (`XY path`) so removal tolerance can distinguish
  // the untracked tool copy from tracked changes to the same path. Kept off
  // the public inspection shape so status payloads are unchanged.
  status_entries: string[];
}

export interface WorktreeInspection {
  /** Host-local absolute path. Never persist this in a Claim or Registry record. */
  path: string;
  /** Trusted source checkout root. Never return it through the public CLI. */
  repository_path: string;
  branch: string;
  worktree_ref: string;
  head_sha: string;
  dirty: boolean;
  dirty_files: string[];
  ahead: number;
  behind: number;
}

export interface WorktreeRemovalResult {
  removed: boolean;
  /** True when this invocation completed a prior durable pending-remove intent. */
  recovered: boolean;
  lifecycle: "removed";
  cleanup_policy?: "ancestor" | "historical-exact-patch-v1" | "handoff-archive";
  branch_preserved?: true;
  archive_ref?: string;
  proof_sha256?: string;
}

interface ClosedHandoffEvidence {
  content: string;
  revalidate: () => Promise<void>;
}

interface HandoffArchiveRequest {
  content?: string;
  head?: string;
  revalidate: () => Promise<void>;
}

interface HandoffDirectoryIdentity {
  device: string;
  inode: string;
}

interface HandoffArchiveIntent extends HandoffDirectoryIdentity {
  git_dir: string;
}

interface HandoffIntegrationPoint {
  source_ref: string;
  source_head: string;
}

export interface ReleasedCleanupStatus {
  target: "matched" | "removed" | "unmapped" | "blocked";
  reason?: string;
  dirty_files?: string[];
  snapshot_sha256: string;
  source_ref?: string;
  source_head?: string;
  worktree_head?: string;
}

export interface WorktreeCleanupOptions {
  closedHandoff?: ClosedHandoffEvidence;
  closedForceEnded?: Pick<ClosedHandoffEvidence, "revalidate">;
  proofPath?: string;
  registryHead?: string;
  historySha256?: string;
  repositorySlug?: string;
  revalidate?: () => Promise<void>;
}

export interface WorktreeMappingRepairInput {
  task_id: string;
  project_id: string;
  repo_id: string;
  claim_id: string;
  branch: string;
  worktree_ref: string;
}

export interface WorktreeMappingRepairResult {
  kind: "repair-mapping";
  claim_id: string;
  worktree_ref: string;
  lifecycle: "removed";
  changed: boolean;
}

type WorktreeMappingRepairUnsafeReason =
  | "repair_checkout_present"
  | "repair_checkout_unsafe"
  | "repair_lifecycle_uncertain"
  | "repair_state_changed";

/** A non-destructive view used by a future CLI to guide pending recovery. */
export interface WorktreeRecoveryStatus {
  worktree_ref: string;
  claim_id: string;
  lifecycle: WorktreeLifecycle;
  path_exists: boolean;
}

export type RetainedWorktreeDisposition = "active" | "handoff" | "force-ended" | "create-failed";

export interface RetainedWorktreeGeneration {
  claim_id: string;
  worktree_ref: string;
  disposition: RetainedWorktreeDisposition;
  successor_claim_id?: string;
  linked_predecessors?: ReadonlyArray<{
    claim_id: string;
    disposition: Exclude<RetainedWorktreeDisposition, "active">;
  }>;
}

export interface WorktreeRunner {
  run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult>;
}

/** Test-only fault boundaries for durable state failure-window coverage. */
export interface WorktreeStateHooks {
  beforeSave?: () => void | Promise<void>;
  afterPublish?: (statePath: string) => void | Promise<void>;
  syncPublishedFile?: (file: FileHandle) => void | Promise<void>;
  syncStateDirectory?: (directory: SecureStateDirectory) => void | Promise<void>;
  afterSave?: () => void | Promise<void>;
  beforeRepairCompareAndSwap?: () => void | Promise<void>;
}

type WorktreeClaim = Pick<
  ActiveClaim,
  "task_id" | "task_alias" | "project_id" | "repo_id" | "claim_id" | "session_id" | "host" | "branch" | "worktree_ref"
>;

export interface WorktreeTakeoverRebindResult {
  changed: boolean;
}

interface WorktreeMapping {
  task_id: string;
  project_id: string;
  repo_id: string;
  claim_id: string;
  session_id: string;
  host: string;
  branch: string;
  repository_path: string;
  repository_identity: string;
  path: string;
  base_sha: string;
  lifecycle: WorktreeLifecycle;
  handoff_archive?: HandoffArchiveIntent;
  cleanup_intent?: {
    version: 1;
    policy: "historical-exact-patch-v1";
    proof_sha256: string;
    proof_path: string;
    registry_head: string;
    history_sha256: string;
    repository_slug: string;
    mapping_sha256: string;
    source_head: string;
    worktree_head: string;
    inventory_sha256: string;
  };
}

interface WorktreeState {
  version: 2;
  worktrees: Record<string, WorktreeMapping>;
}

interface RepositoryInfo {
  root: string;
  identity: string;
  head: string;
}

function isNotFound(cause: unknown): cause is NodeJS.ErrnoException {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
}

function isWithin(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function safeAlias(alias: string): string {
  const sanitized = alias
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return sanitized || "task";
}

function taskSuffix(taskId: string): string {
  if (!canonicalTaskId.test(taskId)) {
    throw new ControlError("INVALID_TASK_ID", "Worktree planning requires a canonical Task ID", { task_id: taskId });
  }
  return taskId.slice(-12);
}

/** Derives deterministic, filesystem-safe logical coordinates from the canonical Task. */
export function worktreePlan(taskId: string, alias: string): WorktreePlan {
  const suffix = taskSuffix(taskId);
  const name = `${suffix}-${safeAlias(alias)}`;
  return { branch: `task/${name}`, worktree_ref: `wt-${name}` };
}

function validateClaim(claim: WorktreeClaim): WorktreePlan {
  if (!canonicalClaimId.test(claim.claim_id)) {
    throw new ControlError("INVALID_CLAIM_ID", "Worktree operation requires a canonical Claim ID", {
      claim_id: claim.claim_id,
    });
  }
  const plan = worktreePlan(claim.task_id, claim.task_alias);
  if (claim.branch !== plan.branch || claim.worktree_ref !== plan.worktree_ref || !logicalRef.test(claim.worktree_ref)) {
    throw new ControlError("WORKTREE_PLAN_MISMATCH", "Claim worktree coordinates do not match the canonical Task plan", {
      task_id: claim.task_id,
      branch: claim.branch,
      worktree_ref: claim.worktree_ref,
      expected_branch: plan.branch,
      expected_worktree_ref: plan.worktree_ref,
    });
  }
  return plan;
}

function isLifecycle(value: unknown): value is WorktreeLifecycle {
  return value === "pending-create" || value === "active" || value === "pending-remove" ||
    value === "pending-remove-equivalent" || value === "removed";
}

function asMapping(value: unknown, ref: string): WorktreeMapping {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ControlError("INVALID_WORKTREE_STATE", "Worktree mapping is not an object", { worktree_ref: ref });
  }
  const record = value as Record<string, unknown>;
  const required = [
    "task_id",
    "project_id",
    "repo_id",
    "claim_id",
    "session_id",
    "host",
    "branch",
    "repository_path",
    "repository_identity",
    "path",
    "base_sha",
    "lifecycle",
  ];
  const intent = record.cleanup_intent;
  const archive = record.handoff_archive as Partial<HandoffArchiveIntent> | undefined;
  const validArchive = archive !== null && typeof archive === "object" && !Array.isArray(archive) &&
    Object.keys(archive).length === 3 &&
    typeof archive.device === "string" && /^[0-9]+$/.test(archive.device) &&
    typeof archive.inode === "string" && /^[0-9]+$/.test(archive.inode) &&
    typeof archive.git_dir === "string" && isAbsolute(archive.git_dir);
  const intentKeys = ["version", "policy", "proof_sha256", "proof_path", "registry_head", "history_sha256", "repository_slug", "mapping_sha256", "source_head", "worktree_head", "inventory_sha256"];
  const validIntent = record.lifecycle === "pending-remove-equivalent" && intent !== null && typeof intent === "object" && !Array.isArray(intent) &&
    Object.keys(intent).length === intentKeys.length && intentKeys.every((key) => key in intent) &&
    (intent as Record<string, unknown>).version === 1 &&
    (intent as Record<string, unknown>).policy === "historical-exact-patch-v1" &&
    typeof (intent as Record<string, unknown>).proof_path === "string" && isAbsolute((intent as Record<string, string>).proof_path) &&
    typeof (intent as Record<string, unknown>).repository_slug === "string" &&
    ["proof_sha256", "history_sha256", "mapping_sha256", "inventory_sha256"].every((key) => /^[0-9a-f]{64}$/.test((intent as Record<string, string>)[key] ?? "")) &&
    ["registry_head", "source_head", "worktree_head"].every((key) => canonicalGitObjectId.test((intent as Record<string, string>)[key] ?? ""));
  if (
    Object.keys(record).length !== required.length + Number(intent !== undefined) + Number(archive !== undefined) ||
    (archive !== undefined && (record.lifecycle !== "pending-remove" || !validArchive)) ||
    required.some((key) => !(key in record)) ||
    required.slice(0, -1).some((key) => typeof record[key] !== "string") ||
    !isLifecycle(record.lifecycle) ||
    (record.lifecycle === "pending-remove-equivalent" ? !validIntent : intent !== undefined)
  ) {
    throw new ControlError("INVALID_WORKTREE_STATE", "Worktree mapping has invalid fields", { worktree_ref: ref });
  }
  if (
    !canonicalTaskId.test(record.task_id as string) ||
    !canonicalProjectId.test(record.project_id as string) ||
    !canonicalRepositoryId.test(record.repo_id as string) ||
    !canonicalClaimId.test(record.claim_id as string) ||
    !(record.session_id as string).trim() ||
    !(record.host as string).trim() ||
    !(record.branch as string).trim() ||
    !isAbsolute(record.repository_path as string) ||
    !isAbsolute(record.repository_identity as string) ||
    !isAbsolute(record.path as string)
  ) {
    throw new ControlError("INVALID_WORKTREE_STATE", "Worktree mapping must contain absolute host-local paths", {
      worktree_ref: ref,
    });
  }
  if (!canonicalGitObjectId.test(record.base_sha as string)) {
    throw new ControlError("INVALID_WORKTREE_STATE", "Worktree mapping contains an invalid base Git object ID", {
      worktree_ref: ref,
    });
  }
  return record as unknown as WorktreeMapping;
}

function parseState(value: unknown): WorktreeState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ControlError("INVALID_WORKTREE_STATE", "Worktree state is not an object");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== STATE_VERSION || !record.worktrees || typeof record.worktrees !== "object" || Array.isArray(record.worktrees)) {
    throw new ControlError("INVALID_WORKTREE_STATE", "Worktree state has an unsupported schema");
  }
  const worktrees: Record<string, WorktreeMapping> = {};
  for (const [ref, mapping] of Object.entries(record.worktrees as Record<string, unknown>)) {
    if (!logicalRef.test(ref)) {
      throw new ControlError("INVALID_WORKTREE_STATE", "Worktree state contains an unsafe logical ref", { worktree_ref: ref });
    }
    worktrees[ref] = asMapping(mapping, ref);
  }
  return { version: STATE_VERSION, worktrees };
}

function parseCount(value: string, code: string): number {
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ControlError(code, "Git returned an invalid commit count", { value });
  }
  return parsed;
}

function parseAheadBehind(value: string): { behind: number; ahead: number } {
  const pieces = value.trim().split(/\s+/);
  if (pieces.length !== 2) {
    throw new ControlError("INVALID_GIT_STATE", "Git returned invalid ahead/behind counts", { value });
  }
  return { behind: parseCount(pieces[0], "INVALID_GIT_STATE"), ahead: parseCount(pieces[1], "INVALID_GIT_STATE") };
}

/** Host-local worktree lifecycle; it intentionally never calls ClaimService. */
export class WorktreeManager {
  constructor(
    private readonly config: ControlConfig,
    private readonly runner: WorktreeRunner = new ProcessRunner(),
    private readonly stateHooks: WorktreeStateHooks = {},
    private readonly proofSourceTrust?: SourceTrustPort,
  ) {}

  async createOrReuse(claim: WorktreeClaim, repositoryPath: string): Promise<WorktreeCreateResult> {
    validateClaim(claim);
    this.assertLocalHost(claim);
    const repository = await this.repositoryInfo(repositoryPath);
    const state = await this.loadState();
    const root = await this.worktreeRoot();
    let mapping = state.worktrees[claim.worktree_ref];

    if (mapping) {
      this.assertCoordinates(mapping, claim, repository.identity, root);
      if (mapping.lifecycle === "pending-remove" || mapping.lifecycle === "pending-remove-equivalent") {
        throw new ControlError(
          "WORKTREE_CLEANUP_REQUIRED",
          "A released worktree generation requires explicit cleanup recovery before Task start",
          { task_id: claim.task_id, worktree_ref: claim.worktree_ref },
        );
      }
      if (mapping.lifecycle === "active") {
        await this.verifyWorktree(mapping.path, claim.branch, repository.identity, root);
        this.adoptClaim(mapping, claim, repository);
        await this.saveState(state);
        return this.created(mapping, true);
      }
      if (mapping.lifecycle === "pending-create" && await this.mappedWorktreeExists(mapping.path, root)) {
        await this.verifyWorktree(mapping.path, claim.branch, repository.identity, root);
        this.adoptClaim(mapping, claim, repository);
        mapping.lifecycle = "active";
        await this.saveState(state);
        return this.created(mapping, true);
      }
    }

    mapping = this.pendingCreateMapping(claim, repository, root);
    state.worktrees[claim.worktree_ref] = mapping;
    // Persist this intent before Git can create any filesystem artifact.
    await this.saveState(state);
    const addArguments = await this.branchExists(repository.root, claim.branch)
      ? ["-C", repository.root, "worktree", "add", mapping.path, claim.branch]
      : ["-C", repository.root, "worktree", "add", "-b", claim.branch, mapping.path, "HEAD"];
    await this.git(addArguments);
    await this.verifyWorktree(mapping.path, mapping.branch, mapping.repository_identity, root);
    mapping.lifecycle = "active";
    // A failure here leaves the durable pending-create record for recovery.
    await this.saveState(state);
    return this.created(mapping, false);
  }

  /**
   * Non-mutating pre-Claim barrier. A pending destructive intent must be
   * reconciled through its archived Claim generation, never by a successor.
   */
  async assertStartReady(
    taskId: string,
    taskAlias: string,
    retained?: RetainedWorktreeGeneration,
  ): Promise<void> {
    const plan = worktreePlan(taskId, taskAlias);
    const state = await this.loadState();
    const root = await this.worktreeRoot();
    const planned = state.worktrees[plan.worktree_ref];
    if (planned?.task_id !== undefined && planned.task_id !== taskId) {
      throw new ControlError("WORKTREE_MAPPING_MISMATCH", "Task worktree reference belongs to another Task", {
        task_id: taskId,
        worktree_ref: plan.worktree_ref,
      });
    }
    for (const [ref, mapping] of Object.entries(state.worktrees)) {
      if (mapping.task_id === taskId && mapping.lifecycle === "removed" && await this.mappedWorktreeExists(mapping.path, root)) {
        throw new ControlError("WORKTREE_LIFECYCLE_MISMATCH", "Removed worktree tombstone still has a checkout", {
          worktree_ref: ref,
        });
      }
    }
    const candidates = Object.entries(state.worktrees).filter(([, mapping]) =>
      mapping.task_id === taskId && mapping.lifecycle !== "removed");
    if (candidates.length > 1) {
      throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Task has more than one unreconciled worktree generation", {
        task_id: taskId,
        worktree_refs: candidates.map(([ref]) => ref).sort(),
      });
    }
    const [entry] = candidates;
    if (!entry) return;
    const [worktreeRef, mapping] = entry;
    const matchedDisposition = retained?.claim_id === mapping.claim_id
      ? retained.disposition
      : retained?.successor_claim_id === mapping.claim_id
        ? "active"
        : retained?.linked_predecessors?.find((generation) => generation.claim_id === mapping.claim_id)?.disposition;
    const retainedMatches = retained !== undefined && matchedDisposition !== undefined &&
      retained.worktree_ref === worktreeRef &&
      plan.worktree_ref === worktreeRef;
    const lifecycleAllowed = matchedDisposition === "active" || matchedDisposition === "create-failed"
      ? mapping.lifecycle === "active" || mapping.lifecycle === "pending-create"
      : matchedDisposition === "handoff" || matchedDisposition === "force-ended"
        ? mapping.lifecycle === "active"
        : false;
    if (mapping.lifecycle === "pending-create" && !(retainedMatches && lifecycleAllowed)) {
      throw new ControlError("WORKTREE_CREATE_PENDING", "Worktree creation requires recovery before Task start", {
        task_id: taskId,
        worktree_ref: worktreeRef,
      });
    }
    if (
      mapping.lifecycle === "active" &&
      retainedMatches && lifecycleAllowed
    ) return;
    if (mapping.lifecycle === "pending-create" && retainedMatches && lifecycleAllowed) return;
    if (mapping.lifecycle === "active" || mapping.lifecycle === "pending-remove" || mapping.lifecycle === "pending-remove-equivalent") {
      throw new ControlError(
        "WORKTREE_CLEANUP_REQUIRED",
        "A released worktree generation requires explicit cleanup recovery before Task start",
        { task_id: taskId, worktree_ref: worktreeRef },
      );
    }
  }

  /** Clean up exactly one committed, released Claim generation. */
  async cleanupReleased(rawHistory: ClaimHistory, options: WorktreeCleanupOptions = {}): Promise<WorktreeRemovalResult> {
    const result = ClaimHistorySchema.safeParse(rawHistory);
    if (!result.success || !result.data.task_alias) {
      throw new ControlError("INVALID_CLAIM_HISTORY", "Cleanup requires canonical released Claim history");
    }
    const history = result.data as ClaimHistory & { task_alias: string };
    const closedHandoff = history.status === "handoff" ? options.closedHandoff : undefined;
    const closedForceEnded = history.status === "force-ended" ? options.closedForceEnded : undefined;
    if ((!closedHandoff && !new Set(["completed", "abandoned", "force-ended"]).has(history.status)) ||
      ((closedHandoff || closedForceEnded) && options.proofPath !== undefined)) {
      throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "This released Claim status does not permit the requested worktree cleanup", {
        task_id: history.task_id,
        claim_id: history.claim_id,
        status: history.status,
        reason: "released_status",
      });
    }
    if (closedHandoff && !canonicalGitObjectId.test(history.head_sha ?? "")) {
      throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Released Handoff is missing a canonical Git HEAD", {
        reason: "snapshot_changed",
      });
    }
    validateClaim(history);
    this.assertLocalHost(history);
    const state = await this.loadState();
    const root = await this.worktreeRoot();
    const mapping = state.worktrees[history.worktree_ref];
    if (!mapping) {
      throw new ControlError("WORKTREE_NOT_MAPPED", "Released Claim has no host-local worktree mapping", {
        worktree_ref: history.worktree_ref,
      });
    }
    if (mapping.claim_id !== history.claim_id) {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Worktree cleanup belongs to a different Claim generation", {
        worktree_ref: history.worktree_ref,
      });
    }
    this.assertCoordinates(mapping, history, mapping.repository_identity, root);
    if (closedHandoff) {
      return this.archiveClosedHandoff(history, root, mapping, { ...closedHandoff, head: history.head_sha });
    }
    if (closedForceEnded) {
      const parent = join(root, HANDOFF_ARCHIVE_DIRECTORY);
      const archived = mapping.lifecycle === "removed" && await this.handoffDirectory(parent, true) &&
        await this.handoffDirectory(join(parent, history.claim_id));
      if (mapping.lifecycle === "active" || mapping.handoff_archive || archived) {
        return this.archiveClosedHandoff(history, root, mapping, { ...closedForceEnded, head: history.head_sha });
      }
      await closedForceEnded.revalidate();
      if (mapping.lifecycle === "pending-remove") {
        throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Cannot archive a pending ordinary removal", {
          reason: "legacy_cleanup_pending",
        });
      }
    }
    if (mapping.lifecycle === "removed") {
      if (await this.mappedWorktreeExists(mapping.path, root)) {
        throw new ControlError("WORKTREE_LIFECYCLE_MISMATCH", "Removed worktree tombstone still has a checkout", {
          worktree_ref: history.worktree_ref,
        });
      }
      return { removed: true, recovered: true, lifecycle: "removed" };
    }
    if (mapping.lifecycle === "pending-create") {
      throw new ControlError("WORKTREE_CREATE_PENDING", "Worktree creation requires recovery before cleanup", {
        worktree_ref: history.worktree_ref,
      });
    }
    if (options.proofPath !== undefined) {
      if (!options.registryHead || !options.historySha256 || !options.repositorySlug || !options.revalidate) {
        throw new ControlError("WORKTREE_EQUIVALENCE_REQUIRED", "Historical cleanup requires a Registry-bound proof context");
      }
      if (mapping.lifecycle === "pending-remove") {
        throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Ancestor cleanup intent cannot be replaced", {
          reason: "snapshot_changed",
        });
      }
      return this.cleanupEquivalent(history, root, {
        proofPath: options.proofPath,
        registryHead: options.registryHead,
        historySha256: options.historySha256,
        repositorySlug: options.repositorySlug,
        revalidate: options.revalidate,
      }, mapping.lifecycle === "pending-remove-equivalent");
    }
    if (mapping.lifecycle === "pending-remove-equivalent") {
      throw new ControlError("WORKTREE_EQUIVALENCE_REQUIRED", "Equivalent cleanup can resume only with the same explicit proof");
    }
    const removed = await this.removeIfSafe(history);
    return { ...removed, cleanup_policy: "ancestor", branch_preserved: true };
  }

  private async archiveClosedHandoff(
    claim: WorktreeClaim,
    root: string,
    previous: WorktreeMapping,
    request: HandoffArchiveRequest,
    initialSource?: HandoffIntegrationPoint,
    recovered = previous.lifecycle !== "active",
  ): Promise<WorktreeRemovalResult> {
    if (previous.lifecycle !== "active" && previous.lifecycle !== "pending-remove" && previous.lifecycle !== "removed") {
      throw this.handoffCleanupSnapshotChanged();
    }
    let reopened: ControlError | undefined;
    try {
      await request.revalidate();
    } catch (cause) {
      if (previous.lifecycle !== "pending-remove" || !(cause instanceof ControlError) ||
        cause.code !== "WORKTREE_CLEANUP_NOT_ALLOWED" || cause.details?.reason !== "handoff_issue_open") throw cause;
      reopened = cause;
    }

    const state = await this.loadState();
    const mapping = state.worktrees[claim.worktree_ref];
    if (!mapping || JSON.stringify(mapping) !== JSON.stringify(previous)) throw this.handoffCleanupSnapshotChanged();
    this.assertCoordinates(mapping, claim, mapping.repository_identity, root);
    await this.assertUniqueCleanupMapping(state, mapping, root, claim.worktree_ref);
    const frozen = JSON.stringify(state);
    const publish = (verify: () => Promise<void>) => this.saveState(state, async (directory) => {
      await verify();
      if (JSON.stringify(await this.readState(directory)) !== frozen) throw this.handoffCleanupSnapshotChanged();
    });

    const parent = join(root, HANDOFF_ARCHIVE_DIRECTORY);
    const archive = join(parent, mapping.claim_id);
    const archiveParent = await this.handoffDirectory(parent, true);
    const archived = archiveParent && await this.handoffDirectory(archive);
    const live = await this.handoffDirectory(mapping.path);
    if ((live && archived) || (!live && !archived)) throw this.handoffCleanupSnapshotChanged();
    // Legacy force-ended history has no HEAD. Pin the observed checkout for this attempt.
    const head = request.head ?? (await this.repositoryInfo(live ? mapping.path : archive)).head;

    const result: WorktreeRemovalResult = {
      removed: true, recovered, lifecycle: "removed", cleanup_policy: "handoff-archive",
      branch_preserved: true, archive_ref: mapping.claim_id,
    };
    if (mapping.lifecycle === "removed") {
      if (live || !archived) throw this.handoffCleanupSnapshotChanged();
      const checkout = await this.verifyHandoffRegistration(mapping, archive, head);
      if (checkout.attached) throw this.handoffCleanupSnapshotChanged();
      return result;
    }

    const intent = mapping.handoff_archive;
    if (live) {
      const repository = await this.repositoryForMappedWorktree(mapping, { forArchive: true });
      this.assertExactGeneration(mapping, claim, repository.identity, root, mapping.lifecycle);
      // Keep the actual source checkout path when the original input was moved.
      const selected = { ...mapping, repository_path: repository.root };
      const registered = await this.verifyHandoffRegistration(selected, mapping.path, head);
      if (!registered.attached || (intent && !this.sameHandoffDirectory(live, intent)) ||
        (intent && registered.gitDir !== intent.git_dir)) throw this.handoffCleanupSnapshotChanged();

      if (reopened) {
        mapping.lifecycle = "active";
        delete mapping.handoff_archive;
        await publish(async () => {
          const checked = await this.handoffDirectory(mapping.path);
          if (!checked || !this.sameHandoffDirectory(checked, live) || await this.handoffDirectory(archive)) {
            throw this.handoffCleanupSnapshotChanged();
          }
          const current = await this.verifyHandoffRegistration(selected, mapping.path, head);
          if (!current.attached || current.gitDir !== registered.gitDir) throw this.handoffCleanupSnapshotChanged();
        });
        throw reopened;
      }
      const { inspection } = await this.inspectMappedFull(mapping, claim, root, repository.root);
      const point = await this.assertHandoffIntegration(inspection, head);
      if (initialSource && (point.source_ref !== initialSource.source_ref || point.source_head !== initialSource.source_head)) {
        throw this.handoffCleanupSnapshotChanged();
      }
      await this.checkHandoffResidue(inspection, request.content);
      await this.assertHandoffGitIdle(registered.gitDir);

      if (!intent) {
        // Keep archive coordinates private and stable across interrupted retries.
        if (!archiveParent) {
          await mkdir(parent, { mode: 0o700 }).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code !== "EEXIST") throw cause;
          });
        }
        const directory = await this.handoffDirectory(parent, true);
        if (directory?.device !== live.device || await this.handoffDirectory(archive)) throw this.handoffCleanupSnapshotChanged();
        mapping.repository_path = repository.root;
        mapping.lifecycle = "pending-remove";
        mapping.handoff_archive = { ...live, git_dir: registered.gitDir };
        await publish(async () => {
          // Make creation of the private parent durable before persisting the intent.
          await this.syncHandoffPath(root, true);
        });
        return this.archiveClosedHandoff(claim, root, mapping, { ...request, head }, point, recovered);
      }

      const current = await this.handoffDirectory(mapping.path);
      const targetParent = await this.handoffDirectory(parent, true);
      if (!current || !this.sameHandoffDirectory(current, intent) || targetParent?.device !== intent.device ||
        await this.handoffDirectory(archive)) throw this.handoffCleanupSnapshotChanged();
      // Git renames the entire directory on this filesystem. No worktree file
      // is unlinked, even if a writer leaves additional files after inspection.
      await this.git(["-C", mapping.repository_path, "worktree", "move", mapping.path, archive]);
    } else if (!archived || !intent) {
      throw this.handoffCleanupSnapshotChanged();
    }

    if (!intent) throw this.handoffCleanupSnapshotChanged();
    const verifyMoved = async (): Promise<{ gitDir: string; attached: boolean }> => {
      const physical = await this.handoffDirectory(archive);
      const privateParent = await this.handoffDirectory(parent, true);
      if (!physical || privateParent?.device !== intent.device || !this.sameHandoffDirectory(physical, intent) ||
        await this.handoffDirectory(mapping.path)) {
        throw this.handoffCleanupSnapshotChanged();
      }
      const checkout = await this.verifyHandoffRegistration(mapping, archive, head);
      if (checkout.gitDir !== intent.git_dir) throw this.handoffCleanupSnapshotChanged();
      await this.assertHandoffGitIdle(checkout.gitDir);
      if (!live && request.content === undefined) {
        await this.assertForceEndedArchiveReady(mapping, archive, head, claim.worktree_ref);
      }
      return checkout;
    };
    const moved = await verifyMoved();
    if (moved.attached) {
      // Change the per-worktree HEAD only. Checkout/switch could change files.
      await this.git(["--git-dir", moved.gitDir, "update-ref", "--no-deref", "HEAD", head, head]);
    }
    // Persist the rename and both Git registration changes before publishing a
    // tombstone that lets a successor reuse the original path and branch.
    await this.syncHandoffPath(root, true);
    await this.syncHandoffPath(parent, true);
    await this.syncHandoffPath(join(archive, ".git"), false);
    await this.syncHandoffPath(archive, true);
    for (const leaf of ["gitdir", "HEAD"]) await this.syncHandoffPath(join(moved.gitDir, leaf), false);
    await this.syncHandoffPath(moved.gitDir, true);
    mapping.lifecycle = "removed";
    delete mapping.handoff_archive;
    await publish(async () => {
      if ((await verifyMoved()).attached) throw this.handoffCleanupSnapshotChanged();
    });
    if (reopened) throw reopened;
    return result;
  }

  private async handoffDirectory(path: string, privateParent = false): Promise<HandoffDirectoryIdentity | undefined> {
    const info = await lstat(path, { bigint: true }).catch((cause) => {
      if (isNotFound(cause)) return undefined;
      throw cause;
    });
    if (!info) return undefined;
    const uid = process.geteuid?.();
    if (uid === undefined || !info.isDirectory() || info.uid !== BigInt(uid) || await realpath(path) !== path ||
      (privateParent && (info.mode & 0o777n) !== 0o700n)) throw this.handoffCleanupSnapshotChanged();
    return { device: String(info.dev), inode: String(info.ino) };
  }

  private sameHandoffDirectory(left: HandoffDirectoryIdentity, right: HandoffDirectoryIdentity): boolean {
    return left.device === right.device && left.inode === right.inode;
  }

  private async verifyHandoffRegistration(
    mapping: WorktreeMapping,
    path: string,
    head: string,
  ): Promise<{ gitDir: string; attached: boolean }> {
    const unsafe = () => new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Cannot verify the exact Handoff Git registration", {
      reason: "handoff_archive_registration",
    });
    try {
      const checkout = await this.repositoryInfo(path);
      const gitDir = (await this.git(["-C", path, "rev-parse", "--absolute-git-dir"])).stdout.trim();
      const adminRoot = join(mapping.repository_identity, "worktrees");
      const liveOrArchive = await this.git(["-C", path, "worktree", "list", "--porcelain", "-z"]);
      const registrations = liveOrArchive.stdout.split("\0\0").map((record) => record.split("\0"));
      const selected = registrations.filter((record) => record[0] === "worktree " + path);
      const attached = selected[0]?.includes("branch refs/heads/" + mapping.branch) ?? false;
      if (checkout.head !== head) throw this.handoffCleanupSnapshotChanged();
      if (checkout.root !== path || checkout.identity !== mapping.repository_identity ||
        !isAbsolute(gitDir) || gitDir !== join(adminRoot, basename(gitDir)) || gitDir === adminRoot ||
        !await this.handoffDirectory(gitDir) || selected.length !== 1 ||
        !selected[0].includes("HEAD " + head) || attached === selected[0].includes("detached") ||
        (path !== mapping.path && registrations.some((record) => record[0] === "worktree " + mapping.path))) throw unsafe();
      // The checkout must point to the same admin record whose back-link
      // registers this exact path. A second worktree at the same HEAD is
      // insufficient authority to change its private HEAD.
      const backLink = await open(join(gitDir, "gitdir"), stateReadFlags);
      try {
        const info = await backLink.stat();
        if (!info.isFile() || info.size > 16 * 1024) throw unsafe();
        const destination = (await backLink.readFile("utf8")).replace(/\n$/, "");
        if (resolve(gitDir, destination) !== join(path, ".git")) throw unsafe();
      } finally {
        await backLink.close();
      }
      return { gitDir, attached };
    } catch (cause) {
      if (cause instanceof ControlError && cause.code === "WORKTREE_CLEANUP_NOT_ALLOWED") throw cause;
      // Worktree move renames before recording the Git back-link. Keep the
      // archive when that publication was interrupted. Git repair may affect
      // other linked worktrees and is deliberately outside this action.
      throw unsafe();
    }
  }

  private async assertHandoffGitIdle(gitDir: string): Promise<void> {
    // Git considers detached worktrees with rebase/bisect state to still hold
    // a branch. Other in-progress operations can also have uncommitted state.
    for (const leaf of ["rebase-merge", "rebase-apply", "BISECT_START", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]) {
      try {
        await lstat(join(gitDir, leaf));
      } catch (cause) {
        if (isNotFound(cause)) continue;
        throw cause;
      }
      throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "A Git operation is in progress in the Handoff worktree", {
        reason: "handoff_git_operation",
      });
    }
  }

  private async syncHandoffPath(path: string, directory: boolean): Promise<void> {
    const handle = await open(path, stateReadFlags | (directory ? constants.O_DIRECTORY : 0));
    try {
      const info = await handle.stat();
      if (directory ? !info.isDirectory() : !info.isFile()) throw this.handoffCleanupSnapshotChanged();
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private mappingSnapshotSha256(mapping: WorktreeMapping): string {
    const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    return createHash("sha256").update(JSON.stringify({
      task_id: mapping.task_id,
      project_id: mapping.project_id,
      repo_id: mapping.repo_id,
      claim_id: mapping.claim_id,
      host: mapping.host,
      branch: mapping.branch,
      base_sha: mapping.base_sha,
      lifecycle: mapping.lifecycle,
      handoff_archive: mapping.handoff_archive && digest(JSON.stringify(mapping.handoff_archive)),
      repository_identity: digest(mapping.repository_identity),
      path: digest(mapping.path),
    }), "utf8").digest("hex");
  }

  private async cleanupEquivalent(
    history: ClaimHistory & { task_alias: string },
    root: string,
    options: Required<Pick<WorktreeCleanupOptions, "proofPath" | "registryHead" | "historySha256" | "repositorySlug" | "revalidate">>,
    recovered: boolean,
  ): Promise<WorktreeRemovalResult> {
    let state = await this.loadState();
    let mapping = state.worktrees[history.worktree_ref];
    if (!mapping) throw new ControlError("WORKTREE_NOT_MAPPED", "Equivalent cleanup mapping disappeared");
    this.assertCoordinates(mapping, history, mapping.repository_identity, root);
    await this.assertUniqueCleanupMapping(state, mapping, root, history.worktree_ref);

    if (mapping.lifecycle === "pending-remove-equivalent" && !await this.mappedWorktreeExists(mapping.path, root)) {
      const intent = mapping.cleanup_intent;
      if (!intent || intent.proof_path !== options.proofPath || intent.registry_head !== options.registryHead ||
        intent.history_sha256 !== options.historySha256 || intent.repository_slug.toLowerCase() !== options.repositorySlug.toLowerCase()) {
        throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup retry proof changed", { reason: "snapshot_changed" });
      }
      await this.assertAbsentRemovalMetadata(mapping, root, intent.worktree_head);
      return withVerifiedHistoricalCleanupBackupOnly({
        proofPath: options.proofPath,
        sourcePath: mapping.repository_path,
        worktreePath: mapping.path,
        commonGitDir: mapping.repository_identity,
        managedRoots: [this.config.stateDir, this.config.worktreeRoot],
        runner: this.runner,
      }, async (backup) => {
        if (backup.proofSha256 !== intent.proof_sha256 || backup.manifest.inventory_sha256 !== intent.inventory_sha256) {
          throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Recovery backup changed after Git removal", { reason: "backup_invalid" });
        }
        await options.revalidate();
        await this.completeEquivalentRemoval(state, mapping!, history, root, backup.assertBackupsUnchanged);
        return {
          removed: true,
          recovered: true,
          lifecycle: "removed" as const,
          cleanup_policy: "historical-exact-patch-v1" as const,
          branch_preserved: true as const,
          proof_sha256: intent.proof_sha256,
        };
      });
    }

    const repository = await this.repositoryForMappedWorktree(mapping);
    this.assertExactGeneration(
      mapping,
      history,
      repository.identity,
      root,
      mapping.lifecycle === "pending-remove-equivalent" ? "pending-remove-equivalent" : "active",
    );
    const { inspection, status_entries } = await this.inspectMappedFull(mapping, history, root, repository.root);
    if (removalBlockingEntries(status_entries).length > 0) {
      throw new ControlError("WORKTREE_DIRTY", "Refusing equivalent cleanup of a dirty worktree", {
        worktree_ref: history.worktree_ref,
        dirty_files: inspection.dirty_files,
      });
    }
    const mappingSha256 = mapping.lifecycle === "pending-remove-equivalent"
      ? mapping.cleanup_intent?.mapping_sha256
      : this.mappingSnapshotSha256(mapping);
    if (!mappingSha256) throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup intent is incomplete", { reason: "snapshot_changed" });
    return withVerifiedHistoricalCleanupProof({
      proofPath: options.proofPath,
      history,
      registryHead: options.registryHead,
      historySha256: options.historySha256,
      mappingSha256,
      sourcePath: repository.root,
      worktreePath: mapping.path,
      commonGitDir: repository.identity,
      repositorySlug: options.repositorySlug,
      managedRoots: [this.config.stateDir, this.config.worktreeRoot],
      runner: this.runner,
      ...(this.proofSourceTrust ? { sourceTrust: this.proofSourceTrust } : {}),
    }, async ({ verified, assertArtifactsUnchanged, assertBackupsUnchanged, assertSourceTrusted }) => {
      if (mapping.lifecycle === "active") {
        mapping.lifecycle = "pending-remove-equivalent";
        mapping.cleanup_intent = this.cleanupIntent(options, mappingSha256, verified);
        await this.saveState(state);
        state = await this.loadState();
        mapping = state.worktrees[history.worktree_ref];
        if (!mapping) throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup intent disappeared", { reason: "snapshot_changed" });
      } else {
        this.assertMatchingCleanupIntent(mapping, options, verified);
      }

      const frozen = JSON.stringify(mapping);
      await options.revalidate();
      // Finish remote checks before the final local removal fence.
      await assertSourceTrusted();
      const lastState = await this.loadState();
      const selected = lastState.worktrees[history.worktree_ref];
      if (!selected || JSON.stringify(selected) !== frozen) {
        throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup state changed at final removal fence", { reason: "snapshot_changed" });
      }
      const last = selected;
      await this.assertUniqueCleanupMapping(lastState, last, root, history.worktree_ref);
      const [sourceRef, sourceHead] = await Promise.all([
        readCleanupSourceRef(this.runner, repository.root),
        this.git(["-C", repository.root, "rev-parse", "HEAD"]).then((result) => result.stdout.trim()),
      ]);
      const fast = await this.inspectMappedFull(last, history, root, repository.root);
      if (sourceRef !== verified.sourceRef ||
        sourceHead !== verified.sourceHead || fast.inspection.head_sha !== verified.worktreeHead ||
        removalBlockingEntries(fast.status_entries).length > 0) {
        throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Git state changed at final removal fence", { reason: "snapshot_changed" });
      }
      await assertArtifactsUnchanged();
      await this.git(["-C", last.repository_path, "worktree", "remove", last.path]);
      await this.completeEquivalentRemoval(lastState, last, history, root, assertBackupsUnchanged);
      return {
        removed: true,
        recovered,
        lifecycle: "removed" as const,
        cleanup_policy: "historical-exact-patch-v1" as const,
        branch_preserved: true as const,
        proof_sha256: verified.proofSha256,
      };
    });
  }

  private async assertAbsentRemovalMetadata(
    mapping: WorktreeMapping,
    root: string,
    expectedHead: string,
    unsafe = () => new ControlError("WORKTREE_EQUIVALENCE_UNSAFE",
      "Absent checkout metadata is not a completed Git removal", { reason: "snapshot_changed" }),
  ): Promise<void> {
    if (!canonicalGitObjectId.test(expectedHead) || await this.mappedWorktreeExists(mapping.path, root)) throw unsafe();
    const [registered, branchHead] = await Promise.all([
      this.git(["-C", mapping.repository_path, "worktree", "list", "--porcelain", "-z"])
        .then((result) => result.stdout.split("\0").some((entry) => entry === `worktree ${mapping.path}`)),
      this.git(["-C", mapping.repository_path, "show-ref", "--verify", "--hash", `refs/heads/${mapping.branch}`])
        .then((result) => result.stdout.trim()),
    ]).catch(() => { throw unsafe(); });
    if (registered || branchHead !== expectedHead) throw unsafe();
  }

  private async completeEquivalentRemoval(
    state: WorktreeState,
    mapping: WorktreeMapping,
    history: ClaimHistory & { task_alias: string },
    root: string,
    assertBackupsUnchanged: () => Promise<void>,
  ): Promise<void> {
    const expectedState = JSON.stringify(state);
    const pending = { ...mapping };
    const intent = pending.cleanup_intent;
    if (pending.lifecycle !== "pending-remove-equivalent" || !intent) {
      throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup completion intent is missing", { reason: "snapshot_changed" });
    }
    mapping.lifecycle = "removed";
    delete mapping.cleanup_intent;
    await this.saveState(state, async (directory) => {
      // Finish Git subprocesses before the final local publication fence.
      await this.assertAbsentRemovalMetadata(pending, root, intent.worktree_head);
      const durable = await this.readState(directory);
      const selected = durable.worktrees[history.worktree_ref];
      if (!selected || JSON.stringify(durable) !== expectedState) {
        throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup state changed before publication", { reason: "snapshot_changed" });
      }
      this.assertCoordinates(selected, history, pending.repository_identity, root);
      await this.assertUniqueCleanupMapping(durable, selected, root, history.worktree_ref);
      await assertBackupsUnchanged();
      // Backup hashing can yield; do not overwrite a newer state observed afterwards.
      if (JSON.stringify(await this.readState(directory)) !== expectedState) {
        throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup state changed during backup validation", { reason: "snapshot_changed" });
      }
    });
  }

  private cleanupIntent(
    options: Required<Pick<WorktreeCleanupOptions, "proofPath" | "registryHead" | "historySha256" | "repositorySlug">>,
    mappingSha256: string,
    verified: VerifiedHistoricalCleanupProof,
  ): NonNullable<WorktreeMapping["cleanup_intent"]> {
    return {
      version: 1,
      policy: "historical-exact-patch-v1",
      proof_sha256: verified.proofSha256,
      proof_path: options.proofPath,
      registry_head: options.registryHead,
      history_sha256: options.historySha256,
      repository_slug: options.repositorySlug,
      mapping_sha256: mappingSha256,
      source_head: verified.sourceHead,
      worktree_head: verified.worktreeHead,
      inventory_sha256: verified.inventorySha256,
    };
  }

  private assertMatchingCleanupIntent(
    mapping: WorktreeMapping,
    options: Required<Pick<WorktreeCleanupOptions, "proofPath" | "registryHead" | "historySha256" | "repositorySlug">>,
    verified: VerifiedHistoricalCleanupProof,
  ): void {
    const intent = mapping.cleanup_intent;
    if (!intent || intent.proof_path !== options.proofPath || intent.registry_head !== options.registryHead ||
      intent.history_sha256 !== options.historySha256 || intent.repository_slug.toLowerCase() !== options.repositorySlug.toLowerCase() || intent.proof_sha256 !== verified.proofSha256 ||
      intent.source_head !== verified.sourceHead || intent.worktree_head !== verified.worktreeHead ||
      intent.inventory_sha256 !== verified.inventorySha256) {
      throw new ControlError("WORKTREE_EQUIVALENCE_UNSAFE", "Equivalent cleanup retry proof changed", { reason: "snapshot_changed" });
    }
  }

  /** Read-only exact-generation discovery. It never initializes state or the worktree root. */
  async releasedCleanupStatus(
    rawHistory: ClaimHistory, handoffContent?: string, forceEndedIssueClosed?: boolean,
  ): Promise<ReleasedCleanupStatus> {
    const result = ClaimHistorySchema.safeParse(rawHistory);
    if (!result.success || !result.data.task_alias) {
      throw new ControlError("INVALID_CLAIM_HISTORY", "Discovery requires canonical released Claim history");
    }
    const history = result.data as ClaimHistory & { task_alias: string };
    validateClaim(history);
    this.assertLocalHost(history);
    const state = await this.loadReadOnlyState();
    const mapping = state.worktrees[history.worktree_ref];
    const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
    if (!mapping) {
      return { target: "unmapped", snapshot_sha256: digest(null) };
    }
    const snapshotSha256 = this.mappingSnapshotSha256(mapping);
    if (
      mapping.task_id !== history.task_id || mapping.project_id !== history.project_id ||
      mapping.repo_id !== history.repo_id || mapping.claim_id !== history.claim_id ||
      mapping.host !== history.host || mapping.branch !== history.branch
    ) {
      return { target: "blocked", reason: "snapshot_changed", snapshot_sha256: snapshotSha256 };
    }
    if (mapping.lifecycle === "pending-create") {
      return { target: "blocked", reason: "scope_unsupported", snapshot_sha256: snapshotSha256 };
    }
    const archiveForceEnded = history.status === "force-ended" && forceEndedIssueClosed === true;
    const useArchive = handoffContent !== undefined || archiveForceEnded;
    if (history.status === "force-ended" && forceEndedIssueClosed === false) {
      return { target: "blocked", reason: "handoff_issue_open", snapshot_sha256: snapshotSha256 };
    }
    if (mapping.lifecycle === "removed" && !useArchive) {
      return { target: "removed", snapshot_sha256: snapshotSha256 };
    }
    if (archiveForceEnded && mapping.lifecycle === "pending-remove" && !mapping.handoff_archive) {
      return { target: "blocked", reason: "legacy_cleanup_pending", snapshot_sha256: snapshotSha256 };
    }
    // Root validation is deliberately deferred until a mapping exists; an
    // uninitialized host remains a read-only, unmapped result.
    const root = await this.readOnlyWorktreeRoot();
    await this.assertUniqueCleanupMapping(state, mapping, root, history.worktree_ref);
    if (useArchive) {
      try {
        const parent = join(root, HANDOFF_ARCHIVE_DIRECTORY);
        const archive = join(parent, history.claim_id);
        const physical = await this.handoffDirectory(parent, true) && await this.handoffDirectory(archive);
        const live = await this.handoffDirectory(mapping.path);
        if (live && mapping.handoff_archive && !this.sameHandoffDirectory(live, mapping.handoff_archive)) {
          throw this.handoffCleanupSnapshotChanged();
        }
        if (physical || !live || mapping.lifecycle === "removed") {
          if (archiveForceEnded && mapping.lifecycle === "removed" && !physical && !live) {
            return { target: "removed", snapshot_sha256: snapshotSha256 };
          }
          const intent = mapping.handoff_archive;
          if (live || !physical || (mapping.lifecycle !== "removed" &&
            (mapping.lifecycle !== "pending-remove" || !intent || !this.sameHandoffDirectory(physical, intent)))) {
            throw this.handoffCleanupSnapshotChanged();
          }
          const head = history.head_sha ?? (archiveForceEnded ? (await this.repositoryInfo(archive)).head : "");
          const archived = await this.verifyHandoffRegistration(mapping, archive, head);
          if ((intent && archived.gitDir !== intent.git_dir) || (mapping.lifecycle === "removed" && archived.attached)) {
            throw this.handoffCleanupSnapshotChanged();
          }
          await this.assertHandoffGitIdle(archived.gitDir);
          if (archiveForceEnded && mapping.lifecycle === "pending-remove") {
            await this.assertForceEndedArchiveReady(mapping, archive, head, history.worktree_ref);
          }
          const current = (await this.loadReadOnlyState()).worktrees[history.worktree_ref];
          if (JSON.stringify(current) !== JSON.stringify(mapping)) {
            return { target: "blocked", reason: "mapping_changed", snapshot_sha256: snapshotSha256 };
          }
          return { target: mapping.lifecycle === "removed" ? "removed" : "matched", snapshot_sha256: snapshotSha256 };
        }
      } catch (cause) {
        return this.archiveCleanupBlock(cause, snapshotSha256);
      }
    }
    const repository = await this.repositoryForMappedWorktree(mapping, { forArchive: useArchive });
    this.assertExactGeneration(mapping, history, repository.identity, root, mapping.lifecycle);
    const inspection = await this.inspectMappedFull(mapping, history, root, repository.root);
    const expectedHead = history.head_sha ?? (archiveForceEnded ? inspection.inspection.head_sha : undefined);
    if (inspection.inspection.head_sha !== expectedHead) {
      return { target: "blocked", reason: "worktree_head_changed", snapshot_sha256: snapshotSha256 };
    }
    const dirty = archiveForceEnded ? inspection.status_entries : removalBlockingEntries(inspection.status_entries);
    if (dirty.length > 0) {
      return { target: "blocked", reason: "worktree_dirty", snapshot_sha256: snapshotSha256 };
    }
    let source: HandoffIntegrationPoint;
    if (useArchive) {
      try {
        source = await this.assertHandoffIntegration(inspection.inspection, inspection.inspection.head_sha);
        await this.checkHandoffResidue(inspection.inspection, handoffContent);
        const registered = await this.verifyHandoffRegistration(
          { ...mapping, repository_path: repository.root }, mapping.path, inspection.inspection.head_sha,
        );
        if (!registered.attached || (mapping.handoff_archive && mapping.handoff_archive.git_dir !== registered.gitDir)) {
          throw this.handoffCleanupSnapshotChanged();
        }
        await this.assertHandoffGitIdle(registered.gitDir);
      } catch (cause) {
        return this.archiveCleanupBlock(cause, snapshotSha256);
      }
    } else {
      const sourceRef = await readCleanupSourceRef(this.runner, repository.root);
      if (!sourceRef) return { target: "blocked", reason: "integration_untrusted", snapshot_sha256: snapshotSha256 };
      source = { source_ref: sourceRef, source_head: repository.head };
    }
    const finalState = await this.loadReadOnlyState();
    const finalMapping = finalState.worktrees[history.worktree_ref];
    if (!finalMapping || JSON.stringify(finalMapping) !== JSON.stringify(mapping)) {
      return { target: "blocked", reason: "mapping_changed", snapshot_sha256: snapshotSha256 };
    }
    await this.assertUniqueCleanupMapping(finalState, finalMapping, root, history.worktree_ref);
    return {
      target: "matched",
      snapshot_sha256: snapshotSha256,
      ...source,
      worktree_head: inspection.inspection.head_sha,
    };
  }

  private archiveCleanupBlock(cause: unknown, snapshotSha256: string): ReleasedCleanupStatus {
    if (!(cause instanceof ControlError) ||
      !["WORKTREE_UNPUSHED", "WORKTREE_CLEANUP_NOT_ALLOWED", "WORKTREE_DIRTY"].includes(cause.code)) throw cause;
    const reason = cause.details?.reason ?? (cause.code === "WORKTREE_DIRTY" ? "worktree_dirty" : undefined);
    if (typeof reason !== "string") throw cause;
    const paths = cause.details?.dirty_files;
    const dirtyFiles = reason === "handoff_residue" && Array.isArray(paths)
      ? paths.filter((path): path is string => ArchiveResiduePathSchema.safeParse(path).success).slice(0, MAX_ARCHIVE_RESIDUE_PATHS)
      : undefined;
    return {
      target: "blocked", reason, snapshot_sha256: snapshotSha256,
      ...(dirtyFiles?.length ? { dirty_files: dirtyFiles } : {}),
    };
  }

  async inspect(claim: WorktreeClaim): Promise<WorktreeInspection> {
    return (await this.inspectClaimFull(claim)).inspection;
  }

  async claimsMappedToCheckout(
    claims: readonly ActiveClaim[],
    repositoryPath: string,
    repositorySlug: string,
  ): Promise<ReadonlySet<string>> {
    const repository = await this.repositoryInfo(repositoryPath);
    const state = await this.loadReadOnlyState();
    const matched = new Set<string>();
    let root: string | undefined;

    for (const rawClaim of claims) {
      const parsed = ActiveClaimSchema.safeParse(rawClaim);
      if (!parsed.success) {
        throw new ControlError("INVALID_CLAIM", "Current-context lookup received an invalid active Claim");
      }
      const claim = parsed.data;
      validateClaim(claim);
      if (claim.host !== this.config.buildHost) continue;

      const mapping = state.worktrees[claim.worktree_ref];
      if (!mapping) {
        // One unmapped Claim blocks the whole lookup, so the operator must learn
        // which one it is. The CLI re-validates these six coordinates.
        throw new ControlError("WORKTREE_NOT_MAPPED", "Active Claim has no host-local worktree mapping", {
          worktree_ref: claim.worktree_ref,
          conflicting_claim: {
            task_id: claim.task_id,
            claim_id: claim.claim_id,
            host: claim.host,
            branch: claim.branch,
            worktree_ref: claim.worktree_ref,
            started_at: claim.started_at,
          },
        });
      }
      root ??= await this.readOnlyWorktreeRoot();
      const mappedRepository = await this.repositoryInfo(mapping.repository_path);
      if (
        mapping.repository_path !== mappedRepository.root ||
        mapping.repository_identity !== mappedRepository.identity
      ) {
        throw new ControlError(
          "WORKTREE_REPOSITORY_MISMATCH",
          "Stored repository root does not match its physical Git identity",
          { worktree_ref: claim.worktree_ref },
        );
      }
      this.assertExactGeneration(mapping, claim, mappedRepository.identity, root, "active");
      let mappedRepositorySlug: string;
      try {
        mappedRepositorySlug = await githubSlugFromCheckout(this.runner, mapping.repository_path);
      } catch {
        throw new ControlError(
          "WORKTREE_REPOSITORY_MISMATCH",
          "Mapped repository does not have one canonical GitHub origin",
          { worktree_ref: claim.worktree_ref },
        );
      }
      if (mappedRepositorySlug.toLowerCase() !== repositorySlug.toLowerCase()) {
        throw new ControlError(
          "WORKTREE_REPOSITORY_MISMATCH",
          "Mapped repository origin disagrees with the pinned Repository",
          { worktree_ref: claim.worktree_ref },
        );
      }
      await this.verifyWorktree(mapping.path, claim.branch, mappedRepository.identity, root);
      if (await realpath(mapping.path) === repository.root) matched.add(claim.claim_id);
    }

    return matched;
  }

  private async inspectClaimFull(claim: WorktreeClaim): Promise<FullWorktreeInspection> {
    validateClaim(claim);
    this.assertLocalHost(claim);
    const state = await this.loadState();
    const root = await this.worktreeRoot();
    const mapping = state.worktrees[claim.worktree_ref];
    if (!mapping) {
      throw new ControlError("WORKTREE_NOT_MAPPED", "Claim has no host-local worktree mapping", {
        task_id: claim.task_id,
        claim_id: claim.claim_id,
        worktree_ref: claim.worktree_ref,
      });
    }
    if (mapping.lifecycle === "pending-create") {
      throw new ControlError("WORKTREE_CREATE_PENDING", "Worktree creation requires recovery before inspection", { worktree_ref: claim.worktree_ref });
    }
    if (mapping.lifecycle === "pending-remove") {
      throw new ControlError("WORKTREE_REMOVE_PENDING", "Worktree removal requires recovery before inspection", { worktree_ref: claim.worktree_ref });
    }
    if (mapping.lifecycle === "removed") {
      throw new ControlError("WORKTREE_REMOVED", "Worktree has a durable removal tombstone", { worktree_ref: claim.worktree_ref });
    }
    const repository = await this.repositoryForMappedWorktree(mapping);
    this.assertExactGeneration(mapping, claim, repository.identity, root, "active");
    return this.inspectMappedFull(mapping, claim, root, repository.root);
  }

  async assertTakeoverEligible(previous: ActiveClaim): Promise<void> {
    const parsed = ActiveClaimSchema.safeParse(previous);
    if (!parsed.success) {
      throw new ControlError("INVALID_CLAIM", "Takeover predecessor is not a canonical active Claim");
    }
    validateClaim(parsed.data);
    this.assertLocalHost(parsed.data);
    const state = await this.loadState();
    const root = await this.worktreeRoot();
    const mapping = await this.uniqueTakeoverMapping(state, parsed.data, root);
    const repository = await this.repositoryInfo(mapping.repository_path);
    this.assertTakeoverMapping(mapping, parsed.data, repository, root, "active");
    await this.verifyWorktree(mapping.path, parsed.data.branch, repository.identity, root);
  }

  /** `mapped: false` means this host holds neither a record nor a checkout for the Claim. */
  async assertForceEndEligible(previous: ActiveClaim): Promise<{ mapped: boolean }> {
    validateClaim(previous);
    this.assertLocalHost(previous);
    const state = await this.loadState();
    if (!state.worktrees[previous.worktree_ref]) {
      await this.assertUnmappedForceEnd(state, previous);
      return { mapped: false };
    }
    const status = await this.recoveryStatus(previous);
    if (status.lifecycle === "active") return { mapped: true };
    if (status.lifecycle === "pending-create") {
      throw new ControlError("WORKTREE_CREATE_PENDING", "Worktree creation must be reconciled before force-end");
    }
    if (status.lifecycle === "pending-remove") {
      throw new ControlError("WORKTREE_REMOVE_PENDING", "Worktree removal must be reconciled before force-end");
    }
    throw new ControlError("WORKTREE_REMOVED", "Removed worktree generation cannot be force-ended");
  }

  private async assertUnmappedForceEnd(state: WorktreeState, claim: ActiveClaim): Promise<void> {
    for (const [ref, mapping] of Object.entries(state.worktrees)) {
      if (mapping.task_id === claim.task_id && mapping.lifecycle !== "removed") {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Task keeps a worktree record under another ref", {
          reason: "mapping_duplicate",
          worktree_ref: ref,
        });
      }
    }
    const root = await this.worktreeRoot();
    if (await this.mappedWorktreeExists(this.worktreePath(root, claim.worktree_ref), root)) {
      throw new ControlError("WORKTREE_NOT_MAPPED", "An unrecorded checkout still occupies the Claim worktree ref", {
        reason: "unmapped_checkout_present",
        worktree_ref: claim.worktree_ref,
      });
    }
  }

  async rebindTakeover(previous: ClaimHistory, successor: ActiveClaim): Promise<WorktreeTakeoverRebindResult> {
    const predecessorResult = ClaimHistorySchema.safeParse(previous);
    if (!predecessorResult.success || predecessorResult.data.status !== "taken-over") {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Takeover rebind requires canonical taken-over history");
    }
    const successorResult = ActiveClaimSchema.safeParse(successor);
    if (!successorResult.success) {
      throw new ControlError("INVALID_CLAIM", "Takeover successor is not a canonical active Claim");
    }
    if (!predecessorResult.data.task_alias) {
      throw new ControlError("WORKTREE_MAPPING_MISMATCH", "Takeover predecessor lacks its canonical Task alias");
    }
    const predecessor = {
      ...predecessorResult.data,
      task_alias: predecessorResult.data.task_alias,
    };
    const next = successorResult.data;
    validateClaim(predecessor);
    validateClaim(next);
    this.assertLocalHost(predecessor);
    this.assertLocalHost(next);
    if (predecessor.claim_id === next.claim_id || predecessor.successor_claim_id !== next.claim_id) {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Takeover history does not directly identify the successor", {
        worktree_ref: predecessor.worktree_ref,
      });
    }
    this.assertTakeoverCoordinatesMatch(predecessor, next);

    const state = await this.loadState();
    const root = await this.worktreeRoot();
    const mapping = await this.uniqueTakeoverMapping(state, predecessor, root);
    const repository = await this.repositoryInfo(mapping.repository_path);
    const alreadyBound = mapping.claim_id === next.claim_id && mapping.session_id === next.session_id;
    if (alreadyBound) {
      this.assertTakeoverMapping(mapping, next, repository, root, "active");
      await this.verifyWorktree(mapping.path, next.branch, repository.identity, root);
      return { changed: false };
    }
    this.assertTakeoverMapping(mapping, predecessor, repository, root, "active");
    await this.verifyWorktree(mapping.path, predecessor.branch, repository.identity, root);
    mapping.claim_id = next.claim_id;
    mapping.session_id = next.session_id;
    await this.saveState(state);

    const verifiedState = await this.loadState();
    const verified = await this.uniqueTakeoverMapping(verifiedState, next, root);
    const verifiedRepository = await this.repositoryInfo(verified.repository_path);
    this.assertTakeoverMapping(verified, next, verifiedRepository, root, "active");
    await this.verifyWorktree(verified.path, next.branch, verifiedRepository.identity, root);
    return { changed: true };
  }

  /**
   * Converts one exact, Registry-proven orphan mapping into a durable removed
   * tombstone. Registry authority is checked by TaskService before this host-
   * local method is entered; this method intentionally has no Claim port.
   */
  async repairOrphanedMapping(input: WorktreeMappingRepairInput): Promise<WorktreeMappingRepairResult> {
    if (
      !canonicalTaskId.test(input.task_id) ||
      !canonicalProjectId.test(input.project_id) ||
      !canonicalRepositoryId.test(input.repo_id) ||
      !canonicalClaimId.test(input.claim_id) ||
      !logicalRef.test(input.worktree_ref) ||
      !input.branch.trim()
    ) {
      throw new ControlError("INVALID_RECOVERY_ACTION", "Mapping repair requires canonical coordinates");
    }
    const suffix = taskSuffix(input.task_id);
    if (
      input.branch !== `task/${input.worktree_ref.slice("wt-".length)}` ||
      !input.worktree_ref.startsWith(`wt-${suffix}-`)
    ) {
      throw new ControlError("WORKTREE_PLAN_MISMATCH", "Mapping repair coordinates do not match the Task plan", {
        task_id: input.task_id,
        worktree_ref: input.worktree_ref,
      });
    }

    const state = await this.loadState();
    const root = await this.worktreeRoot();
    const mapping = state.worktrees[input.worktree_ref];
    if (!mapping) {
      throw new ControlError("WORKTREE_NOT_MAPPED", "Mapping repair target does not exist", {
        worktree_ref: input.worktree_ref,
      });
    }
    this.assertRepairCoordinates(mapping, input, root);
    if (mapping.lifecycle !== "active" && mapping.lifecycle !== "removed") {
      throw this.repairUnsafe("repair_lifecycle_uncertain", input.worktree_ref);
    }
    const repository = await this.repositoryInfo(mapping.repository_path);
    if (
      mapping.repository_path !== repository.root ||
      mapping.repository_identity !== repository.identity
    ) {
      throw new ControlError("WORKTREE_REPOSITORY_MISMATCH", "Mapping repair repository identity changed", {
        worktree_ref: input.worktree_ref,
      });
    }
    await this.assertRepairCheckoutAbsent(mapping, root, input.worktree_ref);
    if (mapping.lifecycle === "removed") {
      return {
        kind: "repair-mapping",
        claim_id: input.claim_id,
        worktree_ref: input.worktree_ref,
        lifecycle: "removed",
        changed: false,
      };
    }

    const snapshot = JSON.stringify(mapping);
    await this.stateHooks.beforeRepairCompareAndSwap?.();
    const currentState = await this.loadState();
    const current = currentState.worktrees[input.worktree_ref];
    if (!current || JSON.stringify(current) !== snapshot) {
      throw this.repairUnsafe("repair_state_changed", input.worktree_ref);
    }
    this.assertRepairCoordinates(current, input, root);
    await this.assertRepairCheckoutAbsent(current, root, input.worktree_ref);
    current.lifecycle = "removed";
    await this.saveState(currentState);
    return {
      kind: "repair-mapping",
      claim_id: input.claim_id,
      worktree_ref: input.worktree_ref,
      lifecycle: "removed",
      changed: true,
    };
  }

  async removeIfSafe(claim: WorktreeClaim): Promise<WorktreeRemovalResult> {
    validateClaim(claim);
    this.assertLocalHost(claim);
    const firstState = await this.loadState();
    const root = await this.worktreeRoot();
    if (firstState.worktrees[claim.worktree_ref]?.lifecycle === "pending-remove") {
      return this.resumePendingRemove(claim, root, true);
    }

    const { inspection, status_entries } = await this.inspectClaimFull(claim);
    if (removalBlockingEntries(status_entries).length > 0) {
      throw new ControlError("WORKTREE_DIRTY", "Refusing to remove a dirty worktree", {
        worktree_ref: inspection.worktree_ref,
        dirty_files: inspection.dirty_files,
      });
    }
    if (inspection.ahead > 0 && !await this.isIntegrated(inspection.repository_path, inspection.head_sha)) {
      throw new ControlError("WORKTREE_UNPUSHED", "Refusing to remove a worktree with unintegrated commits", {
        worktree_ref: inspection.worktree_ref,
        ahead: inspection.ahead,
      });
    }

    const state = await this.loadState();
    const mapping = state.worktrees[claim.worktree_ref];
    if (!mapping) throw new ControlError("WORKTREE_NOT_MAPPED", "Claim has no host-local worktree mapping", { worktree_ref: claim.worktree_ref });
    const repository = await this.repositoryForMappedWorktree(mapping);
    this.assertExactGeneration(mapping, claim, repository.identity, root, "active");
    mapping.repository_path = repository.root;
    mapping.lifecycle = "pending-remove";
    // Persist the destructive intent before invoking Git.
    await this.saveState(state);

    return this.resumePendingRemove(claim, root, false);
  }

  /**
   * Gives recovery callers a durable lifecycle plus only logical coordinates.
   * It deliberately validates Claim ownership before exposing a prior
   * generation's host-local record.
   */
  async recoveryStatus(claim: WorktreeClaim): Promise<WorktreeRecoveryStatus> {
    validateClaim(claim);
    this.assertLocalHost(claim);
    const state = await this.loadState();
    const root = await this.worktreeRoot();
    const mapping = state.worktrees[claim.worktree_ref];
    if (!mapping) {
      throw new ControlError("WORKTREE_NOT_MAPPED", "Claim has no host-local worktree mapping", {
        worktree_ref: claim.worktree_ref,
      });
    }
    if (mapping.claim_id !== claim.claim_id) {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Worktree recovery belongs to a different Claim generation", {
        worktree_ref: claim.worktree_ref,
      });
    }
    this.assertCoordinates(mapping, claim, mapping.repository_identity, root);
    return {
      worktree_ref: claim.worktree_ref,
      claim_id: claim.claim_id,
      lifecycle: mapping.lifecycle,
      path_exists: await this.mappedWorktreeExists(mapping.path, root),
    };
  }

  private created(mapping: WorktreeMapping, reused: boolean): WorktreeCreateResult {
    return { path: mapping.path, branch: mapping.branch, worktree_ref: this.refFor(mapping), reused };
  }

  private refFor(mapping: WorktreeMapping): string {
    const ref = mapping.path.split(sep).at(-1) ?? "";
    if (!logicalRef.test(ref)) throw new ControlError("INVALID_WORKTREE_STATE", "Worktree mapping path has no logical ref", { path: mapping.path });
    return ref;
  }

  private pendingCreateMapping(claim: WorktreeClaim, repository: RepositoryInfo, root: string): WorktreeMapping {
    return {
      task_id: claim.task_id,
      project_id: claim.project_id,
      repo_id: claim.repo_id,
      claim_id: claim.claim_id,
      session_id: claim.session_id,
      host: claim.host,
      branch: claim.branch,
      repository_path: repository.root,
      repository_identity: repository.identity,
      path: this.worktreePath(root, claim.worktree_ref),
      base_sha: repository.head,
      lifecycle: "pending-create",
    };
  }

  private adoptClaim(mapping: WorktreeMapping, claim: WorktreeClaim, repository: RepositoryInfo): void {
    mapping.claim_id = claim.claim_id;
    mapping.session_id = claim.session_id;
    mapping.repository_path = repository.root;
    mapping.base_sha = mapping.base_sha || repository.head;
  }

  /**
   * Resumes a durable destructive intent.  The state is re-read from disk so
   * a stale caller can never remove a successor generation.  If Git already
   * removed the path but persisting the tombstone failed, the same routine
   * merely finalizes that tombstone on retry.
   */
  private async resumePendingRemove(
    claim: WorktreeClaim,
    root: string,
    recovered: boolean,
  ): Promise<WorktreeRemovalResult> {
    const state = await this.loadState();
    const mapping = state.worktrees[claim.worktree_ref];
    if (!mapping) {
      throw new ControlError("WORKTREE_NOT_MAPPED", "Pending removal state disappeared", { worktree_ref: claim.worktree_ref });
    }
    // Validate the logical generation before even finalizing an already absent
    // path.  That needs no repository I/O and lets a durable tombstone recover
    // after a host cleanup has already removed the checkout.
    if (mapping.claim_id !== claim.claim_id) {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Pending worktree removal belongs to a different Claim generation", {
        worktree_ref: claim.worktree_ref,
      });
    }
    this.assertCoordinates(mapping, claim, mapping.repository_identity, root);
    if (mapping.lifecycle !== "pending-remove") {
      throw new ControlError("WORKTREE_LIFECYCLE_MISMATCH", "Worktree state changed during lifecycle operation", {
        worktree_ref: claim.worktree_ref,
        expected_lifecycle: "pending-remove",
        actual_lifecycle: mapping.lifecycle,
      });
    }

    if (mapping.handoff_archive) throw this.handoffCleanupSnapshotChanged();
    if (!await this.mappedWorktreeExists(mapping.path, root)) {
      mapping.lifecycle = "removed";
      // A failed final save deliberately retains the pending-remove tombstone.
      await this.saveState(state);
      return { removed: true, recovered, lifecycle: "removed" };
    }

    const repository = await this.repositoryForMappedWorktree(mapping);
    this.assertExactGeneration(mapping, claim, repository.identity, root, "pending-remove");
    mapping.repository_path = repository.root;

    // This is deliberately after the durable intent write and immediately
    // before `git worktree remove`: dirty/ahead state can change meanwhile.
    const { inspection: current, status_entries } = await this.inspectMappedFull(mapping, claim, root, repository.root);
    if (removalBlockingEntries(status_entries).length > 0) {
      throw new ControlError("WORKTREE_DIRTY", "Refusing to remove a newly dirty worktree", {
        worktree_ref: current.worktree_ref,
        dirty_files: current.dirty_files,
      });
    }
    if (current.ahead > 0 && !await this.isIntegrated(current.repository_path, current.head_sha)) {
      throw new ControlError("WORKTREE_UNPUSHED", "Refusing to remove a worktree with newly unintegrated commits", {
        worktree_ref: current.worktree_ref,
        ahead: current.ahead,
      });
    }

    if (status_entries.includes(EXPECTED_LOCAL_HANDOFF_ENTRY)) {
      await this.dropLocalHandoffCopy(current);
      await this.removeLocalHandoffDirectory(current);
    }
    await this.git(["-C", mapping.repository_path, "worktree", "remove", current.path]);
    mapping.lifecycle = "removed";
    // A failed final save leaves the recoverable pending-remove tombstone.
    await this.saveState(state);
    return { removed: true, recovered, lifecycle: "removed" };
  }

  private async checkHandoffResidue(
    current: Pick<WorktreeInspection, "path" | "worktree_ref">, content: string | undefined,
  ): Promise<void> {
    const entries = await this.worktreeStatusEntries(current.path, true);
    const blocking = entries.filter((entry) => !entry.startsWith("!! ") &&
      !(content !== undefined && entry === EXPECTED_LOCAL_HANDOFF_ENTRY));
    if (blocking.length > 0) {
      throw new ControlError("WORKTREE_DIRTY", "Refusing to archive a worktree with tracked changes or untracked files", {
        worktree_ref: current.worktree_ref,
        dirty_files: blocking.map((line) => line.slice(3)),
      });
    }
    await this.assertHandoffFileTypes(current);
    if (content !== undefined &&
      (entries.includes(EXPECTED_LOCAL_HANDOFF_ENTRY) || entries.includes(IGNORED_LOCAL_HANDOFF_ENTRY))) {
      await this.checkHandoffCopy(current.path, content);
    }
  }

  private async assertHandoffFileTypes(current: Pick<WorktreeInspection, "path" | "worktree_ref">): Promise<void> {
    const blocked: string[] = [];
    const unsafe = () => new ControlError("WORKTREE_DIRTY", "Cannot prove the worktree contains only supported file types", {
      worktree_ref: current.worktree_ref,
      reason: "handoff_residue",
      dirty_files: blocked,
    });
    const scan = async (path: string, relativeDirectory: string): Promise<void> => {
      const dir = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      try {
        const anchor = "/proc/self/fd/" + dir.fd;
        for (const entry of await readdir(anchor, { withFileTypes: true })) {
          const relativePath = join(relativeDirectory, entry.name);
          if (entry.isDirectory()) {
            await scan(join(anchor, entry.name), relativePath);
          } else if (!entry.isFile() && !entry.isSymbolicLink()) {
            // Git status omits entries such as FIFOs and sockets, even with --ignored.
            blocked.push(relativePath);
          }
          if (blocked.length >= MAX_ARCHIVE_RESIDUE_PATHS) break;
        }
      } finally {
        await dir.close();
      }
    };
    try {
      await scan(current.path, "");
    } catch {
      throw unsafe();
    }
    if (blocked.length > 0) throw unsafe();
  }

  private async dropLocalHandoffCopy(current: WorktreeInspection): Promise<void> {
    const localHandoffDirectory = join(current.path, LOCAL_HANDOFF_DIRECTORY);
    const localHandoffPath = join(current.path, LOCAL_HANDOFF_RELATIVE_PATH);
    const directoryInfo = await lstat(localHandoffDirectory).catch(() => null);
    const fileInfo = await lstat(localHandoffPath).catch(() => null);
    if (!directoryInfo?.isDirectory() || !fileInfo?.isFile()) {
      // Reuses WORKTREE_DIRTY because the outcome is the same fail-stop, but
      // the reason distinguishes it: the worktree is not dirty with operator
      // work, the artifact this tolerance exists for is not what it claimed.
      throw new ControlError("WORKTREE_DIRTY", "Refusing to remove a worktree whose handoff copy is not a plain file", {
        worktree_ref: current.worktree_ref,
        dirty_files: current.dirty_files,
        reason: "handoff_copy_not_plain_file",
      });
    }
    await unlink(localHandoffPath).catch((cause) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        // The errno is the whole diagnosis here — a permission problem and a
        // path that turned into something else need different responses.
        throw new ControlError("WORKTREE_CLEANUP_FAILED", "Failed to drop the local handoff copy before removal", {
          worktree_ref: current.worktree_ref,
          errno: code ?? "unknown",
        });
      }
    });
  }

  private async removeLocalHandoffDirectory(current: WorktreeInspection): Promise<void> {
    // Git still checks the rest of the worktree before ordinary removal.
    await rmdir(join(current.path, LOCAL_HANDOFF_DIRECTORY)).catch((cause) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") {
        throw new ControlError("WORKTREE_CLEANUP_FAILED", "Failed to drop the local handoff directory before removal", {
          worktree_ref: current.worktree_ref,
          errno: code ?? "unknown",
        });
      }
    });
  }

  private handoffCleanupSnapshotChanged(): ControlError {
    return new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Handoff cleanup snapshot changed", {
      reason: "snapshot_changed",
    });
  }

  private async assertForceEndedArchiveReady(
    mapping: WorktreeMapping, path: string, head: string, worktreeRef: string,
  ): Promise<void> {
    const repository = await this.repositoryForMappedWorktree(mapping, { checkoutPath: path });
    if (repository.identity !== mapping.repository_identity) throw this.handoffCleanupSnapshotChanged();
    await this.assertHandoffIntegration({
      path, repository_path: repository.root, branch: mapping.branch, head_sha: head,
    }, head);
    await this.checkHandoffResidue({ path, worktree_ref: worktreeRef }, undefined);
  }

  private async assertHandoffIntegration(
    current: Pick<WorktreeInspection, "path" | "repository_path" | "branch" | "head_sha">, releasedHead: string,
  ): Promise<HandoffIntegrationPoint> {
    if (!canonicalGitObjectId.test(releasedHead) || current.head_sha !== releasedHead) {
      throw this.handoffCleanupSnapshotChanged();
    }
    const source = current.repository_path;
    const readSource = async (): Promise<HandoffIntegrationPoint> => ({
      source_ref: (await this.git(["-C", source, "rev-parse", "--symbolic-full-name", "HEAD"])).stdout.trim(),
      source_head: (await this.git(["-C", source, "rev-parse", "HEAD"])).stdout.trim(),
    });
    const point = await readSource();
    const integrated = source !== current.path && point.source_ref.startsWith("refs/heads/") &&
      point.source_ref !== `refs/heads/${current.branch}` && canonicalGitObjectId.test(point.source_head) &&
      parseCount((await this.git(["-C", source, "rev-list", "--count", `${point.source_head}..${releasedHead}`])).stdout.trim(), "INVALID_GIT_STATE") === 0;
    if (!integrated) {
      throw new ControlError("WORKTREE_UNPUSHED", "Released Handoff is not integrated into the attached source checkout", {
        reason: "integration_untrusted",
      });
    }
    const checked = await readSource();
    if (checked.source_ref !== point.source_ref || checked.source_head !== point.source_head) {
      throw this.handoffCleanupSnapshotChanged();
    }
    return point;
  }

  private async checkHandoffCopy(worktreePath: string, content: string): Promise<void> {
    const directoryPath = join(worktreePath, LOCAL_HANDOFF_DIRECTORY);
    const unsafeCopy = () => new ControlError("WORKTREE_DIRTY", "Refusing a Handoff copy that is not a plain file", {
      reason: "handoff_copy_not_plain_file",
    });
    const changedCopy = () => new ControlError("WORKTREE_DIRTY", "The local Handoff copy differs from committed evidence", {
      reason: "handoff_copy_mismatch",
    });
    const directory = await open(directoryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
      .catch(() => { throw unsafeCopy(); });
    try {
      const anchoredPath = join(`/proc/self/fd/${directory.fd}`, basename(LOCAL_HANDOFF_RELATIVE_PATH));
      const file = await open(anchoredPath, stateReadFlags).catch(() => { throw unsafeCopy(); });
      try {
        const before = await file.stat();
        if (!before.isFile()) throw unsafeCopy();
        const expected = Buffer.from(content, "utf8");
        if (before.size !== expected.length || expected.length > MAX_HANDOFF_BYTES) throw changedCopy();
        const observed = Buffer.alloc(MAX_HANDOFF_BYTES + 1);
        const { bytesRead } = await file.read(observed, 0, observed.length, 0);
        if (!expected.equals(observed.subarray(0, bytesRead))) throw changedCopy();
        const current = await lstat(anchoredPath).catch(() => { throw changedCopy(); });
        const directoryInfo = await directory.stat();
        const currentDirectory = await lstat(directoryPath).catch(() => { throw changedCopy(); });
        if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino ||
          current.size !== before.size || current.ctimeMs !== before.ctimeMs ||
          !currentDirectory.isDirectory() || currentDirectory.dev !== directoryInfo.dev ||
          currentDirectory.ino !== directoryInfo.ino) throw changedCopy();
      } finally {
        await file.close();
      }
    } finally {
      await directory.close();
    }
  }

  private assertLocalHost(claim: WorktreeClaim): void {
    if (claim.host !== this.config.buildHost) {
      throw new ControlError("HOST_MISMATCH", "Worktree operations are allowed only on the Claim host", {
        claim_host: claim.host,
        build_host: this.config.buildHost,
      });
    }
  }

  private async repositoryInfo(repositoryPath: string): Promise<RepositoryInfo> {
    if (!isAbsolute(repositoryPath)) {
      throw new ControlError("INVALID_REPOSITORY_PATH", "Repository path must be absolute", { repository_path: repositoryPath });
    }
    const root = (await this.git(["-C", repositoryPath, "rev-parse", "--show-toplevel"])).stdout.trim();
    if (!isAbsolute(root)) throw new ControlError("INVALID_REPOSITORY_PATH", "Git returned a non-absolute repository root", { root });
    const resolvedRoot = await realpath(root);
    const commonDirectory = (await this.git(["-C", resolvedRoot, "rev-parse", "--git-common-dir"])).stdout.trim();
    const identity = await realpath(isAbsolute(commonDirectory) ? commonDirectory : resolve(resolvedRoot, commonDirectory));
    const head = (await this.git(["-C", resolvedRoot, "rev-parse", "HEAD"])).stdout.trim();
    if (!head) throw new ControlError("INVALID_GIT_STATE", "Repository HEAD is empty", { repository_path: resolvedRoot });
    return { root: resolvedRoot, identity, head };
  }

  private async branchExists(repositoryPath: string, branch: string): Promise<boolean> {
    const output = (await this.git([
      "-C",
      repositoryPath,
      "for-each-ref",
      "--format=%(refname)",
      `refs/heads/${branch}`,
    ])).stdout.trim();
    return output === `refs/heads/${branch}`;
  }

  private async worktreeStatusEntries(path: string, includeIgnored = false): Promise<string[]> {
    const status = await this.git([
      "-C", path, "status", "--porcelain", "--untracked-files=all",
      ...(includeIgnored ? ["--ignored=traditional"] : []),
    ]);
    return status.stdout.split("\n").filter(Boolean);
  }

  private async inspectMappedFull(
    mapping: WorktreeMapping,
    claim: WorktreeClaim,
    root: string,
    repositoryPath: string,
  ): Promise<FullWorktreeInspection> {
    await this.verifyWorktree(mapping.path, claim.branch, mapping.repository_identity, root);
    // Enumerate untracked files rather than collapsing a new `.ai/` directory;
    // retry evidence permits exactly `.ai/handoff.md`, never an opaque folder.
    const statusEntries = await this.worktreeStatusEntries(mapping.path);
    const dirtyFiles = statusEntries.map((line) => line.slice(3));
    const head = (await this.git(["-C", mapping.path, "rev-parse", "HEAD"])).stdout.trim();
    const configuredUpstream = (await this.git([
      "-C",
      mapping.path,
      "for-each-ref",
      "--format=%(upstream)",
      `refs/heads/${claim.branch}`,
    ])).stdout.trim();
    const existingUpstream = configuredUpstream
      ? (await this.git([
          "-C",
          mapping.path,
          "for-each-ref",
          "--format=%(refname)",
          configuredUpstream,
        ])).stdout.trim()
      : "";
    const counts = existingUpstream === configuredUpstream && existingUpstream !== ""
      ? parseAheadBehind((await this.git(["-C", mapping.path, "rev-list", "--left-right", "--count", `${existingUpstream}...HEAD`])).stdout)
      : { behind: 0, ahead: parseCount((await this.git(["-C", mapping.path, "rev-list", "--count", `${mapping.base_sha}..HEAD`])).stdout, "INVALID_GIT_STATE") };
    return {
      inspection: {
        path: mapping.path,
        repository_path: repositoryPath,
        branch: claim.branch,
        worktree_ref: claim.worktree_ref,
        head_sha: head,
        dirty: dirtyFiles.length > 0,
        dirty_files: dirtyFiles,
        ahead: counts.ahead,
        behind: counts.behind,
      },
      status_entries: statusEntries,
    };
  }

  /**
   * Recover Git's primary worktree when the recorded source is absent or an
   * archive has yet to record its intent and the source is the Task checkout.
   * The primary must share the mapped worktree's physical Git common directory.
   */
  private async repositoryForMappedWorktree(
    mapping: WorktreeMapping,
    { checkoutPath = mapping.path, forArchive = false }: {
      checkoutPath?: string;
      forArchive?: boolean;
    } = {},
  ): Promise<RepositoryInfo> {
    const source = await lstat(mapping.repository_path).catch((cause) => {
      if (isNotFound(cause)) return undefined;
      throw cause;
    });
    if (source) {
      const repository = await this.repositoryInfo(mapping.repository_path);
      if (!forArchive || mapping.lifecycle !== "active" || repository.root !== checkoutPath) return repository;
    }

    const listed = await this.git(["-C", checkoutPath, "worktree", "list", "--porcelain", "-z"]);
    const primaryEntry = listed.stdout
      .split("\0")
      .find((entry) => entry.startsWith("worktree "));
    const primaryPath = primaryEntry?.slice("worktree ".length);
    if (!primaryPath || !isAbsolute(primaryPath)) {
      throw new ControlError(
        "WORKTREE_REPOSITORY_MISMATCH",
        "Git did not report a primary worktree for source checkout recovery",
      );
    }
    const repository = await this.repositoryInfo(primaryPath);
    if (repository.identity !== mapping.repository_identity || repository.root === checkoutPath) {
      throw new ControlError(
        "WORKTREE_REPOSITORY_MISMATCH",
        "Recovered primary worktree does not match the stored repository identity",
      );
    }
    return repository;
  }

  private async verifyWorktree(path: string, branch: string, repositoryIdentity: string, root: string): Promise<void> {
    await this.assertMappedPath(path, root);
    const currentBranch = (await this.git(["-C", path, "branch", "--show-current"])).stdout.trim();
    if (currentBranch !== branch) {
      throw new ControlError("WORKTREE_BRANCH_MISMATCH", "Mapped worktree is on a different branch", {
        path,
        expected_branch: branch,
        actual_branch: currentBranch,
      });
    }
    const commonDirectory = (await this.git(["-C", path, "rev-parse", "--git-common-dir"])).stdout.trim();
    const actualIdentity = await realpath(isAbsolute(commonDirectory) ? commonDirectory : resolve(path, commonDirectory));
    if (actualIdentity !== repositoryIdentity) {
      throw new ControlError("WORKTREE_REPOSITORY_MISMATCH", "Mapped worktree belongs to a different repository", {
        path,
        expected_repository_identity: repositoryIdentity,
        actual_repository_identity: actualIdentity,
      });
    }
  }

  private assertCoordinates(mapping: WorktreeMapping, claim: WorktreeClaim, repositoryIdentity: string, root: string): void {
    const expectedPath = this.worktreePath(root, claim.worktree_ref);
    if (
      mapping.task_id !== claim.task_id ||
      mapping.project_id !== claim.project_id ||
      mapping.repo_id !== claim.repo_id ||
      mapping.host !== claim.host ||
      mapping.branch !== claim.branch ||
      mapping.repository_identity !== repositoryIdentity ||
      mapping.path !== expectedPath
    ) {
      throw new ControlError("WORKTREE_MAPPING_MISMATCH", "Host-local worktree mapping does not match the active Claim", {
        task_id: claim.task_id,
        claim_id: claim.claim_id,
        worktree_ref: claim.worktree_ref,
      });
    }
  }

  private assertTakeoverCoordinatesMatch(previous: ClaimHistory, successor: ActiveClaim): void {
    if (
      previous.task_id !== successor.task_id ||
      previous.task_alias !== successor.task_alias ||
      previous.project_id !== successor.project_id ||
      previous.repo_id !== successor.repo_id ||
      previous.host !== successor.host ||
      previous.branch !== successor.branch ||
      previous.worktree_ref !== successor.worktree_ref
    ) {
      throw new ControlError("WORKTREE_MAPPING_MISMATCH", "Takeover Claim records disagree on worktree coordinates", {
        worktree_ref: previous.worktree_ref,
      });
    }
  }

  private assertRepairCoordinates(
    mapping: WorktreeMapping,
    input: WorktreeMappingRepairInput,
    root: string,
  ): void {
    const expectedPath = this.worktreePath(root, input.worktree_ref);
    if (mapping.claim_id !== input.claim_id) {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Mapping repair targets another Claim generation", {
        worktree_ref: input.worktree_ref,
      });
    }
    if (
      mapping.task_id !== input.task_id ||
      mapping.project_id !== input.project_id ||
      mapping.repo_id !== input.repo_id ||
      mapping.host !== this.config.buildHost ||
      mapping.branch !== input.branch ||
      mapping.path !== expectedPath
    ) {
      throw new ControlError("WORKTREE_MAPPING_MISMATCH", "Mapping repair coordinates do not match", {
        worktree_ref: input.worktree_ref,
      });
    }
  }

  private repairUnsafe(reason: WorktreeMappingRepairUnsafeReason, worktreeRef: string): ControlError {
    return new ControlError("WORKTREE_MAPPING_REPAIR_UNSAFE", "Mapping repair cannot prove an orphan", {
      reason,
      worktree_ref: worktreeRef,
    });
  }

  private async assertRepairCheckoutAbsent(
    mapping: WorktreeMapping,
    root: string,
    worktreeRef: string,
  ): Promise<void> {
    try {
      if (await this.mappedWorktreeExists(mapping.path, root)) {
        throw this.repairUnsafe("repair_checkout_present", worktreeRef);
      }
    } catch (cause) {
      if (
        cause instanceof ControlError &&
        cause.code === "WORKTREE_MAPPING_REPAIR_UNSAFE"
      ) throw cause;
      throw this.repairUnsafe("repair_checkout_unsafe", worktreeRef);
    }
  }

  private async uniqueTakeoverMapping(state: WorktreeState, claim: WorktreeClaim, root: string): Promise<WorktreeMapping> {
    this.worktreePath(root, claim.worktree_ref);
    const direct = state.worktrees[claim.worktree_ref];
    if (!direct) {
      throw new ControlError("WORKTREE_NOT_MAPPED", "Takeover Claim has no host-local worktree mapping", {
        worktree_ref: claim.worktree_ref,
      });
    }
    const directPhysicalPath = await this.physicalMappingPath(direct, root, claim.worktree_ref);
    const directRepositoryIdentity = await this.physicalRepositoryIdentity(
      direct.repository_identity,
      claim.worktree_ref,
    );
    for (const [ref, mapping] of Object.entries(state.worktrees)) {
      if (ref === claim.worktree_ref) continue;
      if (mapping.lifecycle === "removed") {
        if (await this.mappedWorktreeExists(mapping.path, root)) {
          throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Removed worktree tombstone still has a checkout", {
            reason: "removed_checkout_present",
            worktree_ref: ref,
          });
        }
        continue;
      }
      if (
        mapping.task_id === claim.task_id ||
        resolve(mapping.path) === resolve(direct.path)
      ) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover worktree mapping is duplicated or aliased", {
          reason: "mapping_duplicate",
          worktree_ref: ref,
        });
      }
      const physicalPath = await this.physicalUnrelatedMappingPath(mapping, root, ref);
      if (physicalPath !== undefined && physicalPath === directPhysicalPath) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover worktree mapping is duplicated or aliased", {
          reason: "mapping_duplicate",
          worktree_ref: ref,
        });
      }
      // Repository identity is relevant only when the branch could collide.
      // A missing checkout on another branch is therefore provably unrelated
      // without consulting its potentially stale repository identity.
      if (mapping.branch === direct.branch) {
        const repositoryIdentity = await this.physicalRepositoryIdentity(mapping.repository_identity, ref);
        if (repositoryIdentity === directRepositoryIdentity) {
          throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover worktree mapping is duplicated or aliased", {
            reason: "mapping_duplicate",
            worktree_ref: ref,
          });
        }
      }
    }
    return direct;
  }

  private async assertUniqueCleanupMapping(
    state: WorktreeState,
    target: WorktreeMapping,
    root: string,
    targetRef: string,
  ): Promise<void> {
    const targetPath = await this.physicalMappingPath(target, root, targetRef);
    const targetRepository = await this.physicalRepositoryIdentity(target.repository_identity, targetRef);
    for (const [ref, mapping] of Object.entries(state.worktrees)) {
      if (ref === targetRef || mapping.lifecycle === "removed") continue;
      if (mapping.task_id === target.task_id || resolve(mapping.path) === resolve(target.path)) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Cleanup mapping is duplicated or aliased", {
          reason: "mapping_duplicate", worktree_ref: ref,
        });
      }
      const physicalPath = await this.physicalUnrelatedMappingPath(mapping, root, ref);
      if (physicalPath !== undefined && physicalPath === targetPath) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Cleanup mapping has a physical path alias", {
          reason: "mapping_duplicate", worktree_ref: ref,
        });
      }
      if (mapping.branch === target.branch &&
        await this.physicalRepositoryIdentity(mapping.repository_identity, ref) === targetRepository) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Cleanup mapping duplicates repository and branch", {
          reason: "mapping_duplicate", worktree_ref: ref,
        });
      }
    }
  }

  private async physicalRepositoryIdentity(identity: string, worktreeRef: string): Promise<string> {
    try {
      const entry = await lstat(identity);
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover repository identity is not a regular directory", {
          reason: "mapping_target_invalid",
          worktree_ref: worktreeRef,
        });
      }
      return await realpath(identity);
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover repository identity could not be resolved", {
        reason: "mapping_target_invalid",
        worktree_ref: worktreeRef,
      });
    }
  }

  private async physicalMappingPath(mapping: WorktreeMapping, root: string, worktreeRef: string): Promise<string> {
    const { path } = mapping;
    if (!isAbsolute(path) || !isWithin(root, path)) {
      throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover mapping contains an unsafe aliased path", {
        reason: "mapping_target_invalid",
        worktree_ref: worktreeRef,
      });
    }
    try {
      const entry = await lstat(path);
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover mapping path is not a regular directory", {
          reason: "mapping_target_invalid",
          worktree_ref: worktreeRef,
        });
      }
      const physical = await realpath(path);
      if (!isWithin(root, physical)) {
        throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover mapping resolves outside the configured root", {
          reason: "mapping_target_invalid",
          worktree_ref: worktreeRef,
        });
      }
      return physical;
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      if (isNotFound(cause) && mapping.lifecycle !== "active") return resolve(path);
      throw new ControlError("WORKTREE_MAPPING_AMBIGUOUS", "Takeover mapping physical path could not be resolved", {
        reason: "mapping_target_invalid",
        worktree_ref: worktreeRef,
      });
    }
  }

  private async physicalUnrelatedMappingPath(
    mapping: WorktreeMapping,
    root: string,
    worktreeRef: string,
  ): Promise<string | undefined> {
    const expectedPath = this.worktreePath(root, worktreeRef);
    try {
      return await this.physicalMappingPath(mapping, root, worktreeRef);
    } catch (cause) {
      if (
        cause instanceof ControlError &&
        cause.code === "WORKTREE_MAPPING_AMBIGUOUS" &&
        cause.details?.reason === "mapping_target_invalid" &&
        mapping.path === expectedPath
      ) {
        try {
          await lstat(mapping.path);
        } catch (pathCause) {
          if (isNotFound(pathCause)) return undefined;
        }
      }
      throw cause;
    }
  }

  private assertTakeoverMapping(
    mapping: WorktreeMapping,
    claim: WorktreeClaim,
    repository: RepositoryInfo,
    root: string,
    lifecycle: WorktreeLifecycle,
  ): void {
    if (mapping.claim_id !== claim.claim_id || mapping.session_id !== claim.session_id) {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Takeover worktree mapping belongs to another Claim generation", {
        worktree_ref: claim.worktree_ref,
      });
    }
    if (mapping.repository_path !== repository.root) {
      throw new ControlError("WORKTREE_REPOSITORY_MISMATCH", "Stored repository root does not match its resolved identity", {
        worktree_ref: claim.worktree_ref,
      });
    }
    this.assertCoordinates(mapping, claim, repository.identity, root);
    if (mapping.lifecycle !== lifecycle) {
      throw new ControlError("WORKTREE_LIFECYCLE_MISMATCH", "Takeover requires an active worktree lifecycle", {
        worktree_ref: claim.worktree_ref,
        expected_lifecycle: lifecycle,
        actual_lifecycle: mapping.lifecycle,
      });
    }
  }

  private assertExactGeneration(
    mapping: WorktreeMapping,
    claim: WorktreeClaim,
    repositoryIdentity: string,
    root: string,
    lifecycle: WorktreeLifecycle,
  ): void {
    if (mapping.claim_id !== claim.claim_id) {
      throw new ControlError("WORKTREE_CLAIM_MISMATCH", "Host-local worktree mapping belongs to a different Claim generation", {
        task_id: claim.task_id,
        expected_claim_id: claim.claim_id,
        actual_claim_id: mapping.claim_id,
        worktree_ref: claim.worktree_ref,
      });
    }
    this.assertCoordinates(mapping, claim, repositoryIdentity, root);
    if (mapping.lifecycle !== lifecycle) {
      throw new ControlError("WORKTREE_LIFECYCLE_MISMATCH", "Worktree state changed during lifecycle operation", {
        worktree_ref: claim.worktree_ref,
        expected_lifecycle: lifecycle,
        actual_lifecycle: mapping.lifecycle,
      });
    }
  }

  private async worktreeRoot(): Promise<string> {
    if (!isAbsolute(this.config.worktreeRoot)) {
      throw new ControlError("UNSAFE_WORKTREE_ROOT", "Worktree root must be absolute", { worktree_root: this.config.worktreeRoot });
    }
    await mkdir(this.config.worktreeRoot, { recursive: true, mode: 0o700 });
    const entry = await lstat(this.config.worktreeRoot);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new ControlError("UNSAFE_WORKTREE_ROOT", "Worktree root must be a non-symbolic directory", {
        worktree_root: this.config.worktreeRoot,
      });
    }
    await chmod(this.config.worktreeRoot, 0o700);
    return realpath(this.config.worktreeRoot);
  }

  private async readOnlyWorktreeRoot(): Promise<string> {
    if (!isAbsolute(this.config.worktreeRoot)) {
      throw new ControlError("UNSAFE_WORKTREE_ROOT", "Worktree root must be absolute", { worktree_root: this.config.worktreeRoot });
    }
    const entry = await lstat(this.config.worktreeRoot);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new ControlError("UNSAFE_WORKTREE_ROOT", "Worktree root must be a non-symbolic directory", {
        worktree_root: this.config.worktreeRoot,
      });
    }
    return realpath(this.config.worktreeRoot);
  }

  private worktreePath(root: string, ref: string): string {
    if (!logicalRef.test(ref)) throw new ControlError("INVALID_WORKTREE_REF", "Invalid logical worktree ref", { worktree_ref: ref });
    const path = join(root, ref);
    if (!isWithin(root, path)) throw new ControlError("UNSAFE_WORKTREE_PATH", "Worktree path escapes configured root", { root, path });
    return path;
  }

  private async mappedWorktreeExists(path: string, root: string): Promise<boolean> {
    try {
      await this.assertMappedPath(path, root);
      return true;
    } catch (cause) {
      if (isNotFound(cause)) return false;
      throw cause;
    }
  }

  private async assertMappedPath(path: string, root: string): Promise<void> {
    if (!isAbsolute(path) || !isWithin(root, path)) {
      throw new ControlError("UNSAFE_WORKTREE_PATH", "Mapped worktree path escapes configured root", { root, path });
    }
    const entry = await lstat(path);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new ControlError("UNSAFE_WORKTREE_PATH", "Mapped worktree path is not a regular directory", { path });
    }
    const resolved = await realpath(path);
    if (!isWithin(root, resolved)) {
      throw new ControlError("UNSAFE_WORKTREE_PATH", "Mapped worktree path resolves outside configured root", { root, path, resolved });
    }
  }

  private async loadState(): Promise<WorktreeState> {
    return this.withStateDirectory((directory) => this.readState(directory));
  }

  private async loadReadOnlyState(): Promise<WorktreeState> {
    const inspected = await inspectSecureStateDirectory(this.config.stateDir);
    if (inspected.status === "not_initialized") return { version: STATE_VERSION, worktrees: {} };
    try {
      return await this.readState(inspected.directory);
    } finally {
      await inspected.directory.close().catch(() => undefined);
    }
  }

  private async readState(directory: SecureStateDirectory): Promise<WorktreeState> {
    let file;
    try {
      file = await directory.openFile(WORKTREE_STATE_FILE, stateReadFlags);
    } catch (cause) {
      if (isNotFound(cause)) return { version: STATE_VERSION, worktrees: {} };
      throw new ControlError("UNSAFE_STATE_PATH", "Worktree state must be a regular file");
    }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) {
        throw new ControlError("UNSAFE_STATE_PATH", "Worktree state must be a regular file");
      }
      return parseState(JSON.parse(await file.readFile("utf8")));
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw new ControlError("INVALID_WORKTREE_STATE", "Worktree state could not be parsed", {
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      await file.close().catch(() => undefined);
    }
  }

  private async saveState(state: WorktreeState, beforePublish?: (directory: SecureStateDirectory) => Promise<void>): Promise<void> {
    await this.stateHooks.beforeSave?.();
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    await this.withStateDirectory(async (directory) => {
      const temporary = `.worktrees.${randomUUID()}.tmp`;
      let handle: Awaited<ReturnType<SecureStateDirectory["openFile"]>> | undefined;
      try {
        handle = await directory.openFile(temporary, stateCreateFlags, 0o600);
        await handle.chmod(0o600);
        await handle.writeFile(serialized, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        if (beforePublish) await beforePublish(directory);
        await directory.renameWithin(temporary, WORKTREE_STATE_FILE);
        await this.stateHooks.afterPublish?.(join(directory.path, WORKTREE_STATE_FILE));
        await this.verifyPublishedState(directory, serialized);
      } catch (cause) {
        if (handle) await handle.close().catch(() => undefined);
        await directory.unlinkWithin(temporary).catch(() => undefined);
        throw cause;
      }
    });
    await this.stateHooks.afterSave?.();
  }

  private async verifyPublishedState(directory: SecureStateDirectory, expected: string): Promise<void> {
    let published: Awaited<ReturnType<SecureStateDirectory["openFile"]>> | undefined;
    try {
      published = await directory.openFile(WORKTREE_STATE_FILE, stateReadFlags);
      const info = await published.stat();
      if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) throw new Error("unsafe published state");
      const actual = await published.readFile("utf8");
      if (actual !== expected) throw new Error("published state differs");
      parseState(JSON.parse(actual));
      if (this.stateHooks.syncPublishedFile) await this.stateHooks.syncPublishedFile(published);
      else await published.sync();

      if (this.stateHooks.syncStateDirectory) await this.stateHooks.syncStateDirectory(directory);
      else await directory.sync();
    } catch {
      throw new ControlError("WORKTREE_STATE_WRITE_FAILED", "Published worktree state failed durability verification");
    } finally {
      await published?.close().catch(() => undefined);
    }
  }

  /**
   * Every state operation runs against one retained descriptor rather than
   * re-resolving the configured directory, which is what let an ancestor
   * symlink through and what left a window between each check and the open
   * that followed it.
   *
   * A load and the save that follows it take separate descriptors, because a
   * `git worktree add` runs between them. That is safe because every command
   * that writes this state holds the host-global mutation lock — start,
   * finish, and the recovering actions all do — while the commands that only
   * read it see whatever the last rename published, which is a whole state or
   * the one before it, never half of either.
   */
  private async withStateDirectory<T>(operation: (directory: SecureStateDirectory) => Promise<T>): Promise<T> {
    const directory = await openSecureStateDirectory(this.config.stateDir);
    try {
      return await operation(directory);
    } finally {
      await directory.close().catch(() => undefined);
    }
  }

  /**
   * True when the source checkout already reaches this commit. The recorded
   * base only answers "did this branch commit at all", which stays true forever
   * once a Task has done its job, so it cannot decide whether removing the
   * worktree would lose work. Reachability from the checkout can.
   */
  private async isIntegrated(repositoryPath: string, headSha: string): Promise<boolean> {
    if (!canonicalGitObjectId.test(headSha)) {
      throw new ControlError("INVALID_GIT_STATE", "Worktree HEAD is not a canonical object ID");
    }
    // Only an attached branch is an integration point. A detached HEAD is a
    // transient inspection state, and one parked on the Task tip would report
    // the branch as integrated when nothing has merged it.
    const checkedOut = (await this.git(["-C", repositoryPath, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    if (!checkedOut || checkedOut === "HEAD") return false;
    const counted = (await this.git(["-C", repositoryPath, "rev-list", "--count", `HEAD..${headSha}`])).stdout.trim();
    // A safety predicate must never read absent output as permission.
    if (!counted) throw new ControlError("INVALID_GIT_STATE", "Source checkout returned no integration count");
    return parseCount(counted, "INVALID_GIT_STATE") === 0;
  }

  private async git(args: string[]): Promise<ProcessResult> {
    return this.runner.run("git", ["--no-optional-locks", ...args]);
  }
}
