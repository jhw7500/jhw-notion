import { isAbsolute, resolve } from "node:path";

import { z } from "zod/v3";

import type {
  Catalog,
  FormalTaskRegistration,
  RegisterFormalTaskInput,
  RegisterRepositoryInput,
  RegisterTemporaryTaskInput,
  RepositoryRegistration,
} from "./catalog.js";
import { ControlError } from "./errors.js";
import type { ResolvedProjectAssociation } from "./github-project.js";
import type { ProcessResult, ProcessRunOptions } from "./process.js";
import type { FormalTask, RepositoryRecord, TaskRecord, TemporaryTask } from "./schemas.js";
import { createSensitiveDataPolicy, type SensitiveDataPolicy } from "./sensitive-data.js";

const repoIdPattern = /^repo-[a-z0-9][a-z0-9-]{1,62}$/;
const projectIdPattern = /^prj-[a-z0-9][a-z0-9-]{1,62}$/;
const taskIdPattern = /^tsk-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const slugPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const githubNodeId = z.string().min(1).max(128).refine((value) => Buffer.byteLength(value, "utf8") <= 128);

const RepositoryResponseSchema = z.object({
  node_id: githubNodeId,
  full_name: z.string().regex(slugPattern),
  private: z.boolean(),
}).passthrough();

const IssueResponseSchema = z.object({
  node_id: githubNodeId,
  number: z.number().int().positive().safe(),
  html_url: z.string().url(),
  updated_at: z.string().datetime({ offset: true }),
  state: z.enum(["open", "closed"]),
  pull_request: z.unknown().optional(),
}).passthrough();

export interface GitHubSourceRunner {
  run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult>;
  runGh(args: string[], credential: "project" | "repo", options?: ProcessRunOptions): Promise<ProcessResult>;
}

export interface ProjectMembershipPort {
  requireProjectRepository(projectId: string, repoId: string): Promise<void>;
  resolveUniqueProjectForRepository(repoId: string): Promise<ResolvedProjectAssociation>;
}

export interface SourceCatalogPort {
  registerRepository(input: RegisterRepositoryInput): Promise<RepositoryRegistration>;
  getRepository(repoId: string): Promise<RepositoryRecord>;
  withPinnedRepositoryByGitHubNode<T>(
    githubNodeId: string,
    use: (repository: RepositoryRecord) => Promise<T>,
  ): Promise<T>;
  withPinnedRepositoryByGitHubNodeReadOnly?<T>(
    githubNodeId: string,
    use: (repository: RepositoryRecord) => Promise<T>,
  ): Promise<T>;
  withPinnedFormalTaskByGitHubNode<T>(
    githubNodeId: string,
    use: (task: FormalTask) => Promise<T>,
  ): Promise<T>;
  withPinnedFormalTaskByGitHubNodeReadOnly?<T>(
    githubNodeId: string,
    use: (task: FormalTask) => Promise<T>,
  ): Promise<T>;
  getTask(taskId: string): Promise<TaskRecord>;
  getTaskSourceRevision(taskId: string): Promise<string>;
  registerFormalTask(input: RegisterFormalTaskInput): Promise<FormalTaskRegistration>;
  registerTemporaryTask(input: RegisterTemporaryTaskInput): Promise<TemporaryTask>;
  promoteTemporaryTask(taskId: string, input: RegisterFormalTaskInput): Promise<FormalTask>;
}

export interface GitHubSourceServiceOptions {
  runner: GitHubSourceRunner;
  catalog: SourceCatalogPort | Catalog;
  projects: ProjectMembershipPort;
  sensitiveData?: SensitiveDataPolicy;
}

type ExplicitTaskCoordinateInput = {
  project_id: string;
  repo_id: string;
  resolve_from_checkout?: never;
};

type ResolvedTaskCoordinateInput = {
  resolve_from_checkout: true;
  project_id?: never;
  repo_id?: never;
};

export type TaskCoordinateInput = ExplicitTaskCoordinateInput | ResolvedTaskCoordinateInput;

type FormalTaskSourceInput = {
  repository_path: string;
  issue_url: string;
  expected_issue_node_id?: string;
  expected_issue_revision?: string;
};

export type RegisterFormalTaskFromSourceInput = FormalTaskSourceInput & (
  | (ExplicitTaskCoordinateInput & Pick<RegisterFormalTaskInput, "task_role" | "grants" | "dependencies">)
  | (ResolvedTaskCoordinateInput & Pick<RegisterFormalTaskInput, "task_role"> & {
      grants?: never;
      dependencies?: never;
    })
);

type TemporaryTaskSourceInput = Omit<
  RegisterTemporaryTaskInput,
  "project_id" | "repo_id" | "grants" | "dependencies"
> & { repository_path: string };

export type RegisterTemporaryTaskFromSourceInput = TemporaryTaskSourceInput & (
  | (ExplicitTaskCoordinateInput & Pick<RegisterTemporaryTaskInput, "grants" | "dependencies">)
  | (ResolvedTaskCoordinateInput & { grants?: never; dependencies?: never })
);

interface VerifiedTaskContext {
  project_id: string;
  repo_id: string;
  repository: RepositoryRecord;
  project_source_revision?: string;
}

interface VerifiedIssue {
  issue_node_id: string;
  issue_revision: string;
  issue_url: string;
  alias: string;
  state: "open" | "closed";
}

function issueRecord(issue: VerifiedIssue): Omit<RegisterFormalTaskInput, "project_id" | "repo_id"> {
  const { state: _state, ...record } = issue;
  return record;
}

export interface ExistingTaskContext {
  task: TaskRecord;
  alias: string;
  source_task_revision: string;
}

export interface ExistingFormalTaskResolution {
  task: FormalTask;
  alias: string;
}

export interface ResolvedTaskStatusContext {
  project_id: string;
  repo_id: string;
  repository_slug: string;
}

function parseJson<T>(stdout: string, schema: z.ZodType<T>, code: string): T {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new ControlError(code, "GitHub returned invalid JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ControlError(code, "GitHub response failed strict validation");
  return parsed.data;
}

function sameSlug(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function remoteLines(result: ProcessResult): string[] {
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

function assertTaskCoordinateShape(coordinates: TaskCoordinateInput): void {
  const hasResolver = "resolve_from_checkout" in coordinates;
  const hasProject = "project_id" in coordinates;
  const hasRepository = "repo_id" in coordinates;
  const resolved = hasResolver
    && coordinates.resolve_from_checkout === true
    && !hasProject
    && !hasRepository;
  const explicit = !hasResolver && hasProject && hasRepository;
  if (!resolved && !explicit) {
    throw new ControlError("INVALID_TASK_SCOPE", "Task coordinates must select exactly one mode");
  }
}

function assertResolvedContractBoundary(input: {
  resolve_from_checkout?: unknown;
  grants?: unknown;
  dependencies?: unknown;
}): void {
  if (input.resolve_from_checkout === true && ("grants" in input || "dependencies" in input)) {
    throw new ControlError("INVALID_TASK_SCOPE", "Checkout-resolved Tasks define their contract server-side");
  }
}

/** Parses only canonical GitHub checkout remotes and returns owner/name. */
export function githubSlugFromRemote(remote: string, sshOnly = false): string {
  const value = remote.trim();
  let match = value.match(/^git@github\.com:([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?$/);
  if (!match) {
    match = value.match(/^ssh:\/\/git@github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?$/);
  }
  if (!match && !sshOnly) {
    match = value.match(/^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?$/);
  }
  if (!match) {
    throw new ControlError(sshOnly ? "REGISTRY_REMOTE_NOT_SSH" : "INVALID_CHECKOUT_ORIGIN", "Remote is not a canonical GitHub URL");
  }
  return `${match[1]}/${match[2]}`;
}

export async function githubSlugFromCheckout(
  runner: Pick<GitHubSourceRunner, "run">,
  repositoryPath: string,
): Promise<string> {
  if (!isAbsolute(repositoryPath)) {
    throw new ControlError("INVALID_CHECKOUT_PATH", "Repository checkout path must be absolute");
  }
  const root = (await runner.run("git", ["rev-parse", "--show-toplevel"], { cwd: repositoryPath })).stdout.trim();
  if (!isAbsolute(root) || resolve(root) !== resolve(repositoryPath)) {
    throw new ControlError("CHECKOUT_ROOT_MISMATCH", "Repository path is not the exact checkout root");
  }
  const fetch = remoteLines(await runner.run(
    "git",
    ["remote", "get-url", "--all", "origin"],
    { cwd: repositoryPath },
  ));
  const push = remoteLines(await runner.run(
    "git",
    ["remote", "get-url", "--push", "--all", "origin"],
    { cwd: repositoryPath },
  ));
  if (fetch.length !== 1 || push.length !== 1) {
    throw new ControlError("AMBIGUOUS_CHECKOUT_ORIGIN", "Checkout must have one fetch and push URL");
  }
  const fetchSlug = githubSlugFromRemote(fetch[0]!);
  const pushSlug = githubSlugFromRemote(push[0]!);
  if (!sameSlug(fetchSlug, pushSlug)) {
    throw new ControlError("CHECKOUT_REMOTE_MISMATCH", "Checkout fetch and push remotes disagree");
  }
  return fetchSlug;
}

function issueCoordinates(issueUrl: string): { slug: string; number: number; canonicalUrl: string } {
  let url: URL;
  try {
    url = new URL(issueUrl);
  } catch {
    throw new ControlError("INVALID_ISSUE_URL", "Issue URL is invalid");
  }
  const match = url.pathname.match(/^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/issues\/([1-9][0-9]*)$/);
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password || url.search || url.hash || !match) {
    throw new ControlError("INVALID_ISSUE_URL", "Issue URL must be a canonical GitHub Issue URL");
  }
  const slug = `${match[1]}/${match[2]}`;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new ControlError("INVALID_ISSUE_URL", "Issue URL contains an unsafe Issue number");
  }
  return { slug, number, canonicalUrl: `https://github.com/${slug}/issues/${match[3]}` };
}

export class GitHubSourceService {
  private readonly sensitiveData: SensitiveDataPolicy;

  constructor(private readonly options: GitHubSourceServiceOptions) {
    this.sensitiveData = options.sensitiveData ?? createSensitiveDataPolicy();
  }

  async registerRepository(input: Pick<RegisterRepositoryInput, "repo_id" | "slug" | "allow_public"> & { repository_path: string }): Promise<RepositoryRegistration> {
    if (!repoIdPattern.test(input.repo_id) || !slugPattern.test(input.slug)) {
      throw new ControlError("INVALID_REPOSITORY", "Repository registration coordinates are invalid");
    }
    this.assertCheckoutSafe({ repo_id: input.repo_id, slug: input.slug }, input.repository_path);
    await this.verifyCheckout(input.repository_path, input.slug);
    const resolved = await this.resolveRepository(input.slug, input.allow_public === true);
    this.assertCheckoutSafe(resolved, input.repository_path);
    return this.options.catalog.registerRepository({
      repo_id: input.repo_id,
      slug: resolved.full_name,
      github_node_id: resolved.node_id,
      ...(input.allow_public === true ? { allow_public: true as const } : {}),
    });
  }

  async verifyPrivateRepository(slug: string): Promise<void> {
    if (!slugPattern.test(slug)) throw new ControlError("INVALID_REPOSITORY", "Repository slug is invalid");
    await this.resolveRepository(slug, false);
  }

  async registerFormalTask(input: RegisterFormalTaskFromSourceInput): Promise<FormalTaskRegistration> {
    const { repository_path: repositoryPath, ...formalRequest } = input;
    issueCoordinates(formalRequest.issue_url);
    this.assertCheckoutSafe(formalRequest, repositoryPath);
    assertTaskCoordinateShape(formalRequest);
    assertResolvedContractBoundary(formalRequest);
    const context = await this.requireContext(formalRequest, repositoryPath);
    const issue = await this.resolveIssue(context.repository, formalRequest.issue_url);
    this.assertCheckoutSafe(issue, repositoryPath);
    if (issue.state === "closed") throw new ControlError("TASK_COMPLETED", "Closed GitHub Issues cannot create Task ownership");
    if (formalRequest.expected_issue_node_id !== undefined && formalRequest.expected_issue_node_id !== issue.issue_node_id) {
      throw new ControlError("ISSUE_IDENTITY_MISMATCH", "Caller Issue node ID disagrees with the verified Issue");
    }
    if (formalRequest.expected_issue_revision !== undefined && formalRequest.expected_issue_revision !== issue.issue_revision) {
      throw new ControlError("ISSUE_REVISION_MISMATCH", "Caller Issue revision disagrees with the verified Issue");
    }
    const grants = formalRequest.resolve_from_checkout === true
      ? [{
          capability: "repo.modify" as const,
          resource: { kind: "repository" as const, id: context.repo_id },
          coordination: "shared" as const,
        }]
      : formalRequest.grants;
    const dependencies = formalRequest.resolve_from_checkout === true ? [] : formalRequest.dependencies;
    return this.options.catalog.registerFormalTask({
      project_id: context.project_id,
      repo_id: context.repo_id,
      ...issueRecord(issue),
      ...(input.task_role !== undefined ? { task_role: input.task_role } : {}),
      ...(grants !== undefined ? { grants } : {}),
      ...(dependencies !== undefined ? { dependencies } : {}),
    });
  }

  async registerTemporaryTask(input: RegisterTemporaryTaskFromSourceInput): Promise<TemporaryTask> {
    const { repository_path: repositoryPath, ...temporaryRequest } = input;
    this.assertCheckoutSafe(temporaryRequest, repositoryPath);
    assertTaskCoordinateShape(temporaryRequest);
    assertResolvedContractBoundary(temporaryRequest);
    const context = await this.requireContext(temporaryRequest, repositoryPath);
    const {
      project_id: _projectId,
      repo_id: _repoId,
      resolve_from_checkout: _resolve,
      grants: requestedGrants,
      dependencies,
      ...temporary
    } = temporaryRequest;
    const grants = temporaryRequest.resolve_from_checkout === true
      ? [{
          capability: "repo.modify" as const,
          resource: { kind: "repository" as const, id: context.repo_id },
          coordination: "shared" as const,
        }]
      : requestedGrants;
    const resolvedDependencies = temporaryRequest.resolve_from_checkout === true ? [] : dependencies;
    return this.options.catalog.registerTemporaryTask({
      ...temporary,
      project_id: context.project_id,
      repo_id: context.repo_id,
      ...(grants !== undefined ? { grants } : {}),
      ...(resolvedDependencies !== undefined ? { dependencies: resolvedDependencies } : {}),
    });
  }

  async withResolvedExistingFormalTask<T>(
    input: { repository_path: string; issue_url: string },
    use: (resolved: ExistingFormalTaskResolution) => Promise<T>,
  ): Promise<T> {
    issueCoordinates(input.issue_url);
    this.assertCheckoutSafe({ issue_url: input.issue_url }, input.repository_path);
    return this.withResolvedCheckoutContext(input.repository_path, async (context) => {
      const issue = await this.resolveIssue(context.repository, input.issue_url);
      this.assertCheckoutSafe(issue, input.repository_path);
      return this.options.catalog.withPinnedFormalTaskByGitHubNode(
        issue.issue_node_id,
        async (task) => {
          if (
            task.project_id !== context.project_id ||
            task.repo_id !== context.repo_id ||
            task.issue_node_id !== issue.issue_node_id ||
            task.issue_url !== issue.issue_url ||
            !task.aliases.includes(issue.alias)
          ) {
            throw new ControlError(
              "FORMAL_TASK_SOURCE_MISMATCH",
              "Verified Issue and canonical Task source disagree",
            );
          }
          const resolved = { task, alias: issue.alias };
          this.assertCheckoutSafe(resolved, input.repository_path);
          return use(resolved);
        },
      );
    });
  }

  async withResolvedExistingFormalTaskReadOnly<T>(
    input: { repository_path: string; issue_url: string },
    use: (resolved: ExistingFormalTaskResolution & { issue_state: VerifiedIssue["state"] }) => Promise<T>,
  ): Promise<T> {
    issueCoordinates(input.issue_url);
    this.assertCheckoutSafe({ issue_url: input.issue_url }, input.repository_path);
    return this.withResolvedCheckoutContextReadOnly(input.repository_path, async (context) => {
      const issue = await this.resolveIssue(context.repository, input.issue_url);
      this.assertCheckoutSafe(issue, input.repository_path);
      const readOnly = this.options.catalog.withPinnedFormalTaskByGitHubNodeReadOnly as
        | (<R>(githubNodeId: string, callback: (task: FormalTask) => Promise<R>) => Promise<R>)
        | undefined;
      if (!readOnly) throw new ControlError("REGISTRY_CORRUPT", "Read-only Task source resolver is unavailable");
      const invoke = <R>(callback: (task: FormalTask) => Promise<R>): Promise<R> =>
        readOnly.call(this.options.catalog, issue.issue_node_id, callback) as Promise<R>;
      return invoke<T>(async (task) => {
        if (
          task.project_id !== context.project_id || task.repo_id !== context.repo_id ||
          task.issue_node_id !== issue.issue_node_id || task.issue_url !== issue.issue_url ||
          !task.aliases.includes(issue.alias)
        ) throw new ControlError("FORMAL_TASK_SOURCE_MISMATCH", "Verified Issue and canonical Task source disagree");
        const resolved = { task, alias: issue.alias, issue_state: issue.state };
        this.assertCheckoutSafe(resolved, input.repository_path);
        return use(resolved);
      });
    });
  }

  /** Read the live Issue of a canonical formal Task. */
  async readFormalIssueState(task: FormalTask, repository: RepositoryRecord): Promise<VerifiedIssue["state"]> {
    const live = await this.readLiveRepository(repository.slug);
    this.assertRepositoryPolicy(live, repository);
    if (live.node_id !== repository.github_node_id) {
      throw new ControlError("REPOSITORY_IDENTITY_MISMATCH", "Repository Record and GitHub node disagree");
    }
    const issue = await this.resolveIssue(repository, task.issue_url);
    if (task.repo_id !== repository.id || issue.issue_node_id !== task.issue_node_id || !task.aliases.includes(issue.alias)) {
      throw new ControlError("FORMAL_TASK_SOURCE_MISMATCH", "Verified Issue and canonical Task source disagree");
    }
    return issue.state;
  }

  async withResolvedTaskStatusContext<T>(
    input: { repository_path: string },
    use: (context: ResolvedTaskStatusContext) => Promise<T>,
  ): Promise<T> {
    this.assertCheckoutSafe({}, input.repository_path);
    return this.withResolvedCheckoutContext(input.repository_path, async (context) => {
      const resolved = {
        project_id: context.project_id,
        repo_id: context.repo_id,
        repository_slug: context.repository.slug,
      };
      this.assertCheckoutSafe(resolved, input.repository_path);
      return use(resolved);
    });
  }

  async prepareExistingTask(input: { task_id: string; repository_path: string }): Promise<ExistingTaskContext> {
    if (!taskIdPattern.test(input.task_id)) throw new ControlError("INVALID_TASK_ID", "Task ID is invalid");
    this.assertCheckoutSafe({ task_id: input.task_id }, input.repository_path);
    let task = await this.options.catalog.getTask(input.task_id);
    this.assertCheckoutSafe(task, input.repository_path);
    const context = await this.requireContext(
      { project_id: task.project_id, repo_id: task.repo_id },
      input.repository_path,
    );
    if (task.kind === "formal") {
      issueCoordinates(task.issue_url);
      const issue = await this.resolveIssue(context.repository, task.issue_url);
      if (issue.issue_node_id !== task.issue_node_id) {
        throw new ControlError("ISSUE_IDENTITY_MISMATCH", "Canonical Task and verified Issue node ID disagree");
      }
      this.assertCheckoutSafe(issue, input.repository_path);
      if (issue.state === "closed") throw new ControlError("TASK_COMPLETED", "Closed formal Tasks cannot be resumed");
      task = (await this.options.catalog.registerFormalTask({
        project_id: task.project_id,
        repo_id: task.repo_id,
        ...issueRecord(issue),
        ...(task.task_role !== undefined ? { task_role: task.task_role } : {}),
        ...(task.work_contract !== undefined ? {
          grants: task.work_contract.grants,
          dependencies: task.work_contract.dependencies,
        } : {}),
      })).task;
    }
    if (task.kind === "temporary" && task.lifecycle === "completed") {
      throw new ControlError("TASK_COMPLETED", "Completed temporary Tasks cannot be resumed");
    }
    const alias = task.kind === "formal"
      ? task.aliases.find((candidate) => candidate === `${context.repository.slug}#${issueCoordinates(task.issue_url).number}`)
      : task.aliases[0];
    if (!alias) throw new ControlError("REGISTRY_CORRUPT", "Task has no usable canonical alias");
    return {
      task,
      alias,
      source_task_revision: await this.options.catalog.getTaskSourceRevision(task.id),
    };
  }

  async promoteTemporaryTask(input: {
    task_id: string;
    repository_path: string;
    issue_url: string;
    expected_issue_node_id?: string;
    expected_issue_revision?: string;
  }): Promise<FormalTask> {
    issueCoordinates(input.issue_url);
    const { repository_path: _repositoryPath, ...content } = input;
    this.assertCheckoutSafe(content, input.repository_path);
    const current = await this.options.catalog.getTask(input.task_id);
    this.assertCheckoutSafe(current, input.repository_path);
    const context = await this.requireContext(
      { project_id: current.project_id, repo_id: current.repo_id },
      input.repository_path,
    );
    const issue = await this.resolveIssue(context.repository, input.issue_url);
    this.assertCheckoutSafe(issue, input.repository_path);
    if (issue.state === "closed") throw new ControlError("TASK_COMPLETED", "Closed GitHub Issues cannot promote Task ownership");
    if (input.expected_issue_node_id !== undefined && input.expected_issue_node_id !== issue.issue_node_id) {
      throw new ControlError("ISSUE_IDENTITY_MISMATCH", "Caller Issue node ID disagrees with the verified Issue");
    }
    if (input.expected_issue_revision !== undefined && input.expected_issue_revision !== issue.issue_revision) {
      throw new ControlError("ISSUE_REVISION_MISMATCH", "Caller Issue revision disagrees with the verified Issue");
    }
    return this.options.catalog.promoteTemporaryTask(current.id, {
      project_id: current.project_id,
      repo_id: current.repo_id,
      ...issueRecord(issue),
    });
  }

  private async requireExplicitContext(
    projectId: string,
    repoId: string,
    repositoryPath: string,
  ): Promise<VerifiedTaskContext> {
    if (!projectIdPattern.test(projectId) || !repoIdPattern.test(repoId)) {
      throw new ControlError("INVALID_TASK_SCOPE", "Task Project/Repository coordinates are invalid");
    }
    const repository = await this.options.catalog.getRepository(repoId);
    this.assertCheckoutSafe(repository, repositoryPath);
    await this.options.projects.requireProjectRepository(projectId, repoId);
    const checkoutSlug = await this.checkoutSlug(repositoryPath);
    if (!sameSlug(checkoutSlug, repository.slug)) {
      throw new ControlError("CHECKOUT_REMOTE_MISMATCH", "Checkout origin disagrees with Repository Record");
    }
    const live = await this.readLiveRepository(repository.slug);
    this.assertCheckoutSafe(live, repositoryPath);
    this.assertRepositoryPolicy(live, repository);
    if (live.node_id !== repository.github_node_id) {
      throw new ControlError("REPOSITORY_IDENTITY_MISMATCH", "Repository Record and GitHub node disagree");
    }
    const context: VerifiedTaskContext = { project_id: projectId, repo_id: repoId, repository };
    this.assertCheckoutSafe(context, repositoryPath);
    return context;
  }

  private async requireContext(
    coordinates: TaskCoordinateInput,
    repositoryPath: string,
  ): Promise<VerifiedTaskContext> {
    if (coordinates.resolve_from_checkout === true) {
      return this.withResolvedCheckoutContext(repositoryPath, async (context) => context);
    }
    return this.requireExplicitContext(coordinates.project_id, coordinates.repo_id, repositoryPath);
  }

  private async withResolvedCheckoutContext<T>(
    repositoryPath: string,
    use: (context: VerifiedTaskContext) => Promise<T>,
  ): Promise<T> {
    const checkoutSlug = await this.checkoutSlug(repositoryPath);
    const live = await this.readLiveRepository(checkoutSlug);
    this.assertCheckoutSafe(live, repositoryPath);
    return this.options.catalog.withPinnedRepositoryByGitHubNode(live.node_id, async (repository) => {
      this.assertCheckoutSafe(repository, repositoryPath);
      if (!sameSlug(checkoutSlug, repository.slug) || !sameSlug(live.full_name, repository.slug)) {
        throw new ControlError("REPOSITORY_IDENTITY_MISMATCH", "Checkout, GitHub, and Registry disagree");
      }
      if (live.node_id !== repository.github_node_id) {
        throw new ControlError("REPOSITORY_IDENTITY_MISMATCH", "Repository node identity disagrees");
      }
      this.assertRepositoryPolicy(live, repository);
      const project = await this.options.projects.resolveUniqueProjectForRepository(repository.id);
      this.assertCheckoutSafe(project, repositoryPath);
      const context: VerifiedTaskContext = {
        project_id: project.project_id,
        repo_id: repository.id,
        repository,
        project_source_revision: project.source_revision,
      };
      this.assertCheckoutSafe(context, repositoryPath);
      return use(context);
    });
  }

  private async withResolvedCheckoutContextReadOnly<T>(repositoryPath: string, use: (context: VerifiedTaskContext) => Promise<T>): Promise<T> {
    const checkoutSlug = await githubSlugFromCheckout({
      run: (command, args, options) => this.options.runner.run(command, ["--no-optional-locks", ...args], options),
    }, repositoryPath);
    const live = await this.readLiveRepository(checkoutSlug);
    this.assertCheckoutSafe(live, repositoryPath);
    const pin = this.options.catalog.withPinnedRepositoryByGitHubNodeReadOnly as
      | (<R>(node: string, callback: (repository: RepositoryRecord) => Promise<R>) => Promise<R>) | undefined;
    if (!pin) throw new ControlError("REGISTRY_CORRUPT", "Read-only Repository source resolver is unavailable");
    return pin.call(this.options.catalog, live.node_id, async (repository) => {
      this.assertCheckoutSafe(repository, repositoryPath);
      if (!sameSlug(checkoutSlug, repository.slug) || !sameSlug(live.full_name, repository.slug) || live.node_id !== repository.github_node_id) {
        throw new ControlError("REPOSITORY_IDENTITY_MISMATCH", "Checkout, GitHub, and Registry disagree");
      }
      this.assertRepositoryPolicy(live, repository);
      const project = await this.options.projects.resolveUniqueProjectForRepository(repository.id);
      const context: VerifiedTaskContext = { project_id: project.project_id, repo_id: repository.id, repository, project_source_revision: project.source_revision };
      this.assertCheckoutSafe(context, repositoryPath);
      return use(context);
    }) as Promise<T>;
  }

  private async checkoutSlug(repositoryPath: string): Promise<string> {
    return githubSlugFromCheckout(this.options.runner, repositoryPath);
  }

  private async verifyCheckout(repositoryPath: string, expectedSlug: string): Promise<void> {
    const actualSlug = await this.checkoutSlug(repositoryPath);
    if (!sameSlug(actualSlug, expectedSlug)) {
      throw new ControlError("CHECKOUT_REMOTE_MISMATCH", "Checkout origin disagrees with requested Repository");
    }
  }

  private assertCheckoutSafe(value: unknown, repositoryPath: string): void {
    this.sensitiveData.assertSafe(value);
    createSensitiveDataPolicy({}, [repositoryPath]).assertSafe(value);
  }

  private async resolveRepository(slug: string, allowPublic: boolean): Promise<z.infer<typeof RepositoryResponseSchema>> {
    const resolved = await this.readLiveRepository(slug);
    if (!resolved.private && !allowPublic) {
      throw new ControlError("REPOSITORY_NOT_PRIVATE", "Phase 1A requires a private GitHub repository");
    }
    return resolved;
  }

  private async readLiveRepository(slug: string): Promise<z.infer<typeof RepositoryResponseSchema>> {
    const live = parseJson(
      (await this.options.runner.runGh(["api", `repos/${slug}`], "repo")).stdout,
      RepositoryResponseSchema,
      "INVALID_REPOSITORY_RESPONSE",
    );
    if (!sameSlug(live.full_name, slug)) {
      throw new ControlError("REPOSITORY_IDENTITY_MISMATCH", "GitHub repository slug disagrees");
    }
    this.sensitiveData.assertSafe(live);
    return live;
  }

  private assertRepositoryPolicy(
    live: z.infer<typeof RepositoryResponseSchema>,
    repository: RepositoryRecord,
  ): void {
    if (!live.private && repository.allow_public !== true) {
      throw new ControlError("REPOSITORY_NOT_PRIVATE", "Repository Record lacks public opt-in");
    }
  }

  private async resolveIssue(repository: RepositoryRecord, issueUrl: string): Promise<VerifiedIssue> {
    const requested = issueCoordinates(issueUrl);
    if (!sameSlug(requested.slug, repository.slug)) {
      throw new ControlError("ISSUE_REPOSITORY_MISMATCH", "Issue URL belongs to another Repository");
    }
    const issue = parseJson(
      (await this.options.runner.runGh(["api", `repos/${repository.slug}/issues/${requested.number}`], "repo")).stdout,
      IssueResponseSchema,
      "INVALID_ISSUE_RESPONSE",
    );
    if (issue.pull_request !== undefined || issue.number !== requested.number || issue.html_url !== requested.canonicalUrl) {
      throw new ControlError("ISSUE_IDENTITY_MISMATCH", "GitHub Issue coordinates disagree with the request");
    }
    const verified = {
      issue_node_id: issue.node_id,
      issue_revision: issue.updated_at,
      issue_url: requested.canonicalUrl,
      alias: `${repository.slug}#${issue.number}`,
      state: issue.state,
    };
    this.sensitiveData.assertSafe(verified);
    return verified;
  }
}
