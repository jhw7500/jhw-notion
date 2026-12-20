#!/bin/bash
# Source-only wiring boundary. The deployment driver owns inventory and leases.
if [[ "${BASH_SOURCE[0]}" = "$0" ]]; then exit 64; fi

SCRIPT_DIR="${SCRIPT_DIR:?source library requires canonical repository root}"
MCP_ENTRY="$SCRIPT_DIR/mcp-server/dist/index.js"
CONTROL_ENTRY="$SCRIPT_DIR/mcp-server/dist/control/cli.js"
CONTROL_LINK="$HOME/.local/bin/jhw-control"
HOST_LAUNCHER="$HOME/.local/bin/jhw-control-host"
CONTROL_HOOK_ENTRY="$SCRIPT_DIR/scripts/jhw-control-hook"
CONTROL_HOOK_LINK="$HOME/.local/bin/jhw-control-hook"
CONFIG_EDITOR="$SCRIPT_DIR/scripts/install-config.mjs"
SKILL_ROOT="$SCRIPT_DIR/skills"
# --adopt-from: sibling checkout of the same repository whose legacy install a
# first managed activation takes over. The deployment driver validates it.
ADOPT_ROOT="${JHW_ADOPT_FROM:-}"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

ok() { echo -e "  ${GREEN}✅ $1${NC}"; }
skip() { echo -e "  ${YELLOW}⏭️  $1${NC}"; }
fail() { echo -e "  ${RED}❌ $1${NC}"; }

validate_supported_tui_root() {
  local directory="$1" label="$2"
  [ -e "$directory" ] || [ -L "$directory" ] || return 0
  if ! node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const directory = path.resolve(process.argv[1]);
    const info = fs.lstatSync(directory);
    if (info.isSymbolicLink() || !info.isDirectory() || fs.realpathSync(directory) !== directory ||
        (typeof process.getuid === "function" && info.uid !== process.getuid())) process.exit(1);
  ' "$directory" 2>/dev/null; then
    fail "$label 설정 root가 current-user-owned real directory가 아니므로 설치를 중단합니다."
    exit 1
  fi
}

require_control_host() {
  local contract
  if [ ! -x "$HOST_LAUNCHER" ]; then
    fail "지원되는 jhw-control-host v5, v6 또는 v7이 필요합니다. claude-config/install.sh를 먼저 실행하세요."
    exit 1
  fi
  if ! contract="$("$HOST_LAUNCHER" --contract 2>/dev/null)"; then
    fail "jhw-control-host 계약을 확인할 수 없습니다. claude-config/install.sh를 다시 실행하세요."
    exit 1
  fi
  if ! JHW_CONTROL_HOST_CONTRACT="$contract" node -e '
    const { isDeepStrictEqual } = require("node:util");
    const v5 = {
      commands: ["unlock", "preflight", "portfolio status", "task start", "task child-start", "task contract", "task completion-ready", "task promote", "task status", "task handoff", "task finish", "task recover", "task assert-owner", "board status", "board acquire", "board with"],
      credential_policy: "secure-store-only",
      name: "jhw-control-host",
      version: 5,
    };
    const v6 = {
      ...v5,
      commands: [...v5.commands, "repository register"],
      version: 6,
    };
    const v7 = {
      ...v6,
      commands: [...v6.commands, "project register"],
      version: 7,
    };
    let actual;
    try {
      actual = JSON.parse(process.env.JHW_CONTROL_HOST_CONTRACT);
    } catch {
      process.exit(1);
    }
    process.exit(isDeepStrictEqual(actual, v5) || isDeepStrictEqual(actual, v6) || isDeepStrictEqual(actual, v7) ? 0 : 1);
  '; then
    fail "지원되는 jhw-control-host v5, v6 또는 v7 secure-store-only 계약이 필요합니다. claude-config/install.sh를 다시 실행하세요."
    exit 1
  fi
}

usage() {
  echo "Usage: $0 [--uninstall]"
  echo "  (no args)    설치: MCP 서버 빌드 + jhw-control/스킬 심링크 + MCP 등록"
  echo "  --uninstall  제거: 이 저장소 소유 심링크 삭제 + MCP 등록 해제"
  exit 0
}

# Runs a command that prints one path (readlink/realpath) and stores it exactly
# in EXACT_PATH. Command substitution strips every trailing newline, so a
# sentinel keeps newlines that belong to the path; only the printed one goes.
exact_path_output() {
  local value
  value="$("$@" 2>/dev/null; status=$?; printf x; exit "$status")" || return 1
  value="${value%x}"
  EXACT_PATH="${value%$'\n'}"
}

# Succeeds when $1 is a symlink whose target string is exactly $2.
is_exact_link() {
  [ -L "$1" ] && exact_path_output readlink -- "$1" && [ "$EXACT_PATH" = "$2" ]
}

# readlink -f 결과가 저장소 root와 같거나 그 아래일 때만 project-owned로
# 취급한다. 단순 문자열 prefix 비교(`/repo-foreign`)는 허용하지 않는다.
is_repo_owned_symlink() {
  local link="$1"
  local resolved_link resolved_repo
  [ -L "$link" ] || return 1
  exact_path_output readlink -f -- "$link" || return 1
  resolved_link="$EXACT_PATH"
  exact_path_output readlink -f -- "$SCRIPT_DIR" || return 1
  resolved_repo="$EXACT_PATH"
  case "$resolved_link" in
    "$resolved_repo"|"$resolved_repo"/*) return 0 ;;
    *) return 1 ;;
  esac
}

# Read-only ownership predicate shared by install_wiring and plan_wiring:
# succeeds when $1 exists and is not exactly a symlink to $2.
is_foreign_link_destination() {
  local target="$1" source="$2"
  [ -e "$target" ] || [ -L "$target" ] || return 1
  ! is_exact_link "$target" "$source"
}

# Succeeds when $1 is exactly the link the legacy installer wrote from the adopt
# root for legacy relative path $2, and that path is a real file or directory
# inside the adopt root (no symlink on the way, no relative link string).
is_adoptable_link() {
  local link="$1" relative="$2" expected
  [ -n "$ADOPT_ROOT" ] || return 1
  expected="$ADOPT_ROOT/$relative"
  is_exact_link "$link" "$expected" || return 1
  exact_path_output realpath -e -- "$expected" && [ "$EXACT_PATH" = "$expected" ] || return 1
  [ -f "$expected" ] || [ -d "$expected" ]
}

# Wire removes an adoptable legacy link so the normal install path re-creates
# it for this checkout; preimages restore it if the first activation fails.
release_adopted_link() {
  if is_adoptable_link "$1" "$2"; then rm -f -- "$1"; fi
}

install_control_cli() {
  if [ ! -x "$CONTROL_ENTRY" ]; then
    fail "jhw-control 빌드 결과가 없거나 실행할 수 없습니다: $CONTROL_ENTRY"
    exit 1
  fi

  mkdir -p "$(dirname "$CONTROL_LINK")"
  if is_foreign_link_destination "$CONTROL_LINK" "$CONTROL_ENTRY"; then
    fail "$CONTROL_LINK 가 다른 파일/링크입니다. 보존을 위해 설치를 중단합니다."
    exit 1
  fi
  if [ -L "$CONTROL_LINK" ]; then
    skip "$CONTROL_LINK 이미 최신"
    return
  fi
  ln -s "$CONTROL_ENTRY" "$CONTROL_LINK"
  ok "$CONTROL_LINK → $CONTROL_ENTRY"
}

uninstall_control_cli() {
  remove_owned_link_transaction "$CONTROL_LINK" "$CONTROL_ENTRY" "$CONTROL_LINK"
}

HOOK_LINK_CREATED=0
INSTALL_TRANSACTION_ACTIVE=0
HOOKS_CONFIG_CHANGED=0
HOOKS_CONFIG_FILE=""
HOOKS_ADAPTER="codex"
HOOKS_DISPLAY_NAME="Codex"
HOOKS_TRANSACTION_DIR=""
HOOKS_TRANSACTION_STAGE=""
HOOKS_TRANSACTION_METADATA=""
HOOKS_TRANSACTION_PRESERVE=0
CLAUDE_HOOKS_CONFIG_CHANGED=0
CLAUDE_HOOKS_CONFIG_FILE=""
CLAUDE_HOOKS_TRANSACTION_DIR=""
CLAUDE_HOOKS_TRANSACTION_STAGE=""
CLAUDE_HOOKS_TRANSACTION_METADATA=""
CLAUDE_HOOKS_TRANSACTION_PRESERVE=0
CODEX_HOOKS_CONFIG_CHANGED=0
CODEX_HOOKS_CONFIG_FILE=""
CODEX_HOOKS_TRANSACTION_DIR=""
CODEX_HOOKS_TRANSACTION_STAGE=""
CODEX_HOOKS_TRANSACTION_METADATA=""
CODEX_HOOKS_TRANSACTION_PRESERVE=0
GUARD_HOOK_SCOPE=""
GUARD_POLICY_FILE=""
GUARD_POLICY_TRANSITION=""
GUARD_POLICY_CHANGED=0
GUARD_POLICY_TRANSACTION_DIR=""
GUARD_POLICY_TRANSACTION_STAGE=""
GUARD_POLICY_TRANSACTION_FINALIZE_FROM=""
GUARD_POLICY_TRANSACTION_METADATA=""
GUARD_POLICY_TRANSACTION_PRESERVE=0
CONTROL_HOOK_LINK_TRANSACTION_DIR=""
CONTROL_HOOK_LINK_TRANSACTION_STAGE=""
CONTROL_HOOK_LINK_TRANSACTION_METADATA=""
CONTROL_HOOK_LINK_TRANSACTION_PRESERVE=0
CONTROL_HOOK_LINK_REMOVE_OUTCOME=""
INSTALL_UNPROTECTED=0
MIGRATION_HOOK_TRANSACTION_DIR=""
CODEX_BACKUP_PRUNE_FILE=""
# Adapters whose removed owned MCP entry carried non-default env (names only).
ENV_DROPPED=""

validate_control_artifacts() {
  if [ ! -x "$CONTROL_ENTRY" ]; then
    fail "jhw-control 빌드 결과가 없거나 실행할 수 없습니다: $CONTROL_ENTRY"
    exit 1
  fi
  if [ ! -x "$CONTROL_HOOK_ENTRY" ]; then
    fail "jhw-control-hook 실행 파일이 없거나 실행할 수 없습니다: $CONTROL_HOOK_ENTRY"
    exit 1
  fi
  if { [ -e "$CONTROL_LINK" ] || [ -L "$CONTROL_LINK" ]; } && ! is_repo_owned_symlink "$CONTROL_LINK"; then
    fail "$CONTROL_LINK 가 다른 파일/링크입니다. 보존을 위해 설치를 중단합니다."
    exit 1
  fi
  if is_foreign_link_destination "$CONTROL_HOOK_LINK" "$CONTROL_HOOK_ENTRY"; then
    fail "$CONTROL_HOOK_LINK 가 다른 파일/링크입니다. 보존을 위해 설치를 중단합니다."
    exit 1
  fi
}

install_control_hook() {
  if [ ! -x "$CONTROL_HOOK_ENTRY" ]; then
    fail "jhw-control-hook 실행 파일이 없거나 실행할 수 없습니다: $CONTROL_HOOK_ENTRY"
    exit 1
  fi
  mkdir -p "$(dirname "$CONTROL_HOOK_LINK")"
  if is_foreign_link_destination "$CONTROL_HOOK_LINK" "$CONTROL_HOOK_ENTRY"; then
    fail "$CONTROL_HOOK_LINK 가 다른 파일/링크입니다. 보존을 위해 설치를 중단합니다."
    exit 1
  fi
  if [ -L "$CONTROL_HOOK_LINK" ]; then
    HOOK_LINK_CREATED=0
    skip "$CONTROL_HOOK_LINK 이미 최신"
    return
  fi
  ln -s -- "$CONTROL_HOOK_ENTRY" "$CONTROL_HOOK_LINK"
  HOOK_LINK_CREATED=1
  ok "$CONTROL_HOOK_LINK → $CONTROL_HOOK_ENTRY"
}

rollback_new_control_hook() {
  [ "$HOOK_LINK_CREATED" -eq 1 ] || return 0
  if [ -n "$CONTROL_HOOK_LINK_TRANSACTION_DIR" ]; then
    report_control_hook_link_transaction
    return 1
  fi
  if ! remove_control_hook_link_transaction; then
    fail "새 hook launcher 제거를 안전하게 확인하지 못했습니다."
    return 1
  fi
  HOOK_LINK_CREATED=0
}

allocate_control_hook_link_transaction() {
  local directory
  directory="$(dirname "$CONTROL_HOOK_LINK")"
  CONTROL_HOOK_LINK_TRANSACTION_STAGE=""
  CONTROL_HOOK_LINK_TRANSACTION_METADATA=""
  CONTROL_HOOK_LINK_TRANSACTION_PRESERVE=0
  CONTROL_HOOK_LINK_REMOVE_OUTCOME=""
  CONTROL_HOOK_LINK_TRANSACTION_DIR="$(mktemp -d "$directory/.jhw-control-hook-link-txn.XXXXXX")"
  chmod 0700 "$CONTROL_HOOK_LINK_TRANSACTION_DIR"
}

inspect_control_hook_link_transaction() {
  [ -n "$CONTROL_HOOK_LINK_TRANSACTION_DIR" ] || return 1
  if ! CONTROL_HOOK_LINK_TRANSACTION_METADATA="$(node "$CONFIG_EDITOR" \
      "inspect-control-hook-link-transaction" "$CONTROL_HOOK_LINK" "$CONTROL_HOOK_ENTRY" \
      "$SCRIPT_DIR" "$CONTROL_HOOK_LINK_TRANSACTION_DIR" 2>/dev/null)"; then
    return 1
  fi
  CONTROL_HOOK_LINK_TRANSACTION_STAGE="$(node -e '
    const value = JSON.parse(process.argv[1]);
    if (!value || typeof value.stage !== "string") process.exit(1);
    process.stdout.write(value.stage);
  ' "$CONTROL_HOOK_LINK_TRANSACTION_METADATA" 2>/dev/null)"
}

report_control_hook_link_transaction() {
  if [ ! -e "$CONTROL_HOOK_LINK_TRANSACTION_DIR" ] && [ ! -L "$CONTROL_HOOK_LINK_TRANSACTION_DIR" ]; then
    fail "hook launcher transaction evidence was removed; parent-directory durability is unconfirmed"
    return
  fi
  fail "private hook launcher transaction path: $CONTROL_HOOK_LINK_TRANSACTION_DIR"
  if inspect_control_hook_link_transaction; then
    fail "hook launcher transaction metadata: $CONTROL_HOOK_LINK_TRANSACTION_METADATA"
  else
    fail "hook launcher transaction metadata를 안전하게 확인할 수 없습니다. evidence를 보존합니다."
  fi
}

report_control_hook_link_manual_recovery() {
  local evidence="$CONTROL_HOOK_LINK_TRANSACTION_DIR/captured-link"
  CONTROL_HOOK_LINK_TRANSACTION_PRESERVE=1
  fail "manual recovery required"
  if [ -L "$evidence" ]; then
    fail "preserved recovery object: $evidence"
  elif [ -d "$evidence" ]; then
    fail "preserved subtree: $evidence"
  elif [ -e "$evidence" ]; then
    fail "preserved recovery object: $evidence"
  else
    fail "captured launcher evidence is unknown or absent"
  fi
  if [ -L "$CONTROL_HOOK_LINK" ]; then
    fail "live hook launcher currently contains a symlink; captured restoration is unconfirmed"
  elif [ -d "$CONTROL_HOOK_LINK" ]; then
    fail "live hook launcher currently contains a directory; captured restoration is unconfirmed"
  elif [ -e "$CONTROL_HOOK_LINK" ]; then
    fail "live hook launcher currently contains an object; captured restoration is unconfirmed"
  else
    fail "live hook launcher is unknown or absent; captured restoration is unconfirmed"
  fi
  report_control_hook_link_transaction
}

finalize_control_hook_link_transaction() {
  local expected_stage="$1" rc
  if node "$CONFIG_EDITOR" "finalize-control-hook-link-transaction" \
      "$CONTROL_HOOK_LINK" "$CONTROL_HOOK_ENTRY" "$SCRIPT_DIR" \
      "$CONTROL_HOOK_LINK_TRANSACTION_DIR" "$expected_stage" 2>/dev/null; then
    rc=0
  else
    rc=$?
  fi
  if [ "$rc" -eq 7 ]; then
    fail "hook launcher transaction evidence was removed; parent-directory durability is unconfirmed"
    return 7
  fi
  [ "$rc" -eq 0 ] || return "$rc"
  CONTROL_HOOK_LINK_TRANSACTION_DIR=""
  CONTROL_HOOK_LINK_TRANSACTION_STAGE=""
  CONTROL_HOOK_LINK_TRANSACTION_METADATA=""
}

remove_control_hook_link_transaction() {
  local rc
  allocate_control_hook_link_transaction
  if node "$CONFIG_EDITOR" "remove-control-hook-link-transaction" \
      "$CONTROL_HOOK_LINK" "$CONTROL_HOOK_ENTRY" "$SCRIPT_DIR" \
      "$CONTROL_HOOK_LINK_TRANSACTION_DIR" 2>/dev/null; then
    rc=0
  else
    rc=$?
  fi
  if ! inspect_control_hook_link_transaction; then
    CONTROL_HOOK_LINK_TRANSACTION_PRESERVE=1
    fail "hook launcher removal transaction을 안전하게 확인하지 못했습니다. live 상태는 확인되지 않았습니다."
    report_control_hook_link_transaction
    return 1
  fi
  case "$CONTROL_HOOK_LINK_TRANSACTION_STAGE" in
    removed-owned)
      CONTROL_HOOK_LINK_REMOVE_OUTCOME="removed"
      ;;
    unchanged-absent)
      CONTROL_HOOK_LINK_REMOVE_OUTCOME="absent"
      ;;
    foreign-untouched|foreign-republished)
      CONTROL_HOOK_LINK_REMOVE_OUTCOME="foreign"
      ;;
    manual-recovery-required)
      report_control_hook_link_manual_recovery
      return 1
      ;;
    *)
      CONTROL_HOOK_LINK_TRANSACTION_PRESERVE=1
      fail "hook launcher removal은 recovery가 필요한 상태입니다 (rc=$rc, stage=$CONTROL_HOOK_LINK_TRANSACTION_STAGE)."
      report_control_hook_link_transaction
      return 1
      ;;
  esac
  if [[ "${1:-}" = retain ]]; then return 0; fi
  if ! finalize_control_hook_link_transaction "$CONTROL_HOOK_LINK_TRANSACTION_STAGE"; then
    CONTROL_HOOK_LINK_TRANSACTION_PRESERVE=1
    fail "확인된 hook launcher transaction evidence 정리에 실패했습니다."
    report_control_hook_link_transaction
    return 1
  fi
}

remove_owned_link_transaction() {
  local target="$1" source="$2" label="$3" previous_link previous_entry outcome
  if [ ! -e "$target" ] && [ ! -L "$target" ]; then return 0; fi
  previous_link="$CONTROL_HOOK_LINK"
  previous_entry="$CONTROL_HOOK_ENTRY"
  CONTROL_HOOK_LINK="$target"
  CONTROL_HOOK_ENTRY="$source"
  if ! reject_stale_control_hook_link_transactions || ! remove_control_hook_link_transaction; then
    CONTROL_HOOK_LINK="$previous_link"
    CONTROL_HOOK_ENTRY="$previous_entry"
    return 1
  fi
  outcome="$CONTROL_HOOK_LINK_REMOVE_OUTCOME"
  CONTROL_HOOK_LINK="$previous_link"
  CONTROL_HOOK_ENTRY="$previous_entry"
  case "$outcome" in
    removed) ok "$label 심링크 제거" ;;
    foreign) skip "$label 는 이 저장소 소유가 아니므로 보존" ;;
  esac
}

allocate_hook_transaction() {
  local adapter="$1" display_name="$2" hooks_file="$3" directory prefix
  HOOKS_ADAPTER="$adapter"
  HOOKS_DISPLAY_NAME="$display_name"
  HOOKS_CONFIG_FILE="$hooks_file"
  HOOKS_CONFIG_CHANGED=0
  HOOKS_TRANSACTION_STAGE=""
  HOOKS_TRANSACTION_METADATA=""
  HOOKS_TRANSACTION_PRESERVE=0
  directory="$(dirname "$hooks_file")"
  prefix=".$(basename "$hooks_file").jhw-txn.XXXXXX"
  mkdir -p "$directory"
  HOOKS_TRANSACTION_DIR="$(mktemp -d "$directory/$prefix")"
  chmod 0700 "$HOOKS_TRANSACTION_DIR"
}

allocate_codex_hook_transaction() {
  allocate_hook_transaction codex Codex "$1"
}

allocate_claude_hook_transaction() {
  allocate_hook_transaction claude Claude "$1"
}

clear_current_hook_transaction() {
  HOOKS_CONFIG_CHANGED=0
  HOOKS_CONFIG_FILE=""
  HOOKS_TRANSACTION_DIR=""
  HOOKS_TRANSACTION_STAGE=""
  HOOKS_TRANSACTION_METADATA=""
  HOOKS_TRANSACTION_PRESERVE=0
}

save_claude_hook_transaction() {
  [ "$HOOKS_ADAPTER" = "claude" ] || return 1
  CLAUDE_HOOKS_CONFIG_CHANGED="$HOOKS_CONFIG_CHANGED"
  CLAUDE_HOOKS_CONFIG_FILE="$HOOKS_CONFIG_FILE"
  CLAUDE_HOOKS_TRANSACTION_DIR="$HOOKS_TRANSACTION_DIR"
  CLAUDE_HOOKS_TRANSACTION_STAGE="$HOOKS_TRANSACTION_STAGE"
  CLAUDE_HOOKS_TRANSACTION_METADATA="$HOOKS_TRANSACTION_METADATA"
  CLAUDE_HOOKS_TRANSACTION_PRESERVE="$HOOKS_TRANSACTION_PRESERVE"
  clear_current_hook_transaction
}

load_claude_hook_transaction() {
  [ -n "$CLAUDE_HOOKS_TRANSACTION_DIR" ] || return 1
  HOOKS_ADAPTER="claude"
  HOOKS_DISPLAY_NAME="Claude"
  HOOKS_CONFIG_CHANGED="$CLAUDE_HOOKS_CONFIG_CHANGED"
  HOOKS_CONFIG_FILE="$CLAUDE_HOOKS_CONFIG_FILE"
  HOOKS_TRANSACTION_DIR="$CLAUDE_HOOKS_TRANSACTION_DIR"
  HOOKS_TRANSACTION_STAGE="$CLAUDE_HOOKS_TRANSACTION_STAGE"
  HOOKS_TRANSACTION_METADATA="$CLAUDE_HOOKS_TRANSACTION_METADATA"
  HOOKS_TRANSACTION_PRESERVE="$CLAUDE_HOOKS_TRANSACTION_PRESERVE"
}

clear_saved_claude_hook_transaction() {
  CLAUDE_HOOKS_CONFIG_CHANGED=0
  CLAUDE_HOOKS_CONFIG_FILE=""
  CLAUDE_HOOKS_TRANSACTION_DIR=""
  CLAUDE_HOOKS_TRANSACTION_STAGE=""
  CLAUDE_HOOKS_TRANSACTION_METADATA=""
  CLAUDE_HOOKS_TRANSACTION_PRESERVE=0
}

save_codex_hook_transaction() {
  [ "$HOOKS_ADAPTER" = "codex" ] || return 1
  CODEX_HOOKS_CONFIG_CHANGED="$HOOKS_CONFIG_CHANGED"
  CODEX_HOOKS_CONFIG_FILE="$HOOKS_CONFIG_FILE"
  CODEX_HOOKS_TRANSACTION_DIR="$HOOKS_TRANSACTION_DIR"
  CODEX_HOOKS_TRANSACTION_STAGE="$HOOKS_TRANSACTION_STAGE"
  CODEX_HOOKS_TRANSACTION_METADATA="$HOOKS_TRANSACTION_METADATA"
  CODEX_HOOKS_TRANSACTION_PRESERVE="$HOOKS_TRANSACTION_PRESERVE"
  clear_current_hook_transaction
}

load_codex_hook_transaction() {
  [ -n "$CODEX_HOOKS_TRANSACTION_DIR" ] || return 1
  HOOKS_ADAPTER="codex"
  HOOKS_DISPLAY_NAME="Codex"
  HOOKS_CONFIG_CHANGED="$CODEX_HOOKS_CONFIG_CHANGED"
  HOOKS_CONFIG_FILE="$CODEX_HOOKS_CONFIG_FILE"
  HOOKS_TRANSACTION_DIR="$CODEX_HOOKS_TRANSACTION_DIR"
  HOOKS_TRANSACTION_STAGE="$CODEX_HOOKS_TRANSACTION_STAGE"
  HOOKS_TRANSACTION_METADATA="$CODEX_HOOKS_TRANSACTION_METADATA"
  HOOKS_TRANSACTION_PRESERVE="$CODEX_HOOKS_TRANSACTION_PRESERVE"
}

clear_saved_codex_hook_transaction() {
  CODEX_HOOKS_CONFIG_CHANGED=0
  CODEX_HOOKS_CONFIG_FILE=""
  CODEX_HOOKS_TRANSACTION_DIR=""
  CODEX_HOOKS_TRANSACTION_STAGE=""
  CODEX_HOOKS_TRANSACTION_METADATA=""
  CODEX_HOOKS_TRANSACTION_PRESERVE=0
}

reject_stale_hook_transactions() {
  local directory="$1" pattern="$2" display_name="$3" candidate found=0
  [ -d "$directory" ] || return 0
  for candidate in "$directory"/$pattern; do
    [ -e "$candidate" ] || [ -L "$candidate" ] || continue
    if [ "$found" -eq 0 ]; then
      fail "abandoned $display_name hook transaction evidence blocks this operation: $candidate"
    else
      fail "additional abandoned $display_name hook transaction evidence: $candidate"
    fi
    found=1
  done
  if [ "$found" -eq 1 ]; then
    fail "Review and recover/remove the private transaction path before retrying; its contents were not printed."
    return 1
  fi
}

reject_stale_codex_hook_transactions() {
  reject_stale_hook_transactions "$HOME/.codex" '.hooks.json.jhw-txn.*' Codex
}

reject_stale_claude_hook_transactions() {
  reject_stale_hook_transactions "$HOME/.claude" '.settings.json.jhw-txn.*' Claude
}

reject_stale_guard_policy_transactions() {
  reject_stale_hook_transactions "$HOME/.config/jhw-control" '.guard-policy.json.jhw-txn.*' "Guard policy"
}

reject_stale_control_hook_link_transactions() {
  local candidate found=0 directory
  directory="$(dirname "$CONTROL_HOOK_LINK")"
  [ -d "$directory" ] || return 0
  for candidate in "$directory"/.jhw-control-hook-link-txn.*; do
    [ -e "$candidate" ] || [ -L "$candidate" ] || continue
    if [ "$found" -eq 0 ]; then
      fail "abandoned hook launcher transaction evidence blocks this operation: $candidate"
    else
      fail "additional abandoned hook launcher transaction evidence: $candidate"
    fi
    found=1
  done
  if [ "$found" -eq 1 ]; then
    fail "Review and recover/remove the private launcher transaction path before retrying; its contents were not printed."
    return 1
  fi
}

inspect_codex_hook_transaction() {
  [ -n "$HOOKS_TRANSACTION_DIR" ] || return 1
  if ! HOOKS_TRANSACTION_METADATA="$(node "$CONFIG_EDITOR" "inspect-${HOOKS_ADAPTER}-hooks-transaction" \
      "$HOOKS_CONFIG_FILE" "$MCP_ENTRY" "$SCRIPT_DIR" "$HOOKS_TRANSACTION_DIR" 2>/dev/null)"; then
    return 1
  fi
  HOOKS_TRANSACTION_STAGE="$(node -e '
    const value = JSON.parse(process.argv[1]);
    if (!value || typeof value.stage !== "string") process.exit(1);
    process.stdout.write(value.stage);
  ' "$HOOKS_TRANSACTION_METADATA" 2>/dev/null)"
}

report_codex_hook_transaction() {
  if [ ! -e "$HOOKS_TRANSACTION_DIR" ] && [ ! -L "$HOOKS_TRANSACTION_DIR" ]; then
    fail "transaction evidence was removed; parent-directory durability is unconfirmed"
    return
  fi
  fail "private hook transaction path: $HOOKS_TRANSACTION_DIR"
  if inspect_codex_hook_transaction; then
    fail "transaction metadata: $HOOKS_TRANSACTION_METADATA"
  else
    fail "transaction metadata를 안전하게 확인할 수 없습니다. directory를 그대로 보존합니다."
  fi
}

report_durable_manual_hook_recovery() {
  local evidence_path="$HOOKS_TRANSACTION_DIR/$1"
  [ "$HOOKS_TRANSACTION_STAGE" = "manual-recovery-required" ] || return 1
  [ -e "$evidence_path" ] || [ -L "$evidence_path" ] || return 1

  HOOKS_TRANSACTION_PRESERVE=1
  fail "manual recovery required"
  if [ -L "$evidence_path" ]; then
    fail "preserved recovery object: $evidence_path"
  elif [ -d "$evidence_path" ]; then
    fail "preserved subtree: $evidence_path"
  else
    fail "preserved recovery object: $evidence_path"
  fi

  if [ -L "$HOOKS_CONFIG_FILE" ]; then
    fail "live hooks path currently contains a symlink; restoration is unconfirmed"
  elif [ -d "$HOOKS_CONFIG_FILE" ]; then
    fail "live hooks path currently contains a directory; restoration is unconfirmed"
  elif [ -e "$HOOKS_CONFIG_FILE" ]; then
    fail "live hooks path currently contains an object; restoration is unconfirmed"
  else
    fail "live hooks path is unknown or absent; it was not restored"
  fi
  report_codex_hook_transaction
  fail "repository hook launcher는 수동 복구가 끝날 때까지 보존합니다."
}

finalize_codex_hook_transaction() {
  local expected_stage="$1" rc
  [ -n "$HOOKS_TRANSACTION_DIR" ] || return 0
  if node "$CONFIG_EDITOR" "finalize-${HOOKS_ADAPTER}-hooks-transaction" "$HOOKS_CONFIG_FILE" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "$HOOKS_TRANSACTION_DIR" "$expected_stage" 2>/dev/null; then
    rc=0
  else
    rc=$?
  fi
  if [ "$rc" -eq 7 ]; then
    fail "transaction evidence was removed; parent-directory durability is unconfirmed"
    return 7
  fi
  [ "$rc" -eq 0 ] || return "$rc"
  HOOKS_TRANSACTION_DIR=""
  HOOKS_TRANSACTION_STAGE=""
  HOOKS_TRANSACTION_METADATA=""
}

rollback_codex_hooks() {
  local rc finalize_mode="${1:-finalize}"
  [ "$HOOKS_CONFIG_CHANGED" -eq 1 ] && [ "$HOOKS_TRANSACTION_PRESERVE" -eq 0 ] || return 1
  if node "$CONFIG_EDITOR" "rollback-${HOOKS_ADAPTER}-hooks-transaction" "$HOOKS_CONFIG_FILE" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "$HOOKS_TRANSACTION_DIR" 2>/dev/null; then
    rc=0
  else
    rc=$?
  fi
  if ! inspect_codex_hook_transaction; then
    fail "$HOOKS_DISPLAY_NAME $(basename "$HOOKS_CONFIG_FILE") rollback 결과를 확인할 수 없습니다. current path를 단정하지 않습니다."
    report_codex_hook_transaction
    return 1
  fi
  if report_durable_manual_hook_recovery "candidate-live"; then
    return 1
  fi
  if [ "$rc" -eq 0 ] && [ "$HOOKS_TRANSACTION_STAGE" = "rollback-restored" ]; then
    HOOKS_CONFIG_CHANGED=0
    if [ "$finalize_mode" = retain ]; then
      return 0
    fi
    if ! finalize_codex_hook_transaction "rollback-restored"; then
      fail "확인된 rollback의 private evidence 정리에 실패했습니다."
      report_codex_hook_transaction
      return 1
    fi
    return 0
  fi
  if [ "$HOOKS_TRANSACTION_STAGE" = "rollback-capture-intent" ] &&
     { [ -e "$HOOKS_TRANSACTION_DIR/candidate-live" ] || [ -L "$HOOKS_TRANSACTION_DIR/candidate-live" ]; }; then
    fail "rollback candidate durability/recovery is incomplete (rc=$rc)."
    if [ -L "$HOOKS_TRANSACTION_DIR/candidate-live" ]; then
      fail "preserved recovery object: $HOOKS_TRANSACTION_DIR/candidate-live"
    elif [ -d "$HOOKS_TRANSACTION_DIR/candidate-live" ]; then
      fail "preserved subtree: $HOOKS_TRANSACTION_DIR/candidate-live"
    else
      fail "preserved recovery object: $HOOKS_TRANSACTION_DIR/candidate-live"
    fi
    fail "live hooks path is unknown or absent; it was not restored"
    report_codex_hook_transaction
    fail "repository hook launcher는 수동 검토가 끝날 때까지 보존합니다."
    return 1
  fi
  if [ "$HOOKS_TRANSACTION_STAGE" = "rollback-capture-recovered" ]; then
    fail "rollback candidate state was recovered without clobbering, but original rollback did not complete (rc=$rc)."
    fail "preserved rollback candidate: $HOOKS_TRANSACTION_DIR/candidate-live"
    report_codex_hook_transaction
    fail "repository hook launcher는 수동 검토가 끝날 때까지 보존합니다."
    return 1
  fi
  fail "$HOOKS_DISPLAY_NAME $(basename "$HOOKS_CONFIG_FILE") rollback이 concurrent/ambiguous 상태로 끝났습니다 (rc=$rc). current path를 단정하지 않습니다."
  report_codex_hook_transaction
  fail "repository hook launcher는 수동 검토가 끝날 때까지 보존합니다."
  return 1
}

rollback_current_guard_hook_transaction() {
  local rc finalize_mode="${1:-finalize}"
  if [ "$HOOKS_CONFIG_CHANGED" -eq 1 ] && [ "$HOOKS_TRANSACTION_PRESERVE" -eq 0 ]; then
    rollback_codex_hooks "$finalize_mode"
    rc=$?
    return "$rc"
  fi
  if [ -n "$HOOKS_TRANSACTION_DIR" ]; then
    report_codex_hook_transaction
    return 1
  fi
  return 0
}

preserve_all_guard_transactions() {
  GUARD_POLICY_TRANSACTION_PRESERVE=1
  HOOKS_TRANSACTION_PRESERVE=1
  CLAUDE_HOOKS_TRANSACTION_PRESERVE=1
  CODEX_HOOKS_TRANSACTION_PRESERVE=1
}

# Undo this install's unfinalized hook transactions and new launcher link.
# Returns nonzero when a hook transaction could not be rolled back.
rollback_install_transaction() {
  local current_was_codex=0
  [ "$INSTALL_TRANSACTION_ACTIVE" -eq 1 ] || return 0
  if ! rollback_guard_policy_transaction retain; then
    preserve_all_guard_transactions
    return 1
  fi
  if [ -n "$HOOKS_TRANSACTION_DIR" ]; then
    [ "$HOOKS_ADAPTER" = codex ] && current_was_codex=1
    if ! rollback_current_guard_hook_transaction retain; then
      preserve_all_guard_transactions
      return 1
    fi
    if [ "$current_was_codex" -eq 1 ]; then
      save_codex_hook_transaction || { preserve_all_guard_transactions; return 1; }
    fi
  fi
  if [ -n "$CLAUDE_HOOKS_TRANSACTION_DIR" ]; then
    if ! load_claude_hook_transaction || ! rollback_current_guard_hook_transaction retain; then
      preserve_all_guard_transactions
      return 1
    fi
  fi

  # No evidence is finalized until policy and every present adapter have all
  # reached the conclusively restored state.
  if [ -n "$HOOKS_TRANSACTION_DIR" ]; then
    finalize_codex_hook_transaction rollback-restored || { preserve_all_guard_transactions; return 1; }
    clear_saved_claude_hook_transaction
    clear_current_hook_transaction
  fi
  if [ -n "$CODEX_HOOKS_TRANSACTION_DIR" ]; then
    load_codex_hook_transaction || { preserve_all_guard_transactions; return 1; }
    finalize_codex_hook_transaction rollback-restored || { preserve_all_guard_transactions; return 1; }
    clear_saved_codex_hook_transaction
    clear_current_hook_transaction
  fi
  if [ -n "$GUARD_POLICY_TRANSACTION_DIR" ]; then
    finalize_guard_policy_transaction rollback-restored || { preserve_all_guard_transactions; return 1; }
    GUARD_POLICY_CHANGED=0
  fi
  rollback_new_control_hook
}

rollback_install_transaction_on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then rollback_install_transaction || :; fi
  trap - EXIT
  exit "$rc"
}

uninstall_control_hook() {
  if [ ! -e "$CONTROL_HOOK_LINK" ] && [ ! -L "$CONTROL_HOOK_LINK" ]; then
    skip "$CONTROL_HOOK_LINK 소유 hook launcher 없음"
    return
  fi
  if ! remove_control_hook_link_transaction; then
    fail "$CONTROL_HOOK_LINK 제거를 안전하게 완료하지 못했습니다."
    exit 1
  fi
  case "$CONTROL_HOOK_LINK_REMOVE_OUTCOME" in
    removed) ok "$CONTROL_HOOK_LINK 심링크 제거" ;;
    absent) skip "$CONTROL_HOOK_LINK 소유 hook launcher 없음" ;;
    foreign) skip "$CONTROL_HOOK_LINK 는 이 transaction이 소유한 hook launcher가 아니므로 보존" ;;
    *)
      fail "$CONTROL_HOOK_LINK 제거 결과를 확인하지 못했습니다."
      exit 1
      ;;
  esac
}

reject_all_private_hook_transactions() {
  if ! reject_stale_control_hook_link_transactions; then
    return 1
  fi
  reject_stale_codex_hook_transactions || return 1
  reject_stale_claude_hook_transactions || return 1
  reject_stale_guard_policy_transactions
}

install_owned_symlink() {
  local target="$1"
  local source="$2"
  local label="$3"
  mkdir -p "$(dirname "$target")"
  release_adopted_link "$target" skills/claude
  if is_foreign_link_destination "$target" "$source"; then
    fail "$label 대상이 다른 파일/링크입니다. 보존을 위해 설치를 중단합니다."
    exit 1
  fi
  if [ -L "$target" ]; then
    skip "$label 이미 최신"
    return
  fi
  ln -s -- "$source" "$target"
  ok "$label 심링크 설치"
}

uninstall_owned_symlink() {
  local target="$1"
  local source="$2"
  local label="$3"
  remove_owned_link_transaction "$target" "$source" "$label"
}

run_config_editor() {
  local operation="$1"
  local settings_file="$2"
  local changed_message="$3"
  local unchanged_message="$4"
  local stamp="${5:-unused}"
  local rc
  case "$operation" in
    register-*) mkdir -p "$(dirname "$settings_file")" ;;
  esac
  CONFIG_EDITOR_OUTPUT=""
  if CONFIG_EDITOR_OUTPUT="$(node "$CONFIG_EDITOR" "$operation" "$settings_file" "$MCP_ENTRY" "$SCRIPT_DIR" "$stamp")"; then
    CONFIG_EDITOR_CHANGED=1
    ok "$changed_message"
    return
  else
    rc=$?
  fi
  if [ "$rc" -eq 3 ]; then
    CONFIG_EDITOR_CHANGED=0
    skip "$unchanged_message"
    return
  fi
  if [ "$rc" -eq 4 ]; then
    fail "동일 이름의 외부 MCP 등록을 보존하기 위해 설치를 중단합니다."
    exit 1
  fi
  fail "MCP 설정을 안전하게 갱신하지 못했습니다."
  exit 1
}

register_mcp() {
  local settings_file="$1"
  local tui_name="$2"

  run_config_editor \
    "register-stdio" "$settings_file" \
    "$tui_name: jhw-notion 서버 추가" \
    "$tui_name: jhw-notion 서버 이미 최신"
}

register_opencode_mcp() {
  local settings_file="$1"

  run_config_editor \
    "register-opencode" "$settings_file" \
    "OpenCode: jhw-notion 서버 추가" \
    "OpenCode: jhw-notion 서버 이미 최신"
}

# config.toml에는 다른 MCP 서버의 시크릿도 들어있다. 백업 사본이 무한히 쌓이지 않도록
# 우리가 만든 것(.bak.jhw-notion.YYYYMMDDHHMMSS.UUID)만 최근 BACKUP_KEEP개까지 남긴다.
# 다른 도구가 만든 .bak(다른 이름 규칙)은 건드리지 않는다.
BACKUP_KEEP=3

prune_codex_backups() {
  local config_file="$1"
  local dir base
  dir="$(dirname "$config_file")"
  base="$(basename "$config_file")"

  # xargs는 공백이 든 경로를 쪼개 조용히 실패한다. 한 줄씩 그대로 넘긴다.
  while IFS= read -r old; do
    [ -n "$old" ] && rm -f -- "$old"
  done < <(
    find "$dir" -maxdepth 1 -type f -name "$base.bak.jhw-notion.*" 2>/dev/null |
      grep -E "\.bak\.jhw-notion\.[0-9]{14}\.[0-9a-f-]{36}$" |
      sort -r |
      tail -n +$((BACKUP_KEEP + 1))
  )
}

# Codex는 JSON이 아니라 ~/.codex/config.toml의 [mcp_servers.<id>] 섹션을 읽는다.
# TOML 파서가 없으므로 섹션 단위로 라인 편집한다(기존 섹션이 있으면 교체, 없으면 추가).
register_codex_mcp() {
  local config_file="$1"

  run_config_editor \
    "register-codex" "$config_file" \
    "Codex: jhw-notion 서버 추가" \
    "Codex: config.toml 이미 최신 (백업 생성 안 함)" \
    "$(date +%Y%m%d%H%M%S)"
  # Pruning deletes older backups irreversibly, so it waits for finalize.
  if [ "$CONFIG_EDITOR_CHANGED" -eq 1 ]; then
    CODEX_BACKUP_PRUNE_FILE="$config_file"
  fi
  node "$CONFIG_EDITOR" verify-codex-binding "$config_file" "$MCP_ENTRY" "$SCRIPT_DIR" || {
    fail "Codex: 생성된 MCP 환경 whitelist 검증에 실패했습니다."
    exit 1
  }
}

# Records adapter $1 when the entry the editor just removed carried non-default env.
record_env_dropped() {
  if [ "$CONFIG_EDITOR_CHANGED" -eq 1 ] && [ "$CONFIG_EDITOR_OUTPUT" = env-dropped ]; then
    ENV_DROPPED="${ENV_DROPPED:+$ENV_DROPPED }$1"
  fi
}

unregister_mcp() {
  local settings_file="$1"
  local tui_name="$2"

  run_config_editor \
    "unregister-stdio" "$settings_file" \
    "$tui_name: jhw-notion 서버 제거" \
    "$tui_name: 소유한 jhw-notion 등록 없음"
  record_env_dropped "${tui_name,,}"
}

unregister_codex_mcp() {
  local config_file="$1"

  run_config_editor \
    "unregister-codex" "$config_file" \
    "Codex: jhw-notion 서버 제거" \
    "Codex: 소유한 jhw-notion 등록 없음" \
    "$(date +%Y%m%d%H%M%S)"
  record_env_dropped codex
  if [ "$CONFIG_EDITOR_CHANGED" -eq 1 ]; then
    prune_codex_backups "$config_file"
  fi
}

unregister_opencode_mcp() {
  local settings_file="$1"

  run_config_editor \
    "unregister-opencode" "$settings_file" \
    "OpenCode: jhw-notion 서버 제거" \
    "OpenCode: 소유한 jhw-notion 등록 없음"
  record_env_dropped opencode
}

register_guard_hooks() {
  local hooks_file="$1" scope="${2:-all}" label="Guard hook 그룹" rc
  [ "$scope" != "session-end-only" ] || label="SessionEnd 증거 hook"
  mkdir -p "$(dirname "$hooks_file")"
  if node "$CONFIG_EDITOR" "register-${HOOKS_ADAPTER}-hooks-transaction" "$hooks_file" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "$HOOKS_TRANSACTION_DIR" "$scope" 2>/dev/null; then
    rc=0
  else
    rc=$?
  fi
  if ! inspect_codex_hook_transaction; then
    HOOKS_TRANSACTION_PRESERVE=1
    fail "$HOOKS_DISPLAY_NAME hook transaction manifest를 안전하게 확인하지 못했습니다."
    fail "live hooks path 상태는 확인되지 않았습니다."
    report_codex_hook_transaction
    exit 1
  fi
  if report_durable_manual_hook_recovery "captured-live"; then
    exit 1
  fi
  if [ "$rc" -eq 0 ] && [ "$HOOKS_TRANSACTION_STAGE" = "activated" ]; then
    HOOKS_CONFIG_CHANGED=1
    ok "$HOOKS_DISPLAY_NAME: $label 등록"
    return
  fi
  if [ "$rc" -eq 3 ] && [ "$HOOKS_TRANSACTION_STAGE" = "unchanged-restored" ]; then
    HOOKS_CONFIG_CHANGED=0
    if ! finalize_codex_hook_transaction "unchanged-restored"; then
      HOOKS_TRANSACTION_PRESERVE=1
      fail "unchanged hook transaction evidence 정리에 실패했습니다."
      report_codex_hook_transaction
      exit 1
    fi
    skip "$HOOKS_DISPLAY_NAME: $label 이미 최신"
    return
  fi
  if [ "$rc" -eq 4 ] && { [ "$HOOKS_TRANSACTION_STAGE" = "foreign-restored" ] ||
      [ "$HOOKS_TRANSACTION_STAGE" = "foreign-untouched" ]; }; then
    HOOKS_CONFIG_CHANGED=0
    if ! finalize_codex_hook_transaction "$HOOKS_TRANSACTION_STAGE"; then
      HOOKS_TRANSACTION_PRESERVE=1
      fail "foreign hook transaction evidence 정리에 실패했습니다."
      report_codex_hook_transaction
      exit 1
    fi
    fail "$HOOKS_DISPLAY_NAME $(basename "$hooks_file")이 안전한 객체 파일이 아니거나 소유 그룹이 중복되어 설치를 중단합니다."
    exit 1
  fi
  HOOKS_TRANSACTION_PRESERVE=1
  fail "$HOOKS_DISPLAY_NAME $(basename "$hooks_file") capture/publish가 concurrent 또는 ambiguous 상태입니다 (rc=$rc, stage=$HOOKS_TRANSACTION_STAGE)."
  report_codex_hook_transaction
  fail "live hooks path 상태는 확인되지 않았으며 repository hook launcher는 transaction 검토가 끝날 때까지 보존합니다."
  exit 1
}

register_codex_hooks() {
  register_guard_hooks "$@"
}

register_claude_hooks() {
  register_guard_hooks "$@"
}

finalize_registered_guard_hooks() {
  [ -n "$HOOKS_TRANSACTION_DIR" ] || return 0
  if ! inspect_codex_hook_transaction || [ "$HOOKS_TRANSACTION_STAGE" != "activated" ] ||
      ! finalize_codex_hook_transaction "activated"; then
    HOOKS_TRANSACTION_PRESERVE=1
    fail "$HOOKS_DISPLAY_NAME hook 설정은 publish됐지만 private transaction finalize를 확인하지 못했습니다."
    report_codex_hook_transaction
    return 1
  fi
  HOOKS_CONFIG_CHANGED=0
}

finalize_saved_claude_guard_hooks() {
  [ -n "$CLAUDE_HOOKS_TRANSACTION_DIR" ] || return 0
  load_claude_hook_transaction || return 1
  if ! finalize_registered_guard_hooks; then
    return 1
  fi
  clear_saved_claude_hook_transaction
  clear_current_hook_transaction
}

plan_guard_observe_transition() {
  local current="$1" transition
  [ "$current" = absent ] || [ "$current" = observe ] || return 2
  transition="$current:observe"
  node "$CONFIG_EDITOR" check-guard-policy-target "$HOME/.config/jhw-control/guard-policy.json" \
    "$MCP_ENTRY" "$SCRIPT_DIR" "" "$transition" >/dev/null 2>&1 || return 1
  if [ -d "$CLAUDE_DIR" ]; then
    node "$CONFIG_EDITOR" check-claude-hooks "$CLAUDE_DIR/settings.json" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "" all >/dev/null 2>&1 || return 1
  fi
  if [ -d "$CODEX_DIR" ]; then
    node "$CONFIG_EDITOR" check-codex-hooks "$CODEX_DIR/hooks.json" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "" all >/dev/null 2>&1 || return 1
  fi
}

resolve_guard_hook_scope() {
  if ! control_coordinates_absent; then
    GUARD_HOOK_SCOPE=all
    return 0
  fi
  if node "$CONFIG_EDITOR" check-guard-policy "$HOME/.config/jhw-control/guard-policy.json" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "" observe:observe >/dev/null 2>&1; then
    GUARD_HOOK_SCOPE=all
    return 0
  fi
  if node "$CONFIG_EDITOR" check-guard-policy "$HOME/.config/jhw-control/guard-policy.json" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "" absent:observe >/dev/null 2>&1; then
    GUARD_HOOK_SCOPE=session-end-only
    return 0
  fi
  fail "live Guard policy가 없거나 안전한 observe policy가 아닙니다."
  return 1
}

allocate_guard_policy_transaction() {
  local directory="$HOME/.config/jhw-control"
  [ -d "$directory" ] && [ ! -L "$directory" ] || return 1
  GUARD_POLICY_FILE="$directory/guard-policy.json"
  GUARD_POLICY_TRANSACTION_DIR="$(mktemp -d "$directory/.guard-policy.json.jhw-txn.XXXXXX")" || return 1
  chmod 0700 "$GUARD_POLICY_TRANSACTION_DIR"
  GUARD_POLICY_CHANGED=0
  GUARD_POLICY_TRANSACTION_STAGE=""
  GUARD_POLICY_TRANSACTION_FINALIZE_FROM=""
  GUARD_POLICY_TRANSACTION_METADATA=""
  GUARD_POLICY_TRANSACTION_PRESERVE=0
}

inspect_guard_policy_transaction() {
  [ -n "$GUARD_POLICY_TRANSACTION_DIR" ] || return 1
  GUARD_POLICY_TRANSACTION_METADATA="$(node "$CONFIG_EDITOR" inspect-guard-policy-transaction \
    "$GUARD_POLICY_FILE" "$MCP_ENTRY" "$SCRIPT_DIR" "$GUARD_POLICY_TRANSACTION_DIR" \
    "$GUARD_POLICY_TRANSITION" 2>/dev/null)" || return 1
  GUARD_POLICY_TRANSACTION_STAGE="$(node -e '
    const value = JSON.parse(process.argv[1]);
    if (!value || typeof value.stage !== "string") process.exit(1);
    process.stdout.write(value.stage);
  ' "$GUARD_POLICY_TRANSACTION_METADATA" 2>/dev/null)"
  GUARD_POLICY_TRANSACTION_FINALIZE_FROM="$(node -e '
    const value = JSON.parse(process.argv[1]);
    if (value.finalizeFrom === undefined) process.exit(0);
    if (typeof value.finalizeFrom !== "string") process.exit(1);
    process.stdout.write(value.finalizeFrom);
  ' "$GUARD_POLICY_TRANSACTION_METADATA" 2>/dev/null)"
}

load_guard_policy_transaction_context() {
  local policy_file="$1" transaction_dir="$2" transition="$3" expected_stage="$4"
  [ -z "$GUARD_POLICY_TRANSACTION_DIR" ] || return 1
  [ "$policy_file" = "$HOME/.config/jhw-control/guard-policy.json" ] || return 1
  [ "$(dirname "$transaction_dir")" = "$HOME/.config/jhw-control" ] || return 1
  case "$(basename "$transaction_dir")" in
    .guard-policy.json.jhw-txn.*) ;;
    *) return 1 ;;
  esac
  case "$transition" in absent:observe|observe:observe) ;; *) return 1 ;; esac
  case "$expected_stage" in
    activated|rollback-restored|rollback-capture-intent|rollback-captured|manual-recovery-required|ambiguous) ;;
    *) return 1 ;;
  esac
  GUARD_POLICY_FILE="$policy_file"
  GUARD_POLICY_TRANSACTION_DIR="$transaction_dir"
  GUARD_POLICY_TRANSITION="$transition"
  if ! inspect_guard_policy_transaction || {
      [ "$GUARD_POLICY_TRANSACTION_STAGE" != "$expected_stage" ] &&
      { [ "$GUARD_POLICY_TRANSACTION_STAGE" != finalize-intent ] ||
        [ "$GUARD_POLICY_TRANSACTION_FINALIZE_FROM" != "$expected_stage" ]; };
    }; then
    GUARD_POLICY_FILE=""
    GUARD_POLICY_TRANSACTION_DIR=""
    GUARD_POLICY_TRANSITION=""
    GUARD_POLICY_TRANSACTION_STAGE=""
    GUARD_POLICY_TRANSACTION_FINALIZE_FROM=""
    GUARD_POLICY_TRANSACTION_METADATA=""
    return 1
  fi
  case "$expected_stage" in
    activated|rollback-capture-intent|rollback-captured) GUARD_POLICY_CHANGED=1; GUARD_POLICY_TRANSACTION_PRESERVE=0 ;;
    rollback-restored) GUARD_POLICY_CHANGED=0; GUARD_POLICY_TRANSACTION_PRESERVE=0 ;;
    manual-recovery-required|ambiguous) GUARD_POLICY_CHANGED=1; GUARD_POLICY_TRANSACTION_PRESERVE=1 ;;
  esac
}

report_guard_policy_transaction() {
  [ -e "$GUARD_POLICY_TRANSACTION_DIR" ] || [ -L "$GUARD_POLICY_TRANSACTION_DIR" ] || {
    fail "Guard policy transaction evidence was removed; parent-directory durability is unconfirmed"
    return
  }
  fail "private Guard policy transaction path: $GUARD_POLICY_TRANSACTION_DIR"
  if inspect_guard_policy_transaction; then
    fail "Guard policy transaction metadata: $GUARD_POLICY_TRANSACTION_METADATA"
  else
    fail "Guard policy transaction metadata를 안전하게 확인할 수 없습니다. directory를 그대로 보존합니다."
  fi
}

finalize_guard_policy_transaction() {
  local expected_stage="$1" rc
  [ -n "$GUARD_POLICY_TRANSACTION_DIR" ] || return 0
  if node "$CONFIG_EDITOR" finalize-guard-policy-transaction "$GUARD_POLICY_FILE" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "$GUARD_POLICY_TRANSACTION_DIR" "$expected_stage" >/dev/null 2>&1; then
    rc=0
  else
    rc=$?
  fi
  if [ "$rc" -eq 7 ]; then
    fail "Guard policy transaction evidence was removed; parent-directory durability is unconfirmed"
    return 7
  fi
  [ "$rc" -eq 0 ] || return "$rc"
  GUARD_POLICY_TRANSACTION_DIR=""
  GUARD_POLICY_TRANSACTION_STAGE=""
  GUARD_POLICY_TRANSACTION_FINALIZE_FROM=""
  GUARD_POLICY_TRANSACTION_METADATA=""
}

register_guard_policy_transition() {
  local rc
  if node "$CONFIG_EDITOR" register-guard-policy-transaction "$GUARD_POLICY_FILE" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "$GUARD_POLICY_TRANSACTION_DIR" "$GUARD_POLICY_TRANSITION" >/dev/null 2>&1; then
    rc=0
  else
    rc=$?
  fi
  if ! inspect_guard_policy_transaction; then
    GUARD_POLICY_TRANSACTION_PRESERVE=1
    report_guard_policy_transaction
    return 1
  fi
  if [ "$rc" -eq 0 ] && [ "$GUARD_POLICY_TRANSACTION_STAGE" = activated ]; then
    GUARD_POLICY_CHANGED=1
    return 0
  fi
  if [ "$rc" -eq 3 ] && [ "$GUARD_POLICY_TRANSACTION_STAGE" = unchanged-restored ]; then
    finalize_guard_policy_transaction unchanged-restored || return 1
    return 0
  fi
  if [ "$rc" -eq 4 ] && { [ "$GUARD_POLICY_TRANSACTION_STAGE" = foreign-restored ] ||
      [ "$GUARD_POLICY_TRANSACTION_STAGE" = foreign-untouched ]; }; then
    finalize_guard_policy_transaction "$GUARD_POLICY_TRANSACTION_STAGE" || return 1
    fail "Guard policy current state가 요청한 transition과 일치하지 않습니다."
    return 1
  fi
  GUARD_POLICY_TRANSACTION_PRESERVE=1
  report_guard_policy_transaction
  return 1
}

rollback_guard_policy_transaction() {
  local rc finalize_mode="${1:-finalize}"
  [ -n "$GUARD_POLICY_TRANSACTION_DIR" ] || return 0
  if [ "$GUARD_POLICY_CHANGED" -ne 1 ] || [ "$GUARD_POLICY_TRANSACTION_PRESERVE" -ne 0 ]; then
    report_guard_policy_transaction
    return 1
  fi
  if node "$CONFIG_EDITOR" rollback-guard-policy-transaction "$GUARD_POLICY_FILE" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "$GUARD_POLICY_TRANSACTION_DIR" "$GUARD_POLICY_TRANSITION" >/dev/null 2>&1; then
    rc=0
  else
    rc=$?
  fi
  if ! inspect_guard_policy_transaction || [ "$rc" -ne 0 ] ||
      [ "$GUARD_POLICY_TRANSACTION_STAGE" != rollback-restored ]; then
    GUARD_POLICY_TRANSACTION_PRESERVE=1
    report_guard_policy_transaction
    return 1
  fi
  GUARD_POLICY_CHANGED=0
  if [ "$finalize_mode" = retain ]; then return 0; fi
  finalize_guard_policy_transaction rollback-restored || return 1
}

# Begins one coordinated local transaction. The two hook candidates become live
# first; the explicit observe policy is the final publication. The caller keeps
# rollback_install_transaction_on_exit armed until finalize_wiring succeeds.
begin_guard_observe_transition() {
  local current="$1"
  plan_guard_observe_transition "$current" || return 1
  reject_all_private_hook_transactions || return 1
  INSTALL_TRANSACTION_ACTIVE=1
  if [ -d "$CLAUDE_DIR" ]; then
    allocate_claude_hook_transaction "$CLAUDE_DIR/settings.json"
    register_claude_hooks "$CLAUDE_DIR/settings.json"
    save_claude_hook_transaction || return 1
  fi
  if [ -d "$CODEX_DIR" ]; then
    allocate_codex_hook_transaction "$CODEX_DIR/hooks.json"
    register_codex_hooks "$CODEX_DIR/hooks.json"
  fi
  GUARD_POLICY_TRANSITION="$current:observe"
  allocate_guard_policy_transaction || return 1
  register_guard_policy_transition
}

verify_guard_observe_transition() {
  node "$CONFIG_EDITOR" check-guard-policy "$HOME/.config/jhw-control/guard-policy.json" \
    "$MCP_ENTRY" "$SCRIPT_DIR" "" observe:observe >/dev/null 2>&1 || return 1
  if [ -d "$CLAUDE_DIR" ]; then
    node "$CONFIG_EDITOR" check-claude-hooks "$CLAUDE_DIR/settings.json" "$MCP_ENTRY" "$SCRIPT_DIR" "" all || return 1
  fi
  if [ -d "$CODEX_DIR" ]; then
    node "$CONFIG_EDITOR" check-codex-hooks "$CODEX_DIR/hooks.json" "$MCP_ENTRY" "$SCRIPT_DIR" "" all || return 1
  fi
}

control_coordinates_absent() {
  local key
  for key in \
    JHW_REGISTRY_DIR JHW_WORKTREE_ROOT JHW_BUILD_HOST JHW_GITHUB_OWNER \
    JHW_PROJECT_NUMBER JHW_REGISTRY_REPOSITORY JHW_PREFLIGHT_PROJECT_ITEM_ID \
    JHW_PREFLIGHT_REGISTRY_ISSUE_NUMBER JHW_CONTROL_STATE_DIR JHW_REGISTRY_REMOTE \
    JHW_REGISTRY_BRANCH; do
    [ -z "${!key+x}" ] || return 1
  done
  return 0
}

is_unprovisioned_control_diagnostic() {
  local output="$1" rc="$2"
  [ "$rc" -eq 78 ] && control_coordinates_absent || return 1
  resolve_guard_hook_scope || return 1
  [ "$GUARD_HOOK_SCOPE" = session-end-only ] || return 1
  node -e '
    const fs = require("node:fs");
    let payload;
    try { payload = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) process.exit(1);
    if (JSON.stringify(Object.keys(payload)) !== JSON.stringify(["error"])) process.exit(1);
    if (!payload.error || typeof payload.error !== "object" || Array.isArray(payload.error)) process.exit(1);
    if (JSON.stringify(Object.keys(payload.error)) !== JSON.stringify(["code"])) process.exit(1);
    if (payload.error.code !== "INVALID_CONFIG") process.exit(1);
  ' <<<"$output"
}

validate_guard_preflight_diagnostic() {
  local output="$1" rc="$2" expect_claude="$3" expect_codex="$4"
  GUARD_PREFLIGHT_RC="$rc" GUARD_EXPECT_CLAUDE="$expect_claude" GUARD_EXPECT_CODEX="$expect_codex" node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8");
    if (Buffer.byteLength(raw, "utf8") > 12 * 1024) process.exit(1);
    let payload;
    try { payload = JSON.parse(raw); } catch { process.exit(1); }
    const exact = (value, keys) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const actual = Object.keys(value).sort();
      const expected = [...keys].sort();
      return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
    };
    const oneOf = (value, choices) => choices.includes(value);
    const nonnegativeInteger = (value) => Number.isInteger(value) && value >= 0;
    const validCounts = (value) => {
      const keys = ["PENDING", "APPROVED", "CONSUMED", "COMPLETED", "FAILED", "EXPIRED", "total"];
      if (!exact(value, keys) || !keys.every((key) => nonnegativeInteger(value[key]))) return false;
      return value.total === keys.slice(0, -1).reduce((sum, key) => sum + value[key], 0);
    };
    const validRequestState = (value) => {
      if (exact(value, ["safety"]) && value.safety === "unavailable") return true;
      return exact(value, ["safety", "counts"]) &&
        oneOf(value.safety, ["ready", "not_initialized"]) && validCounts(value.counts);
    };
    const coverageKeys = [
      "prompt_origin", "pre_tool_block", "post_tool_correlation", "execution_recheck", "enforced",
    ];
    // Only the Claude entry may carry these optional keys (#238); every other entry stays exact.
    const claudeOptionalKeys = ["probe_code", "unchecked_input_events"];
    const validClaudeOptionalKeys = (value) =>
      (value.probe_code === undefined ||
        typeof value.probe_code === "string" && /^GUARD_[A-Z0-9_]{1,56}$/.test(value.probe_code) &&
        value.enforced === false) &&
      (value.unchecked_input_events === undefined ||
        JSON.stringify(value.unchecked_input_events) === JSON.stringify(["PreToolUse", "PostToolUse", "SessionEnd"]));
    const validCoverageEntry = (value, optionalKeys) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const keys = Object.keys(value);
      if (!coverageKeys.every((key) => keys.includes(key)) ||
          !keys.every((key) => coverageKeys.includes(key) || optionalKeys.includes(key))) return false;
      return oneOf(value.prompt_origin, ["ok", "missing", "unsupported"]) &&
        oneOf(value.pre_tool_block, ["ok", "missing", "unsupported"]) &&
        oneOf(value.post_tool_correlation, ["ok", "missing", "unsupported"]) &&
        value.execution_recheck === "pending" && typeof value.enforced === "boolean" &&
        (optionalKeys.length === 0 || validClaudeOptionalKeys(value));
    };
    const exactStaticCoverage = (value, state, optionalKeys = []) => validCoverageEntry(value, optionalKeys) &&
      value.prompt_origin === state && value.pre_tool_block === state &&
      value.post_tool_correlation === state && value.enforced === false;
    const exactExpectedCoverage = (value, expected, optionalKeys = []) => expected
      ? validCoverageEntry(value, optionalKeys) && value.prompt_origin === "ok" &&
        value.pre_tool_block === "ok" && value.post_tool_correlation === "ok" &&
        (diagnostics.runtime_mode === "enforce" || value.enforced === false)
      : exactStaticCoverage(value, "missing", optionalKeys);
    const rc = Number(process.env.GUARD_PREFLIGHT_RC);
    const expectClaude = process.env.GUARD_EXPECT_CLAUDE;
    const expectCodex = process.env.GUARD_EXPECT_CODEX;
    if (!oneOf(expectClaude, ["true", "false"]) || !oneOf(expectCodex, ["true", "false"])) process.exit(1);
    if (rc !== 78 || !exact(payload, ["command", "result"]) || payload.command !== "guard preflight") process.exit(1);
    const result = payload.result;
    if (!exact(result, ["status", "code", "diagnostics"]) ||
        result.status !== "NO-GO" || result.code !== "GUARD_UNAVAILABLE") process.exit(1);
    const diagnostics = result.diagnostics;
    if (!exact(diagnostics, [
      "protocol_version", "runtime_mode", "request_state", "digest_key", "registry_claims", "adapter_coverage",
    ]) || diagnostics.protocol_version !== 1 ||
        !oneOf(diagnostics.runtime_mode, ["enforce", "observe"]) ||
        !validRequestState(diagnostics.request_state) ||
        !exact(diagnostics.digest_key, ["safety"]) ||
        !oneOf(diagnostics.digest_key.safety, ["ready", "not_initialized", "unavailable"]) ||
        !exact(diagnostics.registry_claims, ["availability"]) ||
        !oneOf(diagnostics.registry_claims.availability, ["available", "unavailable"])) process.exit(1);
    const coverage = diagnostics.adapter_coverage;
    if (!exact(coverage, ["claude", "codex", "gemini", "opencode"]) ||
        !exactExpectedCoverage(coverage.claude, expectClaude === "true", claudeOptionalKeys) ||
        !exactExpectedCoverage(coverage.codex, expectCodex === "true") ||
        !exactStaticCoverage(coverage.gemini, "unsupported") ||
        !exactStaticCoverage(coverage.opencode, "unsupported")) process.exit(1);
    process.stdout.write(JSON.stringify(payload));
  ' <<<"$output"
}

unregister_guard_hooks() {
  local hooks_file="$1" rc
  if [ ! -e "$hooks_file" ] && [ ! -L "$hooks_file" ]; then
    skip "$HOOKS_DISPLAY_NAME: 소유한 Guard hook 그룹 없음"
    return
  fi
  if node "$CONFIG_EDITOR" "unregister-${HOOKS_ADAPTER}-hooks-transaction" "$hooks_file" \
      "$MCP_ENTRY" "$SCRIPT_DIR" "$HOOKS_TRANSACTION_DIR" 2>/dev/null; then rc=0; else rc=$?; fi
  if ! inspect_codex_hook_transaction; then
    HOOKS_TRANSACTION_PRESERVE=1
    fail "$HOOKS_DISPLAY_NAME hook uninstall transaction manifest를 안전하게 확인하지 못했습니다."
    fail "live hooks path 상태는 확인되지 않았습니다."
    report_codex_hook_transaction
    exit 1
  fi
  if report_durable_manual_hook_recovery "captured-live"; then
    exit 1
  fi
  if [ "$rc" -eq 0 ] && [ "$HOOKS_TRANSACTION_STAGE" = "activated" ]; then
    if ! finalize_codex_hook_transaction "activated"; then
      HOOKS_TRANSACTION_PRESERVE=1
      fail "$HOOKS_DISPLAY_NAME hook uninstall finalize를 확인하지 못했습니다."
      report_codex_hook_transaction
      exit 1
    fi
    ok "$HOOKS_DISPLAY_NAME: 소유한 Guard hook 그룹 제거"
    return
  fi
  if [ "$rc" -eq 3 ] && [ "$HOOKS_TRANSACTION_STAGE" = "unchanged-restored" ]; then
    if ! finalize_codex_hook_transaction "unchanged-restored"; then
      HOOKS_TRANSACTION_PRESERVE=1
      report_codex_hook_transaction
      exit 1
    fi
    skip "$HOOKS_DISPLAY_NAME: 소유한 Guard hook 그룹 없음"
    return
  fi
  if [ "$rc" -eq 4 ] && { [ "$HOOKS_TRANSACTION_STAGE" = "foreign-restored" ] ||
      [ "$HOOKS_TRANSACTION_STAGE" = "foreign-untouched" ]; }; then
    if ! finalize_codex_hook_transaction "$HOOKS_TRANSACTION_STAGE"; then
      HOOKS_TRANSACTION_PRESERVE=1
      report_codex_hook_transaction
      exit 1
    fi
    fail "$HOOKS_DISPLAY_NAME $(basename "$hooks_file")을 안전하게 읽지 못해 hook 그룹을 보존합니다."
    exit 1
  fi
  HOOKS_TRANSACTION_PRESERVE=1
  fail "$HOOKS_DISPLAY_NAME hook uninstall은 concurrent/ambiguous 상태입니다 (rc=$rc, stage=$HOOKS_TRANSACTION_STAGE)."
  report_codex_hook_transaction
  fail "live hooks path 상태를 확인하지 못했습니다."
  fail "repository hook launcher는 transaction 검토가 끝날 때까지 보존합니다."
  exit 1
}

unregister_codex_hooks() {
  HOOKS_ADAPTER="codex"
  HOOKS_DISPLAY_NAME="Codex"
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    skip "Codex: 소유한 Guard hook 그룹 없음"
    return
  fi
  allocate_codex_hook_transaction "$1"
  unregister_guard_hooks "$1"
}

unregister_claude_hooks() {
  HOOKS_ADAPTER="claude"
  HOOKS_DISPLAY_NAME="Claude"
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    skip "Claude: 소유한 Guard hook 그룹 없음"
    return
  fi
  allocate_claude_hook_transaction "$1"
  unregister_guard_hooks "$1"
}

run_guard_preflight() {
  local output rc validated_output expect_claude=false expect_codex=false
  if output="$("$CONTROL_LINK" guard preflight 2>&1)"; then
    rc=0
  else
    rc=$?
  fi
  if is_unprovisioned_control_diagnostic "$output" "$rc"; then
    INSTALL_UNPROTECTED=1
    printf '  %s\n' '{"error":{"code":"INVALID_CONFIG"}}'
    echo -e "  ${YELLOW}⚠️  UNPROTECTED: Project Control coordinates are not configured.${NC}"
    echo "  Configure JHW_REGISTRY_DIR, JHW_WORKTREE_ROOT, GitHub Project/Registry coordinates, then rerun jhw-control guard preflight."
    return
  fi
  if [ -d "$CLAUDE_DIR" ]; then expect_claude=true; fi
  if [ -d "$CODEX_DIR" ]; then expect_codex=true; fi
  if ! validated_output="$(validate_guard_preflight_diagnostic \
      "$output" "$rc" "$expect_claude" "$expect_codex")"; then
    fail "Guard preflight가 진단 결과가 아닌 오류를 반환했습니다. 설치를 중단합니다."
    exit 1
  fi
  [ -z "$validated_output" ] || printf '%s\n' "$validated_output" | sed 's/^/  /'
  skip "Guard preflight는 NO-GO — hook 신뢰 검토 또는 미구현 adapter가 남아 있습니다."
}


initialize_wiring_directories() {
  CLAUDE_DIR="$HOME/.claude"
  GEMINI_DIR="$HOME/.gemini"
  OPENCODE_DIR="$HOME/.config/opencode"
  CODEX_DIR="$HOME/.codex"
}

select_managed_wiring() {
  MCP_ENTRY="$SCRIPT_DIR/.jhw-runtime/bootstrap/jhw-runtime-entry"
  CONTROL_ENTRY="$SCRIPT_DIR/.jhw-runtime/bootstrap/jhw-runtime-control"
  CONTROL_HOOK_ENTRY="$SCRIPT_DIR/.jhw-runtime/bootstrap/jhw-runtime-hook"
  SKILL_ROOT="$SCRIPT_DIR/.jhw-runtime/current/skills"
}

# The exact legacy launcher is owned and migrated by install_wiring.
is_migratable_legacy_hook_launcher() {
  [[ "$CONTROL_HOOK_ENTRY" = "$SCRIPT_DIR/.jhw-runtime/bootstrap/jhw-runtime-hook" ]] &&
    is_exact_link "$CONTROL_HOOK_LINK" "$SCRIPT_DIR/scripts/jhw-control-hook"
}

migrate_legacy_hook_launcher() {
  local managed="$SCRIPT_DIR/.jhw-runtime/bootstrap/jhw-runtime-hook"
  local legacy="$SCRIPT_DIR/scripts/jhw-control-hook"
  if is_migratable_legacy_hook_launcher; then
    CONTROL_HOOK_ENTRY="$legacy"
    remove_control_hook_link_transaction retain || exit 1
    [[ "$CONTROL_HOOK_LINK_REMOVE_OUTCOME" = removed ]] || exit 1
    MIGRATION_HOOK_TRANSACTION_DIR="$CONTROL_HOOK_LINK_TRANSACTION_DIR"
    CONTROL_HOOK_LINK_TRANSACTION_DIR=""
    CONTROL_HOOK_ENTRY="$managed"
  fi
}

install_wiring() {
# Names come from the candidate release; links still target SKILL_ROOT. A first
# managed activation wires before the current pointer is published.
local skill_source="${SKILL_SOURCE_ROOT:-$SKILL_ROOT}"
require_control_host

CLAUDE_DIR="$HOME/.claude"
GEMINI_DIR="$HOME/.gemini"
OPENCODE_DIR="$HOME/.config/opencode"
CODEX_DIR="$HOME/.codex"

validate_supported_tui_root "$CLAUDE_DIR" "Claude Code"
validate_supported_tui_root "$CODEX_DIR" "Codex CLI"
reject_all_private_hook_transactions || exit 1

echo "jhw-notion 설치를 시작합니다..."
echo ""

# [2/6] jhw-control 심링크
echo ""
echo "[2/6] control 심링크"
migrate_legacy_hook_launcher
release_adopted_link "$CONTROL_LINK" mcp-server/dist/control/cli.js
release_adopted_link "$CONTROL_HOOK_LINK" scripts/jhw-control-hook
validate_control_artifacts
install_control_cli
install_control_hook
INSTALL_TRANSACTION_ACTIVE=1


# [3/6] TUI 감지
echo ""
echo "[3/6] TUI 감지"
[ -d "$CLAUDE_DIR" ] && ok "Claude Code ($CLAUDE_DIR)" || skip "Claude Code (미설치)"
[ -d "$GEMINI_DIR" ] && ok "Gemini CLI ($GEMINI_DIR)" || skip "Gemini CLI (미설치)"
[ -d "$OPENCODE_DIR" ] && ok "OpenCode ($OPENCODE_DIR)" || skip "OpenCode (미설치)"
[ -d "$CODEX_DIR" ] && ok "Codex CLI ($CODEX_DIR)" || skip "Codex CLI (미설치)"

# [4/6] 스킬 심링크
echo ""
echo "[4/6] 스킬 심링크"

if [ -d "$CLAUDE_DIR" ]; then
  install_owned_symlink "$CLAUDE_DIR/commands/jhw" "$SKILL_ROOT/claude" "Claude jhw"
fi
if [ -d "$GEMINI_DIR" ]; then
  install_owned_symlink "$GEMINI_DIR/commands/jhw" "$SKILL_ROOT/claude" "Gemini jhw"
fi
if [ -d "$OPENCODE_DIR" ]; then
  install_owned_symlink "$OPENCODE_DIR/skills/jhw" "$SKILL_ROOT/claude" "OpenCode jhw"
fi
if [ -d "$CODEX_DIR" ]; then
  # Codex는 $CODEX_HOME/skills 의 스킬 디렉토리를 자동 발견한다.
  # (~/.codex/commands/*.toml은 스캔하지 않으므로 예전 TOML 배선은 제거한다.)
  LEGACY="$CODEX_DIR/commands/jhw"
  release_adopted_link "$LEGACY" skills/claude
  if [ -e "$LEGACY" ] || [ -L "$LEGACY" ]; then
    remove_owned_link_transaction "$LEGACY" "$SKILL_ROOT/claude" "Codex: legacy commands/jhw 배선" || exit 1
    if [ -e "$LEGACY" ] || [ -L "$LEGACY" ]; then
      fail "Codex legacy commands/jhw가 외부 파일/링크이므로 보존하고 설치를 중단합니다."
      exit 1
    fi
  fi

  mkdir -p "$CODEX_DIR/skills"
  LINKED=0
  for SRC in "$skill_source"/codex/jhw-*; do
    [ -d "$SRC" ] || continue
    NAME="$(basename "$SRC")"
    SRC="$SKILL_ROOT/codex/$NAME"
    TARGET="$CODEX_DIR/skills/$NAME"
    release_adopted_link "$TARGET" "skills/codex/$NAME"
    if is_foreign_link_destination "$TARGET" "$SRC"; then
      fail "Codex 스킬 이름 충돌을 보존하기 위해 설치를 중단합니다."
      exit 1
    fi
    if [ -L "$TARGET" ]; then
      LINKED=$((LINKED + 1))
      continue
    fi
    ln -s -- "$SRC" "$TARGET"
    LINKED=$((LINKED + 1))
  done
  ok "Codex: $CODEX_DIR/skills/jhw-* → skills/codex/jhw-* (심링크 ${LINKED}개)"

  # prompts(/prompts:<name>)는 평평한 디렉토리라 파일별 심링크로 깐다.
  # review.md/status.md 같은 흔한 이름이 이미 있으면 남의 프롬프트를 밀어내지 않고 건너뛴다.
  mkdir -p "$CODEX_DIR/prompts"
  PLINKED=0
  for SRC in "$skill_source"/claude/*.md; do
    NAME="$(basename "$SRC")"
    [ "$NAME" = "AGENTS.md" ] && continue
    SRC="$SKILL_ROOT/claude/$NAME"
    TARGET="$CODEX_DIR/prompts/$NAME"
    release_adopted_link "$TARGET" "skills/claude/$NAME"
    if is_foreign_link_destination "$TARGET" "$SRC"; then
      fail "Codex 프롬프트 이름 충돌을 보존하기 위해 설치를 중단합니다."
      exit 1
    fi
    if [ -L "$TARGET" ]; then
      PLINKED=$((PLINKED + 1))
      continue
    fi
    ln -s -- "$SRC" "$TARGET"
    PLINKED=$((PLINKED + 1))
  done
  ok "Codex: $CODEX_DIR/prompts/*.md → skills/claude/*.md (심링크 ${PLINKED}개)"
  # Adopted names this release no longer ships are provably adopt-root links:
  # remove them (their preimages restore them on rollback) instead of orphaning.
  if [ -n "$ADOPT_ROOT" ]; then
    for TARGET in "$CODEX_DIR"/skills/*; do release_adopted_link "$TARGET" "skills/codex/${TARGET##*/}"; done
    for TARGET in "$CODEX_DIR"/prompts/*; do release_adopted_link "$TARGET" "skills/claude/${TARGET##*/}"; done
  fi
fi

# [5/6] MCP 서버 등록
echo ""
echo "[5/6] MCP 서버 등록"
if [ -d "$CLAUDE_DIR" ]; then
  register_mcp "$HOME/.claude.json" "Claude"
fi
if [ -d "$GEMINI_DIR" ]; then
  register_mcp "$GEMINI_DIR/settings.json" "Gemini"
fi
if [ -d "$OPENCODE_DIR" ]; then
  register_opencode_mcp "$OPENCODE_DIR/opencode.json"
fi
if [ -d "$CODEX_DIR" ]; then
  register_codex_mcp "$CODEX_DIR/config.toml"
fi

# [6/6] Guard hook 등록. 런타임 신뢰 여부는 preflight가 별도로 검증한다.
echo ""
echo "[6/6] Guard hook 등록"
resolve_guard_hook_scope || exit 1
if [ "$GUARD_HOOK_SCOPE" = session-end-only ]; then
  if [ -d "$CLAUDE_DIR" ]; then
    allocate_claude_hook_transaction "$CLAUDE_DIR/settings.json"
    register_claude_hooks "$CLAUDE_DIR/settings.json" "session-end-only"
    save_claude_hook_transaction || exit 1
    skip "Claude: Project Control 미설정 — Guard hook 그룹 비활성"
  else
    skip "Claude Code 미설치 — Guard hook 배선 생략"
  fi
  if [ -d "$CODEX_DIR" ]; then
    allocate_codex_hook_transaction "$CODEX_DIR/hooks.json"
    register_codex_hooks "$CODEX_DIR/hooks.json" "session-end-only"
    skip "Codex: Project Control 미설정 — Guard hook 그룹 비활성"
    echo "  Codex /hooks 화면에서 SessionEnd hook을 검토하고 신뢰 상태를 확인하세요."
  else
    skip "Codex CLI 미설치 — Guard hook 배선 생략"
  fi
else
  if [ -d "$CLAUDE_DIR" ]; then
    allocate_claude_hook_transaction "$CLAUDE_DIR/settings.json"
    register_claude_hooks "$CLAUDE_DIR/settings.json"
    save_claude_hook_transaction || exit 1
  else
    skip "Claude Code 미설치 — Guard hook 배선 생략"
  fi
  if [ -d "$CODEX_DIR" ]; then
    allocate_codex_hook_transaction "$CODEX_DIR/hooks.json"
    register_codex_hooks "$CODEX_DIR/hooks.json"
    echo "  Codex /hooks 화면에서 네 hook을 검토하고 신뢰 상태를 확인하세요."
  else
    skip "Codex CLI 미설치 — Guard hook 배선 생략"
  fi
fi


}

# Read-only first-activation plan. Evaluates, in install_wiring order, every
# refusal that depends only on pre-existing HOME/host state, by calling the
# same functions and predicates install_wiring uses. It never writes, creates
# directories, makes backups, or opens transactions. $1 is the candidate
# release skill root; link targets stay the managed SKILL_ROOT paths.
# Prints "clear" (status 0) or "conflict <class>" (status 3); any other status
# is an unverified plan.
plan_conflict() {
  printf 'conflict %s\n' "$1"
  return 3
}

# Succeeds when `mkdir -p "$1"` (and, with $2=1, creating an entry in it)
# would fail on existing state: the nearest existing component is not a
# directory, or a directory that must be written to is not writable.
directory_path_unusable() {
  local directory="$1" need_write="${2:-0}" nearest="$1"
  while [ ! -e "$nearest" ] && [ ! -L "$nearest" ]; do nearest="$(dirname "$nearest")"; done
  [ -d "$nearest" ] || return 0
  if [ "$nearest" != "$directory" ] || [ "$need_write" = 1 ]; then
    [ -w "$nearest" ] || return 0
  fi
  return 1
}

plan_config_destination() {
  local class="$1" operation="$2" file="$3" scope="${4:-all}" rc=0
  node "$CONFIG_EDITOR" "$operation" "$file" "$MCP_ENTRY" "$SCRIPT_DIR" unused "$scope" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 0 ;;
    4) plan_conflict "$class" ;;
    9) plan_conflict adopt_env_unpreservable ;;
    *) return 1 ;;
  esac
}

# The descriptor anchor every hook/link transaction takes on its parent.
plan_transaction_parent() {
  local rc=0
  node "$CONFIG_EDITOR" check-transaction-parent "$1" "$MCP_ENTRY" "$SCRIPT_DIR" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) ;;
    4) plan_conflict unsafe_parent; return ;;
    *) return 1 ;;
  esac
  directory_path_unusable "$(dirname "$1")" 1 && { plan_conflict parent_unusable; return; }
  return 0
}

plan_link_destination() {
  local class="$1" target="$2" source="$3" relative="${4:-}" need_write=1
  if [ -n "$relative" ] && is_adoptable_link "$target" "$relative"; then
    directory_path_unusable "$(dirname "$target")" 1 && { plan_conflict parent_unusable; return; }
    return 0
  fi
  is_foreign_link_destination "$target" "$source" && { plan_conflict "$class"; return; }
  [ -L "$target" ] && need_write=0
  directory_path_unusable "$(dirname "$target")" "$need_write" && { plan_conflict parent_unusable; return; }
  return 0
}

plan_wiring() {
  local candidate="$1" src name scope=all
  ( require_control_host ) >/dev/null 2>&1 || { plan_conflict control_host; return; }
  ( validate_supported_tui_root "$CLAUDE_DIR" "Claude Code" &&
    validate_supported_tui_root "$CODEX_DIR" "Codex CLI" ) >/dev/null 2>&1 || { plan_conflict tui_root; return; }
  reject_first_wiring_transactions || { plan_conflict pending_transaction; return; }
  if is_migratable_legacy_hook_launcher; then
    plan_transaction_parent "$CONTROL_HOOK_LINK" || return
  fi
  plan_link_destination control_link "$CONTROL_LINK" "$CONTROL_ENTRY" mcp-server/dist/control/cli.js || return
  if is_migratable_legacy_hook_launcher; then
    directory_path_unusable "$(dirname "$CONTROL_HOOK_LINK")" 1 && { plan_conflict parent_unusable; return; }
  else
    plan_link_destination hook_link "$CONTROL_HOOK_LINK" "$CONTROL_HOOK_ENTRY" scripts/jhw-control-hook || return
  fi
  if [ -d "$CLAUDE_DIR" ]; then
    plan_link_destination command_dir "$CLAUDE_DIR/commands/jhw" "$SKILL_ROOT/claude" skills/claude || return
  fi
  if [ -d "$GEMINI_DIR" ]; then
    plan_link_destination command_dir "$GEMINI_DIR/commands/jhw" "$SKILL_ROOT/claude" skills/claude || return
  fi
  if [ -d "$OPENCODE_DIR" ]; then
    plan_link_destination command_dir "$OPENCODE_DIR/skills/jhw" "$SKILL_ROOT/claude" skills/claude || return
  fi
  if [ -d "$CODEX_DIR" ]; then
    if is_adoptable_link "$CODEX_DIR/commands/jhw" skills/claude; then
      directory_path_unusable "$CODEX_DIR/commands" 1 && { plan_conflict parent_unusable; return; }
    elif [ -e "$CODEX_DIR/commands/jhw" ] || [ -L "$CODEX_DIR/commands/jhw" ]; then
      plan_transaction_parent "$CODEX_DIR/commands/jhw" || return
      is_foreign_link_destination "$CODEX_DIR/commands/jhw" "$SKILL_ROOT/claude" && { plan_conflict command_dir; return; }
    fi
    directory_path_unusable "$CODEX_DIR/skills" && { plan_conflict parent_unusable; return; }
    for src in "$candidate"/codex/jhw-*; do
      [ -d "$src" ] || continue
      name="$(basename "$src")"
      plan_link_destination skill_link "$CODEX_DIR/skills/$name" "$SKILL_ROOT/codex/$name" "skills/codex/$name" || return
    done
    directory_path_unusable "$CODEX_DIR/prompts" && { plan_conflict parent_unusable; return; }
    for src in "$candidate"/claude/*.md; do
      name="$(basename "$src")"
      [ "$name" = "AGENTS.md" ] && continue
      plan_link_destination prompt_link "$CODEX_DIR/prompts/$name" "$SKILL_ROOT/claude/$name" "skills/claude/$name" || return
    done
    # Every Codex link into the adopt root, including names this release does
    # not ship, must be an exact legacy link; wire removes those it cannot re-create.
    if [ -n "$ADOPT_ROOT" ]; then
      for src in "$CODEX_DIR"/skills/* "$CODEX_DIR"/prompts/*; do
        [ -L "$src" ] && exact_path_output readlink -- "$src" || continue
        case "$EXACT_PATH" in "$ADOPT_ROOT"/*) ;; *) continue ;; esac
        name="${src##*/}"
        case "$src" in
          "$CODEX_DIR"/skills/*) is_adoptable_link "$src" "skills/codex/$name" || { plan_conflict skill_link; return; } ;;
          *) is_adoptable_link "$src" "skills/claude/$name" || { plan_conflict prompt_link; return; } ;;
        esac
        directory_path_unusable "$(dirname "$src")" 1 && { plan_conflict parent_unusable; return; }
      done
    fi
  fi
  if [ -d "$CLAUDE_DIR" ]; then
    plan_config_destination mcp_entry check-stdio "$HOME/.claude.json" || return
  fi
  if [ -d "$GEMINI_DIR" ]; then
    plan_config_destination mcp_entry check-stdio "$GEMINI_DIR/settings.json" || return
  fi
  if [ -d "$OPENCODE_DIR" ]; then
    plan_config_destination mcp_entry check-opencode "$OPENCODE_DIR/opencode.json" || return
  fi
  if [ -d "$CODEX_DIR" ]; then
    plan_config_destination mcp_entry check-codex "$CODEX_DIR/config.toml" || return
  fi
  resolve_guard_hook_scope || return 1
  scope="$GUARD_HOOK_SCOPE"
  if [ -d "$CLAUDE_DIR" ]; then
    plan_transaction_parent "$CLAUDE_DIR/settings.json" || return
    plan_config_destination hook_config check-claude-hooks "$CLAUDE_DIR/settings.json" "$scope" || return
  fi
  if [ -d "$CODEX_DIR" ]; then
    plan_transaction_parent "$CODEX_DIR/hooks.json" || return
    plan_config_destination hook_config check-codex-hooks "$CODEX_DIR/hooks.json" "$scope" || return
  fi
  printf 'clear\n'
}

# First managed activation whose wire failed before pointer publication: undo
# the wire's own transactions and restore a migrated legacy launcher with the
# same finalize the successful path uses. The driver restores the rest from
# its preimages and verifies every destination.
rollback_first_wiring() {
  rollback_install_transaction || return 1
  INSTALL_TRANSACTION_ACTIVE=0
  [ -n "$MIGRATION_HOOK_TRANSACTION_DIR" ] || return 0
  if [ ! -e "$CONTROL_HOOK_LINK" ] && [ ! -L "$CONTROL_HOOK_LINK" ]; then
    ln -s -- "$SCRIPT_DIR/scripts/jhw-control-hook" "$CONTROL_HOOK_LINK" || return 1
  fi
  is_exact_link "$CONTROL_HOOK_LINK" "$SCRIPT_DIR/scripts/jhw-control-hook" || return 1
  node "$CONFIG_EDITOR" finalize-control-hook-link-transaction "$CONTROL_HOOK_LINK" "$SCRIPT_DIR/scripts/jhw-control-hook" "$SCRIPT_DIR" "$MIGRATION_HOOK_TRANSACTION_DIR" removed-owned >/dev/null || return 1
  MIGRATION_HOOK_TRANSACTION_DIR=""
}

# Every private transaction this wire may open must be gone after rollback.
# Every private-transaction location a first-activation wire may leave behind.
# The read-only plan refuses on it and rollback completion requires it to be
# clear, through this one scan, so the two can never disagree.
reject_first_wiring_transactions() {
  reject_all_private_hook_transactions >/dev/null 2>&1 || return 1
  CONTROL_HOOK_LINK="$HOME/.codex/commands/jhw" reject_stale_control_hook_link_transactions >/dev/null 2>&1
}

rollback_first_wiring_complete() {
  rollback_first_wiring || return 1
  reject_first_wiring_transactions
}

finalize_wiring() {
  if [[ -n "$MIGRATION_HOOK_TRANSACTION_DIR" ]]; then
    node "$CONFIG_EDITOR" finalize-control-hook-link-transaction "$CONTROL_HOOK_LINK" "$SCRIPT_DIR/scripts/jhw-control-hook" "$SCRIPT_DIR" "$MIGRATION_HOOK_TRANSACTION_DIR" removed-owned || return 1
    MIGRATION_HOOK_TRANSACTION_DIR=""
  fi
  finalize_registered_guard_hooks || return 1
  finalize_saved_claude_guard_hooks || return 1
  if [[ -n "$GUARD_POLICY_TRANSACTION_DIR" ]]; then
    if ! inspect_guard_policy_transaction || [ "$GUARD_POLICY_TRANSACTION_STAGE" != activated ] ||
        ! finalize_guard_policy_transaction activated; then
      GUARD_POLICY_TRANSACTION_PRESERVE=1
      fail "Guard policy는 publish됐지만 private transaction finalize를 확인하지 못했습니다."
      report_guard_policy_transaction
      return 1
    fi
    GUARD_POLICY_CHANGED=0
  fi
  INSTALL_TRANSACTION_ACTIVE=0
  if [[ -n "$CODEX_BACKUP_PRUNE_FILE" ]]; then
    prune_codex_backups "$CODEX_BACKUP_PRUNE_FILE"
    CODEX_BACKUP_PRUNE_FILE=""
  fi
}

uninstall_wiring() {
  validate_supported_tui_root "$HOME/.claude" "Claude Code"
  validate_supported_tui_root "$HOME/.codex" "Codex CLI"
  reject_all_private_hook_transactions || exit 1
  echo "jhw-notion 제거를 시작합니다..."
  echo ""

  echo "[1/4] Guard hook 등록 해제"
  unregister_claude_hooks "$HOME/.claude/settings.json"
  unregister_codex_hooks "$HOME/.codex/hooks.json"
  uninstall_control_hook

  echo "[2/4] jhw-control 심링크 제거"
  uninstall_control_cli

  echo "[3/4] 스킬 심링크 제거"
  uninstall_owned_symlink "$HOME/.claude/commands/jhw" "$SKILL_ROOT/claude" "Claude jhw"
  uninstall_owned_symlink "$HOME/.gemini/commands/jhw" "$SKILL_ROOT/claude" "Gemini jhw"
  uninstall_owned_symlink "$HOME/.config/opencode/skills/jhw" "$SKILL_ROOT/claude" "OpenCode jhw"
  uninstall_owned_symlink "$HOME/.codex/commands/jhw" "$SKILL_ROOT/claude" "Codex legacy jhw"

  # Codex prompts는 평평한 디렉토리라 파일별 심링크로 깔려 있다.
  # 이 저장소를 가리키는 것만 제거하고 남의 프롬프트는 건드리지 않는다.
  # readlink -f는 BSD(macOS)에 없다. 우리가 만든 링크는 항상 절대 경로라 -f가 필요 없다.
  # 이 저장소를 가리키는 링크만 제거하고 남의 프롬프트/스킬은 건드리지 않는다.
  removed=0
  for source in "$SKILL_ROOT"/claude/*.md; do
    [ -f "$source" ] || continue
    [ "$(basename "$source")" = "AGENTS.md" ] && continue
    link="$HOME/.codex/prompts/$(basename "$source")"
    [ -L "$link" ] || continue
    remove_owned_link_transaction "$link" "$source" "Codex prompt $(basename "$source")" || exit 1
    [ "$CONTROL_HOOK_LINK_REMOVE_OUTCOME" = "removed" ] && removed=$((removed + 1))
  done
  [ "$removed" -gt 0 ] && ok "$HOME/.codex/prompts 심링크 ${removed}개 제거"

  removed=0
  for source in "$SKILL_ROOT"/codex/jhw-*; do
    [ -d "$source" ] || continue
    link="$HOME/.codex/skills/$(basename "$source")"
    [ -L "$link" ] || continue
    remove_owned_link_transaction "$link" "$source" "Codex skill $(basename "$source")" || exit 1
    [ "$CONTROL_HOOK_LINK_REMOVE_OUTCOME" = "removed" ] && removed=$((removed + 1))
  done
  [ "$removed" -gt 0 ] && ok "$HOME/.codex/skills 심링크 ${removed}개 제거"

  echo "[4/4] MCP 서버 등록 해제"
  unregister_mcp "$HOME/.claude.json" "Claude"
  unregister_mcp "$HOME/.gemini/settings.json" "Gemini"
  unregister_opencode_mcp "$HOME/.config/opencode/opencode.json"
  unregister_codex_mcp "$HOME/.codex/config.toml"

  echo ""
  echo "제거 완료!"
  return 0
}

# Read-only verification for subsequent pointer-only activation.
verify_wiring() {
  local link target name src scope=all
  for name in jhw-control jhw-control-hook; do
    link="$HOME/.local/bin/$name"
    if [[ "$name" = jhw-control ]]; then target="$CONTROL_ENTRY"; else target="$CONTROL_HOOK_ENTRY"; fi
    is_exact_link "$link" "$target" || return 1
  done
  resolve_guard_hook_scope || return 1
  scope="$GUARD_HOOK_SCOPE"
  if [[ -d "$CLAUDE_DIR" ]]; then
    is_exact_link "$CLAUDE_DIR/commands/jhw" "$SKILL_ROOT/claude" || return 1
    node "$CONFIG_EDITOR" verify-stdio "$HOME/.claude.json" "$MCP_ENTRY" "$SCRIPT_DIR" || return 1
    node "$CONFIG_EDITOR" verify-claude-hooks "$CLAUDE_DIR/settings.json" "$MCP_ENTRY" "$SCRIPT_DIR" "$scope" || return 1
  fi
  if [[ -d "$GEMINI_DIR" ]]; then
    is_exact_link "$GEMINI_DIR/commands/jhw" "$SKILL_ROOT/claude" || return 1
    node "$CONFIG_EDITOR" verify-stdio "$GEMINI_DIR/settings.json" "$MCP_ENTRY" "$SCRIPT_DIR" || return 1
  fi
  if [[ -d "$OPENCODE_DIR" ]]; then
    is_exact_link "$OPENCODE_DIR/skills/jhw" "$SKILL_ROOT/claude" || return 1
    node "$CONFIG_EDITOR" verify-opencode "$OPENCODE_DIR/opencode.json" "$MCP_ENTRY" "$SCRIPT_DIR" || return 1
  fi
  if [[ -d "$CODEX_DIR" ]]; then
    node "$CONFIG_EDITOR" verify-codex "$CODEX_DIR/config.toml" "$MCP_ENTRY" "$SCRIPT_DIR" || return 1
    node "$CONFIG_EDITOR" verify-codex-hooks "$CODEX_DIR/hooks.json" "$MCP_ENTRY" "$SCRIPT_DIR" "$scope" || return 1
    for src in "$SKILL_ROOT"/codex/jhw-* "$SKILL_ROOT"/claude/*.md; do
      name="$(basename "$src")"; [[ "$name" = AGENTS.md ]] && continue
      if [[ -d "$src" ]]; then link="$CODEX_DIR/skills/$name"; else link="$CODEX_DIR/prompts/$name"; fi
      is_exact_link "$link" "$src" || return 1
    done
  fi
  return 0
}
