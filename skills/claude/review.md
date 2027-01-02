---
description: 세션 마무리 시 Notion 저장 후보 정리·저장가치 평가 및 승인 저장 · --match 기존 Notion 대조 · --control Issue·Project·Task 정합성 제안
argument-hint: "[--match] [--control]"
---

# /jhw:review — 세션 마무리 리뷰

1. 현재 세션의 대화 내용을 분석하여 다음을 추출한다:
   - 새로운 기술 결정 (Decision Log 후보)
   - AI 사용 피드백/선호도 (Preferences 후보)
   - 프로젝트 상태 변경 (Projects 후보)
   - 새로운 참조 문서 (References 후보)
   - 기술 지식/팁 (Knowledge Base 후보 — `/jhw:note`로 처리)

2. **각 후보별로 `report` 추론** (2단계 — 확실 우선, 추정은 `(추정)` 표시 + 확인):

   ### 2.1 cwd 슬러그 매핑 (확실)
   작업 디렉토리 슬러그 → report 매핑은 `save.md`의 'report 자동 추론' 표를 **단일 소스로 그대로 사용**한다(여기 중복 정의하지 않음 — drift 방지). 슬러그가 명확히 매칭되면 **확정**으로 표시(마커 없음).

   ### 2.2 내용 기반 추정 (cwd 매칭 실패 `etc`/`none`, 또는 후보 도메인이 cwd와 명백히 다를 때)
   후보 본문의 도메인 신호로 report를 **추정**한다. 추정값은 표의 report 옆에 **`(추정)`**을 붙이고, **저장 전 사용자 확인 필수** (워크스페이스 "report 임의 매핑 금지" 규칙 — 임의 채택 금지).

   | 본문 도메인 신호 | 추정 report |
   |---|---|
   | gstApp / 녹화 / mux / RTSP / parser.cpp / chk_cam_operate / cam_liveness / cam_recovery / pim-package / 카메라 운영 / 패키지 릴리스 | pim-app |
   | 카메라 드라이버 / max9296 / AP1302 / AR0234 / edgeconf VHL_CAM / ISP / GMSL | pim-driver-cam |
   | SPI / sc16is7xx | pim-driver-spi |
   | pim-check / 검증 자동화 / setup.py / verify_retry | pim-test |
   | meta-pim / u-boot-imx / linux-imx / Laird(meta-laird-cp) / Yocto 이미지 빌드 (pim 카메라 BSP) | pim-bsp |
   | mlan / moal / mcstiercfg / wbridge / L2 bridge / wlan 드라이버 | wlan-driver |
   | pcap / tshark / 802.11 캡처 / RTT / decrypt | wlan-test |
   | Yocto / iMX BSP / DTS / 커널 빌드 (wlan 계열) | wlan-bsp |
   | Notion / 스킬 / MCP / 도구 / 환경 설정 | etc |

   ### 2.3 추정 규칙
   - 도메인 신호가 약하거나 **둘 이상 충돌**하면 추정하지 말고 **빈 값**으로 둔다 (보수적).
   - 추정은 후보 제시일 뿐 — 사용자가 표에서 확정/수정한다. 확정(2.1)과 `(추정)`(2.2)을 표에서 구분 표시.
   - cwd 슬러그 매핑이 명확하면(2.1) 그게 우선. 단 cwd와 후보 본문 도메인이 명백히 다르면 `(추정)`을 같이 제시해 사용자가 고를 수 있게 한다.

3. **자동 중복 제거·합치기 + 저장가치 평가** (사용자 표시 전):
   추출된 후보들을 다음 규칙으로 정리(중복 제거·합치기)하고, 최종 후보 각각의 저장가치를 평가한 뒤 4번 표를 만든다.

   ### 3.1 합치기 적용 조건 (모두 충족 시)
   - 같은 DB (다른 DB는 **절대 합치지 않음**).
   - 같은 도메인/스코프 (같은 파일/모듈/feature, 또는 같은 한 줄 요약으로 묶을 수 있는 주제).
   - 합쳤을 때 검색 시 함께 찾는 게 자연스럽고, 항목 하나로도 의미가 명확함.

   ### 3.2 합치기 패턴 예시
   - 같은 파일에 대한 "신규 작성"과 "후속 보강"의 References 두 항목 → 하나로.
   - 같은 모듈의 여러 키 의미 정정(예: `event_storage_size` 정정 + `id` 정정) → "비채널 키 의미 정정" 하나로.
   - 같은 채널 설정의 AWB / led_flash / 하드웨어 매핑처럼 운영자가 같이 보는 정보 → "채널 설정 종합" 하나로.

   ### 3.3 분리 유지 조건 (의심스러우면 분리)
   - 다른 DB.
   - 같은 DB라도 도메인이 멀거나 검색 시 따로 찾을 가능성이 큼 (예: ISP AWB 매핑과 일반 키 정정).
   - 합치면 본문이 너무 커지거나 한 항목 안에서 주제가 흐려짐.
   - 본문이 jhw_note의 paragraph 한도(2000자)에 근접 — 합치면 초과할 가능성이 있음.

   ### 3.4 합치기 결과 표시
   - 합친 항목의 제목은 통합 제목 (예: "edgeconf 카메라 채널 설정 종합 (AWB / led_flash / 하드웨어)").
   - 본문은 원본 항목들의 섹션 묶음.
   - 표에서 합쳐진 항목은 `(통합 N개)` 표시.

   ### 3.5 paragraph 분할 자동화 (jhw_note 2000자 한도)

   `jhw_note`의 본문은 Notion paragraph 블록 한 개의 한도(**2000자**)에 걸린다. 한도를 넘으면
   API가 `body.children[0].paragraph.rich_text[0].text.content.length should be ≤ 2000`로 거절한다.
   합치기 단계에서 본문을 작성·확정하기 전에 다음 가드를 적용한다.

   > **이 §3.5가 paragraph 분할 룰의 단일 정본이다** (save/project/compact/match는 여기를 참조).
   > `jhw_record`/`jhw_note`는 MCP 레이어(`blocks.ts`)에서 2000자 초과 paragraph를 **자동 분할**하므로
   > 길이 초과로 API가 실패하지는 않는다 — 아래 사전 가드는 분할 품질(가독성·의미 경계)을 위한 것이다.
   > 단, `jhw_start`/`jhw_close`(project 스킬)는 본문을 단일 rich_text로 넣어 자동 분할이 없고
   > `\n\n`로 나눠도 한도를 못 피하므로(한도는 rich_text 객체 1개 길이에 적용), 그 경로에서는
   > 각 본문 필드를 2000자(안전 1800자) 이하로 유지해야 한다.

   #### 3.5.1 작성 규칙 (본문 markdown)
   - 빈 줄(`\n\n`)이 paragraph 분리자다. 모든 `##`/`###` 헤딩 위·아래는 빈 줄로 구분.
   - 한 paragraph(빈 줄 사이의 연속 텍스트 블록)는 **1800자 이하**로 유지 (안전 마진 200자).
   - 코드 블록 ```` ``` ```` 자체도 한 paragraph로 셈. 코드가 길면 의미적 경계(함수, 단계)로 쪼개고 사이에 빈 줄을 둔다.
   - 표(markdown table)도 한 paragraph로 셈. 행 30개를 넘으면 카테고리별로 표를 분할한다.
   - 목록(`-`/`1.`)은 항목 사이에 빈 줄이 없으면 한 paragraph로 합쳐질 수 있으니, 목록이 길면 sub-heading으로 그룹화한 뒤 그룹 사이에 빈 줄을 둔다.

   #### 3.5.2 호출 직전 자동 검증
   `jhw_note`를 호출하기 전, 본문 markdown을 다음 절차로 점검한다:
   1. 본문을 `\n\n`로 split해 paragraph 배열을 만든다.
   2. 각 paragraph의 길이를 센다. 코드 블록은 펜스 포함해서 그대로 길이 계산.
   3. 1800자 초과 paragraph가 있으면 자동 분할 시도 (§3.5.3).
   4. 자동 분할로도 모든 paragraph가 1800자 이하가 되지 않으면 합치기 자체를 포기하고 §3.3 분리 유지로 fallback.

   #### 3.5.3 자동 분할 전략 (우선순위 순)
   1. **sub-heading 추가**: 긴 paragraph 안에 자연스러운 소주제 경계가 있으면 `### 소제목` + `\n\n`을 삽입.
   2. **목록 분할**: 한 paragraph로 합쳐진 긴 bullet 목록은 그룹별로 sub-heading + 빈 줄로 분리.
   3. **코드 블록 분할**: 긴 코드 블록은 의미 단위(함수, 단계, 섹션)로 펜스를 닫고 빈 줄 + 짧은 설명 + 새 펜스로 분리.
   4. **표 분할**: 긴 표는 카테고리별 두 표로 나누고 사이에 빈 줄.
   5. **자연 경계 빈 줄 삽입**: 위 방법으로도 안 되면 마침표(`. `), 세미콜론(`; `), 항목 끝 같은 자연 경계에 빈 줄을 삽입.
   6. 그래도 1800자를 넘는 단일 단위(예: 분할 불가능한 인용 블록)면 그 항목은 합치기를 포기하고 분리.

   #### 3.5.4 회복 로직 (호출이 실패한 경우)
   `jhw_note` 호출이 길이 초과로 실패하면 같은 응답 안에서:
   1. 에러 메시지의 `was N` 값으로 어느 paragraph가 초과했는지 확인.
   2. §3.5.3을 한 단계 더 강하게 적용해 본문을 단축하거나 추가 분할.
   3. 재호출. 두 번째 실패면 합치기를 풀고 원본 항목들로 분리해 다시 시도.

   #### 3.5.5 사전 카운터 표시
   §4 카드의 "통합 N개" 옆에 본문 paragraph 최대 길이를 같이 표시하면 디버깅이 쉽다 (선택):
   ```
   [1] ✅ Knowledge Base  ·  pim-driver-cam  ·  가치=상
       제목: edgeconf 채널 설정 종합 (통합 3개, max 1640자)
   ```

   ### 3.6 저장가치 평가

   합치기까지 끝난 **최종 후보 각각**에 대해 저장가치를 평가한다.
   결과는 §4 표의 `가치`(상/중/하)와 `근거`(한 줄) 컬럼으로 노출한다.

   #### 3.6.1 평가 기준
   - **재사용성**: 다른 세션·작업에서 다시 꺼내 쓸 가능성이 있는가.
   - **검색가치**: 나중에 키워드로 검색해서 찾을 만한 정보인가.
   - **비자명성**: 코드·git 로그·CLAUDE.md·기존 문서에서 다시 유추 가능한 정보는 가치가 낮다. **단 성과 후보(= projects 완료 작업·결과물 + decisionLog 확정 결정; KB의 재사용 지식·팁·방법론과 구분) 예외 — 코드가 git에 있어도 결과·임팩트(수치·완료·영향)·결정 근거는 git에 없으므로 가치를 낮추지 않는다.** 후보는 §1에서 이미 DB별로 분류되므로 성과/KB 경계는 추출 시점에 결정됨. 판정 기준은 "git에 있나?"가 아니라 "git에 없는 결과·임팩트를 담았나?". raw 커밋 로그 복제만 제외.
   - **지속성**: 이번 대화에서만 의미 있는 일시적 맥락이 아니라 두고두고 의미가 있는가.
   - **중복**: 이미 Notion에 저장된 항목과 겹치면 가치가 낮다 (의심되면 `/jhw:recall`로 확인).
     - `--match` 사용 시 이 "중복" 기준은 **빼고** 평가한다 — 실제 중복 판정은 `## --match`의 verdict가 권위 있게 처리하므로 이중 감점을 피한다.

   #### 3.6.2 등급 매핑
   - **상**: 재사용 빈번 + 비자명 + 지속적. 저장 강력 권장.
   - **중**: 참고용·검색가치 보통. 저장 권장하나 필수는 아님.
   - **하**: 코드/git에서 유추 가능(단 성과 후보 제외 — §3.6.1), 일시적 맥락, 기존 항목과 중복(단 `--match` 시 중복은 verdict가 대체 — §3.6.1), 또는 너무 사소함.

   `근거`는 **한 줄**로 왜 그 등급인지 적는다 (예: "재사용 빈번·코드서 유추불가", "이미 저장된 선호와 중복").

   #### 3.6.3 기본 저장 여부 (옵트인)
   - **상 / 중 → 저장? 기본 `✅`**.
   - **하 → 저장? 기본 `❌`** (옵트인). 사용자가 "N번 저장"으로 명시해야 켜진다.
   - 즉, 사용자가 그냥 "OK"하면 **상·중만 저장**되고 하 등급은 제외된다. 하까지 저장하려면 "전체 저장".
   - **projects 완료·decisionLog 확정(성과 후보)은 기본 '중' 이상**(§3.6.1 비자명성 예외) → 저장? 기본 `✅`. git에 코드가 있다는 이유로 '하'로 떨구지 않는다.

4. 정리된 항목을 **세로 카드형**으로 보여준다 (한 항목 = 한 카드, `#`/DB/report/가치 메타는 한 줄, 제목·근거는 줄바꿈 허용).
   - 표(markdown table) 사용 금지 — 컬럼 폭 배분이 무너져 가독성이 떨어진다.
   - 각 카드는 빈 줄로 구분한다.
   - 메타 줄 형식: `[N] <저장?이모지> <DB>  ·  <report>  ·  가치=<등급>`
   - 제목·근거 줄은 `    제목: ...` / `    근거: ...`로 들여쓴다 (4 spaces).
   - 마지막에 합치기/등급 요약 + 명령 안내를 둔다.

   예시:
   ```
   📋 세션 리뷰 — Notion 저장 후보 (중복/합치기 + 저장가치 평가 적용 후)

   [1] ✅ Knowledge Base  ·  pim-driver-cam  ·  가치=상
       제목: edgeconf 채널 설정 종합 (통합 3개)
       근거: 재사용 빈번·코드서 유추불가

   [2] ✅ Knowledge Base  ·  pim-app (추정)  ·  가치=중
       제목: raw socket 송수신 키 정정
       근거: 참고용, 검색가치 보통

   [3] ✅ References  ·  pim-driver-cam  ·  가치=중
       제목: 설정 가이드 + release note 보강
       근거: 참고용, 검색가치 보통

   [4] ❌ Preferences  ·  etc  ·  가치=하
       제목: 문서 스타일 — 운영자용 요약 선호
       근거: 이미 저장된 선호와 중복

   ───────────────────────────────────────────────
   원본 N개 → 통합 후 M개 (합치기 K건) · 가치 상 a / 중 b / 하 c
   report: 확정(마커없음) / (추정)=내용 기반, 확인 필요 / 빈칸=신호 약함, 보충 요망
   기본 저장 대상: 상·중 (하는 옵트인) → "OK"하면 ✅ 항목만 저장

   전체 저장? 또는:
     - 낮은 항목 켜기: "4번 저장" (하 등급 옵트인 → ✅)
     - 하까지 전부: "전체 저장" (하 등급 포함)
     - 가치 등급 조정: "4번 가치=상" → 저장? 자동 갱신(상·중→✅)
     - 번호로 제외: "2번 빼"
     - report 변경/확정: "3번 report=wlan-bsp" (추정 확정도 동일: "2번 report=pim-app")
     - 추정 일괄 수락: "추정 OK" → 모든 `(추정)` report를 확정으로
     - 합치기 되돌리기: "1번 분리해" → 합쳐진 원본 항목들 다시 분리
     - 취소: "취소"
   ```

5. 사용자가 승인/수정한다:
   - "OK" → **저장? `✅`인 항목만** 저장 (기본: 상·중). 하 등급은 제외.
   - "전체 저장" → 하 등급까지 **전부** 저장
   - "4번 저장" → 하 등급 4번을 옵트인(저장? `✅`)으로 켜고 저장
   - "4번 가치=상" → 4번 가치 등급 조정 → 저장? 자동 갱신(상·중→✅) 후 저장
   - "2번 빼" → 2번 제외하고 저장
   - "3번 report=wlan-bsp" → 3번의 report 변경/확정 후 저장
   - "추정 OK" → 모든 `(추정)` report를 그대로 확정 후 저장
   - "1번 분리해" → 1번에 합쳐진 원본 항목들을 다시 별도 항목으로 풀어 표 갱신 후 재승인 요청
   - "취소" → 저장 안 함

   **`(추정)` report가 남아 있으면 그냥 "OK"로 넘기지 말고**, 저장 직전 "2번 report 추정 pim-app — 맞나요?"로 한 번 더 확인한다 (임의 채택 금지). 사용자가 확정/수정한 뒤 저장.

6. 승인된 항목마다 `jhw_record` (또는 `jhw_note`) MCP 도구를 호출한다.
   - `properties.report`는 반드시 포함한다.
   - **본문이 있는 항목은 `content` 파라미터로 함께 저장한다** (3.5의 paragraph 가드를 적용한 markdown).
     preferences/projects/references/decisionLog 모두 `jhw_record.content` 지원.
     knowledgeBase는 `jhw_note.content` 사용.
     별도 `notion-update-page` 호출은 불필요.
   - **성과 자동 정리**: 후보가 `projects`(status=완료) 또는 `decisionLog`(status=확정)이면 `jhw_record`에 `properties.impact`(임팩트 — 성과 한 줄: 수치·결과 중심 한 문장)와 `properties.achievement: true`를 함께 넣는다. 미완료/미확정이거나 성과로 보기 애매하면 생략. 임팩트는 본문의 **사실·수치만** 사용(창작 금지). → 🏆 성과 뷰·`jhw_report` 임팩트에 자동 누적.

7. 저장 결과 요약을 보여준다 (저장 N개 / 옵트인 제외된 하 등급 M개 명시).

## `--match` — 저장 전 기존 Notion 대조 (옵트인)

`--match` 플래그를 주면, §3의 최종 후보를 **저장하기 전에** 기존 Notion과 의미적으로 대조해
중복은 저장 자체를 건너뛰고(skip), 보강은 기존 페이지에 append한다. 플래그가 없으면 이 절 전체를
무시하고 §1–7을 그대로 실행한다(기존 빠른 저장 흐름).

> **왜 순차 실행(`/jhw:review` → `/jhw:match`)과 다른가**: review는 "OK" 시점에 바로 저장하므로,
> 순차로 하면 *저장한 뒤* 대조하게 되어 중복 페이지가 이미 생성된 뒤다(사후 정리 필요). 게다가
> `jhw_search`는 Notion 라이브 검색이라 방금 저장한 페이지는 인덱싱 지연으로 자기대조도 불안정하다.
> `--match`는 *저장 전* 대조라 중복을 애초에 만들지 않고, 승인도 1회로 합쳐진다.

대조 파이프라인(핵심어 추출 → `jhw_search` 병렬 → `jhw_fetch` 병렬 → 4-tier verdict)과
AUGMENT append 절차는 **`match.md`를 단일 정본으로 그대로 재사용**한다(여기 중복 정의하지 않음 — drift 방지).
review 흐름에는 아래 M1–M3 세 지점만 덧댄다.

### M1. 대조 단계 삽입 (§3 직후, §4 직전)
§3에서 합치기·가치평가까지 끝난 **최종 후보 각각**에 대해 `match.md` §흐름 2–5를 실행한다:
- 후보별 핵심어 2–3개 추출 → `jhw_search`를 `db=<후보 DB>`로 **한 메시지 안에서 병렬 호출**한다 — 서버가 해당 DB로 한정 검색(페이지네이션)하므로 전역 top-10 한계 없이 동일 DB 중복을 잡는다. report는 필터하지 않는다(다른 report로 잘못 저장된 중복도 잡기 위함 — `jhw_search`에 report 인자 없음). 상세 `match.md §흐름3`.
- 매칭 ≥1건인 후보는 top-5 페이지를 `mcp__jhw-notion__jhw_fetch`로 **병렬** fetch한다(동일 URL은 1회만). `truncated:true` 처리도 `match.md §흐름4`를 그대로 따른다.
- LLM 의미 판정으로 후보마다 verdict(NEW/SIMILAR/AUGMENT/DUPLICATE) + target_url + 사유를 부여한다 (`match.md §verdict`). 검색 0건 + `truncated:false`면 즉시 NEW; **0건이어도 `truncated:true`면 NEW 확정 금지**(재검색/SIMILAR 보수 처리 — `match.md §흐름3`).
- 확신 없으면 SIMILAR로 보수적 분류(`match.md` 규칙). AUGMENT 오판(엉뚱한 페이지 append)이 가장 위험.

### M2. 통합 카드 (§4 카드에 verdict 추가)
§4의 세로 카드(표 금지 유지) 메타 줄에 verdict를 덧붙인다:
- 메타 줄: `[N] <저장?아이콘> <DB>  ·  <report>  ·  가치=<등급>  ·  <verdict>`
- AUGMENT/DUPLICATE 항목은 `    target: <URL>  (사유)` 줄을 추가한다.
- **저장? 아이콘 기본값 = verdict가 액션종류, 가치가 NEW/SIMILAR 옵트인 문턱**:

  | verdict | 가치 상·중 | 가치 하 |
  |---|---|---|
  | **NEW** | ✅ 신규저장 | ❌ 옵트인 |
  | **SIMILAR** | ✅ 신규저장(+참고) | ❌ 옵트인 |
  | **AUGMENT** | ↻ append (delta 정보 → 가치 무관 기본 ✅) | ↻ append (기본 ✅) |
  | **DUPLICATE** | ⊘ skip (가치 무관) | ⊘ skip |

- 가치평가 §3.6.1의 "중복" 기준은 `--match`에서 빼고 계산한다(verdict가 권위 있게 처리하므로 이중 감점 방지).

카드 예시:
```
📋 세션 리뷰 + 기존 대조 (--match) — 저장 전

[1] ✅ Knowledge Base  ·  pim-driver-cam  ·  가치=상  ·  NEW
    제목: edgeconf 채널 설정 종합 (통합 3개)
    근거: 재사용 빈번·코드서 유추불가

[2] ↻ Knowledge Base  ·  pim-app (추정)  ·  가치=중  ·  AUGMENT
    제목: raw socket 송수신 키 정정
    근거: 참고용, 검색가치 보통
    target: https://www.notion.so/...  (기존 키 정정 노트에 새 사례 append)

[3] ⊘ References  ·  etc  ·  가치=하  ·  DUPLICATE
    제목: Notion paragraph 2000자 제한
    근거: 이미 저장된 항목과 동일 수치·절차
    target: https://www.notion.so/...

────────────────────────────────────────────────
원본 N개 → 통합 M개 · NEW p / SIMILAR q / AUGMENT r / DUPLICATE s
기본: NEW/SIMILAR(상·중)=신규저장, AUGMENT=append, DUPLICATE=skip, 하=옵트인 제외
"OK" → 아이콘대로 한 번에 저장/append/skip 실행
```

### M3. 승인·실행 (§5·§6에 verdict 명령/분기 추가)
§5 승인 명령에 verdict 강제 명령을 합친다(기존 review 명령과 공존):
- "OK" / "전체 실행" → 아이콘대로 실행(하 등급 NEW/SIMILAR는 ❌ 제외 유지). "전체 저장" → 하 등급 NEW/SIMILAR까지 **포함**. ⚠️ 두 명령은 한 단어 차이지만 범위가 다르다(제외 vs 포함) — "전체 저장"으로 하 등급 항목이 ≥1개 포함되면 저장 전 "가치 '하' N개 포함 — 계속?"으로 1회 재확인한다.
- verdict 강제: "N번 신규"(NEW 강제·target 무시) / "N번 중복"(DUPLICATE→skip) / "N번 보강"(AUGMENT) / "N번 보강=<URL>" / "N번 참고"(SIMILAR).
  - **verdict 강제 명령은 그 항목의 저장 옵트인도 함께 켠다 — 가치 '하'여도 저장/실행**한다(사용자가 명시했으므로 M2 표의 ❌ 기본값을 덮어씀). 즉 "3번 신규"는 3번이 하 등급이어도 신규 저장된다. 반면 "N번 저장"은 NEW/SIMILAR의 하-옵트인만 켜므로, DUPLICATE를 되살려 저장하려면 "N번 신규"를 쓴다.
- 기존 review 명령 유지: "N번 저장"(하 옵트인) / "N번 가치=상" / "N번 report=X" / "추정 OK" / "N번 빼" / "N번 분리해" / "취소".
- **가드**: `(추정)` report가 남아 있으면 저장 전 재확인(§5 규칙). **AUGMENT의 target_url이 비어 있으면** "N번 보강 대상 URL?" 또는 "신규 전환?"으로 재확인 — 임의 신규 전환 금지(`match.md` 규칙).

§6 실행을 verdict로 분기한다:
- **NEW / SIMILAR** → §6 그대로 신규 저장(`jhw_record`/`jhw_note`, `report` 포함, projects완료·decisionLog확정이면 `impact`+`achievement:true`). SIMILAR는 신규 저장하되 본문 하단에 `(참고: <매칭된 유사 페이지 URL>)`를 남긴다(`match.md §흐름7`).
- **AUGMENT** → 신규 생성하지 않고 `match.md §AUGMENT 절차`(보강 헤딩·포맷 포함)를 그대로 따라 target_url 본문에 append한다. 보강 헤딩 포맷은 review.md에 중복 기술하지 않는다(drift 방지). properties·impact 미변경.
- **DUPLICATE** → skip.

§7 결과 보고에 append/skip 수를 더한다: **신규 X / 보강(append) Y / 중복 skip Z / 하-옵트인 제외 W**. 신규·보강 URL을 각각 1줄씩 텍스트로 보고한다.

## --control — Project Control 후속 제안 (옵트인)

`--control`은 Notion 저장 후보를 바꾸지 않고, 세션 종료 시점의 GitHub Issue·Project Control Project·Task/Claim 후속 조치를 **제안만** 한다.

### 플래그와 읽기 범위

- 허용 조합은 기본 review, `--match`, `--control`, `--match --control`이다.
- `--control`이 없으면 현재 review 본문을 그대로 실행한다. 기본 review와 `--match`의 기존 저장·대조·승인 흐름은 변경하지 않는다.
- `--match --control`에서 NEW/SIMILAR/AUGMENT/DUPLICATE verdict는 Notion 후보에만 적용하며, Project Control 제안에는 사용하지 않는다.
- control 조회 실패는 Notion 후보를 버리거나 저장 승인을 확대하지 않는다. Notion section은 정상 표시하고 control section만 stable diagnostic과 함께 unavailable로 표시한다.

읽기 전 다음 checkout root gate와 host launcher command를 정확히 한 번 실행한다. launcher가 보호된 config와 credential을 주입하는 유일한 진입점이며, skill은 config를 source하거나 credential fallback을 만들지 않는다.

```bash
REPOSITORY_PATH="$(git rev-parse --show-toplevel)" || exit $?
test -n "$REPOSITORY_PATH" || exit 1
"$HOME/.local/bin/jhw-control-host" task status \
  --resolve-from-checkout true --repo-path "$REPOSITORY_PATH" \
  --origin-adapter '<claude|codex|gemini|opencode>' --session '<session-id>'
```

이 `task status`는 read-only다. `jhw-control-host preflight`는 fixture write/restore를 포함하므로 이 read stage에서 자동 실행하지 않는다. 세션 대화에 직접 나온 Issue/PR URL 또는 unique lookup이 반환한 formal Issue URL만 읽고, repository 전체 history를 자동 검색하지 않는다. Project Control Project의 상태(Status·Priority·Health·Next Action·Last Reviewed)와 stale 여부는 읽지 않는다. launcher의 `portfolio status` 결과에 그 값이 없으므로 이 단계에서 실행하지 않는다. Project 카드에는 상태를 확인하지 않았다고 적고, 필요하면 사용자가 비공개 GitHub Project에서 확인하게 한다.

### 결과 해석과 표시

- `match=none`: 현재 session/worktree와 맞는 active Claim이 없다. 등록 repository인지 확인한 뒤 즉시 착수라면 Task 유형 선택만 제안한다.
- `match=unique`는 `relation.owner`를 함께 해석한다. `unique/current`는 exact adapter session과 exact worktree가 모두 일치한 현재 owner다. `unique/mismatch`는 둘 중 하나만 맞거나 최종 관계가 일치하지 않은 타 owner다. `unique/unverifiable`는 legacy Claim처럼 worktree만 맞고 adapter ownership을 증명할 수 없는 경우다.
- `match=ambiguous`는 유효 후보가 둘 이상이다. candidate count만 표시하며 후보 좌표를 고르거나 펼치지 않는다.
- 기존 Notion 카드 section은 `Notion 저장 후보`로 유지한다. 그 중 Projects DB 후보는 **Notion Projects DB**로 표시한다. 별도 control section의 **Project Control Project**는 GitHub Project 기반 tracker이며 Notion DB와 같은 상태 모델이나 승인 대상이 아니다.

표시할 별도 section 제목은 반드시 다음과 같다.

```text
Project Control 후속 제안 — GitHub Project 기반
```

각 control 카드는 `authority: GitHub Issue | Project Control Project | Project Control Task`, 현재 세션과 bounded read에서 직접 확인한 `evidence`, 아직 실행되지 않은 `proposed action`, `approval route`, blocked이면 stable code 또는 relation만 표시한다. session ID, absolute checkout/worktree/config path, raw credential, raw error message는 표시하지 않는다.

### `--control` 출력 레시피

`--control`이 있을 때만 다음 순서로 출력한다.

1. 기존 `Notion 저장 후보` 카드와 기존 Notion 승인 안내를 그대로 표시한다. `--match` verdict가 있으면 이 카드에만 표시한다.
2. `Project Control 후속 제안 — GitHub Project 기반` section을 별도로 표시하고, 확인된 사실·제안·blocked reason을 authority별 카드로 나눈다.
3. 카드 아래에는 아직 실행되지 않았음을 명시하고 다음 승인 slot을 분리해 제시한다: 승인 slot: `Notion 저장` | `Project Control Project` | `Project Control Task` | `GitHub Issue`.
4. 사용자가 slot과 action을 명시한 새 요청을 주기 전에는 제안만 남기고 멈춘다. unavailable·mismatch·ambiguous 카드에는 허용된 수동 확인만 제시한다.

### 제안 매트릭스

서로 다른 authority의 액션은 별도 카드로 유지하고, 위에서 먼저 일치하는 안전 경계를 적용한다.

| 관측 | 제안 | 금지 |
|---|---|---|
| Project/Repository 미등록 + 반복·다중 세션 작업 | Project/Repository 등록 또는 control 없이 진행 | 자동 등록, 임의 ID 생성 |
| 미래·미착수 backlog | GitHub Issue 생성 또는 보류 | Task 선점, Temporary Task 자동 생성 |
| 즉시 착수 + `match=none` + 등록 repository | Formal Issue Task / Temporary Task / Task 없음 선택 | 무승인 `task start` |
| 완료 증거 + `unique/current` active Claim | completion-ready와 completed finish 제안 | 증거 생성, 자동 finish |
| 진행 중 + `unique/current` active Claim | 현재 Task 유지 또는 명시적 handoff 제안 | 불필요한 새 Task 생성 |
| `unique/mismatch` 또는 `unique/unverifiable` | exact status/handoff/recovery 확인 제안 | 현재 owner 취급, 자동 takeover/force-end |
| `match=ambiguous` | 후보 정합성 조사와 recovery status 제안 | 후보 선택, 좌표 추측 |
| 완료된 Task + GitHub Issue open | Issue close를 별도 제안 | Task finish 승인으로 Issue까지 닫기 |
| 사용자가 Project 상태가 낡았다고 확인함 | Project update를 별도 제안 | Task/Issue 승인과 묶어 update, 확인 없이 stale 판정 |
| 이미 완료된 작업 + active Task 없음 | Issue close 등 남은 tracker 작업만 제안, Project update는 사용자가 상태가 낡았다고 확인했을 때만 포함 | 소급 Task 생성 |
| control lookup unavailable | stable diagnostic과 수동 확인 제안 | cached/session 기억으로 owner 판정 |

완료 증거는 현재 세션에서 실제 수행한 validation, merged PR, closed Issue처럼 직접 확인한 사실만 쓴다. 단순히 대화가 끝났거나 프로세스가 없다는 사실은 완료 증거가 아니다. 자동 start, finish, handoff, takeover, force-end, retry, 소급 Task 생성 금지.

### Stable diagnostic과 중단 규칙

- `PROJECT_REPOSITORY_NOT_FOUND`면 등록 제안만 표시하고 current Task를 추측하지 않는다. `PROJECT_REPOSITORY_AMBIGUOUS`면 association 정리만 제안하고 임의 Project를 고르지 않는다.
- `REGISTRY_MOVED_DURING_READ`면 결과를 버리고 stable diagnostic만 표시한다. 자동 retry하지 않는다.
- credential/config 오류는 stable code만 표시하며 raw config key value, credential provider path, token을 출력하지 않는다.
- `unique/mismatch` 또는 `unique/unverifiable`이면 Claim 여섯 좌표와 relation만 표시하고 멈춘다. `match=ambiguous`이면 candidate count만 표시하고 좌표를 추측하지 않는다.
- GitHub read가 불완전하면 closed를 확정하지 않고 해당 제안을 blocked로 표시한다.
- 새 `reason` 식별자를 만들지 않는다. 같은 stable code 안에서 새 조치 분기가 필요하면 별도 설계 승인과 `ERROR_REASONS`·canonical task skill·테스트 갱신이 필요하다.

## 승인 분리

기존 `OK`, `전체 저장`, 번호 조정은 Notion 저장 후보에만 적용한다. 특히 Notion `OK`와 Notion Projects DB 완료 저장은 Task finish, Issue close, Project Control Project update 승인이 아니다. control 카드는 자동 실행하지 않으며, 사용자가 authority와 action을 명시한 새 요청에서만 진행한다.

- Project/Repository 등록·갱신은 기존 `/jhw:project` 계약으로 별도 승인한다.
- Task start, completion-ready, finish, handoff, recovery는 기존 `/jhw:task` 계약으로 별도 승인한다.
- GitHub Issue 생성·닫기는 별도 GitHub mutation 제안과 승인으로만 진행한다.

한 authority의 승인은 다른 authority에 전파되지 않는다. Task completed finish는 Issue close나 Project Control Project update 승인이 아니며, Issue close 또는 Project update도 Task lifecycle 승인이 아니다.

## 사용 시점

- 세션 종료 전
- 긴 작업 구간이 끝났을 때
- 사용자가 "기록할 거 있어?" 라고 물었을 때
- `--match`: 저장 전에 기존 Notion과 대조해 중복은 아예 만들지 않고, 보강은 기존 페이지에 append하고 싶을 때

## 규칙

- 저장 후보가 없으면 "이번 세션에서 저장할 항목이 없습니다"로 응답한다.
- 실패한 시도나 중간 과정은 후보에서 제외한다.
- 이미 저장된 항목은 중복 제안하지 않는다.
- **저장가치 평가는 합치기 후 최종 후보에 적용**한다. 기준: 재사용성·검색가치·비자명성·지속성·중복 (§3.6). 단 `--match` 사용 시 "중복" 기준은 빼고 평가한다 (verdict가 권위 있게 처리 — §3.6.1·`## --match` M2).
- **성과 후보는 git-중복으로 떨구지 않는다**: projects 완료·decisionLog 확정 결정은 코드가 git에 있어도 결과·임팩트가 있으면 저장(가치 중↑). git에는 "무엇을 바꿨나"만 있고 "결과·임팩트"는 없으므로 중복이 아니다. KB(지식·팁)는 기존대로 git-유추 트리비아 제외, raw 커밋 로그 복제만 지양.
- **가치 '하'는 기본 제외(❌) 옵트인.** "OK"는 상·중만 저장, "전체 저장"은 하 포함, "N번 저장"은 특정 하 항목만 켠다.
- **`report`는 2단계 추론**(§2): cwd 슬러그 매핑(확실) → 실패 시 본문 도메인 기반 추정(`(추정)` 표시). 신호 약하거나 충돌하면 빈 값.
- **추정 report는 임의 채택 금지** — 저장 전 사용자 확인 필수("report 임의 매핑 금지" 규칙). 확정/`(추정)`/빈칸을 표에서 구분.
- 보고서에 노출 원치 않는 항목은 `report=none`으로 명시 (보고 제외).
- **성과 필드 자동 채움**: projects(완료)·decisionLog(확정) 저장 시 `impact`(성과 한 줄)+`achievement:true`를 함께 저장 → 🏆 성과 뷰·`jhw_report` 임팩트 자동 누적. 사실·수치 기반, 미완료/애매하면 생략.
- **`--match` 옵트인 대조**: 플래그가 있으면 §3 최종 후보를 **저장 전에** `match.md` verdict 파이프라인으로 기존 Notion과 대조한다 — DUPLICATE=skip(중복 미생성), AUGMENT=기존 append, NEW/SIMILAR=신규 저장. 대조·AUGMENT 로직의 단일 정본은 `match.md`(여기 중복 정의 금지). 승인 1회, `(추정)` report·빈 AUGMENT target_url은 저장 전 재확인. 상세는 `## --match` 참조.
