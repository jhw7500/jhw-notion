---
description: "/jhw:pr 안내 — 리뷰어 수동 호출과 라운드 예산"
user-invocable: false
disable-model-invocation: true
---

# /jhw:pr 안내 — 리뷰어 수동 호출과 라운드 예산

**수동 호출 문법 (스킬 없이 부를 때 / 스킬이 실패했을 때).** PR 코멘트 멘션으로 각 리뷰어를
직접 깨울 수 있다. 트리거 문자열과 **위치 조건**은 상류 워크플로우가 정하며, 아래는
`jhw7500/automation@v1.76`(`444a734`) 기준이다(v1.62 대비 `opencode.yml`은 바이트 단위로 동일하고,
`claude.yml`·`gemini-dispatch.yml`은 바뀌었지만 아래 트리거·위치 조건 줄은 그대로임을 확인). automation 을 올릴 때는 이 세 파일이
바뀌었는지 함께 확인한다 — 이 표는 상류 동작의 특정 시점 스냅샷이다.

| 리뷰어 | 트리거 | 위치 조건 | 판정 위치 |
|---|---|---|---|
| Claude | `@claude review` | — | `claude.yml` (`issue_comment`) |
| OpenCode | `/oc` 또는 `/opencode` | 코멘트 **맨 앞**, 또는 **바로 앞이 공백** | `opencode.yml` job `if:` — `startsWith(body,'/oc') \|\| contains(body,' /oc')` |
| Gemini | `@gemini-cli /review` | 코멘트 **맨 앞** | `gemini-dispatch.yml` — `request.startsWith("@gemini-cli /review")` |

위 표의 세 워크플로우 리뷰어는 모두 작성자가 `OWNER`/`MEMBER`/`COLLABORATOR`여야 한다.

**Codex는 설치된 GitHub App이라 위 표(상류 워크플로우) 밖에 있다.** 트리거는 PR 코멘트 `@codex review`이며,
이 스킬도 같은 문자열로 Codex를 요청한다(`jhw_pr_request_app_review`). 응답 신호와 CLEAN 판정은 `pr-review-verdict.md`의
리뷰어 레지스트리의 Codex 행을 따른다. 위치 조건과 작성자 권한 조건은 측정하지 않았으므로, 수동으로 부를 때는
`@codex review`를 다른 멘션과 섞지 않고 별도 코멘트에 단독으로 쓴다. 보안 전용 트리거는 `@codex security review`다.
Codex 요약 코멘트(jhw-notion PR #174, max9296 PR #98·#99)의 안내로만 확인됐고 시험하지 않았다. 같은 요약에 따르면
멘션 없이도 PR을 리뷰용으로 열 때와 draft를 ready로 바꿀 때 Codex 리뷰가 자동으로 시작된다. 이 자동 트리거는
저장소별 Codex 설정을 따르므로, 다른 저장소에서는 그 PR의 Codex 요약 코멘트로 확인한다.

함정 셋:

- **한 코멘트에 여러 멘션을 몰아 쓰면 첫 줄의 리뷰어만 반응한다.** OpenCode 조건은 `/oc` 앞의
  **공백**을 요구하는데 줄바꿈은 공백이 아니라서, 둘째 줄 이후의 `/oc`는 매치되지 않는다.
  리뷰어마다 **별도 코멘트**로, 트리거를 맨 앞에 두고 올린다.
- **managed Gemini 디스패처는 `@gemini-cli` 접두만 인식한다.** `@gemini`와
  `@gemini-code-assist`는 둘 다 `command = 'noop'`이며 Code Assist App의 정식 호출도 아니다.
  App의 `/gemini review`는 별도 `gemini-code-assist` 정책을 따르며 현재 비활성이다.
- **댓글 하나가 워크플로 여러 개를 깨운다.** `claude.yml`과 `gemini-dispatch.yml`이 모두 있는 저장소에서는 같은 댓글에
  둘 다 반응하고 실행 제목(`jhw-review-comment-<comment_id>`)도 같다. 부르지 않은 쪽도 `success`나 `cancelled`로 끝나므로
  run은 제목이나 목록의 첫 줄이 아니라 `path`의 워크플로 파일로 고른다. 멘션으로 받은 답은 읽어서 참고하고
  머지 게이트의 판정으로 쓰지 않는다. 게이트는 `pr-review-verdict.md`의 「워크플로우 이름·event 필터」의 리뷰 워크플로우만 본다.

**라운드가 소진되면 `review-budget-override` 라벨이 필요하다.** 관리 리뷰어는 PR당 자동 라운드 상한
(automation `v1.60`부터 `vars.REVIEW_MAX_ROUNDS`, 미설정 시 5)을 소진하면 더 실행되지 않는다. 한 번의
bounded override는 그 저장소에 `review-budget-override` 라벨을 붙이고 해당 워크플로를 `workflow_dispatch`
+ `force_review=true`로 실행해야 얻는다 — 라벨 없이 `force_review`만 쓰면 **첫 리뷰여도**
budget이 `round_budget_exhausted`로 거부하고 run은 `force-review was not authorized by the bounded review budget`으로
실패한다. `force_review`가 false인 dispatch는 caller job이 skip되므로 대안이 아니다. 그래서 이 스킬은 dispatch를
보내지 않는다. 이미 ready인 같은 head는 `review:request` labeled 이벤트(automation `v1.64`+ caller)로 리뷰를 시작하고,
이미 성공 리뷰가 있는 head는 automation이 모델 호출 없이 `authenticated_reuse`로 그 결과를 다시 게시한다. 성공 리뷰 없이
호출만 소모된 head는 `duplicate_head`로 거부되어 새 코멘트가 없으므로 FAILED로 판정되고, 그 head의 재리뷰에는 override가 필요하다.
caller가 `labeled`를 구독하지 않으면(automation `v1.64` 미만) preflight가 그 workflow를 `workflow_event_contract_unsupported`로 제외한다. 이 스킬은 `review:request`와
`review:skip`만 생성하므로 override 라벨은 저장소에 없을 수 있다(fleet 표준: `review-budget-override`,
color `D93F0B`, "Authorize one bounded reviewer override round").
