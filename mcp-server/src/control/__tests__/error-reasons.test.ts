import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ERROR_REASONS, ErrorReasonSchema } from "../schemas.js";
import { assertNoAbsoluteHostPaths } from "../sensitive-data.js";

const controlDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = dirname(dirname(dirname(controlDir)));

// The seven parse-level causes share one operator action — the committed
// Handoff artifact is corrupt — so the skill doc covers them with a single
// catch-all sentence instead of naming each.
const GIT_STATE_PARSE_FAMILY = [
  "invalid_git_state_line",
  "duplicate_git_state_key",
  "unexpected_git_state_key",
  "missing_git_state_key",
  "invalid_git_state_count",
  "missing_git_identity",
  "invalid_dirty_digest",
] as const;

describe("error reason vocabulary", () => {
  it("documents both claim-free and Claim-bound ALLOW decisions", () => {
    const doc = readFileSync(join(repositoryRoot, "skills", "claude", "task.md"), "utf8");

    expect(doc).toContain(
      "`ALLOW`: Guard가 exact native local `Read`로 검증한 repository file read이거나, 현재 Claim·authority·Work Contract가 정확한 작업을 허용한다. Plan 2에서는 shell command text만으로 claim-free status 권한을 주지 않는다.",
    );
    expect(doc).toContain("TUI가 `Bash`/`exec_command`로 같은 text를 가로채 실행하는 경로는 실행 identity를 소유하지 않으므로 Plan 3 adapter가 identity-bound execution을 제공할 때까지 Claim-bound다.");
    expect(doc).toContain("위 direct CLI 호출은 자체 read-only dispatch로 동작한다.");
  });

  it("registers every reason literal a control source sets outside the typed helper", () => {
    // handoffRetryConflict's parameter is typed to the vocabulary, so tsc pins
    // its call sites; this sweep pins the untyped `reason:` keys in details
    // objects, where a typo or an invented synonym would otherwise just stop
    // emitting without anything failing.
    const found = new Set<string>();
    for (const name of readdirSync(controlDir)) {
      if (!name.endsWith(".ts")) continue;
      const source = readFileSync(join(controlDir, name), "utf8");
      for (const match of source.matchAll(/\breason: "([^"]*)"/g)) found.add(match[1]);
    }

    expect(found).toContain("handoff_copy_not_plain_file");
    expect(found).toContain("duplicate_dirty_files");
    for (const literal of found) expect(ERROR_REASONS).toContain(literal);
  });

  it("binds the Guard state-lock source literal to vocabulary and operator documentation", () => {
    const source = readFileSync(join(controlDir, "guard-state.ts"), "utf8");
    const doc = readFileSync(join(repositoryRoot, "skills", "claude", "task.md"), "utf8");

    expect(source).toContain('contendedReason: "guard_state_lock"');
    expect(ERROR_REASONS).toContain("guard_state_lock");
    expect(doc).toContain("`guard_state_lock`");
  });

  it("binds Registry contention to vocabulary and operator documentation", () => {
    const source = readFileSync(join(controlDir, "process.ts"), "utf8");
    const doc = readFileSync(join(repositoryRoot, "skills", "claude", "task.md"), "utf8");

    expect(source).toContain('contendedReason: "registry_state_lock"');
    expect(ERROR_REASONS).toContain("registry_state_lock");
    expect(doc).toContain("`registry_state_lock`");
  });

  it("documents every registered reason where the operator is told to read it", () => {
    // The operator docs are the skill files; every axis must be named in at
    // least one of them, not necessarily in task.md specifically.
    const doc = ["task.md", "board.md"]
      .map((name) => readFileSync(join(repositoryRoot, "skills", "claude", name), "utf8"))
      .join("\n");

    expect(doc).toContain("git-state 파스 계열");
    for (const family of GIT_STATE_PARSE_FAMILY) expect(ERROR_REASONS).toContain(family);
    for (const reason of ERROR_REASONS) {
      if ((GIT_STATE_PARSE_FAMILY as readonly string[]).includes(reason)) continue;
      expect(doc).toContain(`\`${reason}\``);
    }
  });

  it("accepts a refused-field reason only for the known fields and positions, and documents each field", () => {
    const doc = readFileSync(join(repositoryRoot, "skills", "claude", "task.md"), "utf8");
    const scalar = ["outcome", "source_task_revision", "progress", "failures", "next_step", "related_adr_and_evidence"];

    for (const field of scalar) {
      expect(ErrorReasonSchema.safeParse(`field_${field}`).success).toBe(true);
      expect(doc).toContain(`\`field_${field}\``);
    }
    for (const field of ["validation", "integration_validation"]) {
      for (const position of [1, 9, 10, 64]) {
        expect(ErrorReasonSchema.safeParse(`field_${field}_${position}`).success).toBe(true);
      }
      expect(doc).toContain(`\`field_${field}_<순번>\``);
    }
    for (const other of [
      "field_", "field_task_id", "field_validation", "field_validation_0", "field_validation_01", "field_validation_100",
      "field_outcome_1", "field_validation_1 /tmp/x", "field_validation_1\n", "FIELD_OUTCOME", " field_outcome",
    ]) expect(ErrorReasonSchema.safeParse(other).success).toBe(false);
  });

  it("gives path examples in the operator doc that the real check judges the same way", () => {
    const doc = readFileSync(join(repositoryRoot, "skills", "claude", "task.md"), "utf8");
    const line = doc.split("\n").find((entry) => entry.startsWith("- `SENSITIVE_DATA_REJECTED`는 ")) ?? "";
    const refused = ["/tmp/x.log", "/dev/null", "/usr/bin/git", "~/.claude/a", "/resume", "skills/*/SKILL.md", "https://github.com/a?next=/b"];
    const accepted = ["docs/a.md", "src/*.ts", "https://github.com/a/b", "/jhw:save"];

    for (const example of [...refused, ...accepted]) expect(line).toContain(`\`${example}\``);
    for (const example of refused) {
      expect(() => assertNoAbsoluteHostPaths(example), example).toThrow(expect.objectContaining({ code: "SENSITIVE_DATA_REJECTED" }));
    }
    for (const example of accepted) expect(() => assertNoAbsoluteHostPaths(example), example).not.toThrow();
  });

  it("keeps every registered reason inside the bounded identifier shape that emission relies on", () => {
    // Emission is now membership, so the #35/#56 guarantee — no prose, paths,
    // or redaction output on stderr — holds only while every member keeps the
    // shape the old schema enforced.
    expect(new Set(ERROR_REASONS).size).toBe(ERROR_REASONS.length);
    for (const reason of ERROR_REASONS) {
      expect(reason).toMatch(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/);
      expect(reason.length).toBeLessThanOrEqual(64);
    }
  });
});
