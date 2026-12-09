# Third Party Notices

本文件登记本仓直接复用或改写的第三方作品与许可义务。只写许可与归属事实，不含密钥、账号、私有仓内容或本机路径。

## WaftMail（UI 版式/交互与渲染安全参考 · Apache-2.0）

- 作品名：**WaftMail**（上游桌面应用显示名 `Waft`）
- 上游地址：<https://github.com/peng2132/WaftMail>
- 许可：**Apache License 2.0**（上游 `LICENSE` 为完整 Apache-2.0 全文，共 202 行；条款正文结束于 `END OF TERMS AND CONDITIONS`，其后是 Apache 官方附录模板）。上游元数据声明：`package.json` 的 `"license": "Apache-2.0"` 与 `src-tauri/Cargo.toml` 的 `license = "Apache-2.0"`。
- 固定参考提交：**`4d276588a055c15fb44a256f1a5af974dc8d05ea`**
- 上游作者署名（逐字取自上游 `src-tauri/Cargo.toml`）：`authors = ["Waft Team"]`
- 归属写法（引用本仓时统一用这一句）：

  ```text
  UI layout/interaction reference: WaftMail (Apache-2.0), https://github.com/peng2132/WaftMail,
  commit 4d276588a055c15fb44a256f1a5af974dc8d05ea, authors per upstream Cargo.toml ("Waft Team")
  ```

### 复用范围（只取这些）

只复用**纯 UI 版式/交互与渲染安全逻辑**，例如：列表/阅读器布局与分隔条、窄窗单栏切换、可撤销批量操作、外链/附件二次确认卡、邮件 HTML 清洗与追踪像素规则、暗色正文格式化、时间与头像调色等纯逻辑/CSS 资产。移植后这些文件属于本仓源码，仍受 Apache-2.0 §4 约束。

### 明确不复用（品牌与外壳）

- 产品名/显示名 `Waft`、安装器名与图标、应用标识 `app.waftmail.desktop`；
- Tauri / Rust 桌面外壳（含 macOS private API 相关配置）与任何安装器/签名产物；
- 上游的商标、服务名、产品名（Apache-2.0 §6 不授予商标权；本仓只在“说明作品来源”的合理范围内提及 WaftMail）。

CSS 自定义属性名一类带上游前缀的标识，移植时统一改名，既避免品牌混淆，也降低“看起来像 fork”的评审风险。

### Apache-2.0 §4 义务的落地方式

| 条款 | 要求 | 本仓怎么做 |
|---|---|---|
| **§4(a)** 向接收者提供许可证副本 | 分发衍生作品时须给出许可证副本 | 本文件正文下方**附 Apache-2.0 全文**（逐字取自上游固定提交的 `LICENSE`），随本仓一起分发。**说明**：本仓没有把上游 `LICENSE` 文件另存为单独文件，因此许可证副本的唯一载体就是本文件的附录——引用本文档时不要写成“仓内另有 LICENSE 文件”。 |
| **§4(b)** 被修改文件须带显著的“已修改”声明 | 每个被改过的上游文件都要标注 | 每个从 WaftMail 移植或改写的文件，文件头均带有 `Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes: <简述改动>` 声明；后续新增移植文件同样适用。 |
| **§4(c)** 保留源码形态中的版权/专利/商标/归属声明 | 保留上游源码里的声明 | 已核：上游源码（`src/`、`web/src/`、`src-tauri/src`）**没有**逐文件版权头或 SPDX 标识，因此没有可逐文件保留的行内声明；需保留的上游署名（作者 `Waft Team`、许可 `Apache-2.0`、固定 commit）集中登记在本节，**移植后不得删除或改写本节**。 |
| **§4(d)** 上游有 `NOTICE` 才需复制 | — | 上游固定提交的目录清单里**没有** `NOTICE` / `COPYING` 文件 → 本款不触发。若上游将来新增 `NOTICE`，再补复制。 |

补充事实（避免过度声明）：

- 上游 `LICENSE` 附录里的 `Copyright [yyyy] [name of copyright owner]` 是 Apache 官方模板的**待替换字段**（上游 LICENSE 原文即如此），不是版权缺陷，也不影响归属。
- WaftMail 自身的第三方依赖（编辑器/组件库/动效库/DOMPurify/clsx/tailwind-merge/@tanstack/react-virtual 等）的许可**本轮未逐一审计**：这不等于“有许可问题”，只等于“未核”；它们按各自 LICENSE 分发，不属于 Apache-2.0 归属范围，移植/发布前需按其 lockfile 与各包 LICENSE 做白名单比对。

### 已落地的衍生文件范围（当前工作树，均带文件头 §4(b) 声明）

以下全部位于 `components/clawemail/src/web/src/` 下，每个衍生或移植文件在各自文件头均带 Apache-2.0 §4(b) `Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea)` 声明（以各源码文件头为准）：

| 模块目录 | 覆盖范围与改动要点 |
|---|---|
| `styles/` (`index.css`, `compose.css`, `email-security.css`) + `styles.css` | 移植自 WaftMail `src/styles/index.css` 等样式表；剥离 Tauri 桌面分支，新增浏览器不透明兜底、移动安全区与 ClawEmail 配色令牌；统一 `--waftmail-*` → `--mail-*` |
| `assets/providers/*.svg`（13 枚）+ `components/ProviderIcon.tsx` | 复用 WaftMail 邮箱服务商图标资源并适配 ClawEmail 四类来源展示 |
| 核心壳与交互组件（`App.tsx`, `components/Sidebar.tsx`, `MessageList.tsx`, `ThreadDetail.tsx`, `FlowView.tsx`, `MailTodos.tsx`, `SnoozePopover.tsx`, `CommandPalette.tsx`, `ComposeModal.tsx`, `RichTextEditor.tsx`, `SettingsModal.tsx`, `SettingsRows.tsx`, `ListenersModal.tsx`, `LoginGate.tsx`, `ModalDialog.tsx`, `KeyCap.tsx`, `MailIcons.tsx`, `AiBubble.tsx`） | 复刻 WaftMail 三栏/两行顶栏/账号切换/星标/稍后/待办/逐封处理/液态玻璃工具条/写信与设置弹窗，彻底剥离 Tauri IPC，接入 ClawEmail `/api/*` 与方案 A 面板状态持久化及内置 AI 气泡 |
| 安全阅读与确认管线（`components/SandboxedEmailFrame.tsx`, `ExternalLinkConfirm.tsx`, `MailConfirmation.tsx`, `lib/security/*`） | 移植自 WaftMail 沙箱阅读器与清洗/追踪规则（33 家 vendor 规则 `trackerRules.ts`）；保留独立 `sandbox="allow-same-origin"`、CSP、DOMPurify、跨 iframe 外链拦截确认，标记属性统一 `data-waftmail-*` → `data-email-*` |
| 状态、动效与工具库（`store/uiStore.ts`, `hooks/useViewport.ts`, `components/motion/AnimatedNumber.tsx`, `PressButton.tsx`, `lib/avatarPalette.ts`, `cn.ts`, `keyboard.ts`, `layout.ts`, `motion.ts`, `reply.ts`, `shellMail.ts`） | 移植 WaftMail 前端状态、调色头像、快捷键与轻量动效，剥离 Tauri/Waft 品牌标识 |

品牌与外壳检查（全树核对）：无 `data-waftmail-*` 标记（已改 `data-email-*`）、无 `--waftmail-*` 变量（已改 `--mail-*`）、无 `@tauri-apps/` 调用或 Tauri 配置、无 Google Fonts 外链、页面标题为 ClawEmail；`WaftMail` 字样仅出现在 Apache-2.0 文件头归属声明与 `TRACKER_RULESET_SOURCE` 来源常量中。

## lza6/Search-2api

- Source: https://github.com/lza6/Search-2api
- License: MIT
- Usage: FusionSearch includes a maintained, minimal Search-2api-compatible FastAPI service under `services/search2api` for all-in-one deployments. Secrets such as `SEARCH_SH_COOKIE` are runtime configuration only.

## SearXNG

- Source: https://github.com/searxng/searxng
- License: AGPL-3.0-or-later
- Usage: FusionSearch all-in-one Docker Compose and Hugging Face images run SearXNG/LibreSearch as the local search engine and enable `format=json` in `deploy/searxng/settings.yml`.

## konbakuyomu/smartsearch

- Source: https://github.com/konbakuyomu/smartsearch
- License: MIT (https://github.com/konbakuyomu/smartsearch/blob/main/LICENSE)
- Copyright: the smartsearch authors
- Usage: query term extraction, query-relevant passage excerpting, and link/bibliography filtering adapted into `components/fusionsearch-mcp/src/evidenceExcerpt.js` (originally `src/smart_search/evidence.py`). MIT permits reuse with this attribution notice; no upstream warranty is provided.

## yoloshii/gigaxity-deep-research

- Source: https://github.com/yoloshii/gigaxity-deep-research
- License: MIT (https://github.com/yoloshii/gigaxity-deep-research/blob/main/LICENSE)
- Copyright: the gigaxity-deep-research authors
- Usage: reciprocal-rank fusion (RRF), budgeted synthesis formatting, progress heartbeat reporting, and structured LLM degradation classification adapted into `components/fusionsearch-mcp/src/evidenceExcerpt.js`, `components/fusionsearch-mcp/src/progressReporter.js`, `components/fusionsearch-mcp/src/fusionClients.js`, and `components/fusionsearch-mcp/src/providerHealth.js` (originally `src/search/fusion.py`, `src/synthesis/source_formatting.py`, `src/progress.py`). MIT permits reuse with this attribution notice; no upstream warranty is provided.

## 附录：Apache License 2.0 全文（WaftMail 固定提交 `4d276588a055c15fb44a256f1a5af974dc8d05ea` 的 `LICENSE` 逐字副本）

> 以下正文用于履行 Apache-2.0 §4(a)「向接收者提供许可证副本」，逐字取自上游固定提交的 `LICENSE`（未改写）。
> 其中 `[yyyy]`、`[name of copyright owner]` 等方括号字段是 Apache 官方附录模板的待替换占位，上游原文即如此。

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```
