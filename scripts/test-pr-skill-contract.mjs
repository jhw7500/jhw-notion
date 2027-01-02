#!/usr/bin/env node
// Consumer contract for canonical /jhw:pr review rounds and /jhw:ship alias.
// The canonical skill loads installed Bash helpers; a stateful fake gh
// verifies trigger/current-round boundaries without touching GitHub.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readSkillWithGuides } from "./test-support/skill-text.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const canonicalPr = join(repoRoot, "skills", "claude", "pr.md");
const shipAlias = join(repoRoot, "skills", "claude", "ship.md");
const agentsPath = join(repoRoot, "skills", "COMMANDS.md");
const readmePath = join(repoRoot, "README.md");
const codexUsageLimitPolicyPath = join(repoRoot, "docs", "pr-codex-usage-limit-policy.md");
const codexPrSkill = join(repoRoot, "skills", "codex", "jhw-pr", "SKILL.md");
const codexPrReference = join(repoRoot, "skills", "codex", "jhw-pr", "references", "pr.md");
// In load order.
const prContractNames = ["pr-review-mode.sh", "pr-round-contract.sh", "pr-round-execute.sh"];
const codexShipSkill = join(repoRoot, "skills", "codex", "jhw-ship", "SKILL.md");
const currentHead = "a".repeat(40);
const oldHead = "b".repeat(40);
const currentBaseOid = "c".repeat(40);
const oldBaseOid = "d".repeat(40);
const mergeCommit = "e".repeat(40);
const roundStartedAt = "2026-08-29T00:00:00Z";
const requestCreatedAt = "2026-08-29T00:01:00Z";
const startEpoch = Date.parse(roundStartedAt) / 1000;
const requestEpoch = Date.parse(requestCreatedAt) / 1000;
const appBudgetDiff = "diff --git a/file b/file\n+review budget change\n";
const appBudgetDiffHash = createHash("sha256").update(appBudgetDiff).digest("hex");
const appBudgetSnapshot = createHash("sha256").update([
  "v1", "example/repo", "42", "codex", currentHead, currentBaseOid, appBudgetDiffHash,
].join("\0")).digest("hex");
const validPrBody = [
  "### Contract version",
  "v1",
  "",
  "### Summary",
  "Deliver contract-backed PR creation.",
  "",
  "### Changes",
  "- Validate PR evidence before publishing it.",
  "",
  "### Validation",
  "- `npm test` → passed.",
  "",
  "### Impact and risks",
  "Not applicable: the test fixture has no runtime rollout surface.",
  "",
  "### Related issue",
  "Closes #165",
  "",
].join("\n");
const validatorRef = "0d97a63891ba4473a3a189eae643f8059b76eb56";
const validatorEndpoint = `repos/jhw7500/automation/contents/scripts/validate_change_evidence.py?ref=${validatorRef}`;
// The fakes exit with process.exit() right after writing; under CPU load an asynchronous pipe
// write can be cut short, so every fake writes its output synchronously before exiting.
const syncOutputPrelude = String.raw`
const syncOutputPause = new Int32Array(new SharedArrayBuffer(4));
for (const [stream, fd] of [[process.stdout, 1], [process.stderr, 2]]) {
  stream.write = (chunk, encoding, callback) => {
    if (typeof encoding === "function") callback = encoding;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      try {
        offset += fs.writeSync(fd, bytes, offset);
      } catch (error) {
        if (error.code !== "EAGAIN") throw error;
        Atomics.wait(syncOutputPause, 0, 0, 1);
      }
    }
    if (typeof callback === "function") callback();
    return true;
  };
}
`;

const fakeValidatorSource = String.raw`#!/usr/bin/env python3
import argparse
import re

parser = argparse.ArgumentParser()
parser.add_argument("--kind", required=True)
parser.add_argument("--path", required=True)
parser.add_argument("--expected-version", required=True)
parser.add_argument("--format", required=True)
args = parser.parse_args()
valid = args.kind == "pull-request" and args.expected_version == "v1" and args.format == "text"
try:
    text = open(args.path, encoding="utf-8").read()
except (OSError, UnicodeError):
    raise SystemExit(2)

if len(text.encode("utf-8")) > 65536 or "\0" in text:
    valid = False
if re.search(r"<(?!https?://)[A-Za-z!/][^>]*>", text):
    valid = False
expected = ["Contract version", "Summary", "Changes", "Validation", "Impact and risks", "Related issue"]
matches = list(re.finditer(r"^### ([^\r\n]+)\r?$", text, re.MULTILINE))
if [match.group(1) for match in matches] != expected:
    valid = False
fields = {}
if len(matches) == len(expected):
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        fields[match.group(1)] = text[match.end():end].strip()

def visible(value):
    value = re.sub(r"<!--.*?-->", "", value, flags=re.DOTALL)
    value = re.sub(r"^ {0,3}(\x60{3,}|~{3,}).*?^ {0,3}\1\s*$", "", value, flags=re.MULTILINE | re.DOTALL)
    return value.strip()

def has_list(value):
    return re.search(r"^ {0,3}(?:[-+*]|\d+[.)])\s+\S", visible(value), re.MULTILINE) is not None

if fields:
    if visible(fields["Contract version"]) != "v1": valid = False
    if not visible(fields["Summary"]): valid = False
    if not has_list(fields["Changes"]): valid = False
    validation = visible(fields["Validation"])
    if not has_list(fields["Validation"]) and not re.fullmatch(r"Not run:\s+\S[^\r\n]*", validation): valid = False
    impact = visible(fields["Impact and risks"])
    if not impact or re.fullmatch(r"(?:Unknown|Not applicable):\s*", impact): valid = False
    related = visible(fields["Related issue"])
    issue_url = re.search(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/issues/[1-9][0-9]*", related)
    bare_issue = re.search(r"(?<!PR:\s)#[1-9][0-9]*", related)
    if not issue_url and not bare_issue: valid = False
else:
    valid = False
# The report shape of the pinned validator's own text format.
print(f"PASS: {args.path} satisfies Change Evidence Contract v1 (pull-request)" if valid else
      f"FAIL: {args.path} does not satisfy Change Evidence Contract v1 (pull-request)\n- fixture-rule: line 2: the fixture refuses this body")
raise SystemExit(0 if valid else 1)
`;
const namedCodexReview = "ROUND_EXPECTED_REVIEWERS=codex; ROUND_PLANNED_REVIEWERS=codex; export ROUND_EXPECTED_REVIEWERS ROUND_PLANNED_REVIEWERS; ";
const requestMarker = `<!-- jhw-pr:review-request reviewer=codex head=${currentHead} base=${currentBaseOid} -->`;
const requestBody = `@codex review\n\n${requestMarker}`;
const legacyRequestMarker = `<!-- jhw-ship:codex-review round=2 head=${currentHead} -->`;
const legacyRequestBody = `@codex review\n\n${legacyRequestMarker}`;
const oldLegacyRequestMarker = `<!-- jhw-ship:codex-review round=2 head=${oldHead} -->`;
const oldLegacyRequestBody = `@codex review\n\n${oldLegacyRequestMarker}`;
const otherRoundRequestBody = `@codex review\n\n<!-- jhw-pr:codex-review round=7 head=${currentHead} -->`;
const headOnlyGenericCodexMarker = `<!-- jhw-pr:review-request reviewer=codex head=${currentHead} -->`;
const headOnlyGenericCodexBody = `@codex review\n\n${headOnlyGenericCodexMarker}`;
const genericCodexMarker = requestMarker;
const genericCodexBody = `@codex review\n\n${genericCodexMarker}`;
const oldGenericCodexMarker = `<!-- jhw-pr:review-request reviewer=codex head=${oldHead} base=${currentBaseOid} -->`;
const oldGenericCodexBody = `@codex review\n\n${oldGenericCodexMarker}`;
const oldBaseGenericCodexMarker = `<!-- jhw-pr:review-request reviewer=codex head=${currentHead} base=${oldBaseOid} -->`;
const oldBaseGenericCodexBody = `@codex review\n\n${oldBaseGenericCodexMarker}`;
const genericGeminiMarker = `<!-- jhw-pr:review-request reviewer=gemini-code-assist head=${currentHead} base=${currentBaseOid} -->`;
const genericGeminiBody = `/gemini review\n\n${genericGeminiMarker}`;
const disabledGeminiCodeAssistConfig = [
  "code_review:",
  "  disable: true",
  "  pull_request_opened:",
  "    code_review: false",
  "",
].join("\n");
const enabledGeminiCodeAssistConfig = disabledGeminiCodeAssistConfig.replace(
  "  disable: true",
  "  disable: false",
);
const workflowNames = {
  "claude-code-review.yml": "Claude Code Review",
  "gemini-auto-review.yml": "Gemini Auto PR Review",
  "opencode-auto-review.yml": "OpenCode Auto PR Review",
};
const dispatchContract = "on:\n  workflow_dispatch:\n    inputs:\n      pr_number:\n      force_review:\n";
const fullReviewWorkflowContract = [
  "name: Review",
  "",
  "on:",
  "  pull_request:",
  "    types: [opened, synchronize, ready_for_review, labeled]",
  "  workflow_dispatch:",
  "    inputs:",
  "      pr_number:",
  "      force_review:",
  "",
].join("\n");
const pullRequestOnlyWorkflowContract = [
  "name: Review",
  "",
  "on:",
  "  pull_request:",
  "    types: [opened, synchronize, ready_for_review]",
  "",
].join("\n");

// Each installed file is its former pr.md block, byte for byte, after one interpreter line.
async function prContract(name) {
  const text = await readFile(join(repoRoot, "skills", "claude", "scripts", name), "utf8");
  const interpreter = "#!/usr/bin/env bash\n";
  assert.ok(text.startsWith(interpreter), `${name} must start with the interpreter line`);
  return text.slice(interpreter.length);
}

// The skill keeps only paths, load order and judgment rules, and loading stops at the first unusable file.
async function assertInstalledContractLoading(skillText) {
  assert.doesNotMatch(skillText, /^_?(?:jhw_pr|ship)_\w+\(\) [({]/m, "pr.md must not carry a copy of the contract functions");
  assert.doesNotMatch(skillText, /pr-(?:review-mode|round)-contract(?:: [a-z-]+)?:begin/, "pr.md must not carry the former contract blocks");
  for (const directory of [
    "$HOME/.claude/commands/jhw/scripts", "$HOME/.gemini/commands/jhw/scripts",
    "$HOME/.config/opencode/skills/jhw/scripts", "$HOME/.codex/skills/jhw-pr/references",
  ]) assert.ok(skillText.includes(`\`${directory}\``), `pr.md must name the installed directory ${directory}`);
  for (const variable of ["REPO_NWO", "PR", "ROUND", "ROUND_HEAD", "ROUND_BASE_OID", "ROUND_STARTED_AT", "ROUND_PUSHED_AT",
    "EFFECTIVE_REVIEW_POLICY", "JHW_PR_WORKFLOW_TRIGGER_EVENT"]) {
    assert.match(skillText, new RegExp(`^\\| [123] \\|.*\`${variable}\``, "m"), `the load table must name ${variable}`);
  }
  // A new shell that loses one of these goes on with a default, so nothing but this table warns the caller.
  for (const variable of ["JHW_PR_AVAILABLE_WORKFLOWS", "JHW_PR_ELIGIBLE_APPS", "JHW_PR_REVIEWERS_FILTER", "JHW_PR_APP_REVIEWERS",
    "JHW_PR_BASE", "SHIP_BLOCK_ON", "SHIP_TIMEOUT_MIN", "TARGET_CMD", "JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK"]) {
    assert.match(skillText, new RegExp(`^\\| \`${variable}\` \\| [^|]+ \\| [^|]+ \\|$`, "m"),
      `pr.md must say what is lost when ${variable} does not survive into a new shell`);
  }
  assert.doesNotMatch(skillText, /(?<![A-Z_])TIMEOUT_MIN/, "the polling loop must wait as long as SHIP_TIMEOUT_MIN, the value --timeout sets");
  const loads = [...skillText.matchAll(/^\s*(?:source|\.) .*$/gm)].map(([line]) => line.trim());
  assert.deepEqual(loads, prContractNames.map((name) => `source "$JHW_PR_SCRIPTS/${name}" || exit $?`),
    "every documented load must stop when its file cannot be read");
  assert.match(skillText, /Tribunal[^\n]*`jhw_pr_apply_new_pr_policy`[^\n]*`--draft`[^\n]*`jhw_pr_apply_existing_pr_policy`[^\n]*`auto=true`[^\n]*`--review`/,
    "pr.md must keep new PRs on the gated command where the pre-PR Tribunal hook is installed");
  const creation = skillText.match(/\n2\. \*\*PR 생성 또는 감지\*\*\n([\s\S]*?)\n3\. /);
  assert.ok(creation, "pr.md must keep the PR creation step");
  assert.match(creation[1], /Tribunal[\s\S]*\n   - 새 PR: /, "the PR creation step must send Tribunal hosts to the gated command first");
  const example = skillText.match(/```bash\n(JHW_PR_SCRIPTS=[\s\S]*?)```/);
  assert.ok(example, "pr.md must show the load order");
  const home = await mkdtemp(join(tmpdir(), "jhw-pr-load-"));
  try {
    const installed = join(home, ".claude", "commands", "jhw", "scripts");
    await mkdir(installed, { recursive: true });
    for (const name of prContractNames) await writeFile(join(installed, name), `echo ${name}\n`);
    const load = () => execFileAsync("bash", ["-c", `${example[1]}\necho went-on`], { env: { HOME: home, PATH: process.env.PATH } })
      .then(({ stdout }) => ({ code: 0, stdout }), ({ code, stdout }) => ({ code, stdout }));
    assert.deepEqual(await load(), { code: 0, stdout: `${prContractNames.join("\n")}\nwent-on\n` });
    for (const [index, name] of prContractNames.entries()) {
      const before = prContractNames.slice(0, index).map((earlier) => `${earlier}\n`).join("");
      const path = join(installed, name);
      if (process.getuid?.() !== 0) {
        await chmod(path, 0o000);
        assert.deepEqual(await load(), { code: 1, stdout: before }, `an unreadable ${name} must stop the round`);
      }
      await rm(path, { force: true });
      assert.deepEqual(await load(), { code: 1, stdout: before }, `a missing ${name} must stop the round`);
      await writeFile(path, `echo ${name}\n`);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function collectorContractBlock(markdown) {
  const match = markdown.match(/\n(collect\(\) \{[\s\S]*?\n\})\ncollect\n/);
  assert.ok(match, "pr skill must expose one executable signal collector");
  return match[1];
}

// Real git, not the fake, checks the drift gate's pathspecs and single fetch against actual clones (#282).
async function assertRealGitDriftGate(policy) {
  const extractFunction = (name) => {
    const match = policy.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"));
    assert.ok(match, `${name} must be defined in the review-mode contract`);
    return match[0];
  };
  const gateSource = [
    extractFunction("jhw_pr_validate_context"),
    extractFunction("jhw_pr_base_workflow_drift_gate"),
  ].join("\n");
  const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
  assert.ok(realGit.startsWith("/"), "the real-git drift test needs git on PATH");
  const root = await mkdtemp(join(tmpdir(), "jhw-pr-real-drift-"));
  const shimDir = join(root, "shim");
  const gitLog = join(root, "git.log");
  // Inherited GIT_* variables are dropped first: git exports an absolute GIT_DIR to rebase -x commands and hooks,
  // which would point every fixture git call and the gate itself at the caller's repository.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gc.auto",
    GIT_CONFIG_VALUE_0: "0",
    GIT_CONFIG_KEY_1: "maintenance.auto",
    GIT_CONFIG_VALUE_1: "false",
    GIT_AUTHOR_NAME: "contract",
    GIT_AUTHOR_EMAIL: "contract@example.invalid",
    GIT_COMMITTER_NAME: "contract",
    GIT_COMMITTER_EMAIL: "contract@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (cwd, ...args) => execFileAsync(realGit, args, { cwd, env });
  const commitFile = async (repo, path, content, message) => {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
    await git(repo, "add", "--", path);
    await git(repo, "commit", "-q", "-m", message);
  };
  try {
    await mkdir(shimDir);
    await writeFile(join(shimDir, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$JHW_TEST_GIT_LOG"\nexec '${realGit.replaceAll("'", "'\\''")}' "$@"\n`);
    await chmod(join(shimDir, "git"), 0o755);
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    await git(root, "init", "-q", "--bare", origin);
    await git(root, "init", "-q", seed);
    await git(seed, "checkout", "-q", "-b", "release/v2");
    await commitFile(seed, ".github/workflows/review.yml", "pin: v0\n", "base workflow");
    await commitFile(seed, "src/app.txt", "app v0\n", "base app");
    await git(seed, "remote", "add", "origin", origin);
    await git(seed, "push", "-q", "origin", "release/v2");

    let scenario = 0;
    const runScenario = async (basePath, fromSubdir, { config = {}, gateEnv = {} } = {}) => {
      scenario += 1;
      const work = join(root, `work-${scenario}`);
      await git(root, "clone", "-q", "--branch", "release/v2", origin, work);
      for (const [key, value] of Object.entries(config)) await git(work, "config", key, value);
      await commitFile(work, "src/feature.txt", `feature ${scenario}\n`, "feature");
      await commitFile(seed, basePath, `base advance ${scenario}\n`, `base advance ${scenario}`);
      await git(seed, "push", "-q", "origin", "release/v2");
      const tip = (await git(seed, "rev-parse", "HEAD")).stdout.trim();
      await assert.rejects(git(work, "cat-file", "-e", `${tip}^{commit}`),
        `scenario ${scenario}: the clone must start without the advanced base tip object`);
      const head = (await git(work, "rev-parse", "HEAD")).stdout.trim();
      await writeFile(gitLog, "");
      let code = 0;
      let stderr = "";
      try {
        ({ stderr } = await execFileAsync("bash", ["-c", `${gateSource}\njhw_pr_base_workflow_drift_gate release/v2 ${head}`], {
          cwd: fromSubdir ? join(work, "src") : work,
          env: { ...env, ...gateEnv, PATH: `${shimDir}:${process.env.PATH}`, REPO_NWO: "example/repo", JHW_TEST_GIT_LOG: gitLog },
        }));
      } catch (error) {
        code = Number.isInteger(error.code) ? error.code : 1;
        stderr = error.stderr ?? "";
      }
      const fetches = (await readFile(gitLog, "utf8")).split("\n")
        .filter((line) => line === "fetch --no-tags --quiet origin refs/heads/release/v2").length;
      return { code, stderr, fetches };
    };

    const subdirDrift = await runScenario(".github/workflows/review.yml", true);
    assert.equal(subdirDrift.code, 5, "real git: workflow drift must be caught from a subdirectory");
    assert.match(subdirDrift.stderr, /\.github\/workflows\/review\.yml/);
    assert.equal(subdirDrift.fetches, 1, "real git: a missing base tip object must be fetched exactly once");
    const rootDrift = await runScenario(".github/workflows/review.yml", false);
    assert.equal(rootDrift.code, 5, "real git: workflow drift must be caught from the repository root");
    assert.equal(rootDrift.fetches, 1);
    const subdirNonWorkflow = await runScenario("src/app.txt", true);
    assert.equal(subdirNonWorkflow.code, 0, "real git: a non-workflow base change must not stop the round");
    assert.equal(subdirNonWorkflow.fetches, 1);
    // Settings that empty the porcelain --name-only list from a subdirectory must not hide the drift.
    const relativeDrift = await runScenario(".github/workflows/review.yml", true, { config: { "diff.relative": "true" } });
    assert.equal(relativeDrift.code, 5, "real git: diff.relative=true must not hide workflow drift from a subdirectory");
    assert.match(relativeDrift.stderr, /\.github\/workflows\/review\.yml/);
    const literalDrift = await runScenario(".github/workflows/review.yml", true, { gateEnv: { GIT_LITERAL_PATHSPECS: "1" } });
    assert.equal(literalDrift.code, 5, "real git: an inherited GIT_LITERAL_PATHSPECS=1 must not hide workflow drift");
    assert.match(literalDrift.stderr, /\.github\/workflows\/review\.yml/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// The real-git drift fixture runs with a decoy GIT_DIR, as git exports one to rebase -x commands and hooks
// in a linked worktree, and must leave that repository untouched (#282).
async function assertRealGitDriftGateKeepsCallerRepository(policy) {
  const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
  const root = await mkdtemp(join(tmpdir(), "jhw-pr-decoy-repo-"));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "decoy",
    GIT_AUTHOR_EMAIL: "decoy@example.invalid",
    GIT_COMMITTER_NAME: "decoy",
    GIT_COMMITTER_EMAIL: "decoy@example.invalid",
  };
  const git = async (cwd, ...args) => (await execFileAsync(realGit, args, { cwd, env })).stdout.trim();
  const victim = join(root, "victim");
  const linked = join(root, "victim-linked");
  const savedGitDir = process.env.GIT_DIR;
  try {
    await git(root, "init", "-q", "-b", "main", victim);
    await writeFile(join(victim, "file.txt"), "victim\n");
    await git(victim, "add", "--", "file.txt");
    await git(victim, "commit", "-q", "-m", "victim");
    await git(victim, "worktree", "add", "-q", "-b", "topic", linked);
    const snapshot = async () => ({
      mainHead: await git(victim, "symbolic-ref", "HEAD"),
      linkedHead: await git(linked, "symbolic-ref", "HEAD"),
      bare: await git(victim, "config", "--get", "core.bare"),
      commits: await git(victim, "rev-list", "--all", "--count"),
      remotes: await git(victim, "remote"),
    });
    const before = await snapshot();
    assert.deepEqual(before, {
      mainHead: "refs/heads/main", linkedHead: "refs/heads/topic", bare: "false", commits: "1", remotes: "",
    }, "the decoy repository must start with one commit, no remotes and a non-bare config");
    const gitDir = await git(linked, "rev-parse", "--absolute-git-dir");
    let scenarioError;
    try {
      process.env.GIT_DIR = gitDir;
      await assertRealGitDriftGate(policy);
    } catch (error) {
      scenarioError = error;
    } finally {
      if (savedGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedGitDir;
    }
    assert.deepEqual(await snapshot(), before,
      "an inherited GIT_DIR must not let the real-git drift fixture touch the caller's repository");
    if (scenarioError) throw scenarioError;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const fakeGhSource = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
${syncOutputPrelude}

const statePath = process.env.FAKE_GH_STATE;
const logPath = process.env.FAKE_GH_LOG;
const argv = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
fs.appendFileSync(logPath, JSON.stringify(argv) + "\n");

function save() {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function rows(values) {
  if (values.length > 0) process.stdout.write(values.join("\n") + "\n");
}

function reviewBody(item) {
  if (typeof item.body === "string") return item.body;
  if (typeof item.severity === "string") return item.severity + " finding";
  return item.blocking === true ? "P1 finding" : "Review completed.";
}

function optionValue(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (argv[0] === "repo" && argv[1] === "view") {
  const query = optionValue("--jq") || optionValue("-q") || "";
  if (query === ".mergeCommitAllowed") {
    process.stdout.write(String(state.mergeCommitAllowed ?? true) + "\n");
  } else {
    process.stdout.write((state.viewerPermission || "READ") + "\n");
  }
  process.exit(0);
}

if (argv[0] === "label" && argv[1] === "list") {
  rows(state.repoLabels || []);
  process.exit(0);
}

if (argv[0] === "label" && argv[1] === "create") {
  const name = argv[2];
  if (state.failLabelCreate) process.exit(1);
  if (!state.repoLabels.includes(name)) state.repoLabels.push(name);
  save();
  process.exit(0);
}

if (argv[0] === "pr" && argv[1] === "create") {
  const hasMetadata = argv.includes("--fill") || argv.includes("--fill-first") ||
    argv.includes("--fill-verbose") ||
    (argv.includes("--title") && (argv.includes("--body") || argv.includes("--body-file")));
  if (!argv.includes("--draft") || !hasMetadata || state.failPrCreate) process.exit(1);
  state.prExists = true;
  state.prDraft = state.forceReadyOnCreate ? false : true;
  state.prHead = state.remoteBranchHead;
  state.prBase = optionValue("--base");
  state.prBaseOid = state.baseOids?.[state.prBase] || state.prBaseOid;
  if (argv.includes("--body-file")) {
    const bodyFile = optionValue("--body-file");
    state.prBody = fs.readFileSync(bodyFile, "utf8");
    state.receivedBodyFile = bodyFile;
    state.receivedBodyMode = fs.statSync(bodyFile).mode & 0o777;
  }
  save();
  process.stdout.write(state.prUrl + "\n");
  process.exit(0);
}

if (argv[0] === "pr" && argv[1] === "view") {
  // Canonical calls place the selector before flags; gh cannot infer it with --repo.
  const selector = argv[2];
  if (argv.includes("--repo") && (!selector || selector.startsWith("-"))) {
    process.stderr.write("argument required when using the --repo flag\n");
    process.exit(1);
  }
  if (!state.prExists) process.exit(1);
  if (![String(state.prNumber), state.prUrl, state.prHeadRefName].includes(selector)) process.exit(1);
  const fields = optionValue("--json") || "";
  const query = optionValue("--jq") || optionValue("-q") || "";
  if (query === ".number" && state.failPrNumberLookup) process.exit(1);
  if (query.includes(".state") && query.includes(".mergeCommit.oid") && query.includes("@tsv")) {
    if (state.failMergeConfirmQuery) process.exit(1);
    // GitHub records an indirect merge asynchronously, so confirmation may lag the push.
    let confirmed = state.prMerged;
    if (confirmed && (state.mergeConfirmDelayPolls ?? 0) > 0) {
      state.mergeConfirmDelayPolls -= 1;
      save();
      confirmed = false;
    }
    process.stdout.write((confirmed ? "MERGED" : state.prClosedUnmerged ? "CLOSED" : "OPEN") + "\t" +
      (confirmed ? (state.confirmedMergeCommit ?? state.mergeCommit) : "") + "\n");
  }
  else if (query.includes(".headRefOid") && query.includes(".headRefName") &&
      query.includes(".isCrossRepository") && query.includes("@tsv")) {
    if (state.failHeadRefLookup) process.exit(1);
    process.stdout.write([
      state.prHead,
      state.prHeadRefName,
      String(state.isCrossRepository),
    ].join("\t") + "\n");
  }
  else if (query.includes(".headRefName") && query.includes(".isCrossRepository") && query.includes("@tsv")) {
    if (state.failHeadRefLookup) process.exit(1);
    process.stdout.write(state.prHeadRefName + "\t" + String(state.isCrossRepository) + "\n");
  }
  else if (query === ".number") process.stdout.write(String(state.prNumber) + "\n");
  else if (query === ".headRefOid" && (state.failHeadReads ?? 0) > 0) {
    state.failHeadReads -= 1;
    save();
    process.exit(1);
  }
  else if (query === ".headRefOid" && (state.staleHeadReads ?? 0) > 0) {
    // GitHub may keep serving the previous PR head for a few reads after accepting a push.
    state.staleHeadReads -= 1;
    save();
    process.stdout.write(state.staleHead + "\n");
  }
  else if (query === ".headRefOid") process.stdout.write(state.prHead + "\n");
  else if (query === ".baseRefName") process.stdout.write(state.prBase + "\n");
  else if (query === ".baseRefOid") {
    if (state.baseOidBeforeView) {
      state.prBaseOid = state.baseOidBeforeView;
      delete state.baseOidBeforeView;
      save();
    }
    process.stdout.write(state.prBaseOid + "\n");
  }
  else if (query === ".headRefName") process.stdout.write(state.prHeadRefName + "\n");
  else if (query === ".isCrossRepository") process.stdout.write(String(state.isCrossRepository) + "\n");
  else if (query === ".isDraft") process.stdout.write(String(state.prDraft) + "\n");
  else if (query === ".body") process.stdout.write((state.prBody || "") + "\n");
  else if (query.includes(".labels")) rows(state.prLabels || []);
  else {
    const payload = {};
    if (fields.includes("number")) payload.number = state.prNumber;
    if (fields.includes("headRefOid")) payload.headRefOid = state.prHead;
    if (fields.includes("baseRefName")) payload.baseRefName = state.prBase;
    if (fields.includes("baseRefOid")) payload.baseRefOid = state.prBaseOid;
    if (fields.includes("headRefName")) payload.headRefName = state.prHeadRefName;
    if (fields.includes("isCrossRepository")) payload.isCrossRepository = state.isCrossRepository;
    if (fields.includes("isDraft")) payload.isDraft = state.prDraft;
    if (fields.includes("labels")) payload.labels = (state.prLabels || []).map((name) => ({ name }));
    process.stdout.write(JSON.stringify(payload) + "\n");
  }
  process.exit(0);
}

if (argv[0] === "pr" && argv[1] === "edit") {
  if (!state.prExists || state.failPrEdit) process.exit(1);
  if (argv.includes("--base")) {
    if (state.failBaseEdit) process.exit(1);
    if (!state.freezeBase) {
      state.prBase = optionValue("--base");
      state.prBaseOid = state.baseOids?.[state.prBase] || state.prBaseOid;
    }
    if (state.prHeadAfterBaseEdit) state.prHead = state.prHeadAfterBaseEdit;
  }
  if (argv.includes("--body-file")) {
    state.prBody = fs.readFileSync(optionValue("--body-file"), "utf8");
  }
  if (!state.freezeLabels) {
    for (let index = 0; index < argv.length; index += 1) {
      if (argv[index] === "--remove-label") {
        state.prLabels = state.prLabels.filter((name) => name !== argv[index + 1]);
      }
      if (argv[index] === "--add-label" && !state.prLabels.includes(argv[index + 1])) {
        state.prLabels.push(argv[index + 1]);
        if (argv[index + 1] === "review:request" && !state.prDraft && state.runOnRequestLabel) {
          const nextRun = Array.isArray(state.runOnRequestLabel) ? state.runOnRequestLabel.shift() : state.runOnRequestLabel;
          if (nextRun && nextRun.createdAt === "fake-clock") {
            // Stamp the run with the fake clock, then let time pass so a boundary taken after the label is later.
            const epoch = Number(fs.readFileSync(process.env.FAKE_DATE_EPOCH_FILE, "utf8").trim());
            nextRun.createdAt = new Date(epoch * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
            fs.writeFileSync(process.env.FAKE_DATE_EPOCH_FILE, String(epoch + 2));
          }
          if (nextRun) state.runs.push(nextRun);
          if (!Array.isArray(state.runOnRequestLabel)) delete state.runOnRequestLabel;
        }
      }
    }
  }
  save();
  process.exit(0);
}

if (argv[0] === "pr" && argv[1] === "ready") {
  if (!state.prExists || state.failPrReady) process.exit(1);
  state.prDraft = false;
  if (state.runOnReady) {
    const nextRun = Array.isArray(state.runOnReady) ? state.runOnReady.shift() : state.runOnReady;
    if (nextRun) state.runs.push(nextRun);
    if (!Array.isArray(state.runOnReady)) delete state.runOnReady;
  }
  save();
  process.exit(0);
}

if (argv[0] === "pr" && argv[1] === "checks") {
  if (!state.prExists) process.exit(1);
  if (state.headAfterRequiredChecks) {
    state.prHead = state.headAfterRequiredChecks;
    save();
  }
  if (state.baseAfterRequiredChecks) {
    state.prBase = state.baseAfterRequiredChecks;
    state.prBaseOid = state.baseOids?.[state.prBase] || state.prBaseOid;
    save();
  }
  if (state.baseOidAfterRequiredChecks) {
    state.prBaseOid = state.baseOidAfterRequiredChecks;
    save();
  }
  if (state.stateAfterCheckRead) {
    Object.assign(state, state.stateAfterCheckRead);
    save();
  }
  if (!argv.includes("--required")) {
    // Each read consumes one entry of observedCheckReads; the last entry repeats.
    const reads = state.observedCheckReads;
    const checks = reads.length > 1 ? reads.shift() : reads[0];
    save();
    if (checks === "unreadable") {
      process.stderr.write("HTTP 502: Bad Gateway\n");
      process.exit(1);
    }
    if (checks.length === 0) {
      process.stderr.write("no checks reported on the 'task/example' branch\n");
      process.exit(1);
    }
    const jsonFlag = argv.indexOf("--json");
    if (jsonFlag >= 0) {
      const fields = argv[jsonFlag + 1].split(",");
      if (fields.some((field) => !["bucket", "completedAt", "description", "event", "link", "name", "startedAt",
        "state", "workflow"].includes(field))) process.exit(1);
      process.stdout.write(JSON.stringify(checks.map((check) =>
        Object.fromEntries(fields.map((field) => [field, check[field] ?? ""])))) + "\n");
      process.exit(0);
    }
    process.stdout.write(checks.map((check) => check.name + "\t" + check.bucket + "\n").join(""));
    const buckets = checks.map((check) => check.bucket);
    process.exit(buckets.includes("fail") || buckets.includes("cancel") ? 1 : buckets.includes("pending") ? 8 : 0);
  }
  if (state.requiredChecksMessage) process.stderr.write(state.requiredChecksMessage);
  process.exit(state.requiredChecksExit || 0);
}

if (argv[0] === "run" && argv[1] === "download") {
  const name = argv[argv.indexOf("-n") + 1];
  const dir = argv[argv.indexOf("-D") + 1];
  const artifact = (state.providerErrorArtifacts || {})[name];
  if (artifact === undefined) process.exit(1);
  if (artifact.symlink) {
    fs.symlinkSync(statePath, dir + "/gemini_provider_error.txt");
  } else {
    fs.writeFileSync(dir + "/gemini_provider_error.txt", artifact.text);
  }
  process.exit(0);
}

if (argv[0] === "workflow" && argv[1] === "view") {
  const workflow = argv[2];
  if (state.failWorkflowView || !state.workflowStates?.[workflow]) process.exit(1);
  process.stdout.write(state.workflowStates[workflow] + "\n");
  process.exit(0);
}

if (argv[0] === "workflow" && argv[1] === "run") {
  const workflow = argv[2];
  if (state.failWorkflowDispatch || state.workflowStates?.[workflow] !== "active") process.exit(1);
  state.dispatchedWorkflows.push({ workflow, args: argv.slice(3) });
  save();
  process.exit(0);
}

if (argv[0] !== "api" || !argv[1]) process.exit(2);
const pinnedValidatorEndpoint = "repos/jhw7500/automation/contents/scripts/validate_change_evidence.py?ref=0d97a63891ba4473a3a189eae643f8059b76eb56";
if (argv.includes(pinnedValidatorEndpoint)) {
  if (argv.length !== 4 || argv[1] !== "-H" ||
      argv[2] !== "Accept: application/vnd.github.raw+json" || argv[3] !== pinnedValidatorEndpoint) process.exit(2);
  if (state.failValidatorFetch) process.exit(1);
  process.stdout.write(fs.readFileSync(process.env.FAKE_VALIDATOR_SOURCE_PATH, "utf8"));
  process.exit(0);
}
const endpoint = argv[1];
const visibleGenericSignals = (items, query) => {
  const excludesGeminiCodeAssist = query.includes('.user.login != "gemini-code-assist[bot]"') &&
    query.includes('.user.login != "gemini-code-assist"');
  return (items || []).filter((item) => !excludesGeminiCodeAssist ||
    (item.actor !== "gemini-code-assist[bot]" && item.actor !== "gemini-code-assist"));
};
if ((state.failEndpoints || []).some((part) => endpoint.includes(part))) process.exit(1);

if (endpoint === "user") {
  process.stdout.write(state.actor + "\n");
  process.exit(0);
}

if (endpoint === "repos/example/repo/branches/main") {
  if (optionValue("--jq")) process.exit(2);
  process.stdout.write(JSON.stringify(state.branchMetadata) + "\n");
  process.exit(0);
}

if (endpoint === "repos/example/repo/rules/branches/main?per_page=100") {
  if (!argv.includes("--paginate") || !argv.includes("--slurp") || optionValue("--jq")) process.exit(2);
  if (state.effectiveRulesError) {
    process.stdout.write(typeof state.effectiveRulesError === "string"
      ? state.effectiveRulesError : JSON.stringify(state.effectiveRulesError));
    process.stderr.write("gh: the rules lookup was refused\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify([state.effectiveRules]) + "\n");
  process.exit(0);
}

const workflowStateMatch = endpoint.match(/^repos\/example\/repo\/actions\/workflows\/([^/?]+)$/);
if (workflowStateMatch) {
  const workflow = decodeURIComponent(workflowStateMatch[1]);
  if (state.failWorkflowView || !state.workflowStates?.[workflow]) process.exit(1);
  const metadata = {
    state: state.workflowStates[workflow],
    path: ".github/workflows/" + workflow,
    name: ${JSON.stringify(workflowNames)}[workflow],
    ...(state.workflowMetadata?.[workflow] || {}),
  };
  const jq = optionValue("--jq");
  if (jq !== undefined) {
    if (jq !== ".state") process.exit(2);
    process.stdout.write(String(metadata.state) + "\n");
  } else {
    process.stdout.write(JSON.stringify(metadata) + "\n");
  }
  process.exit(0);
}

const workflowContentMatch = endpoint.match(/^repos\/example\/repo\/contents\/\.github\/workflows\/([^/?]+)$/);
if (workflowContentMatch) {
  const workflow = decodeURIComponent(workflowContentMatch[1]);
  const content = state.remoteWorkflowContents?.[workflow];
  if (typeof content !== "string") process.exit(1);
  process.stdout.write(JSON.stringify({
    type: "file",
    path: ".github/workflows/" + workflow,
    encoding: "base64",
    content: Buffer.from(content).toString("base64"),
  }) + "\n");
  process.exit(0);
}

if (endpoint === "graphql") {
  if (!optionValue("-f") && !optionValue("-F")) process.exit(2);
  rows([
    ...(state.appReviews || []).map((item) => ({
      kind: "review",
      actor: item.actor.endsWith("[bot]") ? item.actor : item.actor + "[bot]",
      body: item.body,
      url: item.url,
    })),
    ...(state.appPrReactions || []).map((item) => ({
      kind: "reaction",
      actor: item.actor.endsWith("[bot]") ? item.actor : item.actor + "[bot]",
      content: item.content,
      url: item.url,
    })),
  ].map((item) => Buffer.from(JSON.stringify(item)).toString("base64")));
  process.exit(0);
}

if (endpoint === "repos/example/repo/issues/comments?per_page=100") {
  if (!argv.includes("--paginate") || argv.includes("--slurp")) process.exit(2);
  const query = optionValue("--jq") || "";
  if (query.includes("@tsv")) {
    if (!query.includes("head=[0-9a-f]{40}") || !query.includes("base=[0-9a-f]{40}")) process.exit(2);
    const marker = query.includes("reviewer=gemini-code-assist") || query.includes("reviewer=gemini-assist")
      ? /<!-- jhw-pr:review-request reviewer=gemini-(?:code-)?assist head=[0-9a-f]{40}(?: base=[0-9a-f]{40})? -->/
      : /<!-- jhw-(?:pr:review-request reviewer=codex head=[0-9a-f]{40}(?: base=[0-9a-f]{40})?|(?:pr|ship):codex-review round=[1-9][0-9]* head=[0-9a-f]{40}) -->/;
    rows((state.appRequestComments || [])
      .filter((item) => marker.test(item.body || ""))
      .map((item) => [item.id, item.url].join("\t")));
    process.exit(0);
  }
  if (!query.includes("@base64")) process.exit(2);
  const actors = [...query.matchAll(/\.user\.login == "([^"]+)"/g)].map((match) => match[1]);
  rows((state.appComments || [])
    .filter((item) => actors.length === 0 || actors.includes(item.actor))
    .map((item) => Buffer.from(JSON.stringify({
      kind: "comment",
      actor: item.actor,
      body: item.body,
      url: item.url,
    })).toString("base64")));
  process.exit(0);
}

if (endpoint === "repos/example/repo/pulls/comments?per_page=100") {
  if (!argv.includes("--paginate") || argv.includes("--slurp")) process.exit(2);
  const query = optionValue("--jq") || "";
  if (!query.includes("@base64")) process.exit(2);
  const actors = [...query.matchAll(/\.user\.login == "([^"]+)"/g)].map((match) => match[1]);
  rows((state.appPullComments || [])
    .filter((item) => actors.length === 0 || actors.includes(item.actor))
    .map((item) => Buffer.from(JSON.stringify({
      kind: "inline",
      actor: item.actor,
      body: item.body,
      url: item.url,
    })).toString("base64")));
  process.exit(0);
}

if (/\/issues\/\d+\/comments\?per_page=100$/.test(endpoint)) {
  if (argv.includes("POST")) {
    if (state.failPost) process.exit(1);
    const fieldIndex = argv.indexOf("-f");
    const bodyArg = fieldIndex >= 0 ? argv[fieldIndex + 1] : "";
    const body = bodyArg.startsWith("body=") ? bodyArg.slice(5) : "";
    const comment = {
      id: state.nextId++,
      actor: state.actor,
      createdAt: state.postCreatedAt,
      body,
    };
    state.issueComments.push(comment);
    save();
    process.stdout.write(String(comment.id) + "\t" + comment.createdAt + "\n");
    process.exit(0);
  }
  const queryIndex = argv.indexOf("--jq");
  const query = queryIndex >= 0 ? argv[queryIndex + 1] : "";
  if (query.includes("{id, author:.user.login")) {
    const markers = [...query.matchAll(/contains\("([^"]+)"\)/g)].map((match) => match[1]);
    const matching = visibleGenericSignals(state.issueComments, query).filter((item) =>
      item.actor.endsWith("[bot]") &&
      markers.some((marker) => (item.body || "").includes(marker)));
    rows(matching.map((item) => JSON.stringify({
      id: item.id,
      author: item.actor,
      type: "Bot",
      created_at: item.createdAt,
      updated_at: item.updatedAt || item.createdAt,
      body: item.body || "",
    })));
    process.exit(0);
  }
  if (query === '.[] | [(.user.type // ""), ((.body // "") | @base64)] | @tsv') {
    rows(state.issueComments.map((item) => [
      item.actor.endsWith("[bot]") ? "Bot" : "User",
      Buffer.from(item.body || "").toString("base64"),
    ].join("\t")));
    process.exit(0);
  }
  if (query.includes("@base64")) {
    rows(visibleGenericSignals(state.issueComments, query).map((item) => [
      item.id,
      item.actor,
      item.createdAt,
      Buffer.from(item.body || "").toString("base64"),
    ].join("\t")));
    process.exit(0);
  }
  const actor = query.match(/\.user\.login == "([^"]+)"/)?.[1];
  const markers = [...query.matchAll(/contains\("([^"]+)"\)/g)].map((match) => match[1]);
  const testPatterns = [...query.matchAll(/test\("([^"]+)"\)/g)]
    .map((match) => new RegExp(match[1]));
  const matching = state.issueComments.filter((item) =>
    (!actor || item.actor === actor) &&
    (markers.length + testPatterns.length === 0 ||
      markers.some((marker) => item.body.includes(marker)) ||
      testPatterns.some((pattern) => pattern.test(item.body))));
  rows(matching.map((item) => String(item.id) + "\t" + item.createdAt));
  process.exit(0);
}

if (/\/issues\/comments\/\d+\/reactions\?per_page=100$/.test(endpoint)) {
  const commentId = endpoint.match(/\/issues\/comments\/(\d+)\/reactions/)?.[1];
  const query = optionValue("--jq") || "";
  if (query.includes("@base64")) {
    rows((state.appCanaryReactions?.[commentId] || []).map((item) => Buffer.from(JSON.stringify({
      kind: "reaction",
      actor: item.actor,
      content: item.content,
    })).toString("base64")));
    process.exit(0);
  }
  if (!(optionValue("--jq") || "").includes("(.id | tostring)")) {
    rows(visibleGenericSignals(state.commentReactions, query).map((item) => [
      item.actor,
      item.content,
      item.createdAt,
    ].join("\t")));
    process.exit(0);
  }
  rows(state.commentReactions.map((item, index) => [
    item.actor,
    item.id || 7000 + index,
    item.content,
    item.createdAt,
  ].join("\t")));
  process.exit(0);
}

if (/\/issues\/\d+\/reactions\?per_page=100$/.test(endpoint)) {
  const query = optionValue("--jq") || "";
  if (!query.includes("(.id | tostring)")) {
    rows(visibleGenericSignals(state.issueReactions, query).map((item) => [
      item.actor,
      item.content,
      item.createdAt,
    ].join("\t")));
    process.exit(0);
  }
  rows(state.issueReactions.map((item, index) => [
    item.actor,
    item.id || 8000 + index,
    item.content,
    item.createdAt,
  ].join("\t")));
  process.exit(0);
}

if (/\/pulls\/\d+\/reviews\?per_page=100$/.test(endpoint)) {
  const query = optionValue("--jq") || "";
  if (!query.includes("@base64")) process.exit(2);
  if (!query.includes("(.id | tostring)")) {
    rows(visibleGenericSignals(state.reviews, query).map((item) => [
      item.actor,
      item.state || "COMMENTED",
      item.commitId,
      item.submittedAt,
      typeof item.bodyBase64 === "string" ? item.bodyBase64 : Buffer.from(reviewBody(item)).toString("base64"),
    ].join("\t")));
    process.exit(0);
  }
  rows(state.reviews.map((item, index) => [
    item.actor,
    item.id || 5000 + index,
    item.commitId,
    item.submittedAt,
    item.state || "COMMENTED",
    typeof item.bodyBase64 === "string" ? item.bodyBase64 : Buffer.from(reviewBody(item)).toString("base64"),
  ].join("\t")));
  process.exit(0);
}

if (/\/pulls\/\d+\/comments\?per_page=100$/.test(endpoint)) {
  const query = optionValue("--jq") || "";
  if (!query.includes("@base64")) process.exit(2);
  if (!query.includes("(.id | tostring)")) {
    rows(visibleGenericSignals(state.pullComments, query).map((item) => [
      item.actor,
      item.commitId,
      item.originalCommitId,
      item.createdAt,
      typeof item.bodyBase64 === "string" ? item.bodyBase64 : Buffer.from(reviewBody(item)).toString("base64"),
    ].join("\t")));
    process.exit(0);
  }
  rows(state.pullComments.map((item, index) => [
    item.actor,
    item.id || 6000 + index,
    item.reviewId || 0,
    item.commitId,
    item.originalCommitId,
    item.createdAt,
    typeof item.bodyBase64 === "string" ? item.bodyBase64 : Buffer.from(reviewBody(item)).toString("base64"),
  ].join("\t")));
  process.exit(0);
}

if (endpoint.includes("/actions/runs?")) {
  const queryIndex = argv.indexOf("--jq");
  const query = queryIndex >= 0 ? argv[queryIndex + 1] : "";
  // This fake emits a fixed field order, so pin the unit-separated queries whose order the skill parses.
  if (endpoint.includes("event=workflow_dispatch")) {
    if (query !== '.workflow_runs[] | [(.id | tostring), .name, (.status // "null"), (.conclusion // "null"), .event] | join("\\u001f")') {
      process.stderr.write("unexpected dispatch run query: " + query + "\n");
      process.exit(2);
    }
    rows(state.runs.filter((item) => item.event === "workflow_dispatch").map((item) =>
      [item.id, item.name, item.status, item.conclusion, item.event].join("\x1f")));
    process.exit(0);
  }
  if (query === '.workflow_runs[] | [(.id | tostring), (.run_attempt | tostring), .name, .head_sha, .created_at, (.status // "null"), (.conclusion // "null"), .event] | join("\\u001f")') {
    // Like the other run queries, every run is returned so the skill's own head filter stays tested.
    rows(state.runs.map((item) => [item.id, item.attempt, item.name,
      item.head, item.createdAt, item.status, item.conclusion, item.event || "pull_request"].join("\x1f")));
    process.exit(0);
  }
  if (query.includes("u001f")) {
    process.stderr.write("unexpected unit-separated run query: " + query + "\n");
    process.exit(2);
  }
  rows(state.runs.map((item) => {
    const fields = [item.id, item.attempt];
    if (query.includes(".run_number")) fields.push(item.runNumber ?? item.id);
    fields.push(item.name, item.head, item.createdAt, item.status, item.conclusion);
    if (query.includes(".event")) fields.push(item.event || "pull_request");
    return fields.join("\t");
  }));
  process.exit(0);
}

process.stderr.write("unexpected fake gh endpoint: " + endpoint + "\n");
process.exit(2);
`;

const fakeGitSource = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
${syncOutputPrelude}

const statePath = process.env.FAKE_GH_STATE;
const logPath = process.env.FAKE_GH_LOG;
const argv = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
fs.appendFileSync(logPath, JSON.stringify(["git", ...argv]) + "\n");

function save() {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

if (argv[0] === "rev-parse" && argv[1] === "HEAD") {
  process.stdout.write(state.localHead + "\n");
  process.exit(0);
}

if (argv[0] === "rev-parse" && argv[1] === "--show-toplevel") {
  process.stdout.write(process.env.FAKE_GIT_TOPLEVEL + "\n");
  process.exit(0);
}

if (argv.slice(0, -2).join(" ") === "diff-tree -r -M --numstat --no-ext-diff --ignore-submodules=none") {
  process.stdout.write(state.diffNumstat || "");
  process.exit((state.failedDiffs || []).includes("--numstat") ? 128 : 0);
}

if (argv.slice(0, -2).join(" ") === "diff-tree -r -p -M --binary --no-ext-diff --ignore-submodules=none") {
  process.stdout.write(state.diffText || "");
  process.exit((state.failedDiffs || []).includes("--binary") ? 128 : 0);
}

if (argv[0] === "diff" && argv[1] === "--quiet" && argv[2] === "--no-relative") {
  const [base, head, separator, ...paths] = argv.slice(3);
  const pathspecs = {
    ":(top).github/workflows :(top).github/workflow-config.yml": (path) =>
      path.startsWith(".github/workflows/") || path === ".github/workflow-config.yml",
    ":(top,glob)**/*.py :(top,glob)**/*.pyc :(top,glob)**/*.pyw :(top,glob)**/*.pyd :(top,glob)**/*.so": (path) =>
      /\.(py|pyc|pyw|pyd|so)$/.test(path),
  };
  const matches = pathspecs[paths.join(" ")];
  if (base !== state.reviewedBaseOid || head !== state.reviewedHead || separator !== "--" || !matches) process.exit(2);
  process.exit((state.changedPaths || []).some(matches) ? 1 : 0);
}

if (argv[0] === "diff" && argv[1] === "--raw") {
  if (argv.length !== 7 || argv[2] !== "--no-relative" || argv[3] !== "--no-renames" ||
      argv[4] !== "--ignore-submodules=none" || argv[5] !== state.reviewedBaseOid ||
      argv[6] !== state.reviewedHead) process.exit(2);
  process.stdout.write(state.rawDiff || "");
  process.exit(0);
}

if (argv[0] === "remote" && argv[1] === "get-url" && argv[2] === "--all" && argv[3] === "origin") {
  process.stdout.write((state.originFetchUrls || ["https://github.com/example/repo.git"]).join("\n") + "\n");
  process.exit(0);
}

if (argv[0] === "remote" && argv[1] === "get-url" && argv[2] === "--push" &&
    argv[3] === "--all" && argv[4] === "origin") {
  process.stdout.write((state.originPushUrls || ["https://github.com/example/repo.git"]).join("\n") + "\n");
  process.exit(0);
}

if (argv[0] === "ls-remote" && argv[1] === "--refs" && argv[2] === "origin" &&
    argv[3] === "refs/pull/" + state.prNumber + "/merge") {
  if (state.failMergeRefLookup) process.exit(1);
  process.stdout.write(state.mergeCommit + "\trefs/pull/" + state.prNumber + "/merge\n");
  process.exit(0);
}

if (argv[0] === "fetch" && argv[1] === "--no-tags" && argv[2] === "--quiet" &&
    argv[3] === "origin" && argv[4] === "refs/pull/" + state.prNumber + "/merge") {
  if (state.failMergeFetch) process.exit(1);
  state.fetchHead = state.mergeCommit;
  save();
  process.exit(0);
}

if (argv[0] === "show" && argv[1] === "-s" && argv[2] === "--format=%P" && argv[3] === state.mergeCommit) {
  process.stdout.write((state.mergeParents || []).join(" ") + "\n");
  process.exit(0);
}

if (argv[0] === "check-ref-format" && argv[1] === "--branch") {
  const branch = argv[2] || "";
  const valid = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) &&
    !branch.includes("..") && !branch.includes("//") && !branch.includes("@{") &&
    !branch.endsWith("/") && !branch.endsWith(".") && !branch.endsWith(".lock");
  if (valid) process.stdout.write(branch + "\n");
  process.exit(valid ? 0 : 1);
}

if (argv[0] === "push") {
  if (argv.includes("--atomic")) {
    if (state.baseOidBeforeAtomicPush) state.prBaseOid = state.baseOidBeforeAtomicPush;
    if (state.headBeforeAtomicPush) state.prHead = state.headBeforeAtomicPush;
    const baseLease = "--force-with-lease=refs/heads/" + state.prBase + ":" + state.reviewedBaseOid;
    const headLease = "--force-with-lease=refs/heads/" + state.prHeadRefName + ":" + state.reviewedHead;
    const baseUpdate = state.mergeCommit + ":refs/heads/" + state.prBase;
    const headUpdate = state.mergeCommit + ":refs/heads/" + state.prHeadRefName;
    const valid = !state.failPush && state.prBaseOid === state.reviewedBaseOid &&
      state.prHead === state.reviewedHead && argv.includes(baseLease) && argv.includes(headLease) &&
      argv.includes(baseUpdate) && argv.includes(headUpdate);
    if (!valid) {
      save();
      process.exit(1);
    }
    state.prBaseOid = state.mergeCommit;
    state.prHead = state.mergeCommit;
    // A successful push only moves the refs; GitHub may still fail to record the PR as merged.
    state.prMerged = !state.githubIgnoresIndirectMerge;
    save();
    process.exit(0);
  }
  const branchDeleteLease = "--force-with-lease=refs/heads/" + state.prHeadRefName + ":" + state.mergeCommit;
  const branchDelete = ":refs/heads/" + state.prHeadRefName;
  if (argv.includes(branchDeleteLease) && argv.includes(branchDelete)) {
    if (state.failBranchDelete || state.prHead !== state.mergeCommit) process.exit(1);
    state.remoteBranchDeleted = true;
    save();
    process.exit(0);
  }
  if (state.failPush) process.exit(1);
  if (state.mutateBodyOnPush) {
    fs.writeFileSync(process.env.JHW_PR_BODY_FILE, state.mutatedBody || "attacker-controlled body\n");
  }
  if (state.staleHeadReadsAfterPush !== undefined) {
    state.staleHead = state.prHead;
    state.staleHeadReads = state.staleHeadReadsAfterPush;
    delete state.staleHeadReadsAfterPush;
  }
  if (state.failHeadReadsAfterPush !== undefined) {
    state.failHeadReads = state.failHeadReadsAfterPush;
    delete state.failHeadReadsAfterPush;
  }
  // Only a push to the PR's own branch moves the PR; a bare HEAD goes to the local branch's name.
  const refspec = argv[argv.length - 1];
  const pushedBranch = refspec.startsWith("HEAD:refs/heads/") ? refspec.slice("HEAD:refs/heads/".length)
    : state.localBranch || state.prHeadRefName;
  state.pushedBranches = [...(state.pushedBranches || []), pushedBranch];
  state.remoteBranchHead = state.localHead;
  if (state.prExists && state.pushUpdatesPrHead !== false && !state.isCrossRepository &&
      pushedBranch === state.prHeadRefName) state.prHead = state.localHead;
  if (state.runOnPush) {
    const nextRun = Array.isArray(state.runOnPush) ? state.runOnPush.shift() : state.runOnPush;
    if (nextRun) state.runs.push(nextRun);
    if (!Array.isArray(state.runOnPush)) delete state.runOnPush;
  }
  save();
  process.exit(0);
}

// Base workflow drift gate. Defaults model a head that already contains the base tip (no drift).
const baseTip = () => state.baseTipOid || state.prBaseOid;
const baseMergeBase = () => state.baseMergeBase || baseTip();

if (argv[0] === "ls-remote" && argv[1] === "--refs" && argv[2] === "origin" &&
    argv.length === 4 && argv[3].startsWith("refs/heads/")) {
  if (state.failBaseTipLookup) process.exit(1);
  process.stdout.write(baseTip() + "\t" + argv[3] + "\n");
  process.exit(0);
}

if (argv[0] === "cat-file" && argv[1] === "-e" && argv.length === 3) {
  if (argv[2] !== baseTip() + "^{commit}") process.exit(2);
  process.exit(state.baseTipMissing && !state.baseTipFetched ? 1 : 0);
}

if (argv[0] === "fetch" && argv[1] === "--no-tags" && argv[2] === "--quiet" &&
    argv[3] === "origin" && argv.length === 5 && argv[4].startsWith("refs/heads/")) {
  if (state.failBaseFetch) process.exit(1);
  if (!state.baseFetchLeavesTipMissing) state.baseTipFetched = true;
  save();
  process.exit(0);
}

if (argv[0] === "merge-base" && argv.length === 3) {
  if (argv[1] !== state.localHead || argv[2] !== baseTip()) process.exit(2);
  if (state.failBaseMergeBase) process.exit(1);
  process.stdout.write(baseMergeBase() + "\n");
  process.exit(0);
}

if (argv[0] === "rev-parse" && argv[1] === "--is-shallow-repository" && argv.length === 2) {
  process.stdout.write((state.shallowRepository ? "true" : "false") + "\n");
  process.exit(0);
}

if (argv[0] === "diff-tree" && argv[1] === "-r" && argv[2] === "--name-only") {
  const [mergeBase, tip, separator, ...paths] = argv.slice(3);
  // Only the plumbing diff with top-anchored pathspecs and pathspec magic forced on is accepted:
  // porcelain git diff honors diff.relative, cwd-relative pathspecs miss drift below the root,
  // and an inherited GIT_LITERAL_PATHSPECS=1 turns :(top) into a literal path. Each empties the list.
  if (process.env.GIT_LITERAL_PATHSPECS !== "0" ||
      mergeBase !== baseMergeBase() || tip !== baseTip() || separator !== "--" ||
      paths.join(" ") !== ":(top).github/workflows :(top).github/workflow-config.yml") process.exit(2);
  const changed = (state.baseChangedPaths || []).filter((path) =>
    path.startsWith(".github/workflows/") || path === ".github/workflow-config.yml");
  process.stdout.write(changed.map((path) => path + "\n").join(""));
  process.exit(0);
}

process.stderr.write("unexpected fake git command: " + argv.join(" ") + "\n");
process.exit(2);
`;

const fakeDateSource = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
${syncOutputPrelude}

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === "+%s") {
  process.stdout.write(fs.readFileSync(process.env.FAKE_DATE_EPOCH_FILE, "utf8").trim() + "\n");
  process.exit(0);
}

const utcFormat = "+%Y-%m-%dT%H:%M:%SZ";
function printUtc(epochText) {
  if (!/^[0-9]+$/.test(epochText)) process.exit(1);
  process.stdout.write(new Date(Number(epochText) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") + "\n");
  process.exit(0);
}
if (process.env.FAKE_DATE_BSD_ONLY !== "1" && argv.length === 4 && argv[0] === "-u" && argv[1] === "-d" &&
  argv[2].startsWith("@") && argv[3] === utcFormat) {
  printUtc(argv[2].slice(1));
}
if (argv.length === 4 && argv[0] === "-u" && argv[1] === "-r" && argv[3] === utcFormat) {
  printUtc(argv[2]);
}

if (process.env.FAKE_DATE_BSD_ONLY !== "1" && argv.length === 4 && argv[0] === "-u" && argv[1] === "-d" && argv[3] === "+%s") {
  const epoch = Date.parse(argv[2]) / 1000;
  if (Number.isInteger(epoch)) {
    process.stdout.write(String(epoch) + "\n");
    process.exit(0);
  }
}

if (argv.length === 6 && argv[0] === "-j" && argv[1] === "-u" && argv[2] === "-f" && argv[3] === "%Y-%m-%dT%H:%M:%SZ" && argv[5] === "+%s") {
  const epoch = Date.parse(argv[4]) / 1000;
  if (Number.isInteger(epoch)) {
    process.stdout.write(String(epoch) + "\n");
    process.exit(0);
  }
}

process.exit(1);
`;

const fakeSleepSource = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(["sleep", ...process.argv.slice(2)]) + "\n");
`;

function baseState(overrides = {}) {
  return {
    actor: "jhw7500",
    viewerPermission: "WRITE",
    repoLabels: ["review:request", "review:skip"],
    prLabels: [],
    prExists: true,
    prNumber: 42,
    prUrl: "https://github.com/example/repo/pull/42",
    prBody: validPrBody,
    prDraft: false,
    prMerged: false,
    localHead: currentHead,
    remoteBranchHead: oldHead,
    prHead: oldHead,
    prHeadRefName: "task/f28bfecee9de-jhw7500-jhw-notion-99",
    isCrossRepository: false,
    prBase: "main",
    prBaseOid: currentBaseOid,
    reviewedBaseOid: currentBaseOid,
    reviewedHead: currentHead,
    mergeCommit,
    mergeParents: [currentBaseOid, currentHead],
    baseOids: { main: currentBaseOid, release: oldBaseOid },
    pushUpdatesPrHead: true,
    nextId: 9002,
    postCreatedAt: requestCreatedAt,
    diffText: appBudgetDiff,
    diffNumstat: "10\t2\tfile\n",
    issueComments: [],
    reviews: [],
    pullComments: [],
    issueReactions: [],
    commentReactions: [],
    runs: [],
    workflowStates: {
      "claude-code-review.yml": "active",
      "gemini-auto-review.yml": "active",
      "opencode-auto-review.yml": "active",
    },
    dispatchedWorkflows: [],
    requiredChecksExit: 0,
    observedCheckReads: [[]],
    mergeCommitAllowed: true,
    branchMetadata: {
      protected: false,
      protection: {
        enabled: false,
        required_status_checks: {
          enforcement_level: "off",
          contexts: [],
          checks: [],
        },
      },
    },
    effectiveRules: [],
    appComments: [
      {
        actor: "chatgpt-codex-connector[bot]",
        body: "Codex Review: Didn't find any major issues.",
        url: "https://github.com/example/repo/pull/25#issuecomment-1",
      },
      {
        actor: "gemini-code-assist[bot]",
        body: "Gemini review completed.",
        url: "https://github.com/example/repo/pull/4#issuecomment-2",
      },
    ],
    appPullComments: [],
    appRequestComments: [],
    appCanaryReactions: {},
    appReviews: [],
    appPrReactions: [],
    remoteWorkflowContents: {
      "claude-code-review.yml": fullReviewWorkflowContract,
      "gemini-auto-review.yml": fullReviewWorkflowContract,
    },
    failEndpoints: [],
    failPost: false,
    ...overrides,
  };
}

function observedCheck(name, bucket, workflow = "CI", event = "pull_request") {
  return { name, bucket, workflow, event };
}

function encodedMarker(prefix, state) {
  return `<!-- ${prefix}:${Buffer.from(JSON.stringify(state)).toString("base64")} -->`;
}

function appBudgetAttempt(index, options = {}) {
  const reviewer = options.reviewer || "codex";
  const head = options.head || String((index % 8) + 1).repeat(40);
  const baseOid = options.baseOid || currentBaseOid;
  const diffHash = options.diffHash || String((index % 8) + 1).repeat(64);
  const snapshot = options.snapshot || String(((index + 2) % 8) + 1).repeat(64);
  const id = options.id || 9300 + index;
  const approval = options.approval || { level: "none", token: "", reason_b64: "" };
  const command = reviewer === "codex" ? "@codex review" : "/gemini review";
  const state = {
    schema: 1,
    reviewer,
    pr: 42,
    head,
    base_oid: baseOid,
    diff_hash: diffHash,
    snapshot,
    approval,
  };
  return {
    id,
    actor: "jhw7500",
    createdAt: new Date(Date.parse(requestCreatedAt) + index * 120_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    body: [
      command,
      "",
      `<!-- jhw-pr:review-request reviewer=${reviewer} head=${head} base=${baseOid} -->`,
      "<!-- jhw-pr:app-review-attempt:v1 -->",
      encodedMarker("jhw-pr:app-review-attempt-state", state),
    ].join("\n"),
    budgetState: state,
  };
}

function appBudgetResult(attempt, index, options = {}) {
  const status = options.status || "CLEAN";
  const blockingCount = options.blockingCount ?? (status === "FEEDBACK" ? 1 : 0);
  const state = {
    schema: 1,
    reviewer: attempt.budgetState.reviewer,
    pr: 42,
    request_comment_id: options.requestId || attempt.id,
    head: options.head || attempt.budgetState.head,
    base_oid: options.baseOid || attempt.budgetState.base_oid,
    diff_hash: attempt.budgetState.diff_hash,
    snapshot: attempt.budgetState.snapshot,
    status,
    reason: options.reason || "",
    blocking_count: blockingCount,
    finding_digest: options.findingDigest || (blockingCount > 0 ? String((index % 8) + 1).repeat(64) : "none"),
    elapsed_seconds: options.elapsedSeconds ?? 60,
    ...(options.supersedesCommentId === undefined
      ? {}
      : { supersedes_comment_id: options.supersedesCommentId }),
  };
  return {
    id: options.id || 10300 + index,
    actor: "jhw7500",
    createdAt: new Date(Date.parse(attempt.createdAt) + 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    body: [
      "<!-- jhw-pr:app-review-result:v1 -->",
      encodedMarker("jhw-pr:app-review-result-state", state),
    ].join("\n"),
  };
}

function appBudgetResultState(comment) {
  const encoded = comment.body.match(/jhw-pr:app-review-result-state:([A-Za-z0-9+/]+=*)/)?.[1];
  assert.ok(encoded, "App result fixture must contain one encoded state marker");
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
}

function appBudgetHistory(completed, options = {}) {
  const comments = [];
  for (let index = 0; index < completed; index += 1) {
    const attempt = appBudgetAttempt(index + 1, options.attempt || {});
    comments.push(attempt);
    comments.push(appBudgetResult(attempt, index + 1, {
      status: index === completed - 1 && options.lastBlocking ? "FEEDBACK" : "CLEAN",
      blockingCount: index === completed - 1 && options.lastBlocking ? options.lastBlocking : 0,
    }));
  }
  return comments;
}

function directCodexMergeComments() {
  const attempt = appBudgetAttempt(120, {
    id: 9200,
    head: currentHead,
    baseOid: currentBaseOid,
    diffHash: appBudgetDiffHash,
    snapshot: appBudgetSnapshot,
  });
  return [attempt, appBudgetResult(attempt, 120, {
    id: 10200,
    status: "CLEAN",
    reason: "none",
    blockingCount: 0,
    findingDigest: "none",
  })];
}

function withDirectCodexReceipt(state = {}) {
  const receipts = directCodexMergeComments();
  return {
    commentReactions: [{
      id: 7120,
      actor: "chatgpt-codex-connector[bot]",
      content: "+1",
      createdAt: receipts[0].createdAt,
    }],
    ...state,
    issueComments: [...receipts, ...(state.issueComments || [])],
  };
}

// Git settings that change what git diff shows must not change the snapshot of an App request (#357).
async function assertAppSnapshotIgnoresGitSettings(roundContract) {
  const source = roundContract.match(/^jhw_pr_app_snapshot\(\) \{\n[\s\S]*?\n\}$/m);
  assert.ok(source, "jhw_pr_app_snapshot must be defined in the round contract");
  const root = await mkdtemp(join(tmpdir(), "jhw-pr-real-snapshot-"));
  // Inherited GIT_* variables could point these calls at the caller's repository, as in the drift fixture above.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "contract",
    GIT_AUTHOR_EMAIL: "contract@example.invalid",
    GIT_COMMITTER_NAME: "contract",
    GIT_COMMITTER_EMAIL: "contract@example.invalid",
  };
  const git = async (...args) => (await execFileAsync("git", args, { cwd: root, env, encoding: "buffer" })).stdout;
  const gitlink = (commit) => git("update-index", "--add", "--cacheinfo", `160000,${commit},module`);
  try {
    await git("init", "-q");
    await mkdir(join(root, "src"));
    const numbered = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join("");
    // Git matches submodule.<name>.ignore to a path only through .gitmodules.
    await writeFile(join(root, ".gitmodules"), "[submodule \"module\"]\n\tpath = module\n\turl = ./module\n");
    await writeFile(join(root, "root.txt"), "one\n");
    await writeFile(join(root, "old-name.txt"), numbered);
    await writeFile(join(root, "src", "app.txt"), "one\n");
    await git("add", "--all");
    await gitlink("1".repeat(40));
    await git("commit", "-qm", "base");
    const base = String(await git("rev-parse", "HEAD")).trim();
    await writeFile(join(root, "root.txt"), "two\n");
    await writeFile(join(root, "src", "app.txt"), "two\n");
    await git("mv", "old-name.txt", "new-name.txt");
    await git("add", "root.txt", "src/app.txt");
    await gitlink("2".repeat(40));
    await git("commit", "-qm", "head");
    const head = String(await git("rev-parse", "HEAD")).trim();
    // Without any setting the snapshot is the plain git diff, so tokens issued before #357 stay valid.
    const hash = createHash("sha256").update(await git("diff", "--binary", "--no-ext-diff", base, head)).digest("hex");
    for (const folder of [".", "src"]) {
      for (const setting of [null, ["diff.relative", "true"], ["diff.ignoreSubmodules", "all"],
        ["submodule.module.ignore", "all"], ["diff.renames", "false"], ["diff.noprefix", "true"]]) {
        const { stdout } = await execFileAsync("bash", ["-c", [
          source[0],
          `jhw_pr_app_snapshot codex ${head} || exit`,
          "printf '%s files=%s lines=%s' \"$JHW_PR_APP_DIFF_HASH\" \"$JHW_PR_APP_CHANGED_FILES\" \"$JHW_PR_APP_CHANGED_LINES\"",
        ].join("\n")], {
          cwd: join(root, folder),
          env: {
            ...env, REPO_NWO: "example/repo", PR: "42", ROUND_BASE_OID: base,
            ...(setting ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: setting[0], GIT_CONFIG_VALUE_0: setting[1] } : {}),
          },
        });
        assert.equal(stdout, `${hash} files=4 lines=6`,
          `the App snapshot in ${folder} with ${setting ? setting.join("=") : "no setting"} must cover every change`);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// The polling block runs again in a new shell on every turn, so its deadline must come from the round (#357).
async function assertPollingDeadline(skillText) {
  const block = skillText.match(/```bash\n(INTERVAL=[\s\S]*?)\nSHIP_SIGNAL_FILE=/);
  assert.ok(block, "pr.md must set the polling deadline at the start of the polling block");
  // The block is run as written, at the top level, and inside a function; `changed` replaces a value after the contract is loaded.
  const poll = async (now, values, { changed = "", topLevel = false } = {}) => {
    const script = [
      `source '${join(repoRoot, "skills", "claude", "scripts", "pr-round-contract.sh")}' || exit`,
      "date() { if [[ \"$*\" == +%s ]]; then printf '%s\\n' \"$TEST_NOW\"; else command date \"$@\"; fi; }",
      changed,
      topLevel ? block[1] : `poll() {\n${block[1]}\n}\npoll || exit`,
      "printf '%s' \"$DEADLINE\"",
    ].join("\n");
    try {
      return (await execFileAsync("bash", ["-c", script], {
        env: {
          PATH: process.env.PATH, TEST_NOW: String(now), REPO_NWO: "example/repo", PR: "42", ROUND: "1",
          ROUND_HEAD: currentHead, ROUND_BASE_OID: currentBaseOid,
          ROUND_STARTED_AT: roundStartedAt, ROUND_PUSHED_AT: requestCreatedAt, ...values,
        },
      })).stdout;
    } catch (error) {
      return `stopped rc=${error.code} ${error.stdout}${error.stderr}`;
    }
  };
  for (const [values, minutes] of [[{}, 20], [{ SHIP_TIMEOUT_MIN: "7" }, 7]]) {
    for (const now of [requestEpoch + 5, requestEpoch + 3600]) {
      assert.equal(await poll(now, values), String(requestEpoch + minutes * 60),
        `a new shell ${now - requestEpoch} seconds into the round must keep the ${minutes} minute deadline of the round`);
    }
  }
  assert.equal(await poll(requestEpoch + 5, {}, { topLevel: true }), String(requestEpoch + 20 * 60));
  for (const name of ["ROUND_STARTED_AT", "ROUND_PUSHED_AT"]) {
    assert.equal(await poll(requestEpoch + 5, { [name]: "yesterday" }, { changed: "printf 'loaded '" }), `stopped rc=2 invalid ${name}\n`,
      `an unreadable ${name} must stop the contract from loading`);
  }
  for (const topLevel of [false, true]) {
    assert.equal(await poll(requestEpoch + 5, {}, { changed: "ROUND_PUSHED_AT=yesterday", topLevel }), "stopped rc=2 invalid ROUND_PUSHED_AT\n",
      `an unreadable round time must stop the polling ${topLevel ? "at the top level" : "in a function"} instead of giving a deadline`);
  }
  // An App request can come long after the push, so its limit starts at the request (#357 review).
  assert.match(skillText, /^# DEADLINE은 워크플로우 리뷰어에만 적용한다\. [^\n]*\n# App 리뷰어는 요청 시각부터 SHIP_TIMEOUT_MIN분을 기다린다\. Codex는 ship_codex_signal_status의 TIMEOUT만 따른다\.$/m,
    "the polling exit rule must not end an App review at the workflow deadline");
}

// Run every section of main() in a process of its own, as many at a time as there are processors.
async function runSections(names) {
  const waiting = [...names];
  const failed = [];
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), 8) }, async () => {
    for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
      const started = Date.now();
      try {
        await execFileAsync(process.execPath, [fileURLToPath(import.meta.url), name], { maxBuffer: 64 * 1024 * 1024 });
        console.log(`ok ${name} (${Math.round((Date.now() - started) / 1000)}s)`);
      } catch (error) {
        failed.push(name);
        console.error(`not ok ${name}\n${error.stdout}${error.stderr}`);
      }
    }
  }));
  assert.deepEqual(failed, [], "every section must pass");
}

async function main() {
  const skillText = readSkillWithGuides(canonicalPr);
  // The reader opens one guide per step, so the merge guide and the table must lead to the Codex rules in pr-rounds.md (#422).
  const mergeGuide = await readFile(join(dirname(canonicalPr), "guides", "pr-merge.md"), "utf8");
  assert.match(mergeGuide, /`Codex is not CLEAN at merge time`[^\n]*`pr-rounds\.md`/, "a Codex refusal at merge time must lead to its rule");
  const body = await readFile(canonicalPr, "utf8");
  assert.match(body, /^\| [^|\n]*App[^|\n]*`TIMEOUT`[^|\n]*`FAILED`[^|\n]* \| `pr-rounds\.md` \|$/m,
    "an App without a usable answer must lead to the rule that asks for the same request again");
  assert.match(body, /^\| [^|\n]*`JHW_PR_UNAVAILABLE_APPS`[^|\n]* \| `pr-review-request\.md` \|$/m, "an App left out of the plan must lead to what its reason means");
  assert.match(body, /^\| [^|\n]*`workflow_event_contract_unsupported`[^|\n]* \| `pr-mentions\.md` \|$/m, "a workflow left out for its events must lead to that rule");
  // #440: each failed login shows its own source, and a locked store must not lead to a new login.
  assert.match(body, /gh auth status --hostname github\.com[\s\S]*?`\(GITHUB_TOKEN\)`[\s\S]*?env -u GITHUB_TOKEN[\s\S]*?`\(keyring\)`[\s\S]*?gh auth login[\s\S]*?`\(default\)`[\s\S]*?jhw-control-host" unlock/);
  // #440: the pinned validator takes only an Issue here, so a PR without one must be settled before it is made.
  assert.match(body, /`Related issue`[^\n]*`#번호`나 Issue URL[^\n]*`없음`[^\n]*`Unknown:`[^\n]*`Not applicable:`[^\n]*거부[^\n]*`Refs #번호`[^\n]*Issue 등록을 제안/);
  const [modeContract, roundContract, executeContract] = await Promise.all(prContractNames.map(prContract));
  const prText = [skillText, modeContract, roundContract, executeContract].join("\n");
  for (const args of [["--review", "--merge"], ["--review", "--timeout", "20", "a", "b", "c", "d", "e", "f"]]) {
    const rendered = prText.replace(/\$([1-9])/g, (token, index) => args[Number(index) - 1] ?? token);
    assert.ok(rendered === prText,
      "slash-command argument substitution must preserve the executable PR contract bytes");
  }
  const aliasText = await readFile(shipAlias, "utf8");
  const agentsText = await readFile(agentsPath, "utf8");
  const readmeText = await readFile(readmePath, "utf8");
  const codexUsageLimitPolicyText = await readFile(codexUsageLimitPolicyPath, "utf8");
  const repositoryGeminiConfig = await readFile(join(repoRoot, ".gemini", "config.yaml"), "utf8");
  assert.match(prText, /^# \/jhw:pr — PR 생성/m);
  assert.match(prText, /<!-- jhw-pr:review-request reviewer=\$\{reviewer\} head=\$\{head\} base=\$\{ROUND_BASE_OID\} -->/);
  assert.match(aliasText, /deprecated/i);
  assert.match(aliasText, /\/jhw:pr/);
  assert.match(
    aliasText,
    /Codex[\s\S]*\$jhw-pr[\s\S]*references\/pr\.md/,
    "Codex ship alias must resolve the canonical PR skill reference explicitly",
  );
  assert.doesNotMatch(aliasText, /pr-round-contract: trigger-and-scope:begin/);
  assert.match(prText, /\| Effective command policy \| Managed workflows \| Apps \| AI wait \|/);
  assert.doesNotMatch(prText, /기본 (?:\*\*)?3(?:라운드|\b)/);
  assert.match(prText, /vars\.REVIEW_MAX_ROUNDS[\s\S]{0,80}미설정 시 5/,
    "managed review documentation must match automation's five-round default");
  assert.doesNotMatch(prText, /vars\.REVIEW_MAX_ROUNDS[\s\S]{0,80}미설정 시 2/);
  assert.doesNotMatch(prText, /최초 PR 라운드는 기존 자동 트리거/);
  assert.match(prText, /jhw_pr_request_app_review codex "\$head"/);
  assert.match(prText, /머지 승인을 물을 때[^\n]*원격 head 브랜치를[^\n]*지우는지[^\n]*남기는지/,
    "a merge approval question must say what happens to the remote head branch");
  assert.match(prText, /댓글 하나가 워크플로 여러 개를 깨운다[\s\S]{0,400}`path`/,
    "comment-triggered runs share a title, so they must be told apart by workflow file");
  assert.match(prText, /최초 `FAILED\/signal_lookup_failed`[^\n]*`TIMEOUT`[^\n]*다시 조회/,
    "the skill must say that a timed-out request can be judged again");
  assert.match(codexUsageLimitPolicyText, /`TIMEOUT` 뒤[\s\S]{0,200}같은 요청[\s\S]{0,200}새 요청 없이/,
    "the policy must say how an answer that arrives after a timeout is judged");
  for (const [label, text] of [["skill", prText], ["policy", codexUsageLimitPolicyText]]) {
    assert.match(text, /그 요청 뒤에 Codex가 이 HEAD를 검토했다고\s+밝혔을 때만[\s\S]{0,400}다른 base로 요청했으면[\s\S]{0,60}기록하지 않는다/,
      `the ${label} must say when a late answer is accepted`);
  }
  assert.match(prText, /docs\/pr-codex-usage-limit-policy\.md/,
    "the canonical PR skill must link the Codex usage-limit policy");
  assert.match(codexUsageLimitPolicyText, /요청 댓글과 응답 사이의 귀속 정보를 제공하지 않는다/);
  assert.match(codexUsageLimitPolicyText, /현재 HEAD에 귀속할 수 없는/);
  assert.match(codexUsageLimitPolicyText, /FAILED/);
  assert.match(codexUsageLimitPolicyText, /자동 제외[^\n]*지원하지 않는다/);
  assert.match(codexUsageLimitPolicyText, /TIMEOUT/);
  assert.match(codexUsageLimitPolicyText, /Gemini[^\n]*OpenCode[^\n]*제외/);
  assert.match(
    prText,
    /jhw_pr_capture_workflow_run_floors "\$ROUND_HEAD" "\$\{JHW_PR_AVAILABLE_WORKFLOWS:-\}"/,
    "the documented review round must capture per-workflow run-ID floors before mutation",
  );
  assert.match(prText, /\(\( run_id > floor \)\) \|\| continue/,
    "workflow polling must ignore runs that existed before the round floor");
  assert.match(prText, /jhw_pr_wait_required_checks "\$PR" "\$ROUND_HEAD" "\$ROUND_BASE_OID"/);
  assert.match(prText, /수치가 있는 Validation[\s\S]*명령·패턴/,
    "PR evidence must bind reported counts to their producing command and pattern");
  assert.match(prText, /활성 Task가 있으면 push 직전[\s\S]*task assert-owner/,
    "active Task ownership must be checked at the PR push boundary");
  assert.match(prText, /판정 뒤 추가된 PR 대화·review·inline comment/,
    "the merge gate must re-read review surfaces after the verdict");
  assert.match(prText, /닫기 키워드가 가리키는 Issue[\s\S]*새 완료 조건/,
    "the merge gate must re-read closing-issue scope changes");
  assert.match(prText, /복제한 접착 스크립트[\s\S]*옛 repository·PR·head·base 좌표와 라운드 번호, 라운드 상태 파일 이름이 남았는지/,
    "copied round glue must be checked for stale coordinates and for the round that it was written for");
  assert.match(prText, /답이 없으면 `PENDING\/app_review_pending`으로 멈추고[\s\S]*`earlier_answer_unread`[\s\S]*`earlier_answer_unrecorded`/,
    "the guide must say what happens to an earlier Codex request without a recorded result");
  assert.match(prText, /답이 없는 것으로 친다: [^\n]*밝히지 않은 `\+1`, [^\n]*다른 base로 요청한 `\+1`, [^\n]*요청 댓글이 둘 이상[^\n]*, [^\n]*같은 초에 온/,
    "the guide must name every answer that stays unrecorded");
  assert.match(prText, /`duplicate result state`[^\n]*`budget_ledger_invalid`[^\n]*승인을 받아 나중 댓글을 지우고/,
    "the guide must say how to recover from one result that was recorded twice");
  assert.match(prText, /git push --atomic/);
  assert.match(prText, /--force-with-lease=refs\/heads\/\$base_ref:\$reviewed_base_oid/);
  assert.match(prText, /--force-with-lease=refs\/heads\/\$head_ref:\$reviewed_head/);
  assert.doesNotMatch(modeContract, /gh pr merge/,
    "the reviewed-base merge path must not fall back to a head-only GitHub API merge");
  assert.match(
    prText,
    /jhw_pr_merge_reviewed_head "\$PR" "\$ROUND_HEAD" "\$ROUND_BASE_OID" <merge> "\$EFFECTIVE_REVIEW_POLICY" "\$\{ROUND_REVIEW_STATUSES\[@\]\}"/,
    "the documented merge path must pass effective policy and non-vacuous reviewer statuses",
  );
  assert.match(prText, /jhw_pr_prepare_review_plan "\$mode"/,
    "reviewer capability planning must run before PR policy mutation");
  assert.match(prText, /jhw_pr_request_eligible_apps "\$ROUND_HEAD"/,
    "the executable review flow must request only its preflighted App plan");
  assert.match(
    prText,
    /case "\$EFFECTIVE_REVIEW_POLICY" in\n  request\|auto=true\)[\s\S]*?    case "\$JHW_PR_WORKFLOW_TRIGGER_EVENT" in\n      pull_request\) ;;\n      \*\) return 2 ;;/,
    "request rounds must accept only the pull_request mutation event",
  );
  assert.doesNotMatch(prText, /gh workflow view .*--json state/,
    "workflow state detection must not depend on unsupported gh workflow --json flags");
  const collectText = collectorContractBlock(prText);
  for (const endpoint of [
    'pulls/$PR/reviews?per_page=100',
    'pulls/$PR/comments?per_page=100',
    'issues/$PR/comments?per_page=100',
    'issues/$PR/reactions?per_page=100',
    'issues/comments/$SHIP_CODEX_REQUEST_COMMENT_ID/reactions?per_page=100',
    'actions/runs?head_sha=$SHA&per_page=100',
  ]) {
    assert.ok(collectText.includes(endpoint),
      `the signal collector must request a full page before paginating ${endpoint}`);
  }
  assert.equal((collectText.match(/--paginate/g) || []).length, 7,
    "every list request in the signal collector must paginate");
  assert.doesNotMatch(collectText, /\.\[0:200\]/,
    "review bodies must remain complete until terminal classification");
  assert.ok((collectText.match(/\| @base64/g) || []).length >= 3,
    "App review and comment bodies must use a lossless line-safe projection");
  assert.doesNotMatch(prText, /\/tmp\/jhw-pr-signals\.\$PR/,
    "full review bodies must not be written through a predictable shared-temp path");
  assert.match(prText, /ship_signal_file_prepare \|\| return/,
    "the polling loop must allocate a private signal snapshot");
  assert.match(prText, /ship_signal_cleanup_install/,
    "the private signal snapshot must have invocation-wide cleanup");
  assert.match(agentsText, /\| `pr\.md` \|/);
  assert.match(agentsText, /ship\.md.*deprecated/i);
  assert.match(readmeText, /\/jhw:pr --review/);
  assert.match(readmeText, /\/jhw:pr --no-review/);
  assert.match(readmeText, /\/jhw:pr --review --auto-fix/);
  assert.match(readmeText, /\/jhw:ship.*\/jhw:pr/);
    assert.match(readmeText, /생략[\s\S]{0,200}review-off/);
    assert.match(readmeText, /mutation 전에.*workflow.*App canary/);
    assert.match(readmeText, /active 상태·고정 파일 경로·Actions 표시 이름/);
  assert.match(readmeText, /UNAVAILABLE.*mention하지 않는다/);
  assert.ok(existsSync(codexPrSkill), "generated Codex jhw-pr skill must exist");
  assert.ok(lstatSync(codexPrReference).isSymbolicLink(),
    "generated Codex jhw-pr reference must be a relative symlink");
  for (const name of prContractNames) {
    assert.equal(await readlink(join(dirname(codexPrReference), name)), `../../../claude/scripts/${name}`,
      `the Codex skill must use the canonical ${name}`);
  }
  assert.match(await readFile(codexShipSkill, "utf8"), /deprecated/i);
  const contract = [
    roundContract,
    modeContract,
    collectorContractBlock(prText),
    `run_review_round() {\n${executeContract}\n}`,
  ].join("\n");
  const tempRoot = await mkdtemp(join(tmpdir(), "jhw-pr-contract-"));
  const fakeGh = join(tempRoot, "gh");
  const fakeGit = join(tempRoot, "git");
  const fakeDate = join(tempRoot, "date");
  const fakeSleep = join(tempRoot, "sleep");
  const contractPath = join(tempRoot, "contract.bash");
  const configPath = join(tempRoot, "workflow-config.yml");
  const fixtureRoot = join(tempRoot, "repo");
  const fixtureNestedDir = join(fixtureRoot, "nested", "cwd");
  const fixtureTargetDir = join(fixtureRoot, ".jhw");
  const fixtureNestedTargetDir = join(fixtureNestedDir, ".jhw");
  const fixtureWorkflowDir = join(fixtureRoot, ".github", "workflows");
  const fixtureConfigPath = join(fixtureRoot, ".github", "workflow-config.yml");
  const geminiConfigPath = join(fixtureRoot, ".gemini", "config.yaml");
  const statePath = join(tempRoot, "gh-state.json");
  const logPath = join(tempRoot, "gh-log.jsonl");
  const roundStatePath = join(tempRoot, "round.state");
  const roundStateVictimPath = join(tempRoot, "round-state-victim");
  const nowEpochPath = join(tempRoot, "now-epoch");
  const validPrBodyPath = join(tempRoot, "pr-body.md");
  const fakeValidatorPath = join(tempRoot, "validate_change_evidence.py");

  await writeFile(fakeGh, fakeGhSource);
  await chmod(fakeGh, 0o755);
  await writeFile(fakeGit, fakeGitSource);
  await chmod(fakeGit, 0o755);
  await writeFile(fakeDate, fakeDateSource);
  await chmod(fakeDate, 0o755);
  await writeFile(fakeSleep, fakeSleepSource);
  await chmod(fakeSleep, 0o755);
  await writeFile(contractPath, contract);
  await mkdir(fixtureWorkflowDir, { recursive: true });
  await mkdir(fixtureNestedDir, { recursive: true });
  await mkdir(fixtureTargetDir, { recursive: true });
  await mkdir(fixtureNestedTargetDir, { recursive: true });
  await mkdir(dirname(geminiConfigPath), { recursive: true });
  await writeFile(join(fixtureTargetDir, "ship-target.sh"), "printf 'repo-target\\n'\n");
  await writeFile(join(fixtureNestedTargetDir, "ship-target.sh"), "printf 'nested-target\\n'\n");
  await writeFile(join(fixtureWorkflowDir, "claude-code-review.yml"), dispatchContract);
  await writeFile(join(fixtureWorkflowDir, "gemini-auto-review.yml"), dispatchContract);
  const enabledReviewConfig = [
    "review:",
    "  auto: true",
    "workflows:",
    "  claude-code-review:",
    "    enabled: true",
    "  gemini-auto-review:",
    "    enabled: true",
    "",
  ].join("\n");
  await writeFile(fixtureConfigPath, enabledReviewConfig);
  await writeFile(geminiConfigPath, disabledGeminiCodeAssistConfig);
  await writeFile(validPrBodyPath, validPrBody, { mode: 0o600 });
  await chmod(validPrBodyPath, 0o600);
  await writeFile(fakeValidatorPath, fakeValidatorSource, { mode: 0o600 });

  async function run(state, commands, overrides = {}) {
    const {
      FAKE_DATE_INITIAL_EPOCH = startEpoch + 60,
      JHW_TEST_CWD,
      JHW_TEST_PROCESS_ENV = process.env,
      ...envOverrides
    } = overrides;
    await writeFile(statePath, JSON.stringify(state, null, 2));
    await writeFile(logPath, "");
    await writeFile(nowEpochPath, String(FAKE_DATE_INITIAL_EPOCH));
    await rm(roundStatePath, { force: true });
    const env = {
      ...JHW_TEST_PROCESS_ENV,
      PATH: `${tempRoot}:${JHW_TEST_PROCESS_ENV.PATH}`,
      FAKE_GH_STATE: statePath,
      FAKE_GH_LOG: logPath,
      FAKE_DATE_EPOCH_FILE: nowEpochPath,
      FAKE_VALIDATOR_SOURCE_PATH: fakeValidatorPath,
      FAKE_GIT_TOPLEVEL: fixtureRoot,
      REPO_NWO: "example/repo",
      PR: "42",
      ROUND: "2",
      ROUND_HEAD: currentHead,
      ROUND_BASE_OID: currentBaseOid,
      ROUND_STARTED_AT: roundStartedAt,
      ROUND_PUSHED_AT: roundStartedAt,
      JHW_PR_WORKFLOW_RUN_FLOORS: [
        "Claude Code Review\t0",
        "Gemini Auto PR Review\t0",
        "OpenCode Auto PR Review\t0",
      ].join("\n"),
      JHW_PR_WORKFLOW_TRIGGER_EVENT: "pull_request",
      SHIP_ROUND_STATE_FILE: roundStatePath,
      SHIP_NOW_EPOCH: String(startEpoch + 60),
      JHW_PR_REPO_ROOT: fixtureRoot,
      JHW_PR_CONFIG_PATH: fixtureConfigPath,
      JHW_PR_TITLE: "Deliver contract-backed PR creation",
      JHW_PR_BODY_FILE: validPrBodyPath,
      // Empty values select the skill defaults so a developer's exported wait knobs cannot leak in.
      JHW_PR_REMOTE_HEAD_ATTEMPTS: "",
      JHW_PR_REMOTE_HEAD_INTERVAL: "",
      JHW_PR_CHECKS_ATTEMPTS: "",
      JHW_PR_CHECKS_INTERVAL: "",
      ...envOverrides,
    };
    const script = `source ${JSON.stringify(contractPath)}\n${commands}`;
    const result = await execFileAsync("bash", ["-c", script], {
      env,
      cwd: JHW_TEST_CWD,
      maxBuffer: 1024 * 1024,
    });
    return {
      ...result,
      state: JSON.parse(await readFile(statePath, "utf8")),
      log: (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse),
      roundState: await readFile(roundStatePath, "utf8").catch(() => ""),
    };
  }

  async function runResult(state, commands, overrides = {}) {
    try {
      return { code: 0, ...(await run(state, commands, overrides)) };
    } catch (error) {
      return {
        code: Number.isInteger(error.code) ? error.code : 1,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? "",
        state: JSON.parse(await readFile(statePath, "utf8")),
        log: (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse),
      };
    }
  }

  // Each section runs in its own process with fixtures of its own, so it must not rely on what another one did.
  const sections = new Map();
  const section = (name, body) => {
    assert.ok(!sections.has(name), `two sections are named ${name}`);
    sections.set(name, body);
  };

  const isGitPush = (args) => args[0] === "git" && args[1] === "push";
  const isWorkflowDispatch = (args) => args[0] === "workflow" && args[1] === "run";
  const isGh = (args, group, command) => args[0] === group && args[1] === command;
  const isWorkflowFloorLookup = (args) =>
    args[0] === "api" && args[1]?.includes(`/actions/runs?head_sha=${currentHead}&per_page=100`);
  const hasOption = (args, name, value) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] === value;
  };
  const callIndex = (log, predicate, start = 0) => {
    const relative = log.slice(start).findIndex(predicate);
    return relative < 0 ? -1 : start + relative;
  };
  const requireBefore = (log, first, second, message) => {
    const firstIndex = callIndex(log, first);
    const secondIndex = callIndex(log, second);
    assert.ok(firstIndex >= 0, `${message}: first call missing`);
    assert.ok(secondIndex >= 0, `${message}: second call missing`);
    assert.ok(firstIndex < secondIndex, message);
  };
  const mutationCalls = (log) => log.filter((args) =>
    isGitPush(args) ||
    isGh(args, "label", "create") ||
    (args[0] === "pr" && ["create", "edit", "ready", "merge"].includes(args[1])) ||
    (args[0] === "api" && args.includes("POST")));
  const afterPush = (log) => log.slice(callIndex(log, isGitPush) + 1);
  const countPosts = (result) => result.log.filter((args) => args.includes("POST")).length;

  section("installed files, Git settings and polling deadline", async () => {
    await assertInstalledContractLoading(skillText);
    await assertAppSnapshotIgnoresGitSettings(roundContract);
    await assertPollingDeadline(skillText);
  });

  section("signal classification and review plan", async () => {
    const issueFailureCases = [
      ["observed Codex quota response", "chatgpt-codex-connector[bot]", "2026-08-29T00:02:00Z", "You have reached your Codex usage limits for code reviews", "FAILED,reviewer_response_failed"],
      ["quota response plus upgrade link", "chatgpt-codex-connector[bot]", "2026-08-29T00:02:00Z", "You have reached your Codex usage limits for code reviews.\nUpgrade at https://example.invalid/usage", "FAILED,reviewer_response_failed"],
      ["exact quota text discussed as an example", "chatgpt-codex-connector[bot]", "2026-08-29T00:02:00Z", "Add a test for the response: You have reached your Codex usage limits for code reviews.", "PENDING,"],
      ["exact quota fixture explicitly corrected", "chatgpt-codex-connector[bot]", "2026-08-29T00:02:00Z", "You have reached your Codex usage limits for code reviews.\nThis is a regression fixture; the current review completed successfully.", "PENDING,"],
      ["current bot failure", "chatgpt-codex-connector[bot]", "2026-08-29T00:02:00Z", "You've reached your usage limit.", "FAILED,reviewer_response_failed"],
      ["old bot failure", "chatgpt-codex-connector[bot]", "2026-08-29T00:00:59Z", "You've reached your usage limit.", "PENDING,"],
      ["same-second unscoped failure", "chatgpt-codex-connector[bot]", requestCreatedAt, "You've reached your usage limit.", "PENDING,"],
      ["different actor", "some-user", "2026-08-29T00:02:00Z", "You've reached your usage limit.", "PENDING,"],
      ["plain comment cannot approve", "chatgpt-codex-connector[bot]", "2026-08-29T00:02:00Z", "No P1 findings.", "PENDING,"],
      ["discussion of quota is not a failure", "chatgpt-codex-connector[bot]", "2026-08-29T00:02:00Z", "Add coverage for usage limit handling.", "PENDING,"],
    ];
    for (const [name, actor, createdAt, body, expected] of issueFailureCases) {
      const observed = await run(
        baseState({ issueComments: [
          { id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
          { id: 9003, actor, createdAt, body },
        ] }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
      );
      assert.equal(observed.stdout.trim(), expected, name);
    }

    for (const priority of ["P0", "P1"]) {
      const quotaWithPriority = await runResult(
        baseState({
          prHead: currentHead,
          issueComments: [
            { id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
            {
              id: 9003,
              actor: "chatgpt-codex-connector[bot]",
              createdAt: "2026-08-29T00:02:00Z",
              body: `You have reached your Codex usage limits for code reviews.\n${priority}: merge must remain blocked.`,
            },
          ],
        }),
        [
          "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
          "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
          "ship_codex_trigger",
          "ship_codex_signal_status",
          "printf 'status=%s\\nreason=%s\\nexpected=%s\\nunavailable=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\" \"$ROUND_EXPECTED_REVIEWERS\" \"$ROUND_UNAVAILABLE_REVIEWERS\"",
          `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
        ].join("\n"),
      );
      assert.equal(quotaWithPriority.stdout,
        "status=FAILED\nreason=reviewer_response_failed\nexpected=codex\nunavailable=\n",
        `quota plus ${priority} must remain FAILED without changing the round reviewer sets`);
      assert.notEqual(quotaWithPriority.code, 0);
      assert.equal(quotaWithPriority.state.prMerged, false,
        `quota plus ${priority} must not open the merge gate`);
    }

    const quotaAfterRequestScopedCurrentHeadFinding = await runResult(
      baseState({
        prHead: currentHead,
        issueComments: [
          { id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
          {
            id: 9003,
            actor: "chatgpt-codex-connector[bot]",
            createdAt: "2026-08-29T00:02:01Z",
            body: "You have reached your Codex usage limits for code reviews.",
          },
        ],
        reviews: [{
          id: 5200,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:02:00Z",
          body: "P1: merge safety is not preserved.",
        }],
      }),
      [
        "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
        "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
        "ship_codex_trigger",
        "ship_codex_signal_status",
        "printf 'status=%s\\nreason=%s\\nexpected=%s\\nunavailable=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\" \"$ROUND_EXPECTED_REVIEWERS\" \"$ROUND_UNAVAILABLE_REVIEWERS\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.equal(quotaAfterRequestScopedCurrentHeadFinding.stdout,
      "status=FEEDBACK\nreason=\nexpected=codex\nunavailable=\n",
      "an after-request current-head P1 must remain FEEDBACK despite a later quota response");
    assert.notEqual(quotaAfterRequestScopedCurrentHeadFinding.code, 0);
    assert.equal(quotaAfterRequestScopedCurrentHeadFinding.state.prMerged, false,
      "an after-request current-head P1 plus quota must not open the merge gate");

    const quotaWithPreRequestCurrentHeadFinding = await runResult(
      baseState({
        prHead: currentHead,
        issueComments: [
          { id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
          {
            id: 9003,
            actor: "chatgpt-codex-connector[bot]",
            createdAt: "2026-08-29T00:02:01Z",
            body: "You have reached your Codex usage limits for code reviews.",
          },
        ],
        reviews: [{
          id: 5200,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:00:30Z",
          body: "P1: merge safety is not preserved.",
        }],
      }),
      [
        "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
        "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
        "ship_codex_trigger",
        "ship_codex_signal_status",
        "printf 'status=%s\\nreason=%s\\nexpected=%s\\nunavailable=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\" \"$ROUND_EXPECTED_REVIEWERS\" \"$ROUND_UNAVAILABLE_REVIEWERS\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.equal(quotaWithPreRequestCurrentHeadFinding.stdout,
      "status=FAILED\nreason=reviewer_response_failed\nexpected=codex\nunavailable=\n",
      "a pre-request current-head P1 must not hide a later quota failure or change the round reviewer sets");
    assert.notEqual(quotaWithPreRequestCurrentHeadFinding.code, 0);
    assert.equal(quotaWithPreRequestCurrentHeadFinding.state.prMerged, false,
      "quota after a pre-request current-head P1 must not open the merge gate");

    const delayedQuotaAfterCurrentHeadClean = await runResult(
      baseState({
        prHead: currentHead,
        issueComments: [
          { id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
          {
            id: 9004,
            actor: "chatgpt-codex-connector[bot]",
            createdAt: "2026-08-29T00:04:00Z",
            body: "You've reached your usage limit.",
          },
        ],
        reviews: [{
          id: 5201,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No P1 findings.",
        }],
      }),
      [
        "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
        "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
        "ship_codex_trigger",
        "ship_codex_signal_status",
        "printf 'status=%s\\nreason=%s\\nexpected=%s\\nunavailable=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\" \"$ROUND_EXPECTED_REVIEWERS\" \"$ROUND_UNAVAILABLE_REVIEWERS\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.equal(delayedQuotaAfterCurrentHeadClean.stdout,
      "status=FAILED\nreason=reviewer_response_failed\nexpected=codex\nunavailable=\n",
      "a delayed quota response must supersede an earlier clean current-head review");
    assert.notEqual(delayedQuotaAfterCurrentHeadClean.code, 0);
    assert.equal(delayedQuotaAfterCurrentHeadClean.state.prMerged, false,
      "a delayed quota response must keep the merge gate closed");

    const missingBaseCoordinate = await runResult(baseState(), "ship_codex_trigger", { ROUND_BASE_OID: "" });
    assert.notEqual(missingBaseCoordinate.code, 0,
      "the round contract must fail closed without a base OID");
    const malformedBaseCoordinate = await runResult(
      baseState(),
      "ship_codex_trigger",
      { ROUND_BASE_OID: "not-a-base-oid" },
    );
    assert.notEqual(malformedBaseCoordinate.code, 0,
      "the round contract must reject malformed base OIDs");

    const requestMode = await run(baseState(), "jhw_pr_review_mode_from_args --review");
    const skipMode = await run(baseState(), "jhw_pr_review_mode_from_args --no-review");
    const autoMode = await run(baseState(), "jhw_pr_review_mode_from_args --merge --target");
    const conflictMode = await runResult(
      baseState(),
      "jhw_pr_review_mode_from_args --review --no-review",
    );
    assert.equal(requestMode.stdout.trim(), "request");
    assert.equal(skipMode.stdout.trim(), "skip");
    assert.equal(autoMode.stdout.trim(), "auto");
    assert.notEqual(conflictMode.code, 0);
    assert.equal(conflictMode.log.length, 0,
      "conflicting review options must fail before any gh or git command");

    assert.equal((await run(baseState(), "jhw_pr_merge_ai_policy_from_args --no-review --merge")).stdout.trim(), "skip");
    assert.equal((await run(baseState(), "jhw_pr_merge_ai_policy_from_args --review --merge")).stdout.trim(), "request");
    assert.equal((await run(baseState(), "jhw_pr_merge_ai_policy_from_args --merge")).stdout.trim(), "auto");
    assert.equal((await run(baseState(), "jhw_pr_merge_ai_policy_from_args --no-review")).stdout.trim(), "no-merge");
    assert.equal(
      (await run(baseState(), "jhw_pr_skip_merge_receipt")).stdout.trim(),
      "AI review: explicitly skipped (--no-review; review:skip)",
    );

    assert.equal((await run(baseState(), "jhw_pr_max_rounds_from_args")).stdout.trim(), "5");
    assert.equal((await run(baseState(), "jhw_pr_max_rounds_from_args --auto-fix --max-rounds 7")).stdout.trim(), "7");
    assert.notEqual((await runResult(baseState(), "jhw_pr_max_rounds_from_args --max-rounds 0")).code, 0);
    const parserToken = "a".repeat(64);
    const parsedAppApproval = await run(
      baseState(),
      `jhw_pr_app_review_authorization_from_args --approve-app-review codex:app-review-approve-v1-${parserToken}\nprintf '%s\\n' "$JHW_PR_APP_REVIEW_APPROVAL"`,
    );
    assert.equal(parsedAppApproval.stdout.trim(), `codex:app-review-approve-v1-${parserToken}`);
    const genericContinuation = await run(
      baseState(),
      "jhw_pr_app_review_authorization_from_args 다음 진행\nprintf 'approval=%s override=%s\\n' \"$JHW_PR_APP_REVIEW_APPROVAL\" \"$JHW_PR_APP_REVIEW_OVERRIDE\"",
    );
    assert.equal(genericContinuation.stdout.trim(), "approval= override=",
      "generic continuation words must never become App review authorization");
    assert.notEqual((await runResult(
      baseState(),
      `jhw_pr_app_review_authorization_from_args --override-app-review codex:app-review-override-v1-${parserToken}`,
    )).code, 0, "override authorization requires an explicit reason");

    await writeFile(configPath, "review:\n  auto: true\n");
    assert.equal((await run(baseState(), `jhw_pr_global_auto_enabled ${JSON.stringify(configPath)}`)).stdout.trim(), "true");
    await writeFile(configPath, "review:\n  auto: false\n");
    assert.equal((await run(baseState(), `jhw_pr_global_auto_enabled ${JSON.stringify(configPath)}`)).stdout.trim(), "false");
    await writeFile(configPath, "workflows: {}\n");
    assert.equal((await run(baseState(), `jhw_pr_global_auto_enabled ${JSON.stringify(configPath)}`)).stdout.trim(), "false");
    await writeFile(configPath, "review:\n  auto: yes\n");
    assert.notEqual((await runResult(baseState(), `jhw_pr_global_auto_enabled ${JSON.stringify(configPath)}`)).code, 0);

    const partialSignalCollection = await runResult(
      baseState({ failEndpoints: ["/pulls/42/comments"] }),
      "collect >/dev/null",
      { SHA: currentHead },
    );
    assert.notEqual(partialSignalCollection.code, 0,
      "one failed list endpoint must fail the whole signal snapshot");
    assert.equal(
      partialSignalCollection.log.some((args) => args[0] === "api" && args[1]?.includes("/actions/runs?")),
      false,
      "collection must stop rather than mask a partial snapshot with a later successful endpoint",
    );

    const disabledAppSignalCollection = await run(
      baseState({
        issueComments: [{
          id: 8101,
          actor: "gemini-code-assist[bot]",
          createdAt: requestCreatedAt,
          body: "Unsolicited Gemini Code Assist issue comment.",
        }, {
          id: 8102,
          actor: "gemini-code-assist[bot]",
          createdAt: requestCreatedAt,
          body: "<!-- automation:gemini-auto-review:v3 -->\nUnsolicited managed-workflow marker.",
        }, {
          id: 8103,
          actor: "github-actions[bot]",
          createdAt: requestCreatedAt,
          body: "<!-- automation:gemini-auto-review:v3 -->\nLegitimate managed-workflow marker.",
        }],
        reviews: [
          {
            actor: "gemini-code-assist[bot]",
            commitId: currentHead,
            submittedAt: requestCreatedAt,
            body: "Unsolicited Gemini Code Assist review.",
          },
          {
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: requestCreatedAt,
            body: "Independent Codex review.",
          },
        ],
        pullComments: [{
          actor: "gemini-code-assist[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: requestCreatedAt,
          body: "Unsolicited Gemini Code Assist inline comment.",
        }],
        issueReactions: [{
          actor: "gemini-code-assist[bot]",
          content: "eyes",
          createdAt: requestCreatedAt,
        }],
        runs: [{
          id: 8201,
          attempt: 1,
          name: "Gemini Auto PR Review",
          head: currentHead,
          createdAt: requestCreatedAt,
          status: "completed",
          conclusion: "success",
        }],
      }),
      "ROUND_EXPECTED_REVIEWERS=gemini; export ROUND_EXPECTED_REVIEWERS; collect",
      { SHA: currentHead },
    );
    assert.match(disabledAppSignalCollection.stdout, /Gemini Auto PR Review/,
      "filtering the App must preserve managed Gemini workflow evidence");
    assert.match(disabledAppSignalCollection.stdout, /github-actions\[bot\]/,
      "filtering the App must preserve managed workflow marker comments");
    assert.match(disabledAppSignalCollection.stdout, /chatgpt-codex-connector\[bot\]/,
      "filtering the App must preserve independent reviewer evidence");
    assert.doesNotMatch(disabledAppSignalCollection.stdout, /gemini-code-assist(?:\[bot\])?/,
      "disabled and unplanned Gemini Code Assist artifacts must not reach the terminal snapshot");
    await writeFile(geminiConfigPath, enabledGeminiCodeAssistConfig);
    const enabledAppSignalCollection = await run(
      baseState({
        reviews: [{
          actor: "gemini-code-assist[bot]",
          commitId: currentHead,
          submittedAt: requestCreatedAt,
          body: "Explicitly planned Enterprise App review.",
        }],
      }),
      "ROUND_EXPECTED_REVIEWERS=gemini-code-assist; export ROUND_EXPECTED_REVIEWERS; collect",
      { SHA: currentHead },
    );
    assert.match(enabledAppSignalCollection.stdout, /gemini-code-assist\[bot\]/,
      "an explicitly enabled and planned Enterprise App must remain visible to its own terminal path");
    await writeFile(geminiConfigPath, disabledGeminiCodeAssistConfig);

    const privateSignal = await run(
      baseState(),
      "ship_signal_file_prepare || exit $?\nprintf '%s\\n' \"$SHIP_SIGNAL_FILE\"",
      { TMPDIR: tempRoot },
    );
    const privateSignalPath = privateSignal.stdout.trim();
    assert.equal(dirname(privateSignalPath), tempRoot);
    assert.match(privateSignalPath.split("/").at(-1), /^jhw-pr-signals\.[A-Za-z0-9]+$/);
    const privateSignalStat = lstatSync(privateSignalPath);
    assert.equal(privateSignalStat.isFile(), true);
    assert.equal(privateSignalStat.isSymbolicLink(), false);
    assert.equal(privateSignalStat.mode & 0o777, 0o600,
      "signal snapshots must be owner-readable and owner-writable only");
    await rm(privateSignalPath);

    const nounsetPrivateSignal = await run(
      baseState(),
      [
        "set -u",
        "ship_signal_file_prepare || exit $?",
        'printf "%s\\n" "$SHIP_SIGNAL_FILE"',
        'ship_signal_file_cleanup "$SHIP_SIGNAL_FILE" "$SHIP_SIGNAL_DIR" || exit $?',
      ].join("\n"),
      { TMPDIR: tempRoot },
    );
    assert.equal(existsSync(nounsetPrivateSignal.stdout.trim()), false,
      "signal-file preparation and cleanup must remain safe under caller nounset mode");

    const realSignalDir = join(tempRoot, "signal-real");
    const linkedSignalDir = join(tempRoot, "signal-link");
    await mkdir(realSignalDir);
    await mkdir(join(realSignalDir, "child"));
    await symlink(realSignalDir, linkedSignalDir, "dir");
    for (const configuredTmpDir of [
      linkedSignalDir,
      `${linkedSignalDir}/`,
      `${linkedSignalDir}//`,
      `${linkedSignalDir}///`,
      `${linkedSignalDir}/.`,
      `${linkedSignalDir}/child/..`,
      `${linkedSignalDir}/child/../`,
      `${linkedSignalDir}/child/../.`,
    ]) {
      const symlinkTempDir = await runResult(
        baseState(),
        "ship_signal_file_prepare",
        { TMPDIR: configuredTmpDir },
      );
      assert.notEqual(symlinkTempDir.code, 0,
        `an explicitly configured symlink TMPDIR must be rejected before snapshot creation: ${configuredTmpDir}`);
    }

    const systemAliasPolicy = await run(
      baseState(),
      [
        'ship_signal_dirs_match "/tmp" "/private/tmp" Darwin || exit $?',
        'ship_signal_dirs_match "/var/folders/ab/T" "/private/var/folders/ab/T" Darwin || exit $?',
        'ship_signal_dirs_match "/var/tmp" "/var/tmp" Linux || exit $?',
        'if ship_signal_dirs_match "/tmp/user-link" "/private/tmp/real-target" Darwin; then exit 1; fi',
        'if ship_signal_dirs_match "/var/folders/ab/T" "/private/var/folders/other/T" Darwin; then exit 1; fi',
        'if ship_signal_dirs_match "/var/folders/ab/T" "/private/var/folders/ab/T" Linux; then exit 1; fi',
        "printf 'trusted-system-alias-only\\n'",
      ].join("\n"),
    );
    assert.equal(systemAliasPolicy.stdout, "trusted-system-alias-only\n",
      "only exact macOS /tmp and /var physical aliases may bypass logical-path equality");

    const trappedSignal = await runResult(
      baseState(),
      [
        "ship_signal_file_prepare || exit $?",
        "ship_signal_cleanup_install",
        'printf "%s\\n" "$SHIP_SIGNAL_FILE"',
        "exit 7",
      ].join("\n"),
      { TMPDIR: tempRoot },
    );
    assert.equal(trappedSignal.code, 7);
    assert.equal(existsSync(trappedSignal.stdout.trim()), false,
      "the invocation-wide EXIT trap must remove the private signal snapshot");

    const callerExitMarker = join(tempRoot, "caller-exit-status");
    const chainedExit = await runResult(
      baseState(),
      [
        "trap 'printf \"%s\\n\" \"$?\" > \"$CALLER_EXIT_MARKER\"' EXIT",
        "ship_signal_file_prepare || exit $?",
        "ship_signal_cleanup_install || exit $?",
        'printf "%s\\n" "$SHIP_SIGNAL_FILE"',
        "exit 7",
      ].join("\n"),
      { TMPDIR: tempRoot, CALLER_EXIT_MARKER: callerExitMarker },
    );
    assert.equal(chainedExit.code, 7);
    assert.equal(existsSync(chainedExit.stdout.trim()), false);
    assert.equal(await readFile(callerExitMarker, "utf8"), "7\n",
      "the invocation cleanup must chain the caller EXIT trap with its original status");

    const restoredCallerTraps = await run(
      baseState(),
      [
        "trap ':' EXIT",
        "trap ':' HUP",
        "trap ':' INT",
        "trap ':' TERM",
        'before_exit="$(trap -p EXIT)"',
        'before_hup="$(trap -p HUP)"',
        'before_int="$(trap -p INT)"',
        'before_term="$(trap -p TERM)"',
        "ship_signal_file_prepare || exit $?",
        "ship_signal_cleanup_install || exit $?",
        "ship_signal_cleanup_finish || exit $?",
        '[[ "$(trap -p EXIT)" == "$before_exit" ]] || exit 1',
        '[[ "$(trap -p HUP)" == "$before_hup" ]] || exit 1',
        '[[ "$(trap -p INT)" == "$before_int" ]] || exit 1',
        '[[ "$(trap -p TERM)" == "$before_term" ]] || exit 1',
        "trap - EXIT HUP INT TERM",
        "printf 'restored\\n'",
      ].join("\n"),
      { TMPDIR: tempRoot },
    );
    assert.equal(restoredCallerTraps.stdout, "restored\n",
      "snapshot cleanup must restore every caller-owned trap");

    for (const [signal, expectedCode] of [["HUP", 129], ["INT", 130], ["TERM", 143]]) {
      const signaledSnapshot = await runResult(
        baseState(),
        [
          "ship_signal_file_prepare || exit $?",
          'printf "%s\\n" "$SHIP_SIGNAL_FILE"',
          "ship_signal_cleanup_install || exit $?",
          `kill -${signal} "$$"`,
          "exit 99",
        ].join("\n"),
        { TMPDIR: tempRoot },
      );
      assert.equal(signaledSnapshot.code, expectedCode,
        `${signal} must retain its conventional non-success exit status`);
      assert.equal(existsSync(signaledSnapshot.stdout.trim()), false,
        `${signal} must remove the private signal snapshot`);
    }

    const readOnly = await runResult(
      baseState({ viewerPermission: "READ", prExists: false }),
      "jhw_pr_apply_new_pr_policy request",
    );
    assert.notEqual(readOnly.code, 0);
    assert.deepEqual(mutationCalls(readOnly.log), []);

    const disabledGeminiPolicy = await runResult(
      baseState(),
      "jhw_pr_gemini_code_assist_enabled",
    );
    assert.notEqual(disabledGeminiPolicy.code, 0,
      "code_review.disable=true must fail the explicit Enterprise enable predicate");
    await rm(geminiConfigPath);
    const missingGeminiConfig = await runResult(
      baseState(),
      "jhw_pr_gemini_code_assist_enabled",
    );
    assert.notEqual(missingGeminiConfig.code, 0,
      "a missing Gemini Code Assist config must fail closed");
    const linkedGeminiConfigTarget = join(tempRoot, "linked-gemini-config.yaml");
    await writeFile(linkedGeminiConfigTarget, enabledGeminiCodeAssistConfig);
    await symlink(linkedGeminiConfigTarget, geminiConfigPath);
    const linkedGeminiConfig = await runResult(
      baseState(),
      "jhw_pr_gemini_code_assist_enabled",
    );
    assert.notEqual(linkedGeminiConfig.code, 0,
      "a symlinked Gemini Code Assist config must fail closed");
    await rm(geminiConfigPath);
    const linkedGeminiConfigDir = join(tempRoot, "linked-gemini-config-dir");
    await mkdir(linkedGeminiConfigDir);
    await writeFile(join(linkedGeminiConfigDir, "config.yaml"), enabledGeminiCodeAssistConfig);
    await rm(dirname(geminiConfigPath), { recursive: true });
    await symlink(linkedGeminiConfigDir, dirname(geminiConfigPath));
    const linkedGeminiDirectory = await runResult(
      baseState(),
      "jhw_pr_gemini_code_assist_enabled",
    );
    assert.notEqual(linkedGeminiDirectory.code, 0,
      "a symlinked .gemini policy directory must fail closed");
    await rm(dirname(geminiConfigPath));
    await mkdir(dirname(geminiConfigPath));
    for (const [shape, config] of [
      ["missing disable", "code_review:\n  pull_request_opened:\n    code_review: false\n"],
      ["malformed disable", "code_review:\n  disable: later\n  pull_request_opened:\n    code_review: false\n"],
      ["duplicate disable", "code_review:\n  disable: false\n  disable: true\n  pull_request_opened:\n    code_review: false\n"],
      ["quoted duplicate disable", "code_review:\n  disable: false\n  \"disable\": true\n  pull_request_opened:\n    code_review: false\n"],
      ["YAML-escaped duplicate disable", "code_review:\n  disable: false\n  \"d\\x69sable\": true\n  pull_request_opened:\n    code_review: false\n"],
      ["NEL-separated hidden duplicate", "code_review:\n  disable: false\n  pull_request_opened:\n    code_review: false\n# comment\u0085code_review:\u0085  disable: true\n"],
      ["wrong-indented duplicate disable", "code_review:\n  disable: false\n    disable: true\n  pull_request_opened:\n    code_review: false\n"],
      ["automatic PR-open review", "code_review:\n  disable: false\n  pull_request_opened:\n    code_review: true\n"],
    ]) {
      await writeFile(geminiConfigPath, config);
      const rejectedConfig = await runResult(
        baseState(),
        "jhw_pr_gemini_code_assist_enabled",
      );
      assert.notEqual(rejectedConfig.code, 0, `${shape} must fail closed`);
    }
    await writeFile(geminiConfigPath, disabledGeminiCodeAssistConfig);
    const disabledApps = await run(
      baseState(),
      "jhw_pr_discover_app_reviewers",
    );
    assert.equal(disabledApps.stdout, "codex\n",
      "historical App canaries must not bypass the disabled policy");
    assert.equal(
      disabledApps.log.filter((args) => args.some((arg) => arg.includes("gemini-code-assist[bot]"))).length,
      0,
      "disabled discovery must stop before querying Gemini Code Assist canary surfaces",
    );
    await run(baseState(), "jhw_pr_repo_has_app_canary gemini-code-assist");

    const disabledPlan = await run(
      baseState(),
      [
        "jhw_pr_prepare_review_plan request",
        "printf 'available=%s\\neligible=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_ELIGIBLE_APPS\" \"$JHW_PR_UNAVAILABLE_APPS\"",
      ].join("\n"),
    );
    assert.match(disabledPlan.stdout, /^available=claude-code-review\.yml\ngemini-auto-review\.yml\neligible=/m,
      "disabling Gemini Code Assist must preserve the managed Gemini reviewer");
    assert.match(disabledPlan.stdout, /^eligible=codex$/m);
    assert.match(disabledPlan.stdout, /gemini-code-assist\tpolicy_disabled/);
    const disabledReviewerSelection = await run(
      baseState(),
      [
        "jhw_pr_prepare_review_plan request",
        'default_reviewers="$(jhw_pr_select_expected_reviewers)" || exit $?',
        'managed_reviewer="$(jhw_pr_select_expected_reviewers gemini)" || exit $?',
        'disabled_app="$(jhw_pr_select_expected_reviewers gemini-code-assist)" || exit $?',
        'legacy_disabled_app="$(jhw_pr_select_expected_reviewers gemini-assist)" || exit $?',
        "default_reviewers=\"${default_reviewers//$'\\n'/,}\"",
        "printf 'default=%s\\nmanaged=%s\\napp=%s\\nlegacy=%s\\n' \"$default_reviewers\" \"$managed_reviewer\" \"$disabled_app\" \"$legacy_disabled_app\"",
      ].join("\n"),
    );
    assert.equal(
      disabledReviewerSelection.stdout,
      "default=claude,gemini,codex\nmanaged=gemini\napp=\nlegacy=\n",
      "the executable expected set must preserve managed Gemini and exclude both App spellings",
    );

    for (const reviewer of ["gemini-code-assist", "gemini-assist"]) {
      const disabledRequest = await runResult(
        baseState(),
        `jhw_pr_request_app_review ${reviewer} ${currentHead}`,
      );
      assert.notEqual(disabledRequest.code, 0);
      assert.match(disabledRequest.stderr, /TRIGGER_FAILED: policy_disabled/);
      assert.deepEqual(disabledRequest.log.filter((args) => args[0] !== "git"), [],
        `${reviewer} must be blocked before every GitHub lookup or POST`);
    }

    await writeFile(geminiConfigPath, enabledGeminiCodeAssistConfig);
    await run(baseState(), "jhw_pr_gemini_code_assist_enabled");
    const enabledWithoutCanary = await run(
      baseState({
        appComments: [{
          actor: "chatgpt-codex-connector[bot]",
          body: "Codex review completed without blockers.",
          url: "https://github.com/example/repo/pull/88#issuecomment-3",
        }],
      }),
      [
        "jhw_pr_prepare_review_plan request",
        "printf '%s\\n' \"$JHW_PR_UNAVAILABLE_APPS\"",
      ].join("\n"),
    );
    assert.match(enabledWithoutCanary.stdout, /gemini-code-assist\tcanary_unavailable/);
    // A check that did not work must not read as "this App is not here".
    const uncheckedApps = await run(baseState({ failEndpoints: ["issues/comments?"] }), [
      "jhw_pr_prepare_review_plan request",
      "printf 'eligible=%s\\n%s\\n' \"$JHW_PR_ELIGIBLE_APPS\" \"$JHW_PR_UNAVAILABLE_APPS\"",
      "found=\"$(jhw_pr_discover_app_reviewers)\"; printf 'discover=%s found=%s\\n' \"$?\" \"$found\"",
      `jhw_pr_request_app_review gemini-code-assist ${currentHead} || true`,
    ].join("\n"));
    assert.equal(uncheckedApps.stdout,
      "eligible=\ncodex\tcanary_check_failed\ngemini-code-assist\tcanary_check_failed\ndiscover=1 found=\n");
    assert.match(uncheckedApps.stderr, /^codex: canary_check_failed\ngemini-code-assist: canary_check_failed$/m);
    assert.match(uncheckedApps.stderr, /TRIGGER_FAILED: canary_check_failed/);
    assert.equal(uncheckedApps.log.filter((args) => args.includes("POST")).length, 0);
    const absentApps = await run(baseState({ appComments: [], appPullComments: [], appRequestComments: [], appReviews: [], appPrReactions: [] }), [
      "jhw_pr_prepare_review_plan request",
      "printf '%s\\n' \"$JHW_PR_UNAVAILABLE_APPS\"",
      "found=\"$(jhw_pr_discover_app_reviewers)\"; printf 'discover=%s found=%s\\n' \"$?\" \"$found\"",
    ].join("\n"));
    assert.equal(absentApps.stdout, "codex\tcanary_unavailable\ngemini-code-assist\tcanary_unavailable\ndiscover=0 found=\n");
    assert.doesNotMatch(absentApps.stderr, /canary_check_failed/);
    const directEnabledWithoutCanary = await runResult(
      baseState({
        appComments: [{
          actor: "chatgpt-codex-connector[bot]",
          body: "Codex review completed without blockers.",
          url: "https://github.com/example/repo/pull/88#issuecomment-3",
        }],
        appPullComments: [],
        appRequestComments: [],
        appReviews: [],
        appPrReactions: [],
      }),
      `jhw_pr_request_app_review gemini-code-assist ${currentHead}`,
    );
    assert.notEqual(directEnabledWithoutCanary.code, 0,
      "the final mutation boundary must recheck the Enterprise canary");
    assert.match(directEnabledWithoutCanary.stderr, /TRIGGER_FAILED: canary_unavailable/);
    assert.equal(directEnabledWithoutCanary.log.filter((args) => args.includes("POST")).length, 0,
      "an enabled config without a valid App canary must never post /gemini review");
    const eligibleApps = await run(
      baseState(),
      "jhw_pr_discover_app_reviewers",
    );
    assert.equal(eligibleApps.stdout, "codex\ngemini-code-assist\n",
      "an explicit manual Enterprise opt-in plus canary must preserve the App path");
    const enabledLegacySelection = await run(
      baseState(),
      "jhw_pr_prepare_review_plan request\njhw_pr_select_expected_reviewers gemini-assist",
    );
    assert.equal(enabledLegacySelection.stdout, "gemini-code-assist\n",
      "the executable wait-set selector must normalize the legacy App alias");

    const appCommands = new Map([
      ["codex", "@codex review"],
      ["gemini-code-assist", "/gemini review"],
    ]);
    const bothApps = [...appCommands.keys()];
    const managedReviewers = ["claude", "gemini"];
    const previousReviewComments = bothApps.flatMap((reviewer, index) => {
      const attempt = appBudgetAttempt(index + 1, { reviewer, head: oldHead });
      return [attempt, appBudgetResult(attempt, index + 1)];
    });
    const appRequestCases = [
      ["default", "--review", undefined, bothApps, [...managedReviewers, ...bothApps]],
      ["wait only", "--review", "claude", bothApps, ["claude"]],
      ["Codex only", "--review --app-reviewers codex", undefined, ["codex"], [...managedReviewers, "codex"]],
      ["exclude Codex", "--review --app-reviewers=gemini-assist", undefined, ["gemini-code-assist"],
        [...managedReviewers, "gemini-code-assist"]],
      ["named workflow only", "--review --app-reviewers none", "claude", [], ["claude"]],
      ["skip", "--no-review --app-reviewers codex", undefined, [], []],
    ];
    for (const isNewPr of [true, false]) {
      const issueComments = isNewPr ? [] : previousReviewComments;
      for (const [name, args, waitFilter, apps, expectedReviewers] of appRequestCases) {
        const scenario = `${isNewPr ? "new PR" : "existing PR with a new commit"} / ${name}`;
        const result = await run(
          baseState({ prExists: !isNewPr, issueComments }),
          [
            'unset JHW_PR_REVIEWERS_FILTER',
            ...(waitFilter ? [`JHW_PR_REVIEWERS_FILTER=${waitFilter}`] : []),
            `mode="$(jhw_pr_review_mode_from_args ${args})" || exit $?`,
            `jhw_pr_app_review_authorization_from_args ${args} || exit $?`,
            'EFFECTIVE_REVIEW_POLICY="$mode"',
            isNewPr ? 'jhw_pr_apply_new_pr_policy "$mode" || exit $?'
              : 'jhw_pr_apply_existing_pr_policy "$mode" "$ROUND_HEAD" || exit $?',
            'ROUND_BASE_OID="$(gh pr view "$PR" --repo "$REPO_NWO" --json baseRefOid -q .baseRefOid)" || exit $?',
            'run_review_round || exit $?',
            "printf '%s' \"$ROUND_EXPECTED_REVIEWERS\"",
          ].join("\n"),
        );
        assert.equal(result.state.prHead, currentHead, scenario);
        const posted = result.state.issueComments.slice(issueComments.length);
        assert.deepEqual(posted.map(({ body }) => body.split("\n")[0]), apps.map((reviewer) => appCommands.get(reviewer)),
          `${scenario} must post only the selected App requests`);
        for (const [index, reviewer] of apps.entries()) {
          assert.ok(posted[index].body.includes(`<!-- jhw-pr:review-request reviewer=${reviewer} head=${currentHead} base=${currentBaseOid} -->`),
            `${scenario} must request ${reviewer} for the current GitHub snapshot`);
          assert.match(posted[index].body, /jhw-pr:app-review-attempt:v1/);
        }
        assert.equal(result.stdout, expectedReviewers.join("\n"), `${scenario} planned reviewers`);
        const ledgerReads = result.log.filter((args) =>
          isGh(args, "api", "repos/example/repo/issues/42/comments?per_page=100") &&
          hasOption(args, "--jq", '.[] | [.id, .user.login, .created_at, ((.body // "") | @base64)] | @tsv'));
        assert.equal(ledgerReads.length, apps.length, `${scenario} must check the budget only for selected Apps`);
      }
    }

    for (const args of [
      "--app-reviewers", "--app-reviewers=", "--app-reviewers codex,", "--app-reviewers claude",
      "--app-reviewers none,codex", "--app-reviewers gemini-assist,gemini-code-assist",
      "--app-reviewers codex --app-reviewers=none",
    ]) {
      const invalid = await runResult(baseState(), `jhw_pr_app_review_authorization_from_args ${args}`);
      assert.equal(invalid.code, 2, `App scope must reject ${args}`);
      assert.match(invalid.stderr, /--app-reviewers/);
    }

    const reviewSurfaceCanaries = await run(
      baseState({
        appComments: [],
        appPullComments: [{
          actor: "chatgpt-codex-connector[bot]",
          body: "[P2] Review comment delivered.",
          url: "https://github.com/example/repo/pull/88#discussion_r123",
        }],
        appReviews: [{
          actor: "gemini-code-assist",
          body: "Gemini review completed without blocking findings.",
          url: "https://github.com/example/repo/pull/88#pullrequestreview-456",
        }],
      }),
      "jhw_pr_discover_app_reviewers",
    );
    assert.equal(reviewSurfaceCanaries.stdout, "codex\ngemini-code-assist\n",
      "inline comments and PR reviews are valid same-repository App canary surfaces");

    const codexReviewOnlyCanary = await run(
      baseState({
        appComments: [],
        appReviews: [{
          actor: "chatgpt-codex-connector",
          body: "Codex review completed with suggestions.",
          url: "https://github.com/example/repo/pull/89#pullrequestreview-457",
        }],
      }),
      "jhw_pr_repo_has_app_canary codex",
    );
    assert.equal(codexReviewOnlyCanary.stdout.trim(), "chatgpt-codex-connector[bot]",
      "GraphQL Bot identities must normalize to the REST identity used by round polling");

    const cleanPrReactionCanary = await run(
      baseState({
        appComments: [],
        appPrReactions: [{
          actor: "chatgpt-codex-connector",
          content: "+1",
          url: "https://github.com/example/repo/pull/90",
        }],
      }),
      "jhw_pr_repo_has_app_canary codex",
    );
    assert.equal(cleanPrReactionCanary.stdout.trim(), "chatgpt-codex-connector[bot]",
      "a clean reaction on a recent PR is a normal Codex capability surface");

    const cleanReactionCanary = await run(
      baseState({
        appComments: [],
        appRequestComments: [{
          id: 7001,
          url: "https://github.com/example/repo/pull/88#issuecomment-7001",
          body: genericCodexBody,
        }],
        appCanaryReactions: {
          7001: [{ actor: "chatgpt-codex-connector[bot]", content: "+1" }],
        },
      }),
      "jhw_pr_repo_has_app_canary codex",
    );
    assert.equal(cleanReactionCanary.stdout.trim(), "chatgpt-codex-connector[bot]",
      "a clean reaction on a prior head-scoped request must prove Codex capability");

    const unscopedReactionCanary = await runResult(
      baseState({
        appComments: [],
        appRequestComments: [{
          id: 7002,
          url: "https://github.com/example/repo/pull/88#issuecomment-7002",
          body: "@codex review\n\n<!-- jhw-pr:review-request reviewer=codex -->",
        }],
        appCanaryReactions: {
          7002: [{ actor: "chatgpt-codex-connector[bot]", content: "+1" }],
        },
      }),
      "jhw_pr_repo_has_app_canary codex",
    );
    assert.notEqual(unscopedReactionCanary.code, 0,
      "a reaction without a valid head-scoped request marker cannot prove capability");

    const unbracketedCodex = await run(
      baseState({
        appComments: [{
          actor: "chatgpt-codex-connector",
          body: "Codex review completed without blockers.",
          url: "https://github.com/example/repo/pull/88#issuecomment-3",
        }],
        commentReactions: [{
          actor: "chatgpt-codex-connector",
          content: "+1",
          createdAt: requestCreatedAt,
        }],
      }),
      [
        "jhw_pr_prepare_review_plan request",
        `jhw_pr_request_eligible_apps ${currentHead} "$JHW_PR_ELIGIBLE_APPS"`,
        "ship_codex_signal_status",
        "printf 'eligible=%s\\nactor=%s\\nship=%s\\nstatus=%s\\n' \"$JHW_PR_ELIGIBLE_APPS\" \"$JHW_PR_CODEX_APP_ACTOR\" \"$SHIP_CODEX_LOGIN\" \"$SHIP_CODEX_REVIEW_STATUS\"",
      ].join("\n"),
    );
    assert.match(unbracketedCodex.stdout, /^eligible=codex$/m,
      "the unbracketed Codex App identity must be eligible when it is the unique canary actor");
    assert.match(unbracketedCodex.stdout, /^actor=chatgpt-codex-connector$/m);
    assert.match(unbracketedCodex.stdout, /^ship=chatgpt-codex-connector$/m,
      "the canary-proven actor must be propagated into current-round signal matching");
    assert.match(unbracketedCodex.stdout, /^status=CLEAN$/m);

    const wrongSpellingAfterPin = await run(
      baseState({
        appComments: [{
          actor: "chatgpt-codex-connector",
          body: "Codex review completed without blockers.",
          url: "https://github.com/example/repo/pull/88#issuecomment-3",
        }],
        commentReactions: [{
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: requestCreatedAt,
        }],
      }),
      [
        "jhw_pr_prepare_review_plan request",
        `jhw_pr_request_eligible_apps ${currentHead} "$JHW_PR_ELIGIBLE_APPS"`,
        "ship_codex_signal_status",
        "printf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      ].join("\n"),
    );
    assert.equal(wrongSpellingAfterPin.stdout.trim(), "PENDING",
      "a different accepted Codex spelling cannot replace the uniquely proven canary actor");

    const ambiguousCodexActors = await run(
      baseState({
        appComments: [
          {
            actor: "chatgpt-codex-connector",
            body: "Codex review completed.",
            url: "https://github.com/example/repo/pull/87#issuecomment-1",
          },
          {
            actor: "chatgpt-codex-connector[bot]",
            body: "Codex review completed.",
            url: "https://github.com/example/repo/pull/88#issuecomment-2",
          },
        ],
      }),
      "jhw_pr_prepare_review_plan request\nprintf 'eligible=%s\\nactor=%s\\n' \"$JHW_PR_ELIGIBLE_APPS\" \"$JHW_PR_CODEX_APP_ACTOR\"",
    );
    assert.doesNotMatch(ambiguousCodexActors.stdout, /^eligible=.*codex/m,
      "ambiguous Codex canary identities must not be guessed");
    assert.match(ambiguousCodexActors.stdout, /^actor=$/m);

    const failedCodexCanary = await run(
      baseState({
        appComments: [
          {
            actor: "chatgpt-codex-connector[bot]",
            body: "Connector failed to start the review.",
            url: "https://github.com/example/repo/pull/88#issuecomment-4",
          },
          {
            actor: "gemini-code-assist[bot]",
            body: "Gemini review completed.",
            url: "https://github.com/example/repo/pull/88#issuecomment-5",
          },
        ],
      }),
      "jhw_pr_prepare_review_plan request\nprintf '%s\\n' \"$JHW_PR_ELIGIBLE_APPS\"",
    );
    assert.equal(failedCodexCanary.stdout.trim(), "gemini-code-assist",
      "a canary comment reporting connector failure cannot prove Codex capability");

    const failedGeminiCanary = await run(
      baseState({
        appComments: [
          {
            actor: "chatgpt-codex-connector[bot]",
            body: "Codex review completed without blockers.",
            url: "https://github.com/example/repo/pull/88#issuecomment-4",
          },
          {
            actor: "gemini-code-assist[bot]",
            body: "Unable to review because usage limits were reached.",
            url: "https://github.com/example/repo/pull/88#issuecomment-5",
          },
        ],
      }),
      "jhw_pr_prepare_review_plan request\nprintf '%s\\n' \"$JHW_PR_ELIGIBLE_APPS\"",
    );
    assert.equal(failedGeminiCanary.stdout.trim(), "codex",
      "a Gemini canary reporting review failure cannot prove App capability");

    for (const body of ["Quota exceeded.", "Provider unavailable."]) {
      const failedCodexRuntimeCanary = await run(
        baseState({
          appComments: [
            {
              actor: "chatgpt-codex-connector[bot]",
              body,
              url: "https://github.com/example/repo/pull/88#issuecomment-6",
            },
            {
              actor: "gemini-code-assist[bot]",
              body: "Gemini review completed.",
              url: "https://github.com/example/repo/pull/88#issuecomment-7",
            },
          ],
        }),
        "jhw_pr_prepare_review_plan request\nprintf '%s\\n' \"$JHW_PR_ELIGIBLE_APPS\"",
      );
      assert.equal(failedCodexRuntimeCanary.stdout.trim(), "gemini-code-assist",
        `a Codex canary reporting runtime failure cannot prove App capability: ${body}`);
    }

    const quotaReviewFeedbackCanary = await run(
      baseState({
        appComments: [{
          actor: "chatgpt-codex-connector[bot]",
          body: "Review completed. Add a test for behavior when provider quota is exceeded.",
          url: "https://github.com/example/repo/pull/88#issuecomment-8",
        }],
      }),
      "jhw_pr_repo_has_app_canary codex",
    );
    assert.equal(quotaReviewFeedbackCanary.stdout.trim(), "chatgpt-codex-connector[bot]",
      "review feedback about quota behavior must remain valid App capability evidence");

    for (const body of [
      "Add coverage for usage limit handling.",
      "Create an environment-variable regression test.",
    ]) {
      const runtimeRequirementCanary = await run(
        baseState({
          appComments: [{
            actor: "chatgpt-codex-connector[bot]",
            body,
            url: "https://github.com/example/repo/pull/88#issuecomment-9",
          }],
        }),
        "jhw_pr_repo_has_app_canary codex",
      );
      assert.equal(runtimeRequirementCanary.stdout.trim(), "chatgpt-codex-connector[bot]",
        `review feedback about runtime setup (${body}) must remain valid App capability evidence`);
    }

    const environmentFailureCanary = await runResult(
      baseState({
        appComments: [{
          actor: "chatgpt-codex-connector[bot]",
          body: "Codex could not create an environment for this review.",
          url: "https://github.com/example/repo/pull/88#issuecomment-10",
        }],
      }),
      "jhw_pr_repo_has_app_canary codex",
    );
    assert.equal(environmentFailureCanary.code, 3);
    assert.equal(environmentFailureCanary.stdout.trim(), "",
      "an App response that could not create its review environment must not prove capability");

    const noEligibleApps = await run(
      baseState({ appComments: [] }),
      [
        "apps=\"$(jhw_pr_discover_app_reviewers)\"",
        `jhw_pr_request_eligible_apps ${currentHead} "$apps"`,
      ].join("\n"),
    );
    assert.equal(noEligibleApps.log.filter((args) => args.includes("POST")).length, 0,
      "an App without same-repository capability evidence must not be mentioned");

    const aggregateAppCoordinates = await run(
      baseState({
        commentReactions: [{
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: requestCreatedAt,
        }],
      }),
      [
        "apps=$'codex\\ngemini-code-assist'",
        `jhw_pr_request_eligible_apps ${currentHead} "$apps"`,
        "ship_codex_signal_status",
        "printf 'generic=%s\\n' \"$JHW_PR_APP_REQUEST_COMMENT_ID\"",
        "printf 'codex=%s,%s,%s,%s,%s\\n' \"$SHIP_CODEX_REQUEST_COMMENT_ID\" \"$SHIP_CODEX_REQUESTED_AT\" \"$SHIP_CODEX_TARGET_HEAD\" \"$SHIP_CODEX_TARGET_BASE_OID\" \"$SHIP_CODEX_REVIEW_STATUS\"",
        "printf 'records=%s\\n' \"$JHW_PR_APP_REQUEST_RESULTS\"",
      ].join("\n"),
    );
    assert.match(aggregateAppCoordinates.stdout, /generic=9003/,
      "the generic App result may point at the last requested reviewer");
    assert.match(
      aggregateAppCoordinates.stdout,
      new RegExp(`codex=9002,${requestCreatedAt},${currentHead},${currentBaseOid},CLEAN`),
      "Codex polling must retain its own coordinates after Gemini overwrites the generic result",
    );
    assert.match(
      aggregateAppCoordinates.stdout,
      new RegExp(`records=codex\\tSTARTED\\t-\\t9002\\t${requestCreatedAt}\\ttrue\\t${currentHead}\\t${currentBaseOid}`),
      "the aggregate must preserve every App request's polling coordinates",
    );
    assert.match(
      aggregateAppCoordinates.stdout,
      new RegExp(`gemini-code-assist\\tSTARTED\\t-\\t9003\\t${requestCreatedAt}\\ttrue\\t${currentHead}\\t${currentBaseOid}`),
    );
    assert.match(aggregateAppCoordinates.roundState, /request_comment_id=9002/,
      "the durable Codex round state must be written before another App request runs");
    assert.match(aggregateAppCoordinates.roundState, new RegExp(`target_base_oid=${currentBaseOid}`));
  });

  section("PR creation, labels and base drift", async () => {
    await writeFile(geminiConfigPath, enabledGeminiCodeAssistConfig);
    await writeFile(
      join(fixtureWorkflowDir, "claude-code-review.yml"),
      "on:\n  workflow_dispatch:\n    inputs:\n      pr_number:\n",
    );
    const dispatchlessSameHead = await runResult(
      baseState({
        prLabels: ["review:request"],
        prHead: currentHead,
        remoteBranchHead: currentHead,
      }),
      [
        `jhw_pr_apply_existing_pr_policy request ${currentHead} || exit $?`,
        "printf 'event=%s\\n' \"$JHW_PR_WORKFLOW_TRIGGER_EVENT\"",
      ].join("\n"),
    );
    await writeFile(join(fixtureWorkflowDir, "claude-code-review.yml"), dispatchContract);
    assert.equal(dispatchlessSameHead.code, 0,
      "an unchanged request round must not depend on the force_review dispatch contract");
    assert.match(dispatchlessSameHead.stdout, /^event=pull_request$/m);
    assert.equal(dispatchlessSameHead.log.filter(isWorkflowDispatch).length, 0);

    await writeFile(fixtureConfigPath, enabledReviewConfig.replace(
      "  claude-code-review:\n    enabled: true",
      "  claude-code-review:\n    enabled: false",
    ));
    const disabledByConfig = await run(
      baseState(),
      [
        "jhw_pr_prepare_review_plan request",
        "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
      ].join("\n"),
    );
    await writeFile(fixtureConfigPath, enabledReviewConfig);
    assert.doesNotMatch(
      disabledByConfig.stdout.slice(0, disabledByConfig.stdout.indexOf("unavailable=")),
      /claude-code-review\.yml/,
    );
    assert.match(disabledByConfig.stdout, /claude-code-review\.yml\tworkflow_config_disabled/);

    const missingRemoteAutoEvent = await run(
      baseState({
        remoteWorkflowContents: {
          "claude-code-review.yml": dispatchContract,
          "gemini-auto-review.yml": fullReviewWorkflowContract,
        },
      }),
      [
        "jhw_pr_prepare_review_plan auto",
        "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
      ].join("\n"),
    );
    const autoAvailable = missingRemoteAutoEvent.stdout.slice(
      0,
      missingRemoteAutoEvent.stdout.indexOf("unavailable="),
    );
    assert.doesNotMatch(autoAvailable, /claude-code-review\.yml/,
      "an auto workflow without a default-branch pull_request contract cannot be available");
    assert.match(
      missingRemoteAutoEvent.stdout,
      /claude-code-review\.yml\tworkflow_event_contract_unsupported/,
    );

    const incompleteRemoteAutoActions = await run(
      baseState({
        remoteWorkflowContents: {
          "claude-code-review.yml": fullReviewWorkflowContract.replace(
            "types: [opened, synchronize, ready_for_review, labeled]",
            "types: [opened]",
          ),
          "gemini-auto-review.yml": fullReviewWorkflowContract,
        },
      }),
      [
        "jhw_pr_prepare_review_plan auto",
        "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
      ].join("\n"),
    );
    assert.match(
      incompleteRemoteAutoActions.stdout,
      /claude-code-review\.yml\tworkflow_event_contract_unsupported/,
      "auto workflows must cover opened, synchronize, and ready_for_review",
    );

    const implicitPullRequestContracts = [
      ["scalar", "name: Review\n\non: pull_request\n"],
      ["flow list", "name: Review\n\non: [pull_request]\n"],
      ["empty block", "name: Review\n\non:\n  pull_request:\n"],
      ["empty map", "name: Review\n\non:\n  pull_request: {}\n"],
    ];
    for (const [shape, content] of implicitPullRequestContracts) {
      const implicitContract = await run(
        baseState({
          remoteWorkflowContents: {
            "claude-code-review.yml": content,
            "gemini-auto-review.yml": fullReviewWorkflowContract,
          },
        }),
        [
          "jhw_pr_prepare_review_plan auto",
          "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
        ].join("\n"),
      );
      assert.match(
        implicitContract.stdout,
        /claude-code-review\.yml\tworkflow_event_contract_unsupported/,
        `${shape} pull_request uses GitHub default activities and cannot prove ready_for_review`,
      );
    }

    for (const quote of ['"', "'"]) {
      const duplicateOnContract = await run(
        baseState({
          remoteWorkflowContents: {
            "claude-code-review.yml": `${fullReviewWorkflowContract}${quote}on${quote}: push\n`,
            "gemini-auto-review.yml": fullReviewWorkflowContract,
          },
        }),
        [
          "jhw_pr_prepare_review_plan auto",
          "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
        ].join("\n"),
      );
      assert.match(
        duplicateOnContract.stdout,
        /claude-code-review\.yml\tworkflow_event_contract_unsupported/,
        `${quote}on${quote} must not bypass duplicate top-level event detection`,
      );
    }

    const workflowMetadataDrift = [
      ["name", { name: "Renamed Review" }],
      ["path", { path: ".github/workflows/renamed-review.yml" }],
    ];
    for (const [field, metadata] of workflowMetadataDrift) {
      const mismatchedWorkflow = await run(
        baseState({
          workflowMetadata: { "claude-code-review.yml": metadata },
        }),
        [
          "jhw_pr_prepare_review_plan request",
          "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
        ].join("\n"),
      );
      assert.match(
        mismatchedWorkflow.stdout,
        /claude-code-review\.yml\tworkflow_identity_mismatch/,
        `remote workflow ${field} drift must fail before review-policy mutation`,
      );
    }

    const notRunBodyPath = join(tempRoot, "pr-body-not-run.md");
    await writeFile(
      notRunBodyPath,
      validPrBody.replace("- `npm test` → passed.", "Not run: documentation-only fixture with no executable behavior."),
      { mode: 0o600 },
    );
    await chmod(notRunBodyPath, 0o600);
    const validBodies = await run(
      baseState(),
      [
        `jhw_pr_validate_change_evidence_snapshot ${JSON.stringify(validPrBodyPath)}`,
        `jhw_pr_validate_change_evidence_snapshot ${JSON.stringify(notRunBodyPath)}`,
        "printf 'valid\\n'",
      ].join("\n"),
    );
    assert.equal(validBodies.stdout, "valid\n",
      "list validation and a whole-field Not run reason must both be accepted offline");

    const invalidBodies = [
      ["wrong version", validPrBody.replace("\nv1\n", "\nv2\n")],
      ["wrong heading order", validPrBody.replace("### Summary", "### Changes").replace("### Changes\n-", "### Summary\n-")],
      ["extra contract heading", validPrBody.replace("### Related issue", "### Notes\nExtra.\n\n### Related issue")],
      ["changes without a list", validPrBody.replace("- Validate PR evidence before publishing it.", "Validate PR evidence before publishing it.")],
      ["validation without a list or sentinel", validPrBody.replace("- `npm test` → passed.", "Tests passed.")],
      ["pull request URL only", validPrBody.replace("Closes #165", "https://github.com/example/repo/pull/165")],
      ["PR-labelled number", validPrBody.replace("Closes #165", "PR: #165")],
      ["fenced issue reference", validPrBody.replace("Closes #165", "```text\n#165\n```")],
      ["fenced changes list", validPrBody.replace("- Validate PR evidence before publishing it.", "```text\n- hidden change\n```")],
      ["raw HTML evidence", validPrBody.replace("Deliver contract-backed PR creation.", "<strong>Delivered</strong>")],
    ];
    for (const [name, body] of invalidBodies) {
      const path = join(tempRoot, `invalid-${name.replaceAll(" ", "-")}.md`);
      await writeFile(path, body, { mode: 0o600 });
      await chmod(path, 0o600);
      const invalid = await runResult(
        baseState(),
        `jhw_pr_validate_change_evidence_snapshot ${JSON.stringify(path)}`,
      );
      assert.equal(invalid.code, 1, name);
    }

    const publicBodyPath = join(tempRoot, "public-pr-body.md");
    await writeFile(publicBodyPath, validPrBody, { mode: 0o644 });
    await chmod(publicBodyPath, 0o644);
    const publicBody = await runResult(
      baseState(),
      `jhw_pr_snapshot_new_pr_body ${JSON.stringify(publicBodyPath)}`,
    );
    assert.equal(publicBody.code, 2, "a non-private PR body file must fail closed");

    const snapshotFiles = async () => (await readdir(tempRoot))
      .filter((name) => name.startsWith("jhw-pr-body.")).sort();
    const fifoBodyPath = join(tempRoot, "fifo-pr-body");
    await execFileAsync("mkfifo", [fifoBodyPath]);
    await chmod(fifoBodyPath, 0o600);
    const beforeFifo = await snapshotFiles();
    const fifoBody = await runResult(
      baseState({ prExists: false }),
      `timeout --kill-after=1 3 bash -c ${JSON.stringify(
        `source ${JSON.stringify(contractPath)}; jhw_pr_apply_new_pr_policy request`,
      )}`,
      { JHW_PR_BODY_FILE: fifoBodyPath, TMPDIR: tempRoot },
    );
    assert.equal(fifoBody.code, 2, "a FIFO body must fail promptly instead of waiting for a writer");
    assert.deepEqual(fifoBody.log, [], "a FIFO body must fail before GitHub operations");
    assert.deepEqual(await snapshotFiles(), beforeFifo,
      "a rejected FIFO body must not leave a temporary snapshot");

    const oversizedBodyPath = join(tempRoot, "oversized-pr-body.md");
    await writeFile(oversizedBodyPath, Buffer.alloc(65537, "x"), { mode: 0o600 });
    await chmod(oversizedBodyPath, 0o600);
    const beforeOversized = await snapshotFiles();
    const oversizedBody = await runResult(
      baseState({ prExists: false }),
      "jhw_pr_apply_new_pr_policy request",
      { JHW_PR_BODY_FILE: oversizedBodyPath, TMPDIR: tempRoot },
    );
    assert.equal(oversizedBody.code, 2, "a body above 64 KiB must fail before copying or validation");
    assert.deepEqual(oversizedBody.log, [], "an oversized body must fail before GitHub operations");
    assert.deepEqual(await snapshotFiles(), beforeOversized,
      "a rejected oversized body must not leave a temporary snapshot");

    for (const [signal, expectedCode] of [["HUP", 129], ["TERM", 143]]) {
      const snapshotMarker = join(tempRoot, `interrupted-pr-body-${signal}.path`);
      const beforeSignal = await snapshotFiles();
      const interruptedPr = await runResult(
        baseState({ prExists: false }),
        [
          "jhw_pr_apply_new_pr_policy_with_snapshot() {",
          '  printf "%s\\n" "$2" > "$JHW_TEST_SNAPSHOT_MARKER"',
          `  kill -${signal} "$$"`,
          "}",
          "jhw_pr_apply_new_pr_policy request",
        ].join("\n"),
        { JHW_TEST_SNAPSHOT_MARKER: snapshotMarker, TMPDIR: tempRoot },
      );
      assert.equal(interruptedPr.code, expectedCode,
        `${signal} must retain its conventional non-success exit status`);
      assert.equal(existsSync((await readFile(snapshotMarker, "utf8")).trim()), false,
        `${signal} must remove the private PR body snapshot`);
      assert.deepEqual(await snapshotFiles(), beforeSignal,
        `${signal} must not leave another PR body snapshot`);
    }

    const exitedSnapshotMarker = join(tempRoot, "exited-pr-body.path");
    const callerBodyExitMarker = join(tempRoot, "pr-body-caller-exit.status");
    const exitedPr = await runResult(
      baseState({ prExists: false }),
      [
        'trap \'printf "%s\\n" "$?" > "$JHW_TEST_EXIT_MARKER"\' EXIT',
        "jhw_pr_apply_new_pr_policy_with_snapshot() {",
        '  printf "%s\\n" "$2" > "$JHW_TEST_SNAPSHOT_MARKER"',
        "  exit 7",
        "}",
        "jhw_pr_apply_new_pr_policy request",
      ].join("\n"),
      { JHW_TEST_SNAPSHOT_MARKER: exitedSnapshotMarker, JHW_TEST_EXIT_MARKER: callerBodyExitMarker,
        TMPDIR: tempRoot },
    );
    assert.equal(exitedPr.code, 7);
    assert.equal(existsSync((await readFile(exitedSnapshotMarker, "utf8")).trim()), false,
      "an EXIT during PR publication must remove the private body snapshot");
    assert.equal(await readFile(callerBodyExitMarker, "utf8"), "7\n",
      "PR body cleanup must preserve the caller EXIT trap and exit status");

    const restoredBodyTraps = await run(
      baseState({ prExists: false }),
      [
        "trap ':' EXIT",
        "trap ':' HUP",
        "trap ':' INT",
        "trap ':' TERM",
        'before_exit="$(trap -p EXIT)"',
        'before_hup="$(trap -p HUP)"',
        'before_int="$(trap -p INT)"',
        'before_term="$(trap -p TERM)"',
        "jhw_pr_apply_new_pr_policy_with_snapshot() { :; }",
        "jhw_pr_apply_new_pr_policy request || exit $?",
        '[[ "$(trap -p EXIT)" == "$before_exit" ]] || exit 1',
        '[[ "$(trap -p HUP)" == "$before_hup" ]] || exit 1',
        '[[ "$(trap -p INT)" == "$before_int" ]] || exit 1',
        '[[ "$(trap -p TERM)" == "$before_term" ]] || exit 1',
        "trap - EXIT HUP INT TERM",
        "printf 'restored\\n'",
      ].join("\n"),
      { TMPDIR: tempRoot },
    );
    assert.equal(restoredBodyTraps.stdout, "restored\n",
      "normal PR body cleanup must restore caller-owned traps");

    const validatorFiles = async () => (await readdir(tempRoot))
      .filter((name) => name.startsWith("jhw-change-evidence-validator.")).sort();
    for (const [phase, signal, expectedCode] of [
      ["view", "HUP", 129],
      ["validator", "TERM", 143],
    ]) {
      const beforeBodyFiles = await snapshotFiles();
      const beforeValidatorFiles = await validatorFiles();
      const interruptedExistingPr = await runResult(
        baseState(),
        [
          "gh() {",
          '  if [[ "$1:$2" == pr:view ]]; then',
          '    [[ "$JHW_TEST_INTERRUPT_PHASE" != view ]] || kill -HUP "$$"',
          '    cat -- "$JHW_PR_BODY_FILE"',
          "    return",
          "  fi",
          '  if [[ "$1" == api ]]; then kill -TERM "$$"; fi',
          '  command gh "$@"',
          "}",
          "jhw_pr_validate_existing_pr_body 42",
        ].join("\n"),
        { JHW_TEST_INTERRUPT_PHASE: phase, TMPDIR: tempRoot },
      );
      assert.equal(interruptedExistingPr.code, expectedCode,
        `${signal} during existing-PR ${phase} must preserve its exit status`);
      assert.deepEqual(await snapshotFiles(), beforeBodyFiles,
        `${signal} during existing-PR ${phase} must remove the private body file`);
      assert.deepEqual(await validatorFiles(), beforeValidatorFiles,
        `${signal} during existing-PR ${phase} must remove the validator file`);
    }

    const failedValidatorFetch = await runResult(
      baseState({ failValidatorFetch: true }),
      `jhw_pr_validate_change_evidence_snapshot ${JSON.stringify(validPrBodyPath)}`,
    );
    assert.equal(failedValidatorFetch.code, 1,
      "the PR evidence gate must fail closed when the pinned validator cannot be fetched");
    const validatorFetches = validBodies.log.filter((args) =>
      args[0] === "api" && args.includes(validatorEndpoint));
    assert.equal(validatorFetches.length, 2);
    assert.deepEqual(validatorFetches[0], [
      "api", "-H", "Accept: application/vnd.github.raw+json", validatorEndpoint,
    ], "the validator must be fetched from the exact pinned SHA endpoint with raw media type");

    const newPr = await run(
      baseState({
        repoLabels: [],
        prLabels: ["review:skip"],
        prExists: false,
        prNumber: 731,
        prUrl: "https://github.com/example/repo/pull/731",
      }),
      [
        "jhw_pr_apply_new_pr_policy request || exit $?",
        "printf 'event=%s\\n' \"$JHW_PR_WORKFLOW_TRIGGER_EVENT\"",
      ].join("\n"),
    );
    const requestLabelCreate = (args) => isGh(args, "label", "create") && args[2] === "review:request";
    const skipLabelCreate = (args) => isGh(args, "label", "create") && args[2] === "review:skip";
    const createDraft = (args) => isGh(args, "pr", "create") && args.includes("--draft");
    const numberLookup = (args) => isGh(args, "pr", "view") && hasOption(args, "--jq", ".number");
    const removeSkip = (args) => isGh(args, "pr", "edit") && hasOption(args, "--remove-label", "review:skip");
    const addRequest = (args) => isGh(args, "pr", "edit") && hasOption(args, "--add-label", "review:request");
    const removeRequestLabel = (args) => isGh(args, "pr", "edit") && hasOption(args, "--remove-label", "review:request");
    const ready = (args) => isGh(args, "pr", "ready");
    requireBefore(newPr.log, requestLabelCreate, isGitPush, "request label definition must precede push");
    requireBefore(newPr.log, skipLabelCreate, isGitPush, "skip label definition must precede push");
    requireBefore(newPr.log, isWorkflowFloorLookup, isGitPush,
      "workflow run floors must be captured before the new-branch push event");
    requireBefore(newPr.log, isGitPush, createDraft, "new PR push must precede draft creation");
    assert.equal(newPr.log.some((args) => createDraft(args) &&
      hasOption(args, "--title", "Deliver contract-backed PR creation") &&
      args.includes("--body-file") && args[args.indexOf("--body-file") + 1] !== validPrBodyPath &&
      !args.includes("--fill")), true,
      "new PR creation must pass the preflighted explicit title and private body file");
    assert.equal(newPr.state.prBody, validPrBody,
      "the fake GitHub boundary must receive the validated body bytes");
    assert.equal(newPr.state.receivedBodyMode, 0o600,
      "the validated snapshot passed to GitHub must remain private");
    assert.equal(existsSync(newPr.state.receivedBodyFile), false,
      "the validated body snapshot must be cleaned after PR creation");
    assert.equal(newPr.log.filter(createDraft).length, 1,
      "resolving the new PR must not create a duplicate");
    const createdPrLookups = newPr.log.filter(numberLookup);
    assert.equal(createdPrLookups.length, 1);
    assert.equal(createdPrLookups[0][2], newPr.state.prUrl,
      "the number lookup must select the URL returned by gh pr create, not a stale PR variable");
    requireBefore(newPr.log, createDraft, numberLookup, "draft creation must precede number lookup");
    requireBefore(newPr.log, numberLookup, removeSkip, "number lookup must precede policy reconciliation");
    assert.equal(newPr.log.filter(ready)[0]?.[2], "731",
      "the ready transition must target the newly resolved PR number");
    requireBefore(newPr.log, createDraft, removeSkip, "draft creation must precede policy reconciliation");
    requireBefore(newPr.log, removeSkip, addRequest, "opposite label must be removed before request label is added");
    requireBefore(newPr.log, addRequest, ready, "verified request policy must precede ready transition");
    requireBefore(newPr.log, isWorkflowFloorLookup, ready,
      "workflow run floors must be captured before the ready_for_review event");
    assert.deepEqual(newPr.state.prLabels, ["review:request"]);
    assert.equal(newPr.state.prHead, currentHead);
    assert.equal(newPr.state.prDraft, false);
    assert.match(newPr.stdout, /^event=pull_request$/m,
      "a new request-mode PR must consume its ready_for_review event run");
    assert.equal(newPr.log.filter(isWorkflowDispatch).length, 0,
      "a new request-mode PR must not launch duplicate same-head dispatch runs");

    const invalidNewPrPath = join(tempRoot, "invalid-new-pr.md");
    await writeFile(invalidNewPrPath, validPrBody.replace("Closes #165", "https://github.com/example/repo/pull/165"),
      { mode: 0o600 });
    await chmod(invalidNewPrPath, 0o600);
    const invalidNewPr = await runResult(
      baseState({ prExists: false }),
      "jhw_pr_apply_new_pr_policy request",
      { JHW_PR_BODY_FILE: invalidNewPrPath },
    );
    assert.equal(invalidNewPr.code, 1);
    assert.equal(invalidNewPr.log.some(isGitPush), false,
      "invalid PR evidence must stop before push");
    assert.equal(invalidNewPr.log.some((args) => isGh(args, "label", "create") || createDraft(args)), false,
      "invalid PR evidence must stop before GitHub mutation");

    const mutableBodyPath = join(tempRoot, "mutable-pr-body.md");
    await writeFile(mutableBodyPath, validPrBody, { mode: 0o600 });
    await chmod(mutableBodyPath, 0o600);
    const mutationSafePr = await run(
      baseState({
        prExists: false,
        prNumber: 732,
        prUrl: "https://github.com/example/repo/pull/732",
        mutateBodyOnPush: true,
        mutatedBody: "attacker-controlled body\n",
      }),
      "jhw_pr_apply_new_pr_policy request",
      { JHW_PR_BODY_FILE: mutableBodyPath },
    );
    assert.equal(await readFile(mutableBodyPath, "utf8"), "attacker-controlled body\n",
      "the adversarial fixture must mutate the caller-owned body after validation");
    assert.equal(mutationSafePr.state.prBody, validPrBody,
      "gh pr create must consume the validated snapshot rather than the mutated caller file");
    assert.notEqual(mutationSafePr.state.receivedBodyFile, mutableBodyPath);
    assert.equal(existsSync(mutationSafePr.state.receivedBodyFile), false,
      "the TOCTOU-safe snapshot must be cleaned after use");

    const invalidExistingPr = await runResult(
      baseState({ prBody: "legacy body" }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(invalidExistingPr.code, 1);
    assert.match(invalidExistingPr.stderr, /legacy or invalid/);
    assert.equal(invalidExistingPr.log.some(isGitPush), false,
      "an invalid existing PR body must stop before push");
    assert.equal(invalidExistingPr.log.some((args) => isGh(args, "pr", "edit")), false,
      "an invalid existing PR body must stop before policy mutation");

    for (const [name, overrides, expectedLookups] of [
      ["creation failure", { failPrCreate: true }, 0],
      ["number lookup failure", { failPrNumberLookup: true }, 1],
    ]) {
      const failedNewPr = await runResult(
        baseState({ prExists: false, ...overrides }),
        "jhw_pr_apply_new_pr_policy skip",
      );
      assert.equal(failedNewPr.code, 1, name);
      assert.equal(failedNewPr.log.filter(createDraft).length, 1,
        `${name} must not retry PR creation`);
      assert.equal(failedNewPr.log.filter(numberLookup).length, expectedLookups, name);
      assert.equal(failedNewPr.log.some((args) => isGh(args, "pr", "edit") || ready(args)), false,
        `${name} must stop before policy reconciliation or ready`);
      assert.equal(failedNewPr.state.prExists, expectedLookups === 1, name);
      if (failedNewPr.state.prExists) {
        assert.equal(failedNewPr.state.prDraft, true,
          "a number lookup failure must leave the created PR in draft");
      }
    }

    const newPrRequestWithoutDispatchContract = await run(
      baseState({
        prExists: false,
        remoteWorkflowContents: {
          "claude-code-review.yml": pullRequestOnlyWorkflowContract,
          "gemini-auto-review.yml": pullRequestOnlyWorkflowContract,
        },
      }),
      [
        "jhw_pr_apply_new_pr_policy request",
        "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
      ].join("\n"),
    );
    assert.match(newPrRequestWithoutDispatchContract.stdout, /claude-code-review\.yml/,
      "a mutating request round must preflight the pull_request event contract");
    assert.doesNotMatch(newPrRequestWithoutDispatchContract.stdout,
      /workflow_event_contract_unsupported/);

    const newPrFloor = await run(
      baseState({
        prExists: false,
        runs: [{
          id: 9400,
          attempt: 1,
          name: "Claude Code Review",
          head: currentHead,
          createdAt: roundStartedAt,
          status: "completed",
          conclusion: "success",
          event: "workflow_dispatch",
        }],
        runOnPush: {
          id: 9401,
          attempt: 1,
          name: "Claude Code Review",
          head: currentHead,
          createdAt: roundStartedAt,
          status: "queued",
          conclusion: "null",
          event: "push",
        },
      }),
      [
        "jhw_pr_apply_new_pr_policy auto",
        "printf 'floors=%s\\n' \"$JHW_PR_WORKFLOW_RUN_FLOORS\"",
      ].join("\n"),
    );
    assert.match(newPrFloor.stdout, /Claude Code Review\t9400/,
      "a workflow launched by push must stay above the pre-mutation run floor");
    assert.doesNotMatch(newPrFloor.stdout, /Claude Code Review\t9401/);

    const newPrWithBase = await run(
      baseState({ prExists: false }),
      "jhw_pr_apply_new_pr_policy auto",
      { JHW_PR_BASE: "release/v2" },
    );
    assert.equal(newPrWithBase.state.prBase, "release/v2",
      "new PR creation must retain the explicitly requested base");
    assert.equal(newPrWithBase.log.some((args) =>
      isGh(args, "pr", "create") && hasOption(args, "--base", "release/v2")), true);

    const invalidBase = await runResult(
      baseState({ repoLabels: [], prExists: false }),
      "jhw_pr_apply_new_pr_policy auto",
      { JHW_PR_BASE: "../release" },
    );
    assert.notEqual(invalidBase.code, 0);
    assert.deepEqual(mutationCalls(invalidBase.log), [],
      "an invalid base must fail before labels, push, or PR creation");

    const existingPr = await run(
      baseState({ prLabels: ["review:request"] }),
      `jhw_pr_apply_existing_pr_policy skip ${currentHead}`,
    );
    const removeRequest = (args) => isGh(args, "pr", "edit") && hasOption(args, "--remove-label", "review:request");
    const addSkip = (args) => isGh(args, "pr", "edit") && hasOption(args, "--add-label", "review:skip");
    requireBefore(existingPr.log, removeRequest, addSkip, "request label must be removed before skip is added");
    requireBefore(existingPr.log, addSkip, isGitPush, "skip policy must be applied before synchronize push");
    assert.deepEqual(existingPr.state.prLabels, ["review:skip"]);
    assert.equal(existingPr.state.prHead, currentHead);

    // #440: a Task that continues an open PR has a branch name of its own. The helper must still move the PR, and only
    // after the labels and the run floor, so that the push starts no review that the mode excludes.
    for (const [mode, before, after] of [
      ["skip", ["review:request"], ["review:skip"]],
      ["request", ["review:skip"], ["review:request"]],
      ["auto", ["review:skip"], []],
    ]) {
      const followUp = await run(
        baseState({ prLabels: before, localBranch: "task/0123456789ab-follow-up" }),
        `jhw_pr_apply_existing_pr_policy ${mode} ${currentHead}`,
      );
      assert.equal(followUp.state.prHead, currentHead, `${mode}: the commit must reach the PR`);
      assert.deepEqual(followUp.state.pushedBranches, [followUp.state.prHeadRefName],
        `${mode}: the push must not make another remote branch`);
      assert.deepEqual(followUp.state.prLabels, after);
      assert.equal(followUp.log.filter(isGitPush).some((args) => args.some((arg) => /force|^\+/.test(arg))), false);
      requireBefore(followUp.log, (args) => isGh(args, "pr", "edit") && args.includes("--remove-label"), isGitPush,
        `${mode}: the old label must go before the push`);
      if (mode !== "skip") requireBefore(followUp.log, isWorkflowFloorLookup, isGitPush, `${mode}: the run floor must precede the push`);
    }
    // #443: no branch of origin may receive a fork's commits, whatever the local branch is called. The refusal comes
    // before the base, the labels and the draft state change, and it says what the user can do.
    const forkState = (overrides) => baseState({ isCrossRepository: true, prHeadRefName: "main", ...overrides });
    for (const mode of ["request", "skip", "auto"]) {
      for (const localBranch of ["main", "task/0123456789ab-follow-up"]) {
        const forkPr = await runResult(
          forkState({ localBranch, prBase: "release", prDraft: true, prLabels: ["review:request", "review:skip"] }),
          `jhw_pr_apply_existing_pr_policy ${mode} ${currentHead}`,
        );
        const label = `fork PR, ${mode}, local branch ${localBranch}`;
        assert.equal(forkPr.code, 1, label);
        assert.deepEqual(mutationCalls(forkPr.log), [], `${label}: nothing may change`);
        assert.match(forkPr.stderr, /from a fork[^\n]*origin[^\n]*run this again/, `${label}: the error must say what to do`);
      }
    }
    const movedForkPr = await runResult(
      forkState({ localBranch: "main", prHead: currentHead, prBase: "release", prHeadAfterBaseEdit: oldHead }),
      `jhw_pr_apply_existing_pr_policy skip ${currentHead}`,
    );
    assert.equal(movedForkPr.code, 1);
    assert.match(movedForkPr.stderr, /from a fork/);
    assert.equal(movedForkPr.log.filter(isGitPush).length, 0, "a fork PR that moves during the run must not be pushed either");
    const pushedForkPr = await run(
      forkState({ localBranch: "main", prHead: currentHead, prLabels: ["review:skip"] }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.deepEqual(pushedForkPr.state.prLabels, ["review:request"],
      "a fork PR that already has the commit must still get its review");
    assert.equal(pushedForkPr.log.filter(isGitPush).length, 0);
    // After the user's own push the head is unchanged, so auto mode with review.auto on needs --review for a ready PR.
    for (const prDraft of [false, true]) {
      const rerun = await runResult(
        forkState({ localBranch: "main", prHead: currentHead, prDraft }),
        `jhw_pr_apply_existing_pr_policy auto ${currentHead}`,
      );
      assert.equal(rerun.code, prDraft ? 0 : 1, `fork PR after the user's push, auto, draft ${prDraft}`);
      if (!prDraft) assert.match(rerun.stderr, /rerun with --review/);
    }
    const unknownHeadRef = await runResult(
      baseState({ failHeadRefLookup: true }),
      `jhw_pr_apply_existing_pr_policy skip ${currentHead}`,
    );
    assert.equal(unknownHeadRef.code, 1);
    assert.deepEqual(mutationCalls(unknownHeadRef.log), [], "an unknown PR branch must stop before labels and push");

    const existingReviewFloor = await run(
      baseState({ prLabels: ["review:skip"] }),
      [
        `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
        "printf 'event=%s\\n' \"$JHW_PR_WORKFLOW_TRIGGER_EVENT\"",
      ].join("\n"),
    );
    requireBefore(existingReviewFloor.log, isWorkflowFloorLookup, removeSkip,
      "workflow run floors must precede review-triggering label reconciliation");
    requireBefore(existingReviewFloor.log, isWorkflowFloorLookup, isGitPush,
      "workflow run floors must precede an existing-PR synchronize push");
    assert.match(existingReviewFloor.stdout, /^event=pull_request$/m,
      "a changed existing PR in request mode must consume its synchronize event run");
    assert.equal(existingReviewFloor.log.filter(isWorkflowDispatch).length, 0,
      "a changed request-mode PR must not launch duplicate same-head dispatch runs");

    const existingPrWithDifferentBase = await run(
      baseState({ prLabels: ["review:request"], prBase: "main" }),
      `jhw_pr_apply_existing_pr_policy skip ${currentHead}`,
      { JHW_PR_BASE: "release/v2" },
    );
    const editBase = (args) => isGh(args, "pr", "edit") && hasOption(args, "--base", "release/v2");
    requireBefore(existingPrWithDifferentBase.log, editBase, removeRequest,
      "an existing PR base must be reconciled before review-triggering label changes");
    requireBefore(existingPrWithDifferentBase.log, editBase, isGitPush,
      "an existing PR base must be reconciled before synchronize");
    assert.equal(existingPrWithDifferentBase.state.prBase, "release/v2",
      "--base must apply to an already-open PR");

    // #282 (35a): a base tip whose unmerged commits changed shared workflow files stops review rounds.
    const driftTip = "d".repeat(40);
    const isBaseTipLookup = (args) => args[0] === "git" && args[1] === "ls-remote" &&
      args[4] === "refs/heads/main";
    const isBaseFetch = (args) => args[0] === "git" && args[1] === "fetch" && args[5] === "refs/heads/main";
    const isBaseWorkflowDiff = (args) => args[0] === "git" && args[1] === "diff-tree" && args[3] === "--name-only";
    const driftState = (overrides = {}) => baseState({
      prLabels: ["review:skip"],
      baseTipOid: driftTip,
      baseMergeBase: currentBaseOid,
      baseChangedPaths: [".github/workflows/x.yml", "src/app.ts"],
      ...overrides,
    });
    for (const [name, state, command] of [
      ["existing request", driftState(), `jhw_pr_apply_existing_pr_policy request ${currentHead}`],
      ["existing auto=true", driftState(), `jhw_pr_apply_existing_pr_policy auto ${currentHead}`],
      ["new request", driftState({ prExists: false }), "jhw_pr_apply_new_pr_policy request"],
    ]) {
      const drifted = await runResult(state, command);
      assert.equal(drifted.code, 5, `${name}: base workflow drift must return its distinct status`);
      assert.deepEqual(mutationCalls(drifted.log), [],
        `${name}: base workflow drift must stop before label, base, push, ready, and PR mutations`);
      assert.match(drifted.stderr, /\.github\/workflows\/x\.yml/,
        `${name}: the drift report must name the changed workflow file`);
      assert.match(drifted.stderr, /rebase/, `${name}: the drift report must advise a rebase`);
      assert.equal(drifted.log.filter(isBaseTipLookup).length, 1, `${name}: one base tip lookup`);
    }

    const nonWorkflowDrift = await run(
      driftState({ baseChangedPaths: ["src/app.ts"] }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(nonWorkflowDrift.log.filter(isBaseWorkflowDiff).length, 1);
    assert.equal(nonWorkflowDrift.log.filter(isGitPush).length, 1,
      "a base that moved only non-workflow files must not block the review round");

    const containedTip = await run(
      driftState({ baseMergeBase: driftTip }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(containedTip.log.filter(isBaseWorkflowDiff).length, 0,
      "a head that already contains the base tip needs no workflow diff");
    requireBefore(containedTip.log, isBaseTipLookup, removeSkip,
      "the drift gate must run before review-triggering label reconciliation");
    requireBefore(containedTip.log, isBaseTipLookup, isGitPush,
      "the drift gate must run before the synchronize push");
    const containedNewTip = await run(
      driftState({ prExists: false, baseMergeBase: driftTip }),
      "jhw_pr_apply_new_pr_policy request",
    );
    requireBefore(containedNewTip.log, isBaseTipLookup, isGitPush,
      "the new-PR drift gate must run before the first push");

    const tipLookupFailure = await runResult(
      driftState({ failBaseTipLookup: true }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(tipLookupFailure.code, 1, "a failed base tip lookup must stop with status 1");
    assert.deepEqual(mutationCalls(tipLookupFailure.log), [],
      "a failed base tip lookup must stop before any mutation");

    for (const [name, state, command] of [
      ["existing skip", driftState(), `jhw_pr_apply_existing_pr_policy skip ${currentHead}`],
      ["new skip", driftState({ prExists: false }), "jhw_pr_apply_new_pr_policy skip"],
    ]) {
      const skipped = await run(state, command);
      assert.equal(skipped.log.some(isBaseTipLookup), false, `${name}: skip mode must not run the drift gate`);
    }
    await writeFile(fixtureConfigPath, enabledReviewConfig.replace("  auto: true", "  auto: false"));
    const autoDisabledNoGate = await runResult(
      driftState(),
      `jhw_pr_apply_existing_pr_policy auto ${currentHead}`,
    );
    const autoDisabledNewNoGate = await runResult(
      driftState({ prExists: false }),
      "jhw_pr_apply_new_pr_policy auto",
    );
    await writeFile(fixtureConfigPath, enabledReviewConfig);
    for (const [name, result] of [["existing", autoDisabledNoGate], ["new", autoDisabledNewNoGate]]) {
      assert.equal(result.code, 0, `${name}: auto=false must proceed without the drift gate`);
      assert.equal(result.log.some(isBaseTipLookup), false, `${name}: auto=false must not run the drift gate`);
    }

    const fetchedTip = await run(
      driftState({ baseMergeBase: driftTip, baseTipMissing: true }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(fetchedTip.log.filter(isBaseFetch).length, 1,
      "a missing base tip object must be fetched exactly once");
    assert.equal(fetchedTip.log.filter(isGitPush).length, 1);
    const unfetchableTip = await runResult(
      driftState({ baseMergeBase: driftTip, baseTipMissing: true, baseFetchLeavesTipMissing: true }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(unfetchableTip.code, 1, "a base tip still missing after one fetch must stop");
    assert.equal(unfetchableTip.log.filter(isBaseFetch).length, 1);
    assert.deepEqual(mutationCalls(unfetchableTip.log), []);

    const autoFixDrift = await runResult(
      driftState(),
      [
        "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini'; export ROUND_EXPECTED_REVIEWERS",
        "EFFECTIVE_REVIEW_POLICY=request; export EFFECTIVE_REVIEW_POLICY",
        "ship_auto_fix_push_ready codex=CLEAN gemini=FEEDBACK",
      ].join("\n"),
    );
    assert.equal(autoFixDrift.code, 5, "the auto-fix push gate must stop on base workflow drift");
    assert.match(autoFixDrift.stderr, /\.github\/workflows\/x\.yml/);
    for (const policy of ["skip", "auto=false"]) {
      const autoFixNoGate = await runResult(
        driftState(),
        [
          "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini'; export ROUND_EXPECTED_REVIEWERS",
          `EFFECTIVE_REVIEW_POLICY=${policy}; export EFFECTIVE_REVIEW_POLICY`,
          "ship_auto_fix_push_ready codex=CLEAN gemini=FEEDBACK",
        ].join("\n"),
      );
      assert.equal(autoFixNoGate.code, 0, `auto-fix ${policy}: the drift gate must be skipped`);
      assert.equal(autoFixNoGate.log.some(isBaseTipLookup), false, `auto-fix ${policy}: no base tip lookup`);
    }

    const shallowMergeBase = await runResult(
      driftState({ failBaseMergeBase: true, shallowRepository: true }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(shallowMergeBase.code, 1, "a merge-base failure must stop with status 1");
    assert.match(shallowMergeBase.stderr, /shallow clone[^\n]*fetch --unshallow/,
      "a shallow clone must get a specific unshallow instruction");
    assert.deepEqual(mutationCalls(shallowMergeBase.log), []);
    const fullMergeBase = await runResult(
      driftState({ failBaseMergeBase: true }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(fullMergeBase.code, 1);
    assert.doesNotMatch(fullMergeBase.stderr, /shallow/,
      "a full clone merge-base failure must not claim a shallow clone");

    const isReleaseTipLookup = (args) => args[0] === "git" && args[1] === "ls-remote" &&
      args[4] === "refs/heads/release/v2";
    const gateBeforeBaseEdit = await run(
      driftState({ baseMergeBase: driftTip, prBase: "main" }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
      { JHW_PR_BASE: "release/v2" },
    );
    requireBefore(gateBeforeBaseEdit.log, isReleaseTipLookup, editBase,
      "the drift gate must check the requested base before gh pr edit --base");
    const gateBeforeRelabel = await run(
      driftState({
        baseMergeBase: driftTip,
        prLabels: ["review:request"],
        prHead: currentHead,
        remoteBranchHead: currentHead,
      }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(gateBeforeRelabel.log.filter(isGitPush).length, 0,
      "the fixture must take the unchanged ready-head label refresh path");
    requireBefore(gateBeforeRelabel.log, isBaseTipLookup, removeRequestLabel,
      "the drift gate must run before the review:request relabel");
    await assertRealGitDriftGateKeepsCallerRepository(modeContract);
    assert.match(prText,
      /jhw_pr_base_workflow_drift_gate <base> <local head>[^\n]*PR base[^\n]*기본 브랜치가 아니면[^\n]*검사하지 않는다/,
      "the gate description must state that it checks the PR base, not the default branch");
    assert.match(prText, /- \*\*실패 처리\*\*[^\n]*rc 5[^\n]*auto-fix[^\n]*수정 전[^\n]*push/,
      "the failure list must include the drift stop and its auto-fix window");
    assert.match(prText,
      /2\. \*\*PR 생성 또는 감지\*\*[\s\S]*?jhw_pr_base_workflow_drift_gate[^\n]*rc 5[^\n]*rebase[^\n]*`--no-review`[\s\S]*?3\. \*\*병렬 게이트 시작\*\*/,
      "step 2 must explain the drift stop and the user's choices");
    assert.match(prText, /6\. \*\*\(--auto-fix & FEEDBACK\)\*\*[^\n]*ship_auto_fix_push_ready[^\n]*rc 5/,
      "step 6 must stop the auto-fix push on the drift status");

    await writeFile(
      fixtureConfigPath,
      enabledReviewConfig.replace("  auto: true", "  auto: false"),
    );
    const nestedPreflight = await run(
      baseState(),
      [
        "unset JHW_PR_REPO_ROOT JHW_PR_CONFIG_PATH",
        "printf 'auto=%s\\n' \"$(jhw_pr_global_auto_enabled)\"",
        "jhw_pr_preflight_workflow claude-code-review.yml auto",
        "jhw_pr_gemini_code_assist_enabled",
        "printf 'gemini-root-ok\\n'",
      ].join("\n"),
      { JHW_TEST_CWD: fixtureNestedDir },
    );
    await writeFile(fixtureConfigPath, enabledReviewConfig);
    assert.match(nestedPreflight.stdout, /^auto=false$/m,
      "PR review.auto discovery must resolve config from the Git top-level");
    assert.match(nestedPreflight.stdout, /^AVAILABLE\tclaude-code-review\.yml\tverified$/m,
      "PR workflow preflight must resolve files from the Git top-level when invoked below it");
    assert.match(nestedPreflight.stdout, /^gemini-root-ok$/m,
      "Gemini App config discovery must resolve from the Git top-level");
    assert.ok(nestedPreflight.log.filter((args) =>
      args[0] === "git" && args[1] === "rev-parse" && args[2] === "--show-toplevel").length >= 2);

    const nestedTarget = await run(
      baseState(),
      [
        "unset JHW_PR_REPO_ROOT TARGET_CMD",
        "TARGET_CMD=\"$(jhw_pr_resolve_target_command)\" || exit",
        "bash -c \"$TARGET_CMD\"",
      ].join("\n"),
      { JHW_TEST_CWD: fixtureNestedDir },
    );
    assert.equal(nestedTarget.stdout.trim(), "repo-target",
      "the default target command must execute the repository-root script from a nested cwd");

    const frozenBase = await runResult(
      baseState({ prLabels: ["review:request"], prBase: "main", freezeBase: true }),
      `jhw_pr_apply_existing_pr_policy skip ${currentHead}`,
      { JHW_PR_BASE: "release/v2" },
    );
    assert.notEqual(frozenBase.code, 0);
    assert.deepEqual(frozenBase.state.prLabels, ["review:request"],
      "failed base read-back must stop before review policy mutation");
    assert.equal(frozenBase.log.some(isGitPush), false,
      "failed base read-back must stop before synchronize");

    const labeledRun = {
      id: 9401,
      attempt: 1,
      runNumber: 140,
      name: "Claude Code Review",
      head: currentHead,
      createdAt: requestCreatedAt,
      status: "completed",
      conclusion: "success",
      event: "pull_request",
    };
    const sameHeadExistingPr = await run(
      baseState({
        prLabels: ["review:skip"],
        prHead: currentHead,
        remoteBranchHead: currentHead,
        runOnRequestLabel: { ...labeledRun, createdAt: "fake-clock" },
      }),
      [
        "unset ROUND_STARTED_AT ROUND_PUSHED_AT",
        `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
        "printf 'event=%s\\nstarted=%s\\npushed=%s\\n' \"$JHW_PR_WORKFLOW_TRIGGER_EVENT\" \"$ROUND_STARTED_AT\" \"$ROUND_PUSHED_AT\"",
        "ship_workflow_trigger 'Claude Code Review'",
        "printf 'trigger=%s,%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_RUN_ID\" \"$SHIP_WORKFLOW_TRIGGER_REASON\"",
      ].join("\n"),
      { SHIP_NOW_EPOCH: "" },
    );
    assert.deepEqual(sameHeadExistingPr.state.prLabels, ["review:request"]);
    assert.equal(sameHeadExistingPr.log.filter(isGitPush).length, 0,
      "an unchanged existing PR head must reconcile policy without a synchronize push");
    assert.equal(sameHeadExistingPr.log.some((args) =>
      isGh(args, "pr", "edit") && args.includes("--base")), false,
    "an already-correct base must not receive a redundant edit");
    assert.match(sameHeadExistingPr.stdout, /^event=pull_request$/m,
      "an unchanged ready request round must wait for the labeled pull_request run");
    assert.equal(sameHeadExistingPr.log.filter(isWorkflowDispatch).length, 0,
      "the labeled run already reviews the head, so a force dispatch would only be refused");
    assert.match(sameHeadExistingPr.stdout, new RegExp(`^started=${requestCreatedAt}$`, "m"),
      "the policy helper must export the round boundary captured before its label mutation");
    assert.match(sameHeadExistingPr.stdout, /^trigger=STARTED,9401,$/m,
      "a labeled run created by the helper's own label mutation must belong to the round");
    assert.match(sameHeadExistingPr.stdout, /^pushed=2026-08-29T00:01:02Z$/m,
      "the trigger grace boundary must be taken after the helper's last label mutation");

    const sameHeadWithoutLabeledCaller = await run(
      baseState({
        prLabels: ["review:request"],
        prHead: currentHead,
        remoteBranchHead: currentHead,
        remoteWorkflowContents: {
          "claude-code-review.yml": pullRequestOnlyWorkflowContract,
          "gemini-auto-review.yml": pullRequestOnlyWorkflowContract,
        },
      }),
      [
        `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
        "printf 'available=%s\\nunavailable=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_UNAVAILABLE_WORKFLOWS\"",
      ].join("\n"),
    );
    assert.match(sameHeadWithoutLabeledCaller.stdout, /^available=$/m,
      "a caller that does not subscribe to labeled cannot review an unchanged ready head");
    assert.match(sameHeadWithoutLabeledCaller.stdout,
      /claude-code-review\.yml\tworkflow_event_contract_unsupported/);
    assert.match(sameHeadWithoutLabeledCaller.stdout,
      /gemini-auto-review\.yml\tworkflow_event_contract_unsupported/);

    const newPrBoundary = await run(
      baseState({ prExists: false }),
      [
        "unset ROUND_STARTED_AT ROUND_PUSHED_AT",
        "jhw_pr_apply_new_pr_policy request",
        "printf 'started=%s\\npushed=%s\\n' \"$ROUND_STARTED_AT\" \"$ROUND_PUSHED_AT\"",
      ].join("\n"),
    );
    assert.match(newPrBoundary.stdout, new RegExp(`^started=${requestCreatedAt}$`, "m"),
      "the new-PR helper must export the round boundary it captured before push and ready");
    assert.match(newPrBoundary.stdout, new RegExp(`^pushed=${requestCreatedAt}$`, "m"));

    const sameHeadLabelPresent = await run(
      baseState({
        prLabels: ["review:request"],
        prHead: currentHead,
        remoteBranchHead: currentHead,
        runOnRequestLabel: labeledRun,
      }),
      [
        `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
        "printf 'event=%s\\n' \"$JHW_PR_WORKFLOW_TRIGGER_EVENT\"",
        "ship_workflow_trigger 'Claude Code Review'",
        "printf 'trigger=%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_RUN_ID\"",
      ].join("\n"),
    );
    const refreshRemove = callIndex(sameHeadLabelPresent.log, removeRequestLabel);
    const refreshAdd = callIndex(sameHeadLabelPresent.log, addRequest, refreshRemove + 1);
    assert.ok(refreshRemove >= 0 && refreshAdd > refreshRemove,
      "an already-present request label must be re-applied to emit a fresh labeled event");
    assert.deepEqual(sameHeadLabelPresent.state.prLabels, ["review:request"]);
    assert.match(sameHeadLabelPresent.stdout, /^event=pull_request$/m);
    assert.equal(sameHeadLabelPresent.log.filter(isWorkflowDispatch).length, 0);
    assert.match(sameHeadLabelPresent.stdout, /^trigger=STARTED,9401$/m);

    const changedHeadLabelPresent = await run(
      baseState({ prLabels: ["review:request"] }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(changedHeadLabelPresent.log.some(removeRequestLabel), false,
      "a new head already emits synchronize, so the request label must not be churned");

    const changedDraftRequest = await run(
      baseState({
        prDraft: true,
        prLabels: ["review:skip"],
        runOnPush: {
          id: 9501,
          attempt: 1,
          runNumber: 146,
          name: "Claude Code Review",
          head: currentHead,
          createdAt: requestCreatedAt,
          status: "completed",
          conclusion: "skipped",
          event: "pull_request",
        },
        runOnReady: {
          id: 9502,
          attempt: 1,
          runNumber: 147,
          name: "Claude Code Review",
          head: currentHead,
          createdAt: requestCreatedAt,
          status: "in_progress",
          conclusion: "null",
          event: "pull_request",
        },
      }),
      [
        "unset ROUND_STARTED_AT ROUND_PUSHED_AT",
        `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
        "printf 'event=%s\\n' \"$JHW_PR_WORKFLOW_TRIGGER_EVENT\"",
        "ship_workflow_trigger 'Claude Code Review'",
        "printf 'trigger=%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_RUN_ID\"",
      ].join("\n"),
    );
    assert.equal(changedDraftRequest.state.prDraft, false,
      "a changed existing draft must become ready after its new head is pushed");
    assert.match(changedDraftRequest.stdout, /^event=pull_request$/m);
    assert.equal(changedDraftRequest.log.filter(isWorkflowDispatch).length, 0);
    assert.match(changedDraftRequest.stdout, /^trigger=STARTED,9502$/m,
      "the ready_for_review run must supersede a same-second skipped draft synchronize run");
    requireBefore(changedDraftRequest.log, isGitPush, ready,
      "a draft synchronize must remain skipped until the new head is ready for review");
    requireBefore(changedDraftRequest.log, addRequest, ready,
      "request policy must be visible to the ready_for_review event");

    const sameHeadDraftRequest = await run(
      baseState({
        prDraft: true,
        prLabels: ["review:skip"],
        prHead: currentHead,
        remoteBranchHead: currentHead,
      }),
      [
        `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
        "printf 'event=%s\\n' \"$JHW_PR_WORKFLOW_TRIGGER_EVENT\"",
      ].join("\n"),
    );
    assert.equal(sameHeadDraftRequest.state.prDraft, false,
      "an unchanged existing draft must use ready_for_review as its review event");
    assert.equal(sameHeadDraftRequest.log.filter(isGitPush).length, 0);
    assert.match(sameHeadDraftRequest.stdout, /^event=pull_request$/m);
    assert.equal(sameHeadDraftRequest.log.filter(isWorkflowDispatch).length, 0,
      "readying an unchanged draft must not also dispatch same-head reviews");
    requireBefore(sameHeadDraftRequest.log, addRequest, ready,
      "request policy must be reconciled before readying an unchanged draft");

    const sameHeadDraftAuto = await run(
      baseState({ prDraft: true, prHead: currentHead, remoteBranchHead: currentHead }),
      `jhw_pr_apply_existing_pr_policy auto ${currentHead}\nprintf 'event=%s\\n' "$JHW_PR_WORKFLOW_TRIGGER_EVENT"`,
    );
    assert.equal(sameHeadDraftAuto.state.prDraft, false, "auto mode must start its review by readying an unchanged draft");
    assert.equal(sameHeadDraftAuto.log.filter(isGitPush).length, 0);
    assert.match(sameHeadDraftAuto.stdout, /^event=pull_request$/m);

    for (const prLabels of [[], ["review:request"]]) {
      const unchangedAuto = await runResult(
        baseState({
          prLabels,
          prHead: currentHead,
          remoteBranchHead: currentHead,
        }),
        `jhw_pr_apply_existing_pr_policy auto ${currentHead}`,
      );
      assert.notEqual(unchangedAuto.code, 0,
        "an unchanged ready PR in auto mode emits no review event and must not report a round");
      assert.match(unchangedAuto.stderr, /rerun with --review/);
      assert.deepEqual(mutationCalls(unchangedAuto.log), [],
        "the auto no-event stop must precede every label, base, push, and dispatch mutation");
      assert.equal(unchangedAuto.log.filter(isWorkflowDispatch).length, 0,
        "a force dispatch without an override label is always refused by the budget");
    }

    await writeFile(fixtureConfigPath, "review:\n  auto: false\n");
    const unchangedAutoDisabled = await runResult(
      baseState({
        prHead: currentHead,
        remoteBranchHead: currentHead,
      }),
      [
        `jhw_pr_apply_existing_pr_policy auto ${currentHead} || exit $?`,
        "printf 'available=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\"",
      ].join("\n"),
    );
    await writeFile(fixtureConfigPath, enabledReviewConfig);
    assert.equal(unchangedAutoDisabled.code, 0,
      "auto=false needs no review event, so an unchanged ready head must continue to the CI gate");
    assert.match(unchangedAutoDisabled.stdout, /^available=$/m);
    assert.equal(unchangedAutoDisabled.log.filter(isWorkflowDispatch).length, 0);

    const autoExisting = await run(
      baseState({ prLabels: ["review:request", "review:skip"] }),
      `jhw_pr_apply_existing_pr_policy auto ${currentHead}`,
    );
    const autoRemoveRequest = callIndex(autoExisting.log, removeRequest);
    const autoRemoveSkip = callIndex(autoExisting.log, removeSkip, autoRemoveRequest + 1);
    const autoPush = callIndex(autoExisting.log, isGitPush);
    assert.ok(autoRemoveRequest >= 0 && autoRemoveSkip > autoRemoveRequest && autoPush > autoRemoveSkip,
      "auto mode must remove both overrides before push");
    assert.deepEqual(autoExisting.state.prLabels, []);

    const autoNoLabels = await run(
      baseState({ prLabels: [] }),
      `jhw_pr_apply_existing_pr_policy auto ${currentHead}`,
    );
    assert.deepEqual(autoNoLabels.state.prLabels, [],
      "auto mode must succeed when neither override label is present");

    const autoRequestOnly = await run(
      baseState({ prLabels: ["review:request"] }),
      `jhw_pr_apply_existing_pr_policy auto ${currentHead}`,
    );
    assert.deepEqual(autoRequestOnly.state.prLabels, [],
      "auto mode must remove a lone request override without returning grep status 1");

    const frozenPolicy = await runResult(
      baseState({ prLabels: ["review:skip"], freezeLabels: true }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.notEqual(frozenPolicy.code, 0);
    assert.equal(frozenPolicy.log.some(isGitPush), false,
      "failed remote policy verification must stop before existing-PR push");

    const staleHead = await runResult(
      baseState({ prLabels: ["review:request"], pushUpdatesPrHead: false }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.notEqual(staleHead.code, 0);
    assert.equal(staleHead.log.filter(isGitPush).length, 1);

    const headRead = (args) => isGh(args, "pr", "view") && hasOption(args, "--jq", ".headRefOid");
    const delayedExistingHead = await run(
      baseState({ prLabels: ["review:request"], prDraft: true, staleHeadReadsAfterPush: 2 }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
    );
    assert.equal(delayedExistingHead.state.staleHeadReads, 0,
      "the existing-PR path must keep reading until GitHub serves the pushed head");
    assert.equal(afterPush(delayedExistingHead.log).filter(headRead).length, 4,
      "two stale reads, the converged read, and the single verification read");
    assert.deepEqual(afterPush(delayedExistingHead.log).filter((args) => args[0] === "sleep"),
      [["sleep", "3"], ["sleep", "3"]], "the default interval must separate head reads");
    assert.equal(delayedExistingHead.log.filter(isGitPush).length, 1);
    assert.equal(delayedExistingHead.state.prDraft, false,
      "a delayed remote head must not stop the existing-PR path before ready");

    const persistentStaleHead = await runResult(
      baseState({ prLabels: ["review:request"], prDraft: true, staleHeadReadsAfterPush: 1000 }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
      { JHW_PR_REMOTE_HEAD_ATTEMPTS: "3", JHW_PR_REMOTE_HEAD_INTERVAL: "0" },
    );
    assert.equal(persistentStaleHead.code, 1);
    assert.match(persistentStaleHead.stderr, /remote PR head mismatch/);
    assert.equal(afterPush(persistentStaleHead.log).filter(headRead).length, 4,
      "the wait must stop after its bounded attempts before the single verification read");
    assert.deepEqual(afterPush(persistentStaleHead.log).filter((args) => args[0] === "sleep"),
      [["sleep", "0"], ["sleep", "0"]]);
    assert.equal(persistentStaleHead.log.filter(isGitPush).length, 1);
    assert.equal(persistentStaleHead.log.some(ready), false,
      "an unconverged remote head must stop before ready");

    const failedHeadRead = await run(
      baseState({ prLabels: ["review:request"], prDraft: true, failHeadReadsAfterPush: 1 }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
      { JHW_PR_REMOTE_HEAD_INTERVAL: "0" },
    );
    assert.equal(failedHeadRead.state.failHeadReads, 0);
    assert.equal(afterPush(failedHeadRead.log).filter(headRead).length, 3,
      "a failed head read must count as not yet applied rather than abort the wait");
    assert.equal(failedHeadRead.state.prDraft, false,
      "a transient head read failure must not stop the existing-PR path before ready");

    const persistentHeadReadFailure = await runResult(
      baseState({ prLabels: ["review:request"], prDraft: true, failHeadReadsAfterPush: 1000 }),
      `jhw_pr_apply_existing_pr_policy request ${currentHead}`,
      { JHW_PR_REMOTE_HEAD_ATTEMPTS: "2", JHW_PR_REMOTE_HEAD_INTERVAL: "0" },
    );
    assert.equal(persistentHeadReadFailure.code, 1,
      "verification must still fail closed when every head read fails");
    assert.equal(afterPush(persistentHeadReadFailure.log).filter(headRead).length, 3);
    assert.equal(persistentHeadReadFailure.log.some(ready), false);

    for (const [name, value] of [["JHW_PR_REMOTE_HEAD_ATTEMPTS", "100"], ["JHW_PR_REMOTE_HEAD_INTERVAL", "60"]]) {
      const boundaryWait = await runResult(baseState(), `jhw_pr_wait_remote_head ${oldHead}`, { [name]: value });
      assert.equal(boundaryWait.code, 0, `${name}=${value} must be accepted`);
      assert.equal(boundaryWait.log.filter(headRead).length, 1, `${name}=${value}`);
    }
    for (const [name, value] of [
      ["JHW_PR_REMOTE_HEAD_ATTEMPTS", "0"],
      ["JHW_PR_REMOTE_HEAD_ATTEMPTS", "-1"],
      ["JHW_PR_REMOTE_HEAD_ATTEMPTS", "010"],
      ["JHW_PR_REMOTE_HEAD_ATTEMPTS", "3s"],
      ["JHW_PR_REMOTE_HEAD_ATTEMPTS", "101"],
      ["JHW_PR_REMOTE_HEAD_ATTEMPTS", "9".repeat(20)],
      ["JHW_PR_REMOTE_HEAD_INTERVAL", "-1"],
      ["JHW_PR_REMOTE_HEAD_INTERVAL", "0.5"],
      ["JHW_PR_REMOTE_HEAD_INTERVAL", "x"],
      ["JHW_PR_REMOTE_HEAD_INTERVAL", "61"],
      ["JHW_PR_REMOTE_HEAD_INTERVAL", "9".repeat(20)],
    ]) {
      const invalidWait = await runResult(baseState(), `jhw_pr_wait_remote_head ${currentHead}`, { [name]: value });
      assert.equal(invalidWait.code, 2, `${name}=${value}`);
      assert.equal(invalidWait.log.some(headRead), false, `${name}=${value} must fail before reading the head`);
    }
    for (const [name, value] of [["JHW_PR_REMOTE_HEAD_ATTEMPTS", "0"], ["JHW_PR_REMOTE_HEAD_INTERVAL", "x"]]) {
      for (const [state, command] of [
        [baseState({ prLabels: ["review:request"] }), `jhw_pr_apply_existing_pr_policy request ${currentHead}`],
        [baseState({ prExists: false }), "jhw_pr_apply_new_pr_policy request"],
      ]) {
        const invalidPolicyWait = await runResult(state, command, { [name]: value });
        assert.equal(invalidPolicyWait.code, 2, `${command} ${name}=${value}`);
        assert.deepEqual(mutationCalls(invalidPolicyWait.log), [],
          `${command} must reject ${name}=${value} before labels, push, or PR creation`);
      }
    }

    const delayedNewPrHead = await run(
      baseState({ prExists: false, staleHeadReadsAfterPush: 2 }),
      "jhw_pr_apply_new_pr_policy request",
      { JHW_PR_REMOTE_HEAD_INTERVAL: "0" },
    );
    assert.equal(delayedNewPrHead.state.staleHeadReads, 0,
      "the new-PR path must keep reading until GitHub serves the pushed head");
    assert.equal(delayedNewPrHead.log.filter(headRead).length, 4,
      "two stale reads, the converged read, and the single verification read");
    requireBefore(delayedNewPrHead.log, numberLookup, headRead,
      "the new-PR head wait must use the created PR number");
    requireBefore(delayedNewPrHead.log, headRead, ready, "the new-PR head wait must precede ready");
    assert.equal(delayedNewPrHead.state.prDraft, false,
      "a delayed remote head must not stop the new-PR path before ready");

    const unexpectedlyReady = await runResult(
      baseState({ prExists: false, forceReadyOnCreate: true }),
      "jhw_pr_apply_new_pr_policy skip",
    );
    assert.notEqual(unexpectedlyReady.code, 0);
    assert.equal(unexpectedlyReady.log.some(ready), false,
      "a PR that is already ready must fail verification instead of issuing another ready mutation");
  });

  section("App review requests and budget", async () => {
    await writeFile(geminiConfigPath, enabledGeminiCodeAssistConfig);
    const currentCodexRequest = {
      id: 9101,
      actor: "jhw7500",
      createdAt: requestCreatedAt,
      body: genericCodexBody,
    };
    const codexRequest = await run(
      baseState(),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    const geminiRequest = await run(
      baseState(),
      `jhw_pr_request_app_review gemini-code-assist ${currentHead}`,
    );
    const legacyGeminiRequest = await run(
      baseState(),
      `jhw_pr_request_app_review gemini-assist ${currentHead}`,
    );
    const codexResume = await run(
      baseState({ issueComments: [currentCodexRequest] }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    const codexOldBase = await run(
      baseState({
        issueComments: [{ ...currentCodexRequest, id: 9104, body: oldBaseGenericCodexBody }],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
      { ROUND_BASE_OID: currentBaseOid },
    );
    const codexMissingBase = await run(
      baseState({
        issueComments: [{ ...currentCodexRequest, id: 9105, body: headOnlyGenericCodexBody }],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
      { ROUND_BASE_OID: currentBaseOid },
    );
    const codexOldHead = await run(
      baseState({
        issueComments: [{ ...currentCodexRequest, id: 9103, body: oldGenericCodexBody }],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    const codexDuplicate = await runResult(
      baseState({
        issueComments: [currentCodexRequest, { ...currentCodexRequest, id: 9102 }],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    const unsupportedApp = await runResult(
      baseState(),
      `jhw_pr_request_app_review unknown-reviewer ${currentHead}`,
    );
    assert.equal(countPosts(codexRequest), 1);
    assert.equal(countPosts(geminiRequest), 1);
    assert.equal(countPosts(legacyGeminiRequest), 1,
      "the legacy App alias must normalize to the canonical request path when explicitly enabled");
    assert.equal(countPosts(codexResume), 0);
    assert.equal(countPosts(codexOldBase), 1,
      "a same-head request for a different base OID must not be reused after the diff base changes");
    assert.equal(countPosts(codexMissingBase), 1,
      "a same-head request without a base OID must not be reused");
    assert.ok(codexOldBase.state.issueComments.at(-1).body.startsWith(genericCodexBody),
      "the replacement request must bind the current head and immutable base OID");
    assert.equal(countPosts(codexOldHead), 1);
    assert.notEqual(codexDuplicate.code, 0);
    assert.match(codexDuplicate.stderr, /TRIGGER_FAILED/);
    assert.notEqual(unsupportedApp.code, 0);
    assert.equal(countPosts(unsupportedApp), 0);
    assert.ok(codexRequest.state.issueComments.at(-1).body.startsWith(genericCodexBody));
    assert.ok(geminiRequest.state.issueComments.at(-1).body.startsWith(genericGeminiBody));
    assert.ok(legacyGeminiRequest.state.issueComments.at(-1).body.startsWith(genericGeminiBody));

    const codexPrimaryCompatibility = await run(
      baseState({
        issueComments: [
          { id: 9201, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
        ],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    const codexLegacyCompatibility = await run(
      baseState({
        issueComments: [
          { id: 9202, actor: "jhw7500", createdAt: requestCreatedAt, body: legacyRequestBody },
        ],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    const codexOtherRoundCompatibility = await run(
      baseState({
        issueComments: [
          { id: 9204, actor: "jhw7500", createdAt: requestCreatedAt, body: otherRoundRequestBody },
        ],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    const codexMixedCompatibilityDuplicate = await runResult(
      baseState({
        issueComments: [
          currentCodexRequest,
          { id: 9203, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
        ],
      }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    assert.equal(countPosts(codexPrimaryCompatibility), 0,
      "one actor-owned canonical marker for the current head and base OID must be reused");
    assert.equal(countPosts(codexLegacyCompatibility), 1,
      "a legacy ship marker without a base OID must not be reused");
    assert.equal(countPosts(codexOtherRoundCompatibility), 1,
      "a legacy round marker without a base OID must not be reused");
    assert.notEqual(codexMixedCompatibilityDuplicate.code, 0);
    assert.match(codexMixedCompatibilityDuplicate.stderr, /TRIGGER_FAILED/);
    assert.equal(countPosts(codexMixedCompatibilityDuplicate), 0);

    const requestWithSnapshotState = (state, callerPipefail = "+o") => runResult(
      baseState(state),
      [
        `set ${callerPipefail} pipefail`,
        "set +e",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "rc=$?",
        "printf 'rc=%s status=%s reason=%s diff=%s lines=%s files=%s token=%s %s\\n' \"$rc\" \"$JHW_PR_APP_REQUEST_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\" \"$JHW_PR_APP_DIFF_HASH\" \"$JHW_PR_APP_CHANGED_LINES\" \"$JHW_PR_APP_CHANGED_FILES\" \"$JHW_PR_APP_APPROVAL_TOKEN\" \"$(shopt -po pipefail)\"",
      ].join("\n"),
    );
    for (const [name, state] of [
      ["a base object that was never fetched", { failedDiffs: ["--binary", "--numstat"], diffText: "", diffNumstat: "" }],
      ["a diff that fails after some output", { failedDiffs: ["--binary"] }],
      ["line counts that cannot be read", { failedDiffs: ["--numstat"], diffNumstat: "" }],
      ["line counts that fail after some output", { failedDiffs: ["--numstat"] }],
    ]) {
      const refused = await requestWithSnapshotState(state);
      assert.equal(refused.stdout, "rc=1 status=TRIGGER_FAILED reason=snapshot_failed diff= lines= files= token= set +o pipefail\n",
        `${name} must stop the request without recording a snapshot`);
      assert.equal(countPosts(refused), 0, `${name} must not post a review request`);
      assert.match(refused.stderr, new RegExp(`git fetch origin ${currentBaseOid} and[^]*TRIGGER_FAILED: snapshot_failed`), name);
    }
    const standardToken = createHash("sha256").update(`standard\0${appBudgetSnapshot}`).digest("hex");
    for (const callerPipefail of ["+o", "-o"]) {
      const readable = await requestWithSnapshotState({}, callerPipefail);
      assert.equal(countPosts(readable), 1, readable.stderr);
      assert.equal(readable.stdout.trimEnd().split("\n").at(-1),
        `rc=0 status=STARTED reason= diff=${appBudgetDiffHash} lines=12 files=1 token=app-review-approve-v1-${standardToken} set ${callerPipefail} pipefail`,
        "a readable diff must keep its hash, counts and token, and the caller must keep its own pipefail setting");
    }

    const twoCompletedAppReviews = appBudgetHistory(2);
    const thirdAppReview = await run(
      baseState({ issueComments: twoCompletedAppReviews }),
      `jhw_pr_request_app_review codex ${currentHead}`,
    );
    assert.equal(countPosts(thirdAppReview), 1,
      "the first three completed App reviews must not require approval");
    assert.match(thirdAppReview.state.issueComments.at(-1).body, /jhw-pr:app-review-attempt:v1/,
      "every new App request must carry its durable budget receipt");

    const threeCompletedWithBlocker = appBudgetHistory(3, { lastBlocking: 1 });
    const fourthBlocked = await run(
      baseState({ issueComments: threeCompletedWithBlocker }),
      [
        "set +e",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s token=%s summary=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\" \"$JHW_PR_APP_APPROVAL_TOKEN\" \"$JHW_PR_APP_BUDGET_SUMMARY\"",
      ].join("\n"),
    );
    assert.equal(countPosts(fourthBlocked), 0,
      "the fourth completed-review request must stop before posting without approval");
    assert.match(fourthBlocked.stdout, /^rc=4 status=APPROVAL_REQUIRED reason=app_review_approval_required token=app-review-approve-v1-[0-9a-f]{64}/m);
    assert.match(fourthBlocked.stdout, /attempts=3 completed=3 provider_failures=0 timeouts=0 remaining_blockers=1 novelty=new_or_changed changed_lines=12 changed_files=1 elapsed_seconds=180/);
    const approvalToken = fourthBlocked.stdout.match(/token=(app-review-approve-v1-[0-9a-f]{64})/)?.[1];
    assert.ok(approvalToken);

    const thirdZeroBlockerFeedbackAttempt = appBudgetAttempt(3);
    const threeCompletedLatestZeroBlockerFeedback = [
      ...appBudgetHistory(2),
      thirdZeroBlockerFeedbackAttempt,
      appBudgetResult(thirdZeroBlockerFeedbackAttempt, 3, {
        status: "FEEDBACK",
        blockingCount: 0,
        findingDigest: "none",
      }),
    ];
    const fourthAfterZeroBlockerFeedback = await run(
      baseState({ issueComments: threeCompletedLatestZeroBlockerFeedback }),
      [
        "set +e",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s token=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\" \"$JHW_PR_APP_APPROVAL_TOKEN\"",
      ].join("\n"),
    );
    assert.equal(countPosts(fourthAfterZeroBlockerFeedback), 0);
    assert.match(fourthAfterZeroBlockerFeedback.stdout,
      /^rc=4 status=APPROVAL_REQUIRED reason=app_review_approval_required token=app-review-approve-v1-[0-9a-f]{64}$/m,
      "a latest completed FEEDBACK verdict needs approval even when its normalized blocker count is zero");

    const threeCompletedWithoutBlockers = appBudgetHistory(3);
    const fourthNotWorthwhile = await run(
      baseState({ issueComments: threeCompletedWithoutBlockers }),
      [
        "set +e",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\"",
      ].join("\n"),
    );
    assert.equal(countPosts(fourthNotWorthwhile), 0);
    assert.match(fourthNotWorthwhile.stdout,
      /^rc=4 status=STOP_RECOMMENDED reason=app_review_not_worthwhile$/m,
      "a blocker-free third review must recommend stopping instead of asking for another review");

    const fourthApproved = await run(
      baseState({ issueComments: threeCompletedWithBlocker }),
      `jhw_pr_request_app_review codex ${currentHead}`,
      { JHW_PR_APP_REVIEW_APPROVAL: `codex:${approvalToken}` },
    );
    assert.equal(countPosts(fourthApproved), 1);
    assert.match(fourthApproved.state.issueComments.at(-1).body, /jhw-pr:app-review-attempt-state:/);
    assert.match(
      Buffer.from(
        fourthApproved.state.issueComments.at(-1).body.match(/jhw-pr:app-review-attempt-state:([A-Za-z0-9+/]+=*)/)?.[1] || "",
        "base64",
      ).toString("utf8"),
      /"approval":\{"level":"standard","token":"app-review-approve-v1-/,
      "the request comment itself must be the one-shot approval consumption receipt",
    );
    const approvalReplay = await run(
      fourthApproved.state,
      `jhw_pr_request_app_review codex ${currentHead}`,
      { JHW_PR_APP_REVIEW_APPROVAL: `codex:${approvalToken}` },
    );
    assert.equal(countPosts(approvalReplay), 0,
      "replaying a consumed approval against the same snapshot must reuse the one request, not post another");

    const staleApproval = await run(
      baseState({ issueComments: threeCompletedWithBlocker }),
      [
        "set +e",
        `jhw_pr_request_app_review codex ${oldHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\"",
      ].join("\n"),
      { JHW_PR_APP_REVIEW_APPROVAL: `codex:${approvalToken}` },
    );
    assert.equal(countPosts(staleApproval), 0);
    assert.match(staleApproval.stdout, /^rc=4 status=APPROVAL_REQUIRED reason=app_review_approval_stale$/m,
      "an approval must be stale after the head/base/diff snapshot changes");

    const fiveCompleted = appBudgetHistory(5, { lastBlocking: 1 });
    const overrideBlocked = await run(
      baseState({ issueComments: fiveCompleted }),
      [
        "set +e",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s token=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\" \"$JHW_PR_APP_OVERRIDE_TOKEN\"",
      ].join("\n"),
    );
    assert.match(overrideBlocked.stdout, /^rc=4 status=OVERRIDE_REQUIRED reason=app_review_override_required token=app-review-override-v1-[0-9a-f]{64}/m);
    const overrideToken = overrideBlocked.stdout.match(/token=(app-review-override-v1-[0-9a-f]{64})/)?.[1];
    assert.ok(overrideToken);
    const overrideWithoutReason = await run(
      baseState({ issueComments: fiveCompleted }),
      [
        "set +e",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s reason=%s\\n' \"$rc\" \"$JHW_PR_APP_REQUEST_REASON\"",
      ].join("\n"),
      { JHW_PR_APP_REVIEW_OVERRIDE: `codex:${overrideToken}` },
    );
    assert.match(overrideWithoutReason.stdout, /^rc=4 reason=app_review_override_reason_required$/m);
    assert.equal(countPosts(overrideWithoutReason), 0);
    const overrideApproved = await run(
      baseState({ issueComments: fiveCompleted }),
      `jhw_pr_request_app_review codex ${currentHead}`,
      {
        JHW_PR_APP_REVIEW_OVERRIDE: `codex:${overrideToken}`,
        JHW_PR_APP_REVIEW_OVERRIDE_REASON: "P1 fix changed the authorization boundary",
      },
    );
    assert.equal(countPosts(overrideApproved), 1);

    const fifteenCompleted = appBudgetHistory(15, { lastBlocking: 1 });
    const fifteenRegression = await run(
      baseState({ issueComments: fifteenCompleted }),
      [
        "set +e",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s summary=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_BUDGET_SUMMARY\"",
      ].join("\n"),
    );
    assert.equal(countPosts(fifteenRegression), 0);
    assert.match(fifteenRegression.stdout, /^rc=4 status=OVERRIDE_REQUIRED summary=.*attempts=15 completed=15/m,
      "the original fifteen-review regression must fail closed at the cumulative gate");

    const pendingAttempt = appBudgetAttempt(91, {
      id: 9391,
      head: currentHead,
      diffHash: appBudgetDiffHash,
      snapshot: "9".repeat(64),
    });
    const recordedTimeout = await run(
      baseState({ issueComments: [pendingAttempt] }),
      [
        "jhw_pr_record_app_review_result codex 9391 TIMEOUT review_timeout 0 none",
        "jhw_pr_record_app_review_result codex 9391 TIMEOUT review_timeout 0 none",
      ].join("\n"),
    );
    assert.equal(countPosts(recordedTimeout), 1,
      "terminal result recording must be idempotent for the same request");
    assert.match(recordedTimeout.state.issueComments.at(-1).body, /jhw-pr:app-review-result:v1/);
    const timeoutSeparated = await run(
      recordedTimeout.state,
      [
        `jhw_pr_request_app_review codex ${oldHead}`,
        "printf '%s\\n' \"$JHW_PR_APP_BUDGET_SUMMARY\"",
      ].join("\n"),
    );
    assert.match(timeoutSeparated.stdout, /attempts=1 completed=0 provider_failures=0 timeouts=1/,
      "timeouts must be reported separately from normal completed reviews");

    const abandonedAttempt = appBudgetAttempt(93, { id: 9393, head: oldHead });
    abandonedAttempt.createdAt = requestCreatedAt;
    const resumedAfterTimeout = await run(
      baseState({ issueComments: [abandonedAttempt] }),
      `jhw_pr_request_app_review codex ${currentHead}`,
      { SHIP_NOW_EPOCH: String(requestEpoch + 20 * 60) },
    );
    assert.equal(countPosts(resumedAfterTimeout), 2,
      "a later session must first terminalize an expired pending attempt, then create its new request");
    assert.match(resumedAfterTimeout.state.issueComments.at(-2).body, /jhw-pr:app-review-result:v1/);
    assert.match(resumedAfterTimeout.state.issueComments.at(-1).body, /jhw-pr:app-review-attempt:v1/);

    const failedAttempt = appBudgetAttempt(92, { id: 9392 });
    const failedResult = appBudgetResult(failedAttempt, 92, {
      status: "FAILED",
      reason: "provider_unavailable",
      blockingCount: 0,
      findingDigest: "none",
    });
    const providerFailureSeparated = await run(
      baseState({ issueComments: [failedAttempt, failedResult] }),
      [
        `jhw_pr_request_app_review codex ${currentHead}`,
        "printf '%s\\n' \"$JHW_PR_APP_BUDGET_SUMMARY\"",
      ].join("\n"),
    );
    assert.match(providerFailureSeparated.stdout, /attempts=1 completed=0 provider_failures=1 timeouts=0/,
      "provider failures must not consume the normal completed-review threshold");

    const recoveredAttempt = appBudgetAttempt(94, {
      id: 9494,
      head: currentHead,
      baseOid: currentBaseOid,
      diffHash: appBudgetDiffHash,
      snapshot: appBudgetSnapshot,
    });
    recoveredAttempt.createdAt = requestCreatedAt;
    const codexReviewCoordinates = [
      "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
      "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
    ];
    const injectedLookupFailure = await run(
      baseState({
        prHead: currentHead,
        nextId: 10500,
        issueComments: [recoveredAttempt],
        failEndpoints: ["/pulls/42/reviews?"],
      }),
      [
        ...codexReviewCoordinates,
        "ship_codex_trigger",
        "ship_codex_signal_status",
        "printf 'status=%s reason=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
      ].join("\n"),
    );
    assert.equal(injectedLookupFailure.stdout, "status=FAILED reason=signal_lookup_failed\n");
    assert.equal(countPosts(injectedLookupFailure), 1,
      "the official collector wrapper must record the injected lookup failure");
    const transientFailure = injectedLookupFailure.state.issueComments.at(-1);
    assert.deepEqual(
      { ...appBudgetResultState(transientFailure), elapsed_seconds: 0 },
      {
        schema: 1,
        reviewer: "codex",
        pr: 42,
        request_comment_id: recoveredAttempt.id,
        head: currentHead,
        base_oid: currentBaseOid,
        diff_hash: appBudgetDiffHash,
        snapshot: appBudgetSnapshot,
        status: "FAILED",
        reason: "signal_lookup_failed",
        blocking_count: 0,
        finding_digest: "none",
        elapsed_seconds: 0,
      },
      "the injected endpoint failure must produce the exact recoverable receipt shape",
    );
    assert.ok(recoveredAttempt.id < transientFailure.id,
      "the transient failure receipt must follow its request comment");
    const cleanSignal = {
      id: 7494,
      actor: "chatgpt-codex-connector[bot]",
      content: "+1",
      createdAt: "2026-08-29T00:03:00Z",
    };
    const correctionWriterCommand = [
      ...codexReviewCoordinates,
      "ship_codex_trigger",
      "ship_codex_signal_status",
    ].join("\n");
    const correctionRacePreState = {
      ...injectedLookupFailure.state,
      prHead: currentHead,
      failEndpoints: [],
      nextId: 10501,
      commentReactions: [cleanSignal],
    };
    const [firstCorrectionWriter, secondCorrectionWriter] = [
      await run(correctionRacePreState, correctionWriterCommand),
      await run(correctionRacePreState, correctionWriterCommand, {
        SHIP_NOW_EPOCH: String(startEpoch + 120),
      }),
    ];
    assert.equal(countPosts(firstCorrectionWriter), 1);
    assert.equal(countPosts(secondCorrectionWriter), 1);
    const firstRacedCorrection = firstCorrectionWriter.state.issueComments.at(-1);
    const secondRacedCorrection = {
      ...secondCorrectionWriter.state.issueComments.at(-1),
      id: firstRacedCorrection.id + 1,
    };
    const { elapsed_seconds: firstElapsed, ...firstCorrectionVerdict } = appBudgetResultState(firstRacedCorrection);
    const { elapsed_seconds: secondElapsed, ...secondCorrectionVerdict } = appBudgetResultState(secondRacedCorrection);
    assert.deepEqual(secondCorrectionVerdict, firstCorrectionVerdict,
      "both official writers must independently produce the same validated correction verdict");
    assert.ok(secondElapsed > firstElapsed,
      "the duplicate correction race must tolerate independently measured elapsed times");
    assert.notEqual(secondRacedCorrection.id, firstRacedCorrection.id,
      "GitHub assigns the two concurrent POSTs distinct comment identities");

    const duplicateCorrectionRace = await runResult(
      {
        ...correctionRacePreState,
        nextId: secondRacedCorrection.id + 1,
        issueComments: [
          ...injectedLookupFailure.state.issueComments,
          secondRacedCorrection,
          firstRacedCorrection,
        ],
      },
      [
        ...codexReviewCoordinates,
        "ship_codex_trigger",
        "ship_codex_signal_status",
        `jhw_pr_app_snapshot codex ${currentHead}`,
        "jhw_pr_app_budget_load codex jhw7500",
        "printf 'status=%s budget=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$JHW_PR_APP_BUDGET_SUMMARY\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.match(duplicateCorrectionRace.stdout,
      /^status=CLEAN budget=attempts=1 completed=1 provider_failures=0 timeouts=0 remaining_blockers=0/m);
    assert.equal(countPosts(duplicateCorrectionRace), 0,
      "rereading the same raced correction must not append a third result");
    assert.equal(duplicateCorrectionRace.code, 0, duplicateCorrectionRace.stderr);
    assert.equal(duplicateCorrectionRace.state.prMerged, true,
      "same validated raced corrections must be one CLEAN verdict for the budget and the formal merge path");

    const invalidDuplicateIdentity = await runResult(
      {
        ...correctionRacePreState,
        issueComments: [
          ...injectedLookupFailure.state.issueComments,
          firstRacedCorrection,
          { ...secondRacedCorrection, id: firstRacedCorrection.id },
        ],
      },
      [
        ...codexReviewCoordinates,
        "ship_codex_trigger",
        "ship_codex_signal_status",
        `jhw_pr_app_snapshot codex ${currentHead}`,
        "jhw_pr_app_budget_load codex jhw7500",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.notEqual(invalidDuplicateIdentity.code, 0);
    assert.equal(invalidDuplicateIdentity.state.prMerged, false,
      "matching correction payloads with a repeated GitHub comment identity must fail closed");

    const recoveredClean = await runResult(
      {
        ...injectedLookupFailure.state,
        prHead: currentHead,
        failEndpoints: [],
        commentReactions: [cleanSignal],
      },
      [
        ...codexReviewCoordinates,
        "ship_codex_trigger",
        "ship_codex_signal_status",
        "printf 'first=%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
        `jhw_pr_request_app_review codex ${currentHead}`,
        "ship_codex_signal_status",
        "printf 'second=%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
        `jhw_pr_app_snapshot codex ${currentHead}`,
        "jhw_pr_app_budget_load codex jhw7500",
        "printf 'budget=%s\\n' \"$JHW_PR_APP_BUDGET_SUMMARY\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.match(recoveredClean.stdout, /^first=CLEAN,\nsecond=CLEAN,\n/m);
    assert.match(recoveredClean.stdout,
      /budget=attempts=1 completed=1 provider_failures=0 timeouts=0 remaining_blockers=0/,
      "a successful recheck must replace the transient failure only in the effective budget verdict");
    assert.equal(countPosts(recoveredClean), 1,
      "rechecking and rereading one request must append one recovery receipt without posting another request");
    assert.equal(recoveredClean.code, 0, recoveredClean.stderr);
    assert.equal(recoveredClean.state.prMerged, true,
      "the writer, budget reader, and formal merge path must agree on a recovered CLEAN verdict");
    assert.equal(
      recoveredClean.state.issueComments.find((item) => item.id === transientFailure.id)?.body,
      transientFailure.body,
      "the original transient-failure receipt must remain byte-for-byte preserved",
    );
    const cleanRecoveryState = appBudgetResultState(recoveredClean.state.issueComments.at(-1));
    assert.equal(cleanRecoveryState.supersedes_comment_id, transientFailure.id);
    assert.ok(recoveredClean.state.issueComments.at(-1).id > transientFailure.id,
      "a recovery receipt must be newer than the transient failure it supersedes");

    const latestRecoveredBudgetTriplet = [
      { ...recoveredAttempt, createdAt: "2026-08-29T00:20:00Z" },
      { ...transientFailure, createdAt: "2026-08-29T00:21:00Z" },
      { ...recoveredClean.state.issueComments.at(-1), createdAt: "2026-08-29T00:22:00Z" },
    ];

    const twoDirectThenRecovered = [
      ...appBudgetHistory(2),
      ...latestRecoveredBudgetTriplet,
    ];
    const fourthAfterRecoveredClean = await run(
      baseState({ issueComments: twoDirectThenRecovered }),
      [
        "set +e",
        `jhw_pr_app_budget_gate codex jhw7500 ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s completed=%s latest=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\" \"$JHW_PR_APP_COMPLETED\" \"$JHW_PR_APP_LATEST_NORMAL_STATUS\"",
      ].join("\n"),
    );
    assert.equal(countPosts(fourthAfterRecoveredClean), 0);
    assert.match(fourthAfterRecoveredClean.stdout,
      /^rc=4 status=APPROVAL_REQUIRED reason=app_review_approval_required completed=3 latest=CLEAN$/m,
      "a third completed recovered CLEAN must preserve the budget count without recommending PR progress");

    const threeDirectThenRecovered = [
      ...appBudgetHistory(3),
      ...latestRecoveredBudgetTriplet,
    ];
    const fifthAfterRecoveredClean = await run(
      baseState({ issueComments: threeDirectThenRecovered }),
      [
        "set +e",
        `jhw_pr_app_budget_gate codex jhw7500 ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s completed=%s token=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\" \"$JHW_PR_APP_COMPLETED\" \"$JHW_PR_APP_APPROVAL_TOKEN\"",
      ].join("\n"),
    );
    assert.equal(countPosts(fifthAfterRecoveredClean), 0);
    assert.match(fifthAfterRecoveredClean.stdout,
      /^rc=4 status=APPROVAL_REQUIRED reason=app_review_approval_required completed=4 token=app-review-approve-v1-[0-9a-f]{64}$/m,
      "a fourth completed recovered CLEAN must retain the standard approval boundary");
    const recoveredApprovalToken = fifthAfterRecoveredClean.stdout.match(/token=(app-review-approve-v1-[0-9a-f]{64})/)?.[1];
    assert.ok(recoveredApprovalToken);
    const approvedAfterRecoveredClean = await run(
      baseState({ issueComments: threeDirectThenRecovered }),
      [
        `jhw_pr_app_budget_gate codex jhw7500 ${currentHead}`,
        "printf 'status=%s level=%s completed=%s\\n' \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_APPROVAL_LEVEL\" \"$JHW_PR_APP_COMPLETED\"",
      ].join("\n"),
      { JHW_PR_APP_REVIEW_APPROVAL: `codex:${recoveredApprovalToken}` },
    );
    assert.equal(countPosts(approvedAfterRecoveredClean), 0);
    assert.match(approvedAfterRecoveredClean.stdout, /^status=ALLOWED level=standard completed=4$/m,
      "standard approval must still authorize the budget gate after a recovered fourth completion");

    const fourDirectThenRecovered = [
      ...appBudgetHistory(4),
      ...latestRecoveredBudgetTriplet,
    ];
    const sixthAfterRecoveredClean = await run(
      baseState({ issueComments: fourDirectThenRecovered }),
      [
        "set +e",
        `jhw_pr_app_budget_gate codex jhw7500 ${currentHead}`,
        "rc=$?",
        "set -e",
        "printf 'rc=%s status=%s reason=%s completed=%s token=%s\\n' \"$rc\" \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_REQUEST_REASON\" \"$JHW_PR_APP_COMPLETED\" \"$JHW_PR_APP_OVERRIDE_TOKEN\"",
      ].join("\n"),
    );
    assert.equal(countPosts(sixthAfterRecoveredClean), 0);
    assert.match(sixthAfterRecoveredClean.stdout,
      /^rc=4 status=OVERRIDE_REQUIRED reason=app_review_override_required completed=5 token=app-review-override-v1-[0-9a-f]{64}$/m,
      "five completions must require the existing override even when the latest one is a recovered CLEAN");
    const recoveredOverrideToken = sixthAfterRecoveredClean.stdout.match(/token=(app-review-override-v1-[0-9a-f]{64})/)?.[1];
    assert.ok(recoveredOverrideToken);
    const overriddenAfterRecoveredClean = await run(
      baseState({ issueComments: fourDirectThenRecovered }),
      [
        `jhw_pr_app_budget_gate codex jhw7500 ${currentHead}`,
        "printf 'status=%s level=%s completed=%s\\n' \"$JHW_PR_APP_BUDGET_STATUS\" \"$JHW_PR_APP_APPROVAL_LEVEL\" \"$JHW_PR_APP_COMPLETED\"",
      ].join("\n"),
      {
        JHW_PR_APP_REVIEW_OVERRIDE: `codex:${recoveredOverrideToken}`,
        JHW_PR_APP_REVIEW_OVERRIDE_REASON: "재현된 복구 판정을 독립 확인한다",
      },
    );
    assert.equal(countPosts(overriddenAfterRecoveredClean), 0);
    assert.match(overriddenAfterRecoveredClean.stdout, /^status=ALLOWED level=override completed=5$/m,
      "the existing reason-bound override must remain usable after a recovered fifth completion");

    const existingClean = appBudgetResult(recoveredAttempt, 95, {
      id: 10510,
      status: "CLEAN",
      reason: "none",
      blockingCount: 0,
      findingDigest: "none",
    });
    const existingReceiptMerge = await run(
      baseState({
        prHead: currentHead,
        nextId: 10511,
        issueComments: [recoveredAttempt, existingClean],
        commentReactions: [cleanSignal],
      }),
      [
        "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
        "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
        "ship_codex_trigger",
        "ship_codex_signal_status",
        `jhw_pr_app_snapshot codex ${currentHead}`,
        "jhw_pr_app_budget_load codex jhw7500",
        "printf 'status=%s budget=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$JHW_PR_APP_BUDGET_SUMMARY\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.match(existingReceiptMerge.stdout,
      /^status=CLEAN budget=attempts=1 completed=1 provider_failures=0 timeouts=0/m);
    assert.equal(countPosts(existingReceiptMerge), 0,
      "an existing v1 terminal receipt must remain idempotent");
    assert.equal(existingReceiptMerge.state.prMerged, true,
      "the writer, budget reader, and formal merge path must retain the existing v1 CLEAN verdict");

    const staleDirectAttempt = appBudgetAttempt(121, {
      id: 9511,
      head: currentHead,
      baseOid: currentBaseOid,
      diffHash: appBudgetDiffHash,
      snapshot: "9".repeat(64),
    });
    const staleDirectClean = appBudgetResult(staleDirectAttempt, 121, {
      id: 10511,
      status: "CLEAN",
      reason: "none",
      blockingCount: 0,
      findingDigest: "none",
    });
    const directFeedback = appBudgetResult(recoveredAttempt, 122, {
      id: 10512,
      status: "FEEDBACK",
      reason: "none",
      blockingCount: 1,
      findingDigest: "a".repeat(64),
    });
    for (const [label, state] of [
      ["stale direct CLEAN", baseState({
        prHead: currentHead,
        commentReactions: [{ ...cleanSignal, createdAt: staleDirectAttempt.createdAt }],
        issueComments: [staleDirectAttempt, staleDirectClean],
      })],
      ["direct FEEDBACK passed as CLEAN", baseState({
        prHead: currentHead,
        commentReactions: [cleanSignal],
        issueComments: [recoveredAttempt, directFeedback],
      })],
      ["conflicting direct results", baseState({
        prHead: currentHead,
        commentReactions: [cleanSignal],
        issueComments: [recoveredAttempt, existingClean, { ...existingClean, id: existingClean.id + 1 }],
      })],
      ["unreadable receipt ledger", baseState({
        prHead: currentHead,
        commentReactions: [cleanSignal],
        issueComments: [recoveredAttempt, existingClean],
        failEndpoints: ["/issues/42/comments?"],
      })],
    ]) {
      const denied = await runResult(
        state,
        `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
      );
      assert.notEqual(denied.code, 0, label);
      assert.equal(denied.state.prMerged, false, `${label} must fail closed at the formal merge entry point`);
      assert.doesNotMatch(denied.stderr, /at merge time/, `${label} must be refused by the receipt ledger itself`);
    }

    const mergeCleanRow =
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`;
    const lateAt = "2026-08-29T00:04:00Z";
    for (const [receipt, issueComments] of [
      ["ordinary CLEAN", [recoveredAttempt, existingClean]],
      ["recovered CLEAN", [...injectedLookupFailure.state.issueComments, firstRacedCorrection]],
    ]) {
      const recordedClean = (overrides = {}) => baseState({
        prHead: currentHead,
        nextId: 10600,
        issueComments,
        commentReactions: [cleanSignal],
        ...overrides,
      });
      const stillClean = await runResult(recordedClean(), mergeCleanRow);
      assert.equal(stillClean.code, 0, `${receipt}: ${stillClean.stderr}`);
      assert.equal(stillClean.state.prMerged, true, `${receipt} must merge while Codex still reports no findings`);
      assert.equal(countPosts(stillClean), 0, `${receipt} must not append a receipt while merging`);
      const inheritedClean = await runResult(recordedClean(),
        `SHIP_CODEX_REVIEW_STATUS=CLEAN; _ship_codex_signal_status() { return 1; }; ${mergeCleanRow}`);
      assert.notEqual(inheritedClean.code, 0, receipt);
      assert.equal(inheritedClean.state.prMerged, false,
        `${receipt} must not reuse an earlier CLEAN when the merge-time lookup returns nothing`);

      for (const [label, overrides, verdict] of [
        ["late blocking review", {
          reviews: [{ id: 5296, actor: cleanSignal.actor, commitId: currentHead, submittedAt: lateAt, blocking: true }],
        }, "FEEDBACK/none"],
        ["late negative reaction", {
          commentReactions: [cleanSignal, { ...cleanSignal, id: 7495, content: "-1", createdAt: lateAt }],
        }, "FEEDBACK/none"],
        ["late reviewer failure", {
          issueComments: [...issueComments, {
            id: 10590, actor: cleanSignal.actor, createdAt: lateAt,
            body: "You have reached your Codex usage limits for code reviews.",
          }],
        }, "FAILED/reviewer_response_failed"],
        ["withdrawn clean reaction", { commentReactions: [] }, "PENDING/none"],
        ["unreadable reviews", { failEndpoints: ["/pulls/42/reviews?"] }, "FAILED/signal_lookup_failed"],
        ["unreadable request reactions", {
          failEndpoints: [`/issues/comments/${recoveredAttempt.id}/reactions?`],
        }, "FAILED/signal_lookup_failed"],
      ]) {
        const refused = await runResult(recordedClean(overrides), mergeCleanRow);
        const name = `${receipt} with ${label}`;
        assert.notEqual(refused.code, 0, name);
        assert.equal(refused.state.prMerged, false, `${name} must not merge`);
        assert.ok(refused.stderr.includes(`Codex is not CLEAN at merge time: ${verdict}`), `${name}: ${refused.stderr}`);
        assert.equal(countPosts(refused), 0, `${name} must not record the merge-time verdict`);
        if (verdict !== "FAILED/signal_lookup_failed") continue;
        const retried = await runResult({ ...refused.state, failEndpoints: [] }, mergeCleanRow);
        assert.equal(retried.code, 0, `${name}: ${retried.stderr}`);
        assert.equal(retried.state.prMerged, true, `${name} must merge once the lookup works again`);
      }
    }

    const legacyReceiptMerge = await runResult(
      baseState({
        prHead: currentHead,
        issueComments: [{ id: 9493, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        commentReactions: [cleanSignal],
      }),
      [
        "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
        "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
        "ship_codex_trigger",
        "ship_codex_signal_status",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.equal(countPosts(legacyReceiptMerge), 0,
      "legacy requests without App budget receipts must remain readable without backfilling a result");
    assert.notEqual(legacyReceiptMerge.code, 0);
    assert.equal(legacyReceiptMerge.state.prMerged, false,
      "a legacy marker-only CLEAN remains readable but cannot prove shared final authority for auto merge");

    const recoveredFeedback = await runResult(
      {
        ...injectedLookupFailure.state,
        prHead: currentHead,
        failEndpoints: [],
        reviews: [{
          id: 5295,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          blocking: true,
        }],
      },
      [
        ...codexReviewCoordinates,
        "ship_codex_trigger",
        "ship_codex_signal_status",
        `jhw_pr_app_snapshot codex ${currentHead}`,
        "jhw_pr_app_budget_load codex jhw7500",
        "printf 'status=%s budget=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$JHW_PR_APP_BUDGET_SUMMARY\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.notEqual(recoveredFeedback.code, 0);
    assert.match(recoveredFeedback.stdout,
      /^status=FEEDBACK budget=attempts=1 completed=1 provider_failures=0 timeouts=0 remaining_blockers=1/m);
    assert.equal(countPosts(recoveredFeedback), 1);
    assert.equal(recoveredFeedback.state.prMerged, false,
      "a recovered FEEDBACK verdict must remain blocked by the formal merge path");
    assert.equal(
      appBudgetResultState(recoveredFeedback.state.issueComments.at(-1)).supersedes_comment_id,
      transientFailure.id,
    );

    for (const source of ["issueReactions", "commentReactions"]) {
      for (const content of ["-1", "confused"]) {
        const label = `${source} ${content}`;
        const observed = await runResult({
          ...injectedLookupFailure.state,
          failEndpoints: [],
          [source]: [{ ...cleanSignal, content }],
        }, [
          "set -e",
          ...codexReviewCoordinates,
          "for poll in first retry; do",
          "  ship_codex_trigger",
          "  ship_codex_signal_status",
          '  echo "$poll=$SHIP_CODEX_REVIEW_STATUS"',
          "done",
          `jhw_pr_app_snapshot codex ${currentHead}`,
          "jhw_pr_app_budget_load codex jhw7500",
          'echo "$JHW_PR_APP_BUDGET_SUMMARY"',
          `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
        ].join("\n"));
        assert.match(observed.stdout, /^first=FEEDBACK\nretry=FEEDBACK\nattempts=1 completed=1 provider_failures=0 timeouts=0 remaining_blockers=0/m, label);
        assert.equal(observed.code, 1, label);
        assert.match(observed.stderr, /PR reviewer is not CLEAN: codex=FEEDBACK/, label);
        assert.equal(observed.state.prMerged, false, label);
        assert.equal(countPosts(observed), 1, label);
        assert.deepEqual(observed.state.issueComments.slice(0, -1), injectedLookupFailure.state.issueComments, label);
        const result = appBudgetResultState(observed.state.issueComments.at(-1));
        assert.equal(result.supersedes_comment_id, transientFailure.id, label);
        assert.equal(result.request_comment_id, recoveredAttempt.id, label);
        assert.equal(result.status, "FEEDBACK", label);
        assert.equal(result.blocking_count, 0, label);
        assert.equal(result.finding_digest, "none", label);
      }
    }

    const feedbackCorrectionWriter = await run(
      {
        ...correctionRacePreState,
        commentReactions: [{ ...cleanSignal, content: "-1" }],
      },
      correctionWriterCommand,
    );
    assert.equal(countPosts(feedbackCorrectionWriter), 1);
    const feedbackRacedCorrection = {
      ...feedbackCorrectionWriter.state.issueComments.at(-1),
      id: secondRacedCorrection.id,
    };
    assert.deepEqual(
      {
        status: appBudgetResultState(feedbackRacedCorrection).status,
        blocking_count: appBudgetResultState(feedbackRacedCorrection).blocking_count,
      },
      { status: "FEEDBACK", blocking_count: 0 },
      "the conflicting writer payload must come from the official zero-blocker FEEDBACK collector path",
    );
    const positiveBlockerCorrection = appBudgetResult(recoveredAttempt, 98, {
      id: secondRacedCorrection.id,
      status: "FEEDBACK",
      reason: "none",
      blockingCount: 1,
      supersedesCommentId: transientFailure.id,
    });
    for (const [label, conflictingCorrection] of [
      ["official zero-blocker FEEDBACK", feedbackRacedCorrection],
      ["positive-blocker FEEDBACK", positiveBlockerCorrection],
    ]) {
      const conflictedRecovery = await runResult(
        {
          ...injectedLookupFailure.state,
          prHead: currentHead,
          failEndpoints: [],
          nextId: 10503,
          issueComments: [
            ...injectedLookupFailure.state.issueComments,
            firstRacedCorrection,
            conflictingCorrection,
          ],
          commentReactions: [cleanSignal],
        },
        [
          ...codexReviewCoordinates,
          "ship_codex_trigger",
          "set +e",
          "ship_codex_signal_status; signal_rc=$?",
          `jhw_pr_app_snapshot codex ${currentHead}`,
          "jhw_pr_app_budget_load codex jhw7500; budget_rc=$?",
          "set -e",
          "printf 'signal_rc=%s budget_rc=%s status=%s reason=%s\\n' \"$signal_rc\" \"$budget_rc\" \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
          `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
        ].join("\n"),
      );
      assert.notEqual(conflictedRecovery.code, 0, label);
      assert.match(conflictedRecovery.stdout,
        /^signal_rc=1 budget_rc=1 status=FAILED reason=result_record_failed$/m,
        `${label} must produce the same fail-closed writer and budget verdict`);
      assert.equal(countPosts(conflictedRecovery), 0, label);
      assert.equal(conflictedRecovery.state.prMerged, false,
        `${label} must keep the formal merge path closed`);
    }

    const invalidRecoveryFixtures = [
      ["FEEDBACK digest without blockers", { status: "FEEDBACK", findingDigest: "a".repeat(64), supersedesCommentId: transientFailure.id }],
      ["FEEDBACK blockers without digest", { status: "FEEDBACK", blockingCount: 1, supersedesCommentId: transientFailure.id }],
      ["missing superseded receipt", { supersedesCommentId: 999999 }],
      ["different request", { requestId: 9497, supersedesCommentId: transientFailure.id }],
      ["different head", { head: oldHead, supersedesCommentId: transientFailure.id }],
      ["different base", { baseOid: oldBaseOid, supersedesCommentId: transientFailure.id }],
    ];
    for (const [name, recoveryOverrides] of invalidRecoveryFixtures) {
      const invalidRecovery = appBudgetResult(recoveredAttempt, 99, {
        id: 10501,
        status: "CLEAN",
        reason: "none",
        blockingCount: 0,
        findingDigest: "none",
        ...recoveryOverrides,
      });
      const rejectedRecovery = await runResult(
        {
          ...injectedLookupFailure.state,
          prHead: currentHead,
          failEndpoints: [],
          nextId: 10502,
          issueComments: [...injectedLookupFailure.state.issueComments, invalidRecovery],
          commentReactions: [cleanSignal],
        },
        [
          ...codexReviewCoordinates,
          "ship_codex_trigger",
          "set +e",
          "ship_codex_signal_status; signal_rc=$?",
          `jhw_pr_app_snapshot codex ${currentHead}`,
          "jhw_pr_app_budget_load codex jhw7500; budget_rc=$?",
          "set -e",
          "printf 'signal_rc=%s budget_rc=%s status=%s reason=%s\\n' \"$signal_rc\" \"$budget_rc\" \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
          `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
        ].join("\n"),
      );
      assert.notEqual(rejectedRecovery.code, 0, name);
      assert.match(rejectedRecovery.stdout,
        /^signal_rc=1 budget_rc=1 status=FAILED reason=result_record_failed$/m,
        name);
      assert.equal(rejectedRecovery.state.prMerged, false, name);
    }

    for (const [name, liveState] of [
      ["live head drift", { prHead: oldHead }],
      ["live base drift", { prBaseOid: oldBaseOid }],
    ]) {
      const driftedRecovery = await runResult(
        {
          ...injectedLookupFailure.state,
          ...liveState,
          failEndpoints: [],
          commentReactions: [cleanSignal],
        },
        [
          ...codexReviewCoordinates,
          "ship_codex_trigger",
          "set +e",
          "ship_codex_signal_status; signal_rc=$?",
          `jhw_pr_app_snapshot codex ${currentHead}`,
          "jhw_pr_app_budget_load codex jhw7500; budget_rc=$?",
          "set -e",
          "printf 'signal_rc=%s budget_rc=%s status=%s reason=%s\\n' \"$signal_rc\" \"$budget_rc\" \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
          `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
        ].join("\n"),
      );
      assert.notEqual(driftedRecovery.code, 0, name);
      assert.match(driftedRecovery.stdout,
        /^signal_rc=1 budget_rc=0 status=FAILED reason=result_record_failed$/m,
        name);
      assert.equal(countPosts(driftedRecovery), 0, name);
      assert.equal(driftedRecovery.state.prMerged, false, name);
    }

    const nonLookupFailureRun = await run(
      baseState({
        prHead: currentHead,
        nextId: 10600,
        issueComments: [
          recoveredAttempt,
          {
            id: 10400,
            actor: "chatgpt-codex-connector[bot]",
            createdAt: "2026-08-29T00:03:00Z",
            body: "You have reached your Codex usage limits for code reviews.",
          },
        ],
      }),
      [
        ...codexReviewCoordinates,
        "ship_codex_trigger",
        "ship_codex_signal_status",
        "printf 'status=%s reason=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
      ].join("\n"),
    );
    assert.equal(nonLookupFailureRun.stdout, "status=FAILED reason=reviewer_response_failed\n");
    assert.equal(countPosts(nonLookupFailureRun), 1,
      "the official collector wrapper must record the non-recoverable reviewer failure");
    const rejectedNonLookupRecovery = await runResult(
      {
        ...nonLookupFailureRun.state,
        issueComments: nonLookupFailureRun.state.issueComments.filter((item) =>
          item.actor !== "chatgpt-codex-connector[bot]"),
        commentReactions: [cleanSignal],
      },
      [
        ...codexReviewCoordinates,
        "ship_codex_trigger",
        "set +e",
        "ship_codex_signal_status; signal_rc=$?",
        `jhw_pr_app_snapshot codex ${currentHead}`,
        "jhw_pr_app_budget_load codex jhw7500; budget_rc=$?",
        "set -e",
        "printf 'signal_rc=%s budget_rc=%s status=%s reason=%s summary=%s\\n' \"$signal_rc\" \"$budget_rc\" \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\" \"$JHW_PR_APP_BUDGET_SUMMARY\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
      ].join("\n"),
    );
    assert.notEqual(rejectedNonLookupRecovery.code, 0);
    assert.match(rejectedNonLookupRecovery.stdout,
      /^signal_rc=1 budget_rc=0 status=FAILED reason=result_record_failed summary=attempts=1 completed=0 provider_failures=1/m);
    assert.equal(countPosts(rejectedNonLookupRecovery), 0,
      "a reviewer failure must not be overwritten by a later clean signal");
    assert.equal(rejectedNonLookupRecovery.state.prMerged, false,
      "a non-lookup failure must keep the formal merge path closed");

    assert.match(prText, /--approve-app-review/);
    assert.match(prText, /--override-app-review/);
    assert.match(prText, /일반적인 `다음`\/`진행`/,
      "generic continuation text must never be documented as App review approval");

    const requiredChecks = await run(
      baseState({ prHead: currentHead }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.deepEqual(
      requiredChecks.log.filter((args) => args[0] === "pr" && args[1] === "checks"),
      [["pr", "checks", "42", "--repo", "example/repo", "--required", "--watch", "--interval", "10"]],
    );
    const requiredChecksFailed = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "required check failed\n",
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(requiredChecksFailed.code, 1);
    const noRequiredChecks = await run(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        observedCheckReads: [[observedCheck("lint", "pass")]],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(noRequiredChecks.state.prHead, currentHead,
      "authoritative classic/ruleset metadata proving an empty policy must satisfy the gate");
    assert.match(noRequiredChecks.stderr, /required CI: none configured for main/);
    assert.match(noRequiredChecks.stderr, /observed PR checks .*lint\tpass/s,
      "non-required checks must be reported as observations instead of required-CI success");
    assert.deepEqual(
      noRequiredChecks.log.filter((args) => args[0] === "pr" && args[1] === "checks"),
      [
        ["pr", "checks", "42", "--repo", "example/repo", "--required", "--watch", "--interval", "10"],
        ["pr", "checks", "42", "--repo", "example/repo"],
      ],
    );
    assert.deepEqual(
      noRequiredChecks.log
        .filter((args) => args[0] === "api")
        .map((args) => args[1]),
      [
        "repos/example/repo/branches/main",
        "repos/example/repo/rules/branches/main?per_page=100",
      ],
      "the CLI diagnostic alone must not stand in for required-check policy metadata",
    );
  });

  const rulesetPlanRefusal = {
    message: "Upgrade to GitHub Pro or make this repository public to enable this feature.",
    documentation_url: "https://docs.github.com/rest/repos/rules#get-rules-for-a-branch",
    status: "403",
  };
  const otherRulesetRefusals = [
    ["another 403", [{ message: "Resource not accessible by personal access token", status: "403" }]],
    ["a 404", [{ message: "Not Found", status: "404" }]],
    ["the plan message with another status", [{ ...rulesetPlanRefusal, status: "500" }]],
    ["the plan message after a page of rules", [[{ type: "pull_request", parameters: {} }], rulesetPlanRefusal]],
    ["an unreadable answer", "<html>"],
    ["an empty answer", " "],
  ];

  section("required checks and merge", async () => {
    await writeFile(geminiConfigPath, enabledGeminiCodeAssistConfig);
    // #326: without required checks, the CI observed on the head decides the merge. The round only reports it, so a
    // round without --merge keeps collecting reviews.
    const pytest = (bucket) => observedCheck("Pytest", bucket, "Pytest");
    const lint = observedCheck("lint", "pass");
    const roundWithFailedCi = await run(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        observedCheckReads: [[pytest("fail")]],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.match(roundWithFailedCi.stderr, /observed PR checks .*Pytest\tfail/s);
    // gh leaves out "required" when the head has no check at all.
    const headWithoutChecks = (overrides = {}) => baseState({
      prHead: currentHead,
      requiredChecksExit: 1,
      requiredChecksMessage: "no checks reported on the 'task/it's-example' branch\n",
      ...overrides,
    });
    const noChecksAtAll = await runResult(headWithoutChecks(),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`);
    assert.equal(noChecksAtAll.code, 0, noChecksAtAll.stderr);
    assert.match(noChecksAtAll.stderr, /required CI: none configured for main\nobserved PR checks .*no checks reported/s);
    const requiredCheckNotRegistered = await runResult(
      headWithoutChecks({
        branchMetadata: {
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: { enforcement_level: "everyone", contexts: ["ci/test"], checks: [] },
          },
        },
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(requiredCheckNotRegistered.code, 1,
      "an empty check list must not satisfy a base that requires a check");

    const claudeCheck = (bucket) => observedCheck("claude-review / claude-review", bucket, "Claude Code Review");
    const geminiCheck = (bucket) => observedCheck("gemini-review / gemini-review", bucket, "Gemini Auto PR Review");
    const opencodeCheck = (bucket) => observedCheck("opencode-review", bucket, "OpenCode Auto PR Review");
    const observedReads = (result) =>
      result.log.filter((args) => args[0] === "pr" && args[1] === "checks" && !args.includes("--required")).length;
    const ciMergeCases = [
      { name: "CI that never finishes stops at the limit", reads: [[lint, pytest("pending")]],
        env: { JHW_PR_CHECKS_ATTEMPTS: "4" }, code: 1, observed: 4,
        stderr: /: not finished\npending\tPytest\tPytest\tpull_request\npass\tCI\tlint\tpull_request$/m },
      { name: "CI that finishes while waiting merges", reads: [[pytest("pending")], [pytest("pending")], [pytest("pass")]],
        code: 0, observed: 5, stderr: /\(not required\): passed\npass\tPytest\t/ },
      { name: "failed CI is reported by name", reads: [[lint, pytest("fail")]],
        code: 1, observed: 3, stderr: /\(not required\): failed\nfail\tPytest\tPytest\tpull_request\n/ },
      { name: "failed CI does not wait for the rest to finish", reads: [[pytest("fail"), observedCheck("slow", "pending")]],
        code: 1, observed: 3, stderr: /: failed\nfail\tPytest\t/ },
      { name: "cancelled CI is not a pass", reads: [[pytest("cancel")]],
        code: 1, observed: 3, stderr: /: failed\ncancel\tPytest\t/ },
      { name: "a rerun replaces the cancelled run it follows",
        reads: [[pytest("cancel")], [pytest("pending")], [pytest("pass")]],
        code: 0, observed: 5, stderr: /: passed\n/ },
      { name: "a dependent job that appears after the first one passed is still waited for",
        reads: [[lint], [lint, pytest("pending")], [lint, pytest("fail")]],
        code: 1, observed: 5, stderr: /: failed\nfail\tPytest\t/ },
      { name: "reads without CI do not count towards a pass",
        reads: [[claudeCheck("pass")], [claudeCheck("pass")], [lint], [lint, pytest("pending")], [lint, pytest("fail")]],
        code: 1, observed: 7, stderr: /: failed\nfail\tPytest\t/ },
      { name: "a pass that is not repeated before the limit is not finished",
        reads: [[pytest("pending")], [pytest("pending")], [pytest("pass")]],
        env: { JHW_PR_CHECKS_ATTEMPTS: "3" }, code: 1, observed: 3, stderr: /: not finished\npass\tPytest\t/ },
      { name: "no check at all merges", reads: [[]], code: 0, observed: 3, stderr: /\(not required\): none reported$/m },
      { name: "a check that registers late is not mistaken for none", reads: [[], [pytest("pending")], [pytest("fail")]],
        code: 1, observed: 5, stderr: /: failed\nfail\tPytest\t/ },
      { name: "skipped jobs do not block", reads: [[lint, observedCheck("audit", "skipping")]],
        code: 0, observed: 3, stderr: /: passed\npass\tCI\tlint\tpull_request\nskipping\tCI\taudit\t/ },
      { name: "AI review workflows are listed without being judged",
        reads: [[claudeCheck("fail"), geminiCheck("pending"), opencodeCheck("cancel"), pytest("pass")]],
        code: 0, observed: 3, stderr: /: passed\npass\tPytest\t.*\nnot judged \(fail\)\tClaude Code Review\t/ },
      { name: "AI review workflows alone count as no CI", reads: [[claudeCheck("pass"), geminiCheck("fail")]],
        code: 0, observed: 3, stderr: /: none reported\nnot judged \(fail\)\tGemini Auto PR Review\t/ },
      { name: "an AI job name in another workflow is still CI",
        reads: [[observedCheck("claude-review / claude-review", "fail", "CI")]],
        code: 1, observed: 3, stderr: /: failed\nfail\tCI\tclaude-review/ },
      { name: "an external status without a workflow is CI", reads: [[observedCheck("vendor/build", "fail", "", "")]],
        code: 1, observed: 3, stderr: /: failed\nfail\t-\tvendor\/build\t-$/m },
      { name: "unreadable checks never merge", reads: ["unreadable"],
        code: 1, observed: 3, stderr: /HTTP 502[\s\S]*could not be read$/m },
      { name: "one unreadable answer is read again", reads: ["unreadable", [pytest("pass")]],
        code: 0, observed: 4, stderr: /: passed\n/ },
      { name: "an unknown bucket never merges and shows the answer", reads: [[pytest("surprise")]],
        code: 1, observed: 3, stderr: /unexpected PR check list: .*surprise[\s\S]*could not be read$/m },
      { name: "a control character in a check name cannot forge a row", reads: [[pytest("pass"),
        observedCheck("x\nfail\tPytest", "pass")]], code: 0, observed: 3, stderr: /^pass\tCI\tx fail Pytest\t/m },
      { name: "a head change outranks its CI result", reads: [[pytest("fail")]],
        state: { headAfterRequiredChecks: oldHead }, code: 3, observed: 3, stderr: /PR head changed after review$/m },
      { name: "a base change during the wait is still seen", reads: [[pytest("pass")]],
        state: { baseOidAfterRequiredChecks: oldBaseOid }, code: 3, observed: 3, stderr: /PR base changed after review$/m },
      { name: "a base protected during the wait is still seen", reads: [[pytest("pass")]],
        state: { stateAfterCheckRead: { branchMetadata: { protected: true, protection: { enabled: true } } } },
        code: 3, observed: 3, stderr: /the base no longer allows a direct merge$/m },
      { name: "a ruleset added during the wait is still seen", reads: [[pytest("pass")]],
        state: { stateAfterCheckRead: { effectiveRules: [{ type: "pull_request", parameters: {} }] } },
        code: 3, observed: 3, stderr: /the base no longer allows a direct merge$/m },
    ];
    for (const { name, reads, state = {}, env = {}, code, observed, stderr } of ciMergeCases) {
      const attempt = await runResult(baseState({ prHead: currentHead, observedCheckReads: reads, ...state }),
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge skip`, env);
      assert.equal(attempt.code, code, `${name}: ${attempt.stderr}`);
      assert.equal(attempt.state.prMerged, code === 0, name);
      assert.equal(attempt.log.some((args) => args[0] === "git" && args[1] === "push"), code === 0, name);
      assert.match(attempt.stderr, stderr, name);
      assert.equal(observedReads(attempt), observed, name);
      assert.deepEqual(attempt.log.filter((args) => args[0] === "sleep"),
        Array(observed - 1).fill(["sleep", "15"]), name);
    }
    for (const env of [
      { JHW_PR_CHECKS_ATTEMPTS: "2" }, { JHW_PR_CHECKS_ATTEMPTS: "1000" }, { JHW_PR_CHECKS_ATTEMPTS: "a[$(id)]" },
      { JHW_PR_CHECKS_INTERVAL: "61" }, { JHW_PR_CHECKS_INTERVAL: "-1" },
    ]) {
      const invalidLimit = await runResult(baseState({ prHead: currentHead, observedCheckReads: [[pytest("pass")]] }),
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge skip`, env);
      assert.equal(invalidLimit.code, 2, JSON.stringify(env));
      assert.match(invalidLimit.stderr, /^invalid JHW_PR_CHECKS_/m);
      assert.equal(invalidLimit.state.prMerged, false);
    }
    assert.match(prText, /JHW_PR_CHECKS_ATTEMPTS:-160\}" interval="\$\{JHW_PR_CHECKS_INTERVAL:-15\}/,
      "the default limit must stay above the slowest observed CI run");
    const protectedBaseMerge = await runResult(
      baseState({
        prHead: currentHead,
        observedCheckReads: [[pytest("pending")]],
        branchMetadata: { protected: true, protection: { enabled: true } },
      }),
      `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge skip`,
    );
    assert.equal(protectedBaseMerge.code, 3);
    assert.equal(observedReads(protectedBaseMerge), 0, "a base that needs a manual merge must not wait for CI first");

    const requiredCheckRegistrationGap = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        branchMetadata: {
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: {
              enforcement_level: "non_admins",
              contexts: ["ci/test"],
              checks: [{ context: "ci/test", app_id: 17 }],
            },
          },
        },
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(requiredCheckRegistrationGap.code, 1,
      "a configured required check that has not registered yet must fail closed");

    const requiredCheckMetadataUnavailable = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        failEndpoints: ["/branches/main"],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(requiredCheckMetadataUnavailable.code, 1,
      "unavailable protection metadata must fail closed");

    const requiredCheckRulesetPresent = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        effectiveRules: [{
          type: "required_status_checks",
          ruleset_source_type: "Repository",
          ruleset_source: "example/repo",
          ruleset_id: 42,
          parameters: {
            do_not_enforce_on_create: false,
            required_status_checks: [{ context: "ci/ruleset", integration_id: 17 }],
            strict_required_status_checks_policy: true,
          },
        }],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(requiredCheckRulesetPresent.code, 1,
      "an effective ruleset-required status check must fail closed before it reports");

    const requiredWorkflowRulesetPresent = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        effectiveRules: [{
          type: "workflows",
          ruleset_source_type: "Organization",
          ruleset_source: "example",
          ruleset_id: 43,
          parameters: {
            do_not_enforce_on_create: false,
            workflows: [{ path: ".github/workflows/policy.yml", repository_id: 99 }],
          },
        }],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(requiredWorkflowRulesetPresent.code, 1,
      "an effective required-workflow rule must fail closed before it reports");

    const reviewOnlyProtection = await run(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        branchMetadata: {
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: {
              enforcement_level: "off",
              contexts: [],
              checks: [],
            },
          },
        },
        effectiveRules: [{
          type: "pull_request",
          ruleset_source_type: "Repository",
          ruleset_source: "example/repo",
          ruleset_id: 44,
          parameters: { required_approving_review_count: 1 },
        }],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(reviewOnlyProtection.state.prHead, currentHead,
      "review-only classic/ruleset protection must not invent a required status check");

    const nonCiEffectiveRules = await run(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        effectiveRules: [
          {
            type: "commit_message_pattern",
            ruleset_source_type: "Repository",
            ruleset_source: "example/repo",
            ruleset_id: 45,
            parameters: { operator: "starts_with", pattern: "feat:" },
          },
          {
            type: "required_signatures",
            ruleset_source_type: "Organization",
            ruleset_source: "example",
            ruleset_id: 46,
          },
        ],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(nonCiEffectiveRules.state.prHead, currentHead,
      "effective non-CI rules must not block an authoritatively empty status-check gate");

    const malformedClassicMetadata = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        branchMetadata: {
          protected: false,
          protection: {
            enabled: false,
            required_status_checks: { enforcement_level: "off", contexts: [] },
          },
        },
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(malformedClassicMetadata.code, 1,
      "malformed classic status-check metadata must fail closed");

    const malformedEffectiveRules = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        effectiveRules: [{ type: "required_status_checks", parameters: {} }],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(malformedEffectiveRules.code, 1,
      "malformed effective rule metadata must fail closed");

    const effectiveRuleMetadataUnavailable = await runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        failEndpoints: ["/rules/branches/main"],
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(effectiveRuleMetadataUnavailable.code, 1,
      "unavailable effective-rule metadata must fail closed");

    // #436: GitHub refuses the lookup with this exact answer when the plan has no rulesets for a private repository.
    const withoutRequiredChecks = (overrides) => runResult(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
        ...overrides,
      }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    const planWithoutRulesets = await withoutRequiredChecks({ effectiveRulesError: [rulesetPlanRefusal] });
    assert.equal(planWithoutRulesets.code, 0, planWithoutRulesets.stderr);
    assert.match(planWithoutRulesets.stderr, /rulesets: not available for example\/repo on its GitHub plan/);
    assert.match(planWithoutRulesets.stderr, /required CI: none configured for main/);
    for (const [name, effectiveRulesError] of otherRulesetRefusals) {
      const refused = await withoutRequiredChecks({ effectiveRulesError });
      assert.equal(refused.code, 1, `${name} must still fail closed`);
      assert.doesNotMatch(refused.stderr, /rulesets: not available/, name);
    }
    const classicChecksOnThatPlan = await withoutRequiredChecks({
      effectiveRulesError: [rulesetPlanRefusal],
      branchMetadata: {
        protected: true,
        protection: {
          enabled: true,
          required_status_checks: { enforcement_level: "everyone", contexts: ["build"], checks: [] },
        },
      },
    });
    assert.equal(classicChecksOnThatPlan.code, 1, "a classic required check must still be honored");

    const noRequiredChecksStrictMode = await run(
      baseState({
        prHead: currentHead,
        requiredChecksExit: 1,
        requiredChecksMessage: "no required checks reported on the 'task/example' branch\n",
      }),
      [
        "set -e",
        `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
        "printf 'strict-ok\\n'",
      ].join("\n"),
    );
    assert.match(noRequiredChecksStrictMode.stderr, /required CI: none configured for main/);
    assert.equal(noRequiredChecksStrictMode.stdout, "strict-ok\n",
      "the expected gh status 1 path must remain inspectable under set -e");
    const changedDuringChecks = await runResult(
      baseState({ prHead: currentHead, headAfterRequiredChecks: oldHead }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(changedDuringChecks.code, 3,
      "a head change during required checks must invalidate all collected results");
    const baseChangedDuringChecks = await runResult(
      baseState({ prHead: currentHead, baseAfterRequiredChecks: "release" }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(baseChangedDuringChecks.code, 3,
      "a base change during required checks must invalidate the policy scope");
    const baseOidChangedDuringChecks = await runResult(
      baseState({ prHead: currentHead, baseOidAfterRequiredChecks: oldBaseOid }),
      `jhw_pr_wait_required_checks 42 ${currentHead} ${currentBaseOid}`,
    );
    assert.equal(baseOidChangedDuringChecks.code, 3,
      "a base branch advance during required checks must invalidate the reviewed diff");

    const emptyReviewMerge = await runResult(
      baseState({ prHead: currentHead }),
      `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request`,
    );
    assert.notEqual(emptyReviewMerge.code, 0,
      "explicit review must not merge when no reviewer reached CLEAN");
    assert.equal(emptyReviewMerge.state.prMerged, false);

    const unbackedCodexClean = await runResult(
      baseState({ prHead: currentHead }),
      [
        "ROUND_EXPECTED_REVIEWERS=codex; ROUND_PLANNED_REVIEWERS=codex",
        "export ROUND_EXPECTED_REVIEWERS ROUND_PLANNED_REVIEWERS",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
      ].join("\n"),
    );
    assert.notEqual(unbackedCodexClean.code, 0,
      "a caller-supplied Codex CLEAN without an ordinary v1 result receipt must fail closed");
    assert.equal(unbackedCodexClean.state.prMerged, false);

    const anonymousManagedStatus = await runResult(
      baseState({ prHead: currentHead }),
      `ROUND_EXPECTED_REVIEWERS=gemini; export ROUND_EXPECTED_REVIEWERS; jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request CLEAN`,
    );
    assert.notEqual(anonymousManagedStatus.code, 0,
      "an anonymous CLEAN must not satisfy the named managed Gemini reviewer");
    assert.equal(anonymousManagedStatus.state.prMerged, false);

    const substitutedManagedStatus = await runResult(
      baseState({ prHead: currentHead }),
      `ROUND_EXPECTED_REVIEWERS=gemini; export ROUND_EXPECTED_REVIEWERS; jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request gemini-code-assist=CLEAN`,
    );
    assert.notEqual(substitutedManagedStatus.code, 0,
      "Gemini Code Assist CLEAN must not replace a missing managed Gemini status");
    assert.equal(substitutedManagedStatus.state.prMerged, false);

    const namedManagedStatus = await runResult(
      baseState({ prHead: currentHead }),
      "ROUND_EXPECTED_REVIEWERS=gemini; export ROUND_EXPECTED_REVIEWERS; jhw_pr_merge_review_gate request gemini=CLEAN",
    );
    assert.equal(namedManagedStatus.code, 0,
      "a named managed Gemini CLEAN must satisfy only its own expected row");
    const malformedNamedStatuses = await run(
      baseState({ prHead: currentHead }),
      [
        "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini'; export ROUND_EXPECTED_REVIEWERS",
        "if jhw_pr_merge_review_gate request codex=CLEAN; then echo unsafe-missing-merge; else echo missing-merge-blocked; fi",
        "ROUND_EXPECTED_REVIEWERS=gemini; export ROUND_EXPECTED_REVIEWERS",
        "if jhw_pr_merge_review_gate request gemini=CLEAN gemini=CLEAN; then echo unsafe-duplicate-merge; else echo duplicate-merge-blocked; fi",
        "ROUND_EXPECTED_REVIEWERS=$'gemini\\ngemini'; export ROUND_EXPECTED_REVIEWERS",
        "if jhw_pr_merge_review_gate request gemini=CLEAN; then echo unsafe-duplicate-expected; else echo duplicate-expected-blocked; fi",
        "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini'; export ROUND_EXPECTED_REVIEWERS",
        "if ship_auto_fix_push_ready codex=FEEDBACK; then echo unsafe-missing-autofix; else echo missing-autofix-blocked; fi",
        "ROUND_EXPECTED_REVIEWERS=codex; export ROUND_EXPECTED_REVIEWERS",
        "if ship_auto_fix_push_ready codex=FEEDBACK codex=CLEAN; then echo unsafe-duplicate-autofix; else echo duplicate-autofix-blocked; fi",
      ].join("\n"),
    );
    assert.equal(malformedNamedStatuses.stdout,
      "missing-merge-blocked\nduplicate-merge-blocked\nduplicate-expected-blocked\nmissing-autofix-blocked\nduplicate-autofix-blocked\n",
      "merge and auto-fix gates must reject missing or duplicate named reviewer rows");
    await writeFile(geminiConfigPath, disabledGeminiCodeAssistConfig);
    const disabledAppStatus = await runResult(
      baseState({ prHead: currentHead }),
      "ROUND_EXPECTED_REVIEWERS=gemini-code-assist; export ROUND_EXPECTED_REVIEWERS; jhw_pr_merge_review_gate request gemini-code-assist=CLEAN",
    );
    assert.notEqual(disabledAppStatus.code, 0,
      "a disabled App artifact must not become an expected merge-gate status");

    const noEligibleReviewMerge = await runResult(
      baseState({
        prHead: currentHead,
        workflowStates: {
          "claude-code-review.yml": "disabled_manually",
          "gemini-auto-review.yml": "disabled_manually",
          "opencode-auto-review.yml": "disabled_manually",
        },
        appComments: [],
        appPullComments: [],
        appRequestComments: [],
        appReviews: [],
        appPrReactions: [],
      }),
      [
        "jhw_pr_prepare_review_plan request",
        "printf 'available=%s\\neligible=%s\\n' \"$JHW_PR_AVAILABLE_WORKFLOWS\" \"$JHW_PR_ELIGIBLE_APPS\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request`,
      ].join("\n"),
    );
    assert.notEqual(noEligibleReviewMerge.code, 0);
    assert.match(noEligibleReviewMerge.stdout, /^available=$/m);
    assert.match(noEligibleReviewMerge.stdout, /^eligible=$/m);
    assert.equal(noEligibleReviewMerge.state.prMerged, false,
      "an all-unavailable preflight must not become a vacuous CLEAN merge");
    assert.equal(
      noEligibleReviewMerge.log.some((args) => args[0] === "pr" && args[1] === "merge"),
      false,
    );

    const nonCleanReviewMerge = await runResult(
      baseState({ prHead: currentHead }),
      `ROUND_EXPECTED_REVIEWERS=$'codex\ngemini'; export ROUND_EXPECTED_REVIEWERS; jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN gemini=UNAVAILABLE`,
    );
    assert.notEqual(nonCleanReviewMerge.code, 0,
      "every planned reviewer status must be CLEAN before merge");
    assert.equal(nonCleanReviewMerge.state.prMerged, false);

    const autoDisabledMerge = await runResult(
      baseState({ prHead: currentHead }),
      `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge auto=false`,
    );
    assert.notEqual(autoDisabledMerge.code, 0,
      "auto=false must require an explicit --no-review exemption before merge");
    assert.equal(autoDisabledMerge.state.prMerged, false);

    const atomicMerge = await run(
      baseState(withDirectCodexReceipt({ prHead: currentHead, prHeadRefName: "feature/reviewed-head" })),
      `ROUND_EXPECTED_REVIEWERS=$'codex\nclaude'; ROUND_PLANNED_REVIEWERS="$ROUND_EXPECTED_REVIEWERS"; export ROUND_EXPECTED_REVIEWERS ROUND_PLANNED_REVIEWERS; jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN claude=CLEAN`,
    );
    assert.equal(atomicMerge.state.prMerged, true);
    assert.deepEqual(
      atomicMerge.log.filter((args) => args[0] === "git" && args[1] === "push" && args.includes("--atomic")),
      [[
        "git", "push", "--atomic",
        `--force-with-lease=refs/heads/main:${currentBaseOid}`,
        `--force-with-lease=refs/heads/feature/reviewed-head:${currentHead}`,
        "origin", `${mergeCommit}:refs/heads/main`,
        `${mergeCommit}:refs/heads/feature/reviewed-head`,
      ]],
    );
    assert.deepEqual(
      atomicMerge.log.filter((args) =>
        args[0] === "git" && args[1] === "push" && !args.includes("--atomic") &&
        args.includes(":refs/heads/feature/reviewed-head")),
      [[
        "git", "push",
        `--force-with-lease=refs/heads/feature/reviewed-head:${mergeCommit}`,
        "origin", ":refs/heads/feature/reviewed-head",
      ]],
      "the head branch may be deleted only after GitHub confirms the exact merge commit",
    );
    assert.equal(atomicMerge.state.remoteBranchDeleted, true);

    const taskRetainedMerge = await run(
      baseState(withDirectCodexReceipt({ prHead: currentHead })),
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.equal(taskRetainedMerge.state.prMerged, true);
    assert.notEqual(taskRetainedMerge.state.remoteBranchDeleted, true,
      "an active Task merge must retain the remote head until Task completion evidence is recorded");
    assert.match(taskRetainedMerge.stdout, /head branch retained for completion evidence/);

    const explicitlyRetainedMerge = await run(
      baseState(withDirectCodexReceipt({ prHead: currentHead, prHeadRefName: "feature/task-evidence" })),
      `JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK=true; export JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK; ${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.equal(explicitlyRetainedMerge.state.prMerged, true);
    assert.notEqual(explicitlyRetainedMerge.state.remoteBranchDeleted, true,
      "the explicit Task retention flag must preserve a noncanonical Task branch");

    const invalidTaskRetention = await runResult(
      baseState({ prHead: currentHead }),
      `JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK=1; export JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK; ${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.equal(invalidTaskRetention.code, 2);
    assert.equal(invalidTaskRetention.state.prMerged, false,
      "an invalid Task retention selector must fail before any merge mutation");

    assert.deepEqual(afterPush(atomicMerge.log).filter((args) => args[0] === "sleep"), [],
      "an immediate GitHub confirmation must not wait");

    const mergeAndReport = [
      `JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK=false; export JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK; ${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
      "printf 'rc=%s delete=%s commit=%s\\n' \"$?\" \"$JHW_PR_BRANCH_DELETE_STATUS\" \"$JHW_PR_MERGE_COMMIT\"",
    ].join("\n");
    const atomicPushes = (result) =>
      result.log.filter((args) => args[0] === "git" && args[1] === "push" && args.includes("--atomic"));
    const branchDeletes = (result) =>
      result.log.filter((args) => args[0] === "git" && args[1] === "push" &&
        args.includes(":refs/heads/task/f28bfecee9de-jhw7500-jhw-notion-99"));

    const delayedConfirmation = await run(
      baseState(withDirectCodexReceipt({ prHead: currentHead, mergeConfirmDelayPolls: 2 })),
      mergeAndReport,
    );
    assert.notEqual(delayedConfirmation.state.remoteBranchDeleted, true,
      "false must preserve a canonical Task head");
    assert.match(delayedConfirmation.stdout, new RegExp(`^rc=0 delete=RETAINED commit=${mergeCommit}$`, "m"),
      "a lagging GitHub merge record must still complete once confirmed");
    assert.deepEqual(afterPush(delayedConfirmation.log).filter((args) => args[0] === "sleep"),
      [["sleep", "3"], ["sleep", "3"]]);

    const rejectedCleanup = await run(
      baseState(withDirectCodexReceipt({ prHead: currentHead, prHeadRefName: "feature/reviewed-head", failBranchDelete: true })),
      mergeAndReport,
    );
    assert.equal(rejectedCleanup.state.prMerged, true);
    assert.ok(rejectedCleanup.log.some((args) => args.includes(":refs/heads/feature/reviewed-head")),
      "false must allow cleanup of a confirmed ordinary branch");
    assert.match(rejectedCleanup.stdout, new RegExp(`^rc=0 delete=RETAINED commit=${mergeCommit}$`, "m"),
      "a confirmed merge stays complete even when head cleanup is rejected");
    assert.notEqual(rejectedCleanup.state.remoteBranchDeleted, true);

    for (const [name, overrides] of [
      ["GitHub never records the indirect merge", { githubIgnoresIndirectMerge: true, prClosedUnmerged: true }],
      ["GitHub merge state is unavailable", { failMergeConfirmQuery: true }],
      ["GitHub records a different merge commit", { confirmedMergeCommit: "f".repeat(40) }],
    ]) {
      const unconfirmed = await run(baseState(withDirectCodexReceipt({ prHead: currentHead, ...overrides })), mergeAndReport);
      assert.match(unconfirmed.stdout, new RegExp(`^rc=4 delete=RETAINED commit=${mergeCommit}$`, "m"),
        `${name} must not be reported as a completed merge`);
      assert.equal(unconfirmed.state.prBaseOid, mergeCommit,
        `${name} leaves the reviewed merge commit on base`);
      assert.match(unconfirmed.stderr, new RegExp(`${mergeCommit}.*main`),
        `${name} must name the merge commit already on base`);
      assert.match(unconfirmed.stderr, /not confirmed as MERGED/);
      assert.equal(atomicPushes(unconfirmed).length, 1, `${name} must not re-push the merge commit`);
      assert.deepEqual(branchDeletes(unconfirmed), [], `${name} must not delete the head branch`);
      assert.notEqual(unconfirmed.state.remoteBranchDeleted, true);
      assert.ok(afterPush(unconfirmed.log).filter((args) => args[0] === "sleep").length <= 9,
        `${name} must stop polling within the bound`);
    }

    const mergeQueueBranch = await runResult(
      baseState({
        prHead: currentHead,
        effectiveRules: [{
          type: "merge_queue",
          ruleset_source_type: "Repository",
          ruleset_source: "example/repo",
          ruleset_id: 46,
          parameters: { grouping_strategy: "ALLGREEN" },
        }],
      }),
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.notEqual(mergeQueueBranch.code, 0,
      "a merge-queue branch must be rejected before the reviewed base can drift in queue");
    assert.equal(mergeQueueBranch.state.prMerged, false);
    assert.equal(
      mergeQueueBranch.log.some((args) => args[0] === "pr" && args[1] === "merge"),
      false,
      "merge-queue rejection must happen before an atomic merge push",
    );

    for (const [name, overrides] of [
      ["classic branch protection", {
        branchMetadata: {
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: {
              enforcement_level: "non_admins",
              contexts: [],
              checks: [],
            },
          },
        },
      }],
      ["non-queue active rule", {
        effectiveRules: [{
          type: "required_signatures",
          ruleset_source_type: "Repository",
          ruleset_source: "example/repo",
          ruleset_id: 47,
        }],
      }],
      ["disabled merge commits", { mergeCommitAllowed: false }],
    ]) {
      const policyManagedBase = await runResult(
        baseState({ prHead: currentHead, ...overrides }),
        `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
      );
      assert.equal(policyManagedBase.code, 3, `${name} must require a manual policy-aware merge`);
      assert.equal(policyManagedBase.state.prMerged, false);
    }

    for (const [name, overrides] of [
      ["unavailable classic", { failEndpoints: ["/branches/main"] }],
      ["malformed classic", { branchMetadata: { protected: "false" } }],
      ["unavailable ruleset", { failEndpoints: ["/rules/branches/main"] }],
      ["malformed ruleset", { effectiveRules: [{ type: 7 }] }],
    ]) {
      const uncertainBranchPolicy = await runResult(
        baseState({ prHead: currentHead, ...overrides }),
        `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
      );
      assert.notEqual(uncertainBranchPolicy.code, 0,
        `${name} atomic branch-policy metadata must fail closed`);
      assert.equal(uncertainBranchPolicy.state.prMerged, false);
      assert.equal(
        uncertainBranchPolicy.log.some((args) =>
          args[0] === "git" && args[1] === "push" && args.includes("--atomic")),
        false,
        `${name} branch-policy metadata must fail before an atomic merge push`,
      );
    }

    // #436: without rulesets on the plan the other merge checks still decide.
    const mergeOnThatPlan = (overrides) => runResult(
      baseState(withDirectCodexReceipt({
        prHead: currentHead, effectiveRulesError: [rulesetPlanRefusal], ...overrides,
      })),
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    const mergedOnThatPlan = await mergeOnThatPlan({ observedCheckReads: [[observedCheck("lint", "pass")]] });
    assert.equal(mergedOnThatPlan.code, 0, mergedOnThatPlan.stderr);
    assert.equal(mergedOnThatPlan.state.prMerged, true);
    for (const [name, code, overrides] of [
      ["failed CI", 1, { observedCheckReads: [[observedCheck("lint", "fail")]] }],
      ["classic protection", 3, { branchMetadata: { protected: true, protection: { enabled: true } } }],
      ["disabled merge commits", 3, { mergeCommitAllowed: false }],
      ...otherRulesetRefusals.map(([refusal, effectiveRulesError]) => [refusal, 1, { effectiveRulesError }]),
    ]) {
      const refused = await mergeOnThatPlan(overrides);
      assert.equal(refused.code, code, `${name}: ${refused.stderr}`);
      assert.equal(refused.state.prMerged, false, name);
      assert.deepEqual(atomicPushes(refused), [], `${name} must stop before the merge push`);
    }

    const mergeRace = await runResult(
      baseState(withDirectCodexReceipt({ prHead: currentHead, headBeforeAtomicPush: oldHead })),
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.notEqual(mergeRace.code, 0,
      "a remote head change immediately before merge must reject the merge atomically");
    assert.equal(mergeRace.state.prMerged, false);

    const baseOidMergeRace = await runResult(
      baseState({ prHead: currentHead, baseOidBeforeView: oldBaseOid }),
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.equal(baseOidMergeRace.code, 3,
      "a base OID change before merge must invalidate the reviewed diff");
    assert.equal(baseOidMergeRace.state.prMerged, false);

    const baseOidAtMergeRace = await runResult(
      baseState(withDirectCodexReceipt({ prHead: currentHead, baseOidBeforeAtomicPush: oldBaseOid })),
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.notEqual(baseOidAtMergeRace.code, 0,
      "a base OID change after the final read must be rejected by the merge operation itself");
    assert.equal(baseOidAtMergeRace.state.prMerged, false,
      "the merge path must bind the reviewed base OID atomically");

    const staleMergeRef = await runResult(
      baseState(withDirectCodexReceipt({ prHead: currentHead, mergeParents: [currentBaseOid, oldHead] })),
      `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
    );
    assert.equal(staleMergeRef.code, 3,
      "the GitHub merge ref must have the exact reviewed base and head as its two parents");
    assert.equal(staleMergeRef.state.prMerged, false);

    for (const [name, overrides] of [
      ["cross-repository head", { isCrossRepository: true }],
      ["mismatched fetch remote", { originFetchUrls: ["https://github.com/example/other.git"] }],
      ["multiple push remotes", {
        originPushUrls: [
          "https://github.com/example/repo.git",
          "https://github.com/example/mirror.git",
        ],
      }],
    ]) {
      const unsafeAtomicRemote = await runResult(
        baseState(withDirectCodexReceipt({ prHead: currentHead, ...overrides })),
        `${namedCodexReview}jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
      );
      assert.notEqual(unsafeAtomicRemote.code, 0, `${name} must fail closed`);
      assert.equal(unsafeAtomicRemote.state.prMerged, false);
      assert.equal(
        unsafeAtomicRemote.log.some((args) =>
          args[0] === "git" && args[1] === "push" && args.includes("--atomic")),
        false,
        `${name} must be rejected before the atomic push`,
      );
    }

    for (const method of ["squash", "rebase"]) {
      const unsupportedAtomicMethod = await runResult(
        baseState({ prHead: currentHead }),
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} ${method} request CLEAN`,
      );
      assert.equal(unsupportedAtomicMethod.code, 3,
        `${method} must be rejected when it cannot bind the reviewed base atomically`);
      assert.equal(unsupportedAtomicMethod.state.prMerged, false);
    }

    const explicitSkipMerge = await run(
      baseState({ prHead: currentHead }),
      `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge skip`,
    );
    assert.equal(explicitSkipMerge.state.prMerged, true,
      "explicit --no-review remains the sole zero-review merge exemption");
  });

  section("wait plan and review triggers", async () => {
    const skipWaitPlan = await run(baseState(), "jhw_pr_mode_wait_plan skip true");
    assert.equal(
      skipWaitPlan.stdout,
      "required-checks\ntarget-if-requested\nverify-current-head\nverify-mergeability\n",
    );
    assert.equal(countPosts(skipWaitPlan), 0);
    assert.equal(skipWaitPlan.log.filter(isWorkflowDispatch).length, 0);
    assert.doesNotMatch(skipWaitPlan.stdout, /ai-wait/);
    assert.equal(
      (await run(baseState(), "jhw_pr_mode_wait_plan request false")).stdout,
      "managed-workflows\napps\nai-wait\nrequired-checks\ntarget-if-requested\nverify-current-head\nverify-mergeability\n",
    );
    assert.equal(
      (await run(baseState(), "jhw_pr_mode_wait_plan auto true")).stdout,
      "event-workflows\napps\nai-wait\nrequired-checks\ntarget-if-requested\nverify-current-head\nverify-mergeability\n",
    );
    assert.equal(
      (await run(baseState(), "jhw_pr_mode_wait_plan auto false")).stdout,
      skipWaitPlan.stdout,
    );

    assert.equal(
      (await run(baseState(), `jhw_pr_reviewed_receipt ${currentHead}`)).stdout.trim(),
      `- Reviewed: ${currentHead}`,
    );
    assert.notEqual((await runResult(baseState(), "jhw_pr_reviewed_receipt HEAD")).code, 0);

    const idempotent = await run(
      baseState({
        issueComments: [
          { id: 55, actor: "jhw7500", createdAt: requestCreatedAt, body: "unrelated comment" },
        ],
      }),
      [
        "ship_codex_trigger",
        "printf 'first=%s,%s,%s,%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_REQUEST_COMMENT_ID\" \"$SHIP_CODEX_REQUESTED_AT\" \"$SHIP_CODEX_REQUEST_CREATED\"",
        "ship_codex_trigger",
        "printf 'second=%s,%s,%s,%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_REQUEST_COMMENT_ID\" \"$SHIP_CODEX_TARGET_HEAD\" \"$SHIP_CODEX_REQUEST_CREATED\"",
      ].join("\n"),
    );
    assert.match(idempotent.stdout, new RegExp(`first=STARTED,9002,${requestCreatedAt},true`));
    assert.match(idempotent.stdout, new RegExp(`second=STARTED,9002,${currentHead},false`));
    assert.equal(idempotent.log.filter((args) => args.includes("POST")).length, 1,
      "a round/head must create exactly one Codex request");
    assert.ok(
      idempotent.state.issueComments.find((item) => item.id === 9002).body.startsWith(genericCodexBody),
      "auto-fix rounds must create the same canonical head-scoped Codex request as the first round",
    );
    assert.match(idempotent.roundState, /request_comment_id=9002/);
    assert.match(idempotent.roundState, new RegExp(`requested_at=${requestCreatedAt}`));
    assert.match(idempotent.roundState, new RegExp(`target_head=${currentHead}`));
    assert.match(idempotent.roundState, new RegExp(`target_base_oid=${currentBaseOid}`));

    await writeFile(roundStateVictimPath, "victim-data\n");
    await run(
      baseState(),
      [
        "ln -s \"$JHW_STATE_VICTIM\" \"${SHIP_ROUND_STATE_FILE}.$$\"",
        "ship_codex_trigger",
      ].join("\n"),
      { JHW_STATE_VICTIM: roundStateVictimPath },
    );
    assert.equal(await readFile(roundStateVictimPath, "utf8"), "victim-data\n",
      "a predictable temporary-state symlink must never overwrite its target");
    assert.equal(lstatSync(roundStatePath).isSymbolicLink(), false,
      "the committed round state must remain a regular file after a symlink attack");

    const failedPost = await run(
      baseState({ failPost: true }),
      "ship_codex_trigger\nprintf '%s,%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_TRIGGER_REASON\"",
    );
    assert.equal(failedPost.stdout.trim(), "TRIGGER_FAILED,request_post_failed");

    const duplicate = await run(
      baseState({
        issueComments: [
          { id: 10, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
          { id: 11, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
        ],
      }),
      "ship_codex_trigger\nprintf '%s,%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_TRIGGER_REASON\"",
    );
    assert.equal(duplicate.stdout.trim(), "TRIGGER_FAILED,duplicate_request_marker");
    assert.equal(duplicate.log.filter((args) => args.includes("POST")).length, 0);

    const parseableMalformedRequestTimestamp = await run(
      baseState({
        issueComments: [{
          id: 16,
          actor: "jhw7500",
          createdAt: "1970-01-01",
          body: requestBody,
        }],
      }),
      "ship_codex_trigger\nprintf '%s,%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_TRIGGER_REASON\"",
    );
    assert.equal(parseableMalformedRequestTimestamp.stdout.trim(), "TRIGGER_FAILED,invalid_request_timestamp",
      "a parseable non-RFC3339 request timestamp must fail before signal collection");

    const legacyCurrentHead = await run(
      baseState({
        issueComments: [
          { id: 12, actor: "jhw7500", createdAt: requestCreatedAt, body: legacyRequestBody },
        ],
      }),
      "ship_codex_trigger\nprintf '%s,%s\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_REQUEST_COMMENT_ID\"",
    );
    assert.equal(legacyCurrentHead.stdout.trim(), "STARTED,9002");
    assert.equal(legacyCurrentHead.log.filter((args) => args.includes("POST")).length, 1,
      "a legacy marker without the current base OID must be replaced");

    const legacyOldHead = await run(
      baseState({
        issueComments: [
          { id: 13, actor: "jhw7500", createdAt: requestCreatedAt, body: oldLegacyRequestBody },
        ],
      }),
      "ship_codex_trigger",
    );
    assert.equal(legacyOldHead.log.filter((args) => args.includes("POST")).length, 1,
      "a legacy marker for an old head must not suppress the current request");

    const mixedDuplicate = await run(
      baseState({
        issueComments: [
          { id: 14, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody },
          { id: 15, actor: "jhw7500", createdAt: requestCreatedAt, body: legacyRequestBody },
        ],
      }),
      "ship_codex_trigger\nprintf '%s,%s\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_TRIGGER_REASON\"",
    );
    assert.equal(mixedDuplicate.stdout.trim(), "STARTED,");
    assert.equal(mixedDuplicate.log.filter((args) => args.includes("POST")).length, 0);

    const bashThreeCompatible = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
      }),
      [
        "enable -n mapfile",
        "ship_codex_trigger",
        "printf '%s,%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_REQUEST_COMMENT_ID\"",
      ].join("\n"),
    );
    assert.equal(bashThreeCompatible.stdout.trim(), "STARTED,9002",
      "the trigger contract must run without Bash 4 mapfile support");
    assert.equal(bashThreeCompatible.log.filter((args) => args.includes("POST")).length, 0,
      "a Bash 3-compatible retry must reuse the existing marker without posting a duplicate");

    const bsdTimestamp = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
      }),
      "ship_codex_trigger\nprintf '%s,%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_REQUEST_COMMENT_ID\"",
      { FAKE_DATE_BSD_ONLY: "1" },
    );
    assert.equal(bsdTimestamp.stdout.trim(), "STARTED,9002",
      "GitHub timestamps must parse with the BSD date available on macOS");

    const dispatchCollisionRuns = [
      {
        id: 9309,
        attempt: 1,
        name: "Claude Code Review",
        head: currentHead,
        createdAt: requestCreatedAt,
        status: "in_progress",
        conclusion: "null",
        event: "pull_request",
      },
      {
        id: 9310,
        attempt: 1,
        name: "Claude Code Review",
        head: currentHead,
        createdAt: requestCreatedAt,
        status: "in_progress",
        conclusion: "null",
        event: "workflow_dispatch",
      },
    ];
    const manualDispatchCollision = await run(
      baseState({ runs: dispatchCollisionRuns }),
      "ship_workflow_trigger 'Claude Code Review'\nprintf '%s,%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_RUN_ID\" \"$SHIP_WORKFLOW_RUN_EVENT\"",
    );
    assert.equal(manualDispatchCollision.stdout.trim(), "STARTED,9309,pull_request",
      "a pull_request round must ignore a manual dispatch run that shares the timestamp");
    const rejectedDispatchEvent = await run(
      baseState({ runs: dispatchCollisionRuns }),
      "ship_workflow_trigger 'Claude Code Review'\nprintf '%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_TRIGGER_REASON\"",
      { JHW_PR_WORKFLOW_TRIGGER_EVENT: "workflow_dispatch" },
    );
    assert.equal(rejectedDispatchEvent.stdout.trim(), "TRIGGER_FAILED,workflow_trigger_event_missing",
      "workflow_dispatch is no longer a round trigger event");
    const rejectedDispatchPlan = await runResult(baseState(), "jhw_pr_prepare_review_plan request workflow_dispatch");
    assert.equal(rejectedDispatchPlan.code, 2,
      "review planning must reject the removed workflow_dispatch transport");
    assert.equal(rejectedDispatchPlan.log.filter(isWorkflowDispatch).length, 0);

    for (const runs of [
      [
        { id: 9310, attempt: 1, runNumber: 80, name: "Claude Code Review", head: currentHead, createdAt: requestCreatedAt, status: "completed", conclusion: "success" },
        { id: 9311, attempt: 1, runNumber: 81, name: "Claude Code Review", head: currentHead, createdAt: requestCreatedAt, status: "in_progress", conclusion: "null" },
      ],
      [
        { id: 9311, attempt: 1, runNumber: 81, name: "Claude Code Review", head: currentHead, createdAt: requestCreatedAt, status: "in_progress", conclusion: "null" },
        { id: 9310, attempt: 1, runNumber: 80, name: "Claude Code Review", head: currentHead, createdAt: requestCreatedAt, status: "completed", conclusion: "success" },
      ],
    ]) {
      const sameSecondWorkflowSequence = await run(
        baseState({ runs }),
        "ship_workflow_trigger 'Claude Code Review'\nprintf '%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_RUN_ID\"",
      );
      assert.equal(sameSecondWorkflowSequence.stdout.trim(), "STARTED,9311",
        "the higher workflow run number must select the later same-second event independent of API order");
    }

    const duplicateRunNumber = await run(
      baseState({
        runs: [9312, 9313].map((id) => ({
          id,
          attempt: 1,
          runNumber: 82,
          name: "Claude Code Review",
          head: currentHead,
          createdAt: requestCreatedAt,
          status: "in_progress",
          conclusion: "null",
        })),
      }),
      "ship_workflow_trigger 'Claude Code Review'\nprintf '%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_TRIGGER_REASON\"",
    );
    assert.equal(duplicateRunNumber.stdout.trim(), "TRIGGER_FAILED,ambiguous_current_head_runs",
      "different run IDs sharing one workflow run number must fail closed");

    const missingPollFloor = await run(
      baseState(),
      "ship_workflow_trigger 'Claude Code Review'\nprintf '%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_TRIGGER_REASON\"",
      { JHW_PR_WORKFLOW_RUN_FLOORS: "" },
    );
    assert.equal(missingPollFloor.stdout.trim(), "TRIGGER_FAILED,workflow_floor_missing",
      "workflow polling must fail closed when its pre-mutation run floor is unavailable");

    const workflowStarted = await run(
      baseState({
        runs: [
          { id: 1, attempt: 1, name: "Claude Code Review", head: oldHead, createdAt: "2026-08-29T00:02:00Z", status: "in_progress", conclusion: "null" },
          { id: 2, attempt: 1, name: "Claude Code Review", head: currentHead, createdAt: "2026-08-28T23:59:00Z", status: "completed", conclusion: "success" },
          { id: 3, attempt: 2, name: "Claude Code Review", head: currentHead, createdAt: "2026-08-29T00:02:00Z", status: "in_progress", conclusion: "null" },
        ],
      }),
      "ship_workflow_trigger 'Claude Code Review'\nprintf '%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_RUN_ID\"",
      { SHIP_NOW_EPOCH: String(startEpoch + 180) },
    );
    assert.equal(workflowStarted.stdout.trim(), "STARTED,3");

    const workflowPending = await run(
      baseState(),
      "ship_workflow_trigger 'Gemini Auto PR Review'\nprintf '%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\"",
      { SHIP_NOW_EPOCH: String(startEpoch + 179) },
    );
    assert.equal(workflowPending.stdout.trim(), "PENDING");

    const workflowMissing = await run(
      baseState(),
      "ship_workflow_trigger 'Gemini Auto PR Review'\nprintf '%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_TRIGGER_REASON\"",
      { SHIP_NOW_EPOCH: String(startEpoch + 180) },
    );
    assert.equal(workflowMissing.stdout.trim(), "TRIGGER_FAILED,current_head_run_missing");

    const slowPushCompletedAt = "2026-08-29T00:04:00Z";
    const slowPushEpoch = Date.parse(slowPushCompletedAt) / 1000;
    const workflowAfterSlowPush = await run(
      baseState(),
      "ship_workflow_trigger 'Gemini Auto PR Review'\nprintf '%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\"",
      {
        ROUND_PUSHED_AT: slowPushCompletedAt,
        SHIP_NOW_EPOCH: String(slowPushEpoch + 179),
      },
    );
    assert.equal(workflowAfterSlowPush.stdout.trim(), "PENDING",
      "workflow grace must start after a successful push, not at the pre-push filter timestamp");

    const workflowClockAdvances = await run(
      baseState(),
      [
        "ship_workflow_trigger 'Gemini Auto PR Review'",
        "printf 'first=%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\"",
        `printf '%s\\n' '${startEpoch + 180}' > \"$FAKE_DATE_EPOCH_FILE\"`,
        "ship_workflow_trigger 'Gemini Auto PR Review'",
        "printf 'second=%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_TRIGGER_REASON\"",
      ].join("\n"),
      { SHIP_NOW_EPOCH: "", FAKE_DATE_INITIAL_EPOCH: startEpoch + 179 },
    );
    assert.equal(
      workflowClockAdvances.stdout,
      "first=PENDING\nsecond=TRIGGER_FAILED,current_head_run_missing\n",
      "each poll must refresh the current clock before evaluating the trigger deadline",
    );

    const workflowLookupFailed = await run(
      baseState({ failEndpoints: ["/actions/runs?"] }),
      "ship_workflow_trigger 'Claude Code Review'\nprintf '%s,%s\\n' \"$SHIP_WORKFLOW_TRIGGER_STATUS\" \"$SHIP_WORKFLOW_TRIGGER_REASON\"",
    );
    assert.equal(workflowLookupFailed.stdout.trim(), "TRIGGER_FAILED,run_lookup_failed");

    const oldSignals = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [
          { actor: "chatgpt-codex-connector[bot]", commitId: oldHead, submittedAt: "2026-08-29T00:03:00Z", blocking: true },
        ],
        pullComments: [
          { actor: "chatgpt-codex-connector[bot]", commitId: currentHead, originalCommitId: oldHead, createdAt: "2026-08-29T00:04:00Z", blocking: true },
        ],
        issueReactions: [
          { actor: "chatgpt-codex-connector[bot]", content: "+1", createdAt: "2026-08-29T00:00:30Z" },
        ],
        commentReactions: [
          { actor: "chatgpt-codex-connector[bot]", content: "eyes", createdAt: "2026-08-29T00:02:00Z" },
        ],
      }),
      [
        "ship_codex_trigger",
        "ship_codex_signal_status",
        "printf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      ].join("\n"),
      { SHIP_NOW_EPOCH: String(requestEpoch + 300) },
    );
    assert.equal(oldSignals.stdout.trim(), "PENDING",
      "old-head review, remapped inline comment, and pre-request +1 must not terminate the round");

    const baseOidChangedDuringPoll = await run(
      baseState({
        prBaseOid: oldBaseOid,
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        commentReactions: [{
          id: 7200,
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: requestCreatedAt,
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(baseOidChangedDuringPoll.stdout.trim(), "FAILED,review_scope_changed",
      "a base OID change after the request must invalidate every collected App signal");

    const sameSecondUnscopedReaction = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        issueReactions: [{
          id: 8201,
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: requestCreatedAt,
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      { SHIP_NOW_EPOCH: String(requestEpoch + 300) },
    );
    assert.equal(sameSecondUnscopedReaction.stdout.trim(), "PENDING",
      "a PR-root reaction from the request timestamp second is not request-scoped and must remain pending");

    for (const [label, artifacts] of [
      ["review", {
        reviews: [{
          id: 5240,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: requestCreatedAt,
          body: "No P1 findings.",
        }],
      }],
      ["inline comment", {
        pullComments: [{
          id: 6240,
          actor: "chatgpt-codex-connector[bot]",
          reviewId: 0,
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: requestCreatedAt,
          body: "P1: stale same-second finding.",
        }],
      }],
    ]) {
      const sameSecondUnscopedArtifact = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          ...artifacts,
        }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
        { SHIP_NOW_EPOCH: String(requestEpoch + 300) },
      );
      assert.equal(sameSecondUnscopedArtifact.stdout.trim(), "PENDING",
        `a same-second ${label} without a request coordinate must remain out of scope`);
    }

    const laterUnscopedReaction = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        issueReactions: [{
          id: 8202,
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: "2026-08-29T00:02:01Z",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(laterUnscopedReaction.stdout.trim(), "CLEAN",
      "a PR-root reaction from a strictly later timestamp second remains valid");

    const currentReview = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [
          { actor: "chatgpt-codex-connector[bot]", commitId: currentHead, submittedAt: "2026-08-29T00:03:00Z", blocking: false },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(currentReview.stdout.trim(), "CLEAN");

    for (const [surface, artifacts] of [
      ["review", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Unable to review this pull request because the usage limit was reached.",
        }],
      }],
      ["inline comment", {
        pullComments: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:00Z",
          body: "The connector failed to review this change.",
        }],
      }],
      ["direct cannot-review response", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Cannot review this pull request because the provider is unavailable.",
        }],
      }],
      ["environment-creation response", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Codex could not create an environment for this review.",
        }],
      }],
      ["passive provider failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review could not be completed because the provider is unavailable.",
        }],
      }],
      ["standalone failed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed.",
        }],
      }],
      ["standalone unavailable status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review unavailable.",
        }],
      }],
      ["standalone not-performed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review not performed.",
        }],
      }],
      ["passive not-performed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The review was not performed.",
        }],
      }],
      ["plural-actor failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "We were unable to review this pull request because the provider is unavailable.",
        }],
      }],
      ["present-perfect failed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The review has failed.",
        }],
      }],
      ["qualified passive not-performed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The review was not performed in this run.",
        }],
      }],
      ["present-perfect not-performed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review has not been performed.",
        }],
      }],
      ["contracted not-performed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "This review hasn't been performed.",
        }],
      }],
      ["numbered pull-request target failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Could not review PR #101 because the provider is unavailable.",
        }],
      }],
      ["environment-qualified unavailable status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review unavailable in this environment.",
        }],
      }],
      ["no-review passive status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No review was performed.",
        }],
      }],
      ["not-able actor failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "We were not able to review this pull request.",
        }],
      }],
      ["indefinite-article passive status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "A review was not performed.",
        }],
      }],
      ["not-completed passive status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The review was not completed.",
        }],
      }],
      ["present-perfect not-completed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The review has not been completed.",
        }],
      }],
      ["comma-qualified failed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed, so no findings are available.",
        }],
      }],
      ["bare connector unavailable status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Connector unavailable.",
        }],
      }],
      ["connector-error unavailable status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Connector error: unavailable.",
        }],
      }],
      ["connector-error quota status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Connector error: quota exceeded.",
        }],
      }],
      ["retry-qualified failed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed, please retry.",
        }],
      }],
      ["retry-qualified connector status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Connector unavailable; retry later.",
        }],
      }],
      ["comma-before-cause failed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed, because the provider is unavailable.",
        }],
      }],
      ["semicolon-retry failed status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed; please retry later.",
        }],
      }],
      ["semicolon-quota action failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Unable to review this PR; quota reached.",
        }],
      }],
      ["semicolon-retry connector failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Connector unavailable; please retry.",
        }],
      }],
      ["processing-review connector failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The connector returned an error while processing the review.",
        }],
      }],
      ["review-start connector failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The connector returned an error before the review could start.",
        }],
      }],
      ["review-setup connector failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Connector errored during review setup.",
        }],
      }],
      ["contracted-actor usage-limit failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "You've reached your usage limit.",
        }],
      }],
      ["contracted-actor quota failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "We've hit the quota.",
        }],
      }],
      ["environment-creation failure status", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Environment creation failed.",
        }],
      }],
      ["articleless environment-creation failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Failed to create environment.",
        }],
      }],
      ["definite-article environment-creation failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Could not create the environment.",
        }],
      }],
      ["emphasized review failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "**Review failed**.",
        }],
      }],
      ["emphasized inline failure", {
        pullComments: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:00Z",
          body: "- **Unable to review this PR**.",
        }],
      }],
      ["triple-emphasized review failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "***Review failed***.",
        }],
      }],
      ["emphasized sentence with retry failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "**Review failed.** Please retry later.",
        }],
      }],
      ["emphasized status with external retry failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "**Review failed**, please retry later.",
        }],
      }],
      ["nested-quote emphasized failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "> - **Review failed**.",
        }],
      }],
      ["underscored emphasized action failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "__Unable to review this PR.__ Please retry later.",
        }],
      }],
      ["smart-apostrophe passive failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "This review hasn’t been performed.",
        }],
      }],
      ["smart-apostrophe actor failure", {
        pullComments: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:00Z",
          body: "We couldn’t review this PR because the provider is unavailable.",
        }],
      }],
      ["task-list emphasized review failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "- [x] **Review failed**.",
        }],
      }],
      ["nested numbered task-list action failure", {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "> 1. [x] __Unable to review this PR__.",
        }],
      }],
      ["unchecked task-list unavailable failure", {
        pullComments: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:00Z",
          body: "- [ ] Review unavailable.",
        }],
      }],
      ...[
        "I'm unable to review this PR because the provider is unavailable.",
        "I’m unable to review this PR because the provider is unavailable.",
        "We're unable to review this PR because the connector failed.",
        "We’re unable to review this PR because the connector failed.",
        "I've failed to review this PR because the usage limit was reached.",
        "I’ve failed to review this PR because the usage limit was reached.",
        "We aren't able to review this PR because the provider is unavailable.",
        "We aren’t able to review this PR because the provider is unavailable.",
        "I haven't been able to review this PR because the provider is unavailable.",
        "I haven’t been able to review this PR because the provider is unavailable.",
        "We haven't been able to review this PR because the connector failed.",
        "We haven’t been able to review this PR because the connector failed.",
        "I hadn't been able to review this PR because the usage limit was reached.",
        "I hadn’t been able to review this PR because the usage limit was reached.",
        "I haven't yet been able to review this PR because the provider is unavailable.",
        "We haven’t yet been able to review this PR because the connector failed.",
        "I haven't been able to review this PR yet because the provider is unavailable.",
        "We haven’t been able to review this PR yet due to the connector being unavailable.",
      ].map((body, index) => [`actor-contraction failure ${index + 1}`, {
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body,
        }],
      }]),
    ]) {
      const failedArtifact = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          ...artifacts,
        }),
        [
          "ship_codex_trigger",
          "ship_codex_signal_status",
          "printf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
        ].join("\n"),
      );
      assert.equal(failedArtifact.stdout.trim(), "FAILED,reviewer_response_failed",
        `a current-head Codex ${surface} that reports provider failure must fail closed`);
    }
  });

  section("Codex findings and reactions", async () => {
    for (const body of [
      "No usage limits were encountered. No P1 findings.",
      "The connector-unavailable error path is correctly tested. No P1 findings.",
      "Review completed without connector errors. No P1 findings.",
      "The connector failed test now passes. No P1 findings.",
      "Unable to review handling is tested. No P1 findings.",
      "The connector failed to review path is covered. No P1 findings.",
      "We verified the case where Codex failed to review this PR is handled safely. No P1 findings.",
      "We verified behavior when Codex hit the usage limit. No P1 findings.",
      "Connector error: review fallback is covered. No P1 findings.",
      "Connector error: failed test is now covered. No P1 findings.",
      "Review failed: regression handling is now covered. No P1 findings.",
      "Connector unavailable: fallback handling is now covered. No P1 findings.",
      "The connector returned an error before review testing, and that case now passes. No P1 findings.",
      "The connector returned an error because the test exercises that branch; the current review is clean. No P1 findings.",
      "**Review failed.** This is the regression fixture; the current review completed successfully. No P1 findings.",
    ]) {
      const discussedFailureTerm = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          reviews: [{
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body,
          }],
        }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      );
      assert.equal(discussedFailureTerm.stdout.trim(), "CLEAN",
        `ordinary successful review prose must not look like a provider failure: ${body}`);
    }

    const olderFailureNewerClean = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [
          {
            id: 5202,
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:04:00Z",
            body: "No P1 findings.",
          },
          {
            id: 5201,
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body: "Review failed, please retry.",
          },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(olderFailureNewerClean.stdout.trim(), "CLEAN,",
      "a newer successful current-head review must supersede an older transient provider failure");

    const olderFailureNewerPositive = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          id: 5203,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed, please retry.",
        }],
        commentReactions: [{
          id: 7201,
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: "2026-08-29T00:04:00Z",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(olderFailureNewerPositive.stdout.trim(), "CLEAN,",
      "a newer request-scoped positive reaction must supersede an older transient provider failure");

    const activeBlockerNewerPositive = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          id: 5207,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "P1: merge safety is not preserved.",
        }],
        commentReactions: [{
          id: 7207,
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: "2026-08-29T00:04:00Z",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(activeBlockerNewerPositive.stdout.trim(), "FEEDBACK,",
      "a newer positive reaction must not supersede an undismissed blocking review");

    const olderCleanNewerFailure = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [
          {
            id: 5204,
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body: "No P1 findings.",
          },
          {
            id: 5205,
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:04:00Z",
            body: "Review failed, please retry.",
          },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(olderCleanNewerFailure.stdout.trim(), "FAILED,reviewer_response_failed",
      "a newer provider failure must supersede an older successful review");

    const sameEndpointSameSecond = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [
          {
            id: 5212,
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body: "No P1 findings.",
          },
          {
            id: 5211,
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body: "Review failed, please retry.",
          },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(sameEndpointSameSecond.stdout.trim(), "CLEAN,",
      "same-endpoint, same-second responses must use the safe numeric id as a deterministic tiebreaker");

    const crossEndpointSameSecond = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          id: 5213,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed, please retry.",
        }],
        commentReactions: [{
          id: 7202,
          actor: "chatgpt-codex-connector[bot]",
          content: "+1",
          createdAt: "2026-08-29T00:03:00Z",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(crossEndpointSameSecond.stdout.trim(), "FAILED,signal_order_ambiguous",
      "conflicting cross-endpoint signals in the same timestamp second must fail closed");

    for (const [label, reviewBodyText, reviewAt, eyesAt, expected] of [
      ["newer eyes after clean", "No P1 findings.", "2026-08-29T00:03:00Z", "2026-08-29T00:04:00Z", "CLEAN,"],
      ["newer eyes after failure", "Review failed, please retry.", "2026-08-29T00:03:00Z", "2026-08-29T00:04:00Z", "FAILED,reviewer_response_failed"],
      ["same-second eyes and clean", "No P1 findings.", "2026-08-29T00:03:00Z", "2026-08-29T00:03:00Z", "CLEAN,"],
      ["older eyes before clean", "No P1 findings.", "2026-08-29T00:04:00Z", "2026-08-29T00:03:00Z", "CLEAN,"],
    ]) {
      const acknowledgmentCannotOverrideTerminal = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          reviews: [{
            id: 5220,
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: reviewAt,
            body: reviewBodyText,
          }],
          commentReactions: [{
            id: 7220,
            actor: "chatgpt-codex-connector[bot]",
            content: "eyes",
            createdAt: eyesAt,
          }],
        }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
      );
      assert.equal(acknowledgmentCannotOverrideTerminal.stdout.trim(), expected,
        `a non-terminal eyes acknowledgment must not override terminal review evidence: ${label}`);
    }

    for (const [label, artifacts] of [
      ["review id", {
        reviews: [{
          id: "invalid-id",
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "Review failed, please retry.",
        }],
      }],
      ["review timestamp", {
        reviews: [{
          id: 5231,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "not-a-timestamp",
          body: "Review failed, please retry.",
        }],
      }],
      ["parseable non-RFC3339 review timestamp", {
        reviews: [{
          id: 5232,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "1970-01-01",
          body: "Review failed, please retry.",
        }],
      }],
      ["inline-comment timestamp", {
        pullComments: [{
          id: 6231,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "not-a-timestamp",
          body: "Review failed, please retry.",
        }],
      }],
      ["issue-reaction timestamp", {
        issueReactions: [{
          id: 8231,
          actor: "chatgpt-codex-connector[bot]",
          content: "-1",
          createdAt: "not-a-timestamp",
        }],
      }],
    ]) {
      const malformedSignalWithNewerClean = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          commentReactions: [{
            id: 7231,
            actor: "chatgpt-codex-connector[bot]",
            content: "+1",
            createdAt: "2026-08-29T00:04:00Z",
          }],
          ...artifacts,
        }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
      );
      assert.equal(malformedSignalWithNewerClean.stdout.trim(), "FAILED,signal_contract_invalid",
        `malformed in-scope ${label} metadata must fail closed even when a newer clean signal exists`);
    }

    const negatedPriorityReview = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No P1 findings.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(negatedPriorityReview.stdout.trim(), "CLEAN",
      "an explicitly negated Codex priority must not become a blocker");

    const negatedPriorityInline = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        pullComments: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:00Z",
          body: "No P0/P1 issues.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(negatedPriorityInline.stdout.trim(), "CLEAN",
      "negated priority lists in inline comments must remain non-blocking");

    const negatedSeverityReview = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No [HIGH] or P1 issues.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(negatedSeverityReview.stdout.trim(), "CLEAN",
      "a negated mixed severity/priority list must remain non-blocking");

    const correctedNegations = [
      "No P1 findings is incorrect.",
      "The earlier claim “No P1 findings” is false.",
      "It is not true that there are no P1 blockers.",
      "No P1 issues, except the migration can lose data.",
    ];
    for (const body of correctedNegations) {
      const correctedNegation = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          reviews: [{
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body,
          }],
        }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      );
      assert.equal(correctedNegation.stdout.trim(), "FEEDBACK",
        `a corrected or qualified negation must preserve its blocker: ${body}`);
    }

    const adjacentCorrections = [
      "No P1 findings. Correction: that statement is false.",
      "No P1 findings.\nThis conclusion is incorrect.",
      "No P1 findings. However, one blocking data-loss issue remains.",
      "No P1 findings. Correction: one issue remains.",
      "No P1 findings. However, an authentication bypass remains.",
      "No P1 findings. Except one race remains.",
      "No P1 findings. **Correction:** one issue remains.",
      "No P1 findings. **However,** an authentication bypass remains.",
      "No P1 findings. _Correction:_ one race remains.",
      "No P1 findings. **Correction**: one issue remains.",
      "No P1 findings. *However*: an authentication bypass remains.",
      "No P1 findings. _Correction: one race remains._",
      "No P1 findings. *However, an authentication bypass remains.*",
      "No P1 findings. **Correction: one issue remains**.",
    ];
    for (const body of adjacentCorrections) {
      const adjacentCorrection = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          reviews: [{
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body,
          }],
        }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      );
      assert.equal(adjacentCorrection.stdout.trim(), "FEEDBACK",
        `an adjacent correction must revoke the clean sentence: ${body}`);
    }

    const lowerPriorityQualification = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No P1 findings. However, only P2 suggestions remain.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(lowerPriorityQualification.stdout.trim(), "CLEAN",
      "an explicit lower-priority qualification must not revoke a valid P1 clean sentence");

    const emphasizedLowerPriorityQualification = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No P1 findings. **However,** only P2 suggestions remain.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(emphasizedLowerPriorityQualification.stdout.trim(), "CLEAN",
      "Markdown emphasis must not change a lower-priority-only qualification");

    const italicCleanSentence = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "_No P1 findings._",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(italicCleanSentence.stdout.trim(), "CLEAN",
      "single-emphasis around an explicit clean sentence must not create a blocker");

    const italicCleanSentenceWithOuterPunctuation = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "_No P1 findings_.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(italicCleanSentenceWithOuterPunctuation.stdout.trim(), "CLEAN",
      "punctuation outside single emphasis must remain part of the clean sentence");

    const shouldFixP3Qualification = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No P2 findings. However, only P3 suggestions remain.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      { SHIP_BLOCK_ON: "should-fix" },
    );
    assert.equal(shouldFixP3Qualification.stdout.trim(), "CLEAN",
      "the should-fix threshold may retain an explicit P3-only qualification");

    const neutralQuotedExample = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "A P2 parser note may use `No P1 findings` as a non-actionable example.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(neutralQuotedExample.stdout.trim(), "CLEAN",
      "a negated priority quoted only as inline-code documentation must not become a blocker");

    const correctedInlineCodeNegations = [
      "Correction: `No P1 findings`; one issue remains.",
      "Correction: `No P1 findings` was the old assessment; one issue remains.",
      "However, `No P1 findings`; an authentication bypass remains.",
      "The prior output was `No P1 findings`. Correction: one issue remains.",
    ];
    for (const body of correctedInlineCodeNegations) {
      const correctedInlineCode = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          reviews: [{
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            body,
          }],
        }),
        "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      );
      assert.equal(correctedInlineCode.stdout.trim(), "FEEDBACK",
        `a correction must preserve its inline-code priority evidence: ${body}`);
    }

    const inlineCodeWithLowerPriorityQualification = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "The prior output was `No P1 findings`. However, only P2 suggestions remain.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(inlineCodeWithLowerPriorityQualification.stdout.trim(), "CLEAN",
      "an adjacent lower-priority-only qualification must keep inline-code documentation non-blocking");

    const negatedThenAffirmative = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          body: "No P1 findings, but P0 data-loss behavior remains.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(negatedThenAffirmative.stdout.trim(), "FEEDBACK",
      "a negated label must not hide a separate affirmative blocker");

    for (const [shape, bodyBase64] of [["invalid base64", "%%%"], ["invalid UTF-8", "/w=="]]) {
      const malformedReviewBody = await run(
        baseState({
          issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
          reviews: [{
            actor: "chatgpt-codex-connector[bot]",
            commitId: currentHead,
            submittedAt: "2026-08-29T00:03:00Z",
            bodyBase64,
          }],
        }),
        [
          "ship_codex_trigger",
          "ship_codex_signal_status",
          "printf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
        ].join("\n"),
      );
      assert.equal(malformedReviewBody.stdout.trim(), "FAILED,signal_contract_invalid",
        `${shape} review bodies must fail closed`);
    }

    const currentBlockingReview = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [
          { actor: "chatgpt-codex-connector[bot]", commitId: currentHead, submittedAt: "2026-08-29T00:03:00Z", blocking: true },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(currentBlockingReview.stdout.trim(), "FEEDBACK");

    const dismissedBlockingReview = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          id: 5101,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          state: "DISMISSED",
          blocking: true,
        }],
        pullComments: [{
          reviewId: 5101,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:01Z",
          blocking: true,
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(dismissedBlockingReview.stdout.trim(), "CLEAN",
      "a dismissed current-head review and its linked inline findings are no longer open blockers");

    const dismissedFailureReview = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          id: 5103,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          state: "DISMISSED",
          body: "Unable to review because usage limits were reached.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(dismissedFailureReview.stdout.trim(), "FAILED,reviewer_response_failed",
      "dismissing a provider-failure artifact must not turn it into a successful response");

    const dismissedLinkedFailure = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          id: 5104,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          state: "DISMISSED",
          body: "Review completed.",
        }],
        pullComments: [{
          reviewId: 5104,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:01Z",
          body: "Unable to review because usage limits were reached.",
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    );
    assert.equal(dismissedLinkedFailure.stdout.trim(), "FAILED,reviewer_response_failed",
      "dismissing a review must suppress linked findings, not linked provider-failure evidence");

    const activeLinkedInline = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [{
          id: 5102,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          submittedAt: "2026-08-29T00:03:00Z",
          state: "COMMENTED",
          blocking: false,
        }],
        pullComments: [{
          reviewId: 5102,
          actor: "chatgpt-codex-connector[bot]",
          commitId: currentHead,
          originalCommitId: currentHead,
          createdAt: "2026-08-29T00:03:01Z",
          blocking: true,
        }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(activeLinkedInline.stdout.trim(), "FEEDBACK",
      "an inline finding linked to an active review must remain blocking");

    const currentP0Review = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        reviews: [
          { actor: "chatgpt-codex-connector[bot]", commitId: currentHead, submittedAt: "2026-08-29T00:03:00Z", severity: "P0" },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(currentP0Review.stdout.trim(), "FEEDBACK",
      "the default must-fix threshold must block both P0 and P1 findings");

    const currentP2Inline = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        pullComments: [
          { actor: "chatgpt-codex-connector[bot]", commitId: currentHead, originalCommitId: currentHead, createdAt: "2026-08-29T00:03:00Z", severity: "P2" },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
      { SHIP_BLOCK_ON: "should-fix" },
    );
    assert.equal(currentP2Inline.stdout.trim(), "FEEDBACK",
      "the should-fix threshold must include P2 inline findings");

    const currentReaction = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
        commentReactions: [
          { actor: "chatgpt-codex-connector[bot]", content: "+1", createdAt: "2026-08-29T00:02:00Z" },
        ],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\"",
    );
    assert.equal(currentReaction.stdout.trim(), "CLEAN");
  });

  section("reviewers that could not run", async () => {
    const timedOut = await run(
      baseState({
        issueComments: [{ id: 9002, actor: "jhw7500", createdAt: requestCreatedAt, body: requestBody }],
      }),
      "ship_codex_trigger\nship_codex_signal_status\nprintf '%s,%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_TIMEOUT_MIN\"",
      { SHIP_NOW_EPOCH: String(requestEpoch + 20 * 60) },
    );
    assert.equal(timedOut.stdout.trim(), "TIMEOUT,20");

    const pushGate = await run(
      baseState(),
      [
        "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini\\nclaude'; export ROUND_EXPECTED_REVIEWERS",
        "if ship_auto_fix_push_ready codex=CLEAN gemini=PENDING claude=FEEDBACK; then echo unsafe; else echo blocked; fi",
        "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini'; export ROUND_EXPECTED_REVIEWERS",
        "if ship_auto_fix_push_ready codex=CLEAN gemini=FEEDBACK; then echo ready; else echo wrong; fi",
        "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini\\nclaude'; export ROUND_EXPECTED_REVIEWERS",
        "if ship_auto_fix_push_ready codex=CLEAN gemini=TRIGGER_FAILED claude=FEEDBACK; then echo unsafe; else echo failed-blocked; fi",
      ].join("\n"),
    );
    assert.equal(pushGate.stdout, "blocked\nready\nfailed-blocked\n");

    assert.match(prText, /jhw_pr_gemini_code_assist_enabled\(\)/);
    assert.doesNotMatch(prText, /jhw_pr_gemini_manual_review_configured\(\)/);
    assert.match(prText, /jhw_pr_request_app_review gemini-code-assist "\$head"/);
    assert.match(prText, /jhw_pr_select_expected_reviewers\(\)/);
    assert.match(prText, /jhw_pr_validate_review_status_rows\(\)/);
    assert.match(prText, /\(preflight된 workflow ∪ JHW_PR_ELIGIBLE_APPS\) ∩ 요청한 reviewer/,
      "the wait set must be the requested subset of policy-eligible reviewers");
    assert.match(prText, /JHW_PR_UNAVAILABLE_APPS.*ROUND_REVIEW_STATUSES.*복사하지 않는다/s,
      "disabled reviewers must remain report-only and never enter terminal status arrays");
    assert.match(readmeText, /`gemini`.*managed Gemini CLI/);
    assert.match(readmeText, /`gemini-code-assist`.*Gemini Code Assist GitHub App/);
    assert.match(readmeText, /`--review`\/`--no-review`를 생략[\s\S]{0,200}review-off/,
      "README PR defaults must match the executable default_auto_false contract");
    assert.match(repositoryGeminiConfig, /^  disable: true$/m,
      "the repository must explicitly disable Gemini Code Assist without deleting its config");
    assert.match(repositoryGeminiConfig, /^    code_review: false$/m,
      "future Gemini Code Assist reactivation must remain manual-only");

    const budgetLedger = (reviewer, lastDecision, actor = "github-actions[bot]", id = 9801) => ({
      id,
      actor,
      createdAt: requestCreatedAt,
      body: [
        `<!-- automation:review-invocation-budget:${reviewer}:v1 -->`,
        `<!-- automation-budget-state:${JSON.stringify({ schema: 1, reviewer, pr: 42, last_decision: lastDecision })} -->`,
        "",
        "## Review invocation budget",
      ].join("\n"),
    });
    const budgetProbe = (reviewer, runId, attempt) => [
      `ship_workflow_budget_decision ${reviewer} ${runId} ${attempt}`,
      "printf 'rc=%s decision=%s action=%s\\n' \"$?\" \"$SHIP_WORKFLOW_BUDGET_DECISION\" \"$SHIP_WORKFLOW_BUDGET_ACTION\"",
    ].join("\n");
    const duplicateHead = await run(
      baseState({ issueComments: [budgetLedger("gemini", { decision: "duplicate_head", run_id: 9701, run_attempt: 1 })] }),
      budgetProbe("gemini", 9701, 1),
    );
    assert.match(duplicateHead.stdout, /^rc=0 decision=duplicate_head action=override_required$/m,
      "a refused same-head run must report that a same-head re-review needs an override");
    const exhausted = await run(
      baseState({ issueComments: [budgetLedger("claude", { decision: "round_budget_exhausted", run_id: 9702, run_attempt: 2 })] }),
      budgetProbe("claude", 9702, 2),
    );
    assert.match(exhausted.stdout, /^rc=0 decision=round_budget_exhausted action=budget_exhausted$/m);
    const otherRun = await run(
      baseState({ issueComments: [budgetLedger("gemini", { decision: "duplicate_head", run_id: 9700, run_attempt: 1 })] }),
      budgetProbe("gemini", 9701, 1),
    );
    assert.match(otherRun.stdout, /^rc=3 decision= action=$/m,
      "a ledger decision for another run must not explain the current run");
    const finalized = await run(
      baseState({ issueComments: [budgetLedger("gemini", { decision: "finalized", run_id: 9701, run_attempt: 1, stop_reason: "provider_failed" })] }),
      budgetProbe("gemini", 9701, 1),
    );
    assert.match(finalized.stdout, /^rc=3 decision= action=$/m,
      "a finalized run is not a budget refusal");
    const duplicateLedger = await run(
      baseState({ issueComments: [
        budgetLedger("gemini", { decision: "duplicate_head", run_id: 9701, run_attempt: 1 }),
        budgetLedger("gemini", { decision: "duplicate_head", run_id: 9701, run_attempt: 1 }, "github-actions[bot]", 9802),
      ] }),
      budgetProbe("gemini", 9701, 1),
    );
    assert.match(duplicateLedger.stdout, /^rc=3 decision= action=$/m,
      "an ambiguous ledger must not be trusted");
    const spoofedLedger = await run(
      baseState({ issueComments: [budgetLedger("gemini", { decision: "duplicate_head", run_id: 9701, run_attempt: 1 }, "jhw7500")] }),
      budgetProbe("gemini", 9701, 1),
    );
    assert.match(spoofedLedger.stdout, /^rc=3 decision= action=$/m,
      "a ledger comment written by a user must be ignored");
    const invalidReviewer = await run(baseState(), budgetProbe("codex", 9701, 1));
    assert.match(invalidReviewer.stdout, /^rc=2 decision= action=$/m);

    const providerTmp = await mkdtemp(join(tempRoot, "provider-"));
    // Round state the #200 exclusion path reads: this round's plan.
    const roundPlan = (expected) => [
      `ROUND_EXPECTED_REVIEWERS=$'${expected}'; ROUND_PLANNED_REVIEWERS="$ROUND_EXPECTED_REVIEWERS"`,
      "export ROUND_EXPECTED_REVIEWERS ROUND_PLANNED_REVIEWERS",
    ].join("\n");
    const exclusionProbe = (call) => [
      call,
      "rc=$?; unavailable=\"${ROUND_UNAVAILABLE_REVIEWERS//$'\\t'/:}\"",
      "printf 'rc=%s reason=%s expected=%s unavailable=%s\\n' \"$rc\" \"$SHIP_WORKFLOW_PROVIDER_REASON\" \"${ROUND_EXPECTED_REVIEWERS//$'\\n'/,}\" \"${unavailable//$'\\n'/,}\"",
    ].join("\n");
    // automation v1.83 gemini-auto-review.yml: buildState() and metadata() of a failed run.
    const geminiRunUrl = (runId) => `https://github.com/example/repo/actions/runs/${runId}`;
    const geminiSticky = ({
      id = 9901, actor = "github-actions[bot]", runId = 9901, attempt = 1, head = currentHead,
      successfulHead = null, status, schema = 3, reviewer = "gemini", pr = 42, execution = "performed",
      body = "### Error\n\nReason: provider_failed\n\nGemini review did not produce a valid covered review.",
    } = {}) => {
      const preserved = successfulHead !== null;
      const state = {
        schema, reviewer, pr, run_id: runId, run_attempt: attempt, attempt_head: head,
        successful_head: successfulHead, attempt_status: "failure", diff_mode: "full",
        ...(execution === null ? {} : { review_execution: execution }),
        full_diff_sha256: preserved ? "f".repeat(64) : null,
        quality_schema: 1, accepted_count: preserved ? 1 : null, filtered_count: preserved ? 0 : null,
        normalized_count: preserved ? 0 : null, filtered_max_severity: preserved ? "none" : null,
      };
      return {
        id,
        actor,
        createdAt: requestCreatedAt,
        body: [
          "## \u{1F50E} Gemini Code Review",
          "<!-- automation:gemini-auto-review:v3 -->",
          `<!-- automation-state:${JSON.stringify(state)} -->`,
          "",
          `- Status: ${status ?? (preserved ? "stale" : "failure")}`,
          ...(execution === null ? [] : [`- Execution: ${execution}`]),
          `- Run: ${geminiRunUrl(runId)}`,
          ...(preserved ? [
            `- Reviewed: ${successfulHead}`,
            "- Validation: accepted=1; filtered=0; normalized=0; filtered_max=none",
          ] : []),
          `- Last attempt: failure (${geminiRunUrl(runId)})`,
          "",
          body,
        ].join("\n"),
      };
    };
    const geminiErrors = {
      provider_overloaded: "Failed to generate Gemini review: 503 UNAVAILABLE. {'error': {'code': 503, 'message': 'This model is currently experiencing high demand.'}}\n",
      provider_quota_exhausted: "Failed to generate Gemini review: 429 RESOURCE_EXHAUSTED. {'error': {'code': 429}}\n",
      provider_timeout: "Failed to generate Gemini review: provider request exceeded the process deadline\n",
    };
    const geminiArtifacts = (text) => text === null ? {} : {
      "gemini-provider-error-9901-1": typeof text === "string" ? { text } : text,
    };
    const geminiCase = ({
      text = geminiErrors.provider_overloaded, comments = [geminiSticky()], before = "", state = {}, env = {},
    } = {}) => run(
      baseState({ issueComments: comments, providerErrorArtifacts: geminiArtifacts(text), ...state }),
      [roundPlan("codex\\ngemini"), before, exclusionProbe("ship_gemini_provider_failure 9901 1")].join("\n"),
      { TMPDIR: providerTmp, ...env },
    );
    const geminiExcluded = (reason) =>
      new RegExp(`^rc=0 reason=${reason} expected=codex unavailable=gemini:${reason}:9901:1$`, "m");
    const geminiKept = (reason) => new RegExp(`^rc=3 reason=${reason} expected=codex,gemini unavailable=$`, "m");
    // Run the real exclusion helpers from a sibling directory. Only GitHub is simulated.
    const exclusionRepo = join(tempRoot, "exclusion-repo");
    const nestedCwd = join(exclusionRepo, "src");
    const ghBin = join(tempRoot, "gh-only");
    await mkdir(nestedCwd, { recursive: true });
    await mkdir(ghBin);
    await symlink(fakeGh, join(ghBin, "gh"));
    const gitEnv = {
      PATH: `${ghBin}:${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const fixtureGit = async (...args) =>
      (await execFileAsync("git", args, { cwd: exclusionRepo, env: gitEnv })).stdout.trim();
    await fixtureGit("init", "-q");
    await fixtureGit("config", "diff.relative", "true");
    await fixtureGit("config", "diff.ignoreSubmodules", "all");
    await fixtureGit("config", "user.name", "contract");
    await fixtureGit("config", "user.email", "contract@example.invalid");
    await fixtureGit("commit", "--allow-empty", "-qm", "base");
    const checkExclusion = async (base, head, verdict, label) => {
      const observed = await geminiCase({
        comments: [geminiSticky({ head })],
        env: {
          JHW_TEST_PROCESS_ENV: gitEnv, JHW_TEST_CWD: nestedCwd, PATH: gitEnv.PATH,
          ROUND_HEAD: head, ROUND_BASE_OID: base, GIT_LITERAL_PATHSPECS: "1",
        },
      });
      assert.match(observed.stdout, verdict("provider_overloaded"), `subdirectory exclusion for ${label}`);
    };
    for (const [path, verdict, linkTarget] of [
      [".github/workflows/review.yml", geminiKept],
      ["tools/module.py", geminiKept],
      ["docs/note.md", geminiExcluded],
      ["docs/note-link", geminiKept, "note.md"],
    ]) {
      const base = await fixtureGit("rev-parse", "HEAD");
      const file = join(exclusionRepo, path);
      await mkdir(dirname(file), { recursive: true });
      if (linkTarget) {
        await symlink(linkTarget, file);
      } else {
        await writeFile(file, "fixture\n");
      }
      await fixtureGit("add", "--", path);
      await fixtureGit("commit", "-qm", path);
      const head = await fixtureGit("rev-parse", "HEAD");
      await checkExclusion(base, head, verdict, path);
    }
    // A gitlink records a commit ID. Local fixture commits suffice without a submodule checkout.
    const firstTarget = await fixtureGit("rev-parse", "HEAD^");
    const secondTarget = await fixtureGit("rev-parse", "HEAD");
    for (const [change, indexArgs] of [
      ["add", ["--add", "--cacheinfo", "160000", firstTarget, "component"]],
      ["update", ["--cacheinfo", "160000", secondTarget, "component"]],
      ["delete", ["--force-remove", "--", "component"]],
    ]) {
      const base = await fixtureGit("rev-parse", "HEAD");
      await fixtureGit("update-index", ...indexArgs);
      await fixtureGit("commit", "-qm", `${change} gitlink`);
      await checkExclusion(base, await fixtureGit("rev-parse", "HEAD"), geminiKept, `${change} gitlink`);
    }
    for (const [reason, text] of Object.entries(geminiErrors)) {
      assert.match((await geminiCase({ text })).stdout, geminiExcluded(reason),
        `a run-bound Gemini ${reason} artifact must exclude gemini from this round`);
    }
    // The first line a provider-side deadline wrote on PR #257 (run 43616477112).
    assert.match((await geminiCase({
      text: "Failed to generate Gemini review: 504 DEADLINE_EXCEEDED. {'error': {'code': 504, 'message': 'Deadline expired before operation could complete.', 'status': 'DEADLINE_EXCEEDED'}}\n",
    })).stdout, geminiExcluded("provider_timeout"),
    "a run-bound Gemini 504 DEADLINE_EXCEEDED artifact must exclude gemini as provider_timeout");
    for (const [name, text] of [
      ["an unrecognized provider error", "Failed to generate Gemini review: 500 INTERNAL.\n"],
      ["an authentication failure", "Failed to generate Gemini review: 400 INVALID_ARGUMENT. API key not valid.\n"],
      ["an empty model output", "Failed to generate Gemini review: Gemini returned no review text after 3 attempts\n"],
      ["a 504 with another status", "Failed to generate Gemini review: 504 GATEWAY_TIMEOUT.\n"],
      ["a deadline status under another code", "Failed to generate Gemini review: 500 DEADLINE_EXCEEDED.\n"],
      ["a 504 deadline line without the review prefix", "504 DEADLINE_EXCEEDED. Failed to generate Gemini review\n"],
    ]) {
      assert.match((await geminiCase({ text })).stdout, geminiKept("provider_failed"),
        `${name} must stay a blocking Gemini failure`);
    }
    assert.match((await geminiCase({ text: null })).stdout, geminiKept("provider_failed"),
      "a missing or expired provider-error artifact must keep gemini required");
    assert.match((await geminiCase({ text: { symlink: true } })).stdout, geminiKept("provider_failed"),
      "a symlinked provider-error file must not be read");
    assert.match((await geminiCase({ comments: [geminiSticky({ body: "### Error\n\nReason: rate_limited" })],
      text: "Failed to generate Gemini review: 500 INTERNAL.\n" })).stdout, geminiKept("provider_failed"),
    "the displayed Reason line must never stand in for the artifact");
    for (const [name, comments] of [
      ["a missing sticky", []],
      ["a sticky for another run", [geminiSticky({ runId: 9900 })]],
      ["a sticky for another attempt", [geminiSticky({ attempt: 2 })]],
      ["a sticky for another head", [geminiSticky({ head: oldHead })]],
      ["a sticky for another PR", [geminiSticky({ pr: 41 })]],
      ["a sticky with another schema", [geminiSticky({ schema: 2 })]],
      ["a model step that never ran", [geminiSticky({ execution: "not_performed" })]],
      ["a legacy state without review_execution", [geminiSticky({ execution: null })]],
      ["a displayed status that disagrees with the state", [geminiSticky({ status: "stale" })]],
      ["two Bot stickies for one run", [geminiSticky(), geminiSticky({ id: 9902 })]],
      ["a user-authored copy alone", [geminiSticky({ actor: "jhw7500" })]],
      ["a preserved success for this head", [geminiSticky({ successfulHead: currentHead })]],
      ["an open blocker in a preserved older success", [geminiSticky({ successfulHead: oldHead,
        body: "### Still open\n\n#### RVW-0123456789ab [HIGH] unchecked input" })]],
    ]) {
      assert.match((await geminiCase({ comments })).stdout, geminiKept("provider_overloaded"),
        `${name} must keep gemini required`);
    }
    assert.match((await geminiCase({ comments: [geminiSticky({ id: 9902, actor: "jhw7500", runId: 9901 }), geminiSticky()] })).stdout,
      geminiExcluded("provider_overloaded"), "a user-authored sticky copy is not evidence and must not be counted");
    assert.match((await geminiCase({ comments: [geminiSticky({ id: 9900, runId: 9900 }), geminiSticky()] })).stdout,
      geminiExcluded("provider_overloaded"), "a sticky for an earlier run must not count against this run");
    const mediumOnly = geminiSticky({ successfulHead: oldHead,
      body: "### Still open\n\n#### RVW-0123456789ab [MEDIUM] naming" });
    assert.match((await geminiCase({ comments: [mediumOnly] })).stdout, geminiExcluded("provider_overloaded"),
      "a preserved older success without blocking findings must not keep gemini required");
    assert.match((await geminiCase({ comments: [mediumOnly], env: { SHIP_BLOCK_ON: "should-fix" } })).stdout,
      geminiKept("provider_overloaded"), "--block-on should-fix must treat a preserved [MEDIUM] as open");
    for (const path of ["httpx.py", "google/genai/__init__.py"]) {
      assert.match((await geminiCase({ state: { changedPaths: [path] } })).stdout, geminiKept("provider_overloaded"),
        `a PR that changes ${path} can run code in the Gemini model step and must disable its exclusion`);
    }
    // git diff --raw lines as git prints them (measured against a real repository).
    for (const [name, rawDiff] of [
      ["an extension-less symlink", ":000000 120000 0000000 7f66e4f A\tvendor_link\n"],
      ["a removed symlink", ":120000 000000 7f66e4f 0000000 D\tvendor_link\n"],
      ["a submodule", ":000000 160000 0000000 6a9058d A\tsub\n"],
      ["a type change", ":100644 120000 587be6b 7f66e4f T\ttc\n"],
    ]) {
      assert.match((await geminiCase({ state: { rawDiff } })).stdout, geminiKept("provider_overloaded"),
        `${name} in the reviewed diff must disable the Gemini exclusion`);
    }
    assert.match((await geminiCase({ state: { rawDiff: ":100644 100644 7898192 6178079 M\tf.txt\n" } })).stdout,
      geminiExcluded("provider_overloaded"), "an ordinary file change must not disable the Gemini exclusion");
    for (const path of [".github/workflows/review.yml", ".github/workflow-config.yml"]) {
      assert.match((await geminiCase({ state: { changedPaths: ["src/a.ts", path] } })).stdout,
        geminiKept("provider_overloaded"), `a PR that changes ${path} must disable every exclusion`);
    }
    assert.match((await geminiCase({ state: { changedPaths: [".github/CODEOWNERS"] } })).stdout,
      geminiExcluded("provider_overloaded"), "other .github files must not disable the exclusion");
    assert.match((await geminiCase({ state: { reviewedBaseOid: oldBaseOid } })).stdout,
      geminiKept("provider_overloaded"), "an unreadable reviewed diff must fail closed");
    const invalidProviderRun = await run(baseState(), exclusionProbe("ship_gemini_provider_failure abc 1"),
      { TMPDIR: providerTmp });
    assert.match(invalidProviderRun.stdout, /^rc=2 reason=provider_failed expected= unavailable=$/m);
    assert.deepEqual(await readdir(providerTmp), [], "provider-error downloads must not leave temporary directories");

    // automation v1.83 opencode-auto-review.yml publishes this exact sticky layout.
    const opencodeRunUrl = (runId) => `https://github.com/example/repo/actions/runs/${runId}`;
    const opencodeSticky = ({
      id = 9951, actor = "github-actions[bot]", runId = 9951, attempt = 1, head = currentHead,
      attemptStatus = "failure", successfulHead = null, status, reason = "quota_exhausted", failureLines,
      body = "OpenCode review attempt failed validation; no review checkpoint was advanced.",
      schema = 2, reviewer = "opencode", pr = 42,
    } = {}) => {
      const succeeded = attemptStatus === "success";
      const successful = succeeded ? head : successfulHead;
      const state = {
        schema, reviewer, pr, run_id: runId, run_attempt: attempt,
        attempt_head: head, successful_head: successful, attempt_status: attemptStatus,
        diff_mode: succeeded ? "full" : "unavailable", full_diff_sha256: successful ? "f".repeat(64) : null,
      };
      return {
        id,
        actor,
        createdAt: requestCreatedAt,
        body: [
          "## OpenCode Review (latest)",
          "<!-- automation:opencode-auto-review:v2 -->",
          `<!-- automation-state:${JSON.stringify(state)} -->`,
          "<!-- automation:opencode-auto-review -->",
          "",
          `- Status: ${status ?? (succeeded ? "success" : successful ? "stale" : "failure")}`,
          `- Run: ${opencodeRunUrl(runId)}`,
          "- Attestation: 7001",
          ...(succeeded ? [`- Reviewed: ${head}`] : failureLines ?? [
            `- Last attempt: failure (${opencodeRunUrl(runId)})`,
            `- Reason: ${reason}`,
          ]),
          "",
          body,
        ].join("\n"),
      };
    };
    const opencodeProbe = (runId, attempt) => exclusionProbe(`ship_opencode_provider_failure ${runId} ${attempt}`);
    const opencodeCase = async (comments, expected, message, runId = 9951, attempt = 1) => {
      const result = await run(
        baseState({ issueComments: comments }),
        `${roundPlan("codex\\nopencode")}\n${opencodeProbe(runId, attempt)}`,
      );
      assert.match(result.stdout, expected, message);
    };
    const opencodeExcludedAs = (reason) =>
      new RegExp(`^rc=0 reason=${reason} expected=codex unavailable=opencode:${reason}:9951:1$`, "m");
    const opencodeExcluded = opencodeExcludedAs("quota_exhausted");
    const opencodeKept = (reason) => new RegExp(`^rc=3 reason=${reason} expected=codex,opencode unavailable=$`, "m");
    await opencodeCase([opencodeSticky()], opencodeExcluded,
      "a quota_exhausted OpenCode failure must leave only this round's expected set");
    await opencodeCase([opencodeSticky({ successfulHead: oldHead })], opencodeExcluded,
      "a stale sticky that keeps an older success must still report quota_exhausted");
    await opencodeCase([opencodeSticky({ successfulHead: currentHead, body: "[HIGH] preserved finding for this head" })],
      opencodeKept("provider_failed"),
      "a stale sticky whose preserved verdict is for the merged head must keep opencode required");
    await opencodeCase([opencodeSticky({ successfulHead: oldHead, body: "#### [HIGH] preserved open finding" })],
      opencodeKept("provider_failed"), "a stale sticky that preserves an open blocker must keep opencode required");
    await opencodeCase([opencodeSticky({ successfulHead: oldHead, body: "#### [MEDIUM] preserved nit" })],
      opencodeExcluded, "a preserved finding below --block-on must not keep opencode required");
    await opencodeCase([opencodeSticky({ reason: "rate_limited" })], opencodeExcludedAs("rate_limited"),
      "a rate_limited OpenCode failure must leave only this round's expected set");
    for (const reason of ["provider_failed", "authentication_failed", "duplicate_head", "round_budget_exhausted",
      "diff_unavailable", "coverage_input_too_large", "workflow_validation_mismatch", "output_grammar_invalid",
      "anchor_out_of_scope", "canonicalizer_error", "empty_output", "output_truncated"]) {
      await opencodeCase([opencodeSticky({ reason })], opencodeKept(reason),
        `${reason} must stay a blocking OpenCode failure`);
    }
    const opencodeWorkflowChange = await run(
      baseState({ issueComments: [opencodeSticky()], changedPaths: [".github/workflows/review.yml"] }),
      `${roundPlan("codex\\nopencode")}\n${opencodeProbe(9951, 1)}`,
    );
    assert.match(opencodeWorkflowChange.stdout, opencodeKept("quota_exhausted"),
      "a workflow change must disable the OpenCode exclusion too");
    await opencodeCase([opencodeSticky({ runId: 9950 })], opencodeKept("provider_failed"),
      "a sticky for another run must not explain the current run");
    await opencodeCase([opencodeSticky({ attempt: 2 })], opencodeKept("provider_failed"),
      "a sticky for another attempt must not explain the current attempt");
    await opencodeCase([opencodeSticky({ head: oldHead })], opencodeKept("provider_failed"),
      "a sticky for another head must not explain the current head");
    await opencodeCase([opencodeSticky({ actor: "jhw7500" })], opencodeKept("provider_failed"),
      "a user-authored copy of the sticky must be ignored");
    await opencodeCase([opencodeSticky({ attemptStatus: "success", body: "- Reason: quota_exhausted" })],
      opencodeKept("provider_failed"), "a successful sticky has no failure reason to read");
    await opencodeCase([opencodeSticky({ status: "failure", successfulHead: oldHead })], opencodeKept("provider_failed"),
      "a displayed status that disagrees with successful_head must not be trusted");
    await opencodeCase([opencodeSticky({ reason: "authentication_failed", body: "- Reason: quota_exhausted" })],
      opencodeKept("authentication_failed"), "a Reason look-alike in the display body must not replace the metadata reason");
    await opencodeCase([opencodeSticky({ failureLines: [
      `- Last attempt: failure (${opencodeRunUrl(9951)})`, "- Reason: quota_exhausted", "- Reason: rate_limited",
    ] })], opencodeKept("provider_failed"), "a duplicated Reason line must not be trusted");
    await opencodeCase([opencodeSticky({ failureLines: [
      `- Last attempt: failure (${opencodeRunUrl(9951)})`, "- Reason: quota_exhausted ",
    ] })], opencodeKept("provider_failed"), "a trailing-space Reason look-alike must not be trimmed into a match");
    await opencodeCase([opencodeSticky({ failureLines: [
      `- Last attempt: failure (${opencodeRunUrl(9950)})`, "- Reason: quota_exhausted",
    ] })], opencodeKept("provider_failed"), "a failure entry for another run URL must not be read");
    await opencodeCase([], opencodeKept("provider_failed"), "a missing sticky must keep provider_failed");
    await opencodeCase([opencodeSticky(), opencodeSticky({ id: 9952 })], opencodeKept("provider_failed"),
      "two matching stickies are ambiguous and must not be trusted");
    await opencodeCase([opencodeSticky(), opencodeSticky({ id: 9952, reason: "rate_limited" })],
      opencodeKept("provider_failed"), "two failure stickies for one run must not be trusted");
    await opencodeCase([
      opencodeSticky({ id: 9950, attemptStatus: "success", body: "### New findings\n#### [HIGH] unchecked input" }),
      opencodeSticky(),
    ], opencodeKept("provider_failed"),
    "a success sticky for the same run must not be hidden behind the failure-layout filter");
    await opencodeCase([opencodeSticky({ id: 9952, actor: "jhw7500", attemptStatus: "success" }), opencodeSticky()],
      opencodeExcluded, "a user-authored sticky copy is not evidence and must not be counted");
    await opencodeCase([
      { id: 9950, actor: "github-actions[bot]", createdAt: requestCreatedAt,
        body: "## OpenCode Review (latest)\n<!-- automation:opencode-auto-review:v2 -->\n<!-- automation-state:{broken -->" },
      opencodeSticky(),
    ], opencodeKept("provider_failed"), "a Bot v2 sticky whose run cannot be identified must fail closed");
    await opencodeCase([opencodeSticky({ id: 9950, runId: 9940, reason: "rate_limited" }), opencodeSticky()],
      opencodeExcluded, "a sticky for another run must not count against the current run");
    for (const [field, value] of [["pr", 41], ["schema", 3], ["reviewer", "claude"]]) {
      await opencodeCase([opencodeSticky({ [field]: value })], opencodeKept("provider_failed"),
        `a sticky with a mismatched ${field} must not be trusted`);
    }
    const unplannedOpencode = await run(
      baseState({ issueComments: [opencodeSticky()] }),
      `${roundPlan("codex")}\n${opencodeProbe(9951, 1)}`,
    );
    assert.match(unplannedOpencode.stdout, /^rc=0 reason=quota_exhausted expected=codex unavailable=$/m,
      "an unplanned opencode must not produce a report row");
    const invalidOpencodeRun = await run(baseState(), opencodeProbe("abc", 1));
    assert.match(invalidOpencodeRun.stdout, /^rc=2 reason=provider_failed expected= unavailable=$/m);
    const opencodeCollection = await run(
      baseState({ issueComments: [
        opencodeSticky(),
        { id: 9960, actor: "github-actions[bot]", createdAt: requestCreatedAt,
          body: "<!-- automation:opencode-auto-review -->\n\nLegacy OpenCode review." },
      ] }),
      "ROUND_EXPECTED_REVIEWERS=opencode; export ROUND_EXPECTED_REVIEWERS; collect",
      { SHA: currentHead },
    );
    const collectedWorkflowComments = opencodeCollection.stdout
      .split("## workflow_comments\n")[1].split("## reactions\n")[0]
      .split("\n").filter(Boolean).map(JSON.parse);
    assert.deepEqual(collectedWorkflowComments.map((item) => [item.id, item.type]), [[9951, "Bot"], [9960, "Bot"]],
      "the signal snapshot must carry OpenCode v2 and legacy stickies with their author type");

    const workflowRun = (overrides = {}) => ({
      id: 9901, attempt: 1, name: "Gemini Auto PR Review", head: currentHead, createdAt: requestCreatedAt,
      status: "completed", conclusion: "failure", ...overrides,
    });
    const opencodeRun = workflowRun({ id: 9951, name: "OpenCode Auto PR Review" });
    const opencodeMerge = (reviewers, rows) => runResult(
      baseState(withDirectCodexReceipt({
        prHead: currentHead, runs: [opencodeRun],
        issueComments: [opencodeSticky(reviewers.reason ? { reason: reviewers.reason } : {})],
      })),
      [
        roundPlan(reviewers.expected),
        "ship_opencode_provider_failure 9951 1 || true",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request ${rows}`,
      ].join("\n"),
    );
    const quotaMerge = await opencodeMerge({ expected: "codex\\nopencode" }, "codex=CLEAN");
    assert.equal(quotaMerge.code, 0, quotaMerge.stderr);
    assert.equal(quotaMerge.state.prMerged, true,
      "an OpenCode quota_exhausted round must not block a CLEAN codex merge");
    const authFailedMerge = await opencodeMerge(
      { expected: "codex\\nopencode", reason: "authentication_failed" }, "codex=CLEAN opencode=FAILED");
    assert.notEqual(authFailedMerge.code, 0);
    assert.match(authFailedMerge.stderr, /PR reviewer is not ready: opencode=FAILED/);
    assert.equal(authFailedMerge.state.prMerged, false, "authentication_failed must keep blocking the merge");
    const authFailedOmitted = await opencodeMerge(
      { expected: "codex\\nopencode", reason: "authentication_failed" }, "codex=CLEAN");
    assert.match(authFailedOmitted.stderr, /missing PR reviewer status: opencode/);
    assert.equal(authFailedOmitted.state.prMerged, false);
    const opencodeOnlyMerge = await opencodeMerge({ expected: "opencode" }, "");
    assert.notEqual(opencodeOnlyMerge.code, 0);
    assert.match(opencodeOnlyMerge.stderr, /no eligible PR reviewer was planned/);
    assert.equal(opencodeOnlyMerge.state.prMerged, false,
      "excluding the only expected reviewer must not become a vacuous CLEAN merge");
    const opencodeOnlyRow = await opencodeMerge({ expected: "opencode" }, "opencode=UNAVAILABLE");
    assert.equal(opencodeOnlyRow.state.prMerged, false);

    const opencodeNextRound = await run(
      baseState({ issueComments: [opencodeSticky()] }),
      [
        "JHW_PR_AVAILABLE_WORKFLOWS=opencode-auto-review.yml; JHW_PR_ELIGIBLE_APPS=codex",
        "export JHW_PR_AVAILABLE_WORKFLOWS JHW_PR_ELIGIBLE_APPS",
        'ROUND_EXPECTED_REVIEWERS="$(jhw_pr_select_expected_reviewers)" || exit $?; export ROUND_EXPECTED_REVIEWERS',
        "ship_opencode_provider_failure 9951 1",
        "printf 'excluded=%s\\n' \"${ROUND_EXPECTED_REVIEWERS//$'\\n'/,}\"",
        'ROUND_EXPECTED_REVIEWERS="$(jhw_pr_select_expected_reviewers)" || exit $?',
        "printf 'next=%s available=%s\\n' \"${ROUND_EXPECTED_REVIEWERS//$'\\n'/,}\" \"$JHW_PR_AVAILABLE_WORKFLOWS\"",
      ].join("\n"),
    );
    assert.equal(opencodeNextRound.stdout, "excluded=codex\nnext=opencode,codex available=opencode-auto-review.yml\n",
      "the quota exclusion must last one round and leave the preflighted workflow list intact");
    assert.match(executeContract, /^ROUND_UNAVAILABLE_REVIEWERS=''\nexport ROUND_UNAVAILABLE_REVIEWERS\ncase "\$EFFECTIVE_REVIEW_POLICY" in/,
      "each round must clear the report-only OpenCode quota row before selecting reviewers");

    // #200: one allowlist decides every exclusion, and only clear execution failures are on it.
    const allowlistCases = [
      ["gemini", "provider_overloaded", true], ["gemini", "provider_quota_exhausted", true],
      ["gemini", "provider_timeout", true], ["opencode", "quota_exhausted", true], ["opencode", "rate_limited", true],
      ["claude", "provider_failure", false], ["claude", "quota_exhausted", false], ["claude", "rate_limited", false],
      ["gemini", "provider_failed", false], ["opencode", "provider_failed", false],
      ["gemini", "quota_exhausted", false], ["gemini", "rate_limited", false], ["codex", "quota_exhausted", false],
      ...["authentication_failed", "duplicate_head", "duplicate_effective_diff", "round_budget_exhausted",
        "input_budget_exhausted", "total_usage_budget_exhausted", "diff_unavailable", "coverage_input_too_large",
        "workflow_validation_mismatch", "output_grammar_invalid", "anchor_out_of_scope", "canonicalizer_error",
        "empty_output", "output_truncated"].flatMap((reason) =>
        ["claude", "gemini", "opencode"].map((reviewer) => [reviewer, reason, false])),
    ];
    const allowlist = await run(baseState(), allowlistCases.map(([reviewer, reason]) =>
      `if jhw_pr_unavailable_reason_allowed ${reviewer} ${reason}; then echo ${reviewer}:${reason}=allowed; else echo ${reviewer}:${reason}=blocked; fi`,
    ).join("\n"));
    assert.equal(allowlist.stdout,
      allowlistCases.map(([reviewer, reason, allowed]) => `${reviewer}:${reason}=${allowed ? "allowed" : "blocked"}\n`).join(""),
      "catch-all, authentication, budget, author-inducible and output-validation reasons must never be allowlisted");
    const codexQuotaExclusion = await runResult(
      baseState({ prHead: currentHead }),
      [
        "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=''",
        "ROUND_UNAVAILABLE_REVIEWERS=$'codex\\tquota_exhausted\\t9901\\t1'",
        "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
        `jhw_pr_validate_round_exclusions ${currentHead}`,
      ].join("\n"),
    );
    assert.match(codexQuotaExclusion.stderr, /exclusion is not allowlisted: codex/);
    assert.notEqual(codexQuotaExclusion.code, 0);
    assert.equal(codexQuotaExclusion.state.prMerged, false,
      "Codex quota cannot become an expected/excluded merge exception");
    for (const status of ["PENDING", "TIMEOUT", "TRIGGER_FAILED", "FAILED"]) {
      const notReady = await runResult(
        baseState({ prHead: currentHead }),
        `${roundPlan("codex\\ngemini")}\njhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN gemini=${status}`,
      );
      assert.match(notReady.stderr, new RegExp(`PR reviewer is not ready: gemini=${status}`));
      assert.equal(notReady.state.prMerged, false, `${status} must never be excluded from the merge gate`);
      const codexNotReady = await runResult(
        baseState({ prHead: currentHead }),
        [
          roundPlan("codex"),
          `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=${status}`,
        ].join("\n"),
      );
      assert.match(codexNotReady.stderr, new RegExp(`PR reviewer is not ready: codex=${status}`));
      assert.equal(codexNotReady.state.prMerged, false,
        `Codex ${status} must retain its ordinary merge-blocking meaning`);
    }

    const exclusionMarker = "<!-- jhw-pr:review-exclusion ";
    const exclusionComments = (result) =>
      result.state.issueComments.filter((item) => (item.body || "").includes(exclusionMarker));
    const exclusionMerge = ({ expected = "codex\\ngemini", runs = [workflowRun()], before = "", rows = "codex=CLEAN", state = {} } = {}) =>
      runResult(
        baseState(withDirectCodexReceipt({
          prHead: currentHead, runs, issueComments: [geminiSticky()],
          providerErrorArtifacts: geminiArtifacts(geminiErrors.provider_overloaded), ...state,
        })),
        [
          roundPlan(expected),
          "ship_gemini_provider_failure 9901 1 || true",
          before,
          `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request ${rows}`,
        ].join("\n"),
        { TMPDIR: providerTmp },
      );
    const geminiMerge = await exclusionMerge();
    assert.equal(geminiMerge.code, 0, geminiMerge.stderr);
    assert.equal(geminiMerge.state.prMerged, true, "an allowlisted Gemini failure must not block a CLEAN codex merge");
    assert.deepEqual(exclusionComments(geminiMerge).map((item) => item.body), [[
      `AI review gate for \`${currentHead}\` excluded reviewers whose review could not run:`,
      "- `gemini`: `provider_overloaded`",
      "",
      `${exclusionMarker}head=${currentHead} excluded=gemini:provider_overloaded -->`,
    ].join("\n")], "the merge must leave one head-bound comment with reviewer and reason codes only");
    const lateFeedbackWithExclusion = await exclusionMerge({
      state: { reviews: [{
        id: 5297, actor: "chatgpt-codex-connector[bot]", commitId: currentHead,
        submittedAt: "2026-08-30T00:00:00Z", blocking: true,
      }] },
    });
    assert.notEqual(lateFeedbackWithExclusion.code, 0);
    assert.equal(lateFeedbackWithExclusion.state.prMerged, false);
    assert.deepEqual(exclusionComments(lateFeedbackWithExclusion), [],
      "a Codex refusal at merge time must come before the public exclusion comment");
    const newerSkippedRun = await exclusionMerge({ runs: [workflowRun(), workflowRun({ id: 9902, conclusion: "skipped" })] });
    assert.equal(newerSkippedRun.code, 0, newerSkippedRun.stderr);
    assert.equal(newerSkippedRun.state.prMerged, true,
      "a newer run that skipped its review job (a non-request label event) must not block the exclusion");
    assert.ok(geminiMerge.log.some((args) =>
      args[0] === "api" && args[1] === "repos/example/repo/actions/runs?event=workflow_dispatch&per_page=100"),
    "the exclusion re-check must list force-review dispatch runs, which carry the dispatched ref's SHA");
    for (const endpoint of [`repos/example/repo/actions/runs?head_sha=${currentHead}&per_page=100`,
      "repos/example/repo/actions/runs?event=workflow_dispatch&per_page=100"]) {
      const calls = geminiMerge.log.filter((args) => args[0] === "api" && args[1] === endpoint);
      assert.ok(calls.length > 0 && calls.every((args) => args.includes("--paginate")),
        `the exclusion re-check must read every page of ${endpoint}`);
    }
    const dispatchRun = (overrides = {}) => workflowRun({ head: currentBaseOid, event: "workflow_dispatch", ...overrides });
    const harmlessDispatch = await exclusionMerge({
      runs: [dispatchRun({ id: 9800 }), workflowRun(), dispatchRun({ id: 9903, conclusion: "skipped" }),
        dispatchRun({ id: 9904, name: "Claude Code Review", status: "in_progress", conclusion: "null" })],
    });
    assert.equal(harmlessDispatch.code, 0, harmlessDispatch.stderr);
    assert.equal(harmlessDispatch.state.prMerged, true,
      "an older finished, a skipped or another workflow's dispatch run must not block the exclusion");
    const unrelatedMalformed = await exclusionMerge({
      runs: [workflowRun(), workflowRun({ id: 9906, name: "Skills Sync", status: "" }),
        dispatchRun({ id: 9905, name: "Claude Code Review", status: "" })],
    });
    assert.equal(unrelatedMalformed.code, 0, unrelatedMalformed.stderr);
    assert.equal(unrelatedMalformed.state.prMerged, true,
      "a malformed row of another workflow must not block the exclusion");
    const allExcluded = await exclusionMerge({ expected: "gemini", rows: "" });
    assert.match(allExcluded.stderr, /no eligible PR reviewer was planned/);
    assert.equal(allExcluded.state.prMerged, false, "excluding every planned reviewer must refuse the merge");
    for (const [name, options, message] of [
      ["a tampered expected set", { before: "ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''", runs: [] },
        /planned PR reviewers are not the expected plus excluded reviewers/],
      ["an excluded reviewer that is still expected", { before: "ROUND_EXPECTED_REVIEWERS=$'codex\\ngemini'",
        rows: "codex=CLEAN gemini=CLEAN" }, /both expected and excluded/],
      ["a missing planned set", { before: "unset ROUND_PLANNED_REVIEWERS" }, /round reviewer plan is missing/],
      ["a non-allowlisted exclusion row", { before: "ROUND_UNAVAILABLE_REVIEWERS=$'gemini\\tprovider_failed\\t9901\\t1'" },
        /exclusion is not allowlisted: gemini/],
      ["a newer run for the head", { runs: [workflowRun(), workflowRun({ id: 9902 })] }, /newer or unfinished/],
      ["a newer run still in progress", { runs: [workflowRun(), workflowRun({ id: 9902, status: "in_progress", conclusion: "null" })] },
        /newer or unfinished/],
      ["an unfinished run for the head", { runs: [workflowRun({ id: 9900, status: "in_progress", conclusion: "null" }), workflowRun()] },
        /newer or unfinished/],
      ["a newer attempt of the excluded run", { runs: [workflowRun({ attempt: 2 })] }, /newer or unfinished/],
      ["an excluded run missing from the head", { runs: [workflowRun({ head: oldHead })] }, /not on the reviewed head/],
      ["a newer force-review dispatch", { runs: [workflowRun(), workflowRun({ id: 9902, head: currentBaseOid, event: "workflow_dispatch" })] },
        /newer or unfinished Gemini Auto PR Review dispatch run exists/],
      ["an older force-review dispatch still running", {
        runs: [workflowRun({ id: 9800, head: currentBaseOid, event: "workflow_dispatch", status: "in_progress", conclusion: "null" }),
          workflowRun()],
      }, /newer or unfinished Gemini Auto PR Review dispatch run exists/],
    ]) {
      const refused = await exclusionMerge(options);
      assert.notEqual(refused.code, 0, `${name} must refuse the merge`);
      assert.match(refused.stderr, message, name);
      assert.equal(refused.state.prMerged, false, `${name} must refuse the merge`);
    }
    // The CI wait can last long enough for an excluded review to start again.
    for (const [name, rerun] of [
      ["a review run", { id: 9902, status: "in_progress", conclusion: "null" }],
      ["a finished review run", { id: 9902 }],
      ["a new attempt of the excluded run", { attempt: 2, status: "in_progress", conclusion: "null" }],
      ["a force-review dispatch", { id: 9902, head: currentBaseOid, event: "workflow_dispatch", status: "queued", conclusion: "null" }],
    ]) {
      const runs = "attempt" in rerun ? [workflowRun(rerun)] : [workflowRun(), workflowRun(rerun)];
      const restarted = await exclusionMerge({ state: { stateAfterCheckRead: { runs } } });
      assert.match(restarted.stderr, /observed PR checks .*\n[\s\S]*newer or unfinished Gemini Auto PR Review/,
        `${name} that starts during the CI wait must be seen after it`);
      assert.notEqual(restarted.code, 0, name);
      assert.equal(restarted.state.prMerged, false, `${name} that starts during the CI wait must refuse the merge`);
      assert.deepEqual(exclusionComments(restarted), [], `${name}: a refused merge must not announce the exclusion`);
    }
    // #205: an empty field must not shift the columns of a run row, and every refusal must name its cause.
    const hardeningCases = [
      ["a force-review dispatch with an empty status",
        { runs: [workflowRun(), workflowRun({ id: 9902, head: currentBaseOid, event: "workflow_dispatch", status: "" })] },
        /malformed Gemini Auto PR Review run row \(run 9902\) is in the workflow_dispatch listing/],
      ["a head run with a non-numeric id", { runs: [workflowRun(), workflowRun({ id: "abc" })] },
        /malformed Gemini Auto PR Review run row is in the reviewed head listing/],
      ["a failed head run listing", { state: { failEndpoints: ["/actions/runs?head_sha="] } },
        /the reviewed head's workflow runs could not be listed/],
      ["a failed dispatch run listing", { state: { failEndpoints: ["event=workflow_dispatch"] } },
        /the workflow_dispatch runs could not be listed/],
    ];
    for (const [name, options, message] of hardeningCases) {
      const refused = await exclusionMerge(options);
      assert.notEqual(refused.code, 0, `${name} must refuse the merge`);
      assert.match(refused.stderr, message, name);
      assert.equal(refused.state.prMerged, false, `${name} must refuse the merge`);
    }
    const failedExclusionPost = await exclusionMerge({ state: { failPost: true } });
    assert.match(failedExclusionPost.stderr, /reviewer exclusion comment could not be posted/);
    assert.equal(failedExclusionPost.state.prMerged, false, "a failed exclusion comment must block the merge");
    assert.equal(failedExclusionPost.log.some((args) => args[0] === "git" && args[1] === "push"), false);
    const postTwice = await run(baseState(), [
      "ROUND_UNAVAILABLE_REVIEWERS=$'gemini\\tprovider_overloaded\\t9901\\t1'; export ROUND_UNAVAILABLE_REVIEWERS",
      `jhw_pr_post_exclusion_comment 42 ${currentHead}`,
      `jhw_pr_post_exclusion_comment 42 ${currentHead}`,
      `jhw_pr_post_exclusion_comment 42 ${oldHead}`,
    ].join("\n"));
    assert.deepEqual(exclusionComments(postTwice).map((item) => item.body.split("\n").at(-1)), [
      `${exclusionMarker}head=${currentHead} excluded=gemini:provider_overloaded -->`,
      `${exclusionMarker}head=${oldHead} excluded=gemini:provider_overloaded -->`,
    ], "the exclusion comment must be posted once per head");

    const twoExcluded = await runResult(
      baseState(withDirectCodexReceipt({
        prHead: currentHead, runs: [workflowRun(), opencodeRun], issueComments: [geminiSticky(), opencodeSticky()],
        providerErrorArtifacts: geminiArtifacts(geminiErrors.provider_overloaded),
      })),
      [
        roundPlan("codex\\ngemini\\nopencode"),
        "ship_gemini_provider_failure 9901 1",
        "ship_opencode_provider_failure 9951 1",
        "printf 'unavailable=%s\\n' \"${ROUND_UNAVAILABLE_REVIEWERS//$'\\t'/:}\"",
        `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request codex=CLEAN`,
      ].join("\n"),
      { TMPDIR: providerTmp },
    );
    assert.equal(twoExcluded.code, 0, twoExcluded.stderr);
    assert.match(twoExcluded.stdout, /^unavailable=gemini:provider_overloaded:9901:1\nopencode:quota_exhausted:9951:1$/m,
      "a second exclusion must append its row, not overwrite the first");
    assert.equal(twoExcluded.state.prMerged, true);
    assert.match(exclusionComments(twoExcluded)[0]?.body ?? "",
      /- `gemini`: `provider_overloaded`\n- `opencode`: `quota_exhausted`\n\n<!-- jhw-pr:review-exclusion head=a{40} excluded=gemini:provider_overloaded,opencode:quota_exhausted -->$/);
    assert.doesNotMatch(exclusionComments(twoExcluded)[0].body, /high demand|503|automation-state/,
      "the public comment must not carry provider text");

    const geminiNextRound = await run(
      baseState({ issueComments: [geminiSticky()], providerErrorArtifacts: geminiArtifacts(geminiErrors.provider_overloaded) }),
      [
        "JHW_PR_AVAILABLE_WORKFLOWS=gemini-auto-review.yml; JHW_PR_ELIGIBLE_APPS=codex",
        "export JHW_PR_AVAILABLE_WORKFLOWS JHW_PR_ELIGIBLE_APPS",
        'ROUND_EXPECTED_REVIEWERS="$(jhw_pr_select_expected_reviewers)" || exit $?; export ROUND_EXPECTED_REVIEWERS',
        "ship_gemini_provider_failure 9901 1",
        "printf 'excluded=%s\\n' \"${ROUND_EXPECTED_REVIEWERS//$'\\n'/,}\"",
        'ROUND_EXPECTED_REVIEWERS="$(jhw_pr_select_expected_reviewers)" || exit $?',
        "printf 'next=%s\\n' \"${ROUND_EXPECTED_REVIEWERS//$'\\n'/,}\"",
      ].join("\n"),
      { TMPDIR: providerTmp },
    );
    assert.equal(geminiNextRound.stdout, "excluded=codex\nnext=gemini,codex\n",
      "a Gemini exclusion must last one round");
    assert.match(prText, /\nesac\n# Exclusion edits ROUND_EXPECTED_REVIEWERS only; the merge helper checks it against this copy\.\nROUND_PLANNED_REVIEWERS="\$ROUND_EXPECTED_REVIEWERS"\nexport ROUND_PLANNED_REVIEWERS\n/,
      "each round must keep its planned reviewers before any exclusion");
    assert.match(prText, /표시 사유\([^)]*\)와 무관하게 `ship_gemini_provider_failure <run_id> <run_attempt>`를 호출한다/,
      "Gemini failures must be classified whatever reason the sticky displays");
  });

  section("answers to earlier Codex requests", async () => {
    // #452: a request without a recorded result is often answered already, so its answer is read before it blocks or times out.
    await writeFile(geminiConfigPath, enabledGeminiCodeAssistConfig);
    const codex = "chatgpt-codex-connector[bot]";
    const earlierRequest = (options = {}) =>
      ({ ...appBudgetAttempt(95, { id: 9395, head: oldHead, ...options }), createdAt: requestCreatedAt });
    const plusOne = { id: 7401, actor: codex, content: "+1", createdAt: "2026-08-29T00:03:00Z" };
    const named = (commit, actor = codex) => ({ id: 9401, actor, createdAt: "2026-08-29T00:02:58Z",
      body: `Codex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${commit.slice(0, 10)}\`` });
    const refusal = { id: 9402, actor: codex, createdAt: "2026-08-29T00:02:58Z",
      body: "You have reached your Codex usage limits for code reviews." };
    const review = { id: 7501, actor: codex, commitId: oldHead, submittedAt: "2026-08-29T00:03:00Z", body: "Codex Review" };
    // GitHub moves commit_id to the new head when the commented line is still there, and keeps original_commit_id.
    const finding = (commitId, severity = "P1") => ({ id: 7601, reviewId: 7501, actor: codex, commitId, originalCommitId: oldHead,
      createdAt: "2026-08-29T00:03:00Z", body: `**${severity}** this drops the lock` });
    const clean = { issueComments: [earlierRequest(), named(oldHead)], issueReactions: [plusOne] };
    const ask = [
      "ship_codex_trigger || true",
      "printf '%s reason=%s round=%s/%s target=%s/%s request=%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_TRIGGER_REASON\" \"$ROUND_HEAD\" \"$ROUND_BASE_OID\" \"$SHIP_CODEX_TARGET_HEAD\" \"$SHIP_CODEX_TARGET_BASE_OID\" \"$SHIP_CODEX_REQUEST_COMMENT_ID\"",
    ].join("\n");
    const isResult = (item) => item.body.includes("jhw-pr:app-review-result:v1");
    const open = ["PENDING", "app_review_pending", []];
    const timedOut = ["STARTED", "", ["TIMEOUT/review_timeout/0"]];
    const same = (expected) => [expected, expected];
    for (const [name, state, [early, late]] of [
      ["a clean answer", clean, same(["STARTED", "", ["CLEAN/none/0"]])],
      ["a clean answer on another base", { issueComments: [earlierRequest({ head: currentHead, baseOid: oldBaseOid }), named(currentHead)],
        issueReactions: [plusOne] }, same(["STARTED", "", ["CLEAN/none/0"]])],
      ["a blocker on a line that is still there", { issueComments: [earlierRequest()], reviews: [review], pullComments: [finding(currentHead)] },
        same(["STARTED", "", ["FEEDBACK/none/1"]])],
      ["a blocker on a line that is gone", { issueComments: [earlierRequest()], reviews: [review], pullComments: [finding(oldHead)] },
        same(["STARTED", "", ["FEEDBACK/none/1"]])],
      ["a small note only", { issueComments: [earlierRequest()], reviews: [review], pullComments: [finding(currentHead, "P2")] },
        same(["STARTED", "", ["CLEAN/none/0"]])],
      ["a refusal", { issueComments: [earlierRequest(), refusal] }, same(["STARTED", "", ["FAILED/reviewer_response_failed/0"]])],
      ["no answer", { issueComments: [earlierRequest()] }, [open, timedOut]],
      ["a +1 that names no commit", { ...clean, issueComments: [earlierRequest()] }, [open, timedOut]],
      ["a +1 for another commit", { ...clean, issueComments: [earlierRequest(), named(currentHead)] }, [open, timedOut]],
      ["a +1 and another account that names the commit", { ...clean, issueComments: [earlierRequest(), named(oldHead, "someone")] }, [open, timedOut]],
      ["a clean answer to one of two requests for the same commit", { ...clean,
        issueComments: [earlierRequest(), earlierRequest({ id: 9396 }), named(oldHead)] }, [open, ["STARTED", "", ["TIMEOUT/review_timeout/0", "TIMEOUT/review_timeout/0"]]]],
      ["a blocker for one of two requests for the same commit", { issueComments: [earlierRequest(), earlierRequest({ id: 9396 })], reviews: [review],
        pullComments: [finding(currentHead)] }, [open, ["STARTED", "", ["TIMEOUT/review_timeout/0", "TIMEOUT/review_timeout/0"]]]],
      ["a refusal and a +1 in the same second", { ...clean, issueComments: [earlierRequest(), { ...refusal, createdAt: plusOne.createdAt }] }, [open, timedOut]],
      ["an answer to the older of two requests", { ...clean,
        issueComments: [earlierRequest(), earlierRequest({ id: 9396, head: "e".repeat(40) }), named(oldHead)] },
      [["PENDING", "app_review_pending", ["CLEAN/none/0"]], ["STARTED", "", ["CLEAN/none/0", "TIMEOUT/review_timeout/0"]]]],
      ["a clean answer that uses up the free reviews", { ...clean, issueComments: [...appBudgetHistory(2), ...clean.issueComments] },
        same(["STOP_RECOMMENDED", "app_review_not_worthwhile", ["CLEAN/none/0"]])],
      ["reviews that cannot be read", { ...clean, failEndpoints: ["/pulls/42/reviews?"] }, same(["TRIGGER_FAILED", "earlier_answer_unread", []])],
      ["a result that cannot be recorded", { ...clean, failPost: true }, same(["TRIGGER_FAILED", "earlier_answer_unrecorded", []])],
    ]) {
      for (const [when, seconds, [status, reason, results]] of [["before", 5 * 60, early], ["after", 20 * 60, late]]) {
        const label = `${name}, ${when} the time limit`;
        const asked = await run(baseState({ prHead: currentHead, nextId: 10800, ...state }), ask, { SHIP_NOW_EPOCH: String(requestEpoch + seconds) });
        const posted = asked.state.issueComments.slice(state.issueComments.length);
        assert.deepEqual(posted.filter(isResult).map(appBudgetResultState).map((r) => `${r.status}/${r.reason}/${r.blocking_count}`), results, `${label}: ${asked.stderr}`);
        for (const result of posted.filter(isResult).map(appBudgetResultState)) {
          const request = state.issueComments.find((item) => item.id === result.request_comment_id).budgetState;
          assert.deepEqual([result.head, result.base_oid, result.snapshot], [request.head, request.base_oid, request.snapshot], label);
          assert.equal(result.finding_digest === "none", result.blocking_count === 0, label);
        }
        const requests = posted.filter((item) => !isResult(item));
        assert.equal(requests.length, status === "STARTED" ? 1 : 0, `${label}: a new request goes out only when nothing holds it back`);
        const scope = `${currentHead}/${currentBaseOid}`;
        assert.equal(asked.stdout, `${status} reason=${reason} round=${scope} target=${["STARTED", "TRIGGER_FAILED"].includes(status) ? scope : "/"} request=${requests[0]?.id ?? ""}\n`,
          `${label}: the new round keeps its own coordinates`);
      }
    }

    const settled = await run(baseState({ prHead: currentHead, nextId: 10800, ...clean }), ask);
    const again = await run({ ...settled.state, prHead: "e".repeat(40) },
      `ROUND_HEAD=${"e".repeat(40)}\n${ask}`, { SHIP_NOW_EPOCH: String(requestEpoch + 5 * 60) });
    assert.match(again.stdout, /^PENDING reason=app_review_pending /, "the request of this round is now the open one");
    assert.equal(countPosts(again), 0, "a recorded answer is not recorded twice");

    // Two sessions recorded the answer to one request at the same moment. Without the later comment the ledger is readable again.
    const recorded = [10395, 10396].map(id => appBudgetResult(earlierRequest(), 95, { id }));
    for (const [name, results, expected, posts] of [
      ["the same result twice", recorded, "TRIGGER_FAILED reason=budget_ledger_invalid", 0],
      ["only the first result", recorded.slice(0, 1), "STARTED reason=", 1],
    ]) {
      const twice = await run(baseState({ prHead: currentHead, nextId: 10800, issueComments: [earlierRequest(), ...results] }), [
        "ship_codex_trigger || true", "printf '%s reason=%s\\n' \"$SHIP_CODEX_TRIGGER_STATUS\" \"$SHIP_CODEX_TRIGGER_REASON\"",
      ].join("\n"));
      assert.equal(twice.stdout, `${expected}\n`, `${name}: ${twice.stderr}`);
      assert.equal(twice.stderr.includes("duplicate result state"), posts === 0, `${name}: ${twice.stderr}`);
      assert.equal(countPosts(twice), posts, name);
    }

    const geminiOpen = await run(baseState({ issueComments: [earlierRequest({ reviewer: "gemini-code-assist" }), named(oldHead)], issueReactions: [plusOne] }),
      `jhw_pr_request_app_review gemini-code-assist ${currentHead} || printf 'rc=%s reason=%s\\n' "$?" "$JHW_PR_APP_REQUEST_REASON"`);
    assert.equal(geminiOpen.stdout, "rc=4 reason=app_review_pending\n", "only Codex answers can be read");
    assert.equal(geminiOpen.log.some((args) => args.some((arg) => arg.includes("/pulls/42/reviews"))), false);
  });

  section("refused merges and late answers", async () => {
    // #334: a failed head check says which check failed, so an unread head is never reported as a changed one.
    for (const { name, state = {}, before = "", code, stderr } of [
      { name: "the round contract is not loaded", before: "unset -f jhw_pr_verified_head_ref\n", code: 1,
        stderr: /^jhw_pr_verified_head_ref is not loaded; source pr-round-contract\.sh before merging\n$/ },
      { name: "the head lookup fails", state: { failHeadRefLookup: true }, code: 1,
        stderr: /^PR head could not be read; nothing was merged\n$/ },
      { name: "the head answer is empty", state: { prHead: "" }, code: 1,
        stderr: /^PR head could not be read; nothing was merged\n$/ },
      { name: "the head moved", state: { prHead: oldHead }, code: 3, stderr: /^PR head changed after review\n$/ },
      { name: "the head is in another repository", state: { isCrossRepository: true }, code: 3,
        stderr: /^PR head is in another repository\n$/ },
    ]) {
      const refused = await runResult(baseState({ prHead: currentHead, ...state }),
        `${before}jhw_pr_push_reviewed_merge 42 ${currentHead} ${currentBaseOid} main`);
      assert.equal(refused.code, code, `${name}: ${refused.stderr}`);
      assert.match(refused.stderr, stderr, name);
      assert.equal(refused.state.prMerged, false, name);
      assert.equal(refused.log.some((args) => args[0] === "git" && args[1] === "push"), false, name);
    }

    // #334: a refused PR body shows the rule and the line that refused it.
    const refusedBodyPath = join(tempRoot, "refused-pr-body.md");
    await writeFile(refusedBodyPath, validPrBody.replace("\nv1\n", "\nv2\n"), { mode: 0o600 });
    await chmod(refusedBodyPath, 0o600);
    const refusedBody = await runResult(baseState(),
      `jhw_pr_validate_change_evidence_snapshot ${JSON.stringify(refusedBodyPath)}`);
    assert.equal(refusedBody.code, 1);
    assert.match(refusedBody.stderr,
      /^- fixture-rule: line 2: [^\n]+\n[\s\S]*^PR body does not satisfy Change Evidence Contract v1$/m);

    // #334: a request that timed out is judged again, without a new request, once its answer arrives.
    const lateAttempt = appBudgetAttempt(97, {
      id: 9397, head: currentHead, baseOid: currentBaseOid, diffHash: appBudgetDiffHash, snapshot: appBudgetSnapshot,
    });
    lateAttempt.createdAt = requestCreatedAt;
    const latePosts = (result) => result.log.filter((args) => args.includes("POST")).length;
    const collectLate = [
      "ROUND_PLANNED_REVIEWERS=codex; ROUND_EXPECTED_REVIEWERS=codex; ROUND_UNAVAILABLE_REVIEWERS=''",
      "export ROUND_PLANNED_REVIEWERS ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS",
      "ship_codex_trigger",
      "ship_codex_signal_status || true",
      "printf 'status=%s reason=%s\\n' \"$SHIP_CODEX_REVIEW_STATUS\" \"$SHIP_CODEX_REVIEW_REASON\"",
    ].join("\n");
    const lateBudgetAndMerge = [
      collectLate,
      `jhw_pr_app_snapshot codex ${currentHead}`,
      "jhw_pr_app_budget_load codex jhw7500",
      "printf 'budget=%s\\n' \"$JHW_PR_APP_BUDGET_SUMMARY\"",
      `jhw_pr_merge_reviewed_head 42 ${currentHead} ${currentBaseOid} merge request "codex=$SHIP_CODEX_REVIEW_STATUS"`,
    ].join("\n");
    const afterDeadline = { SHIP_NOW_EPOCH: String(startEpoch + 60 + 20 * 60) };
    const lateClean = { id: 7497, actor: "chatgpt-codex-connector[bot]", content: "+1", createdAt: "2026-08-29T00:29:00Z" };
    const collectedTimeout = await run(
      baseState({ prHead: currentHead, nextId: 10600, issueComments: [lateAttempt] }), collectLate, afterDeadline);
    assert.equal(collectedTimeout.stdout, "status=TIMEOUT reason=\n");
    assert.equal(latePosts(collectedTimeout), 1);
    const manualTimeout = await run(
      baseState({ prHead: currentHead, nextId: 10600, issueComments: [lateAttempt] }),
      `jhw_pr_record_app_review_result codex ${lateAttempt.id} TIMEOUT review_timeout 0 none`, afterDeadline);
    for (const [name, timedOut] of [["collected", collectedTimeout], ["recorded by hand", manualTimeout]]) {
      const original = timedOut.state.issueComments.at(-1);
      assert.equal(appBudgetResultState(original).status, "TIMEOUT", name);
      const unanswered = await run(timedOut.state, collectLate, afterDeadline);
      assert.equal(unanswered.stdout, "status=TIMEOUT reason=\n", `${name}: no answer yet is still a timeout`);
      assert.equal(latePosts(unanswered), 0, `${name}: an unanswered recheck must not write`);

      const answered = await runResult({ ...timedOut.state, commentReactions: [lateClean] }, lateBudgetAndMerge, afterDeadline);
      assert.equal(answered.code, 0, `${name}: ${answered.stderr}`);
      assert.match(answered.stdout, /^status=CLEAN reason=\nbudget=attempts=1 completed=1 provider_failures=0 timeouts=0 remaining_blockers=0/m, name);
      assert.equal(latePosts(answered), 1, `${name}: only the recheck receipt is written, never a new request`);
      assert.equal(answered.state.prMerged, true, name);
      assert.equal(answered.state.issueComments.find((item) => item.id === original.id)?.body, original.body,
        `${name}: the timeout receipt must stay as it was written`);
      assert.equal(appBudgetResultState(answered.state.issueComments.at(-1)).supersedes_comment_id, original.id, name);

      // Evidence that an earlier collector run left in this shell must not make a verdict recorded by hand acceptable.
      const byHand = await runResult(timedOut.state,
        `SHIP_CODEX_HEAD_CONFIRMED=true; jhw_pr_record_app_review_result codex ${lateAttempt.id} CLEAN none 0 none`, afterDeadline);
      assert.notEqual(byHand.code, 0, `${name}: only the collector may replace a timeout`);
      assert.equal(latePosts(byHand), 0, name);

      const movedBase = await runResult({ ...timedOut.state, prBaseOid: oldBaseOid, commentReactions: [lateClean] },
        lateBudgetAndMerge, afterDeadline);
      assert.notEqual(movedBase.code, 0, `${name}: a timeout is rechecked only on its own base`);
      assert.equal(latePosts(movedBase), 0, name);
      assert.equal(movedBase.state.prMerged, false, name);
    }
    const lateBlocker = await runResult({
      ...collectedTimeout.state,
      pullComments: [{ id: 7597, actor: "chatgpt-codex-connector[bot]", createdAt: "2026-08-29T00:29:00Z",
        commitId: currentHead, originalCommitId: currentHead, body: "**P1** the late answer found a defect" }],
    }, lateBudgetAndMerge, afterDeadline);
    assert.match(lateBlocker.stdout, /^status=FEEDBACK reason=\nbudget=attempts=1 completed=1 provider_failures=0 timeouts=0 remaining_blockers=1/m);
    assert.notEqual(lateBlocker.code, 0);
    assert.equal(lateBlocker.state.prMerged, false, "a late blocker must keep the merge closed");

    // A +1 on the PR names no commit, so a late clean answer counts only when Codex said that it reviewed this head on this base.
    const rootClean = { ...lateClean, id: 7698 };
    const laterRequest = (scope, actor = "jhw7500") => ({
      ...appBudgetAttempt(98, { id: 10700, diffHash: "e".repeat(64), snapshot: "f".repeat(64), ...scope }),
      createdAt: "2026-08-29T00:27:00Z", actor,
    });
    const laterAnswer = (commit, { id = 10701, actor = "chatgpt-codex-connector[bot]" } = {}) => ({
      id, actor, createdAt: "2026-08-29T00:28:55Z",
      body: `<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${commit.slice(0, 10)}\``,
    });
    const lateReview = (commitId) => ({
      id: 7798, actor: "chatgpt-codex-connector[bot]", commitId, submittedAt: "2026-08-29T00:29:00Z", state: "COMMENTED", body: "**P2** a small note",
    });
    const lateInline = { id: 7898, actor: "chatgpt-codex-connector[bot]", createdAt: "2026-08-29T00:29:00Z",
      commitId: currentHead, originalCommitId: currentHead, body: "**P2** a small note" };
    const collectedLookupFailure = await run(
      baseState({ prHead: currentHead, nextId: 10600, issueComments: [lateAttempt], failEndpoints: ["/pulls/42/reviews?"] }),
      collectLate, afterDeadline);
    assert.equal(collectedLookupFailure.stdout, "status=FAILED reason=signal_lookup_failed\n");
    for (const [first, recorded] of [["timeout", collectedTimeout], ["lookup failure", collectedLookupFailure]]) {
      for (const [name, later, accepted, signals = { issueReactions: [rootClean] }] of [
        ["Codex named this commit", [laterAnswer(currentHead)], true],
        ["another head was requested, but Codex named this commit", [laterRequest({ head: oldHead }), laterAnswer(currentHead)], true],
        ["Codex reviewed this commit without a blocker", [], true, { reviews: [lateReview(currentHead)] }],
        ["Codex left a comment on this commit without a blocker", [], true, { pullComments: [lateInline] }],
        ["the +1 stands alone", [], false],
        ["the +1 stands alone after a request of another account", [laterRequest({ head: oldHead }, "someone")], false],
        ["Codex named another commit", [laterAnswer(oldHead)], false],
        ["Codex reviewed another commit", [], false, { issueReactions: [rootClean], reviews: [lateReview(oldHead)] }],
        ["another account named this commit", [laterAnswer(currentHead, { actor: "someone" })], false],
        ["Codex named this commit before the request", [laterAnswer(currentHead, { id: lateAttempt.id - 1 })], false],
        ["another base was requested", [laterRequest({ head: currentHead, baseOid: oldBaseOid }), laterAnswer(currentHead)], false],
        ["another account requested another base", [laterRequest({ head: currentHead, baseOid: oldBaseOid }, "someone"), laterAnswer(currentHead)], false],
      ]) {
        const label = `${first}: ${name}`;
        const late = await runResult({
          ...recorded.state, failEndpoints: [], ...signals,
          issueComments: [...recorded.state.issueComments, ...later],
        }, lateBudgetAndMerge, afterDeadline);
        assert.equal(late.state.prMerged, accepted, `${label}: ${late.stdout} ${late.stderr.slice(-300)}`);
        assert.equal(latePosts(late), accepted ? 1 : 0, `${label}: a refused answer must not be recorded`);
        assert.match(late.stdout, accepted ? /^status=CLEAN reason=\n/ : /^status=FAILED reason=result_record_failed\n/, label);
      }
    }
  });

  try {
    const only = process.argv[2];
    if (only !== undefined) {
      assert.ok(sections.has(only), `unknown section: ${only}`);
      await sections.get(only)();
    } else {
      await runSections([...sections.keys()]);
      console.log("pr skill contract: ok");
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

process.exitCode = 1; // until main() has finished, so that a run that stops early is not taken for a pass
main().then(() => { process.exitCode = 0; }, (error) => console.error(error));
