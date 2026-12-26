#!/usr/bin/env node
// Runs the documented local timeline of /jhw:load (skills/claude/load.md) in throwaway repositories.
// A failed git log must be visible, and the session rows must still appear (#357).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(join(repoRoot, "skills", "claude", "load.md"), "utf8");
const block = skill.match(/^## 구현 예시[^\n]*\n+```bash\n([\s\S]*?)\n```$/m);
assert.ok(block, "load.md must keep the local timeline block");
// A host may replace $1 and the like with the command's arguments; in awk that silently dropped every row.
assert.equal(skill.replace(/\$[0-9]/g, "--session"), skill, "slash-command argument substitution must preserve load.md");

const root = realpathSync(mkdtempSync(join(tmpdir(), "jhw-load-contract-")));
const home = join(root, "home");
const brokenBin = join(root, "bin");
// Inherited GIT_* variables could point these calls at the caller's repository.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  HOME: home,
  LC_ALL: "C",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "contract",
  GIT_AUTHOR_EMAIL: "contract@example.invalid",
  GIT_COMMITTER_NAME: "contract",
  GIT_COMMITTER_EMAIL: "contract@example.invalid",
};
for (const name of ["SINCE", "AUTHOR", "GIT_N", "SES_N"]) delete env[name];

function folder(name) {
  const path = join(root, name);
  const sessions = join(home, ".claude", "projects", path.replaceAll("/", "-"));
  mkdirSync(path);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "a.jsonl"),
    `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00.000Z", message: { content: "session row" } })}\n`);
  return path;
}

try {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  const repository = folder("repository");
  git(repository, "init", "-q");
  git(repository, "commit", "-q", "--allow-empty", "-m", "git row");
  const empty = folder("empty");
  git(empty, "init", "-q");
  const plain = folder("plain");
  mkdirSync(brokenBin);
  writeFileSync(join(brokenBin, "git"), "#!/bin/sh\necho 'git is broken' >&2\nexit 9\n", { mode: 0o755 });

  const load = (cwd, values = {}) => {
    const result = spawnSync("bash", ["-c", block[1]], { cwd, env: { ...env, ...values }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[session\] +U: session row$/m, `the session rows must stay: ${result.stderr}`);
    return result;
  };

  // Preserved: readable history says nothing extra, also when no commit matches.
  const readable = load(repository);
  assert.match(readable.stdout, /\[git\] +git row$/m);
  assert.equal(readable.stderr, "");
  const noMatch = load(repository, { AUTHOR: "nobody" });
  assert.doesNotMatch(noMatch.stdout, /\[git\]/);
  assert.equal(noMatch.stderr, "", "no matching commit is not a failure");

  // Older git (seen with 2.34.1) reads a count that is not a number as 0 and succeeds, so the block must refuse it itself.
  for (const count of ["abc", "20x", "-1"]) {
    const refused = load(repository, { GIT_N: count });
    assert.doesNotMatch(refused.stdout, /\[git\]/);
    assert.equal(refused.stderr, `[git] 커밋 기록을 읽지 못함 (개수가 숫자가 아님: ${count})\n`);
  }
  assert.match(load(repository, { GIT_N: "1" }).stdout, /\[git\] +git row$/m);

  for (const [name, cwd, values, reason] of [
    ["an invalid author pattern", repository, { AUTHOR: "[" }, /fatal: /],
    ["a repository without commits", empty, {}, /fatal: .*does not have any commits/],
    ["a folder outside any repository", plain, { GIT_CEILING_DIRECTORIES: root }, /fatal: not a git repository/],
    ["a git that cannot run", repository, { PATH: `${brokenBin}:${process.env.PATH}` }, /^git is broken$/m],
  ]) {
    const failed = load(cwd, values);
    assert.doesNotMatch(failed.stdout, /\[git\]/, name);
    assert.match(failed.stderr, /^\[git\] 커밋 기록을 읽지 못함 \(git log 종료 코드 [1-9][0-9]*\)$/m, `${name} must be reported`);
    assert.match(failed.stderr, reason, `${name} must show the reason git gave`);
  }

  assert.match(skill, /^- \*\*깃 결손 허용\*\* — [^\n]*`\[git\] 커밋 기록을 읽지 못함`[^\n]*0건/m,
    "load.md must tell the assistant to report unread git history instead of zero commits");
  console.log("load skill contract: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
