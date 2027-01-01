import { appendFile, chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  GuardJournal,
  GuardJournalEventSchema,
  type GuardJournalEvent,
} from "../guard-journal.js";
import { createSensitiveDataPolicy } from "../sensitive-data.js";

const roots: string[] = [];
const SECRET = "unmistakably-fake-guard-journal-token";
const FULL_JOURNAL_BYTES = 8 * 1024 * 1024;
const sessionEnded = {
  protocol_version: 1 as const,
  origin_adapter: "codex" as const,
  event: "session-ended" as const,
  task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
  claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
  worktree_ref: "wt-000000000001-session-end",
  branch: "task/000000000001-session-end",
  head_sha: "a".repeat(40),
  dirty: false,
  ahead: 0,
  behind: 0,
  occurred_at: "2026-08-25T01:00:00.000Z",
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function event(overrides: Partial<GuardJournalEvent> = {}): GuardJournalEvent {
  return {
    protocol_version: 1,
    origin_adapter: "codex",
    evaluation_stage: "hook",
    event: "requested",
    task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
    claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
    session_id: "codex-task-scope-guard",
    request_id: "req-018f21e0-7b2c-7a00-8000-000000000003",
    operation_digest: "1".repeat(64),
    requirements: [{
      capability: "repo.modify",
      resource: { kind: "repository", id: "repo-jhw-notion" },
    }],
    occurred_at: "2026-08-25T01:00:00.000Z",
    requested_at: "2026-08-25T01:00:00.000Z",
    approval_expires_at: "2026-08-25T01:10:00.000Z",
    ...overrides,
  };
}

function maximumEvent(): GuardJournalEvent {
  const maximumTimestamp = `2026-08-25T01:00:00.${"0".repeat(38)}+00:00`;
  const requirements: NonNullable<GuardJournalEvent["requirements"]> = Array.from(
    { length: 32 },
    (_, index) => ({
      capability: "tracker.mutate" as const,
      resource: {
        kind: "issue" as const,
        id: `I_${"a".repeat(124)}${index.toString(16).padStart(2, "0")}`,
      },
    }),
  );
  return event({
    origin_adapter: "opencode",
    evaluation_stage: "execution",
    event: "completed",
    session_id: "\\".repeat(255),
    operation_digest: "f".repeat(64),
    requirements,
    occurred_at: maximumTimestamp,
    requested_at: maximumTimestamp,
    approval_expires_at: maximumTimestamp,
    approved_at: maximumTimestamp,
    start_by: maximumTimestamp,
    consumed_at: maximumTimestamp,
    finished_at: maximumTimestamp,
    decision_code: "GUARD_RESOURCE_AUTHORITY_UNAVAILABLE",
    error_reason: "legacy_dirty_evidence_ambiguous",
  });
}

describe("GuardJournal", () => {
  it.each(["decision", "requested", "approved", "consumed", "completed", "failed", "expired"] as const)(
    "accepts the closed %s event vocabulary",
    (name) => {
      expect(GuardJournalEventSchema.safeParse(event({ event: name })).success).toBe(true);
    },
  );

  it("rejects unknown fields, events, decision codes, and unregistered reasons", () => {
    expect(GuardJournalEventSchema.safeParse({ ...event(), raw_command: "git push origin HEAD" }).success).toBe(false);
    expect(GuardJournalEventSchema.safeParse({ ...event(), event: "retried" }).success).toBe(false);
    expect(GuardJournalEventSchema.safeParse({ ...event(), decision_code: "INVENTED" }).success).toBe(false);
    expect(GuardJournalEventSchema.safeParse({ ...event(), error_reason: "invented_reason" }).success).toBe(false);
  });

  it("accepts only legitimately known coordinates for early decisions while lifecycle rows stay fully bound", () => {
    expect(GuardJournalEventSchema.safeParse({
      protocol_version: 1,
      event: "decision",
      occurred_at: "2026-08-25T01:00:00.000Z",
      decision_code: "GUARD_PROTOCOL_MISMATCH",
    }).success).toBe(true);
    expect(GuardJournalEventSchema.safeParse({
      protocol_version: 1,
      origin_adapter: "codex",
      evaluation_stage: "hook",
      event: "decision",
      session_id: "codex-task-scope-guard",
      occurred_at: "2026-08-25T01:00:00.000Z",
      decision_code: "GUARD_CLAIM_REQUIRED",
    }).success).toBe(true);
    expect(GuardJournalEventSchema.safeParse({
      protocol_version: 1,
      origin_adapter: "codex",
      evaluation_stage: "hook",
      event: "requested",
      occurred_at: "2026-08-25T01:00:00.000Z",
    }).success).toBe(false);
  });

  it("accepts bounded SessionEnd Git evidence without session or host paths", () => {
    const ended = {
      protocol_version: 1,
      origin_adapter: "codex",
      event: "session-ended",
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
      occurred_at: "2026-08-25T01:00:00.000Z",
    };

    expect(GuardJournalEventSchema.safeParse(ended).success).toBe(true);
    expect(GuardJournalEventSchema.safeParse({ ...ended, session_id: "must-not-persist" }).success).toBe(false);
    expect(GuardJournalEventSchema.safeParse({ ...ended, cwd: "/srv/private" }).success).toBe(false);
    expect(GuardJournalEventSchema.safeParse({ ...ended, head_sha: "not-a-git-id" }).success).toBe(false);
  });

  it("reports one exact SessionEnd row as recorded without exposing Claim or Git coordinates", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journal = new GuardJournal(stateDir);
    const ended = {
      protocol_version: 1 as const,
      origin_adapter: "codex" as const,
      event: "session-ended" as const,
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
      occurred_at: "2026-08-25T01:00:00.000Z",
    };
    await journal.append(ended);

    const result = await journal.inspectSessionEndEvidence({
      origin_adapter: ended.origin_adapter,
      task_id: ended.task_id,
      claim_id: ended.claim_id,
      worktree_ref: ended.worktree_ref,
      branch: ended.branch,
      head_sha: ended.head_sha,
      dirty: ended.dirty,
      ahead: ended.ahead,
      behind: ended.behind,
    });

    expect(result).toEqual({
      status: "recorded",
      origin_adapter: "codex",
      occurred_at: "2026-08-25T01:00:00.000Z",
    });
    expect(JSON.stringify(result)).not.toContain(ended.task_id);
    expect(JSON.stringify(result)).not.toContain(ended.claim_id);
    expect(JSON.stringify(result)).not.toContain(ended.head_sha);
  });

  it("reports absent without creating an uninitialized state directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "missing-state");

    await expect(new GuardJournal(stateDir).inspectSessionEndEvidence({
      origin_adapter: "codex",
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
    })).resolves.toEqual({ status: "absent" });
    await expect(lstat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports duplicate exact SessionEnd rows as ambiguous", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const journal = new GuardJournal(join(root, "state"));
    const ended = {
      protocol_version: 1 as const,
      origin_adapter: "codex" as const,
      event: "session-ended" as const,
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
      occurred_at: "2026-08-25T01:00:00.000Z",
    };
    await journal.append(ended);
    await journal.append({ ...ended, occurred_at: "2026-08-25T01:01:00.000Z" });

    await expect(journal.inspectSessionEndEvidence({
      origin_adapter: ended.origin_adapter,
      task_id: ended.task_id,
      claim_id: ended.claim_id,
      worktree_ref: ended.worktree_ref,
      branch: ended.branch,
      head_sha: ended.head_sha,
      dirty: ended.dirty,
      ahead: ended.ahead,
      behind: ended.behind,
    })).resolves.toEqual({ status: "ambiguous" });
  });

  it("reports a coordinate-drifted SessionEnd row as unverified", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const journal = new GuardJournal(join(root, "state"));
    const ended = {
      protocol_version: 1 as const,
      origin_adapter: "codex" as const,
      event: "session-ended" as const,
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
      occurred_at: "2026-08-25T01:00:00.000Z",
    };
    await journal.append(ended);

    await expect(journal.inspectSessionEndEvidence({
      origin_adapter: ended.origin_adapter,
      task_id: ended.task_id,
      claim_id: ended.claim_id,
      worktree_ref: ended.worktree_ref,
      branch: ended.branch,
      head_sha: "b".repeat(40),
      dirty: ended.dirty,
      ahead: ended.ahead,
      behind: ended.behind,
    })).resolves.toEqual({ status: "unverified" });
  });

  it("reports an unsafe journal file as unverified without repairing or reading through it", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journalPath = join(stateDir, "guard-session-end.v1.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(journalPath, `${JSON.stringify({ event: "attacker-controlled" })}\n`, { mode: 0o600 });
    await chmod(journalPath, 0o644);
    const before = await lstat(journalPath);

    await expect(new GuardJournal(stateDir).inspectSessionEndEvidence({
      origin_adapter: "codex",
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
    })).resolves.toEqual({ status: "unverified" });

    const after = await lstat(journalPath);
    expect(after.mode & 0o777).toBe(0o644);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await readFile(journalPath, "utf8")).toBe(`${JSON.stringify({ event: "attacker-controlled" })}\n`);
  });

  it.each([
    ["truncated JSON", '{"event":"session-ended"'],
    ["an oversized journal", "x".repeat((8 * 1024 * 1024) + 1)],
  ])("reports %s as unverified", async (_label, bytes) => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(join(stateDir, "guard-session-end.v1.jsonl"), bytes, { mode: 0o600 });

    await expect(new GuardJournal(stateDir).inspectSessionEndEvidence({
      origin_adapter: "codex",
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
    })).resolves.toEqual({ status: "unverified" });
  });

  it.each(["symlink", "hardlink"])("does not trust a %s journal leaf", async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journalPath = join(stateDir, "guard-session-end.v1.jsonl");
    const external = join(root, "external-journal.jsonl");
    const original = `${JSON.stringify({ event: "attacker-controlled" })}\n`;
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(external, original, { mode: 0o600 });
    if (kind === "symlink") await symlink(external, journalPath);
    else await link(external, journalPath);

    await expect(new GuardJournal(stateDir).inspectSessionEndEvidence({
      origin_adapter: "claude",
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
    })).resolves.toEqual({ status: "unverified" });
    expect(await readFile(external, "utf8")).toBe(original);
  });

  it("reports a journal changed during its descriptor-bound read as unverified", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journalPath = join(stateDir, "guard-session-end.v1.jsonl");
    const ended = {
      protocol_version: 1 as const,
      origin_adapter: "claude" as const,
      event: "session-ended" as const,
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
      occurred_at: "2026-08-25T01:00:00.000Z",
    };
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(journalPath, `${JSON.stringify(ended)}\n`, { mode: 0o600 });
    const journal = new GuardJournal(stateDir, {
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        Object.defineProperty(directory, "openFile", {
          configurable: true,
          value: async (name: string, flags: number, mode?: number) => {
            const file = await openFile(name, flags, mode);
            const originalStat = file.stat.bind(file) as unknown as (options: unknown) => Promise<unknown>;
            let statCount = 0;
            Object.defineProperty(file, "stat", {
              configurable: true,
              value: async (options: unknown) => {
                statCount += 1;
                if (statCount === 2) {
                  await appendFile(journalPath, `${JSON.stringify({ ...ended, occurred_at: "2026-08-25T01:01:00.000Z" })}\n`);
                }
                return originalStat(options);
              },
            });
            return file;
          },
        });
      },
    });

    await expect(journal.inspectSessionEndEvidence({
      origin_adapter: ended.origin_adapter,
      task_id: ended.task_id,
      claim_id: ended.claim_id,
      worktree_ref: ended.worktree_ref,
      branch: ended.branch,
      head_sha: ended.head_sha,
      dirty: ended.dirty,
      ahead: ended.ahead,
      behind: ended.behind,
    })).resolves.toEqual({ status: "unverified" });
  });

  it("does not trust a journal leaf owned by another user", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journalPath = join(stateDir, "guard-session-end.v1.jsonl");
    const ended = {
      protocol_version: 1 as const,
      origin_adapter: "claude" as const,
      event: "session-ended" as const,
      task_id: "tsk-018f21e0-7b2c-7a00-8000-000000000001",
      claim_id: "clm-018f21e0-7b2c-7a00-8000-000000000002",
      worktree_ref: "wt-000000000001-session-end",
      branch: "task/000000000001-session-end",
      head_sha: "a".repeat(40),
      dirty: false,
      ahead: 0,
      behind: 0,
      occurred_at: "2026-08-25T01:00:00.000Z",
    };
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(journalPath, `${JSON.stringify(ended)}\n`, { mode: 0o600 });
    const journal = new GuardJournal(stateDir, {
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        Object.defineProperty(directory, "openFile", {
          configurable: true,
          value: async (name: string, flags: number, mode?: number) => {
            const file = await openFile(name, flags, mode);
            const originalStat = file.stat.bind(file) as unknown as (options: unknown) => Promise<Record<string, unknown>>;
            Object.defineProperty(file, "stat", {
              configurable: true,
              value: async (options: unknown) => {
                const info = await originalStat(options);
                return { ...info, isFile: () => true, uid: (info.uid as bigint) + 1n };
              },
            });
            return file;
          },
        });
      },
    });

    await expect(journal.inspectSessionEndEvidence({
      origin_adapter: ended.origin_adapter,
      task_id: ended.task_id,
      claim_id: ended.claim_id,
      worktree_ref: ended.worktree_ref,
      branch: ended.branch,
      head_sha: ended.head_sha,
      dirty: ended.dirty,
      ahead: ended.ahead,
      behind: ended.behind,
    })).resolves.toEqual({ status: "unverified" });
  });

  it("keeps reading SessionEnd evidence after the decision journal outgrows the read limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const decisions = join(stateDir, "guard-journal.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(decisions, "", { mode: 0o600 });
    await truncate(decisions, FULL_JOURNAL_BYTES * 2);
    const { protocol_version, event: name, occurred_at, ...coordinates } = sessionEnded;
    const journal = new GuardJournal(stateDir);

    await journal.append(sessionEnded);

    await expect(journal.inspectSessionEndEvidence(coordinates))
      .resolves.toEqual({ status: "recorded", origin_adapter: "codex", occurred_at });
    expect(JSON.parse(await readFile(join(stateDir, "guard-session-end.v1.jsonl"), "utf8")))
      .toEqual({ protocol_version, event: name, occurred_at, ...coordinates });
    expect((await lstat(decisions)).size).toBe(FULL_JOURNAL_BYTES * 2);
  });

  it("rejects noncanonical or duplicate requirement lists", () => {
    const commitRequirement = {
      capability: "git.commit" as const,
      resource: { kind: "repository" as const, id: "repo-jhw-notion" },
    };
    const modifyRequirement = {
      capability: "repo.modify" as const,
      resource: { kind: "repository" as const, id: "repo-jhw-notion" },
    };

    expect(GuardJournalEventSchema.safeParse(event({
      requirements: [modifyRequirement, commitRequirement],
    })).success).toBe(false);
    expect(GuardJournalEventSchema.safeParse(event({
      requirements: [commitRequirement, commitRequirement],
    })).success).toBe(false);
  });

  it("writes only the validated bounded row through the hardened append", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journal = new GuardJournal(stateDir);

    await journal.append(event());

    const path = join(stateDir, "guard-journal.jsonl");
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(event());
  });

  it("moves a full decision journal aside and keeps every row", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const path = join(stateDir, "guard-journal.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(path, `${JSON.stringify(event())}\n`, { mode: 0o600 });
    await truncate(path, FULL_JOURNAL_BYTES);
    const journal = new GuardJournal(stateDir);
    const sessions = Array.from({ length: 24 }, (_value, index) => `session-${index}`);

    await Promise.all(sessions.map((session_id) => journal.append(event({ session_id }))));

    const names = await readdir(stateDir);
    const files = await Promise.all(names.map(async (name) => ({
      name, info: await lstat(join(stateDir, name)), text: await readFile(join(stateDir, name), "utf8"),
    })));
    // Appends racing the move may land in the full file or in a second small one, but never vanish.
    const kept = files.flatMap(({ text }) => [...text.matchAll(/"session_id":"(session-\d+)"/g)].map((match) => match[1]));
    expect(kept.sort()).toEqual([...sessions].sort());
    expect(files.filter(({ info }) => info.size >= FULL_JOURNAL_BYTES)).toHaveLength(1);
    expect((await lstat(path)).size).toBeLessThan(FULL_JOURNAL_BYTES);
    for (const { name, info } of files) {
      expect(name).toMatch(/^guard-journal(\.\d{8}T\d{6}Z-[0-9a-f-]{36})?\.jsonl$/);
      expect(info.mode & 0o777).toBe(0o600);
    }
  });

  describe("expired archives", () => {
    const HOUR = 60 * 60 * 1000;
    const archivedAgo = (ms: number): string => {
      const stamp = new Date(Date.now() - ms).toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
      return `.${stamp}-7fe6f59b-3c38-4fda-8142-9fef61610f2e.jsonl`;
    };
    const expired = `guard-journal${archivedAgo(30 * 24 * HOUR + HOUR)}`;

    async function planted(size: number, names: string[]): Promise<{ stateDir: string; path: string }> {
      const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
      roots.push(root);
      const stateDir = join(root, "state");
      const path = join(stateDir, "guard-journal.jsonl");
      await mkdir(stateDir, { mode: 0o700 });
      for (const name of ["guard-journal.jsonl", ...names]) await writeFile(join(stateDir, name), "", { mode: 0o600 });
      await truncate(path, size);
      return { stateDir, path };
    }

    it("removes only decision archives older than 30 days when it moves a full journal", async () => {
      const old = archivedAgo(400 * 24 * HOUR);
      const kept = [
        `guard-journal${archivedAgo(30 * 24 * HOUR - HOUR)}`,
        `guard-observe-journal.v1${old}`,
        `guard-session-end.v1${old}`,
        "guard-session-end.v1.jsonl",
        "guard-journal.moved.jsonl",
        `guard-journal.copy${old}`,
      ];
      const { stateDir, path } = await planted(FULL_JOURNAL_BYTES, [expired, `guard-journal${old}`, ...kept]);
      const journal = new GuardJournal(stateDir);
      const sessions = Array.from({ length: 24 }, (_value, index) => `session-${index}`);

      await Promise.all(sessions.map((session_id) => journal.append(event({ session_id }))));

      const names = await readdir(stateDir);
      expect(names).toEqual(expect.arrayContaining([...kept, "guard-journal.jsonl"]));
      expect(names).not.toContain(expired);
      expect(names).not.toContain(`guard-journal${old}`);
      const texts = await Promise.all(names.map((name) => readFile(join(stateDir, name), "utf8")));
      const rows = texts.flatMap((text) => [...text.matchAll(/"session_id":"(session-\d+)"/g)].map((match) => match[1]));
      expect(rows.sort()).toEqual([...sessions].sort());
      expect((await lstat(path)).size).toBeLessThan(FULL_JOURNAL_BYTES);
    });

    it("keeps an expired archive while the journal stays in place", async () => {
      const { stateDir } = await planted(0, [expired]);

      await new GuardJournal(stateDir).append(event());

      expect((await readdir(stateDir)).sort()).toEqual([expired, "guard-journal.jsonl"].sort());
    });

    it.each([["listNames", 1], ["unlinkWithin", 2]])("records the row when %s fails", async (method, attempts) => {
      const second = `guard-journal${archivedAgo(400 * 24 * HOUR)}`;
      const { stateDir, path } = await planted(FULL_JOURNAL_BYTES, [expired, second]);
      let calls = 0;

      await new GuardJournal(stateDir, {
        afterDirectoryOpen(directory) {
          Object.defineProperty(directory, method, {
            value: async () => { calls += 1; throw Object.assign(new Error("denied"), { code: "EACCES" }); },
          });
        },
      }).append(event());

      expect(calls).toBe(attempts);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(event());
      expect(await readdir(stateDir)).toEqual(expect.arrayContaining([expired, second]));
    });
  });

  it("leaves a decision journal below the limit in place", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const path = join(stateDir, "guard-journal.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(path, "", { mode: 0o600 });
    await truncate(path, FULL_JOURNAL_BYTES - 1);

    await new GuardJournal(stateDir).append(event());

    expect(await readdir(stateDir)).toEqual(["guard-journal.jsonl"]);
  });

  it("writes to a new file when another process moves the journal before it is opened", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const path = join(stateDir, "guard-journal.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(path, "", { mode: 0o600 });
    let opens = 0;
    const journal = new GuardJournal(stateDir, {
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        Object.defineProperty(directory, "openFile", {
          value: async (name: string, flags: number, mode?: number) => {
            opens += 1;
            if (opens === 2) await rename(path, join(stateDir, "guard-journal.moved.jsonl"));
            return openFile(name, flags, mode);
          },
        });
      },
    });

    await journal.append(event());

    expect(opens).toBe(3);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(event());
  });

  it("keeps the row in the full journal when it cannot be moved", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const path = join(stateDir, "guard-journal.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(path, "", { mode: 0o600 });
    await truncate(path, FULL_JOURNAL_BYTES);
    const journal = new GuardJournal(stateDir, {
      afterDirectoryOpen(directory) {
        Object.defineProperty(directory, "renameWithin", {
          value: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
        });
      },
    });

    await journal.append(event());

    expect(await readdir(stateDir)).toEqual(["guard-journal.jsonl"]);
    expect((await readFile(path, "utf8")).endsWith(`${JSON.stringify(event())}\n`)).toBe(true);
  });

  it("does not move a full journal that fails the file checks", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const path = join(stateDir, "guard-journal.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(path, "", { mode: 0o600 });
    await truncate(path, FULL_JOURNAL_BYTES);
    await chmod(path, 0o644);

    await expect(new GuardJournal(stateDir).append(event()))
      .rejects.toMatchObject({ code: "GUARD_JOURNAL_UNAVAILABLE" });

    expect(await readdir(stateDir)).toEqual(["guard-journal.jsonl"]);
    expect((await lstat(path)).size).toBe(FULL_JOURNAL_BYTES);
  });

  it("requires the durable observation stream before the optional legacy decision row", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const legacyPath = join(stateDir, "guard-journal.jsonl");
    const observePath = join(stateDir, "guard-observe-journal.v1.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(legacyPath, "legacy remains unchanged\n", { mode: 0o600 });
    await chmod(legacyPath, 0o644);
    const decision = event({ event: "decision" });

    await expect(new GuardJournal(stateDir).appendObservedDecision(
      decision,
      { observed_decision: "DENY", decision_code: "GUARD_CLAIM_REQUIRED" },
    )).resolves.toEqual({ legacy_journal_warning: "GUARD_JOURNAL_UNAVAILABLE" });

    expect(await readFile(legacyPath, "utf8")).toBe("legacy remains unchanged\n");
    expect(JSON.parse(await readFile(observePath, "utf8"))).toEqual({
      ...decision,
      mode: "observe",
      observed_decision: "DENY",
      decision_code: "GUARD_CLAIM_REQUIRED",
    });
  });

  it("does not let a writable legacy row substitute for an unsafe observation stream", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const legacyPath = join(stateDir, "guard-journal.jsonl");
    const observePath = join(stateDir, "guard-observe-journal.v1.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(legacyPath, "", { mode: 0o600 });
    await writeFile(observePath, "unsafe\n", { mode: 0o600 });
    await chmod(observePath, 0o644);

    await expect(new GuardJournal(stateDir).appendObservedDecision(
      event({ event: "decision" }),
      { observed_decision: "PERMIT_REQUIRED" },
    )).rejects.toMatchObject({ code: "GUARD_JOURNAL_UNAVAILABLE" });

    expect(await readFile(legacyPath, "utf8")).toBe("");
    expect(await readFile(observePath, "utf8")).toBe("unsafe\n");
  });

  it("appends the finite schema-valid maximum event without dropping canonical requirements", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const maximum = maximumEvent();

    expect(GuardJournalEventSchema.safeParse(maximum).success).toBe(true);
    expect(Buffer.byteLength(`${JSON.stringify(maximum)}\n`, "utf8")).toBe(7_843);
    await expect(new GuardJournal(stateDir).append(maximum)).resolves.toBeUndefined();

    const persisted = JSON.parse(await readFile(join(stateDir, "guard-journal.jsonl"), "utf8")) as GuardJournalEvent;
    expect(persisted.requirements).toHaveLength(32);
    expect(persisted).toEqual(maximum);
  });

  it("rejects an existing unsafe Guard journal directory without repairing its mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    await mkdir(stateDir, { mode: 0o700 });
    await chmod(stateDir, 0o755);

    await expect(new GuardJournal(stateDir).append(event())).rejects.toMatchObject({
      code: "GUARD_JOURNAL_UNAVAILABLE",
    });

    expect((await lstat(stateDir)).mode & 0o777).toBe(0o755);
    await expect(lstat(join(stateDir, "guard-journal.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an existing unsafe Guard journal file without chmod, append, or sync", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journalPath = join(stateDir, "guard-journal.jsonl");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(journalPath, "existing\n", { mode: 0o600 });
    await chmod(journalPath, 0o644);
    const before = await lstat(journalPath);
    let synced = false;

    await expect(new GuardJournal(stateDir, {
      afterJournalSync: () => { synced = true; },
    }).append(event())).rejects.toMatchObject({ code: "GUARD_JOURNAL_UNAVAILABLE" });

    const after = await lstat(journalPath);
    expect(after.mode & 0o777).toBe(0o644);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await readFile(journalPath, "utf8")).toBe("existing\n");
    expect(synced).toBe(false);
  });

  it.each([
    ["raw command", { raw_command: "git push origin HEAD" }],
    ["raw prompt", { prompt: "/jhw:unlock req-018f21e0-7b2c-7a00-8000-000000000003" }],
    ["script", { script: "#!/bin/sh\nprintenv" }],
    ["environment", { environment: { FAKE_API_TOKEN: SECRET } }],
    ["absolute cwd", { cwd: "/srv/private/worktree" }],
  ])("rejects %s fields before opening the journal", async (_label, forbidden) => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const journal = new GuardJournal(
      stateDir,
      {},
      createSensitiveDataPolicy({ FAKE_API_TOKEN: SECRET }, ["/srv/private/worktree"]),
    );

    await expect(journal.append({ ...event(), ...forbidden } as GuardJournalEvent))
      .rejects.toMatchObject({ code: "GUARD_JOURNAL_UNAVAILABLE" });
    await expect(lstat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an absolute path hidden in an otherwise bounded coordinate", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");

    await expect(new GuardJournal(stateDir).append(event({ session_id: "session /srv/private/worktree" })))
      .rejects.toMatchObject({ code: "GUARD_JOURNAL_UNAVAILABLE" });
    await expect(lstat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("inherits symlink and one-link protection from the shared journal append", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-guard-journal-"));
    roots.push(root);
    const stateDir = join(root, "state");
    const external = join(root, "external-journal");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(external, "outside\n", { mode: 0o600 });
    await symlink(external, join(stateDir, "guard-journal.jsonl"));

    await expect(new GuardJournal(stateDir).append(event())).rejects.toMatchObject({
      code: "GUARD_JOURNAL_UNAVAILABLE",
    });
    expect(await readFile(external, "utf8")).toBe("outside\n");

    await unlinkForRetry(join(stateDir, "guard-journal.jsonl"));
    await link(external, join(stateDir, "guard-journal.jsonl"));
    await expect(new GuardJournal(stateDir).append(event())).rejects.toMatchObject({
      code: "GUARD_JOURNAL_UNAVAILABLE",
    });
    expect(await readFile(external, "utf8")).toBe("outside\n");
  });
});

async function unlinkForRetry(path: string): Promise<void> {
  const { unlink } = await import("node:fs/promises");
  await unlink(path);
}
