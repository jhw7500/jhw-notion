---
description: "Change Evidence Contract v1에 맞는 Git commit 작성 · 직접 커밋과 PR 작업 공용"
argument-hint: "[변경 대상] [Issue 또는 PR URL]"
---

# /jhw:commit — 변경 증거가 담긴 커밋

직접 커밋과 PR용 커밋에 같은 메시지 구조를 사용한다. 정본은
[Change Evidence Contract v1](https://github.com/jhw7500/automation/blob/0d97a63891ba4473a3a189eae643f8059b76eb56/docs/change-evidence-contract-v1.md)이고,
이 스킬은 `v1`과 validator 구현 좌표 `0d97a63891ba4473a3a189eae643f8059b76eb56`을 고정한다.
Claude Code, Gemini CLI, OpenCode는 이 파일을 공유하고 Codex는 생성된 `jhw-commit`에서
이 파일을 참조한다. 모델마다 별도 계약을 만들지 않는다.

## 작성 순서

1. `git status --short`, staged diff, 관련 Issue·PR을 읽고 커밋에 포함할 파일을 확정한다.
   사용자가 커밋을 요청한 범위만 stage한다. 다른 사람의 변경이나 비밀 파일을 함께 넣지 않는다.
2. 변경 이유와 실제 결과를 확인한다. 검증은 **실제로 실행하고 출력을 읽은** 명령·결과만 기록한다.
   수치는 그 수를 만든 명령의 출력 줄에서 옮기고, 로그를 센 값은 사용한 명령과 패턴을 함께 적는다.
   패턴이 설명에 사용한 단어보다 좁으면 실제 패턴을 인용하고 수치 차이를 기록한다. 실행하지 않았다면
   `Validation` 전체를 `Not run: <구체적 사유>`로 쓴다. 실행한 일부만 적고 나머지를 수행한 것처럼
   암시하지 않는다.
3. Tribunal 같은 시간 제한 심사가 있으면 각 Validation 명령이 그 제한 안에 재현되는지 확인한다.
   제한을 넘는 검증은 PR 본문에 기록한다. 다른 검증자가 실행할 여러 단계 명령은 재현 가능한 저장소
   상대 경로의 스크립트로 만들고, 그 파일을 실제로 실행한 출력과 같은 경로를 Validation에 기록한다.
4. 확인된 Issue 또는 PR 번호/URL을 `References`에 넣는다. 직접 커밋은 Issue 참조만으로
   충분하며 PR을 새로 만들거나 존재하지 않는 PR 번호를 추측하지 않는다. PR용 커밋에서
   PR이 아직 생성되지 않았다면 Issue를 참조한다. 어느 쪽도 확인되지 않으면 유효한 `v1`
   커밋을 만들 수 없으므로 참조를 먼저 확인한다. 가능하면 전체 GitHub URL을 사용한다.
5. 결과 중심 제목을 72자 이내로 작성하고 빈 줄 뒤에 아래 필드를 정확한 순서로 채운다.
   추가 heading, 빈 필드, `TBD`·`미정` 같은 placeholder는 쓰지 않는다. `Changes`와
   검증을 수행한 `Validation`에는 실제 최상위 Markdown 목록 항목을 쓴다.
6. 커밋 전 메시지와 staged diff를 다시 읽고, 완성한 메시지를 아래 「메시지 검사」의 명령으로
   검사한다. 실패하면 수정한다.
   저장소에 commitlint 설정(`commitlint.config.*`, `.commitlintrc*`)이나
   Commitlint workflow가 있으면 그 한도로도 메시지의 모든 줄을
   검사한다(`config-conventional`의 `body-max-line-length`는 100자). 줄을 나눴다면
   `v1` 검증을 다시 실행한다.

## 언어

제목의 결과문(`type(scope): ` 뒤)과 필드 내용은 한국어로 쓴다. `type`·`scope`·필드 제목·트레일러·명령·경로·식별자·오류 코드와 도구가 읽는 고정 문구(`Not run:`, `Closes #N` 같은 닫기 키워드, `review-fix round N`)는 원문 그대로 둔다. origin이 `github.com/jhw7500/*`인 저장소에서는 저장소와 작성 도구(Claude Code·Codex 등)에 관계없이 같고, 그 밖의 저장소에서는 그 저장소의 언어 관례를 따른다. jhw7500 아래의 fork로 외부 upstream 저장소에 기여하는 커밋은 origin과 관계없이 그 upstream 저장소의 언어 관례를 따른다.

예:

```text
fix(deploy): 일시적 프로세스가 검증된 배포를 막지 않게 한다

 ### Contract version
v1

 ### Why
검증 직후 한 번만 읽은 inventory 샘플이 호스트 PID 변동에 걸려
정상 배포가 recovery_blocked로 끝났다.

 ### Changes
- `reacquire()`가 샘플 창 안에서 다시 읽는다.

 ### Validation
- `node --test scripts/test-runtime-deploy.mjs`: 통과.

 ### References
- https://github.com/jhw7500/jhw-notion/issues/206
```

## 메시지 형식

아래 `<...>`는 작성 지시 자리이며 그대로 제출하지 않는다. 필드 heading의 맨 앞 ASCII
공백 **한 칸**은 Git의 기본 edited-message cleanup이 `#`로 시작하는 행을 지우지 않게 하는
정본 템플릿의 형식이다. 완성본에도 유지한다.

<!-- change-evidence-commit-template:begin -->
```text
<type(scope): 72자 이내의 결과 중심 제목>

 ### Contract version
v1

 ### Why
<확인한 작업 이유>

 ### Changes
- <실제로 반영한 주요 변경>

 ### Validation
- <실제로 실행한 명령과 관측 결과>

 ### References
- <확인된 Issue 또는 PR URL>
```
<!-- change-evidence-commit-template:end -->

`Validation`이 `Not run: <구체적 사유>`일 때는 그 필드의 목록을 없애고 한 줄만 쓴다.
`Unknown:`과 `Not applicable:`는 commit 필드에서 허용되지 않는다. 근거 없는 명령,
결과, 영향 또는 tracker 관계를 채우지 않는다.

## 메시지 검사

`message_file`에 메시지 파일 경로를 넣고 그대로 실행한다. 고정한 커밋의 validator를 임시 폴더에 받아
검사하고 그 폴더를 지운다. `PASS`와 종료 코드 0이면 통과다. `gh`가 파일을 받지 못해도 0이 아닌 코드로
끝나며, 이때는 검사하지 못한 것이므로 통과로 적지 않는다.

<!-- commit-validator:begin -->
```bash
(
  validator_dir="$(mktemp -d)" || exit 1
  trap 'rm -rf -- "$validator_dir"' EXIT
  gh api -H 'Accept: application/vnd.github.raw+json' \
    'repos/jhw7500/automation/contents/scripts/validate_change_evidence.py?ref=0d97a63891ba4473a3a189eae643f8059b76eb56' \
    >"$validator_dir/validate_change_evidence.py" || exit 1
  python3 -I "$validator_dir/validate_change_evidence.py" --kind commit --path "$message_file" --expected-version v1
)
```
<!-- commit-validator:end -->

## 실행 경계

- 커밋 메시지는 개인 임시 파일에 실제 줄바꿈으로 기록하고 `git commit --cleanup=verbatim
  --file <파일>`로 전달한다. 커밋 뒤에는 `git cat-file commit HEAD`에서 메시지 본문을 추출해
  위 검사를 다시 실행한 다음 임시 파일을 제거한다. `git log -1 --format=%B`의 끝 줄바꿈을
  메시지 파일과 직접 비교해 동일성을 판정하지 않는다. 성공·실패 어느 경우든 임시 파일을 제거한다. 메시지를 단일
  `-m` 제목만으로 축약하지 않는다.
- 직접 커밋은 위 `References`에 Issue를 기록한 뒤 종료할 수 있다. `/jhw:pr`는 같은
  변경 증거로 PR을 만들되, PR의 `Related issue`에 실제 Issue를 연결한다.
- stash를 복원하는 동안 기준 branch가 릴리스 커밋을 넘어 이동했다면 `CHANGELOG`와 순서가 있는
  목록의 추가 항목이 현재 `Unreleased` 절에 들어갔는지 확인한다.
- 과거 비정형 커밋은 새 필드를 추측해 `v1`로 표시하지 않는다. 후속 보고서에서 쓰면
  원래 출처를 표시한다.
