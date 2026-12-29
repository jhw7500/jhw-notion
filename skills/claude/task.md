---
description: Use when the user explicitly requests a Project Control Task start, child start, contract migration, completion readiness, existing-Task resume (including resume without an ID), promotion, Handoff, finish, a finish-then-start switch, recovery, says 태스크 받아서 or 작업준비, or asks to receive or continue from a HANDOFF*.md file
argument-hint: "(start | child-start | contract | completion-ready | promote | handoff | finish | switch | recover) <task-or-issue> | resume [<task-or-issue>]"
---

# /jhw:task — 명시적 Task 제어

사용자가 Project Control Task 동작을 **명시적으로 요청했을 때만** 사용한다. 읽기 전용 조사·리뷰에는 Claim을 만들지 않는다. 일반 Notion workflow를 이 스킬로 자동 전환하지 않는다.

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

## 좌표 없는 Task/Handoff 수신 발견

사용자가 `태스크 받아서`, `작업준비`, `HANDOFF*.md`를 받아서/이어서 작업하라는 표현 또는 인자 없는 `/jhw:task resume`으로 Task 재개를 명시했고, 현재 요청에 canonical `task_id`·Issue URL이 없으면 다음 discovery만 먼저 수행한다. 발견 단계에서는 후보를 조회·표시하며 Task start authorization gate와 launcher start는 후보 선택 뒤에 진행한다. 일반 조사 요청에는 자동 실행하지 않는다.

1. `git rev-parse --show-toplevel`로 현재 저장소를 확정하고, 그 루트에서 `git worktree list --porcelain -z`를 실행한다. NUL field/빈 NUL record 경계로 파싱하고 공백·줄·`eval`로 쪼개거나 C-quoted path를 직접 복원하지 않는다. `-z`를 지원하지 않거나 record가 malformed이면 fail-closed한다. 이 명령이 열거한 **같은 저장소의 worktree**만 대상으로 삼는다.
2. 각 worktree에서 root 바로 아래의 symlink가 아닌 regular file `HANDOFF*.md`와 canonical local copy `.ai/handoff.md`만 후보로 검사한다. `.ai/handoff.md`는 **Task handoff 사본**, `HANDOFF*.md`는 **세션 체크포인트**로 구분한다. canonical copy는 `.ai` directory와 `handoff.md`가 모두 symlink가 아닐 때만 후보이며 그 밖의 하위 디렉터리, 다른 repository, home, session/history, Notion으로 검색을 넓히지 않는다. 유일한 예외는 같은 저장소의 열린 이슈 목록이다. 세 번째 후보 종류 **열린 이슈**는 `gh issue list --repo <owner>/<repo> --state open --limit 21 --json number,title,url`을 한 번만 실행해 모은다. `<owner>/<repo>`는 switch의 `gh issue create --repo <owner>/<repo>`와 같은 형식으로, 1단계 저장소의 `git remote get-url origin`이 가리키는 GitHub 저장소에 고정하고 추측하지 않는다. origin URL은 github.com HTTPS(`https://github.com/<owner>/<repo>`)와 SSH(`git@github.com:<owner>/<repo>`, `ssh://git@github.com/<owner>/<repo>`) 형식만 받고 끝의 `.git` 하나만 떼며, 추출한 `<owner>/<repo>`는 `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`에 맞아야 한다. 그 밖의 origin은 `gh` 호출 실패와 똑같이 경고를 보이고 로컬 파일 후보만 쓴다. 선택 전에는 이슈 본문·댓글을 조회하지 않는다. `gh` 호출이 실패하면 경고를 보이고 로컬 파일 후보만으로 계속한다.
3. 사용자가 파일명을 지정했다면 pathless `HANDOFF*.md` basename 또는 exact literal `.ai/handoff.md`만 받으며 다른 path component·`..`·separator는 거부한다. 지정한 logical name과 일치하는 후보를 모든 worktree에서 먼저 찾고 glob 확장·부분 일치·현재 checkout 우선 선택으로 대체하지 않는다. 파일명을 지정하지 않았을 때만 세 후보 종류를 모두 모은다.
4. 파일 후보를 원래 logical-name byte와 porcelain record 기준으로 안정 정렬하고, 열린 이슈는 그 뒤에 이슈 번호 내림차순으로 둔다. 파일 후보와 열린 이슈가 모두 0개면 canonical Issue URL 또는 Task ID 입력을 안내하고 멈춘다. 후보가 1개여도 번호 목록(파일 후보 최대 20개 + 열린 이슈 최대 20개, 개수는 종류별로 표시)을 먼저 보여주고 사용자의 선택을 확인한다. 선택 전에는 후보 내용을 읽거나 `task start`를 실행하지 않는다. 각 항목은 `순번 + 종류(Task handoff 사본/세션 체크포인트) + JSON-style escaped logical name + escaped branch(없으면 detached) + worktree-key`로, 열린 이슈는 `순번 + 종류(열린 이슈) + #<number> + escaped title`로 표시한다. 이슈 제목은 제3자 텍스트이므로 원문을 최대 80 code point로 자르고(잘렸으면 끝에 `…`) logical name과 같은 C0/C1·ESC·bidi/non-printable escape를 적용한다. 어떤 후보도 기본 추천하지 않으며, 목록 순서로 자동 선택하거나 Claim하지 않는다. `worktree-key`는 record의 첫 `worktree ` byte부터 마지막 field byte까지 single-NUL field separator를 보존하고 terminating double NUL은 제외한 raw bytes의 SHA-256 앞 12 hex인 선택용 비권위 식별자다. C0/C1·ESC·bidi/non-printable 문자를 escape하고 원래 name byte로 비교한다. 절대 worktree path는 출력하지 않으며 파일 후보 20개 초과분은 생략 수를 표시한다. 열린 이슈는 파일 후보 목록 뒤에 번호를 이어 최대 20개를 보이고, 21개가 돌아왔으면 이슈 개수 대신 `20+`를 표시한다.
5. 사용자가 선택한 후보의 내용을 읽기 직전에 `git worktree list --porcelain -z`부터 다시 실행한다. 내부에 보존한 exact worktree root, `worktree-key`, exact logical name이 모두 그대로인지 확인한다. shell의 check-then-read로 대체하지 말고 local Python의 `os.open`을 사용해 root를 `O_DIRECTORY|O_NOFOLLOW`, canonical copy면 `.ai`도 같은 방식, 마지막 파일은 `O_RDONLY|O_NOFOLLOW`로 descriptor-relative open한 뒤 `fstat` regular file을 확인한다. 같은 fd에서 최대 12 KiB와 초과 확인용 1 byte만 읽는다. Python/필수 flag가 없거나 초과·교체·누락·symlink이면 truncate하거나 다른 후보로 넘어가지 말고 멈춘다.
6. 선택한 Handoff의 Task/Issue/branch/worktree 표기는 **discovery hint**일 뿐이다. Task를 받아 작업하라는 현재 요청은 명시적 resume이므로, 위 Task start authorization gate 뒤에 기존-Task launcher start를 실행해 Claim을 획득하고 그 성공 결과로만 canonical Task·Claim·owner를 확정한다. `task status`는 이미 active라고 알려진 Claim의 읽기 전용 소유권 확인에만 쓰며 released Handoff 수신을 대신하지 않는다. 다른 owner·충돌·불일치·좌표 부재에서는 작업하거나 자동 takeover하지 않는다.
   Task 좌표가 없는 세션 체크포인트는 재개할 Claim이 없다는 뜻이다. 체크포인트가 지목한 다음 작업은 새 Task start 승인 대상으로만 제시하고, 승인 전에 구현하지 않는다.
7. 선택한 후보가 **열린 이슈**이면 5·6단계 대신 다음만 수행하며 파일을 읽지 않는다. 선택한 이슈의 `url`이 `https://github.com/<owner>/<repo>/issues/<number>`와 정확히 같을 때만 진행하고, 다르면 recover를 실행하지 않고 멈춘다. 위 gate block으로 `REPOSITORY_PATH`를 확정하고 그 `url`을 `JHW_TARGET_ISSUE_URL`로 전달해 아래 「checkout과 Issue로 기존 formal Task 발견」의 read-only recovery-discovery block을 한 번만 실행한 뒤 그 절의 해석 규칙을 그대로 따른다. `active`면 여섯 Claim 좌표만 보여주고 멈추고, `inactive`면 그 절의 두 `inactive` 규칙대로 `released.status: handoff`이면 exact cleanup 절차를, 그 밖에는 기존 Task 재개 경로를 따르며, `TASK_NOT_FOUND`면 그 이슈에 Task가 없다는 뜻이므로 멈추고 Task start authorization gate를 거친 Formal start만 제안한다(자동 등록하지 않는다). recover 1회는 8~13초(실측) 걸리므로 선택한 이슈에만 실행하고 목록의 이슈마다 미리 실행하지 않는다.

## 새 Task 시작

Task는 repository 자체가 아니라 하나의 명시적 작업 단위다. repository는 Work Contract가 가리키는 resource이며, 같은 repository 안에서도 독립 작업은 child Task별 Claim과 worktree를 사용한다. 한 session은 동시에 하나의 active Task만 소유할 수 있고, dependency는 관찰·순서 메타데이터일 뿐 capability를 부여하지 않는다.

새 Claim을 만드는 `task start`/`task child-start`와 takeover에는 호출 TUI를 정확히 나타내는 `--origin-adapter claude|codex|gemini|opencode`가 필수다. session 문자열이나 환경에서 adapter를 추론하지 않는다. Claim 소유권은 `(origin_adapter, session_id, host)` exact tuple로 판정하므로 같은 host/session 문자열도 adapter가 다르면 별도 소유권이 될 수 있다.

명시적 좌표로 만드는 새 formal/temporary Task에는 `--grant`가 1개 이상 필요하다. checkout resolver mode는 caller가 Repository ID를 추측하지 않도록 resolved canonical Repository에 대한 `repo.modify:repository:<resolved-repo-id>:shared` grant를 서버가 만든다. explicit grant 형식은 정확히 `capability:resource-kind:resource-id:shared|exclusive`다. `shared`는 같은 canonical resource를 다른 shared Claim과 함께 사용할 수 있고, 어느 한쪽이 `exclusive`이면 동시 Claim을 막는다. byte-identical `--grant` 반복은 하나로 정규화되지만 같은 capability/resource에 coordination만 다르게 주면 오류다. `shell.unclassified`는 runtime 분류 sentinel이라 저장할 수 없다.

dependency 형식은 정확히 `blocked_by|observes|integrates:tsk-...`이며 반복 가능하다. dependency를 grant처럼 해석하거나 parent의 grant를 child에 상속하지 않는다.

새 Task branch는 `--repo-path` checkout의 HEAD에서 만들어지므로, start 승인 질문에는 fetch한 remote default branch와 현재 checkout HEAD의 실제 commit을 함께 적는다. start 성공 직후 첫 편집 전에 그 HEAD가 의도한 기준에서 분기했는지 확인한다. Formal·Temporary Task는 fetch한 `origin/<default>`와 비교해 ahead/behind를 보고한다. remote default branch에 없는 commit이 들어 있으면 편집하지 말고 멈추며, branch에 고유 commit이 없을 때만 사용자 승인 후 remote base로 옮긴다. child Task(`task child-start`, 등록된 child의 `task start --task`)는 `--repo-path`로 준 checkout(보통 parent Task worktree)의 HEAD와 비교한다. parent branch의 아직 게시되지 않은 commit만으로는 멈추지 않고, 그 checkout에도 없는 commit이 들어 있을 때만 멈춘다.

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

### Temporary Task

`--done`과 `--scope`는 각각 1개 이상이며 반복 가능하다. 모든 flag 값은 `--`로 시작하면 안 된다 — launcher가 option으로 보고 field 이름 없이 `INVALID_CLI_ARGUMENT`로 거부하며 `--done=<값>` 형태도 받지 않는다.

위 authorization gate를 통과한 뒤에만 launcher로 다음 temporary registration fields를 사용한다. Project/Repository association을 caller가 고르거나 명시하지 않는다. scalar는 `JHW_TEMP_ALIAS`, `JHW_TEMP_GOAL`, `JHW_ORIGIN_ADAPTER`, `JHW_SESSION_VALUE`로 전달한다. repeatable 값은 leading-zero 없는 양의 10진수 `JHW_DONE_COUNT`·`JHW_SCOPE_COUNT`와 연속된 `JHW_DONE_1..N`·`JHW_SCOPE_1..N` process environment로 전달한다. 각 값은 비어 있지 않은 정확히 한 argv argument여야 하며 누락·gap·잘못된 count에서는 launcher를 호출하지 않는다. 아래 block은 done·scope가 각각 1개인 canonical 형식이다. 값이 여러 개면 count의 exact 값까지 정한 뒤 각 numbered variable의 `test -n`과 정규 호출의 `--done "$JHW_DONE_N"`·`--scope "$JHW_SCOPE_N"` pair를 번호순으로 직접 반복한다. count와 직접 적은 pair의 개수는 반드시 같아야 한다. shell source, eval, delimiter join, bracket notation, argv array를 사용하지 않는다.

<!-- task-start-contract: temporary:begin -->
```bash
test "${JHW_DONE_COUNT-}" = 1 || exit 1
test "${JHW_SCOPE_COUNT-}" = 1 || exit 1
test -n "${JHW_TEMP_ALIAS-}" || exit 1
test -n "${JHW_TEMP_GOAL-}" || exit 1
test -n "${JHW_ORIGIN_ADAPTER-}" || exit 1
test -n "${JHW_SESSION_VALUE-}" || exit 1
test -n "${JHW_DONE_1-}" || exit 1
test -n "${JHW_SCOPE_1-}" || exit 1
"$HOME/.local/bin/jhw-control-host" task start \
  --resolve-from-checkout true --repo-path "$REPOSITORY_PATH" \
  --temp-alias "$JHW_TEMP_ALIAS" --goal "$JHW_TEMP_GOAL" \
  --done "$JHW_DONE_1" --scope "$JHW_SCOPE_1" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-start-contract: temporary:end -->

Temporary Task도 `standalone`으로 저장한다. legacy `expected_scope`와 현재 `--scope`는 표시·migration 입력일 뿐 runtime authority가 아니다. 실제 권한은 Work Contract의 exact grant만 결정한다.

### Child Task

같은 repository에서 독립적인 하위 작업을 수행할 때 formal parent를 먼저 `parent` role로 구성하고 child를 등록한 즉시 Claim한다. child마다 별도 session, Claim, branch, worktree가 필요하며 parent grant는 상속되지 않는다.

```bash
"$HOME/.local/bin/jhw-control-host" task child-start \
  --parent <parent-tsk-id> --alias <child-alias> \
  --repo-path <absolute-checkout-root> --goal <goal> \
  --done <condition> [--done <condition> ...] \
  --required-for-parent true \
  --grant repo.modify:repository:<repo-id>:shared \
  [--grant git.commit:repository:<repo-id>:shared ...] \
  [--depends observes:<tsk-id> ...] \
  --origin-adapter <claude|codex|gemini|opencode> --session <child-session-id>
```

`--required-for-parent`를 생략하면 `true`로 정규화하며, 명시할 때는 정확한 `true|false`만 받는다. child는 별도 Issue source index를 만들지 않고 parent의 Project/repository를 이어받되, Work Contract는 전달한 grant만 가진다.

child 등록은 Claim/start보다 먼저 commit된다. 등록 뒤 admission 또는 worktree 생성이 실패하면 원래 stable `error.code`를 유지하면서 `error.retained_task.task_id`를 반환한다. 먼저 session/resource/preflight 등 원래 실패 원인을 해결한 뒤, 삭제나 재등록 없이 다음 exact 명령으로 그 저장된 child를 시작한다.

```bash
"$HOME/.local/bin/jhw-control-host" task start --task <retained_task.task_id> \
  --repo-path <same-path> --origin-adapter <claude|codex|gemini|opencode> \
  --session <free-valid-session>
```

같은 오류에 `error.retained_claim`도 있으면 위 start보다 먼저 해당 exact Claim generation에 아래 recovery 절차를 적용한다. active/released 상태와 안전한 cleanup 여부를 확인한 뒤에만 저장된 child를 재개한다. Task/Claim 파일을 Registry에서 직접 삭제하지 않는다.

성공 결과의 immutable `task_id`, 새 `claim_id`, branch, `worktree_ref`만 이후 명령에 사용한다. `TASK_ALREADY_CLAIMED` 또는 `TASK_SESSION_BUSY`이면 검증된 `error.conflicting_claim`에서 `task_id`, `claim_id`, `host`, `branch`, `worktree_ref`, `started_at` 여섯 좌표만 보여주고 멈춘다. session ID, repository path, token, raw message와 그 밖의 필드는 보고하거나 출력하지 않는다. `TASK_SESSION_BUSY`에서 이 좌표는 같은 exact session을 이미 점유한 active Task/Claim이며, `error.retained_task`가 함께 있으면 그것은 등록됐지만 시작되지 못한 새 child이므로 서로 혼동하지 않는다. 자동 status/finish/takeover하지 않으며, 사용자가 명시적으로 Task 전환을 요청한 경우에만 아래 전환 절차에 conflicting Task/Claim 좌표를 사용한다.

## 기존 Task 재개

재개 진입은 현재 요청의 좌표로 결정한다.

- canonical Task ID가 있으면 아래 기존 재개 계약으로 진행한다.
- Task ID 없이 canonical Issue URL만 있으면 아래 「checkout과 Issue로 기존 formal Task 발견」으로 진행한다.
- 두 좌표가 모두 없는 인자 없는 `/jhw:task resume`이면 위 「좌표 없는 Task/Handoff 수신 발견」으로 진행해 후보 선택을 먼저 받는다.

재개는 `status`가 아니라 같은 persistent Task를 다시 claim하는 명시적 start다. registration field를 섞지 않는다.

위 authorization gate를 통과한 뒤에만 launcher로 재개한다. resolver나 Project/Repository registration field를 섞지 않는다.

<!-- task-start-contract: resume:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task start \
  --task '<tsk-id>' --repo-path "$REPOSITORY_PATH" \
  --origin-adapter '<claude|codex|gemini|opencode>' --session '<session-id>'
```
<!-- task-start-contract: resume:end -->

### checkout과 Issue로 기존 formal Task 발견

사용자가 기존 formal Task의 재개·복구를 명시했지만 canonical Task ID를 모르거나, formal start가 `TASK_CONTRACT_MISMATCH` 또는 `TASK_ALREADY_CLAIMED`를 반환하면 같은 checkout과 canonical Issue URL로 읽기 전용 discovery를 실행한다. 위 gate에서 확정한 `REPOSITORY_PATH`와 사용자가 제공했거나 검증된 Issue URL을 process environment의 `JHW_TARGET_ISSUE_URL` 한 argv 값으로 전달한다. Task/Claim registration, Issue revision 갱신, contract 변경, takeover, force-end는 이 단계에서 실행하지 않는다.

<!-- task-lifecycle-contract: recovery-discovery:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task recover \
  --action status \
  --resolve-from-checkout true \
  --repo-path "$REPOSITORY_PATH" \
  --issue-url "$JHW_TARGET_ISSUE_URL"
```
<!-- task-lifecycle-contract: recovery-discovery:end -->

결과는 다음 경계로 해석한다.

- `inactive`와 `released.status: handoff`: 닫힌 formal Issue의 최신 Handoff다. `released.claim_id`와 `released.cleanup.target`을 확인해 아래 exact cleanup 절차를 따른다.
- 그 밖의 `inactive`: 반환된 canonical `task_id`를 기존 Task 재개 block의 `--task`에 사용하고 registration field는 보내지 않는다.
- `active`: `task_id`, `claim_id`, `host`, `branch`, `worktree_ref`, `started_at` 여섯 Claim 좌표와 recovery observations만 보여주고, 별도 승인 전에는 멈춘다.
- `handoff.available: false`: 재개에 사용할 Handoff가 제공되지 않았다. `released.status: handoff`이면 `task handoff --task <tsk-id> --claim <released-claim-id>`로 기록을 읽을 수 있다.
- `process_exists: false`: recovery observation일 뿐 stale 판정이 아니다.
- `session_end.status: recorded`: exact Task/Claim 후보가 하나이고 현재 adapter/worktree/branch/HEAD/dirty/ahead/behind와 모두 일치한 정상 종료 증거다. 출력된 `origin_adapter`와 `occurred_at`만 함께 보여주되 lifecycle 변경 근거로 자동 사용하지 않는다.
- `session_end.status: absent | ambiguous | unverified`: 종료 증거가 없거나 하나로 확정할 수 없거나 안전성/현재 좌표 일치를 검증하지 못했다는 뜻이다. crash·kill·timeout과 구분하지 못하므로 stale로 판정하지 않는다.
- takeover 성공 후에는 반환된 새 `claim_id`만 사용해 `task status`를 확인한다.
- `TASK_CONTRACT_MISMATCH`: checkout recovery discovery로 canonical Task를 찾고 formal registration을 반복하지 않는다.
- `TASK_ALREADY_CLAIMED`: 반환된 exact Claim 좌표를 recovery status로 확인하고 자동 takeover하지 않는다.

`active`에서 session ID, absolute path, Project/Repository 내부 좌표, Work Contract, token, raw message와 다른 result field를 표시하지 않는다. `inactive`에서 `handoff.available: true`인 경우에만 반환된 bounded latest Handoff를 재개 context로 사용한다. discovery가 nonzero이면 stable `error.code`만 보고 멈추며 registration fallback이나 자동 retry를 하지 않는다.

formal Task 재개 중 `TASK_COMPLETED`는 live GitHub Issue가 닫혔음을 뜻한다. checkout 기반 discovery로 최신 released Claim과 cleanup 상태를 확인한다.

성공 결과에 `latest_handoff`가 있을 때만 그것을 재개 context로 보여준다. `latest_handoff`가 없고(강제종료 등) 사용자가 컨텍스트 복구를 요청하면 repo root의 `HANDOFF.<세션>.md`를 보조 context로 읽을 수 있다 — Task 좌표·상태·증거는 command 결과만 정본이다. `TASK_COMPLETED`, `WORKTREE_CLEANUP_REQUIRED`, source/Project/repository mismatch이면 멈춘다. cleanup이 필요하면 아래 exact released-generation 절차를 먼저 승인받는다.

기존 `task start --task ...`에는 registration/contract flag(`--project`, `--repo-id`, Issue/temporary 필드, `--role`, `--grant`, `--depends`)를 섞지 않는다. CLI는 이를 무시하지 않고 `INVALID_CLI_ARGUMENT`로 거부한다.

활성 Claim 확인만 요청받았으면:

```bash
"$HOME/.local/bin/jhw-control-host" task status --task <tsk-id> [--claim <active-claim-id>]
```

owner(host/branch/worktree), dirty/ahead/behind와 current Claim을 보여준다. 다른 owner이면 작업하지 않는다.

## Work Contract 구성과 migration

legacy contractless Task 또는 inactive Task의 contract를 구성·교체할 때만 실행한다.

```bash
"$HOME/.local/bin/jhw-control-host" task contract --task <tsk-id> --role standalone \
  --grant repo.modify:repository:<repo-id>:shared \
  [--grant test.host:repository:<repo-id>:shared ...] \
  [--depends blocked_by:<tsk-id> ...]

"$HOME/.local/bin/jhw-control-host" task contract --task <formal-tsk-id> --role parent \
  --grant repo.modify:repository:<repo-id>:shared
```

순서는 `finish/handoff → task contract → task start --task ...`다. active Claim의 snapshot은 Task record 수정으로 바뀌지 않으므로 `TASK_CONTRACT_ACTIVE`를 우회하거나 active Claim을 제자리 수정하지 않는다. 변경된 grant를 쓰려면 반드시 새 Claim을 획득한다. command는 새 Task ID를 만들지 않으며 source identity, alias, legacy `expected_scope`를 보존한다.

adapter 필드가 없던 legacy active Claim/history는 lifecycle 조회와 recovery를 위해 계속 파싱되지만 Guard authority로는 사용할 수 없다. 같은 host/session의 legacy active Claim이 있으면 새 adapter tuple을 임의로 추정하거나 겹쳐 Claim하지 않는다. `recover --action status`로 exact generation을 확인하고, 사용자가 별도 승인한 `takeover --origin-adapter ... --session ...`으로 adapter-bound successor를 만들거나 `force-end` 후 필수 adapter를 넣어 `task start --task ...`를 실행한다. Registry record에 `origin_adapter`를 직접 덧붙이지 않는다.

`TASK_CONTRACT_REQUIRED`는 legacy Task가 새 Claim에 필요한 contract가 없다는 뜻이다. `RESOURCE_AUTHORITY_MISMATCH`는 repository/Issue 등 exact resource가 Task authority와 다르고, `RESOURCE_AUTHORITY_UNSUPPORTED`는 등록된 board처럼 검증 가능한 authority가 없거나 독립 remote/firmware/deployment resource가 아직 지원되지 않는 경우다. Board registry/state가 없거나 손상되면 fail-closed하므로 text ID로 우회하지 않는다.

`TASK_CONTRACT_MISMATCH`는 기존 formal source 또는 temporary alias에 명시한 role/grant/coordination/dependency가 저장된 계약과 다르다는 뜻이다. 저장된 계약을 그대로 사용할 의도면 registration flag를 반복하지 말고 `task start --task <tsk-id>`를 사용한다. 계약을 바꿀 의도면 Claim이 inactive인지 확인하고 `task contract`로 role과 전체 contract를 교체한 뒤 `task start --task`로 새 Claim을 획득한다. 일부 grant/dependency만 보내거나 더 넓은 grant를 registration reuse에서 조용히 적용하지 않는다.

`PARENT_ROLE_DEMOTION_BLOCKED`는 formal parent를 참조하는 child가 하나라도 있어 `standalone` 전환을 거부했다는 뜻이다. active/handoff/completed/abandoned 여부와 무관하다. parent role을 유지하거나, child topology를 옮기거나 제거하는 별도 지원 workflow가 완료될 때까지 전환을 멈춘다. 이 오류를 우회하려고 Registry의 child record/source index를 직접 수정·삭제하지 않는다. child가 있는 parent의 contract만 교체할 때는 role을 `parent`로 유지한다.

## Handoff 조회와 promotion

사용자가 Handoff를 명시적으로 요청한 경우에만 exact Claim 또는 unambiguous latest history를 읽는다.

```bash
"$HOME/.local/bin/jhw-control-host" task handoff --task <tsk-id> [--claim <released-handoff-claim-id>]
```

12 KiB fixed-six-section 결과만 보여주며 다른 history/session을 자동 확장하지 않는다.

Temporary Task를 verified Issue로 승격하라는 요청에는 Task ID를 보존한다.

```bash
"$HOME/.local/bin/jhw-control-host" task promote --task <tsk-id> \
  --repo-path <absolute-checkout-root> \
  --issue-url https://github.com/<owner>/<repo>/issues/<number>
```

다른 Task에 이미 매핑된 Issue, Project membership/checkout mismatch, source mismatch에서 멈춘다. merge/supersede를 자동 결정하지 않는다.

## 종료

사용자가 종료를 명시적으로 요청한 경우에만 실행한다. 모든 status에는 `--validation`이 1개 이상 필요하고 `completed`에는 `--outcome`도 필요하다. launcher가 secure store 주입과 hidden preflight를 담당하므로 별도 preflight를 실행하거나 raw config·credential을 읽지 않는다.

native `SessionEnd`는 종료 authority가 아니라 evidence-only advisory hook이다. exact active Claim과 cwd/worktree가 검증될 때만 bounded Git 좌표를 derived journal에 남기며 session ID, absolute path, transcript 내용은 저장하지 않는다. `task finish`, Claim release, force-end, takeover, mapping repair를 호출하거나 대신하지 않는다. crash/kill/timeout이면 event가 없을 수 있으므로 새 세션에서는 아래 recovery status부터 다시 확인한다.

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

## 전환 (switch)

사용자가 "현재 Task를 마무리하고 다른 작업으로 넘어간다"를 명시적으로 요청한 경우에만 사용한다. 전환은 새 커맨드가 아니라 위 **종료(finish)와 새 Task 시작/재개(start)의 연속 실행**이다. 서버에 switch 커맨드는 없으며 두 명령의 규격·정지 조건을 그대로 따른다.

1. **입력을 한 번에 수집한다.** 현재 Task의 `<current-tsk-id>`·Claim·종료 status(completed면 `--outcome` 포함)와 validation 1개 이상, 그리고 대상 좌표 — 기존 Task 재개면 별개의 `<target-tsk-id>`, 신규면 대상 checkout root와 Issue URL 또는 temporary 등록 필드. validation은 세션에서 실제 수행된 검증 근거만 사용하고 자동 생성하지 않는다. 현재 Task ID와 resume target Task ID를 같은 placeholder나 변수로 재사용하지 않는다.
2. **대상 좌표를 추측하지 않는다.** `--repo-path`는 대상 checkout의 절대 Git root를 확인해 사용하고, 신규 start의 Project/Repository association은 launcher resolver가 확정한다.
3. **(필요 시) Issue를 먼저 만든다.** 대상 Issue가 아직 없으면 사용자 제공 제목·본문으로 `gh issue create --repo <owner>/<repo>`를 실행하고, 반환된 URL만 authority coordinate로 사용한다. Issue 생성이 실패하면 finish 전이므로 아무것도 변하지 않은 상태다 — 멈추고 보고한다.
4. **대상의 absolute exact Git root를 finish 전에 검증하고 보존한다.** path가 absolute가 아니거나 `git -C ... rev-parse --show-toplevel` 결과와 exact match하지 않으면 lifecycle call 없이 멈춘다. `--status handoff`이면 `--next-step`에 대상 Issue URL 또는 Task 좌표를 남긴다. 별도 preflight·portfolio lookup은 실행하지 않는다. launcher가 finish/start 각각에서 hidden preflight를 수행한다. finish가 nonzero이면 **start를 실행하지 않고** 멈추며, finish 뒤에 target gate를 다시 실행하지 않는다.

target checkout도 shell source에 치환하지 않고 process environment의 `JHW_TARGET_CHECKOUT` 한 argv value로 전달한다. 다음 shared block을 finish 전에 한 번 실행하고, 이어서 위 adapter 선택·설치 파일 실행 block과 선택한 start tail 하나를 같은 shell에서 순서대로 compose한다. finish 실행 파일이 없거나 nonzero이면 start하지 않으며, 문서 본문이나 raw control 호출로 fallback하지 않는다.

<!-- task-lifecycle-contract: switch-target-root:begin -->
```bash
test -n "${JHW_TARGET_CHECKOUT-}" || exit 1
test "${JHW_TARGET_CHECKOUT#/}" != "$JHW_TARGET_CHECKOUT" || exit 1
target_root="$(git -C "$JHW_TARGET_CHECKOUT" rev-parse --show-toplevel)" || exit $?
test "$target_root" = "$JHW_TARGET_CHECKOUT" || exit 1
```
<!-- task-lifecycle-contract: switch-target-root:end -->

Formal target start tail:

<!-- task-lifecycle-contract: switch-formal-start:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task start \
  --resolve-from-checkout true --repo-path "$target_root" \
  --issue-url "$JHW_TARGET_ISSUE_URL" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-lifecycle-contract: switch-formal-start:end -->

Temporary target start tail은 위와 같은 numbered process-environment 계약을 사용하며 모든
`done`·`scope`를 finish 입력과 섞지 않고 별도 argv pair로 만든다. 아래 block은 각각 1개인
canonical 형식이다. 여러 값은 direct Temporary start와 같은 방식으로 count 검사, numbered
variable 검사, 정규 호출의 argv pair를 같은 개수로 직접 늘린다.

<!-- task-lifecycle-contract: switch-temporary-start:begin -->
```bash
test "${JHW_DONE_COUNT-}" = 1 || exit 1
test "${JHW_SCOPE_COUNT-}" = 1 || exit 1
test -n "${JHW_TEMP_ALIAS-}" || exit 1
test -n "${JHW_TEMP_GOAL-}" || exit 1
test -n "${JHW_ORIGIN_ADAPTER-}" || exit 1
test -n "${JHW_SESSION_VALUE-}" || exit 1
test -n "${JHW_DONE_1-}" || exit 1
test -n "${JHW_SCOPE_1-}" || exit 1
"$HOME/.local/bin/jhw-control-host" task start \
  --resolve-from-checkout true --repo-path "$target_root" \
  --temp-alias "$JHW_TEMP_ALIAS" --goal "$JHW_TEMP_GOAL" \
  --done "$JHW_DONE_1" --scope "$JHW_SCOPE_1" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-lifecycle-contract: switch-temporary-start:end -->

Existing Task target start tail은 registration/resolver field 없이 retained root와 별개의 target Task ID를 사용한다.

<!-- task-lifecycle-contract: switch-resume-start:begin -->
```bash
"$HOME/.local/bin/jhw-control-host" task start \
  --task "$JHW_TARGET_TASK_ID" --repo-path "$target_root" \
  --origin-adapter "$JHW_ORIGIN_ADAPTER" --session "$JHW_SESSION_VALUE"
```
<!-- task-lifecycle-contract: switch-resume-start:end -->

5. **start를 한 번 실행한다.** Formal/Temporary는 resolver start, Existing Task는 `--task` resume만 사용한다. `--session`은 같은 switch 요청의 session-id를 승계하고 현재 TUI의 exact `--origin-adapter`를 함께 전달한다. external gate rerun, raw control, rollback, automatic refinish는 없다.
6. **finish 성공 후 start 실패는 정상적인 부분 완료 상태다.** 이전 Claim은 이미 release되었으며 rollback하거나 release를 되돌리지 않는다. start 오류만 결과 해석 절차대로 보고하며, `TASK_ALREADY_CLAIMED` 또는 `TASK_SESSION_BUSY`이면 기존 규칙대로 bounded 좌표만 보여주고 멈춘다. finish는 절대 반복하지 않는다. 이후 start는 별도 사용자 승인을 받고 해당 error의 결과 해석 규칙이 허용할 때만 새로 실행하며, `REGISTRY_MOVED_DURING_READ`는 자동 retry나 explicit-mode fallback을 허용하지 않는다. target Repository가 미등록되어 `PROJECT_REPOSITORY_NOT_FOUND`이거나 association이 ambiguous이면 이전 Claim release 뒤 start가 실패할 수 있다. 자동 rollback이나 성공 약속을 하지 않는다.
7. **결과를 함께 보고한다.** 종료한 Task(current-tsk-id, status, released claim)와 시작한 Task(target-tsk-id, 새 claim_id, branch, worktree_ref)를 서로 구분해 한 번에 보여준다.

completed 전환이어도 이전 worktree는 병합 여부 판정에 따라 남을 수 있다. 전환이 cleanup을 대신하지 않으며, 정리는 아래 recovery의 released-generation cleanup 절차를 따른다.

## recovery

활성 Claim은 status부터 읽는다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <active-claim-id> --action status
```

stale을 추정하지 않는다. `force-end`/`takeover`는 결과를 보여준 뒤 **실행 직전에 별도 사용자 승인**을 받는다.

status의 `session_end`는 `recorded | absent | ambiguous | unverified`만 해석한다. `recorded`는 이전 native Claude/Codex 세션이 현재 live Git 좌표에서 정상 종료됐다는 bounded advisory evidence이므로 사용자에게 그 사실과 기존 `takeover`/`force-end` 선택지가 있음을 설명할 수 있다. 그러나 이 값이나 `process_exists: false`만으로 action을 고르거나 실행하지 않는다. `absent`, `ambiguous`, `unverified`이면 정상 종료를 주장하지 않는다. 어떤 경우든 아래 mutation command는 대상 좌표를 보여준 뒤 **각 실행 직전에 받은 별도 승인**이 있어야 한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <active-claim-id> --action force-end
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <active-claim-id> --action takeover \
  --origin-adapter <claude|codex|gemini|opencode> --session <new-session-id>
```

Takeover 성공 시 반환된 새 `claim_id`로 `task status`를 다시 확인한다. old ID를 재사용하지 않는다.

takeover는 direct target mapping을 먼저 완전 검증한다. 명백히 무관한 missing mapping은 차단하지 않지만 같은 Task, lexical/physical path alias, 같은 repository+branch, invalid direct target, removed checkout 재등장은 fail-closed한다. status의 `process_exists: false`나 SessionEnd journal만으로 takeover를 승인하거나 실행하지 않는다.

반대로 active Claim은 남아 있는데 host mapping이 아예 없으면(`recover --action status`의 `worktree_mapped: false`와 `task status`의 `WORKTREE_NOT_MAPPED`) `finish`와 `takeover`는 거부되고, 그 Claim은 위 `force-end`로 끝낸다. Claim의 host가 이 호스트이고, 같은 Task의 `removed`가 아닌 다른 mapping이 없고, 그 `worktree_ref` 자리에 아무것도 없을 때만 성공하며 history에 `outcome: worktree_unmapped`가 남는다. 그 자리에 checkout이 없고 이 Claim을 가진 session이 작업을 계속하려는 경우에는 끝내지 않고, 승인된 재개로서 같은 session·adapter의 `task start --task`를 실행하면 mapping과 checkout이 다시 만들어진다. 재개하거나 `force-end` 뒤에 새로 시작하기 전에 source 저장소의 `git worktree list`에 그 `worktree_ref` 경로나 Claim의 branch가 남아 있는지 확인한다. 남아 있으면 `task start`가 `COMMAND_FAILED`로 실패하고, 재개였다면 mapping이 `pending-create`로 남아 `force-end`도 `WORKTREE_CREATE_PENDING`으로 거부된다. checkout이 다른 곳으로 옮겨졌다면 등록을 지우지 말고 멈춰서 그 위치를 보여준다. 폴더만 지워진 것이 확실하면 승인을 받아 `git worktree remove <그 경로>`로 그 등록만 지운 뒤 시작한다. 이미 `pending-create`가 됐어도 등록을 지운 뒤 같은 `task start --task`를 다시 실행하면 풀린다. `git worktree prune`은 관련 없는 다른 등록까지 지우므로 쓰지 않는다. `force-end`도 다른 곳으로 옮겨진 checkout은 검사하지 못하므로, 그 승인을 받기 전에 남은 작업이 없는지 해당 저장소의 branch와 `git worktree list`로 확인해 함께 보여준다.

Claim은 release됐지만 exact host mapping만 남고 checkout은 사라졌다면, takeover와 별개의 **실행 직전 사용자 승인**을 받은 뒤 status/error가 반환한 세 좌표를 그대로 사용한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover \
  --task <tsk-id> --expect <released-claim-id> \
  --action repair-mapping --worktree-ref <exact-worktree-ref>
```

이 action은 host-global mutation lock에서 committed Task/Claim history와 mapping snapshot을 대조하고 exact checkout 부재를 증명한 뒤 CAS로 mapping을 durable `removed` tombstone으로 바꾼다. Claim lifecycle은 수정하지 않는다. 세 좌표를 path, session, Handoff, transcript에서 추측하지 않으며 Registry/worktree state를 직접 삭제·편집하지 않는다. `WORKTREE_MAPPING_REPAIR_UNSAFE`이면 reason을 보고 멈춘다. 성공의 `mapping_changed: false`는 이미 같은 tombstone이어서 재시도가 idempotent였다는 뜻이다.

이미 release된 Claim generation의 cleanup은 exact history ID로만 실행한다. 대상 Task와 released Claim 및 작업본을 보여준 뒤 실행 직전에 별도 사용자 승인을 받는다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <released-claim-id> --action cleanup
```

exact `pending-remove`는 cleanup이 재개하는 상태다. active successor/cross-host/coordinate mismatch, dirty worktree, source checkout에 통합되지 않은 commit, `pending-create`, 또는 다른 generation의 ambiguous pending state에서만 멈춘다. 파일 삭제나 새 Claim으로 우회하지 않는다. cleanup은 worktree HEAD가 Task branch의 upstream 추적 ref(없으면 시작 기준 commit)보다 앞선 commit이 없거나 source checkout의 현재 attached branch에서 도달 가능하면 병합된 것으로 보고, commit 수와 무관하게 제거한다. remote에서만 병합되고 추적 ref가 사라졌다면 source checkout branch를 먼저 갱신해야 하며(별도 승인), local Task branch는 cleanup 뒤에도 남는다. `WORKTREE_UNPUSHED`는 이 cleanup 경로에서만 보인다 — 아직 병합되지 않았거나 source checkout이 detached인 것이므로, 병합과 checkout 상태를 확인하고 다시 실행한다. `task finish`는 이 코드를 표면화하지 않고 `worktree_removed: false`와 `cleanup_error`만 반환하므로, 사유를 알려면 위 cleanup을 실행한다.

PR 머지 뒤 Task 정리가 끝나기 전에는 원격 Task head 브랜치를 삭제하지 않는다. 순서는 머지, completion-ready, finish 또는 승인된 exact cleanup, 원격 브랜치 삭제다. finish 전에 작업본에서 `git rev-list --count '@{upstream}..HEAD'`가 `0`인지 본다. upstream이 없거나 `0`이 아니면 finish가 `WORKTREE_CLEANUP_FAILED`로 작업본을 남길 수 있으므로, source checkout의 현재 branch가 머지 커밋을 포함하도록 먼저 갱신한다(별도 승인). source checkout의 통합 판정을 유지하며, 서브모듈이 초기화됐다는 이유로 `git worktree remove --force`를 실행하거나 Registry cleanup을 우회하지 않는다.

닫힌 formal Issue의 최신 `handoff` 또는 `force-ended`에 `cleanup.target: matched`가 표시되면 위 `--action cleanup`으로 정리한다. 현재 GitHub Issue가 닫혀 있고, active Claim이 없어야 하며, exact released Claim과 mapping이 일치해야 한다. `handoff`는 기록된 HEAD가 source checkout의 attached branch에 통합돼 있어야 한다. HEAD를 저장하지 않은 `force-ended` 기록은 조회와 정리 시 작업본에서 관측한 HEAD로 통합 여부를 검증한다. 이동 뒤 재시도할 때도 보관본의 HEAD와 파일 상태를 다시 확인한다.

조회와 이동 직전에는 추적·미추적 변경과 FIFO·소켓 같은 특수 파일을 확인한다. Git 무시 파일은 작업본과 함께 보관한다. `handoff`의 미추적 `.ai/handoff.md`는 Registry에 커밋된 사본과 바이트가 같아야 한다.

보관 정리는 같은 파일시스템에서 작업본 전체를 작업본 루트의 `.handoff-archive/<archive_ref>`로 원자적으로 옮긴다. 검사 직후 생성된 파일도 디렉터리와 함께 보존된다. 성공 결과의 `cleanup_policy: handoff-archive`와 `archive_ref`는 보관된 released Claim을 나타내며, `removed: true`는 기존 작업 경로가 비워졌음을 뜻한다. 보관본은 detached HEAD로 남고 Task branch와 Registry Handoff·Claim history는 보존된다. 같은 Claim으로 재시도하면 이동 완료와 Git 등록을 확인한다. 보관본 폐기는 별도 운영 단계다.

inactive discovery의 `released.available: true`는 timestamp 동률이 없는 exact latest released generation을 다시 exact history로 결속한 결과다. `registry_head`, `history_sha256`, `cleanup.snapshot_sha256`, `cleanup.source_ref`, `cleanup.source_head`, `cleanup.worktree_head`는 private cleanup manifest를 만드는 frozen 좌표이며 삭제 허가 자체가 아니다. `cleanup.target`이 `matched`가 아니면 proof cleanup을 만들지 않는다.

non-ancestor history를 정리할 때만 별도로 검토·보존한 private manifest를 명시한다.

```bash
"$HOME/.local/bin/jhw-control-host" task recover --task <tsk-id> --expect <released-claim-id> \
  --action cleanup --cleanup-proof <absolute-private-manifest.json>
```

`historical-exact-patch-v1`은 pinned Repository record의 `repository_slug`와 source origin fetch/push URL·remote default ref를 먼저 결속하고, worktree의 전체 non-integrated linear suffix(최대 32)가 source HEAD의 서로 다른 ancestor commit에 같은 순서로 존재하며 각 commit의 전체 old/new blob OID·mode·type·raw path bytes tuple이 exact 1:1임을 뜻한다. patch-id만 같거나 일부 commit만 대응하면 허용하지 않는다. 통합 뒤의 후속 변경과 revert는 허용하므로 현재 파일 내용 동일성 증명은 아니다. manifest와 bundle은 current-user regular `0600`, 부모 directory는 `0700`이어야 하며 full bundle 복원·연결성과 ignored artifact 전수 bytes/hash/mode/별개 inode를 검증한다. 성공해도 task branch와 외부 backup은 보존한다.

`pending-remove-equivalent`는 private proof와 frozen Registry/history/mapping/source/worktree/inventory를 묶은 삭제 intent다. 같은 proof를 명시한 cleanup만 재개할 수 있다. 이 lifecycle을 모르는 이전 도구는 fail-closed하며, rollback된 도구에서는 복구 전 다른 worktree 작업도 잠시 막힐 수 있다.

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

읽기 전용 진단은 Claim 없이 사용할 수 있다.

```bash
jhw-control guard status [--session <exact-session-id>]
jhw-control guard preflight
```

위 direct CLI 호출은 자체 read-only dispatch로 동작한다. TUI가 `Bash`/`exec_command`로 같은 text를 가로채 실행하는 경로는 실행 identity를 소유하지 않으므로 Plan 3 adapter가 identity-bound execution을 제공할 때까지 Claim-bound다. shell text, ambient `PATH`, alias/function, 또는 absolute-path 관례로 이 경계를 우회하지 않는다.

`guard status`는 protocol version, `enforce|observe` runtime mode, request/key 안전 상태, persisted request 상태별 count, Registry/Claim read availability, optional exact-session match, adapter coverage만 bounded 결과로 보여준다. raw request/command/path/key는 표시하지 않으며 손상 상태를 고치거나 만료 row를 정리하지 않는다. Plan 2에서 `claude|codex|gemini|opencode`의 prompt-origin·pre-tool blocking·execution-recheck는 모두 `pending`이며 loose file만 보고 installed로 간주하지 않는다.

`guard preflight`는 read-only GO/NO-GO 진단이다. key/state/Registry/protocol/mode가 안전하지 않거나 필수 adapter/execution coverage가 `pending`이면 bounded `NO-GO`와 stable `GUARD_UNAVAILABLE`(exit 78)를 반환한다. 기본 mode는 `enforce`다. 명시 env 설정은 exact `JHW_GUARD_MODE=observe`와 exact `JHW_GUARD_ALLOW_OBSERVE=true`를 함께 사용하며, 어떤 실패도 자동으로 observe로 강등하지 않는다.

호스트가 별도로 opt-in한 `$HOME/.config/jhw-control/guard-policy.json`의 exact `{version:1,mode:"observe"}`도 Guard 전용 관찰 모드를 선택한다. policy는 current-user-owned 단일 링크 regular `0600`이고 안전한 no-follow 부모 경로여야 한다. Guard 이벤트와 `guard status`/`guard preflight`에만 적용하며, 일반 CLI·credential launcher의 env-only 계약은 유지한다. 좌표 env가 하나라도 있으면 전체 env만 검증하며 private `control.env`와 섞지 않는다. 좌표 env가 전혀 없을 때만 명시 policy 아래의 안전한 data-only 11개 좌표를 사용한다. 명시 enforce와 policy observe가 충돌하거나 일부 env·unsafe policy이면 fail-closed다.

관찰 모드는 일반 Task/Claim 규칙 위반을 별도 versioned observe journal에 기록하고 permit을 발급하지 않는다. self-approval, 검사할 수 없는 실행 command, 읽을 수 없는 `tool_input`은 계속 차단한다. PreToolUse에서 Guard 자신의 실패(`GUARD_UNAVAILABLE`·`GUARD_PROTOCOL_MISMATCH`, 관찰 기록 쓰기 실패, 다른 Registry writer의 `registry.lock` 경합 `registry_state_lock`)는 self-approval 사전 검사가 clear일 때 관찰 기록에 남기고 허용하며, 기록 자체를 쓸 수 없으면 진단 파일 `guard-hook-diagnostics.v1.jsonl`에 `unrecorded_allow`만 남긴다. PreToolUse 결정이 6,500 ms 안에 끝나지 않으면(permit commit 전) enforce는 `GUARD_DEADLINE_EXCEEDED`로 거부하고 observe는 허용하며 `deadline` 행을 남긴다. core 밖의 실패(runner timeout, core crash)는 계속 차단한다. 첫 유효 hook composition만 기존 store를 보존하며 missing request store와 digest key를 준비하고, 읽기 전용 진단은 상태 파일을 만들지 않는다. `runtime_mode: observe`, `enforced: false`는 배선 및 관찰을 뜻하며 강제 보호 완료가 아니다.

## 결과 해석

- `CHECKOUT_REMOTE_MISMATCH`: checkout의 `origin`이 Repository Record나 `repository register`에 준 `--slug`와 다르거나, `origin`의 fetch 주소와 push 주소가 서로 다른 저장소를 가리킨다. `git remote get-url --all origin`과 `git remote get-url --push --all origin`이 의도한 저장소 하나를 가리키는지, `--repo-path`와 `--slug`가 의도한 값인지 확인한다. 주소를 바꾸기 전에 사용자에게 확인한다. Issue URL의 저장소가 다르면 `ISSUE_REPOSITORY_MISMATCH`가 난다.
- `WORKTREE_MAPPING_AMBIGUOUS` + `removed_checkout_present`: `worktree_ref`의 removed tombstone 경로에 checkout이 다시 생긴 상태다. 해당 ref의 실제 사용 여부를 확인하고 격리·정리한다.
- `WORKTREE_MAPPING_AMBIGUOUS` + `mapping_target_invalid`: `worktree_ref`가 가리키는 path 또는 repository identity가 없거나 안전한 디렉터리가 아니다. 해당 mapping target을 복구한다.
- `WORKTREE_MAPPING_AMBIGUOUS` + `mapping_duplicate`: `worktree_ref`가 takeover 대상과 Task·path·repository/branch 좌표를 중복하거나, mapping 없는 Claim을 force-end할 때 같은 Task의 다른 mapping이 남아 있다. 표시된 중복 mapping을 해소한다.
- `WORKTREE_NOT_MAPPED` + `error.conflicting_claim`: checkout 기준 조회가 이 Claim의 mapping을 찾지 못해 멈췄다. 조회하려던 Task와 다른 Task일 수 있다. 여섯 좌표만 보여주고, 그 Claim의 recovery status를 확인한 뒤 별도 승인을 받아 처리한다.
- `WORKTREE_NOT_MAPPED` + `unmapped_checkout_present`: mapping은 없지만 Claim의 `worktree_ref` 자리에 디렉터리가 남아 force-end를 거부했다. 삭제하지 말고 그 디렉터리의 미커밋 변경과 commit부터 확인한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_checkout_present`: 정확한 repair 대상 checkout이 아직 존재한다. 삭제나 강제 전환 없이 해당 checkout의 작업 상태를 먼저 확인한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_checkout_unsafe`: 정확한 repair 대상 경로가 symlink 등 안전하지 않은 형태다. 경로의 실제 형태를 확인하고 자동 repair를 중단한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_lifecycle_uncertain`: mapping이 create/remove 중간 상태다. 해당 lifecycle 복구 절차를 먼저 수행한다.
- `WORKTREE_MAPPING_REPAIR_UNSAFE` + `repair_state_changed`: 검사와 CAS 사이 mapping bytes가 바뀌었다. 새 상태를 다시 진단하고 이전 요청을 재사용하지 않는다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `scope_unsupported`: merge/root/empty/복잡한 DAG, 32 commit 초과, symlink/gitlink/특수 객체처럼 v1 범위 밖이다. 자동 완화하지 않는다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `patch_mismatch`: 전체 commit 대응 또는 exact old/new tuple이 다르다. patch-id나 일부 일치로 우회하지 않는다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `integration_untrusted`: source ref/remote default branch 또는 integration ancestor·순서를 신뢰할 수 없다. trusted source checkout을 복구한다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `backup_invalid`: manifest/full bundle/ignored artifact의 owner·mode·hash·bytes·inode·inventory·복원 검증이 실패했다. worktree와 branch를 유지하고 backup을 다시 만든다.
- `WORKTREE_EQUIVALENCE_UNSAFE` + `snapshot_changed`: Registry/history/mapping/ref/HEAD/worktree/inventory가 frozen proof 또는 최종 fence에서 바뀌었다. 기존 proof를 재사용하지 않고 새 discovery부터 다시 시작한다.
- `LOCK_CONTENDED` + `registry_state_lock`이면 같은 호스트의 Registry writer가 최대 30초 대기 뒤에도 실행 중인 것이다. optional `lock_holder`의 `command`, `acquired_at`, `elapsed_ms`, `pid_state`만 보고하며 `registry.lock`을 삭제하거나 holder를 자동 종료하지 않는다.
- board 명령이 배포 복구 guard 때문에 멈추면 guard는 그대로 보존된다. guard를 지우거나 board state를 reset하지 말고 `skills/claude/board.md`의 배포 복구 guard·손상 복구 절차를 따른다.
  - `BOARD_RECOVERY_REQUIRED` + `recovery_guard_active`: guard가 걸린 board라 일반 진입·update·unregister·reset이 멈췄다. + `recovery_guard_state_unproven`: 손상 state에서 guard 부재를 증명하지 못해 reset이 멈췄다. + `recovery_requires_exclusive`: proof를 낸 recovery 진입(`with`·acquire)이 exclusive 모드가 아니다.
  - `RECOVERY_PROOF_MISMATCH` + `recovery_proof_mismatch`: proof가 guard의 board·transaction·manifest·generation·token과 다르다.
  - `HOLDER_MISMATCH` + `recovery_holder_session_mismatch`, `recovery_holder_not_exclusive`, `recovery_holder_untracked`, `recovery_holder_not_live`: arm·clear를 부른 holder가 같은 session의 live exclusive holder가 아니다.
- Guard hook 판정의 `GUARD_UNAVAILABLE` + `registry_state_lock`이면 다른 Registry writer(control 명령이나 다른 Guard 평가)가 `registry.lock`을 Guard 대기 5초보다 오래 쥔 것이다. enforce 모드는 거부하고 observe 모드는 관찰 기록에 남긴 뒤 허용한다. observe 모드는 잠금 없이 먼저 읽고, 결과가 `GUARD_UNAVAILABLE`이나 `GUARD_RESOURCE_AUTHORITY_UNAVAILABLE`이면 잠금을 얻어 다시 읽는다. 이 결과는 그 두 번째 읽기가 잠금을 얻지 못했다는 뜻이며, 첫 읽기의 원인은 기록에 남지 않는다. 기록이 바뀌는 중이었을 수도 있고 등록되지 않은 보드처럼 원인이 그대로일 수도 있다. `registry.lock`을 삭제하거나 holder를 종료하거나 Guard 상태를 reset하지 말고, writer가 끝난 뒤 원래 동작을 다시 실행한다.
- Guard hook 판정의 `GUARD_DEADLINE_EXCEEDED`는 core의 PreToolUse 결정이 6,500 ms 안에 끝나지 않아 enforce가 거부한 것이다(observe는 허용하고 진단 파일에 `deadline` 행을 남긴다). 저장되는 값이 아니라 hook stdout에만 나온다. 느려진 원인(Registry·git·잠금 대기)을 확인하고 Guard 상태를 reset하지 말며, 원인이 풀린 뒤 원래 동작을 다시 실행한다.
- Guard request 전이에서 `LOCK_CONTENDED` + `guard_state_lock`이면 별도 `guard-requests.lock`을 다른 승인·소모·완료 전이가 사용 중인 것이다. Guard state를 reset·삭제하거나 Registry lock 문제로 해석하지 말고, 진행 중인 전이가 끝난 뒤 원래 동작을 다시 평가한다.
- exit `0` + `journal_warning.code=JOURNAL_WRITE_FAILED`: lifecycle은 이미 성공했다. 재시도하지 말고 measurement gap만 보고한다.
- exit `4`: Claim conflict/mismatch/not found. 자동 takeover 금지.
- exit `75`: Registry dirty/diverged 또는 lock contention/acquisition timeout. stop; 자동 retry/rebase/force 금지. Lock helper spawn/setup/acquire 실패는 일반 command `1`, preflight NO-GO `78`이다.
- resolver `task start`/`task finish`가 `REGISTRY_MOVED_DURING_READ`를 반환하면 자동 재실행 없이 멈추고 보고한다. 수동 재실행 안내는 `status`, `handoff`, `assert-owner`, `recover --action status` 읽기 전용 명령에만 제한한다. 읽기 전용 명령에서 반복되면 쓰기가 계속 들어오는 것이니 한가한 시점에 다시 본다.
- `error.reason`은 같은 code 안에서 조치가 갈리는 축이다. 자동 overwrite나 finish 재실행을 하지 않는다.
- `SENSITIVE_DATA_REJECTED`는 content flag·outcome·validation·Handoff 필드에 현재 환경의 보호된 secret 값, 명령의 operational path와 같은 보호 경로, 또는 그 밖의 절대 경로가 포함됐다는 뜻이다. `/tmp/x.log`, `/dev/null`, `/usr/bin/git`, `~/.claude/a`, `file://` 주소, Windows 절대 경로가 모두 걸리므로, 내기 전에 저장소 상대 경로나 말로 된 설명으로 바꾼다. `docs/a.md`, `src/*.ts`, `https://github.com/a/b`, `/jhw:save`는 걸리지 않는다. `/`로 시작하는 명령 이름은 콜론이 있을 때만 걸리지 않으므로 `/resume`은 걸린다. 상대 경로나 주소라도 `/` 바로 앞이 `*`·`=`·`#`·`}` 같은 기호이면 걸린다(`skills/*/SKILL.md`, `https://github.com/a?next=/b`). 긴 hex 식별자나 셸 문법을 일반 거부 규칙으로 추측하지 않는다.
- `SENSITIVE_DATA_REJECTED` + `field_outcome`·`field_source_task_revision`·`field_progress`·`field_failures`·`field_next_step`·`field_related_adr_and_evidence`·`field_validation_<순번>`·`field_integration_validation_<순번>`: `task finish`나 `completion-ready`에서 처음 걸린 필드다. 순번은 빈 값을 빼고 그 flag를 적은 순서로 1부터 센다. 기록을 바꾸기 전에 거부했으므로, 그 필드를 고친 뒤 같은 명령을 다시 실행하는 것은 자동 재시도·재실행 금지의 예외다. 다른 필드는 아직 확인되지 않았을 수 있으니 함께 살핀다. 걸린 값은 오류에 나오지 않는다. reason이 없으면 입력별로 확인하고, 원인을 특정할 수 없으면 bounded 오류로 보고한다.
- completion-ready의 각 `--integration-validation`과 finish의 각 `--validation`은 별도로 UTF-8 512 bytes 이하이어야 한다. 초과는 sensitive-data 판정이 아니라 completion/finish schema 오류다.
- `HANDOFF_RETRY_CONFLICT` + `git_identity_changed`·`dirty_delta_changed`: worktree가 커밋된 Handoff 증거(branch·head_sha·ahead·behind·dirty delta)에서 움직인 것이다. **커밋된 Handoff가 정본**이므로 새 commit·파일 변경은 되돌린 뒤 커밋된 같은 필드로 사용자가 승인한 새 요청에서 재시도한다. 작업을 유지하려 하거나 upstream 이동 때문에 되돌릴 수 없으면 completed/abandoned release 후 새 Claim에서 이어가며 handoff retry로 우회하지 않는다.
- `HANDOFF_RETRY_CONFLICT` + `legacy_dirty_evidence_ambiguous`: 구 포맷 증거이므로 기존 것을 overwrite하지 않고 새 Handoff를 생성한다.
- `HANDOFF_RETRY_CONFLICT` + `handoff_metadata_mismatch`·`retry_fields_changed`: 요청이 커밋본과 다르므로 커밋된 필드·좌표 그대로 사용자가 승인한 새 요청에서 재시도한다.
- `HANDOFF_RETRY_CONFLICT` + git-state 파스 계열 `invalid_git_state_line`·`duplicate_git_state_key`·`unexpected_git_state_key`·`missing_git_state_key`·`invalid_git_state_count`·`missing_git_identity`·`invalid_dirty_digest`: 커밋된 Handoff Git-state 증거 자체 손상이므로 멈추고 손상된 정본을 별도로 복구·수정한다.
- `WORKTREE_DIRTY` + `handoff_copy_not_plain_file`: 로컬 `.ai/handoff.md`가 regular file인지 확인할 수 없다. 작업본을 보존하고 사본 상태를 확인한다.
- `WORKTREE_DIRTY` + `handoff_copy_mismatch`: 로컬 사본이 Registry Handoff와 다르다. 사본을 보존하고 달라진 내용을 확인한다.
- `handoff_residue`는 보관 전 파일 유형 확인에서 차단됐음을 나타낸다. discovery의 `cleanup.dirty_files`는 확인된 상대 경로를 최대 16개 표시한다. 같은 사유의 `WORKTREE_DIRTY`가 나오면 작업본을 보존하고 해당 파일을 확인한다.
- `worktree_head_changed`는 현재 HEAD와 released 기록이 다를 때 표시한다. 두 HEAD와 통합 상태를 확인한다.
- `worktree_dirty`는 추적·미추적 변경이 차단했음을 나타낸다. 작업본의 Git 상태를 확인한다.
- `mapping_changed`는 discovery가 mapping 변경을 감지했음을 나타낸다. 읽기 전용 discovery로 현재 상태를 확인한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `legacy_cleanup_pending`은 이전 일반 제거 절차가 대기 중인 상태다. 읽기 전용으로 mapping과 작업본을 확인하고 보관 전환 판단을 보류한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `released_status`: released Claim 상태가 요청한 정리 방식을 허용하지 않는다. 닫힌 formal Issue의 최신 `handoff`와 `force-ended`는 위 보관 정리 절차를 따른다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_issue_open`: GitHub Issue가 열려 있다. 이동 전 재개라면 같은 live checkout을 증명해 대기 상태를 해제한다. 이동 후라면 정확한 보관본과 Git 등록을 확인해 남은 상태 기록을 완료한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_issue_unverified`: live Issue의 상태 검증 경로가 없다. 설치된 control 연결을 확인한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_archive_registration`: 보관 이동의 Git 등록을 확인할 수 없다. 두 경로와 Git 등록을 읽기 전용으로 조사하고 보관본을 유지한다. `git worktree repair`가 같은 저장소의 다른 작업본에도 영향을 줄 수 있으므로 등록 복구는 별도 승인으로 진행한다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_git_operation`: 작업본에서 rebase, bisect 등 Git 작업이 진행 중이다. 해당 작업의 상태를 확인한 뒤 정리를 다시 승인받는다.
- `WORKTREE_CLEANUP_NOT_ALLOWED` + `handoff_not_latest`·`snapshot_changed`: released Claim이 최신이 아니거나 검증 중 Registry·mapping·Git 상태가 바뀌었다. 읽기 전용 discovery로 현재 상태를 확인한다.
- `WORKTREE_UNPUSHED` + `integration_untrusted`: 정리할 작업본의 HEAD가 source checkout의 attached branch에 통합됐는지 확인한다.
- `INVALID_WORKTREE_INSPECTION` + `duplicate_dirty_files`: inspection이 중복 dirty entry를 반환한 상태다. 멈추고 읽기 전용 status를 재실행하며, 반복되면 Git status 자체를 조사한다.
- reason은 journal에도 `error_reason`으로 남아 사후 감사에서 같은 축을 쓴다.
- `COMMAND_FAILED`의 optional `error.detail`은 실패한 자식 process의 redacted `command`, nullable `exit_code`, optional 최대 512 UTF-8 bytes의 `stderr_head`만 담는다. 같은 값은 journal의 `error_detail`에 남는다. 이 필드로 실패 경계를 식별하되 `stderr_head`를 전체 stderr로 간주하지 않고, detail이 없으면 자식 명령을 추측하지 않는다.
- 다른 nonzero: stable `error.code`만 보고하고 secret/raw path를 출력하지 않는다.
