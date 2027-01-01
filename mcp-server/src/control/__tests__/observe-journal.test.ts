import { execFile as execFileCallback } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod/v3";

import { ObserveJournal } from "../observe-journal.js";

const roots: string[] = [];
const RowSchema = z.object({ sequence: z.number().int().nonnegative() }).strict();
const execFile = promisify(execFileCallback);
const mcpRoot = fileURLToPath(new URL("../../../", import.meta.url));

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; stateDir: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), "jhw-observe-journal-"));
  roots.push(root);
  const stateDir = join(root, "state");
  const path = join(stateDir, "guard-observe-journal.v1.jsonl");
  return { root, stateDir, path };
}

describe("ObserveJournal", () => {
  it("blocks the next writer after an incomplete prior row without changing the poison bytes", async () => {
    const { stateDir, path } = await fixture();
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(path, '{"sequence":', { mode: 0o600 });
    const before = await readFile(path);

    await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 2 }))
      .rejects.toMatchObject({ code: "JOURNAL_WRITE_FAILED" });

    expect(await readFile(path)).toEqual(before);
  });

  it("rejects invalid UTF-8, non-schema rows, and a missing final newline without changing bytes", async () => {
    for (const bytes of [
      Buffer.from([0x7b, 0xff, 0x7d, 0x0a]),
      Buffer.from('{"unexpected":true}\n', "utf8"),
      Buffer.from('{"sequence":1}', "utf8"),
    ]) {
      const { stateDir, path } = await fixture();
      await mkdir(stateDir, { mode: 0o700 });
      await writeFile(path, bytes, { mode: 0o600 });

      await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 2 }))
        .rejects.toMatchObject({ code: "JOURNAL_WRITE_FAILED" });
      expect(await readFile(path)).toEqual(bytes);
    }
  });

  it("leaves independently parseable schema-valid rows after sequential appends", async () => {
    const { stateDir, path } = await fixture();
    const journal = new ObserveJournal(stateDir, RowSchema);

    await journal.append({ sequence: 1 });
    await journal.append({ sequence: 2 });

    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    expect(lines.map((line) => RowSchema.parse(JSON.parse(line)))).toEqual([
      { sequence: 1 },
      { sequence: 2 },
    ]);
  });

  it("serializes two independent writer processes into schema-valid rows", async () => {
    const { stateDir, path } = await fixture();
    const run = (sequence: number, mode = "normal") => execFile(
      join(mcpRoot, "node_modules/.bin/vitest"),
      ["run", "src/control/__tests__/observe-journal-process.test.ts", "--pool=forks"],
      {
        cwd: mcpRoot,
        env: {
          ...process.env,
          OBSERVE_PROCESS_STATE_DIR: stateDir,
          OBSERVE_PROCESS_MODE: mode,
          OBSERVE_PROCESS_SEQUENCE: String(sequence),
        },
      },
    );

    await Promise.all([run(1), run(2)]);
    const rows = (await readFile(path, "utf8")).trimEnd().split("\n")
      .map((line) => RowSchema.parse(JSON.parse(line)));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.sequence).sort()).toEqual([1, 2]);

    const poisoned = await fixture();
    const runPoisoned = (sequence: number, mode: string) => execFile(
      join(mcpRoot, "node_modules/.bin/vitest"),
      ["run", "src/control/__tests__/observe-journal-process.test.ts", "--pool=forks"],
      {
        cwd: mcpRoot,
        env: {
          ...process.env,
          OBSERVE_PROCESS_STATE_DIR: poisoned.stateDir,
          OBSERVE_PROCESS_MODE: mode,
          OBSERVE_PROCESS_SEQUENCE: String(sequence),
        },
      },
    );
    await runPoisoned(1, "short");
    const prefix = await readFile(poisoned.path);
    await runPoisoned(2, "blocked");
    expect(await readFile(poisoned.path)).toEqual(prefix);
  });

  it("accepts a second writer that read a new lock before its creator finished preparing it", async () => {
    const { stateDir, path } = await fixture();
    await mkdir(stateDir, { mode: 0o700 });
    const lockName = "guard-observe-journal.lock";
    const signal = (): { promise: Promise<void>; resolve: () => void } => {
      let resolve!: () => void;
      return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
    };
    const [created, observed, prepared] = [signal(), signal(), signal()];
    // Creates the lock, then waits until the second writer has read its metadata. The delay
    // keeps a later metadata change out of the timestamp tick that the second writer saw.
    const creator = new ObserveJournal(stateDir, RowSchema, {
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        directory.openFile = async (name, flags, mode) => {
          const file = await openFile(name, flags, mode);
          if (name !== lockName || mode === undefined) return file;
          const stat = file.stat.bind(file) as (options?: { bigint?: boolean }) => Promise<unknown>;
          Object.defineProperty(file, "stat", {
            configurable: true,
            value: async (options?: { bigint?: boolean }) => {
              if (!options?.bigint) {
                created.resolve();
                await observed.promise;
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              const info = await stat(options);
              if (options?.bigint) prepared.resolve();
              return info;
            },
          });
          return file;
        };
      },
    });
    // Reads the metadata, takes the lock, and compares only after the creator prepared the file.
    let reads = 0;
    const second = new ObserveJournal(stateDir, RowSchema, {
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        directory.openFile = async (name, flags, mode) => {
          const existing = name === lockName && mode === undefined;
          if (existing && reads++ > 0) await prepared.promise;
          const file = await openFile(name, flags, mode);
          if (!existing || reads > 1) return file;
          const stat = file.stat.bind(file) as (options?: { bigint?: boolean }) => Promise<unknown>;
          Object.defineProperty(file, "stat", {
            configurable: true,
            value: async (options?: { bigint?: boolean }) => {
              const info = await stat(options);
              if (options?.bigint) observed.resolve();
              return info;
            },
          });
          return file;
        };
      },
    });

    await Promise.all([
      creator.append({ sequence: 1 }),
      created.promise.then(() => second.append({ sequence: 2 })),
    ]);

    expect(reads).toBeGreaterThan(1);
    const rows = (await readFile(path, "utf8")).trimEnd().split("\n")
      .map((line) => RowSchema.parse(JSON.parse(line)));
    expect(rows.map((row) => row.sequence).sort()).toEqual([1, 2]);
    expect((await lstat(join(stateDir, lockName))).mode & 0o7777).toBe(0o600);
  });

  it("makes a new lock private when its creation mode came out different", async () => {
    const { stateDir, path } = await fixture();
    const lockName = "guard-observe-journal.lock";
    let created = 0;
    const journal = new ObserveJournal(stateDir, RowSchema, {
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        directory.openFile = async (name, flags, mode) => {
          const file = await openFile(name, flags, mode);
          if (name === lockName && mode !== undefined) {
            created++;
            await file.chmod(0o400);
          }
          return file;
        };
      },
    });

    await journal.append({ sequence: 1 });

    expect(created).toBe(1);
    expect((await lstat(join(stateDir, lockName))).mode & 0o7777).toBe(0o600);
    expect(await readFile(path, "utf8")).toBe('{"sequence":1}\n');
  });

  it("detects a path replacement after sync while preserving both inode contents", async () => {
    const { stateDir, path } = await fixture();
    const retained = `${path}.retained`;
    const journal = new ObserveJournal(stateDir, RowSchema, {
      afterJournalSync: async () => {
        await rename(path, retained);
        await writeFile(path, "", { mode: 0o600 });
      },
    });

    await expect(journal.append({ sequence: 1 })).rejects.toMatchObject({ code: "JOURNAL_WRITE_FAILED" });
    expect(await readFile(retained, "utf8")).toBe('{"sequence":1}\n');
    expect(await readFile(path, "utf8")).toBe("");
  });

  it("rejects publication when an ancestor rename detaches the retained state directory from its canonical path", async () => {
    const root = await mkdtemp(join(tmpdir(), "jhw-observe-ancestor-"));
    roots.push(root);
    const parent = join(root, "canonical");
    const moved = join(root, "moved");
    const stateDir = join(parent, "state");
    const canonicalJournal = join(stateDir, "guard-observe-journal.v1.jsonl");
    const movedJournal = join(moved, "state", "guard-observe-journal.v1.jsonl");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const journal = new ObserveJournal(stateDir, RowSchema, {
      afterDirectoryOpen: async () => {
        await rename(parent, moved);
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
      },
    });

    await expect(journal.append({ sequence: 1 })).rejects.toBeDefined();
    await expect(lstat(canonicalJournal)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(movedJournal)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a non-sticky group/world-writable ancestor before appending", async () => {
    const { root, stateDir, path } = await fixture();
    await chmod(root, 0o777);

    await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 1 })).rejects.toBeDefined();
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects post-sync journal path metadata that disagrees with the retained FD", async () => {
    const { stateDir, path } = await fixture();
    let synced = false;
    let journalOpens = 0;
    const journal = new ObserveJournal(stateDir, RowSchema, {
      afterJournalSync: () => { synced = true; },
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        directory.openFile = async (name, flags, mode) => {
          const file = await openFile(name, flags, mode);
          if (name === "guard-observe-journal.v1.jsonl" && ++journalOpens > 1) {
            const stat = file.stat.bind(file);
            Object.defineProperty(file, "stat", {
              configurable: true,
              value: async (options?: { bigint?: boolean }) => {
                if (!options?.bigint) return stat();
                const info = await stat({ bigint: true });
                return synced ? { ...info, isFile: () => true, ctimeNs: info.ctimeNs + 1n } : info;
              },
            });
          }
          return file;
        };
      },
    });

    await expect(journal.append({ sequence: 1 })).rejects.toMatchObject({ code: "JOURNAL_WRITE_FAILED" });
    expect(await readFile(path, "utf8")).toBe('{"sequence":1}\n');
  });

  it("rejects post-acquire lock path metadata that disagrees with the retained FD", async () => {
    const { stateDir, path } = await fixture();
    let lockOpens = 0;
    const journal = new ObserveJournal(stateDir, RowSchema, {
      afterDirectoryOpen(directory) {
        const openFile = directory.openFile.bind(directory);
        directory.openFile = async (name, flags, mode) => {
          const file = await openFile(name, flags, mode);
          if (name === "guard-observe-journal.lock" && ++lockOpens > 1) {
            const stat = file.stat.bind(file);
            Object.defineProperty(file, "stat", {
              configurable: true,
              value: async (options?: { bigint?: boolean }) => {
                if (!options?.bigint) return stat();
                const info = await stat({ bigint: true });
                return { ...info, isFile: () => true, mtimeNs: info.mtimeNs + 1n };
              },
            });
          }
          return file;
        };
      },
    });

    await expect(journal.append({ sequence: 1 })).rejects.toBeDefined();
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects lock metadata changed after the journal sync and before returning", async () => {
    const { stateDir, path } = await fixture();
    const lockPath = join(stateDir, "guard-observe-journal.lock");
    const journal = new ObserveJournal(stateDir, RowSchema, {
      afterJournalSync: async () => { await chmod(lockPath, 0o640); },
    });

    await expect(journal.append({ sequence: 1 })).rejects.toBeDefined();
    expect(await readFile(path, "utf8")).toBe('{"sequence":1}\n');
  });

  describe("rotation", () => {
    const ARCHIVE_PATTERN = /^guard-observe-journal\.v1\.\d{8}T\d{6}Z-[0-9a-f-]{36}\.jsonl$/;
    const rows = (count: number): Buffer => Buffer.from(
      Array.from({ length: count }, (_, sequence) => JSON.stringify({ sequence })).join("\n") + "\n", "utf8");
    const archives = async (stateDir: string): Promise<string[]> =>
      (await readdir(stateDir)).filter((name) => name.startsWith("guard-observe-journal.v1.") && name !== "guard-observe-journal.v1.jsonl");

    async function prefilled(bytes: Buffer): Promise<{ stateDir: string; path: string }> {
      const { stateDir, path } = await fixture();
      await mkdir(stateDir, { mode: 0o700 });
      await writeFile(path, bytes, { mode: 0o600 });
      return { stateDir, path };
    }

    it("rotates a journal holding 4096 rows into a private archive before appending", async () => {
      const bytes = rows(4096);
      const { stateDir, path } = await prefilled(bytes);

      await new ObserveJournal(stateDir, RowSchema).append({ sequence: 9_000 });

      expect(await readFile(path, "utf8")).toBe('{"sequence":9000}\n');
      const found = await archives(stateDir);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(ARCHIVE_PATTERN);
      expect(await readFile(join(stateDir, found[0]!))).toEqual(bytes);
      expect((await lstat(join(stateDir, found[0]!))).mode & 0o7777).toBe(0o600);
      expect((await lstat(path)).mode & 0o7777).toBe(0o600);
    });

    it("keeps at most 4096 rows live: no rotation at 4095 rows, rotation on the next append", async () => {
      const { stateDir, path } = await prefilled(rows(4095));
      const journal = new ObserveJournal(stateDir, RowSchema);

      await journal.append({ sequence: 9_000 });
      expect((await readFile(path, "utf8")).trimEnd().split("\n")).toHaveLength(4096);
      expect(await archives(stateDir)).toEqual([]);

      await journal.append({ sequence: 9_001 });
      expect(await readFile(path, "utf8")).toBe('{"sequence":9001}\n');
      const found = await archives(stateDir);
      expect(found).toHaveLength(1);
      expect((await readFile(join(stateDir, found[0]!), "utf8")).trimEnd().split("\n")).toHaveLength(4096);
    });

    it("rotates when the next row would push the file past half the byte bound", async () => {
      // 1024 valid whitespace-padded rows of exactly 4096 bytes: well under 4096 rows, exactly half the byte bound.
      const half = 4 * 1024 * 1024;
      const all = Buffer.from(Array.from({ length: 1024 }, () =>
        `{"sequence":1${" ".repeat(4096 - 15)}}\n`).join(""), "utf8");
      expect(all.length).toBe(half);
      const { stateDir, path } = await prefilled(all);

      await new ObserveJournal(stateDir, RowSchema).append({ sequence: 3 });

      expect(await readFile(path, "utf8")).toBe('{"sequence":3}\n');
      const found = await archives(stateDir);
      expect(found).toHaveLength(1);
      // toEqual walks these 4 MiB one byte at a time and takes seconds.
      expect((await readFile(join(stateDir, found[0]!))).equals(all)).toBe(true);
    });

    it("migrates a journal that already holds the old 8192-row hard bound", async () => {
      const bytes = rows(8 * 1024);
      const { stateDir, path } = await prefilled(bytes);

      await new ObserveJournal(stateDir, RowSchema).append({ sequence: 9_000 });

      expect(await readFile(path, "utf8")).toBe('{"sequence":9000}\n');
      const found = await archives(stateDir);
      expect(found).toHaveLength(1);
      expect(await readFile(join(stateDir, found[0]!))).toEqual(bytes);
    });

    it("never moves a journal that fails validation, even above the rotation threshold", async () => {
      for (const tail of ['{"unexpected":true}\n', '{"sequence":']) {
        const bytes = Buffer.concat([rows(4096), Buffer.from(tail, "utf8")]);
        const { stateDir, path } = await prefilled(bytes);

        await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 9_000 }))
          .rejects.toMatchObject({ code: "JOURNAL_WRITE_FAILED" });

        expect(await archives(stateDir)).toEqual([]);
        expect(await readFile(path)).toEqual(bytes);
      }
    });

    const HOUR = 60 * 60 * 1000;
    const archivedAgo = (ms: number): string => {
      const stamp = new Date(Date.now() - ms).toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
      return `.${stamp}-6e60b8eb-e463-4b25-9963-87ae618a59dd.jsonl`;
    };
    const expired = `guard-observe-journal.v1${archivedAgo(30 * 24 * HOUR + HOUR)}`;

    it("removes only its own archives older than 30 days when it rotates", async () => {
      const { stateDir, path } = await prefilled(rows(4096));
      const old = archivedAgo(400 * 24 * HOUR);
      const kept = [
        `guard-observe-journal.v1${archivedAgo(30 * 24 * HOUR - HOUR)}`,
        `guard-journal${old}`,
        `guard-observe-journal.v2${old}`,
        `guard-observe-journal.v1${old}.bak`,
        `guard-observe-journal.v1${old.slice(0, 17)}.jsonl`,
        "guard-observe-journal.v1.archived.jsonl",
        `guard-observe-journal.v1.copy${old}`,
      ];
      for (const name of [expired, `guard-observe-journal.v1${old}`, ...kept]) {
        await writeFile(join(stateDir, name), "{}\n", { mode: 0o600 });
      }
      const folder = `guard-observe-journal.v1${archivedAgo(500 * 24 * HOUR)}`;
      await mkdir(join(stateDir, folder));

      await new ObserveJournal(stateDir, RowSchema).append({ sequence: 9_000 });

      expect(await readFile(path, "utf8")).toBe('{"sequence":9000}\n');
      const names = await readdir(stateDir);
      const rotated = names.filter((name) => ARCHIVE_PATTERN.test(name) && name !== folder && !kept.includes(name));
      expect(rotated).toHaveLength(1);
      expect(await readFile(join(stateDir, rotated[0]!))).toEqual(rows(4096));
      expect(names.sort()).toEqual(
        [...kept, folder, rotated[0]!, "guard-observe-journal.lock", "guard-observe-journal.v1.jsonl"].sort());
    });

    it("keeps an expired archive while it does not rotate", async () => {
      const { stateDir } = await prefilled(rows(1));
      await writeFile(join(stateDir, expired), "{}\n", { mode: 0o600 });

      await new ObserveJournal(stateDir, RowSchema).append({ sequence: 1 });

      expect(await archives(stateDir)).toEqual([expired]);
    });

    it.each(["listNames", "unlinkWithin"])("records the row when %s fails on an expired archive", async (method) => {
      const { stateDir, path } = await prefilled(rows(4096));
      await writeFile(join(stateDir, expired), "{}\n", { mode: 0o600 });
      let calls = 0;

      await new ObserveJournal(stateDir, RowSchema, {
        afterDirectoryOpen(directory) {
          Object.defineProperty(directory, method, {
            value: async () => { calls += 1; throw Object.assign(new Error("denied"), { code: "EACCES" }); },
          });
        },
      }).append({ sequence: 9_000 });

      expect(calls).toBe(1);
      expect(await readFile(path, "utf8")).toBe('{"sequence":9000}\n');
      expect(await archives(stateDir)).toContain(expired);
    });

    it("appends to a missing and to an empty journal without rotating", async () => {
      const missing = await fixture();
      await new ObserveJournal(missing.stateDir, RowSchema).append({ sequence: 1 });
      expect(await readFile(missing.path, "utf8")).toBe('{"sequence":1}\n');
      expect(await archives(missing.stateDir)).toEqual([]);

      const empty = await prefilled(Buffer.alloc(0));
      await new ObserveJournal(empty.stateDir, RowSchema).append({ sequence: 1 });
      expect(await readFile(empty.path, "utf8")).toBe('{"sequence":1}\n');
      expect(await archives(empty.stateDir)).toEqual([]);
    });
  });

  it("rejects unsafe observe files and lock files without touching their targets", async () => {
    for (const leaf of ["guard-observe-journal.v1.jsonl", "guard-observe-journal.lock"]) {
      for (const kind of ["symlink", "hardlink"] as const) {
        const { root, stateDir, path } = await fixture();
        await mkdir(stateDir, { mode: 0o700 });
        const external = join(root, `${leaf}-${kind}`);
        await writeFile(external, "outside", { mode: 0o600 });
        const target = join(stateDir, leaf);
        if (kind === "symlink") await symlink(external, target);
        else await link(external, target);

        await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 1 })).rejects.toBeDefined();
        expect(await readFile(external, "utf8")).toBe("outside");
        if (leaf !== "guard-observe-journal.v1.jsonl") {
          await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    }
  });

  it("rejects special mode bits on the state directory, lock, and journal", async () => {
    for (const leaf of [undefined, "guard-observe-journal.lock", "guard-observe-journal.v1.jsonl"] as const) {
      const { stateDir, path } = await fixture();
      await mkdir(stateDir, { mode: 0o700 });
      if (leaf) await writeFile(join(stateDir, leaf), "", { mode: 0o600 });
      await chmod(leaf ? join(stateDir, leaf) : stateDir, leaf ? 0o4600 : 0o4700);

      await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 1 })).rejects.toBeDefined();
      if (leaf !== "guard-observe-journal.v1.jsonl") {
        await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
  });

  it("rejects a state namespace that is not owned by the current UID", async () => {
    const { stateDir, path } = await fixture();
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    try {
      await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 1 })).rejects.toBeDefined();
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      getuid.mockRestore();
    }
  });

  it.each(["guard-observe-journal.lock", "guard-observe-journal.v1.jsonl"])(
    "rejects a foreign-owned %s descriptor before publication",
    async (foreignLeaf) => {
      const { stateDir, path } = await fixture();
      const journal = new ObserveJournal(stateDir, RowSchema, {
        afterDirectoryOpen(directory) {
          const openFile = directory.openFile.bind(directory);
          directory.openFile = async (name, flags, mode) => {
            const file = await openFile(name, flags, mode);
            if (name === foreignLeaf) {
              const stat = file.stat.bind(file);
              Object.defineProperty(file, "stat", {
                configurable: true,
                value: async (options?: { bigint?: boolean }) => {
                  const info = await stat(options as never);
                  return {
                    ...info,
                    isFile: () => true,
                    uid: typeof info.uid === "bigint" ? info.uid + 1n : info.uid + 1,
                  };
                },
              });
            }
            return file;
          };
        },
      });

      await expect(journal.append({ sequence: 1 })).rejects.toBeDefined();
      if (foreignLeaf.endsWith("lock")) await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readFile(path, "utf8")).toBe("");
    },
  );

  it("preserves a fully written row when fsync fails and blocks the next writer on valid framing", async () => {
    const { stateDir, path } = await fixture();
    const journal = new ObserveJournal(stateDir, RowSchema, {
      syncJournalFile: async () => { throw new Error("fsync failed"); },
    });

    await expect(journal.append({ sequence: 1 })).rejects.toMatchObject({ code: "JOURNAL_WRITE_FAILED" });
    expect(await readFile(path, "utf8")).toBe('{"sequence":1}\n');
    await expect(new ObserveJournal(stateDir, RowSchema).append({ sequence: 2 })).resolves.toBeUndefined();
  });
});
