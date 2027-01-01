import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, stat, type FileHandle } from "node:fs/promises";
import { parse, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { z } from "zod/v3";

import type { ControlConfig } from "./config.js";
import { ControlError } from "./errors.js";
import {
  createGuardHostCoordinateAuthority,
  type GuardHostCoordinateAuthority,
} from "./guard-coordinate.js";
import { openSecureStateDirectory, type SecureStateDirectory, type SecureStateDirectoryHooks } from "./journal.js";
import {
  OffsetDateTimeSchema,
  RegistryMutationCommandSchema,
  type ErrorReason,
  type LockHolderSummary,
  type RegistryMutationCommand,
} from "./schemas.js";
import { isSensitiveEnvironmentKey } from "./sensitive-data.js";

const MAX_CAPTURE_BYTES = 1024 * 1024;
const DEFAULT_PROCESS_TIMEOUT_MS = 120_000;
const MAX_PROCESS_TIMEOUT_MS = 600_000;
const PROCESS_STOP_GRACE_MS = 100;
const LOCK_HELPER_TIMEOUT_MS = 5_000;
const LOCK_HOLDER_RECORD_MAX_BYTES = 1024;
const GUARD_REGISTRY_WAIT_SECONDS = 5;
const GUARD_REGISTRY_ADMISSION_LIMIT = 16;
/** A shared ssh connection closes itself after this long without a command. */
const SHARED_SSH_IDLE_SECONDS = 10;
/**
 * ssh refuses a socket path of 108 bytes or more. It replaces `%C` with 40
 * characters and adds 17 more to the name while it creates the socket.
 */
const SHARED_SSH_DIRECTORY_MAX_BYTES = 107 - "/ssh-".length - 40 - 17;

export interface ProcessResult {
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProcessRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Private directory in which `run` lets ssh keep a socket, so that commands
   * naming the same directory within seconds of each other share a connection.
   */
  sharedSshDirectory?: string;
}

/** `runRaw` alone can feed a child: bytes written to its stdin, which is then closed. */
export interface RawProcessRunOptions extends ProcessRunOptions {
  input?: Buffer;
}

export type GhCredential = "project" | "repo";

/** Removes credentials before spawning ordinary host subprocesses. */
export function sanitizedChildEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized = Object.fromEntries(Object.entries(env).filter(([key]) => !isSensitiveEnvironmentKey(key)));
  const configuredSsh = sanitized.GIT_SSH_COMMAND?.trim() || "ssh";
  return {
    ...sanitized,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    GIT_SSH_COMMAND: /(?:^|\s)-o\s*BatchMode=|(?:^|\s)-oBatchMode=/.test(configuredSsh)
      ? configuredSsh
      : `${configuredSsh} -oBatchMode=yes`,
  };
}

/**
 * Adds connection sharing to the default ssh command. With no usable socket path
 * ssh fails instead of connecting, so each command then keeps its own connection,
 * as it does when the operator chose the ssh command. The keepalive makes ssh
 * notice a dead shared connection, which a new connection would not have met.
 */
async function sharedSshEnvironment(
  env: NodeJS.ProcessEnv,
  directory: string | undefined,
): Promise<NodeJS.ProcessEnv> {
  if (
    directory === undefined
    || env.GIT_SSH_COMMAND?.trim()
    || !/^\/[A-Za-z0-9._/-]+$/.test(directory)
    || directory.length > SHARED_SSH_DIRECTORY_MAX_BYTES
  ) return env;
  const info = await lstat(directory).catch(() => undefined);
  if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return env;
  return {
    ...env,
    GIT_SSH_COMMAND: `ssh -oBatchMode=yes -oControlMaster=auto -oControlPath=${directory}/ssh-%C`
      + ` -oControlPersist=${SHARED_SSH_IDLE_SECONDS} -oServerAliveInterval=5 -oServerAliveCountMax=2`,
  };
}

function timeoutMs(options: ProcessRunOptions): number {
  const value = options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_PROCESS_TIMEOUT_MS) {
    throw new ControlError("INVALID_PROCESS_TIMEOUT", "Process timeout must be a bounded positive integer");
  }
  return value;
}

interface ChildExit {
  exitCode: number | null;
  cause?: string;
  stopped?: "timeout" | "aborted";
}

function killChildTree(child: ChildProcess): void {
  let groupKilled = false;
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, "SIGKILL");
      groupKilled = true;
    } catch {
      // Fall back to the direct child below. Capture streams are closed in
      // either case so an escaped descendant cannot retain our completion.
    }
  }
  if (!groupKilled) child.kill("SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Waits for close while forcing a deterministic hard stop at either boundary. */
function waitForChild(child: ChildProcess, options: ProcessRunOptions): Promise<ChildExit> {
  const deadline = timeoutMs(options);
  return new Promise((resolve) => {
    let settled = false;
    let stopped: ChildExit["stopped"];
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: ChildExit) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stopTimer) clearTimeout(stopTimer);
      options.signal?.removeEventListener("abort", abort);
      resolve({ ...result, ...(stopped ? { stopped } : {}) });
    };
    const stop = (reason: NonNullable<ChildExit["stopped"]>) => {
      if (settled || stopped) return;
      stopped = reason;
      killChildTree(child);
      stopTimer = setTimeout(() => settle({ exitCode: null }), PROCESS_STOP_GRACE_MS);
    };
    const abort = () => stop("aborted");
    const timer = setTimeout(() => stop("timeout"), deadline);
    child.once("error", (cause) => settle({
      exitCode: null,
      cause: cause instanceof Error ? cause.message : String(cause),
    }));
    child.once("close", (exitCode) => settle({ exitCode }));
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
  });
}

export interface ProcessRunnerRuntime {
  spawn: typeof spawn;
}

const productionProcessRunnerRuntime: ProcessRunnerRuntime = { spawn };

function stoppedError(stopped: ChildExit["stopped"], command: string, deadline: number): ControlError | undefined {
  if (stopped === "timeout") {
    return new ControlError("COMMAND_TIMEOUT", "Command exceeded its bounded execution time", {
      command,
      timeout_ms: deadline,
    });
  }
  if (stopped === "aborted") return new ControlError("COMMAND_ABORTED", "Command was aborted", { command });
  return undefined;
}

function secretValues(env: NodeJS.ProcessEnv): string[] {
  return [...new Set(
    Object.entries(env)
      .filter(([key, value]) => isSensitiveEnvironmentKey(key) && value && Buffer.byteLength(value, "utf8") >= 8)
      .map(([, value]) => value as string),
  )].sort((left, right) => right.length - left.length);
}

function redact(value: string, secrets: readonly string[]): string {
  return secrets.reduce((result, secret) => result.replaceAll(secret, "[REDACTED]"), value);
}

interface SecretSpan {
  start: number;
  end: number;
}

function secretSpans(value: string, secrets: readonly string[]): SecretSpan[] {
  const spans: SecretSpan[] = [];
  for (const secret of secrets) {
    let from = 0;
    while (from < value.length) {
      const start = value.indexOf(secret, from);
      if (start === -1) break;
      spans.push({ start, end: start + secret.length });
      from = start + 1;
    }
  }
  return mergeSecretSpans(spans);
}

function mergeSecretSpans(spans: readonly SecretSpan[]): SecretSpan[] {
  const ordered = [...spans].sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: SecretSpan[] = [];
  for (const span of ordered) {
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end) {
      previous.end = Math.max(previous.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function renderMasked(value: string, spans: readonly SecretSpan[]): string {
  let cursor = 0;
  let rendered = "";
  for (const span of spans) {
    rendered += value.slice(cursor, span.start);
    rendered += "[REDACTED]";
    cursor = span.end;
  }
  return rendered + value.slice(cursor);
}

function pullBackFromSplitSurrogate(value: string, limit: number): number {
  if (limit <= 0 || limit >= value.length) return limit;
  const previous = value.charCodeAt(limit - 1);
  const next = value.charCodeAt(limit);
  return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
    ? limit - 1
    : limit;
}

/**
 * Redacts each stream incrementally, masking the union of all complete secret
 * spans before retaining a suffix that might complete in a later chunk.
 */
interface RedactedCapture {
  bytes: Buffer;
  sensitive: boolean;
  tooLarge: boolean;
}

function redactingCapture(stream: Readable | null, secrets: readonly string[]): Promise<RedactedCapture> {
  if (!stream) return Promise.resolve({ bytes: Buffer.alloc(0), sensitive: false, tooLarge: false });

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const decoder = new StringDecoder("utf8");
    let captured = 0;
    let pending = "";
    let sensitive = false;
    let tooLarge = false;

    const append = (value: string) => {
      if (!value) return;
      if (captured >= MAX_CAPTURE_BYTES) {
        tooLarge = true;
        return;
      }
      const encoded = Buffer.from(value, "utf8");
      const remaining = MAX_CAPTURE_BYTES - captured;
      if (encoded.length <= remaining) {
        chunks.push(encoded);
        captured += encoded.length;
        return;
      }
      const completeCharacters = new StringDecoder("utf8").write(encoded.subarray(0, remaining));
      const bounded = Buffer.from(completeCharacters, "utf8");
      chunks.push(bounded);
      captured += bounded.length;
      tooLarge = true;
    };
    const emitAvailable = () => {
      const spans = secretSpans(pending, secrets);
      if (spans.length > 0) sensitive = true;
      const longest = Math.max(0, ...secrets.map((secret) => secret.length));
      let limit = Math.max(0, pending.length - Math.max(0, longest - 1));
      let changed = true;
      while (changed) {
        changed = false;
        const codePointBoundary = pullBackFromSplitSurrogate(pending, limit);
        if (codePointBoundary < limit) {
          limit = codePointBoundary;
          changed = true;
        }
        for (const span of spans) {
          if (span.start < limit && span.end > limit) {
            limit = span.start;
            changed = true;
          }
        }
      }
      append(renderMasked(pending.slice(0, limit), spans.filter((span) => span.end <= limit)));
      pending = pending.slice(limit);
    };

    stream.on("data", (chunk: Buffer | string) => {
      pending += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      emitAvailable();
    });
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pending += decoder.end();
      const spans = secretSpans(pending, secrets);
      if (spans.length > 0) sensitive = true;
      append(renderMasked(pending, mergeSecretSpans(spans)));
      pending = "";
      resolve({ bytes: Buffer.concat(chunks), sensitive, tooLarge });
    };
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", reject);
  });
}

export class ProcessRunner {
  constructor(
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly runtime: ProcessRunnerRuntime = productionProcessRunnerRuntime,
  ) {}

  async run(command: string, args: string[], options: ProcessRunOptions = {}): Promise<ProcessResult> {
    const rawEnvironment = { ...this.environment, ...options.env };
    return this.runWithEnvironment(
      command,
      args,
      options,
      sanitizedChildEnvironment(await sharedSshEnvironment(rawEnvironment, options.sharedSshDirectory)),
      secretValues(rawEnvironment),
    );
  }

  /**
   * Reads a small, committed binary object without decoding or redacting it.
   * This is deliberately separate from `run`: Registry evidence is data, not
   * diagnostic output, so applying output redaction would silently mutate it.
   */
  async runRaw(
    command: string,
    args: string[],
    options: RawProcessRunOptions = {},
    maximumBytes: number,
  ): Promise<Buffer> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
      throw new ControlError("RAW_OUTPUT_LIMIT_INVALID", "Raw command output limit must be a non-negative integer", {
        maximumBytes,
      });
    }

    const rawEnvironment = { ...this.environment, ...options.env };
    const deadline = timeoutMs(options);
    const secrets = secretValues(rawEnvironment);
    const safeCommand = redact(command, secrets);
    const safeArgs = args.map((arg) => redact(arg, secrets));
    let child: ReturnType<typeof spawn>;
    try {
      child = this.runtime.spawn(command, args, {
        cwd: options.cwd,
        env: sanitizedChildEnvironment(rawEnvironment),
        detached: process.platform !== "win32",
        // stderr is intentionally not captured: an arbitrary blob error must
        // never become an unredacted diagnostic payload.
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      });
    } catch {
      throw new ControlError("RAW_COMMAND_FAILED", "Unable to start raw command", {
        command: safeCommand,
        args: safeArgs,
        exitCode: null,
      });
    }

    let inputFailed = false;
    if (options.input !== undefined) {
      // A child that exits without reading all of its input closes the pipe
      // under the write. Its exit status and output answer for that; the write
      // error must not become an unhandled stream error in a long-lived server.
      child.stdin?.on("error", (cause: NodeJS.ErrnoException) => {
        if (cause.code !== "EPIPE" && cause.code !== "ECONNRESET") inputFailed = true;
      });
      child.stdin?.end(options.input);
    }

    const output = new Promise<{ bytes: Buffer; tooLarge: boolean }>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let captured = 0;
      let tooLarge = false;
      const snapshot = () => ({ bytes: Buffer.concat(chunks), tooLarge });
      child.stdout?.on("data", (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maximumBytes - captured;
        if (remaining <= 0) {
          if (bytes.length > 0) tooLarge = true;
          return;
        }
        if (bytes.length > remaining) {
          chunks.push(bytes.subarray(0, remaining));
          captured += remaining;
          tooLarge = true;
          return;
        }
        chunks.push(bytes);
        captured += bytes.length;
      });
      child.stdout?.once("end", () => resolve(snapshot()));
      child.stdout?.once("close", () => resolve(snapshot()));
      child.stdout?.once("error", reject);
      // A failed spawn is not guaranteed to emit stdout's `end`; settle this
      // capture as well so the stable command error below can be returned.
      child.once("error", () => resolve(snapshot()));
      if (!child.stdout) resolve({ bytes: Buffer.alloc(0), tooLarge: false });
    });
    const exit = await waitForChild(child, options);
    let captured: { bytes: Buffer; tooLarge: boolean };
    try {
      captured = await output;
    } catch {
      throw new ControlError("RAW_COMMAND_FAILED", "Unable to read raw command output", {
        command: safeCommand,
        args: safeArgs,
        exitCode: exit.exitCode,
      });
    }
    const stopError = stoppedError(exit.stopped, safeCommand, deadline);
    if (stopError) throw stopError;
    if (captured.tooLarge) {
      throw new ControlError("RAW_OUTPUT_TOO_LARGE", "Raw command output exceeds its byte bound", {
        command: safeCommand,
        args: safeArgs,
        exitCode: exit.exitCode,
        maximumBytes,
      });
    }
    if (exit.exitCode !== 0) {
      throw new ControlError("RAW_COMMAND_FAILED", "Raw command failed", {
        command: safeCommand,
        args: safeArgs,
        exitCode: exit.exitCode,
      });
    }
    if (inputFailed) {
      throw new ControlError("RAW_COMMAND_FAILED", "Unable to deliver raw command input", {
        command: safeCommand,
        args: safeArgs,
        exitCode: exit.exitCode,
      });
    }
    return captured.bytes;
  }

  /** Executes `gh` with only the selected host credential exposed as GH_TOKEN. */
  async runGh(args: string[], credential: GhCredential, options: ProcessRunOptions = {}): Promise<ProcessResult> {
    const rawEnvironment = { ...this.environment, ...options.env };
    const credentialKey = credential === "project" ? "GH_PROJECT_TOKEN" : "GH_REPO_TOKEN";
    const token = rawEnvironment[credentialKey];
    if (!token) {
      throw new ControlError("MISSING_CREDENTIAL", `Missing host credential: ${credentialKey}`, {
        key: credentialKey,
      });
    }
    return this.runWithEnvironment(
      "gh",
      args,
      options,
      { ...sanitizedChildEnvironment(rawEnvironment), GH_TOKEN: token },
      secretValues(rawEnvironment),
    );
  }

  private async runWithEnvironment(
    command: string,
    args: string[],
    options: ProcessRunOptions,
    env: NodeJS.ProcessEnv,
    secrets: readonly string[],
  ): Promise<ProcessResult> {
    const safeCommand = redact(command, secrets);
    const safeArgs = args.map((arg) => redact(arg, secrets));
    const deadline = timeoutMs(options);
    let child: ReturnType<typeof spawn>;

    try {
      child = this.runtime.spawn(command, args, {
        cwd: options.cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new ControlError("COMMAND_FAILED", `Unable to start command: ${safeCommand}`, {
        command: safeCommand,
        args: safeArgs,
        exitCode: null,
        cause: redact(message, secrets),
      });
    }

    const stdout = redactingCapture(child.stdout, secrets);
    const stderr = redactingCapture(child.stderr, secrets);
    const exit = await waitForChild(child, options);
    const [stdoutCapture, stderrCapture] = await Promise.all([stdout, stderr]);
    const stopError = stoppedError(exit.stopped, safeCommand, deadline);
    if (stopError) throw stopError;
    if (exit.exitCode === 0 && (stdoutCapture.sensitive || stderrCapture.sensitive)) {
      throw new ControlError(
        "SENSITIVE_OUTPUT_REJECTED",
        "Successful command output contained protected host data",
      );
    }
    if (stdoutCapture.tooLarge || stderrCapture.tooLarge) {
      throw new ControlError(
        "COMMAND_OUTPUT_TOO_LARGE",
        "Command output exceeded its bounded capture size",
        { command: safeCommand, maximum_bytes: MAX_CAPTURE_BYTES },
      );
    }
    const result = {
      command: safeCommand,
      args: safeArgs,
      stdout: stdoutCapture.bytes.toString("utf8"),
      stderr: stderrCapture.bytes.toString("utf8"),
      exitCode: exit.exitCode,
    };

    if (result.exitCode !== 0) {
      throw new ControlError(
        "COMMAND_FAILED",
        `Command failed (${result.exitCode ?? "unknown"}): ${safeCommand}`,
        { ...result, cause: exit.cause ? redact(exit.cause, secrets) : undefined },
      );
    }

    return { ...result, exitCode: 0 };
  }
}

const lockOpenFlags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW;
const strictLockCreateFlags = lockOpenFlags | constants.O_EXCL;
const existingLockOpenFlags = constants.O_RDWR | constants.O_NOFOLLOW;
const strictDirectoryOpenFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function sameStableDirectory(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.uid === right.uid
    && left.gid === right.gid
    && left.mode === right.mode;
}

function sameStableFile(left: BigIntStats, right: BigIntStats): boolean {
  return sameStableDirectory(left, right)
    && left.nlink === right.nlink
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function assertStrictPrivateFile(info: BigIntStats, currentUid: bigint): void {
  if (
    !info.isFile()
    || info.uid !== currentUid
    || info.nlink !== 1n
    || (info.mode & 0o7777n) !== 0o600n
  ) {
    throw new ControlError("UNSAFE_STATE_PATH", "Host lock is not current-user private state");
  }
}

interface StrictDirectoryRecord {
  handle: FileHandle;
  parent?: FileHandle;
  name: string;
  snapshot: BigIntStats;
  leaf: boolean;
}

interface StrictDirectoryChain {
  verify(): Promise<void>;
  close(): Promise<void>;
}

function assertStrictDirectory(info: BigIntStats, currentUid: bigint, leaf: boolean): void {
  const stickyRootAncestor = !leaf && info.uid === 0n && (info.mode & 0o1000n) !== 0n;
  if (
    !info.isDirectory()
    || (leaf ? info.uid !== currentUid : info.uid !== currentUid && info.uid !== 0n)
    || (leaf ? (info.mode & 0o7777n) !== 0o700n : (info.mode & 0o022n) !== 0n && !stickyRootAncestor)
  ) {
    throw new ControlError("UNSAFE_STATE_PATH", "Host lock directory chain is unsafe");
  }
}

async function openStrictDirectoryChain(
  stateDir: string,
  retainedDirectory: SecureStateDirectory,
  closeHandle: (handle: FileHandle) => Promise<void>,
): Promise<StrictDirectoryChain> {
  const currentUidNumber = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUidNumber === undefined) {
    throw new ControlError("UNSAFE_STATE_PATH", "Current UID is unavailable for host lock state");
  }
  const currentUid = BigInt(currentUidNumber);
  const target = resolve(stateDir);
  const root = parse(target).root;
  const components = relative(root, target).split(sep).filter(Boolean);
  const records: StrictDirectoryRecord[] = [];
  try {
    const rootHandle = await open(root, strictDirectoryOpenFlags);
    const rootSnapshot = await rootHandle.stat({ bigint: true });
    records.push({ handle: rootHandle, name: root, snapshot: rootSnapshot, leaf: components.length === 0 });
    assertStrictDirectory(rootSnapshot, currentUid, components.length === 0);
    for (const [index, component] of components.entries()) {
      const parent = records.at(-1)!.handle;
      const handle = await open(`/proc/self/fd/${parent.fd}/${component}`, strictDirectoryOpenFlags);
      const snapshot = await handle.stat({ bigint: true });
      const leaf = index === components.length - 1;
      records.push({ handle, parent, name: component, snapshot, leaf });
      assertStrictDirectory(snapshot, currentUid, leaf);
    }
    const retained = await stat(`/proc/self/fd/${retainedDirectory.fd}`, { bigint: true });
    const selected = records.at(-1)!.snapshot;
    if (!sameStableDirectory(selected, retained)) {
      throw new ControlError("UNSAFE_STATE_PATH", "Canonical host lock directory identity changed");
    }

    return {
      async verify() {
        for (const record of records) {
          const descriptorInfo = await record.handle.stat({ bigint: true });
          assertStrictDirectory(descriptorInfo, currentUid, record.leaf);
          if (!sameStableDirectory(record.snapshot, descriptorInfo)) {
            throw new ControlError("UNSAFE_STATE_PATH", "Retained host lock directory metadata changed");
          }
          const currentPath = record.parent === undefined
            ? root
            : `/proc/self/fd/${record.parent.fd}/${record.name}`;
          const pathInfo = await lstat(currentPath, { bigint: true });
          assertStrictDirectory(pathInfo, currentUid, record.leaf);
          if (!sameStableDirectory(record.snapshot, pathInfo)) {
            throw new ControlError("UNSAFE_STATE_PATH", "Canonical host lock directory path changed");
          }
        }
        const currentRetained = await stat(`/proc/self/fd/${retainedDirectory.fd}`, { bigint: true });
        if (!sameStableDirectory(records.at(-1)!.snapshot, currentRetained)) {
          throw new ControlError("UNSAFE_STATE_PATH", "Pinned host lock directory identity changed");
        }
      },
      async close() {
        let firstFailure: unknown;
        for (const record of [...records].reverse()) {
          try {
            await closeHandle(record.handle);
          } catch (cause) {
            firstFailure ??= cause;
          }
        }
        if (firstFailure !== undefined) throw firstFailure;
      },
    };
  } catch (cause) {
    for (const record of [...records].reverse()) await record.handle.close().catch(() => undefined);
    throw cause;
  }
}

async function verifyStrictLockFile(
  directory: SecureStateDirectory,
  lockFile: FileHandle,
  initial: BigIntStats,
  lockFileName: string,
): Promise<void> {
  const currentUidNumber = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUidNumber === undefined) {
    throw new ControlError("UNSAFE_STATE_PATH", "Current UID is unavailable for host lock state");
  }
  const pathFile = await directory.openFile(lockFileName, existingLockOpenFlags);
  try {
    const [retained, current] = await Promise.all([
      lockFile.stat({ bigint: true }),
      pathFile.stat({ bigint: true }),
    ]);
    const currentUid = BigInt(currentUidNumber);
    assertStrictPrivateFile(retained, currentUid);
    assertStrictPrivateFile(current, currentUid);
    if (!sameStableFile(initial, retained) || !sameStableFile(retained, current)) {
      throw new ControlError("UNSAFE_STATE_PATH", "Host lock metadata changed during protected operation");
    }
  } finally {
    await pathFile.close();
  }
}

const LockHolderRecordSchema = z.object({
  version: z.literal(1),
  command: RegistryMutationCommandSchema,
  acquired_at: OffsetDateTimeSchema,
  pid: z.number().int().positive().max(2_147_483_647),
}).strict();

export interface MutationLockRunContext {
  command: RegistryMutationCommand;
}

export interface MutationLockPort {
  run<T>(callback: () => Promise<T>, context?: MutationLockRunContext): Promise<T>;
}

export interface MutationLockChild {
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  kill?(signal?: NodeJS.Signals | number): unknown;
}

export interface MutationLockRuntime {
  spawn: (
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; stdio: ["ignore", "ignore", "ignore", number] },
  ) => MutationLockChild;
}

const PRODUCTION_LOCK_HELPER = "/usr/bin/flock";

const productionLockRuntime: MutationLockRuntime = Object.freeze({
  spawn: (
    _command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; stdio: ["ignore", "ignore", "ignore", number] },
  ) => spawn(PRODUCTION_LOCK_HELPER, args, {
    env: { LC_ALL: "C" },
    stdio: options.stdio,
  }),
});

const directlyConstructedMutationLocks = new WeakSet<object>();

type GuardMutationRunner = <T>(callback: () => Promise<T>) => Promise<T>;

interface DirectMutationLockAuthority {
  coordinate: string;
  hostCoordinate: GuardHostCoordinateAuthority;
  guardEligible: boolean;
  runGuard: GuardMutationRunner;
}

const directMutationLockAuthorities = new WeakMap<MutationLock, DirectMutationLockAuthority>();
const productionMutationLockAuthorities = new WeakMap<MutationLock, DirectMutationLockAuthority>();
const guardMutationAuthorityBrand = Symbol("guard-mutation-lock-authority");
const guardMutationAuthorityRunners = new WeakMap<object, GuardMutationRunner>();
const activeGuardMutationCoordinates = new AsyncLocalStorage<ReadonlySet<string>>();

interface GuardAdmission {
  admitted: number;
  tail: Promise<void>;
}

const guardAdmissions = new Map<string, GuardAdmission>();

export interface GuardMutationLockAuthority {
  readonly [guardMutationAuthorityBrand]: true;
}

/** Non-default lock identity: a second host-global lock that must not contend with registry.lock. */
export interface MutationLockOptions {
  lockFileName?: string;
  /** Present switches the helper from non-blocking `-n` to a bounded blocking `-w` wait. */
  waitSeconds?: number;
  /**
   * Registered reason emitted with LOCK_CONTENDED so the two lock files stay
   * distinguishable. Typed to the closed vocabulary: a bare string here would
   * bypass both the compiler and the literal sweep (the value flows through a
   * variable), and an unregistered synonym would be silently dropped at
   * emission — exactly the regression the vocabulary closure exists to block.
   */
  contendedReason?: ErrorReason;
  /** Refuse, rather than chmod-repair, an already-existing non-0700 state directory. */
  strictExistingStateDirectory?: boolean;
  /** Refuse, rather than chmod-repair, an already-existing non-0600 lock file. */
  strictExistingLockFileMode?: boolean;
  /** Observe-audit profile: require current-UID ownership and exact private modes. */
  strictCurrentUserPrivateState?: boolean;
  /** Test seam for proving bounded strict-chain cleanup failures. */
  closeStrictDirectoryHandle?: (handle: FileHandle) => Promise<void>;
}

function acquisitionFailure(status: number | null, contendedReason?: string): ControlError {
  if (status === 75) {
    return new ControlError(
      "LOCK_CONTENDED",
      "Host mutation lock is already held",
      contendedReason ? { reason: contendedReason } : {},
    );
  }
  return new ControlError("LOCK_ACQUIRE_FAILED", "Host lock acquisition command failed");
}

function hasErrno(cause: unknown, code: string): boolean {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === code;
}

function pidState(pid: number): LockHolderSummary["pid_state"] {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (cause) {
    if (hasErrno(cause, "ESRCH")) return "dead";
    if (hasErrno(cause, "EPERM")) return "alive";
    return "unknown";
  }
}

/** Diagnostic metadata is best-effort and never participates in lock authority. */
async function writeLockHolderRecord(
  lockFile: FileHandle,
  context: MutationLockRunContext | undefined,
): Promise<void> {
  try {
    if (!context) {
      await lockFile.truncate(0);
      return;
    }
    const record = LockHolderRecordSchema.parse({
      version: 1,
      command: context.command,
      acquired_at: new Date().toISOString(),
      pid: process.pid,
    });
    const encoded = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    if (encoded.byteLength > LOCK_HOLDER_RECORD_MAX_BYTES) return;
    await lockFile.write(encoded, 0, encoded.byteLength, 0);
    await lockFile.truncate(encoded.byteLength);
  } catch {
    // The kernel flock is authoritative; unavailable diagnostics do not alter
    // an already-acquired mutation boundary.
  }
}

async function readLockHolderSummary(lockFile: FileHandle): Promise<LockHolderSummary | undefined> {
  try {
    const info = await lockFile.stat();
    if (info.size <= 0 || info.size > LOCK_HOLDER_RECORD_MAX_BYTES) return undefined;
    const encoded = Buffer.alloc(info.size);
    const { bytesRead } = await lockFile.read(encoded, 0, info.size, 0);
    if (bytesRead !== info.size) return undefined;
    const parsed = LockHolderRecordSchema.safeParse(JSON.parse(encoded.toString("utf8")));
    if (!parsed.success) return undefined;
    const acquiredAt = Date.parse(parsed.data.acquired_at);
    if (!Number.isFinite(acquiredAt)) return undefined;
    return {
      command: parsed.data.command,
      acquired_at: parsed.data.acquired_at,
      elapsed_ms: Math.max(0, Math.floor(Date.now() - acquiredAt)),
      pid_state: pidState(parsed.data.pid),
    };
  } catch {
    return undefined;
  }
}

/** Waits for one flock acquisition process; it owns no long-lived child streams. */
function acquireLock(child: MutationLockChild, helperTimeoutMs: number, contendedReason?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (result: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      result();
    };
    const timer = setTimeout(() => settle(() => {
      try { child.kill?.("SIGKILL"); } catch { /* stable timeout below */ }
      reject(new ControlError("LOCK_ACQUIRE_TIMEOUT", "Host lock acquisition exceeded its bounded execution time"));
    }), helperTimeoutMs);
    child.once("error", () => settle(() => reject(new ControlError("LOCK_SPAWN_FAILED", "Unable to start host lock acquisition"))));
    child.once("close", (status) => settle(() => {
      const code = typeof status === "number" ? status : null;
      if (code === 0) resolve();
      else reject(acquisitionFailure(code, contendedReason));
    }));
  });
}

/**
 * Acquires flock on the same inherited open-file-description as the retained
 * parent FileHandle. Linux keeps that flock active after this short child exits
 * until the parent finally closes its descriptor after the callback completes.
 */
export class MutationLock implements MutationLockPort {
  readonly #stateDir: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #runtime: MutationLockRuntime;
  readonly #secureDirectoryHooks: SecureStateDirectoryHooks;
  readonly #options: MutationLockOptions;

  constructor(
    config: Pick<ControlConfig, "stateDir">,
    environment: NodeJS.ProcessEnv = process.env,
    runtime: MutationLockRuntime = productionLockRuntime,
    secureDirectoryHooks: SecureStateDirectoryHooks = {},
    options: MutationLockOptions = {},
  ) {
    this.#stateDir = resolve(config.stateDir);
    this.#environment = environment;
    this.#runtime = runtime;
    this.#secureDirectoryHooks = secureDirectoryHooks;
    this.#options = options;
    if (new.target === MutationLock) {
      directlyConstructedMutationLocks.add(this);
      const lockFileName = options.lockFileName ?? "registry.lock";
      directMutationLockAuthorities.set(this, {
        coordinate: `${resolve(this.#stateDir)}\u0000${lockFileName}`,
        hostCoordinate: createGuardHostCoordinateAuthority(this.#stateDir),
        guardEligible: lockFileName === "registry.lock",
        runGuard: <T>(callback: () => Promise<T>) =>
          this.#runLocked(async () => callback(), GUARD_REGISTRY_WAIT_SECONDS),
      });
    }
  }

  async run<T>(callback: () => Promise<T>, context?: MutationLockRunContext): Promise<T> {
    return this.#runLocked(async () => callback(), undefined, context);
  }

  /** Runs against the exact retained directory inode whose child lock FD is flocked. */
  async runInStateDirectory<T>(callback: (directory: SecureStateDirectory) => Promise<T>): Promise<T> {
    return this.#runLocked(callback);
  }

  async #runLocked<T>(
    callback: (directory: SecureStateDirectory) => Promise<T>,
    waitOverride?: number,
    context?: MutationLockRunContext,
  ): Promise<T> {
    let directory: SecureStateDirectory | undefined;
    let lockFile: FileHandle | undefined;
    let strictDirectoryChain: StrictDirectoryChain | undefined;
    let strictLockSnapshot: BigIntStats | undefined;
    let primaryFailure: unknown;
    const registryLock = (this.#options.lockFileName ?? "registry.lock") === "registry.lock";
    try {
      try {
        directory = await openSecureStateDirectory(
          this.#stateDir,
          this.#secureDirectoryHooks,
          { strictExistingMode: this.#options.strictExistingStateDirectory },
        );
        if (this.#options.strictCurrentUserPrivateState) {
          strictDirectoryChain = await openStrictDirectoryChain(
            this.#stateDir,
            directory,
            this.#options.closeStrictDirectoryHandle ?? ((handle) => handle.close()),
          );
          await strictDirectoryChain.verify();
        }
        const lockFileName = this.#options.lockFileName ?? "registry.lock";
        let lockCreated = false;
        if (this.#options.strictExistingLockFileMode) {
          try {
            lockFile = await directory.openFile(lockFileName, strictLockCreateFlags, 0o600);
            lockCreated = true;
          } catch (cause) {
            if (!(typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EEXIST")) {
              throw cause;
            }
            lockFile = await directory.openFile(lockFileName, existingLockOpenFlags);
          }
        } else {
          lockFile = await directory.openFile(lockFileName, lockOpenFlags, 0o600);
        }
        const info = await lockFile.stat();
        if (!info.isFile() || info.nlink !== 1) {
          throw new ControlError("UNSAFE_STATE_PATH", "Host lock is not a private single-link regular file");
        }
        if (this.#options.strictExistingLockFileMode && !lockCreated) {
          if ((info.mode & 0o777) !== 0o600) {
            throw new ControlError("UNSAFE_STATE_PATH", "Host lock mode is not private");
          }
        } else if ((info.mode & 0o7777) !== 0o600) {
          // Only when needed: chmod moves ctime even for the same mode, and another process may
          // already hold a strict snapshot of a lock this one has just created.
          await lockFile.chmod(0o600);
        }
        if (this.#options.strictCurrentUserPrivateState) {
          const currentUid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
          if (currentUid === undefined) throw new ControlError("UNSAFE_STATE_PATH", "Current UID is unavailable");
          strictLockSnapshot = await lockFile.stat({ bigint: true });
          assertStrictPrivateFile(strictLockSnapshot, currentUid);
          await strictDirectoryChain!.verify();
        }
      } catch (cause) {
        if (cause instanceof ControlError && cause.code === "UNSAFE_STATE_PATH") throw cause;
        if (typeof cause === "object" && cause !== null && "code" in cause && (cause.code === "ELOOP" || cause.code === "ENOTDIR")) {
          throw new ControlError("UNSAFE_STATE_PATH", "Host lock path is unsafe");
        }
        throw new ControlError("LOCK_SETUP_FAILED", "Unable to prepare host mutation lock");
      }

      const helperEnvironment = sanitizedChildEnvironment(this.#environment);
      // The historic marker has no authority and is never passed to the helper.
      delete helperEnvironment.JHW_CONTROL_LOCK_HELD;
      const wait = waitOverride ?? this.#options.waitSeconds;
      if (wait !== undefined && (!Number.isSafeInteger(wait) || wait <= 0 || wait > 60)) {
        throw new ControlError("LOCK_SETUP_FAILED", "Lock wait must be a bounded positive integer");
      }
      let child: MutationLockChild;
      try {
        child = this.#runtime.spawn(
          "flock",
          wait === undefined ? ["-n", "-E", "75", "3"] : ["-w", String(wait), "-E", "75", "3"],
          { env: helperEnvironment, stdio: ["ignore", "ignore", "ignore", lockFile.fd] },
        );
      } catch {
        throw new ControlError("LOCK_SPAWN_FAILED", "Unable to start host lock acquisition");
      }
      // A blocking helper legitimately runs for its full wait; the watchdog
      // must outlive it or every contended blocking acquire reports a timeout.
      try {
        await acquireLock(
          child,
          wait === undefined ? LOCK_HELPER_TIMEOUT_MS : Math.max(LOCK_HELPER_TIMEOUT_MS, (wait + 2) * 1000),
          this.#options.contendedReason,
        );
      } catch (cause) {
        if (registryLock && cause instanceof ControlError && cause.code === "LOCK_CONTENDED") {
          const holder = await readLockHolderSummary(lockFile);
          if (holder) {
            throw new ControlError(cause.code, cause.message, { ...cause.details, lock_holder: holder });
          }
        }
        throw cause;
      }
      if (this.#options.strictCurrentUserPrivateState) {
        const lockFileName = this.#options.lockFileName ?? "registry.lock";
        await verifyStrictLockFile(directory, lockFile, strictLockSnapshot!, lockFileName);
        await strictDirectoryChain!.verify();
      }
      if (registryLock) await writeLockHolderRecord(lockFile, context);
      const result = await callback(directory);
      if (this.#options.strictCurrentUserPrivateState) {
        await verifyStrictLockFile(
          directory,
          lockFile,
          strictLockSnapshot!,
          this.#options.lockFileName ?? "registry.lock",
        );
      }
      await strictDirectoryChain?.verify();
      return result;
    } catch (cause) {
      primaryFailure = cause;
      throw cause;
    } finally {
      let closeFailure: { cause: unknown } | undefined;
      try {
        await lockFile?.close();
      } catch (cause) {
        closeFailure = { cause };
      }
      try {
        await directory?.close();
      } catch (cause) {
        closeFailure ??= { cause };
      }
      try {
        await strictDirectoryChain?.close();
      } catch (cause) {
        closeFailure ??= { cause };
      }
      if (closeFailure && primaryFailure === undefined) throw closeFailure.cause;
    }
  }
}

const intrinsicMutationLockRun = MutationLock.prototype.run;
const intrinsicMutationLockRunInStateDirectory = MutationLock.prototype.runInStateDirectory;

export type ProductionMutationLockProfile = "registry" | "board" | "observe-journal";

function productionMutationOptions(profile: ProductionMutationLockProfile): Readonly<MutationLockOptions> {
  if (profile === "registry") return Object.freeze({
    waitSeconds: 30,
    contendedReason: "registry_state_lock",
  });
  if (profile === "observe-journal") return Object.freeze({
    lockFileName: "guard-observe-journal.lock",
    waitSeconds: 5,
    strictExistingStateDirectory: true,
    strictExistingLockFileMode: true,
    strictCurrentUserPrivateState: true,
  });
  return Object.freeze({
    lockFileName: "boards.lock",
    waitSeconds: 5,
    contendedReason: "board_state_lock",
  });
}

/** Dedicated bounded lock for mandatory observe-audit publication. */
export function createObserveJournalLock(
  stateDir: string,
  environment: NodeJS.ProcessEnv = process.env,
  secureDirectoryHooks: SecureStateDirectoryHooks = {},
): MutationLock {
  return new MutationLock(
    { stateDir },
    environment,
    productionLockRuntime,
    secureDirectoryHooks,
    productionMutationOptions("observe-journal"),
  );
}

/** Mints the only MutationLock provenance accepted by production Guard composition. */
export function createProductionMutationLock(
  config: ControlConfig,
  environment: NodeJS.ProcessEnv = process.env,
  profile: ProductionMutationLockProfile = "registry",
): MutationLock {
  const configSnapshot = Object.freeze({ ...config });
  const environmentSnapshot = Object.freeze({ ...environment });
  const lock = new MutationLock(
    configSnapshot,
    environmentSnapshot,
    productionLockRuntime,
    Object.freeze({}),
    productionMutationOptions(profile),
  );
  const direct = directMutationLockAuthorities.get(lock);
  if (!direct) throw new TypeError("Production MutationLock construction failed");
  productionMutationLockAuthorities.set(lock, direct);
  Object.freeze(lock);
  return lock;
}

/** True only for instances constructed directly by this module's base class. */
export function isDirectMutationLock(value: unknown): value is MutationLock {
  return typeof value === "object"
    && value !== null
    && directlyConstructedMutationLocks.has(value);
}

/**
 * Creates opaque Guard-only acquisition authority for the exact direct
 * Registry-writer lock. The writer's public run() uses the production bounded
 * wait while this captured authority keeps its independent five-second bound.
 */
export function createGuardMutationLockAuthority(
  mutationLock: MutationLock,
): GuardMutationLockAuthority {
  const direct = productionMutationLockAuthorities.get(mutationLock);
  if (
    !isDirectMutationLock(mutationLock) ||
    Object.getPrototypeOf(mutationLock) !== MutationLock.prototype ||
    mutationLock.run !== intrinsicMutationLockRun ||
    mutationLock.runInStateDirectory !== intrinsicMutationLockRunInStateDirectory ||
    !direct?.guardEligible
  ) {
    throw new TypeError("Guard mutation authority requires the concrete MutationLock Registry implementation");
  }
  const authority = Object.freeze({
    [guardMutationAuthorityBrand]: true,
  }) as GuardMutationLockAuthority;
  guardMutationAuthorityRunners.set(authority, (callback) => runGuardAdmission(direct, callback));
  return authority;
}

/** Unit-fixture authority that never populates production provenance. */
export function createGuardMutationLockAuthorityForTesting(
  mutationLock: MutationLock,
): GuardMutationLockAuthority {
  const direct = directMutationLockAuthorities.get(mutationLock);
  if (
    !isDirectMutationLock(mutationLock) ||
    Object.getPrototypeOf(mutationLock) !== MutationLock.prototype ||
    mutationLock.run !== intrinsicMutationLockRun ||
    mutationLock.runInStateDirectory !== intrinsicMutationLockRunInStateDirectory ||
    !direct?.guardEligible
  ) {
    throw new TypeError("Guard test mutation authority requires the concrete MutationLock implementation");
  }
  const authority = Object.freeze({
    [guardMutationAuthorityBrand]: true,
  }) as GuardMutationLockAuthority;
  guardMutationAuthorityRunners.set(authority, (callback) => runGuardAdmission(direct, callback));
  return authority;
}

/** Returns no path, only the immutable coordinate proof captured by a genuine lock. */
export function guardMutationLockHostCoordinate(
  mutationLock: MutationLock,
): GuardHostCoordinateAuthority | undefined {
  const direct = productionMutationLockAuthorities.get(mutationLock);
  return isDirectMutationLock(mutationLock) &&
    Object.getPrototypeOf(mutationLock) === MutationLock.prototype &&
    mutationLock.run === intrinsicMutationLockRun &&
    mutationLock.runInStateDirectory === intrinsicMutationLockRunInStateDirectory &&
    direct?.guardEligible
    ? direct.hostCoordinate
    : undefined;
}

/** Test-only coordinate proof; it is not accepted by production composition. */
export function guardMutationLockHostCoordinateForTesting(
  mutationLock: MutationLock,
): GuardHostCoordinateAuthority | undefined {
  const direct = directMutationLockAuthorities.get(mutationLock);
  return isDirectMutationLock(mutationLock) &&
    Object.getPrototypeOf(mutationLock) === MutationLock.prototype &&
    mutationLock.run === intrinsicMutationLockRun &&
    mutationLock.runInStateDirectory === intrinsicMutationLockRunInStateDirectory &&
    direct?.guardEligible
    ? direct.hostCoordinate
    : undefined;
}

/** Runs one admitted Guard mutation without exposing its private host coordinate. */
export function runWithGuardMutationLockAuthority<T>(
  authority: GuardMutationLockAuthority,
  callback: () => Promise<T>,
): Promise<T> {
  const runner = guardMutationAuthorityRunners.get(authority);
  if (!runner) {
    return Promise.reject(new ControlError("LOCK_CONTENDED", "Guard mutation authority is unavailable"));
  }
  return runner(callback) as Promise<T>;
}

async function runGuardAdmission<T>(
  direct: DirectMutationLockAuthority,
  callback: () => Promise<T>,
): Promise<T> {
  const inherited = activeGuardMutationCoordinates.getStore();
  if (inherited?.has(direct.coordinate)) {
    throw new ControlError("LOCK_CONTENDED", "Reentrant Guard mutation is not allowed");
  }

  let admission = guardAdmissions.get(direct.coordinate);
  if (!admission) {
    admission = { admitted: 0, tail: Promise.resolve() };
    guardAdmissions.set(direct.coordinate, admission);
  }
  if (admission.admitted >= GUARD_REGISTRY_ADMISSION_LIMIT) {
    throw new ControlError("LOCK_CONTENDED", "Guard mutation admission limit was reached");
  }

  admission.admitted += 1;
  const previous = admission.tail;
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  admission.tail = previous.catch(() => undefined).then(() => gate);
  await previous.catch(() => undefined);
  try {
    const active = new Set(inherited ?? []);
    active.add(direct.coordinate);
    return await activeGuardMutationCoordinates.run(active, () => direct.runGuard(callback));
  } finally {
    release();
    admission.admitted -= 1;
    if (admission.admitted === 0 && guardAdmissions.get(direct.coordinate) === admission) {
      guardAdmissions.delete(direct.coordinate);
    }
  }
}
