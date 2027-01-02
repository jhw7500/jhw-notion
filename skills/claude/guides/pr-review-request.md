---
description: "/jhw:pr 안내 — 열린 PR에서 고른 리뷰어에게만 요청"
user-invocable: false
disable-model-invocation: true
---

# /jhw:pr 안내 — 열린 PR에서 고른 리뷰어에게만 요청

## 열린 PR에서 고른 리뷰어에게만 요청

이미 열린 PR에서 원하는 리뷰어만 부르고 답을 기다릴 때는 요청·대기 스크립트를 새로 만들지 않고, `pr.md` 「설치된 계약 파일」 표의 현재 도구 디렉터리에 있는 `pr-review-request.sh`를 실행한다. 이 파일은 `source`하지 않는다.

```bash
bash "$HOME/.claude/commands/jhw/scripts/pr-review-request.sh" --repo <owner/repo> --pr <번호> --reviewers codex,claude
```

- `--reviewers`는 `codex`, `claude`, 또는 둘을 받는다. 고르지 않은 리뷰어에게는 요청하지 않고 라벨도 바꾸지 않는다. `review:request` 라벨로 도는 관리형 리뷰가 필요하면 `/jhw:pr --review`를 사용한다.
- HEAD, base, 시각은 실행 파일이 조회한다. Codex 요청은 diff를 계산하므로 그 저장소의 checkout 안에서 실행한다.
- 같은 HEAD와 base에 보낸 요청이 있으면 새로 보내지 않고 이어서 기다린다. 도중에 끊겼거나 시간이 다 됐으면 같은 명령을 다시 실행한다. Claude 실행이 실패했으면 GitHub에서 그 실행을 다시 돌린 뒤, 실행이 시작되지 않았으면(`run_not_started`) 그 요청 댓글을 지운 뒤 같은 명령을 실행한다.
- `--timeout`은 기다릴 시간(분, 기본 20)이다. foreground에서 오래 기다릴 수 없는 도구에서는 background로 실행한다.
- Codex에는 `pr-rounds.md`의 App 누적 예산을 그대로 적용한다. 승인이 필요하면 멈추고 필요한 token을 출력하며, 사용자가 승인한 뒤 `--approve-app-review` 또는 `--override-app-review`와 `--override-reason`을 붙여 다시 실행한다. 다른 HEAD나 base로 보낸 요청에 답이 아직 없을 때도(`app_review_pending`) 요청하지 않고 멈춘다. 그 답이 오거나 그 요청이 `--timeout`보다 오래된 뒤에 다시 실행하거나, 그동안 `--reviewers claude`만 요청한다.

결과는 리뷰어마다 한 줄이며 요청 링크를 함께 출력한다. Codex는 `CLEAN`·`FEEDBACK`·`FAILED`·`TIMEOUT`·`UNAVAILABLE`, Claude는 `ANSWERED`·`FAILED`·`TIMEOUT`·`UNAVAILABLE`이다. `CLEAN`은 막는 지적이 없다는 뜻이며, 그보다 낮은 지적은 PR에 남은 댓글을 읽어 확인한다. `ANSWERED`는 답이 왔다는 뜻이고, 지적이 있는지는 `answer=` 링크의 답을 읽고 판단한다.

**멘션으로 받은 Claude의 답은 머지 게이트의 판정으로 쓰지 않는다.** 머지 게이트의 `claude`는 `Claude Code Review` 워크플로의 결과이므로 `ANSWERED`를 `CLEAN`으로 바꿔 넣지 않는다. 머지 판정은 `/jhw:pr`가 맡으며, 같은 HEAD와 base에 보낸 Codex 요청은 `/jhw:pr`가 이어받는다.

| 종료코드 | 뜻 |
|---|---|
| 0 | 고른 리뷰어가 모두 답했다. 승인이라는 뜻이 아니다 |
| 1 | 답하지 않은 리뷰어가 있다. `UNAVAILABLE`은 확인에 성공했고 쓸 수 없는 것으로 나온 경우다 |
| 2 | 인자, PR 상태 또는 checkout이 맞지 않는다. 기다리는 동안 PR이 병합되거나 닫히면 그때까지 읽은 결과를 출력하고 멈춘다 |
| 3 | 기다리는 동안 HEAD나 base가 바뀌었다. 이전 결과를 출력하지 않는다 |
| 4 | App 누적 예산이나 답이 아직 없는 이전 요청 때문에 Codex에 요청하지 않았다. 다른 리뷰어에게도 요청하지 않았다 |
| 5 | `node`, `git` 같은 도구나 GitHub 호출이 실패했다. 리뷰어가 없거나 답하지 않았다는 뜻이 아니므로 원인을 고친 뒤 다시 실행한다. 기다리는 동안 조회가 끝까지 실패한 리뷰어의 줄에는 `lookup_failed`나 `signal_lookup_failed`를 적는다. `result_record_failed`는 Codex가 답했지만 그 결과를 PR에 기록하지 못했다는 뜻이다. `earlier_answer_unread`와 `earlier_answer_unrecorded`는 다른 HEAD나 base로 보낸 앞 Codex 요청의 답을 읽지 못했거나 그 결과를 기록하지 못해 요청하지 않았다는 뜻이다 |

`/jhw:pr`의 계획도 같은 구분을 쓴다. `JHW_PR_UNAVAILABLE_APPS`의 `canary_unavailable`은 그 App이 응답한 증거가 없다는 뜻이고, `canary_check_failed`는 확인 자체가 실패했다는 뜻이다. 뒤의 경우에는 App이 없다고 보고하지 않는다.
