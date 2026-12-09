#!/bin/sh
set -eu

# ---- runtime log sanitizer ----
# Route this script's stdout/stderr AND every child engine's (subscription core,
# Cirrus proxy engine / http-meta wrapper, Stratus script lane — they all inherit
# these fds) through cloudspace-log-filter.js before anything reaches the container
# log. The filter neutralizes upstream brand identity and redacts subscription /
# node data (URLs, public IPs, credentials). Disable with
# CLOUDSPACE_LOG_FILTER_ENABLED=false. Fail-open: any setup error -> logs unfiltered
# but the service still starts.
CLOUDSPACE_LOG_FILTER="${CLOUDSPACE_LOG_FILTER:-/opt/app/cloudspace-log-filter.js}"
if [ "${CLOUDSPACE_LOG_FILTER_ENABLED:-true}" = "true" ] \
  && [ -z "${CLOUDSPACE_LOG_FILTER_ACTIVE:-}" ] \
  && [ -f "$CLOUDSPACE_LOG_FILTER" ] \
  && command -v node >/dev/null 2>&1; then
  _cs_log_fifo="${TMPDIR:-/tmp}/cloudspace-log.$$.fifo"
  if mkfifo "$_cs_log_fifo" 2>/dev/null; then
    export CLOUDSPACE_LOG_FILTER_ACTIVE=1
    # Reader first: it inherits the REAL stdout and blocks until a writer attaches.
    node "$CLOUDSPACE_LOG_FILTER" <"$_cs_log_fifo" &
    CLOUDSPACE_LOG_FILTER_PID="$!"
    # Now point our stdout+stderr (inherited by all children) at the fifo.
    exec >"$_cs_log_fifo" 2>&1
    # fds stay valid after unlink; drop the path so nothing else can find it.
    rm -f "$_cs_log_fifo"
  fi
fi

CLOUDSPACE_PRODUCT_NAME="${CLOUDSPACE_PRODUCT_NAME:-CloudSpace}"
export ACCESS_LOCK_ENABLED="${ACCESS_LOCK_ENABLED:-true}"
export ACCESS_LOCK_PORT="${PORT:-${ACCESS_LOCK_PORT:-3000}}"
export CLOUDSPACE_UPSTREAM_HOST="${CLOUDSPACE_UPSTREAM_HOST:-127.0.0.1}"
export CLOUDSPACE_UPSTREAM_PORT="${CLOUDSPACE_UPSTREAM_PORT:-3001}"
export SUB_STORE_UPSTREAM_HOST="${SUB_STORE_UPSTREAM_HOST:-$CLOUDSPACE_UPSTREAM_HOST}"
export SUB_STORE_UPSTREAM_PORT="${SUB_STORE_UPSTREAM_PORT:-$CLOUDSPACE_UPSTREAM_PORT}"

if [ "$ACCESS_LOCK_ENABLED" = "true" ]; then
  export CLOUDSPACE_BACKEND_API_HOST="${CLOUDSPACE_BACKEND_API_HOST:-127.0.0.1}"
  export CLOUDSPACE_BACKEND_API_PORT="${CLOUDSPACE_BACKEND_API_PORT:-$CLOUDSPACE_UPSTREAM_PORT}"
else
  export CLOUDSPACE_BACKEND_API_HOST="${CLOUDSPACE_PUBLIC_HOST:-0.0.0.0}"
  export CLOUDSPACE_BACKEND_API_PORT="${PORT:-${CLOUDSPACE_BACKEND_API_PORT:-3000}}"
fi

export CLOUDSPACE_BACKEND_MERGE="${CLOUDSPACE_BACKEND_MERGE:-true}"
export CLOUDSPACE_BACKEND_PATH="${CLOUDSPACE_BACKEND_PATH:-/2cXaAxRGfddmGz2yx1wA}"
export CLOUDSPACE_FRONTEND_PATH="${CLOUDSPACE_FRONTEND_PATH:-/opt/app/frontend}"
export CLOUDSPACE_DATA_BASE_PATH="${CLOUDSPACE_DATA_BASE_PATH:-/opt/app/data}"
export CLOUDSPACE_INTERNAL_API_BASE="${CLOUDSPACE_INTERNAL_API_BASE:-http://127.0.0.1:${CLOUDSPACE_BACKEND_API_PORT}${CLOUDSPACE_BACKEND_PATH}}"
export CLOUDSPACE_BODY_JSON_LIMIT="${CLOUDSPACE_BODY_JSON_LIMIT:-8mb}"
export CLOUDSPACE_CORE_NODE_MAX_OLD_SPACE_SIZE="${CLOUDSPACE_CORE_NODE_MAX_OLD_SPACE_SIZE:-6144}"
export CLOUDSPACE_ACCESS_NODE_MAX_OLD_SPACE_SIZE="${CLOUDSPACE_ACCESS_NODE_MAX_OLD_SPACE_SIZE:-128}"
export HTTP_META_BODY_JSON_LIMIT="${HTTP_META_BODY_JSON_LIMIT:-256mb}"
export HTTP_META_NODE_MAX_OLD_SPACE_SIZE="${HTTP_META_NODE_MAX_OLD_SPACE_SIZE:-8192}"
export CURL_CONNECT_TIMEOUT="${CURL_CONNECT_TIMEOUT:-10}"
export CURL_MAX_TIME="${CURL_MAX_TIME:-180}"
export SUPABASE_STORAGE_BUCKET="${SUPABASE_STORAGE_BUCKET:-cloudspace}"
export SUPABASE_BACKUP_MAX_BYTES="${SUPABASE_BACKUP_MAX_BYTES:-16777216}"
export SUPABASE_BACKUP_REQUIRE_VALID_STORAGE="${SUPABASE_BACKUP_REQUIRE_VALID_STORAGE:-true}"
export SUPABASE_RESTORE_REQUIRE_VALID_STORAGE="${SUPABASE_RESTORE_REQUIRE_VALID_STORAGE:-true}"
export SUPABASE_DAILY_BACKUP_ENABLED="${SUPABASE_DAILY_BACKUP_ENABLED:-true}"
export SUPABASE_DAILY_BACKUP_PREFIX="${SUPABASE_DAILY_BACKUP_PREFIX:-cloudspace/daily}"
export CLOUDSPACE_CACHE_CLEANUP_ENABLED="${CLOUDSPACE_CACHE_CLEANUP_ENABLED:-true}"
export CLOUDSPACE_CACHE_CLEANUP_INTERVAL_SECONDS="${CLOUDSPACE_CACHE_CLEANUP_INTERVAL_SECONDS:-600}"
export CLOUDSPACE_CACHE_MAX_AGE_MINUTES="${CLOUDSPACE_CACHE_MAX_AGE_MINUTES:-360}"
export CLOUDSPACE_CACHE_MIN_DELETE_AGE_MINUTES="${CLOUDSPACE_CACHE_MIN_DELETE_AGE_MINUTES:-15}"
export CLOUDSPACE_CACHE_MAX_KB="${CLOUDSPACE_CACHE_MAX_KB:-262144}"
export CLOUDSPACE_CACHE_EMERGENCY_PURGE="${CLOUDSPACE_CACHE_EMERGENCY_PURGE:-true}"
export HTTP_META_RESTART_ENABLED="${HTTP_META_RESTART_ENABLED:-true}"
export HTTP_META_RESTART_DELAY_SECONDS="${HTTP_META_RESTART_DELAY_SECONDS:-5}"
export CLOUDSPACE_STOP_GRACE_SECONDS="${CLOUDSPACE_STOP_GRACE_SECONDS:-10}"
# Internal compatibility for the bundled upstream core.
export SUB_STORE_BACKEND_API_HOST="${SUB_STORE_BACKEND_API_HOST:-$CLOUDSPACE_BACKEND_API_HOST}"
export SUB_STORE_BACKEND_API_PORT="${SUB_STORE_BACKEND_API_PORT:-$CLOUDSPACE_BACKEND_API_PORT}"
export SUB_STORE_BACKEND_MERGE="${SUB_STORE_BACKEND_MERGE:-$CLOUDSPACE_BACKEND_MERGE}"
export SUB_STORE_FRONTEND_BACKEND_PATH="${SUB_STORE_FRONTEND_BACKEND_PATH:-$CLOUDSPACE_BACKEND_PATH}"
export SUB_STORE_FRONTEND_PATH="${SUB_STORE_FRONTEND_PATH:-$CLOUDSPACE_FRONTEND_PATH}"
export SUB_STORE_DATA_BASE_PATH="${SUB_STORE_DATA_BASE_PATH:-$CLOUDSPACE_DATA_BASE_PATH}"
export SUB_STORE_INTERNAL_API_BASE="${SUB_STORE_INTERNAL_API_BASE:-$CLOUDSPACE_INTERNAL_API_BASE}"
export SUB_STORE_BODY_JSON_LIMIT="${SUB_STORE_BODY_JSON_LIMIT:-$CLOUDSPACE_BODY_JSON_LIMIT}"
export ACCESS_LOCK_UPSTREAM_HOST="${ACCESS_LOCK_UPSTREAM_HOST:-127.0.0.1}"
export ACCESS_LOCK_UPSTREAM_PORT="${ACCESS_LOCK_UPSTREAM_PORT:-$SUB_STORE_BACKEND_API_PORT}"
export ACCESS_LOCK_DATA_PATH="${ACCESS_LOCK_DATA_PATH:-$CLOUDSPACE_DATA_BASE_PATH/cloudspace-access.json}"

mkdir -p "$CLOUDSPACE_DATA_BASE_PATH"
export CLOUDSPACE_CACHE_PATHS="${CLOUDSPACE_CACHE_PATHS:-${HTTP_META_TEMP_FOLDER:-/tmp/http-meta}:/tmp/cloudspace-cache:${CLOUDSPACE_DATA_BASE_PATH}/cache:${CLOUDSPACE_DATA_BASE_PATH}/tmp:${CLOUDSPACE_DATA_BASE_PATH}/logs}"

curl_with_limits() {
  curl -fsS \
    --connect-timeout "$CURL_CONNECT_TIMEOUT" \
    --max-time "$CURL_MAX_TIME" \
    "$@"
}

# >>> cloudspace-runtime-lib >>>
# 自包含运行期库：restore 状态契约 + 进程树回收。可单独抽取做故障注入。

is_enabled() {
  case "$(trim_token "${1:-}")" in
    1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) return 0 ;;
    *) return 1 ;;
  esac
}

# 去首尾空白：app 侧 flagState/readiness 是先用 trim 再判真值，宿主必须同一口径
# （" true " / "\ton" 不能被解析成 false）。纯空白 = 空值。
trim_token() {
  tt_in="${1:-}"
  tt_out="${tt_in#"${tt_in%%[![:space:]]*}"}"
  printf '%s' "${tt_out%"${tt_out##*[![:space:]]}"}"
}

# 打印变量值（仅供内部判断；调用方不得把结果写进日志）。
# 只在 eval 里做一次 "\${NAME-}" 赋值展开 —— 值不会被再解析成 shell 语法。
env_value() { eval "printf '%s' \"\${$1-}\""; }

env_is_empty() { [ -z "$(env_value "$1")" ]; }

# 进程是否真的活着：已退出未回收的僵尸让 `kill -0` 仍然返回成功，读 /proc 的 State 更准。
pid_alive() {
  pa_pid="${1:-}"
  case "$pa_pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ -r "/proc/$pa_pid/status" ]; then
    if grep -q '^State:[[:space:]]*Z' "/proc/$pa_pid/status" 2>/dev/null; then
      return 1
    fi
    return 0
  fi
  kill -0 "$pa_pid" 2>/dev/null
}

# 列出一个进程的直接子进程：优先 /proc(容器里的 Linux 内核)，退而用 ps(busybox/procps)，
# 两者都不可用时返回空（kill_tree 仍会杀本 pid）。
proc_children_of() {
  pco_pid="${1:-}"
  case "$pco_pid" in
    ''|*[!0-9]*) return 0 ;;
  esac
  if [ -r "/proc/$pco_pid/task/$pco_pid/children" ]; then
    cat "/proc/$pco_pid/task/$pco_pid/children" 2>/dev/null || :
    return 0
  fi
  ps -eo pid=,ppid= 2>/dev/null | awk -v p="$pco_pid" '$2 == p { print $1 }' || :
}

# 递归给一棵进程树发信号（core/http-meta/Stratus 的孙进程都靠它回收，避免 SIGTERM 后留孤儿）。
# 函数体用 ( ... ) 子壳：POSIX sh 没有 local，递归调用会覆盖 kt_pid，导致外层回头把
# “最深的那个孙子”再杀一遍、真正的父进程反而没收到信号。每次调用一个子壳就隔离干净了。
kill_tree() (
  kt_pid="${1:-}"
  kt_sig="${2:-TERM}"
  case "$kt_pid" in
    ''|*[!0-9]*) exit 0 ;;
  esac
  if [ "$kt_pid" = "$$" ]; then
    exit 0
  fi
  for kt_child in $(proc_children_of "$kt_pid"); do
    kill_tree "$kt_child" "$kt_sig"
  done
  kill -s "$kt_sig" "$kt_pid" 2>/dev/null || :
)

# 收集一棵子树（含孙进程）的全部 pid 快照（函数体子壳，避免递归覆盖变量）。
# SIGTERM 前必须快照：根进程先退出后，被 reparent 的孙进程再也无法从根 pid 回溯到。
collect_tree_pids() (
  ct_pid="${1:-}"
  case "$ct_pid" in
    ''|*[!0-9]*) exit 0 ;;
  esac
  if [ "$ct_pid" = "$$" ]; then
    exit 0
  fi
  printf '%s\n' "$ct_pid"
  for ct_child in $(proc_children_of "$ct_pid"); do
    collect_tree_pids "$ct_child"
  done
)

# ---- restore 状态契约（与 fusion PID1 / app 侧共享的固定接口）----
#  文件：${CLOUDSPACE_RESTORE_STATUS_FILE:-/opt/app/data/restore-status.json}
#  内容：{"status":"disabled|pending|restored|empty|failed","reason":"<固定码>","updatedAt":"<ISO8601>"}
#  · 原子写（同目录 tmp + mv），**不含任何秘密值**；reason 只允许本文件里出现的固定码
#  · 启动第一件事就重写：重启后绝不能让上一次的 restored 冒充这一次的成功
#  · 写失败时删掉旧文件：宁可“缺失/不可读”= not-ready，也不要留下陈旧的成功
#  就绪判据（app 侧）：disabled / pending / failed ⇒ not ready；restored / empty ⇒ ready
CLOUDSPACE_RESTORE_STATUS_FILE="${CLOUDSPACE_RESTORE_STATUS_FILE:-/opt/app/data/restore-status.json}"
RESTORE_STATUS_LAST=""
RESTORE_STAGE_DIR=""

restore_is_requested() {
  # 与 app 侧 resolveCloudspaceRestoreRequested 同语义（含 trim）：显式非空值优先，
  # 空值/纯空白/未设才回落到 SUPABASE_BACKUP_ENABLED（默认 false）。
  rr_explicit="$(trim_token "${SUPABASE_RESTORE_ON_START:-}")"
  if [ -n "$rr_explicit" ]; then
    is_enabled "$rr_explicit"
  else
    # 兼容旧默认：未请求恢复就不恢复，不会用历史默认 true 卡住离线/无 Supabase 的 fixture；
    # 而显式 SUPABASE_RESTORE_ON_START=true 独立于备份开关照样恢复。
    is_enabled "${SUPABASE_BACKUP_ENABLED:-false}"
  fi
}

restore_status_write() {
  rs_status="$1"
  rs_reason="$2"
  rs_dir="$(dirname "$CLOUDSPACE_RESTORE_STATUS_FILE")"
  mkdir -p "$rs_dir" 2>/dev/null || :
  rs_ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo 1970-01-01T00:00:00Z)"
  rs_tmp="${CLOUDSPACE_RESTORE_STATUS_FILE}.$$.tmp"
  if printf '{"status":"%s","reason":"%s","updatedAt":"%s"}\n' "$rs_status" "$rs_reason" "$rs_ts" >"$rs_tmp" 2>/dev/null \
    && mv -f "$rs_tmp" "$CLOUDSPACE_RESTORE_STATUS_FILE" 2>/dev/null; then
    RESTORE_STATUS_LAST="$rs_status"
    echo "[cloudspace] restore status=${rs_status} reason=${rs_reason} updatedAt=${rs_ts} file=${CLOUDSPACE_RESTORE_STATUS_FILE}"
    return 0
  fi
  rm -f "$rs_tmp" 2>/dev/null || :
  rm -f "$CLOUDSPACE_RESTORE_STATUS_FILE" 2>/dev/null || :
  RESTORE_STATUS_LAST="failed"
  echo "[cloudspace] ERROR: restore status file is not writable (${CLOUDSPACE_RESTORE_STATUS_FILE}); removed any stale copy so readiness cannot read a previous success" >&2
  return 0
}

restore_status_init() {
  if restore_is_requested; then
    restore_status_write "pending" "restore_in_progress"
  else
    restore_status_write "disabled" "restore_not_requested"
  fi
}

# 解包 staging：cloudspace-state.js 的 restore() 是“先写 dataFiles 再交回 storage 供校验”，
# 直接指到 live 数据目录 ⇒ 校验失败时 live 也已经落过盘（“本地未动”就是假话）。
# 所以先落到临时 staging 目录，校验通过后才拷入 live；任何失败路径只清 staging。
restore_stage_make() {
  RESTORE_STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cloudspace-restore-stage.XXXXXX" 2>/dev/null || :)"
  if [ -z "$RESTORE_STAGE_DIR" ]; then
    RESTORE_STAGE_DIR="${TMPDIR:-/tmp}/cloudspace-restore-stage.$$"
    mkdir -p "$RESTORE_STAGE_DIR" 2>/dev/null || :
  fi
}

restore_stage_cleanup() {
  if [ -n "${RESTORE_STAGE_DIR:-}" ]; then
    rm -rf "$RESTORE_STAGE_DIR" 2>/dev/null || :
    RESTORE_STAGE_DIR=""
  fi
}

# 所有 restore 结束点都走这里：先清 staging 再写状态，避免临时目录残留。
restore_finish() {
  rf_status="$1"
  rf_reason="$2"
  restore_stage_cleanup
  restore_status_write "$rf_status" "$rf_reason"
}

# 下载 state 对象：stdout 是 http_code，退出码是 curl 的（62 类传输错误与 63 超限要分开判）。
supabase_download_object() {
  sdo_dest="$1"
  shift
  if [ "$SUPABASE_BACKUP_MAX_BYTES" -gt 0 ] 2>/dev/null; then
    curl -sS -o "$sdo_dest" -w '%{http_code}' \
      --max-filesize "$SUPABASE_BACKUP_MAX_BYTES" \
      --connect-timeout "$CURL_CONNECT_TIMEOUT" \
      --max-time "$CURL_MAX_TIME" \
      "$@"
  else
    curl -sS -o "$sdo_dest" -w '%{http_code}' \
      --connect-timeout "$CURL_CONNECT_TIMEOUT" \
      --max-time "$CURL_MAX_TIME" \
      "$@"
  fi
}
# <<< cloudspace-runtime-lib <<<

# 启动即重写状态：pending / disabled 都会盖掉上一次的 restored（不允许陈旧成功被当成本次结果）。
restore_status_init
if restore_is_requested; then
  echo "[cloudspace] restore requested: SUPABASE_RESTORE_ON_START=${SUPABASE_RESTORE_ON_START:-<unset, falling back to SUPABASE_BACKUP_ENABLED>}"
else
  echo "[cloudspace] restore not requested (local-only boot); backups may still run if SUPABASE_BACKUP_ENABLED is on"
fi

is_safe_cache_path() {
  case "$1" in
    /tmp/*|"$CLOUDSPACE_DATA_BASE_PATH"/cache|"$CLOUDSPACE_DATA_BASE_PATH"/cache/*|"$CLOUDSPACE_DATA_BASE_PATH"/tmp|"$CLOUDSPACE_DATA_BASE_PATH"/tmp/*|"$CLOUDSPACE_DATA_BASE_PATH"/logs|"$CLOUDSPACE_DATA_BASE_PATH"/logs/*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

is_http_meta_cache_path() {
  [ "$1" = "${HTTP_META_TEMP_FOLDER:-/tmp/http-meta}" ]
}

cleanup_cache_path() {
  dir="$1"
  [ -n "$dir" ] || return 0
  is_safe_cache_path "$dir" || {
    echo "Skipping unsafe cache cleanup path: $dir" >&2
    return 0
  }

  mkdir -p "$dir"

  if [ "${CLOUDSPACE_CACHE_MAX_AGE_MINUTES}" -gt 0 ] 2>/dev/null; then
    find "$dir" -type f -mmin +"$CLOUDSPACE_CACHE_MAX_AGE_MINUTES" -delete 2>/dev/null || true
    find "$dir" -mindepth 1 -type d -empty -delete 2>/dev/null || true
  fi

  current_kb="$(du -sk "$dir" 2>/dev/null | awk '{print $1}')"
  current_kb="${current_kb:-0}"
  if [ "${CLOUDSPACE_CACHE_MAX_KB}" -gt 0 ] 2>/dev/null && [ "$current_kb" -gt "$CLOUDSPACE_CACHE_MAX_KB" ]; then
    echo "Cache path $dir is ${current_kb}KB; trimming files older than ${CLOUDSPACE_CACHE_MIN_DELETE_AGE_MINUTES} minutes"
    find "$dir" -type f -mmin +"$CLOUDSPACE_CACHE_MIN_DELETE_AGE_MINUTES" -delete 2>/dev/null || true
    find "$dir" -mindepth 1 -type d -empty -delete 2>/dev/null || true
  fi

  current_kb="$(du -sk "$dir" 2>/dev/null | awk '{print $1}')"
  current_kb="${current_kb:-0}"
  if [ "${CLOUDSPACE_CACHE_MAX_KB}" -gt 0 ] 2>/dev/null && [ "$current_kb" -gt "$CLOUDSPACE_CACHE_MAX_KB" ]; then
    if is_http_meta_cache_path "$dir"; then
      echo "Cirrus engine cache path $dir is still ${current_kb}KB; keeping active files to avoid dropping the engine" >&2
    elif [ "$CLOUDSPACE_CACHE_EMERGENCY_PURGE" = "true" ]; then
      echo "Cache path $dir is still ${current_kb}KB; emergency purging cache files"
      find "$dir" -type f -delete 2>/dev/null || true
      find "$dir" -mindepth 1 -type d -empty -delete 2>/dev/null || true
    else
      echo "Cache path $dir is still ${current_kb}KB; emergency purge disabled" >&2
    fi
  fi
}

cleanup_cache_once() {
  [ "$CLOUDSPACE_CACHE_CLEANUP_ENABLED" = "true" ] || return 0
  old_ifs="$IFS"
  IFS=":"
  for dir in $CLOUDSPACE_CACHE_PATHS; do
    cleanup_cache_path "$dir"
  done
  IFS="$old_ifs"
}

cache_cleanup_loop() {
  cleanup_cache_once
  while true; do
    sleep "$CLOUDSPACE_CACHE_CLEANUP_INTERVAL_SECONDS"
    cleanup_cache_once
  done
}

start_cache_cleanup() {
  [ "$CLOUDSPACE_CACHE_CLEANUP_ENABLED" = "true" ] || return 0
  cache_cleanup_loop &
  CACHE_CLEANUP_PID="$!"
  echo "Cache cleanup enabled for: $CLOUDSPACE_CACHE_PATHS"
}

curl_to_file_with_limit() {
  output_file="$1"
  shift
  if [ "$SUPABASE_BACKUP_MAX_BYTES" -gt 0 ] 2>/dev/null; then
    curl_with_limits --max-filesize "$SUPABASE_BACKUP_MAX_BYTES" "$@" -o "$output_file"
  else
    curl_with_limits "$@" -o "$output_file"
  fi
}

supabase_backup_enabled() {
  is_enabled "${SUPABASE_BACKUP_ENABLED:-false}" \
    && [ -n "${SUPABASE_URL:-}" ] \
    && [ -n "${SUPABASE_SERVICE_ROLE_KEY:-}" ] \
    && [ -n "${SUPABASE_STORAGE_BUCKET:-}" ]
}

supabase_object_path() {
  printf '%s' "${SUPABASE_STORAGE_OBJECT:-cloudspace/storage.json}"
}

supabase_storage_url() {
  supabase_storage_url_for_object "$(supabase_object_path)"
}

supabase_storage_url_for_object() {
  bucket="${SUPABASE_STORAGE_BUCKET}"
  object_path="$1"
  printf '%s/storage/v1/object/%s/%s' "${SUPABASE_URL%/}" "$bucket" "$object_path"
}

supabase_daily_object_path() {
  prefix="${SUPABASE_DAILY_BACKUP_PREFIX:-cloudspace/daily}"
  prefix="${prefix%/}"
  printf '%s/%s.json' "$prefix" "$(date -u +%F)"
}

supabase_bucket_url() {
  printf '%s/storage/v1/bucket/%s' "${SUPABASE_URL%/}" "${SUPABASE_STORAGE_BUCKET}"
}

ensure_supabase_bucket() {
  if curl_with_limits \
    -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
    "$(supabase_bucket_url)" >/dev/null 2>&1; then
    return 0
  fi

  bucket="${SUPABASE_STORAGE_BUCKET}"
  if printf '{"id":"%s","name":"%s","public":false}' "$bucket" "$bucket" | curl_with_limits \
    -X POST \
    -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "Content-Type: application/json" \
    --data-binary @- \
    "${SUPABASE_URL%/}/storage/v1/bucket" >/dev/null; then
    echo "Created private Supabase Storage bucket: ${bucket}"
    return 0
  fi

  echo "Failed to verify or create Supabase Storage bucket: ${bucket}" >&2
  return 1
}

wait_for_cloudspace_core() {
  timeout="${CLOUDSPACE_BACKUP_WAIT_SECONDS:-600}"
  i=0
  while [ "$i" -lt "$timeout" ]; do
    # 真凶是 curl 的 -f：core 的 /api/utils/env 直连返回非 2xx(需认证，故经网关带登录态是 200、裸 curl 是 401)，
    # -fsS 把非 2xx 判成"没就绪"、干等到 600s 超时；这个 wait 一卡又连累网关晚起、restore 被跳过。
    # 实证：core 秒起(日志 migrating→listening 一秒内完成)。去掉 -f，只要 core 有任何 HTTP 响应即视为就绪。
    if curl -s -o /dev/null --connect-timeout 2 --max-time 5 "${CLOUDSPACE_INTERNAL_API_BASE}/api/utils/env" >/dev/null 2>&1; then
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "${CLOUDSPACE_PRODUCT_NAME} core API did not become ready within ${timeout}s" >&2
  return 1
}

validate_cloudspace_storage_file() {
  storage_file="$1"
  min_bytes="${2:-${SUPABASE_BACKUP_MIN_BYTES:-200}}"
  node /opt/app/cloudspace-state.js validate-storage "$storage_file" "$min_bytes" >/dev/null
}

# 从 Supabase 恢复：本函数**不**决定“要不要恢复”（那是 gate），只负责执行与**结构化记录**结果。
# 四种结果必须分开（不得把网络/结构/尺寸失败伪装成“桶空”）：
#   empty = 只有 HTTP 404（**该对象不存在**）才算；它不能证明“桶从未初始化/线上没有备份”，
#   所以只说 object_absent，不说 confirmed empty bucket。
#   failed 携带固定 reason 码，日志不出现任何值。
# 原子性边界（实说）：storage 是经 core API 一次性 POST，但辅助数据文件是拷过去的，
# 两步之间失败 = 部分恢复；属于备份里已校验过的文件，不是任意覆盖。
# 无论成功失败都**不阻塞启动、不杀进程**（状态文件是给 readiness 消费者的信号，不是全局开关）。
restore_from_supabase() {
  if ! restore_is_requested; then
    return 0
  fi
  RESTORE_STAGE_DIR=""

  rm_missing=""
  for rm_name in SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY SUPABASE_STORAGE_BUCKET; do
    if env_is_empty "$rm_name"; then
      rm_missing="${rm_missing}${rm_missing:+, }${rm_name}"
    fi
  done
  if [ -n "$rm_missing" ]; then
    echo "[cloudspace] ERROR: restore requested but missing required variables: ${rm_missing} (values never logged); restore not attempted" >&2
    restore_status_write "failed" "config_missing"
    return 0
  fi

  if ! wait_for_cloudspace_core; then
    echo "[cloudspace] ERROR: restore not attempted: core API not ready within ${CLOUDSPACE_BACKUP_WAIT_SECONDS:-600}s" >&2
    restore_status_write "failed" "core_not_ready"
    return 0
  fi

  tmp_state="/tmp/cloudspace-supabase-state.json"
  tmp_storage="/tmp/cloudspace-supabase-storage.json"
  rm -f "$tmp_state" "$tmp_storage" 2>/dev/null || :

  dl_status=0
  dl_code="$(supabase_download_object "$tmp_state" \
    -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
    "$(supabase_storage_url)")" || dl_status="$?"

  if [ "$dl_status" -eq 63 ]; then
    echo "[cloudspace] ERROR: restore failed: state object exceeds SUPABASE_BACKUP_MAX_BYTES (curl exit 63); local data left untouched" >&2
    restore_status_write "failed" "object_too_large"
    return 0
  fi
  if [ "$dl_status" -ne 0 ]; then
    echo "[cloudspace] ERROR: restore failed: storage request did not complete (curl exit ${dl_status}: DNS/TLS/timeout/connection); local data left untouched" >&2
    restore_status_write "failed" "network_error"
    return 0
  fi

  case "$dl_code" in
    2??)
      :
      ;;
    404)
      # 404 只证明“这个对象不存在”，不足以证明“桶从未初始化/线上确实没有备份”（缺 bucket 级证据）。
      echo "[cloudspace] restore: state object not found (HTTP 404) -> status=empty reason=object_absent; this proves only that the object is absent, not that the bucket was never initialized; starting from local data"
      restore_status_write "empty" "object_absent"
      return 0
      ;;
    401|403)
      echo "[cloudspace] ERROR: restore failed: storage rejected the request (HTTP ${dl_code}); check SUPABASE_SERVICE_ROLE_KEY / bucket permissions" >&2
      restore_status_write "failed" "access_denied"
      return 0
      ;;
    5??)
      echo "[cloudspace] ERROR: restore failed: storage unavailable (HTTP ${dl_code})" >&2
      restore_status_write "failed" "storage_unavailable"
      return 0
      ;;
    *)
      echo "[cloudspace] ERROR: restore failed: unexpected storage response (HTTP ${dl_code:-none})" >&2
      restore_status_write "failed" "object_request_rejected"
      return 0
      ;;
  esac

  # --max-filesize 只在 Content-Length 已知时才能中止；分块传输要在落地后再量一次。
  if [ "$SUPABASE_BACKUP_MAX_BYTES" -gt 0 ] 2>/dev/null; then
    dl_bytes="$(wc -c < "$tmp_state" | tr -d ' ')"
    if [ "${dl_bytes:-0}" -gt "$SUPABASE_BACKUP_MAX_BYTES" ]; then
      echo "[cloudspace] ERROR: restore failed: downloaded state is ${dl_bytes}B > SUPABASE_BACKUP_MAX_BYTES (chunked response, no Content-Length); local data left untouched" >&2
      restore_status_write "failed" "object_too_large"
      return 0
    fi
  fi

  # 解包到临时 staging：cloudspace-state.js 的 restore() 是先写 dataFiles 再让我们校验 storage，
  # 直接指到 live 目录就是“校验失败也已落盘”（“本地未动”会变成假话）。改后：校验通过才拷入 live。
  restore_stage_make
  if ! node /opt/app/cloudspace-state.js restore "$tmp_state" "$RESTORE_STAGE_DIR" "$tmp_storage"; then
    echo "[cloudspace] ERROR: restore failed: state bundle could not be unpacked (structure invalid); only staging was written, live data untouched" >&2
    restore_finish "failed" "state_unpack_failed"
    return 0
  fi

  if [ ! -s "$tmp_storage" ]; then
    echo "[cloudspace] ERROR: restore failed: state bundle has no ${CLOUDSPACE_PRODUCT_NAME} storage payload (structure invalid); only staging was written, live data untouched" >&2
    restore_finish "failed" "state_missing_storage"
    return 0
  fi

  restore_bytes="$(wc -c < "$tmp_storage" | tr -d ' ')"
  if [ "${restore_bytes:-0}" -lt "${SUPABASE_BACKUP_MIN_BYTES:-200}" ]; then
    echo "[cloudspace] ERROR: restore failed: payload is ${restore_bytes}B < SUPABASE_BACKUP_MIN_BYTES; refusing to apply, only staging was written" >&2
    restore_finish "failed" "backup_too_small"
    return 0
  fi

  if [ "${SUPABASE_RESTORE_REQUIRE_VALID_STORAGE:-true}" = "true" ] \
    && ! validate_cloudspace_storage_file "$tmp_storage" "${SUPABASE_BACKUP_MIN_BYTES:-200}"; then
    echo "[cloudspace] ERROR: restore failed: payload is not valid ${CLOUDSPACE_PRODUCT_NAME} storage (validation); refusing to apply, only staging was written" >&2
    restore_finish "failed" "storage_validation_failed"
    return 0
  fi

  # 校验通过后才把暂存的辅助数据文件拷入 live 目录；在此之前的任何失败都没碰过 live。
  if [ -n "$(ls -A "$RESTORE_STAGE_DIR" 2>/dev/null)" ]; then
    if cp -a "$RESTORE_STAGE_DIR/." "$CLOUDSPACE_DATA_BASE_PATH/" 2>/dev/null; then
      echo "[cloudspace] restore: staged data files copied into ${CLOUDSPACE_DATA_BASE_PATH}"
    else
      echo "[cloudspace] ERROR: restore failed: copying staged data files into the live data dir failed (partial copy possible) -> restore is NOT atomic" >&2
      restore_finish "failed" "apply_failed"
      return 0
    fi
  fi

  if { printf '{"content":"'; base64 "$tmp_storage" | tr -d '\n'; printf '"}'; } | curl_with_limits \
    -X POST \
    -H "Content-Type: application/json" \
    --data-binary @- \
    "${CLOUDSPACE_INTERNAL_API_BASE}/api/storage" >/dev/null; then
    echo "Restored ${CLOUDSPACE_PRODUCT_NAME} data from Supabase state"
    restore_finish "restored" "restore_applied"
  else
    echo "[cloudspace] ERROR: restore failed: applying storage to the core API failed; backup data files were already copied into the live data dir, so this restore is PARTIAL (not atomic)" >&2
    restore_finish "failed" "apply_failed"
  fi
  return 0
}

backup_to_supabase_once() {
  wait_for_cloudspace_core || return 0
  ensure_supabase_bucket || return 0

  tmp_storage="/tmp/cloudspace-supabase-storage.json"
  tmp_state="/tmp/cloudspace-supabase-state.json"
  if ! curl_to_file_with_limit "$tmp_storage" "${CLOUDSPACE_INTERNAL_API_BASE}/api/storage"; then
    echo "Failed to export ${CLOUDSPACE_PRODUCT_NAME} storage for Supabase backup, or export exceeded ${SUPABASE_BACKUP_MAX_BYTES} bytes" >&2
    return 0
  fi

  bytes="$(wc -c < "$tmp_storage" | tr -d ' ')"
  if [ "$bytes" -lt "${SUPABASE_BACKUP_MIN_BYTES:-200}" ] && [ "${SUPABASE_BACKUP_ALLOW_EMPTY:-false}" != "true" ]; then
    echo "${CLOUDSPACE_PRODUCT_NAME} export is ${bytes} bytes; skipping backup to avoid overwriting with empty data"
    return 0
  fi

  if [ "${SUPABASE_BACKUP_REQUIRE_VALID_STORAGE:-true}" = "true" ] \
    && ! validate_cloudspace_storage_file "$tmp_storage" "${SUPABASE_BACKUP_MIN_BYTES:-200}"; then
    echo "${CLOUDSPACE_PRODUCT_NAME} export is not valid storage; skipping backup to avoid overwriting good data" >&2
    return 0
  fi

  if ! node /opt/app/cloudspace-state.js backup "$tmp_storage" "$CLOUDSPACE_DATA_BASE_PATH" "$tmp_state"; then
    echo "Failed to pack Supabase state" >&2
    return 0
  fi

  new_hash="$(sha256sum "$tmp_state" | awk '{print $1}')"
  old_hash=""
  [ -f /tmp/cloudspace-supabase-backup.sha256 ] && old_hash="$(cat /tmp/cloudspace-supabase-backup.sha256)"
  if [ "$new_hash" = "$old_hash" ]; then
    uploaded_latest="false"
  elif curl_with_limits \
    -X POST \
    -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "x-upsert: true" \
    -H "Content-Type: application/json" \
    --data-binary @"$tmp_state" \
    "$(supabase_storage_url)" >/dev/null; then
    printf '%s' "$new_hash" > /tmp/cloudspace-supabase-backup.sha256
    echo "Backed up ${CLOUDSPACE_PRODUCT_NAME} state to Supabase Storage (${bytes} storage bytes)"
    uploaded_latest="true"
  else
    echo "Failed to upload ${CLOUDSPACE_PRODUCT_NAME} state to Supabase Storage" >&2
    uploaded_latest="false"
  fi

  if [ "${SUPABASE_DAILY_BACKUP_ENABLED:-true}" = "true" ]; then
    today="$(date -u +%F)"
    last_daily=""
    [ -f /tmp/cloudspace-supabase-daily.date ] && last_daily="$(cat /tmp/cloudspace-supabase-daily.date)"
    # daily 只在当天第一次备份时写(冻结当天首帧)，之后当天不再覆盖——否则当天若有坏数据备份，
    # 会把当天的救命快照也顶掉。真正保命的冻结点是跨天的旧 daily。
    if [ "$today" != "$last_daily" ]; then
      daily_object="$(supabase_daily_object_path)"
      if curl_with_limits \
        -X POST \
        -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
        -H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
        -H "x-upsert: true" \
        -H "Content-Type: application/json" \
        --data-binary @"$tmp_state" \
        "$(supabase_storage_url_for_object "$daily_object")" >/dev/null; then
        printf '%s' "$today" > /tmp/cloudspace-supabase-daily.date
        echo "Backed up ${CLOUDSPACE_PRODUCT_NAME} daily state snapshot to Supabase Storage: ${daily_object}"
      else
        echo "Failed to upload ${CLOUDSPACE_PRODUCT_NAME} daily state snapshot to Supabase Storage: ${daily_object}" >&2
      fi
    fi
  fi
}

supabase_backup_loop() {
  sleep "${SUPABASE_BACKUP_INITIAL_DELAY_SECONDS:-60}"
  while true; do
    backup_to_supabase_once
    sleep "${SUPABASE_BACKUP_INTERVAL_SECONDS:-300}"
  done
}

http_meta_supervisor() {
  while true; do
    META_TEMP_FOLDER="${HTTP_META_TEMP_FOLDER:-/tmp/http-meta}" \
    META_FOLDER="${HTTP_META_FOLDER:-/opt/app/http-meta/meta}" \
    BODY_JSON_LIMIT="${HTTP_META_BODY_JSON_LIMIT}" \
    HOST="${HTTP_META_HOST:-127.0.0.1}" \
    PORT="${HTTP_META_PORT:-9876}" \
    node --max-old-space-size="${HTTP_META_NODE_MAX_OLD_SPACE_SIZE}" /opt/app/http-meta/http-meta.bundle.js &

    child_pid="$!"
    trap 'kill "$child_pid" 2>/dev/null || true; wait "$child_pid" 2>/dev/null || true; exit 0' INT TERM
    status=0
    wait "$child_pid" || status="$?"
    trap - INT TERM

    if [ "$HTTP_META_RESTART_ENABLED" != "true" ]; then
      echo "Cirrus engine exited with status ${status}; restart disabled"
      return "$status"
    fi

    echo "Cirrus engine exited with status ${status}; restarting in ${HTTP_META_RESTART_DELAY_SECONDS}s" >&2
    sleep "$HTTP_META_RESTART_DELAY_SECONDS"
  done
}

start_http_meta() {
  [ "${HTTP_META_ENABLED:-true}" = "true" ] || return 0
  mkdir -p "${HTTP_META_TEMP_FOLDER:-/tmp/http-meta}"

  http_meta_supervisor &
  HTTP_META_PID="$!"
  sleep "${HTTP_META_START_DELAY_SECONDS:-2}"

  if ! kill -0 "$HTTP_META_PID" 2>/dev/null; then
    echo "Cirrus engine failed to start" >&2
    exit 1
  fi

  echo "Cirrus engine listening on ${HTTP_META_HOST:-127.0.0.1}:${HTTP_META_PORT:-9876}"
}

scripthub_supervisor() {
  while true; do
    (
      cd "${SCRIPTHUB_DIR:-/opt/app/scripthub}" || exit 1
      HOST="${SCRIPTHUB_HOST:-127.0.0.1}" \
      PORT="${SCRIPTHUB_PORT:-9100}" \
      BETA_PORT="${SCRIPTHUB_BETA_PORT:-9101}" \
      BASE_URL="${SCRIPTHUB_BASE_URL:-}" \
      BETA_BASE_URL="${SCRIPTHUB_BETA_BASE_URL:-}" \
      exec node --max-old-space-size="${SCRIPTHUB_NODE_MAX_OLD_SPACE_SIZE:-1024}" service.js
    ) &

    child_pid="$!"
    trap 'kill "$child_pid" 2>/dev/null || true; wait "$child_pid" 2>/dev/null || true; exit 0' INT TERM
    status=0
    wait "$child_pid" || status="$?"
    trap - INT TERM

    if [ "${SCRIPTHUB_RESTART_ENABLED:-true}" != "true" ]; then
      echo "Stratus exited with status ${status}; restart disabled"
      return "$status"
    fi

    echo "Stratus exited with status ${status}; restarting in ${SCRIPTHUB_RESTART_DELAY_SECONDS:-5}s" >&2
    sleep "${SCRIPTHUB_RESTART_DELAY_SECONDS:-5}"
  done
}

start_scripthub() {
  [ "${SCRIPTHUB_ENABLED:-true}" = "true" ] || return 0

  scripthub_dir="${SCRIPTHUB_DIR:-/opt/app/scripthub}"
  if [ ! -f "${scripthub_dir}/service.js" ]; then
    echo "Stratus service.js not found in ${scripthub_dir}; skipping Stratus" >&2
    return 0
  fi

  # 把 Stratus 的 ./tmp 工作目录指向 /tmp, 避免污染应用目录且便于清理。
  mkdir -p /tmp/scripthub-tmp
  ln -sfn /tmp/scripthub-tmp "${scripthub_dir}/tmp" 2>/dev/null || true

  scripthub_supervisor &
  SCRIPTHUB_PID="$!"
  sleep "${SCRIPTHUB_START_DELAY_SECONDS:-2}"

  if ! kill -0 "$SCRIPTHUB_PID" 2>/dev/null; then
    echo "Stratus failed to start; continuing without it" >&2
    SCRIPTHUB_PID=""
    return 0
  fi

  echo "Stratus listening on ${SCRIPTHUB_HOST:-127.0.0.1}:${SCRIPTHUB_PORT:-9100} (beta ${SCRIPTHUB_BETA_PORT:-9101})"
}

start_cloudspace_core() {
  node --max-old-space-size="${CLOUDSPACE_CORE_NODE_MAX_OLD_SPACE_SIZE}" /opt/app/cloudspace-core.bundle.js &
  CLOUDSPACE_CORE_PID="$!"
}

start_access_lock() {
  [ "$ACCESS_LOCK_ENABLED" = "true" ] || return 0
  node --max-old-space-size="${CLOUDSPACE_ACCESS_NODE_MAX_OLD_SPACE_SIZE}" /opt/app/cloudspace-access-proxy.js &
  ACCESS_LOCK_PID="$!"
  sleep 1
  if ! kill -0 "$ACCESS_LOCK_PID" 2>/dev/null; then
    echo "Access lock proxy failed to start" >&2
    exit 1
  fi
  echo "Access lock proxy listening on 0.0.0.0:${ACCESS_LOCK_PORT}"
}

stop_children() {
  trap - INT TERM
  echo "[cloudspace] stopping children (grace ${CLOUDSPACE_STOP_GRACE_SECONDS}s)"
  # 先快照整棵子树（含孙进程）再发信号：某个根在 TERM 后先退出时，被 reparent 的孙进程
  # 再也回溯不到，只能靠快照把它们纳入宽限与 KILL。
  sc_watch=""
  for sc_root in "${ACCESS_LOCK_PID:-}" "${SUPABASE_BACKUP_PID:-}" "${CLOUDSPACE_CORE_PID:-}" "${SCRIPTHUB_PID:-}" "${HTTP_META_PID:-}" "${CACHE_CLEANUP_PID:-}"; do
    for sc_p in $(collect_tree_pids "$sc_root"); do
      case " $sc_watch " in
        *" $sc_p "*) : ;;
        *) sc_watch="$sc_watch $sc_p" ;;
      esac
    done
  done
  for sc_pid in $sc_watch; do
    kill -s TERM "$sc_pid" 2>/dev/null || :
  done

  sc_waited=0
  while [ "$sc_waited" -lt "$CLOUDSPACE_STOP_GRACE_SECONDS" ]; do
    sc_alive=0
    for sc_pid in $sc_watch; do
      if pid_alive "$sc_pid"; then
        sc_alive=$((sc_alive + 1))
      fi
    done
    if [ "$sc_alive" -eq 0 ]; then
      break
    fi
    sleep 1
    sc_waited=$((sc_waited + 1))
  done

  sc_killed=0
  for sc_pid in $sc_watch; do
    if pid_alive "$sc_pid"; then
      sc_killed=$((sc_killed + 1))
      kill_tree "$sc_pid" KILL
    fi
  done

  for sc_pid in $sc_watch; do
    # 仍活着的（例如 D 状态 IO）不 wait，否则 shutdown 会无限期卡在这里。
    if pid_alive "$sc_pid"; then
      continue
    fi
    wait "$sc_pid" 2>/dev/null || :
  done
  echo "[cloudspace] stopped children: grace_used=${sc_waited}s killed_after_grace=$sc_killed"
}
trap stop_children INT TERM

HTTP_META_PID=""
CLOUDSPACE_CORE_PID=""
SUPABASE_BACKUP_PID=""
ACCESS_LOCK_PID=""
CACHE_CLEANUP_PID=""
SCRIPTHUB_PID=""

start_http_meta
start_cache_cleanup
start_scripthub

if [ "${SUPABASE_BACKUP_ENABLED:-false}" = "true" ] && env_is_empty SUPABASE_SERVICE_ROLE_KEY; then
  echo "WARN: cloudspace Supabase 备份已启用 (SUPABASE_BACKUP_ENABLED=true) 但缺 SUPABASE_SERVICE_ROLE_KEY，备份将静默关闭、数据不会落盘" >&2
fi

# restore 与 backup **解耦**：显式 SUPABASE_RESTORE_ON_START=true 时即使备份关着也照样恢复
# （旧实现把 restore 调用塞在 backup 四条件门禁里，所以“关备份 = 连带关恢复”）。
if [ "$ACCESS_LOCK_ENABLED" = "true" ] || supabase_backup_enabled || restore_is_requested; then
  start_cloudspace_core

  if restore_is_requested; then
    restore_from_supabase
  fi

  if supabase_backup_enabled; then
    if [ "${RESTORE_STATUS_LAST:-}" = "failed" ] && ! is_enabled "${CLOUDSPACE_BACKUP_ON_RESTORE_FAILURE:-false}"; then
      # 恢复失败时不许用本地/未知状态覆盖远端已有的好备份（P0-8）。
      echo "[cloudspace] ERROR: restore failed this boot -> periodic backups stay OFF to protect the remote backup. Fix restore, or set CLOUDSPACE_BACKUP_ON_RESTORE_FAILURE=true to override (not recommended)." >&2
    else
      supabase_backup_loop &
      SUPABASE_BACKUP_PID="$!"
    fi
  fi

  if [ "$ACCESS_LOCK_ENABLED" = "true" ]; then
    start_access_lock
    wait "$ACCESS_LOCK_PID"
  else
    wait "$CLOUDSPACE_CORE_PID"
  fi
else
  exec node --max-old-space-size="${CLOUDSPACE_CORE_NODE_MAX_OLD_SPACE_SIZE}" /opt/app/cloudspace-core.bundle.js
fi
