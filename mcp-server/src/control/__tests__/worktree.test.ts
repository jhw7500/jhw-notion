import { execFile as execFileCallback } from "node:child_process";
import { chmod, link, mkdir, readdir, readFile, realpath, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { ProcessRunner } from "../process.js";
import { ControlError } from "../errors.js";
import { WorktreeManager, worktreePlan } from "../worktree.js";
import type { ClaimHistory } from "../schemas.js";
import { configFor, git, makeRegistryFixture, type RegistryFixture } from "./helpers.js";

const fixtures: RegistryFixture[] = [];
const TASK_ID = "tsk-0198aabb-ccdd-7eef-8abc-0123456789ab";
const CLAIM_ID = "clm-0198aabb-ccdd-7eef-8abc-0123456789ab";
const CANONICAL_SLUG = "jhw7500/wlan";
const CANONICAL_ORIGIN = `https://github.com/${CANONICAL_SLUG}.git`;
const execFile = promisify(execFileCallback);

function claim(overrides: Record<string, string> = {}) {
  const plan = worktreePlan(TASK_ID, "wlan:tmp-20260813-01-fix");
  return {
    task_id: TASK_ID,
    task_alias: "wlan:tmp-20260813-01-fix",
    project_id: "prj-wlan",
    repo_id: "repo-wlan",
    claim_id: CLAIM_ID,
    session_id: "codex-a",
    host: "cantopsbuildserver",
    branch: plan.branch,
    worktree_ref: plan.worktree_ref,
    source_task_revision: "a".repeat(40),
    started_at: "2026-08-13T12:34:56.789Z",
    ...overrides,
  };
}

function takeover(previous = claim(), overrides: Record<string, string> = {}) {
  const successor = claim({
    claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac",
    session_id: "codex-successor",
    ...overrides,
  });
  const history: ClaimHistory = {
    ...previous,
    released_at: "2026-08-13T12:35:56.789Z",
    status: "taken-over",
    successor_claim_id: successor.claim_id,
  };
  return { history, successor };
}

function repairInput(previous = claim()) {
  return {
    task_id: previous.task_id,
    project_id: previous.project_id,
    repo_id: previous.repo_id,
    claim_id: previous.claim_id,
    branch: previous.branch,
    worktree_ref: previous.worktree_ref,
  };
}

async function editState(
  fixture: RegistryFixture,
  edit: (state: { worktrees: Record<string, { lifecycle: string }> }) => void,
): Promise<void> {
  const statePath = join(fixture.root, "state", "worktrees.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  edit(state);
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

async function worktreeFixture(): Promise<{
  fixture: RegistryFixture;
  repoDir: string;
  manager: WorktreeManager;
}> {
  const fixture = await makeRegistryFixture();
  fixtures.push(fixture);
  const repoDir = join(fixture.root, "source-repository");
  await git(fixture.root, "init", "--initial-branch=main", repoDir);
  await git(repoDir, "config", "user.name", "Phase1A Test");
  await git(repoDir, "config", "user.email", "phase1a@example.invalid");
  await writeFile(join(repoDir, "README.md"), "# Source\n", "utf8");
  await git(repoDir, "add", "README.md");
  await git(repoDir, "commit", "-m", "Initial source");
  await git(repoDir, "remote", "add", "origin", CANONICAL_ORIGIN);
  const config = configFor(fixture.registryDir);
  return { fixture, repoDir, manager: new WorktreeManager(config) };
}

async function worktreeFixtureWithHooks(hooks: {
  beforeSave?: () => void;
  afterPublish?: (statePath: string) => void | Promise<void>;
  syncPublishedFile?: () => void | Promise<void>;
  syncStateDirectory?: () => void | Promise<void>;
  afterSave?: () => void;
}): Promise<{
  fixture: RegistryFixture;
  repoDir: string;
  manager: WorktreeManager;
}> {
  const fixture = await makeRegistryFixture();
  fixtures.push(fixture);
  const repoDir = join(fixture.root, "source-repository");
  await git(fixture.root, "init", "--initial-branch=main", repoDir);
  await git(repoDir, "config", "user.name", "Phase1A Test");
  await git(repoDir, "config", "user.email", "phase1a@example.invalid");
  await writeFile(join(repoDir, "README.md"), "# Source\n", "utf8");
  await git(repoDir, "add", "README.md");
  await git(repoDir, "commit", "-m", "Initial source");
  const config = configFor(fixture.registryDir);
  const Constructor = WorktreeManager as unknown as new (
    config: ReturnType<typeof configFor>,
    runner: undefined,
    hooks: {
      beforeSave?: () => void;
      afterPublish?: (statePath: string) => void | Promise<void>;
      syncPublishedFile?: () => void | Promise<void>;
      syncStateDirectory?: () => void | Promise<void>;
      afterSave?: () => void;
    },
  ) => WorktreeManager;
  return { fixture, repoDir, manager: new Constructor(config, undefined, hooks) };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

describe("WorktreeManager", () => {
  it("reopens and rejects a published state file changed before durability sync", async () => {
    let corruptNextPublish = true;
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      afterPublish: async (statePath) => {
        if (!corruptNextPublish) return;
        corruptNextPublish = false;
        await writeFile(statePath, "{}\n", "utf8");
      },
    });

    await expect(manager.createOrReuse(claim(), repoDir)).rejects.toMatchObject({ code: "WORKTREE_STATE_WRITE_FAILED" });
    await expect(readFile(join(fixture.root, "state", "worktrees.json"), "utf8")).resolves.toBe("{}\n");
  });

  // The state file used to be reached by re-resolving the configured directory
  // for every check and every open. realpath followed an ancestor symlink that
  // the journal's helper had always refused, and each string path was resolved
  // again after the check that approved it.
  it("refuses a state directory reached through a symlinked ancestor", async () => {
    const fixture = await makeRegistryFixture();
    fixtures.push(fixture);
    const real = join(fixture.root, "real-state");
    await mkdir(real, { recursive: true, mode: 0o700 });
    await symlink(real, join(fixture.root, "linked-state"));
    const config = { ...configFor(fixture.registryDir), stateDir: join(fixture.root, "linked-state", "state") };
    const manager = new WorktreeManager(config);

    await expect(manager.inspect(claim())).rejects.toMatchObject({ code: "UNSAFE_STATE_PATH" });
  });

  it("refuses a filesystem root as its state directory", async () => {
    const fixture = await makeRegistryFixture();
    fixtures.push(fixture);
    const manager = new WorktreeManager({ ...configFor(fixture.registryDir), stateDir: "/" });

    await expect(manager.inspect(claim())).rejects.toMatchObject({ code: "UNSAFE_STATE_PATH" });
  });

  // The durability re-read is the part that used to open the path again, which
  // is what the anchor exists to stop. afterPublish fires between the rename
  // and that re-read, so swapping the directory there is the one window that
  // tells the two implementations apart: reading through the descriptor finds
  // the file on the inode it published to, while reopening the path finds a
  // directory that never received it.
  it("re-reads the state it published even when the directory is swapped underneath", async () => {
    let swapped = false;
    const fixture = await makeRegistryFixture();
    fixtures.push(fixture);
    const repoDir = join(fixture.root, "source-repository");
    await git(fixture.root, "init", "--initial-branch=main", repoDir);
    await git(repoDir, "config", "user.name", "Phase1A Test");
    await git(repoDir, "config", "user.email", "phase1a@example.invalid");
    await writeFile(join(repoDir, "README.md"), "# Source\n", "utf8");
    await git(repoDir, "add", "README.md");
    await git(repoDir, "commit", "-m", "Initial source");

    const anchored = join(fixture.root, "anchored-parent");
    const decoy = join(fixture.root, "decoy-parent");
    await mkdir(join(anchored, "state"), { recursive: true, mode: 0o700 });
    await mkdir(join(decoy, "state"), { recursive: true, mode: 0o700 });
    const config = { ...configFor(fixture.registryDir), stateDir: join(anchored, "state") };
    const Constructor = WorktreeManager as unknown as new (
      config: ReturnType<typeof configFor>,
      runner: undefined,
      hooks: { afterPublish?: (statePath: string) => void | Promise<void> },
    ) => WorktreeManager;
    // Creating publishes twice — pending-create, then active. Racing the last
    // one means no later save follows the configured path to the decoy, so the
    // decoy staying empty is itself part of the claim being made.
    let publishes = 0;
    const manager = new Constructor(config, undefined, {
      afterPublish: async () => {
        publishes += 1;
        if (publishes !== 2) return;
        swapped = true;
        await rename(anchored, join(fixture.root, "moved-parent"));
        await rename(decoy, anchored);
      },
    });

    await expect(manager.createOrReuse(claim(), repoDir)).resolves.toBeDefined();
    expect(swapped).toBe(true);

    const published = join(fixture.root, "moved-parent", "state", "worktrees.json");
    const state = JSON.parse(await readFile(published, "utf8")) as {
      worktrees: Record<string, { lifecycle: string }>;
    };
    expect(Object.values(state.worktrees).map((entry) => entry.lifecycle)).toEqual(["active"]);
    expect(await readdir(join(anchored, "state"))).toEqual([]);
  });

  // O_NONBLOCK keeps the open from hanging on a FIFO, so only the regular-file
  // check refuses it. The publish path already had this test; the read path
  // gained the same refusal in this change and needed its own.
  it("refuses a FIFO in place of the state file without blocking", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    await manager.createOrReuse(claim(), repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    await unlink(statePath);
    await execFile("mkfifo", [statePath]);

    const outcome = await Promise.race([
      manager.inspect(claim()).catch((cause: unknown) => cause),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 200)),
    ]);
    expect(outcome).toMatchObject({ code: "UNSAFE_STATE_PATH" });
  });

  // The read path gained these refusals; every other state file in the tree
  // already had them.
  it("refuses a state file that is not a private regular file", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    await manager.createOrReuse(claim(), repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    await link(statePath, join(fixture.root, "state", "worktrees.link"));

    await expect(manager.inspect(claim())).rejects.toMatchObject({ code: "UNSAFE_STATE_PATH" });
  });

  it("rejects a FIFO published state without blocking its type check", async () => {
    let fifoPath = "";
    let markFifoReady = (): void => undefined;
    const fifoReady = new Promise<void>((resolve) => { markFifoReady = resolve; });
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      afterPublish: async (statePath) => {
        fifoPath = await realpath(statePath);
        await unlink(fifoPath);
        await execFile("mkfifo", [fifoPath]);
        markFifoReady();
      },
    });
    const pending = manager.createOrReuse(claim(), repoDir).catch((cause: unknown) => cause);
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
    expect(outcome).toMatchObject({ code: "WORKTREE_STATE_WRITE_FAILED" });
  });

  it("rejects a published state when its post-rename directory sync fails", async () => {
    let reportedSaved = false;
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      syncStateDirectory: async () => { throw new Error("injected directory sync failure"); },
      afterSave: () => { reportedSaved = true; },
    });

    await expect(manager.createOrReuse(claim(), repoDir)).rejects.toMatchObject({ code: "WORKTREE_STATE_WRITE_FAILED" });

    expect(reportedSaved).toBe(false);
  });

  it("creates a deterministic logical worktree ref without placing an absolute path in the Claim", () => {
    const plan = worktreePlan(TASK_ID, "WLAN: Roaming/Fix");

    expect(plan.branch).toMatch(/^task\/0123456789ab-wlan-roaming-fix$/);
    expect(plan.worktree_ref).toBe("wt-0123456789ab-wlan-roaming-fix");
    expect(plan.worktree_ref).not.toContain("/");
  });

  it("stores absolute paths only in a private local mapping and reuses the matching same-host worktree", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const initial = claim();

    const created = await manager.createOrReuse(initial, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const stateMode = (await stat(statePath)).mode & 0o777;
    const stateDirMode = (await stat(join(fixture.root, "state"))).mode & 0o777;

    expect(created.reused).toBe(false);
    expect(created.path).toMatch(new RegExp(`^${fixture.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    expect(state.worktrees[initial.worktree_ref]).toMatchObject({
      task_id: initial.task_id,
      claim_id: initial.claim_id,
      path: created.path,
      repository_path: repoDir,
      branch: initial.branch,
      lifecycle: "active",
    });
    expect(stateMode).toBe(0o600);
    expect(stateDirMode).toBe(0o700);

    const replacement = claim({ claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac", session_id: "codex-b" });
    const reused = await manager.createOrReuse(replacement, repoDir);

    expect(reused).toMatchObject({ path: created.path, reused: true, branch: initial.branch });
    expect(JSON.parse(await readFile(statePath, "utf8")).worktrees[initial.worktree_ref].claim_id).toBe(
      replacement.claim_id,
    );
  });

  it("inspects an active mapped worktree after its original source checkout is removed", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const transientSource = join(fixture.root, "transient-source");
    await git(repoDir, "worktree", "add", "--detach", transientSource, "HEAD");
    const active = claim();
    const created = await manager.createOrReuse(active, transientSource);

    await git(repoDir, "worktree", "remove", transientSource);

    await expect(manager.inspect(active)).resolves.toMatchObject({
      path: created.path,
      repository_path: repoDir,
      worktree_ref: active.worktree_ref,
      branch: active.branch,
      dirty: false,
    });
  });

  it("removes an active worktree after its original source checkout is removed", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const transientSource = join(fixture.root, "transient-source");
    await git(repoDir, "worktree", "add", "--detach", transientSource, "HEAD");
    const active = claim();
    const created = await manager.createOrReuse(active, transientSource);

    await git(repoDir, "worktree", "remove", transientSource);

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    const state = JSON.parse(await readFile(join(fixture.root, "state", "worktrees.json"), "utf8"));
    expect(state.worktrees[active.worktree_ref]).toMatchObject({
      repository_path: repoDir,
      lifecycle: "removed",
    });
  });

  it("matches only the active Claim mapped to the exact current checkout", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);

    await expect(manager.claimsMappedToCheckout([active], created.path, CANONICAL_SLUG)).resolves.toEqual(new Set([active.claim_id]));
    await expect(manager.claimsMappedToCheckout([active], repoDir, CANONICAL_SLUG)).resolves.toEqual(new Set());
  });

  it("validates a mapped Claim in its own clone before classifying another clone of the same repository", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const canonicalOrigin = CANONICAL_ORIGIN;
    const independentClone = join(fixture.root, "independent-source-clone");
    await git(fixture.root, "clone", repoDir, independentClone);
    await git(independentClone, "remote", "set-url", "origin", canonicalOrigin);
    const active = claim();
    await manager.createOrReuse(active, repoDir);

    await expect(manager.claimsMappedToCheckout([active], independentClone, CANONICAL_SLUG)).resolves.toEqual(new Set());
  });

  it("rejects a self-consistent mapping owned by a different canonical repository", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const unrelated = join(fixture.root, "unrelated-source-repository");
    await git(fixture.root, "init", "--initial-branch=main", unrelated);
    await git(unrelated, "config", "user.name", "Phase1A Test");
    await git(unrelated, "config", "user.email", "phase1a@example.invalid");
    await writeFile(join(unrelated, "README.md"), "# Unrelated\n", "utf8");
    await git(unrelated, "add", "README.md");
    await git(unrelated, "commit", "-m", "Initial unrelated source");
    await git(unrelated, "remote", "add", "origin", "https://github.com/other-owner/other-repository.git");
    await git(unrelated, "branch", active.branch);
    await git(repoDir, "worktree", "remove", created.path);
    await git(unrelated, "worktree", "add", created.path, active.branch);

    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      worktrees: Record<string, { repository_path: string; repository_identity: string }>;
    };
    state.worktrees[active.worktree_ref].repository_path = unrelated;
    state.worktrees[active.worktree_ref].repository_identity = await realpath(join(unrelated, ".git"));
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");

    await expect(manager.claimsMappedToCheckout([active], repoDir, CANONICAL_SLUG)).rejects.toMatchObject({
      code: "WORKTREE_REPOSITORY_MISMATCH",
      details: { worktree_ref: active.worktree_ref },
    });
  });

  it.each([
    ["missing", async (repoDir: string) => git(repoDir, "remote", "remove", "origin")],
    ["noncanonical", async (repoDir: string) => git(repoDir, "remote", "set-url", "origin", "https://example.invalid/wlan.git")],
    ["multiple", async (repoDir: string) => git(repoDir, "remote", "set-url", "--add", "origin", "https://github.com/jhw7500/wlan-mirror.git")],
    ["divergent", async (repoDir: string) => git(repoDir, "remote", "set-url", "--push", "origin", "https://github.com/other-owner/other-repository.git")],
  ] as const)("bounds a mapping-owned checkout with %s origins to its worktree reference", async (_label, configureOrigin) => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await configureOrigin(repoDir);

    const error = await manager.claimsMappedToCheckout([active], created.path, CANONICAL_SLUG).catch((cause) => cause);
    expect(error).toMatchObject({
      code: "WORKTREE_REPOSITORY_MISMATCH",
      details: { worktree_ref: active.worktree_ref },
    });
    expect((error as ControlError).details).toEqual({ worktree_ref: active.worktree_ref });
  });

  it("rejects a stored repository path whose physical Git identity disagrees with the mapping", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const independentClone = join(fixture.root, "corrupt-mapping-source-clone");
    await git(fixture.root, "clone", repoDir, independentClone);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      worktrees: Record<string, { repository_path: string }>;
    };
    state.worktrees[active.worktree_ref].repository_path = independentClone;
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");

    await expect(manager.claimsMappedToCheckout([active], created.path, CANONICAL_SLUG)).rejects.toMatchObject({
      code: "WORKTREE_REPOSITORY_MISMATCH",
    });
  });

  it("does not treat another host's Claim as a local worktree match", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const remote = claim({ host: "other-host" });

    await expect(manager.claimsMappedToCheckout([remote], repoDir, CANONICAL_SLUG)).resolves.toEqual(new Set());
  });

  it("does not initialize state or worktree directories for a zero-Claim lookup", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const root = join(fixture.root, "worktrees");
    const stateDirectory = join(fixture.root, "state");

    await expect(manager.claimsMappedToCheckout([], repoDir, CANONICAL_SLUG)).resolves.toEqual(new Set());
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(stateDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects but does not chmod an insecure existing state directory during lookup", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const stateDirectory = join(fixture.root, "state");
    await mkdir(stateDirectory, { mode: 0o700 });
    await chmod(stateDirectory, 0o755);

    await expect(manager.claimsMappedToCheckout([], repoDir, CANONICAL_SLUG)).rejects.toMatchObject({
      code: "UNSAFE_STATE_PATH",
    });
    expect((await stat(stateDirectory)).mode & 0o777).toBe(0o755);
  });

  it("reports an absent local mapping without initializing state or worktree directories", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const root = join(fixture.root, "worktrees");
    const stateDirectory = join(fixture.root, "state");

    await expect(manager.claimsMappedToCheckout([claim()], repoDir, CANONICAL_SLUG)).rejects.toMatchObject({
      code: "WORKTREE_NOT_MAPPED",
    });
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(stateDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("names the unmapped Claim that blocks a checkout lookup without its session", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const mapped = claim();
    await manager.createOrReuse(mapped, repoDir);
    const blockingTask = "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac";
    const blocking = claim({
      task_id: blockingTask,
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac",
      ...worktreePlan(blockingTask, mapped.task_alias),
    });

    const error = await manager.claimsMappedToCheckout([mapped, blocking], repoDir, CANONICAL_SLUG).catch((cause) => cause);

    expect(error).toMatchObject({ code: "WORKTREE_NOT_MAPPED" });
    expect(error.details.conflicting_claim).toEqual({
      task_id: blocking.task_id,
      claim_id: blocking.claim_id,
      host: blocking.host,
      branch: blocking.branch,
      worktree_ref: blocking.worktree_ref,
      started_at: blocking.started_at,
    });
  });

  it("rejects malformed initialized state instead of treating it as absent", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const stateDirectory = join(fixture.root, "state");
    await mkdir(stateDirectory, { mode: 0o700 });
    await writeFile(join(stateDirectory, "worktrees.json"), "{}\n", { mode: 0o600 });

    await expect(manager.claimsMappedToCheckout([], repoDir, CANONICAL_SLUG)).rejects.toMatchObject({
      code: "INVALID_WORKTREE_STATE",
    });
  });

  it("does not chmod the configured worktree root during lookup", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const root = join(fixture.root, "worktrees");

    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    expect(created.path).toContain(root);
    await chmod(root, 0o755);
    await expect(manager.claimsMappedToCheckout([active], created.path, CANONICAL_SLUG)).resolves.toEqual(new Set([active.claim_id]));
    await expect(stat(root)).resolves.toMatchObject({ mode: expect.any(Number) });
    expect((await stat(root)).mode & 0o777).toBe(0o755);
  });

  it("rejects a corrupted worktree mapping claim generation", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    await manager.createOrReuse(active, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      worktrees: Record<string, { claim_id: string }>;
    };
    state.worktrees[active.worktree_ref].claim_id = "clm-0198aabb-ccdd-7eef-8abc-0123456789ac";
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");

    await expect(manager.claimsMappedToCheckout([active], repoDir, CANONICAL_SLUG)).rejects.toMatchObject({
      code: "WORKTREE_CLAIM_MISMATCH",
    });
  });

  it("refuses to remove a dirty worktree and removes a clean worktree without releasing its Claim", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await writeFile(join(created.path, "uncommitted.txt"), "dirty\n", "utf8");

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    await expect(stat(created.path)).resolves.toBeDefined();

    await writeFile(join(created.path, "uncommitted.txt"), "", "utf8");
    await git(created.path, "clean", "-fd");
    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes a worktree whose only residue is the expected local handoff copy", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await mkdir(join(created.path, ".ai"), { recursive: true });
    await writeFile(join(created.path, ".ai", "handoff.md"), "retry copy\n", "utf8");

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("still refuses removal when anything beyond the local handoff copy is dirty", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await mkdir(join(created.path, ".ai"), { recursive: true });
    await writeFile(join(created.path, ".ai", "handoff.md"), "retry copy\n", "utf8");
    await writeFile(join(created.path, "notes.txt"), "precious\n", "utf8");

    const error = await manager.removeIfSafe(active).catch((cause) => cause);
    expect(error).toMatchObject({ code: "WORKTREE_DIRTY" });
    expect((error as ControlError).details?.dirty_files).toEqual(
      expect.arrayContaining([".ai/handoff.md", "notes.txt"]),
    );
    await expect(stat(join(created.path, ".ai", "handoff.md"))).resolves.toBeDefined();
  });

  it("refuses removal for unexpected files inside the local handoff directory", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await mkdir(join(created.path, ".ai"), { recursive: true });
    await writeFile(join(created.path, ".ai", "extra.md"), "unexpected\n", "utf8");

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    await expect(stat(created.path)).resolves.toBeDefined();
  });

  it("removes a clean worktree whose repository tracks the handoff path without touching it early", async () => {
    const { repoDir, manager } = await worktreeFixture();
    await mkdir(join(repoDir, ".ai"), { recursive: true });
    await writeFile(join(repoDir, ".ai", "handoff.md"), "tracked copy\n", "utf8");
    await git(repoDir, "add", ".ai/handoff.md");
    await git(repoDir, "commit", "-m", "Track a handoff artifact");
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await expect(stat(join(created.path, ".ai", "handoff.md"))).resolves.toBeDefined();

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });
    await expect(stat(join(repoDir, ".ai", "handoff.md"))).resolves.toBeDefined();
  });

  it("refuses removal when a tracked handoff copy has uncommitted changes", async () => {
    const { repoDir, manager } = await worktreeFixture();
    await mkdir(join(repoDir, ".ai"), { recursive: true });
    await writeFile(join(repoDir, ".ai", "handoff.md"), "tracked copy\n", "utf8");
    await git(repoDir, "add", ".ai/handoff.md");
    await git(repoDir, "commit", "-m", "Track a handoff artifact");
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await writeFile(join(created.path, ".ai", "handoff.md"), "uncommitted edit\n", "utf8");

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    await expect(readFile(join(created.path, ".ai", "handoff.md"), "utf8")).resolves.toBe("uncommitted edit\n");
  });

  // The tolerance drops the copy and then tries to drop its directory. When a
  // tracked sibling lives there the rmdir fails with ENOTEMPTY, which must not
  // become an error: nothing was lost, and Git still decides about the rest.
  it("tolerates a handoff directory that a tracked sibling keeps non-empty", async () => {
    const { repoDir, manager } = await worktreeFixture();
    await mkdir(join(repoDir, ".ai"), { recursive: true });
    await writeFile(join(repoDir, ".ai", "keep.md"), "tracked sibling\n", "utf8");
    await git(repoDir, "add", ".ai/keep.md");
    await git(repoDir, "commit", "-m", "Track a sibling of the handoff copy");
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await writeFile(join(created.path, ".ai", "handoff.md"), "retry copy\n", "utf8");
    await expect(stat(join(created.path, ".ai", "keep.md"))).resolves.toBeDefined();

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(repoDir, ".ai", "keep.md"))).resolves.toBeDefined();
  });

  // The errno is the whole diagnosis when the drop fails, so it has to survive
  // into the error. A read-only `.ai` still lists for `git status` but refuses
  // the unlink, which is the only way to reach this branch without a fault
  // injector.
  it("reports why dropping the handoff copy failed", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const handoffDirectory = join(created.path, ".ai");
    await mkdir(handoffDirectory, { recursive: true });
    await writeFile(join(handoffDirectory, "handoff.md"), "retry copy\n", "utf8");
    await chmod(handoffDirectory, 0o500);

    try {
      await expect(manager.removeIfSafe(active)).rejects.toMatchObject({
        code: "WORKTREE_CLEANUP_FAILED",
        details: { errno: "EACCES" },
      });
    } finally {
      await chmod(handoffDirectory, 0o700);
    }
  });

  // Git still reports `?? .ai/handoff.md` for a symlinked copy, so the tolerance
  // applies and its regular-file guard is what refuses. The reason distinguishes
  // that from the plain dirty refusal the next test gets.
  it("refuses removal when the handoff copy itself is a symlink", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const outsideFile = join(fixture.root, "outside-handoff.md");
    await writeFile(outsideFile, "outside copy\n", "utf8");
    await mkdir(join(created.path, ".ai"), { recursive: true });
    await symlink(outsideFile, join(created.path, ".ai", "handoff.md"));

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({
      code: "WORKTREE_DIRTY",
      details: { reason: "handoff_copy_not_plain_file" },
    });
    await expect(stat(outsideFile)).resolves.toBeDefined();
  });

  // A symlinked `.ai` is reported as `?? .ai`, never as `?? .ai/handoff.md`, so
  // this never reaches the tolerance at all — it is refused as an ordinary dirty
  // worktree. Naming it after the guard would be reading the fixture, not Git.
  it("refuses removal for a symlinked handoff directory as ordinary dirty residue", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const outside = join(fixture.root, "outside-handoff");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "handoff.md"), "outside copy\n", "utf8");
    await symlink(outside, join(created.path, ".ai"));

    const error = await manager.removeIfSafe(active).catch((cause) => cause);
    expect(error).toMatchObject({ code: "WORKTREE_DIRTY" });
    expect((error as ControlError).details?.reason).toBeUndefined();
    expect((error as ControlError).details?.dirty_files).toEqual([".ai"]);
    await expect(stat(join(outside, "handoff.md"))).resolves.toBeDefined();
  });

  it("does not let a prior Claim generation inspect or remove a reused worktree", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const original = claim();
    const created = await manager.createOrReuse(original, repoDir);
    const replacement = claim({ claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac", session_id: "codex-b" });
    await manager.createOrReuse(replacement, repoDir);

    await expect(manager.removeIfSafe(original)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(stat(created.path)).resolves.toBeDefined();
  });

  it("prevalidates and CAS-rebinds an exact active same-host takeover without changing physical identity", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    const created = await manager.createOrReuse(previous, repoDir);
    const { history, successor } = takeover(previous);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const before = JSON.parse(await readFile(statePath, "utf8"));

    await expect(manager.assertTakeoverEligible(previous)).resolves.toBeUndefined();
    await expect(manager.rebindTakeover(history, successor)).resolves.toEqual({ changed: true });

    const after = JSON.parse(await readFile(statePath, "utf8"));
    const ref = previous.worktree_ref;
    expect(after.worktrees[ref]).toEqual({
      ...before.worktrees[ref],
      claim_id: successor.claim_id,
      session_id: successor.session_id,
    });
    await expect(manager.rebindTakeover(history, successor)).resolves.toEqual({ changed: false });
    expect(await readFile(statePath, "utf8")).toBe(`${JSON.stringify(after, null, 2)}\n`);
    await expect(manager.inspect(previous)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(manager.removeIfSafe(previous)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(manager.inspect(successor)).resolves.toMatchObject({ path: created.path });
  });

  it("refuses takeover when the exact local mapping is missing", async () => {
    const { manager } = await worktreeFixture();
    const previous = claim();
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "WORKTREE_NOT_MAPPED" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "WORKTREE_NOT_MAPPED" });
  });

  it.each([
    ["wrong stored Claim generation", "claim_id", "clm-0198aabb-ccdd-7eef-8abc-0123456789ad", "WORKTREE_CLAIM_MISMATCH"],
    ["wrong stored session", "session_id", "codex-other", "WORKTREE_CLAIM_MISMATCH"],
    ["wrong stored host", "host", "other-host", "WORKTREE_MAPPING_MISMATCH"],
    ["wrong stored Task", "task_id", "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac", "WORKTREE_MAPPING_MISMATCH"],
  ])("refuses takeover for %s", async (_name, field, value, code) => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees[previous.worktree_ref][field] = value;
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it.each(["path", "repository_path"] as const)("refuses takeover for a wrong stored %s", async (field) => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    if (field === "path") {
      const wrongPath = join(fixture.root, "worktrees", "wt-wrong-direct-path");
      await mkdir(wrongPath);
      state.worktrees[previous.worktree_ref].path = wrongPath;
    } else {
      state.worktrees[previous.worktree_ref].repository_path = `${repoDir}/../source-repository`;
    }
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);
    const code = field === "path" ? "WORKTREE_MAPPING_MISMATCH" : "WORKTREE_REPOSITORY_MISMATCH";

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("refuses takeover when the actual checkout branch disagrees with the Claim", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const previous = claim();
    const created = await manager.createOrReuse(previous, repoDir);
    await git(created.path, "switch", "-c", "task/unrelated-actual-branch");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "WORKTREE_BRANCH_MISMATCH" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "WORKTREE_BRANCH_MISMATCH" });
  });

  it("refuses takeover when the physical checkout belongs to another repository", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    const created = await manager.createOrReuse(previous, repoDir);
    await git(repoDir, "worktree", "remove", created.path);
    await git(fixture.root, "init", `--initial-branch=${previous.branch}`, created.path);
    await git(created.path, "config", "user.name", "Phase1A Test");
    await git(created.path, "config", "user.email", "phase1a@example.invalid");
    await writeFile(join(created.path, "README.md"), "# Impostor\n", "utf8");
    await git(created.path, "add", "README.md");
    await git(created.path, "commit", "-m", "Impostor checkout");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "WORKTREE_REPOSITORY_MISMATCH" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "WORKTREE_REPOSITORY_MISMATCH" });
  });

  it("refuses takeover when the mapping is already bound to a different successor", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees[previous.worktree_ref].claim_id = "clm-0198aabb-ccdd-7eef-8abc-0123456789ad";
    state.worktrees[previous.worktree_ref].session_id = "codex-different-successor";
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it.each([
    ["cross-host predecessor", { old: { host: "other-host" } }, "HOST_MISMATCH"],
    ["cross-host successor", { next: { host: "other-host" } }, "HOST_MISMATCH"],
    ["different predecessor session", { old: { session_id: "codex-wrong" } }, "WORKTREE_CLAIM_MISMATCH"],
    ["different successor task", { next: { task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac" } }, "WORKTREE_PLAN_MISMATCH"],
    ["different successor alias", { next: { task_alias: "control:other" } }, "WORKTREE_PLAN_MISMATCH"],
    ["different successor project", { next: { project_id: "prj-other" } }, "WORKTREE_MAPPING_MISMATCH"],
    ["different successor repository", { next: { repo_id: "repo-other" } }, "WORKTREE_MAPPING_MISMATCH"],
    ["different successor branch", { next: { branch: "task/other" } }, "WORKTREE_PLAN_MISMATCH"],
    ["different successor ref", { next: { worktree_ref: "wt-other" } }, "WORKTREE_PLAN_MISMATCH"],
    ["same successor generation", { next: { claim_id: CLAIM_ID } }, "WORKTREE_CLAIM_MISMATCH"],
    ["wrong direct successor link", { link: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad" }, "WORKTREE_CLAIM_MISMATCH"],
  ])("refuses takeover rebind for %s", async (_name, mutation, code) => {
    const { repoDir, manager } = await worktreeFixture();
    const stored = claim();
    await manager.createOrReuse(stored, repoDir);
    const previous = claim((mutation as { old?: Record<string, string> }).old);
    const { history, successor } = takeover(previous, (mutation as { next?: Record<string, string> }).next);
    if ((mutation as { link?: string }).link) history.successor_claim_id = (mutation as { link: string }).link;

    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code });
    await expect(manager.inspect(stored)).resolves.toBeDefined();
  });

  it.each(["pending-create", "pending-remove", "removed"] as const)(
    "refuses takeover rebind while the worktree lifecycle is %s",
    async (lifecycle) => {
      const { fixture, repoDir, manager } = await worktreeFixture();
      const previous = claim();
      await manager.createOrReuse(previous, repoDir);
      const statePath = join(fixture.root, "state", "worktrees.json");
      const state = JSON.parse(await readFile(statePath, "utf8"));
      state.worktrees[previous.worktree_ref].lifecycle = lifecycle;
      await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await chmod(statePath, 0o600);
      const { history, successor } = takeover(previous);

      await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({
        code: "WORKTREE_LIFECYCLE_MISMATCH",
      });
    },
  );

  it("refuses a duplicate Task/path/branch mapping without changing the exact owner", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await mkdir(join(fixture.root, "worktrees", "wt-duplicate-takeover"));
    state.worktrees["wt-duplicate-takeover"] = {
      ...state.worktrees[previous.worktree_ref],
      path: join(fixture.root, "worktrees", "wt-duplicate-takeover"),
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_AMBIGUOUS",
      details: {
        reason: "mapping_duplicate",
        worktree_ref: "wt-duplicate-takeover",
      },
    });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("refuses a lexically aliased duplicate path even when its other coordinates differ", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-aliased-takeover"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      branch: "task/unrelated",
      repository_identity: join(fixture.root, "unrelated-git-common"),
      path: `${join(fixture.root, "worktrees")}/alias/../${previous.worktree_ref}`,
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const { history, successor } = takeover(previous);

    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_AMBIGUOUS",
    });
  });

  it("refuses a physically aliased duplicate checkout even when its metadata lies", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    const created = await manager.createOrReuse(previous, repoDir);
    const aliasPath = join(fixture.root, "worktrees", "wt-physical-alias");
    await symlink(created.path, aliasPath);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-physical-alias"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      branch: "task/unrelated",
      repository_identity: join(fixture.root, "unrelated-git-common"),
      path: aliasPath,
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const { history, successor } = takeover(previous);

    const expected = {
      code: "WORKTREE_MAPPING_AMBIGUOUS",
      details: {
        reason: "mapping_target_invalid",
        worktree_ref: "wt-physical-alias",
      },
    };
    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject(expected);
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject(expected);
  });

  it("refuses an unrelated active mapping whose physical path escapes through an outward symlink", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const external = join(fixture.root, "external-worktree-alias");
    const aliasPath = join(fixture.root, "worktrees", "wt-outward-alias");
    await mkdir(external);
    await symlink(external, aliasPath);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-outward-alias"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      branch: "task/unrelated",
      repository_identity: join(fixture.root, "unrelated-git-common"),
      path: aliasPath,
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "WORKTREE_MAPPING_AMBIGUOUS" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "WORKTREE_MAPPING_AMBIGUOUS" });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("refuses an unrelated active mapping whose path is not a directory", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const filePath = join(fixture.root, "worktrees", "wt-file-alias");
    await writeFile(filePath, "not a checkout\n", "utf8");
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-file-alias"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      branch: "task/unrelated",
      repository_identity: join(fixture.root, "unrelated-git-common"),
      path: filePath,
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "WORKTREE_MAPPING_AMBIGUOUS" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "WORKTREE_MAPPING_AMBIGUOUS" });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("ignores a missing active mapping whose stored task, path, repository, and branch are unrelated", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const missingPath = join(fixture.root, "worktrees", "wt-missing-active");
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-missing-active"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      branch: "task/unrelated",
      repository_identity: join(fixture.root, "unrelated-git-common"),
      path: missingPath,
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).resolves.toBeUndefined();
    await expect(manager.rebindTakeover(history, successor)).resolves.toEqual({ changed: true });
    expect(await readFile(statePath, "utf8")).not.toBe(before);
  });

  it("refuses a missing unrelated mapping whose stored path is outside the worktree root", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-missing-outside"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      branch: "task/unrelated",
      repository_identity: join(fixture.root, "unrelated-git-common"),
      path: join(fixture.root, "outside-worktrees", "wt-missing-outside"),
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    const expected = {
      code: "WORKTREE_MAPPING_AMBIGUOUS",
      details: { reason: "mapping_target_invalid", worktree_ref: "wt-missing-outside" },
    };
    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject(expected);
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject(expected);
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("refuses a missing mapping on the takeover branch when repository identity cannot prove it unrelated", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-missing-same-branch"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      repo_id: "repo-unrelated",
      repository_identity: join(fixture.root, "missing-git-common"),
      path: join(fixture.root, "worktrees", "wt-missing-same-branch"),
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_AMBIGUOUS",
      details: { reason: "mapping_target_invalid", worktree_ref: "wt-missing-same-branch" },
    });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_AMBIGUOUS",
    });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("canonicalizes unrelated repository identities before branch uniqueness comparison", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const direct = state.worktrees[previous.worktree_ref];
    const aliasPath = join(fixture.root, "worktrees", "wt-repository-alias");
    await mkdir(aliasPath);
    const identityName = direct.repository_identity.split("/").at(-1);
    state.worktrees["wt-repository-alias"] = {
      ...direct,
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      repository_identity: `${direct.repository_identity}/../${identityName}`,
      path: aliasPath,
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "WORKTREE_MAPPING_AMBIGUOUS" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "WORKTREE_MAPPING_AMBIGUOUS" });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it.each([
    ["noncanonical Task ID", { task_id: "tsk-not-canonical" }],
    ["empty session", { session_id: "" }],
    ["empty host", { host: "" }],
    ["empty branch", { branch: "" }],
    ["relative repository identity", { repository_identity: ".git" }],
    ["unexpected field", { unexpected: true }],
  ])("rejects an unrelated mapping with %s as invalid state", async (_name, mutation) => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-malformed-unrelated"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      branch: "task/unrelated",
      path: join(fixture.root, "worktrees", "wt-malformed-unrelated"),
      ...mutation,
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "INVALID_WORKTREE_STATE" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "INVALID_WORKTREE_STATE" });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("permits an absent unrelated removed tombstone that aliases no takeover coordinate", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const unrelatedRepo = join(fixture.root, "unrelated-repository");
    await git(fixture.root, "init", "--initial-branch=main", unrelatedRepo);
    await git(unrelatedRepo, "config", "user.name", "Phase1A Test");
    await git(unrelatedRepo, "config", "user.email", "phase1a@example.invalid");
    await writeFile(join(unrelatedRepo, "README.md"), "# Unrelated\n", "utf8");
    await git(unrelatedRepo, "add", "README.md");
    await git(unrelatedRepo, "commit", "-m", "Initial unrelated source");
    const identity = (await git(unrelatedRepo, "rev-parse", "--git-common-dir")).trim();
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees["wt-removed-unrelated"] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      session_id: "codex-unrelated",
      branch: "task/unrelated",
      repository_path: unrelatedRepo,
      repository_identity: identity.startsWith("/") ? identity : join(unrelatedRepo, identity),
      path: join(fixture.root, "worktrees", "wt-removed-unrelated"),
      lifecycle: "removed",
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).resolves.toBeUndefined();
    await expect(manager.rebindTakeover(history, successor)).resolves.toEqual({ changed: true });
  });

  it("identifies the removed tombstone whose checkout has reappeared", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const staleRef = "wt-removed-present";
    const stalePath = join(fixture.root, "worktrees", staleRef);
    await mkdir(stalePath);
    state.worktrees[staleRef] = {
      ...state.worktrees[previous.worktree_ref],
      task_id: "tsk-0198aabb-ccdd-7eef-8abc-0123456789ac",
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
      session_id: "codex-removed",
      branch: "task/removed",
      path: stalePath,
      lifecycle: "removed",
    };
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_AMBIGUOUS",
      details: {
        reason: "removed_checkout_present",
        worktree_ref: staleRef,
      },
    });
  });

  it("refuses malformed base identity before laundering it through takeover", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees[previous.worktree_ref].base_sha = "";
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const { history, successor } = takeover(previous);

    await expect(manager.assertTakeoverEligible(previous)).rejects.toMatchObject({ code: "INVALID_WORKTREE_STATE" });
    await expect(manager.rebindTakeover(history, successor)).rejects.toMatchObject({ code: "INVALID_WORKTREE_STATE" });
  });

  it("retains old mapping bytes when takeover state persistence fails and converges on retry", async () => {
    let failNextSave = false;
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        if (!failNextSave) return;
        failNextSave = false;
        throw new Error("injected takeover state save failure");
      },
    });
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const before = await readFile(statePath, "utf8");
    const { history, successor } = takeover(previous);
    failNextSave = true;

    await expect(manager.rebindTakeover(history, successor)).rejects.toThrow("injected takeover state save failure");
    expect(await readFile(statePath, "utf8")).toBe(before);
    await expect(manager.rebindTakeover(history, successor)).resolves.toEqual({ changed: true });
    await expect(manager.rebindTakeover(history, successor)).resolves.toEqual({ changed: false });
  });

  it("recognizes a successor mapping after post-save failure and does not rewrite it", async () => {
    let failNextSave = false;
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      afterSave: () => {
        if (!failNextSave) return;
        failNextSave = false;
        throw new Error("injected takeover post-save failure");
      },
    });
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const { history, successor } = takeover(previous);
    failNextSave = true;

    await expect(manager.rebindTakeover(history, successor)).rejects.toThrow("injected takeover post-save failure");
    const successorBytes = await readFile(statePath, "utf8");
    await expect(manager.rebindTakeover(history, successor)).resolves.toEqual({ changed: false });
    expect(await readFile(statePath, "utf8")).toBe(successorBytes);
  });

  it("repairs an exact orphaned active mapping to an idempotent removed tombstone", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    const created = await manager.createOrReuse(previous, repoDir);
    await git(repoDir, "worktree", "remove", created.path);
    const statePath = join(fixture.root, "state", "worktrees.json");

    await expect(manager.repairOrphanedMapping(repairInput(previous))).resolves.toEqual({
      kind: "repair-mapping",
      claim_id: previous.claim_id,
      worktree_ref: previous.worktree_ref,
      lifecycle: "removed",
      changed: true,
    });
    const repaired = await readFile(statePath, "utf8");
    expect(JSON.parse(repaired).worktrees[previous.worktree_ref].lifecycle).toBe("removed");

    await expect(manager.repairOrphanedMapping(repairInput(previous))).resolves.toEqual({
      kind: "repair-mapping",
      claim_id: previous.claim_id,
      worktree_ref: previous.worktree_ref,
      lifecycle: "removed",
      changed: false,
    });
    expect(await readFile(statePath, "utf8")).toBe(repaired);
  });

  it("refuses repair while the exact checkout is present and preserves state bytes", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    await manager.createOrReuse(previous, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const before = await readFile(statePath, "utf8");

    await expect(manager.repairOrphanedMapping(repairInput(previous))).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_REPAIR_UNSAFE",
      details: { reason: "repair_checkout_present", worktree_ref: previous.worktree_ref },
    });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("refuses repair for a symlinked exact checkout and preserves state bytes", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    const created = await manager.createOrReuse(previous, repoDir);
    await git(repoDir, "worktree", "remove", created.path);
    const outside = join(fixture.root, "outside-repair-target");
    await mkdir(outside);
    await symlink(outside, created.path);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const before = await readFile(statePath, "utf8");

    await expect(manager.repairOrphanedMapping(repairInput(previous))).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_REPAIR_UNSAFE",
      details: { reason: "repair_checkout_unsafe", worktree_ref: previous.worktree_ref },
    });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("refuses repair for mismatched or uncertain exact mapping coordinates", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const previous = claim();
    const created = await manager.createOrReuse(previous, repoDir);
    await git(repoDir, "worktree", "remove", created.path);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees[previous.worktree_ref].lifecycle = "pending-remove";
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const before = await readFile(statePath, "utf8");

    await expect(manager.repairOrphanedMapping(repairInput(previous))).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_REPAIR_UNSAFE",
      details: { reason: "repair_lifecycle_uncertain", worktree_ref: previous.worktree_ref },
    });
    await expect(manager.repairOrphanedMapping({
      ...repairInput(previous),
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ad",
    })).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  it("detects a changed mapping at repair CAS and does not overwrite the newer bytes", async () => {
    const fixture = await makeRegistryFixture();
    fixtures.push(fixture);
    const repoDir = join(fixture.root, "source-repository");
    await git(fixture.root, "init", "--initial-branch=main", repoDir);
    await git(repoDir, "config", "user.name", "Phase1A Test");
    await git(repoDir, "config", "user.email", "phase1a@example.invalid");
    await writeFile(join(repoDir, "README.md"), "# Source\n", "utf8");
    await git(repoDir, "add", "README.md");
    await git(repoDir, "commit", "-m", "Initial source");
    const statePath = join(fixture.root, "state", "worktrees.json");
    let changeBeforeCas = false;
    const Constructor = WorktreeManager as unknown as new (
      config: ReturnType<typeof configFor>,
      runner: undefined,
      hooks: { beforeRepairCompareAndSwap?: () => void | Promise<void> },
    ) => WorktreeManager;
    const manager = new Constructor(configFor(fixture.registryDir), undefined, {
      beforeRepairCompareAndSwap: async () => {
        if (!changeBeforeCas) return;
        changeBeforeCas = false;
        const current = JSON.parse(await readFile(statePath, "utf8"));
        current.worktrees[claim().worktree_ref].session_id = "newer-session";
        await writeFile(statePath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
        await chmod(statePath, 0o600);
      },
    });
    const created = await manager.createOrReuse(claim(), repoDir);
    await git(repoDir, "worktree", "remove", created.path);
    changeBeforeCas = true;

    await expect(manager.repairOrphanedMapping(repairInput())).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_REPAIR_UNSAFE",
      details: { reason: "repair_state_changed", worktree_ref: claim().worktree_ref },
    });
    const current = JSON.parse(await readFile(statePath, "utf8"));
    expect(current.worktrees[claim().worktree_ref]).toMatchObject({
      session_id: "newer-session",
      lifecycle: "active",
    });
  });

  it("rejects actual ahead commits as unpushed before removal", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await writeFile(join(created.path, "committed.txt"), "commit\n", "utf8");
    await git(created.path, "add", "committed.txt");
    await git(created.path, "commit", "-m", "Task change");

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_UNPUSHED" });
    await expect(stat(created.path)).resolves.toBeDefined();
  });

  it("removes a worktree once the source checkout has integrated its commits", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await writeFile(join(created.path, "committed.txt"), "commit\n", "utf8");
    await git(created.path, "add", "committed.txt");
    await git(created.path, "commit", "-m", "Task change");

    // Unintegrated commits must still be refused.
    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_UNPUSHED" });

    await git(repoDir, "merge", "--ff-only", active.branch);

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true, lifecycle: "removed" });
  });

  it("refuses removal when the source checkout is detached instead of on a branch", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await writeFile(join(created.path, "committed.txt"), "commit\n", "utf8");
    await git(created.path, "add", "committed.txt");
    await git(created.path, "commit", "-m", "Task change");
    await git(repoDir, "merge", "--ff-only", active.branch);

    // Git allows detaching onto a branch another worktree holds, so parking the
    // checkout on the Task tip must not be read as integration.
    await git(repoDir, "checkout", "--detach", active.branch);
    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_UNPUSHED" });

    await git(repoDir, "checkout", "main");
    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });
  });

  it("accepts integration through a merge commit and keeps the Task branch restorable", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await writeFile(join(created.path, "committed.txt"), "commit\n", "utf8");
    await git(created.path, "add", "committed.txt");
    await git(created.path, "commit", "-m", "Task change");
    const taskTip = (await git(created.path, "rev-parse", "HEAD")).trim();

    // Diverge the checkout so integration can only be a real merge commit.
    await writeFile(join(repoDir, "MAIN.md"), "main\n", "utf8");
    await git(repoDir, "add", "MAIN.md");
    await git(repoDir, "commit", "-m", "Source change");
    await git(repoDir, "merge", "--no-ff", "-m", "Integrate task", active.branch);

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });

    // The whole safety argument rests on this: removal drops the checkout, not
    // the commits, so the worktree can be recreated from the surviving ref.
    expect(await git(repoDir, "branch", "--list", active.branch)).toContain(active.branch);
    expect((await git(repoDir, "rev-parse", active.branch)).trim()).toBe(taskTip);
  });

  it("allows removal of an upstream-tracking branch whose commits the checkout integrated", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    // An upstream that lacks the Task commits keeps ahead > 0 on that measure.
    await git(repoDir, "branch", "shared-base");
    await git(created.path, "branch", `--set-upstream-to=shared-base`, active.branch);
    await writeFile(join(created.path, "committed.txt"), "commit\n", "utf8");
    await git(created.path, "add", "committed.txt");
    await git(created.path, "commit", "-m", "Task change");

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_UNPUSHED" });

    await git(repoDir, "merge", "--ff-only", active.branch);

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true });
  });

  it("re-checks integration on the pending-remove resume rather than the commit count alone", async () => {
    let saves = 0;
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      afterSave: () => {
        saves += 1;
        if (saves === 3) throw new Error("state write failed before git remove");
      },
    });
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);

    await expect(manager.removeIfSafe(active)).rejects.toThrow("state write failed before git remove");
    await expect(stat(created.path)).resolves.toBeDefined();

    await writeFile(join(created.path, "committed.txt"), "commit\n", "utf8");
    await git(created.path, "add", "committed.txt");
    await git(created.path, "commit", "-m", "Task change after the pending intent");

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_UNPUSHED" });

    await git(repoDir, "merge", "--ff-only", active.branch);

    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true, lifecycle: "removed" });
  });

  it("persists pending-create before Git allocation so a post-create state-save failure is recoverable", async () => {
    let saves = 0;
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        saves += 1;
        if (saves === 2) throw new Error("state write failed after git create");
      },
    });
    const active = claim();

    await expect(manager.createOrReuse(active, repoDir)).rejects.toThrow("state write failed after git create");

    const state = JSON.parse(await readFile(join(fixture.root, "state", "worktrees.json"), "utf8"));
    expect(state.worktrees[active.worktree_ref]).toMatchObject({
      claim_id: active.claim_id,
      lifecycle: "pending-create",
    });
    await expect(stat(join(fixture.root, "worktrees", active.worktree_ref))).resolves.toBeDefined();
    const successor = claim({ claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac", session_id: "codex-successor" });
    await expect(manager.createOrReuse(successor, repoDir)).resolves.toMatchObject({ reused: true });
  });

  it("marks pending-remove before deletion and leaves a recoverable tombstone when post-remove state persistence fails", async () => {
    let saves = 0;
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        saves += 1;
        if (saves === 4) throw new Error("state write failed after git remove");
      },
    });
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);

    await expect(manager.removeIfSafe(active)).rejects.toThrow("state write failed after git remove");
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    const state = JSON.parse(await readFile(join(fixture.root, "state", "worktrees.json"), "utf8"));
    expect(state.worktrees[active.worktree_ref]).toMatchObject({ lifecycle: "pending-remove", claim_id: active.claim_id });
    const successor = claim({ claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac", session_id: "codex-successor" });
    await expect(manager.removeIfSafe(successor)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true, recovered: true, lifecycle: "removed" });
    await expect(manager.createOrReuse(successor, repoDir)).resolves.toMatchObject({ reused: false });
  });

  it("blocks a new Claim before a pending released generation is explicitly cleaned up", async () => {
    let saves = 0;
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        saves += 1;
        if (saves === 4) throw new Error("state write failed after git remove");
      },
    });
    const active = claim();
    await manager.createOrReuse(active, repoDir);
    await expect(manager.removeIfSafe(active)).rejects.toThrow("state write failed after git remove");

    await expect(manager.assertStartReady(active.task_id, active.task_alias)).rejects.toMatchObject({
      code: "WORKTREE_CLEANUP_REQUIRED",
      details: { task_id: active.task_id, worktree_ref: active.worktree_ref },
    });
    await expect(manager.createOrReuse(
      claim({ claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac", session_id: "codex-successor" }),
      repoDir,
    )).rejects.toMatchObject({ code: "WORKTREE_CLEANUP_REQUIRED" });
  });

  it("blocks a released active generation but permits the exact still-active Claim", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    await manager.createOrReuse(active, repoDir);

    await expect(manager.assertStartReady(active.task_id, active.task_alias, {
      claim_id: active.claim_id,
      worktree_ref: active.worktree_ref,
      disposition: "active",
    })).resolves.toBeUndefined();
    await expect(manager.assertStartReady(active.task_id, active.task_alias)).rejects.toMatchObject({
      code: "WORKTREE_CLEANUP_REQUIRED",
      details: { task_id: active.task_id, worktree_ref: active.worktree_ref },
    });
  });

  it("accepts the exact successor after a resumed worktree rebind lost its response", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const predecessor = claim();
    await manager.createOrReuse(predecessor, repoDir);
    const successor = claim({
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac",
      session_id: "codex-successor",
    });
    await manager.createOrReuse(successor, repoDir);

    await expect(manager.assertStartReady(predecessor.task_id, predecessor.task_alias, {
      claim_id: predecessor.claim_id,
      successor_claim_id: successor.claim_id,
      worktree_ref: predecessor.worktree_ref,
      disposition: "handoff",
    })).resolves.toBeUndefined();
  });

  it("finds pending cleanup for the same Task after its alias changes", async () => {
    let saves = 0;
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        saves += 1;
        if (saves === 4) throw new Error("state write failed after git remove");
      },
    });
    const active = claim();
    await manager.createOrReuse(active, repoDir);
    await expect(manager.removeIfSafe(active)).rejects.toThrow("state write failed after git remove");

    await expect(manager.assertStartReady(active.task_id, "owner/repository#77")).rejects.toMatchObject({
      code: "WORKTREE_CLEANUP_REQUIRED",
      details: { task_id: active.task_id, worktree_ref: active.worktree_ref },
    });
  });

  it("allows only the exact create-failed generation to reconcile pending creation", async () => {
    let saves = 0;
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        saves += 1;
        if (saves === 2) throw new Error("state write failed after git create");
      },
    });
    const active = claim();
    await expect(manager.createOrReuse(active, repoDir)).rejects.toThrow("state write failed after git create");

    await expect(manager.assertStartReady(active.task_id, active.task_alias)).rejects.toMatchObject({
      code: "WORKTREE_CREATE_PENDING",
    });
    await expect(manager.assertStartReady(active.task_id, active.task_alias, {
      claim_id: active.claim_id,
      worktree_ref: active.worktree_ref,
      disposition: "create-failed",
    })).resolves.toBeUndefined();
    await expect(manager.assertStartReady(active.task_id, active.task_alias, {
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac",
      worktree_ref: active.worktree_ref,
      disposition: "create-failed",
    })).rejects.toMatchObject({ code: "WORKTREE_CREATE_PENDING" });
  });

  it("refuses force-end while the exact Claim still has pending creation", async () => {
    let saves = 0;
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        saves += 1;
        if (saves === 2) throw new Error("state write failed after git create");
      },
    });
    const active = claim();
    await expect(manager.createOrReuse(active, repoDir)).rejects.toThrow("state write failed after git create");

    await expect(manager.assertForceEndEligible(active)).rejects.toMatchObject({ code: "WORKTREE_CREATE_PENDING" });
  });

  it("tells a mapped force-end target apart from one without any local record", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();

    await expect(manager.assertForceEndEligible(active)).resolves.toEqual({ mapped: false });
    await manager.createOrReuse(active, repoDir);
    await expect(manager.assertForceEndEligible(active)).resolves.toEqual({ mapped: true });
  });

  it("refuses to force-end an unmapped Claim while a checkout still occupies its worktree ref", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    await editState(fixture, (state) => { delete state.worktrees[active.worktree_ref]; });

    await expect(manager.assertForceEndEligible(active)).rejects.toMatchObject({
      code: "WORKTREE_NOT_MAPPED",
      details: { reason: "unmapped_checkout_present", worktree_ref: active.worktree_ref },
    });
    expect((await stat(created.path)).isDirectory()).toBe(true);
  });

  it.each(["file", "dangling symlink"] as const)(
    "refuses to force-end an unmapped Claim when a %s occupies its worktree ref",
    async (kind) => {
      const { fixture, manager } = await worktreeFixture();
      const active = claim();
      const root = join(fixture.root, "worktrees");
      await mkdir(root, { mode: 0o700 });
      const occupied = join(root, active.worktree_ref);
      if (kind === "file") await writeFile(occupied, "not a checkout\n");
      else await symlink(join(fixture.root, "missing-target"), occupied);

      await expect(manager.assertForceEndEligible(active)).rejects.toMatchObject({ code: "UNSAFE_WORKTREE_PATH" });
    },
  );

  it.each([
    ["pending-create", "WORKTREE_CREATE_PENDING"],
    ["pending-remove", "WORKTREE_REMOVE_PENDING"],
    ["removed", "WORKTREE_REMOVED"],
  ] as const)("refuses to force-end a Claim whose own worktree record is %s", async (lifecycle, code) => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    await manager.createOrReuse(active, repoDir);
    await editState(fixture, (state) => { state.worktrees[active.worktree_ref]!.lifecycle = lifecycle; });

    await expect(manager.assertForceEndEligible(active)).rejects.toMatchObject({ code });
  });

  it("refuses to force-end another host's unmapped Claim", async () => {
    const { manager } = await worktreeFixture();

    await expect(manager.assertForceEndEligible(claim({ host: "other-host" }))).rejects.toMatchObject({
      code: "HOST_MISMATCH",
    });
  });

  it.each(["active", "pending-create", "pending-remove"] as const)(
    "refuses to force-end an unmapped Claim while its Task keeps a %s record under another ref",
    async (lifecycle) => {
      const { fixture, repoDir, manager } = await worktreeFixture();
      const alias = "wlan:tmp-20260813-02-renamed";
      const other = claim({ task_alias: alias, ...worktreePlan(TASK_ID, alias) });
      await manager.createOrReuse(other, repoDir);
      await editState(fixture, (state) => { state.worktrees[other.worktree_ref]!.lifecycle = lifecycle; });

      await expect(manager.assertForceEndEligible(claim())).rejects.toMatchObject({
        code: "WORKTREE_MAPPING_AMBIGUOUS",
        details: { reason: "mapping_duplicate", worktree_ref: other.worktree_ref },
      });
    },
  );

  it("ignores a removed record of the same Task when it force-ends an unmapped Claim", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const alias = "wlan:tmp-20260813-02-renamed";
    const other = claim({ task_alias: alias, ...worktreePlan(TASK_ID, alias) });
    await manager.createOrReuse(other, repoDir);
    await manager.removeIfSafe(other);

    await expect(manager.assertForceEndEligible(claim())).resolves.toEqual({ mapped: false });
  });

  it("rejects a pending-create mapping that contradicts Handoff lifecycle evidence", async () => {
    let saves = 0;
    const { repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        saves += 1;
        if (saves === 2) throw new Error("state write failed after git create");
      },
    });
    const active = claim();
    await expect(manager.createOrReuse(active, repoDir)).rejects.toThrow("state write failed after git create");

    await expect(manager.assertStartReady(active.task_id, active.task_alias, {
      claim_id: active.claim_id,
      worktree_ref: active.worktree_ref,
      disposition: "handoff",
    })).rejects.toMatchObject({ code: "WORKTREE_CREATE_PENDING" });
  });

  it("cleans up only the exact released same-host generation and is idempotent", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const history: ClaimHistory = {
      ...active,
      released_at: "2026-08-13T12:35:56.789Z",
      status: "completed",
      outcome: "done",
      head_sha: "a".repeat(40),
      validation_summary: "tests: pass",
    };

    await expect(manager.cleanupReleased(history)).resolves.toMatchObject({ removed: true, lifecycle: "removed" });
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(manager.cleanupReleased(history)).resolves.toEqual({ removed: true, recovered: true, lifecycle: "removed" });
    await expect(manager.assertStartReady(active.task_id, active.task_alias)).resolves.toBeUndefined();

    await expect(manager.cleanupReleased({ ...history, claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac" }))
      .rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(manager.cleanupReleased({ ...history, host: "another-host" }))
      .rejects.toMatchObject({ code: "HOST_MISMATCH" });
  });

  it("requires source ancestry for released Handoff cleanup even when upstream reports zero ahead", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const copy = join(created.path, ".ai", "handoff.md");
    await mkdir(join(created.path, ".ai"));
    await writeFile(copy, "verified fixture handoff");
    await git(created.path, "commit", "--allow-empty", "-m", "Only on Task branch");
    const tip = (await git(created.path, "rev-parse", "HEAD")).trim();
    await git(repoDir, "update-ref", `refs/remotes/origin/${active.branch}`, tip);
    await git(created.path, "branch", "--set-upstream-to", `origin/${active.branch}`, active.branch);
    const history: ClaimHistory = {
      ...active,
      status: "handoff",
      released_at: "2026-08-13T12:35:56.789Z",
      handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
      head_sha: tip,
    };
    const options = { closedHandoff: { content: "verified fixture handoff", revalidate: async () => undefined } };
    expect((await manager.inspect(active)).ahead).toBe(0);
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({
      code: "WORKTREE_UNPUSHED", details: { reason: "integration_untrusted" },
    });
    await git(repoDir, "checkout", "--detach", tip);
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({
      code: "WORKTREE_UNPUSHED", details: { reason: "integration_untrusted" },
    });
    await git(repoDir, "checkout", "main");
    await git(repoDir, "merge", "--ff-only", active.branch);
    await expect(manager.cleanupReleased({ ...history, head_sha: "a".repeat(40) }, options)).rejects.toMatchObject({
      code: "WORKTREE_CLEANUP_NOT_ALLOWED", details: { reason: "snapshot_changed" },
    });
    expect(await readFile(copy, "utf8")).toBe("verified fixture handoff");
  });

  it.each(["dirty", "source moved", "modified copy"] as const)(
    "rechecks released Handoff files and source after persisting pending removal (%s)",
    async (change) => {
      const { repoDir, manager } = await worktreeFixture();
      const active = claim();
      const created = await manager.createOrReuse(active, repoDir);
      const copy = join(created.path, ".ai", "handoff.md");
      await mkdir(join(created.path, ".ai"));
      await writeFile(copy, "verified fixture handoff");
      const history: ClaimHistory = {
        ...active,
        status: "handoff",
        released_at: "2026-08-13T12:35:56.789Z",
        handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
        head_sha: (await git(created.path, "rev-parse", "HEAD")).trim(),
      };
      let validations = 0;
      const revalidate = async () => {
        if (++validations !== 2) return;
        if (change === "dirty") await writeFile(join(created.path, "operator.txt"), "operator data");
        if (change === "source moved") await git(repoDir, "commit", "--allow-empty", "-m", "Concurrent source commit");
        if (change === "modified copy") await writeFile(copy, "modified by operator");
      };
      await expect(manager.cleanupReleased(history, {
        closedHandoff: { content: "verified fixture handoff", revalidate },
      })).rejects.toMatchObject(change === "source moved"
        ? { code: "WORKTREE_CLEANUP_NOT_ALLOWED", details: { reason: "snapshot_changed" } }
        : { code: "WORKTREE_DIRTY" });
      await expect(manager.recoveryStatus(active)).resolves.toMatchObject({
        lifecycle: "pending-remove", path_exists: true,
      });
      const expectedCopy = change === "modified copy" ? "modified by operator" : "verified fixture handoff";
      expect(await readFile(copy, "utf8")).toBe(expectedCopy);

      await expect(manager.cleanupReleased(history, {
        closedHandoff: { content: "verified fixture handoff", revalidate: async () => {
          throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Issue reopened", { reason: "handoff_issue_open" });
        } },
      })).rejects.toMatchObject({ code: "WORKTREE_CLEANUP_NOT_ALLOWED", details: { reason: "handoff_issue_open" } });
      await expect(manager.recoveryStatus(active)).resolves.toMatchObject({ lifecycle: "active", path_exists: true });
      expect(await readFile(copy, "utf8")).toBe(expectedCopy);
    },
  );

  it.each([".gitignore", "info/exclude", "core.excludesFile"] as const)(
    "archives released Handoff with ignored operator data from %s",
    async (ignoreSource) => {
      const { fixture, repoDir, manager } = await worktreeFixture();
      const rules = ".ai/\n.operator/\n";
      if (ignoreSource === ".gitignore") {
        await writeFile(join(repoDir, ".gitignore"), rules);
        await git(repoDir, "add", ".gitignore");
        await git(repoDir, "commit", "-m", "Ignore local artifacts");
      } else if (ignoreSource === "info/exclude") {
        await writeFile(join(repoDir, ".git", "info", "exclude"), rules);
      } else {
        const excludes = join(fixture.root, "global-ignore");
        await writeFile(excludes, rules);
        await git(repoDir, "config", "core.excludesFile", excludes);
      }

      const active = claim();
      const { path } = await manager.createOrReuse(active, repoDir);
      await mkdir(join(path, ".ai"));
      const copy = join(path, ".ai", "handoff.md");
      const content = "committed handoff";
      const changed = "operator's later handoff notes";
      await writeFile(copy, changed);
      const history: ClaimHistory = {
        ...active,
        status: "handoff",
        released_at: "2026-08-13T12:35:56.789Z",
        handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
        head_sha: (await git(path, "rev-parse", "HEAD")).trim(),
      };
      const cleanup = (revalidate: () => Promise<void> = async () => undefined) =>
        manager.cleanupReleased(history, { closedHandoff: { content, revalidate } });
      expect(await git(path, "status", "--porcelain", "--untracked-files=all")).toBe("");
      await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({
        target: "blocked", reason: "handoff_copy_mismatch",
      });
      await expect(cleanup()).rejects.toMatchObject({
        code: "WORKTREE_DIRTY", details: { reason: "handoff_copy_mismatch" },
      });
      expect(await readFile(copy, "utf8")).toBe(changed);

      await writeFile(copy, content);
      await mkdir(join(path, ".operator"));
      const other = join(path, ".operator", "notes.txt");
      const operatorData = "uncommitted operator notes";
      await writeFile(other, operatorData);
      expect(await git(path, "status", "--porcelain", "--untracked-files=all")).toBe("");
      await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({ target: "matched" });
      await expect(manager.releasedCleanupStatus({
        ...history, head_sha: "f".repeat(40),
      }, content)).resolves.toMatchObject({ target: "blocked", reason: "worktree_head_changed" });
      const untracked = join(path, "untracked.txt");
      await writeFile(untracked, "untracked notes");
      await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({
        target: "blocked", reason: "worktree_dirty",
      });
      await expect(cleanup()).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
      await unlink(untracked);

      const original = await stat(path, { bigint: true });
      let verifications = 0;
      await expect(cleanup(async () => {
        if (++verifications === 2) await writeFile(join(path, ".operator", "late.txt"), "late operator data");
      })).resolves.toMatchObject({
        removed: true, lifecycle: "removed", cleanup_policy: "handoff-archive", archive_ref: active.claim_id,
      });
      await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
      const archive = join(configFor(fixture.registryDir).worktreeRoot, ".handoff-archive", active.claim_id);
      const archived = await stat(archive, { bigint: true });
      expect([archived.dev, archived.ino]).toEqual([original.dev, original.ino]);
      expect(await readFile(join(archive, ".ai", "handoff.md"), "utf8")).toBe(content);
      expect(await readFile(join(archive, ".operator", "notes.txt"), "utf8")).toBe(operatorData);
      expect(await readFile(join(archive, ".operator", "late.txt"), "utf8")).toBe("late operator data");
    },
  );

  it("refuses released Handoff cleanup when Git omits an ignored special file", async () => {
    const { repoDir, manager } = await worktreeFixture();
    await writeFile(join(repoDir, ".git", "info", "exclude"), ".operator/\n");
    const active = claim();
    const { path } = await manager.createOrReuse(active, repoDir);
    const directory = join(path, ".operator");
    const pipe = join(directory, "notification.fifo");
    await mkdir(directory);
    await execFile("mkfifo", [pipe]);
    const history: ClaimHistory = {
      ...active,
      status: "handoff",
      released_at: "2026-08-13T12:35:56.789Z",
      handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
      head_sha: (await git(path, "rev-parse", "HEAD")).trim(),
    };
    const content = "committed handoff";
    expect(await git(path, "status", "--porcelain", "--untracked-files=all", "--ignored=traditional")).toBe("");
    await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({
      target: "blocked", reason: "handoff_residue", dirty_files: [".operator/notification.fifo"],
    });
    await expect(manager.cleanupReleased(history, {
      closedHandoff: { content, revalidate: async () => undefined },
    })).rejects.toMatchObject({ code: "WORKTREE_DIRTY", details: { reason: "handoff_residue" } });
    expect((await stat(pipe)).isFIFO()).toBe(true);
    await expect(manager.recoveryStatus(active)).resolves.toMatchObject({ lifecycle: "active", path_exists: true });
    const extraPipes = Array.from({ length: 17 }, (_, index) => join(directory, "extra-" + index));
    await execFile("mkfifo", extraPipes);
    const bounded = await manager.releasedCleanupStatus(history, content);
    expect(bounded).toMatchObject({ target: "blocked", reason: "handoff_residue" });
    expect(bounded.dirty_files).toHaveLength(16);
    expect(bounded.dirty_files?.every((file) => file.startsWith(".operator/"))).toBe(true);
  });

  it.each(["ignored file", "FIFO"] as const)(
    "archives a released Handoff without deleting a late %s",
    async (kind) => {
      const { fixture, repoDir } = await worktreeFixture();
      const config = configFor(fixture.registryDir);
      const delegate = new ProcessRunner();
      await writeFile(join(repoDir, ".git", "info", "exclude"), ".operator/\n");
      const active = claim();
      let injected = false;
      const manager = new WorktreeManager(config, {
        async run(command, args, options) {
          const verb = args[args.indexOf("worktree") + 1];
          if (!injected && command === "git" && args.includes("worktree") && ["move", "remove"].includes(verb)) {
            injected = true;
            await mkdir(join(config.worktreeRoot, active.worktree_ref, ".operator"));
            const late = join(config.worktreeRoot, active.worktree_ref, ".operator", "late");
            if (kind === "FIFO") await execFile("mkfifo", [late]);
            else await writeFile(late, "late operator bytes");
          }
          return delegate.run(command, args, options);
        },
      });
      const { path } = await manager.createOrReuse(active, repoDir);
      const sourceIdentity = await stat(path, { bigint: true });
      const head = (await git(path, "rev-parse", "HEAD")).trim();
      const content = "committed handoff";
      await mkdir(join(path, ".ai"));
      await writeFile(join(path, ".ai", "handoff.md"), content);
      const history: ClaimHistory = {
        ...active,
        status: "handoff",
        released_at: "2026-08-13T12:35:56.789Z",
        handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
        head_sha: head,
      };
      const result = await manager.cleanupReleased(history, {
        closedHandoff: { content, revalidate: async () => undefined },
      });
      const archive = join(config.worktreeRoot, ".handoff-archive", active.claim_id);
      expect(injected).toBe(true);
      await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
      const archivedIdentity = await stat(archive, { bigint: true });
      expect([archivedIdentity.dev, archivedIdentity.ino]).toEqual([sourceIdentity.dev, sourceIdentity.ino]);
      expect((await stat(join(config.worktreeRoot, ".handoff-archive"))).mode & 0o777).toBe(0o700);
      expect(await readFile(join(archive, ".ai", "handoff.md"), "utf8")).toBe(content);
      const late = join(archive, ".operator", "late");
      if (kind === "FIFO") expect((await stat(late)).isFIFO()).toBe(true);
      else expect(await readFile(late, "utf8")).toBe("late operator bytes");
      expect(result).toMatchObject({ removed: true, cleanup_policy: "handoff-archive", branch_preserved: true });
      expect(await git(archive, "branch", "--show-current")).toBe("");
      expect((await git(repoDir, "rev-parse", active.branch)).trim()).toBe(head);

      const successor = { ...active, claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac" };
      expect(await manager.createOrReuse(successor, repoDir)).toMatchObject({ path, reused: false });
      expect((await stat(late)).isFIFO()).toBe(kind === "FIFO");
    },
  );

  it("keeps an interrupted Handoff move intact when its Git registration never moved", async () => {
    const { fixture, repoDir } = await worktreeFixture();
    const config = configFor(fixture.registryDir);
    const delegate = new ProcessRunner();
    let moveCalls = 0;
    const manager = new WorktreeManager(config, {
      async run(command, args, options) {
        const worktree = command === "git" ? args.indexOf("worktree") : -1;
        if (worktree >= 0 && args[worktree + 1] === "move") {
          moveCalls += 1;
          // Model the interruption between Git's rename and back-link write.
          await rename(args[worktree + 2], args[worktree + 3]);
          throw new ControlError("COMMAND_FAILED", "injected interruption after directory rename");
        }
        if (worktree >= 0) expect(["repair", "remove"]).not.toContain(args[worktree + 1]);
        return delegate.run(command, args, options);
      },
    });
    const active = claim();
    const { path } = await manager.createOrReuse(active, repoDir);
    await mkdir(join(path, ".ai"));
    const content = "preserved local evidence";
    await writeFile(join(path, ".ai", "handoff.md"), content);
    const history: ClaimHistory = {
      ...active,
      status: "handoff",
      released_at: "2026-08-13T12:35:56.789Z",
      handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
      head_sha: (await git(path, "rev-parse", "HEAD")).trim(),
    };
    const options = { closedHandoff: { content, revalidate: async () => undefined } };
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    const archive = join(config.worktreeRoot, ".handoff-archive", active.claim_id);
    expect(await readFile(join(archive, ".ai", "handoff.md"), "utf8")).toBe(content);
    await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({
      target: "blocked", reason: "handoff_archive_registration",
    });
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({
      code: "WORKTREE_CLEANUP_NOT_ALLOWED", details: { reason: "handoff_archive_registration" },
    });
    await expect(manager.recoveryStatus(active)).resolves.toMatchObject({ lifecycle: "pending-remove", path_exists: false });
    expect(moveCalls).toBe(1);
    expect(await readFile(join(archive, ".ai", "handoff.md"), "utf8")).toBe(content);
  });

  it("refuses to archive a clean Handoff worktree while bisect still holds its branch", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const { path } = await manager.createOrReuse(active, repoDir);
    await git(path, "bisect", "start");
    const history: ClaimHistory = {
      ...active,
      status: "handoff",
      released_at: "2026-08-13T12:35:56.789Z",
      handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
      head_sha: (await git(path, "rev-parse", "HEAD")).trim(),
    };
    expect(await git(path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    const content = "committed handoff";
    await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({
      target: "blocked", reason: "handoff_git_operation",
    });
    await expect(manager.cleanupReleased(history, { closedHandoff: { content, revalidate: async () => undefined } }))
      .rejects.toMatchObject({
        code: "WORKTREE_CLEANUP_NOT_ALLOWED", details: { reason: "handoff_git_operation" },
      });
    await expect(manager.recoveryStatus(active)).resolves.toMatchObject({ lifecycle: "active", path_exists: true });
    expect((await git(path, "branch", "--show-current")).trim()).toBe(active.branch);
  });

  it.each([false, true])("finishes a pending Handoff archive after its move (reopened=%s)", async (reopened) => {
    let saves = 0;
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        if (++saves === 4) throw new Error("injected tombstone write failure");
      },
    });
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const history: ClaimHistory = {
      ...active,
      status: "handoff",
      released_at: "2026-08-13T12:35:56.789Z",
      handoff_path: `handoffs/${active.task_id}/${active.claim_id}.md`,
      head_sha: (await git(created.path, "rev-parse", "HEAD")).trim(),
    };
    let verifications = 0;
    const content = "verified fixture handoff";
    const local = join(created.path, ".ai", "handoff.md");
    await mkdir(join(created.path, ".ai"));
    await writeFile(local, content);
    const archive = join(configFor(fixture.registryDir).worktreeRoot, ".handoff-archive", active.claim_id);
    const options = { closedHandoff: { content, revalidate: async () => { verifications += 1; } } };
    await expect(manager.cleanupReleased(history, options)).rejects.toThrow("injected tombstone write failure");
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(archive, ".ai", "handoff.md"), "utf8")).toBe(content);
    await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({ target: "matched" });
    if (reopened) {
      await expect(manager.cleanupReleased(history, {
        closedHandoff: { content, revalidate: async () => {
          verifications += 1;
          throw new ControlError("WORKTREE_CLEANUP_NOT_ALLOWED", "Issue reopened", { reason: "handoff_issue_open" });
        } },
      })).rejects.toMatchObject({ code: "WORKTREE_CLEANUP_NOT_ALLOWED", details: { reason: "handoff_issue_open" } });
    } else {
      await expect(manager.cleanupReleased(history, options)).resolves.toMatchObject({
        recovered: true, lifecycle: "removed", cleanup_policy: "handoff-archive", archive_ref: active.claim_id,
      });
    }
    await expect(manager.releasedCleanupStatus(history, content)).resolves.toMatchObject({ target: "removed" });
    expect(await readFile(join(archive, ".ai", "handoff.md"), "utf8")).toBe(content);
    expect(verifications).toBe(3);
  });

  it("requires primary integration before archiving a force-ended Claim resumed from its own checkout", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    await writeFile(join(repoDir, ".git", "info", "exclude"), ".review/\n");
    const { path } = await manager.createOrReuse(claim(), repoDir);
    const active = claim({
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac",
      session_id: "codex-successor",
    });
    await manager.createOrReuse(active, path);
    await git(path, "commit", "--allow-empty", "-m", "Work resumed from the Task checkout");
    const head = (await git(path, "rev-parse", "HEAD")).trim();
    await mkdir(join(path, ".review"));
    await writeFile(join(path, ".review", "findings.md"), "review evidence");
    const history: ClaimHistory = { ...active, status: "force-ended", released_at: "2026-08-13T12:35:56.789Z" };
    const options = { closedForceEnded: { revalidate: async () => undefined } };

    await expect(manager.releasedCleanupStatus(history, undefined, true)).resolves.toMatchObject({
      target: "blocked", reason: "integration_untrusted",
    });
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({
      code: "WORKTREE_UNPUSHED", details: { reason: "integration_untrusted" },
    });

    await git(repoDir, "merge", "--ff-only", active.branch);
    await expect(manager.releasedCleanupStatus(history, undefined, true)).resolves.toMatchObject({
      target: "matched", source_ref: "refs/heads/main", source_head: head, worktree_head: head,
    });
    await expect(manager.cleanupReleased(history, options)).resolves.toMatchObject({
      removed: true, cleanup_policy: "handoff-archive", branch_preserved: true, archive_ref: active.claim_id,
    });
    const archive = join(configFor(fixture.registryDir).worktreeRoot, ".handoff-archive", active.claim_id);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(archive, ".review", "findings.md"), "utf8")).toBe("review evidence");
    expect((await git(archive, "rev-parse", "HEAD")).trim()).toBe(head);
    await expect(manager.releasedCleanupStatus(history, undefined, true)).resolves.toMatchObject({ target: "removed" });
  });

  it("requires integration in a distinct recorded source even when the primary checkout includes the Task", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const source = join(fixture.root, "linked-source");
    await git(repoDir, "worktree", "add", "-b", "linked-source", source);
    const active = claim();
    const { path } = await manager.createOrReuse(active, source);
    await git(path, "commit", "--allow-empty", "-m", "Task change");
    await git(repoDir, "merge", "--ff-only", active.branch);
    const history: ClaimHistory = { ...active, status: "force-ended", released_at: "2026-08-13T12:35:56.789Z" };
    const options = { closedForceEnded: { revalidate: async () => undefined } };

    await expect(manager.releasedCleanupStatus(history, undefined, true)).resolves.toMatchObject({
      target: "blocked", reason: "integration_untrusted",
    });
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({
      code: "WORKTREE_UNPUSHED", details: { reason: "integration_untrusted" },
    });
    await expect(stat(path)).resolves.toBeDefined();
  });

  it("revalidates a moved force-ended archive before completing its tombstone", async () => {
    let saves = 0;
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      beforeSave: () => {
        if (++saves === 4) throw new Error("injected force-ended tombstone write failure");
      },
    });
    await writeFile(join(repoDir, ".git", "info", "exclude"), ".review/\n");
    const active = claim();
    const { path } = await manager.createOrReuse(active, repoDir);
    await mkdir(join(path, ".review"));
    await writeFile(join(path, ".review", "findings.md"), "review evidence");
    const history: ClaimHistory = {
      ...active, status: "force-ended", released_at: "2026-08-13T12:35:56.789Z",
    };
    const options = { closedForceEnded: { revalidate: async () => undefined } };
    await expect(manager.cleanupReleased(history, options)).rejects.toThrow("injected force-ended tombstone write failure");
    const archive = join(configFor(fixture.registryDir).worktreeRoot, ".handoff-archive", active.claim_id);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(archive, ".review", "findings.md"), "utf8")).toBe("review evidence");
    await expect(manager.cleanupReleased(history)).rejects.toMatchObject({ code: "WORKTREE_CLEANUP_NOT_ALLOWED" });

    const unexpected = join(archive, "untracked.txt");
    await writeFile(unexpected, "new work");
    await expect(manager.releasedCleanupStatus(history, undefined, true)).resolves.toMatchObject({
      target: "blocked", reason: "worktree_dirty",
    });
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    expect(await readFile(unexpected, "utf8")).toBe("new work");
    await git(archive, "add", "untracked.txt");
    await git(archive, "commit", "-m", "Unintegrated archive change");
    await expect(manager.releasedCleanupStatus(history, undefined, true)).resolves.toMatchObject({
      target: "blocked", reason: "integration_untrusted",
    });
    await expect(manager.cleanupReleased(history, options)).rejects.toMatchObject({ code: "WORKTREE_UNPUSHED" });

    await git(repoDir, "merge", "--ff-only", (await git(archive, "rev-parse", "HEAD")).trim());
    await expect(manager.cleanupReleased(history, options)).resolves.toMatchObject({
      recovered: true, lifecycle: "removed", cleanup_policy: "handoff-archive", archive_ref: active.claim_id,
    });
    await expect(manager.releasedCleanupStatus(history, undefined, true)).resolves.toMatchObject({ target: "removed" });
    expect(await readFile(unexpected, "utf8")).toBe("new work");
    expect(await readFile(join(archive, ".review", "findings.md"), "utf8")).toBe("review evidence");
  });

  it("discovers a released cleanup target without changing mapping, refs, index, or directory modes", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    await manager.createOrReuse(active, repoDir);
    const history: ClaimHistory = {
      ...active,
      released_at: "2026-08-13T12:35:56.789Z",
      status: "completed",
      outcome: "done",
      head_sha: (await git(join(fixture.root, "worktrees", active.worktree_ref), "rev-parse", "HEAD")).trim(),
      validation_summary: "tests: pass",
    };
    const statePath = join(fixture.root, "state", "worktrees.json");
    const beforeState = await readFile(statePath);
    const beforeStateInfo = await stat(statePath);
    const beforeRootInfo = await stat(join(fixture.root, "worktrees"));
    const beforeRefs = await git(repoDir, "show-ref");
    const beforeIndex = await stat(join(repoDir, ".git", "index"));

    await expect(manager.releasedCleanupStatus(history)).resolves.toMatchObject({
      target: "matched",
      snapshot_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      source_ref: "refs/heads/main",
      source_head: expect.stringMatching(/^[0-9a-f]{40,64}$/),
      worktree_head: history.head_sha,
    });

    expect(await readFile(statePath)).toEqual(beforeState);
    expect((await stat(statePath)).mode & 0o777).toBe(beforeStateInfo.mode & 0o777);
    expect((await stat(join(fixture.root, "worktrees"))).mode & 0o777).toBe(beforeRootInfo.mode & 0o777);
    expect(await git(repoDir, "show-ref")).toBe(beforeRefs);
    const afterIndex = await stat(join(repoDir, ".git", "index"));
    expect({ size: afterIndex.size, mtimeMs: afterIndex.mtimeMs }).toEqual({ size: beforeIndex.size, mtimeMs: beforeIndex.mtimeMs });
  });

  it("reports mapping_changed if the exact mapping changes during released cleanup discovery", async () => {
    const { fixture, repoDir } = await worktreeFixture();
    const config = configFor(fixture.registryDir);
    const active = claim();
    const statePath = join(fixture.root, "state", "worktrees.json");
    const delegate = new ProcessRunner();
    let changeDuringRead = false;
    const manager = new WorktreeManager(config, {
      async run(command, args, options) {
        const result = await delegate.run(command, args, options);
        if (changeDuringRead && command === "git" && args.includes("symbolic-ref") && args.includes(repoDir)) {
          changeDuringRead = false;
          const state = JSON.parse(await readFile(statePath, "utf8"));
          state.worktrees[active.worktree_ref].base_sha = "f".repeat(40);
          await writeFile(statePath, JSON.stringify(state) + "\n", "utf8");
        }
        return result;
      },
    });
    const { path } = await manager.createOrReuse(active, repoDir);
    const history: ClaimHistory = {
      ...active, status: "completed", released_at: "2026-08-13T12:35:56.789Z", outcome: "done",
      head_sha: (await git(path, "rev-parse", "HEAD")).trim(), validation_summary: "tests: pass",
    };
    changeDuringRead = true;
    await expect(manager.releasedCleanupStatus(history)).resolves.toMatchObject({
      target: "blocked", reason: "mapping_changed",
    });
    expect(changeDuringRead).toBe(false);
  });

  it("blocks released discovery when another mapping aliases the same Task or physical path", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    await manager.createOrReuse(active, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const duplicateRef = "wt-duplicate-cleanup-alias";
    state.worktrees[duplicateRef] = { ...state.worktrees[active.worktree_ref] };
    await writeFile(statePath, `${JSON.stringify(state)}\n`, "utf8");
    await chmod(statePath, 0o600);
    const history: ClaimHistory = {
      ...active,
      released_at: "2026-08-13T12:35:56.789Z",
      status: "completed",
      outcome: "done",
      head_sha: (await git(join(fixture.root, "worktrees", active.worktree_ref), "rev-parse", "HEAD")).trim(),
      validation_summary: "tests: pass",
    };

    await expect(manager.releasedCleanupStatus(history)).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_AMBIGUOUS",
      details: { reason: "mapping_duplicate", worktree_ref: duplicateRef },
    });
  });

  it("does not remove a worktree for archived Project/Repository scope drift", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const history: ClaimHistory = {
      ...active,
      released_at: "2026-08-13T12:35:56.789Z",
      status: "abandoned",
      head_sha: "a".repeat(40),
      validation_summary: "stopped",
    };

    await expect(manager.cleanupReleased({ ...history, repo_id: "repo-other" })).rejects.toMatchObject({
      code: "WORKTREE_MAPPING_MISMATCH",
    });
    await expect(stat(created.path)).resolves.toBeDefined();
  });

  it("ignores a verified absent removed tombstone when taking over a later alias generation", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const old = claim();
    await manager.createOrReuse(old, repoDir);
    const oldHistory: ClaimHistory = {
      ...old,
      released_at: "2026-08-13T12:35:56.789Z",
      status: "completed",
      outcome: "done",
      head_sha: "a".repeat(40),
      validation_summary: "tests: pass",
    };
    await manager.cleanupReleased(oldHistory);
    const formalAlias = "owner/repository#77";
    const formalPlan = worktreePlan(old.task_id, formalAlias);
    const current = claim({
      task_alias: formalAlias,
      branch: formalPlan.branch,
      worktree_ref: formalPlan.worktree_ref,
      claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac",
      session_id: "codex-formal",
    });
    await manager.createOrReuse(current, repoDir);

    await expect(manager.assertTakeoverEligible(current)).resolves.toBeUndefined();
  });

  it("blocks Task start when a removed tombstone path has reappeared", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const history: ClaimHistory = {
      ...active,
      released_at: "2026-08-13T12:35:56.789Z",
      status: "completed",
      outcome: "done",
      head_sha: "a".repeat(40),
      validation_summary: "tests: pass",
    };
    await manager.cleanupReleased(history);
    await mkdir(created.path);

    await expect(manager.assertStartReady(active.task_id, "owner/repository#77")).rejects.toMatchObject({
      code: "WORKTREE_LIFECYCLE_MISMATCH",
      details: { worktree_ref: active.worktree_ref },
    });
  });

  it("reinspects a same-generation pending removal and retries after a second safety check fails", async () => {
    let saves = 0;
    let root = "";
    const { fixture, repoDir, manager } = await worktreeFixtureWithHooks({
      afterSave: async () => {
        saves += 1;
        if (saves === 3) await writeFile(join(root, "worktrees", claim().worktree_ref, "raced.txt"), "dirty\n", "utf8");
      },
    });
    root = fixture.root;
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    await expect(manager.recoveryStatus(active)).resolves.toMatchObject({ lifecycle: "pending-remove", path_exists: true });
    await git(created.path, "clean", "-fd");
    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true, recovered: true, lifecycle: "removed" });
  });

  it("retries a failed Git removal for the same pending generation without allowing a successor", async () => {
    const { repoDir, manager } = await worktreeFixture();
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);
    const realRunner = new ProcessRunner();
    let failRemove = true;
    (manager as unknown as { runner: { run: ProcessRunner["run"] } }).runner = {
      run: async (command, args, options) => {
        if (failRemove && args.includes("worktree") && args.includes("remove")) {
          failRemove = false;
          throw new ControlError("COMMAND_FAILED", "injected git remove failure");
        }
        return realRunner.run(command, args, options);
      },
    };

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    const successor = claim({ claim_id: "clm-0198aabb-ccdd-7eef-8abc-0123456789ac", session_id: "codex-successor" });
    await expect(manager.removeIfSafe(successor)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(manager.removeIfSafe(active)).resolves.toMatchObject({ removed: true, recovered: true, lifecycle: "removed" });
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recognizes but never overwrites a durable equivalent-cleanup intent", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    const active = claim();
    await manager.createOrReuse(active, repoDir);
    const statePath = join(fixture.root, "state", "worktrees.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.worktrees[active.worktree_ref].lifecycle = "pending-remove-equivalent";
    state.worktrees[active.worktree_ref].cleanup_intent = {
      version: 1,
      policy: "historical-exact-patch-v1",
      proof_sha256: "a".repeat(64),
      proof_path: join(fixture.root, "private", "proof.json"),
      registry_head: "b".repeat(40),
      history_sha256: "c".repeat(64),
      repository_slug: CANONICAL_SLUG,
      mapping_sha256: "d".repeat(64),
      source_head: "e".repeat(40),
      worktree_head: "f".repeat(40),
      inventory_sha256: "1".repeat(64),
    };
    await writeFile(statePath, `${JSON.stringify(state)}\n`, "utf8");
    await chmod(statePath, 0o600);

    await expect(manager.createOrReuse(active, repoDir)).rejects.toMatchObject({ code: "WORKTREE_CLEANUP_REQUIRED" });
    await expect(manager.assertStartReady(active.task_id, active.task_alias)).rejects.toMatchObject({
      code: "WORKTREE_CLEANUP_REQUIRED",
    });
    const unchanged = JSON.parse(await readFile(statePath, "utf8"));
    expect(unchanged.worktrees[active.worktree_ref].cleanup_intent).toEqual(state.worktrees[active.worktree_ref].cleanup_intent);
  });

  it("re-reads the pending-remove generation before deletion and rejects a successor swap", async () => {
    let saves = 0;
    let fixture: RegistryFixture | undefined;
    const { fixture: createdFixture, repoDir, manager } = await worktreeFixtureWithHooks({
      afterSave: () => {
        saves += 1;
        if (saves !== 3 || !fixture) return;
        const statePath = join(fixture.root, "state", "worktrees.json");
        return readFile(statePath, "utf8").then(async (serialized) => {
          const state = JSON.parse(serialized);
          state.worktrees[claim().worktree_ref].claim_id = "clm-0198aabb-ccdd-7eef-8abc-0123456789ac";
          state.worktrees[claim().worktree_ref].session_id = "codex-successor";
          state.worktrees[claim().worktree_ref].lifecycle = "active";
          await writeFile(statePath, `${JSON.stringify(state)}\n`, "utf8");
          await chmod(statePath, 0o600);
        });
      },
    });
    fixture = createdFixture;
    const active = claim();
    const created = await manager.createOrReuse(active, repoDir);

    await expect(manager.removeIfSafe(active)).rejects.toMatchObject({ code: "WORKTREE_CLAIM_MISMATCH" });
    await expect(stat(created.path)).resolves.toBeDefined();
  });

  it("fails closed rather than following a worktree-state symlink", async () => {
    const { fixture, repoDir, manager } = await worktreeFixture();
    await mkdir(join(fixture.root, "state"), { recursive: true });
    await writeFile(join(fixture.root, "outside-state.json"), "{}\n", "utf8");
    await symlink(
      join(fixture.root, "outside-state.json"),
      join(fixture.root, "state", "worktrees.json"),
    );

    await expect(manager.createOrReuse(claim(), repoDir)).rejects.toMatchObject({ code: "UNSAFE_STATE_PATH" });
  });
});
