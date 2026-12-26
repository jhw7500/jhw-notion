#!/usr/bin/env node
// Runs the documented local timeline of /jhw:load (skills/claude/load.md) in throwaway repositories.
// A failed git log must be visible, and the session rows must still appear (#357).
// --since must give both sources the same boundary, and an unreadable one must stop the block (#366).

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

const sessionRow = (epoch, text) =>
  `${JSON.stringify({ type: "user", timestamp: new Date(epoch * 1000).toISOString(), message: { content: text } })}\n`;

function folder(name, rows = sessionRow(Date.UTC(2026, 0, 1) / 1000, "session row")) {
  const path = join(root, name);
  const sessions = join(home, ".claude", "projects", path.replaceAll("/", "-"));
  mkdirSync(path);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "a.jsonl"), rows);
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

  // One commit and one session row at each moment. The zone puts the local time near noon, so a boundary taken from the
  // current time of day never looks like midnight, and the date cannot change during the run.
  const now = Math.floor(Date.now() / 1000);
  const west = new Date(now * 1000).getUTCHours() - 12;
  const today = Math.floor((now - west * 3600) / 86400) * 86400 + west * 3600;
  const local = (epoch) => new Date((epoch - west * 3600) * 1000).toISOString();
  const moments = [["older", today - 86401], ["yesterday", today - 86400], ["late yesterday", today - 1], ["today", today]];
  const dated = folder("dated", moments.map(([text, epoch]) => sessionRow(epoch, text)).join(""));
  git(dated, "init", "-q");
  for (const [text, epoch] of moments) {
    const date = `${epoch} +0000`;
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", text],
      { cwd: dated, env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  }
  const since = (value) => spawnSync("bash", ["-c", block[1]],
    { cwd: dated, env: { ...env, TZ: `TST${west}`, SINCE: value }, encoding: "utf8" });
  const day = local(today - 86400).slice(0, 10);
  for (const [value, from, start] of [
    ["today", 3, today],
    ["Today", 3, today],
    ["yesterday", 1, today - 86400],
    [day, 1, today - 86400],
    [`${day} 23:59:59`, 2, today - 1],
    [`${day}T23:59:59`, 2, today - 1],
    [new Date((today - 1) * 1000).toISOString().replace(".000", ""), 2, today - 1],
  ]) {
    const found = since(value);
    assert.equal(found.status, 0, found.stderr);
    for (const [source, label] of [["git", ""], ["session", "U: "]]) {
      const rows = [...found.stdout.matchAll(new RegExp(`\\[${source}\\] +${label}(.*)$`, "gm"))].map((match) => match[1]);
      assert.deepEqual(rows, moments.slice(from).map(([text]) => text), `--since ${value} must start the ${source} rows at ${local(start)}`);
    }
    assert.equal(found.stderr, `[기간] ${local(start).slice(0, 16).replace("T", " ")} 이후\n`, `--since ${value} must show the boundary in use`);
  }
  for (const [value, from] of [["1 hour ago", 4], ["30 hours ago", 2], ["1 day ago", 2], ["3 weeks ago", 0]]) {
    const found = since(value);
    assert.equal(found.status, 0, found.stderr);
    for (const source of ["git", "session"]) {
      assert.equal(found.stdout.split(`[${source}]`).length - 1, moments.length - from, `--since ${value} must bound the ${source} rows`);
    }
  }
  // GNU date does not fail on the second line: it reads each value as some other moment. The third line is in the future.
  for (const value of ["last wek", "2026-13-45", "1.week.ago", "1960-01-01", "noon", `x ${day}`, `${day}x`,
    "06-20", "03-05", "2 weeks", "a week ago", "2026", "7", "monday", `${day} yesterday`,
    "tomorrow", local(today + 2 * 86400).slice(0, 10)]) {
    const refused = since(value);
    assert.equal(refused.stderr, `[기간] --since를 읽지 못함: ${value} (today, yesterday, 2026-06-01, 1 week ago 같은 지난 시각만 받는다)\n`);
    assert.equal(refused.stdout, "", `--since ${value} must not show rows of another period`);
    assert.equal(refused.status, 2);
  }

  assert.match(skill, /^- \*\*깃 결손 허용\*\* — [^\n]*`\[git\] 커밋 기록을 읽지 못함`[^\n]*0건/m,
    "load.md must tell the assistant to report unread git history instead of zero commits");
  assert.match(skill, /^- \*\*기간 표시\*\* — [^\n]*`\[기간\] --since를 읽지 못함`[^\n]*다시 묻는다/m,
    "load.md must tell the assistant to ask again instead of showing another period");
  console.log("load skill contract: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
