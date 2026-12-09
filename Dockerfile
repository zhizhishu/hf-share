# syntax=docker/dockerfile:1

# ============================================================================
# hf-share（alphaeee/claw）四合一 all-in-one 镜像（Monorepo 单仓直构）
# ----------------------------------------------------------------------------
# Build context = 本仓根（zhizhishu/hf-share）：
#   components/fusionsearch-mcp/   聚合搜索 / MCP / Admin UI / 总启动脚本
#   components/clawemail/          邮箱面板与 /clawemail/ext/*
#   components/cloudspace/         CloudSpace 订阅栈脚本 / 网关 / 登录封面
#   public/entry/                  海洋三合一根封面
#
# 外部唯一拉取的私有仓：zhizhishu/icloud-hme（由 repos.lock 锁 ICLOUD_HME_SHA，
# 经 BuildKit secret id=icloud_hme_pat 挂载拉取并 git archive 导出纯净源码树，
# PAT 不进 build-arg/镜像层/provenance，.git 绝不进入构建产物）。
#
# 统一运行时：node 22（glibc/bookworm）+ libregroup/libresearch:latest（Void Linux glibc）。
# ============================================================================
# 外部依赖锁定纪律（方案 §4.1–4.3；锁文件 = 仓根 images.lock.json）
#   ① 本文件所有基础镜像 / GitHub release 资产 / 非 npm 上游源码都在 images.lock.json 登记，
#      本文件的 ARG 默认值必须与 lock 的 ref 逐字一致 —— lock-check 阶段机械校验，
#      不一致即构建失败（锁漂移表现为“构建红”，而不是“看起来没变但内容飘了”）。
#   ② 现状边界（不夸大）：只有私库源码被 40hex SHA 完整锁定（repos.lock 的 ICLOUD_HME_SHA）。
#      其余上游在本次离线运行中没有取到 digest / sha256 / commit，lock 里一律
#      pinState=pending_pin_on_debero；本文件不写任何未实测哈希，也不宣称“不可变”。
#   ③ 显式 pin 通路：传 --build-arg <X>_IMAGE=repo@sha256:… / <X>_VERSION=v… /
#      <X>_SHA256=… / <X>_COMMIT=40hex 即启用强校验（下载 sha256 不匹配、或 fetch 回来的
#      commit 与传入值不等都会让构建失败）；不传则日志打印 UNPINNED 并继续构建，
#      从而保持现有 CI（不传任何参数）仍可构建。
#   ④ 分层纪律：manifest（package.json + package-lock.json）先于源码 COPY —— lock 不变时
#      依赖层命中缓存，源码改动只重建源码之后的层（缓存命中的粒度：仅依赖层）。
#   ⑤ 本文件不导出任何 cache-to（缓存导出策略属 .github/workflows/docker-image.yml，不在本文件）。
# ============================================================================

# ---- 外部镜像入口（默认值必须与 images.lock.json 的 images[].ref 逐字一致）----
# 已按 images.lock.json 的实测 digest pin（index digest，2026-12-08 run-v3/digests registry 回读）。
ARG LIBRESEARCH_IMAGE=libregroup/libresearch:latest@sha256:2aec5d48571f6d9adf2b7b18b2c0157e2d67997649546023e106abd5ecb98d08
ARG NODE_RUNTIME_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG NODE_ICLOUD_IMAGE=node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
ARG GOLANG_BUILD_IMAGE=golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab
ARG NODE_CLOUD_IMAGE=node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293

# ============================================================================
# lock-check：把“想要什么版本”的声明（images.lock.json + repos.lock）与校验放在最早的层。
# 这里只做离线可做的事：schema/pinState 诚实性、Dockerfile ARG 默认值与 lock 逐字一致、
# repos.lock 仍是“只有 ICLOUD_HME_SHA 的 40hex”契约。它不联网、不声称 digest 正确
# （digest 只能由 registry 回读，见 images.lock.json 的 verification 段）。
# 产物 images.lock.sha256 会进最终镜像 /app/build-meta/，作为“这次构建用哪把锁”的指纹。
# ============================================================================
FROM ${NODE_RUNTIME_IMAGE} AS lock-check
WORKDIR /locked
COPY images.lock.json repos.lock Dockerfile ./
RUN set -eu; \
    node -e 'const fs = require("fs"); \
const lock = JSON.parse(fs.readFileSync("images.lock.json", "utf8")); \
const df = fs.readFileSync("Dockerfile", "utf8"); \
const reposLock = fs.readFileSync("repos.lock", "utf8"); \
const errors = []; \
const fail = (m) => errors.push(m); \
const HEX40 = /^[0-9a-fA-F]{40}$/; \
const SHA256 = /^[0-9a-f]{64}$/; \
const PIN_STATES = ["pinned", "pending_pin_on_debero"]; \
const DIGEST = /^sha256:[0-9a-f]{64}$/; \
const isSet = (v) => v !== null && v !== undefined; \
const LF = String.fromCharCode(10); \
const CR = String.fromCharCode(13); \
const ARG_DECLS = new Map(); \
for (const line of df.split(LF)) { const t = line.endsWith(CR) ? line.slice(0, -1) : line; if (t.indexOf("ARG ") !== 0) continue; const body = t.slice(4).trim(); const eq = body.indexOf("="); const name = (eq < 0 ? body : body.slice(0, eq)).trim(); if (!ARG_DECLS.has(name)) ARG_DECLS.set(name, []); ARG_DECLS.get(name).push(eq < 0 ? null : body.slice(eq + 1)); } \
const hasArg = (n) => ARG_DECLS.has(n); \
const argDefaultIs = (n, v) => ARG_DECLS.has(n) && ARG_DECLS.get(n).indexOf(v) >= 0; \
const argHasNoDefault = (n) => ARG_DECLS.has(n) && ARG_DECLS.get(n).indexOf(null) >= 0; \
const argEmptyOnly = (n) => ARG_DECLS.has(n) && ARG_DECLS.get(n).every((x) => x === null || x === ""); \
const checkPin = (label, state, anchor) => { if (PIN_STATES.indexOf(state) < 0) { fail(label + ": unknown pinState " + state); return; } if (isSet(anchor) && state !== "pinned") fail(label + ": anchor present but pinState=" + state + " (must be pinned)"); if (!isSet(anchor) && state === "pinned") fail(label + ": pinState=pinned without digest/sha256/commit anchor"); }; \
if (lock.schemaVersion !== 1) fail("schemaVersion must be 1"); \
if (!Array.isArray(lock.images) || lock.images.length === 0) fail("images[] must be a non-empty array"); \
if (!Array.isArray(lock.sources) || lock.sources.length === 0) fail("sources[] must be a non-empty array"); \
for (const img of lock.images || []) { const label = "images[" + img.name + "]"; if (!img.name || !img.ref || !img.source) fail(label + ": name/ref/source required"); if (!img.buildArg) { fail(label + ": buildArg required (FROM source must be build-arg overridable)"); continue; } if (!hasArg(img.buildArg)) fail(label + ": Dockerfile has no ARG " + img.buildArg); else if (!argDefaultIs(img.buildArg, img.ref)) fail(label + ": Dockerfile ARG " + img.buildArg + " default must equal lock ref " + img.ref); if (isSet(img.digest)) { if (!DIGEST.test(img.digest)) fail(label + ": digest must be sha256:<64 lowercase hex>"); else if (!img.ref.endsWith("@" + img.digest)) fail(label + ": ref must end with @" + img.digest + " so the pinned digest IS the FROM default"); } checkPin(label, img.pinState, img.digest); } \
if (!lock.buildFrontend || !lock.buildFrontend.ref) { fail("buildFrontend.ref required"); } else if (df.indexOf("# syntax=" + lock.buildFrontend.ref) !== 0) { fail("Dockerfile first line must be # syntax=" + lock.buildFrontend.ref); } else { if (isSet(lock.buildFrontend.digest) && (!DIGEST.test(lock.buildFrontend.digest) || !lock.buildFrontend.ref.endsWith("@" + lock.buildFrontend.digest))) fail("buildFrontend: digest must be sha256:<64 lowercase hex> and must be the ref suffix"); checkPin("buildFrontend", lock.buildFrontend.pinState, lock.buildFrontend.digest); } \
for (const src of lock.sources || []) { const label = "sources[" + src.name + "]"; const pinArgs = src.pinArgs || []; \
  if (!src.name || !src.repo || !src.kind) fail(label + ": name/repo/kind required"); \
  if (df.indexOf(src.repo) < 0) fail(label + ": upstream " + src.repo + " not referenced by Dockerfile (lock/impl drift)"); \
  if (!Array.isArray(src.pinArgs) || pinArgs.length === 0) fail(label + ": pinArgs[] required"); \
  for (const a of pinArgs) { if (!a.name) { fail(label + ": pinArgs[].name required"); continue; } if (!hasArg(a.name)) { fail(label + ": Dockerfile has no ARG " + a.name); continue; } if (typeof a.default === "string" && a.default !== "") { if (!argDefaultIs(a.name, a.default)) fail(label + ": Dockerfile ARG " + a.name + " default must be " + a.default); } else if (!argEmptyOnly(a.name)) fail(label + ": Dockerfile ARG " + a.name + " must have an empty or absent default (lock records an empty default)"); } \
  if (isSet(src.sha256) && !SHA256.test(src.sha256)) fail(label + ": sha256 must be 64 lowercase hex"); \
  if (isSet(src.commit) && !HEX40.test(src.commit)) fail(label + ": commit must be 40 hex chars"); \
  const arts = Array.isArray(src.artifacts) ? src.artifacts : []; \
  const artsPinned = arts.length > 0 && arts.every((a) => isSet(a.sha256)); \
  const anchor = isSet(src.commit) ? "commit:" + src.commit : (isSet(src.sha256) ? "sha256:" + src.sha256 : (artsPinned ? "artifacts" : null)); \
  checkPin(label, src.pinState, anchor); \
  for (const art of arts) { const alabel = label + " artifact[" + art.path + "]"; if (isSet(art.sha256) && !SHA256.test(art.sha256)) fail(alabel + ": sha256 must be 64 lowercase hex"); if (art.sha256Arg && !hasArg(art.sha256Arg)) fail(alabel + ": Dockerfile has no ARG " + art.sha256Arg); } \
  if (src.pinState === "pinned") { if (isSet(src.commit)) { const cs = pinArgs.filter((p) => p.supplies === "commit"); if (cs.length === 0) fail(label + ": pinned by commit but no pinArgs[] with supplies=commit"); for (const p of cs) if (!argDefaultIs(p.name, src.commit)) fail(label + ": pinned commit must BE the Dockerfile default of ARG " + p.name + " (zero-arg build must stay pinned)"); } if (isSet(src.sha256)) { const ss = pinArgs.filter((p) => p.supplies === "sha256"); if (ss.length === 0) fail(label + ": pinned by sha256 but no pinArgs[] with supplies=sha256"); for (const p of ss) if (!argDefaultIs(p.name, src.sha256)) fail(label + ": pinned sha256 must BE the Dockerfile default of ARG " + p.name + " (zero-arg build must stay pinned)"); } if (!isSet(src.commit) && !isSet(src.sha256) && artsPinned) { for (const art of arts) { if (!art.sha256Arg) fail(label + ": artifact " + art.path + " pinned without sha256Arg"); else if (!argDefaultIs(art.sha256Arg, art.sha256)) fail(label + ": pinned artifact " + art.path + " sha256 must BE the Dockerfile default of ARG " + art.sha256Arg); } } } \
} \
const rk = reposLock.split(LF).map((l) => (l.endsWith(CR) ? l.slice(0, -1) : l).trim()).filter((l) => l !== "" && l.charAt(0) !== "#"); \
if (rk.length !== 1) { fail("repos.lock must hold exactly one KEY=<40hex> line, found " + rk.length); } else { const m = /^([A-Z0-9_]+)=([0-9a-f]{40})$/.exec(rk[0]); if (!m) fail("repos.lock line must be KEY=<40hex>, got: " + rk[0]); else if (m[1] !== "ICLOUD_HME_SHA") fail("repos.lock must only carry ICLOUD_HME_SHA, got " + m[1]); } \
if (!argHasNoDefault("ICLOUD_HME_SHA")) fail("Dockerfile must keep ARG ICLOUD_HME_SHA without a default (private SHA only comes from the caller)"); \
if (!lock.reposLock || JSON.stringify(lock.reposLock.keys) !== JSON.stringify(["ICLOUD_HME_SHA"])) fail("lock.reposLock.keys must be exactly [ICLOUD_HME_SHA]"); \
if (errors.length > 0) { console.error("[build] lock/Dockerfile consistency check FAILED:"); for (const e of errors) console.error("  - " + e); process.exit(1); } \
const allPins = [].concat(lock.images, lock.sources, [lock.buildFrontend]); \
const pending = allPins.filter((x) => x.pinState !== "pinned").length; \
console.log("[build] images.lock.json OK: images=" + lock.images.length + " sources=" + lock.sources.length + " pinned=" + (allPins.length - pending) + " pending=" + pending + " (pending => pending_pin_on_debero, no measured digest/sha256 yet)"); \
console.log("[build] repos.lock OK: ICLOUD_HME_SHA (40hex) is the only key");' ; \
    cd /locked && sha256sum images.lock.json > images.lock.sha256 && cat images.lock.sha256

# ---- node 22 runtime 二进制来源（glibc/bookworm） ----
FROM ${NODE_RUNTIME_IMAGE} AS node-runtime

# 引擎下限来自 components/clawemail/package-lock.json：vite@7.3.2 / @vitejs/plugin-react@5.2.0
# 的 engines = "^20.19.0 || >=22.12.0"。基础镜像是浮动 tag（lock 里 digest 仍 pending），
# 所以这里把下限变成构建期断言：tag 万一漂到不满足 engine 的版本，构建直接失败，而不是
# 等到 `npm run build` 里出现难以归因的 Vite 报错。本断言不替代 digest pin。
RUN node -e 'const v = process.versions.node.split(".").map((x) => parseInt(x, 10)); const ok = (v[0] === 20 && v[1] >= 19) || (v[0] === 22 && v[1] >= 12) || v[0] > 22; if (!ok) { console.error("[build] FATAL node " + process.versions.node + " violates vite@7 engines ^20.19.0 || >=22.12.0 (components/clawemail/package-lock.json)"); process.exit(1); } console.log("[build] node " + process.versions.node + " satisfies vite@7 engines ^20.19.0 || >=22.12.0");'

# public/entry 与全局 node_modules 会进最终镜像：只读 bind 预检，树内不得含 .git。
RUN --mount=type=bind,source=public/entry,target=/run/claw-entry,ro \
    git_entries="$(find /usr/local/lib/node_modules /run/claw-entry -name .git -print -quit)" && test -z "$git_entries"

# ---- clawemail builder：编 better-sqlite3(node22 ABI) + vite build(base=/clawemail) ----
FROM ${NODE_RUNTIME_IMAGE} AS claw-builder
WORKDIR /claw
# ca-certificates 必装：npm ci 走 HTTPS 取包，node:22-bookworm-slim 默认无 CA 证书
# python3/make/g++ 必装：better-sqlite3 无预编译包时要回退源码编译
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# ① 依赖层（先 manifest 后源码）：只 COPY 两个 manifest，lock 不变则下面 npm ci 层命中缓存，
#    源码改动不会让依赖重装。
COPY components/clawemail/package.json components/clawemail/package-lock.json ./
RUN npm ci
# ② 源码层：源码一变只重建本层及其之后的 build/prune（缓存命中的粒度仅到依赖层）。
COPY components/clawemail/ ./
# VITE_API_BASE=/clawemail：静态资源和前端 API/SSE/附件统一走 /clawemail 前缀
RUN VITE_API_BASE=/clawemail npm run build
# ③ 只留生产依赖（含已编译好的 better-sqlite3 原生模块）。dist 已生成，故把 devDependencies
#    （esbuild/tsx/typescript）剪掉不影响运行；Track 2 若把 vite/react 挪到 devDependencies，
#    本阶段顺序仍然成立（先 build 后 prune）。
#    .build-node-abi 记录编译期 NODE_MODULE_VERSION，供最终 Void 基镜像做 ABI 比对。
RUN npm prune --omit=dev \
    && test -f /claw/node_modules/better-sqlite3/build/Release/better_sqlite3.node \
    && node -p 'process.versions.modules' > /claw/.build-node-abi \
    && git_entries="$(find /claw/dist /claw/node_modules -name .git -print -quit)" && test -z "$git_entries"

# ============================================================================
# iCloud HME 引擎（icloud-hme）构建阶段 —— ClawEmail 面板的 iCloud 隐藏邮箱源。
# 纯协议实现(tls-client TLS 指纹,零浏览器二进制,HF 镜像红线合规)。
# ⚠️ 私库 zhizhishu/icloud-hme：读权限走 BuildKit secret（id=icloud_hme_pat, required=true），
#    PAT 不作 ARG/build-arg → 不进镜像 config/history/OCI provenance；仅该 RUN 内临时生效。
# 产物 = 单个静态 Go 二进制(前端已 go:embed 内嵌,运行时无 Node 依赖)。
# 版本锚 = repos.lock 的 ICLOUD_HME_SHA（全仓唯一做到 40hex 完整锁定的一处）；
# 它的 go.mod/package-lock 随该 commit 一起被锁，因此该引擎的依赖不需要在 images.lock.json 重复抄写。
# ============================================================================
# ---- icloud-web-builder：引擎管理前端(vite) → internal/webui/dist ----
FROM ${NODE_ICLOUD_IMAGE} AS icloud-web-builder
ARG ICLOUD_HME_SHA
RUN apk add --no-cache git ca-certificates
WORKDIR /src
RUN --mount=type=secret,id=icloud_hme_pat,required=true \
    --mount=type=tmpfs,target=/run/icloud-fetch \
    test "${#ICLOUD_HME_SHA}" -eq 40 && ! printf '%s' "${ICLOUD_HME_SHA}" | LC_ALL=C grep -q '[^0-9a-fA-F]' \
    && test -s /run/secrets/icloud_hme_pat \
    && git init /run/icloud-fetch \
    && GIT_TERMINAL_PROMPT=0 git -C /run/icloud-fetch -c credential.helper= \
         -c credential.helper='!f() { if [ "$1" = get ]; then printf "%s\n" "username=x-access-token" "password=$(cat /run/secrets/icloud_hme_pat)"; fi; }; f' \
         fetch --depth 1 https://github.com/zhizhishu/icloud-hme.git "$ICLOUD_HME_SHA" \
    && test "$(git -C /run/icloud-fetch rev-parse 'FETCH_HEAD^{commit}')" = "$(printf '%s' "$ICLOUD_HME_SHA" | tr 'A-F' 'a-f')" \
    && git -C /run/icloud-fetch archive --format=tar --output=/run/icloud-fetch/source.tar FETCH_HEAD \
    && tar -xf /run/icloud-fetch/source.tar -C /src
WORKDIR /src/web
RUN npm ci && npm run build \
    && git_entries="$(find /src -name .git -print -quit)" && test -z "$git_entries"

# ---- icloud-builder：Go 编译(CGO_ENABLED=0 静态,内嵌前端) ----
FROM ${GOLANG_BUILD_IMAGE} AS icloud-builder
RUN apk add --no-cache git ca-certificates
WORKDIR /build
COPY --from=icloud-web-builder /src/go.mod /src/go.sum ./
RUN go mod download
COPY --from=icloud-web-builder /src/ .
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /out/icloud-hme .

# ============================================================================
# CloudSpace（Sub-Store 订阅栈）构建阶段 —— 源码来自本仓 components/cloudspace/
# 保留品牌隐藏 rebrand 的「构建期洗白」层 + 运行期日志过滤 + 网关注入层。
# ============================================================================
FROM scratch AS cloud-src
COPY components/cloudspace/ /cloudspace/

# ---- Nebula(前端) + Cumulus(底核): 取 release 产物 → rebrand 洗白 → 子路径 re-host ----
# 三个上游资产当前都是 releases/latest（浮动）。显式 pin 通路：
#   --build-arg SUBSTORE_FRONTEND_VERSION=<tag> --build-arg SUBSTORE_FRONTEND_SHA256=<64hex>
#   --build-arg SUBSTORE_CORE_VERSION=<tag>     --build-arg SUBSTORE_CORE_SHA256=<64hex>
#   --build-arg STATIC_CURL_VERSION=<tag>       --build-arg STATIC_CURL_SHA256=<64hex>
# 不传则下载后打印 UNPINNED(pending_pin_on_debero) 并继续；传了 sha256 就必须匹配，否则构建失败。
FROM ${NODE_CLOUD_IMAGE} AS cloud-fetcher
ARG HTTP_META_VERSION=1.1.0
ARG SUBSTORE_FRONTEND_VERSION=
ARG SUBSTORE_FRONTEND_SHA256=
ARG SUBSTORE_CORE_VERSION=
ARG SUBSTORE_CORE_SHA256=
ARG STATIC_CURL_VERSION=
ARG STATIC_CURL_SHA256=
ARG HTTP_META_BUNDLE_SHA256=
ARG HTTP_META_TPL_SHA256=
ARG CLOUDSPACE_MOUNT_SUBPATH=/cloudspace
RUN apk add --no-cache ca-certificates curl unzip
WORKDIR /opt/app
RUN set -eu; \
    check_sha() { if [ -z "$2" ]; then echo "[build] UNPINNED (pending_pin_on_debero) $3: no sha256 supplied"; return 0; fi; case "$2" in *[!0-9a-f]*) echo "[build] FATAL $3 sha256 must be 64 lowercase hex" >&2; return 1 ;; esac; if [ "${#2}" -ne 64 ]; then echo "[build] FATAL $3 sha256 must be 64 hex chars, got ${#2}" >&2; return 1; fi; got="$(sha256sum "$1" | cut -c1-64)"; if [ "$got" != "$2" ]; then echo "[build] FATAL $3 sha256 mismatch got=$got want=$2" >&2; return 1; fi; echo "[build] sha256 OK $3"; }; \
    if [ -n "${SUBSTORE_FRONTEND_VERSION}" ]; then FE_URL="https://github.com/sub-store-org/Sub-Store-Front-End/releases/download/${SUBSTORE_FRONTEND_VERSION}/dist.zip"; else FE_URL="https://github.com/sub-store-org/Sub-Store-Front-End/releases/latest/download/dist.zip"; fi; \
    if [ -n "${SUBSTORE_CORE_VERSION}" ]; then CORE_URL="https://github.com/sub-store-org/Sub-Store/releases/download/${SUBSTORE_CORE_VERSION}/sub-store.bundle.js"; else CORE_URL="https://github.com/sub-store-org/Sub-Store/releases/latest/download/sub-store.bundle.js"; fi; \
    if [ -n "${STATIC_CURL_VERSION}" ]; then CURL_URL="https://github.com/moparisthebest/static-curl/releases/download/${STATIC_CURL_VERSION}/curl-amd64"; else CURL_URL="https://github.com/moparisthebest/static-curl/releases/latest/download/curl-amd64"; fi; \
    echo "[build] sub-store-frontend <- ${FE_URL}"; \
    mkdir -p /opt/app/frontend /opt/app/data; \
    curl -fsSL -o /tmp/cloudspace-frontend.zip "${FE_URL}"; \
    check_sha /tmp/cloudspace-frontend.zip "${SUBSTORE_FRONTEND_SHA256}" sub-store-frontend; \
    unzip -q /tmp/cloudspace-frontend.zip -d /tmp/cloudspace-frontend; \
    if [ -d /tmp/cloudspace-frontend/dist ]; then cp -a /tmp/cloudspace-frontend/dist/. /opt/app/frontend/; else cp -a /tmp/cloudspace-frontend/. /opt/app/frontend/; fi; \
    echo "[build] sub-store-core <- ${CORE_URL}"; \
    curl -fsSL -o /opt/app/cloudspace-core.bundle.js "${CORE_URL}"; \
    check_sha /opt/app/cloudspace-core.bundle.js "${SUBSTORE_CORE_SHA256}" sub-store-core; \
    echo "[build] static-curl <- ${CURL_URL}"; \
    mkdir -p /opt/app/bin; \
    curl -fsSL -o /opt/app/bin/curl "${CURL_URL}"; \
    check_sha /opt/app/bin/curl "${STATIC_CURL_SHA256}" static-curl; \
    chmod +x /opt/app/bin/curl; \
    /opt/app/bin/curl --version | head -1

# 构建期洗白（Cumulus 底核 + Nebula 前端）：见 scripts/rebrand.js。品牌漂移会 FAIL 构建。
COPY --from=cloud-src /cloudspace/scripts/rebrand.js /opt/app/scripts/rebrand.js
RUN node /opt/app/scripts/rebrand.js \
      --core /opt/app/cloudspace-core.bundle.js \
      --frontend /opt/app/frontend

# 子路径 re-host：静态资源路径改写到 ${CLOUDSPACE_MOUNT_SUBPATH}/ 前缀下并停用 PWA SW。
COPY --from=cloud-src /cloudspace/scripts/frontend-subpath.js /opt/app/scripts/frontend-subpath.js
RUN node /opt/app/scripts/frontend-subpath.js --frontend /opt/app/frontend --prefix "${CLOUDSPACE_MOUNT_SUBPATH}"

# http-meta：版本已固定（HTTP_META_VERSION=1.1.0），但没有完整性校验。pin 通路：
#   --build-arg HTTP_META_BUNDLE_SHA256=<64hex> --build-arg HTTP_META_TPL_SHA256=<64hex>
RUN set -eu; \
    check_sha() { if [ -z "$2" ]; then echo "[build] UNPINNED (pending_pin_on_debero) $3: no sha256 supplied"; return 0; fi; case "$2" in *[!0-9a-f]*) echo "[build] FATAL $3 sha256 must be 64 lowercase hex" >&2; return 1 ;; esac; if [ "${#2}" -ne 64 ]; then echo "[build] FATAL $3 sha256 must be 64 hex chars, got ${#2}" >&2; return 1; fi; got="$(sha256sum "$1" | cut -c1-64)"; if [ "$got" != "$2" ]; then echo "[build] FATAL $3 sha256 mismatch got=$got want=$2" >&2; return 1; fi; echo "[build] sha256 OK $3"; }; \
    mkdir -p /opt/app/http-meta/meta; \
    curl -fsSL -o /opt/app/http-meta/http-meta.bundle.js "https://github.com/xream/http-meta/releases/download/${HTTP_META_VERSION}/http-meta.bundle.js"; \
    check_sha /opt/app/http-meta/http-meta.bundle.js "${HTTP_META_BUNDLE_SHA256}" http-meta-bundle; \
    curl -fsSL -o /opt/app/http-meta/meta/tpl.yaml "https://github.com/xream/http-meta/releases/download/${HTTP_META_VERSION}/tpl.yaml"; \
    check_sha /opt/app/http-meta/meta/tpl.yaml "${HTTP_META_TPL_SHA256}" http-meta-tpl; \
    git_entries="$(find /opt/app -name .git -print -quit)"; test -z "$git_entries"

# ---- Cirrus(内核): 从源码重编 rebranded mihomo（静态 CGO_ENABLED=0，可跑 glibc）----
# 版本锚：CIRRUS_UPSTREAM_TAG 是名义固定但可移动的 tag；要不可变请传
#   --build-arg CIRRUS_UPSTREAM_COMMIT=<40hex>
# 传了 commit 就按 commit fetch 并校验 rev-parse 等值（与 icloud-hme 的锁法一致）。
FROM ${GOLANG_BUILD_IMAGE} AS cloud-cirrus-builder
ARG CIRRUS_UPSTREAM_TAG=v1.19.27
ARG CIRRUS_UPSTREAM_COMMIT=
ARG CIRRUS_MODULE=github.com/zhizhishu/cirrus
ARG CIRRUS_VERSION=cirrus-1.19.27
RUN apk add --no-cache git bash grep
WORKDIR /src
RUN set -eu; \
    if [ -n "${CIRRUS_UPSTREAM_COMMIT}" ]; then \
      case "${CIRRUS_UPSTREAM_COMMIT}" in *[!0-9a-fA-F]*) echo "[build] FATAL CIRRUS_UPSTREAM_COMMIT is not hex" >&2; exit 1 ;; esac; \
      if [ "${#CIRRUS_UPSTREAM_COMMIT}" -ne 40 ]; then echo "[build] FATAL CIRRUS_UPSTREAM_COMMIT must be 40 hex chars" >&2; exit 1; fi; \
      git init -q /src; \
      GIT_TERMINAL_PROMPT=0 git -C /src fetch --depth 1 https://github.com/MetaCubeX/mihomo.git "${CIRRUS_UPSTREAM_COMMIT}"; \
      if [ "$(git -C /src rev-parse 'FETCH_HEAD^{commit}')" != "$(printf '%s' "${CIRRUS_UPSTREAM_COMMIT}" | tr 'A-F' 'a-f')" ]; then echo "[build] FATAL mihomo fetch did not resolve to CIRRUS_UPSTREAM_COMMIT" >&2; exit 1; fi; \
      git -C /src -c advice.detachedHead=false checkout -q --detach FETCH_HEAD; \
      echo "[build] mihomo pinned to commit ${CIRRUS_UPSTREAM_COMMIT}"; \
    else \
      GIT_TERMINAL_PROMPT=0 git clone --depth 1 --branch "${CIRRUS_UPSTREAM_TAG}" https://github.com/MetaCubeX/mihomo.git .; \
      echo "[build] UNPINNED (pending_pin_on_debero) mihomo tag ${CIRRUS_UPSTREAM_TAG} is movable; supply CIRRUS_UPSTREAM_COMMIT"; \
    fi
COPY --from=cloud-src /cloudspace/scripts/cirrus-rename.sh /src/scripts/cirrus-rename.sh
RUN bash /src/scripts/cirrus-rename.sh
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 \
    go build -tags with_gvisor -trimpath \
      -ldflags "-X ${CIRRUS_MODULE}/constant.Version=${CIRRUS_VERSION} -X ${CIRRUS_MODULE}/constant.BuildTime=cirrus -s -w -buildid=" \
      -o /out/http-meta . \
 && /out/http-meta -v

# ---- Stratus(Script-Hub): 独立 builder 拉源码 + 装生产依赖 + rebrand 洗白 ----
# 版本锚：SCRIPTHUB_COMMIT 已按 images.lock.json 的实测 40hex pin（git ls-remote refs/heads/main，
# 2026-12-08）；传 SCRIPTHUB_COMMIT 时按 commit fetch 并校验 rev-parse 等值，SCRIPTHUB_REF 仅兜底。
# 注意：pnpm install --no-frozen-lockfile 保持原样（改成 --frozen-lockfile 会改变构建成败，
# 属另一条线的决策）；因此 Script-Hub 的传递依赖集即使锁了 commit 也不完全可复现。
FROM ${NODE_CLOUD_IMAGE} AS cloud-scripthub
ARG SCRIPTHUB_REF=main
ARG SCRIPTHUB_COMMIT=1bc235b31346d553081c3d49457cfeaa5a9e2818
ARG SCRIPTHUB_PNPM_VERSION=9.1.0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN apk add --no-cache git ca-certificates \
    && corepack enable
WORKDIR /opt/app/scripthub
RUN set -eu; \
    if [ -n "${SCRIPTHUB_COMMIT}" ]; then \
      case "${SCRIPTHUB_COMMIT}" in *[!0-9a-fA-F]*) echo "[build] FATAL SCRIPTHUB_COMMIT is not hex" >&2; exit 1 ;; esac; \
      if [ "${#SCRIPTHUB_COMMIT}" -ne 40 ]; then echo "[build] FATAL SCRIPTHUB_COMMIT must be 40 hex chars" >&2; exit 1; fi; \
      git init -q .; \
      GIT_TERMINAL_PROMPT=0 git fetch --depth 1 https://github.com/Script-Hub-Org/Script-Hub.git "${SCRIPTHUB_COMMIT}"; \
      if [ "$(git rev-parse 'FETCH_HEAD^{commit}')" != "$(printf '%s' "${SCRIPTHUB_COMMIT}" | tr 'A-F' 'a-f')" ]; then echo "[build] FATAL Script-Hub fetch did not resolve to SCRIPTHUB_COMMIT" >&2; exit 1; fi; \
      git -c advice.detachedHead=false checkout -q --detach FETCH_HEAD; \
      echo "[build] Script-Hub pinned to commit ${SCRIPTHUB_COMMIT}"; \
    else \
      GIT_TERMINAL_PROMPT=0 git clone --depth 1 --branch "${SCRIPTHUB_REF}" https://github.com/Script-Hub-Org/Script-Hub.git .; \
      echo "[build] UNPINNED (pending_pin_on_debero) Script-Hub branch ${SCRIPTHUB_REF} is movable; supply SCRIPTHUB_COMMIT"; \
    fi
RUN corepack prepare "pnpm@${SCRIPTHUB_PNPM_VERSION}" --activate \
    && pnpm install --prod --no-frozen-lockfile \
    && rm -rf .git
COPY --from=cloud-src /cloudspace/scripts/rebrand.js /tmp/rebrand.js
RUN rm -rf modules assets README.md Dockerfile dockerignore .gitignore \
        .prettierignore .prettierrc.js .nvmrc .vscode preview.js \
        ignored-build-step.js SurgeModuleTool.js SurgeModuleTool_macOS.js scripts \
        pnpm-lock.yaml node_modules/script-hub node_modules/.pnpm/script-hub@file* \
    && node /tmp/rebrand.js --scripthub /opt/app/scripthub \
    && rm -f /tmp/rebrand.js \
    && git_entries="$(find /opt/app/scripthub -name .git -print -quit)" && test -z "$git_entries"

# ---- fusion-src：直接从本仓 components/fusionsearch-mcp/ 取源码 ----
FROM scratch AS fusion-src
COPY components/fusionsearch-mcp/ /fusion/

# ---- 最终 all-in-one：libregroup/libresearch (Void Linux glibc) ----
FROM ${LIBRESEARCH_IMAGE}
ARG LIBRESEARCH_IMAGE

WORKDIR /app

ENV NODE_ENV=production
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1
ENV PATH=/usr/local/bin:$PATH
ENV GRANIAN_PROCESS_NAME=fusionsearch-libre
ENV PORT=3000

# 基础镜像身份：记录本次构建实际使用的 ref；若已 pin 到 digest 则校验格式（digest 是否正确
# 只能由 registry 回读，本层无法证明，故不声称“已校验”）。未 pin 时显式打印 UNPINNED。
RUN set -eu; \
    echo "[build] base image: ${LIBRESEARCH_IMAGE}"; \
    case "${LIBRESEARCH_IMAGE}" in \
      *@sha256:*) d="${LIBRESEARCH_IMAGE##*@sha256:}"; case "$d" in *[!0-9a-f]*|"") echo "[build] FATAL base image digest must be sha256:<64 lowercase hex>" >&2; exit 1 ;; esac; if [ "${#d}" -ne 64 ]; then echo "[build] FATAL base image digest must be 64 hex chars" >&2; exit 1; fi; echo "[build] base image digest pin format OK" ;; \
      *) echo "[build] UNPINNED (pending_pin_on_debero) base image uses a tag, not a digest" ;; \
    esac

# 静态 curl（cloud/start.sh 的 restore/backup/wait/health 必需）
COPY --from=cloud-fetcher /opt/app/bin/curl /usr/local/bin/curl

# node 22 二进制 + 全局 npm/npx
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# 构建输入指纹（哪把 images.lock.json 产出这个镜像）+ 基础镜像 ref
COPY --from=lock-check /locked/images.lock.json /locked/images.lock.sha256 /app/build-meta/

# fusion node 依赖
COPY --from=fusion-src /fusion/package*.json ./
RUN npm ci --omit=dev

# search2api venv
COPY --from=fusion-src /fusion/services/search2api/requirements.txt ./services/search2api/requirements.txt
RUN python3 -m venv /opt/search2api-venv \
    && /opt/search2api-venv/bin/pip install --no-cache-dir -r /app/services/search2api/requirements.txt

# perplexity venv（curl_cffi manylinux wheel，无需浏览器/编译器；--copies 防 symlink 断链）
COPY --from=fusion-src /fusion/services/perplexity/requirements.txt ./services/perplexity/requirements.txt
RUN python3 -m venv --copies /opt/pplx-venv \
    && /opt/pplx-venv/bin/pip install --no-cache-dir -r /app/services/perplexity/requirements.txt \
    && /opt/pplx-venv/bin/python -c "import curl_cffi, fastmcp, aiohttp, aiohttp_socks, websocket; print('[build] perplexity venv self-check OK')"

# fusion 源码 + 总仓海洋入口 public/entry 覆盖
COPY --from=fusion-src /fusion/src ./src
COPY --from=fusion-src /fusion/public ./public
COPY --from=fusion-src /fusion/services ./services
COPY --from=fusion-src /fusion/deploy ./deploy
COPY public/entry ./public/entry

# clawemail 构建产物（dist + 生产 node_modules 含 better-sqlite3 原生模块）→ /app/mail
COPY --from=claw-builder /claw/dist /app/mail/dist
COPY --from=claw-builder /claw/node_modules /app/mail/node_modules
COPY --from=claw-builder /claw/package*.json /app/mail/
COPY --from=claw-builder /claw/.build-node-abi /app/mail/.build-node-abi

# ==== 原生 ABI 门禁（在最终 Void 基镜像里验证，不在中间层“看着对”就算过）====
# claw-builder 编 better-sqlite3 用的是 glibc/bookworm 的 node22；最终基镜像是 Void glibc。
# 这里做三件事：① 比对编译期与运行期 NODE_MODULE_VERSION；② 确认 .node 文件确实随
# production node_modules 到了镜像里；③ 在 :memory: 内存库里跑写路径：CREATE TABLE →
# INSERT → 读回断言并核对 changes/lastInsertRowid（不只是 SELECT 1，覆盖原生模块写入与
# 行回读；不落任何文件库到镜像里）。缺 libstdc++/glibc 符号或原生绑定有问题时在此失败，
# 而不是等线上启动时才炸。
# 注意：本断言在本轮离线环境未执行（无 docker build），见交付报告的 pending 清单。
RUN set -eu; \
    build_abi="$(cat /app/mail/.build-node-abi)"; \
    runtime_abi="$(node -p 'process.versions.modules')"; \
    if [ "$build_abi" != "$runtime_abi" ]; then echo "[build] FATAL better-sqlite3 compiled for NODE_MODULE_VERSION $build_abi but runtime node is $runtime_abi" >&2; exit 1; fi; \
    if [ ! -f /app/mail/node_modules/better-sqlite3/build/Release/better_sqlite3.node ]; then echo "[build] FATAL better_sqlite3.node missing from production node_modules" >&2; exit 1; fi; \
    cd / && node -e 'const Database = require("/app/mail/node_modules/better-sqlite3"); const db = new Database(":memory:"); db.exec("CREATE TABLE abi_smoke (id INTEGER PRIMARY KEY, note TEXT NOT NULL)"); const ins = db.prepare("INSERT INTO abi_smoke (note) VALUES (?)").run("ok"); if (!ins || ins.changes !== 1 || !ins.lastInsertRowid) { throw new Error("better-sqlite3 INSERT failed (changes=" + (ins && ins.changes) + ")"); } const row = db.prepare("SELECT id, note FROM abi_smoke WHERE id = ?").get(ins.lastInsertRowid); db.close(); if (!row || row.note !== "ok" || Number(row.id) !== Number(ins.lastInsertRowid)) { throw new Error("better-sqlite3 read-back mismatch: " + JSON.stringify(row)); } console.log("[build] better-sqlite3 ABI OK (create+insert+read-back) on node " + process.version + " (modules " + process.versions.modules + ")");'

RUN mkdir -p /app/config /app/logs /app/mail/data \
    && chmod +x /app/deploy/hf-allinone/start.sh

# iCloud HME 引擎：单个静态二进制 → /app/icloud-hme
COPY --from=icloud-builder /out/icloud-hme /app/icloud-hme/icloud-hme

# ==== CloudSpace（订阅栈）运行时文件 + 引擎 → /opt/app ====
COPY --from=cloud-fetcher /opt/app /opt/app
COPY --from=cloud-cirrus-builder /out/http-meta /opt/app/http-meta/meta/http-meta
COPY --from=cloud-scripthub /opt/app/scripthub /opt/app/scripthub
COPY --from=cloud-src /cloudspace/cloudspace-access-proxy.js /opt/app/cloudspace-access-proxy.js
COPY --from=cloud-src /cloudspace/cloudspace-state.js /opt/app/cloudspace-state.js
COPY --from=cloud-src /cloudspace/cloudspace-log-filter.js /opt/app/cloudspace-log-filter.js
COPY --from=cloud-src /cloudspace/start.sh /opt/app/start.sh
COPY --from=cloud-src /cloudspace/cover /opt/app/cover
RUN mkdir -p /opt/app/data \
    && chmod +x /opt/app/http-meta/meta/http-meta /opt/app/start.sh \
    && /opt/app/http-meta/meta/http-meta -v \
    && rm -f /opt/app/scripts/rebrand.js /opt/app/scripts/frontend-subpath.js \
    && git_entries="$(find /app /opt/app -name .git -print -quit)" && test -z "$git_entries"

# Build metadata is set after expensive layers to preserve their caches.
ARG APP_GIT_SHA=dev
ARG ICLOUD_HME_SHA=unknown
ARG APP_BUILT_AT=unknown
ENV APP_GIT_SHA=${APP_GIT_SHA} \
    ICLOUD_HME_SHA=${ICLOUD_HME_SHA} \
    APP_BUILT_AT=${APP_BUILT_AT}

# 容器内端口表：
#   fusion node :3000(对外) / clawemail :3100(内部,/clawemail) / icloud-hme :8081(内部,直连) /
#   CloudSpace 网关 :7861(内部,/cloudspace) / core :3200 / Cirrus :9876 / Stratus :9100+9101 /
#   SearXNG :8080 / search2api :8000 / pplx :8001
EXPOSE 3000

ENTRYPOINT []
CMD ["sh", "/app/deploy/hf-allinone/start.sh"]
