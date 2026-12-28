import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendGuardHookDiagnostic,
  GUARD_HOOK_DIAGNOSTICS_FILE,
  GUARD_HOOK_DIAGNOSTICS_PREVIOUS_FILE,
  type GuardDiagnosticRow,
} from "../guard-diagnostics.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stateDir(create = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "jhw-guard-diagnostics-"));
  roots.push(root);
  const dir = join(root, "state");
  if (create) await mkdir(dir, { mode: 0o700 });
  return dir;
}

const row = (overrides: Partial<GuardDiagnosticRow> = {}): GuardDiagnosticRow => ({
  adapter: "codex", event: "PreToolUse", mode: "observe", kind: "unrecorded_allow", code: "GUARD_UNAVAILABLE", ...overrides,
});

describe("Guard hook diagnostics", () => {
  it("does not create an uninitialized state directory or any file", async () => {
    const dir = await stateDir(false);
    await appendGuardHookDiagnostic(dir, row());
    await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readdir(join(dir, ".."))).resolves.toEqual([]);
  });

  it("appends one small private row with fixed vocabulary and no lock file", async () => {
    const dir = await stateDir();
    await appendGuardHookDiagnostic(dir, row({ kind: "deadline", elapsed_ms: 6500 }));
    await appendGuardHookDiagnostic(dir, row());
    const raw = await readFile(join(dir, GUARD_HOOK_DIAGNOSTICS_FILE), "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(Buffer.byteLength(`${line}\n`, "utf8")).toBeLessThanOrEqual(1024);
    expect(JSON.parse(lines[0]!)).toEqual({
      v: 1, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u), adapter: "codex", event: "PreToolUse",
      mode: "observe", kind: "deadline", code: "GUARD_UNAVAILABLE", elapsed_ms: 6500,
    });
    expect((await stat(join(dir, GUARD_HOOK_DIAGNOSTICS_FILE))).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual([GUARD_HOOK_DIAGNOSTICS_FILE]);
  });

  const limit = 1024 * 1024;
  const rowsOf = async (file: string) =>
    (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

  it.each(["deadline", "latency", "unrecorded_allow", "decode_failure"] as const)(
    "moves a full file aside and records the %s row in a new one",
    async (kind) => {
      const dir = await stateDir();
      const file = join(dir, GUARD_HOOK_DIAGNOSTICS_FILE);
      const full = "x".repeat(limit);
      await writeFile(file, full, { mode: 0o600 });

      await appendGuardHookDiagnostic(dir, row({ kind }));

      expect(await rowsOf(file)).toEqual([expect.objectContaining({ kind })]);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await readFile(join(dir, GUARD_HOOK_DIAGNOSTICS_PREVIOUS_FILE), "utf8")).toBe(full);
    },
  );

  it("records the same unknown field names once per file, bounded and without odd names", async () => {
    const dir = await stateDir();
    const file = join(dir, GUARD_HOOK_DIAGNOSTICS_FILE);
    const unknown = (overrides: Partial<GuardDiagnosticRow> = {}) =>
      row({ adapter: "claude", kind: "unknown_fields", code: undefined, fields: ["attachments"], ...overrides });

    for (let call = 0; call < 3; call += 1) await appendGuardHookDiagnostic(dir, unknown());
    expect(await rowsOf(file)).toEqual([{
      v: 1, at: expect.any(String), adapter: "claude", event: "PreToolUse", mode: "observe",
      kind: "unknown_fields", fields: ["attachments"],
    }]);
    await appendGuardHookDiagnostic(dir, unknown({ event: "UserPromptSubmit" }));
    await appendGuardHookDiagnostic(dir, unknown({ fields: ["effort.budget"] }));
    await appendGuardHookDiagnostic(dir, unknown({ fields: ["ok", "/srv/private", "line\nbreak", "n".repeat(65)] }));
    await appendGuardHookDiagnostic(dir, unknown({ fields: Array.from({ length: 40 }, (_value, index) => `${"f".repeat(60)}${index}`) }));
    const fields = (await rowsOf(file)).slice(1).map((entry) => entry.fields as string[]);
    expect(fields.slice(0, 3)).toEqual([["attachments"], ["effort.budget"], ["ok", "(other)"]]);
    expect(fields[3]).toHaveLength(9);
    expect(fields[3]?.at(-1)).toBe("(other)");

    await writeFile(file, "x".repeat(limit), { mode: 0o600 });
    await appendGuardHookDiagnostic(dir, unknown());
    expect(await rowsOf(file)).toEqual([expect.objectContaining({ fields: ["attachments"] })]);
  });

  it("appends every kind to the current file until it is full", async () => {
    const dir = await stateDir();
    const file = join(dir, GUARD_HOOK_DIAGNOSTICS_FILE);
    await writeFile(file, "x".repeat(limit - 1), { mode: 0o600 });
    await appendGuardHookDiagnostic(dir, row({ kind: "latency", elapsed_ms: 4000 }));
    expect((await stat(file)).size).toBeGreaterThan(limit);
    expect(await readdir(dir)).toEqual([GUARD_HOOK_DIAGNOSTICS_FILE]);
  });

  it("keeps only the current file and the one before it", async () => {
    const dir = await stateDir();
    const file = join(dir, GUARD_HOOK_DIAGNOSTICS_FILE);
    for (const fill of ["a", "b", "c"]) {
      await writeFile(file, fill.repeat(limit), { mode: 0o600 });
      await appendGuardHookDiagnostic(dir, row());
    }
    expect((await readdir(dir)).sort()).toEqual([GUARD_HOOK_DIAGNOSTICS_FILE, GUARD_HOOK_DIAGNOSTICS_PREVIOUS_FILE].sort());
    expect(await readFile(join(dir, GUARD_HOOK_DIAGNOSTICS_PREVIOUS_FILE), "utf8")).toBe("c".repeat(limit));
    expect(await rowsOf(file)).toHaveLength(1);
  });

  it.each<[string, (dir: string, file: string) => Promise<void>]>([
    ["readable by others", async (_dir, file) => {
      await writeFile(file, "x".repeat(limit), { mode: 0o600 });
      await chmod(file, 0o644);
    }],
    ["linked twice", async (dir, file) => {
      await writeFile(file, "x".repeat(limit), { mode: 0o600 });
      await link(file, join(dir, "..", "second-link"));
    }],
    ["a symbolic link", async (dir, file) => {
      await writeFile(join(dir, "..", "target"), "x".repeat(limit), { mode: 0o600 });
      await symlink(join(dir, "..", "target"), file);
    }],
  ])("leaves a full file that is %s where it is", async (_label, place) => {
    const dir = await stateDir();
    const file = join(dir, GUARD_HOOK_DIAGNOSTICS_FILE);
    await place(dir, file);

    await expect(appendGuardHookDiagnostic(dir, row())).resolves.toBeUndefined();

    expect(await readdir(dir)).toEqual([GUARD_HOOK_DIAGNOSTICS_FILE]);
    expect(await readFile(file, "utf8")).toBe("x".repeat(limit));
  });

  it("keeps recording when several hooks find the file full at once", async () => {
    const dir = await stateDir();
    const file = join(dir, GUARD_HOOK_DIAGNOSTICS_FILE);
    await writeFile(file, "x".repeat(limit), { mode: 0o600 });

    await expect(Promise.all(Array.from({ length: 12 }, () => appendGuardHookDiagnostic(dir, row()))))
      .resolves.toHaveLength(12);
    await appendGuardHookDiagnostic(dir, row({ kind: "deadline" }));

    // Which rows survive is not promised here, only that nothing is stuck and nothing piles up.
    expect((await rowsOf(file)).at(-1)).toMatchObject({ kind: "deadline" });
    expect((await readdir(dir)).sort()).toEqual([GUARD_HOOK_DIAGNOSTICS_FILE, GUARD_HOOK_DIAGNOSTICS_PREVIOUS_FILE].sort());
  });

  it("swallows an unsafe existing file or state directory", async () => {
    const dir = await stateDir();
    const file = join(dir, GUARD_HOOK_DIAGNOSTICS_FILE);
    await writeFile(file, "", { mode: 0o644 });
    await expect(appendGuardHookDiagnostic(dir, row())).resolves.toBeUndefined();
    expect(await readFile(file, "utf8")).toBe("");

    const root = await mkdtemp(join(tmpdir(), "jhw-guard-diagnostics-link-"));
    roots.push(root);
    await mkdir(join(root, "target"), { mode: 0o700 });
    await symlink(join(root, "target"), join(root, "state"));
    await expect(appendGuardHookDiagnostic(join(root, "state"), row())).resolves.toBeUndefined();
    expect(await readdir(join(root, "target"))).toEqual([]);
  });
});
