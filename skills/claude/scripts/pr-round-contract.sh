#!/usr/bin/env bash
: "${REPO_NWO:?Owner/Repo가 필요합니다}"
: "${PR:?PR 번호가 필요합니다}"
: "${ROUND:?auto-fix 라운드 번호가 필요합니다}"
: "${ROUND_HEAD:?push 후 HEAD가 필요합니다}"
: "${ROUND_BASE_OID:?현재 PR base OID가 필요합니다}"
: "${ROUND_STARTED_AT:?push 직전 UTC 시각이 필요합니다}"
: "${ROUND_PUSHED_AT:?push 성공 직후 UTC 시각이 필요합니다}"
[[ "$PR" =~ ^[1-9][0-9]*$ ]] || { echo "invalid PR" >&2; return 2 2>/dev/null || exit 2; }
[[ "$ROUND" =~ ^[1-9][0-9]*$ ]] || { echo "invalid ROUND" >&2; return 2 2>/dev/null || exit 2; }
[[ "$ROUND_HEAD" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid ROUND_HEAD" >&2; return 2 2>/dev/null || exit 2; }
[[ "$ROUND_BASE_OID" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid ROUND_BASE_OID" >&2; return 2 2>/dev/null || exit 2; }
[[ "$REPO_NWO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "invalid REPO_NWO" >&2; return 2 2>/dev/null || exit 2; }

SHIP_TRIGGER_GRACE_SECONDS="${SHIP_TRIGGER_GRACE_SECONDS:-180}"
SHIP_TIMEOUT_MIN="${SHIP_TIMEOUT_MIN:-20}"
SHIP_NOW_EPOCH="${SHIP_NOW_EPOCH:-}"
SHIP_BLOCK_ON="${SHIP_BLOCK_ON:-must-fix}"
SHIP_CODEX_LOGIN="${SHIP_CODEX_LOGIN:-chatgpt-codex-connector[bot]}"
SHIP_ROUND_STATE_FILE="${SHIP_ROUND_STATE_FILE:-${TMPDIR:-/tmp}/jhw-pr.${PR}.round.${ROUND}.state}"
[[ "$SHIP_TRIGGER_GRACE_SECONDS" =~ ^[0-9]+$ ]] || { echo "invalid SHIP_TRIGGER_GRACE_SECONDS" >&2; return 2 2>/dev/null || exit 2; }
[[ "$SHIP_TIMEOUT_MIN" =~ ^[1-9][0-9]*$ ]] || { echo "invalid SHIP_TIMEOUT_MIN" >&2; return 2 2>/dev/null || exit 2; }
[[ -z "$SHIP_NOW_EPOCH" || "$SHIP_NOW_EPOCH" =~ ^[0-9]+$ ]] || { echo "invalid SHIP_NOW_EPOCH" >&2; return 2 2>/dev/null || exit 2; }
case "$SHIP_BLOCK_ON" in
  must-fix) SHIP_CODEX_BLOCKING_PATTERN='(^|[^A-Za-z0-9])(P0|P1)([^0-9]|$)' ;;
  should-fix) SHIP_CODEX_BLOCKING_PATTERN='(^|[^A-Za-z0-9])(P0|P1|P2)([^0-9]|$)' ;;
  *) echo "invalid SHIP_BLOCK_ON" >&2; return 2 2>/dev/null || exit 2 ;;
esac

ship_now_epoch() {
  local now
  if [[ -n "$SHIP_NOW_EPOCH" ]]; then
    printf '%s\n' "$SHIP_NOW_EPOCH"
    return
  fi
  now="$(date +%s 2>/dev/null)" || return 1
  [[ "$now" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$now"
}

ship_timestamp_epoch() {
  local value="${1}"
  [[ "$value" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || return 1
  date -u -d "$value" +%s 2>/dev/null ||
    date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$value" +%s 2>/dev/null
}

# The polling deadline is computed from these, so an unreadable value must stop here.
ship_timestamp_epoch "$ROUND_STARTED_AT" >/dev/null || { echo "invalid ROUND_STARTED_AT" >&2; return 2 2>/dev/null || exit 2; }
ship_timestamp_epoch "$ROUND_PUSHED_AT" >/dev/null || { echo "invalid ROUND_PUSHED_AT" >&2; return 2 2>/dev/null || exit 2; }

ship_at_or_after() {
  local value_epoch boundary_epoch
  value_epoch="$(ship_timestamp_epoch "${1}")" || return 1
  boundary_epoch="$(ship_timestamp_epoch "${2}")" || return 1
  (( value_epoch >= boundary_epoch ))
}

jhw_pr_app_snapshot() {
  local reviewer="${1}" head="${2}" diff_hash metrics snapshot approve_token override_token
  [[ "$reviewer" == codex || "$reviewer" == gemini-code-assist ]] || return 2
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || return 2
  [[ "$ROUND_BASE_OID" =~ ^[0-9a-f]{40}$ ]] || return 2
  # Plumbing diff-tree ignores porcelain diff config such as diff.relative, which can hide changes; -M is what git diff does by default.
  # pipefail stays inside each substitution; without it a failed git diff-tree is hashed as an empty one.
  diff_hash="$(set -o pipefail; git diff-tree -r -p -M --binary --no-ext-diff --ignore-submodules=none "$ROUND_BASE_OID" "$head" | node -e '
    const { createHash } = require("node:crypto");
    const chunks = [];
    process.stdin.on("data", chunk => chunks.push(chunk));
    process.stdin.on("end", () => process.stdout.write(createHash("sha256").update(Buffer.concat(chunks)).digest("hex")));
  ')" || return 1
  [[ "$diff_hash" =~ ^[0-9a-f]{64}$ ]] || return 1
  metrics="$(set -o pipefail; git diff-tree -r -M --numstat --no-ext-diff --ignore-submodules=none "$ROUND_BASE_OID" "$head" | node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => {
      let lines = 0;
      let files = 0;
      for (const row of input.split(/\n/)) {
        if (!row) continue;
        const fields = row.split("\t");
        if (fields.length < 3) process.exit(2);
        files += 1;
        if (/^[0-9]+$/.test(fields[0])) lines += Number(fields[0]);
        if (/^[0-9]+$/.test(fields[1])) lines += Number(fields[1]);
      }
      process.stdout.write(`${lines}\t${files}`);
    });
  ')" || return 1
  IFS=$'\t' read -r JHW_PR_APP_CHANGED_LINES JHW_PR_APP_CHANGED_FILES <<<"$metrics"
  [[ "$JHW_PR_APP_CHANGED_LINES" =~ ^[0-9]+$ && "$JHW_PR_APP_CHANGED_FILES" =~ ^[0-9]+$ ]] || return 1
  snapshot="$(printf '%s\0%s\0%s\0%s\0%s\0%s\0%s' \
    v1 "$REPO_NWO" "$PR" "$reviewer" "$head" "$ROUND_BASE_OID" "$diff_hash" | node -e '
      const { createHash } = require("node:crypto");
      const chunks = [];
      process.stdin.on("data", chunk => chunks.push(chunk));
      process.stdin.on("end", () => process.stdout.write(createHash("sha256").update(Buffer.concat(chunks)).digest("hex")));
    ')" || return 1
  [[ "$snapshot" =~ ^[0-9a-f]{64}$ ]] || return 1
  approve_token="$(printf 'standard\0%s' "$snapshot" | node -e '
    const { createHash } = require("node:crypto");
    const chunks = [];
    process.stdin.on("data", chunk => chunks.push(chunk));
    process.stdin.on("end", () => process.stdout.write("app-review-approve-v1-" + createHash("sha256").update(Buffer.concat(chunks)).digest("hex")));
  ')" || return 1
  override_token="$(printf 'override\0%s' "$snapshot" | node -e '
    const { createHash } = require("node:crypto");
    const chunks = [];
    process.stdin.on("data", chunk => chunks.push(chunk));
    process.stdin.on("end", () => process.stdout.write("app-review-override-v1-" + createHash("sha256").update(Buffer.concat(chunks)).digest("hex")));
  ')" || return 1
  JHW_PR_APP_DIFF_HASH="$diff_hash"
  JHW_PR_APP_SNAPSHOT="$snapshot"
  JHW_PR_APP_APPROVAL_TOKEN="$approve_token"
  JHW_PR_APP_OVERRIDE_TOKEN="$override_token"
  export JHW_PR_APP_DIFF_HASH JHW_PR_APP_SNAPSHOT JHW_PR_APP_APPROVAL_TOKEN JHW_PR_APP_OVERRIDE_TOKEN
  export JHW_PR_APP_CHANGED_LINES JHW_PR_APP_CHANGED_FILES
}

jhw_pr_app_comment_rows() {
  local endpoint
  endpoint="repos/$REPO_NWO/issues/$PR/comments?per_page=100"
  "${JHW_PR_GH_BIN:-gh}" api "$endpoint" --paginate \
    --jq '.[] | [.id, .user.login, .created_at, ((.body // "") | @base64)] | @tsv'
}

# Resolve the immutable attempt and its effective result before either consumer uses it.
jhw_pr_app_ledger() {
  node -e '
    const reviewer = process.env.JHW_APP_REVIEWER;
    const actor = process.env.JHW_APP_ACTOR;
    const pr = Number(process.env.JHW_APP_PR);
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => {
      const decode = value => {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error("invalid base64");
        return Buffer.from(value, "base64").toString("utf8");
      };
      const markerState = (body, name) => {
        const matches = [...body.matchAll(new RegExp(`<!-- ${name}:([A-Za-z0-9+/]+=*) -->`, "g"))];
        if (matches.length !== 1) return null;
        return JSON.parse(decode(matches[0][1]));
      };
      const allComments = input.split(/\n/).filter(Boolean).map(line => {
        const fields = line.split("\t");
        if (fields.length !== 4 || !/^[1-9][0-9]*$/.test(fields[0]) ||
            !Number.isSafeInteger(Number(fields[0]))) throw new Error("invalid comment row");
        return { id: Number(fields[0]), actor: fields[1], createdAt: fields[2], body: decode(fields[3]) };
      });
      const comments = allComments.filter(item => item.actor === actor);
      const attempts = new Map();
      const results = new Map();
      const originals = new Map();
      const rechecks = new Map();
      const receiptIds = new Set();
      const sameVerdict = (a, b) => a.status === b.status && a.reason === b.reason &&
        a.blocking_count === b.blocking_count && a.finding_digest === b.finding_digest;
      const otherReviewerRequests = new Set();
      const isLookupFailure = r => r.status === "FAILED" && r.reason === "signal_lookup_failed" &&
        r.blocking_count === 0 && r.finding_digest === "none";
      const isTimeout = r => r.status === "TIMEOUT" && ["none", "review_timeout"].includes(r.reason) &&
        r.blocking_count === 0 && r.finding_digest === "none";
      const isUnanswered = r => isLookupFailure(r) || isTimeout(r);
      const isRecheckVerdict = r => r.reason === "none" && (
        (["CLEAN", "FEEDBACK"].includes(r.status) && r.blocking_count === 0 && r.finding_digest === "none") ||
        (r.status === "FEEDBACK" && r.blocking_count > 0 && /^[0-9a-f]{64}$/.test(r.finding_digest))
      );
      for (const item of comments) {
        const isAttempt = item.body.includes("<!-- jhw-pr:app-review-attempt:v1 -->");
        const isResult = item.body.includes("<!-- jhw-pr:app-review-result:v1 -->");
        if ((isAttempt && isResult) ||
            isAttempt !== item.body.includes("<!-- jhw-pr:app-review-attempt-state:") ||
            isResult !== item.body.includes("<!-- jhw-pr:app-review-result-state:")) throw new Error("incomplete ledger marker");
        if (isAttempt || isResult) {
          if (receiptIds.has(item.id)) throw new Error("duplicate receipt ID");
          receiptIds.add(item.id);
        }
        if (isAttempt) {
          const state = markerState(item.body, "jhw-pr:app-review-attempt-state");
          if (!state) throw new Error("invalid attempt state");
          if (state.reviewer !== reviewer) continue;
          if (state.schema !== 1 || state.pr !== pr ||
              !/^[0-9a-f]{40}$/.test(state.head) || !/^[0-9a-f]{40}$/.test(state.base_oid) ||
              !/^[0-9a-f]{64}$/.test(state.diff_hash) || !/^[0-9a-f]{64}$/.test(state.snapshot) ||
              !state.approval || !["none", "standard", "override"].includes(state.approval.level) ||
              typeof state.approval.token !== "string" || typeof state.approval.reason_b64 !== "string") throw new Error("invalid attempt state");
          const requestMarker = `<!-- jhw-pr:review-request reviewer=${reviewer} head=${state.head} base=${state.base_oid} -->`;
          if (!item.body.includes(requestMarker) || attempts.has(item.id)) throw new Error("invalid attempt marker");
          attempts.set(item.id, { ...item, state });
        }
        if (isResult) {
          const state = markerState(item.body, "jhw-pr:app-review-result-state");
          if (!state) throw new Error("invalid result state");
          if (state.reviewer !== reviewer) {
            otherReviewerRequests.add(state.request_comment_id);
            continue;
          }
          if (state.schema !== 1 || state.pr !== pr ||
              !Number.isSafeInteger(state.request_comment_id) || state.request_comment_id < 1 ||
              !["CLEAN", "FEEDBACK", "FAILED", "TRIGGER_FAILED", "TIMEOUT"].includes(state.status) ||
              !Number.isInteger(state.blocking_count) || state.blocking_count < 0 ||
              !(state.finding_digest === "none" || /^[0-9a-f]{64}$/.test(state.finding_digest)) ||
              !Number.isInteger(state.elapsed_seconds) || state.elapsed_seconds < 0) throw new Error("invalid result state");
          const id = state.request_comment_id;
          const receipt = { id: item.id, state };
          if (Object.hasOwn(state, "supersedes_comment_id")) {
            if (!rechecks.has(id)) rechecks.set(id, []);
            rechecks.get(id).push(receipt);
          } else {
            if (originals.has(id)) throw new Error("duplicate result state");
            originals.set(id, receipt);
          }
        }
      }
      const sameScope = (a, b) => a.head === b.head && a.base_oid === b.base_oid &&
        a.diff_hash === b.diff_hash && a.snapshot === b.snapshot;
      for (const id of otherReviewerRequests) {
        if (attempts.has(id)) throw new Error("result reviewer mismatch");
      }
      for (const [id, original] of originals) {
        const attempt = attempts.get(id);
        if (!attempt || !sameScope(original.state, attempt.state)) throw new Error("orphan result state");
        results.set(id, original.state);
      }
      for (const [id, receipts] of rechecks) {
        const original = originals.get(id);
        if (reviewer !== "codex" || !original || original.id <= id || !isUnanswered(original.state)) throw new Error("invalid recheck");
        let first = receipts[0];
        for (const receipt of receipts) {
          if (receipt.state.supersedes_comment_id !== original.id || receipt.id <= original.id ||
              !sameScope(original.state, receipt.state) || !isRecheckVerdict(receipt.state)) throw new Error("invalid recheck");
          if (!sameVerdict(first.state, receipt.state)) throw new Error("conflicting rechecks");
          if (receipt.id < first.id) first = receipt;
        }
        results.set(id, first.state);
      }
      const originalClean = id => {
        const original = originals.get(id);
        const r = original?.state;
        return original && original.id > id && !rechecks.has(id) && r.status === "CLEAN" &&
          ["none", ""].includes(r.reason) && r.blocking_count === 0 && r.finding_digest === "none";
      };
      if (process.argv[1] === "merge") {
        const marker = `<!-- jhw-pr:review-request reviewer=codex head=${process.env.JHW_APP_HEAD} base=${process.env.JHW_APP_BASE} -->`;
        const matches = comments.filter(item => item.body.includes(marker));
        const id = matches[0]?.id;
        const attempt = attempts.get(id)?.state;
        const expectedId = process.env.JHW_APP_REQUEST_ID;
        if (matches.length !== 1 || !attempt ||
            (expectedId && expectedId !== String(id)) || attempt.head !== process.env.JHW_APP_HEAD ||
            attempt.base_oid !== process.env.JHW_APP_BASE || attempt.diff_hash !== process.env.JHW_PR_APP_DIFF_HASH ||
            attempt.snapshot !== process.env.JHW_PR_APP_SNAPSHOT) throw new Error("missing or mismatched Codex merge receipt");
        const recoveredClean = rechecks.has(id) && results.get(id).status === "CLEAN";
        if (!originalClean(id) && !recoveredClean) throw new Error("Codex receipt is not clean");
        process.stdout.write([id, matches[0].createdAt].join("\t"));
        return;
      }
      if (process.argv[1] === "record") {
        const id = Number(process.env.JHW_APP_REQUEST_ID);
        const requests = comments.filter(item => item.id === id);
        if (requests.length !== 1) throw new Error("request comment missing or ambiguous");
        const request = requests[0];
        const attempt = attempts.get(id);
        const verdict = {
          status: process.env.JHW_APP_STATUS, reason: process.env.JHW_APP_REASON,
          blocking_count: Number(process.env.JHW_APP_BLOCKING_COUNT), finding_digest: process.env.JHW_APP_FINDING_DIGEST,
        };
        const earlier = process.env.JHW_APP_COLLECTED === "earlier";
        const collected = earlier || process.env.JHW_APP_COLLECTED === "true";
        // An earlier request whose answer cannot be tied to it stays open, as if it had no answer yet.
        const refuse = message => {
          if (!earlier) throw new Error(message);
          process.stdout.write("UNCONFIRMED");
        };
        if (collected && (["CLEAN", "FEEDBACK"].includes(verdict.status) || isLookupFailure(verdict))) {
          const marker = `<!-- jhw-pr:review-request reviewer=codex head=${process.env.JHW_APP_HEAD} base=${process.env.JHW_APP_BASE} -->`;
          if (!request.body.includes(marker) || comments.filter(c => c.body.includes(marker)).length !== 1 ||
              request.createdAt !== process.env.JHW_APP_REQUESTED_AT ||
              (attempt && (attempt.state.head !== process.env.JHW_APP_HEAD || attempt.state.base_oid !== process.env.JHW_APP_BASE))) {
            return refuse("collector scope mismatch");
          }
        }
        if (!attempt) {
          if (request.body.includes("<!-- jhw-pr:app-review-attempt:v1 -->") || results.has(id)) throw new Error("request mismatch");
          process.stdout.write("LEGACY");
          return;
        }
        const existing = results.get(id);
        if (existing && (sameVerdict(existing, verdict) || (isTimeout(existing) && isTimeout(verdict)))) {
          if (rechecks.has(id) && (existing.head !== process.env.JHW_APP_HEAD ||
              existing.base_oid !== process.env.JHW_APP_BASE)) throw new Error("recheck scope mismatch");
          process.stdout.write(rechecks.has(id) ? "RECHECKED" : "EXISTING");
          return;
        }
        if (existing && !(collected && reviewer === "codex" && !rechecks.has(id) &&
            originals.get(id).id > id && isUnanswered(existing) && isRecheckVerdict(verdict))) throw new Error("result conflict");
        if ((existing || earlier) && verdict.status === "CLEAN") {
          // A +1 on the PR names no commit. Record a late clean answer only when Codex said that it reviewed this head.
          const { head, base_oid } = attempt.state;
          const later = allComments.filter(item => item.id > id);
          const confirmed = process.env.JHW_APP_HEAD_CONFIRMED === "true" ||
            later.some(item => item.actor === process.env.JHW_APP_CODEX_LOGIN &&
              [...item.body.matchAll(/\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`/g)].some(match => head.startsWith(match[1])));
          // Codex never names the base, so a later request for another base leaves the answer open, whoever asked.
          const otherBase = later.some(item =>
            [...item.body.matchAll(/<!-- jhw-pr:review-request reviewer=codex head=[0-9a-f]{40} base=([0-9a-f]{40}) -->/g)].some(match => match[1] !== base_oid));
          if (!confirmed || otherBase) return refuse("late clean answer is not confirmed for this head and base");
        }
        const state = attempt.state;
        process.stdout.write(["CREATE", state.head, state.base_oid, state.diff_hash, state.snapshot,
          request.createdAt, existing ? originals.get(id).id : "-"].join("\t"));
        return;
      }
      let completed = 0;
      let providerFailures = 0;
      let timeouts = 0;
      let pending = 0;
      const expiredPending = [];
      const openRequests = [];
      let elapsed = 0;
      let latestNormal = null;
      const previousDigests = new Set();
      for (const attempt of attempts.values()) {
        const result = results.get(attempt.id);
        if (!result) {
          pending += 1;
          openRequests.push([attempt.id, attempt.state.head, attempt.state.base_oid, attempt.createdAt].join("|"));
          const createdEpoch = Date.parse(attempt.createdAt) / 1000;
          if (!Number.isInteger(createdEpoch)) throw new Error("invalid attempt timestamp");
          if (Number(process.env.JHW_APP_NOW_EPOCH) - createdEpoch >= Number(process.env.JHW_APP_TIMEOUT_SECONDS)) {
            expiredPending.push(attempt.id);
          }
          continue;
        }
        elapsed += result.elapsed_seconds;
        if (result.status === "CLEAN" || result.status === "FEEDBACK") {
          completed += 1;
          if (!latestNormal || Date.parse(attempt.createdAt) >= Date.parse(latestNormal.attempt.createdAt)) {
            if (latestNormal && latestNormal.result.finding_digest !== "none") previousDigests.add(latestNormal.result.finding_digest);
            latestNormal = { attempt, result };
          } else if (result.finding_digest !== "none") previousDigests.add(result.finding_digest);
        } else if (result.status === "TIMEOUT") {
          timeouts += 1;
        } else if (/(provider|quota|usage|connector|reviewer_response_failed)/i.test(result.reason || "")) {
          providerFailures += 1;
        }
      }
      const remaining = latestNormal ? latestNormal.result.blocking_count : 0;
      let novelty = "none";
      if (latestNormal && latestNormal.result.finding_digest !== "none") {
        novelty = previousDigests.has(latestNormal.result.finding_digest) ? "repeated" : "new_or_changed";
      }
      const latestOriginalClean = reviewer === "codex" ? originalClean(latestNormal?.attempt.id) :
        latestNormal?.result.status === "CLEAN" && remaining === 0;
      process.stdout.write([attempts.size, completed, providerFailures, timeouts, pending, remaining, novelty, elapsed,
        expiredPending.length > 0 ? expiredPending.join(",") : "-", latestNormal?.result.status ?? "none",
        latestOriginalClean ? "true" : "false", openRequests.length > 0 ? openRequests.join(",") : "-"].join("\t"));
    });
  ' "${1}"
}

# Read the same actor-scoped ledger even when merge resumes in a fresh shell, then ask Codex's
# live signals once more: a recorded CLEAN does not show a finding that arrived after it.
jhw_pr_verify_codex_merge_receipt() (
  set -o pipefail
  local PR="${1}" head="${2}" ROUND_BASE_OID="${3}" actor raw request
  actor="$("${JHW_PR_GH_BIN:-gh}" api user --jq '.login')" || return 1
  [[ "$actor" =~ ^[A-Za-z0-9-]+$ ]] || return 1
  jhw_pr_app_snapshot codex "$head" || return 1
  raw="$(jhw_pr_app_comment_rows)" || return 1
  request="$(JHW_APP_REVIEWER=codex JHW_APP_ACTOR="$actor" JHW_APP_PR="$PR" \
    JHW_APP_HEAD="$head" JHW_APP_BASE="$ROUND_BASE_OID" JHW_APP_REQUEST_ID="${SHIP_CODEX_REQUEST_COMMENT_ID:-}" \
    jhw_pr_app_ledger merge <<<"$raw")" || return 1
  IFS=$'\t' read -r SHIP_CODEX_REQUEST_COMMENT_ID SHIP_CODEX_REQUESTED_AT <<<"$request"
  ROUND_HEAD="$head"
  SHIP_CODEX_TARGET_HEAD="$head"
  SHIP_CODEX_TARGET_BASE_OID="$ROUND_BASE_OID"
  SHIP_CODEX_TRIGGER_STATUS=STARTED
  # The caller's shell may still hold an earlier CLEAN.
  SHIP_CODEX_REVIEW_STATUS=''
  _ship_codex_signal_status
  [[ "$SHIP_CODEX_REVIEW_STATUS" == CLEAN ]] || {
    echo "Codex is not CLEAN at merge time: ${SHIP_CODEX_REVIEW_STATUS:-UNKNOWN}/${SHIP_CODEX_REVIEW_REASON:-none}" >&2
    return 1
  }
)

jhw_pr_app_budget_load() {
  local reviewer="${1}" actor="${2}" raw parsed now_epoch
  local attempts completed provider_failures timeouts pending remaining novelty elapsed expired_pending latest_status original_clean open_requests extra
  local open_request='[1-9][0-9]*\|[0-9a-f]{40}\|[0-9a-f]{40}\|[0-9TZ:-]+'
  now_epoch="$(ship_now_epoch)" || return 1
  raw="$(jhw_pr_app_comment_rows 2>/dev/null)" || return 1
  parsed="$(printf '%s\n' "$raw" | JHW_APP_REVIEWER="$reviewer" JHW_APP_ACTOR="$actor" JHW_APP_PR="$PR" \
    JHW_APP_NOW_EPOCH="$now_epoch" JHW_APP_TIMEOUT_SECONDS="$(( SHIP_TIMEOUT_MIN * 60 ))" jhw_pr_app_ledger budget)" || return 1
  IFS=$'\t' read -r attempts completed provider_failures timeouts pending remaining novelty elapsed expired_pending latest_status original_clean open_requests extra <<<"$parsed"
  [[ "$attempts" =~ ^[0-9]+$ && "$completed" =~ ^[0-9]+$ && "$provider_failures" =~ ^[0-9]+$ &&
    "$timeouts" =~ ^[0-9]+$ && "$pending" =~ ^[0-9]+$ && "$remaining" =~ ^[0-9]+$ &&
    "$novelty" =~ ^(none|repeated|new_or_changed)$ && "$elapsed" =~ ^[0-9]+$ &&
    "$expired_pending" =~ ^(-|[1-9][0-9]*(,[1-9][0-9]*)*)$ && "$latest_status" =~ ^(none|CLEAN|FEEDBACK)$ &&
    "$original_clean" =~ ^(true|false)$ && "$open_requests" =~ ^(-|$open_request(,$open_request)*)$ && -z "$extra" ]] || return 1
  JHW_PR_APP_ATTEMPTS="$attempts"
  JHW_PR_APP_COMPLETED="$completed"
  JHW_PR_APP_PROVIDER_FAILURES="$provider_failures"
  JHW_PR_APP_TIMEOUTS="$timeouts"
  JHW_PR_APP_PENDING="$pending"
  JHW_PR_APP_LATEST_NORMAL_STATUS="$latest_status"
  JHW_PR_APP_LATEST_ORIGINAL_CLEAN="$original_clean"
  JHW_PR_APP_REMAINING_BLOCKERS="$remaining"
  JHW_PR_APP_NOVELTY="$novelty"
  JHW_PR_APP_ELAPSED_SECONDS="$elapsed"
  JHW_PR_APP_EXPIRED_PENDING="$expired_pending"
  JHW_PR_APP_OPEN_REQUESTS="$open_requests"
  JHW_PR_APP_BUDGET_SUMMARY="attempts=$attempts completed=$completed provider_failures=$provider_failures timeouts=$timeouts remaining_blockers=$remaining novelty=$novelty changed_lines=$JHW_PR_APP_CHANGED_LINES changed_files=$JHW_PR_APP_CHANGED_FILES elapsed_seconds=$elapsed"
  export JHW_PR_APP_ATTEMPTS JHW_PR_APP_COMPLETED JHW_PR_APP_PROVIDER_FAILURES JHW_PR_APP_TIMEOUTS
  export JHW_PR_APP_PENDING JHW_PR_APP_REMAINING_BLOCKERS JHW_PR_APP_NOVELTY JHW_PR_APP_ELAPSED_SECONDS
  export JHW_PR_APP_EXPIRED_PENDING JHW_PR_APP_OPEN_REQUESTS JHW_PR_APP_LATEST_NORMAL_STATUS
  export JHW_PR_APP_BUDGET_SUMMARY
}

jhw_pr_app_budget_blocked() {
  JHW_PR_APP_BUDGET_STATUS="${1}"
  JHW_PR_APP_REQUEST_STATUS="${1}"
  JHW_PR_APP_REQUEST_REASON="${2}"
  JHW_PR_APP_REQUEST_COMMENT_ID=""
  JHW_PR_APP_REQUESTED_AT=""
  JHW_PR_APP_REQUEST_BASE_OID=""
  JHW_PR_APP_REQUEST_CREATED=false
  export JHW_PR_APP_BUDGET_STATUS JHW_PR_APP_REQUEST_REASON
  echo "${1}: ${2}; ${JHW_PR_APP_BUDGET_SUMMARY:-budget unavailable}" >&2
  return 4
}

# Record the answer to an earlier Codex request that has no result yet. A request without an answer stays open.
# The subshell keeps the coordinates of the new round. Returns 3 when the answer could not be read.
_jhw_pr_settle_earlier_codex_request() (
  SHIP_CODEX_REQUEST_COMMENT_ID="${1}"
  ROUND_HEAD="${2}"
  ROUND_BASE_OID="${3}"
  SHIP_CODEX_REQUESTED_AT="${4}"
  SHIP_CODEX_TARGET_HEAD="$ROUND_HEAD"
  SHIP_CODEX_TARGET_BASE_OID="$ROUND_BASE_OID"
  SHIP_CODEX_TRIGGER_STATUS=STARTED
  _ship_codex_signal_status earlier
  case "$SHIP_CODEX_REVIEW_STATUS/$SHIP_CODEX_REVIEW_REASON" in
    CLEAN/|FEEDBACK/|FAILED/reviewer_response_failed) _ship_codex_record_signal earlier ;;
    FAILED/signal_lookup_failed) return 3 ;;
  esac
)

jhw_pr_app_budget_gate() {
  local reviewer="${1}" actor="${2}" expected reason reason_bytes request_id head base_oid requested_at settle_rc
  jhw_pr_app_snapshot "$reviewer" "${3}" || {
    echo "the App review snapshot could not be built; if git reports a missing object, run git fetch origin $ROUND_BASE_OID and request the review again" >&2
    jhw_pr_app_request_failed snapshot_failed
    return
  }
  jhw_pr_app_budget_load "$reviewer" "$actor" || {
    jhw_pr_app_request_failed budget_ledger_invalid
    return
  }
  # A missing result does not mean a missing answer: the session may have ended or pushed before it collected the answer.
  if [[ "$reviewer" == codex && "$JHW_PR_APP_OPEN_REQUESTS" != - ]]; then
    while IFS='|' read -r request_id head base_oid requested_at; do
      _jhw_pr_settle_earlier_codex_request "$request_id" "$head" "$base_oid" "$requested_at" && settle_rc=0 || settle_rc=$?
      case "$settle_rc" in
        0) ;;
        3) jhw_pr_app_request_failed earlier_answer_unread; return ;;
        *) jhw_pr_app_request_failed earlier_answer_unrecorded; return ;;
      esac
    done < <(tr ',' '\n' <<<"$JHW_PR_APP_OPEN_REQUESTS")
    jhw_pr_app_budget_load "$reviewer" "$actor" || {
      jhw_pr_app_request_failed budget_ledger_invalid
      return
    }
  fi
  if [[ "$JHW_PR_APP_EXPIRED_PENDING" != - ]]; then
    while IFS= read -r request_id; do
      [[ -n "$request_id" ]] || continue
      jhw_pr_record_app_review_result "$reviewer" "$request_id" TIMEOUT review_timeout 0 none || {
        jhw_pr_app_request_failed timeout_receipt_failed
        return
      }
    done < <(tr ',' '\n' <<<"$JHW_PR_APP_EXPIRED_PENDING")
    jhw_pr_app_budget_load "$reviewer" "$actor" || {
      jhw_pr_app_request_failed budget_ledger_invalid
      return
    }
  fi
  JHW_PR_APP_BUDGET_STATUS=ALLOWED
  JHW_PR_APP_APPROVAL_LEVEL=none
  JHW_PR_APP_APPROVAL_REASON_B64=''
  if (( JHW_PR_APP_PENDING > 0 )); then
    jhw_pr_app_budget_blocked PENDING app_review_pending
    return
  fi
  if (( JHW_PR_APP_COMPLETED >= 5 )); then
    expected="$reviewer:$JHW_PR_APP_OVERRIDE_TOKEN"
    if [[ -z "${JHW_PR_APP_REVIEW_OVERRIDE:-}" ]]; then
      jhw_pr_app_budget_blocked OVERRIDE_REQUIRED app_review_override_required
      return
    fi
    if [[ "$JHW_PR_APP_REVIEW_OVERRIDE" != "$expected" ]]; then
      jhw_pr_app_budget_blocked OVERRIDE_REQUIRED app_review_override_stale
      return
    fi
    reason="${JHW_PR_APP_REVIEW_OVERRIDE_REASON:-}"
    reason_bytes="$(printf '%s' "$reason" | node -e '
      const chunks = [];
      process.stdin.on("data", chunk => chunks.push(chunk));
      process.stdin.on("end", () => process.stdout.write(String(Buffer.concat(chunks).length)));
    ')" || return 1
    if [[ -z "$reason" || "$reason" == *$'\n'* || "$reason" == *$'\r'* ||
      ! "$reason_bytes" =~ ^[0-9]+$ || "$reason_bytes" -gt 512 ]]; then
      jhw_pr_app_budget_blocked OVERRIDE_REQUIRED app_review_override_reason_required
      return
    fi
    JHW_PR_APP_APPROVAL_LEVEL=override
    JHW_PR_APP_APPROVAL_REASON_B64="$(printf '%s' "$reason" | node -e '
      const chunks = [];
      process.stdin.on("data", chunk => chunks.push(chunk));
      process.stdin.on("end", () => process.stdout.write(Buffer.concat(chunks).toString("base64")));
    ')" || return 1
  elif (( JHW_PR_APP_COMPLETED >= 3 )); then
    expected="$reviewer:$JHW_PR_APP_APPROVAL_TOKEN"
    if [[ -z "${JHW_PR_APP_REVIEW_APPROVAL:-}" ]]; then
      if [[ "$JHW_PR_APP_LATEST_ORIGINAL_CLEAN" == true ]]; then
        jhw_pr_app_budget_blocked STOP_RECOMMENDED app_review_not_worthwhile
      else
        jhw_pr_app_budget_blocked APPROVAL_REQUIRED app_review_approval_required
      fi
      return
    fi
    if [[ "$JHW_PR_APP_REVIEW_APPROVAL" != "$expected" ]]; then
      jhw_pr_app_budget_blocked APPROVAL_REQUIRED app_review_approval_stale
      return
    fi
    JHW_PR_APP_APPROVAL_LEVEL=standard
  fi
  export JHW_PR_APP_BUDGET_STATUS JHW_PR_APP_APPROVAL_LEVEL JHW_PR_APP_APPROVAL_REASON_B64
}

jhw_pr_app_request_failed() {
  JHW_PR_APP_REQUEST_STATUS=TRIGGER_FAILED
  JHW_PR_APP_REQUEST_REASON="${1}"
  JHW_PR_APP_REQUEST_COMMENT_ID=""
  JHW_PR_APP_REQUESTED_AT=""
  JHW_PR_APP_REQUEST_BASE_OID=""
  JHW_PR_APP_REQUEST_CREATED=false
  echo "TRIGGER_FAILED: ${1}" >&2
  return 1
}

jhw_pr_request_app_review() {
  local reviewer="${1}" head="${2}" command actor marker body endpoint query raw line attempt_state approval_token
  local id created_at extra
  local -a matches=()

  [[ "$REPO_NWO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || {
    echo "invalid REPO_NWO" >&2
    return 2
  }
  [[ "$PR" =~ ^[1-9][0-9]*$ ]] || { echo "invalid PR" >&2; return 2; }
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid review head" >&2; return 2; }
  [[ "$ROUND_BASE_OID" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid review base OID" >&2; return 2; }
  [[ "$reviewer" != gemini-assist ]] || reviewer=gemini-code-assist
  case "$reviewer" in
    codex) command='@codex review' ;;
    gemini-code-assist)
      if ! jhw_pr_gemini_code_assist_enabled; then
        jhw_pr_app_request_failed policy_disabled
        return
      fi
      if jhw_pr_repo_has_app_canary gemini-code-assist >/dev/null; then
        :
      elif (( $? == 3 )); then
        jhw_pr_app_request_failed canary_unavailable
        return
      else
        jhw_pr_app_request_failed canary_check_failed
        return
      fi
      command='/gemini review'
      ;;
    *) echo "unsupported PR App reviewer" >&2; return 2 ;;
  esac

  JHW_PR_APP_REQUEST_STATUS=""
  JHW_PR_APP_REQUEST_REASON=""
  JHW_PR_APP_REQUEST_COMMENT_ID=""
  JHW_PR_APP_REQUESTED_AT=""
  JHW_PR_APP_REQUEST_BASE_OID=""
  JHW_PR_APP_REQUEST_CREATED=false
  actor="$(gh api user --jq '.login' 2>/dev/null)" || {
    jhw_pr_app_request_failed actor_lookup_failed
    return
  }
  [[ "$actor" =~ ^[A-Za-z0-9-]+$ ]] || {
    jhw_pr_app_request_failed invalid_actor
    return
  }

  marker="<!-- jhw-pr:review-request reviewer=${reviewer} head=${head} base=${ROUND_BASE_OID} -->"
  endpoint="repos/$REPO_NWO/issues/$PR/comments?per_page=100"
  query=".[] | select(.user.login == \"$actor\" and ((.body // \"\") | contains(\"$marker\"))) | [.id, .created_at] | @tsv"
  raw="$(gh api "$endpoint" --paginate --jq "$query" 2>/dev/null)" || {
    jhw_pr_app_request_failed request_lookup_failed
    return
  }
  if [[ -n "$raw" ]]; then
    while IFS= read -r line; do
      [[ -n "$line" ]] || continue
      matches[${#matches[@]}]="$line"
    done <<<"$raw"
  fi

  case "${#matches[@]}" in
    0)
      jhw_pr_app_budget_gate "$reviewer" "$actor" "$head" || return
      approval_token=''
      [[ "$JHW_PR_APP_APPROVAL_LEVEL" != standard ]] || approval_token="$JHW_PR_APP_APPROVAL_TOKEN"
      [[ "$JHW_PR_APP_APPROVAL_LEVEL" != override ]] || approval_token="$JHW_PR_APP_OVERRIDE_TOKEN"
      attempt_state="$(JHW_APP_REVIEWER="$reviewer" JHW_APP_PR="$PR" JHW_APP_HEAD="$head" \
        JHW_APP_BASE="$ROUND_BASE_OID" JHW_APP_DIFF_HASH="$JHW_PR_APP_DIFF_HASH" \
        JHW_APP_SNAPSHOT="$JHW_PR_APP_SNAPSHOT" JHW_APP_APPROVAL_LEVEL="$JHW_PR_APP_APPROVAL_LEVEL" \
        JHW_APP_APPROVAL_TOKEN="$approval_token" JHW_APP_APPROVAL_REASON_B64="$JHW_PR_APP_APPROVAL_REASON_B64" node -e '
          const state = {
            schema: 1,
            reviewer: process.env.JHW_APP_REVIEWER,
            pr: Number(process.env.JHW_APP_PR),
            head: process.env.JHW_APP_HEAD,
            base_oid: process.env.JHW_APP_BASE,
            diff_hash: process.env.JHW_APP_DIFF_HASH,
            snapshot: process.env.JHW_APP_SNAPSHOT,
            approval: {
              level: process.env.JHW_APP_APPROVAL_LEVEL,
              token: process.env.JHW_APP_APPROVAL_TOKEN,
              reason_b64: process.env.JHW_APP_APPROVAL_REASON_B64,
            },
          };
          process.stdout.write(Buffer.from(JSON.stringify(state)).toString("base64"));
        ')" || return 1
      body="$command

$marker
<!-- jhw-pr:app-review-attempt:v1 -->
<!-- jhw-pr:app-review-attempt-state:$attempt_state -->"
      raw="$(gh api "$endpoint" -X POST -f "body=$body" --jq '[.id, .created_at] | @tsv' 2>/dev/null)" || {
        jhw_pr_app_request_failed request_post_failed
        return
      }
      matches=()
      if [[ -n "$raw" ]]; then
        while IFS= read -r line; do
          [[ -n "$line" ]] || continue
          matches[${#matches[@]}]="$line"
        done <<<"$raw"
      fi
      JHW_PR_APP_REQUEST_CREATED=true
      ;;
    1) ;;
    *)
      jhw_pr_app_request_failed duplicate_request_marker
      return
      ;;
  esac

  [[ "${#matches[@]}" -eq 1 ]] || {
    jhw_pr_app_request_failed invalid_request_response
    return
  }
  IFS=$'\t' read -r id created_at extra <<<"${matches[0]}"
  [[ "$id" =~ ^[1-9][0-9]*$ && -n "$created_at" && -z "$extra" ]] || {
    jhw_pr_app_request_failed invalid_request_response
    return
  }
  ship_timestamp_epoch "$created_at" >/dev/null || {
    jhw_pr_app_request_failed invalid_request_timestamp
    return
  }

  JHW_PR_APP_REQUEST_STATUS=STARTED
  JHW_PR_APP_REQUEST_COMMENT_ID="$id"
  JHW_PR_APP_REQUESTED_AT="$created_at"
  JHW_PR_APP_REQUEST_REVIEWER="$reviewer"
  JHW_PR_APP_REQUEST_HEAD="$head"
  JHW_PR_APP_REQUEST_BASE_OID="$ROUND_BASE_OID"
}

jhw_pr_app_recheck_scope() {
  local head base_oid
  head="$("${JHW_PR_GH_BIN:-gh}" pr view "$PR" --repo "$REPO_NWO" --json headRefOid -q .headRefOid)" || return 1
  base_oid="$("${JHW_PR_GH_BIN:-gh}" pr view "$PR" --repo "$REPO_NWO" --json baseRefOid -q .baseRefOid)" || return 1
  [[ "$head" == "${1}" && "$base_oid" == "${2}" ]]
}

jhw_pr_record_app_review_result() {
  (( $# == 6 )) || return 2
  _jhw_pr_record_app_review_result "$@" false
}

_jhw_pr_record_app_review_result() {
  local reviewer="${1}" request_id="${2}" status="${3}" reason="${4}" blocking_count="${5}" finding_digest="${6}"
  local actor endpoint raw parsed action head base_oid diff_hash snapshot requested_at elapsed state_b64 body
  local supersedes collected="${7}"
  [[ "$reviewer" != gemini-assist ]] || reviewer=gemini-code-assist
  [[ "$reviewer" == codex || "$reviewer" == gemini-code-assist ]] || return 2
  [[ "$request_id" =~ ^[1-9][0-9]*$ ]] || return 2
  [[ "$status" =~ ^(CLEAN|FEEDBACK|FAILED|TRIGGER_FAILED|TIMEOUT)$ ]] || return 2
  [[ "$reason" =~ ^[A-Za-z0-9_.:-]*$ ]] || return 2
  [[ "$blocking_count" =~ ^[0-9]+$ ]] || return 2
  [[ "$finding_digest" == none || "$finding_digest" =~ ^[0-9a-f]{64}$ ]] || return 2
  actor="$("${JHW_PR_GH_BIN:-gh}" api user --jq '.login' 2>/dev/null)" || return 1
  [[ "$actor" =~ ^[A-Za-z0-9-]+$ ]] || return 1
  endpoint="repos/$REPO_NWO/issues/$PR/comments?per_page=100"
  raw="$(jhw_pr_app_comment_rows 2>/dev/null)" || return 1
  # Only the collector can request a correction to an existing lookup failure or timeout.
  local -x JHW_APP_REVIEWER="$reviewer" JHW_APP_ACTOR="$actor" JHW_APP_PR="$PR"
  local -x JHW_APP_REQUEST_ID="$request_id" JHW_APP_STATUS="$status" JHW_APP_REASON="$reason"
  local -x JHW_APP_BLOCKING_COUNT="$blocking_count" JHW_APP_FINDING_DIGEST="$finding_digest"
  local -x JHW_APP_COLLECTED="$collected" JHW_APP_HEAD="${ROUND_HEAD:-}" JHW_APP_BASE="${ROUND_BASE_OID:-}"
  local -x JHW_APP_REQUESTED_AT="${SHIP_CODEX_REQUESTED_AT:-}" JHW_APP_CODEX_LOGIN="${SHIP_CODEX_LOGIN:-}"
  local -x JHW_APP_HEAD_CONFIRMED="${SHIP_CODEX_HEAD_CONFIRMED:-false}"
  parsed="$(jhw_pr_app_ledger record <<<"$raw")" || return 1
  [[ "$parsed" != EXISTING && "$parsed" != LEGACY && "$parsed" != UNCONFIRMED ]] || return 0
  if [[ "$parsed" == RECHECKED ]]; then
    jhw_pr_app_recheck_scope "$ROUND_HEAD" "$ROUND_BASE_OID"
    return
  fi
  IFS=$'\t' read -r action head base_oid diff_hash snapshot requested_at supersedes <<<"$parsed"
  [[ "$action" == CREATE && "$head" =~ ^[0-9a-f]{40}$ && "$base_oid" =~ ^[0-9a-f]{40}$ &&
    "$diff_hash" =~ ^[0-9a-f]{64}$ && "$snapshot" =~ ^[0-9a-f]{64}$ ]] || return 1
  if [[ "$supersedes" != - ]]; then
    [[ "$supersedes" =~ ^[1-9][0-9]*$ ]] || return 1
    jhw_pr_app_recheck_scope "$head" "$base_oid" || return 1
  fi
  elapsed="$(( $(ship_now_epoch) - $(ship_timestamp_epoch "$requested_at") ))" || return 1
  (( elapsed >= 0 )) || elapsed=0
  state_b64="$(JHW_APP_HEAD="$head" JHW_APP_BASE="$base_oid" JHW_APP_DIFF_HASH="$diff_hash" JHW_APP_SNAPSHOT="$snapshot" \
    JHW_APP_ELAPSED="$elapsed" JHW_APP_SUPERSEDES="$supersedes" node -e '
      const state = {
        schema: 1, reviewer: process.env.JHW_APP_REVIEWER, pr: Number(process.env.JHW_APP_PR),
        request_comment_id: Number(process.env.JHW_APP_REQUEST_ID), head: process.env.JHW_APP_HEAD,
        base_oid: process.env.JHW_APP_BASE, diff_hash: process.env.JHW_APP_DIFF_HASH,
        snapshot: process.env.JHW_APP_SNAPSHOT, status: process.env.JHW_APP_STATUS,
        reason: process.env.JHW_APP_REASON, blocking_count: Number(process.env.JHW_APP_BLOCKING_COUNT),
        finding_digest: process.env.JHW_APP_FINDING_DIGEST, elapsed_seconds: Number(process.env.JHW_APP_ELAPSED),
      };
      if (process.env.JHW_APP_SUPERSEDES !== "-") state.supersedes_comment_id = Number(process.env.JHW_APP_SUPERSEDES);
      process.stdout.write(Buffer.from(JSON.stringify(state)).toString("base64"));
    ')" || return 1
  body="<!-- jhw-pr:app-review-result:v1 -->
<!-- jhw-pr:app-review-result-state:$state_b64 -->"
  "${JHW_PR_GH_BIN:-gh}" api "$endpoint" -X POST -f "body=$body" --jq '[.id, .created_at] | @tsv' >/dev/null || return 1
  if [[ "$supersedes" != - ]]; then
    raw="$(jhw_pr_app_comment_rows)" || return 1
    [[ "$(jhw_pr_app_ledger record <<<"$raw")" == RECHECKED ]] || return 1
    jhw_pr_app_recheck_scope "$head" "$base_oid" || return 1
  fi
}

ship_write_codex_trigger_state() {
  local requested_state="${SHIP_ROUND_STATE_FILE:-}" state_dir state_name state_path
  local temp_state='' old_umask create_status
  [[ -n "$requested_state" && "$requested_state" == /* && "$requested_state" != / ]] || return 1
  state_dir="${requested_state%/*}"
  state_name="${requested_state##*/}"
  [[ -n "$state_dir" && "$state_dir" != / && -d "$state_dir" ]] || return 1
  [[ -n "$state_name" && "$state_name" != . && "$state_name" != .. &&
    "$state_name" != *$'\n'* && "$state_name" != *$'\r'* ]] || return 1
  state_dir="$(cd -P -- "$state_dir" 2>/dev/null && pwd -P)" || return 1
  [[ -n "$state_dir" && "$state_dir" == /* && "$state_dir" != / ]] || return 1
  state_path="$state_dir/$state_name"
  [[ ! -L "$state_path" ]] || return 1
  [[ ! -e "$state_path" || -f "$state_path" ]] || return 1
  old_umask="$(umask)" || return 1
  umask 077
  temp_state="$(mktemp "$state_dir/.${state_name}.XXXXXXXX")"
  create_status=$?
  umask "$old_umask" || {
    (( create_status != 0 )) || rm -f -- "$temp_state"
    return 1
  }
  (( create_status == 0 )) || return 1
  [[ "${temp_state%/*}" == "$state_dir" && -f "$temp_state" && ! -L "$temp_state" ]] || {
    [[ -n "$temp_state" && ! -L "$temp_state" ]] && rm -f -- "$temp_state"
    return 1
  }
  chmod 600 -- "$temp_state" || { rm -f -- "$temp_state"; return 1; }
  {
    printf 'round=%s\n' "$ROUND"
    printf 'reviewer=codex\n'
    printf 'status=%s\n' "$SHIP_CODEX_TRIGGER_STATUS"
    printf 'reason=%s\n' "${SHIP_CODEX_TRIGGER_REASON:-}"
    printf 'request_comment_id=%s\n' "${SHIP_CODEX_REQUEST_COMMENT_ID:-}"
    printf 'requested_at=%s\n' "${SHIP_CODEX_REQUESTED_AT:-}"
    printf 'target_head=%s\n' "$ROUND_HEAD"
    printf 'target_base_oid=%s\n' "$ROUND_BASE_OID"
  } >"$temp_state" || { rm -f -- "$temp_state"; return 1; }
  [[ ! -L "$state_path" ]] || { rm -f -- "$temp_state"; return 1; }
  [[ ! -e "$state_path" || -f "$state_path" ]] || { rm -f -- "$temp_state"; return 1; }
  mv -f -- "$temp_state" "$state_path" || { rm -f -- "$temp_state"; return 1; }
  [[ -f "$state_path" && ! -L "$state_path" ]] || return 1
  SHIP_ROUND_STATE_FILE="$state_path"
  export SHIP_ROUND_STATE_FILE
}

jhw_pr_request_eligible_apps() {
  local head="${1}" eligible="${2}" reviewer status reason comment_id requested_at base_oid created request_rc
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || return 2
  if grep -Fqx -- codex <<<"$eligible"; then
    case "${JHW_PR_CODEX_APP_ACTOR:-$SHIP_CODEX_LOGIN}" in
      chatgpt-codex-connector|chatgpt-codex-connector'[bot]')
        SHIP_CODEX_LOGIN="${JHW_PR_CODEX_APP_ACTOR:-$SHIP_CODEX_LOGIN}"
        ;;
      *) return 2 ;;
    esac
  fi
  JHW_PR_APP_REQUEST_RESULTS=''
  while IFS= read -r reviewer; do
    [[ -n "$reviewer" ]] || continue
    [[ "$reviewer" != gemini-assist ]] || reviewer=gemini-code-assist
    case "$reviewer" in
      codex)
        jhw_pr_request_app_review codex "$head" && request_rc=0 || request_rc=$?
        ;;
      gemini-code-assist)
        jhw_pr_request_app_review gemini-code-assist "$head" && request_rc=0 || request_rc=$?
        ;;
      *) return 2 ;;
    esac
    status="${JHW_PR_APP_REQUEST_STATUS:-FAILED}"
    reason="${JHW_PR_APP_REQUEST_REASON:--}"
    comment_id="${JHW_PR_APP_REQUEST_COMMENT_ID:--}"
    requested_at="${JHW_PR_APP_REQUESTED_AT:--}"
    base_oid="${JHW_PR_APP_REQUEST_BASE_OID:--}"
    created="${JHW_PR_APP_REQUEST_CREATED:-false}"
    [[ -z "$JHW_PR_APP_REQUEST_RESULTS" ]] || JHW_PR_APP_REQUEST_RESULTS+=$'\n'
    JHW_PR_APP_REQUEST_RESULTS+="$reviewer"$'\t'"$status"$'\t'"$reason"$'\t'"$comment_id"$'\t'"$requested_at"$'\t'"$created"$'\t'"$head"$'\t'"$base_oid"
    if (( request_rc != 0 )); then
      export JHW_PR_APP_REQUEST_RESULTS
      (( request_rc == 4 )) && return 4
      return "$request_rc"
    fi
    if [[ "$reviewer" == codex ]]; then
      case "$status" in STARTED|TRIGGER_FAILED) ;; *) return 1 ;; esac
      SHIP_CODEX_TRIGGER_STATUS="$status"
      SHIP_CODEX_TRIGGER_REASON="${JHW_PR_APP_REQUEST_REASON:-}"
      SHIP_CODEX_REQUEST_COMMENT_ID="${JHW_PR_APP_REQUEST_COMMENT_ID:-}"
      SHIP_CODEX_REQUESTED_AT="${JHW_PR_APP_REQUESTED_AT:-}"
      SHIP_CODEX_TARGET_HEAD="$head"
      SHIP_CODEX_TARGET_BASE_OID="${JHW_PR_APP_REQUEST_BASE_OID:-}"
      SHIP_CODEX_REQUEST_CREATED="$created"
      if [[ -n "${SHIP_ROUND_STATE_FILE:-}" ]]; then
        ship_write_codex_trigger_state || return 1
      fi
    fi
  done <<<"$eligible"
  export JHW_PR_APP_REQUEST_RESULTS
  return 0
}

jhw_pr_verified_head_ref() {
  local head="${1}" raw remote_head head_ref is_cross extra verified_ref
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || return 2
  raw="$(gh pr view "$PR" --repo "$REPO_NWO" \
    --json headRefOid,headRefName,isCrossRepository \
    --jq '[.headRefOid, .headRefName, (.isCrossRepository | tostring)] | @tsv')" || raw=''
  IFS=$'\t' read -r remote_head head_ref is_cross extra <<<"$raw"
  [[ "$remote_head" =~ ^[0-9a-f]{40}$ && "$is_cross" =~ ^(true|false)$ && -z "$extra" ]] || {
    echo "PR head could not be read; nothing was merged" >&2
    return 1
  }
  [[ "$remote_head" == "$head" ]] || { echo "PR head changed after review" >&2; return 3; }
  [[ "$is_cross" == false ]] || { echo "PR head is in another repository" >&2; return 3; }
  verified_ref="$(git check-ref-format --branch "$head_ref" 2>/dev/null)" || return 1
  [[ "$verified_ref" == "$head_ref" ]] || return 1
  printf '%s\n' "$head_ref"
}

ship_codex_trigger_failed() {
  SHIP_CODEX_TRIGGER_STATUS=TRIGGER_FAILED
  SHIP_CODEX_TRIGGER_REASON="${1}"
  SHIP_CODEX_REQUEST_COMMENT_ID=""
  SHIP_CODEX_REQUESTED_AT=""
  SHIP_CODEX_TARGET_HEAD="$ROUND_HEAD"
  SHIP_CODEX_TARGET_BASE_OID="$ROUND_BASE_OID"
  SHIP_CODEX_REQUEST_CREATED=false
  ship_write_codex_trigger_state 2>/dev/null || true
}

ship_codex_trigger() {
  local request_rc
  SHIP_CODEX_TRIGGER_STATUS=""
  SHIP_CODEX_TRIGGER_REASON=""
  SHIP_CODEX_REQUEST_CREATED=false
  jhw_pr_request_app_review codex "$ROUND_HEAD" && request_rc=0 || request_rc=$?
  if (( request_rc == 4 )); then
    SHIP_CODEX_TRIGGER_STATUS="$JHW_PR_APP_REQUEST_STATUS"
    SHIP_CODEX_TRIGGER_REASON="$JHW_PR_APP_REQUEST_REASON"
    return 4
  fi
  if (( request_rc != 0 )); then
    ship_codex_trigger_failed "${JHW_PR_APP_REQUEST_REASON:-request_failed}"
    return
  fi
  SHIP_CODEX_TRIGGER_STATUS=STARTED
  SHIP_CODEX_REQUEST_COMMENT_ID="$JHW_PR_APP_REQUEST_COMMENT_ID"
  SHIP_CODEX_REQUESTED_AT="$JHW_PR_APP_REQUESTED_AT"
  SHIP_CODEX_TARGET_HEAD="$ROUND_HEAD"
  SHIP_CODEX_TARGET_BASE_OID="$JHW_PR_APP_REQUEST_BASE_OID"
  SHIP_CODEX_REQUEST_CREATED="$JHW_PR_APP_REQUEST_CREATED"
  if ! ship_write_codex_trigger_state; then
    ship_codex_trigger_failed state_record_failed
  fi
}

ship_workflow_trigger() {
  local workflow_name="${1}" endpoint raw start_epoch pushed_epoch now_epoch elapsed floor expected_event
  local run_id attempt run_number name head created_at status conclusion event extra
  local selected_id="" selected_number=0 selected_created="" ambiguous=false

  SHIP_WORKFLOW_TRIGGER_STATUS=""
  SHIP_WORKFLOW_TRIGGER_REASON=""
  SHIP_WORKFLOW_RUN_ID=""
  SHIP_WORKFLOW_RUN_ATTEMPT=""
  SHIP_WORKFLOW_RUN_STATUS=""
  SHIP_WORKFLOW_RUN_CONCLUSION=""
  SHIP_WORKFLOW_RUN_CREATED_AT=""
  SHIP_WORKFLOW_RUN_EVENT=""
  expected_event="${JHW_PR_WORKFLOW_TRIGGER_EVENT:-}"
  case "$expected_event" in
    pull_request) ;;
    *)
      SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
      SHIP_WORKFLOW_TRIGGER_REASON=workflow_trigger_event_missing
      return
      ;;
  esac
  start_epoch="$(ship_timestamp_epoch "$ROUND_STARTED_AT")" || {
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=invalid_round_started_at
    return
  }
  pushed_epoch="$(ship_timestamp_epoch "$ROUND_PUSHED_AT")" || {
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=invalid_round_pushed_at
    return
  }
  if (( pushed_epoch < start_epoch )); then
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=invalid_round_pushed_at
    return
  fi
  floor="$(jhw_pr_workflow_run_floor "$workflow_name")" || {
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=workflow_floor_missing
    return
  }
  endpoint="repos/$REPO_NWO/actions/runs?head_sha=$ROUND_HEAD&per_page=100"
  raw="$(gh api "$endpoint" --paginate \
    --jq '.workflow_runs[] | [.id, .run_attempt, .run_number, .name, .head_sha, .created_at, .status, (.conclusion // "null"), .event] | @tsv' 2>/dev/null)" || {
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=run_lookup_failed
    return
  }

  while IFS=$'\t' read -r run_id attempt run_number name head created_at status conclusion event extra; do
    [[ "$name" == "$workflow_name" && "$head" == "$ROUND_HEAD" ]] || continue
    [[ "$run_id" =~ ^[1-9][0-9]*$ && "$attempt" =~ ^[1-9][0-9]*$ &&
      "$run_number" =~ ^[1-9][0-9]*$ && -z "$extra" ]] || {
      SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
      SHIP_WORKFLOW_TRIGGER_REASON=signal_contract_invalid
      return
    }
    [[ "$event" == "$expected_event" ]] || continue
    (( run_id > floor )) || continue
    ship_at_or_after "$created_at" "$ROUND_STARTED_AT" || continue
    if [[ -z "$selected_id" ]] || (( run_number > selected_number )); then
      selected_id="$run_id"
      selected_number="$run_number"
      selected_created="$created_at"
      ambiguous=false
      SHIP_WORKFLOW_RUN_ATTEMPT="$attempt"
      SHIP_WORKFLOW_RUN_STATUS="$status"
      SHIP_WORKFLOW_RUN_CONCLUSION="$conclusion"
      SHIP_WORKFLOW_RUN_EVENT="$event"
    elif (( run_number == selected_number )); then
      if [[ "$run_id" != "$selected_id" ]]; then
        ambiguous=true
      elif (( attempt > SHIP_WORKFLOW_RUN_ATTEMPT )); then
        SHIP_WORKFLOW_RUN_ATTEMPT="$attempt"
        SHIP_WORKFLOW_RUN_STATUS="$status"
        SHIP_WORKFLOW_RUN_CONCLUSION="$conclusion"
      fi
    fi
  done <<<"$raw"

  if [[ "$ambiguous" == true ]]; then
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=ambiguous_current_head_runs
    return
  fi
  if [[ -n "$selected_id" ]]; then
    SHIP_WORKFLOW_TRIGGER_STATUS=STARTED
    SHIP_WORKFLOW_RUN_ID="$selected_id"
    SHIP_WORKFLOW_RUN_CREATED_AT="$selected_created"
    return
  fi

  now_epoch="$(ship_now_epoch)" || {
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=clock_lookup_failed
    return
  }
  elapsed=$(( now_epoch - pushed_epoch ))
  if (( elapsed >= SHIP_TRIGGER_GRACE_SECONDS )); then
    SHIP_WORKFLOW_TRIGGER_STATUS=TRIGGER_FAILED
    SHIP_WORKFLOW_TRIGGER_REASON=current_head_run_missing
  else
    SHIP_WORKFLOW_TRIGGER_STATUS=PENDING
  fi
}

ship_workflow_budget_decision() {
  local reviewer="${1}" run_id="${2}" run_attempt="${3}" raw decision
  SHIP_WORKFLOW_BUDGET_DECISION=""
  SHIP_WORKFLOW_BUDGET_ACTION=""
  case "$reviewer" in claude|gemini|opencode) ;; *) return 2 ;; esac
  [[ "$run_id" =~ ^[1-9][0-9]*$ && "$run_attempt" =~ ^[1-9][0-9]*$ ]] || return 2
  raw="$(gh api "repos/$REPO_NWO/issues/$PR/comments?per_page=100" --paginate \
    --jq '.[] | [(.user.type // ""), ((.body // "") | @base64)] | @tsv' 2>/dev/null)" || return 1
  # Diagnostic only: the ledger explains a refused run but never approves one.
  decision="$(printf '%s' "$raw" | node -e '
const fs = require("node:fs");
const [reviewer, pr, runId, runAttempt] = process.argv.slice(1);
const marker = `<!-- automation:review-invocation-budget:${reviewer}:v1 -->`;
const refusals = new Set(["duplicate_head", "duplicate_effective_diff", "round_budget_exhausted",
  "input_budget_exhausted", "total_usage_budget_exhausted", "state_invalid", "diff_unavailable"]);
const ledgers = [];
for (const line of fs.readFileSync(0, "utf8").split("\n")) {
  if (line === "") continue;
  const [type, encoded] = line.split("\t");
  if (type !== "Bot" || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded || "")) continue;
  const lines = Buffer.from(encoded, "base64").toString("utf8").split(/\r?\n/);
  if (lines[0] === marker) ledgers.push(lines[1] || "");
}
if (ledgers.length !== 1) process.exit(3);
const match = ledgers[0].match(/^<!-- automation-budget-state:(\{.*\}) -->$/);
if (!match) process.exit(3);
let state;
try { state = JSON.parse(match[1]); } catch { process.exit(3); }
const last = state?.last_decision;
if (state?.reviewer !== reviewer || String(state?.pr) !== pr || !last ||
    String(last.run_id) !== runId || String(last.run_attempt) !== runAttempt ||
    !refusals.has(last.decision)) process.exit(3);
process.stdout.write(last.decision);
' "$reviewer" "$PR" "$run_id" "$run_attempt")" || return
  SHIP_WORKFLOW_BUDGET_DECISION="$decision"
  case "$decision" in
    duplicate_head|duplicate_effective_diff) SHIP_WORKFLOW_BUDGET_ACTION=override_required ;;
    round_budget_exhausted|input_budget_exhausted|total_usage_budget_exhausted) SHIP_WORKFLOW_BUDGET_ACTION=budget_exhausted ;;
    *) SHIP_WORKFLOW_BUDGET_ACTION=review_input_invalid ;;
  esac
}

# #200 shared exclusion. A planned reviewer leaves this round's expected set only for an allowlisted
# reason read from evidence bound to this run, and only when nothing still needs its review. The
# report row is appended. JHW_PR_AVAILABLE_WORKFLOWS is untouched, so the next round plans it again.
ship_workflow_exclude_unavailable() {
  local reviewer="${1}" run_id="${2}" run_attempt="${3}" reason="${SHIP_WORKFLOW_PROVIDER_REASON:-}"
  jhw_pr_unavailable_reason_allowed "$reviewer" "$reason" || return 3
  # A workflow change can itself make a review fail, so it disables every exclusion.
  GIT_LITERAL_PATHSPECS=0 git diff --quiet --no-relative "$ROUND_BASE_OID" "$ROUND_HEAD" -- \
    ':(top).github/workflows' ':(top).github/workflow-config.yml' || return 3
  grep -Fqx -- "$reviewer" <<<"${ROUND_EXPECTED_REVIEWERS:-}" || return 0
  ROUND_EXPECTED_REVIEWERS="$(grep -Fvx -- "$reviewer" <<<"$ROUND_EXPECTED_REVIEWERS" || true)"
  [[ -z "${ROUND_UNAVAILABLE_REVIEWERS:-}" ]] || ROUND_UNAVAILABLE_REVIEWERS+=$'\n'
  ROUND_UNAVAILABLE_REVIEWERS+="$reviewer"$'\t'"$reason"$'\t'"$run_id"$'\t'"$run_attempt"
  export ROUND_EXPECTED_REVIEWERS ROUND_UNAVAILABLE_REVIEWERS
}

ship_gemini_provider_failure() {
  local run_id="${1}" run_attempt="${2}" dir file line='' status=3 raw entries
  SHIP_WORKFLOW_PROVIDER_REASON=provider_failed
  [[ "$run_id" =~ ^[1-9][0-9]*$ && "$run_attempt" =~ ^[1-9][0-9]*$ ]] || return 2
  [[ "${ROUND_HEAD:-}" =~ ^[0-9a-f]{40}$ ]] || return 2
  dir="$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/jhw-pr-provider.XXXXXXXX")" || return 1
  if gh run download "$run_id" --repo "$REPO_NWO" -n "gemini-provider-error-$run_id-$run_attempt" \
    -D "$dir" >/dev/null 2>&1; then
    file="$dir/gemini_provider_error.txt"
    if [[ -f "$file" && ! -L "$file" ]] && (( $(wc -c < "$file") <= 8192 )); then
      IFS= read -r line < "$file" || true
      status=0
    fi
  fi
  rm -rf -- "$dir"
  (( status == 0 )) || return 3
  case "$line" in
    'Failed to generate Gemini review: 503 UNAVAILABLE'*) SHIP_WORKFLOW_PROVIDER_REASON=provider_overloaded ;;
    'Failed to generate Gemini review: 429 RESOURCE_EXHAUSTED'*) SHIP_WORKFLOW_PROVIDER_REASON=provider_quota_exhausted ;;
    'Failed to generate Gemini review: 504 DEADLINE_EXCEEDED'*) SHIP_WORKFLOW_PROVIDER_REASON=provider_timeout ;;
    'Failed to generate Gemini review: provider request exceeded the process deadline') SHIP_WORKFLOW_PROVIDER_REASON=provider_timeout ;;
  esac
  raw="$(gh api "repos/$REPO_NWO/issues/$PR/comments?per_page=100" --paginate \
    --jq '.[] | [(.user.type // ""), ((.body // "") | @base64)] | @tsv' 2>/dev/null)" || return 1
  # The artifact names the reason. The sticky only confirms that exactly one Bot v3 record is this
  # run's failure on this head and that no preserved verdict still applies; its Reason line is not read.
  printf '%s' "$raw" | node -e '
const fs = require("node:fs");
const [pr, runId, runAttempt, head, runUrl, blockOn] = process.argv.slice(1);
const header = "## \u{1F50E} Gemini Code Review";
const marker = "<!-- automation:gemini-auto-review:v3 -->";
const records = [];
for (const line of fs.readFileSync(0, "utf8").split("\n")) {
  if (line === "") continue;
  const [type, encoded] = line.split("\t");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded || "")) process.exit(3);
  if (type !== "Bot") continue;
  const body = Buffer.from(encoded, "base64").toString("utf8");
  const lines = body.split("\n");
  if (lines[0] !== header && !lines.includes(marker)) continue;
  const stateMatch = lines[0] === header && lines[1] === marker
    ? (lines[2] || "").match(/^<!-- automation-state:(\{.*\}) -->$/) : null;
  let state;
  try { state = JSON.parse(stateMatch ? stateMatch[1] : ""); } catch { process.exit(3); }
  if (!Number.isSafeInteger(state?.run_id) || state.run_id < 1 ||
      !Number.isSafeInteger(state.run_attempt) || state.run_attempt < 1) process.exit(3);
  if (String(state.run_id) === runId && String(state.run_attempt) === runAttempt) records.push({ body, lines, state });
}
if (records.length !== 1) process.exit(3);
const { body, lines, state } = records[0];
// automation v1.83 metadata(): the sticky must be exactly the failure envelope of this run.
const metadata = [
  `- Status: ${state.successful_head === null ? "failure" : "stale"}`,
  state.review_execution === undefined ? null : `- Execution: ${state.review_execution}`,
  `- Run: ${runUrl}`,
  state.successful_head === null ? null : `- Reviewed: ${state.successful_head}`,
  state.accepted_count === null ? null : `- Validation: accepted=${state.accepted_count}; filtered=${state.filtered_count}; normalized=${state.normalized_count}; filtered_max=${state.filtered_max_severity}`,
  `- Last attempt: failure (${runUrl})`,
].filter(Boolean).join("\n");
const prefix = `${lines.slice(0, 3).join("\n")}\n\n${metadata}\n\n`;
// A preserved verdict for this head, or blockers left open in an older preserved verdict, still stand.
const blocking = blockOn === "should-fix" ? /\[(CRITICAL|HIGH|MEDIUM)\]/ : /\[(CRITICAL|HIGH)\]/;
// Only an entered model step proves the artifact was written by this attempt: when that step is
// skipped, the always() upload still publishes a gemini_provider_error.txt committed to the branch.
if (state.schema !== 3 || state.reviewer !== "gemini" || String(state.pr) !== pr ||
    state.attempt_head !== head || state.attempt_status !== "failure" ||
    state.review_execution !== "performed" ||
    !(state.successful_head === null || /^[0-9a-f]{40}$/.test(state.successful_head || "")) ||
    state.successful_head === head || !body.startsWith(prefix) ||
    blocking.test(body.slice(prefix.length))) process.exit(3);
' "$PR" "$run_id" "$run_attempt" "$ROUND_HEAD" "https://github.com/$REPO_NWO/actions/runs/$run_id" "${SHIP_BLOCK_ON:-must-fix}" ||
    return 3
  # The model step runs `python gemini_review.py` from the PR checkout, so changed Python there
  # can be imported and write the provider-error file itself.
  GIT_LITERAL_PATHSPECS=0 git diff --quiet --no-relative "$ROUND_BASE_OID" "$ROUND_HEAD" -- \
    ':(top,glob)**/*.py' ':(top,glob)**/*.pyc' \
    ':(top,glob)**/*.pyw' ':(top,glob)**/*.pyd' ':(top,glob)**/*.so' || return 3
  # A symlink or submodule needs no extension to reach that import path, so any symlink (120000)
  # or submodule (160000) entry on either side, or any type change, also blocks the exclusion.
  entries="$(git diff --raw --no-relative --no-renames --ignore-submodules=none "$ROUND_BASE_OID" "$ROUND_HEAD")" || return 3
  ! grep -Eq '^:(120000|160000) |^:[0-7]{6} (120000|160000) |^:[0-7]{6} [0-7]{6} [0-9a-f]+ [0-9a-f]+ T' \
    <<<"$entries" || return 3
  ship_workflow_exclude_unavailable gemini "$run_id" "$run_attempt"
}

ship_opencode_provider_failure() {
  local run_id="${1}" run_attempt="${2}" raw reason
  SHIP_WORKFLOW_PROVIDER_REASON=provider_failed
  [[ "$run_id" =~ ^[1-9][0-9]*$ && "$run_attempt" =~ ^[1-9][0-9]*$ ]] || return 2
  [[ "${ROUND_HEAD:-}" =~ ^[0-9a-f]{40}$ ]] || return 2
  raw="$(gh api "repos/$REPO_NWO/issues/$PR/comments?per_page=100" --paginate \
    --jq '.[] | [(.user.type // ""), ((.body // "") | @base64)] | @tsv' 2>/dev/null)" || return 1
  # Every Bot sticky of this run is counted before any status or layout check, so a conflicting
  # success sticky cannot hide behind a filter. Only then is the single record's Reason line read.
  # The run URL is fixed to github.com, so a GHES sticky never matches and fails closed to FAILED.
  reason="$(printf '%s' "$raw" | node -e '
const fs = require("node:fs");
const [pr, runId, runAttempt, head, runUrl, blockOn] = process.argv.slice(1);
const header = "## OpenCode Review (latest)";
const marker = "<!-- automation:opencode-auto-review:v2 -->";
const records = [];
for (const line of fs.readFileSync(0, "utf8").split("\n")) {
  if (line === "") continue;
  const [type, encoded] = line.split("\t");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded || "")) process.exit(3);
  if (type !== "Bot") continue;
  const lines = Buffer.from(encoded, "base64").toString("utf8").split("\n");
  if (lines[0] !== header && !lines.includes(marker)) continue;
  const stateMatch = lines[0] === header && lines[1] === marker
    ? (lines[2] || "").match(/^<!-- automation-state:(\{.*\}) -->$/) : null;
  let state;
  try { state = JSON.parse(stateMatch ? stateMatch[1] : ""); } catch { process.exit(3); }
  if (!Number.isSafeInteger(state?.run_id) || state.run_id < 1 ||
      !Number.isSafeInteger(state.run_attempt) || state.run_attempt < 1) process.exit(3);
  if (String(state.run_id) === runId && String(state.run_attempt) === runAttempt) records.push({ lines, state });
}
if (records.length !== 1) process.exit(3);
const { lines, state } = records[0];
const status = state.successful_head === null ? "failure"
  : /^[0-9a-f]{40}$/.test(state.successful_head || "") ? "stale" : "";
const reason = (lines[9] || "").match(/^- Reason: ([a-z_]+)$/);
// A stale sticky still carries the last successful verdict; when that verdict is for this
// head, or leaves blockers open, it stands, so the failure is never a reason to exclude opencode.
const blocking = blockOn === "should-fix" ? /\[(CRITICAL|HIGH|MEDIUM)\]/ : /\[(CRITICAL|HIGH)\]/;
if (state.schema !== 2 || state.reviewer !== "opencode" || String(state.pr) !== pr ||
    state.attempt_head !== head || state.attempt_status !== "failure" || status === "" ||
    state.successful_head === head ||
    lines[3] !== "<!-- automation:opencode-auto-review -->" || lines[4] !== "" ||
    lines[5] !== `- Status: ${status}` || lines[6] !== `- Run: ${runUrl}` ||
    !/^- Attestation: [1-9][0-9]*$/.test(lines[7] || "") ||
    lines[8] !== `- Last attempt: failure (${runUrl})` || !reason || lines[10] !== "" ||
    blocking.test(lines.slice(11).join("\n"))) process.exit(3);
process.stdout.write(reason[1]);
' "$PR" "$run_id" "$run_attempt" "$ROUND_HEAD" "https://github.com/$REPO_NWO/actions/runs/$run_id" \
    "${SHIP_BLOCK_ON:-must-fix}")" || return 3
  SHIP_WORKFLOW_PROVIDER_REASON="$reason"
  ship_workflow_exclude_unavailable opencode "$run_id" "$run_attempt"
}

ship_codex_author_matches() {
  [[ "${1}" == "$SHIP_CODEX_LOGIN" ]]
}

ship_codex_body_is_blocking() {
  local encoded="${1}"
  printf '%s' "$encoded" | node -e '
const fs = require("node:fs");
const pattern = process.argv[1];
const allowed = new Set([
  "(^|[^A-Za-z0-9])(P0|P1)([^0-9]|$)",
  "(^|[^A-Za-z0-9])(P0|P1|P2)([^0-9]|$)",
]);
if (!allowed.has(pattern)) process.exit(2);
const encoded = fs.readFileSync(0, "utf8");
if (/\s/.test(encoded) || (encoded !== "" &&
    (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)))) process.exit(2);
const bytes = Buffer.from(encoded, "base64");
if (bytes.toString("base64") !== encoded) process.exit(2);
let body;
try { body = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { process.exit(2); }
const label = "(?:\\[(?:CRITICAL|HIGH|MEDIUM|LOW)\\]|P[0-3])";
const negatedText = "no\\s+" + label +
  "(?:\\s*(?:\\/|,|\\bor\\b|\\band\\b)\\s*" + label +
  ")*\\s+(?:issues?|findings?|blockers?)";
const explicitClean = new RegExp("^" + negatedText + "[.!]?$", "i");
const negatedMention = new RegExp("\\b" + negatedText + "\\b", "i");
const correction = /\b(?:false|incorrect|wrong|inaccurate|misleading)\b|\bnot\s+(?:true|correct)\b/i;
const blocking = new RegExp(pattern, "i");
const normalizeMarkdown = (input) => {
  let value = input.trim().replace(/^(?:[-*+>]|#{1,6})\s+/, "");
  value = value.replace(
    /^(\*\*|__|\*|_)(Correction|However|But|Although|Except)([:;,]?)\1([:;,]?)(?=\s|$)\s*/i,
    (whole, wrapper, lead, inside, outside) => `${lead}${inside || outside} `,
  );
  const wrapper = value.match(/^(\*\*|__|\*|_)([\s\S]*)\1([.!?]?)$/);
  if (wrapper) value = (wrapper[2] + wrapper[3]).trim();
  return value;
};
const statements = body.split(/\r?\n/)
  .flatMap((line) => line.split(/(?<=[.!?])\s+/))
  .map(normalizeMarkdown)
  .filter(Boolean);
const correctionLead = /^(?:correction\s*:|(?:(?:this|that)|the(?:\s+(?:previous|preceding|earlier))?)\s+(?:statement|claim|conclusion|assessment)\b)/i;
const qualificationLead = /^(?:however|but|although|except)\b/i;
const lowerLabel = pattern.includes("P0|P1|P2") ? "P3" : "(?:P2|P3)";
const lowerOnlyQualification = new RegExp(
  "^(?:(?:however|but|although|except)\\b[,;:]?|correction\\s*:)?\\s*only\\s+" + lowerLabel +
  "(?:\\s*(?:\\/|,|\\bor\\b|\\band\\b)\\s*" + lowerLabel +
  ")*\\s+(?:suggestions?|findings?|issues?|nits?|comments?)(?:\\s+(?:remain|remains))?[.!]?$",
  "i",
);
const revokesClean = (value) =>
  (correctionLead.test(value) || qualificationLead.test(value)) &&
  !lowerOnlyQualification.test(value);
for (let index = 0; index < statements.length; index += 1) {
  const normalized = statements[index];
  const adjacent = [statements[index - 1], statements[index + 1]].filter(Boolean);
  const contextualRevocation = revokesClean(normalized) || adjacent.some(revokesClean);
  if (explicitClean.test(normalized)) {
    if (!contextualRevocation) continue;
  }
  let searchable = normalized;
  if (!(negatedMention.test(normalized) &&
      (correction.test(normalized) || contextualRevocation))) {
    searchable = searchable.replace(/`([^`\r\n]*)`/g, (whole, inner) =>
      explicitClean.test(inner.trim()) ? " " : inner);
  }
  if (blocking.test(searchable)) process.exit(0);
}
process.exit(1);
' "$SHIP_CODEX_BLOCKING_PATTERN"
}

ship_codex_body_is_failure() {
  local encoded="${1}"
  printf '%s' "$encoded" | node -e '
const fs = require("node:fs");
const encoded = fs.readFileSync(0, "utf8");
if (/\s/.test(encoded) || (encoded !== "" &&
    (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)))) process.exit(2);
const bytes = Buffer.from(encoded, "base64");
if (bytes.toString("base64") !== encoded) process.exit(2);
let body;
try { body = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { process.exit(2); }
const normalize = (line) => {
  let normalized = line.trim();
  let previous;
  do {
    previous = normalized;
    normalized = normalized
      .replace(/^(?:[-*+>]|[0-9]+[.)]|\[[ xX]\]|#{1,6})\s+/, "")
      .trimStart();
  } while (normalized !== previous);
  do {
    previous = normalized;
    normalized = normalized.replace(
      /(\*{1,3}|_{1,3})(\S(?:[\s\S]*?\S)?)\1/g,
      (_whole, _marker, content) => content,
    );
  } while (normalized !== previous);
  normalized = normalized
    .replace(/\bI(?:\x27|’)m\b/gi, "I am")
    .replace(/\b(we|you|they)(?:\x27|’)re\b/gi, (_whole, subject) => subject + " are")
    .replace(/\b(I|we|you|they)(?:\x27|’)ve\b/gi, (_whole, subject) => subject + " have")
    .replace(/\bcan(?:\x27|’)t\b/gi, "cannot")
    .replace(/\b(could|was|is|has|had|are|were|have)n(?:\x27|’)t\b/gi, (_whole, subject) => subject + " not");
  return normalized.trim();
};
const failureEnd = String.raw`(?:[.!]|$)`;
const failureReason = String.raw`(?:(?:the\s+)?(?:provider|connector|environment)\s+(?:(?:is|was|became|being)\s+)?(?:unavailable|failed|errored)|(?:the\s+)?(?:usage limits?|quota)\s+(?:(?:has|had)\s+been\s+|(?:was|were|is|are)\s+)?(?:reached|hit|exceeded|exhausted)|(?:an?|the)\s+(?:provider|connector|environment|quota)\s+(?:error|failure)|(?:the\s+)?(?:usage limit|quota))`;
const failureCause = String.raw`(?:\s+|\s*,\s*)(?:because|due to)\s+${failureReason}(?:\s+(?:for|on)\s+(?:this|the|your)\s+(?:account|request|review))?${failureEnd}`;
const failureContinuation = String.raw`\s*[,;:]\s+(?:(?:(?:so|therefore|thus)\s+)?no\s+(?:review|findings?)(?:\s+(?:is|are|was|were)\s+(?:available|provided))?${failureEnd}|(?:please\s+)?(?:retry|try again)(?:\s+later)?${failureEnd}|(?:the\s+)?(?:provider|connector|environment)\s+(?:(?:is|was)\s+)?(?:unavailable|failed|errored)${failureEnd}|(?:the\s+)?(?:usage limit|quota)\s+(?:(?:has|had)\s+been\s+|(?:was|is)\s+)?(?:reached|hit|exceeded|exhausted)${failureEnd})`;
const failureScope = String.raw`\s+(?:in|for|during|on)\s+(?:this|the|your|a)\s+(?:environment|run|attempt|session|request|pull request|pr|change|code|commit|review)(?:${failureEnd}|${failureCause}|${failureContinuation})`;
const statusTail = String.raw`(?:${failureEnd}|${failureCause}|${failureScope}|${failureContinuation})`;
const reviewTarget = String.raw`(?:(?:this|the|your|a)\s+(?:pull request|pr|change|code|commit|review|request)|(?:pull request|pr)\s+#?\d+)`;
const environmentObject = String.raw`(?:(?:an?|the)\s+)?environment`;
const actionTail = String.raw`(?:${failureEnd}|${failureCause}|${failureContinuation}|\s+${reviewTarget}(?:\s+yet)?(?:${failureEnd}|${failureCause}|${failureScope}|${failureContinuation}))`;
const environmentTail = String.raw`(?:${failureEnd}|${failureCause}|${failureContinuation}|\s+for\s+${reviewTarget}(?:${failureEnd}|${failureCause}|${failureContinuation})|\s+to\s+(?:review|continue|proceed)(?:${failureEnd}|${failureCause}|${failureContinuation}))`;
const actor = String.raw`(?:i|we|codex|this reviewer|the reviewer)`;
const actorAdverbs = String.raw`(?:(?:currently|temporarily|still|now|unfortunately)\s+){0,3}`;
const apostrophe = String.raw`(?:\x27|’)`;
const actorFailure = String.raw`(?:${actorAdverbs}(?:(?:(?:was|were|am|is|are|have been|has been|had been)\s+${actorAdverbs}(?:unable|not able)|(?:have|has|had)\s+not\s+(?:yet\s+)?been\s+${actorAdverbs}able|(?:(?:have|has|had)\s+)?failed)\s+to|(?:cannot|can${apostrophe}t|could not|couldn${apostrophe}t)))`;
const reviewStatus = String.raw`(?:(?:(?:was|is)\s+)?(?:failed|unavailable|not (?:performed|completed|submitted|started))|(?:wasn${apostrophe}t|isn${apostrophe}t)\s+(?:performed|completed|submitted|started)|(?:has|had)\s+(?:failed|been (?:failed|unavailable)|not been (?:performed|completed|submitted|started))|(?:hasn${apostrophe}t|hadn${apostrophe}t)\s+been (?:performed|completed|submitted|started))`;
const quotaTail = String.raw`(?:${failureEnd}|${failureCause}|${failureScope}|${failureContinuation}|\s+for\s+code\s+reviews${failureEnd}|\s+(?:for|on)\s+(?:this|the|your)\s+account(?:${failureEnd}|${failureCause}|${failureContinuation}))`;
const connectorReviewOperation = String.raw`(?:processing\s+(?:the|this)\s+review|(?:(?:the|this)\s+)?review(?:\s+(?:could|could not|couldn${apostrophe}t|cannot|can${apostrophe}t)\s+(?:start|complete|run|proceed)|\s+setup)?|reviewing(?:\s+${reviewTarget})?)`;
const connectorOperationTail = String.raw`\s+(?:while|during|before)\s+${connectorReviewOperation}(?:${failureEnd}|${failureCause}|${failureContinuation})`;
const failurePatterns = [
  new RegExp(String.raw`^(?:failed|unavailable|not performed)${statusTail}`, "i"),
  new RegExp(String.raw`^(?:this\s+|the\s+|a\s+)?review\s+${reviewStatus}${statusTail}`, "i"),
  new RegExp(String.raw`^no\s+review\s+(?:(?:was|is|has been|had been)\s+)?(?:performed|completed|submitted|started)${statusTail}`, "i"),
  new RegExp(String.raw`^review (?:status|result)\s*[:=-]\s*(?:failed|unavailable|not performed)${statusTail}`, "i"),
  new RegExp(String.raw`^(?:sorry[,: -]*)?(?:(?:unable|not able|failed)\s+to|(?:cannot|can${apostrophe}t|could not|couldn${apostrophe}t))\s+(?:review|start|complete|perform|submit|conduct)${actionTail}`, "i"),
  new RegExp(String.raw`^(?:sorry[,: -]*)?(?:(?:unable|not able|failed)\s+to|(?:cannot|can${apostrophe}t|could not|couldn${apostrophe}t))\s+create\s+${environmentObject}${environmentTail}`, "i"),
  new RegExp(String.raw`^(?:sorry[,: -]*)?${actor}\s+${actorFailure}\s+(?:review|start|complete|perform|submit|conduct)${actionTail}`, "i"),
  new RegExp(String.raw`^(?:sorry[,: -]*)?${actor}\s+${actorFailure}\s+create\s+${environmentObject}${environmentTail}`, "i"),
  new RegExp(String.raw`^(?:this\s+|the\s+|a\s+)?review\s+(?:(?:could not|couldn${apostrophe}t|cannot|can${apostrophe}t)\s+be|failed to be)\s+(?:completed|performed|submitted|started)${statusTail}`, "i"),
  new RegExp(String.raw`^(?:the\s+)?(?:codex\s+)?connector\s+(?:(?:has|had)\s+)?failed\s+to\s+(?:start|complete|perform|submit|review)${actionTail}`, "i"),
  new RegExp(String.raw`^(?:the\s+)?(?:codex\s+)?connector\s+(?:(?:is|was|became)\s+)?unavailable${statusTail}`, "i"),
  new RegExp(String.raw`^(?:the\s+)?(?:codex\s+)?connector\s+(?:rejected|denied)\s+(?:the\s+)?(?:review\s+)?request${statusTail}`, "i"),
  new RegExp(String.raw`^(?:the\s+)?(?:codex\s+)?connector\s+(?:errored|returned an error)(?:${failureEnd}|${failureCause}|${failureContinuation}|${connectorOperationTail})`, "i"),
  new RegExp(String.raw`^(?:the\s+)?(?:codex\s+)?connector error\s*:\s*(?:${reviewStatus}${statusTail}|review\s+${reviewStatus}${statusTail}|(?:(?:unable|not able|failed)\s+to|(?:cannot|can${apostrophe}t|could not|couldn${apostrophe}t))\s+(?:review|start|complete|perform|submit|conduct)${actionTail}|(?:usage limit|quota)\s+(?:(?:has|had)\s+been\s+|(?:was|is)\s+)?(?:reached|hit|exceeded|exhausted)${quotaTail}|create\s+${environmentObject}${environmentTail})`, "i"),
  new RegExp(String.raw`^(?:(?:you|i|we)(?:${apostrophe}ve)?|codex)\s+(?:(?:have|has|had)\s+)?(?:reached|hit|exceeded)\s+(?:(?:the|your|my|our|its)\s+)?(?:(?:codex\s+)?usage limits?|quota)${quotaTail}`, "i"),
  new RegExp(String.raw`^(?:(?:the|your|my|our|its)\s+)?(?:(?:codex\s+)?usage limits?|quota)(?:\s+(?:for|on)\s+(?:this|the|your)\s+account)?\s+(?:(?:has|had)\s+been\s+|(?:was|is)\s+)?(?:reached|hit|exceeded|exhausted)${quotaTail}`, "i"),
  new RegExp(String.raw`^environment creation\s+(?:(?:has|had)\s+)?failed${statusTail}`, "i"),
  new RegExp(String.raw`^(?:please\s+)?create\s+${environmentObject}(?:${failureEnd}|${failureContinuation}|\s+(?:to|before)\s+(?:review|start|continue|proceed)${failureEnd})`, "i"),
];
const statements = body.split(/\r?\n/)
  .map(normalize)
  .flatMap((line) => line.split(/(?<=[.!?])\s+/))
  .map((statement) => statement.trim())
  .filter(Boolean);
const explicitFixtureCorrection = /^(?:this|that)\s+is\s+(?:the|a)\s+(?:regression|test)\s+(?:fixture|example)\s*;\s*(?:the\s+)?(?:current|actual|present)\s+review\s+(?:completed successfully|succeeded|is clean)(?:[.!]|$)/i;
const hasUncorrectedFailure = statements.some((statement, index) =>
  failurePatterns.some((pattern) => pattern.test(statement)) &&
  !explicitFixtureCorrection.test(statements[index + 1] || ""));
process.exit(hasUncorrectedFailure ? 0 : 1);
'
}

ship_codex_signal_event() {
  local source="${1}" safe_id="${2}" group="${3}" occurred_at="${4}" outcome="${5}"
  case "$source" in
    review|pull_comment|issue_comment|issue_reaction|comment_reaction) ;;
    *) return 2 ;;
  esac
  [[ "$safe_id" =~ ^[1-9][0-9]*$ ]] || return 2
  [[ "$group" =~ ^(review|pull_comment|issue_comment|issue_reaction|comment_reaction):[1-9][0-9]*$ ]] || return 2
  case "$outcome" in
    CLEAN|FEEDBACK|FAILED|EYES) ;;
    *) return 2 ;;
  esac
  ship_timestamp_epoch "$occurred_at" >/dev/null || return 2
  printf '%s\t%s\t%s\t%s\t%s\n' "$source" "$safe_id" "$group" "$occurred_at" "$outcome"
}

ship_codex_latest_signal() {
  node -e '
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8").replace(/\n$/, "");
if (input === "") { process.stdout.write("NONE\n"); process.exit(0); }
const allowedSources = new Set(["review", "pull_comment", "issue_comment", "issue_reaction", "comment_reaction"]);
const allowedOutcomes = new Set(["CLEAN", "FEEDBACK", "FAILED", "EYES"]);
const severity = { EYES: 0, CLEAN: 1, FEEDBACK: 2, FAILED: 3 };
const groups = new Map();
for (const line of input.split("\n")) {
  const fields = line.split("\t");
  if (fields.length !== 5) process.exit(2);
  const [source, idText, group, occurredAt, outcome] = fields;
  if (!allowedSources.has(source) || !allowedOutcomes.has(outcome) ||
      !/^[1-9][0-9]*$/.test(idText) ||
      !/^(?:review|pull_comment|issue_comment|issue_reaction|comment_reaction):[1-9][0-9]*$/.test(group) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(occurredAt)) process.exit(2);
  const id = BigInt(idText);
  const epoch = Date.parse(occurredAt);
  if (!Number.isFinite(epoch)) process.exit(2);
  const prior = groups.get(group);
  if (prior && (prior.source !== source || prior.id !== id)) process.exit(2);
  if (!prior) {
    groups.set(group, { source, id, epoch, outcome });
  } else {
    if (epoch > prior.epoch) prior.epoch = epoch;
    if (severity[outcome] > severity[prior.outcome]) prior.outcome = outcome;
  }
}
const values = [...groups.values()];
const terminalValues = values.filter((event) => event.outcome !== "EYES");
const orderedValues = terminalValues.length > 0 ? terminalValues : values;
const latestEpoch = Math.max(...orderedValues.map((event) => event.epoch));
const bySource = new Map();
for (const event of orderedValues.filter((candidate) => candidate.epoch === latestEpoch)) {
  const prior = bySource.get(event.source);
  if (!prior || event.id > prior.id) bySource.set(event.source, event);
  else if (event.id === prior.id && event.outcome !== prior.outcome) process.exit(2);
}
const latest = [...bySource.values()];
const outcomes = new Set(latest.map((event) => event.outcome));
process.stdout.write((outcomes.size === 1 ? latest[0].outcome : "AMBIGUOUS") + "\n");
'
}

# With "earlier" it reads a request for a head or base that is no longer the one of the PR.
_ship_codex_signal_status() {
  local scope="${1:-current}"
  local reviews pull_comments issue_comments issue_reactions comment_reactions request_epoch occurred_epoch now_epoch deadline
  local actor review_id comment_id reaction_id review_state commit_id original_commit_id occurred_at body_b64 body_status content
  local outcome source safe_id group event_line latest_status current_base_oid
  local dismissed_review_ids=""
  local signal_events="" has_eyes=false has_active_blocker=false

  SHIP_CODEX_BLOCKING_COUNT=0
  SHIP_CODEX_FINDING_BODIES=''
  SHIP_CODEX_FINDING_DIGEST=none
  SHIP_CODEX_HEAD_CONFIRMED=false # a signal below is tied to this head or to this exact request

  if [[ "$SHIP_CODEX_TRIGGER_STATUS" != STARTED ]]; then
    SHIP_CODEX_REVIEW_STATUS="${SHIP_CODEX_TRIGGER_STATUS:-TRIGGER_FAILED}"
    SHIP_CODEX_REVIEW_REASON="${SHIP_CODEX_TRIGGER_REASON:-request_not_started}"
    return
  fi
  SHIP_CODEX_REVIEW_REASON=''
  if [[ "$SHIP_CODEX_TARGET_HEAD" != "$ROUND_HEAD" ||
    "$SHIP_CODEX_TARGET_BASE_OID" != "$ROUND_BASE_OID" ]]; then
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return
  fi
  if [[ "$scope" != earlier ]]; then
    current_base_oid="$(gh pr view "$PR" --repo "$REPO_NWO" --json baseRefOid -q .baseRefOid 2>/dev/null)" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_lookup_failed; return;
    }
    if [[ "$current_base_oid" != "$ROUND_BASE_OID" ]]; then
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=review_scope_changed; return
    fi
  fi
  request_epoch="$(ship_timestamp_epoch "$SHIP_CODEX_REQUESTED_AT")" || {
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=invalid_request_timestamp; return;
  }

  reviews="$(gh api "repos/$REPO_NWO/pulls/$PR/reviews?per_page=100" --paginate \
    --jq '.[] | [.user.login, (.id | tostring), (.commit_id // "-"), (.submitted_at // "-"), (.state // "UNKNOWN"), ((.body // "") | @base64)] | @tsv' 2>/dev/null)" || {
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_lookup_failed; return;
  }
  pull_comments="$(gh api "repos/$REPO_NWO/pulls/$PR/comments?per_page=100" --paginate \
    --jq '.[] | [.user.login, (.id | tostring), ((.pull_request_review_id // 0) | tostring), (.commit_id // "-"), (.original_commit_id // .commit_id // "-"), (.created_at // "-"), ((.body // "") | @base64)] | @tsv' 2>/dev/null)" || {
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_lookup_failed; return;
  }
  issue_comments="$(gh api "repos/$REPO_NWO/issues/$PR/comments?per_page=100" --paginate \
    --jq '.[] | [(.id | tostring), .user.login, (.created_at // "-"), ((.body // "") | @base64)] | @tsv' 2>/dev/null)" || {
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_lookup_failed; return;
  }
  issue_reactions="$(gh api "repos/$REPO_NWO/issues/$PR/reactions?per_page=100" --paginate \
    --jq '.[] | [.user.login, (.id | tostring), .content, .created_at] | @tsv' 2>/dev/null)" || {
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_lookup_failed; return;
  }
  comment_reactions="$(gh api "repos/$REPO_NWO/issues/comments/$SHIP_CODEX_REQUEST_COMMENT_ID/reactions?per_page=100" --paginate \
    --jq '.[] | [.user.login, (.id | tostring), .content, .created_at] | @tsv' 2>/dev/null)" || {
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_lookup_failed; return;
  }

  # Plain PR comments have no head coordinate. Accept only failure bodies from
  # the contracted actor strictly after this request; they can never approve.
  while IFS=$'\t' read -r comment_id actor occurred_at body_b64; do
    ship_codex_author_matches "$actor" || continue
    occurred_epoch="$(ship_timestamp_epoch "$occurred_at")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    (( occurred_epoch > request_epoch )) || continue
    if ship_codex_body_is_failure "$body_b64"; then
      event_line="$(ship_codex_signal_event issue_comment "$comment_id" "issue_comment:$comment_id" "$occurred_at" FAILED)" || {
        SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
      }
      [[ -z "$signal_events" ]] || signal_events+=$'\n'
      signal_events+="$event_line"
    else
      body_status=$?
      if [[ "$body_status" != 1 ]]; then
        SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
      fi
    fi
  done <<<"$issue_comments"

  while IFS=$'\t' read -r actor review_id commit_id occurred_at review_state body_b64; do
    ship_codex_author_matches "$actor" || continue
    case "$review_state" in
      COMMENTED|APPROVED|CHANGES_REQUESTED|DISMISSED) ;;
      PENDING) continue ;;
      *) continue ;;
    esac
    [[ "$commit_id" == "$ROUND_HEAD" ]] || continue
    occurred_epoch="$(ship_timestamp_epoch "$occurred_at")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    # Reviews have no request-comment coordinate. Same-second artifacts may
    # predate this round, so require strict chronology.
    (( occurred_epoch > request_epoch )) || continue
    [[ "$review_id" =~ ^[1-9][0-9]*$ ]] || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    outcome=CLEAN
    if ship_codex_body_is_failure "$body_b64"; then
      outcome=FAILED
    else
      body_status=$?
      if [[ "$body_status" != 1 ]]; then
        SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return
      fi
    fi
    if [[ "$review_state" == DISMISSED ]]; then
      [[ -z "$dismissed_review_ids" ]] || dismissed_review_ids+=$'\n'
      dismissed_review_ids+="$review_id"
    fi
    if [[ "$review_state" != DISMISSED ]]; then
      if ship_codex_body_is_blocking "$body_b64"; then
        if [[ "$outcome" != FAILED ]]; then
          outcome=FEEDBACK
          has_active_blocker=true
          SHIP_CODEX_BLOCKING_COUNT=$(( SHIP_CODEX_BLOCKING_COUNT + 1 ))
          [[ -z "$SHIP_CODEX_FINDING_BODIES" ]] || SHIP_CODEX_FINDING_BODIES+=$'\n'
          SHIP_CODEX_FINDING_BODIES+="$body_b64"
        fi
      else
        body_status=$?
        if [[ "$body_status" != 1 ]]; then
          SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return
        fi
      fi
    fi
    [[ "$outcome" == FAILED ]] || SHIP_CODEX_HEAD_CONFIRMED=true
    event_line="$(ship_codex_signal_event review "$review_id" "review:$review_id" "$occurred_at" "$outcome")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    [[ -z "$signal_events" ]] || signal_events+=$'\n'
    signal_events+="$event_line"
  done <<<"$reviews"

  while IFS=$'\t' read -r actor comment_id review_id commit_id original_commit_id occurred_at body_b64; do
    ship_codex_author_matches "$actor" || continue
    # After a push GitHub moves commit_id of a comment whose line is still there; original_commit_id stays.
    [[ "$original_commit_id" == "$ROUND_HEAD" && ( "$scope" == earlier || "$commit_id" == "$ROUND_HEAD" ) ]] || continue
    occurred_epoch="$(ship_timestamp_epoch "$occurred_at")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    # Inline comments are likewise not request-scoped; equality is ambiguous.
    (( occurred_epoch > request_epoch )) || continue
    [[ "$comment_id" =~ ^[1-9][0-9]*$ && ( "$review_id" == 0 || "$review_id" =~ ^[1-9][0-9]*$ ) ]] || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    outcome=CLEAN
    if ship_codex_body_is_failure "$body_b64"; then
      outcome=FAILED
    else
      body_status=$?
      if [[ "$body_status" != 1 ]]; then
        SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return
      fi
    fi
    if [[ "$review_id" =~ ^[1-9][0-9]*$ && -n "$dismissed_review_ids" ]] &&
      grep -Fqx -- "$review_id" <<<"$dismissed_review_ids" && [[ "$outcome" != FAILED ]]; then
      continue
    fi
    if ship_codex_body_is_blocking "$body_b64"; then
      if [[ "$outcome" != FAILED ]]; then
        outcome=FEEDBACK
        has_active_blocker=true
        SHIP_CODEX_BLOCKING_COUNT=$(( SHIP_CODEX_BLOCKING_COUNT + 1 ))
        [[ -z "$SHIP_CODEX_FINDING_BODIES" ]] || SHIP_CODEX_FINDING_BODIES+=$'\n'
        SHIP_CODEX_FINDING_BODIES+="$body_b64"
      fi
    else
      body_status=$?
      if [[ "$body_status" != 1 ]]; then
        SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return
      fi
    fi
    if [[ "$review_id" =~ ^[1-9][0-9]*$ ]]; then
      source=review
      safe_id="$review_id"
      group="review:$review_id"
    elif [[ "$review_id" == 0 ]]; then
      source=pull_comment
      safe_id="$comment_id"
      group="pull_comment:$comment_id"
    else
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return
    fi
    [[ "$outcome" == FAILED ]] || SHIP_CODEX_HEAD_CONFIRMED=true
    event_line="$(ship_codex_signal_event "$source" "$safe_id" "$group" "$occurred_at" "$outcome")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    [[ -z "$signal_events" ]] || signal_events+=$'\n'
    signal_events+="$event_line"
  done <<<"$pull_comments"

  while IFS=$'\t' read -r actor reaction_id content occurred_at; do
    ship_codex_author_matches "$actor" || continue
    case "$content" in
      +1) outcome=CLEAN ;;
      eyes) outcome=EYES ;;
      -1|confused) outcome=FEEDBACK ;;
      *) continue ;;
    esac
    occurred_epoch="$(ship_timestamp_epoch "$occurred_at")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    # PR-root reactions have no request-scoped coordinate. A reaction from the
    # same GitHub timestamp second may predate the request, so require strict
    # chronology here. Reactions on the exact request comment stay >= below.
    (( occurred_epoch > request_epoch )) || continue
    [[ "$reaction_id" =~ ^[1-9][0-9]*$ ]] || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    event_line="$(ship_codex_signal_event issue_reaction "$reaction_id" "issue_reaction:$reaction_id" "$occurred_at" "$outcome")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    [[ -z "$signal_events" ]] || signal_events+=$'\n'
    signal_events+="$event_line"
  done <<<"$issue_reactions"

  while IFS=$'\t' read -r actor reaction_id content occurred_at; do
    ship_codex_author_matches "$actor" || continue
    case "$content" in
      +1) outcome=CLEAN ;;
      eyes) outcome=EYES ;;
      -1|confused) outcome=FEEDBACK ;;
      *) continue ;;
    esac
    occurred_epoch="$(ship_timestamp_epoch "$occurred_at")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    (( occurred_epoch >= request_epoch )) || continue
    [[ "$reaction_id" =~ ^[1-9][0-9]*$ ]] || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    [[ "$outcome" != CLEAN ]] || SHIP_CODEX_HEAD_CONFIRMED=true
    event_line="$(ship_codex_signal_event comment_reaction "$reaction_id" "comment_reaction:$reaction_id" "$occurred_at" "$outcome")" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
    }
    [[ -z "$signal_events" ]] || signal_events+=$'\n'
    signal_events+="$event_line"
  done <<<"$comment_reactions"

  # A clean reaction is only a no-findings signal. It cannot resolve an active
  # blocking review/comment; those remain FEEDBACK until dismissed or a new
  # head makes them out of scope.
  if [[ "$has_active_blocker" == true ]]; then
    SHIP_CODEX_REVIEW_STATUS=FEEDBACK
    return
  fi

  latest_status="$(printf '%s' "$signal_events" | ship_codex_latest_signal)" || {
    SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return;
  }
  case "$latest_status" in
    CLEAN) SHIP_CODEX_REVIEW_STATUS=CLEAN; return ;;
    FEEDBACK) SHIP_CODEX_REVIEW_STATUS=FEEDBACK; return ;;
    FAILED)
      SHIP_CODEX_REVIEW_STATUS=FAILED
      SHIP_CODEX_REVIEW_REASON=reviewer_response_failed
      return
      ;;
    AMBIGUOUS)
      SHIP_CODEX_REVIEW_STATUS=FAILED
      SHIP_CODEX_REVIEW_REASON=signal_order_ambiguous
      return
      ;;
    EYES) has_eyes=true ;;
    NONE) ;;
    *) SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=signal_contract_invalid; return ;;
  esac

  if [[ "$latest_status" == EYES || "$latest_status" == NONE ]]; then
    now_epoch="$(ship_now_epoch)" || {
      SHIP_CODEX_REVIEW_STATUS=FAILED; SHIP_CODEX_REVIEW_REASON=clock_lookup_failed; return;
    }
    deadline=$(( request_epoch + SHIP_TIMEOUT_MIN * 60 ))
    if (( now_epoch >= deadline )); then
      SHIP_CODEX_REVIEW_STATUS=TIMEOUT
    else
      SHIP_CODEX_REVIEW_STATUS=PENDING
      [[ "$has_eyes" == true ]] && SHIP_CODEX_REVIEW_REASON=acknowledged
    fi
  fi
}

ship_codex_signal_status() {
  local signal_rc
  _ship_codex_signal_status && signal_rc=0 || signal_rc=$?
  _ship_codex_record_signal || return 1
  return "$signal_rc"
}

# Record the status that _ship_codex_signal_status just read, without reading it again. Give both the same "earlier".
_ship_codex_record_signal() {
  local reason
  case "${SHIP_CODEX_REVIEW_STATUS:-}" in
    CLEAN|FEEDBACK|FAILED|TIMEOUT)
      if [[ "${SHIP_CODEX_REVIEW_STATUS:-}" == FEEDBACK && -n "${SHIP_CODEX_FINDING_BODIES:-}" ]]; then
        SHIP_CODEX_FINDING_DIGEST="$(printf '%s\n' "$SHIP_CODEX_FINDING_BODIES" | LC_ALL=C sort -u | node -e '
          const { createHash } = require("node:crypto");
          const chunks = [];
          process.stdin.on("data", chunk => chunks.push(chunk));
          process.stdin.on("end", () => process.stdout.write(createHash("sha256").update(Buffer.concat(chunks)).digest("hex")));
        ')" || return 1
      fi
      reason="${SHIP_CODEX_REVIEW_REASON:-}"
      [[ -n "$reason" ]] || reason=none
      _jhw_pr_record_app_review_result codex "$SHIP_CODEX_REQUEST_COMMENT_ID" \
        "$SHIP_CODEX_REVIEW_STATUS" "$reason" "${SHIP_CODEX_BLOCKING_COUNT:-0}" \
        "${SHIP_CODEX_FINDING_DIGEST:-none}" "${1:-true}" || {
          SHIP_CODEX_REVIEW_STATUS=FAILED
          SHIP_CODEX_REVIEW_REASON=result_record_failed
          return 1
        }
      ;;
  esac
}

ship_signal_dirs_match() {
  local logical_dir="${1}" physical_dir="${2}" platform="${3}"
  [[ -n "$logical_dir" && -n "$physical_dir" ]] || return 2
  [[ "$logical_dir" == "$physical_dir" ]] && return 0
  [[ "$platform" == Darwin ]] || return 1
  case "$logical_dir" in
    /tmp|/tmp/*|/var|/var/*) [[ "$physical_dir" == "/private$logical_dir" ]] ;;
    *) return 1 ;;
  esac
}

ship_signal_file_prepare() {
  local configured_dir="${TMPDIR:-}" signal_dir logical_dir physical_dir platform='' old_umask path create_status
  [[ -z "${SHIP_SIGNAL_FILE:-}" && -z "${SHIP_SIGNAL_DIR:-}" ]] || return 2
  if [[ -n "$configured_dir" ]]; then
    signal_dir="$configured_dir"
    while [[ "$signal_dir" != / ]]; do
      case "$signal_dir" in
        */) signal_dir="${signal_dir%/}" ;;
        */.) signal_dir="${signal_dir%/.}" ;;
        *) break ;;
      esac
    done
  else
    signal_dir=/tmp
  fi
  [[ -n "$signal_dir" && "$signal_dir" == /* && "$signal_dir" != / && -d "$signal_dir" ]] || return 1
  logical_dir="$(cd -L -- "$signal_dir" 2>/dev/null && pwd -L)" || return 1
  physical_dir="$(cd -P -- "$signal_dir" 2>/dev/null && pwd -P)" || return 1
  if [[ "$logical_dir" != "$physical_dir" ]]; then
    platform="$(uname -s 2>/dev/null)" || return 1
  fi
  ship_signal_dirs_match "$logical_dir" "$physical_dir" "$platform" || return 1
  signal_dir="$physical_dir"
  signal_dir="${signal_dir%/}"
  [[ -n "$signal_dir" && "$signal_dir" == /* && "$signal_dir" != / && -d "$signal_dir" ]] || return 1
  old_umask="$(umask)" || return 1
  umask 077
  path="$(mktemp "$signal_dir/jhw-pr-signals.XXXXXXXX")"
  create_status=$?
  umask "$old_umask" || {
    (( create_status != 0 )) || rm -f -- "$path"
    return 1
  }
  (( create_status == 0 )) || return 1
  [[ -f "$path" && ! -L "$path" ]] || {
    [[ -n "$path" && ! -L "$path" ]] && rm -f -- "$path"
    return 1
  }
  chmod 600 -- "$path" || { rm -f -- "$path"; return 1; }
  SHIP_SIGNAL_DIR="$signal_dir"
  SHIP_SIGNAL_FILE="$path"
}

ship_signal_file_cleanup() {
  local signal_file="${1}" signal_dir="${2}" parent base
  [[ -n "$signal_file" && -n "$signal_dir" && "$signal_dir" == /* && "$signal_dir" != / ]] || return 2
  parent="${signal_file%/*}"
  base="${signal_file##*/}"
  [[ "$parent" == "$signal_dir" && "$base" =~ ^jhw-pr-signals\.[A-Za-z0-9]+$ ]] || return 2
  [[ ! -L "$signal_file" ]] || return 1
  [[ ! -e "$signal_file" || -f "$signal_file" ]] || return 1
  [[ -e "$signal_file" ]] || return 0
  rm -f -- "$signal_file"
}

ship_signal_cleanup_all() {
  if [[ -n "${SHIP_SIGNAL_FILE:-}" ]]; then
    if [[ -e "$SHIP_SIGNAL_FILE" || -L "$SHIP_SIGNAL_FILE" ]]; then
      ship_signal_file_cleanup "$SHIP_SIGNAL_FILE" "${SHIP_SIGNAL_DIR:-}" || return 1
    fi
    SHIP_SIGNAL_FILE=''
    SHIP_SIGNAL_DIR=''
  fi
}

ship_signal_trap_handler_from_spec() {
  local spec="${1}" signal="${2}" expected
  case "$signal" in
    EXIT) expected=EXIT ;;
    HUP) expected=SIGHUP ;;
    INT) expected=SIGINT ;;
    TERM) expected=SIGTERM ;;
    *) return 2 ;;
  esac
  [[ "$spec" == "trap -- "* ]] || return 1
  spec="${spec#trap -- }"
  # `spec` comes only from Bash `trap -p`; eval reconstructs its shell-quoted argv.
  eval "set -- $spec"
  (( $# == 2 )) || return 1
  [[ "${2}" == "$expected" ]] || return 1
  printf '%s' "${1}"
}

ship_signal_current_trap_spec() {
  local signal="${1}" spec
  case "$signal" in EXIT|HUP|INT|TERM) ;; *) return 2 ;; esac
  spec="$(trap -p "$signal")" || return 1
  if [[ -n "$spec" ]]; then
    ship_signal_trap_handler_from_spec "$spec" "$signal" >/dev/null || return 1
  fi
  printf '%s' "$spec"
}

ship_signal_restore_trap_spec() {
  local spec="${1}" signal="${2}"
  case "$signal" in EXIT|HUP|INT|TERM) ;; *) return 2 ;; esac
  if [[ -n "$spec" ]]; then
    ship_signal_trap_handler_from_spec "$spec" "$signal" >/dev/null || return 1
    # The validated command was emitted by Bash itself and restores the exact caller handler.
    eval "$spec"
  else
    trap - "$signal"
  fi
}

ship_signal_restore_traps() {
  local restore_status=0
  ship_signal_restore_trap_spec "${SHIP_SIGNAL_PREV_EXIT_TRAP:-}" EXIT || restore_status=1
  ship_signal_restore_trap_spec "${SHIP_SIGNAL_PREV_HUP_TRAP:-}" HUP || restore_status=1
  ship_signal_restore_trap_spec "${SHIP_SIGNAL_PREV_INT_TRAP:-}" INT || restore_status=1
  ship_signal_restore_trap_spec "${SHIP_SIGNAL_PREV_TERM_TRAP:-}" TERM || restore_status=1
  return "$restore_status"
}

ship_signal_cleanup_on_exit() {
  local status="${1}" previous_spec="${SHIP_SIGNAL_PREV_EXIT_TRAP:-}"
  ship_signal_cleanup_all >/dev/null 2>&1 || true
  trap - EXIT HUP INT TERM
  SHIP_SIGNAL_CLEANUP_INSTALLED=false
  if [[ -n "$previous_spec" ]]; then
    # Run the caller EXIT trap once in a child exit context so its `$?` remains the original status.
    ( eval "$previous_spec"; exit "$status" ) || true
  fi
  exit "$status"
}

ship_signal_handle_signal() {
  local signal="${1}" status="${2}" previous_spec=''
  case "$signal" in
    HUP) previous_spec="${SHIP_SIGNAL_PREV_HUP_TRAP:-}" ;;
    INT) previous_spec="${SHIP_SIGNAL_PREV_INT_TRAP:-}" ;;
    TERM) previous_spec="${SHIP_SIGNAL_PREV_TERM_TRAP:-}" ;;
    *) return 2 ;;
  esac
  ship_signal_cleanup_all >/dev/null 2>&1 || true
  ship_signal_restore_traps >/dev/null 2>&1 || trap - EXIT HUP INT TERM
  SHIP_SIGNAL_CLEANUP_INSTALLED=false
  [[ -z "$previous_spec" ]] || kill -s "$signal" "$$"
  exit "$status"
}

ship_signal_cleanup_install() {
  [[ "${SHIP_SIGNAL_CLEANUP_INSTALLED:-false}" == false ]] || return 2
  SHIP_SIGNAL_PREV_EXIT_TRAP="$(ship_signal_current_trap_spec EXIT)" || return 1
  SHIP_SIGNAL_PREV_HUP_TRAP="$(ship_signal_current_trap_spec HUP)" || return 1
  SHIP_SIGNAL_PREV_INT_TRAP="$(ship_signal_current_trap_spec INT)" || return 1
  SHIP_SIGNAL_PREV_TERM_TRAP="$(ship_signal_current_trap_spec TERM)" || return 1
  trap 'ship_signal_cleanup_on_exit "$?"' EXIT
  trap 'ship_signal_handle_signal HUP 129' HUP
  trap 'ship_signal_handle_signal INT 130' INT
  trap 'ship_signal_handle_signal TERM 143' TERM
  SHIP_SIGNAL_CLEANUP_INSTALLED=true
}

ship_signal_cleanup_finish() {
  local cleanup_status=0
  [[ "${SHIP_SIGNAL_CLEANUP_INSTALLED:-false}" == true ]] || return 2
  ship_signal_cleanup_all || cleanup_status=1
  ship_signal_restore_traps || cleanup_status=1
  SHIP_SIGNAL_CLEANUP_INSTALLED=false
  SHIP_SIGNAL_PREV_EXIT_TRAP=''
  SHIP_SIGNAL_PREV_HUP_TRAP=''
  SHIP_SIGNAL_PREV_INT_TRAP=''
  SHIP_SIGNAL_PREV_TERM_TRAP=''
  return "$cleanup_status"
}

ship_auto_fix_push_ready() {
  local base_ref head
  jhw_pr_validate_review_status_rows autofix "$@" || return
  case "${EFFECTIVE_REVIEW_POLICY:-}" in skip|auto=false) return 0 ;; esac
  base_ref="$(jhw_pr_expected_base)" || return
  head="$(git rev-parse HEAD)" || return 1
  jhw_pr_base_workflow_drift_gate "$base_ref" "$head"
}
