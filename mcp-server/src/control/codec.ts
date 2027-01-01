import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, normalize, parse, relative, resolve, sep } from "node:path";
import type { ZodType } from "zod/v3";

import { ControlError } from "./errors.js";
import type { SensitiveDataPolicy } from "./sensitive-data.js";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const temporaryFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
export const MAX_REGISTRY_RECORD_BYTES = 64 * 1024;

export interface RegistryHeadPort {
  assertHeadRegularFile(relativePath: string): Promise<void>;
  readHeadRegularBlob(relativePath: string): Promise<Buffer>;
  listHeadDirectoryEntries(relativeDirectory: string, maximumEntries: number): Promise<RegistryDirectoryEntry[]>;
  /** True when the committed side of a comparison is behind the checkout. */
  committedViewIsStale?(): Promise<boolean>;
}

export interface RecordIdentity {
  field: string;
  value: string;
}

export interface RegistryDirectoryEntry {
  name: string;
  kind: "file" | "directory";
}

/** Directories shared by the reads of one `withHeldDirectories` call, by relative path; "" is the Registry root. */
export type HeldRegistryDirectories = Map<string, FileHandle>;

function isNotFound(cause: unknown): cause is NodeJS.ErrnoException {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
}

function descriptorPath(directory: FileHandle, name: string): string {
  return `/proc/self/fd/${directory.fd}/${name}`;
}

function safeRelativePath(value: string): string[] {
  if (!value || value.includes("\0") || isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) {
    throw new ControlError("INVALID_REGISTRY_PATH", "Registry record path must be a safe relative path");
  }
  const normalized = normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith(`..${sep}`) || normalized !== value) {
    throw new ControlError("INVALID_REGISTRY_PATH", "Registry record path must be canonical and traversal-free");
  }
  const components = value.split("/");
  if (components.some((component) => !component || component === "." || component === ".." || component.includes("\\"))) {
    throw new ControlError("INVALID_REGISTRY_PATH", "Registry record path contains an unsafe component");
  }
  return components;
}

function corrupt(message: string, relativePath?: string): ControlError {
  return new ControlError("REGISTRY_CORRUPT", message, relativePath ? { relativePath } : {});
}

async function closeQuietly(handle: FileHandle | undefined): Promise<void> {
  await handle?.close().catch(() => undefined);
}

/**
 * Descriptor-relative Registry record I/O. Each operation resolves the absolute
 * configured root once, walks every component with O_NOFOLLOW, and retains the
 * resulting directory descriptors until the operation is complete.
 * `withHeldDirectories` retains them across the reads of one audit instead.
 */
export class RegistryRecordStore {
  constructor(
    private readonly configuredRoot: string,
    private readonly head: RegistryHeadPort,
    private readonly sensitiveData: SensitiveDataPolicy,
  ) {}

  async readJson<T>(relativePath: string, schema: ZodType<T>, identity?: RecordIdentity): Promise<T> {
    const value = await this.readOptionalJson(relativePath, schema, identity);
    if (value === undefined) throw corrupt("Required Registry record is missing", relativePath);
    return value;
  }

  /**
   * Runs `read` with directories its reads open once and share, instead of
   * walking from the filesystem root for every record. Each record is still
   * opened, checked and compared with HEAD on its own; only the walk is shared,
   * so the reads must run one after another. A shared descriptor stays on the
   * directory it was opened on, so every path is walked again at the end and the
   * result is refused when one of them now leads to another directory.
   */
  async withHeldDirectories<T>(read: (held: HeldRegistryDirectories) => Promise<T>): Promise<T> {
    const held: HeldRegistryDirectories = new Map();
    try {
      const result = await read(held);
      await this.assertHeldDirectoriesCurrent(held);
      return result;
    } finally {
      for (const directory of held.values()) await closeQuietly(directory);
    }
  }

  private async heldDirectory(
    held: HeldRegistryDirectories,
    components: readonly string[],
  ): Promise<FileHandle | undefined> {
    const path = components.join("/");
    const known = held.get(path);
    if (known) return known;
    let root = held.get("");
    if (!root) {
      root = await this.openRoot();
      held.set("", root);
    }
    const directory = await this.openParent(root, components, false);
    if (directory) held.set(path, directory);
    return directory;
  }

  private async assertHeldDirectoriesCurrent(held: HeldRegistryDirectories): Promise<void> {
    const root = await this.openRoot();
    try {
      for (const [path, directory] of held) {
        const current = await this.openParent(root, path ? path.split("/") : [], false);
        try {
          const before = await directory.stat({ bigint: true });
          const after = await current?.stat({ bigint: true });
          if (after?.dev !== before.dev || after.ino !== before.ino) {
            throw corrupt("Registry directory was replaced while it was read", path || undefined);
          }
        } finally {
          if (current !== root) await closeQuietly(current);
        }
      }
    } finally {
      await closeQuietly(root);
    }
  }

  async readOptionalJson<T>(
    relativePath: string,
    schema: ZodType<T>,
    identity?: RecordIdentity,
    held?: HeldRegistryDirectories,
  ): Promise<T | undefined> {
    const components = safeRelativePath(relativePath);
    const committed = await this.committedBytesOptional(relativePath);
    let root: FileHandle | undefined;
    let parent: FileHandle | undefined;
    let file: FileHandle | undefined;
    try {
      if (held) {
        parent = await this.heldDirectory(held, components.slice(0, -1));
      } else {
        root = await this.openRoot();
        parent = await this.openParent(root, components.slice(0, -1), false);
      }
      if (!parent) {
        if (committed) throw corrupt("Committed Registry record is missing from the checkout", relativePath);
        return undefined;
      }
      try {
        file = await open(descriptorPath(parent, components.at(-1) as string), readFlags);
      } catch (cause) {
        if (isNotFound(cause)) {
          if (committed) throw corrupt("Committed Registry record is missing from the checkout", relativePath);
          return undefined;
        }
        throw corrupt("Registry record leaf is symbolic or not a regular file", relativePath);
      }
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) {
        throw corrupt("Registry record leaf must be a single-link regular file", relativePath);
      }
      const bytes = await this.boundedFileBytes(file, info, relativePath);
      if (!committed || !bytes.equals(committed)) {
        // Same distinction the directory listing makes: a pinned read whose
        // checkout has moved on is stale, and saying "corrupt" would send the
        // operator after a Registry that is fine.
        if (await this.head.committedViewIsStale?.()) {
          throw new ControlError("REGISTRY_MOVED_DURING_READ", "Registry HEAD moved while this read was in progress", {
            relativePath,
          });
        }
        if (!committed) throw corrupt("Existing Registry record is not present in HEAD", relativePath);
        throw corrupt("Registry checkout bytes disagree with HEAD", relativePath);
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw corrupt("Registry record is not valid JSON-subset YAML", relativePath);
      }
      this.sensitiveData.assertSafe(text);
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw corrupt("Registry record is not valid JSON-subset YAML", relativePath);
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw corrupt("Registry record failed schema validation", relativePath);
      if (identity) {
        const record = parsed.data as Record<string, unknown>;
        if (record[identity.field] !== identity.value) {
          throw corrupt("Registry record path and embedded identity disagree", relativePath);
        }
      }
      this.sensitiveData.assertSafe(parsed.data);
      return parsed.data;
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Registry record could not be read safely", relativePath);
    } finally {
      await closeQuietly(file);
      if (!held) {
        if (parent !== root) await closeQuietly(parent);
        await closeQuietly(root);
      }
    }
  }

  async writeJson(relativePath: string, value: unknown): Promise<void> {
    this.sensitiveData.assertSafe(value);
    await this.writeText(relativePath, `${JSON.stringify(value, null, 2)}\n`);
  }

  /** Lists only direct regular-file names under a descriptor-retained directory. */
  async listRegularFileNames(relativeDirectory: string, maximumEntries: number): Promise<string[]> {
    return (await this.listDirectoryEntries(relativeDirectory, maximumEntries))
      .filter((entry) => entry.kind === "file")
      .map((entry) => entry.name);
  }

  async listDirectoryEntries(
    relativeDirectory: string,
    maximumEntries: number,
    held?: HeldRegistryDirectories,
  ): Promise<RegistryDirectoryEntry[]> {
    const components = safeRelativePath(relativeDirectory);
    if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1) {
      throw new ControlError("INVALID_REGISTRY_BOUND", "Registry listing requires a positive deterministic bound");
    }
    const committed = await this.head.listHeadDirectoryEntries(relativeDirectory, maximumEntries);
    this.sensitiveData.assertSafe(committed);
    let root: FileHandle | undefined;
    let directory: FileHandle | undefined;
    try {
      if (held) {
        directory = await this.heldDirectory(held, components);
      } else {
        root = await this.openRoot();
        directory = await this.openParent(root, components, false);
      }
      if (!directory) {
        if (committed.length > 0) throw corrupt("Committed Registry directory is missing from the checkout", relativeDirectory);
        return [];
      }
      const entries = await readdir(descriptorPath(directory, "."), { withFileTypes: true });
      if (entries.length > maximumEntries) throw corrupt("Registry directory exceeds its deterministic bound", relativeDirectory);
      const output: RegistryDirectoryEntry[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isFile()) {
          throw corrupt("Registry directory contains a non-regular entry", relativeDirectory);
        }
        output.push({ name: entry.name, kind: entry.isDirectory() ? "directory" : "file" });
      }
      const sorted = output.sort((left, right) => left.name.localeCompare(right.name));
      if (JSON.stringify(sorted) !== JSON.stringify(committed)) {
        // A read that pinned a commit sees the checkout move ahead of it. That
        // is this read being stale, not the Registry being damaged, and only
        // the difference between the two tells the operator whether to retry.
        if (await this.head.committedViewIsStale?.()) {
          throw new ControlError("REGISTRY_MOVED_DURING_READ", "Registry HEAD moved while this read was in progress", {
            relativeDirectory,
          });
        }
        throw corrupt("Registry checkout directory disagrees with HEAD", relativeDirectory);
      }
      return committed;
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Registry directory could not be listed safely", relativeDirectory);
    } finally {
      if (!held) {
        if (directory !== root) await closeQuietly(directory);
        await closeQuietly(root);
      }
    }
  }

  /** Proves that both the checkout leaf and the exact HEAD entry are regular files. */
  async assertCommittedRegularFile(relativePath: string): Promise<void> {
    const components = safeRelativePath(relativePath);
    const committed = await this.head.readHeadRegularBlob(relativePath);
    this.sensitiveData.assertSafe(new TextDecoder("utf-8", { fatal: true }).decode(committed));
    let root: FileHandle | undefined;
    let parent: FileHandle | undefined;
    let file: FileHandle | undefined;
    try {
      // Consult HEAD first so a missing/untracked required pointer retains the
      // stable HANDOFF_MISSING result instead of being mistaken for corruption.
      await this.head.assertHeadRegularFile(relativePath);
      root = await this.openRoot();
      parent = await this.openParent(root, components.slice(0, -1), false);
      if (!parent) throw corrupt("Committed Registry file is missing", relativePath);
      try {
        file = await open(descriptorPath(parent, components.at(-1) as string), readFlags);
      } catch {
        throw corrupt("Committed Registry file leaf is unavailable or symbolic", relativePath);
      }
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) {
        throw corrupt("Committed Registry file must be a single-link regular file", relativePath);
      }
      if (!(await this.boundedFileBytes(file, info, relativePath)).equals(committed)) {
        throw corrupt("Committed Registry checkout bytes disagree with HEAD", relativePath);
      }
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Committed Registry file could not be verified safely", relativePath);
    } finally {
      await closeQuietly(file);
      if (parent !== root) await closeQuietly(parent);
      await closeQuietly(root);
    }
  }

  /** Fails closed when an exclusive destination already exists in any form. */
  async assertAbsent(relativePath: string): Promise<void> {
    const components = safeRelativePath(relativePath);
    let root: FileHandle | undefined;
    let parent: FileHandle | undefined;
    let file: FileHandle | undefined;
    try {
      root = await this.openRoot();
      parent = await this.openParent(root, components.slice(0, -1), false);
      if (!parent) return;
      try {
        file = await open(descriptorPath(parent, components.at(-1) as string), readFlags);
      } catch (cause) {
        if (isNotFound(cause)) return;
        throw corrupt("Registry destination exists in an unsafe form", relativePath);
      }
      throw corrupt("Registry destination already exists", relativePath);
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Registry destination could not be inspected safely", relativePath);
    } finally {
      await closeQuietly(file);
      if (parent !== root) await closeQuietly(parent);
      await closeQuietly(root);
    }
  }

  /** Removes an existing committed record without resolving the leaf pathname again. */
  async remove(relativePath: string): Promise<void> {
    const components = safeRelativePath(relativePath);
    const leaf = components.at(-1) as string;
    let root: FileHandle | undefined;
    let parent: FileHandle | undefined;
    let file: FileHandle | undefined;
    try {
      root = await this.openRoot();
      parent = await this.openParent(root, components.slice(0, -1), false);
      if (!parent) throw corrupt("Registry record to remove is missing", relativePath);
      file = await open(descriptorPath(parent, leaf), readFlags).catch(() => {
        throw corrupt("Registry record to remove is unavailable or symbolic", relativePath);
      });
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1) {
        throw corrupt("Registry record to remove must be a single-link regular file", relativePath);
      }
      const committed = await this.head.readHeadRegularBlob(relativePath).catch(() => {
        throw corrupt("Registry record to remove is not a regular HEAD blob", relativePath);
      });
      this.sensitiveData.assertSafe(new TextDecoder("utf-8", { fatal: true }).decode(committed));
      if (!(await this.boundedFileBytes(file, before, relativePath)).equals(committed)) {
        throw corrupt("Registry record to remove disagrees with HEAD", relativePath);
      }
      await unlink(descriptorPath(parent, leaf));
      await parent.sync();
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Registry record could not be removed safely", relativePath);
    } finally {
      await closeQuietly(file);
      if (parent !== root) await closeQuietly(parent);
      await closeQuietly(root);
    }
  }

  async writeText(relativePath: string, contents: string): Promise<void> {
    this.sensitiveData.assertSafe(contents);
    if (Buffer.byteLength(contents, "utf8") > MAX_REGISTRY_RECORD_BYTES) {
      throw corrupt("Registry record exceeds its byte boundary", relativePath);
    }
    const components = safeRelativePath(relativePath);
    const leaf = components.at(-1) as string;
    const temporaryName = `.${leaf}.${randomUUID()}.tmp`;
    let root: FileHandle | undefined;
    let parent: FileHandle | undefined;
    let existing: FileHandle | undefined;
    let temporary: FileHandle | undefined;
    let published: FileHandle | undefined;
    try {
      root = await this.openRoot();
      parent = await this.openParent(root, components.slice(0, -1), true);
      if (!parent) throw corrupt("Registry record parent could not be created", relativePath);

      try {
        existing = await open(descriptorPath(parent, leaf), readFlags);
        const info = await existing.stat();
        if (!info.isFile() || info.nlink !== 1) {
          throw corrupt("Registry record leaf must be a single-link regular file", relativePath);
        }
        const committed = await this.head.readHeadRegularBlob(relativePath).catch(() => {
          throw corrupt("Existing Registry record is not a regular HEAD blob", relativePath);
        });
        if (!(await this.boundedFileBytes(existing, info, relativePath)).equals(committed)) {
          throw corrupt("Existing Registry record disagrees with HEAD", relativePath);
        }
      } catch (cause) {
        if (!isNotFound(cause)) throw cause;
      } finally {
        await closeQuietly(existing);
        existing = undefined;
      }

      temporary = await open(descriptorPath(parent, temporaryName), temporaryFlags, 0o600);
      let info = await temporary.stat();
      if (!info.isFile() || info.nlink !== 1) throw corrupt("Registry temporary file is unsafe", relativePath);
      await temporary.chmod(0o600);
      await temporary.writeFile(contents, "utf8");
      await temporary.sync();
      await temporary.close();
      temporary = undefined;

      await rename(descriptorPath(parent, temporaryName), descriptorPath(parent, leaf));
      published = await open(descriptorPath(parent, leaf), readFlags);
      info = await published.stat();
      if (!info.isFile() || info.nlink !== 1 || await published.readFile("utf8") !== contents) {
        throw corrupt("Published Registry record failed final verification", relativePath);
      }
      await published.close();
      published = undefined;
      await parent.sync();
    } catch (cause) {
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Registry record could not be written safely", relativePath);
    } finally {
      await closeQuietly(existing);
      await closeQuietly(temporary);
      await closeQuietly(published);
      if (parent) await unlink(descriptorPath(parent, temporaryName)).catch(() => undefined);
      if (parent !== root) await closeQuietly(parent);
      await closeQuietly(root);
    }
  }

  private async openRoot(): Promise<FileHandle> {
    if (!isAbsolute(this.configuredRoot)) {
      throw new ControlError("UNSAFE_REGISTRY_PATH", "Registry root must be absolute");
    }
    const target = resolve(this.configuredRoot);
    const filesystemRoot = parse(target).root;
    let current: FileHandle | undefined;
    try {
      current = await open(filesystemRoot, directoryFlags);
      for (const component of relative(filesystemRoot, target).split(sep).filter(Boolean)) {
        const next = await open(descriptorPath(current, component), directoryFlags);
        const info = await next.stat();
        if (!info.isDirectory()) {
          await next.close();
          throw corrupt("Registry root contains a non-directory component");
        }
        await current.close();
        current = next;
      }
      if (!(await current.stat()).isDirectory()) throw corrupt("Registry root is not a directory");
      return current;
    } catch (cause) {
      await closeQuietly(current);
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Registry root contains a symbolic or unavailable component");
    }
  }

  private async committedBytesOptional(relativePath: string): Promise<Buffer | undefined> {
    try {
      return await this.head.readHeadRegularBlob(relativePath);
    } catch (cause) {
      if (cause instanceof ControlError && cause.code === "HANDOFF_MISSING") return undefined;
      if (cause instanceof ControlError) throw cause;
      throw corrupt("Registry HEAD record could not be read", relativePath);
    }
  }

  private async boundedFileBytes(file: FileHandle, info: Awaited<ReturnType<FileHandle["stat"]>>, relativePath: string): Promise<Buffer> {
    if (info.size > MAX_REGISTRY_RECORD_BYTES) throw corrupt("Registry record exceeds its byte boundary", relativePath);
    const bytes = await file.readFile();
    if (bytes.length !== info.size || bytes.length > MAX_REGISTRY_RECORD_BYTES) {
      throw corrupt("Registry record changed during its bounded read", relativePath);
    }
    return bytes;
  }

  private async openParent(root: FileHandle, components: readonly string[], create: boolean): Promise<FileHandle | undefined> {
    let current = root;
    for (const component of components) {
      let next: FileHandle;
      try {
        next = await open(descriptorPath(current, component), directoryFlags);
      } catch (cause) {
        if (!isNotFound(cause)) throw corrupt("Registry path contains a symbolic or non-directory ancestor");
        if (!create) {
          if (current !== root) await current.close();
          return undefined;
        }
        try {
          await mkdir(descriptorPath(current, component), { mode: 0o700 });
          await current.sync();
          next = await open(descriptorPath(current, component), directoryFlags);
        } catch {
          throw corrupt("Registry directory could not be created safely");
        }
      }
      const info = await next.stat();
      if (!info.isDirectory()) {
        await next.close();
        throw corrupt("Registry path contains a non-directory ancestor");
      }
      if (current !== root) await current.close();
      current = next;
    }
    return current;
  }
}
