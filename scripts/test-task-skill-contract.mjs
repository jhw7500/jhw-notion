#!/usr/bin/env node
// Consumer contracts for the canonical /jhw:task start gate. These execute
// each route through a strict fake installed launcher instead of matching prose.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, chmod, copyFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { namedGuides, readSkillWithGuides } from "./test-support/skill-text.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const canonicalTask = join(repoRoot, "skills", "claude", "task.md");
const codexReference = join(repoRoot, "skills", "codex", "jhw-task", "references", "task.md");
const canonicalFinishRunner = join(repoRoot, "skills", "claude", "scripts", "task-finish.sh");
const finishRunnerPaths = {
  claude: [".claude", "commands", "jhw", "scripts", "task-finish.sh"],
  codex: [".codex", "skills", "jhw-task", "references", "task-finish.sh"],
  gemini: [".gemini", "commands", "jhw", "scripts", "task-finish.sh"],
  opencode: [".config", "opencode", "skills", "jhw", "scripts", "task-finish.sh"],
};
const currentTaskId = "tsk-018f1234-5678-7abc-8def-0123456789ab";
const targetTaskId = "tsk-028f1234-5678-7abc-8def-0123456789ab";
const currentClaimId = "clm-018f1234-5678-7abc-8def-0123456789ac";
const startedClaimId = "clm-028f1234-5678-7abc-8def-0123456789ac";
const worktreeRef = "wt-0123456789ab-created";
const issueUrl = "https://github.com/example/consumer/issues/74";
const originAdapter = "codex";
const sessionValue = "session verified $(printf session-expanded)";
const tempAlias = "temporary alias $(printf alias-expanded)";
const tempGoal = "goal with spaces $(printf goal-expanded)";
const doneValues = [
  "first done condition $(printf done-one-expanded)",
  "second done condition with spaces",
  "third done condition with 'single quotes' and `printf done-three-expanded`",
];
const scopeValues = [
  "skills/claude/task.md $(printf scope-one-expanded)",
  "scripts/test task contract.mjs",
  "third scope with 'single quotes' and `printf scope-three-expanded`",
];
const validationValues = [
  "verified-validation $(printf validation-expanded)",
  "second validation `printf validation-backtick-expanded`",
];
const outcomeValue = "verified-result $(printf outcome-expanded)";
const progressValue = "verified-progress $(printf progress-expanded)";
const failuresValue = "verified-failures $(printf failures-expanded)";
const nextStepValue = "verified-next-step $(printf next-step-expanded)";
const relatedEvidenceValue = "verified-evidence $(printf evidence-expanded)";
const sourceRevisionValue = "source revision $(printf source-expanded)";
const activeWorkMinutesValue = "17.5";
const adversarialCheckoutName =
  "target checkout $(touch sentinel-dollar) `touch sentinel-backtick` 'single' \"double\" \\backslash";
const exactReportingRule = "`task start` 성공 시 launcher result에서 오직 `task_id`, `claim_id`, `branch`, `worktree_ref` 네 필드만 사용자에게 보고하고 다른 result 필드는 보고하거나 출력하지 않는다.";
const exactSwitchRule = "finish는 절대 반복하지 않는다. 이후 start는 별도 사용자 승인을 받고 해당 error의 결과 해석 규칙이 허용할 때만 새로 실행하며, `REGISTRY_MOVED_DURING_READ`는 자동 retry나 explicit-mode fallback을 허용하지 않는다.";
const startedTaskEnvelope = {
  command: "task start",
  result: {
    task_id: targetTaskId,
    claim_id: startedClaimId,
    branch: "task/0123456789ab-created",
    worktree_ref: worktreeRef,
    project_id: "prj-resolved-extra",
    repo_id: "repo-resolved-extra",
  },
};
const finishedTaskEnvelope = {
  command: "task finish",
  result: {
    task_id: currentTaskId,
    claim_id: currentClaimId,
    status: "completed",
    released_at: "2026-08-26T00:00:00.000Z",
    worktree_removed: false,
  },
};
const inactiveDiscoveryEnvelope = {
  command: "task recover",
  result: {
    kind: "resolved",
    task_id: targetTaskId,
    state: "inactive",
    handoff: { available: false },
    released: { available: false },
  },
};
const releasedDiscoveryEnvelope = {
  command: "task recover",
  result: {
    kind: "resolved", task_id: targetTaskId, state: "inactive", handoff: { available: false },
    released: {
      available: true, unique_latest: true, repository_slug: "example/control", claim_id: startedClaimId,
      status: "completed", released_at: "2026-08-26T00:00:00.000Z", host: "build-host",
      branch: "task/0123456789ab-created", worktree_ref: worktreeRef,
      registry_head: "a".repeat(40), history_sha256: "b".repeat(64),
      cleanup: { target: "matched", snapshot_sha256: "c".repeat(64), source_ref: "refs/heads/main",
        source_head: "d".repeat(40), worktree_head: "e".repeat(40) },
    },
  },
};
const activeDiscoveryEnvelope = {
  command: "task recover",
  result: {
    kind: "resolved",
    task_id: targetTaskId,
    state: "active",
    claim: {
      task_id: targetTaskId,
      claim_id: startedClaimId,
      host: "build-host",
      branch: "task/0123456789ab-created",
      worktree_ref: worktreeRef,
      started_at: "2026-08-26T00:00:00.000Z",
    },
    recovery: {
      process_exists: false,
      worktree_mapped: true,
      dirty: false,
      ahead: 0,
    },
  },
};
const routes = [{ name: "formal" }, { name: "temporary" }, { name: "resume" }];

function contractBlock(markdown, name) {
  const match = markdown.match(
    new RegExp(`<!-- task-start-contract: ${name}:begin -->\\n` +
      "```bash\\n([\\s\\S]*?)```\\n" +
      `<!-- task-start-contract: ${name}:end -->`),
  );
  assert.ok(match, `task skill must expose executable ${name} Task-start contract`);
  return match[1];
}

function lifecycleContractBlock(markdown, name) {
  const match = markdown.match(
    new RegExp(`<!-- task-lifecycle-contract: ${name}:begin -->\\n` +
      "```bash\\n([\\s\\S]*?)```\\n" +
      `<!-- task-lifecycle-contract: ${name}:end -->`),
  );
  assert.ok(match, `task skill must expose executable ${name} Task-lifecycle contract`);
  return match[1];
}

function reportContractBlock(markdown) {
  const match = markdown.match(
    /<!-- task-report-contract: start-success:begin -->\n```javascript\n([\s\S]*?)```\n<!-- task-report-contract: start-success:end -->/,
  );
  assert.ok(match, "task skill must expose executable exact four-field start reporting recipe");
  return match[1];
}

function materialize(command) {
  return command
    .replaceAll("<owner>", "example")
    .replaceAll("<repo>", "consumer")
    .replaceAll("<number>", "74")
    .replaceAll("<alias>", tempAlias)
    .replaceAll("<temp-alias>", tempAlias)
    .replaceAll("<goal>", tempGoal)
    .replaceAll("<condition-1>", doneValues[0])
    .replaceAll("<condition-2>", doneValues[1])
    .replaceAll("<scope-1>", scopeValues[0])
    .replaceAll("<scope-2>", scopeValues[1])
    .replaceAll("<condition>", doneValues[0])
    .replaceAll("<scope>", scopeValues[0])
    .replaceAll("<tsk-id>", targetTaskId)
    .replaceAll("<result>", outcomeValue)
    .replaceAll("<progress>", progressValue)
    .replaceAll("<failures>", failuresValue)
    .replaceAll("<next-step>", nextStepValue)
    .replaceAll("<related-adr-and-evidence>", relatedEvidenceValue)
    .replaceAll("<claude|codex|gemini|opencode>", originAdapter)
    .replaceAll("<session-id>", sessionValue);
}

// Apply the documented count-based template to variable names only. Values
// stay in the child environment, including whitespace and shell metacharacters.
function repeatField(command, field, count, flag = "") {
  if (count === 1) return command;
  const prefix = "JHW_" + field;
  const check = 'test -n "${' + prefix + '_1-}" || exit 1';
  const operand = flag + '"$' + prefix + '_1"';
  const copies = (example, separator) => Array.from({ length: count }, (_, i) =>
    example.replace(prefix + "_1", prefix + "_" + (i + 1))).join(separator);
  return command
    .replace('"${' + prefix + '_COUNT-}" = 1', '"${' + prefix + '_COUNT-}" = ' + count)
    .replace(check, copies(check, "\n"))
    .replace(operand, copies(operand, " "));
}

function temporaryCommand(command) {
  return repeatField(repeatField(command, "DONE", doneValues.length, "--done "),
    "SCOPE", scopeValues.length, "--scope ");
}

function expectedStartArgs(route, checkoutRoot, adapter = originAdapter) {
  if (route === "formal") {
    return [
      "task", "start", "--resolve-from-checkout", "true", "--repo-path", checkoutRoot,
      "--issue-url", issueUrl, "--origin-adapter", adapter, "--session", sessionValue,
    ];
  }
  if (route === "temporary") {
    const args = [
      "task", "start", "--resolve-from-checkout", "true", "--repo-path", checkoutRoot,
      "--temp-alias", tempAlias, "--goal", tempGoal,
    ];
    for (const done of doneValues) args.push("--done", done);
    for (const scope of scopeValues) args.push("--scope", scope);
    args.push("--origin-adapter", adapter, "--session", sessionValue);
    return args;
  }
  return [
    "task", "start", "--task", targetTaskId, "--repo-path", checkoutRoot,
    "--origin-adapter", adapter, "--session", sessionValue,
  ];
}

function expectedRecoveryDiscoveryArgs(checkoutRoot) {
  return [
    "task", "recover", "--action", "status",
    "--resolve-from-checkout", "true", "--repo-path", checkoutRoot,
    "--issue-url", issueUrl,
  ];
}

function makeFinishInput(status, overrides = {}) {
  return {
    status,
    outcome: status === "completed" ? outcomeValue : "",
    sourceRevision: "",
    activeWorkMinutes: "",
    progress: "",
    failures: "",
    nextStep: "",
    relatedEvidence: "",
    validations: [validationValues[0]],
    ...overrides,
  };
}

function expectedFinishArgs(input) {
  const base = [
    "task", "finish", "--task", currentTaskId, "--claim", currentClaimId,
    "--status", input.status,
  ];
  if (input.status === "completed") {
    base.push("--outcome", input.outcome);
  }
  if (input.status === "handoff") {
    if (input.progress) base.push("--progress", input.progress);
    if (input.failures) base.push("--failures", input.failures);
    if (input.nextStep) base.push("--next-step", input.nextStep);
    if (input.relatedEvidence) base.push("--related-adr-and-evidence", input.relatedEvidence);
  }
  if (input.status === "handoff" && input.sourceRevision) {
    base.push("--source-task-revision", input.sourceRevision);
  }
  if (input.activeWorkMinutes) base.push("--active-work-minutes", input.activeWorkMinutes);
  for (const validation of input.validations) base.push("--validation", validation);
  return base;
}

const fakeLauncherSource = String.raw`#!/usr/bin/node
const { appendFileSync } = require("fs");
const argv = process.argv.slice(2);
appendFileSync(process.env.JHW_TASK_CONTRACT_LOG, JSON.stringify(argv) + "\n");
if (argv[0] === "task" && argv[1] === "start") {
  // The real launcher runs its own preflight before it forwards a start.
  const preflightExit = Number(process.env.JHW_TASK_CONTRACT_PREFLIGHT_EXIT);
  if (preflightExit !== 0) process.exit(preflightExit);
  const validStarts = JSON.parse(process.env.JHW_TASK_CONTRACT_VALID_STARTS);
  if (!validStarts.some((expected) => JSON.stringify(argv) === JSON.stringify(expected))) {
    process.stderr.write(JSON.stringify({ error: { code: "INVALID_TEST_ARGV" } }) + "\n");
    process.exit(64);
  }
  const error = process.env.JHW_TASK_CONTRACT_TASK_START_ERROR;
  if (error) {
    process.stderr.write(JSON.stringify({ error: { code: error } }) + "\n");
    process.exit(1);
  }
  const exit = Number(process.env.JHW_TASK_CONTRACT_TASK_START_EXIT);
  if (exit !== 0) {
    process.stderr.write(JSON.stringify({ error: { code: "TASK_START_TEST_FAILURE" } }) + "\n");
    process.exit(exit);
  }
  process.stdout.write(process.env.JHW_TASK_CONTRACT_TASK_START_PAYLOAD + "\n");
  process.exit(0);
}
if (argv[0] === "task" && argv[1] === "finish") {
  const validFinishes = JSON.parse(process.env.JHW_TASK_CONTRACT_VALID_FINISHES);
  if (!validFinishes.some((expected) => JSON.stringify(argv) === JSON.stringify(expected))) {
    process.stderr.write(JSON.stringify({ error: { code: "INVALID_TEST_ARGV" } }) + "\n");
    process.exit(64);
  }
  const exit = Number(process.env.JHW_TASK_CONTRACT_FINISH_EXIT);
  if (exit !== 0) {
    process.stderr.write(JSON.stringify({ error: { code: "FINISH_TEST_FAILURE" } }) + "\n");
    process.exit(exit);
  }
  const payload = JSON.parse(process.env.JHW_TASK_CONTRACT_FINISH_PAYLOAD);
  payload.result.status = argv[argv.indexOf("--status") + 1];
  process.stdout.write(JSON.stringify(payload) + "\n");
  process.exit(0);
}
if (argv[0] === "task" && argv[1] === "recover") {
  const expected = JSON.parse(process.env.JHW_TASK_CONTRACT_VALID_RECOVERY);
  if (JSON.stringify(argv) !== JSON.stringify(expected)) {
    process.stderr.write(JSON.stringify({ error: { code: "INVALID_TEST_ARGV" } }) + "\n");
    process.exit(64);
  }
  process.stdout.write(process.env.JHW_TASK_CONTRACT_RECOVERY_PAYLOAD + "\n");
  process.exit(0);
}
process.exit(64);
`;

const fakeRawControlBashEnv = String.raw`jhw-control() {
  printf '%s\n' "$*" >> "$JHW_TASK_CONTRACT_RAW_LOG"
  return 97
}
export -f jhw-control
`;

async function createCheckout(root, name = "checkout") {
  const checkout = join(root, name);
  await mkdir(checkout, { recursive: true });
  await execFileAsync("git", ["init", "--quiet"], { cwd: checkout });
  return checkout;
}

async function installFakeLauncher(root) {
  const home = join(root, "home");
  const bin = join(home, ".local", "bin");
  const launcher = join(bin, "jhw-control-host");
  await mkdir(bin, { recursive: true });
  await writeFile(launcher, fakeLauncherSource, { mode: 0o755 });
  return { home, launcher };
}

async function installFinishRunner(home, adapter = originAdapter) {
  const installed = join(home, ...finishRunnerPaths[adapter]);
  await mkdir(dirname(installed), { recursive: true });
  await copyFile(canonicalFinishRunner, installed);
  await chmod(installed, 0o755);
  return installed;
}

async function installFakeRawControl(root) {
  const bashEnv = join(root, "fake-raw-control.bash");
  await writeFile(bashEnv, fakeRawControlBashEnv);
  return bashEnv;
}

function launcherEnv({
  home,
  adapter = originAdapter,
  log,
  rawLog,
  bashEnv,
  checkoutRoot,
  preflightExit = 0,
  taskStartExit = 0,
  taskStartError = "",
  finishExit = 0,
  finishInput = makeFinishInput("handoff"),
  targetCheckout = checkoutRoot,
  recoveryPayload = inactiveDiscoveryEnvelope,
}) {
  return {
    HOME: home,
    PATH: "/usr/bin:/bin",
    BASH_ENV: bashEnv,
    JHW_TASK_CONTRACT_LOG: log,
    JHW_TASK_CONTRACT_RAW_LOG: rawLog,
    JHW_TASK_CONTRACT_PREFLIGHT_EXIT: String(preflightExit),
    JHW_TASK_CONTRACT_TASK_START_EXIT: String(taskStartExit),
    JHW_TASK_CONTRACT_TASK_START_ERROR: taskStartError,
    JHW_TASK_CONTRACT_TASK_START_PAYLOAD: JSON.stringify(startedTaskEnvelope),
    JHW_TASK_CONTRACT_VALID_STARTS: JSON.stringify(routes.map(({ name }) => expectedStartArgs(name, checkoutRoot, adapter))),
    JHW_TASK_CONTRACT_FINISH_EXIT: String(finishExit),
    JHW_TASK_CONTRACT_FINISH_PAYLOAD: JSON.stringify(finishedTaskEnvelope),
    JHW_TASK_CONTRACT_VALID_FINISHES: JSON.stringify([expectedFinishArgs(finishInput)]),
    JHW_TASK_CONTRACT_VALID_RECOVERY: JSON.stringify(expectedRecoveryDiscoveryArgs(checkoutRoot)),
    JHW_TASK_CONTRACT_RECOVERY_PAYLOAD: JSON.stringify(recoveryPayload),
    JHW_FINISH_STATUS: finishInput.status,
    JHW_CURRENT_TASK_ID: finishInput.taskId ?? currentTaskId,
    JHW_CURRENT_CLAIM_ID: finishInput.claimId ?? currentClaimId,
    JHW_FINISH_OUTCOME: finishInput.outcome,
    JHW_SOURCE_TASK_REVISION: finishInput.sourceRevision,
    JHW_ACTIVE_WORK_MINUTES: finishInput.activeWorkMinutes,
    JHW_HANDOFF_PROGRESS: finishInput.progress,
    JHW_HANDOFF_FAILURES: finishInput.failures,
    JHW_HANDOFF_NEXT_STEP: finishInput.nextStep,
    JHW_HANDOFF_RELATED_EVIDENCE: finishInput.relatedEvidence,
    JHW_VALIDATION_COUNT: String(finishInput.validations.length),
    ...Object.fromEntries(finishInput.validations.map((value, index) =>
      [`JHW_VALIDATION_${index + 1}`, value])),
    JHW_TARGET_CHECKOUT: targetCheckout,
    JHW_TARGET_TASK_ID: targetTaskId,
    JHW_TARGET_ISSUE_URL: issueUrl,
    JHW_ORIGIN_ADAPTER: adapter,
    JHW_SESSION_VALUE: sessionValue,
    JHW_TEMP_ALIAS: tempAlias,
    JHW_TEMP_GOAL: tempGoal,
    JHW_DONE_COUNT: String(doneValues.length),
    JHW_SCOPE_COUNT: String(scopeValues.length),
    ...Object.fromEntries(doneValues.map((value, index) => [`JHW_DONE_${index + 1}`, value])),
    ...Object.fromEntries(scopeValues.map((value, index) => [`JHW_SCOPE_${index + 1}`, value])),
  };
}

async function runRecoveryDiscovery(markdown, recoveryPayload = inactiveDiscoveryEnvelope) {
  const root = await mkdtemp(join(tmpdir(), "jhw-task-recovery-discovery-contract-"));
  try {
    const log = join(root, "launcher.log");
    const rawLog = join(root, "raw-control.log");
    const checkoutRoot = await createCheckout(root);
    const { home } = await installFakeLauncher(root);
    const bashEnv = await installFakeRawControl(root);
    const command = `${contractBlock(markdown, "gate")}\n${lifecycleContractBlock(markdown, "recovery-discovery")}`;
    const result = await execFileAsync("bash", ["-c", command], {
      cwd: checkoutRoot,
      env: launcherEnv({ home, log, rawLog, bashEnv, checkoutRoot, recoveryPayload }),
    }).then(
      ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
      (error) => ({ exitCode: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
    );
    return {
      ...result,
      calls: await readCalls(log),
      rawCalls: await readRawCalls(rawLog),
      checkoutRoot,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function pathExists(path) {
  return access(path).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

function finishContractBlock(markdown, adapter, validationCount) {
  const marker = adapter === "codex" ? "finish" : `finish-${adapter}`;
  return repeatField(lifecycleContractBlock(markdown, marker), "VALIDATION", validationCount);
}

function composedSwitchCommand(markdown, target, adapter, validationCount) {
  const finish = finishContractBlock(markdown, adapter, validationCount);
  const targetRoot = lifecycleContractBlock(markdown, "switch-target-root");
  const start = lifecycleContractBlock(markdown, `switch-${target}-start`);
  return [targetRoot, finish, target === "temporary" ? temporaryCommand(start) : start].join("\n");
}

async function readCalls(path) {
  const content = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return content.trim().split("\n").filter(Boolean).map(JSON.parse);
}

async function readRawCalls(path) {
  const content = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return content.trim().split("\n").filter(Boolean);
}

async function runWorkflow(markdown, route, {
  preflightExit = 0,
  taskStartExit = 0,
  taskStartError = "",
  envOverrides = {},
  omittedEnv = [],
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "jhw-task-skill-contract-"));
  try {
    const log = join(root, "launcher.log");
    const rawLog = join(root, "raw-control.log");
    const checkoutRoot = await createCheckout(root);
    const { home } = await installFakeLauncher(root);
    const bashEnv = await installFakeRawControl(root);
    const start = contractBlock(markdown, route.name);
    const command = [contractBlock(markdown, "gate"), route.name === "temporary" ? temporaryCommand(start) : start].join("\n");
    const env = {
      ...launcherEnv({
        home, log, rawLog, bashEnv, checkoutRoot, preflightExit, taskStartExit, taskStartError,
      }),
      ...envOverrides,
    };
    for (const key of omittedEnv) delete env[key];
    const result = await execFileAsync("bash", ["-c", materialize(command)], {
      cwd: checkoutRoot,
      env,
    }).then(
      ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
      (error) => ({ exitCode: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
    );
    const calls = await readCalls(log);
    const rawCalls = await readRawCalls(rawLog);
    return { ...result, calls, rawCalls, checkoutRoot };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runStartReportingRecipe(markdown) {
  const result = await execFileAsync(process.execPath, ["-e", reportContractBlock(markdown)], {
    env: {
      PATH: "/usr/bin:/bin",
      JHW_TASK_START_ENVELOPE: JSON.stringify(startedTaskEnvelope),
    },
  });
  return JSON.parse(result.stdout);
}

async function runFinishWorkflow(markdown, { finishInput, finishExit = 0, adapter = originAdapter }) {
  const root = await mkdtemp(join(tmpdir(), "jhw-task-finish-contract-"));
  try {
    const log = join(root, "launcher.log");
    const rawLog = join(root, "raw-control.log");
    const checkoutRoot = await createCheckout(root);
    const { home } = await installFakeLauncher(root);
    await installFinishRunner(home, adapter);
    const bashEnv = await installFakeRawControl(root);
    const result = await execFileAsync("bash", ["-c", finishContractBlock(markdown, adapter, finishInput.validations.length)], {
      cwd: checkoutRoot,
      env: launcherEnv({ home, log, rawLog, bashEnv, checkoutRoot, finishExit, finishInput, adapter }),
    }).then(
      ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
      (error) => ({ exitCode: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
    );
    return {
      ...result,
      calls: await readCalls(log),
      rawCalls: await readRawCalls(rawLog),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runSwitchWorkflow(markdown, {
  status,
  target,
  adapter = originAdapter,
  finishExit = 0,
  taskStartExit = 0,
  taskStartError = "",
  invalidTargetRoot = false,
  adversarialTargetRoot = false,
  missingFinishRunner = false,
  finishInput = makeFinishInput(status),
}) {
  const root = await mkdtemp(join(tmpdir(), "jhw-task-switch-contract-"));
  try {
    const log = join(root, "launcher.log");
    const rawLog = join(root, "raw-control.log");
    const checkoutRoot = await createCheckout(
      root,
      adversarialTargetRoot ? adversarialCheckoutName : "checkout",
    );
    const { home } = await installFakeLauncher(root);
    if (!missingFinishRunner) await installFinishRunner(home, adapter);
    const bashEnv = await installFakeRawControl(root);
    const targetValue = invalidTargetRoot ? "relative-target" : checkoutRoot;
    const command = composedSwitchCommand(markdown, target, adapter, finishInput.validations.length);
    const result = await execFileAsync(
      "bash",
      ["-c", command, "task-switch-contract"],
      {
        cwd: root,
        env: launcherEnv({
          home,
          adapter,
          log,
          rawLog,
          bashEnv,
          checkoutRoot,
          finishExit,
          taskStartExit,
          taskStartError,
          finishInput,
          targetCheckout: targetValue,
        }),
      },
    ).then(
      ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
      (error) => ({ exitCode: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
    );
    return {
      ...result,
      calls: await readCalls(log),
      rawCalls: await readRawCalls(rawLog),
      checkoutRoot,
      sentinelExecuted: await Promise.all([
        pathExists(join(root, "sentinel-dollar")),
        pathExists(join(root, "sentinel-backtick")),
      ]).then((values) => values.some(Boolean)),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function commandName(call) {
  return call.slice(0, 2).join(" ");
}

async function assertStrictLauncherOracle() {
  const root = await mkdtemp(join(tmpdir(), "jhw-task-launcher-oracle-"));
  try {
    const log = join(root, "launcher.log");
    const rawLog = join(root, "raw-control.log");
    const checkoutRoot = "/checkout/oracle";
    const { home, launcher } = await installFakeLauncher(root);
    const bashEnv = await installFakeRawControl(root);
    const validFormal = expectedStartArgs("formal", checkoutRoot);
    const validTemporary = expectedStartArgs("temporary", checkoutRoot);
    const validResume = expectedStartArgs("resume", checkoutRoot);
    const invalidStarts = [
      validFormal.slice(0, -2),
      [...validFormal, "--task", targetTaskId],
      [...validFormal, "--project", "prj-forbidden", "--repo-id", "repo-forbidden"],
      validTemporary.filter((value, index) => !([10, 11, 12, 13].includes(index))),
      [...validTemporary, "--issue-url", issueUrl],
      [...validResume, "--resolve-from-checkout", "true"],
      [...validTemporary, "[--done", "condition", "...]"],
    ];
    for (const argv of invalidStarts) {
      const result = await execFileAsync(launcher, argv, {
        env: launcherEnv({ home, log, rawLog, bashEnv, checkoutRoot }),
      }).then(
        () => ({ exitCode: 0, stderr: "" }),
        (error) => ({ exitCode: error.code, stderr: error.stderr ?? "" }),
      );
      assert.equal(result.exitCode, 64,
        `strict fake launcher must reject invalid argv: ${JSON.stringify(argv)}; stderr=${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stderr), { error: { code: "INVALID_TEST_ARGV" } });
    }
    const validRecovery = expectedRecoveryDiscoveryArgs(checkoutRoot);
    const invalidRecoveries = [
      [...validRecovery, "--expect", currentClaimId],
      [...validRecovery, "--session", sessionValue],
      validRecovery.filter((value) => value !== issueUrl),
      validRecovery.map((value) => value === "status" ? "takeover" : value),
    ];
    for (const argv of invalidRecoveries) {
      const result = await execFileAsync(launcher, argv, {
        env: launcherEnv({ home, log, rawLog, bashEnv, checkoutRoot }),
      }).then(
        () => ({ exitCode: 0, stderr: "" }),
        (error) => ({ exitCode: error.code, stderr: error.stderr ?? "" }),
      );
      assert.equal(result.exitCode, 64,
        `strict fake launcher must reject invalid recovery argv: ${JSON.stringify(argv)}; stderr=${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stderr), { error: { code: "INVALID_TEST_ARGV" } });
    }
    const completedInput = makeFinishInput("completed");
    const handoffInput = makeFinishInput("handoff");
    const validCompleted = expectedFinishArgs(completedInput);
    const invalidFinishes = [
      { argv: validCompleted.slice(0, -2), input: completedInput },
      { argv: validCompleted.filter((value) => value !== outcomeValue), input: completedInput },
      { argv: [...validCompleted, "--progress", progressValue], input: completedInput },
      { argv: [...expectedFinishArgs(handoffInput), "--outcome", outcomeValue], input: handoffInput },
      {
        argv: [
          "task", "finish", "--task", currentTaskId, "--claim", currentClaimId,
          "--status", "completed", "--outcome", outcomeValue,
          "--source-task-revision", sourceRevisionValue,
          "--validation", validationValues[0],
        ],
        input: completedInput,
      },
      {
        argv: [
          "task", "finish", "--task", currentTaskId, "--claim", currentClaimId,
          "--status", "abandoned", "--source-task-revision", sourceRevisionValue,
          "--validation", validationValues[0],
        ],
        input: makeFinishInput("abandoned"),
      },
    ];
    for (const { argv, input } of invalidFinishes) {
      const result = await execFileAsync(launcher, argv, {
        env: launcherEnv({ home, log, rawLog, bashEnv, checkoutRoot, finishInput: input }),
      }).then(
        () => ({ exitCode: 0, stderr: "" }),
        (error) => ({ exitCode: error.code, stderr: error.stderr ?? "" }),
      );
      assert.equal(result.exitCode, 64,
        `strict fake launcher must reject invalid finish argv: ${JSON.stringify(argv)}; stderr=${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stderr), { error: { code: "INVALID_TEST_ARGV" } });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function assertLauncherV3Fixtures() {
  assert.equal(startedTaskEnvelope.command, "task start");
  assert.deepEqual(Object.keys(startedTaskEnvelope.result), [
    "task_id", "claim_id", "branch", "worktree_ref", "project_id", "repo_id",
  ], "producer fixture must contain extra safe fields so reporting is not fixture-tautological");
  assert.match(startedTaskEnvelope.result.task_id,
    /^tsk-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(startedTaskEnvelope.result.claim_id,
    /^clm-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(startedTaskEnvelope.result.worktree_ref, /^wt-[a-z0-9][a-z0-9-]{1,120}$/);
  assert.equal(startedTaskEnvelope.result.branch, `task/${startedTaskEnvelope.result.worktree_ref.slice(3)}`);
  assert.notEqual(currentTaskId, targetTaskId,
    "strict oracle must distinguish the released Task from the resumed target Task");
  assert.notEqual(currentClaimId, startedClaimId,
    "strict oracle must distinguish the released Claim from the new Claim");
  assert.equal(finishedTaskEnvelope.command, "task finish");
  assert.deepEqual(Object.keys(finishedTaskEnvelope.result), [
    "task_id", "claim_id", "status", "released_at", "worktree_removed",
  ]);
}

function assertStaticStartContract(label, markdown) {
  for (const removed of ["portfolio_state", "bind_portfolio_coordinates", "verified_checkout_slug"]) {
    assert.doesNotMatch(markdown, new RegExp(removed), `${label}: client portfolio binding must stay deleted`);
  }
  assert.doesNotMatch(markdown, /jhw-control-host" portfolio status/);
  assert.doesNotMatch(markdown, /(^|[^-])jhw-control task start/m);
  assert.doesNotMatch(markdown, /rtk git/);
  assert.doesNotMatch(contractBlock(markdown, "gate"), /preflight/,
    `${label}: the start gate must leave the check to the launcher, which runs it before every start`);
  assert.match(markdown, /launcher는 `task start`를 넘기기 전에 스스로 `preflight`를 실행하고, 실패하면 Task·Claim·worktree를 바꾸지 않은 채 그 exit로 끝낸다/,
    `${label}: the document must say who runs the check and what a failure leaves behind`);
  assert.ok(markdown.includes(exactReportingRule), `${label}: exact four-field reporting rule is required`);
  assert.ok(markdown.includes(exactSwitchRule), `${label}: exact separately-authorized switch-start rule is required`);
  assert.doesNotMatch(markdown, /start 재시도는 finish를 반복하지 않고 start만 다시 실행한다/);
  assert.match(markdown, /PROJECT_REPOSITORY_NOT_FOUND[^\n]*올바른 Project Record에 Repository를 등록/);
  assert.match(markdown, /PROJECT_REPOSITORY_AMBIGUOUS[^\n]*Project association을 하나로 줄/);
  assert.match(markdown,
    /PROJECT_REPOSITORY_NOT_FOUND[^\n]*PROJECT_REPOSITORY_AMBIGUOUS[^\n]*추측[^\n]*임의 선택[^\n]*자동 재시도[^\n]*explicit mode fallback[^\n]*금지/);
  assert.match(markdown,
    /resolver `task start`\/`task finish`[^\n]*REGISTRY_MOVED_DURING_READ[^\n]*자동 재실행 없이 멈추고 보고/);
  assert.match(markdown,
    /수동 재실행[^\n]*`status`[^\n]*`handoff`[^\n]*`assert-owner`[^\n]*`recover --action status`[^\n]*읽기 전용 명령에만 제한/);
}

function assertCoordinateLessResumeContract(label, markdown) {
  const discovery = markdown.match(
    /## 좌표 없는 Task\/Handoff 수신 발견\n([\s\S]*?)\n## checkout과 Issue로 기존 formal Task 발견/,
  )?.[1];
  assert.ok(discovery, label + ": coordinate-less discovery must remain available");
  assert.match(discovery, /인자 없는[^\n]*\/jhw:task resume/,
    label + ": argument-free resume must enter existing handoff discovery");
  assert.match(discovery, /\.ai\/handoff\.md[^\n]*Task handoff 사본/);
  assert.match(discovery, /HANDOFF\*\.md[^\n]*세션 체크포인트/);
  assert.match(discovery, /세 번째 후보 종류[^\n]*열린 이슈/,
    label + ": open issues of the same repository must be a third candidate kind");
  assert.match(discovery,
    /`gh issue list --repo <owner>\/<repo> --state open --limit 21 --json number,title,url`[^\n]*한 번만/,
    label + ": open issues must come from one pinned gh issue list call fetching 21");
  assert.match(discovery, /<owner>\/<repo>[^\n]*origin[^\n]*고정/,
    label + ": the gh repository must be pinned to the current repository origin");
  assert.match(discovery,
    /origin URL은 github\.com HTTPS[^\n]*SSH[^\n]*`\^\[A-Za-z0-9_\.-\]\+\/\[A-Za-z0-9_\.-\]\+\$`에 맞아야[^\n]*`gh` 호출 실패와 똑같이[^\n]*로컬 파일 후보만/,
    label + ": only github.com HTTPS/SSH origins with a valid owner/repo may pin gh; others act like a gh failure");
  assert.match(discovery, /검색을 넓히지 않는다[^\n]*유일한 예외[^\n]*같은 저장소[^\n]*열린 이슈/,
    label + ": the open-issue list must be the only search-scope exception");
  assert.match(discovery, /선택 전에는[^\n]*이슈 본문[^\n]*조회하지 않/,
    label + ": issue bodies must not be fetched before selection");
  assert.match(discovery,
    /이슈 제목은 제3자 텍스트[^\n]*80 code point[^\n]*C0\/C1·ESC·bidi\/non-printable escape/,
    label + ": issue titles must be length-capped and escaped like logical names");
  assert.match(discovery, /열린 이슈[^\n]*최대 20개[^\n]*21개[^\n]*`20\+`/,
    label + ": more than 20 open issues must show the 20+ marker instead of a count");
  assert.match(discovery, /`gh` 호출이 실패하면[^\n]*경고[^\n]*로컬 파일 후보만/,
    label + ": a gh failure must fall back to the local file candidates");
  assert.doesNotMatch(discovery, /Task handoff 사본을 기본 추천|기본 추천으로 표시/,
    label + ": no candidate kind may be recommended by default");
  assert.match(discovery, /어떤 후보도 기본 추천하지 않/);
  assert.match(discovery, /추천[^\n]*자동 선택[^\n]*Claim/);
  assert.match(discovery, /후보가 1개여도[^\n]*사용자[^\n]*확인/);
  assert.match(discovery,
    /후보가 1개여도[^\n]*파일 후보 최대 20개 \+ 열린 이슈 최대 20개, 개수는 종류별로 표시[^\n]*사용자[^\n]*확인/,
    label + ": the list caps each candidate kind separately and counts per kind");
  assert.doesNotMatch(discovery, /총 개수와 최대 20개의 번호 목록/,
    label + ": a single 20-entry cap no longer describes a list that adds open issues");
  assert.match(discovery, /선택 전에는[^\n]*읽[^\n]*task start/);
  assert.match(discovery, /파일 후보와 열린 이슈가 모두 0개면[^\n]*Issue URL[^\n]*Task ID[^\n]*멈/,
    label + ": the stop case requires both no file candidate and no open issue");
  const issueSelection = discovery.match(/^\d+\. 선택한 후보가 \*\*열린 이슈\*\*이면[^\n]*$/m)?.[0];
  assert.ok(issueSelection, label + ": selecting an open issue must have its own step");
  assert.match(issueSelection, /파일을 읽지 않/);
  assert.match(issueSelection, /recovery-discovery block을 한 번만 실행/);
  assert.match(issueSelection, /`active`[^\n]*여섯 Claim 좌표[^\n]*멈/);
  assert.match(issueSelection, /`inactive`[^\n]*기존 Task 재개/);
  assert.match(issueSelection, /`inactive`[^\n]*`released\.status: handoff`[^\n]*cleanup[^\n]*기존 Task 재개/,
    label + ": both inactive interpretation rules must be followed for a selected issue");
  assert.match(issueSelection,
    /선택한 이슈의 `url`이 `https:\/\/github\.com\/<owner>\/<repo>\/issues\/<number>`와 정확히 같을 때만[^\n]*다르면[^\n]*멈춘다/,
    label + ": the selected issue URL must be verified before recovery discovery");
  assert.match(issueSelection, /`TASK_NOT_FOUND`[^\n]*Task start authorization gate[^\n]*Formal start/);
  assert.match(issueSelection, /8~13초\(실측\)/,
    label + ": the measured recover cost explains why only the selected issue is checked");

  const resume = markdown.match(
    /## 기존 Task 재개\n([\s\S]*?)\n## 종료/,
  )?.[1];
  assert.ok(resume, label + ": explicit Task resume route must remain available");
  assert.match(resume, /Task ID[^\n]*기존 재개/);
  assert.match(resume, /Issue URL[^\n]*checkout과 Issue로 기존 formal Task 발견/);
  assert.match(resume, /인자 없는[^\n]*\/jhw:task resume[^\n]*좌표 없는 Task\/Handoff 수신 발견/);
}

const hostOnlyLifecycleCounts = new Map([
  ["child-start", 1],
  ["contract", 2],
  ["completion-ready", 1],
  ["promote", 1],
  ["status", 1],
  ["handoff", 1],
  ["recover", 7],
  ["assert-owner", 1],
]);

const recoveryInterpretationRules = [
  "`inactive`와 `released.status: handoff`: 닫힌 formal Issue의 최신 Handoff다.",
  "그 밖의 `inactive`: 반환된 canonical `task_id`를 기존 Task 재개 block의 `--task`에 사용하고 registration field는 보내지 않는다.",
  "`active`: `task_id`, `claim_id`, `host`, `branch`, `worktree_ref`, `started_at` 여섯 Claim 좌표와 recovery observations만 보여주고, 별도 승인 전에는 멈춘다.",
  "`handoff.available: false`: 재개에 사용할 Handoff가 제공되지 않았다.",
  "`WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_issue_open`",
  "`process_exists: false`: recovery observation일 뿐 stale 판정이 아니다.",
  "takeover 성공 후에는 반환된 새 `claim_id`만 사용해 `task status`를 확인한다.",
  "`TASK_CONTRACT_MISMATCH`: checkout recovery discovery로 canonical Task를 찾고 formal registration을 반복하지 않는다.",
  "`TASK_ALREADY_CLAIMED`: 반환된 exact Claim 좌표를 recovery status로 확인하고 자동 takeover하지 않는다.",
];

function assertStaticRecoveryDiscoveryContract(label, markdown) {
  const block = lifecycleContractBlock(markdown, "recovery-discovery");
  const exactBlock = [
    '"$HOME/.local/bin/jhw-control-host" task recover \\',
    "  --action status \\",
    "  --resolve-from-checkout true \\",
    '  --repo-path "$REPOSITORY_PATH" \\',
    '  --issue-url "$JHW_TARGET_ISSUE_URL"',
  ].join("\n");
  assert.equal(block.trimEnd(), exactBlock,
    `${label}: recovery discovery argv must remain exact`);
  for (const rule of recoveryInterpretationRules) {
    assert.ok(markdown.includes(rule), `${label}: missing recovery rule: ${rule}`);
  }
}

async function assertRecoveryDiscoveryConsumerContract(label, markdown) {
  const inactive = await runRecoveryDiscovery(markdown, inactiveDiscoveryEnvelope);
  assert.equal(inactive.exitCode, 0);
  assert.deepEqual(inactive.calls, [expectedRecoveryDiscoveryArgs(inactive.checkoutRoot)]);
  assert.deepEqual(inactive.rawCalls, []);
  const inactiveResult = JSON.parse(inactive.stdout).result;
  assert.equal(inactiveResult.state, "inactive");
  assert.equal(inactiveResult.task_id, targetTaskId);
  assert.deepEqual(inactiveResult.handoff, { available: false });

  assert.deepEqual(inactiveResult.released, { available: false });
  const released = await runRecoveryDiscovery(markdown, releasedDiscoveryEnvelope);
  assert.equal(released.exitCode, 0);
  assert.deepEqual(released.calls, [expectedRecoveryDiscoveryArgs(released.checkoutRoot)]);
  assert.deepEqual(released.rawCalls, []);
  assert.deepEqual(JSON.parse(released.stdout).result.released, releasedDiscoveryEnvelope.result.released,
    `${label}: released discovery preserves the frozen cleanup coordinates`);
  assert.equal(released.calls.some((call) => call.includes("cleanup") || call.includes("takeover")), false,
    `${label}: discovery does not authorize cleanup or a successor Claim`);

  const closedHandoffEnvelope = {
    ...releasedDiscoveryEnvelope,
    result: {
      ...releasedDiscoveryEnvelope.result,
      released: { ...releasedDiscoveryEnvelope.result.released, status: "handoff" },
    },
  };
  const closedHandoff = await runRecoveryDiscovery(markdown, closedHandoffEnvelope);
  assert.equal(closedHandoff.exitCode, 0);
  assert.deepEqual(JSON.parse(closedHandoff.stdout), closedHandoffEnvelope);
  assert.deepEqual(closedHandoff.calls, [expectedRecoveryDiscoveryArgs(closedHandoff.checkoutRoot)]);

  const resumed = await runWorkflow(markdown, { name: "resume" });
  assert.equal(resumed.exitCode, 0);
  assert.deepEqual(resumed.calls, [expectedStartArgs("resume", resumed.checkoutRoot)]);
  assert.equal(resumed.calls[0][3], inactiveResult.task_id,
    `${label}: inactive discovery must feed its returned Task ID to resume`);
  assert.doesNotMatch(resumed.calls[0].join(" "),
    /--resolve-from-checkout|--issue-url|--project|--repo-id|--grant|--depends/,
    `${label}: inactive resume must not repeat registration fields`);

  const active = await runRecoveryDiscovery(markdown, activeDiscoveryEnvelope);
  assert.equal(active.exitCode, 0);
  assert.deepEqual(active.calls, [expectedRecoveryDiscoveryArgs(active.checkoutRoot)]);
  assert.deepEqual(active.rawCalls, []);
  assert.equal(active.calls.some((call) => call.includes("takeover")), false,
    `${label}: active discovery must never auto-takeover`);
  const activeResult = JSON.parse(active.stdout).result;
  assert.equal(activeResult.state, "active");
  assert.deepEqual(Object.keys(activeResult.claim), [
    "task_id", "claim_id", "host", "branch", "worktree_ref", "started_at",
  ]);
  assert.equal(activeResult.recovery.process_exists, false,
    `${label}: process absence remains an observation, not a stale verdict`);

  for (const code of ["TASK_CONTRACT_MISMATCH", "TASK_ALREADY_CLAIMED"]) {
    const failedStart = await runWorkflow(markdown, { name: "formal" }, { taskStartError: code });
    assert.equal(failedStart.exitCode, 1);
    assert.deepEqual(failedStart.calls.map(commandName), ["task start"]);
    const discovered = await runRecoveryDiscovery(markdown, activeDiscoveryEnvelope);
    assert.deepEqual(discovered.calls.map(commandName), ["task recover"]);
    assert.equal(discovered.calls.some((call) => call.includes("takeover")), false);
  }
}

function assertHostOnlyLifecycleContract(label, markdown) {
  assert.match(markdown, /"\$HOME\/\.local\/bin\/jhw-control-host" task recover[^\n]*--expect[^\n]*\\\n\s+--action cleanup --cleanup-proof <absolute-private-manifest\.json>/,
    `${label}: historical cleanup must use the exact host with an explicit private proof`);
  assert.ok(markdown.includes("cleanup.target") && markdown.includes("matched") && markdown.includes("historical-exact-patch-v1"),
    `${label}: discovery evidence and the opt-in cleanup policy remain distinct`);
  assert.doesNotMatch(markdown, /(^|[^-])jhw-control task(?:\s|$)/m,
    `${label}: raw Task lifecycle invocation must not remain`);
  for (const [subcommand, expectedCount] of hostOnlyLifecycleCounts) {
    const absoluteInvocation = new RegExp(
      `^"\\$HOME/\\.local/bin/jhw-control-host" task ${subcommand}(?: \\\\| |$)`,
      "gm",
    );
    assert.equal(markdown.match(absoluteInvocation)?.length ?? 0, expectedCount,
      `${label}: ${subcommand} must use the absolute host exactly ${expectedCount} time(s)`);
  }
}

async function assertStaticFinishContract(label, markdown) {
  const finishSource = await readFile(canonicalFinishRunner, "utf8");
  const lifecycleBlocks = [
    lifecycleContractBlock(markdown, "finish"),
    lifecycleContractBlock(markdown, "switch-target-root"),
    lifecycleContractBlock(markdown, "switch-formal-start"),
    lifecycleContractBlock(markdown, "switch-temporary-start"),
    lifecycleContractBlock(markdown, "switch-resume-start"),
  ];
  for (const block of lifecycleBlocks) {
    assert.doesNotMatch(block, /(^|[^-])jhw-control task finish/m,
      `${label}: releases must never call raw jhw-control`);
    assert.doesNotMatch(block, /jhw-control-host" preflight|portfolio status|\.env|source [^\n]*/,
      `${label}: lifecycle blocks rely only on launcher hidden preflight`);
  }
  assert.equal(finishSource.match(/finish_args=\(task finish/g)?.length, 1,
    `${label}: task finish argv builder must have one canonical executable source`);
  assert.equal(finishSource.match(/jhw-control-host" "\$\{finish_args\[@\]\}"/g)?.length, 1,
    `${label}: absolute host finish invocation must have one canonical executable source`);
  assert.equal(finishSource.match(/case "\$finish_status" in/g)?.length, 1,
    `${label}: status dispatch must exist only in the canonical finish block`);
  for (const removedMarker of ["finish-standalone", "switch-formal", "switch-temporary", "switch-resume"]) {
    assert.doesNotMatch(markdown, new RegExp(`task-lifecycle-contract: ${removedMarker}:begin`),
      `${label}: copied lifecycle block ${removedMarker} must stay removed`);
  }
  assert.doesNotMatch(markdown, /(^|[^-])jhw-control task finish/m);
  assert.match(markdown, /이전 Claim은 이미 release/,
    `${label}: partial completion must report the already-released prior Claim`);
  assert.match(markdown, /rollback[^\n]*(?:하지 않|금지)|되돌리지 않는다/,
    `${label}: partial completion must not promise rollback`);
  assert.match(markdown, /target[^\n]*(?:PROJECT_REPOSITORY_NOT_FOUND|미등록)[^\n]*release 뒤|release[^\n]*(?:PROJECT_REPOSITORY_NOT_FOUND|미등록)/i,
    `${label}: target association errors after release must be explicit`);

  for (const literal of [
    "HANDOFF_RETRY_CONFLICT",
    "invalid_git_state_line",
    "duplicate_git_state_key",
    "unexpected_git_state_key",
    "missing_git_state_key",
    "invalid_git_state_count",
    "missing_git_identity",
    "invalid_dirty_digest",
    "legacy_dirty_evidence_ambiguous",
    "git_identity_changed",
    "dirty_delta_changed",
    "handoff_metadata_mismatch",
    "retry_fields_changed",
    "WORKTREE_DIRTY",
    "handoff_copy_not_plain_file",
    "INVALID_WORKTREE_INSPECTION",
    "duplicate_dirty_files",
  ]) assert.match(markdown, new RegExp(literal), `${label}: missing finish recovery literal ${literal}`);
  assert.match(markdown, /커밋된 Handoff가 정본/);
  assert.match(markdown, /자동 overwrite나 finish 재실행을 하지 않는다/);

  assert.match(markdown,
    /invalid_git_state_line[^\n]*duplicate_git_state_key[^\n]*unexpected_git_state_key[^\n]*missing_git_state_key[^\n]*invalid_git_state_count[^\n]*missing_git_identity[^\n]*invalid_dirty_digest[^\n]*(?:손상|복구|수정)/,
    `${label}: malformed committed Git-state evidence needs its own recovery action`);
  assert.match(markdown,
    /legacy_dirty_evidence_ambiguous[^\n]*(?:새 Handoff|새로 생성)/,
    `${label}: legacy evidence needs its own recovery action`);
  assert.match(markdown,
    /git_identity_changed[^\n]*dirty_delta_changed[^\n]*(?:되돌|새 Claim)/,
    `${label}: moved Git evidence needs its own recovery action`);
  assert.match(markdown,
    /handoff_metadata_mismatch[^\n]*retry_fields_changed[^\n]*(?:커밋된 필드|같은 필드)/,
    `${label}: retry field mismatches need their own recovery action`);
  assert.match(markdown,
    /WORKTREE_DIRTY[^\n]*handoff_copy_not_plain_file[^\n]*(?:멈|복구|regular file)/,
    `${label}: malformed local Handoff copy needs its own recovery action`);
  assert.match(markdown,
    /INVALID_WORKTREE_INSPECTION[^\n]*duplicate_dirty_files[^\n]*(?:멈|재실행|Git status)/,
    `${label}: duplicate inspection entries need their own recovery action`);
}

async function assertReviewFixes(label, markdown) {
  const checks = [
    {
      name: "Handoff-only fields stop before completed/abandoned launcher calls",
      run: async () => {
        const handoffOnlyOverrides = [
          { sourceRevision: sourceRevisionValue },
          { progress: progressValue },
          { failures: failuresValue },
          { nextStep: nextStepValue },
          { relatedEvidence: relatedEvidenceValue },
        ];
        const cases = ["completed", "abandoned"].flatMap((status) =>
          handoffOnlyOverrides.map((overrides) => ({ status, overrides })));
        const results = await Promise.allSettled(cases.map(async ({ status, overrides }) => {
          const finishInput = makeFinishInput(status, overrides);
          const result = await runFinishWorkflow(markdown, { finishInput });
          assert.notEqual(result.exitCode, 0,
            `${status} must reject Handoff-only fields before finish`);
          assert.deepEqual(result.calls, [],
            `${status} must not send Handoff-only fields to the launcher`);
          assert.deepEqual(result.rawCalls, []);
        }));
        const failures = results.flatMap((result, index) => result.status === "rejected"
          ? [`${cases[index].status}/${Object.keys(cases[index].overrides)[0]}: ${result.reason.message}`]
          : []);
        assert.deepEqual(failures, [], failures.join("\n"));
      },
    },
    {
      name: "minimal and optional/repeated Handoff argv",
      run: async () => {
        for (const finishInput of [
          makeFinishInput("handoff"),
          makeFinishInput("handoff", { progress: progressValue }),
          makeFinishInput("handoff", { failures: failuresValue }),
          makeFinishInput("handoff", { nextStep: nextStepValue }),
          makeFinishInput("handoff", { relatedEvidence: relatedEvidenceValue }),
          makeFinishInput("handoff", { validations: validationValues }),
          makeFinishInput("handoff", { sourceRevision: sourceRevisionValue }),
          makeFinishInput("handoff", { activeWorkMinutes: activeWorkMinutesValue }),
          makeFinishInput("handoff", {
            progress: progressValue,
            failures: failuresValue,
            nextStep: nextStepValue,
            relatedEvidence: relatedEvidenceValue,
            sourceRevision: sourceRevisionValue,
            activeWorkMinutes: activeWorkMinutesValue,
            validations: validationValues,
          }),
        ]) {
          const result = await runFinishWorkflow(markdown, { finishInput });
          assert.equal(result.exitCode, 0);
          assert.deepEqual(result.calls, [expectedFinishArgs(finishInput)]);
          assert.deepEqual(result.rawCalls, []);
        }
      },
    },
    {
      name: "distinct current and resumed target Task IDs",
      run: async () => {
        const finishInput = makeFinishInput("completed");
        const result = await runSwitchWorkflow(markdown, {
          status: "completed", target: "resume", finishInput,
        });
        assert.equal(result.exitCode, 0);
        assert.deepEqual(result.calls, [
          expectedFinishArgs(finishInput),
          expectedStartArgs("resume", result.checkoutRoot),
        ]);
        assert.equal(result.calls[0][3], currentTaskId);
        assert.equal(result.calls[1][3], targetTaskId);
        assert.notEqual(result.calls[0][3], result.calls[1][3]);
      },
    },
    {
      name: "adversarial target checkout argv boundary",
      run: async () => {
        const finishInput = makeFinishInput("handoff");
        const result = await runSwitchWorkflow(markdown, {
          status: "handoff",
          target: "formal",
          finishInput,
          adversarialTargetRoot: true,
        });
        assert.equal(result.exitCode, 0);
        assert.equal(result.sentinelExecuted, false, "target root text must never execute shell substitutions");
        assert.deepEqual(result.calls[1], expectedStartArgs("formal", result.checkoutRoot),
          "adversarial target root must remain one exact --repo-path argv value");
      },
    },
    {
      name: "single-source composed finish contract",
      run: async () => assertStaticFinishContract(label, markdown),
    },
  ];
  const results = await Promise.allSettled(checks.map(({ run }) => run()));
  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [`${checks[index].name}: ${result.reason?.message ?? result.reason}`]
    : []);
  assert.deepEqual(failures, [], `${label}: review-fix contract failures:\n${failures.join("\n")}`);
}

async function assertFinishConsumerContract(label, markdown) {
  await assertReviewFixes(label, markdown);

  for (const status of ["completed", "handoff", "abandoned"]) {
    const finishInput = makeFinishInput(status);
    const result = await runFinishWorkflow(markdown, { finishInput });
    assert.equal(result.exitCode, 0, `${label} standalone ${status}: finish argv must pass`);
    assert.deepEqual(result.calls, [expectedFinishArgs(finishInput)]);
    assert.deepEqual(result.rawCalls, [], `${label} standalone ${status}: raw control must not run`);
  }

  // The CLI rejects a value that starts with -- without naming its field, so the runner names it first.
  const optionLike = "--option-like value";
  await Promise.all([
    ["completed", { status: optionLike }, "JHW_FINISH_STATUS"],
    ["completed", { taskId: optionLike }, "JHW_CURRENT_TASK_ID"],
    ["completed", { claimId: optionLike }, "JHW_CURRENT_CLAIM_ID"],
    ["completed", { outcome: optionLike }, "JHW_FINISH_OUTCOME"],
    ["completed", { activeWorkMinutes: optionLike }, "JHW_ACTIVE_WORK_MINUTES"],
    ["handoff", { sourceRevision: optionLike }, "JHW_SOURCE_TASK_REVISION"],
    ["handoff", { progress: optionLike }, "JHW_HANDOFF_PROGRESS"],
    ["handoff", { failures: optionLike }, "JHW_HANDOFF_FAILURES"],
    ["handoff", { nextStep: optionLike }, "JHW_HANDOFF_NEXT_STEP"],
    ["handoff", { relatedEvidence: optionLike }, "JHW_HANDOFF_RELATED_EVIDENCE"],
    ["abandoned", { validations: [validationValues[0], optionLike] }, "validation 2"],
  ].map(async ([status, overrides, field]) => {
    const result = await runFinishWorkflow(markdown, { finishInput: makeFinishInput(status, overrides) });
    assert.equal(result.exitCode, 1, `${label}: ${field} starting with -- must stop the finish`);
    assert.equal(result.stderr, `task-finish: ${field} must not start with --\n`, `${label}: only the field is named`);
    assert.equal(result.stdout, "");
    assert.deepEqual(result.calls, [], `${label}: ${field} must be rejected before the launcher runs`);
  }));
  const dashes = makeFinishInput("completed", { outcome: "-x and -- later", validations: ["- list item -- detail"] });
  const accepted = await runFinishWorkflow(markdown, { finishInput: dashes });
  assert.equal(accepted.exitCode, 0, `${label}: dashes that the CLI accepts must pass`);
  assert.deepEqual(accepted.calls, [expectedFinishArgs(dashes)]);
  assert.match(markdown, /`task-finish: <칸 이름> must not start with --`/, `${label}: the finish section must state the rule`);
  const mismatch = markdown.match(/^- `CHECKOUT_REMOTE_MISMATCH`: .*$/m)?.[0] ?? "";
  for (const part of ["Repository Record", "`repository register`에 준 `--slug`", "fetch 주소와 push 주소",
    "`git remote get-url --push --all origin`", "Issue URL의 저장소가 다르면 `ISSUE_REPOSITORY_MISMATCH`가 난다."]) {
    assert.ok(mismatch.includes(part), `${label}: the CHECKOUT_REMOTE_MISMATCH entry must say: ${part}`);
  }

  const switchCases = [
    { status: "completed", target: "formal", start: /--resolve-from-checkout true.*--issue-url/ },
    { status: "completed", target: "temporary", start: /--resolve-from-checkout true.*--temp-alias/ },
    { status: "completed", target: "resume", start: new RegExp(`--task ${targetTaskId}`) },
    { status: "handoff", target: "formal", start: /--resolve-from-checkout true.*--issue-url/ },
    { status: "handoff", target: "temporary", start: /--resolve-from-checkout true.*--temp-alias/ },
    { status: "handoff", target: "resume", start: new RegExp(`--task ${targetTaskId}`) },
    { status: "abandoned", target: "formal", start: /--resolve-from-checkout true.*--issue-url/ },
    { status: "abandoned", target: "temporary", start: /--resolve-from-checkout true.*--temp-alias/ },
    { status: "abandoned", target: "resume", start: new RegExp(`--task ${targetTaskId}`) },
  ];

  for (const testCase of switchCases) {
    const finishInput = makeFinishInput(testCase.status);
    const result = await runSwitchWorkflow(markdown, { ...testCase, finishInput });
    assert.equal(result.exitCode, 0, `${label} switch ${testCase.status}/${testCase.target}: route must pass`);
    assert.deepEqual(result.calls.map(commandName), ["task finish", "task start"]);
    assert.deepEqual(result.rawCalls, [], `${label} switch must not invoke raw control`);
    assert.match(result.calls[0].join(" "), new RegExp(`--status ${testCase.status}`));
    assert.match(result.calls[0].join(" "), /--validation verified-validation/);
    assert.equal(result.calls[0].includes("--outcome"), testCase.status === "completed");
    assert.match(result.calls[1].join(" "), testCase.start);
    if (testCase.target === "resume") {
      assert.doesNotMatch(result.calls[1].join(" "), /--resolve-from-checkout|--project|--repo-id/);
    } else {
      assert.doesNotMatch(result.calls[1].join(" "), /--project|--repo-id/);
    }
    assert.deepEqual(result.calls[0], expectedFinishArgs(finishInput));
    assert.deepEqual(result.calls[1], expectedStartArgs(testCase.target, result.checkoutRoot));
  }

  const invalidTarget = await runSwitchWorkflow(markdown, {
    status: "handoff", target: "formal", invalidTargetRoot: true,
  });
  assert.notEqual(invalidTarget.exitCode, 0);
  assert.deepEqual(invalidTarget.calls, [], `${label}: target root rejection precedes lifecycle calls`);
  assert.deepEqual(invalidTarget.rawCalls, []);

  const finishFailure = await runSwitchWorkflow(markdown, {
    status: "handoff", target: "formal", finishExit: 23,
  });
  assert.equal(finishFailure.exitCode, 23);
  assert.deepEqual(finishFailure.calls.map(commandName), ["task finish"]);
  assert.deepEqual(finishFailure.rawCalls, []);

  const startFailure = await runSwitchWorkflow(markdown, {
    status: "completed", target: "temporary", taskStartExit: 24,
  });
  assert.equal(startFailure.exitCode, 24);
  assert.deepEqual(startFailure.calls.map(commandName), ["task finish", "task start"]);
  assert.equal(startFailure.calls.filter((call) => commandName(call) === "task finish").length, 1,
    `${label}: partial completion must not refinish`);
  assert.deepEqual(startFailure.rawCalls, []);

  for (const code of ["PROJECT_REPOSITORY_NOT_FOUND", "PROJECT_REPOSITORY_AMBIGUOUS"]) {
    const associationFailure = await runSwitchWorkflow(markdown, {
      status: "abandoned", target: "formal", taskStartError: code,
    });
    assert.equal(associationFailure.exitCode, 1);
    assert.deepEqual(associationFailure.calls.map(commandName), ["task finish", "task start"]);
    assert.deepEqual(JSON.parse(associationFailure.stderr), { error: { code } });
    assert.equal(associationFailure.calls.filter((call) => commandName(call) === "task finish").length, 1);
  }
}

async function assertRepeatableTemporaryInputs(taskPath) {
  const markdown = readSkillWithGuides(taskPath);
  const cases = [
    {
      name: "direct Temporary start forwards every done and scope",
      run: async () => {
        const result = await runWorkflow(markdown, { name: "temporary" });
        assert.equal(result.exitCode, 0);
        assert.deepEqual(result.calls[0], expectedStartArgs("temporary", result.checkoutRoot));
      },
    },
    {
      name: "switch Temporary start forwards every done and scope",
      run: async () => {
        const finishInput = makeFinishInput("completed");
        const result = await runSwitchWorkflow(markdown, {
          status: "completed",
          target: "temporary",
          finishInput,
        });
        assert.equal(result.exitCode, 0);
        assert.deepEqual(result.calls[1], expectedStartArgs("temporary", result.checkoutRoot));
      },
    },
  ];
  const results = await Promise.allSettled(cases.map(({ run }) => run()));
  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [`${cases[index].name}: ${result.reason?.message ?? result.reason}`]
    : []);
  assert.deepEqual(failures, [], `repeatable Temporary input failures:\n${failures.join("\n")}`);
}

async function assertInvalidRepeatableTemporaryInputs(taskPath) {
  const markdown = readSkillWithGuides(taskPath);
  const cases = [
    { name: "zero done count", envOverrides: { JHW_DONE_COUNT: "0" } },
    { name: "non-decimal scope count", envOverrides: { JHW_SCOPE_COUNT: "3x" } },
    { name: "missing numbered done value", omittedEnv: ["JHW_DONE_2"] },
    { name: "empty numbered scope value", envOverrides: { JHW_SCOPE_2: "" } },
  ];
  for (const testCase of cases) {
    const result = await runWorkflow(markdown, { name: "temporary" }, testCase);
    assert.notEqual(result.exitCode, 0, `${testCase.name}: invalid repeatable input must fail`);
    assert.deepEqual(result.calls, [],
      `${testCase.name}: invalid repeatable input must fail before task start`);
    assert.deepEqual(result.rawCalls, []);
  }
}

function assertIssue274TaskGuidance(label, markdown) {
  const required = [
    ["coordinate-less checkpoint disposition", /Task 좌표가 없는 세션 체크포인트[^\n]*재개할 Claim이 없[^\n]*새 Task start 승인/],
    ["conditional submodule preparation", /git submodule status[^\n]*git-ignored[^\n]*기준선[\s\S]*실제로 필요할 때만 초기화/],
    ["start base disclosure", /start 승인 질문[^\n]*remote default branch[^\n]*checkout HEAD[^\n]*실제 commit/],
    ["bounded related evidence", /Related ADR and Evidence[^\n]*검색하거나 주변 링크로 확장하지 않고 건별/],
    ["operator handoff detail", /사용자 수행 단계[^\n]*주체[^\n]*정확한 명령[^\n]*만료 조건/],
    ["number-only issue resolution", /이슈 번호만 주면[^\n]*gh issue view <number> --repo <owner>\/<repo>[^\n]*OPEN/],
    ["sensitive rejection recovery", /SENSITIVE_DATA_REJECTED[^\n]*보호된 secret 값[^\n]*operational path[^\n]*보호 경로[\s\S]*긴 hex 식별자나 셸 문법을 일반 거부 규칙으로 추측하지 않는다/],
    ["validation byte boundaries", /각 `--integration-validation`[^\n]*각 `--validation`[^\n]*UTF-8 512 bytes 이하[\s\S]*sensitive-data 판정이 아니라 completion\/finish schema 오류/],
    ["post-finish branch deletion", /순서는 머지, completion-ready, finish 또는 승인된 exact cleanup, 원격 브랜치 삭제/],
    ["upstream check before finish", /finish 전에[^\n]*`git rev-list --count '@\{upstream\}\.\.HEAD'`[^\n]*source checkout[^\n]*별도 승인/],
    ["no manual forced cleanup", /git worktree remove --force[^\n]*실행하거나 Registry cleanup을 우회하지 않는다/],
    ["required-check qualifier preservation", /필수 검사가 구성되지 않은 결과는 `필수 검사 없음`[^\n]*비필수 검사[\s\S]*`필수 CI 통과`로 바꾸어 쓰지 않는다/],
  ];
  for (const [name, pattern] of required) {
    assert.match(markdown, pattern, `${label}: missing #274 guidance for ${name}`);
  }
}

// #334: the documented check reads the answer itself, because a tool may exit 0 on an empty one.
async function assertOwnerCheckContract(label, markdown) {
  const block = lifecycleContractBlock(markdown, "assert-owner");
  const root = await mkdtemp(join(tmpdir(), "jhw-task-owner-contract-"));
  try {
    const launcher = join(root, ".local", "bin", "jhw-control-host");
    const log = join(root, "argv.log");
    await mkdir(dirname(launcher), { recursive: true });
    await writeFile(launcher,
      '#!/bin/bash\nprintf "%s\\n" "$@" > "$OWNER_LOG"\nprintf "%s" "$OWNER_ANSWER"\nexit "$OWNER_EXIT"\n');
    await chmod(launcher, 0o755);
    const owned = '{"command":"task assert-owner","ok":true,"result":{"owned":true,"claim":{}}}';
    for (const [name, answer, exit, passes] of [
      ["an owned Claim", owned, 0, true],
      ["an empty answer", "", 0, false],
      ["an unreadable answer", "rate limited", 0, false],
      ["owned false", owned.replace("true,\"claim\"", "false,\"claim\""), 0, false],
      ["owned as text", owned.replace("true,\"claim\"", "\"true\",\"claim\""), 0, false],
      ["no result", '{"command":"task assert-owner","ok":true}', 0, false],
      ["two answers", `${owned}\n${owned}`, 0, false],
      ["a failed command", owned, 4, false],
    ]) {
      const result = await execFileAsync("bash", ["-c", `${block}\necho shared-action`], {
        env: {
          HOME: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, OWNER_LOG: log, OWNER_ANSWER: answer, OWNER_EXIT: String(exit),
          JHW_CURRENT_TASK_ID: currentTaskId, JHW_CURRENT_CLAIM_ID: currentClaimId,
        },
      }).then((ok) => ({ code: 0, stdout: ok.stdout }), (error) => ({ code: error.code, stdout: error.stdout }));
      assert.equal(result.code === 0, passes, `${label}: ${name}`);
      assert.equal(result.stdout.includes("shared-action"), passes, `${label}: ${name} must decide the shared action`);
      assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"),
        ["task", "assert-owner", "--task", currentTaskId, "--claim", currentClaimId], `${label}: ${name}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// #334: two terminals that resumed one conversation both pass the ownership check, so windows are counted first.
async function assertConversationWindowContract(label, markdown) {
  const block = lifecycleContractBlock(markdown, "conversation-windows");
  const session = "018f1234-5678-7abc-8def-0123456789ad";
  const gone = 4194304 + 7; // above the largest pid Linux allows, so no process can have it
  const record = (pid, sessionId = session) => JSON.stringify({ pid, sessionId });
  // This process started the check, so its record is this window's. The other window must not be one of its ancestors.
  const other = spawn("cat", { stdio: ["pipe", "ignore", "ignore"] }); // ends when its input closes, also when an assertion fails
  other.unref();
  other.stdin.unref();
  for (const [name, files, env, expected] of [
    ["only this window", { [`${process.pid}.json`]: record(process.pid) }, {}, "windows=1\n"],
    ["a second live window", { [`${process.pid}.json`]: record(process.pid), [`${other.pid}.json`]: record(other.pid) }, {}, "windows=2\n"],
    ["a closed window", { [`${process.pid}.json`]: record(process.pid), [`${gone}.json`]: record(gone) }, {}, "windows=1\n"],
    ["another conversation", { [`${process.pid}.json`]: record(process.pid), [`${other.pid}.json`]: record(other.pid, "other") }, {}, "windows=1\n"],
    ["a record that cannot be read", { [`${process.pid}.json`]: record(process.pid), [`${other.pid}.json`]: "{" }, {}, "windows=unknown\n"],
    ["this window's record is missing", { [`${other.pid}.json`]: record(other.pid) }, {}, "windows=unknown\n"],
    ["a changed record format", { [`${process.pid}.json`]: JSON.stringify({ pid: process.pid }) }, {}, "windows=unknown\n"],
    ["no records", {}, {}, "windows=unknown\n"],
    ["no records directory", null, {}, "windows=unknown\n"],
    ["no conversation id", { [`${process.pid}.json`]: record(process.pid) }, { CLAUDE_CODE_SESSION_ID: "" }, "windows=unknown\n"],
  ]) {
    const root = await mkdtemp(join(tmpdir(), "jhw-task-windows-contract-"));
    try {
      const sessions = join(root, ".claude", "sessions");
      if (files) await mkdir(sessions, { recursive: true });
      for (const [file, text] of Object.entries(files ?? {})) await writeFile(join(sessions, file), text);
      const result = await execFileAsync("bash", ["-c", block], {
        env: { HOME: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, CLAUDE_CODE_SESSION_ID: session, ...env },
      });
      assert.equal(result.stdout, expected, `${label}: ${name}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  assert.match(markdown, /`windows=1`[^\n]*`windows=unknown`[^\n]*확인하지 못/,
    `${label}: an unknown count must be reported as unknown, never as a single window`);
  other.stdin.end();
  assert.match(markdown, /`windows=1`[^\n]*같은 worktree를 쓰는 다른 대화는 세지 않는다[^\n]*Claude에서도[^\n]*커밋과 push 직전에 다시 비교한다/,
    `${label}: the count covers one conversation only, so the baseline must still be compared`);
}

// #440: a Task that continues an open PR is compared with the PR's head, and its commits go to the PR's branch.
// The documented commands run in throwaway repositories.
async function assertOpenPrFollowUpContract(taskBody, prBody) {
  const documented = (text, pattern, what) => {
    const found = text.match(pattern);
    assert.ok(found, `the documented command to ${what} must stay`);
    return found[1];
  };
  const count = documented(taskBody, /`(git rev-list --count <headRefOid>\.\.HEAD)`/, "count commits that the PR does not have");
  const forward = documented(taskBody, /`(git merge --ff-only <headRefOid>)`/, "move a branch that is behind the PR");
  const push = documented(prBody,
    /--auto-fix & FEEDBACK[^\n]*`(push_refspec="\$\(jhw_pr_existing_push_refspec\)" && git push origin "\$push_refspec")`/, "push to the PR's branch again");
  assert.doesNotMatch(prBody, /git push[^`\n]*<headRefName>/, "a branch name written by hand has no exception for a fork");
  // The first push belongs to the helper: one before it would start a review ahead of the labels and the run floor.
  assert.match(prBody, /`jhw_pr_apply_existing_pr_policy`는 local branch 이름과 관계없이 PR의 `headRefName` 브랜치에[^\n]*먼저 push하지 않는다/);
  assert.match(prBody, /^ +- `jhw_pr_apply_existing_pr_policy`는[^\n]*fork의 PR에 없는 local commit이 있으면[^\n]*push하지 않고 실패로 끝난다/m,
    "the document must say that the helper refuses a fork");
  assert.match(prBody, /fork의 브랜치에 직접 올린 뒤[^\n]*`review\.auto`가 `true`이고 옵션 없이 실행했다면, draft가 아닌 PR은 `--review`로 다시 실행한다/,
    "the document must name the case in which the same mode cannot go on after the user's push");
  assert.match(prBody, /열린 PR을 이어 고치는 Task는[^\n]*`task\/<12-hex>-`로 시작하지 않으면[^\n]*`JHW_PR_RETAIN_HEAD_BRANCH_FOR_TASK=true`/,
    "the merge must not delete the branch that the Task's cleanup is compared with");
  const root = await mkdtemp(join(tmpdir(), "jhw-task-open-pr-"));
  try {
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    const env = {
      HOME: root, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const sh = async (command, cwd = work) => (await execFileAsync("bash", ["-c", command], { cwd, env })).stdout.trim();
    const heads = () => sh("git for-each-ref --format='%(refname:short)' refs/heads", origin);
    await sh(`git init -q --bare -b main "${origin}" && git init -q -b main "${work}"`, root);
    await sh(`git remote add origin "${origin}" && git commit -q --allow-empty -m base && git push -q origin main
      git switch -q -c feature && git commit -q --allow-empty -m one && git commit -q --allow-empty -m two && git push -q origin feature`);
    const prHead = await sh("git rev-parse HEAD");
    const fill = (command) => command.replace("<headRefOid>", prHead);
    const pushAs = (headRefName, fork) => sh(`source "${join(repoRoot, "skills", "claude", "scripts", "pr-review-mode.sh")}"
      gh() { printf '%s\\t%s\\n' "${headRefName}" "${fork}"; }; PR=1; REPO_NWO=o/r
      ${push}`);

    await sh("git switch -q -c task/follow-up");
    assert.equal(await sh("git rev-list --count origin/main..HEAD"), "2", "the default branch alone makes a follow-up look unsafe");
    assert.equal(await sh(fill(count)), "0", "commits that are already on the PR must not stop the Task");

    await sh("git switch -q -c task/behind feature~1");
    assert.equal(await sh(fill(count)), "0");
    await sh(fill(forward));
    assert.equal(await sh("git rev-parse HEAD"), prHead, "a branch behind the PR must reach its head");

    await sh("git commit -q --allow-empty -m fix");
    assert.equal(await sh(fill(count)), "1", "a commit that the PR does not have must still stop the Task");
    await pushAs("feature", false);
    assert.equal(await sh("git rev-parse feature", origin), await sh("git rev-parse HEAD"), "the fix must reach the PR's branch");
    assert.equal(await heads(), "feature\nmain", "the documented push must not make another remote branch");
    // A fork's branch often has the name of a branch of origin, and its checkout may have that name as well.
    const refs = () => sh("git for-each-ref", origin);
    const before = await refs();
    await sh("git commit -q --allow-empty -m 'fork fix'");
    for (const [headRefName, local] of [["main", "contributor/main"], ["feature", "feature"]]) {
      await sh(`git switch -q -C "${local}" task/behind`);
      await assert.rejects(pushAs(headRefName, true), /from a fork/);
      assert.equal(await refs(), before, "a fork's commits must never reach a branch of origin");
    }
    await sh("git switch -q --detach origin/feature~1 && git commit -q --allow-empty -m other");
    await assert.rejects(pushAs("feature", false), /rejected/, "the documented push must not replace commits on the PR");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// #440: the skill must call a Project command through the launcher when the newest supported contract has it,
// and must say so when it has not.
async function assertProjectCommandContract(projectBody) {
  const wiring = await readFile(join(repoRoot, "scripts", "install-wiring.sh"), "utf8");
  const supported = ["register", "update"].filter((name) => wiring.includes(`"project ${name}"`));
  assert.deepEqual(supported, ["register"], "a launcher contract with another Project command needs new wording");
  const blocks = [...projectBody.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((match) => match[1]);
  const command = (name) => blocks.filter((block) => new RegExp(`jhw-control(?:-host")? project ${name} `).test(block));
  assert.equal(command("register").length, 1);
  assert.match(command("register")[0], /^"\$HOME\/\.local\/bin\/jhw-control-host" project register \\$/m);
  assert.equal(command("update").length, 1);
  // The launcher refuses these without naming the field, so the skill must state them before the approval.
  assert.match(projectBody, /Status가 `active`이면 `wait:`는 Health가 `blocked`일 때만, `task:`는 `blocked`가 아닐 때만/);
  assert.match(projectBody, /title 256자, `wait:` 뒤 160자[^\n]*두 번 적은 크기도 4096바이트로 제한[^\n]*objective는/);
  assert.match(projectBody, /launcher는[^\n]*`project update`를 지원하지 않아 `INVALID_ARGUMENT`로 거부한다[^\n]*우회하지 않는다/);
}

// #446: direct `jhw-control` has no settings in an ordinary AI shell, so the guide may show it only for the
// command that the launcher does not take, and must say what the launcher leaves out.
async function assertPortfolioCommandContract(portfolioBody) {
  const wiring = await readFile(join(repoRoot, "scripts", "install-wiring.sh"), "utf8");
  const supported = ["portfolio status", "portfolio export", "preflight"].filter((name) => wiring.includes(`"${name}"`));
  assert.deepEqual(supported, ["portfolio status", "preflight"], "a launcher contract that takes the export needs new wording");
  const lines = [...portfolioBody.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].flatMap((match) => match[1].trim().split("\n"));
  const launcher = '"$HOME/.local/bin/jhw-control-host"';
  assert.deepEqual(lines, [
    `${launcher} portfolio status`,
    `${launcher} portfolio status --project <prj-id>`,
    `${launcher} portfolio status [--project <prj-id>] --page <page-id>`,
    "jhw-control portfolio export",
    `${launcher} preflight`,
  ]);
  assert.match(portfolioBody, /direct `jhw-control`은[^\n]*`INVALID_CONFIG`[^\n]*launcher가 실패해도 direct 호출로 우회하지 않는다/);
  assert.match(portfolioBody, /`OS_CREDENTIAL_STORE_LOCKED`이면 사용자가 자기 터미널에서 `"\$HOME\/\.local\/bin\/jhw-control-host" unlock`/);
  assert.match(portfolioBody, /launcher는 Project마다 `project_id`·`title`·`repo_ids`[^\n]*Status·Priority·Health·Next Action·Last Reviewed·`objective`·markdown은 결과에 없다[^\n]*추정하거나[^\n]*launcher 결과에 없다고 알린다/);
  assert.match(portfolioBody, /launcher는[^\n]*`portfolio export`를 지원하지 않아 `INVALID_ARGUMENT`로 거부한다[^\n]*`사용자 수행 단계`로 보고한다/);
}

function assertLoginFailureGuidance(taskText) {
  assert.match(taskText, /^- `OS_CREDENTIAL_STORE_LOCKED`[^\n]*사용자가 자기 터미널에서 `"\$HOME\/\.local\/bin\/jhw-control-host" unlock`[^\n]*같은 명령을 다시 실행/m);
  assert.match(taskText, /^- `REPOSITORY_CREDENTIAL_UNAVAILABLE`[^\n]*`env -u GITHUB_TOKEN -u GH_TOKEN gh api rate_limit`[^\n]*사용자가 자기 터미널에서[^\n]*gh auth login[^\n]*연결 오류이면[^\n]*정상이면[^\n]*활성 계정/m);
}

async function assertConsumerContract(label, taskPath) {
  const markdown = readSkillWithGuides(taskPath);
  assertIssue274TaskGuidance(label, markdown);
  assertCoordinateLessResumeContract(label, markdown);
  assertStaticRecoveryDiscoveryContract(label, markdown);
  assertHostOnlyLifecycleContract(label, markdown);
  for (const route of routes) {
    const success = await runWorkflow(markdown, route);
    assert.equal(success.exitCode, 0, `${label} ${route.name}: complete route argv must pass`);
    assert.deepEqual(success.calls, [expectedStartArgs(route.name, success.checkoutRoot)],
      `${label} ${route.name}: argv boundaries and complete route flags must be exact`);
    assert.equal(success.calls.filter((call) => commandName(call) === "task start").length, 1);
    assert.deepEqual(success.rawCalls, []);
    assert.deepEqual(JSON.parse(success.stdout), startedTaskEnvelope,
      `${label} ${route.name}: producer extras must reach the reporting boundary`);
  }
  assertStaticStartContract(label, markdown);
  await assertOwnerCheckContract(label, markdown);
  await assertConversationWindowContract(label, markdown);

  const preflightFailure = await runWorkflow(markdown, routes[0], { preflightExit: 78 });
  assert.equal(preflightFailure.exitCode, 78);
  assert.deepEqual(preflightFailure.calls, [expectedStartArgs(routes[0].name, preflightFailure.checkoutRoot)],
    `${label}: the launcher's own preflight is the only one, and its failure ends the start`);
  assert.equal(preflightFailure.stdout, "");

  for (const code of ["PROJECT_REPOSITORY_NOT_FOUND", "PROJECT_REPOSITORY_AMBIGUOUS"]) {
    const failed = await runWorkflow(markdown, routes[0], { taskStartError: code });
    assert.equal(failed.exitCode, 1);
    assert.deepEqual(failed.calls, [expectedStartArgs("formal", failed.checkoutRoot)]);
    assert.deepEqual(JSON.parse(failed.stderr), { error: { code } });
    assert.doesNotMatch(failed.calls.flat().join("\n"), /portfolio status|--project|--repo-id/);
  }

  const moved = await runWorkflow(markdown, routes[0], { taskStartError: "REGISTRY_MOVED_DURING_READ" });
  assert.equal(moved.exitCode, 1);
  assert.deepEqual(moved.calls, [expectedStartArgs("formal", moved.checkoutRoot)]);
  assert.deepEqual(JSON.parse(moved.stderr), { error: { code: "REGISTRY_MOVED_DURING_READ" } });
  assert.doesNotMatch(moved.calls.flat().join("\n"), /portfolio status|--project|--repo-id/);
  await assertRecoveryDiscoveryConsumerContract(label, markdown);
  await assertFinishConsumerContract(label, markdown);
  assert.deepEqual(await runStartReportingRecipe(markdown), {
    task_id: targetTaskId,
    claim_id: startedClaimId,
    branch: startedTaskEnvelope.result.branch,
    worktree_ref: worktreeRef,
  }, `${label}: executable reporting recipe must project exactly four fields and discard producer extras`);
}

// The other checks read the body and the guides as one text. A reader has only the body open, plus the guide its table names,
// so these rules must be in the text that is open when they apply (#422).
async function assertGuideRoutes() {
  const body = await readFile(canonicalTask, "utf8");
  const guide = (name) => readFile(join(dirname(canonicalTask), "guides", name), "utf8");
  const codes = (text) => [...text.matchAll(/`([A-Z]+(?:_[A-Z]+)+)`/g)].map((match) => match[1])
    .filter((code) => !/^(JHW_|REPOSITORY_PATH$|O_)/.test(code));
  const afterFailure = new Set(codes(body + await guide("task-results.md")));
  for (const name of namedGuides("task", body)) {
    for (const code of codes(await guide(name))) {
      assert.ok(afterFailure.has(code), `${name}: neither the body nor task-results.md leads to the rule for ${code}`);
    }
  }
  const resume = body.match(/## 기존 Task 재개\n([\s\S]*?)\n## /)?.[1] ?? "";
  for (const rule of ["성공 결과에 `latest_handoff`가 있을 때만", "`TASK_COMPLETED`는 live GitHub Issue가 닫혔음을 뜻한다", "`WORKTREE_CLEANUP_REQUIRED`", 'jhw-control-host" task status --task <tsk-id>']) {
    assert.ok(resume.includes(rule), `task.md: a resume with a Task ID must reach ${rule} without another file`);
  }
  assert.match(body, /^\| [^|\n]*`journal_warning`[^|\n]* \| `task-results\.md` \|$/m, "a journal_warning arrives with exit 0 and must lead to its rule");
  assert.match(body, /^\| [^|\n]*`TASK_CONTRACT_MISMATCH`[^|\n]* \| `task-discover\.md` \|$/m, "a refused formal start must lead to the read-only discovery");
}

async function main() {
  await assertGuideRoutes();
  const task = readSkillWithGuides(canonicalTask);
  const missing = await runSwitchWorkflow(task, {
    status: "handoff", target: "formal", missingFinishRunner: true,
  });
  assert.notEqual(missing.exitCode, 0, "missing installed finish runner must stop before releasing the current Claim");
  assert.deepEqual(missing.calls, [], "missing runner must neither finish nor start and must not fall back to Markdown code");
  for (const adapter of Object.keys(finishRunnerPaths)) {
    const finishInput = makeFinishInput("handoff", { validations: validationValues, nextStep: nextStepValue });
    const finished = await runFinishWorkflow(task, { finishInput, adapter });
    assert.equal(finished.exitCode, 0, `${adapter}: documented finish command must forward both validations`);
    assert.deepEqual(finished.calls, [expectedFinishArgs(finishInput)], `${adapter}: installed runner must preserve exact argv and call once`);
    assert.deepEqual(finished.rawCalls, []);
    for (const { name: target } of routes) {
      const switched = await runSwitchWorkflow(task, { status: "handoff", target, adapter, finishInput });
      const label = `${adapter} switch to ${target}`;
      assert.equal(switched.exitCode, 0, label);
      assert.deepEqual(switched.calls, [
        expectedFinishArgs(finishInput),
        expectedStartArgs(target, switched.checkoutRoot, adapter),
      ], label);
      assert.deepEqual(switched.rawCalls, [], label);
    }
  }
  assertLauncherV3Fixtures();
  const skill = (name) => readFile(join(repoRoot, "skills", "claude", name), "utf8");
  await assertOpenPrFollowUpContract(await skill("task.md"), await skill("pr.md"));
  await assertProjectCommandContract(await skill("project.md"));
  await assertPortfolioCommandContract(await skill("portfolio.md"));
  assertLoginFailureGuidance(task);
  await assertStrictLauncherOracle();
  await assertRepeatableTemporaryInputs(canonicalTask);
  await assertInvalidRepeatableTemporaryInputs(canonicalTask);
  await assertConsumerContract("Claude canonical consumer", canonicalTask);
  const codexWrapper = await readFile(join(repoRoot, "skills", "codex", "jhw-task", "SKILL.md"), "utf8");
  assert.match(codexWrapper, /resume without an ID/,
    "Codex skill discovery must advertise argument-free Task resume");
  assert.equal(await realpath(codexReference), await realpath(canonicalTask),
    "Codex task reference must resolve to the canonical Claude task skill");
  await assertConsumerContract("Codex generated reference consumer", codexReference);
  console.log("task skill consumer contracts: ok");
}

await main();
