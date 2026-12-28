import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";

import type { GuardAdapter } from "./guard-protocol.js";
import { appendBoundedJournalLine, inspectSecureStateDirectory, type SecureStateDirectory } from "./journal.js";
import { createSensitiveDataPolicy } from "./sensitive-data.js";

/**
 * Lock-free, bounded diagnostics for Guard hook self-failures. No release reads
 * these files, so they never feed a decision and a release rolled back to never
 * opens them. Rows hold fixed vocabulary and numbers only: no session id, no path.
 */
export const GUARD_HOOK_DIAGNOSTICS_FILE = "guard-hook-diagnostics.v1.jsonl";
/** What the current file becomes when it is full. The next full file replaces it. */
export const GUARD_HOOK_DIAGNOSTICS_PREVIOUS_FILE = "guard-hook-diagnostics.v1.previous.jsonl";

const MAX_DIAGNOSTIC_LINE_BYTES = 1024;
const MAX_DIAGNOSTICS_BYTES = 1024 * 1024;
const inspectFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export type GuardDiagnosticKind = "deadline" | "latency" | "unrecorded_allow" | "decode_failure";

export interface GuardDiagnosticRow {
  adapter: GuardAdapter;
  event: "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "SessionEnd";
  mode: "enforce" | "observe";
  kind: GuardDiagnosticKind;
  code?: string;
  elapsed_ms?: number;
}

const diagnosticLabels = {
  tooLarge: "Guard hook diagnostics row exceeds the append boundary",
  incomplete: "Guard hook diagnostics append was incomplete",
  failed: "Unable to append Guard hook diagnostics",
};

function isNotFound(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Moves a full diagnostics file aside so the next row starts a new one. Returns
 * false when the row has nowhere to go: a full file that is not a private
 * regular file stays where it is.
 *
 * No lock is taken, so a hook that found the file full can move the new file
 * another hook has just started, and the full one it replaces is lost. That
 * costs history in an advisory file. A claim that a hook could die holding would
 * instead stop every later row, which is the failure this rotation removes.
 */
async function makeRoom(directory: SecureStateDirectory): Promise<boolean> {
  let file: FileHandle | undefined;
  try {
    file = await directory.openFile(GUARD_HOOK_DIAGNOSTICS_FILE, inspectFlags);
    const info = await file.stat();
    // The append judges a file with room left by its own checks.
    if (info.size < MAX_DIAGNOSTICS_BYTES) return true;
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600) return false;
    await directory.renameWithin(GUARD_HOOK_DIAGNOSTICS_FILE, GUARD_HOOK_DIAGNOSTICS_PREVIOUS_FILE);
    return true;
  } catch (cause) {
    // Not created yet, or another hook moved it first.
    if (isNotFound(cause)) return true;
    throw cause;
  } finally {
    await file?.close();
  }
}

/**
 * Best effort and never throws: a diagnostics failure must not change a
 * decision. An uninitialized state directory is skipped without creating it.
 */
export async function appendGuardHookDiagnostic(stateDir: string, row: GuardDiagnosticRow): Promise<void> {
  try {
    const inspection = await inspectSecureStateDirectory(stateDir);
    if (inspection.status !== "ready") return;
    try {
      if (!await makeRoom(inspection.directory)) return;
    } finally {
      await inspection.directory.close();
    }
    await appendBoundedJournalLine(
      stateDir,
      {},
      createSensitiveDataPolicy({}, []),
      GUARD_HOOK_DIAGNOSTICS_FILE,
      { v: 1, at: new Date().toISOString(), ...row },
      diagnosticLabels,
      {
        maximumLineBytes: MAX_DIAGNOSTIC_LINE_BYTES,
        strictExistingStateDirectory: true,
        strictExistingFileMode: true,
      },
    );
  } catch {
    // Diagnostics are advisory.
  }
}
