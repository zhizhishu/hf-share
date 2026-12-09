# 发布契约（公开 tracked 真源）

> 本文是**仓库内 tracked** 的发布与回滚契约：只写流程、门槛、证据字段，不含任何密钥、凭据值、私有仓内容或本机路径。
> 服务面、端口与鉴权矩阵见 [architecture.md](architecture.md)。
> **步骤/行为以 `.github/workflows/` 与源码为准**；行号只是辅助，会随合并漂移。

## 0. 六条硬规则（先读这段）

1. **一次构建，单一 OCI 物料**：从构建出来的那一份字节开始，验收、传输、上线全程都是**同一份物料**。
2. **禁止第二次 build**。包括「同一 buildx 实例再 `--push`」「`docker save` / `docker load` 后直推」「把测试容器 `commit` 回镜像」——前两者仍会重新组装 manifest，后者会按本地镜像重生成 manifest。本仓**不承诺**这些写法能保住 digest。
3. **验收前 GHCR 不得出现候选镜像**：物料的临时载体只能是受控本地 OCI 存储或私有本地 registry。
4. **只认 digest，不认标签**：标签只是索引；HF 的 `FROM` 必须指 digest。
5. **回滚单位 =（旧 digest，匹配的配置/schema）**，不是「改回 `latest`」。
6. **回滚不得以降门禁为手段**：不得降鉴权、不得关站点门、不得恢复 `latest`、不得删测试来换「绿」。

## 1. 唯一发布序列

```text
R0 runsc 参考基线 → R1 runc 组件样机 → R2 DE-BERO 单次四合一 OCI 构建
→ R3 同物料验收 → R4 保 digest 复制到 GHCR（回读核对）→ R5 HF 按 digest factory reboot
```

| 阶段 | 运行环境 | 做什么 | 该阶段能证明 | 不能替代什么 |
|---|---|---|---|---|
| **R0 参考基线** | **runsc（gVisor）**，全新 home、无真实凭据 | 跑第三方参考实现/独立夹具，留下视觉与交互基线证据 | 原版长什么样、哪些行为是我们的目标 | 不能证明 Claw 业务、真实邮件链或最终镜像 |
| **R1 组件样机** | **runc**，隔离 db + mock | 类型检查/构建、UI 与既有服务契约、浏览器行为 | 适配层本身对不对 | 不能证明最终 Void 基座镜像、父反代、编排、持久化 |
| **R2 单次构建** | **DE-BERO 受控构建区**（只经 `komari-ssh` 受控通道） | **一次**构建四合一 OCI 物料；记录 index digest + 目标平台 manifest digest + config digest | 「被验收的字节」已经存在且唯一 | 不能证明它跑起来是对的（那是 R3） |
| **R3 同物料验收** | DE-BERO 本地（**runc** 跑我们自己的镜像） | 从**同一份物料**载入并跑 §1.2 的验收矩阵 | 这份物料能起、门禁/数据/ABI 成立 | 不能证明 GHCR 传输后还是同一份（那是 R4） |
| **R4 保 digest 复制** | 支持 preserve-digests 的工具（如 `skopeo copy --all` / `crane`） | 把同一物料不转换 manifest 地复制到 GHCR；**回读** manifest 与 R2 记录逐字比对 | 传输身份未变 | 不能补做 R3 缺席的门禁 |
| **R5 上线** | HF Space | `FROM …@sha256:<digest>` 更新 + **factory reboot**（普通 restart 只重载 env，不重拉镜像） | 线上跑的就是验收过的 digest | 不能代替 R0–R3 |

### 1.1 各阶段的执行边界

- **runsc 沙箱禁止挂载**：真实 `$HOME`、密钥归档目录、任何 `.env`、`docker.sock`、host 网络。参考/第三方代码只在隔离沙箱里跑，不进产品镜像。
- 若 runsc 不支持某个参考跑道所需的图形栈（如 GTK/WebKit），**停止该参考跑道并记「原版不可核对」**，不切 runc 硬跑。
- **runc 只用于我们自己的可信镜像**（需要正常 syscall 面）；构建与测试都在 DE-BERO 受控环境，不在本机做重型容器/Go 构建。
- **DE-BERO 不是公网自托管 runner**：只通过既有 `komari-ssh` 受控任务执行；大文件 OCI 的交接工具/校验和/存放位置与权限**尚未定义**，属「步骤缺失」，不属「技术上做不到」。
- OCI 传输工具在**未做 roundtrip 证明前不得用于晋级**——不假设任何工具默认保 digest。

### 1.2 同物料验收矩阵（R3，缺一项即阻断晋级）

| 检查项 | 目的 | 失败即阻断 |
|---|---|---|
| 镜像能起（PID1 正常、三入口有响应） | 排除「构建成功但起不来」 | 是 |
| 鉴权路径：在「缺配置」与「全配置」两种情形下各测一遍（父封面门 / 父管理门 / MAIL 面板门 / `/ext` 出口门 / CloudSpace 锁） | 把 fail-open 变成可观测事实，而不是等线上 | 是 |
| 数据面冷启动两次，第二次数据仍在 | 验证 restore 与持久化真的成立 | 是 |
| 版本戳：`/health` 的 `gitSha` / `icloudHmeSha` / `builtAt` | 证明跑的是本次验证的那一对 SHA | 是 |
| 原生件：最终镜像里 `node` 能实例化 `better-sqlite3` 并建表读写（必要时 `ldd` 查动态库） | 排除跨基镜像 ABI 缺口 | 是 |
| 不可信第三方 bundle 在 **runsc** 内跑（不挂 home/密钥/docker.sock/host 网） | 隔离面验证，同时确认沙箱未越权 | 是 |
| 产物指纹：index digest + 平台 manifest digest + config digest + `images.lock.json` 内容 hash | 绑定「验证过的字节」 | 是 |
| **OCI roundtrip smoke**：同一 archive 经「载入→导出→传输」后 digest 逐字节一致 | 证明工具链真能保 digest，而不是假设 | 是 |
| 就绪面：`/readyz` 对「本次启用」的服务全部通过，且封面/锁屏的 HTML 200 **不算**健康 | 就绪 ≠ 活着 ≠ 发布门 | 是 |

开发工作区可以反复构建样机；**只有最终候选受「禁止第二次 build」约束**。候选测试失败的正确处置是：废弃该候选 → 修复 → 生成**新**候选/新 digest → 全套重验；不允许改完物料沿用旧验收。

## 2. 当前 workflow 的行为（build/validate only，不发布）

契约：**main 合入只 build + 验证产物身份，不发布**（自动推包已在工作流层停用；`docker-image.yml` 不登录 registry、`push: false`；`smoke-test.yml` 只在 GHCR 已有 digest 后做推后复核）。本轮**未运行**这两个 workflow，也**未核对远端**，所以本文不断言远端行为已变。

| workflow | 当前行为 | 关键事实 |
|---|---|---|
| `docker-image.yml` | 名称即「Docker image build (verify only, no publish)」：**只构建 + 校验产物身份** | 无 `docker/login-action`、无 GHCR 凭据、权限只有 `contents: read`；`push: false` + `load: true`，镜像 tag 是本地 `local/hf-share:verify-<sha>`；**无 `cache-from` / `cache-to`**（此前 `cache-to: type=gha,mode=max` 会把含私有源码树的中间阶段导出到仓库级 Actions cache）；严格校验 `repos.lock` 只有 `ICLOUD_HME_SHA`；`images.lock.json` 存在则记 sha256、不存在只记 `absent`（不伪称已锁）；断言 `ICLOUD_HME_PAT` 存在（只打印存在性，绝不打值）；构建后断言镜像 config 里的三个戳与 `Cmd` |
| `smoke-test.yml` | **推后复核**，不是发布前置门 | 只有 `workflow_dispatch`，必须显式给 `image_digest`（`sha256:<64hex>`，给 tag 直接判错）；按 digest **匿名** pull（不登录、无 packages 权限、从不 push）；容器只用本次运行随机生成的假凭据并显式关闭云持久化；断言真内容/真 schema/真状态码（`/` 入口页、`/health` 戳、`/clawemail/` 资产、`/clawemail/ext/open_api/settings` 四字段、`/clawemail/api/*` 未授权 401 + 假口令 200、`/cloudspace/` 锁屏）。输入校验 ≠ 已跑负例：脚本会拒绝非法输入（tag 当 digest、格式不符即 fail），但仓内没有可执行的「注入坏输入必须变红」的负例 job |

由此得到两条纪律：

- verify job **不持久化也不 attest 任何 registry manifest**：它在 runner 本地 load 镜像并给出本地 image id（config digest）。OCI manifest 在构建时当然存在，但该 job 不向 ghcr.io 推送任何 manifest/tag/attestation，因此无法回读比对，不能充当发布证据。
- GHCR 上可能仍存在「暂停自动推包」之前产生的 `latest` / `sha-*` 历史 tag；本文不对其存在性做断言，也不将其视为可部署版本。本文不声称任何远端状态已变更——本轮没有网络、没有推送、也没有做远端核对。

## 3. 两把锁：`repos.lock` 与 `images.lock.json`

| 文件 | 管什么 | 形态 | 校验方式 | 谁能写 | 不得做的事 |
|---|---|---|---|---|---|
| **`repos.lock`**（仓根，已存在） | **只**管外部私有源码的提交 pin | 多行 `KEY=<40 位十六进制>`，键集合恰好 `{ICLOUD_HME_SHA}`；注释与空行允许 | `python scripts/bump-lock.py`（默认：按本机私有工作树跟踪引用重写）；`--check`（0 一致/1 不一致/2 读不到）；`--check --lock-only`（纯离线校验格式与键集合）；CI 用同一规则严格解析 | 只由 `bump-lock.py` 写 | **不得**塞入镜像 digest、URL、版本号或第二个键；破坏这层严格性等于毁掉唯一做到位的锁 |
| **`images.lock.json`**（仓根；随本次提交入库） | 基础镜像 digest、`github-release`/下载产物的 sha256、源码类依赖的 `repo`+`commit`（`tag` 仅供追溯） | JSON 对象：`schemaVersion=1`、`images[]`（5 个基础镜像，均已按 DE-BERO 实测回读 `pinned`）、`sources[]`（6 个下载/源码项：其中 `script-hub` 已按实测 commit `pinned`，其余 5 项仍 `pending_pin_on_debero`）、`buildFrontend`（`pending_pin_on_debero`）、`reposLock` 声明、`verification` 边界 | 由 **`Dockerfile` 的 `lock-check` 阶段**离线校验：schema/pinState 诚实性（带锚不得写 pending，写 pinned 必须有锚）、Dockerfile 各 ARG 默认值与 lock 的 ref 逐字一致、`repos.lock` 仍只有 `ICLOUD_HME_SHA`；产物 `/app/build-meta/images.lock.sha256` 随镜像走。CI 另把它放进 `paths`，缺失时只记 `absent` | 由锁工具/人工评审改 | 不得与 `repos.lock` 互相写入；**只要 `buildFrontend` 或任一 `sources[]` 仍为 `pending_pin_on_debero`，就不得对外声称「全部上游依赖已锁定」** |

为什么 `images.lock.json` 定在**仓根**而不是 `deploy/`：仓根没有 `deploy/` 目录（容器内才有 `/app/deploy`），放在 `deploy/` 会与运行期路径混淆；与 `repos.lock` 并排语义最清楚。

被锁的不只是「镜像名」：Sub-Store 产物、static-curl、http-meta、mihomo、Script-Hub 等下载物都属浮动项，改锁要同步记 `sha256`/commit；锁变了必须触发重建（`paths` 已覆盖），否则等于没锁。

## 4. 回滚

- **回滚单位 =（旧 digest，匹配的配置/schema）**。只有旧代码、没有对应的安全基线与兼容配置证明，**不是合格的回滚目标**；旧 AI「任意 plan 直执行」通道同理。
- **回滚目标必须同时满足**：当前最低鉴权基线 + 相同的必需服务就绪门 + 兼容的配置/schema。
- 没有合格目标时：**停止晋级**，保留仍在合规运行的现行实例；若连安全都维持不住，按受影响功能**暂停服务**，不以「裸奔」换可用。
- 生产环境**只能部署已验证的整体 digest**；开发工作区可以 revert 或换 dist 做对照，但**不允许在容器里手工覆盖静态文件**充作回滚。
- 数据面：schema/桶/表变更只做**前向迁移** + 迁移前留备份点；不做反向 DDL。必须证明旧代码能读新数据，否则只能前向修复或恢复已批准的快照，不能只 revert 代码就宣称回滚完成。
- 旧包/旧 digest 在「回滚演练通过」之前**不得删除**；每个发布周期至少演练一次「按 digest + 匹配配置/schema 回滚」，记录耗时与失败点。

## 5. 一次发布必须能自己证明

发布记录（Release notes 或发布表）至少要能同时给出下面这些字段，缺项即视为证据不足：

| 字段 | 来源 |
|---|---|
| `gitSha` | 构建期 `APP_GIT_SHA` / `/health` |
| `privateSha` | `repos.lock` 的 `ICLOUD_HME_SHA` / `/health` |
| `images.lock` 内容 hash（文件未落地时显式写 `absent`） | CI 记录 / 本地 sha256 |
| `platform` | 目标平台（当前 `linux/amd64`） |
| `manifestDigest` | R2 记录的 index digest 与目标平台 manifest digest |
| `config`/`schema` 版本 | 配置与数据结构版本 |
| 验收结论 | R3 矩阵逐项结果（含失败的项） |

HF 侧：`FROM` 指 digest；factory reboot **前后各采一次证据**——`/health` 版本戳、三处门（父管理/邮箱/订阅）的实际行为、当前 digest。旧镜像没有版本戳时返回 `dev`/`unknown`，不得当成「已上线」。

## 6. 边界（当前未完成项，不冒充已晋级）

- 已在 DE-BERO 完成 Linux `node:22` 测试、四合一 Void Docker 构建与运行冒烟（含 `better-sqlite3` ABI、鉴权与 `SIGTERM`），以及 16 场景 2K 真机 UI 核验；但 **R4（保 digest 推 GHCR 回读）与 R5（HF 按 digest factory reboot）尚未执行**。
- `images.lock.json` 中 **5 个基础镜像与 `script-hub` commit 已写入实测 `pinned` 值**；`buildFrontend`（`docker/dockerfile:1`）与 5 项 release/git 上游（`sub-store-frontend`、`sub-store-core`、`static-curl`、`http-meta`、`mihomo`）仍为 `pending_pin_on_debero`，故当前不得宣称「全量上游依赖已锁定」。
- OCI 交接工具与 digest roundtrip 证据尚未取得；`/readyz` 的平台探针配置属运维侧，尚未配置。
