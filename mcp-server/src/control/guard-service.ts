import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { z } from "zod/v3";

import {
  ClaimIdSchema,
  GuardAdapterSchema,
  GUARD_UNLOCK_PREFIX,
  GuardPromptContextSchema,
  GuardSessionSchema,
  GuardWorktreeRefSchema,
  OperationRequirementSchema,
  parseGuardUnlockPrompt,
  RequestIdSchema,
  type CanonicalOperation,
  type GuardAdapter,
  type GuardPromptContext,
  type OperationRequirement,
  type PreToolUseEvent,
} from "./guard-protocol.js";
import { ControlError } from "./errors.js";
import {
  GuardCommonEventSchema,
  PostToolUseEventSchema,
  UserPromptSubmitEventSchema,
} from "./guard-protocol.js";
import { newOperationId } from "./ids.js";
import {
  normalizeResolvedOperation,
  OperationNormalizationError,
  type NormalizeOperationContext,
} from "./operation-normalizer.js";
import {
  guardToolFamily,
  resolveGuardTool,
  type ResolvedGuardTool,
} from "./guard-tool-resolver.js";
import type { GuardDiagnosticRow } from "./guard-diagnostics.js";
import {
  createGuardMutationLockAuthority,
  createGuardMutationLockAuthorityForTesting,
  guardMutationLockHostCoordinate,
  guardMutationLockHostCoordinateForTesting,
  MutationLock,
  runWithGuardMutationLockAuthority,
} from "./process.js";
import {
  GuardJournal,
  guardJournalHostCoordinate,
  guardJournalHostCoordinateForTesting,
  isDirectGuardJournal,
  type GuardJournalEvent,
  type GuardObservation,
  type GuardObservedDecisionAppendResult,
} from "./guard-journal.js";
import {
  GuardRequestStore,
  guardRequestStoreHostCoordinate,
  guardRequestStoreHostCoordinateForTesting,
  type GuardCompleteResult,
  type GuardConsumeResult,
  type GuardPendingResult,
  type GuardPromptApprovalResult,
  type GuardRequest,
  type GuardRequestInspection,
} from "./guard-state.js";
import { sameGuardHostCoordinate } from "./guard-coordinate.js";
import {
  ContractActiveClaimSchema,
  GuardDecisionSchema,
  GuardDenyCodeSchema,
  ErrorReasonSchema,
  GuardEvaluationModeSchema,
  GuardJournalWarningSchema,
  OffsetDateTimeSchema,
  GuardSummarySchema,
  type ActiveClaim,
  type ContractActiveClaim,
  type GuardDecision,
  type GuardDenyCode,
  type GuardEvaluationMode,
  type ErrorReason,
  type TaskRecord,
} from "./schemas.js";
import {
  classifyShell,
  detectGuardSelfApproval,
  selfApprovalScanCovers,
  ShellClassificationError,
  type ExecutionBoundary,
  type ShellClassification,
} from "./shell-classifier.js";
import type { GuardTaskInspection } from "./task-service.js";
import { TaskIdSchema, type WorkGrant } from "./work-contract.js";

export { GuardDecisionSchema } from "./schemas.js";
export type { GuardDecision } from "./schemas.js";

const SideEventKindSchema = z.enum(["user_prompt_submit", "post_tool_use"]);
export const GuardSideEventResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("NO_STATE_CHANGE"),
    event: SideEventKindSchema,
    summary: GuardSummarySchema,
    context: GuardPromptContextSchema.optional(),
  }).strict(),
  z.object({
    status: z.literal("APPROVED"),
    event: z.literal("user_prompt_submit"),
    request_id: RequestIdSchema,
    context: GuardPromptContextSchema,
    start_by: OffsetDateTimeSchema,
    execution_consumes_permit: z.literal(true),
    summary: GuardSummarySchema,
    journal_warning: GuardJournalWarningSchema.optional(),
  }).strict(),
  z.object({
    status: z.enum(["COMPLETED", "FAILED"]),
    event: z.literal("post_tool_use"),
    request_id: RequestIdSchema,
    task_id: TaskIdSchema,
    claim_id: ClaimIdSchema,
    summary: GuardSummarySchema,
    journal_warning: GuardJournalWarningSchema.optional(),
  }).strict(),
  z.object({
    status: z.literal("DENY"),
    code: GuardDenyCodeSchema,
    event: SideEventKindSchema.optional(),
    summary: GuardSummarySchema,
    context: GuardPromptContextSchema.optional(),
    journal_warning: GuardJournalWarningSchema.optional(),
    reason: ErrorReasonSchema.optional(),
  }).strict(),
]);
export type GuardSideEventResult = z.infer<typeof GuardSideEventResultSchema>;

interface GuardRequestStoreAuthority {
  inspect(): Promise<GuardRequestInspection>;
  createOrReusePending(operation: CanonicalOperation): Promise<GuardPendingResult>;
  approveFromPrompt(
    originAdapter: GuardAdapter,
    session: string,
    rawPrompt: string,
  ): Promise<GuardPromptApprovalResult>;
  consumeMatching(operation: CanonicalOperation, correlation: string): Promise<GuardConsumeResult>;
  complete(correlation: string, ok: boolean): Promise<GuardCompleteResult>;
}

const guardStoreInspect = GuardRequestStore.prototype.inspect;
const guardStoreCreateOrReuse = GuardRequestStore.prototype.createOrReusePending;
const guardStoreApprove = GuardRequestStore.prototype.approveFromPrompt;
const guardStoreConsume = GuardRequestStore.prototype.consumeMatching;
const guardStoreComplete = GuardRequestStore.prototype.complete;

function captureGuardRequestStore(store: GuardRequestStore | undefined): GuardRequestStoreAuthority | undefined {
  if (!store) return undefined;
  if (
    Object.getPrototypeOf(store) !== GuardRequestStore.prototype ||
    store.inspect !== guardStoreInspect ||
    store.createOrReusePending !== guardStoreCreateOrReuse ||
    store.approveFromPrompt !== guardStoreApprove ||
    store.consumeMatching !== guardStoreConsume ||
    store.complete !== guardStoreComplete
  ) {
    return undefined;
  }
  return {
    inspect: () => guardStoreInspect.call(store),
    createOrReusePending: (operation) => guardStoreCreateOrReuse.call(store, operation),
    approveFromPrompt: (adapter, session, prompt) => guardStoreApprove.call(store, adapter, session, prompt),
    consumeMatching: (operation, correlation) => guardStoreConsume.call(store, operation, correlation),
    complete: (correlation, ok) => guardStoreComplete.call(store, correlation, ok),
  };
}

interface GuardJournalAuthority {
  append(event: GuardJournalEvent, observation?: GuardObservation): Promise<void>;
  appendObservedDecision(
    event: GuardJournalEvent,
    observation: GuardObservation,
  ): Promise<GuardObservedDecisionAppendResult>;
}

const guardJournalAppend = GuardJournal.prototype.append;
const guardJournalAppendObservedDecision = GuardJournal.prototype.appendObservedDecision;

function captureGuardJournal(journal: GuardJournal | undefined): GuardJournalAuthority | undefined {
  if (!journal) return undefined;
  if (
    !isDirectGuardJournal(journal) ||
    Object.getPrototypeOf(journal) !== GuardJournal.prototype ||
    journal.append !== guardJournalAppend ||
    journal.appendObservedDecision !== guardJournalAppendObservedDecision
  ) {
    return undefined;
  }
  return {
    append: (event, observation) => observation === undefined
      ? guardJournalAppend.call(journal, event)
      : guardJournalAppend.call(journal, event, observation),
    appendObservedDecision: (event, observation) =>
      guardJournalAppendObservedDecision.call(journal, event, observation),
  };
}

export interface GuardClaimServicePort {
  resolveSessionClaim(
    originAdapter: GuardAdapter,
    sessionId: string,
    host: string,
  ): Promise<ActiveClaim | undefined>;
  listActiveClaims(): Promise<ActiveClaim[]>;
}

export interface GuardRegistryViewPort {
  withCommittedView<T>(read: () => Promise<T>): Promise<T>;
  committedViewIsStale(): Promise<boolean>;
}

const guardRegistryMutationBarrierBrand = Symbol("guard-registry-mutation-barrier");
type GuardRegistryMutationBarrierRunner = <T>(callback: () => Promise<T>) => Promise<T>;
const guardRegistryMutationBarrierRunners = new WeakMap<object, GuardRegistryMutationBarrierRunner>();

/**
 * Opaque authority to run one Guard evaluation under the Registry writer lock.
 * Task 4 must create it from the exact same concrete host MutationLock object
 * used by Registry writers; arbitrary structural callback runners are not authority.
 */
export interface GuardRegistryMutationBarrierPort {
  readonly [guardRegistryMutationBarrierBrand]: true;
}

/**
 * Binds Guard authority to the exact production MutationLock implementation.
 * MutationLock's runtime and secure-directory hooks remain its unit-test seams;
 * subclasses, overridden methods, and MutationLockPort-shaped fakes cannot be
 * promoted into a Guard commit barrier.
 */
export function createGuardRegistryMutationBarrier(
  mutationLock: MutationLock,
): GuardRegistryMutationBarrierPort {
  const mutationAuthority = createGuardMutationLockAuthority(mutationLock);
  const barrier = Object.freeze({
    [guardRegistryMutationBarrierBrand]: true,
  }) as GuardRegistryMutationBarrierPort;
  guardRegistryMutationBarrierRunners.set(
    barrier,
    <T>(callback: () => Promise<T>) => runWithGuardMutationLockAuthority(mutationAuthority, callback),
  );
  return barrier;
}

/** Unit-fixture barrier that never populates or satisfies production provenance. */
export function createGuardRegistryMutationBarrierForTesting(
  mutationLock: MutationLock,
): GuardRegistryMutationBarrierPort {
  const mutationAuthority = createGuardMutationLockAuthorityForTesting(mutationLock);
  const barrier = Object.freeze({
    [guardRegistryMutationBarrierBrand]: true,
  }) as GuardRegistryMutationBarrierPort;
  guardRegistryMutationBarrierRunners.set(
    barrier,
    <T>(callback: () => Promise<T>) => runWithGuardMutationLockAuthority(mutationAuthority, callback),
  );
  return barrier;
}

function guardRegistryMutationBarrierRunner(
  barrier: unknown,
): GuardRegistryMutationBarrierRunner | undefined {
  return typeof barrier === "object" && barrier !== null
    ? guardRegistryMutationBarrierRunners.get(barrier)
    : undefined;
}

export interface GuardTaskServicePort {
  getTask(taskId: string): Promise<TaskRecord>;
  inspectForGuard(taskId: string, claimId: string): Promise<GuardTaskInspection>;
  sourceRevisionForGuard(task: TaskRecord): Promise<string>;
}

export interface GuardContractAuthorityPort {
  assertKnownRequirement(task: TaskRecord, requirement: OperationRequirement): Promise<void>;
}

/** Task 3/4 supplies this boundary. Task 2 deliberately cannot create a request. */
export interface GuardPermitDecisionPort {
  decideMissingGrant(
    operation: CanonicalOperation,
    missingRequirements: readonly OperationRequirement[],
  ): Promise<unknown>;
}

const GuardPermitBindingSchema = z.object({
  task_id: z.string().regex(/^tsk-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  claim_id: ClaimIdSchema,
  origin_adapter: GuardAdapterSchema,
  session_id: GuardSessionSchema,
  cwd_worktree_ref: GuardWorktreeRefSchema,
  requirements: z.array(OperationRequirementSchema).min(1).max(32),
  missing_requirements: z.array(OperationRequirementSchema).min(1).max(32),
  operation_digest: z.string().regex(/^[0-9a-f]{64}$/),
  request_state: z.enum(["PENDING", "APPROVED"]),
  request_id: RequestIdSchema,
  approval_expires_at: OffsetDateTimeSchema,
  journal_warning: GuardJournalWarningSchema.optional(),
}).strict();

const GuardPermitStateDenySchema = z.object({
  decision: z.literal("DENY"),
  code: z.enum(["GUARD_STATE_LIMIT", "GUARD_UNAVAILABLE"]),
}).strict();

const GuardPermitPublicStateDenySchema = GuardPermitStateDenySchema.extend({
  summary: GuardSummarySchema,
}).strict();

const GuardPermitResultSchema = z.union([
  GuardPermitBindingSchema,
  GuardPermitStateDenySchema,
  GuardPermitPublicStateDenySchema,
]);

export interface GuardServiceOptions {
  host: string;
  digest_key: Uint8Array;
  claims: GuardClaimServicePort;
  tasks: GuardTaskServicePort;
  authority: GuardContractAuthorityPort;
  registry_view: GuardRegistryViewPort;
  registry_mutation_barrier: GuardRegistryMutationBarrierPort;
  permit_decisions?: GuardPermitDecisionPort;
  guard_request_store?: GuardRequestStore;
  guard_journal?: GuardJournal;
  mode?: GuardEvaluationMode;
  /** Strict read-only inspection seam. It must never create, clean, or lock state. */
  inspect_guard_state?: () => Promise<boolean>;
  /** PreToolUse decision deadline: the permit boundary asks it before any state is committed. */
  decision_gate?: { tryCommit(): boolean };
  /** Best-effort, never-throwing sink for diagnostics that no release reads. */
  record_diagnostic?: (row: Pick<GuardDiagnosticRow, "kind" | "code"> & { adapter: GuardAdapter }) => Promise<void>;
}

const summaryByCode: Record<GuardDenyCode, string> = {
  GUARD_CLAIM_REQUIRED: "An active Claim is required",
  GUARD_CLAIM_MISMATCH: "Claim session identity does not match",
  GUARD_WORKTREE_MISMATCH: "Worktree identity does not match",
  GUARD_RESOURCE_OWNED: "Another active Task owns the resource",
  GUARD_REQUEST_NOT_FOUND: "Guard request was not found",
  GUARD_REQUEST_EXPIRED: "Guard request has expired",
  GUARD_PERMIT_MISMATCH: "Guard permit binding does not match",
  GUARD_PERMIT_CONSUMED: "Guard permit was already consumed",
  GUARD_PROMPT_ORIGIN_UNSUPPORTED: "Prompt origin is unsupported",
  GUARD_UNAVAILABLE: "Guard state or authority is unavailable",
  GUARD_PROTOCOL_MISMATCH: "Guard protocol input is invalid",
  GUARD_RESOURCE_AUTHORITY_UNAVAILABLE: "Resource authority is unavailable",
  GUARD_WRAPPER_REQUIRED: "A guarded execution wrapper is required",
  GUARD_SELF_APPROVAL_DENIED: "Agent-origin permit approval is denied",
  GUARD_STATE_LIMIT: "Guard request state limit was reached",
};

const hardObserveCodes = new Set<GuardDenyCode>(["GUARD_SELF_APPROVAL_DENIED"]);

export type SelfApprovalScreen = "clear" | "self_approval" | "unscannable" | "invalid_command" | "unreadable";

/**
 * Pure early screen shared by the service and the hook adapter. `unreadable`
 * means the input cannot be screened at all. A runnable command that is too
 * large to scan, or any detector failure, is `unscannable`; a classified
 * shell tool whose `command` is not a string is `invalid_command`. Neither is
 * ever `clear`. Any other tool family keeps its pre-screen behaviour for a
 * non-string `command`.
 */
export function screenSelfApproval(adapter: GuardAdapter, toolName: unknown, toolInput: unknown): SelfApprovalScreen {
  if (typeof toolName !== "string" || typeof toolInput !== "object" || toolInput === null || Array.isArray(toolInput)) {
    return "unreadable";
  }
  const family = guardToolFamily(adapter, toolName);
  const runnable = family !== "file_modify";
  const command = (toolInput as Record<string, unknown>).command;
  if (command === undefined) return "clear";
  if (typeof command !== "string") return family === "shell" ? "invalid_command" : "clear";
  if (command === "") return "clear";
  // The self-approval scan reads at most the shell command bound and simple
  // argv tokens. A command that may run (shell or unclassified tools) and that
  // the scan cannot read is refused in every mode, as it was before larger tool
  // inputs were accepted, so padding never hides an approval. A file-modifying
  // tool's `command` is patch text that is never run, so its size is not refused.
  if (runnable && !selfApprovalScanCovers(command)) return "unscannable";
  try {
    return detectGuardSelfApproval(command) ? "self_approval" : "clear";
  } catch (cause) {
    return cause instanceof ShellClassificationError && !runnable ? "clear" : "unscannable";
  }
}

// Another Registry writer (a control command such as preflight or task finish,
// or another Guard evaluation) can hold registry.lock longer than the bounded
// Guard wait. That is a busy Registry, not missing authority: observe mode
// records it and allows, enforce mode still denies (#241). Only the production
// Registry lock's contention reason qualifies; admission, reentrancy, authority
// and timeout failures stay plain GUARD_UNAVAILABLE.
function registryWriterHoldsLock(cause: unknown): boolean {
  return cause instanceof ControlError && cause.code === "LOCK_CONTENDED" &&
    cause.details.reason === "registry_state_lock";
}

const runFile = promisify(execFile);
const sensitiveReadComponent = /^(?:\.env(?:\..*)?|\.git|\.netrc|\.npmrc|\.pypirc|credentials?|secrets?|tokens?|id_rsa|id_ed25519)$/iu;

function safeLocalRelativePath(raw: string, allowDot = false): boolean {
  if (!raw || isAbsolute(raw) || raw.includes("\\") || /[\u0000\r\n]/u.test(raw)) return false;
  const components = raw.split("/");
  if (components.some((component) => !component || component === ".." || (!allowDot && component === "."))) return false;
  return components.every((component) => component === "." || !sensitiveReadComponent.test(component));
}

async function trustedRepositoryRoot(cwd: string): Promise<string | undefined> {
  try {
    const trustedCwd = await realpath(cwd);
    const result = await runFile("git", ["-C", trustedCwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      maxBuffer: 8 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const rawRoot = result.stdout.trim();
    if (!rawRoot || !isAbsolute(rawRoot)) return undefined;
    const root = await realpath(rawRoot);
    return isWithin(root, trustedCwd) ? root : undefined;
  } catch {
    return undefined;
  }
}

async function noFollowEntry(root: string, rawPath: string): Promise<{ path: string; kind: "file" | "directory" } | undefined> {
  if (!safeLocalRelativePath(rawPath, rawPath === ".")) return undefined;
  let current = root;
  for (const component of rawPath.split("/")) {
    if (component === ".") continue;
    current = resolve(current, component);
    if (!isWithin(root, current)) return undefined;
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) return undefined;
      if (!entry.isDirectory() && !entry.isFile()) return undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const entry = await lstat(current);
    if (entry.isSymbolicLink()) return undefined;
    const resolved = await realpath(current);
    if (!isWithin(root, resolved)) return undefined;
    if (entry.isFile()) return { path: resolved, kind: "file" };
    if (entry.isDirectory()) return { path: resolved, kind: "directory" };
  } catch {
    return undefined;
  }
  return undefined;
}

async function claimFreeReadSummary(
  event: PreToolUseEvent,
  resolvedTool: ResolvedGuardTool,
): Promise<"Local repository read" | undefined> {
  const input = resolvedTool.claim_free_read;
  if (!input) return undefined;
  const root = await trustedRepositoryRoot(event.cwd);
  if (!root) return undefined;
  return (await noFollowEntry(root, input.file_path))?.kind === "file" ? "Local repository read" : undefined;
}

function isWithin(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function notFound(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
}

async function safeMutationTarget(root: string, cwd: string, rawPath: string): Promise<boolean> {
  if (!rawPath || /[\u0000\r\n]/u.test(rawPath)) return false;
  let trustedRoot: string;
  try {
    trustedRoot = await realpath(root);
  } catch {
    return false;
  }

  const candidates = isAbsolute(rawPath)
    ? [resolve(rawPath)]
    : [resolve(cwd, rawPath), resolve(trustedRoot, rawPath)];
  const uniqueCandidates = [...new Set(candidates)];
  for (const candidate of uniqueCandidates) {
    let targetStat;
    try {
      targetStat = await lstat(candidate);
    } catch (cause) {
      if (!notFound(cause)) return false;
      let parent: string;
      try {
        parent = await realpath(dirname(candidate));
      } catch {
        continue;
      }
      if (isWithin(trustedRoot, parent)) return true;
      continue;
    }
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) return false;
    let resolvedTarget: string;
    try {
      resolvedTarget = await realpath(candidate);
    } catch {
      return false;
    }
    return isWithin(trustedRoot, resolvedTarget);
  }
  return false;
}

async function mutationPathsAreSafe(
  event: PreToolUseEvent,
  resolvedTool: ResolvedGuardTool,
  worktreePath: string,
): Promise<boolean> {
  for (const target of resolvedTool.mutation_targets) {
    if (!await safeMutationTarget(worktreePath, event.cwd, target)) return false;
  }
  return true;
}

interface WrapperCoordinates {
  task?: string;
  claim?: string;
  session?: string;
  adapter?: string;
  board?: string;
}

function optionValue(command: string, option: string): string | undefined {
  const escaped = option.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const matches = [...command.matchAll(new RegExp(`(?:^|\\s)${escaped}\\s+([^\\s]+)`, "gu"))];
  return matches.length === 1 ? matches[0]?.[1] : undefined;
}

function wrapperCoordinates(command: string): WrapperCoordinates {
  const separator = command.search(/\s--\s/u);
  const wrapperPrefix = separator >= 0 ? command.slice(0, separator) : command;
  return {
    task: optionValue(wrapperPrefix, "--task"),
    claim: optionValue(wrapperPrefix, "--claim"),
    session: optionValue(wrapperPrefix, "--session"),
    adapter: optionValue(wrapperPrefix, "--origin-adapter"),
    board: optionValue(wrapperPrefix, "--board"),
  };
}

function wrapperMatches(
  classification: ShellClassification,
  command: string,
  event: PreToolUseEvent,
  claim: ActiveClaim,
): boolean {
  if (!classification.owned_wrapper) return true;
  const coordinates = wrapperCoordinates(command);
  return coordinates.task === claim.task_id &&
    coordinates.claim === claim.claim_id &&
    coordinates.session === event.session_id &&
    coordinates.adapter === event.adapter &&
    (classification.owned_wrapper !== "board" || coordinates.board !== undefined);
}

function boardFromOwnedWrapper(command: string): NormalizeOperationContext["board"] | undefined {
  const board = wrapperCoordinates(command).board;
  return board && /^[a-z0-9][a-z0-9-]{1,62}$/u.test(board)
    ? { kind: "board", id: board }
    : undefined;
}

function exactRequirement(left: Pick<WorkGrant, "capability" | "resource">, right: OperationRequirement): boolean {
  return left.capability === right.capability &&
    left.resource.kind === right.resource.kind &&
    left.resource.id === right.resource.id;
}

function sameResource(left: WorkGrant["resource"], right: OperationRequirement["resource"]): boolean {
  return left.kind === right.kind && left.id === right.id;
}

function sameRequirements(left: readonly OperationRequirement[], right: readonly OperationRequirement[]): boolean {
  return left.length === right.length && left.every((requirement, index) =>
    requirement.capability === right[index]?.capability &&
    requirement.resource.kind === right[index]?.resource.kind &&
    requirement.resource.id === right[index]?.resource.id);
}

function sameRequestBinding(request: GuardRequest, operation: CanonicalOperation): boolean {
  return request.task_id === operation.task_id &&
    request.claim_id === operation.claim_id &&
    request.origin_adapter === operation.origin_adapter &&
    request.session_id === operation.session_id &&
    request.cwd_worktree_ref === operation.cwd_worktree_ref &&
    request.operation_digest === operation.digest &&
    sameRequirements(request.requirements, operation.requirements);
}

function inspectionMatchesClaim(inspection: GuardTaskInspection, claim: ActiveClaim): boolean {
  const active = inspection.active;
  return active.task_id === claim.task_id &&
    active.claim_id === claim.claim_id &&
    ("origin_adapter" in active) === ("origin_adapter" in claim) &&
    (!("origin_adapter" in active) || !("origin_adapter" in claim) || active.origin_adapter === claim.origin_adapter) &&
    active.session_id === claim.session_id &&
    active.host === claim.host &&
    active.branch === claim.branch &&
    active.worktree_ref === claim.worktree_ref &&
    active.repo_id === claim.repo_id &&
    inspection.worktree.branch === claim.branch &&
    inspection.worktree.worktree_ref === claim.worktree_ref;
}

interface EvaluationContext {
  event: PreToolUseEvent;
  claim: ActiveClaim;
  task: TaskRecord;
  inspection: GuardTaskInspection;
  classification?: ShellClassification;
}

interface GuardDecisionJournalContext {
  event?: PreToolUseEvent;
  claim?: ActiveClaim;
  operation?: CanonicalOperation;
}

interface CurrentPromptContext {
  claim: ContractActiveClaim;
  context: GuardPromptContext;
}

interface PermitLifecycleBoundary {
  mayCommit(): Promise<boolean>;
  complete(decision: GuardDecision): void;
}

export class GuardService {
  private readonly mode: GuardEvaluationMode | undefined;
  private readonly requestStoreConfigured: boolean;
  private readonly requestStore: GuardRequestStoreAuthority | undefined;
  private readonly journalConfigured: boolean;
  private readonly decisionJournal: GuardJournalAuthority | undefined;
  private readonly observedDenialCodes = new WeakMap<GuardDecision, { code: GuardDenyCode; reason?: ErrorReason }>();

  constructor(private readonly options: GuardServiceOptions) {
    this.mode = GuardEvaluationModeSchema.safeParse(options.mode ?? "enforce").data;
    this.requestStoreConfigured = options.guard_request_store !== undefined;
    this.requestStore = captureGuardRequestStore(options.guard_request_store);
    this.journalConfigured = options.guard_journal !== undefined;
    this.decisionJournal = captureGuardJournal(options.guard_journal);
  }

  async evaluatePreTool(eventInput: unknown): Promise<GuardDecision> {
    const journalContext: GuardDecisionJournalContext = {};
    const decision = await this.evaluatePreToolAuthoritative(eventInput, journalContext);
    return this.appendDecisionJournal(decision, journalContext);
  }

  private async evaluatePreToolAuthoritative(
    eventInput: unknown,
    journalContext: GuardDecisionJournalContext,
  ): Promise<GuardDecision> {
    const eventResult = this.safeCommonEvent(eventInput);
    if (!eventResult.success || eventResult.data.event !== "pre_tool_use") {
      return this.hardDeny("GUARD_PROTOCOL_MISMATCH");
    }
    const event = eventResult.data;
    journalContext.event = event;
    // Before every self-failure path, so observe never converts these two.
    const screen = screenSelfApproval(event.adapter, event.tool_name, event.tool_input);
    if (screen === "self_approval") return this.hardDeny("GUARD_SELF_APPROVAL_DENIED");
    if (screen === "unscannable") return this.hardDeny("GUARD_PROTOCOL_MISMATCH");
    // The shell identity codec requires a string command and enforce denies it as GUARD_UNAVAILABLE; observe must not convert it.
    if (screen === "invalid_command") return this.hardDeny("GUARD_UNAVAILABLE");
    let resolvedTool: ResolvedGuardTool;
    try {
      resolvedTool = resolveGuardTool(event.adapter, event.tool_name, event.tool_input);
    } catch {
      return this.deny("GUARD_UNAVAILABLE");
    }
    if (!this.mode) return this.deny("GUARD_UNAVAILABLE");
    if (this.mode === "observe" && !await this.observeStateAvailable()) {
      return this.deny("GUARD_UNAVAILABLE");
    }

    const claimFree = await claimFreeReadSummary(event, resolvedTool);
    if (claimFree) {
      return GuardDecisionSchema.parse({
        decision: "ALLOW",
        operation_id: newOperationId(),
        summary: claimFree,
        execution_boundary: "hook",
      });
    }

    const runWithinRegistryBarrier = guardRegistryMutationBarrierRunner(
      this.options.registry_mutation_barrier,
    );
    if (!this.options.registry_view || !runWithinRegistryBarrier) {
      return this.deny("GUARD_UNAVAILABLE");
    }

    let authoritativeDecision: GuardDecision | undefined;
    const evaluateCommittedView = async (context: GuardDecisionJournalContext): Promise<GuardDecision> =>
      this.options.registry_view.withCommittedView(async () => {
        const decision = await this.evaluatePinned(event, resolvedTool, {
          mayCommit: async () => {
            try {
              if (await this.options.registry_view.committedViewIsStale()) return false;
            } catch {
              return false;
            }
            return this.options.decision_gate?.tryCommit() ?? true;
          },
          complete: (committedDecision) => {
            if (authoritativeDecision) {
              throw new Error("Guard permit decision completed more than once");
            }
            authoritativeDecision = committedDecision;
          },
        }, context);
        if (authoritativeDecision) return authoritativeDecision;
        if (await this.options.registry_view.committedViewIsStale()) {
          return this.deny("GUARD_UNAVAILABLE");
        }
        return decision;
      });

    // Observe mode never writes permit state in here, so it reads without
    // registry.lock first and neither waits for a writer nor holds one up. A
    // read that overlapped a writer does not match its pinned commit and ends in
    // one of these two codes; it is dropped and repeated under the lock below.
    if (this.mode === "observe") {
      const context: GuardDecisionJournalContext = {};
      const decision = await evaluateCommittedView(context).catch(() => undefined);
      const code = decision && this.observedDenialCodes.get(decision)?.code;
      if (decision && code !== "GUARD_UNAVAILABLE" && code !== "GUARD_RESOURCE_AUTHORITY_UNAVAILABLE") {
        Object.assign(journalContext, context);
        return decision;
      }
    }

    try {
      const callbackDecision = await runWithinRegistryBarrier(() => evaluateCommittedView(journalContext));
      return authoritativeDecision ?? callbackDecision;
    } catch (cause) {
      if (authoritativeDecision) return authoritativeDecision;
      if (!registryWriterHoldsLock(cause)) return this.deny("GUARD_UNAVAILABLE");
      return this.deny("GUARD_UNAVAILABLE", undefined, undefined, "hook", undefined, "registry_state_lock");
    }
  }

  private async evaluatePinned(
    event: PreToolUseEvent,
    resolvedTool: ResolvedGuardTool,
    permitLifecycle: PermitLifecycleBoundary,
    journalContext: GuardDecisionJournalContext,
  ): Promise<GuardDecision> {
    let activeClaims: ActiveClaim[];
    let claim: ActiveClaim | undefined;
    try {
      activeClaims = await this.options.claims.listActiveClaims();
    } catch {
      return this.deny("GUARD_UNAVAILABLE");
    }
    const exactClaims = activeClaims.filter((candidate) =>
      "origin_adapter" in candidate && candidate.origin_adapter === event.adapter &&
      candidate.session_id === event.session_id && candidate.host === this.options.host);
    if (exactClaims.length !== 1) {
      if (exactClaims.length > 1) return this.deny("GUARD_UNAVAILABLE");
      const sameSession = activeClaims.some((candidate) => candidate.session_id === event.session_id);
      return this.deny(sameSession ? "GUARD_CLAIM_MISMATCH" : "GUARD_CLAIM_REQUIRED");
    }
    claim = exactClaims[0] as ActiveClaim;
    journalContext.claim = claim;

    let inspection: GuardTaskInspection;
    let task: TaskRecord;
    let sourceTaskRevision: string;
    try {
      inspection = await this.options.tasks.inspectForGuard(claim.task_id, claim.claim_id);
      task = await this.options.tasks.getTask(claim.task_id);
      sourceTaskRevision = await this.options.tasks.sourceRevisionForGuard(task);
    } catch {
      return this.deny("GUARD_UNAVAILABLE", claim);
    }
    if (!inspectionMatchesClaim(inspection, claim)) return this.deny("GUARD_WORKTREE_MISMATCH", claim);
    if (task.id !== claim.task_id || task.repo_id !== claim.repo_id) return this.deny("GUARD_UNAVAILABLE", claim);
    if ((task.kind === "temporary" || task.kind === "child") && task.lifecycle !== "active") {
      return this.deny("GUARD_UNAVAILABLE", claim);
    }
    if (sourceTaskRevision !== claim.source_task_revision) return this.deny("GUARD_UNAVAILABLE", claim);
    const boundClaim = ContractActiveClaimSchema.safeParse(claim);
    if (!boundClaim.success || task.work_contract === undefined ||
      JSON.stringify(task.work_contract) !== JSON.stringify(boundClaim.data.work_contract)) {
      return this.deny("GUARD_RESOURCE_AUTHORITY_UNAVAILABLE", claim);
    }
    if (!await mutationPathsAreSafe(event, resolvedTool, inspection.worktree.path)) {
      return this.deny("GUARD_WORKTREE_MISMATCH", claim);
    }

    const context = await this.normalizationContext(resolvedTool, claim, task, inspection);
    if (!context) return this.deny("GUARD_UNAVAILABLE", claim);

    let classification: ShellClassification | undefined;
    let directHighRisk = false;
    const command = resolvedTool.command;
    if (resolvedTool.family === "shell") {
      if (!command) return this.deny("GUARD_WRAPPER_REQUIRED", claim);
      try {
        classification = await classifyShell(command, {
          trusted_worktree_path: inspection.worktree.path,
          cwd: event.cwd,
          repository: context.repository,
          ...(context.issue ? { issue: context.issue } : {}),
          ...(context.board ? { board: context.board } : {}),
        });
      } catch (cause) {
        return this.deny(cause instanceof ShellClassificationError && cause.code === "unsafe_local_script"
          ? "GUARD_WORKTREE_MISMATCH"
          : "GUARD_WRAPPER_REQUIRED", claim);
      }
      if (classification.self_approval) return this.deny("GUARD_SELF_APPROVAL_DENIED", claim);
      if (!wrapperMatches(classification, command, event, claim)) return this.deny("GUARD_CLAIM_MISMATCH", claim);
      if (classification.unresolved_signals.length > 0) {
        return this.deny("GUARD_WRAPPER_REQUIRED", claim, undefined, classification.execution_boundary);
      }
    } else if (resolvedTool.family === "notion_mutation" || resolvedTool.family === "tracker_mutation") {
      directHighRisk = true;
    }

    let operation: CanonicalOperation;
    try {
      operation = await normalizeResolvedOperation(event, resolvedTool, context, this.options.digest_key);
    } catch (cause) {
      if (cause instanceof OperationNormalizationError) {
        if (cause.code === "self_approval") return this.deny("GUARD_SELF_APPROVAL_DENIED", claim);
        if (cause.code === "cwd_outside_worktree") return this.deny("GUARD_WORKTREE_MISMATCH", claim);
        if (cause.code === "unresolved_boundary") return this.deny("GUARD_WRAPPER_REQUIRED", claim);
      }
      return this.deny("GUARD_UNAVAILABLE", claim);
    }
    journalContext.operation = operation;

    const evaluation: EvaluationContext = { event, claim, task, inspection, ...(classification ? { classification } : {}) };
    const ownership = this.ownershipDecision(evaluation, operation.requirements, activeClaims);
    if (ownership) return this.deny(ownership, claim, operation);

    for (const requirement of operation.requirements) {
      try {
        await this.options.authority.assertKnownRequirement(task, requirement);
      } catch {
        return this.deny("GUARD_RESOURCE_AUTHORITY_UNAVAILABLE", claim, operation);
      }
    }

    if (await this.options.registry_view.committedViewIsStale()) {
      return this.deny("GUARD_UNAVAILABLE", claim, operation);
    }

    if (classification?.direct_high_risk || directHighRisk) {
      return this.deny(
        "GUARD_WRAPPER_REQUIRED",
        claim,
        operation,
        classification?.execution_boundary ?? operation.execution_boundary,
      );
    }

    const contractClaim = ContractActiveClaimSchema.safeParse(claim);
    if (!contractClaim.success) return this.deny("GUARD_RESOURCE_AUTHORITY_UNAVAILABLE", claim, operation);
    const missing = operation.requirements.filter((requirement) =>
      !contractClaim.data.work_contract.grants.some((candidate) => exactRequirement(candidate, requirement)));
    if (missing.length === 0) {
      return GuardDecisionSchema.parse({
        decision: "ALLOW",
        operation_id: operation.operation_id,
        summary: operation.summary,
        execution_boundary: operation.execution_boundary,
      });
    }

    if (this.mode === "observe") {
      return GuardDecisionSchema.parse({
        decision: "ALLOW",
        operation_id: operation.operation_id,
        summary: operation.summary,
        execution_boundary: operation.execution_boundary,
        observed_decision: "PERMIT_REQUIRED",
      });
    }
    if ((this.requestStoreConfigured && !this.requestStore) ||
      (!this.requestStore && !this.options.permit_decisions)) {
      return this.deny("GUARD_UNAVAILABLE", claim, operation);
    }
    try {
      if (!await permitLifecycle.mayCommit()) return this.deny("GUARD_UNAVAILABLE", claim, operation);
      const result = GuardPermitResultSchema.safeParse(
        await this.decideMissingGrant(operation, missing),
      );
      if (!result.success) return this.deny("GUARD_UNAVAILABLE", claim, operation);
      if ("decision" in result.data) {
        const decision = this.deny(result.data.code, claim, operation);
        permitLifecycle.complete(decision);
        return decision;
      }
      if (
        result.data.task_id !== operation.task_id ||
        result.data.claim_id !== operation.claim_id ||
        result.data.origin_adapter !== operation.origin_adapter ||
        result.data.session_id !== operation.session_id ||
        result.data.cwd_worktree_ref !== operation.cwd_worktree_ref ||
        result.data.operation_digest !== operation.digest ||
        !sameRequirements(result.data.requirements, operation.requirements) ||
        !sameRequirements(result.data.missing_requirements, missing)
      ) return this.deny("GUARD_UNAVAILABLE", claim, operation);
      if (result.data.request_state === "APPROVED") {
        if (!this.requestStore) return this.deny("GUARD_UNAVAILABLE", claim, operation);
        if (operation.execution_boundary !== "hook") {
          const decision = GuardDecisionSchema.parse({
            decision: "ALLOW",
            operation_id: operation.operation_id,
            summary: operation.summary,
            execution_boundary: operation.execution_boundary,
            ...(result.data.journal_warning ? { journal_warning: result.data.journal_warning } : {}),
          });
          permitLifecycle.complete(decision);
          return decision;
        }
        const consumed = await this.requestStore.consumeMatching(operation, event.tool_use_id);
        if (!sameRequestBinding(consumed.request, operation)) {
          return this.deny("GUARD_UNAVAILABLE", claim, operation);
        }
        const decision = GuardDecisionSchema.parse({
          decision: "ALLOW",
          operation_id: operation.operation_id,
          summary: operation.summary,
          execution_boundary: operation.execution_boundary,
          consumed_request_id: consumed.request.request_id,
          ...(consumed.journal_warning ? { journal_warning: consumed.journal_warning } : {}),
        });
        permitLifecycle.complete(decision);
        return decision;
      }
      const decision = GuardDecisionSchema.parse({
        decision: "PERMIT_REQUIRED",
        operation_id: operation.operation_id,
        request_id: result.data.request_id,
        summary: operation.summary,
        approval_command: `${GUARD_UNLOCK_PREFIX} ${result.data.request_id}`,
        approval_expires_at: result.data.approval_expires_at,
        ...(result.data.journal_warning ? { journal_warning: result.data.journal_warning } : {}),
      });
      permitLifecycle.complete(decision);
      return decision;
    } catch (cause) {
      const decision = this.denyForStateFailure(cause, claim, operation);
      permitLifecycle.complete(decision);
      return decision;
    }
  }

  async submitUserPrompt(eventInput: unknown): Promise<GuardSideEventResult> {
    const result = this.safeVariant(UserPromptSubmitEventSchema, eventInput);
    if (!result.success) return this.sideProtocolDeny();
    const event = result.data;
    const unlock = parseGuardUnlockPrompt(event.prompt);
    // #239: an unlock-like prompt whose native source is known and not the user is
    // refused in both modes. An absent source is treated as user input because Claude
    // omits it on ordinary prompts.
    if (unlock.kind !== "none" && event.prompt_source !== undefined && event.prompt_source !== "user") {
      return this.refuseUnlockPromptOrigin(event.adapter, event.session_id);
    }
    const requestId = unlock.kind === "exact" ? unlock.request_id : undefined;
    if (!requestId || this.mode === "observe") {
      const current = await this.readCurrentPromptContext(event.adapter, event.session_id);
      return GuardSideEventResultSchema.parse({
        status: "NO_STATE_CHANGE",
        event: "user_prompt_submit",
        summary: requestId ? "Observe mode does not approve permits" : "Prompt did not change Guard authority",
        ...(current?.context ? { context: current.context } : {}),
      });
    }
    if (!this.mode || !this.requestStore) {
      return this.sideDeny("GUARD_UNAVAILABLE", "user_prompt_submit");
    }
    const runWithinRegistryBarrier = guardRegistryMutationBarrierRunner(
      this.options.registry_mutation_barrier,
    );
    if (!this.options.registry_view || !runWithinRegistryBarrier) {
      return this.sideDeny("GUARD_UNAVAILABLE", "user_prompt_submit");
    }

    let authoritative: GuardSideEventResult | undefined;
    try {
      const callbackResult = await runWithinRegistryBarrier(async () =>
        this.options.registry_view.withCommittedView(async () => {
          let inspected: GuardRequestInspection;
          try {
            inspected = await this.requestStore!.inspect();
          } catch (cause) {
            return this.sideDenyForStateFailure(cause, "user_prompt_submit");
          }
          const request = inspected.requests.find((candidate) => candidate.request_id === requestId);
          if (!request) return this.sideDeny("GUARD_REQUEST_NOT_FOUND", "user_prompt_submit");
          if (request.origin_adapter !== event.adapter || request.session_id !== event.session_id) {
            return this.sideDeny("GUARD_PERMIT_MISMATCH", "user_prompt_submit");
          }
          const current = await this.resolveCurrentPromptContext(event.adapter, event.session_id);
          if ("code" in current) return this.sideDeny(current.code, "user_prompt_submit");
          if (request.task_id !== current.claim.task_id || request.claim_id !== current.claim.claim_id) {
            return this.sideDeny("GUARD_PERMIT_MISMATCH", "user_prompt_submit", current.context);
          }
          if (await this.options.registry_view.committedViewIsStale()) {
            return this.sideDeny("GUARD_UNAVAILABLE", "user_prompt_submit", current.context);
          }
          try {
            const approved = await this.requestStore!.approveFromPrompt(
              event.adapter,
              event.session_id,
              event.prompt,
            );
            if (approved.status !== "APPROVED" || approved.request.request_id !== requestId ||
              approved.request.task_id !== current.claim.task_id ||
              approved.request.claim_id !== current.claim.claim_id) {
              return this.sideDeny("GUARD_UNAVAILABLE", "user_prompt_submit", current.context);
            }
            const sideResult = GuardSideEventResultSchema.parse({
              status: "APPROVED",
              event: "user_prompt_submit",
              request_id: approved.request.request_id,
              context: current.context,
              start_by: approved.request.start_by,
              execution_consumes_permit: true,
              summary: "One-time permit approved; execution consumes it at start",
              ...(approved.journal_warning ? { journal_warning: approved.journal_warning } : {}),
            });
            authoritative = sideResult;
            return sideResult;
          } catch (cause) {
            const sideResult = this.sideDenyForStateFailure(
              cause,
              "user_prompt_submit",
              current.context,
            );
            authoritative = sideResult;
            return sideResult;
          }
        }));
      return authoritative ?? callbackResult;
    } catch {
      return authoritative ?? this.sideDeny("GUARD_UNAVAILABLE", "user_prompt_submit");
    }
  }

  async completePostTool(eventInput: unknown): Promise<GuardSideEventResult> {
    const result = this.safeVariant(PostToolUseEventSchema, eventInput);
    if (!result.success) return this.sideProtocolDeny();
    if (!this.mode) return this.sideDeny("GUARD_UNAVAILABLE", "post_tool_use");
    if (this.mode === "observe") {
      return GuardSideEventResultSchema.parse({
        status: "NO_STATE_CHANGE",
        event: "post_tool_use",
        summary: "Observe mode does not complete permits",
      });
    }
    if (!this.requestStore) {
      return this.requestStoreConfigured
        ? this.sideDeny("GUARD_UNAVAILABLE", "post_tool_use")
        : GuardSideEventResultSchema.parse({
          status: "NO_STATE_CHANGE",
          event: "post_tool_use",
          summary: "Tool completion state is not integrated",
        });
    }
    const event = result.data;
    const runWithinRegistryBarrier = guardRegistryMutationBarrierRunner(
      this.options.registry_mutation_barrier,
    );
    if (!runWithinRegistryBarrier) {
      return this.sideDeny("GUARD_UNAVAILABLE", "post_tool_use");
    }
    let authoritative: GuardSideEventResult | undefined;
    try {
      const callbackResult = await runWithinRegistryBarrier(async () => {
        const completed = await this.completePostToolPinned(event);
        if (completed.status === "COMPLETED" || completed.status === "FAILED") {
          authoritative = completed;
        }
        return completed;
      });
      return authoritative ?? callbackResult;
    } catch {
      return authoritative ?? this.sideDeny("GUARD_UNAVAILABLE", "post_tool_use");
    }
  }

  private async completePostToolPinned(
    event: z.infer<typeof PostToolUseEventSchema>,
  ): Promise<GuardSideEventResult> {
    let inspected: GuardRequestInspection;
    try {
      inspected = await this.requestStore!.inspect();
    } catch (cause) {
      return this.sideDenyForStateFailure(cause, "post_tool_use");
    }
    const request = inspected.requests.find((candidate) => candidate.correlation_id === event.tool_use_id);
    if (!request) return this.sideDeny("GUARD_REQUEST_NOT_FOUND", "post_tool_use");
    if (request.origin_adapter !== event.adapter || request.session_id !== event.session_id) {
      return this.sideDeny("GUARD_PERMIT_MISMATCH", "post_tool_use");
    }
    if (request.state !== "CONSUMED") {
      return this.sideDeny("GUARD_PERMIT_CONSUMED", "post_tool_use");
    }
    try {
      const completed = await this.requestStore!.complete(event.tool_use_id, event.ok);
      if (
        completed.request.request_id !== request.request_id ||
        completed.request.task_id !== request.task_id ||
        completed.request.claim_id !== request.claim_id ||
        completed.request.origin_adapter !== event.adapter ||
        completed.request.session_id !== event.session_id
      ) return this.sideDeny("GUARD_UNAVAILABLE", "post_tool_use");
      return GuardSideEventResultSchema.parse({
        status: completed.status,
        event: "post_tool_use",
        request_id: completed.request.request_id,
        task_id: completed.request.task_id,
        claim_id: completed.request.claim_id,
        summary: completed.status === "COMPLETED" ? "Guarded tool completed" : "Guarded tool failed",
        ...(completed.journal_warning ? { journal_warning: completed.journal_warning } : {}),
      });
    } catch (cause) {
      return this.sideDenyForStateFailure(cause, "post_tool_use");
    }
  }

  private async decideMissingGrant(
    operation: CanonicalOperation,
    missing: readonly OperationRequirement[],
  ): Promise<unknown> {
    if (this.requestStoreConfigured && !this.requestStore) {
      throw new ControlError("GUARD_UNAVAILABLE", "Guard request state authority is unavailable");
    }
    if (!this.requestStore) {
      return this.options.permit_decisions?.decideMissingGrant(operation, missing);
    }
    const result = await this.requestStore.createOrReusePending(operation);
    const request = result.request;
    if ((request.state !== "PENDING" && request.state !== "APPROVED") ||
      !sameRequestBinding(request, operation)) {
      throw new ControlError("GUARD_UNAVAILABLE", "Guard request binding is unavailable");
    }
    return {
      task_id: request.task_id,
      claim_id: request.claim_id,
      origin_adapter: request.origin_adapter,
      session_id: request.session_id,
      cwd_worktree_ref: request.cwd_worktree_ref,
      requirements: request.requirements,
      missing_requirements: missing,
      operation_digest: request.operation_digest,
      request_state: request.state,
      request_id: request.request_id,
      approval_expires_at: request.approval_expires_at,
      ...(result.journal_warning ? { journal_warning: result.journal_warning } : {}),
    };
  }

  private async readCurrentPromptContext(
    adapter: GuardAdapter,
    sessionId: string,
  ): Promise<CurrentPromptContext | undefined> {
    if (!this.options.registry_view) return undefined;
    try {
      return await this.options.registry_view.withCommittedView(async () => {
        const current = await this.resolveCurrentPromptContext(adapter, sessionId);
        if ("code" in current || await this.options.registry_view.committedViewIsStale()) return undefined;
        return current;
      });
    } catch {
      return undefined;
    }
  }

  private async resolveCurrentPromptContext(
    adapter: GuardAdapter,
    sessionId: string,
  ): Promise<CurrentPromptContext | { code: GuardDenyCode }> {
    let activeClaims: ActiveClaim[];
    try {
      activeClaims = await this.options.claims.listActiveClaims();
    } catch {
      return { code: "GUARD_UNAVAILABLE" };
    }
    const exact = activeClaims.filter((candidate) =>
      "origin_adapter" in candidate && candidate.origin_adapter === adapter &&
      candidate.session_id === sessionId && candidate.host === this.options.host);
    if (exact.length !== 1) {
      if (exact.length > 1) return { code: "GUARD_UNAVAILABLE" };
      return {
        code: activeClaims.some((candidate) => candidate.session_id === sessionId)
          ? "GUARD_CLAIM_MISMATCH"
          : "GUARD_CLAIM_REQUIRED",
      };
    }
    const bound = ContractActiveClaimSchema.safeParse(exact[0]);
    if (!bound.success) return { code: "GUARD_RESOURCE_AUTHORITY_UNAVAILABLE" };
    return {
      claim: bound.data,
      context: GuardPromptContextSchema.parse({
        task_id: bound.data.task_id,
        claim_id: bound.data.claim_id,
        task_alias: bound.data.task_alias,
        work_contract_digest: bound.data.work_contract_digest,
      }),
    };
  }

  private stateFailure(cause: unknown): {
    code: GuardDenyCode;
    journalWarning?: "GUARD_JOURNAL_UNAVAILABLE";
    reason?: ErrorReason;
  } {
    if (cause instanceof ControlError) {
      const code = GuardDenyCodeSchema.safeParse(cause.code);
      const reason = ErrorReasonSchema.safeParse(cause.details.reason);
      const journalWarning = cause.details.journal_warning === "GUARD_JOURNAL_UNAVAILABLE"
        ? "GUARD_JOURNAL_UNAVAILABLE" as const
        : undefined;
      return {
        code: code.success ? code.data : "GUARD_UNAVAILABLE",
        ...(journalWarning ? { journalWarning } : {}),
        ...(reason.success ? { reason: reason.data } : {}),
      };
    }
    return { code: "GUARD_UNAVAILABLE" };
  }

  private denyForStateFailure(
    cause: unknown,
    claim?: ActiveClaim,
    operation?: CanonicalOperation,
  ): GuardDecision {
    const failure = this.stateFailure(cause);
    return this.deny(
      failure.code,
      claim,
      operation,
      "hook",
      failure.journalWarning,
      failure.reason,
    );
  }

  private async refuseUnlockPromptOrigin(adapter: GuardAdapter, sessionId: string): Promise<GuardSideEventResult> {
    const code = "GUARD_PROMPT_ORIGIN_UNSUPPORTED";
    // No request_id: the only id here is the one typed in the prompt, and this
    // returns before any request-store read, so it is unverified text from a
    // non-user source.
    const journalWarning = await this.appendPlainDecision({
      protocol_version: 1,
      event: "decision",
      evaluation_stage: "hook",
      occurred_at: new Date(Date.now()).toISOString(),
      origin_adapter: adapter,
      session_id: sessionId,
      decision_code: code,
    });
    return this.sideDeny(code, "user_prompt_submit", undefined, journalWarning);
  }

  // Appends a plain (non-observation) decision row; returns the warning to surface.
  private async appendPlainDecision(event: GuardJournalEvent): Promise<"GUARD_JOURNAL_UNAVAILABLE" | undefined> {
    if (!this.decisionJournal) return this.journalConfigured ? "GUARD_JOURNAL_UNAVAILABLE" : undefined;
    try {
      await this.decisionJournal.append(event);
      return undefined;
    } catch {
      return "GUARD_JOURNAL_UNAVAILABLE";
    }
  }

  private sideDenyForStateFailure(
    cause: unknown,
    event: "user_prompt_submit" | "post_tool_use",
    context?: GuardPromptContext,
  ): GuardSideEventResult {
    const failure = this.stateFailure(cause);
    return this.sideDeny(failure.code, event, context, failure.journalWarning, failure.reason);
  }

  private async appendDecisionJournal(
    decision: GuardDecision,
    context: GuardDecisionJournalContext,
  ): Promise<GuardDecision> {
    const operation = context.operation;
    const claim = context.claim;
    const event = context.event;
    const requestId = decision.decision === "PERMIT_REQUIRED"
      ? decision.request_id
      : decision.decision === "ALLOW"
        ? decision.consumed_request_id
        : undefined;
    // An enforce ALLOW that never reached the permit boundary (all grants present,
    // claim-free read) settles the deadline here: after it expired, the deadline
    // deny was emitted, so no ALLOW is journaled.
    if (decision.decision === "ALLOW" && this.mode === "enforce" && this.options.decision_gate?.tryCommit() === false) {
      return decision;
    }
    const observedDenial = decision.decision === "ALLOW" ? this.observedDenialCodes.get(decision) : undefined;
    const journalEvent: GuardJournalEvent = {
      protocol_version: 1,
      event: "decision",
      evaluation_stage: operation?.evaluation_stage ?? "hook",
      occurred_at: new Date(Date.now()).toISOString(),
      ...(operation?.origin_adapter || event?.adapter
        ? { origin_adapter: operation?.origin_adapter ?? event!.adapter }
        : {}),
      ...(operation?.session_id || event?.session_id
        ? { session_id: operation?.session_id ?? event!.session_id }
        : {}),
      ...(operation?.task_id || claim?.task_id || (decision.decision === "DENY" && decision.task_id)
        ? { task_id: operation?.task_id ?? claim?.task_id ?? (decision.decision === "DENY" ? decision.task_id : undefined) }
        : {}),
      ...(operation?.claim_id || claim?.claim_id || (decision.decision === "DENY" && decision.claim_id)
        ? { claim_id: operation?.claim_id ?? claim?.claim_id ?? (decision.decision === "DENY" ? decision.claim_id : undefined) }
        : {}),
      ...(requestId ? { request_id: requestId } : {}),
      ...(operation ? {
        operation_digest: operation.digest,
        requirements: operation.requirements,
      } : {}),
      ...(decision.decision === "DENY" ? {
        decision_code: decision.code,
        ...(decision.reason ? { error_reason: decision.reason } : {}),
      } : {}),
      ...(observedDenial?.reason ? { error_reason: observedDenial.reason } : {}),
    };
    const observedCode = observedDenial?.code;
    const observation: GuardObservation | undefined = decision.decision === "ALLOW"
      ? decision.observed_decision === "PERMIT_REQUIRED"
        ? { observed_decision: "PERMIT_REQUIRED" }
        : decision.observed_decision === "DENY" && observedCode !== undefined
          ? { observed_decision: "DENY", decision_code: observedCode }
          : undefined
      : undefined;
    const requiresObservation = decision.decision === "ALLOW" && decision.observed_decision !== undefined;
    if (!requiresObservation) {
      return await this.appendPlainDecision(journalEvent) ? this.withJournalWarning(decision) : decision;
    }
    if (!this.decisionJournal || observation === undefined) return this.unrecordedAllow(decision, event?.adapter, observedCode);
    try {
      const result = await this.decisionJournal.appendObservedDecision(journalEvent, observation);
      return result.legacy_journal_warning ? this.withJournalWarning(decision) : decision;
    } catch {
      return this.unrecordedAllow(decision, event?.adapter, observedCode);
    }
  }

  // Observe only: an observation that cannot be made durable still allows, and
  // the loss is reported to the diagnostics file instead of denying every call.
  private async unrecordedAllow(
    decision: GuardDecision,
    adapter: GuardAdapter | undefined,
    code: GuardDenyCode | undefined,
  ): Promise<GuardDecision> {
    try {
      if (adapter) await this.options.record_diagnostic?.({ kind: "unrecorded_allow", adapter, ...(code ? { code } : {}) });
    } catch {
      // Diagnostics never change a decision.
    }
    return decision;
  }

  private withJournalWarning(decision: GuardDecision): GuardDecision {
    if (decision.journal_warning === "GUARD_JOURNAL_UNAVAILABLE") return decision;
    return GuardDecisionSchema.parse({
      ...decision,
      journal_warning: "GUARD_JOURNAL_UNAVAILABLE",
    });
  }

  private safeCommonEvent(value: unknown): ReturnType<typeof GuardCommonEventSchema.safeParse> {
    try {
      return GuardCommonEventSchema.safeParse(value);
    } catch {
      return GuardCommonEventSchema.safeParse(null);
    }
  }

  private safeVariant<T extends z.ZodTypeAny>(schema: T, value: unknown): ReturnType<T["safeParse"]> {
    try {
      return schema.safeParse(value) as ReturnType<T["safeParse"]>;
    } catch {
      return schema.safeParse(null) as ReturnType<T["safeParse"]>;
    }
  }

  private async observeStateAvailable(): Promise<boolean> {
    if (!this.options.inspect_guard_state) return false;
    try {
      return await this.options.inspect_guard_state() === true;
    } catch {
      return false;
    }
  }

  private async normalizationContext(
    resolvedTool: ResolvedGuardTool,
    claim: ActiveClaim,
    task: TaskRecord,
    inspection: GuardTaskInspection,
  ): Promise<NormalizeOperationContext | undefined> {
    let issue: NormalizeOperationContext["issue"];
    if (task.kind === "formal") {
      issue = { kind: "issue", id: task.issue_node_id };
    } else if (task.kind === "child") {
      let parent: TaskRecord;
      try {
        parent = await this.options.tasks.getTask(task.parent_task_id);
      } catch {
        return undefined;
      }
      if (parent.kind !== "formal" || parent.task_role !== "parent") return undefined;
      issue = { kind: "issue", id: parent.issue_node_id };
    }
    const command = resolvedTool.command;
    const board = command ? boardFromOwnedWrapper(command) : undefined;
    const notionDatabase = resolvedTool.notion_database_id
      ? { kind: "notion_database" as const, id: resolvedTool.notion_database_id }
      : undefined;
    return {
      evaluation_stage: "hook",
      task_id: claim.task_id,
      claim_id: claim.claim_id,
      session_id: claim.session_id,
      cwd_worktree_ref: claim.worktree_ref,
      trusted_worktree_path: inspection.worktree.path,
      repository: { kind: "repository", id: claim.repo_id },
      ...(issue ? { issue } : {}),
      ...(notionDatabase ? { notion_database: notionDatabase } : {}),
      ...(board ? { board } : {}),
    };
  }

  private ownershipDecision(
    context: EvaluationContext,
    requirements: readonly OperationRequirement[],
    activeClaims: readonly ActiveClaim[],
  ): GuardDenyCode | undefined {
    const current = ContractActiveClaimSchema.safeParse(context.claim);
    if (!current.success) return "GUARD_RESOURCE_AUTHORITY_UNAVAILABLE";
    for (const candidate of activeClaims) {
      const candidateContract = ContractActiveClaimSchema.safeParse(candidate);
      if (!candidateContract.success) return "GUARD_RESOURCE_AUTHORITY_UNAVAILABLE";
      if (candidate.claim_id === context.claim.claim_id) continue;
      for (const requirement of requirements) {
        const otherOwns = candidateContract.data.work_contract.grants
          .filter((entry) => sameResource(entry.resource, requirement.resource));
        if (otherOwns.length === 0) continue;
        const currentExclusive = current.data.work_contract.grants.some((entry) =>
          sameResource(entry.resource, requirement.resource) && entry.coordination === "exclusive");
        if (currentExclusive || otherOwns.some((entry) => entry.coordination === "exclusive")) {
          return "GUARD_RESOURCE_OWNED";
        }
      }
    }
    return undefined;
  }

  private deny(
    codeInput: GuardDenyCode,
    claim?: ActiveClaim,
    operation?: CanonicalOperation,
    boundary: ExecutionBoundary = "hook",
    journalWarning?: "GUARD_JOURNAL_UNAVAILABLE",
    reason?: ErrorReason,
  ): GuardDecision {
    const code = GuardDenyCodeSchema.parse(codeInput);
    if (this.mode === "observe" && !hardObserveCodes.has(code)) {
      const observed = GuardDecisionSchema.parse({
        decision: "ALLOW",
        operation_id: operation?.operation_id ?? newOperationId(),
        summary: operation?.summary ?? summaryByCode[code],
        execution_boundary: operation?.execution_boundary ?? boundary,
        observed_decision: "DENY",
        ...(journalWarning ? { journal_warning: journalWarning } : {}),
      });
      this.observedDenialCodes.set(observed, { code, ...(reason ? { reason } : {}) });
      return observed;
    }
    return this.hardDeny(code, claim, journalWarning, reason);
  }

  private hardDeny(
    code: GuardDenyCode,
    claim?: ActiveClaim,
    journalWarning?: "GUARD_JOURNAL_UNAVAILABLE",
    reason?: ErrorReason,
  ): GuardDecision {
    return GuardDecisionSchema.parse({
      decision: "DENY",
      code,
      ...(claim ? { task_id: claim.task_id, claim_id: claim.claim_id } : {}),
      summary: summaryByCode[code],
      ...(journalWarning ? { journal_warning: journalWarning } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  private sideDeny(
    codeInput: GuardDenyCode,
    event?: "user_prompt_submit" | "post_tool_use",
    context?: GuardPromptContext,
    journalWarning?: "GUARD_JOURNAL_UNAVAILABLE",
    reason?: ErrorReason,
  ): GuardSideEventResult {
    const code = GuardDenyCodeSchema.parse(codeInput);
    return GuardSideEventResultSchema.parse({
      status: "DENY",
      code,
      ...(event ? { event } : {}),
      summary: summaryByCode[code],
      ...(context ? { context } : {}),
      ...(journalWarning ? { journal_warning: journalWarning } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  private sideProtocolDeny(): GuardSideEventResult {
    return this.sideDeny("GUARD_PROTOCOL_MISMATCH");
  }
}

export interface GuardServiceComposition {
  readonly service: GuardService;
  readonly registry_mutation_lock: MutationLock;
}

/**
 * Production composition seam: the object returned for Registry writers is
 * the exact concrete MutationLock whose captured run method backs Guard.
 */
export function createGuardServiceComposition(
  registryMutationLock: MutationLock,
  options: Omit<GuardServiceOptions, "registry_mutation_barrier" | "guard_journal"> & {
    guard_journal: GuardJournal;
  },
): GuardServiceComposition {
  return composeGuardService(registryMutationLock, options, false);
}

/** Unit-fixture composition that cannot satisfy production provenance checks. */
export function createGuardServiceCompositionForTesting(
  registryMutationLock: MutationLock,
  options: Omit<GuardServiceOptions, "registry_mutation_barrier" | "guard_journal"> & {
    guard_journal: GuardJournal;
  },
): GuardServiceComposition {
  return composeGuardService(registryMutationLock, options, true);
}

function composeGuardService(
  registryMutationLock: MutationLock,
  options: Omit<GuardServiceOptions, "registry_mutation_barrier" | "guard_journal"> & {
    guard_journal: GuardJournal;
  },
  forTesting: boolean,
): GuardServiceComposition {
  const {
    guard_journal: guardJournal,
    guard_request_store: guardRequestStore,
    ...serviceOptions
  } = options;
  const journalAuthority = captureGuardJournal(guardJournal);
  const journalCoordinate = forTesting
    ? guardJournalHostCoordinateForTesting(guardJournal)
    : guardJournalHostCoordinate(guardJournal);
  const registryCoordinate = forTesting
    ? guardMutationLockHostCoordinateForTesting(registryMutationLock)
    : guardMutationLockHostCoordinate(registryMutationLock);
  const requestStoreAuthority = captureGuardRequestStore(guardRequestStore);
  const requestStoreCoordinate = guardRequestStore
    ? forTesting
      ? guardRequestStoreHostCoordinateForTesting(guardRequestStore)
      : guardRequestStoreHostCoordinate(guardRequestStore)
    : undefined;
  if (!journalAuthority || !journalCoordinate) {
    throw new TypeError("Guard service composition requires the concrete GuardJournal implementation");
  }
  if (!registryCoordinate || !sameGuardHostCoordinate(registryCoordinate, journalCoordinate)) {
    throw new TypeError("Guard service composition requires one normalized host state coordinate");
  }
  if (guardRequestStore &&
    (!requestStoreAuthority || !requestStoreCoordinate ||
      !sameGuardHostCoordinate(registryCoordinate, requestStoreCoordinate))) {
    throw new TypeError("Guard service composition requires concrete request state at the host coordinate");
  }
  const registryMutationBarrier = forTesting
    ? createGuardRegistryMutationBarrierForTesting(registryMutationLock)
    : createGuardRegistryMutationBarrier(registryMutationLock);
  return Object.freeze({
    service: new GuardService({
      ...serviceOptions,
      guard_journal: guardJournal,
      guard_request_store: guardRequestStore,
      registry_mutation_barrier: registryMutationBarrier,
    }),
    registry_mutation_lock: registryMutationLock,
  });
}
