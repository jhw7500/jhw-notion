---
description: Use when the user explicitly requests a Project Control Task start, child start, contract migration, completion readiness, existing-Task resume (including resume without an ID), promotion, Handoff, finish, a finish-then-start switch, recovery, says 태스크 받아서 or 작업준비, or asks to receive or continue from a HANDOFF*.md file
argument-hint: "(start | child-start | contract | completion-ready | promote | handoff | finish | switch | recover) <task-or-issue> | resume [<task-or-issue>]"
---

# /jhw:task — 명시적 Task 제어

사용자가 Project Control Task 동작을 **명시적으로 요청했을 때만** 사용한다. 읽기 전용 조사·리뷰에는 Claim을 만들지 않는다. 일반 Notion workflow를 이 스킬로 자동 전환하지 않는다.

## 단계별 안내 파일

이 본문은 차례와 승인·보안 규칙을 담고, 단계마다 필요한 자세한 규칙은 아래 파일에 있다. **그 단계에 들어가기 전에 파일을 끝까지 읽고** 그대로 따른다.

| 이 단계에서 | 먼저 읽을 파일 |
|---|---|
| Task ID 없이 재개할 때(Issue만 있거나, `HANDOFF*.md`·"태스크 받아서"·인자 없는 resume), 또는 formal start가 `TASK_CONTRACT_MISMATCH`·`TASK_ALREADY_CLAIMED`로 끝났을 때 | `task-discover.md` |
| Temporary·child Task를 시작하거나, Work Contract를 바꾸거나, Handoff 조회·promotion을 할 때 | `task-create.md` |
| 현재 Task를 끝내고 다른 Task로 넘어갈 때(switch) | `task-switch.md` |
| 끝나지 않은 Claim을 확인·종료·인수할 때, 끝난 Task의 남은 작업본을 정리할 때 | `task-recovery.md` |
| 명령이 0이 아닌 코드로 끝났거나 `reason`·`cleanup_error`·`journal_warning`을 받았을 때 | `task-results.md` |
| Guard 진단 명령이나 관찰 모드를 다룰 때 | `task-guard.md` |

| 도구 | 안내 파일 디렉터리 |
|---|---|
| Claude | `$HOME/.claude/commands/jhw/guides` |
| Gemini | `$HOME/.gemini/commands/jhw/guides` |
| OpenCode | `$HOME/.config/opencode/skills/jhw/guides` |
| Codex | `$HOME/.codex/skills/jhw-task/references` |

- 대화가 압축됐거나 다른 세션에서 이어받았으면 지금 단계의 파일을 다시 읽는다. 요약에 "읽었다"고 적혀 있어도 규칙의 내용은 남아 있지 않다.
- 파일이 없거나 읽을 수 없으면 기억이나 다른 도구의 경로, 저장소의 파일, 예전 스킬 본문으로 대신하지 않고 멈춘 뒤 배포 누락으로 보고한다.

## 컨텍스트와 보안 경계

- 현재 요청, 현재 checkout의 직접 사실, command가 반환한 bounded 결과만 사용한다.
- 이전 session, Notion, memory, recall/load/cclog, 광범위 Git history를 자동으로 읽지 않는다.
- canonical `task_id`·`repo_id`·`claim_id`, Issue node/revision을 추측하지 않는다.
- token, private configured path, secret-like text를 content flag/Handoff/output에 넣지 않는다. `--repo-path`는 command에만 전달하고 응답에 반복하지 않는다.
- Handoff의 `Related ADR and Evidence`가 가리키는 URL은 검색하거나 주변 링크로 확장하지 않고 건별로만 읽어 재개 context로 사용할 수 있다. Task 좌표·상태는 launcher command 결과만 정본이다.
- nonzero exit에서 자동 reset/rebase/force/retry/takeover하지 않는다.

## Task start authorization gate

새 Task 등록·기존 Task 재개·Handoff에서의 재개·switch의 후속 start는 사용자가 명시적으로 요청하거나 승인했을 때만 실행한다. 그 요청/승인은 이 흐름의 승인이다. 이미 명시적으로 승인했다면 두 번째 승인을 묻지 않는다. 승인되지 않았다면 start 전에 한 번만 승인을 받는다.

모든 `task start`는 아래 순서로 실행한다. raw config·`.env`를 source/read하지 않고, raw `jhw-control`을 호출하지 않는다. launcher는 `task start`를 넘기기 전에 스스로 `preflight`를 실행하고, 실패하면 Task·Claim·worktree를 바꾸지 않은 채 그 exit로 끝낸다. 같은 점검이 두 번 돌지 않도록 별도 `preflight`를 먼저 실행하지 않으며, nonzero이면 즉시 멈춘다. checkout root는 현재 checkout의 직접 `git rev-parse --show-toplevel` 사실로만 얻고, Project/Repository association은 launcher resolver가 Registry의 pinned read 안에서 확정한다.

<!-- task-start-contract: gate:begin -->
```bash
REPOSITORY_PATH="$(git rev-parse --show-toplevel)" || exit $?
test -n "$REPOSITORY_PATH" || exit 1
```
<!-- task-start-contract: gate:end -->

`task start` 성공 시 launcher result에서 오직 `task_id`, `claim_id`, `branch`, `worktree_ref` 네 필드만 사용자에게 보고하고 다른 result 필드는 보고하거나 출력하지 않는다. 이 네 immutable 좌표만 이후 명령에 사용한다. `TASK_ALREADY_CLAIMED` 또는 `TASK_SESSION_BUSY`이면 검증된 `error.conflicting_claim`에서 `task_id`, `claim_id`, `host`, `branch`, `worktree_ref`, `started_at` 여섯 좌표만 보여주고 멈춘다. session ID, repository path, token, raw message와 그 밖의 필드는 보고하거나 출력하지 않는다. `TASK_SESSION_BUSY`의 좌표는 같은 exact session을 이미 점유한 active Task/Claim이다. 자동 status/finish/takeover하지 않는다.

성공 envelope의 `result`에는 향후 safe field가 추가될 수 있다. 사용자 보고는 다음 positive recipe 그대로 네 필드의 새 object를 만들어야 하며 `result` 전체를 전달하거나 나머지 field를 펼치지 않는다.

<!-- task-report-contract: start-success:begin -->
```javascript
const { task_id, claim_id, branch, worktree_ref } =
  JSON.parse(process.env.JHW_TASK_START_ENVELOPE).result;
process.stdout.write(`${JSON.stringify({ task_id, claim_id, branch, worktree_ref })}\n`);
```
<!-- task-report-contract: start-success:end -->

`PROJECT_REPOSITORY_NOT_FOUND`이면 올바른 Project Record에 Repository를 등록한 뒤 새 요청으로 다시 시작한다. `PROJECT_REPOSITORY_AMBIGUOUS`이면 Repository의 Project association을 하나로 줄인 뒤 새 요청으로 다시 시작한다. `PROJECT_REPOSITORY_NOT_FOUND`와 `PROJECT_REPOSITORY_AMBIGUOUS` 모두 추측, 임의 선택, 자동 재시도, explicit mode fallback을 금지한다.

## 새 Task 시작

Task는 repository 자체가 아니라 하나의 명시적 작업 단위다. repository는 Work Contract가 가리키는 resource이며, 같은 repository 안에서도 독립 작업은 child Task별 Claim과 worktree를 사용한다. 한 session은 동시에 하나의 active Task만 소유할 수 있고, dependency는 관찰·순서 메타데이터일 뿐 capability를 부여하지 않는다.

새 Claim을 만드는 `task start`/`task child-start`와 takeover에는 호출 TUI를 정확히 나타내는 `--origin-adapter claude|codex|gemini|opencode`가 필수다. session 문자열이나 환경에서 adapter를 추론하지 않는다. Claim 소유권은 `(origin_adapter, session_id, host)` exact tuple로 판정하므로 같은 host/session 문자열도 adapter가 다르면 별도 소유권이 될 수 있다.

명시적 좌표로 만드는 새 formal/temporary Task에는 `--grant`가 1개 이상 필요하다. checkout resolver mode는 caller가 Repository ID를 추측하지 않도록 resolved canonical Repository에 대한 `repo.modify:repository:<resolved-repo-id>:shared` grant를 서버가 만든다. explicit grant 형식은 정확히 `capability:resource-kind:resource-id:shared|exclusive`다. `shared`는 같은 canonical resource를 다른 shared Claim과 함께 사용할 수 있고, 어느 한쪽이 `exclusive`이면 동시 Claim을 막는다. byte-identical `--grant` 반복은 하나로 정규화되지만 같은 capability/resource에 coordination만 다르게 주면 오류다. `shell.unclassified`는 runtime 분류 sentinel이라 저장할 수 없다.

dependency 형식은 정확히 `blocked_by|observes|integrates:tsk-...`이며 반복 가능하다. dependency를 grant처럼 해석하거나 parent의 grant를 child에 상속하지 않는다.

새 Task branch는 `--repo-path` checkout의 HEAD에서 만들어지므로, start 승인 질문에는 fetch한 remote default branch와 현재 checkout HEAD의 실제 commit을 함께 적는다. start 성공 직후 첫 편집 전에 그 HEAD가 의도한 기준에서 분기했는지 확인한다. Formal·Temporary Task는 fetch한 `origin/<default>`와 비교해 ahead/behind를 보고한다. remote default branch에 없는 commit이 들어 있으면 열린 PR을 이어 고치는 Task(다음 문단)가 아닌 한 편집하지 말고 멈추며, branch에 고유 commit이 없을 때만 사용자 승인 후 remote base로 옮긴다. child Task(`task child-start`, 등록된 child의 `task start --task`)는 `--repo-path`로 준 checkout(보통 parent Task worktree)의 HEAD와 비교한다. parent branch의 아직 게시되지 않은 commit만으로는 멈추지 않고, 그 checkout에도 없는 commit이 들어 있을 때만 멈춘다.

사용자가 열린 PR을 이어 고치라고 했고 그 PR 브랜치의 checkout에서 시작했으면, 새 Task branch에 PR의 commit이 있는 것이 정상이므로 `origin/<default>`가 아니라 PR의 head와 비교한다. `gh pr view <PR> --repo <owner>/<repo> --json state,isCrossRepository,headRefName,headRefOid`로 PR이 `OPEN`이고 fork가 아닌지 확인하고, `git fetch origin <headRefName>` 뒤 `git rev-list --count <headRefOid>..HEAD`를 실행한다. `0`이면 HEAD의 commit이 모두 PR에 이미 있으므로 멈추지 않고 PR 번호와 함께 보고한다. `0`이 아니거나 확인하지 못했으면 편집하지 말고 멈춘다. HEAD가 `headRefOid`보다 뒤처졌으면 사용자 승인 후 `git merge --ff-only <headRefOid>`로 옮긴다. 이 Task의 commit은 `pr.md` 「동작 순서」의 기존 PR 항목대로 PR의 브랜치에 올린다.

첫 편집 전에 `git submodule status`의 `-` 항목과 저장소 검사가 참조하는 git-ignored 입력을 확인해 기준선 조건을 보고한다. 서브모듈은 시험이나 변경에 실제로 필요할 때만 초기화하며, 단순히 `-` 항목이 있다는 이유로 초기화하지 않는다.

Claude에서는 첫 편집 전과 재개 직후에 같은 대화를 연 창이 더 있는지도 확인한다. 같은 대화를 이어받은 두 터미널은 `assert-owner`를 모두 통과하므로 소유권 확인으로는 구분되지 않는다.

<!-- task-lifecycle-contract: conversation-windows:begin -->
```bash
node -e '
  const fs = require("node:fs"), path = require("node:path");
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude"), "sessions");
  const parent = (pid) => Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[1]);
  let windows = 0;
  try {
    const own = new Set();
    for (let pid = process.pid; pid > 1; pid = parent(pid)) own.add(pid);
    const live = fs.readdirSync(dir).filter((file) => /^\d+\.json$/.test(file))
      .map((file) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")))
      .filter(({ pid, sessionId }) => sessionId === session && fs.existsSync(`/proc/${pid}`));
    if (live.some(({ pid }) => own.has(pid))) windows = live.length;
  } catch {}
  console.log(`windows=${session && windows > 0 ? windows : "unknown"}`);
'
```
<!-- task-lifecycle-contract: conversation-windows:end -->

`windows=1`이면 이 대화를 연 창은 이 창뿐이다. 같은 worktree를 쓰는 다른 대화는 세지 않는다. 기록에 있는 폴더는 대화를 연 곳이라 Task worktree와 다를 수 있어, 그것으로는 가려낼 수 없기 때문이다. 2 이상이면 편집하지 말고 어느 창에서 작업할지 사용자에게 묻는다. `windows=unknown`이면 읽지 못한 기록이 있거나 이 창의 기록을 찾지 못한 것이다. 다른 창이 없다고 쓰지 않고 확인하지 못했다고 보고한다. 이 기록은 Claude Code의 문서화되지 않은 내부 파일이라 형식이 바뀔 수 있다. Claude에서도, 이런 확인 방법이 없는 다른 도구에서도, 첫 편집 전에 적어 둔 HEAD·`git status --porcelain`·reflog를 커밋과 push 직전에 다시 비교한다.

### Formal GitHub Issue

사용자가 이슈 번호만 주면 현재 checkout의 GitHub origin과 번호로 canonical URL을 만들고 `gh issue view <number> --repo <owner>/<repo>`로 존재와 OPEN 상태를 확인한다. 부모 저장소와 서브모듈이 같은 번호를 가질 수 있으면 어느 저장소의 이슈인지 먼저 확인한다. Issue URL이 authority coordinate다. 서버가 verified repository token으로 current node ID, canonical URL, revision, `<owner>/<repo>#<number>` alias를 도출한다. 위 authorization gate 뒤에 **한 번만** 다음 formal start를 실행한다.

<!-- task-start-contract: formal:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task start \
  --resolve-from-checkout true \
  --repo-path "$REPOSITORY_PATH" \
  --issue-url 'https://github.com/<owner>/<repo>/issues/<number>' \
  --origin-adapter '<claude|codex|gemini|opencode>' --session '<session-id>'
```
<!-- task-start-contract: formal:end -->

`--issue-node-id`/`--issue-revision`은 independently verified expectation이 이미 있을 때만 추가한다. caller 값을 source authority처럼 만들지 않는다.
`--role`을 생략하면 `standalone`을 저장한다. child를 둘 formal Task만 `--role parent`로 시작한다.

## 기존 Task 재개

재개 진입은 현재 요청의 좌표로 결정한다.

- canonical Task ID가 있으면 아래 기존 재개 계약으로 진행한다.
- Task ID 없이 canonical Issue URL만 있으면 `task-discover.md`의 「checkout과 Issue로 기존 formal Task 발견」으로 진행한다.
- 두 좌표가 모두 없는 인자 없는 `/jhw:task resume`이면 `task-discover.md`의 「좌표 없는 Task/Handoff 수신 발견」으로 진행해 후보 선택을 먼저 받는다.

재개는 `status`가 아니라 같은 persistent Task를 다시 claim하는 명시적 start다. registration field를 섞지 않는다.

위 authorization gate를 통과한 뒤에만 launcher로 재개한다. resolver나 Project/Repository registration field를 섞지 않는다.

<!-- task-start-contract: resume:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task start \
  --task '<tsk-id>' --repo-path "$REPOSITORY_PATH" \
  --origin-adapter '<claude|codex|gemini|opencode>' --session '<session-id>'
```
<!-- task-start-contract: resume:end -->

formal Task 재개 중 `TASK_COMPLETED`는 live GitHub Issue가 닫혔음을 뜻한다. checkout 기반 discovery(`task-discover.md`)로 최신 released Claim과 cleanup 상태를 확인한다.

성공 결과에 `latest_handoff`가 있을 때만 그것을 재개 context로 보여준다. `latest_handoff`가 없고(강제종료 등) 사용자가 컨텍스트 복구를 요청하면 repo root의 `HANDOFF.<세션>.md`를 보조 context로 읽을 수 있다 — Task 좌표·상태·증거는 command 결과만 정본이다. `TASK_COMPLETED`, `WORKTREE_CLEANUP_REQUIRED`, source/Project/repository mismatch이면 멈춘다. cleanup이 필요하면 `task-recovery.md`의 exact released-generation 절차를 먼저 승인받는다.

기존 `task start --task ...`에는 registration/contract flag(`--project`, `--repo-id`, Issue/temporary 필드, `--role`, `--grant`, `--depends`)를 섞지 않는다. CLI는 이를 무시하지 않고 `INVALID_CLI_ARGUMENT`로 거부한다.

활성 Claim 확인만 요청받았으면:

```bash
"$HOME/.local/bin/jhw-control-host" task status --task <tsk-id> [--claim <active-claim-id>]
```

owner(host/branch/worktree), dirty/ahead/behind와 current Claim을 보여준다. 다른 owner이면 작업하지 않는다.

## 종료

사용자가 종료를 명시적으로 요청한 경우에만 실행한다. 모든 status에는 `--validation`이 1개 이상 필요하고 `completed`에는 `--outcome`도 필요하다. launcher가 secure store 주입과 hidden preflight를 담당하므로 별도 preflight를 실행하거나 raw config·credential을 읽지 않는다.

native `SessionEnd`는 종료 authority가 아니라 evidence-only advisory hook이다. exact active Claim과 그 worktree의 Git 좌표가 검증될 때만(세션의 `cwd`는 조건이 아니다) bounded Git 좌표를 derived journal에 남기며 session ID, absolute path, transcript 내용은 저장하지 않는다. `task finish`, Claim release, force-end, takeover, mapping repair를 호출하거나 대신하지 않는다. crash/kill/timeout이면 event가 없을 수 있으므로 새 세션에서는 아래 recovery status부터 다시 확인한다.

Formal standalone/parent를 completed로 끝내기 전에는 같은 active Claim에 completion evidence를 먼저 기록한다. 이 command는 Issue를 닫거나 Claim을 release하지 않는다.

```bash
"$HOME/.local/bin/jhw-control-host" task completion-ready --task <tsk-id> --claim <current-claim-id> \
  --integration-validation <evidence> \
  [--integration-validation <evidence> ...] \
  [--child-disposition <child-tsk-id>:superseded|not-required|accepted-risk ...]
```

parent의 required child는 `completed|abandoned` terminal이어야 한다. required abandoned child마다 정확히 하나의 disposition이 필요하고, completed/unknown/optional child에는 disposition을 보내지 않는다. integration validation은 실제 통합 검증을 구조화해 전달하며 `--outcome` text에서 추출하거나 생성하지 않는다. child/temporary Task에는 `completion-ready`를 사용하지 않는다.

`--integration-validation`에는 검증 명령이 실제로 출력한 한정어와 검사 이름을 그대로 적는다. 필수 검사가 구성되지 않은 결과는 `필수 검사 없음`으로 기록하고, 관측한 비필수 검사는 이름을 별도로 열거한다. 이를 `필수 CI 통과`로 바꾸어 쓰지 않는다.

`PARENT_CHILDREN_INCOMPLETE`, `PARENT_DISPOSITION_REQUIRED`, `PARENT_INTEGRATION_VALIDATION_REQUIRED`, `INVALID_PARENT_COMPLETION`이면 증거나 child 상태를 정확히 수정한 뒤 재실행한다. `COMPLETION_EVIDENCE_CONFLICT`는 같은 Claim에 다른 evidence를 덮어쓰려는 시도다. completed formal finish의 `COMPLETION_EVIDENCE_REQUIRED|COMPLETION_EVIDENCE_MISMATCH`는 현재 Claim과 정확히 일치하는 evidence가 없다는 뜻이다. ordinary `task finish`나 다른 subcommand에 completion evidence flag를 붙이면 `INVALID_CLI_ARGUMENT`다.

실제 status-sensitive finish contract의 정본은 `skills/claude/scripts/task-finish.sh`이며 standalone과 switch가 같은 설치 파일을 사용한다. 수집한 scalar는 shell source에 치환하지 않고 process environment의 각 named value로, validation은 `<설치된 task-finish.sh> <validation>...`의 positional argv로 전달한다. 긴 계약 본문을 복사하거나 `bash -c`로 실행하지 않는다. 현재 도구의 설치 경로는 다음과 같고 Claude 전용 경로를 다른 도구의 fallback으로 사용하지 않는다.

| 도구 | 설치된 실행 파일 |
|---|---|
| Claude | `$HOME/.claude/commands/jhw/scripts/task-finish.sh` |
| Codex | `$HOME/.codex/skills/jhw-task/references/task-finish.sh` |
| Gemini | `$HOME/.gemini/commands/jhw/scripts/task-finish.sh` |
| OpenCode | `$HOME/.config/opencode/skills/jhw/scripts/task-finish.sh` |

standalone과 switch 모두 현재 adapter의 block 하나만 선택해 고정된 설치 파일을 직접 실행한다. `finish` marker는 Codex용이고 Claude·Gemini·OpenCode는 각각 이름에 adapter가 붙은 marker를 사용한다. 다른 adapter의 block을 fallback으로 실행하지 않는다. 아래 block은 validation이 1개인 canonical 형식이다. validation이 여러 개면 `JHW_VALIDATION_COUNT`를 exact 개수로 검사하고 각 `JHW_VALIDATION_N`의 `test -n`과 설치 파일 직접 호출의 `"$JHW_VALIDATION_N"` operand를 번호순으로 직접 반복한다. count와 직접 적은 operand 개수는 반드시 같아야 한다. `JHW_ORIGIN_ADAPTER`는 현재 도구의 `claude|codex|gemini|opencode` 값이며 사용자 문서나 Task 파일에서 추출하지 않는다. 빈 optional value는 환경에서 생략하거나 empty로 전달한다. Handoff의 `--progress`, `--failures`, `--next-step`, `--related-adr-and-evidence`, retained `--source-task-revision`, `--active-work-minutes`는 각각 optional이고 validation은 repeatable이다. Handoff next-step이나 evidence에 권한 상승, 물리 배선, 만료되는 임시 설정이 남아 있으면 `사용자 수행 단계`로 주체, 정확한 명령, 만료 조건을 함께 기록한다. 사용자가 제공한 것만 exact 한 argv로 append한다.

모든 값은 `--`로 시작하면 안 된다. `task-finish.sh`는 launcher를 부르기 전에 `task-finish: <칸 이름> must not start with --`를 stderr에 내고 1로 끝난다. 칸 이름은 환경 변수 이름이나 `validation <순번>`이다. 그 값의 첫머리를 바꿔 다시 실행한다. `completion-ready`에는 이 확인이 없어 칸 이름 없이 `INVALID_CLI_ARGUMENT`로 거부된다.

<!-- task-lifecycle-contract: finish:begin -->
```bash
test "${JHW_ORIGIN_ADAPTER-}" = codex || exit 1
test "${JHW_VALIDATION_COUNT-}" = 1 || exit 1
test -n "${JHW_VALIDATION_1-}" || exit 1
"$HOME/.codex/skills/jhw-task/references/task-finish.sh" "$JHW_VALIDATION_1"
finish_rc=$?
test "$finish_rc" -eq 0 || exit "$finish_rc"
```
<!-- task-lifecycle-contract: finish:end -->

<!-- task-lifecycle-contract: finish-claude:begin -->
```bash
test "${JHW_ORIGIN_ADAPTER-}" = claude || exit 1
test "${JHW_VALIDATION_COUNT-}" = 1 || exit 1
test -n "${JHW_VALIDATION_1-}" || exit 1
"$HOME/.claude/commands/jhw/scripts/task-finish.sh" "$JHW_VALIDATION_1"
finish_rc=$?
test "$finish_rc" -eq 0 || exit "$finish_rc"
```
<!-- task-lifecycle-contract: finish-claude:end -->

<!-- task-lifecycle-contract: finish-gemini:begin -->
```bash
test "${JHW_ORIGIN_ADAPTER-}" = gemini || exit 1
test "${JHW_VALIDATION_COUNT-}" = 1 || exit 1
test -n "${JHW_VALIDATION_1-}" || exit 1
"$HOME/.gemini/commands/jhw/scripts/task-finish.sh" "$JHW_VALIDATION_1"
finish_rc=$?
test "$finish_rc" -eq 0 || exit "$finish_rc"
```
<!-- task-lifecycle-contract: finish-gemini:end -->

<!-- task-lifecycle-contract: finish-opencode:begin -->
```bash
test "${JHW_ORIGIN_ADAPTER-}" = opencode || exit 1
test "${JHW_VALIDATION_COUNT-}" = 1 || exit 1
test -n "${JHW_VALIDATION_1-}" || exit 1
"$HOME/.config/opencode/skills/jhw/scripts/task-finish.sh" "$JHW_VALIDATION_1"
finish_rc=$?
test "$finish_rc" -eq 0 || exit "$finish_rc"
```
<!-- task-lifecycle-contract: finish-opencode:end -->

`--status`는 `completed|handoff|abandoned`다. Handoff source revision은 Claim acquisition 때 frozen된다. `--source-task-revision`을 새로 만들거나 `unknown`을 보내지 않는다; independently retained 값을 보낼 경우 frozen 값과 exact match해야 한다.

Handoff는 Registry copy/history를 durable하게 만든 뒤 release하고 worktree를 유지한다. completed/abandoned의 local cleanup 실패는 이미 성공한 release를 되돌리지 않는다. completed/abandoned의 cleanup이 성공하면 worktree는 ignored 파일(`.review/`의 Tribunal 증거 등)과 함께 삭제된다. 보존할 증거가 있으면 `task finish` 전에 durable 위치로 복사하고 digest를 확인한다.

Formal Task의 `--status completed`는 같은 Claim에 기록된 completion evidence를 요구하고 해당 Claim generation만 archive/release하며 GitHub Issue를 닫지 않는다. live Issue-closed enforcement와 tracker mutation은 별도 tracker workflow 책임이다. Issue가 open 또는 reopened이면 같은 Task ID를 검증해 새 Claim으로 재개할 수 있다.

PR 머지 뒤 Task 정리가 끝나기 전에는 원격 Task head 브랜치를 삭제하지 않는다. 순서는 머지, completion-ready, finish 또는 승인된 exact cleanup, 원격 브랜치 삭제다. finish 전에 작업본에서 `git rev-list --count '@{upstream}..HEAD'`가 `0`인지 본다. upstream이 없거나 `0`이 아니면 finish가 `WORKTREE_CLEANUP_FAILED`로 작업본을 남길 수 있으므로, source checkout의 현재 branch가 머지 커밋을 포함하도록 먼저 갱신한다(별도 승인). source checkout의 통합 판정을 유지하며, 서브모듈이 초기화됐다는 이유로 `git worktree remove --force`를 실행하거나 Registry cleanup을 우회하지 않는다.

## recovery

활성 Claim은 status부터 읽는다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <active-claim-id> --action status
```

stale을 추정하지 않는다. `force-end`/`takeover`는 결과를 보여준 뒤 **실행 직전에 별도 사용자 승인**을 받는다.

승인을 물을 때는 대상 좌표(`task_id`, `claim_id`와 확인된 host·branch·`worktree_ref`)를 결과와 함께 보여준다. status 결과의 해석, `force-end`·`takeover`·`cleanup` 명령과 남은 작업본의 처리는 `task-recovery.md`를 읽고 따른다. released Claim의 `cleanup`과 남은 등록의 정리도 각각 실행 직전에 별도 승인을 받는다.

## raw Git 공유 경계

push, PR, merge, deploy 각각의 직전에 `JHW_CURRENT_TASK_ID`와 `JHW_CURRENT_CLAIM_ID`에 현재 좌표를 넣어 실행한다.

<!-- task-lifecycle-contract: assert-owner:begin -->
```bash
JHW_OWNER_ANSWER="$(
"$HOME/.local/bin/jhw-control-host" task assert-owner --task "$JHW_CURRENT_TASK_ID" --claim "$JHW_CURRENT_CLAIM_ID"
)" || exit $?
JHW_OWNER_ANSWER="$JHW_OWNER_ANSWER" node -e '
  let owned = false;
  try { owned = JSON.parse(process.env.JHW_OWNER_ANSWER).result.owned === true; } catch {}
  console.log(`owned=${owned}`);
  process.exit(owned ? 0 : 1);
' || exit $?
```
<!-- task-lifecycle-contract: assert-owner:end -->

`owned=true`이고 exit 0일 때만 통과다. nonzero exit, 빈 응답, 읽을 수 없는 응답, `owned: false`는 모두 실패다. 응답을 `jq -e`의 종료코드만으로 판정하지 않는다. jq 1.6은 입력이 비어 있으면 0을 낸다.

이 확인은 raw Git을 통합 enforcement하지 않는 **advisory check**라서 확인 직후 승인된 takeover와 race할 수 있다. 안전을 보장하는 wrapper로 표현하지 않는다. 실패하면 공유 동작을 하지 않는다.

## Guard 판정과 1회 승인

Guard 결과는 다음처럼 해석한다.

- `ALLOW`: Guard가 exact native local `Read`로 검증한 repository file read이거나, 현재 Claim·authority·Work Contract가 정확한 작업을 허용한다. Plan 2에서는 shell command text만으로 claim-free status 권한을 주지 않는다.
- `PERMIT_REQUIRED`: 소유권 충돌 없이 Work Contract 범위만 부족하다. Guard가 반환한 exact `approval_command`로 표시된 작업 한 건만 사용자 승인을 받을 수 있다.
- `DENY`: hard-deny 또는 안전 상태를 검증할 수 없는 경우다. unlock으로 우회하지 않는다.

승인의 유일한 형식은 supported native adapter가 전달한 **사용자의 exact raw prompt** 한 줄 `/jhw:unlock req-<UUIDv7>`다. Guard가 반환한 request ID를 그대로 사용한다. PENDING 요청의 승인 가능 시간 10분과 APPROVED 뒤 실행 시작 가능 시간 10분은 서로 독립이다. 실행 시작 시 `APPROVED -> CONSUMED`가 원자적으로 일어나며, 그 뒤에는 mid-operation permit expiry가 없다. spawn 실패를 포함한 replay/retry는 이미 소모한 permit을 재사용할 수 없고 새 요청·승인이 필요하다. 동시 소모는 정확히 한 실행만 이긴다. Claude UserPromptSubmit의 `source`가 있고 `user`가 아닌 `/jhw:unlock` 접두 prompt는 관찰·강제 두 모드 모두에서 `GUARD_PROMPT_ORIGIN_UNSUPPORTED`로 거부하고 guard-journal에 `decision` 행으로 남긴다(append 실패는 `journal_warning`). `source`가 없거나 `user`이면 위 형식 규칙만 적용한다. Claude Code 2.1.322는 일반·예약·시스템 주입 prompt에 `source`를 싣지 않으므로 `source` 없이 주입된 unlock은 사용자 입력과 구분되지 않는다(알려진 잔여 위험). Codex는 출처 필드를 전달하지 않는다.

protocol/prompt origin, Claim/session/host/worktree, current authority·exclusive resource conflict, unsafe/corrupt Guard·Registry state, self-approval은 hard-deny 축이다. `ok`, `진행`, `다음`, `승인`, 승인문 인용, code fence, 대소문자·공백 변경, suffix·추가 인자, agent 응답이나 shell/tool 호출은 승인이 아니다. `/jhw:unlock`은 reserved adapter control prompt이며 일반 skill이나 shell command가 아니다. `/jhw:unlock` skill을 만들거나 모델·agent에 승인 권한을 주지 않는다.
