#!/bin/sh
set -eu

# ============================================================================
# 合并部署(claw 三合一) cloudspace 订阅栈的 Supabase 备份 —— 环境变量约定
# ----------------------------------------------------------------------------
# 本脚本是 PID1 编排器。下方 cloudspace 子壳是 POSIX subshell `( ... env A=b sh
# /opt/app/start.sh )`：subshell 继承父 shell(=PID1)的全部环境，容器全局变量
# (docker -e / HF Secret/Variable 注入的)对 PID1 而言已在进程环境里、会自动逐层
# 向下继承；`env A=b cmd` 只是在现有环境上追加/覆盖 A(无 -i、不清空环境)。
# 故 cloudspace 子壳本来就能读到 Space 全局配的下列变量——脚本无需再显式透传。
#
# ⚠ 但 cloudspace 用的 Supabase 变量名与邮箱/fusion 不同，别指望全局那把 KEY：
#   · 全局 SUPABASE_SERVICE_KEY 是邮箱(clawemail)的，cloudspace 不读它；
#   · fusion 主进程用 FUSION_SUPABASE_SERVICE_KEY 覆盖(见文件末)；
#   · cloudspace 的 supabase_backup_enabled() 要下面四条全满足才启用备份，
#     否则静默 no-op、订阅数据不落盘/不可恢复：
#       ① SUPABASE_BACKUP_ENABLED=true
#       ② SUPABASE_URL
#       ③ SUPABASE_SERVICE_ROLE_KEY   (注意是 ROLE_KEY，不是 SERVICE_KEY)
#       ④ SUPABASE_STORAGE_BUCKET
#     另建议配 SUPABASE_STORAGE_OBJECT / SUPABASE_DAILY_BACKUP_PREFIX 做路径隔离
#     (与旧 Space 分开写，避免 storage 对象互相覆盖)。
#   → 启用 MOUNT_SUBSTORE 的合并部署，务必在 Space 全局把以上变量都配齐；下方
#     MOUNT_SUBSTORE 分支会在缺 SUPABASE_SERVICE_ROLE_KEY 时打 WARN 便于上线即察觉。
# ============================================================================
#
# 进程监督模型（本文件的核心职责，改动前先读这段）
# ----------------------------------------------------------------------------
# 三类对象分开管，任何一类都不许把另一类拖死：
#
#   ① core（核心）：libresearch / search2api / fusionsearch
#      —— 输出重定向到 /app/logs；任一退出即“明确不 ready”，本脚本有序关停容器并
#         以该退出码退出（容器平台是否重启由 HF 决定，本脚本不臆造）。核心**不做**
#         原地重启：避免“核心挂→原地重启→半初始化状态继续对外”的二义性。
#   ② optional（可选）：cloudspace / clawemail / icloud-hme / perplexity /
#      perplexity keepalive
#      —— 各自独立 supervisor：显式捕获退出码、有界指数退避、快速失败预算用尽后
#         只放弃自己（降级），**绝不**触发容器 shutdown。
#   ③ config（配置）：启动前一次性 preflight。缺项 = fail-closed，列**变量名**后
#      exit 78；与 ② 的运行期崩溃是两件事：前者不重试，后者按退避重启。日志前缀
#      分别用 `FATAL: config preflight` 与 `exited status=…` 区分，别混读。
#
# SIGTERM/SIGINT：转发给全部 supervisor、它们当前的孩子、以及核心进程的整棵子进程树；
# 有界宽限（FUSION_SHUTDOWN_GRACE_SECONDS，默认 10s）后 KILL 存活者，再退出。
# 不再只遍历核心三项（旧实现的孤儿问题）。
#
# 可调项（全部可选；不给就用下面的默认值）：
#   FUSION_SHUTDOWN_GRACE_SECONDS=10      TERM→KILL 的宽限秒数
#   FUSION_SUPERVISOR_CHILD_REAP_SECONDS=5 supervisor TERM 后等孩子自行退出的秒数，超时由它先 KILL
#                                        （必须小于 SHUTDOWN_GRACE，否则父进程先 KILL supervisor）
#   FUSION_RESTART_MAX_ATTEMPTS=10        supervisor 连续快速失败预算（0 = 不设上限）
#   FUSION_RESTART_RESET_SECONDS=60       子进程稳定运行超过该秒数 → 重置退避与计数
#   <SVC>_RESTART_BASE_DELAY / _MAX_DELAY 每服务退避基线/上限
#        （SVC = MAIL / ICLOUD / PPLX / PPLX_KEEPALIVE / CLOUDSPACE）
# ============================================================================

export PORT="${PORT:-1666}"
export NODE_ENV="${NODE_ENV:-production}"
export RUNTIME_CONFIG_PATH="${RUNTIME_CONFIG_PATH:-/app/config/runtime.json}"
export SEARCH_ENDPOINT="${SEARCH_ENDPOINT:-http://127.0.0.1:8080/search}"
export SEARCH_SH_CHAT_ENDPOINT="${SEARCH_SH_CHAT_ENDPOINT:-http://127.0.0.1:8000/v1/chat/completions}"
export ENABLE_GATEWAY_PROXY="${ENABLE_GATEWAY_PROXY:-true}"
export LIBRESEARCH_BASE_URL="${LIBRESEARCH_BASE_URL:-http://127.0.0.1:8080}"
export SEARCH2API_BASE_URL="${SEARCH2API_BASE_URL:-http://127.0.0.1:8000}"
export SEARXNG_PORT="${SEARXNG_PORT:-8080}"
export GRANIAN_HOST="${GRANIAN_HOST:-127.0.0.1}"
export GRANIAN_WORKERS="${GRANIAN_WORKERS:-1}"
export GRANIAN_BLOCKING_THREADS="${GRANIAN_BLOCKING_THREADS:-4}"
if [ -z "${GRANIAN_PROCESS_NAME:-}" ] || [ "${GRANIAN_PROCESS_NAME:-}" = "searxng" ]; then
  export GRANIAN_PROCESS_NAME="fusionsearch-libre"
fi

if [ -n "${API_MASTER_KEY:-}" ] && [ -z "${SEARCH_SH_API_KEY:-}" ]; then
  export SEARCH_SH_API_KEY="$API_MASTER_KEY"
fi

# iCloud HME 引擎：**合体容器的默认值是回环**（clawemail 经 127.0.0.1:8081 直连）。
# 这不是全局规则：拆容器/受控 bridge 部署可设 ICLOUD_BIND_HOST=0.0.0.0 让同网其它容器接入；
# MAIL 侧 provider.endpoint 是管理员配置项，本脚本**不校验**它必须回环
# （跨评审 F4：把 endpoint 锁死为回环会直接毁掉拆容器联调）。
export ICLOUD_BIND_HOST="${ICLOUD_BIND_HOST:-127.0.0.1}"
export ICLOUD_PORT="${ICLOUD_PORT:-8081}"
export ICLOUD_DATA_DIR="${ICLOUD_DATA_DIR:-/app/icloud-hme/data}"
# cloudspace 恢复状态文件：与 cloudspace/start.sh 共享的**固定契约路径**（默认写死
# /opt/app/data/restore-status.json，即使 data base 路径不同也不改）。app 侧按该文件
# 判定 readiness：disabled/pending/failed ⇒ not ready，restored/empty ⇒ ready。
export CLOUDSPACE_RESTORE_STATUS_FILE="${CLOUDSPACE_RESTORE_STATUS_FILE:-/opt/app/data/restore-status.json}"

mkdir -p /app/config /app/logs

# >>> fusionsearch-runtime-lib >>>
# 下面这段是自包含的运行期库（supervisor / 信号关停 / 配置 preflight），
# 不依赖上面的业务变量，便于单独抽取做故障注入（见仓内交付说明的 CHECKS）。
FUSION_RUNTIME_DIR="${FUSION_RUNTIME_DIR:-/tmp/fusionsearch-runtime.$$}"
FUSION_SHUTDOWN_GRACE_SECONDS="${FUSION_SHUTDOWN_GRACE_SECONDS:-10}"
FUSION_SUPERVISOR_CHILD_REAP_SECONDS="${FUSION_SUPERVISOR_CHILD_REAP_SECONDS:-5}"
FUSION_RESTART_MAX_ATTEMPTS="${FUSION_RESTART_MAX_ATTEMPTS:-10}"
FUSION_RESTART_RESET_SECONDS="${FUSION_RESTART_RESET_SECONDS:-60}"
CORE_PIDS=""
SUPERVISOR_PIDS=""
SUPERVISOR_STOPPING=""
PREFLIGHT_FATAL=""
REPORTED_DEAD_SUPERVISORS=""
mkdir -p "$FUSION_RUNTIME_DIR" 2>/dev/null || :

now_epoch() { date +%s 2>/dev/null || echo 0; }

is_truthy() {
  # 与 app 侧 flagState/envEnabled 同口径：先 trim 再判真值（" true " / "\ton" 不能被读成 false），
  # 纯空白等同一个空值。
  case "$(trim_token "${1:-}")" in
    1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) return 0 ;;
    *) return 1 ;;
  esac
}

trim_token() {
  tt_in="${1:-}"
  tt_out="${tt_in#"${tt_in%%[![:space:]]*}"}"
  printf '%s' "${tt_out%"${tt_out##*[![:space:]]}"}"
}

# restore 的有效开关取值：显式非空值优先，空值/纯空白/未设回落 SUPABASE_BACKUP_ENABLED。
# 与 cloudspace/start.sh 的 restore_is_requested 及 app 侧 resolveCloudspaceRestoreRequested 同一表达式。
restore_effective_token() {
  re_explicit="$(trim_token "${SUPABASE_RESTORE_ON_START:-}")"
  if [ -n "$re_explicit" ]; then
    printf '%s' "$re_explicit"
  else
    printf '%s' "${SUPABASE_BACKUP_ENABLED:-false}"
  fi
}

# 打印变量值（仅供内部判断用；调用方不得把结果写进日志）。
# 只在 eval 里用 `\${NAME-}` 做一次赋值展开 —— 值不会被再解析成 shell 语法。
env_value() { eval "printf '%s' \"\${$1-}\""; }

env_is_empty() { [ -z "$(env_value "$1")" ]; }

# 进程是否真的活着：子进程退出后在被 wait 回收前仍是僵尸，`kill -0` 对它**仍然成功**，
# 只靠 kill -0 会把僵尸误判成活着。Linux 下读 /proc/<pid>/status 的 State 更准。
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

# 列出一个进程的直接子进程：优先 /proc(容器里的 Linux 内核，CONFIG_PROC_CHILDREN 默认开)，
# 退而用 ps(容器镜像的 busybox/procps 都认 -o pid=,ppid=)，两者都不可用时返回空。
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

# 递归给一棵进程树发信号（核心服务的 granian/uvicorn/searxng 孙进程、可选服务的
# node 子壳都靠它回收，避免 SIGTERM 后留孤儿）。子进程源见 proc_children_of。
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

# ---- 启动前配置 preflight（fail-closed；只列变量名，绝不打印值）----
preflight_require() {
  pr_name="$1"
  pr_reason="$2"
  if env_is_empty "$pr_name"; then
    PREFLIGHT_FATAL="${PREFLIGHT_FATAL}${PREFLIGHT_FATAL:+, }${pr_name}(${pr_reason})"
  fi
}

run_preflight() {
  PREFLIGHT_FATAL=""

  # 父管理面：**显式**启用就必须有 token。缺一即放行(adminEnabled=false)是旧代码事实，
  # 这里在启动前一次性拦住，避免“父 /health 绿、管理面其实裸奔”。
  if is_truthy "${ADMIN_AUTH_ENABLED:-}"; then
    preflight_require ADMIN_TOKEN "ADMIN_AUTH_ENABLED is enabled"
  else
    echo "[fusionsearch] WARN: config: ADMIN_AUTH_ENABLED is not enabled -> the parent admin API is anonymous by explicit config. This is a config decision, not a runtime crash; set ADMIN_AUTH_ENABLED=true + ADMIN_TOKEN to close it."
  fi

  # 封面门：**显式**启用就必须有口令。siteGate 本身是按“口令非空”激活的，
  # 所以“口令空 + 显式要求启用”是自相矛盾配置，启动前拦住。
  if is_truthy "${SITE_GATE_ENABLED:-}"; then
    preflight_require SITE_GATE_PASSWORD "SITE_GATE_ENABLED is enabled"
  elif [ -n "$(trim_token "${SITE_GATE_ENABLED:-}")" ]; then
    # 显式给了非真值（false/0/off）：按显式关闭上报 **disabled**，不能因为口令存在就宣称“门已生效”。
    echo "[fusionsearch] WARN: config: SITE_GATE_ENABLED is explicitly disabled -> cover gate reported DISABLED. Note: siteGate.js still activates on a non-empty SITE_GATE_PASSWORD, so traffic may still be gated until the app side honours the explicit flag."
  elif env_is_empty SITE_GATE_PASSWORD; then
    echo "[fusionsearch] WARN: config: SITE_GATE_ENABLED is off and SITE_GATE_PASSWORD is empty -> the parent cover gate is NOT active. Do not read a /health 200 as access control."
  else
    echo "[fusionsearch] NOTE: config: SITE_GATE_PASSWORD is present -> parent cover gate is active (siteGate activates on password presence)."
  fi

  # 可选服务按**实际启用**收口；没启用就一个都不要求（离线/精简部署不被误杀）。
  if is_truthy "${MOUNT_MAIL:-}"; then
    preflight_require ADMIN_PASSWORD "MOUNT_MAIL is enabled"
  fi
  if is_truthy "${MOUNT_ICLOUD:-}"; then
    preflight_require GATE_PASSWORD "MOUNT_ICLOUD is enabled"
  fi

  # 安全面缺项 = fail-closed：列出全部缺失名后退出，**不**进子进程重启循环。
  if [ -n "$PREFLIGHT_FATAL" ]; then
    echo "[fusionsearch] FATAL: config preflight failed (fail-closed, exit 78): missing required variables: ${PREFLIGHT_FATAL}" >&2
    echo "[fusionsearch] FATAL: values are never logged; set the named variables in the Space settings and restart." >&2
    exit 78
  fi

  # 数据面（restore）显式请求但依赖缺失：**不**杀容器 —— 它与“安全门缺项”不同级：
  # cloudspace 会把它写成 restore-status.json 的 failed/config_missing + not-ready，
  # 由 readiness 消费者阻断晋级（跨评审 F3：恢复失败不得伪装成功，也不强迫离线开发接生产库）。
  if is_truthy "${MOUNT_SUBSTORE:-}" && is_truthy "$(restore_effective_token)"; then
    pf_restore_missing=""
    for pf_name in SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY SUPABASE_STORAGE_BUCKET; do
      if env_is_empty "$pf_name"; then
        pf_restore_missing="${pf_restore_missing}${pf_restore_missing:+, }${pf_name}"
      fi
    done
    if [ -n "$pf_restore_missing" ]; then
      echo "[fusionsearch] WARN: config: restore is requested (SUPABASE_RESTORE_ON_START effective true) but missing: ${pf_restore_missing} -> cloudspace will report restore-status=failed/config_missing (readiness stays false) instead of faking success." >&2
    fi
  fi

  echo "[fusionsearch] preflight ok: every enabled service has its required variables (names checked; no values logged)."
}

# ---- 可选服务 supervisor：显式捕获退出码 + 有界指数退避 ----
# 用法：supervise <name> <base_delay> <max_delay> <command...>
# 任何退出（含 0）都显式记录 status；连续快速失败达到预算只放弃自己，不杀容器。
supervise() {
  sup_name="$1"
  sup_base="$2"
  sup_max="$3"
  shift 3
  sup_dir="$FUSION_RUNTIME_DIR/$sup_name"
  mkdir -p "$sup_dir" 2>/dev/null || :
  sup_attempts=0
  sup_delay="$sup_base"
  sup_child=""
  trap 'SUPERVISOR_STOPPING=1; echo "[fusionsearch] ($sup_name) stop signal received; terminating child pid=${sup_child:-none}"; if [ -n "${sup_child:-}" ]; then kill_tree "$sup_child" TERM; fi' INT TERM
  while :; do
    if [ -n "$SUPERVISOR_STOPPING" ]; then
      echo "[fusionsearch] ($sup_name) supervisor stopping; not restarting"
      return 0
    fi
    sup_started="$(now_epoch)"
    echo "[fusionsearch] ($sup_name) starting attempt=$((sup_attempts + 1))"
    "$@" &
    sup_child="$!"
    printf '%s\n' "$sup_child" >"$sup_dir/child.pid" 2>/dev/null || :
    sup_status=0
    wait "$sup_child" || sup_status="$?"
    # wait 会被 TERM 打断：那一刻孩子可能还活着（忽略 TERM / 还在收尾）。先确认它真的没了，
    # pidfile 保持到那一刻才删——否则父进程 shutdown 的宽限期就看不到这个孩子，
    # 顽固的可选子进程会逃过 TERM→KILL 变成孤儿。
    sup_reap_left="$FUSION_SUPERVISOR_CHILD_REAP_SECONDS"
    while pid_alive "$sup_child" && [ "$sup_reap_left" -gt 0 ]; do
      sleep 1
      sup_reap_left=$((sup_reap_left - 1))
    done
    if pid_alive "$sup_child"; then
      echo "[fusionsearch] ($sup_name) child pid=$sup_child still alive after ${FUSION_SUPERVISOR_CHILD_REAP_SECONDS}s of TERM; sending KILL" >&2
      kill_tree "$sup_child" KILL
      sup_reap_left="$FUSION_SUPERVISOR_CHILD_REAP_SECONDS"
      while pid_alive "$sup_child" && [ "$sup_reap_left" -gt 0 ]; do
        sleep 1
        sup_reap_left=$((sup_reap_left - 1))
      done
    fi
    if pid_alive "$sup_child"; then
      # KILL 后仍活着（例如 D 状态 IO）：绝不能在这里无条件 wait（会永久阻塞 supervisor）。
      # 保留 pidfile 交给 PID1 shutdown 的宽限/KILL；本 supervisor 退出、该服务降级不重启。
      echo "[fusionsearch] ERROR: ($sup_name) child pid=$sup_child still alive after KILL; keeping $sup_dir/child.pid for PID1 shutdown and leaving this service degraded (not restarted)" >&2
      return 0
    fi
    wait "$sup_child" 2>/dev/null || :
    rm -f "$sup_dir/child.pid" 2>/dev/null || :
    sup_elapsed=$(( $(now_epoch) - sup_started ))

    # 显式状态捕获：不靠 errexit，也不靠“注释宣称自重启”。
    echo "[fusionsearch] ($sup_name) exited status=$sup_status ran=${sup_elapsed}s"
    if [ -n "$SUPERVISOR_STOPPING" ]; then
      echo "[fusionsearch] ($sup_name) stopped during shutdown (status=$sup_status)"
      return 0
    fi

    if [ "$sup_elapsed" -ge "$FUSION_RESTART_RESET_SECONDS" ]; then
      sup_attempts=0
      sup_delay="$sup_base"
    fi
    sup_attempts=$((sup_attempts + 1))
    if [ "$FUSION_RESTART_MAX_ATTEMPTS" -gt 0 ] && [ "$sup_attempts" -ge "$FUSION_RESTART_MAX_ATTEMPTS" ]; then
      echo "[fusionsearch] ERROR: ($sup_name) restart budget exhausted (${FUSION_RESTART_MAX_ATTEMPTS} consecutive fast failures; stable run threshold ${FUSION_RESTART_RESET_SECONDS}s); supervisor gives up and this service stays degraded. Other services keep running." >&2
      return 0
    fi
    if [ "$sup_delay" -gt "$sup_max" ]; then
      sup_delay="$sup_max"
    fi
    echo "[fusionsearch] ($sup_name) restarting in ${sup_delay}s (fast-fail count ${sup_attempts}/${FUSION_RESTART_MAX_ATTEMPTS})"
    sleep "$sup_delay"
    sup_delay=$((sup_delay * 2))
    if [ "$sup_delay" -gt "$sup_max" ]; then
      sup_delay="$sup_max"
    fi
  done
}

# ---- 有序关停：SIGTERM 转发 → 有界宽限 → KILL → 回收 ----
shutdown() {
  sd_code="${1:-0}"
  trap - INT TERM
  SUPERVISOR_STOPPING=1
  echo "[fusionsearch] shutdown: exit_code=$sd_code; forwarding TERM to supervisors, core services and their children (grace ${FUSION_SHUTDOWN_GRACE_SECONDS}s)"

  # ① 先快照 supervisor 当前的孩子（pidfile 记录）并直接 TERM：
  #    TERM 之后 supervisor 可能先退出、pidfile 也可能被清掉；不先快照就等于
  #    “忽略 TERM 的可选子进程”从宽限期里消失，变成逃过 TERM→KILL 的孤儿。
  sd_children=""
  sd_tree=""
  for sd_file in "$FUSION_RUNTIME_DIR"/*/child.pid; do
    if [ -f "$sd_file" ]; then
      sd_child="$(cat "$sd_file" 2>/dev/null || :)"
      if [ -n "$sd_child" ]; then
        case " $sd_children " in
          *" $sd_child "*) : ;;
          *)
            sd_children="$sd_children $sd_child"
            # 连同孙进程一起快照：根在 TERM 后先退出，被 reparent 的孙进程就再也回溯不到。
            for sd_p in $(collect_tree_pids "$sd_child"); do
              case " $sd_tree " in
                *" $sd_p "*) : ;;
                *) sd_tree="$sd_tree $sd_p" ;;
              esac
            done
            ;;
        esac
      fi
    fi
  done
  # 核心进程同样快照整棵子树（大心脉的孙进程也落在 D 状态/慢收尾时同样会被漏掉）
  for sd_pid in $CORE_PIDS; do
    for sd_p in $(collect_tree_pids "$sd_pid"); do
      case " $sd_tree " in
        *" $sd_p "*) : ;;
        *) sd_tree="$sd_tree $sd_p" ;;
      esac
    done
  done
  # 快照里的每个 pid 都补一次 TERM（child 的 kill_tree 已递归过；这里覆盖“先退出的根”留下的缺口）
  for sd_p in $sd_tree; do
    kill -s TERM "$sd_p" 2>/dev/null || :
  done
  # 宽限/KILL 的监视集：supervisor + 核心 + 快照去重
  sd_watch=""
  for sd_pid in $SUPERVISOR_PIDS $CORE_PIDS $sd_tree; do
    if [ -n "$sd_pid" ]; then
      case " $sd_watch " in
        *" $sd_pid "*) : ;;
        *) sd_watch="$sd_watch $sd_pid" ;;
      esac
    fi
  done
  # ② supervisor 收 TERM：它们的 trap TERM 自己的孩子，并在孩子确认退出后才删 pidfile
  for sd_pid in $SUPERVISOR_PIDS; do
    if [ -n "$sd_pid" ]; then
      kill -s TERM "$sd_pid" 2>/dev/null || :
    fi
  done
  # ③ 核心服务连整棵子进程树一起收（granian / uvicorn / searxng 孙进程）
  for sd_pid in $CORE_PIDS; do
    kill_tree "$sd_pid" TERM
  done

  # ④ 有界宽限：supervisor / 核心 / 快照到的全部后代都要等（否则宽限期是假的）
  sd_waited=0
  while [ "$sd_waited" -lt "$FUSION_SHUTDOWN_GRACE_SECONDS" ]; do
    sd_alive=0
    for sd_pid in $sd_watch; do
      if pid_alive "$sd_pid"; then
        sd_alive=$((sd_alive + 1))
      fi
    done
    if [ "$sd_alive" -eq 0 ]; then
      break
    fi
    sleep 1
    sd_waited=$((sd_waited + 1))
  done

  # ⑤ 宽限用完仍有存活者 → KILL（含快照后代与当前子树）；pidfile 再读一遍盖住宽限期间的新记录
  sd_killed=0
  for sd_pid in $sd_watch; do
    if pid_alive "$sd_pid"; then
      sd_killed=$((sd_killed + 1))
      kill_tree "$sd_pid" KILL
    fi
  done
  for sd_file in "$FUSION_RUNTIME_DIR"/*/child.pid; do
    if [ -f "$sd_file" ]; then
      sd_child="$(cat "$sd_file" 2>/dev/null || :)"
      if [ -n "$sd_child" ] && pid_alive "$sd_child"; then
        case " $sd_watch " in
          *" $sd_child "*) : ;;
          *)
            sd_killed=$((sd_killed + 1))
            kill_tree "$sd_child" KILL
            ;;
        esac
      fi
    fi
  done
  for sd_pid in $CORE_PIDS $SUPERVISOR_PIDS; do
    # 仍活着的（例如 D 状态 IO）不 wait，否则“有界关停”会卡在一个不可中断的 PID 上。
    if [ -n "$sd_pid" ] && ! pid_alive "$sd_pid"; then
      wait "$sd_pid" 2>/dev/null || :
    fi
  done
  case "$FUSION_RUNTIME_DIR" in
    /tmp/fusionsearch-runtime.*) rm -rf "$FUSION_RUNTIME_DIR" 2>/dev/null || : ;;
  esac
  echo "[fusionsearch] shutdown complete: grace_used=${sd_waited}s killed_after_grace=$sd_killed"
  exit "$sd_code"
}

# ---- 核心服务启动（输出进 /app/logs，纳入 CORE_PIDS）----
start_service() {
  name="$1"
  logfile="$2"
  shift 2
  echo "[fusionsearch] starting $name"
  "$@" >>"/app/logs/$logfile.log" 2>>"/app/logs/$logfile.err.log" &
  pid="$!"
  CORE_PIDS="$CORE_PIDS $pid"
  echo "[fusionsearch] $name pid=$pid"
}
# <<< fusionsearch-runtime-lib <<<

run_preflight

# 给 admin 静态资源引用打版本号(index.html 里的 BUILD_VER 占位 → 启动时间戳)，防浏览器缓存旧 js/css。
# 每次 rebuild 会重新 COPY 带 BUILD_VER 的 index.html，这里换成新版本号 → 浏览器普通刷新即拿新资源。
ASSET_VER="$(date +%s 2>/dev/null || echo 1)"
sed -i "s/BUILD_VER/${ASSET_VER}/g" /app/public/admin/index.html 2>/dev/null || true

trap 'shutdown 143' INT TERM

# 修补 SearXNG settings（始终执行，与是否配代理无关）：
#  ① server.method=GET —— 网页端搜索改走 URL query 提交。根因：node 反代 /search 的 POST
#     表单 body 没透传到内部 SearXNG，网页端每次搜索都空跑返回首页("输入没反应")；
#     GET 让 q 进 URL query 绕开(实测 GET/querystring 路径正常)。只改网页表单默认方法，
#     不影响 MCP libre 路(直连 8080 的 POST 照收)。
#  ② 代理策略(per-engine 精细优先)：配了 SEARXNG_ENGINE_PROXY_URL → 全局直连(mwmbl/wikipedia/
#     bing 不吃 IP、直连消掉代理抖动的偶发0)，只给"挑 IP"引擎(mojeek/qwant/yep/presearch)挂干净
#     出口轮询(mojeek 靠干净 IP 绕黑名单)；否则配了 SEARXNG_PROXY_URL 走全局代理(旧行为)；都没配全直连。
#  ③ 引擎换血(SEARXNG_ENGINE_TUNING != off 时)：镜像默认关掉了 mojeek/qwant/mwmbl/yep/
#     presearch/bing 这些对机房 IP 友好的通用引擎，而开着的主力(google/ddg/startpage)恰恰
#     对机房 IP 最凶、一直被封。这里纯增启那几个友好引擎(只增不减、不动现有引擎)，增加稳定
#     结果源。出问题设 HF 变量 SEARXNG_ENGINE_TUNING=off + 重启即回退(不必 rebuild)。
# 失败(路径/yaml 异常)只告警不阻断启动，SearXNG 退回镜像默认(不会比现在更糟)。
echo "[fusionsearch] patching searxng settings (method=GET; proxies if set; engine tuning)"
SEARXNG_SETTINGS_FILE="${__SEARXNG_SETTINGS_PATH:-/etc/searxng/settings.yml}" \
SEARXNG_PROXY_URL="${SEARXNG_PROXY_URL:-}" \
SEARXNG_ENGINE_PROXY_URL="${SEARXNG_ENGINE_PROXY_URL:-}" \
SEARXNG_ENGINE_TUNING="${SEARXNG_ENGINE_TUNING:-on}" \
  /usr/local/searxng/.venv/bin/python3 - <<'PYEOF' || echo "[fusionsearch] WARN: searxng settings patch failed; using image defaults"
import os, sys, yaml
path = os.environ.get('SEARXNG_SETTINGS_FILE', '/etc/searxng/settings.yml')
try:
    with open(path) as f:
        cfg = yaml.safe_load(f) or {}
except FileNotFoundError:
    print('[fusionsearch] settings file not found: %s (skip patch)' % path)
    sys.exit(0)

# ① 网页端搜索表单走 GET(q 进 URL query)，绕开反代不透传 POST body 的问题。
#    注意：SearXNG 的搜索方法配置键是 server.method(默认 POST)，不是 search.method。
cfg.setdefault('server', {})['method'] = 'GET'

# ② 代理策略(per-engine 精细优先)：见顶部注释②
engine_proxies = [u.strip() for u in os.environ.get('SEARXNG_ENGINE_PROXY_URL', '').split(',') if u.strip()]
global_proxies = [u.strip() for u in os.environ.get('SEARXNG_PROXY_URL', '').split(',') if u.strip()]
if engine_proxies:
    picky = ['mojeek', 'qwant', 'yep', 'presearch']
    _engs = cfg.setdefault('engines', [])
    if not isinstance(_engs, list):
        _engs = []
        cfg['engines'] = _engs
    _by = {e.get('name'): e for e in _engs if isinstance(e, dict) and e.get('name')}
    for nm in picky:
        e = _by.get(nm)
        if e is None:
            e = {'name': nm}
            _engs.append(e)
            _by[nm] = e
        e['proxies'] = {'all://': engine_proxies}
        e['disabled'] = False
    proxy_mode = 'per-engine(%d exits)' % len(engine_proxies)
elif global_proxies:
    out = cfg.setdefault('outgoing', {})
    out['proxies'] = {'all://': global_proxies}
    out['request_timeout'] = 10.0
    out['max_request_timeout'] = 20.0
    proxy_mode = 'global(%d)' % len(global_proxies)
else:
    proxy_mode = 'direct'

# ③ 引擎换血：增启对机房 IP 友好、但镜像默认禁用的通用引擎(纯增不减，好回退)。
#    这些引擎名取自线上 /config 实测(SearXNG 内置)，用 disabled=False override 默认。
tuned = []
if os.environ.get('SEARXNG_ENGINE_TUNING', 'on').strip().lower() != 'off':
    tuned = ['mojeek', 'qwant', 'mwmbl', 'yep', 'presearch', 'bing']
    engines = cfg.get('engines')
    if not isinstance(engines, list):
        engines = []
        cfg['engines'] = engines
    by_name = {e.get('name'): e for e in engines if isinstance(e, dict) and e.get('name')}
    for nm in tuned:
        if nm in by_name:
            by_name[nm]['disabled'] = False
        else:
            engines.append({'name': nm, 'disabled': False})

with open(path, 'w') as f:
    yaml.dump(cfg, f, default_flow_style=False, allow_unicode=True)
print('[fusionsearch] searxng settings patched: method=GET, proxy_mode=%s, engines_enabled=%s' % (proxy_mode, tuned))
PYEOF

start_service "libresearch" "libresearch" sh -c 'cd /usr/local/searxng && /usr/local/searxng/entrypoint.sh'
start_service "search2api" "search2api" /opt/search2api-venv/bin/uvicorn main:app --app-dir /app/services/search2api --host 127.0.0.1 --port 8000

# perplexity(第6源，可选)：token 配置(账号 cookie)从 HF Secret PERPLEXITY_TOKEN_CONFIG 写成文件，
# 起 OpenAI 兼容服务(:8001，避开 search2api 的 8000)，并把内部端点导出给下面的 node fusion。
# 未配 PERPLEXITY_TOKEN_CONFIG 则整段跳过，不影响其它五源。
if [ -n "${PERPLEXITY_TOKEN_CONFIG:-}" ]; then
  # 写 token 池配置(inject_heartbeat.py 可选注入 heart_beat 保活,默认关);py 失败则原样落盘兜底。
  PPLX_TOKEN_POOL_OUT=/app/services/perplexity/token_pool_config.json \
    /opt/pplx-venv/bin/python /app/services/perplexity/inject_heartbeat.py \
    || printf '%s' "$PERPLEXITY_TOKEN_CONFIG" > /app/services/perplexity/token_pool_config.json
  # 热更内部 admin token(node 的 sync-token 端点热更 Python 池要用同值;node/python 同为子进程共享此 env)。
  # 没配就每次启动随机生成(node/python 继承同一 export 值、互认)，不再把固定口令写进公开库。
  _pplx_rand() { head -c 18 /dev/urandom 2>/dev/null | base64 2>/dev/null | tr -dc 'A-Za-z0-9' | cut -c1-24; }
  export PPLX_ADMIN_TOKEN="${PPLX_ADMIN_TOKEN:-pplx-adm-$(_pplx_rand)}"
  export PERPLEXITY_MCP_TOKEN="${PERPLEXITY_MCP_TOKEN:-pplx-key-$(_pplx_rand)}"
  export PERPLEXITY_API_URL="${PERPLEXITY_API_URL:-http://127.0.0.1:8001/v1}"
  export PERPLEXITY_API_KEY="${PERPLEXITY_API_KEY:-$PERPLEXITY_MCP_TOKEN}"

  # perplexity 是**可选**第6源：独立 supervisor（显式捕退出码 + 有界退避），
  # **绝不加入 CORE_PIDS**——它挂了自己拉起、更不会触发核心容器 shutdown(不拖垮其它源)。
  start_perplexity_server() {
    echo "[fusionsearch] (perplexity) starting perplexity.server on 127.0.0.1:8001"
    cd /app/services/perplexity || return 1
    MCP_TOKEN="$PERPLEXITY_MCP_TOKEN" \
    SOCKS_PROXY="${PERPLEXITY_SOCKS_PROXY:-${SOCKS_PROXY:-}}" \
      /opt/pplx-venv/bin/python -m perplexity.server --host 127.0.0.1 --port 8001
  }
  supervise perplexity "${PPLX_RESTART_BASE_DELAY:-20}" "${PPLX_RESTART_MAX_DELAY:-300}" start_perplexity_server &
  SUPERVISOR_PIDS="$SUPERVISOR_PIDS $!"
  echo "[fusionsearch] perplexity(第6源) supervisor 已拉起(独立于核心, 挂了不拖垮)"

  if [ "${PERPLEXITY_KEEPALIVE:-true}" = "true" ]; then
    # 保活是周期任务：内部循环自己吞掉单次失败（显式捕获），外层 supervisor 只管
    # “循环本身意外死掉”的兜底重启；退出时整棵子树都会被 TERM/KILL。
    run_pplx_keepalive_loop() {
      sleep "${PERPLEXITY_KEEPALIVE_INITIAL_DELAY_SECONDS:-150}"
      while :; do
        kp_status=0
        /opt/pplx-venv/bin/python /app/services/perplexity/keepalive_curlcffi.py 2>&1 || kp_status="$?"
        if [ "$kp_status" -ne 0 ]; then
          echo "[fusionsearch] (perplexity-keepalive) one-shot keepalive exited status=$kp_status (ignored; non-critical)"
        fi
        if [ -n "${SUPERVISOR_STOPPING:-}" ]; then
          return 0
        fi
        sleep $(( ${PERPLEXITY_KEEPALIVE_HOURS:-6} * 3600 ))
      done
    }
    supervise perplexity-keepalive "${PPLX_KEEPALIVE_RESTART_BASE_DELAY:-60}" "${PPLX_KEEPALIVE_RESTART_MAX_DELAY:-1800}" run_pplx_keepalive_loop &
    SUPERVISOR_PIDS="$SUPERVISOR_PIDS $!"
    echo "[fusionsearch] perplexity 保活(curl_cffi) supervisor 已拉起, 间隔 ${PERPLEXITY_KEEPALIVE_HOURS:-6}h"
  fi
else
  echo "[fusionsearch] PERPLEXITY_TOKEN_CONFIG 未设，跳过 perplexity(第6源)"
fi

# ---- clawemail 邮箱服务(可选，MOUNT_MAIL=on 时启用) ----
# 合并部署时与 fusion 同容器：clawemail fastify 监听内部 :3100，由 fusion node(app.js)
# 反代 /clawemail/* 过来(strip 前缀)。独立 supervisor、绝不进 CORE_PIDS——邮箱挂了自己
# 拉起、不拖垮核心搜索；搜索挂了也不影响邮箱。数据靠 clawemail 自身的 Supabase 持久化(不变)。
# env 隔离：clawemail 继承 Space 全局 SUPABASE_SERVICE_KEY(=邮箱自己的 clawemail_backup key，
# 改名不动它)，这里只命令级覆盖 PORT+DATABASE_PATH；fusion 主进程另用 FUSION_SUPABASE_SERVICE_KEY
# 覆盖成 fusionsearch_backup key(见文件末 fusion 启动段)。clawemail 其它配置(CLAW_*/CF_*/AI_*/
# SUPABASE_URL/ADMIN_PASSWORD)从 Space 全局 env 直接读。邮箱侧 secret 一个不碰。
# 启动前 preflight 已保证 MOUNT_MAIL 开启时 ADMIN_PASSWORD 非空（见 run_preflight）。
if is_truthy "${MOUNT_MAIL:-}"; then
  start_mail_service() {
    echo "[fusionsearch] (clawemail) starting mail service on 0.0.0.0:${MAIL_PORT:-3100}"
    cd /app/mail || return 1
    env PORT="${MAIL_PORT:-3100}" \
        DATABASE_PATH="${CLAW_DATABASE_PATH:-/app/mail/data/app.db}" \
        node dist/server/index.js
  }
  supervise clawemail "${MAIL_RESTART_BASE_DELAY:-10}" "${MAIL_RESTART_MAX_DELAY:-300}" start_mail_service &
  SUPERVISOR_PIDS="$SUPERVISOR_PIDS $!"
  echo "[fusionsearch] clawemail(邮箱) supervisor 已拉起(独立于搜索，挂了不拖垮)"
else
  echo "[fusionsearch] MOUNT_MAIL 未开，跳过 clawemail 邮箱服务(fusion 独立模式)"
fi

# ---- iCloud HME 引擎(可选，MOUNT_ICLOUD=on 时启用) ----
# ClawEmail 面板的 iCloud 隐藏邮箱源：Go 单二进制，默认监听内部 127.0.0.1:${ICLOUD_PORT}
# （ICLOUD_BIND_HOST 可改；拆容器部署按需绑容器网卡），clawemail 服务器
# (provider endpoint 由管理员配置)直连调用，不经 fusion 反代、不对外暴露。
# 独立 supervisor、绝不进 CORE_PIDS——引擎挂了自己拉起，不拖垮搜索/邮箱。
# env 全从 Space 全局继承：GATE_PASSWORD(引擎 Basic Auth 门,用户名 claw) +
# APPLE_ID_PASSWORD(自动登录兜底,引擎启动后自清) + SUPABASE_URL/SUPABASE_SERVICE_KEY
# (accounts.json 冷启动恢复+防抖推送,回落 ICLOUD_SUPABASE_* 可覆盖)。
# 数据目录 /app/icloud-hme/data 易失——冷启动时引擎自动从 Supabase 恢复账号(含 cookie/
# trust_token)，会话活着只保活刷新(机房 IP 上 trust token 免码常被风控拒,引擎已内置
# 先验会话再登录,不会 OTP 推送轰炸)。纯协议实现,零浏览器二进制。
# 启动前 preflight 已保证 MOUNT_ICLOUD 开启时 GATE_PASSWORD 非空。
if is_truthy "${MOUNT_ICLOUD:-}"; then
  start_icloud_engine() {
    echo "[fusionsearch] (icloud-hme) starting engine on ${ICLOUD_BIND_HOST}:${ICLOUD_PORT}"
    /app/icloud-hme/icloud-hme \
      -addr "${ICLOUD_BIND_HOST}:${ICLOUD_PORT}" \
      -data "${ICLOUD_DATA_DIR}"
  }
  supervise icloud-hme "${ICLOUD_RESTART_BASE_DELAY:-10}" "${ICLOUD_RESTART_MAX_DELAY:-300}" start_icloud_engine &
  SUPERVISOR_PIDS="$SUPERVISOR_PIDS $!"
  echo "[fusionsearch] icloud-hme(引擎) supervisor 已拉起(独立于搜索/邮箱)"
else
  echo "[fusionsearch] MOUNT_ICLOUD 未开，跳过 iCloud HME 引擎"
fi

# ---- CloudSpace 订阅栈(可选，MOUNT_SUBSTORE=on 时启用) ----
# 合并部署时与 fusion 同容器：cloudspace 自带网关(access-proxy)监听内部 :7861，由 fusion
# node(app.js)反代 /cloudspace/* 过来(保留 /cloudspace 前缀，网关按 CLOUDSPACE_MOUNT_PREFIX=/cloudspace
# 感知,自行把前端 API/重定向/锁屏路径挂到 /cloudspace 下)。直接调用 cloudspace 自己的 supervisor
# (/opt/app/start.sh)，让它管好自己那套进程(网关 + Cumulus 底核 + Cirrus 内核/http-meta +
# Stratus 脚本道)。独立 supervisor、绝不进 CORE_PIDS——订阅栈挂了自己拉起、不拖垮核心搜索；
# 搜索挂了也不影响订阅栈。
#
# 端口隔离(全部避开 claw 已占的 3000/3100/8080/8000/8001)：
#   PORT/ACCESS_LOCK_PORT=7861(网关对内) · CLOUDSPACE_UPSTREAM_PORT=3200(core) ·
#   Cirrus/http-meta 9876 · Stratus 9100/9101(均 cloudspace 默认，claw 空闲)。
# ⚠ 必须显式覆盖 PORT——否则 cloudspace start.sh 会继承 claw 的 PORT(对外口)导致撞口。
#
# 品牌隐藏 4 层全程保住：①构建期洗白已烘进镜像；②运行期日志过滤——cloudspace start.sh 顶部
# 会自动用 FIFO 把本 subshell 及其所有子引擎的 stdout/stderr 接进 cloudspace-log-filter.js
# (品牌洗白 + 订阅URL/IP 脱敏)再进容器日志；③网关注入(access-proxy branding/bootstrap)随进程
# 生效；④代号体系(Cumulus/Cirrus/Nebula/Stratus)不还原。下面把 ②③相关开关钉成 on 作保底。
if is_truthy "${MOUNT_SUBSTORE:-}"; then
  # restore 开关是**与 cloudspace/start.sh 同一表达式**的有效值：
  #   显式 SUPABASE_RESTORE_ON_START 优先；未设则回落到 SUPABASE_BACKUP_ENABLED（默认 false）。
  # 这样“没显式请求恢复 = 不恢复”，不会拿历史默认 true 去卡离线/无 Supabase 的 fixture；
  # 而显式 SUPABASE_RESTORE_ON_START=true 时**独立于备份开关**照样恢复。
  export SUPABASE_RESTORE_ON_START="${SUPABASE_RESTORE_ON_START:-${SUPABASE_BACKUP_ENABLED:-false}}"
  # 与 app 侧共享的固定状态文件路径（见文件顶部 export）。
  export CLOUDSPACE_RESTORE_STATUS_FILE="${CLOUDSPACE_RESTORE_STATUS_FILE:-/opt/app/data/restore-status.json}"

  # 漏配诊断：cloudspace 子壳会继承全局 env，但读的是 SUPABASE_SERVICE_ROLE_KEY(非全局
  # 邮箱那把 SUPABASE_SERVICE_KEY)。缺它则 supabase_backup_enabled() 条件不满足、备份
  # 静默 no-op、订阅数据不落盘。这里在启动前显式 warn，便于上线时立刻发现漏配(见顶部说明)。
  if env_is_empty SUPABASE_SERVICE_ROLE_KEY; then
    echo "[fusionsearch] WARN: MOUNT_SUBSTORE=on 但 SUPABASE_SERVICE_ROLE_KEY 为空 —— cloudspace Supabase 备份不会启用(数据不落盘/不可恢复)。请在 Space 全局配 SUPABASE_BACKUP_ENABLED=true + SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY + SUPABASE_STORAGE_BUCKET(另 SUPABASE_STORAGE_OBJECT / SUPABASE_DAILY_BACKUP_PREFIX 做路径隔离)。" >&2
  fi
  echo "[fusionsearch] cloudspace restore toggle: SUPABASE_RESTORE_ON_START=${SUPABASE_RESTORE_ON_START} (explicit value or fallback to SUPABASE_BACKUP_ENABLED)"

  start_cloudspace_stack() {
    echo "[fusionsearch] (cloudspace) starting subscription stack (gateway :${SUBSTORE_GATEWAY_PORT:-7861}, mount ${SUBSTORE_MOUNT_PREFIX:-/cloudspace})"
    cd /opt/app || return 1
    env PORT="${SUBSTORE_GATEWAY_PORT:-7861}" \
           ACCESS_LOCK_PORT="${SUBSTORE_GATEWAY_PORT:-7861}" \
           CLOUDSPACE_UPSTREAM_PORT="${SUBSTORE_CORE_PORT:-3200}" \
           CLOUDSPACE_MOUNT_PREFIX="${SUBSTORE_MOUNT_PREFIX:-/cloudspace}" \
           CLOUDSPACE_COVER_ENABLED="${SUBSTORE_COVER_ENABLED:-false}" \
           CLOUDSPACE_PRODUCT_NAME="${CLOUDSPACE_PRODUCT_NAME:-CloudSpace}" \
           SUB_STORE_X_POWERED_BY="${SUB_STORE_X_POWERED_BY:-CloudSpace}" \
           CLOUDSPACE_LOG_FILTER_ENABLED="${CLOUDSPACE_LOG_FILTER_ENABLED:-true}" \
           CLOUDSPACE_LOG_FILTER_BRAND="${CLOUDSPACE_LOG_FILTER_BRAND:-true}" \
           CLOUDSPACE_LOG_FILTER_REDACT="${CLOUDSPACE_LOG_FILTER_REDACT:-true}" \
           CLOUDSPACE_LOG_FILTER_SCRUB_CLIENTS="${CLOUDSPACE_LOG_FILTER_SCRUB_CLIENTS:-true}" \
           sh /opt/app/start.sh
  }
  supervise cloudspace "${CLOUDSPACE_RESTART_BASE_DELAY:-15}" "${CLOUDSPACE_RESTART_MAX_DELAY:-300}" start_cloudspace_stack &
  SUPERVISOR_PIDS="$SUPERVISOR_PIDS $!"
  echo "[fusionsearch] cloudspace(订阅栈) supervisor 已拉起(独立于搜索/邮箱，挂了不拖垮)"
else
  echo "[fusionsearch] MOUNT_SUBSTORE 未开，跳过 cloudspace 订阅栈(fusion 独立模式)"
fi

# fusion 主进程：Supabase 用自己的 key(fusionsearch_backup)。合并部署时 Space 全局
# SUPABASE_SERVICE_KEY 归邮箱(clawemail key)，fusion 必须用 FUSION_SUPABASE_SERVICE_KEY 命令级
# 覆盖成自己的；仅在有值时注入(空值别覆盖，否则静默关掉 fusion 持久化)。独立部署没设 FUSION_ 则
# 继承全局(那时全局本就是 fusion 自己的 key)——同一脚本兼容独立/合并两种部署。
# AI 配置**不是**启动硬依赖：DB app_settings.ai.* 优先、AI_* env 回退，未配只影响气泡功能，
# 不参与 preflight，也不得因为“没配 AI”拒绝启动（跨评审 F5）。
if [ -n "${FUSION_SUPABASE_SERVICE_KEY:-}" ]; then
  start_service "fusionsearch" "fusionsearch" env SUPABASE_SERVICE_KEY="$FUSION_SUPABASE_SERVICE_KEY" node /app/src/server.js
else
  start_service "fusionsearch" "fusionsearch" node /app/src/server.js
fi

# ---- 核心守望：核心一退出就“明确不 ready” → 有序关停容器 ----
# 规则写死：核心不做原地重启（避免半初始化状态继续对外）；可选服务由各自的 supervisor
# 负责退避重启，绝不由这里连带关停。
while :; do
  for pid in $CORE_PIDS; do
    if ! pid_alive "$pid"; then
      status=0
      wait "$pid" || status="$?"
      echo "[fusionsearch] FATAL: core service pid=$pid exited status=$status -> shutting the container down (core services are not restarted in place; a core exit is an explicit not-ready signal)" >&2
      shutdown "$status"
    fi
  done
  # supervisor 自身意外消失（正常关停时 SUPERVISOR_STOPPING 非空）只报一次，不重启它，
  # 避免“supervisor 死→重建 supervisor”式振荡把日志刷爆。
  for spid in $SUPERVISOR_PIDS; do
    if [ -n "$spid" ] && ! pid_alive "$spid"; then
      case " $REPORTED_DEAD_SUPERVISORS " in
        *" $spid "*)
          :
          ;;
        *)
          REPORTED_DEAD_SUPERVISORS="$REPORTED_DEAD_SUPERVISORS $spid"
          echo "[fusionsearch] ERROR: supervisor pid=$spid disappeared unexpectedly -> that optional service is no longer supervised (degraded); other services keep running" >&2
          ;;
      esac
    fi
  done
  sleep 2
done
