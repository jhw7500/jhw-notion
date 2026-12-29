import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";

import type { ControlConfig } from "./config.js";
import { MAX_REGISTRY_RECORD_BYTES, type RegistryDirectoryEntry } from "./codec.js";
import { ControlError } from "./errors.js";
import { MAX_HANDOFF_BYTES } from "./handoff.js";
import type { ProcessResult, ProcessRunOptions, RawProcessRunOptions } from "./process.js";
import { createSensitiveDataPolicy, type SensitiveDataPolicy } from "./sensitive-data.js";
import { githubSlugFromRemote } from "./github-source.js";

export interface RegistryMutationResult {
  /** Exact registry-relative paths that this mutation changed and must stage. */
  paths: readonly string[];
  /** Regular blobs whose exact Git object IDs must survive staging and commit. */
  expectedRegularBlobs?: readonly { path: string; objectId: string }[];
}

export type RegistryMutation = () => Promise<RegistryMutationResult>;

export interface ProcessRunnerLike {
  run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult>;
  runRaw?(command: string, args: string[], options: RawProcessRunOptions | undefined, maximumBytes: number): Promise<Buffer>;
}

interface RawProcessRunnerLike extends ProcessRunnerLike {
  runRaw(command: string, args: string[], options: RawProcessRunOptions | undefined, maximumBytes: number): Promise<Buffer>;
}

const MAX_HEAD_DIRECTORY_ENTRIES = 10_000;
const MAX_HEAD_TREE_ROW_BYTES = 384;
const gitObjectIdPattern = /^[0-9a-f]{40,64}$/;

/**
 * Committed blob bytes by object name, shared by every reader in the process.
 * An object name is the hash of its content, so bytes read once for a name are
 * the bytes of that name for as long as the process lives; an audit that walks
 * every record on each lookup then asks Git once per distinct record instead
 * of once per visit. Only successful reads are kept, and the whole map is
 * dropped rather than allowed to grow past its byte bound.
 */
const MAX_COMMITTED_BLOB_CACHE_BYTES = 32 * 1024 * 1024;
const committedBlobs = new Map<string, Buffer>();
let committedBlobBytes = 0;

export interface RegistryTransactionResult {
  commit: string;
  changed: boolean;
}

function isSafeRegistryRelativePath(path: string): boolean {
  if (!path || path.includes("\0") || path.includes("\\") || isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) return false;
  const normalized = normalize(path);
  return normalized === path && normalized !== "." && normalized !== ".." && !normalized.startsWith(`..${sep}`) &&
    path.split("/").every((component) => component.length > 0 && component !== "." && component !== "..");
}

interface HeadBlobEntry {
  objectId: string;
  size: bigint;
}

/**
 * One `ls-tree -l` row, or undefined when it is not a regular file. `-l`
 * right-aligns the size, so the metadata is whitespace separated rather than
 * single-space separated. Shared so a batched listing and a single lookup
 * cannot come to different conclusions about the same row.
 */
function parseHeadTreeRow(row: string): { path: string; objectId: string; size: bigint } | undefined {
  const tab = row.indexOf("\t");
  if (tab < 0) return undefined;
  const metadata = row.slice(0, tab).split(/ +/).filter((field) => field.length > 0);
  const [mode, type, objectId, size] = metadata;
  if (
    (mode !== "100644" && mode !== "100755") ||
    type !== "blob" ||
    !/^[0-9a-f]{40,64}$/.test(objectId ?? "") ||
    !/^(?:0|[1-9][0-9]*)$/.test(size ?? "")
  ) {
    return undefined;
  }
  return { path: row.slice(tab + 1), objectId: objectId as string, size: BigInt(size as string) };
}

/**
 * Splits `cat-file --batch` output into the requested blobs, in request order,
 * or returns undefined unless every one is exactly `<oid> blob <size>\n`, that
 * many bytes and `\n`, with nothing left over. A `missing` row, another type,
 * another size or any trailing byte rejects the whole answer.
 */
function parseCatFileBatch(
  output: Buffer,
  requested: readonly { objectId: string; size: number }[],
): Buffer[] | undefined {
  const blobs: Buffer[] = [];
  let cursor = 0;
  for (const { objectId, size } of requested) {
    const header = Buffer.from(`${objectId} blob ${size}\n`, "utf8");
    if (!output.subarray(cursor, cursor + header.length).equals(header)) return undefined;
    cursor += header.length;
    if (cursor + size + 1 > output.length || output[cursor + size] !== 0x0a) return undefined;
    // A copy, so a remembered blob does not keep the whole answer alive.
    blobs.push(Buffer.from(output.subarray(cursor, cursor + size)));
    cursor += size + 1;
  }
  return cursor === output.length ? blobs : undefined;
}

function isNonFastForwardPushFailure(error: ControlError): boolean {
  const stderr = typeof error.details.stderr === "string" ? error.details.stderr : "";
  return /(?:non-fast-forward|\(fetch first\)|Updates were rejected because the remote contains work)/i.test(stderr);
}

/**
 * Serializes a registry mutation into one local commit and one non-forced
 * fast-forward push. Callers must already hold the host mutation lock.
 */
export class RegistryGit {
  constructor(
    private readonly config: ControlConfig,
    private readonly runner: ProcessRunnerLike,
    private readonly sensitiveData: SensitiveDataPolicy = createSensitiveDataPolicy(process.env, [
      config.registryDir,
      config.stateDir,
      config.worktreeRoot,
    ]),
    private readonly isolatedFixtureRemote?: () => Promise<void>,
  ) {}

  /**
   * Entries of one committed subtree, held only for the call that asked for
   * them. An audit reads every record under a directory, and asking the tree
   * once for all of them costs the same as asking it once for one.
   */
  private committedTree?: {
    commit?: string;
    directories: readonly string[];
    subtrees: Map<string, Promise<Map<string, HeadBlobEntry>>>;
    /** One blob prefetch per scoped directory; each settles and never rejects. */
    prefetches: Map<string, Promise<void>>;
    holders: number;
    ready: Promise<void>;
  };
  private readonly readOnlyGit = new AsyncLocalStorage<boolean>();

  /**
   * Requires an exact path in the current clean HEAD tree to be a regular file.
   * This deliberately consults Git metadata rather than trusting the worktree.
   */
  async assertHeadRegularFile(relativePath: string): Promise<void> {
    await this.headRegularBlobObjectId(relativePath);
  }

  /** Reads the exact regular blob object ID selected by HEAD tree metadata. */
  async headRegularBlobObjectId(relativePath: string): Promise<string> {
    return (await this.headRegularBlobEntry(relativePath)).objectId;
  }

  /** Hashes one current regular worktree file with Git's path and object-format semantics. */
  async worktreeRegularBlobObjectId(relativePath: string): Promise<string> {
    if (!isSafeRegistryRelativePath(relativePath)) {
      throw new ControlError("INVALID_REGISTRY_PATH", "Registry file path must be a safe relative path");
    }

    const absolutePath = join(this.config.registryDir, relativePath);
    try {
      const [registryRoot, resolvedPath, metadata] = await Promise.all([
        realpath(this.config.registryDir),
        realpath(absolutePath),
        lstat(absolutePath),
      ]);
      if (!metadata.isFile() || !resolvedPath.startsWith(`${registryRoot}${sep}`)) {
        throw new Error("Registry worktree path is not a contained regular file");
      }
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to hash a regular Registry worktree file");
    }

    let output: string;
    try {
      output = (await this.git([
        "hash-object",
        `--path=${relativePath}`,
        "--",
        relativePath,
      ])).stdout;
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to hash a regular Registry worktree file");
    }
    const objectId = output.endsWith("\n") ? output.slice(0, -1) : output;
    if (!gitObjectIdPattern.test(objectId)) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry worktree hash is not one object name");
    }
    return objectId;
  }

  /**
   * Runs `read` against one commit, with the entries of `relativeDirectories`
   * already in hand so the reads inside it consult one tree listing instead of
   * asking for each path in turn. A path outside those directories is still
   * asked for individually, because a listing that does not cover a path cannot
   * say it is absent.
   *
   * The commit is resolved once and every read inside the scope uses it rather
   * than HEAD. That is not an optimisation: read-only commands reach these
   * audits without the host mutation lock, so HEAD can move underneath one, and
   * a listing taken before the reads would otherwise be older than they are —
   * turning "added while we looked" from something harmless into a record the
   * directory lists and the read cannot find.
   *
   * The scope belongs to the instance rather than to one call. Concurrent
   * callers share it and it is released when the last of them leaves; one that
   * arrives while another holds a scope for different directories reads through
   * the ordinary path, since the held listing cannot answer for it.
   */
  async withCommittedTree<T>(relativeDirectories: readonly string[], read: () => Promise<T>): Promise<T> {
    // Published before the listing is fetched, so callers that arrive while it
    // is still being fetched wait for that one rather than starting their own.
    const held = this.committedTree;
    if (held) {
      held.holders += 1;
      return this.releasingCommittedTree(held, read);
    }
    const scope: NonNullable<RegistryGit["committedTree"]> = {
      commit: undefined,
      directories: [...relativeDirectories],
      subtrees: new Map<string, Promise<Map<string, HeadBlobEntry>>>(),
      prefetches: new Map<string, Promise<void>>(),
      holders: 1,
      ready: Promise.resolve(),
    };
    // Only the commit is resolved up front. A subtree is listed the first time
    // something under it is read, so declaring a directory the work turns out
    // not to touch costs nothing.
    scope.ready = (async () => { scope.commit = await this.headCommit(); })();
    this.committedTree = scope;
    return this.releasingCommittedTree(scope, read);
  }

  async withCommittedTreeReadOnly<T>(relativeDirectories: readonly string[], read: () => Promise<T>): Promise<T> {
    return this.withReadOnlyGit(() => this.withCommittedTree(relativeDirectories, read));
  }

  private async releasingCommittedTree<T>(
    scope: NonNullable<RegistryGit["committedTree"]>,
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      await scope.ready;
      return await read();
    } finally {
      // Released by the last caller out, not by the first: a scope torn down
      // early would leave the others reading a different commit than they
      // started on.
      if ((scope.holders -= 1) === 0 && this.committedTree === scope) this.committedTree = undefined;
    }
  }

  /** The commit a scope pins itself to, proven to be an object name. */
  private async headCommit(): Promise<string> {
    let output: string;
    try {
      output = (await this.git(["rev-parse", "HEAD"])).stdout.trim();
    } catch {
      // Reported the way every other failed HEAD inspection here is, rather
      // than leaking the command failure this one happens to start from.
      throw new ControlError("REGISTRY_CORRUPT", "Unable to resolve Registry HEAD");
    }
    if (!/^[0-9a-f]{40,64}$/.test(output)) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD is not an object name");
    }
    return output;
  }

  /** The commit reads should name: a scope's, or HEAD outside one. */
  private headRevision(): string {
    return this.committedTree?.commit ?? "HEAD";
  }

  /** The commit a held scope pins its reads to, or undefined outside one. */
  committedTreeCommit(): string | undefined {
    return this.committedTree?.commit;
  }

  /**
   * Whether a scope is reading a commit HEAD has since left. A scope freezes
   * the committed side but not the checkout, so once HEAD moves the two stop
   * agreeing — which is a stale read, not a damaged Registry, and the caller
   * has to be able to tell them apart before it says which.
   */
  async committedViewIsStale(): Promise<boolean> {
    const pinned = this.committedTree?.commit;
    if (pinned === undefined) return false;
    return (await this.headCommit()) !== pinned;
  }

  /** Fails closed when the committed view no longer matches Registry HEAD. */
  async assertCommittedViewCurrent(): Promise<void> {
    const pinned = this.committedTree?.commit;
    if (pinned === undefined) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry final fence requires a committed-tree scope");
    }
    const current = await this.headCommit();
    if (current !== pinned) {
      throw new ControlError(
        "REGISTRY_MOVED_DURING_READ",
        "Registry HEAD moved while this read was in progress",
      );
    }
  }

  /** One recursive listing, held to the same gates a single lookup applies. */
  private async committedSubtree(relativeDirectory: string, commit: string): Promise<Map<string, HeadBlobEntry>> {
    if (!isSafeRegistryRelativePath(relativeDirectory)) {
      throw new ControlError("INVALID_REGISTRY_PATH", "Registry directory path must be a safe relative path", { relativeDirectory });
    }
    let output: string;
    try {
      output = (await this.git(["ls-tree", "-r", "-l", "-z", commit, "--", relativeDirectory])).stdout;
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to inspect Registry HEAD subtree", { relativeDirectory });
    }
    const entries = new Map<string, HeadBlobEntry>();
    for (const row of output.split("\0")) {
      if (row.length === 0) continue;
      const parsed = parseHeadTreeRow(row);
      if (!parsed) {
        // `-r` returns blobs and submodules; anything that is not a regular
        // file under a directory this audit walks is corruption, and saying so
        // here keeps the batched read exactly as strict as the single one.
        throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD subtree contains a non-regular entry", { relativeDirectory });
      }
      if (entries.has(parsed.path)) {
        throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD subtree repeats a path", { relativeDirectory });
      }
      entries.set(parsed.path, { objectId: parsed.objectId, size: parsed.size });
    }
    return entries;
  }

  /** The scoped directory a path belongs to, when a held scope covers it. */
  private coveringDirectory(
    scope: NonNullable<RegistryGit["committedTree"]>,
    relativePath: string,
  ): string | undefined {
    return scope.directories.find((directory) => relativePath.startsWith(`${directory}/`));
  }

  /** One listing per scoped directory, shared by everything that reads it. */
  private async subtreeEntries(
    scope: NonNullable<RegistryGit["committedTree"]>,
    directory: string,
  ): Promise<Map<string, HeadBlobEntry>> {
    const started = scope.subtrees.get(directory);
    if (started) return started;
    const commit = scope.commit;
    if (commit === undefined) throw new ControlError("REGISTRY_CORRUPT", "Registry scope has no resolved commit");
    // A failed listing is not remembered: one transient git failure would
    // otherwise fail every later read of the same directory in this scope.
    const pending = this.committedSubtree(directory, commit).catch((cause: unknown) => {
      scope.subtrees.delete(directory);
      throw cause;
    });
    scope.subtrees.set(directory, pending);
    return pending;
  }

  /**
   * Remembers the blobs of one scoped directory with a single `cat-file
   * --batch`, the first time one of them is read and not yet remembered. It is
   * only a shortcut: any failure is dropped with the memo untouched, the read
   * that asked carries on one blob at a time exactly as before, and nothing
   * here starts a listing or reaches the listing's own failure path.
   */
  private prefetchCommittedDirectory(
    scope: NonNullable<RegistryGit["committedTree"]>,
    directory: string,
    runner: RawProcessRunnerLike,
  ): Promise<void> {
    const started = scope.prefetches.get(directory);
    if (started) return started;
    const pending = (async () => {
      try {
        const listing = scope.subtrees.get(directory);
        if (!listing) return;
        const requested: { objectId: string; size: number }[] = [];
        const seen = new Set<string>();
        let total = 0;
        for (const { objectId, size } of (await listing).values()) {
          if (size > BigInt(MAX_REGISTRY_RECORD_BYTES) || committedBlobs.has(objectId) || seen.has(objectId)) continue;
          seen.add(objectId);
          requested.push({ objectId, size: Number(size) });
          total += Number(size);
        }
        if (requested.length === 0 || total > MAX_COMMITTED_BLOB_CACHE_BYTES / 2) return;
        const output = await runner.runRaw(
          "git",
          ["cat-file", "--batch"],
          {
            cwd: this.config.registryDir,
            input: Buffer.from(requested.map(({ objectId }) => `${objectId}\n`).join(""), "utf8"),
          },
          requested.reduce(
            (bytes, { objectId, size }) => bytes + Buffer.byteLength(`${objectId} blob ${size}\n`, "utf8") + size + 1,
            0,
          ),
        );
        const blobs = parseCatFileBatch(output, requested);
        if (!blobs) return;
        // One synchronous pass with at most one clear before it, so the byte
        // bound cannot drop part of this batch while it lands.
        let incoming = 0;
        requested.forEach(({ objectId }, index) => {
          if (!committedBlobs.has(objectId)) incoming += (blobs[index] as Buffer).length;
        });
        if (committedBlobBytes + incoming > MAX_COMMITTED_BLOB_CACHE_BYTES) {
          committedBlobs.clear();
          committedBlobBytes = 0;
        }
        requested.forEach(({ objectId }, index) => {
          if (committedBlobs.has(objectId)) return;
          committedBlobs.set(objectId, blobs[index] as Buffer);
          committedBlobBytes += (blobs[index] as Buffer).length;
        });
      } catch {
        // The per-blob reads answer instead.
      }
    })();
    scope.prefetches.set(directory, pending);
    return pending;
  }

  /**
   * Reads the whole HEAD tree entry for a path: mode, type, object ID and size
   * together. `-l` is what makes the size part of the same answer, so nothing
   * has to ask a second process for it, and every gate a read passes through
   * is decided by one atomic view of the tree.
   */
  private async headRegularBlobEntry(relativePath: string): Promise<HeadBlobEntry> {
    if (!isSafeRegistryRelativePath(relativePath)) {
      throw new ControlError("INVALID_REGISTRY_PATH", "Registry file path must be a safe relative path", { relativePath });
    }

    const scope = this.committedTree;
    const covering = scope && this.coveringDirectory(scope, relativePath);
    if (scope && covering !== undefined) {
      const held = (await this.subtreeEntries(scope, covering)).get(relativePath);
      if (held) return held;
      throw new ControlError("HANDOFF_MISSING", "Registry HEAD does not contain the required file", { relativePath });
    }

    let output: string;
    try {
      output = (await this.git(["ls-tree", "-l", "-z", this.headRevision(), "--", relativePath])).stdout;
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to inspect Registry HEAD file", { relativePath });
    }

    const entries = output.split("\0").filter((entry) => entry.length > 0);
    if (entries.length === 0) {
      throw new ControlError("HANDOFF_MISSING", "Registry HEAD does not contain the required file", { relativePath });
    }
    if (entries.length !== 1) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD returned an ambiguous file entry", { relativePath });
    }

    const parsed = parseHeadTreeRow(entries[0] as string);
    if (!parsed || parsed.path !== relativePath) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD path is not a regular file", { relativePath });
    }
    return { objectId: parsed.objectId, size: parsed.size };
  }

  /**
   * Reads exact committed blob bytes. This bypasses the text/redacting process
   * path because a Handoff is immutable evidence and must survive restoration
   * byte-for-byte (including content that happens to equal a host secret).
   */
  async readHeadRegularBlob(relativePath: string, maximumBytes = MAX_REGISTRY_RECORD_BYTES): Promise<Buffer> {
    const { objectId, size } = await this.headRegularBlobEntry(relativePath);
    const rawRunner = this.runner as Partial<RawProcessRunnerLike>;
    if (typeof rawRunner.runRaw !== "function") {
      throw new ControlError("REGISTRY_CORRUPT", "Registry runner cannot read committed blob bytes", { relativePath });
    }
    if (size > BigInt(maximumBytes)) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD blob exceeds the Handoff byte limit", {
        relativePath,
        object_id: objectId,
      });
    }
    const scope = this.committedTree;
    const covering = scope && this.coveringDirectory(scope, relativePath);
    if (scope && covering !== undefined && !committedBlobs.has(objectId)) {
      await this.prefetchCommittedDirectory(scope, covering, rawRunner as RawProcessRunnerLike);
    }
    try {
      const remembered = committedBlobs.get(objectId);
      const bytes = remembered ?? await rawRunner.runRaw(
        "git",
        ["cat-file", "blob", objectId],
        { cwd: this.config.registryDir },
        maximumBytes,
      );
      if (bytes.length > maximumBytes) {
        // Defend the contract even for alternate ProcessRunner implementations.
        throw new ControlError("RAW_OUTPUT_TOO_LARGE", "Raw blob exceeds the Handoff byte limit");
      }
      if (remembered === undefined) {
        if (committedBlobBytes + bytes.length > MAX_COMMITTED_BLOB_CACHE_BYTES) {
          committedBlobs.clear();
          committedBlobBytes = 0;
        }
        committedBlobs.set(objectId, bytes);
        committedBlobBytes += bytes.length;
      }
      // A copy, so no caller can change what the next reader of this object sees.
      return Buffer.from(bytes);
    } catch {
      // In particular, never attach a Buffer or raw subprocess output here.
      throw new ControlError("REGISTRY_CORRUPT", "Unable to read Registry HEAD blob", {
        relativePath,
        object_id: objectId,
      });
    }
  }

  /** Lists the exact direct children selected by a proven regular HEAD tree. */
  async listHeadDirectoryEntries(relativeDirectory: string, maximumEntries: number): Promise<RegistryDirectoryEntry[]> {
    if (!isSafeRegistryRelativePath(relativeDirectory) || !Number.isSafeInteger(maximumEntries) ||
      maximumEntries < 1 || maximumEntries > MAX_HEAD_DIRECTORY_ENTRIES) {
      throw new ControlError("INVALID_REGISTRY_PATH", "Registry directory path or bound is invalid");
    }
    let roots: string[];
    try {
      const selected = await this.rawGit(
        ["ls-tree", "-z", this.headRevision(), "--", relativeDirectory],
        Buffer.byteLength(relativeDirectory, "utf8") + 128,
      );
      roots = this.decodeNulRows(selected);
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to inspect Registry HEAD directory");
    }
    if (roots.length === 0) return [];
    if (roots.length !== 1) throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD directory is ambiguous");
    const rootTab = (roots[0] as string).indexOf("\t");
    const [rootMode, rootType, treeId] = rootTab >= 0 ? (roots[0] as string).slice(0, rootTab).split(" ") : [];
    const rootPath = rootTab >= 0 ? (roots[0] as string).slice(rootTab + 1) : "";
    if (rootMode !== "040000" || rootType !== "tree" || rootPath !== relativeDirectory || !/^[0-9a-f]{40,64}$/.test(treeId ?? "")) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD path is not a directory tree");
    }
    let rows: string[];
    try {
      const output = await this.rawGit(
        ["ls-tree", "-z", treeId as string],
        (maximumEntries + 1) * MAX_HEAD_TREE_ROW_BYTES,
      );
      rows = this.decodeNulRows(output);
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to enumerate Registry HEAD directory");
    }
    if (rows.length > maximumEntries) throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD directory exceeds its bound");
    const entries = rows.map((row): RegistryDirectoryEntry => {
      const tab = row.indexOf("\t");
      const [mode, type] = tab >= 0 ? row.slice(0, tab).split(" ") : [];
      const name = tab >= 0 ? row.slice(tab + 1) : "";
      if (!name || name.includes("/") || name === "." || name === "..") {
        throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD directory contains an unsafe name");
      }
      if (mode === "040000" && type === "tree") return { name, kind: "directory" };
      if ((mode === "100644" || mode === "100755") && type === "blob") return { name, kind: "file" };
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD directory contains a non-regular entry");
    });
    return entries.sort((left, right) => left.name.localeCompare(right.name));
  }

  private async rawGit(args: string[], maximumBytes: number): Promise<Buffer> {
    const rawRunner = this.runner as Partial<RawProcessRunnerLike>;
    if (typeof rawRunner.runRaw !== "function") {
      throw new ControlError("REGISTRY_CORRUPT", "Registry runner cannot capture exact HEAD tree bytes");
    }
    return rawRunner.runRaw(
      "git",
      this.readOnlyGit.getStore() === true ? ["--no-optional-locks", ...args] : args,
      { cwd: this.config.registryDir },
      maximumBytes,
    );
  }

  private decodeNulRows(bytes: Buffer): string[] {
    if (bytes.length === 0) return [];
    if (bytes.at(-1) !== 0) throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD tree output is truncated");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const rows = text.slice(0, -1).split("\0");
    if (rows.some((row) => row.length === 0)) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD tree output contains an empty row");
    }
    this.sensitiveData.assertSafe(rows);
    return rows;
  }

  /** Reads a bounded, valid UTF-8 Handoff from a proven regular HEAD blob. */
  async readHeadRegularFile(relativePath: string): Promise<string> {
    try {
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await this.readHeadRegularBlob(relativePath, MAX_HANDOFF_BYTES),
      );
      this.sensitiveData.assertSafe(content);
      return content;
    } catch (cause) {
      if (cause instanceof ControlError && (cause.code === "HANDOFF_MISSING" || cause.code.startsWith("SENSITIVE_"))) throw cause;
      throw new ControlError("REGISTRY_CORRUPT", "Registry HEAD blob is not valid UTF-8", { relativePath });
    }
  }

  async transact(message: string, mutate: RegistryMutation): Promise<RegistryTransactionResult> {
    const initialHead = await this.assertReady();
    const mutation = await mutate();
    const stagedPaths = [...mutation.paths];
    if (new Set(stagedPaths).size !== stagedPaths.length || stagedPaths.length > MAX_HEAD_DIRECTORY_ENTRIES) {
      throw new ControlError("INVALID_MUTATION_PATH", "Registry mutation paths must be unique and bounded");
    }
    for (const path of stagedPaths) {
      if (!isSafeRegistryRelativePath(path)) {
        throw new ControlError("INVALID_MUTATION_PATH", "Registry mutations must return safe relative paths");
      }
    }
    const expectedRegularBlobs = [...(mutation.expectedRegularBlobs ?? [])];
    const expectedPaths = expectedRegularBlobs.map((expected) => expected.path);
    const stagedPathSet = new Set(stagedPaths);
    if (
      expectedRegularBlobs.length > MAX_HEAD_DIRECTORY_ENTRIES ||
      new Set(expectedPaths).size !== expectedPaths.length ||
      expectedRegularBlobs.some((expected) =>
        !isSafeRegistryRelativePath(expected.path) ||
        !stagedPathSet.has(expected.path) ||
        !gitObjectIdPattern.test(expected.objectId))
    ) {
      throw new ControlError("INVALID_MUTATION_PATH", "Registry expected blobs must be unique declared regular paths");
    }

    await this.assertVisibleIndex();
    const changed = (await this.registryStatus()).map((entry) => entry.path);
    if (changed.length === 0) {
      if (expectedRegularBlobs.length > 0) {
        throw new ControlError("MUTATION_PATH_MISMATCH", "Registry expected blobs require a staged mutation");
      }
      return { commit: initialHead, changed: false };
    }

    const unreported = changed.filter((path) => !stagedPathSet.has(path));
    if (stagedPaths.length === 0 || unreported.length > 0) {
      throw new ControlError(
        "MUTATION_PATH_MISMATCH",
        "Registry mutation changed paths not explicitly returned for staging",
      );
    }

    // Force-add only the caller-declared canonical paths. This prevents a
    // tracked/local exclude from turning a successful transaction into an
    // uncommitted worktree-only record while retaining the exact path audit.
    await this.git(["add", "-f", "--", ...stagedPaths]);
    await this.assertVisibleIndex();
    const staged = await this.nulPathList(["diff", "--cached", "--name-only", "-z", "HEAD", "--"]);
    const unreportedStaged = staged.filter((path) => !stagedPathSet.has(path));
    if (staged.length === 0 || unreportedStaged.length > 0) {
      throw new ControlError("MUTATION_PATH_MISMATCH", "Registry staged tree does not match declared mutation paths");
    }
    const remaining = await this.registryStatus();
    const remainingUnreported = remaining.map((entry) => entry.path).filter((path) => !stagedPathSet.has(path));
    if (remainingUnreported.length > 0) {
      throw new ControlError("MUTATION_PATH_MISMATCH", "Registry mutation left an unreported working-tree path");
    }
    for (const expected of expectedRegularBlobs) {
      if (await this.stagedRegularBlobObjectId(expected.path) !== expected.objectId) {
        throw new ControlError("MUTATION_PATH_MISMATCH", "Registry staged blob differs from the mutation expectation");
      }
    }
    await this.git(["commit", "-m", message]);
    const commit = await this.revision("HEAD");
    for (const expected of expectedRegularBlobs) {
      if (await this.explicitCommitRegularBlobObjectId(commit, expected.path) !== expected.objectId) {
        throw new ControlError("MUTATION_PATH_MISMATCH", "Registry committed blob differs from the mutation expectation");
      }
    }

    try {
      await this.assertRemoteIdentity();
      await this.remoteGit(["push", this.config.registryRemote, `HEAD:${this.config.registryBranch}`]);
    } catch (cause) {
      if (cause instanceof ControlError && cause.code === "COMMAND_FAILED" && isNonFastForwardPushFailure(cause)) {
        throw new ControlError("REMOTE_DIVERGED", "Registry push was rejected; no retry or force push was attempted", {
          local: commit,
          remote: `${this.config.registryRemote}/${this.config.registryBranch}`,
        });
      }
      throw cause;
    }

    try {
      await this.remoteGit(["fetch", this.config.registryRemote, this.config.registryBranch]);
      const verifiedHead = await this.revision("HEAD");
      const verifiedRemoteHead = await this.revision(`${this.config.registryRemote}/${this.config.registryBranch}`);
      if (verifiedHead !== verifiedRemoteHead) {
        throw new ControlError("REMOTE_VERIFY_FAILED", "Registry remote did not verify at the pushed commit", {
          local: verifiedHead,
          remote: verifiedRemoteHead,
        });
      }
    } catch (cause) {
      if (cause instanceof ControlError && cause.code === "REMOTE_VERIFY_FAILED") throw cause;
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new ControlError("REMOTE_VERIFY_FAILED", "Registry remote verification failed", { cause: message });
    }

    return { commit, changed: true };
  }

  /** Proves the exact mutation precondition without changing Registry state. */
  async assertReady(): Promise<string> {
    await this.assertRemoteIdentity();
    await this.assertVisibleIndex();
    const initialStatus = await this.registryStatus();
    if (initialStatus.length > 0) {
      throw new ControlError("REGISTRY_DIRTY", "Registry checkout has pre-existing or ignored changes");
    }

    await this.remoteGit(["fetch", this.config.registryRemote, this.config.registryBranch]);
    const initialHead = await this.revision("HEAD");
    const initialRemoteHead = await this.revision(`${this.config.registryRemote}/${this.config.registryBranch}`);
    if (initialHead !== initialRemoteHead) {
      throw new ControlError("REMOTE_DIVERGED", "Registry checkout is not at the remote branch head", {
        local: initialHead,
        remote: initialRemoteHead,
      });
    }

    return initialHead;
  }

  /** Proves current remote equality without fetch or optional Git locks. */
  async assertReadyReadOnly(): Promise<string> {
    return this.withReadOnlyGit(async () => {
      await this.assertRemoteIdentity();
      await this.assertVisibleIndex();
      if ((await this.registryStatus()).length > 0) {
        throw new ControlError("REGISTRY_DIRTY", "Registry checkout has pre-existing or ignored changes");
      }
      const head = await this.revision("HEAD");
      const remote = (await this.git([
        "ls-remote", "--exit-code", this.config.registryRemote, `refs/heads/${this.config.registryBranch}`,
      ])).stdout.trim();
      const rows = remote.split("\n").filter(Boolean);
      if (rows.length !== 1 || rows[0] !== `${head}\trefs/heads/${this.config.registryBranch}`) {
        throw new ControlError("REMOTE_DIVERGED", "Registry checkout is not at the remote branch head", {
          local: head,
          remote: `${this.config.registryRemote}/${this.config.registryBranch}`,
        });
      }
      return head;
    });
  }

  private async assertRemoteIdentity(): Promise<void> {
    if (this.isolatedFixtureRemote) return this.isolatedFixtureRemote();
    const observedRoot = (await this.git(["rev-parse", "--show-toplevel"])).stdout.trim();
    let configuredRoot: string;
    let actualRoot: string;
    try {
      [configuredRoot, actualRoot] = await Promise.all([
        realpath(this.config.registryDir),
        realpath(observedRoot),
      ]);
    } catch {
      throw new ControlError("REGISTRY_ROOT_MISMATCH", "Registry directory is not the exact Git checkout root");
    }
    if (configuredRoot !== actualRoot) {
      throw new ControlError("REGISTRY_ROOT_MISMATCH", "Registry directory is not the exact Git checkout root");
    }
    const fetchUrls = (await this.git([
      "remote", "get-url", "--all", this.config.registryRemote,
    ])).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    const pushUrls = (await this.git([
      "remote", "get-url", "--push", "--all", this.config.registryRemote,
    ])).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (fetchUrls.length !== 1 || pushUrls.length !== 1) {
      throw new ControlError("AMBIGUOUS_REGISTRY_REMOTE", "Registry remote must have exactly one fetch and push URL");
    }
    let fetchSlug: string;
    let pushSlug: string;
    try {
      fetchSlug = githubSlugFromRemote(fetchUrls[0] as string, true);
      pushSlug = githubSlugFromRemote(pushUrls[0] as string, true);
    } catch {
      throw new ControlError("REGISTRY_REMOTE_NOT_SSH", "Registry fetch and push URLs must be canonical GitHub SSH URLs");
    }
    if (
      fetchSlug.toLowerCase() !== this.config.registryRepository.toLowerCase() ||
      pushSlug.toLowerCase() !== this.config.registryRepository.toLowerCase()
    ) {
      throw new ControlError("REGISTRY_REMOTE_MISMATCH", "Registry fetch or push URL does not match configured repository identity");
    }
  }

  private async assertVisibleIndex(): Promise<void> {
    let rows: string[];
    try {
      rows = this.decodeNulRows(await this.rawGit(
        ["ls-files", "-v", "-z", "--"],
        MAX_HEAD_DIRECTORY_ENTRIES * MAX_HEAD_TREE_ROW_BYTES,
      ));
    } catch {
      throw new ControlError("REGISTRY_INDEX_UNSAFE", "Registry index visibility could not be proven");
    }
    if (rows.length > MAX_HEAD_DIRECTORY_ENTRIES) {
      throw new ControlError("REGISTRY_INDEX_UNSAFE", "Registry index exceeds its bounded audit");
    }
    for (const row of rows) {
      if (!row.startsWith("H ") || !isSafeRegistryRelativePath(row.slice(2))) {
        throw new ControlError(
          "REGISTRY_INDEX_UNSAFE",
          "Registry index contains a hidden, sparse, or noncanonical entry",
        );
      }
    }
  }

  private async registryStatus(): Promise<Array<{ status: string; path: string }>> {
    let rows: string[];
    try {
      rows = this.decodeNulRows(await this.rawGit(
        ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"],
        MAX_HEAD_DIRECTORY_ENTRIES * MAX_HEAD_TREE_ROW_BYTES,
      ));
    } catch {
      throw new ControlError("REGISTRY_DIRTY", "Registry checkout status could not be proven exactly");
    }
    if (rows.length > MAX_HEAD_DIRECTORY_ENTRIES) {
      throw new ControlError("REGISTRY_DIRTY", "Registry checkout status exceeds its bounded audit");
    }
    const entries: Array<{ status: string; path: string }> = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as string;
      const status = row.slice(0, 2);
      const path = row.slice(3);
      if (row.length < 4 || row[2] !== " " || !isSafeRegistryRelativePath(path)) {
        throw new ControlError("REGISTRY_DIRTY", "Registry checkout status contains an ambiguous path");
      }
      entries.push({ status, path });
      if (/[RC]/.test(status)) {
        const originalPath = rows[index + 1];
        if (!originalPath || !isSafeRegistryRelativePath(originalPath)) {
          throw new ControlError("REGISTRY_DIRTY", "Registry checkout rename source is invalid");
        }
        index += 1;
        if (status.includes("R")) entries.push({ status, path: originalPath });
      }
    }
    return entries;
  }

  private async nulPathList(args: string[]): Promise<string[]> {
    let rows: string[];
    try {
      rows = this.decodeNulRows(await this.rawGit(args, MAX_HEAD_DIRECTORY_ENTRIES * MAX_HEAD_TREE_ROW_BYTES));
    } catch {
      throw new ControlError("MUTATION_PATH_MISMATCH", "Registry staged paths could not be proven exactly");
    }
    if (rows.length > MAX_HEAD_DIRECTORY_ENTRIES || rows.some((path) => !isSafeRegistryRelativePath(path))) {
      throw new ControlError("MUTATION_PATH_MISMATCH", "Registry staged path audit is invalid");
    }
    return rows;
  }

  private async stagedRegularBlobObjectId(relativePath: string): Promise<string> {
    let rows: string[];
    try {
      rows = this.decodeNulRows(await this.rawGit(
        ["ls-files", "--stage", "-z", "--", relativePath],
        Buffer.byteLength(relativePath, "utf8") + 128,
      ));
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to inspect the staged Registry blob");
    }
    if (rows.length !== 1) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry index returned an ambiguous expected blob");
    }
    const row = rows[0] as string;
    const tab = row.indexOf("\t");
    const metadata = tab >= 0 ? row.slice(0, tab).split(" ") : [];
    const [mode, objectId, stage, extra] = metadata;
    const path = tab >= 0 ? row.slice(tab + 1) : "";
    if (
      (mode !== "100644" && mode !== "100755") ||
      !gitObjectIdPattern.test(objectId ?? "") ||
      stage !== "0" ||
      extra !== undefined ||
      path !== relativePath
    ) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry index expected blob is not one stage-zero regular file");
    }
    return objectId as string;
  }

  /** Reads one path from the explicit new commit, never from a held committedTree revision. */
  private async explicitCommitRegularBlobObjectId(commit: string, relativePath: string): Promise<string> {
    if (!gitObjectIdPattern.test(commit) || !isSafeRegistryRelativePath(relativePath)) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry commit blob coordinates are invalid");
    }
    let rows: string[];
    try {
      rows = this.decodeNulRows(await this.rawGit(
        ["ls-tree", "-l", "-z", commit, "--", relativePath],
        Buffer.byteLength(relativePath, "utf8") + MAX_HEAD_TREE_ROW_BYTES,
      ));
    } catch {
      throw new ControlError("REGISTRY_CORRUPT", "Unable to inspect the new Registry commit blob");
    }
    if (rows.length !== 1) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry commit returned an ambiguous expected blob");
    }
    const parsed = parseHeadTreeRow(rows[0] as string);
    if (!parsed || parsed.path !== relativePath) {
      throw new ControlError("REGISTRY_CORRUPT", "Registry commit expected blob is not one regular file");
    }
    return parsed.objectId;
  }

  private async git(args: string[], options: Pick<ProcessRunOptions, "sharedSshDirectory"> = {}): Promise<ProcessResult> {
    return this.runner.run(
      "git",
      this.readOnlyGit.getStore() === true ? ["--no-optional-locks", ...args] : args,
      { cwd: this.config.registryDir, ...options },
    );
  }

  /**
   * Fetch and push may share one ssh connection. The read-only path keeps its
   * own, because it must not leave a socket in the state directory.
   */
  private async remoteGit(args: string[]): Promise<ProcessResult> {
    return this.git(args, { sharedSshDirectory: this.config.stateDir });
  }

  private async withReadOnlyGit<T>(operation: () => Promise<T>): Promise<T> {
    return this.readOnlyGit.run(true, operation);
  }

  private async revision(ref: string): Promise<string> {
    return (await this.git(["rev-parse", ref])).stdout.trim();
  }
}
