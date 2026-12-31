---
description: "/jhw:pr 안내 — 리뷰 신호 수집과 리뷰어별 판정"
user-invocable: false
disable-model-invocation: true
---

# /jhw:pr 안내 — 리뷰 신호 수집과 리뷰어별 판정

## 리뷰어 레지스트리 (이 리포 기준 — `--reviewers`로 부분집합 지정 가능)

`.github/workflow-config.yml`의 `auto: true` 워크플로우 + 저장소에 설치된 GitHub App을 대상으로 한다.
(Codex는 **설치된 GitHub App**이라 `workflow-config.yml`엔 없다. Gemini Code Assist App 경로는
Enterprise 재활성화를 위해 보존하지만 아래 명시적 정책이 기본적으로 차단한다. Claude/Gemini 리뷰 행만 워크플로우다.)
**봇 신원은 리포마다 다를 수 있으므로** 아래 표는 **이 리포 기준 예시**이며, 실제 대상은 실행 시 **동적 감지가 우선**이다(이 파일 끝의 "봇 신원 보정" 참조).

| 리뷰어 | 신원(이 리포) | 응답 신호 | CLEAN 판정 |
|---|---|---|---|
| Codex (앱) | `chatgpt-codex-connector[bot]` | 리뷰/diff코멘트 **또는 PR·요청 댓글 👍 리액션** | 👍 리액션만 있고 actionable 코멘트 없음 |
| Gemini Code Assist (앱, 기본 비활성) | `gemini-code-assist[bot]` | 명시적 enable 뒤 `eyes`👀 ack → `COMMENTED` 리뷰 + inline | 명시적으로 계획된 경우 inline 지적 없음(요약만) |
| Claude 리뷰 (워크플로우) | 봇 **스티키 코멘트**(v3 마커 `<!-- automation:claude-code-review:v3 -->`) + `Claude Code Review` run | run 완료 + 유효한 schema-3 state가 현재 run/head 성공을 증명 | 아래 품질 스키마별 판정에서 열린 블로킹 지적 0건 |
| Gemini 리뷰 (워크플로우) | 봇 **스티키 코멘트**(v3 마커 `<!-- automation:gemini-auto-review:v3 -->`) + `Gemini Auto PR Review` run | run 완료 + 유효한 schema-3 state가 현재 run/head 성공을 증명 | 활성 canonical `[CRITICAL]`/`[HIGH]` 0건 |
| OpenCode 리뷰 (워크플로우, 리포에 활성화된 경우) | 봇 **스티키 코멘트**(automation v1.83: `## OpenCode Review (latest)` + v2 마커 `<!-- automation:opencode-auto-review:v2 -->`) + `OpenCode Auto PR Review` run | run 완료 + 유효한 schema-2 state가 현재 run/head 성공을 증명 | `[CRITICAL]`/`[HIGH]` 0건 |

**스티키 코멘트 체계 (automation v1.46+)** — Claude/Gemini 리뷰 워크플로우는 라운드마다 코멘트를 쌓지 않고 마커 달린 **코멘트 하나를 제자리 갱신**한다. 작성자 로그인은 리포 인증 모드에 따라 `github-actions[bot]` 또는 App 봇으로 달라지므로, 식별은 **정확한 reviewer 마커 + `user.type == "Bot"`**으로 한다. v3 코멘트의 첫 세 줄은 header, reviewer별 v3 마커, `<!-- automation-state:{...} -->`이며 숨은 JSON state가 권위다. 표시용 `Status`/`Run`/`Reviewed`/`Validation`은 state와 일치하는지 확인하지만 그것만으로 성공을 만들지 않는다.

- v3 state는 `schema == 3`, reviewer/PR 일치, 양의 `run_id`/`run_attempt`, 현재 `attempt_head`, 허용된 `attempt_status`/`diff_mode`, 일관된 성공·실패 의미를 모두 만족해야 한다. 대응하는 현재-head Actions run의 ID/attempt도 같아야 한다.
- 같은 reviewer의 historical v3 코멘트는 남아 있을 수 있다. 현재 head에서 가장 최근에 시작된 해당 workflow run을 먼저 고른 뒤 그 `run_id`/`run_attempt`와 일치하는 state만 선택하며, 일치 후보가 정확히 하나가 아니면 ambiguous FAILED다. 과거 head/run state의 개수만으로 실패시키지 않는다.
- Codex review가 `DISMISSED`이면 응답 사실은 유지하되 그 review 본문과 같은 `pull_request_review_id`에 연결된 inline 지적은 열린 블로커에서 제외한다. 다른 active review나 연결되지 않은 inline 지적은 그대로 판정한다.
- 성공 게시에는 `attempt_status == "success"`와 `successful_head == attempt_head == 현재 SHA`가 필요하다. 재사용된 리뷰도 원래 본문의 `quality_schema`를 따른다. 아래 두 형식 중 해당 리뷰어에 유효한 형식을 확인할 수 없으면 FAILED다.
  - `quality_schema == 1`(Claude/Gemini 구조화 리뷰): `accepted_count`, `filtered_count`, `normalized_count`는 비음수 정수이고 `filtered_max_severity`는 허용된 값이어야 한다.
  - `quality_schema == 2`(Claude 자유 형식 리뷰): `accepted_count`, `filtered_count`, `normalized_count`, `filtered_max_severity`가 모두 명시적으로 `null`이어야 한다. 성공 게시를 확인한 뒤 인증된 스티키 코멘트의 리뷰 본문 전체를 읽어 판정한다. [고정 automation 계약 b475dd3, contracts.md 997–1011행](https://github.com/jhw7500/automation/blob/b475dd382347f35a3f7a4ffb1a84e75de74e2561/docs/workflows/contracts.md#L997-L1011)
- 현재-head state가 `attempt_status == "failure"`이면 이전 `successful_head`와 canonical 본문이 보존돼 있어도 이번 라운드는 FAILED다. 보존 본문을 현재 리뷰 판정에 재사용하지 않는다.
- 구조화 리뷰의 `filtered_count`와 `normalized_count`는 반드시 보고할 품질 경고다. `filtered_max_severity`가 HIGH/CRITICAL이어도 거부된 후보의 주장일 뿐이므로 단독으로 FEEDBACK을 만들지 않는다.
- v3 마커가 하나라도 있으면 invalid/ambiguous v3를 legacy v2로 downgrade하지 않는다. v3 마커가 전혀 없는 v1.42~v1.45 소비자에서만 기존 `<!-- automation:claude-code-review -->`/`<!-- automation:gemini-auto-review -->`와 표시 메타를 호환 경로로 사용한다.

**단축 이름 매핑** (`--reviewers`용): `codex`→`chatgpt-codex-connector[bot]`, `gemini-code-assist`→`gemini-code-assist[bot]`, `claude`→`Claude Code Review`(워크플로우), `gemini`→`Gemini Auto PR Review`(managed Gemini CLI 워크플로우), `opencode`→`OpenCode Auto PR Review`(워크플로우). 기존 `gemini-assist` 입력은 `gemini-code-assist`로 정규화한다. `gemini`는 App 별칭이 아니다.

**Gemini Code Assist 정책:** `.gemini/config.yaml`에 `code_review.disable: false`와
`pull_request_opened.code_review: false`가 모두 명시된 경우에만 Enterprise 수동 App 후보가 된다.
파일·키가 없거나, 값이 모호·중복·잘못되었거나, `disable: true`이면 `policy_disabled`로 fail-closed한다.
명시적 enable 뒤에도 동일 저장소의 정상 canary가 추가로 필요하다. 이 정책은 `gemini` managed workflow,
`@gemini-cli /review`, `GEMINI_API_KEY` 경로에 적용되지 않는다.

## 리뷰 라운드 모니터링 구현 (gh + bash)

매 폴링마다 신호를 수집한다:

```bash
REPO_NWO="$(gh repo view --json nameWithOwner -q .nameWithOwner)"   # Owner/Repo (nameWithOwner)
PR="${1}"   # PR 번호
BR="$(git rev-parse --abbrev-ref HEAD)"; SHA="$(git rev-parse HEAD)"   # 푸시(생성·재푸시)마다 SHA 재계산 필수

collect() {   # CLEAN/FEEDBACK 분류엔 본문이 필요하므로 reviews/comments는 body 전체를 base64로 수집한다.
  local app_actor_filter=''
  if ! jhw_pr_gemini_code_assist_enabled ||
    ! grep -Fqx -- gemini-code-assist <<<"${ROUND_EXPECTED_REVIEWERS:-}"; then
    app_actor_filter=' | select(.user.login != "gemini-code-assist[bot]" and .user.login != "gemini-code-assist")'
  fi
  echo "## reviews";   gh api "repos/$REPO_NWO/pulls/$PR/reviews?per_page=100" --paginate --jq ".[]${app_actor_filter} | [.user.login, .state, .commit_id, .submitted_at, ((.body // \"\") | @base64)] | @tsv" 2>/dev/null || return 1
  echo "## pcomments"; gh api "repos/$REPO_NWO/pulls/$PR/comments?per_page=100" --paginate --jq ".[]${app_actor_filter} | [.user.login, .commit_id, (.original_commit_id // .commit_id), .created_at, ((.body // \"\") | @base64)] | @tsv" 2>/dev/null || return 1
  echo "## icomments"; gh api "repos/$REPO_NWO/issues/$PR/comments?per_page=100" --paginate --jq ".[]${app_actor_filter} | [.id, .user.login, .created_at, ((.body // \"\") | @base64)] | @tsv" 2>/dev/null || return 1
  # v3 state와 canonical 활성 섹션은 요약으로 판정할 수 없다. 해당 봇 코멘트는
  # JSON 문자열 이스케이프를 보존한 전체 객체로 별도 수집한다. App body도 terminal 판정까지
  # base64 원문을 유지하고, 사람이 보는 최종 요약을 렌더링할 때만 자른다.
  echo "## workflow_comments"; gh api "repos/$REPO_NWO/issues/$PR/comments?per_page=100" --paginate \
    --jq '.[] | select(.user.login != "gemini-code-assist[bot]" and .user.login != "gemini-code-assist")
        | select((.user.type//"") == "Bot")
        | select((.body//"") | contains("<!-- automation:claude-code-review:v3 -->")
          or contains("<!-- automation:gemini-auto-review:v3 -->")
          or contains("<!-- automation:opencode-auto-review:v2 -->")
          or contains("<!-- automation:claude-code-review -->")
          or contains("<!-- automation:gemini-auto-review -->")
          or contains("<!-- automation:opencode-auto-review -->"))
        | {id, author:.user.login, type:.user.type, created_at, updated_at, body}' 2>/dev/null || return 1
  echo "## reactions"; gh api "repos/$REPO_NWO/issues/$PR/reactions?per_page=100" --paginate --jq ".[]${app_actor_filter} | [.user.login, .content, .created_at] | @tsv" 2>/dev/null || return 1   # +1/heart=긍정, eyes=확인중, -1/confused=부정. created_at로 라운드 스코프.
  if [ -n "${SHIP_CODEX_REQUEST_COMMENT_ID:-}" ]; then
    echo "## codex_request_reactions"; gh api "repos/$REPO_NWO/issues/comments/$SHIP_CODEX_REQUEST_COMMENT_ID/reactions?per_page=100" \
      --paginate --jq ".[]${app_actor_filter} | [.user.login, .content, .created_at] | @tsv" 2>/dev/null || return 1
  fi
  echo "## runs";      gh api "repos/$REPO_NWO/actions/runs?head_sha=$SHA&per_page=100" --paginate \
                         --jq '.workflow_runs[] | [.id, .run_attempt, .name, .head_sha, .created_at, .updated_at, .status, .conclusion, .html_url] | @tsv' 2>/dev/null || return 1
                         # head_sha 스코프(브랜치 삭제 후에도 동작). state의 run_id/run_attempt와 결합한다.
                         # conclusion 미정은 리터럴 "null"=non-terminal.
}
collect
```

폴링 루프(간격·타임아웃 적용). 본 하니스에서 긴 foreground `sleep`이 막히면 짧은 간격으로 반복하거나 `gh run watch`(BG)를 병용한다:

```bash
INTERVAL=60
# 라운드의 ROUND_PUSHED_AT이 기준이라, 이 블록을 새 셸에서 다시 실행해도 제한 시각이 밀리지 않는다.
ROUND_PUSHED_EPOCH="$(ship_timestamp_epoch "$ROUND_PUSHED_AT")" || { echo "invalid ROUND_PUSHED_AT" >&2; return 2 2>/dev/null || exit 2; }
DEADLINE=$(( ROUND_PUSHED_EPOCH + SHIP_TIMEOUT_MIN * 60 ))
# 폴링은 "한 번 collect → 에이전트가 판정"의 반복이다. 긴 foreground sleep이 막히면
# break 하지 말고 **에이전트가 다음 차례에 collect()를 다시 호출**(≈INTERVAL 간격)해 아래 종료 조건까지 반복한다.
SHIP_SIGNAL_FILE=''; SHIP_SIGNAL_DIR=''
ship_signal_file_prepare || return
if ! ship_signal_cleanup_install; then
  ship_signal_cleanup_all >/dev/null 2>&1 || true
  return 1
fi
if ! collect > "$SHIP_SIGNAL_FILE"; then
  ship_signal_cleanup_finish >/dev/null 2>&1 || true
  echo "PR signal collection failed" >&2
  return 1
fi
# 매 호출 1회분인 $SHIP_SIGNAL_FILE을 읽어 reviewer별 terminal을 판정한다. 한 endpoint라도
# 실패하면 partial snapshot을 판정하지 않는다. terminal 보고 또는 다른 return 직전 공통 epilogue에서:
ship_signal_cleanup_finish || return
# 워크플로우 리뷰어는 Bash 도구의 run_in_background:true로 `gh run watch <run-id> --exit-status`를
# 실행해 라이브 대기(완료 시 task-notification). 셸 `&`/nohup이 아니라 하니스가 추적하는 BG.
# 모든 expected 리뷰어가 terminal(CLEAN/FEEDBACK/FAILED/TRIGGER_FAILED/TIMEOUT)이면 종료한다.
# DEADLINE은 워크플로우 리뷰어에만 적용한다. now>=DEADLINE이면 남은 PENDING을 TIMEOUT으로 판정한다.
# App 리뷰어는 요청 시각부터 SHIP_TIMEOUT_MIN분을 기다린다. Codex는 ship_codex_signal_status의 TIMEOUT만 따른다.
# auto-fix 재푸시 후엔 ROUND_HEAD/SHA를 다시 잡고 라운드 트리거 계약부터 재시작한다.
```

### 리뷰어별 terminal 판정 규칙

- **워크플로우 이름·event 필터** — `runs`에서 **리뷰 워크플로우 이름만** 본다: `Claude Code Review`, `Gemini Auto PR Review`, `OpenCode Auto PR Review`(활성화된 리포). 트리거/디스패치(`Claude Code`, `🔀 Gemini Dispatch`, `Gemini Dispatch`)는 무시. 현재 라운드는 `head_sha == ROUND_HEAD`, `event == JHW_PR_WORKFLOW_TRIGGER_EVENT`, `created_at >= ROUND_STARTED_AT`, `run_id > 사전 캡처 floor`를 모두 만족해야 한다. 그래서 같은 초에 수동 `workflow_dispatch` run이 함께 있어도 `pull_request` run만 판정한다. 같은 event 후보는 workflow별 단조 증가 `run_number`가 가장 큰 run을 선택하므로 draft의 skipped opened/synchronize 뒤 ready run이 같은 초에 생겨도 ready run이 이긴다. 서로 다른 run ID가 같은 최대 `run_number`를 주장하면 `TRIGGER_FAILED(ambiguous_current_head_runs)`다. push 완료 시각인 `ROUND_PUSHED_AT`부터 180초 안에 run이 없으면 **TRIGGER_FAILED**이며, 시작된 run이 `completed`(conclusion 채워짐)가 아니면(`queued`/`in_progress`/conclusion=`null`) **non-terminal=PENDING**이다.
- **Codex**: auto-fix 라운드에서는 성공적으로 기록된 현재 head/base OID 요청 댓글의 `created_at` 이후 신호만 본다. 요청 좌표가 없는 review·diff코멘트·PR 루트 reaction은 요청 시각보다 **엄격히 나중**이어야 하고, 정확한 요청 댓글의 reaction만 같은 초를 허용한다. 리뷰는 `commit_id == ROUND_HEAD`, diff코멘트는 `commit_id == original_commit_id == ROUND_HEAD`여야 한다. 따라서 과거 HEAD 리뷰와 새 위치로 재매핑된 inline 코멘트는 무시한다. 현재 라운드의 **열린 블로킹 지적**(`P1`↑ 또는 `--block-on` 임계 이상)이 하나라도 있으면 **FEEDBACK**이며, 더 늦은 `+1`은 이를 해소하지 못한다. 블로커는 review dismissal 또는 새 head로 scope 밖이 된 경우에만 제거된다. `No P1 findings`처럼 명시적으로 부정된 priority/severity 문구는 제거한 뒤 남은 affirmative 라벨만 센다. 현재-head 리뷰/diff코멘트가 quota·connector·환경 생성 실패나 review 불가를 보고하면 블로킹 라벨 유무와 무관하게 **FAILED**다. (a) 그 외 현재-head 리뷰/diff코멘트가 있으나 블로킹이 없으면(`P2`/`P3`·LGTM류) → **CLEAN**, (b) 열린 블로커가 없고 PR 루트에는 요청 시각보다 엄격히 나중인 `chatgpt-codex-connector[bot] +1`, 정확한 요청 댓글에는 요청 시각과 같거나 나중인 `+1` 리액션이 있으면 → **CLEAN**(무지적 신호), (c) `eyes`만 있으면 **PENDING**, (d) 시작된 요청에 terminal 신호가 없으면 20분 후 **TIMEOUT**이다.
- **Gemini Code Assist**: 명시적으로 enable되어 `gemini-code-assist`가 현재 planned reviewer에 들어간 경우에만 `reviews`/inline `pcomments`를 판정한다. 블로킹(`high`/`critical`↑)이 있으면 **FEEDBACK**, 없으면(`medium`/`low`만) → **CLEAN**이고 `eyes` 리액션만이면 아직 PENDING이다. planned set 밖의 App 출력은 무시한다.
- **Claude/Gemini schema-3 공통 판정**: reviewer별로 가장 최근에 시작된 현재-head run을 고르고, 위 state 계약과 그 run의 동일 ID/attempt를 가진 v3 봇 코멘트가 정확히 하나이며 run이 `completed`여야 terminal이다. 다른 head/run의 historical v3 코멘트는 선택 대상이 아니다. state와 표시 메타가 불일치하면 FAILED다. 성공 state는 다음과 같이 판정한다.
  - `quality_schema == 1`: canonical 본문의 `### New findings`와 `### Still open` 아래에서만 정확한 `#### RVW-<12hex> [SEVERITY] title` heading을 센다. `### Resolved`/`### Retracted`, 일반 산문의 bracket 문자열, `filtered_max_severity`는 활성 지적이 아니다. `accepted_count`와 활성 heading 수가 다르면 FAILED다. 활성 지적에 `--block-on` 임계를 적용해 FEEDBACK 또는 CLEAN으로 판정한다.
  - `quality_schema == 2`(Claude): heading과 `accepted_count`를 대조하지 않는다. 리뷰 본문 전체에서 Claude가 실제로 보고한 지적과 영향을 읽는다. 열린 지적이 `--block-on` 임계 이상이면 FEEDBACK, 지적이 없거나 모두 임계 미만이면 CLEAN이다. 본문을 확인할 수 없거나 지적의 심각도가 불명확해 판정할 수 없으면 해당 사유를 사용자에게 보고하고 머지를 보류한다. 성공 state와 null 필드만으로 CLEAN을 부여하지 않는다.
- **Claude 리뷰**: 유효한 현재-head v3 성공은 위 품질 스키마별 판정을 따른다. 유효한 현재-head 실패 state는 FAILED(재실행 후보)이며, Claude는 #200 허용 사유가 없으므로(실행 실패 코드가 포괄 사유 `provider_failure`뿐) 제외하지 않는다. run이 `in_progress`면 PENDING. 워크플로우 파일을 바꾸는 PR에서 claude-code-action의 default-branch 동일성 검증으로 모델이 의도적으로 스킵된 경우도 FAILED다. **SHIP_TIMEOUT_MIN을 초과한 in_progress run**은 무한 대기 말고 TIMEOUT 처리한다.
- **Gemini 리뷰(워크플로우)**: 유효한 현재-head v3 성공은 구조화 리뷰의 canonical 활성 heading 규칙으로 판정한다. provider/quota·지역·출력 계약 실패를 포함한 현재-head 실패 state는 FAILED이며 해당 managed `gemini` run을 재실행해야 한다. 예외는 `pr-review-failures.md`의 Gemini 공급자 실패 분류 helper가 rc 0을 낸 경우뿐이다. Gemini Code Assist App 결과로 대체하지 않는다.
- **Claude/Gemini legacy v2 호환**: v3 마커가 전혀 없을 때만 완료 run + legacy marker + `- Reviewed: 현재 SHA`를 terminal로 인정하고, 기존 bracket 심각도 규칙을 적용한다. 현재-head v2 `Status: failure`/`Last attempt: failure`는 FAILED다.
- **OpenCode 리뷰(활성화된 리포, automation v1.83 스티키)**: 현재 라운드 `OpenCode Auto PR Review` run이 `completed`이고, `workflow_comments`에 수집된 `type == "Bot"` 코멘트 중 첫 줄이 `## OpenCode Review (latest)`이거나 `<!-- automation:opencode-auto-review:v2 -->` 줄을 가진 것을 상태·레이아웃과 무관하게 모두 센다. 그중 state(`<!-- automation-state:{...} -->`, 셋째 줄)의 `run_id`/`run_attempt`가 그 run과 같은 코멘트가 정확히 하나여야 terminal이며, 없거나 둘 이상이거나 run을 식별할 수 없는 v2 코멘트가 있으면 **FAILED**다. 매 run이 새 canonical 코멘트를 만들고 이전 것을 tombstone 후 삭제하므로 다른 run의 코멘트는 판정 대상이 아니다. 그 하나는 첫 네 줄이 `## OpenCode Review (latest)`, v2 마커, state, `<!-- automation:opencode-auto-review -->`이고 state가 `schema == 2`, `reviewer == "opencode"`, PR 일치, `attempt_head == ROUND_HEAD`여야 하며 아니면 **FAILED**다. `attempt_status == "success"`이고 `successful_head == attempt_head`이며 표시 `- Status: success`·`- Reviewed: <ROUND_HEAD>`가 일치하면 `pr.md` 「심각도 게이트」의 OpenCode v2 심각도 규칙으로 CLEAN/FEEDBACK을 정한다. `attempt_status == "failure"`(표시 `- Status: failure`, 이전 성공이 있으면 `stale`)는 보존된 이전 본문을 재사용하지 않고 **FAILED**이며, 그때는 반드시 `pr-review-failures.md`의 공급자 실패 분류 helper를 호출한다. 마커만 있는 legacy OpenCode 코멘트는 run을 식별할 수 없으므로 이번 run의 증거가 아니다.
- **트리거 실패/미응답 분리**: 현재 라운드 요청 댓글 생성이나 workflow run 시작을 확인하지 못하면 `TRIGGER_FAILED`; 시작은 확인했지만 끝까지 PENDING이면 `TIMEOUT`으로 보고한다. 둘 다 머지를 차단한다.

- **리액션 타입 구분** — `+1`(👍)/`heart`=긍정(CLEAN 신호; Codex의 문서화된 무지적 신호는 `+1`), `hooray`/`rocket`=정보성(**CLEAN 판정에 사용 안 함**), `eyes`(👀)=확인중(PENDING 유지), `-1`/`confused`=부정(FEEDBACK 취급).
- **봇 신원 보정 (동적 감지가 canonical)** — 본문 표의 신원은 이 리포 기준 **예시**. 앱은 동일 저장소의 PR 댓글·inline·review 또는 head-scoped 요청의 clean reaction canary로 증명하며, quota·connector·review 불가 응답은 capability 증거에서 제외한다. Codex는 `chatgpt-codex-connector`/`chatgpt-codex-connector[bot]` 중 유효한 actor가 정확히 하나일 때 그 값을 현재 invocation에 고정한다. 두 identity가 함께 보이면 추정하지 않고 `UNAVAILABLE`이다. 워크플로우는 `.github/workflow-config.yml`의 enabled 설정, Actions metadata의 exact `.github/workflows/<file>` 경로·고정 표시 이름·active 상태, `actions/runs`의 같은 표시 이름으로 식별한다. 모르는 `*[bot]` 응답은 expected reviewer로 승격하지 않고 보고에만 포함한다.
