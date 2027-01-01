import type { ControlConfig } from "./config.js";
import { ControlError } from "./errors.js";
import type { MutationLockPort, ProcessResult, ProcessRunOptions } from "./process.js";
import type { PreflightResult } from "./schemas.js";
import { z } from "zod/v3";
import { githubSlugFromRemote } from "./github-source.js";
import { createSensitiveDataPolicy, type SensitiveDataPolicy } from "./sensitive-data.js";
import { realpath } from "node:fs/promises";

export interface PreflightRunner {
  runGh(args: string[], credential: "project" | "repo", options?: ProcessRunOptions): Promise<ProcessResult>;
  run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult>;
}

export interface PreflightProjectPort {
  verifyFields(): Promise<void>;
  verifyPreflightItem(itemId: string): Promise<void>;
  readLastReviewed(itemId: string): Promise<string | undefined>;
  writeLastReviewed(itemId: string, date: string): Promise<void>;
  clearLastReviewed(itemId: string): Promise<void>;
}

export interface PreflightAuthorityPort {
  observeCommittedLegacy(): Promise<void>;
}

export interface PreflightNotionPort {
  verifyReadOnlyRoutes(): Promise<void>;
}

export interface PreflightRepositoryPort {
  verifyPrivateRepository(slug: string): Promise<void>;
}

export interface PreflightRegistryPort {
  assertReady(): Promise<unknown>;
}

export interface PreflightServiceOptions {
  config: ControlConfig;
  environment: NodeJS.ProcessEnv;
  runner: PreflightRunner;
  project: PreflightProjectPort;
  authority: PreflightAuthorityPort;
  notion: PreflightNotionPort;
  repository: PreflightRepositoryPort;
  registry: PreflightRegistryPort;
  /** The host-global registry.lock. Guard hooks wait on it, so it is held only in short sections. */
  registryLock: MutationLockPort;
  sensitiveData?: SensitiveDataPolicy;
  remoteUrl?: () => Promise<string>;
  pushRemoteUrl?: () => Promise<string>;
  registryRoot?: () => Promise<string>;
  today?: () => string;
}

// Keep this local schema separate from Project Record parsing: preflight
// deliberately performs an unchanged-body write, not record adoption.
const IssueResponseSchema = z.object({
  node_id: z.string().min(1).max(128),
  number: z.number().int().safe().positive(),
  html_url: z.string().max(512).url(),
  title: z.string(),
  body: z.string(),
  labels: z.array(z.object({ name: z.string().min(1) }).passthrough()),
}).passthrough();

function credentials(environment: NodeJS.ProcessEnv): void {
  const project = environment.GH_PROJECT_TOKEN;
  const repo = environment.GH_REPO_TOKEN;
  if (!project) throw new ControlError("MISSING_CREDENTIAL", "Missing host credential", { key: "GH_PROJECT_TOKEN" });
  if (!repo) throw new ControlError("MISSING_CREDENTIAL", "Missing host credential", { key: "GH_REPO_TOKEN" });
  if (project === repo) throw new ControlError("CREDENTIALS_NOT_SEPARATE", "Project and Registry credentials must be distinct");
}

function parseHeaderResponse(stdout: string): Set<string> {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  const header = blocks.find((block) => /^HTTP\/\S+ 2\d\d(?:\s|$)/m.test(block));
  if (!header) throw new ControlError("PROJECT_SCOPE_UNVERIFIABLE", "Unable to verify classic Project token scopes");
  const lines = header.split("\n");
  const scopeLines = lines.filter((line) => /^x-oauth-scopes\s*:/i.test(line));
  if (scopeLines.length !== 1) throw new ControlError("PROJECT_SCOPE_UNVERIFIABLE", "Project token scope response was missing or ambiguous");
  const raw = scopeLines[0]?.slice((scopeLines[0]?.indexOf(":") ?? -1) + 1) ?? "";
  return new Set(raw.split(",").map((scope) => scope.trim()).filter(Boolean));
}

function parseJson<T>(stdout: string, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, code: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new ControlError(code, "GitHub preflight returned invalid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ControlError(code, "GitHub preflight returned an invalid response shape");
  return parsed.data;
}

function restHeaders(): string[] {
  return ["-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10"];
}

function distinctProbeDate(original: string | undefined, proposed: string): string {
  if (original !== proposed) return proposed;
  const previous = new Date(`${proposed}T00:00:00.000Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

function rethrowProjectProbeFailure(cause: unknown): never {
  if (cause instanceof ControlError) throw cause;
  throw new ControlError("PREFLIGHT_PROJECT_INTEGRITY", "Project preflight fixture integrity could not be proven");
}

/**
 * Runs checks that do not use each other's result. It waits for all of them, so
 * a failed check never ends the command while another one still has something to
 * restore, and then reports the first failure in the order given.
 */
async function together<T extends unknown[]>(...checks: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  const settled = await Promise.allSettled(checks.map((check) => check()));
  return settled.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }) as T;
}

/** Live fail-closed probe for the intentionally split Project/Registry credentials. */
export class PreflightService {
  private readonly today: () => string;
  private readonly sensitiveData: SensitiveDataPolicy;

  constructor(private readonly options: PreflightServiceOptions) {
    if (!options.registry || typeof options.registry.assertReady !== "function") {
      throw new ControlError("INVALID_CONFIG", "Preflight requires the exact Registry readiness authority port");
    }
    if (typeof options.registryLock?.run !== "function") {
      throw new ControlError("INVALID_CONFIG", "Preflight requires the Registry lock port");
    }
    this.today = options.today ?? (() => new Date().toISOString().slice(0, 10));
    this.sensitiveData = options.sensitiveData ?? createSensitiveDataPolicy(options.environment, [
      options.config.registryDir,
      options.config.stateDir,
      options.config.worktreeRoot,
    ]);
  }

  private locked<T>(section: () => Promise<T>): Promise<T> {
    return this.options.registryLock.run(section, { command: "preflight" });
  }

  async run(): Promise<PreflightResult> {
    credentials(this.options.environment);
    if (this.options.config.registryRepository.split("/", 1)[0]?.toLowerCase() !== this.options.config.githubOwner.toLowerCase()) {
      throw new ControlError("UNSUPPORTED_REGISTRY_OWNER", "Personal Project fixture must be in a repository owned by the configured user");
    }
    const scopeResult = await this.options.runner.runGh([
      "api", "--include", "--silent", "/user", ...restHeaders(),
    ], "project");
    const scopes = parseHeaderResponse(scopeResult.stdout);
    if (scopes.has("repo")) throw new ControlError("PROJECT_TOKEN_HAS_REPO_SCOPE", "Project token must not expose repo scope");
    if (!scopes.has("project")) throw new ControlError("PROJECT_SCOPE_MISSING", "Project token must expose project scope");
    if (scopes.size !== 1) throw new ControlError("PROJECT_SCOPE_NOT_EXACT", "Project token must expose exactly project scope");

    await this.options.repository.verifyPrivateRepository(this.options.config.registryRepository);
    await together(
      () => this.locked(() => this.proveRegistry()),
      () => this.options.notion.verifyReadOnlyRoutes(),
    );
    // The fixtures are touched only after every prerequisite above has passed,
    // and written only after all of them have been read and verified.
    const [issue] = await together(
      () => this.readIssueFixture(),
      () => this.options.project.verifyFields(),
      () => this.verifyProjectFixture(),
    );
    await together(
      () => this.locked(() => this.probeProjectDate()),
      () => this.writeIssueUnchanged(issue),
      () => this.proveDryRunPush(),
    );

    return {
      status: "ready",
      checks: {
        credentials: "ok",
        authority: "ok",
        notion_guard: "ok",
        project: "ok",
        registry_repository: "ok",
        registry_issue: "ok",
        registry_git: "ok",
      },
    };
  }

  /** Runs inside the lock: it reads the Registry checkout and advances the authority cache. */
  private async proveRegistry(): Promise<void> {
    await this.options.registry.assertReady();

    const observedRoot = this.options.registryRoot
      ? await this.options.registryRoot()
      : (await this.options.runner.run("git", ["rev-parse", "--show-toplevel"], {
        cwd: this.options.config.registryDir,
      })).stdout.trim();
    let configuredRoot: string;
    let actualRoot: string;
    try {
      [configuredRoot, actualRoot] = this.options.registryRoot
        ? [this.options.config.registryDir, observedRoot]
        : await Promise.all([realpath(this.options.config.registryDir), realpath(observedRoot)]);
    } catch {
      throw new ControlError("REGISTRY_ROOT_MISMATCH", "Registry directory is not the exact Git checkout root");
    }
    if (configuredRoot !== actualRoot) {
      throw new ControlError("REGISTRY_ROOT_MISMATCH", "Registry directory is not the exact Git checkout root");
    }

    const remote = this.options.remoteUrl
      ? await this.options.remoteUrl()
      : (await this.options.runner.run("git", ["remote", "get-url", "--all", this.options.config.registryRemote], {
        cwd: this.options.config.registryDir,
      })).stdout.trim();
    const remoteLines = remote.split("\n").map((line) => line.trim()).filter(Boolean);
    if (remoteLines.length !== 1) throw new ControlError("AMBIGUOUS_REGISTRY_REMOTE", "Registry remote must have exactly one URL");
    const remoteSlug = githubSlugFromRemote(remoteLines[0] as string, true);
    if (remoteSlug.toLowerCase() !== this.options.config.registryRepository.toLowerCase()) {
      throw new ControlError("REGISTRY_REMOTE_MISMATCH", "Registry remote does not match configured repository identity");
    }
    const pushRemote = this.options.pushRemoteUrl
      ? await this.options.pushRemoteUrl()
      : this.options.remoteUrl
        ? await this.options.remoteUrl()
        : (await this.options.runner.run(
          "git",
          ["remote", "get-url", "--push", "--all", this.options.config.registryRemote],
          { cwd: this.options.config.registryDir },
        )).stdout.trim();
    const pushRemoteLines = pushRemote.split("\n").map((line) => line.trim()).filter(Boolean);
    if (pushRemoteLines.length !== 1) {
      throw new ControlError("AMBIGUOUS_REGISTRY_REMOTE", "Registry remote must have exactly one effective push URL");
    }
    const pushRemoteSlug = githubSlugFromRemote(pushRemoteLines[0] as string, true);
    if (pushRemoteSlug.toLowerCase() !== this.options.config.registryRepository.toLowerCase()) {
      throw new ControlError("REGISTRY_REMOTE_MISMATCH", "Registry push URL does not match configured repository identity");
    }

    const registryStatus = await this.options.runner.run(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      { cwd: this.options.config.registryDir },
    );
    if (registryStatus.stdout.length > 0) {
      throw new ControlError("REGISTRY_DIRTY", "Registry checkout must be clean before live preflight");
    }
    // assertReady() fetched the remote branch under this same lock, so its
    // remote-tracking ref is current without another network round trip.
    const localHead = (await this.options.runner.run("git", ["rev-parse", "HEAD"], {
      cwd: this.options.config.registryDir,
    })).stdout.trim();
    const remoteHead = (await this.options.runner.run(
      "git",
      ["rev-parse", `${this.options.config.registryRemote}/${this.options.config.registryBranch}`],
      { cwd: this.options.config.registryDir },
    )).stdout.trim();
    if (localHead !== remoteHead) {
      throw new ControlError("REMOTE_DIVERGED", "Registry checkout must equal the fetched remote branch head");
    }

    // The authority observation advances a monotonic host cache.  It is a
    // mutation and therefore must consume only a Registry checkout whose root,
    // remote identity, visibility, cleanliness, and fetched HEAD equality have
    // already been proven.  Otherwise a wrong/ahead checkout could poison the
    // cache and make the legitimate remote epoch look like a rollback.
    await this.options.authority.observeCommittedLegacy();
  }

  private issuePath(): string {
    return `repos/${this.options.config.registryRepository}/issues/${this.options.config.preflightRegistryIssueNumber}`;
  }

  private async readIssueFixture(): Promise<z.infer<typeof IssueResponseSchema>> {
    const issue = parseJson(
      (await this.options.runner.runGh(["api", this.issuePath(), ...restHeaders()], "repo")).stdout,
      IssueResponseSchema,
      "INVALID_PREFLIGHT_ISSUE",
    );
    this.sensitiveData.assertSafe(issue);
    const expectedIssueUrl = `https://github.com/${this.options.config.registryRepository}/issues/${this.options.config.preflightRegistryIssueNumber}`;
    if (
      issue.number !== this.options.config.preflightRegistryIssueNumber ||
      issue.html_url.toLowerCase() !== expectedIssueUrl.toLowerCase()
    ) throw new ControlError("INVALID_PREFLIGHT_ISSUE", "Registry preflight Issue identity does not match configuration");
    const fixtureLabels = new Set(issue.labels.map((label) => label.name));
    if (!fixtureLabels.has("trial") || fixtureLabels.has("project-record")) {
      throw new ControlError("INVALID_PREFLIGHT_ISSUE", "The Registry preflight Issue must be trial-only");
    }
    return issue;
  }

  private async verifyProjectFixture(): Promise<void> {
    try {
      await this.options.project.verifyPreflightItem(this.options.config.preflightProjectItemId);
    } catch (cause) {
      rethrowProjectProbeFailure(cause);
    }
  }

  private async writeIssueUnchanged(issue: z.infer<typeof IssueResponseSchema>): Promise<void> {
    const updated = parseJson(
      (await this.options.runner.runGh([
        "api", "--method", "PATCH", this.issuePath(), ...restHeaders(), "--raw-field", `body=${issue.body}`,
      ], "repo")).stdout,
      IssueResponseSchema,
      "INVALID_PREFLIGHT_ISSUE",
    );
    this.sensitiveData.assertSafe(updated);
    const updatedLabels = new Set(updated.labels.map((label) => label.name));
    if (
      updated.node_id !== issue.node_id ||
      updated.number !== issue.number ||
      updated.html_url.toLowerCase() !== issue.html_url.toLowerCase() ||
      updated.body !== issue.body ||
      !updatedLabels.has("trial") ||
      updatedLabels.has("project-record")
    ) {
      throw new ControlError("INVALID_PREFLIGHT_ISSUE", "Registry Issue unchanged-write verification failed");
    }
  }

  /** Runs inside the lock, so another preflight on this host cannot read or restore the probe date. */
  private async probeProjectDate(): Promise<void> {
    let original: string | undefined;
    try {
      original = await this.options.project.readLastReviewed(this.options.config.preflightProjectItemId);
    } catch (cause) {
      rethrowProjectProbeFailure(cause);
    }
    const probeDate = distinctProbeDate(original, this.today());
    let probeFailure: unknown;
    try {
      await this.options.project.writeLastReviewed(
        this.options.config.preflightProjectItemId,
        probeDate,
      );
      if (await this.options.project.readLastReviewed(this.options.config.preflightProjectItemId) !== probeDate) {
        throw new ControlError("PREFLIGHT_PROJECT_INTEGRITY", "Project date probe did not persist the requested value");
      }
    } catch (cause) {
      probeFailure = cause;
    } finally {
      try {
        if (original === undefined) await this.options.project.clearLastReviewed(this.options.config.preflightProjectItemId);
        else await this.options.project.writeLastReviewed(this.options.config.preflightProjectItemId, original);
        if (await this.options.project.readLastReviewed(this.options.config.preflightProjectItemId) !== original) {
          throw new Error("restore readback mismatch");
        }
      } catch {
        throw new ControlError("PREFLIGHT_RESTORE_FAILED", "Unable to restore the Project preflight fixture");
      }
    }
    if (probeFailure) {
      rethrowProjectProbeFailure(probeFailure);
    }
  }

  /**
   * Runs without the lock. Another command can push between reading HEAD and
   * asking the remote, which rejects this dry run although nothing is wrong,
   * so a failure counts only when it repeats inside the lock.
   */
  private async proveDryRunPush(): Promise<void> {
    const push = () => this.options.runner.run("git", ["push", "--dry-run", this.options.config.registryRemote, `HEAD:${this.options.config.registryBranch}`], {
      cwd: this.options.config.registryDir,
      sharedSshDirectory: this.options.config.stateDir,
    });
    try {
      await push();
    } catch (cause) {
      if (!(cause instanceof ControlError && cause.code === "COMMAND_FAILED")) throw cause;
      await this.locked(push);
    }
  }
}
