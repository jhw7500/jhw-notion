#!/usr/bin/env node
// Consumer contract for canonical /jhw:review --control guidance and its Codex mirror.

import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const canonicalReview = join(repoRoot, "skills", "claude", "review.md");
const codexSkill = join(repoRoot, "skills", "codex", "jhw-review", "SKILL.md");
const codexReference = join(repoRoot, "skills", "codex", "jhw-review", "references", "review.md");
const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
const runbook = readFileSync(join(repoRoot, "docs", "project-control", "phase1a-runbook.md"), "utf8");
const review = readFileSync(canonicalReview, "utf8");
const save = readFileSync(join(repoRoot, "skills", "claude", "save.md"), "utf8");
const failures = [];

function markdownRows(source) {
  return source.split(/\r?\n/).flatMap((line) => {
    const cells = line.trim().split("|");
    if (cells.length < 4 || cells[0] !== "" || cells.at(-1) !== "") return [];
    const normalized = cells.slice(1, -1).map((cell) => cell.trim());
    if (normalized.every((cell) => /^-+$/.test(cell))) return [];
    return [normalized];
  });
}

function reportForSlug(slug) {
  for (const [pattern, report] of markdownRows(save)) {
    if (!pattern || !report) continue;
    for (const candidate of pattern.split(" / ").map((value) => value.replaceAll("`", ""))) {
      const matches = candidate.endsWith("*")
        ? slug.startsWith(candidate.slice(0, -1))
        : slug === candidate;
      if (matches) return report;
    }
  }
  return undefined;
}

for (const [label, source] of [["README", readme], ["runbook", runbook]]) {
  for (const marker of [
    "--resolve-from-checkout true",
    "none",
    "unique",
    "ambiguous",
    "session_id",
    "contract v4",
  ]) {
    if (!source.includes(marker)) failures.push(`${label} missing marker: ${marker}`);
  }

  const normalized = source.replaceAll(/\s+/g, " ");
  for (const [concept, expected] of [
    ["candidate union", /session_id[^.]*adapter[^.]*host[^.]*checkout[^.]*매핑[^.]*union/],
    ["exact current-context command", /"\$HOME\/\.local\/bin\/jhw-control-host" task status[^`]*--resolve-from-checkout true[^`]*--repo-path "\$REPOSITORY_PATH"[^`]*--origin-adapter '<claude\|codex\|gemini\|opencode>' --session '<session-id>'/],
    ["current owner requires session and worktree", /session과 worktree가 모두 (?:맞을|일치할) 때만 `owner=current`/],
    ["ambiguous is count-only and hides Claim coordinates", /match=ambiguous[^.]*candidate_count[^.]*Claim을 선택하지 않으며[^.]*좌표도 노출하지 않는다/],
    ["all successful outcomes exclude private coordinates", /`none`\/`unique`\/`ambiguous` 모든 성공 output에는 `session_id`나 absolute\/private path를 포함하지 않는다/],
    ["review control is opt-in proposal-only", /\/jhw:review --control[^.]*opt-in proposal-only flow/],
    ["authority approvals stay separate", /Notion 저장[^.]*Project Control Project[^.]*Project Control Task[^.]*GitHub Issue[^.]*(?:각각 별도 slot|별도 승인 slot)[^.]*(?:전파하지 않는다|전파되지 않는다)/],
    ["host v4 stays because task status is allowlisted", /host contract v4 remains unchanged because the existing `task status` allowlist already includes/],
  ]) {
    if (!expected.test(normalized)) failures.push(`${label} missing semantic contract: ${concept}`);
  }
}

function initialFrontmatter(markdown, label) {
  const match = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) {
    failures.push(`missing initial YAML frontmatter: ${label}`);
    return new Map();
  }
  return new Map(match[1].split(/\r?\n/).flatMap((line) => {
    const field = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    return field ? [[field[1], field[2]]] : [];
  }));
}

const canonicalFrontmatter = initialFrontmatter(review, "canonical review");
if (canonicalFrontmatter.get("description")?.includes("--control") !== true) {
  failures.push("canonical review frontmatter description must mention --control");
}
if (canonicalFrontmatter.get("argument-hint") !== '"[--match] [--control]"') {
  failures.push("canonical review frontmatter argument-hint must be [--match] [--control]");
}

const required = [
  "[--match] [--control]",
  "task status",
  "--resolve-from-checkout true",
  "--origin-adapter",
  "--session",
  "Notion Projects DB",
  "Project Control 후속 제안 — GitHub Project 기반",
  "match=none",
  "unique/current",
  "unique/mismatch",
  "unique/unverifiable",
  "match=ambiguous",
  "소급 Task 생성",
  "REGISTRY_MOVED_DURING_READ",
];
for (const marker of required) {
  if (!review.includes(marker)) failures.push(`missing review contract marker: ${marker}`);
}

const reportSignalRows = markdownRows(review);
const signalsFor = (report) => {
  const row = reportSignalRows.find((candidate) => candidate[1] === report);
  return row?.[0].split(" / ").map((signal) => signal.trim()) ?? [];
};
const pimAppSignals = signalsFor("pim-app");
for (const signal of [
  "chk_cam_operate",
  "cam_liveness",
  "cam_recovery",
  "pim-package",
  "카메라 운영",
  "패키지 릴리스",
]) {
  if (!pimAppSignals.includes(signal)) {
    failures.push(`pim-app content mapping missing signal: ${signal}`);
  }
}
const pimTestSignals = signalsFor("pim-test");
for (const signal of ["pim-check", "검증 자동화", "setup.py", "verify_retry"]) {
  if (!pimTestSignals.includes(signal)) {
    failures.push(`pim-test content mapping missing pim-check signal: ${signal}`);
  }
}
for (const signal of ["chk_cam_operate", "cam_liveness", "cam_recovery", "pim-package"]) {
  if (pimTestSignals.includes(signal)) {
    failures.push(`camera operations must not map to pim-test: ${signal}`);
  }
}
for (const signal of ["max9296", "AP1302"]) {
  if (!signalsFor("pim-driver-cam").includes(signal)) {
    failures.push(`pim-driver-cam content mapping missing signal: ${signal}`);
  }
}
if (!/cwd와 후보 본문 도메인이 명백히 다르면 `\(추정\)`을 같이 제시/.test(review)) {
  failures.push("review must preserve the cwd/body-domain mismatch suggestion rule");
}
for (const slug of ["pim-package", "pim-package-jhw"]) {
  if (reportForSlug(slug) !== "pim-app") {
    failures.push(`save cwd mapping must classify ${slug} as pim-app`);
  }
}

function section(title) {
  const match = review.match(new RegExp(`^## ${title}\\n([\\s\\S]*?)(?=^## |\\Z)`, "m"));
  if (!match) {
    failures.push(`missing review contract section: ${title}`);
    return "";
  }
  return match[1];
}

const control = section("--control — Project Control 후속 제안 \\(옵트인\\)");
const approvals = section("승인 분리");

const requiredMatrixRows = [
  ["Project/Repository 미등록 + 반복·다중 세션 작업", "Project/Repository 등록 또는 control 없이 진행", "자동 등록, 임의 ID 생성"],
  ["미래·미착수 backlog", "GitHub Issue 생성 또는 보류", "Task 선점, Temporary Task 자동 생성"],
  ["즉시 착수 + `match=none` + 등록 repository", "Formal Issue Task / Temporary Task / Task 없음 선택", "무승인 `task start`"],
  ["완료 증거 + `unique/current` active Claim", "completion-ready와 completed finish 제안", "증거 생성, 자동 finish"],
  ["진행 중 + `unique/current` active Claim", "현재 Task 유지 또는 명시적 handoff 제안", "불필요한 새 Task 생성"],
  ["`unique/mismatch` 또는 `unique/unverifiable`", "exact status/handoff/recovery 확인 제안", "현재 owner 취급, 자동 takeover/force-end"],
  ["`match=ambiguous`", "후보 정합성 조사와 recovery status 제안", "후보 선택, 좌표 추측"],
  ["완료된 Task + GitHub Issue open", "Issue close를 별도 제안", "Task finish 승인으로 Issue까지 닫기"],
  ["사용자가 Project 상태가 낡았다고 확인함", "Project update를 별도 제안", "Task/Issue 승인과 묶어 update, 확인 없이 stale 판정"],
  ["이미 완료된 작업 + active Task 없음", "Issue close 등 남은 tracker 작업만 제안, Project update는 사용자가 상태가 낡았다고 확인했을 때만 포함", "소급 Task 생성"],
  ["control lookup unavailable", "stable diagnostic과 수동 확인 제안", "cached/session 기억으로 owner 판정"],
];
const matrixRows = markdownRows(control)
  .filter((row) => row.length === 3)
  .map((row) => row.map((cell) => cell.replaceAll(/\s+/g, " ")));
for (const row of requiredMatrixRows) {
  const normalized = row.map((cell) => cell.replaceAll(/\s+/g, " "));
  if (!matrixRows.some((actual) => actual.length === normalized.length &&
      actual.every((cell, index) => cell === normalized[index]))) {
    failures.push(`missing control suggestion matrix row: ${row[0]}`);
  }
}

const expectedReadCommand = [
  'REPOSITORY_PATH="$(git rev-parse --show-toplevel)" || exit $?',
  'test -n "$REPOSITORY_PATH" || exit 1',
  '"$HOME/.local/bin/jhw-control-host" task status \\\n  --resolve-from-checkout true --repo-path "$REPOSITORY_PATH" \\\n  --origin-adapter \'<claude|codex|gemini|opencode>\' --session \'<session-id>\'',
].join("\n");
if (!control.includes(expectedReadCommand)) {
  failures.push("missing exact read-only current-context status command");
}

for (const [label, expected] of [
  ["default review preservation", /`--control`이 없으면[^\n]*현재 review 본문을 그대로 실행/],
  ["flag-triggered output recipe", /`--control`이 있을 때만[^\n]*순서로 출력한다/],
  ["explicit approval slots", /승인 slot: `Notion 저장` \| `Project Control Project` \| `Project Control Task` \| `GitHub Issue`/],
  ["no automatic preflight", /preflight[^\n]*자동 실행하지 않는다/],
  ["stable missing configuration diagnostics", /credential\/config 오류[^\n]*stable code만 표시/],
  ["registry movement stop", /REGISTRY_MOVED_DURING_READ[^\n]*자동 retry하지 않는다/],
  ["incomplete reads blocked", /GitHub read가 불완전하면 closed를 확정하지 않고[^\n]*blocked/],
  ["Project state not read", /Project Control Project의 상태\([^\n]*\)와 stale 여부는 읽지 않는다\.[^\n]*launcher의 `portfolio status` 결과에 그 값이 없으므로 이 단계에서 실행하지 않는다/],
  ["Project state reported as unchecked", /Project 카드에는 상태를 확인하지 않았다고 적고[^\n]*사용자가 비공개 GitHub Project에서 확인하게 한다/],
  ["no automatic mutations", /자동 start, finish, handoff, takeover, force-end, retry, 소급 Task 생성 금지/],
]) {
  if (!expected.test(control)) failures.push(`missing control safety rule: ${label}`);
}

// #448: the launcher returns no Project state, so the control step must not ask for that read again.
if (/`portfolio status --project|Project metadata와 stale 표식/.test(control)) {
  failures.push("control step must not read the Project state through portfolio status");
}

// #450: review --match writes through match.md, and the heading must say the result, not only the date.
const match = readFileSync(join(repoRoot, "skills", "claude", "match.md"), "utf8");
for (const [concept, expected] of [
  ["flow step heading", /AUGMENT → 기존 페이지에 `### YYYY-MM-DD 보강 — <결과 한 줄>` append/],
  ["procedure heading", /본문 끝에 `### YYYY-MM-DD 보강 — <결과 한 줄>` 헤딩 \+ 새 본문을 덧붙인다/],
  ["heading argument", /- `heading`: `YYYY-MM-DD 보강 — <결과 한 줄>` \(YYYY-MM-DD는 오늘 날짜/],
  ["append call heading", /jhw_append\(pageId=target_url, heading="YYYY-MM-DD 보강 — <결과 한 줄>", content=<신규 본문>\)/],
  ["result is the conclusion of the added body", /결과 한 줄에는 이번에 더하는 본문의 결론을 쓴다/],
  ["only the most important result", /여럿이면 가장 중요한 것 하나만 쓴다/],
  ["nothing that the body does not say", /본문에 없는 내용은 넣지 않는다/],
  ["heading length limit", /제목 전체는 `jhw_append`의 `heading` 한도인 200자를 넘지 않게/],
]) {
  if (!expected.test(match)) failures.push(`missing match heading rule: ${concept}`);
}
for (const entry of readdirSync(join(repoRoot, "skills"), { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
  const file = join(entry.parentPath, entry.name);
  if (/(?:YYYY-MM-DD|\d{4}-\d{2}-\d{2}) 보강(?! — )/.test(readFileSync(file, "utf8"))) {
    failures.push(`date-only append heading in ${file.slice(repoRoot.length + 1)}`);
  }
}

if (!/기존 `OK`, `전체 저장`, 번호 조정은 Notion 저장 후보에만 적용/.test(approvals)) {
  failures.push("missing control safety rule: Notion-only OK boundary");
}

for (const [label, expected] of [
  ["Project approval route", /Project\/Repository 등록·갱신[^\n]*`\/jhw:project`/],
  ["Task approval route", /Task start, completion-ready, finish, handoff, recovery[^\n]*`\/jhw:task`/],
  ["Issue approval route", /GitHub Issue 생성·닫기[^\n]*별도 GitHub mutation 제안과 승인/],
  ["cross-authority isolation", /한 authority의 승인은 다른 authority에 전파되지 않는다/],
]) {
  if (!expected.test(approvals)) failures.push(`missing authority-separated approval: ${label}`);
}

try {
  if (!lstatSync(codexReference).isSymbolicLink()) {
    failures.push("Codex review reference must be a symlink");
  } else if (realpathSync(codexReference) !== realpathSync(canonicalReview)) {
    failures.push("Codex review reference must resolve exactly to canonical review.md");
  }
} catch (error) {
  failures.push(`cannot verify Codex review reference: ${error.code ?? error.message}`);
}

try {
  const generated = readFileSync(codexSkill, "utf8");
  const generatedFrontmatter = initialFrontmatter(generated, "generated Codex review SKILL.md");
  if (generatedFrontmatter.get("description")?.includes("--control") !== true) {
    failures.push("generated Codex SKILL.md description must mention --control after sync");
  }
} catch (error) {
  failures.push(`cannot read generated Codex review SKILL.md: ${error.code ?? error.message}`);
}

if (failures.length > 0) {
  console.error(`review skill contract failed (${failures.length} violation(s)):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log("review skill contract: ok");
}
