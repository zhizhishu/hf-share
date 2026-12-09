# 架构契约（公开 tracked 真源）

> 本文件是**仓库内 tracked 的公开契约**：只写可从源码核对的接口、端口、门禁与数据归属。
> 不含任何密钥、凭据值、账号、私有仓内容或本机路径；CI 与干净克隆都可读。
> **行号只是辅助**（本仓行号会随合并漂移），有冲突时以**符号名/路由/行为**为准，不以行号为准。
> 发布与回滚流程见 [release.md](release.md)。

## 0. 路径缩写

| 缩写 | 仓内真实路径 |
|---|---|
| `FUSION/` | `components/fusionsearch-mcp/` |
| `MAIL/` | `components/clawemail/` |
| `CLOUD/` | `components/cloudspace/` |

`public/entry/` 是仓根目录，不属任何组件。

## 1. 四合一服务面

### 1.1 唯一入口与进程模型

- 单镜像、单容器；**PID1** 是 `sh /app/deploy/hf-allinone/start.sh`（`Dockerfile` 末尾 `CMD`）。
- 仓内源文件与镜像内路径是**同一个文件**：

  | 仓内路径 | 镜像内路径 | 依据 |
  |---|---|---|
  | `FUSION/deploy/hf-allinone/start.sh` | `/app/deploy/hf-allinone/start.sh` | `Dockerfile` 里 `COPY --from=fusion-src /fusion/deploy ./deploy`、`chmod +x /app/deploy/hf-allinone/start.sh`、`CMD ["sh", "/app/deploy/hf-allinone/start.sh"]` |

  推论：**只能改仓内那份**。容器里手改 `/app/...` 不落盘、不进镜像、下次重启即丢。
- 可选子服务由开关/前置条件控制：`MOUNT_MAIL`、`MOUNT_ICLOUD`、`MOUNT_SUBSTORE` 三个挂载开关，外加 Perplexity（`PERPLEXITY_TOKEN_CONFIG` 存在才启动）及其保活循环（`on/true/1/yes` 才启用挂载）。
- **三类对象分开管**：① `CORE_PIDS` = libresearch/SearXNG、search2api、fusionsearch Node，由 `start_service` 启动；任一退出即「明确不 ready」，PID1 有序关停容器并以该退出码退出，**核心不做原地重启**。② `SUPERVISOR_PIDS` = cloudspace / clawemail / icloud-hme / perplexity（含 keepalive）各自独立 supervisor：捕获退出码、有界指数退避与快速失败预算，用尽后只降级自己，**绝不触发容器 shutdown**。③ 启动前一次性 `preflight`：缺必填变量只列名并 `exit 78`（不重试）。
- `shutdown()`：SIGTERM/SIGINT 先转发给全部 supervisor（其 trap 再 TERM 自己的孩子）与核心进程整棵子树；有界宽限 `FUSION_SHUTDOWN_GRACE_SECONDS`（默认 10s）后对存活者 `KILL`，再回收退出。旧实现「只遍历核心三项、可选子服务不被显式回收」已不成立。

### 1.2 服务面（对外路径 → 提供者）

| 对外路径 | 提供者 | 进程 / 内部地址 | 反代方式 |
|---|---|---|---|
| `/`（仅浏览器 `GET` + `Accept: text/html`） | `public/entry/login.html` 海洋入口页 | 由 FUSION 的 Node 进程直出 | 不反代；**注册在父封面门之前**，故入口页本身公开 |
| `/entry/*` | 同上静态资源 | Node 直出 | 不反代 |
| `/admin`、`/admin/assets/*` | FUSION 管理 UI | Node 直出 | — |
| `/fusionsearch-mcp`、`/fusionsearch-mcp/` | FUSION 管理 UI 的**兼容入口**（不重定向，URL 保持不变） | Node 直出 | — |
| `/mcp`、`/libresearch/mcp`、`/fusion/mcp`、`/sse/*`、`/messages/*` | FUSION MCP / SSE | Node 直出 | — |
| `/api/*`、`/status` | FUSION | Node 直出 | — |
| `/health`、`/readyz` | FUSION 版本戳 / 机器就绪 | Node 直出 | — |
| `/clawemail`、`/clawemail/*` | `MAIL/` 邮箱面板 + 出口 API | Node 反代到 `MAIL_UPSTREAM`（默认 `http://127.0.0.1:${MAIL_PORT:-3100}`） | **strip 前缀**：`/clawemail` 被去掉后转发（mail 收到根相对路径） |
| `/cloudspace`、`/cloudspace/*` | `CLOUD/` 订阅栈 | Node 反代到 `SUBSTORE_UPSTREAM`（默认 `http://127.0.0.1:${SUBSTORE_GATEWAY_PORT:-7861}`） | **保留前缀**：网关自己按 `CLOUDSPACE_MOUNT_PREFIX` 改写资源/API/跳转/锁屏路径 |
| 内部 `:8081`（**不对外反代**） | 私有 iCloud HME 引擎（外部私有仓，由 `repos.lock` 锁定） | `-addr 127.0.0.1:${ICLOUD_PORT:-8081}` | 由 `MAIL/` 后端直连，不经父 Node |

`/fusionsearch-mcp` 的事实：它是 `app.js` 里显式注册的兼容路由，服务的管理 UI 与 `/admin` 相同、且同样在父封面门之后。历史冒烟脚本探过它；**当前 digest-pinned 冒烟不再直接探它**。删除或改语义前必须证明没有外部调用者。

### 1.3 端口表（仓内预期值 ≠ 平台实配）

| 服务 | 端口来源 | 仓内默认 | 绑定地址 | 说明 |
|---|---|---|---|---|
| FUSION（对外唯一端口） | `PORT` | **镜像内 3000**（`Dockerfile` `ENV PORT=3000`，配 `EXPOSE 3000`） | Node 默认（`::`） | `start.sh` 的 `${PORT:-1666}` 只是裸跑（无 ENV）时的兜底；独立 compose 用 1666。four-in-one 以镜像 ENV 为准 |
| SearXNG / LibreSearch | `SEARXNG_PORT` | `8080` | `GRANIAN_HOST`，默认 `127.0.0.1` | 只在容器内可达 |
| search2api | `--port` 实参 | `8000` | `127.0.0.1` | uvicorn |
| Perplexity 协议服务 | `--port` 实参 | `8001` | `127.0.0.1` | `services/perplexity` |
| ClawEmail 面板 | `MAIL_PORT` → 进程内 `PORT` | `3100` | `0.0.0.0`（显式，**不是** `127.0.0.1`） | 由父 Node 反代；容器内其它进程可直连 |
| iCloud HME 引擎 | `ICLOUD_PORT` | `8081` | `127.0.0.1`（显式） | 不对外暴露，只给 `MAIL/` |
| CloudSpace 网关（access lock） | `SUBSTORE_GATEWAY_PORT` → `PORT` 与 `ACCESS_LOCK_PORT` | `7861` | `0.0.0.0` | `CLOUD/cloudspace-access-proxy.js` 显式绑定 |
| CloudSpace 后端 core | `CLOUDSPACE_BACKEND_API_PORT` ← `CLOUDSPACE_UPSTREAM_PORT` | **四合一 3200**（PID1 以 `SUBSTORE_CORE_PORT` 传 `CLOUDSPACE_UPSTREAM_PORT`，`start.sh` 默认 3200）；独立部署 3001 | `127.0.0.1` | 与 3000/3100/8080/8000/8001 隔离，互不撞口 |
| CloudSpace http-meta / Cirrus | `HTTP_META_PORT` | `9876` | `127.0.0.1` | |
| Script-Hub / Stratus | `SCRIPTHUB_PORT` / `SCRIPTHUB_BETA_PORT` | `9100` / `9101` | `127.0.0.1` | |

**对外端口契约**：four-in-one 镜像里父 Node 默认监听 `PORT=3000`（镜像 ENV），平台只发布这一个端口；HF 的 `app_port` 应指向 3000，线上实配以 Space 设置页为准（仓内不记录线上值）。组件 README 里的 1666 / 3000 / 7860 是各自独立部署时代的旧值，不构成 four-in-one 契约。隔离不来自绑定地址，而来自「平台只发布 `app_port`」。

### 1.4 父级反代与中间件顺序（不可随意重排）

顺序（`FUSION/src/app.js`，按注册先后）：

1. `/clawemail` 反代（strip 前缀，`ws: true`）
2. `/cloudspace` 反代（保留前缀，`ws: true`）
3. `express.json()`
4. `createAuth(...)`（父管理门 / MCP token）
5. `createSiteGate(...)`（父封面门）
6. 入口页 `/` 与 `/entry` 静态
7. `siteGate.middleware`（父封面门生效点）
8. `/gate` 静态 + `/api/gate/login`、`/api/gate/logout`
9. `/admin`、`/fusionsearch-mcp`、`/api/admin/*`、其它 `/api/*`
10. `/health`、`/readyz`、`/status`

两条硬约束：

- **两个反代都早于 `express.json()` 与父封面门**：原始 body 直接透传，父封面门**从来不是**这两个子服务的鉴权边界。
- `/clawemail` 现已被显式写进父封面门的豁免表（`FUSION/src/siteGate.js` 的 `EXEMPT_PATH_RE`）：父封面不得替邮箱面板答封面页或 401，邮箱自己守自己的门。

## 2. 鉴权与门禁矩阵

### 2.1 先分清「同名不同物」

| 名称 | 归属 | 触发/取值来源 | 覆盖面 |
|---|---|---|---|
| **父封面门** `SITE_GATE_PASSWORD` | FUSION | 环境变量；`密码非空` 即启用；另有 `SITE_GATE_ENABLED` 显式开关 | 父 Node 的浏览器面（`/admin`、`/fusionsearch-mcp`、`/api/*` 等）；**不含**两个前置反代 |
| **父管理门** `ADMIN_AUTH_ENABLED` + `ADMIN_TOKEN` | FUSION | 两者齐备才校验；会话 cookie `fusionsearch_admin`。**显式开启但缺 token = 拒绝（fail-closed）**，不是放行 | `/api/admin/*` 与登录接口；`/admin` 的 HTML 本身不校验管理门 |
| **MCP token** `MCP_AUTH_TOKEN` | FUSION | 设了才校验 Bearer / `?token=` / `X-MCP-Token`；空 = 不校验（代码事实） | `/mcp` 家族 |
| **MAIL 面板门** `ADMIN_PASSWORD` | ClawEmail（MAIL） | 环境变量；代码内有默认占位值，公开部署必须覆盖（本文不写出该字面） | **只覆盖 `MAIL` 的 `/api/*`**；静态资源与 `/ext/*` 不走它 |
| **出口站点门** `x-custom-auth` | ClawEmail `/ext` | 值来自 DB 设置 `ext.sitePassword`（**空 = 无门**） | `/ext/api/new_address` 与可选叠加在其它 `/ext` 业务上 |
| **出口管理门** `x-admin-auth` | ClawEmail `/ext` | 值来自 DB 设置 `ext.adminToken`（首次访问自动生成） | `/ext/admin/*` |
| **每址 Bearer** | ClawEmail `/ext` | 建址返回的地址级 JWT | `/ext/api/mails`、单封、附件、`/ext/api/send_mail`、`/ext/api/settings` |
| **CloudSpace 访问锁** `ACCESS_LOCK_PASSWORD` | CLOUD | 环境变量；未配时首次启动随机生成并写入状态文件 | `/cloudspace/*`（锁页仍返回 200，探针不能只看状态码） |
| **iCloud 引擎 Basic gate** `GATE_PASSWORD` | 私有 iCloud HME 引擎（实现不在本仓） | 按 PID1 脚本注释：Basic 用户名固定 `claw`，口令由管理员写入 DB 的 `provider.password` | 引擎自身 API；浏览器不可见 |

`FUSION/src/siteGate.js`（父封面门）与 `MAIL/src/server/routes/ext-cf.ts` 里的 `siteGate`（出口站点门）**只是重名，不是同一开关**。

### 2.2 合并矩阵（当前契约）

| 对外路径 | 谁在守 | 触发条件 | 不守的部分 / 边界 | 禁止的误改 |
|---|---|---|---|---|
| `/`（浏览器 GET html） | 无 | — | 入口页公开；页内热点跳 `/clawemail/`、`/cloudspace/`、`/admin`；cloudspace 锁内联表单 `POST /cloudspace/__lock/login`；fusion 浮层 `POST /api/admin/login`（打的是**管理门**，不是封面门） | 不要给入口页加父登录页 |
| `/admin`、`/fusionsearch-mcp`（HTML） | **只有父封面门** | 封面门口令非空即拦；HTML 自身不校验管理门，登录是前端调 `/api/admin/login` 后拿会话，真正的身份校验在 API | 封面门未启用时页面可直接打开，但数据仍要过 `/api/admin/*` 的会话/令牌 | 不要把「HTML 能打开」读成「管理面已认证」 |
| `/api/admin/*` | 父封面门 + `auth.requireAdmin` | 同上 | 同上 | 不要只靠封面门保护管理 API |
| `/mcp`、`/libresearch/mcp`、`/fusion/mcp`、`/sse/*`、`/messages/*` | 父封面门**豁免**；`MCP_AUTH_TOKEN` | token 设了才校验 | 空 token = 机器面不校验（代码事实，不是推荐配置） | 不要用「删豁免」当安全修复 |
| `/health`、`/readyz`、`/api/gate/*` | 豁免 | — | 只回版本戳/就绪 JSON，无秘密 | 不得把 `/health` 200 当访问控制或就绪证据 |
| `POST /api/perplexity/sync-token` | 父封面门**豁免**；端点自身鉴权 | `X-Sync-Token` 必须等于 `PERPLEXITY_SYNC_TOKEN`；未配置则 503 `SYNC_DISABLED`，不符则 401 | 豁免只为让外部 token 同步脚本可用，**不是**匿名写入口 | 不要因为「封面豁免」就认为它不需要鉴权 |
| `/status`、其它 `/api/*` | 父封面门（浏览器）/ 机器 token 放行 | — | 无独立 API 身份校验 | — |
| `/clawemail/`、assets、深链 | 父反代（无门）→ MAIL 静态（**无面板口令**） | — | 受 MAIL 的**手动全站封禁**（自动封禁只封 `/api/*`）；SPA fallback 可能让未知路径也回 HTML 200 | 不得把「静态资源无门」读成「整站无门」 |
| `/clawemail/api/*`（含 `/api/ai/*`、`/api/events`、附件） | MAIL 面板门 + IP 封禁 | `x-admin-password` 或 `?token=` 等于 `ADMIN_PASSWORD`；生产环境口令缺失/仍是内置默认时 `/api/*` 一律 503 `ADMIN_PASSWORD_UNCONFIGURED`，进程与 `/ext` 继续服务 | `/clawemail/health` 例外（完全豁免封禁与口令） | 不得在无迁移期的情况下删掉 `?token=` 通道；不得为「防裸奔」把整个 MAIL 进程拒启 |
| `/clawemail/ext/open_api/settings` | **无应用层门**（公开发现） | — | 返回 `domains`/`prefix`/`needAuth`/`enableSendMail` 四字段 | 不得追加面板口令或父封面 cookie；验收必须校验 JSON schema，不能用 HTML 200 冒充 |
| `/clawemail/ext/api/new_address` | 出口站点门（若配） | `x-custom-auth` = `ext.sitePassword` | 未配站点口令时匿名可建址（现状，收紧须单列兼容迁移） | 不得偷偷改成必须 `x-admin-auth` 或面板口令 |
| `/clawemail/ext/api/mails`、单封、附件、`send_mail`、`settings` | 出口站点门（若配）**+** 每址 Bearer | 两者叠加 | 不要求 `x-admin-auth`，也不要求面板口令 | 不要把 admin 与 Bearer 说成「三头同时必需」 |
| `/clawemail/ext/admin/*` | 出口站点门（若配）**+** `x-admin-auth` | 值来自 DB `ext.adminToken` | 与 `ADMIN_PASSWORD` 无关 | 不得与面板口令合并成一个门 |
| `/cloudspace/*` | CloudSpace 访问锁（cookie `cloudspace_access`） | `ACCESS_LOCK_PASSWORD`；未配则首次启动随机 | 锁页以 200 返回，探针必须看内容 | 不得用封面门替代它 |
| 内部 `:8081` | iCloud 引擎 Basic gate | 用户名 `claw` + `GATE_PASSWORD`（由管理员写入 DB `provider.password`） | 不经父反代；容器内可直连 | 不得把引擎地址硬写成「全局必须回环」——合体部署建议回环，拆容器用服务名 |

### 2.3 `?token=` 兼容通道（三处含义不同）

1. **父封面门的机器放行**（`FUSION/src/siteGate.js` 的 `carriesMachineToken`）：`Authorization: Bearer …`、`X-MCP-Token`、`?token=`、路径含 `/ApiKey=` 任一存在即**放过封面**。它只回答「这是程序化客户端，不该看到封面」，**不验证调用者身份**。
2. **MAIL 面板门的兼容口令**（`MAIL/src/server/app.ts` 的 `extractAdminPassword`）：`x-admin-password` 头或 `?token=` 查询参数，值必须等于 `ADMIN_PASSWORD`。`/api/events` SSE 与附件下载历史上依赖 query 通道 → **迁移期保留**；要退役必须先迁客户端并通知外部调用者。
3. **`/ext` 出口不用 `?token=`**：它用 `x-custom-auth`、`x-admin-auth`、`Authorization: Bearer <地址 JWT>` 三种互不等价的凭据。

### 2.4 IP 策略（目前只有 MAIL 有）

- `MAIL` 的 Fastify `trustProxy: 1`：只信任最近一跳反代，`req.ip` 取该跳追加的地址；**不手撸 `x-forwarded-for` 最左段**（最左段最易伪造）。
- 失败计数阈值 `FAIL_LIMIT = 10`；「给了口令但错」才计数，白名单 IP 永不计数；成功认证清零。
- 封禁/黑名单/白名单/失败计数全部存在 `app_settings`（随 Supabase 持久化）→ **重启不会自动解封**。
- **封禁有作用域**：手动黑名单 / 手动全局封禁 = 全站（含 `/ext` 与静态页）；面板口令连续输错触发的自动封禁 `scope=panel` = **只封 `/api/*`**，不连带切断 `/ext` 外部出口；历史无 `scope` 字段的条目按 `global` 处理（升级不得放宽已生效封禁）。
- `MAIL` 的 `onRequest` 对 `/health` **完全豁免**；`/ext` 与静态页不要求面板口令（各自有自己的门）。
- 已知边界：父反代未显式设置 `xfwd`，真实跳数本轮未取证。若代理链把多个用户识别成同一跳地址，面板错口令可能连带封掉共享出口；但**不要**用 `trustProxy=true` 或「先免掉 `/ext` 封禁」来猜修——两者都会扩大伪造面或改变既有承诺。

### 2.5 已知未实施 / 待核项

本文只写当前契约；下面这些是**尚未实现或无法在仓内证明**的，不得当作已具备：

- `CLOUDSPACE_MOUNT_SUBPATH`（构建 ARG）与 `CLOUDSPACE_MOUNT_PREFIX`（运行时）没有一致性断言——装错前缀只能靠人眼看。
- iCloud `provider.endpoint` 恢复后可能残留旧主机；「恢复后提示旧地址」尚未实现（不采纳「强制全局回环」，拆容器用服务名）。
- `images.lock.json` 已存在，但全部 `pinState=pending_pin_on_debero`：没有实测 digest/sha256/commit，也没有 registry 回读。
- `/readyz` 的平台探针配置属运维侧，尚未配置。
- MAIL 的 AI 预算/取消/审计语义未完整（见 §4）。

## 3. Supabase 归属（三套凭据、四类数据）

共享同一个 Supabase 项目，但**按服务分凭据名、分桶/表**；三套 key 名互不等价，**不得混用**。

| 服务 | 凭据变量（服务归属） | 数据面 | 桶 / 表 | 禁止 |
|---|---|---|---|---|
| ClawEmail（MAIL） | `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` | public schema 表：`app_settings`、`mailboxes`、`mails`、`attachments`；启动时**先 hydrate 再 listen** | public schema 四张表 | 不得删表/删桶；不得把 `SUPABASE_SERVICE_ROLE_KEY` 当它用 |
| FusionSearch（FUSION） | `FUSION_SUPABASE_SERVICE_KEY`（由 PID1 在启动 fusion 时**命令级**覆盖到 `SUPABASE_SERVICE_KEY`） | Admin 运行配置快照（`runtime.json`）+ 监控历史 | Storage 桶 `SUPABASE_BUCKET`（默认 `fusionsearch`） | 不得让 fusion 直接吃全局那把邮箱 key |
| CloudSpace（CLOUD） | `SUPABASE_SERVICE_ROLE_KEY`（注意是 `ROLE_KEY`，**不是** `SERVICE_KEY`） | 订阅数据 `storage.json` + `daily/*` 备份 | Storage 桶 `SUPABASE_STORAGE_BUCKET`（默认 `cloudspace`），对象前缀 `SUPABASE_STORAGE_OBJECT` / `SUPABASE_DAILY_BACKUP_PREFIX` | 漏配 `ROLE_KEY` 会让备份静默 no-op；不要把 `SUPABASE_BACKUP_ENABLED=false` 当常规开关（restore 已解耦，但它仍会停止写入与周期备份） |
| iCloud HME（私有引擎） | `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` | 账号冷启动恢复（`accounts.json`，含会话/trust token） | Storage 桶 `icloud-hme` | 不得把账号数据写进其它服务的桶；引擎内部实现不在本文件范围 |

数据面的硬约束：

- **restore 与 backup 解耦**：`restore_is_requested()` 先看显式 `SUPABASE_RESTORE_ON_START`，未设时回落 `SUPABASE_BACKUP_ENABLED`（默认 false = 不恢复）；`restore_from_supabase` 在 `ACCESS_LOCK_ENABLED=true || supabase_backup_enabled || restore_is_requested` 时被调用。关备份不再等于关恢复，但仍**不建议**关备份（会停止写入与周期备份）。
- 备份门禁 `supabase_backup_enabled()` 仍是四条全满足（`SUPABASE_BACKUP_ENABLED=true`、`SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_STORAGE_BUCKET`）；恢复失败时默认不启动周期备份，避免用本地/未知状态覆盖远端好备份。
- restore 本体仍有多条软失败分支（开关未开/依赖缺失/无可读快照/结构或尺寸不合格），**部分有日志但不阻断启动**；恢复结果写成 `restore-status.json`（`disabled|pending|restored|empty|failed` + 固定 reason + 原子写，启动第一件事就重写），由就绪面消费：`disabled`/`pending`/`failed` = not ready，`restored`/`empty` = ready。该文件在易失目录 `/opt/app/data` 里。
- 因此「重建后数据是否可恢复」的准确说法是：**本地状态不可保留 ∧（恢复未执行 ∨ 恢复未成功）** 才构成恢复失败风险。仅凭「有持久卷」推不出「绝不会丢」。
- 「`SUPABASE_SERVICE_KEY` 必填」应读作**「启用云持久化时必填」**：离线夹具/一次性验收可显式关闭云同步，不得为「所有变量必填」误杀无真实凭据的测试。

## 4. AI 气泡（AiBubble）

**AI 气泡已启用**

**否决对象 = 外挂 mail-agent / openclaw 子进程**

- 形态：**进程内**实现。`MAIL/src/server/routes/ai.ts` 提供 `/api/ai/*`，在 MAIL 的 `buildApp()`（`MAIL/src/server/app.ts`）里随 Fastify 一起注册；与邮箱面板同进程、同一份 `app.db`。没有外挂 agent 进程、没有独立代理服务、没有额外监听端口。
- 配置优先级：**DB 优先、env 回退**。读取顺序是 `app_settings` 的 `ai.baseUrl` / `ai.apiKey` / `ai.model`，取不到才回退 `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL`（`MAIL/src/server/runtime-config.ts`）；模型另有内置兜底。UI 写库，删除即回到 env。
- 门：`/api/ai/*` 属 `/api/` 前缀 → 走 **MAIL 面板门**（`x-admin-password` 或 `?token=`）+ IP 封禁。**不得**让它额外依赖 FUSION 的父管理 token 或父封面 cookie。
- 已具备（按 `MAIL/README.md` 的能力表 + 代码路由）：OpenAI 兼容端点、工具调用循环、危险动作两段式确认卡、撤销栈。
- **已实现**：一次性计划票据（`MAIL/src/server/ai-plan-tickets.ts`：TTL 默认 120s，绑定 `sourceId`/kind/accountId/from + 规范化参数摘要 + 授权上下文，原子一次性消费，重启即失效）；显式 `sourceId` 与托管归属解析（`ai-agent.ts`：显式 id → 地址归属 → 仅剩一个源才自动选，多源歧义则要求用户选）。
- **未实现/待核（禁止写成已具备）**：超时/预算/取消的完整语义、发信结果未知时的不重试保证、审计面；这些必须逐项断言，不得整体宣传。
- 红线：**不得因旧的「禁 AI」文档删除 AiBubble、`/api/ai/*` 或 `app_settings.ai.*`**；也不得把「禁止外挂子进程」误读成「禁止进程内 AI」。

## 5. 健康与版本戳

| 端点 | 返回 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| `/health`（父） | `{status, build:{gitSha, gitShortSha, icloudHmeSha, icloudHmeShortSha, builtAt}}`，`Cache-Control: no-store` | 跑的是哪一对 SHA/构建时间 | 子服务是否全好；也不构成访问控制 |
| `/readyz`（父） | JSON；任一「本次启用」的服务不就绪即 503 | 启用面是否真就绪 | 平台是否真的在探它（属运维配置） |
| `/clawemail/health` | `{ok:true}` | 邮箱进程活着 | 邮箱功能全好；不返回秘密 |
| `/status` | 含 `mcpAuthEnabled`、`adminAuthEnabled`、`sseEndpoint`、`siteGateState`、`readyzEndpoint` | 用来看「门到底开没开」——`disabled` 不得读成「受保护」 | 线上实配 |
| `/cloudspace/__lock/*` | 锁页/登录 | 访问锁状态 | 不能只看 200 |

三个戳来自构建期 build args `APP_GIT_SHA` / `ICLOUD_HME_SHA` / `APP_BUILT_AT`。**Space 的 `/runtime` 里的 `sha` 是 Space 仓的 Git HEAD，不是镜像版本**；旧镜像没有戳时返回 `dev`/`unknown`，不得当成「已上线」。

## 6. 只读契约不变式（给机检用）

机检只允许：读 tracked 文件、无网络、无写、退出码 0/1；需要 gitignored 文件或本机工具才能完成的项目一律记 `SKIP`，不得计作通过。

1. 若 `MAIL/src/server/routes/ai.ts` 存在，本文件必须写明「AI 气泡已启用」与禁令边界。
2. 本文件必须包含两句显式文本：`AI 气泡已启用`、`否决对象 = 外挂 mail-agent / openclaw 子进程`（用字面匹配，不用「出现 openclaw 就报错」这类关键词扫法——正确的新禁令本身也含这个词）。
3. `repos.lock` 的键集合必须恰好是 `{ICLOUD_HME_SHA}`，值为 40 位十六进制（与 `scripts/bump-lock.py --check --lock-only` 同一规则）。
4. `GROK_MODEL` 的默认值只能有一处真源（当前仓根与组件两处默认值不同，属待收口的双源）。
5. 本文件必须至少一处写明 `/fusionsearch-mcp` 兼容路由。
6. 任何「镜像/端口/门禁」结论都必须能在本文件找到对应行；找不到就说明契约缺失，而不是线上已合规。
