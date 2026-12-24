# 小宝（dsh-xiaobao）

[![GitHub Release downloads](https://img.shields.io/github/downloads/zhishang-eng/dsh-xiaobao/total?style=flat-square)](https://github.com/zhishang-eng/dsh-xiaobao/releases)

> 装在 DSH 里的注意力收敛型助理：把「多个项目 + 一堆任务」收敛成**一次只做一个决定**。

源码与发布：[zhishang-eng/dsh-xiaobao](https://github.com/zhishang-eng/dsh-xiaobao)（MIT 许可）。npm 暂未上架，请用 Release 附件或源码安装。

## 它解决什么

人同时管几个项目时，真正稀缺的不是执行力，是注意力。小宝 不重复造任务管理器，而是在本机已有的任务看板（`dsh-taskboard`）、需求翻译流程（`dsh-taskboard-orchestrator`）之上补这些能力：

1. **统一入口**：侧边栏「小宝」，一个面板看全部项目；角标 = 等你拍板 + 该做。
2. **注意力分诊**：待验收（in_review）→ 等你拍板（其余等待项）→ 该做清单（todo + 待排期 backlog，按到期/优先级/最近活动排）→ 卡住在推进；只给 3 条焦点。
3. **就地处理**：卡片上直接「开始 / 搁置 / 备注」，不用跳回看板。
4. **一句话交办，需要时再深化**：面板或会话里一句话落成任务卡，保留原话、自动选项目、同名去重；默认 **只建卡**（不自动扫工作区、不调模型、不写评论）。显式把 `deepenMode` 设为 `auto` 才会在建卡后同步深化成六段稿（目标/现状/改动范围/涉及文件/验收/验证/风险）写回评论——模型读少量候选文件补全，超时/报错/不合规自动回落本地规则稿；C 类高风险仍交给看板需求翻译 gate 复核。
5. **自审查 + IM 摘要**：`bao_selfcheck` 检查数据新鲜度、计数一致性、blocked 是否有解释、IM 是否配置；新出现的待拍板/卡住项可推飞书或企业微信。
6. **子任务监管**：`bao_subtask` 按卡起一个「标准模式（可写）」子任务执行并监管（暂停 / 纠正 / 重跑 / 独立审核）；交付须独立审核 PASS 或用户明确授权验收。面板主区只列待处理/进行中记录，已通过或已验收的记录收进「已通过 N」按钮的独立页面，找新任务不再被旧通过记录压住；非执行中的记录可「删除」（二次确认），只删小宝面板里的运行记录，不改变任务卡和工作目录。
7. **会话时间线报告（按需）**：`bao_report` 把会话里有界摘录的最新进展压成一份落盘小结（最新进展 / 工具活动与报错 / 下一步），换会话或重启后仍能回答「刚才做到哪」；默认不自动生成、不实时跟进，用户明确要报告时用 `bao_report action=generate`。模型可选补写，不可用时自动回落规则稿。
8. **本地知识库与历史回填（v0.14）**：`bao_knowledge` 把确认过的事实/决策/偏好/风险/待办写成可独立阅读的结论，按项目和关键词跨会话召回；每次时间线报告自动沉淀有效结论为该会话最新一条进展。`action=consolidate` 从报告库与历史备份逐份抽取有效结论回填为独立进展，不覆盖滚动进展或显式记忆、重复调用幂等；`compact:true` 清理无结论旧报告前先备份。数据只在本机，不联网、不依赖向量库。

## 给别人的 30 秒上手

1. `plugin_manager install_bundle → <本目录或发布包>`；
2. `plugin_manager set_plugin target=include:bao enabled=true`；
3. 侧边栏点「小宝」。**没有看板也能用**：`auto` 探测不到 47825 时会落到本地清单，同样能分诊、交办、就地改状态；
4. 想接看板：装 `dsh-taskboard` 后保持 `backend: auto` 即可，无需改代码。

## 安装

本仓库已是一个 DSH bundle。先取得插件目录，二选一：

- 下载 [v0.26.0 Release 附件 dsh-xiaobao-0.26.0.tgz](https://github.com/zhishang-eng/dsh-xiaobao/releases/download/v0.26.0/dsh-xiaobao-0.26.0.tgz)，解压到任意目录；
- 或 `git clone https://github.com/zhishang-eng/dsh-xiaobao.git`。

发布附件只包含运行所需文件（`lib/`、`locale/`、`icon.svg`、`cordis.patch.yml`、`README.md`、`CHANGELOG.md`、`LICENSE`、`scripts/bao-backup.mjs`）；测试、出厂检验与发布脚本只保留在源码仓库中。

再以本机 link 方式装：

```
plugin_manager install_bundle → <解压或克隆下来的 dsh-xiaobao 目录>
plugin_manager set_plugin target=include:bao enabled=true
```

如果你已经在本机参与开发（目录就是原工作目录），直接指向它即可：

```
plugin_manager install_bundle → E:\zaowu\DSH_bao
plugin_manager set_plugin target=include:bao enabled=true
```

装好后执行 `plugin_manager set_plugin target=include:bao enabled=false` 再 `enabled=true` 重载插件（或重启 DSH）使新工具、路由与 preset 生效；面板本身刷新页面即可。

## 兼容性与发布（v0.26.0）

### DSH 兼容矩阵

| DSH 版本 | 状态 | 验证环境 / 依据 |
|---|---|---|---|
| `0.3.0-rc.4` | ✅ 历史已验证 | v0.24.0 于 2026-12-22 在 Windows / DSH Desktop 0.3.0-rc.4 热重载并通过 `bao_selfcheck`；v0.25.0 本次未在 rc.4 复测，仅放宽引擎上界并增强版本检测 |
| `0.4.0-alpha.1` | ✅ 已验证 | Windows / DSH Desktop 0.4.0-alpha.1（2026-12-24）：`plugin_manager set_bundle target=dsh-xiaobao enabled=false → true` 热重载成功；`bao_selfcheck` 返回 v0.25.0 · 通过（preset「小宝」已注册、存储 9 个组件健康、企微 online）；`node verify.mjs` 7 项通过（232 单测） |
| `< 0.3.0-rc.4` | ❌ 不支持 | `engines.dsh` 下限 |
| `0.3.0-rc.5` 至 `0.3.0`（含其它 0.3.0 预发布/正式版） | ⚠️ 引擎范围允许但未实测 | 升级宿主后先跑 `node verify.mjs` 与真实加载冒烟，再更新本矩阵 |
| `0.4.0-alpha.2` 及更高 0.4 版本（含正式版） | ❌ 不在支持范围 | `engines.dsh` 上限 `<0.4.0-alpha.2`，只声明本次实测的 `0.4.0-alpha.1` |

CI 在 Ubuntu 与 Windows、Node 22 上执行 `node verify.mjs` 与 `node scripts/release-check.mjs`（静态发布门禁），并另跑一次干净检出打包 + 解包注册/健康接口冒烟。`verify.mjs` 读取运行时版本的顺序是：`DSH_RUNTIME_VERSION` 环境变量 → `DSH_INSTALL_DIR/package.json`（可读时）→ DSH 会话内 `$DSH_HOME/dsh-runtimes/dsh-primary-runtime/runtime.json` 的 `desktopVersion` → `dsh --version`，避免被 PATH 上残留的旧 `dsh` CLI 误判。DSH Desktop 的安装目录位于 `app.asar` 内，普通 Node 读不到时 `verify.mjs` 会用 `DSH_NODE_EXECUTABLE` 以 `ELECTRON_RUN_AS_NODE=1` 读取包内 `package.json`，因此不会再被陈旧的 `runtime.json`（仍记 `0.3.0-rc.4`）误判。

v0.23.1 的真实验证：在 Windows DSH Desktop `0.3.0-rc.4` 上，本地 link 插件经 `plugin_manager set_bundle target=dsh-xiaobao enabled=true` 热重载生效，`bao_selfcheck` 报 `v0.23.1 · 通过`、存储 9 个组件健康、企微 `online`。v0.23.1 不沿用 v0.23.0 基于旧版 `dsh` CLI `0.1.1-rc.2` 的干净临时 profile 冒烟结论；该历史结论仅属于 v0.23.0，v0.23.1 当时的 `engines.dsh` 为 `>=0.3.0-rc.4 <0.4.0-0`。

v0.24.0 的验证状态：源码工作区 `node verify.mjs` 7 项通过（单测 232 项全部通过），`node scripts/check-encoding.mjs` 与 `node scripts/release-check.mjs` 静态门禁通过；2026-12-22 真机热重载（`plugin_manager set_plugin enabled=false → true`）后 `bao_selfcheck` 返回 `v0.24.0 · 通过`，storage 9 个组件健康、企微 online；工具守卫/输出哨兵在「小宝」preset 真实会话里的越权与防注入验收仍需新开会话人工确认。

v0.25.0 的验证状态（2026-12-24，Windows DSH Desktop `0.4.0-alpha.1`）：`engines.dsh` 调整为 `>=0.3.0-rc.4 <0.4.0-alpha.2`，解除 `incompatible-version` 拦截；`plugin_manager set_bundle target=dsh-xiaobao enabled=false → true` 热重载成功，`bao_selfcheck` 返回 `v0.25.0 · 通过`（preset「小宝」已注册、storage 9 个组件健康、企微 online）；`node verify.mjs` 7 项通过（232 单测全部通过，engines 检测到 `dsh=0.4.0-alpha.1` 并满足新范围）。对照 0.4.0-alpha.1 源码确认所用的 `agents.create`、`presets.resolve/mount`、`tools.register/guard`、`session/event` 与 `sessions.snapshotEvents` 接口仍在；`bao` preset 内真实会话的工具守卫/输出哨兵验收仍需人工确认。v0.25.0 尚未提交 tag 或打包 GitHub Release 附件。

v0.26.0 的验证状态（2026-12-24，Windows DSH Desktop `0.4.0-alpha.1`）：源码级验证 `node --test test/*.test.mjs` 234 通过 / 0 失败、`node scripts/check-encoding.mjs` 通过、`node verify.mjs` 7 项通过；orchestrator `node --test test/*.test.mjs` 47 通过 / 0 失败。实机热重载：`plugin_manager set_bundle target=dsh-xiaobao enabled=false → true` 应用成功，`bao_selfcheck` 返回 `v0.26.0 · 通过`（preset 已注册、存储 9 个组件健康、企微 online）；`plugin_manager set_bundle target=@local/dsh-taskboard-orchestrator enabled=false → true` 应用成功。尚未用真实人类批准卡走完整闭环（AI 不能代点批准），需人工实测一次「批准 → 自动执行」。

### 发布流程（维护者）

1. 更新 `package.json` 版本、`lib/index.mjs` 的 `VERSION`、`README.md` 安装链接/版本记录与 `CHANGELOG.md`，然后运行 `node verify.mjs`。
2. 提交并创建 tag：`git add -A && git commit -m "vX.Y.Z: ..." && git tag vX.Y.Z`。
3. 运行 `npm run release:tag`：要求工作区干净且 tag 指向 HEAD；从该提交的干净 worktree 打包，产物写入 `dist/vX.Y.Z/dsh-xiaobao-X.Y.Z.tgz` 并生成 `SHA256SUMS.txt`；同时解包到临时目录做工具/路由注册与 `/api/dsh-bao/health` 冒烟。
4. 把 tgz 与 `SHA256SUMS.txt` 作为 GitHub Release `vX.Y.Z` 的附件上传。
5. 保留上一版本 tag 与 Release 附件用于回滚；升级宿主后先复跑矩阵，再修改 `engines.dsh` 上限。

## 后端矩阵（v0.5）

小宝不把看板当硬依赖：三种后端，一个开关。

| backend | 依赖 | 什么时候用 |
|---|---|---|
| `auto`（默认） | 无；启动时探测看板 HTTP | 通用。有看板连看板，没有就用本地清单 |
| `local` | 无 | 沙盒、别人机器、离线；数据在 `~/.dsh/storages/dsh-bao/tasks.json` |
| `taskboard` | `dsh-taskboard` 在 47825 运行 | 你本机这种「看板是唯一事实源」的场景 |

> 看板曾经连上过、只是临时不可达时：面板保留上一次快照并标「看板暂时不可达」，不会切成空清单；
> 只有从未连上过看板的新环境才落到本地清单，并显示安装引导。
> 开关只选后端，不会自动装依赖。缺看板时面板给一句可复制的安装提示，安装仍走官方 `plugin_manager`——插件运行时装包既不安全也不可靠。

## 小宝模式（v0.6）：专用 Agent preset

装好后，新会话选 Agent 时会多一个「小宝」模式（loader row `preset-bao`）。它和标准模式共用同一份看板数据，但工具面是收敛的，并由同 bundle 的 `dsh-xiaobao/guard`（loader row `bao-guard`）在 preset 作用域内强制：

| | 标准模式 | 小宝模式 |
|---|---|---|
| 分诊 / 交办 / 子任务监管工具 | `bao_triage` / `bao_intake` / `bao_selfcheck` / `bao_subtask` | 同左（宿主注册，两种模式都在） |
| 编码工具（bash / pwsh / edit / grep…） | 有 | 无 |
| 文件 | 读写 | 只读 `read`（写/改/跑命令/结束进程/派生子代理会在工具守卫处被拒绝） |
| 特殊 token 输出 | 无守卫 | 跨 chunk 哨兵：一旦模型输出混入工具调用特殊 token（如 `<｜DSML｜`、`<|im_end|>`），立即中止本轮 |
| 角色 | 编码 agent | 注意力助理：先给结论，再给证据；要落地实现就按卡起标准模式子任务并监管 |

用法：开会话时选「小宝」，它就只做分诊、交办、汇报和监管；自己仍然不改代码，要落地实现时用 `bao_subtask` 按卡启动「标准模式（可写）」子任务并监管，或者切回标准模式把卡号丢进去。

> preset 由本 bundle 的 `cordis.patch.yml` 第二个 `- insert:` 块声明。改完执行 `plugin_manager set_plugin target=include:preset-bao enabled=false` 再 `enabled=true` 生效。

## 配置（`cordis.patch.yml` 的 row config）

| 键 | 默认 | 说明 |
|---|---|---|
| `backend` | `auto` | `auto` 探测看板、不可达则落本地；`local` 只用本地清单；`taskboard` 强制看板 |
| `apiBase` | `http://127.0.0.1:47825` | 任务看板 HTTP API |
| `pollMinutes` | `5` | 宿主后台刷新分诊快照的间隔（分钟）；面板空闲时最多每 30 秒拉一次，有活跃子任务时加快到每 5 秒 |
| `staleHours` | `24` | blocked 超过多久算「卡住」 |
| `wipLimit` | `2` | 每项目同时在推进的上限，超出记风险 |
| `focusLimit` | `3` | 焦点区最多展示几条 |
| `waitingStaleHours` | `72` | 等你拍板的卡超过多少小时标为「陈旧等待」并降权：不占焦点、仍在注意力列表；按最近活动（blocked 评论）或更新时间计龄 |
| `imWebhook` | `空` | 飞书/企业微信机器人 webhook；支持 `feishu` 文本消息与企微 `msgtype=text` |
| `digestEnabled` | `true` | 是否每天定时推每日简报 |
| `digestTime` | `08:30` | 每日简报推送时刻（本地时间 HH:MM） |
| `notifyOnDone` | `true` | 卡完成时是否推一条完成播报 |
| `notifyOnSubtask` | `true` | 子任务通过审核 / 需修改 / 失败 / 超时 / 待审核时是否推 IM |
| `wecomBotId` | `空` | 企微智能机器人「长连接」BotID |
| `wecomBotSecret` | `空` | 企微智能机器人「长连接」Secret（与 URL 回调的 Token/AESKey 不是同一套） |
| `wecomAllowUsers` | `空` | 允许下指令的企微 userid，逗号分隔；空=不限制 |
| `wecomUrl` | `空` | 覆盖长连接地址，默认官方地址，一般不用填 |
| `subtaskAutoReview` | `false` | 子任务完成后是否自动起独立审核会话；默认停在 `awaiting_review`，由用户 `action=review` 发起 |
| `reviewPreset` | `bao` | 独立审核会话使用的 agent preset |
| `subtaskReviewTimeoutMinutes` | `15` | 独立审核会话的超时分钟数 |
| `subtaskTimeoutAutoContinue` | `false` | 子任务超时后是否自动从断点续跑（新起一次运行，带入上次结果/证据与卡片简报）；默认等人工处理 |
| `subtaskTimeoutMaxContinuations` | `1` | 连续超时自动续跑次数上限；用完后再超时保持 `timed_out` 等人工处理 |
| `subtaskTimeoutContinueDelayMs` | `1500` | 超时到自动续跑启动前的等待毫秒数（上限 10 分钟）；等待期间 `pause` 或手动 `rerun` 会取消等待中的自动续跑；等待到期时间随运行记录落盘，插件重载后按原到期时间恢复 |
| `subtaskProgressMs` | `20000` | 子任务执行中「实时进度」评论的最小间隔（毫秒）；`0`=不按时间节流（仍按进度签名去重）。也可用环境变量 `DSH_BAO_SUBTASK_PROGRESS_MS` 覆盖 |
| `deepenMode` | `rules` | 默认只建卡、不深化；显式设 `auto`=建卡后让模型深化六段稿（失败回落规则稿），`rules`/`off`=只建卡不深化 |
| `deepenProvider` | `空` | 深化用模型提供方；空则跟随宿主默认模型 |
| `deepenModel` | `空` | 深化用模型；空则跟随宿主默认模型 |
| `deepenTimeoutSeconds` | `45` | 模型深化超时（秒），超时回落规则稿 |
| `timelineReportsEnabled` | `false` | 兼容旧开关；默认不自动生成/不实时跟进，用户可手动开启 |
| `timelineReportAuto` | `false` | 兼容旧开关；默认不自动生成 |
| `timelineRealtimeEnabled` | `false` | 初始实时跟进开关（默认关；重启后以持久化的用户开关值为准） |
| `timelineRealtimeMode` | `rules` | 实时跟进默认 `rules`=只出规则稿，不调用模型；`auto` 才让模型补摘要，失败回落规则稿 |
| `timelineRealtimeDebounceMs` | `800` | 实时跟进去抖窗口（毫秒，范围 20–10000），合并同一窗口的连续进展 |
| `timelineReportMode` | `auto` | 手动/工具生成的模式：`auto`=模型可用时补摘要，失败回落规则稿；`rules`=只用规则稿 |
| `timelineReportProvider` | `空` | 时间线摘要用模型提供方；空则跟随宿主默认模型 |
| `timelineReportModel` | `空` | 时间线摘要用模型；空则跟随宿主默认模型 |
| `timelineReportTimeoutSeconds` | `25` | 模型摘要超时（秒，范围 3–120），超时回落规则稿 |
| `timelineMaxReports` | `100` | 最多保留的报告份数（范围 1–500） |
| `knowledgeAutoCapture` | `true` | 时间线报告生成后是否自动沉淀该会话最新进展到知识库 |
| `knowledgeMaxNotes` | `500` | 知识库最多保留的条目数（含归档，范围 50–2000），超限先淘汰最旧自动进展 |
| `failureRecoveryEnabled` | `false` | 回合因可恢复临时错误失败后，是否自动在原会话续跑；默认不自动重试 |
| `failureRecoveryMaxAttempts` | `3` | 同一会话连续自动续跑的次数上限（范围 1–10）；人工发消息后计数重置 |
| `failureRecoveryDelaySeconds` | `15` | 首次续跑前的退避秒数（范围 1–600），之后每次翻倍 |
| `failureRecoveryMaxDelaySeconds` | `120` | 退避上限秒数（范围 5–3600） |

## 凭据

企微 BotID/Secret 与群机器人 webhook 不再写进 profile 配置，默认读 `~/.dsh/storages/dsh-bao/secrets.json`（ACL 仅当前用户）；配置文件只留非敏感项。

## 企业微信指令（v0.4）

1. 企微后台 → 工作台 → 智能机器人 → 选中机器人 → API 模式 → 连接方式选「长连接」→ 复制 **BotID + Secret**。
2. 填进 profile 的 `bao.config.wecomBotId / wecomBotSecret`，重载插件；`bao_selfcheck` 的 `wecom` 从 warn 变 pass。
3. 在企微里先给机器人发一句话（例如「看板」）——第一条必须由你发起；之后它才能主动发消息。

指令：`看板`、`开始 <卡号>`、`状态 <卡号>`、`交办 <项目>：<一句话> 验收：<标准>`、`帮助`。

## 给 agent 的工具

- **`bao_triage`**：返回全局（或单项目）分诊：`counts / focus / todos / attention / blocked / byProject / risks / snoozed`。用户问「先做哪个 / 有什么等我 / 有没有卡住」时用。`in_review` 卡进入待验收并计入待拍板；超过 `waitingStaleHours` 的等待项标为陈旧等待并降权（仍是等待项，不消失）；`blocked` 单列且不占焦点；`backlog` 与 `todo` 进该做清单（`backlog` 标「待排期」）。`action=snooze`（`task` 传卡号，`hours` 默认 24、范围 1–720，可带 `reason`）把某张等待卡静音若干小时，只影响分诊与提醒、不改卡片状态，到期自动恢复；`action=unsnooze` 手动恢复。
- **`bao_intake`**：把一句话交办变成任务卡。参数 `request`（必填，用户原话）、`project`、`title`、`acceptance`；同项目同名未完成卡不会重复创建。默认只建卡（`brief` 为 `null`、不调模型、不写评论）；只有 `deepenMode=auto` 时才同步深化六段稿写回评论。
- **`bao_selfcheck`**：自审查。返回 `ok / version / checks[] / counts`，其中 `im` 为 warn 不算失败。
- **`bao_subtask`**：按卡启动并监管「标准模式（可写）」子任务。`action` 可选 `start / status / output / correct / pause / delete / rerun / review / accept`；参数 `task`（卡号）、`runId`、`cwd`、`timeoutMinutes`（默认 20 分钟、硬上限 2 小时）、`timeoutSeconds`、`mode=standard`、`prompt`、`text`、`note`、`reason`、`autoReview`、`tail`、`authorizedByUser`、`authorization`。`delete` 仅删非执行中的运行记录，不改任务卡/评论/文件。执行提示要求分阶段推进、每个阶段收口写「阶段小结」，并鼓励把可并行的独立部分用同一条助手消息里的多个 `subagent` 调用拆给真子智能体；子智能体仍活跃时父回合 yield 不算完成，要等全部结算且父回合汇总出新结果后才进入审核。单次超时默认 20 分钟、硬上限 2 小时；默认 **不自动起审核、不自动续跑**（`autoReview`/`subtaskAutoReview`、`subtaskTimeoutAutoContinue` 显式打开），执行完停在 `awaiting_review` 等用户 `action=review`；打开超时续跑时次数可配置（自动续跑最多 2 次），等待期间 `pause` 或手动 `rerun` 会取消等待中的自动续跑，等待中的续跑到期时间落盘，插件重载后按原到期时间恢复，已到期的会立即排队续跑。详见上方 v0.8 / v0.10.1 / v0.15.1 / v0.20.0 / v0.20.1 / v0.21.0 说明。
- **`bao_report`**：会话时间线报告。默认不自动生成、不实时跟进；`action=generate`（默认，可选 `sessionId`、`force`）立即生成或返回最近报告；`action=list` 看最近报告与有新进展的会话（可选 `limit`）；`action=latest` 看最近一份（可按 `sessionId` 过滤）。模型失败不报错，回落规则摘要在文本中注明原因。
- **`bao_knowledge`**：本地跨会话知识库。`action=remember` 写入/更新（`kind、project、title、content、tags、supersedes`）；`action=recall` 关键词召回（`query、project、kind、limit`，默认 8 条、最多 50 条）；`action=archive` 按 `id` 归档并给可选 `reason`；`action=consolidate`（可选 `compact`，默认 true）合并当前报告库与同目录历史备份，逐份报告抽取有效结论独立回填（超大报告按块续存、幂等去重、不覆盖滚动进展或显式记忆、旧合并稿归档不删），随后清理前先备份再清无结论旧报告。每个会话的时间线进展自动沉淀，无需手动重复记。

系统提示段（order 207，所有模式共享）约定：交办先确认项目与验收再建卡、默认只建卡；汇报用「卡号 + 一句话标题 + 卡了多久」；一次只抛一个待决定问题；被问「小宝还准不准」时先跑 `bao_selfcheck`；被问以前定过什么先 `bao_knowledge action=recall` 再回答。只读硬边界只在「小宝」模式生效（由 `bao-guard` 强制），标准模式仍可直接改代码。

## HTTP 接口（仅 loopback）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/dsh-bao/triage?project=<名称或 id>` | 分诊结果（含 `subtasks` 子任务列表与 `recovery` 失败续跑概况） |
| POST | `/api/dsh-bao/intake` | `{request, project?, title?, acceptance?}` 建卡 |
| GET | `/api/dsh-bao/task?id=<卡 id 或卡号>` | 单卡 + 最近一条需求翻译稿 |
| POST | `/api/dsh-bao/action` | `{id, action:'status', status}`、`{id, action:'comment', text}`，或 `{id, action:'snooze', hours?, reason?}` / `{id, action:'unsnooze'}`（静音只影响分诊，不改卡） |
| GET | `/api/dsh-bao/selfcheck` | 自审查结果 |
| GET | `/api/dsh-bao/health` | 插件与看板连通状态；`version`、`storageOk`、`storage.components` 给出各组件的存储状态/最近备份时间 `lastBackupAt`/降级原因，`storage.lastBackupAt` 为最近一次成功备份时间 |
| GET/POST | `/api/dsh-bao/storage` | GET 列出关键数据项的备份/损坏/恢复前快照/降级/写锁状态（不暴露本机路径与备份文件名）；POST 仅支持 `{action:'export'}` 写出备份包。导入、恢复备份与清理历史不允许在运行中的面板执行，请停用 DSH 后走 `scripts/bao-backup.mjs` |
| POST | `/api/dsh-bao/notify-test` | 发一条测试 IM 通知 |
| GET/POST | `/api/dsh-bao/subtask` | GET 查子任务状态 / 列表；POST `{action, runId/task, ...}` 白名单动作（暂停 / 删除记录 / 纠正 / 重跑 / 审核 / 启动），拒绝 `accept`；`delete` 只删非执行中的记录 |
| GET/POST | `/api/dsh-bao/timeline-reports` | GET `?limit&sessionId` 查报告、会话与 `realtime` 状态；POST `{action:'generate'|'latest', ...}` 或 `{action:'realtime', enabled:boolean}` 切换实时跟进 |
| GET/POST | `/api/dsh-bao/knowledge` | GET `?query&project&kind&limit` 只读召回；POST `{action:'remember'|'recall'|'archive'|'consolidate', ...}`，只透传白名单字段（title/content/kind/project/tags/supersedes/query/limit/id/reason/compact）；`consolidate` 从当前报告库与同目录 `history-*.json` 备份逐份回填、默认清理无结论报告前先备份 |
| GET/POST | `/api/dsh-bao/recovery` | GET `?limit` 查失败续跑概况（状态/次数/错误/下次续跑时间）；POST `{action:'cancel', sessionId}` 取消该会话等待中的一次续跑并重置计数 |

非 loopback 请求一律 403。写操作包括：建卡、改状态、加评论、发通知、知识写入/归档，以及子任务的启动/暂停/删除记录/纠正/重跑/审核与运行快照落盘。

## 数据与降级

- **统一存储层（v0.22）**：关键 JSON 数据（任务清单、静音、IM 去重、子任务运行记录与简报审批账本、时间线报告、知识库、失败续跑记录）统一经 `lib/json-store.mjs` 落盘：临时文件→fsync→原子 rename→目录同步，保留最多 5 份轮转备份；写入前后校验、同目录文件锁与内容指纹双重并发保护（多窗口/多实例后写者被拒，不覆盖先写者）。主文件损坏/截断/空/乱码时隔离为 `*.corrupt-<时间>`，自动从最近一份通过校验的备份恢复；无有效备份则进入 `degraded`（记录 `*.degraded` 标记，重载后仍保持），拒绝写入空库，`bao_selfcheck`、`/api/dsh-bao/health` 与面板明确告警。写失败（如磁盘满、只读）上抛错误并保留内存中的新数据，不静默丢数据。
- **恢复与降级行为**：每次损坏后的隔离副本保留在同目录；备份文件名 `*.bak-<时间>-<随机>`，健康检查 `lastBackupAt` 显示最近成功备份时间。自动恢复会采用最近的有效备份（可能比损坏前的最后一次写入略旧）；要手工回滚，停掉插件后把选定的 `.bak-*` 复制回主文件路径再启动即可（主文件缺失时下次加载也会自动寻找有效备份）。处于 `degraded` 的 store 在有有效备份且重载后会自动恢复并解除标记。手工回滚可用 v0.23 的 `node scripts/bao-backup.mjs restore <数据项> --latest` 代替，它会保留恢复前现场并清除对应降级标记。
- **数据工具箱（v0.23）**：面板「数据与备份」显示各关键数据的备份份数、隔离损坏文件、降级与写锁状态，可导出备份包到 `~/.dsh/storages/dsh-bao/exports/bao-export-<时间>.json`；备份包包含任务、知识库、审批账本等明文数据，**不包含** `secrets.json`、`wecom.log` 与可重建缓存 `triage.json`，请妥善保管不要提交到仓库。停用 DSH 后可在插件目录运行：

  ```
  node scripts/bao-backup.mjs list
  node scripts/bao-backup.mjs export [--out <备份包.json>]
  node scripts/bao-backup.mjs import <备份包.json>
  node scripts/bao-backup.mjs restore <数据项> [备份文件名 | --latest]
  node scripts/bao-backup.mjs cleanup [--keep <每类保留份数>] [--apply]
  ```

  数据项：`tasks, snoozes, digest, notified, subtasks, briefApprovals, knowledge, timeline, failureRecovery`。`import` 先整包校验（未知/重复项、坏 JSON 一律在写前拒绝），再保存导入前快照到 `pre-import/`，然后逐项原子写入，中途失败回滚已写入项；`restore` 只接受该数据项自己的 `.bak-*` 轮转备份（拒绝路径穿越与他项文件），恢复前把当前主文件留为 `<主文件>.pre-restore-*`；`cleanup` 默认只看不删，只清理超出每类保留份数的 `.corrupt-*`、`.pre-restore-*` 与 `pre-import/` 快照，**永不触碰主文件、`.bak-*`、`.degraded` 或知识/报告历史备份**。目标存在写锁时导入/恢复被拒绝；写操作会追加到 `storage-audit.jsonl`（不记数据正文）。导入/恢复完成后重启 DSH 或重载插件再查看。旧版本残留的手工 `.bak-*` 文件仍可继续用 `list` 查看、用 `restore` 恢复。
- 分诊快照落盘：`~/.dsh/storages/dsh-bao/triage.json`；等待项静音：`~/.dsh/storages/dsh-bao/snoozes.json`（只存 taskId → until / reason，不改任务卡，加载时丢弃已过期记录）；IM 去重键：`~/.dsh/storages/dsh-bao/notified.json`；子任务运行快照：`~/.dsh/storages/dsh-bao/subtasks.json`（重启后未结束的运行标 `interrupted`，可重跑；超时自动续跑的到期时间随运行记录落盘，重载后按原到期时间恢复，已到期的会立即排队续跑）；时间线报告：`~/.dsh/storages/dsh-bao/timeline-reports.json`（最多保留 100 份）；失败续跑记录：`~/.dsh/storages/dsh-bao/failure-recovery.json`（重启后上次未发出的等待中续跑不会补发，标为 `cancelled`）。
- 知识库：`~/.dsh/storages/dsh-bao/knowledge.json`（压缩结论，有效与归档合计默认最多 500 条；超限先淘汰时间线自动进展，再淘汰最旧的显式记忆/归档），时间线自动进展和显式记忆同文件、互不依赖。`action=consolidate` 会读取报告同目录全部 `timeline-reports.history-<UTC时间>.json` 备份与当前报告，合并去重后逐份回填；历史条目的 `source.sessionId / reportId` 用于溯源，标题形如 `历史进展：<会话或项目> · <本地时间>`。清理备份仍在同目录，确认无误后可自行归档；备份本身不是知识库，不会被直接召回，只有回填后的结论才会进入知识库。
- 看板不可用：工具与面板返回错误并保留上次快照；不会阻塞会话。
- `dispatchEnabled=false`（默认）时，交办只建卡不自动执行；看板侧执行依赖 `dispatchEnabled=true` 的 orchestrator。小宝自己的子任务走 `bao_subtask`（按卡启动标准模式会话），与看板 orchestrator 互斥：卡片已 in_progress 或带运行中标签时小宝拒绝派单。
- 子任务运行记录超过 50 条时，小宝把最旧的**非活跃**记录追加到同目录 `~/.dsh/storages/dsh-bao/subtasks-archive.jsonl`（每行一条完整记录，按 `runId` 幂等，不重复归档），只保留最近 50 条在活动索引。归档只读、不自动恢复，`status` / `output` 会带 `archive: {count, lastArchivedAt}`；需要溯源时可直接读取该 JSONL。

## 边界（诚实版）

- 不做第二套任务库或翻译器；看板仍是任务状态的事实源。小宝能按卡启动标准模式子任务（`bao_subtask` / 面板「派小宝干」），但卡片已被外部 worker 占用时拒绝重复派单；交付进入 done 必须经独立审核会话判定 PASS 或用户明确授权验收。
- **深化**：默认 `deepenMode=rules` 只建卡、不再自动深化；显式 `deepenMode=auto` 才会由模型读最多 3 个候选文件节选补全六段稿，但上限严格——不是 agent 级仓库调研，真正的仓库调研仍由 C 类 gate 的会话完成。模型不可用/超时/输出不合规时回落规则稿，建卡不受影响。
- **独立审核不是自动化测试**：审核会话默认用只读 `bao` 预设，没有 shell，只能读工作目录文件、卡片、执行者汇报与会话提取的证据（命令、输出摘要），不能亲自复跑验收命令或确认测试现场。PASS 表示可读证据与产物足以支持验收；证据不足时审核提示要求给 `REVIEW: CHANGES`。若需要「亲自跑命令」的验收，目前仍需人来做或等后续专用只读执行预设。
- **范围护栏是静态核对，不是沙箱**：v0.19 只在独立审核 PASS 后，按已批准简报的 `writeScopes` 核对执行者发起过的写入/修改/删除目标（结构化工具参数 + 尽量解析常见 shell 写命令/重定向/patch 文本）。越出工作区、越出 writeScopes，或解析不到动态路径（变量拼接）都会阻止自动进 `done`；没有已批准简报、writeScopes 缺失/为空/越出工作区也会标 `scope_unverified`。只按已记录的调用证据核对，不检查未经过工具的外部改动，也覆盖不了一切 shell 语法；解析不到时宁可标未核实，不假装通过。读操作不是写入目标；系统临时目录中的临时文件可豁免（工作区本身位于临时目录时不会整体豁免）。范围核对不替代只读审核，两者都通过才自动完成。
- **时间线报告只覆盖本进程加载后见到的会话事件**：本进程 `session/event` 缓冲上限 30 个会话 × 600 条；重启后旧报告仍在，但历史事件需要宿主 `sessions` 服务仍能提供 `snapshotEvents()` 才能重新摘录。**实时跟进默认 `timelineRealtimeMode: rules`，只出规则摘要、不调用模型、不外发文本**；手动/工具 `generate` 默认 `timelineReportMode: auto`，会把有界摘录发给所选模型（可能含助手文本与工作目录路径），不想外发就设 `timelineReportMode: rules` 或指向本地 Ollama。实时跟进只监听本进程已加载会话的事件，不轮询、不重放历史；关闭面板或应用期间不会追补，重新加载后该会话要等下一回合的最终答复/异常结束（或手动总结 / 关闭再打开实时开关按游标补排）才会更新。报告是辅助回忆，不等于完整审计日志。
- **知识库的边界**：只存压缩结论、不是聊天全文检索；召回是本地关键词匹配（多词 OR 累加），没有向量、没有语义理解；显式记忆依赖 agent 按系统提示在合适时机调用 `bao_knowledge`，不会自动从每轮聊天抽取所有事实；自动进展只在时间线报告成功生成时沉淀（`onReport`），不是独立的事件监听。历史报告不会自动同步：需要时显式调用 `bao_knowledge action=consolidate`（或 HTTP POST），从当前报告库与同目录历史备份逐份回填并可选清理噪声报告；清理只动当前报告库且先备份，不触碰显式记忆，也不改历史备份。回填会新增大量条目，受 `knowledgeMaxNotes` 容量上限约束；大量重复旧结论会按归一化文本去重，但不同报告里的相似结论仍分别保留。脱敏正则只覆盖常见凭据形态，不是全量 DLP。修改/归档只在本机 JSON 生效，不参与任务看板状态。
- **自动选项目按宿主进程 cwd 匹配**：DSH 宿主 cwd 不是会话工作区时（例如桌面版），`auto` 会回退到「全局」；面板下拉可显式选项目，agent 工具可显式传 `project`。
- 面板依赖 DSH 侧边栏/中间列 DOM；结构大改时入口可能暂时消失，自愈观察器会重挂，但工具与路由不受影响。
- 不做移动端；群机器人 webhook 只做单向摘要推送（待拍板/卡住/完成播报/子任务状态变化），双向指令走企微智能机器人长连接（v0.4）。
- **企微长连接只能被动回复**：用户不发消息，机器人不能主动开口（官方限制）；主动通知走群机器人 webhook，不要混用。
- 企微同一机器人只允许一条长连接，新连接会踢掉旧的；切到长连接后，原来的 URL 回调 Token/AESKey 作废。
- 企微指令 `开始` 只是把卡推进 `in_progress`，真正执行依赖看板 orchestrator（`dispatchEnabled=true`）；小宝自己的执行走 `bao_subtask`。
- **失败自动续跑不是万能重试**：只对可识别的临时错误（网关流错误/退化、限流、超时、连接中断等）自动续跑；用户中止、上下文超限、鉴权/参数错误、`max-tokens` 等不会续跑。连续失败达到上限、命中繁忙会话、插件重启后都不会自动重发或跨重启续跑，只保留记录等人工处理。
- **子任务超时自动续跑是另一套机制**：只在运行因超过 `timeoutMinutes` 被暂停后生效；默认关闭（`subtaskTimeoutAutoContinue=false`），显式开启后才自动新起一次运行并从断点继续（带入上次结果、证据、纠正与已批准简报），不是对失败回合的重试；次数上限用完后保持 `timed_out` 等人工处理；等待续跑的到期时间落盘，插件重载后会按原到期时间恢复等待，已到期的立即排队续跑，不会因重载被标成取消。执行提示里的「分阶段推进/阶段小结」是行为约定，不是范围护栏或验收替代，最终仍须独立审核与范围核对。
- **工具守卫与输出哨兵只在「小宝」preset 内生效**：`dsh-xiaobao/guard` 由 preset 插件列表加载，按 preset 作用域拒绝写文件/跑命令/结束进程/派生子代理；工具参数与输出文本里出现工具调用特殊 token 会中止本轮。它是边界加固不是万能沙箱：宿主仍需保持 `bao` preset 的只读工具配置，别把写工具重新加回该 preset。

## 出厂检验（每次改完必须跑）

```
node verify.mjs      # 7 项：编码 / 单测 / 版本 / engines / 语义乱码 / 孤儿文件 / 入口
```

`PASS` 才算完成，`exit 1` 表示有硬失败；裸 `node check-encoding.mjs` 只查编码（BOM/FFFD/PUA/CRLF）。

## 脚手架（新插件从这里起步）

```
node scripts/new-plugin.mjs ../my-plugin --name my-plugin --title "我的插件" --description "一句话"
cd ../my-plugin && node verify.mjs
```

模板已带：`ctx.effect` + 清理、loopback 校验、失败降级、VERSION 常量、mock ctx 冒烟、locale/icon、编码守卫——照着填业务，不要再手写胶水。

## 开发

```
node --test test/board.test.mjs test/triage.test.mjs
```

分诊逻辑在 `lib/triage.mjs`（纯函数，可注入 now/activity），HTTP 在 `lib/board.mjs`，宿主装配在 `lib/index.mjs`，面板在 `lib/client.js`；子任务状态机在 `lib/subtask.mjs`（纯函数渲染在 `lib/subtask-render.mjs`，落盘在 `lib/subtask-store.mjs`）。

测试覆盖：等待/该做/阻塞/开工分诊与排序、活动判龄、WIP 超限与项目空转、`resolveProject`（显式/模糊/工作区回退）、标题推导、建卡描述模板、同名去重、`deepen` 关键词/候选文件/风险词/六段稿/验收降级、模型深化（选模型/限读文件/realpath/JSON 容错/C 类不降级/超时/报错回落规则稿）、等待项老化降权与静音（backlog 旧标题不误复活/等待标签/最近活动计龄/阈值可配/静音到期恢复/工具落盘重启保持），以及子任务监管/审核/删除记录/持久化/通知/派单互斥与 HTTP 路由、分阶段推进提示与超时自动续跑（续跑到上限、等待中暂停或重跑取消、字段往返），以及时间线报告（有界摘录/凭据抹除/模型校验与回落/游标与重启/里程碑触发实时跟进与去抖/生成中排队补排/开关持久化/HTTP 与工具接入）以及本地知识库（显式记忆/替代归档/脱敏与有界/每会话进度滚动/容量淘汰/工具与 HTTP 白名单/时间线 onReport 旁路与故障隔离/历史报告逐份回填去噪/跨报告去重/报告清理前备份与幂等）以及客户端子任务视图（主区/已通过分区、独立页切换与返回、删除按钮可见性）（含 `snapshotEvents()` 与 `session/event` 缓冲收尾回归），以及面板选任务（候选去重与排除已结束、卡号/标题精确优先与包含匹配、点选动作写回、多处命中不猜、空输入不建卡、新任务先确认后深化并保留旧草稿、失败保留待交办文本），以及客户端时间线空档折叠（2 小时阈值/有效时间排序/无效时间不伪造/空档条展开持久/最近 3 个事件与更早含空档折叠/保留操作入口），以及失败自动续跑（真实 `PI_AI_ERROR` 退化分类与不可恢复边界、续跑提示脱敏与截断、按退避调度注入同会话、识别自己的续跑回显、完成恢复落盘、耗尽上限、人工接管取消并重置计数、繁忙/无 `sessionController`/发送拒绝、重启旧 pending 不补发、面板取消与禁用开关）。

## 编码守卫（2026-12-14）

本仓库发生过一次 UTF-8 源码被 GBK 往返写坏的事故（PowerShell 5.1 默认编码），当时测试仍全绿、文件已不可用。现在：

- `node scripts/check-encoding.mjs` 检查 BOM / U+FFFD / 私用区字符 / CRLF；
- `node --test` 里的 `test/encoding.test.mjs` 会对全仓库跑同一守卫，坏文件直接变红；
- 规则：**不要用 PowerShell 读写含中文的源码**，统一用编辑器 / write 工具，或 python `encoding="utf-8"`。

## 版本记录（最新在前）

### v0.26.0 增量（2026-12-24）：共享 C 类批准，批准即自动放行

- **批准不再弹第二次确认**：新增 `lib/subtask-brief.mjs` 的 `parseBoardApprovalBody` / `findBoardBriefApproval`，只认位于最新简报评论之后、由需求翻译层 `dsh-intake`（`authorName` 为 `需求翻译官` 或 `dsh-intake`）写入的合法 `<!-- dsh-approval:v1 -->` 记录；同时要求卡片当前带 `intake:approved` 标签。`bao_subtask start/rerun` 及独立审核遇到这种人类已批准的卡片直接沿用，不再重复弹宿主确认卡；无作者、作者是「小宝」、旧简报的批准、畸形记录一律不算，仍走原审批账本或确认卡。
- **C 类批准即放行调度**：配套 `dsh-taskboard-orchestrator` 的 `commitBrief` 在人类批准 C 类简报时同时写入 `intake:approved` 与 `dispatch:ready` 并移到 `todo`，下一轮 dispatcher 自动起唯一 worker；打回、挂起、旧版 `decision` 路径、非人类流程都不写 `dispatch:ready`，`dispatchEnabled` 总阀保留。A/B 类仍需显式 `dispatch:ready`。
- **看板侧测试与文档**：`dsh-taskboard-orchestrator` 回归 47/47；`MECHANISM.md` 与 `README.md` 流程图、标签表和「谁执行」说明同步；版本升到 `0.1.2`。

### v0.25.0 增量（2026-12-24）：适配 DSH Desktop 0.4.0-alpha.1

- **引擎范围**：`engines.dsh` 从 `>=0.3.0-rc.4 <0.4.0-0` 放宽到 `>=0.3.0-rc.4 <0.4.0-alpha.2`（DSH 以 `includePrerelease: true` 比较，`<0.4.0-0` 会把 `0.4.0-alpha.1` 也排除）；只声明本次实测的 `0.4.0-alpha.1`，`0.4.0-alpha.2` 及更高版本仍由上限拦截。版本号同步升到 `0.25.0`（`package.json`、`lib/index.mjs`、健康接口测试）。
- **真实版本检测**：`verify.mjs` 直接读取 `DSH_INSTALL_DIR/package.json` 在 `app.asar` 内会失败；新增回退：当 `DSH_NODE_EXECUTABLE` 存在时以 `ELECTRON_RUN_AS_NODE=1` 读取包内 `package.json`，避免被陈旧的 `runtime.json` 误判。
- **真机验证**：2026-12-24 Windows DSH Desktop `0.4.0-alpha.1` 热重载成功，`bao_selfcheck` 返回 `v0.25.0 · 通过`（preset「小宝」已注册、storage 9 个组件健康、企微 online）；`node verify.mjs` 7 项通过（232 单测全部通过）。

### v0.24.0 增量（2026-12-22）：轻量注意力助理 + 小宝模式硬边界 + 默认收敛

- **分诊补齐**：`in_review` 卡进入「待验收」并计入等你拍板；`backlog` 与 `todo` 一起进该做清单（`backlog` 标「待排期」）；`blocked` 单列、不占焦点，陈旧 blocked 只留在卡住/风险；`bao_triage` 新增 `blocked` 字段，`counts` 增加 `review / backlog / todo`。`lib/triage.mjs` 与 `lib/index.mjs` 的 HTTP/工具输出同步，`test/triage.test.mjs` 新增 3 项测试。
- **一句话交办默认只建卡**：`bao_intake` 在未显式配置 `deepenMode=auto` 时只建卡，不扫工作区、不调模型、不写评论（`brief` 为 `null`）；`deepenMode=rules` 同样不深化。显式 `deepenMode=auto` 时保持原有模型深化 + 失败回落规则稿行为。`test/deepen-ai.test.mjs` 增加默认只建卡与 rules 模式断言。
- **小宝模式硬边界**：新增 `lib/bao-guard.mjs`（bundle 导出 `./guard`，preset 插件行 `bao-guard`）。在 `bao` preset 作用域内：工具守卫只放行白名单工具（`bao_triage / bao_intake / bao_selfcheck / bao_subtask / bao_digest / bao_report / bao_knowledge / read / grep / glob / ask_user_question` 等，拒绝 write/edit/bash/pwsh/job_kill/subagent/workflow 等），工具参数夹带特殊 token 也拒绝；输出哨兵跨 chunk 检查助手文本、推理、工具参数与 block-end，窗口 64 字符，命中 `<｜DSML｜`、`<｜tool▁calls▁begin｜>`、`<|im_end|>`、`<|endoftext|>` 等立即 `cancel({kind:'hook'})` 中止本轮；回合/会话边界清空窗口避免跨轮误拼。新增 `test/bao-guard.test.mjs` 6 项。
- **重流程默认收敛**：未显式配置时 `subtaskAutoReview=false`（执行完停在 `awaiting_review` 等用户 `review`）、`subtaskTimeoutAutoContinue=false`（超时不自动续跑）、`timelineReportsEnabled=false / timelineReportAuto=false / timelineRealtimeEnabled=false`（不自动生成/实时跟进时间线报告）、`failureRecoveryEnabled=false`（失败回合不自动重试）。均可通过配置显式打开；`bao_subtask` 的 `autoReview` 描述同步更新。`test/subtask.test.mjs` 新增默认不自动起审核测试，旧重流程用例显式打开开关。
- **preset 文案与提示词**：`preset-bao` 的 persona 与全局系统提示段重写为注意力助理守则（只读边界、防注入、特殊 token 会中止本轮、一次会话一个交付物、默认只建卡/不自动审核不续跑），全局段注明只读硬边界只在「小宝」模式生效；`cordis.patch.yml` 根配置移除 `deepenMode: auto`。
- **验证**：`node verify.mjs` 7 项通过（232 项单测全部通过）；`node scripts/release-check.mjs` 静态门禁通过（未提交/未打 tag 提醒见发布流程）。

### v0.23.1 增量（2026-12-22）：适配 DSH Desktop 0.3.0-rc.4，解除本地 link 插件被拦截

- **引擎范围**：`package.json` 的 `engines.dsh` 从 `>=0.1.1-rc.2 <0.1.2-0` 调整为 `>=0.3.0-rc.4 <0.4.0-0`；`package.json`、`lib/index.mjs` 的 `VERSION` 与健康检查测试同步升到 `0.23.1`。原因：桌面 DSH 实际运行 `0.3.0-rc.4`，旧上限 `<0.1.2-0` 让本地 link 安装被 `plugin_manager` 判为 `incompatible-version`，运行中的仍是旧内存实例 v0.20.1。
- **运行时契约检测**：`verify.mjs` 不再只依赖 PATH 上的 `dsh --version`，优先读取 `DSH_RUNTIME_VERSION`、`DSH_INSTALL_DIR/package.json`、桌面运行时 `runtime.json.desktopVersion`，最后才回退 CLI；缺失时仍只告警。README 兼容矩阵与验证环境同步更新。
- **真机验证（2026-12-22，Windows）**：在 DSH Desktop `0.3.0-rc.4` 上用 `plugin_manager set_bundle target=dsh-xiaobao enabled=true` 重载本地 link 插件，工具与提示词切到 v0.23.1；`bao_selfcheck` 为 `v0.23.1 · 通过`（storage 9 个组件健康、wecom online）；`node verify.mjs` 7 项通过；`node scripts/release-check.mjs` 静态门禁通过。
- **企微白名单兼容**：v0.22+ 的 `wecomAllowUsers` 护栏要求非空白名单，否则以 `missing-allowlist` 拒绝启动。升级重载后若出现该提示，在桌面 profile 的 `bao.config.wecomAllowUsers` 填入本人的企微用户 ID（本机已配置唯一历史发送者 ID，不写入仓库）即可恢复；空名单时不默认放行任何人。
- **已知边界**：`0.3.0-rc.5` 至 `0.3.0` 正式版在引擎范围内但尚未实测；`0.4.0` 系列未支持。v0.23.1 尚未打包 GitHub Release 附件（需提交并打 tag 后运行 `npm run release:tag`）。

### v0.23.0 增量（2026-12-22）：数据导出/导入/手工恢复与历史清理（P0-4 收尾）+ 发布工具箱（P0-5）

- **数据控制 CLI**：新增零依赖 `lib/storage-control.mjs` 与 `scripts/bao-backup.mjs`（`npm run backup -- <命令>` 等价），支持 `list / export / import / restore / cleanup`。导出包格式 `dsh-bao-backup` v1，只含白名单关键数据；导入整包校验、导入前快照、逐项原子写与失败回滚；恢复只允许同一数据项自己的轮转备份、拒绝写锁并保留恢复前现场；历史清理默认 dry-run、永不删除主文件与 `.bak-*`。所有写操作记录 `storage-audit.jsonl`（不含正文）。
- **面板与 HTTP**：`/api/dsh-bao/storage` GET 返回各数据项状态（不暴露本机绝对路径与备份文件名，避免信息泄露），POST 仅开放 `export`；导入/恢复/清理必须停用 DSH 后走 CLI，运行中的面板不热改内存数据。面板新增「数据与备份」区：查看备份状态、降级/写锁告警、一键导出数据，并展示 CLI 用法提示。
- **发布门禁与兼容性**：新增 `scripts/release-check.mjs`（`npm run release:check / release:pack / release:tag`），检查版本、README 安装链接与版本记录、CHANGELOG、tag、工作区洁净与发布包文件清单，从明确提交的干净 worktree 打包并生成 `dist/v<版本>/dsh-xiaobao-<版本>.tgz` 与 `SHA256SUMS.txt`，再解包做工具/路由/health 注册冒烟。`engines.dsh` 增加上限为 `>=0.1.1-rc.2 <0.1.2-0`，`verify.mjs` 支持复合比较范围；补 `CHANGELOG.md`、兼容矩阵与维护者发布流程（见「兼容性与发布」）。安装说明改为指向 v0.23.0 Release 附件，发布包只含运行时文件、README、CHANGELOG、LICENSE、面板资源与备份 CLI。GitHub Actions 扩展为 Ubuntu + Windows、Node 22 的 verify 矩阵，并另跑一次干净检出打包 + 解包注册冒烟。
- **测试**：新增 `test/storage-control.test.mjs` 11 项（列表/导出排除敏感文件/导入往返与校验拒绝/写锁拒绝/中途失败回滚/恢复路径与合法性/降级标记清理/清理 dry-run 与 apply/CLI 端到端）；`test/storage-health.test.mjs` 新增数据控制路由测试（GET 不暴露路径、POST export、import/restore/cleanup 被拒、405）。全量 `node --test test/*.test.mjs` 221 通过 / 0 失败；`node scripts/release-check.mjs` 静态门禁通过；真实 DSH `0.1.1-rc.2` 的干净临时 profile 安装与组合验证见「兼容性与发布」。

### v0.22.0 增量（2026-12-22）：统一存储层与损坏/写失败保护（P0-4）

- 新增零依赖 `lib/json-store.mjs`：原子写（tmp→fsync→rename→目录 fsync）、最多 5 份轮转备份、JSON/schema 校验、损坏文件隔离 `*.corrupt-*`、最近有效备份自动恢复、无备份时持久 `degraded` 只读保护；跨实例写锁（O_EXCL 锁文件 + 内容指纹基线）拒绝并发覆盖；写失败上抛并保留内存新数据。
- 本地任务清单、静音表、IM 去重表、子任务运行记录、简报审批账本、时间线报告、知识库、失败续跑记录全部接入统一存储层；`snoozes/digest/notified` 经 `lib/index.mjs` 的 store 读写，保存失败时内存不更新。
- 自审查新增 `storage` 检查项；`/api/dsh-bao/health` 新增 `version / storageOk / storage`（各组件状态、损坏隔离文件、恢复来源、最近成功备份时间 `lastBackupAt`），含本地任务库；`storageHealth()` 汇总最近备份时间；`bao_subtask` 返回审批账本存储状态。
- 故障注入测试：截断/空/乱码/全备份损坏/schema 不符、rename 前注入 ENOSPC、rename 前杀进程、真实子进程持锁与陈旧锁接管、跨实例写冲突、本地任务/知识库/时间线/子任务运行记录/审批账本的恢复与降级；全量 `npm test` 209 通过 / 0 失败。
- 已知边界：本版聚焦自动恢复与降级告警，**尚未提供面板内的一键导出/导入、手工选择备份恢复与历史清理入口**（手工恢复步骤见「数据与降级」；入口规划在后续版本）。

> v0.5 的后端矩阵与 v0.6 的小宝模式使用说明在上文单独保留；以下为各版增量，按里程碑从新到旧排列。已被后续版本取代的条目保留历史原貌。

### v0.21.0 增量（2026-12-22）：真子智能体并行编排、等待态门控、执行时限收紧

> 为什么：一张复杂任务靠单个执行者串行做太慢；而宿主允许父回合在子智能体仍活跃时先 yield 结束回合，旧状态机一看到 `turn/end` 就当任务完成并送审，会把还没回来的并行结果当成最终结果。同时单次预算默认 30 分钟、上限 24 小时、续跑次数无绝对值上限，长任务容易靠自动循环拖很久。

- **并行拆解与子智能体编排**：`buildWorkerPrompt` 新增「并行拆解与子智能体编排（硬要求）」——先找真正独立、可验收的部分，在同一条助手消息里同时发多个 `subagent` / `subagent_fork` 调用，给每个子智能体明确边界、验收、产物位置，不许让它们互相改同一文件；派完后要继续做独立工作或等它们回来，收口前逐个核验实际产物（不能只信汇报），失败/超时的要说明影响、补做或重派，最终结果由主执行者汇总并承担。默认委派深度上限为 1（子智能体只做直接任务，不再往下委派）、全树并发默认上限为 8；子智能体不替代失败续跑/超时续跑机制。
- **等待态门控（修真实假完成）**：新增纯函数模块 `lib/subtask-parallel.mjs`（`analyzeSubagents / parseActivationName / subagentSummaryOf / formatSubagentEvidenceLines`），从宿主的 `subagent`/`subagent_fork` 工具结果（`{kind:'activation',name}` 或 `started subagent <name>` 文本）、`send_message` 续聊与 `user/message` 的 `source.kind='subagent-settled'` 结算通知还原活动状态。`lib/subtask.mjs` 的 `pollWorker` 在每次 `turn/end` 先判断：仍有活跃子智能体，或最后一条结算通知晚于最后一次 `turn/end`（父回合还没开出新回合处理）→ 保持 `running`、记录 `waitingForSubagents`、只更新进度评论，**不结束、不进审核、不释放会话**；超时计时器仍照常生效。`status` 暴露 `waitingForSubagents`。多子智能体并行时认不出归属的结算通知不误结束任何一个（记为 `unmatchedSettlements`）。
- **进度与证据可见**：`digestTranscript`/`deriveLiveProgress` 附带 `subagents` 快照；实时进度评论、结果评论的「证据」与审核提示词里出现「子智能体（实测事件）：启动 N 次 · 已结算 M 个 · 异常 K 个 · 运行中：...」以及每个子智能体的状态与结算摘要；进度里程碑纳入子智能体签名。
- **执行时限收紧**：单次默认从 30 分钟收紧为 **20 分钟**（配置项 `subtaskTimeoutMinutes` 真正生效），单次硬上限从 24 小时收紧为 **2 小时**（`MAX_TIMEOUT_MS`，显式参数/重跑继承同样夹上限）；超时自动续跑次数配置夹到最多 **2 次**（`MAX_AUTO_CONTINUATIONS`，默认仍 1 次）。执行提示带上「超时预算」并要求按时间盒拆分阶段、先收口可验证成果。硬上限以外的老运行在重跑时同样被夹到 2 小时。
- **测试**：`test/subtask.test.mjs` 新增 4 项（纯函数：并行激活逐个结算+yield+send_message 重激活；渲染文本启动与未知结算通知不误结；集成：父回合 yield 不休眠、一个结算仍等、结算晚于回合结束要等父回合新回合、全部结算并汇总后才进 `in_review` 与独立审核、证据含子智能体行；时限默认/硬上限/续跑夹值/prompt 与 schema 断言）。全量 `node --test` 180 通过 / 0 失败。`package.json` 与插件自审查版本升到 `0.21.0`。

### v0.20.1 增量（2026-12-21）：C 类审批复用已过审简报、超时续跑跨重载恢复、分诊按项目收敛

> 为什么：C 类任务的批准卡超时后保持 prepared，用户回来批准时旧批处理又把任务打回 clarify，导致重新调研、重新复审；子任务超时等待自动续跑期间插件重载，等待定时器只在内存会丢；按项目问分诊时，别的项目的等待项和急事会抢占焦点与计数。

- **分诊按项目先过滤再统计**：`bao_triage project` 在计数、截断和焦点选择之前先把任务过滤到目标项目，其他项目的等待项、风险、待办不再抢占本项目焦点或计数；项目不存在仍直接报错。`test/triage.test.mjs` 新增跨项目隔离回归。
- **超时续跑跨重载恢复**：`lib/subtask.mjs` 把自动续跑到期时间 `autoContinuationDueAt` 随运行记录持久化；插件卸载/重载时保留 `timed_out` 等待态且不置取消，新实例加载后按原到期时间恢复等待，已到期的立即排队续跑；已禁用、达续跑上限或被暂停/手动重跑取消的不再恢复。`test/subtask.test.mjs` 新增重载恢复回归。
- **C 类审批复用已过审简报**（配套 `dsh-taskboard-orchestrator`）：`lib/brief.mjs` 仅当最新结构化简报之后有另一位会话给出的独立复审 PASS（带反驳）时才复用该简报；之后若有新简报没有新复审则拒绝复用；自审或复审为 changes 也不复用。复用走「仅批准」会话，只调用 `taskboard_brief phase=commit`，不再重新调研或重审；超时保持 `intake:prepared` 并释放名额，重载后的孤儿回收也不再误把 prepared 改成 clarify。`test/brief.test.mjs` 新增 3 项覆盖（46 tests）。
- **测试**：以上新增 5 项；本仓库 `npm test` 176 通过 / 0 失败；配套 orchestrator `node --test test/brief.test.mjs` 46 通过；`node verify.mjs` 7 项通过（编码 / 单测 / 版本 / engines / 语义乱码 / 孤儿文件 / 入口）。`package.json` 与插件自审查版本升到 `0.20.1`。

### v0.20.0 增量（2026-12-21）：按真实项目复盘整改——分诊不漏等待、进度不刷屏、记忆提炼结论

> 为什么：拿真实项目回看小宝藏得准不准，发现三处体验问题：backlog 里等用户拍板的卡没出现在「等你拍板」；长回合里进度评论跟着滚动命令窗口每 20 秒刷一条（单卡 110 条）；知识库 59 条里有 40 条标题都是「会话进展：解压缩」，多条正文是 906 字的半句截断稿。同时补上等待项「等太久要降权/暂时不想看可静音」，以及子任务长任务「分阶段推进、超时可从断点续跑」。

- **分诊等待项纳入 backlog**：`lib/triage.mjs` 的等待项不再受 `OPEN_STATUSES` 排除 backlog 的影响，只排除真正的结束态；未结束且处于 backlog/todo 等状态、需要用户拍板的卡都会进入「等你拍板」，正常待办与风险语义不变。补 AFF-4 形态回归测试与结束态排除测试。
- **实时进度只在语义里程碑追加**：`lib/subtask-render.mjs` 定义 `progressMilestoneKey`（助手文本、回合数、改动文件、最近错误等语义变化）并提供无文本时的可用摘要；`lib/subtask.mjs` 只在语义 key 改变且通过时间节流时追加 `<!-- bao:subtask-progress -->` 评论。纯命令/计数滚动不再刷屏，失败仍按窗口重试。
- **时间线与知识库提炼完整结论**：`lib/timeline-reports.mjs` 新增 `stripMarkdownForSummary` / `summarizeRuleText`，规则报告从完整句子中取 1–3 句结论（最新进展上限 420 字、此前进展 260 字），单句超预算时退到分句边界并显式标 `……`，不再在 900 字处拦腰截断；`lib/knowledge-base.mjs` 新增 `topicFromContent` / `progressTopic`，自动与历史进展标题优先取报告/会话主题或本条结论首句，跳过「会话 xxx」占位与纯项目名，历史条保留本地时间。**旧存储里已经被截断的原文无法恢复，不回填污染知识库，新生成的报告与知识条目生效。**
- **等待项老化与静音**：`lib/triage.mjs` 区分 backlog 里「明确挂等待标签」与旧标题残留的 `[需用户]`/`等你拍板`，避免已搁置的 backlog 被旧标题误复活；等待项超过 `waitingStaleHours`（默认 72）标为「陈旧等待」、降权且不占焦点，但仍留在注意力列表（`counts.waitingAged` / `attention[].aged`）；`lib/index.mjs` 新增 `bao_triage action=snooze/unsnooze` 与 HTTP `action:'snooze'/'unsnooze'`，静音记录落盘 `snoozes.json`、到期自动恢复，**只影响分诊与提醒，不改任务卡状态**。`test/triage.test.mjs` 补纯分诊用例，新增 `test/snooze.test.mjs` 覆盖工具调用、卡状态不变、落盘、重启保持、手动恢复与到期恢复。
- **子任务分阶段推进与超时自动续跑**：`lib/subtask-render.mjs` 的执行提示新增「分阶段推进（硬要求）」与「阶段小结」约定，超时续跑提示要求先核验实际改动与已有验证、只补未完成部分；`lib/subtask.mjs` 在运行超时暂停后按 `subtaskTimeoutAutoContinue`（默认开）自动新起一次运行，带入上次结果/证据/纠正与卡片简报，`subtaskTimeoutMaxContinuations`（默认 1）限制连续续跑次数，`subtaskTimeoutContinueDelayMs` 控制等待；等待期间 `pause` 或手动 `rerun` 会取消等待中的续跑，失败保留 `timed_out`。`test/subtask.test.mjs` 新增 4 项（自动续跑到上限、等待中 pause 取消、等待中 rerun 取消、续跑字段持久化往返）。
- **测试与自修**：`test/knowledge-base.test.mjs` 新增标题取主题、完整句子提炼与 420 字上限回归；`test/timeline-reports.test.mjs` 新增完整句、开场白跳过、Markdown 剥除、超长单句收口测试；`test/triage.test.mjs` 覆盖 backlog 等待项与等待老化/静音纯逻辑；新增 `test/snooze.test.mjs` 覆盖静音工具闭环；`test/subtask.test.mjs` 覆盖分阶段提示与超时续跑。全量 `npm test` 174 通过 / 0 失败，`npm run check` 编码检查通过，`npm run verify` 7 项通过；`package.json` 与插件自审查版本升到 `0.20.0`。

### v0.19.0 增量（2026-12-19）：子任务简报注入、范围护栏、实时进度与运行归档

> 为什么：子任务只看卡片原文，看不到需求深化后经用户批准的完整口径；审核 PASS 也不知道执行者是否改到了不该改的地方；长任务中间没有可见进度；运行记录无限增长。

- **已批准简报注入执行与审核**：新增 `lib/subtask-brief.mjs`。`bao_subtask action=start/rerun` 及独立审核的提示词会自动解析卡片评论里最新一份结构合法的 `<!-- dsh-brief:v1 -->` 简报（goal、deliverables、acceptance、nonGoals、assumptions、writeScopes、risk、rollback），并且只有在该简报之后有用户明确批准评论（或卡片带 `intake:approved` 标签）时才注入，作为需求口径；批准前的简报、状态短评论、坏结构、`待批准/未批准` 等不算批准。没有已批准简报时仍按卡片原文执行，但会提示范围无法核实。`status/output` 返回 `briefStatus`（`approved / missing / unapproved / invalid`）与简报摘要。
- **独立审核后的范围护栏**：新增 `lib/subtask-scope.mjs`。审核给出 `REVIEW: PASS` 后，按 `writeScopes` 静态核对 worker 摘要里的写入/删除目标（写入类工具参数、`apply_patch`、常见 shell 重定向/删除/`Set-Content` 等；动态变量路径列为 `unresolved`）。范围不符 → `review_error`；无已批准简报、writeScopes 缺失/为空/越界或存在未解析目标 → `scope_unverified`；两者都把卡片留在 `in_review` 并追加带证据的 `<!-- bao:subtask-scope -->` 评论说明不放行原因。`status/output` 返回 `scope`（`ok/status/message/checked/targets/violations/unresolved/invalidScopes`）。范围核对通过才在审核 PASS 时进 `passed` + `done`；更新已批准简报并手动 `review` 或 `rerun` 后可再做核对。
- **执行中实时进度**：执行期间按变化节流（默认 20 秒，`subtaskProgressMs` 或 `DSH_BAO_SUBTASK_PROGRESS_MS` 可调，`0` 不按时间节流）把「当前做到哪、最近文件/命令/工具调用」追加为 `<!-- bao:subtask-progress -->` 卡片评论，并注明不是最终结果；进度签名不变不重复刷，失败等下一个窗口再试。`status/output` 返回 `liveProgress`；新增 `test/subtask-safeguards.test.mjs` 8 项覆盖上面各层纯函数。
- **运行记录归档**：新增 `lib/subtask-archive.mjs`。运行记录超过 `MAX_PERSISTED_RUNS = 50` 时，把最旧的非活跃（非 running/reviewing 且无活句柄）记录追加到 `~/.dsh/storages/dsh-bao/subtasks-archive.jsonl` 并从内存/活动索引移除；按 `runId` 幂等，归档失败保留记录并提示，不阻塞主流程。`status/output` 带 `archive: {count, lastArchivedAt}`。`test/subtask.test.mjs` 增加缺简报 `scope_unverified`、简报注入+实时进度+范围内通过、越界拦截+更新批准后重审通过、51 条记录归档去重等集成用例（现 16 项）。
- **测试与自修**：`test/subtask.test.mjs`（16 项）与 `test/subtask-safeguards.test.mjs`（8 项）均通过；同步补上 `verifyWriteScopes` 在工作区本身位于系统临时目录时的豁免边界（仅工作区外的系统临时路径豁免），以及 `isApprovalComment` 对「用户已明确批准」这类自然表述的识别。`package.json` 版本升到 `0.19.0`。

### v0.18.0 增量（2026-12-17）：回合失败自动续跑

> 为什么：长任务被上游流式退化/临时断流打断后，会话停在空闲态，人类得自己发现并催一句「继续」；这违背了小宝帮人盯多项目的初衷。

- **只在安全边界内自动续跑**：`lib/failure-recovery.mjs` 只对可识别的临时错误（`PI_AI_ERROR` 且内层为 `stream_error / server_error / upstream / rate limit / timeout / unavailable / 连接中断` 等签名，以及 `RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / STREAM_CLOSED / EMPTY_RESPONSE`）安排续跑；用户中止（`aborted`）、上下文超限（`context_length_exceeded` 等）、鉴权/参数错误、`max-tokens`、非白名单错误一律不续跑。续跑提示带「第 N/M 次」「断点继续，不要重复已完成，先核对文件与命令状态」，失败信息脱敏并按长度截断。
- **同会话注入，退避有上限**：通过 `sessionController.prompt({sessionId, requestId, mode:'queue', content})` 向原会话注入文本，默认首次等 15 秒，之后翻倍，封顶 120 秒，最多连续 3 次；每次失败到上限转 `exhausted` 停止，**不会无限刷**。会话繁忙（`agents` 查到非 `idle`）、服务不可用或发送被拒时记录 `cancelled / failed`，不自动重排。
- **人类接管优先**：非自己注入的 `user/message` 会立刻取消等待中的续跑并把计数清零；面板与 HTTP 也可手动取消。宿主回显自己的续跑消息（`source.kind='user'` 且 `rpcId` 等于注入的 `requestId`）识别为自发消息，不会误当人类接管。回合正常完成且有续跑历史时标记 `recovered`，下次失败重新计数。
- **可见、可取消、可审计**：面板在时间线区域上方显示「失败自动续跑」区：状态、第几次、错误码与失败原因、下次续跑时间；等待中的条目有「取消续跑」按钮。`GET /api/dsh-bao/triage` 响应附 `recovery`，新增 `GET/POST /api/dsh-bao/recovery`；`bao_selfcheck` 增加 `recovery` 检查项。记录落盘 `~/.dsh/storages/dsh-bao/failure-recovery.json`（最多 100 个会话，历史 20 条/会话）；插件重启读取历史，但**上次等待中的 pending 不补发**，标 `cancelled` 并说明原因，避免跨重启重复执行。
- **配置与测试**：新增 `failureRecoveryEnabled`（默认 `true`）、`failureRecoveryMaxAttempts`（3，范围 1–10）、`failureRecoveryDelaySeconds`（15，范围 1–600）、`failureRecoveryMaxDelaySeconds`（120，范围 5–3600）。新增 `test/failure-recovery.test.mjs` 8 项，`test/apply.test.mjs` 路由断言同步到 13 项（含 `/api/dsh-bao/recovery`）；`package.json` 版本升到 `0.18.0`。

### v0.17.0 增量（2026-12-17）：时间线空档折叠

> 为什么：会话时间线原来只是报告卡片列表，密集时段与长时间没有报告被混成同样的连续阅读体验；人类想一眼看清「哪段有进展、哪段只是空白」。

- **只改界面展示**：小宝面板「会话时间线」把每份带有效生成时间的报告作为事件节点，按时间倒序排列；相邻报告事件间隔**超过 2 小时**（`TIMELINE_GAP_MS`）生成一条窄空档条，显示时长与起止时间。正好 2 小时不算空档；缺少/无法解析时间的报告仍展示为无时间事件放在后面，不参与空档计算，不补造时间。
- **有事件正常展开、空档点开看**：最新 3 个报告事件及其间空档直接展开；更早的报告与空档收在「展开更早的 N 份报告（含空档）」里，默认折叠，点开后仍按事件/空档分段。每条空档是原生 `<details>/<summary>` 窄条，默认只占一行，可点开查看「没有生成时间线报告，不代表会话没有活动」的说明，展开状态在轮询/重渲染后保持。
- **语义和边界**：节点是「报告生成时间」，空档只表示这段时间没有生成报告，不代表会话期间没有活动，也不改变会话事件缓冲、游标或报告/摘要输入；没有新增事件或模型调用。报告正文、完整报告展开入口、实时跟进开关、刷新、手动总结、有新进展的会话列表照旧。显示范围仍是接口返回的最近 `TIMELINE_FETCH_LIMIT = 30` 份报告。
- **测试**：新增 `test/client-timeline-fold.test.mjs`（4 项），覆盖分段排序 / 精确阈值与无效时间、空档条内容与展开持久、最近 3 个事件与更早含空档折叠、操作入口和无报告空态。

### v0.16.0 增量（2026-12-17）：面板选任务

> 为什么：需要选一张已有任务时，以前得去任务看板翻卡号再回来手打，人的注意力被「记编号」打断。

- **直接点选候选**：面板在交办区上方新增可折叠的「选任务」区（展开状态跨重新渲染保留）。候选来自当前分诊的焦点、注意项与全部 todo，按任务 id 去重并排除 `done / canceled`；每项显示卡号、项目、状态、标题与原因，超过 6 张收进「展开其余 N 张」。
- **点选后当面处理**：已选卡片提供该任务当前可用的动作（开始 / 派小宝干 / 完成 / 搁置 / 备注等），写回同一任务卡并刷新分诊；可随时「取消选择」。
- **手写也不用背卡号**：对当前开放任务，卡号 / taskId 精确匹配优先，其次标题精确，最后标题或卡号包含匹配；唯一命中直接选中，多处命中列出候选请人点选，不猜；零命中不自动建卡，先展示「作为新任务交办」确认，确认后才复用同步深化接口（保留原交办草稿与验收），失败保留待交办文本。
- **局限**：选任务区只列当前面板已载入的开放任务，不改变任务状态机，也不新增后端数据源。

### v0.15.1 增量（2026-12-17）：子任务记录可删除

- **删除按钮**：主面板里失败、暂停、超时、中断、等待审核等非执行中的记录，以及「已通过」独立页里的 passed / accepted 记录，都带「删除」按钮（二次确认）。执行中 / 审核中的记录不显示删除，直接调用也会被拒绝（先暂停再删）。
- **只删记录，不动任务**：删除仅移除 `~/.dsh/storages/dsh-bao/subtasks.json` 里的这条运行记录（原子落盘），不取消/回退/删除任务卡，不删卡片评论，不动工作目录文件。删除重跑链中间一条时，前后记录的 `previousRunId` / `supersededBy` 改接，避免悬空引用。
- **接口一致**：`bao_subtask` 新增 `action=delete`；`POST /api/dsh-bao/subtask` 白名单开放 `{action:'delete', runId|task}`，仍拒绝 `accept`。

### v0.15.0 增量（2026-12-17）：已通过子任务独立页

> 为什么：面板子任务区此前把 `passed / accepted` 也当作「待关注」记录和进行中任务混排，跑过几轮后旧通过记录堆在交办区与时间线上方，找新任务要往下翻很久。

- **主面板只放需要行动的子任务**：`starting / running / reviewing / awaiting_review / changes_requested / review_error / failed / timed_out / paused / interrupted` 仍留在交办区下方；`passed / accepted` 不再出现在主列表。
- **「已通过 N」入口**：主区标题右侧显示带数量的「已通过」按钮；即使主区待处理为 0，只要存在已通过/已验收记录就保留入口。
- **独立页面**：点击按钮进入只显示已通过/已验收子任务的独立页面，保留纠正/重跑/再次审核等原操作和记录时间，提供「← 返回小宝」；关闭面板再打开回到主面板，刷新与自动轮询仍生效。面板内 `Esc` 在独立页先返回主面板，再按一次才关闭。

### v0.14.0 增量（2026-12-17）：历史报告逐份回填知识库（`consolidate`）

> 为什么：v0.13 的按会话整合只保留每会话最近 4 条不同结论、并覆盖滚动进展；历史时间线报告备份里多数有效结论（尤其是模型稿的 `summary / progress / nextSteps`）被直接丢掉，知识库仍然很空。v0.14 改为**逐份报告抽取、逐条入账**：历史结论不再被摘要式压缩或互相覆盖，知识库能按项目和关键词找回以前各次做过的结论；工具流水、报错和英文内部旁白仍会被过滤。

- **`bao_knowledge action=consolidate`**（`compact` 默认 `true`）：从一个快照读取当前 `timeline-reports.json` 与同目录全部 `timeline-reports.history-*.json` 备份（坏备份跳过并计数；同一报告 id 只取最先读到的一份），逐份抽取有效结论，写入 `kind=progress` 历史条目。**每份有效报告独立成条**（`source.origin='report'`、`source.trigger='consolidate'`、`source.sessionId`、`source.reportId`），不再合并成每会话一条，也不覆盖该会话的滚动进展（`sourceKey='session:<id>'`）或任何显式记忆。报告再大也会按 2000 字上限分块续存（`part 1..N`），不截断丢弃结论。
- **去重与幂等**：同一份报告重复处理时，其全部结论已存在于知识库（历史条目或该会话滚动进展中）则整份跳过并计入 `reportsDeduped`；重复调用不新增条目、不改 active 数量。已有显式结论完全相同也不会重复写入。
- **什么算有效结论**：`source=rules` 的规则稿只认 `最新进展：` 正文（≤900 字，去掉噪声前缀）与 `此前进展：` 段（≤500 字）；必须含中文，英文计划式旁白、工具活动、原生工具报错和回合异常不算结论。模型稿（以及缺少 `source` 的旧稿）按结构化字段取 `summary`（≤600 字）、`progress`（最多 6 条，每条 ≤500 字）与 `nextSteps`（最多 4 条，每条 ≤300 字），过滤噪声前缀，正文写入前再截断、单行化并脱敏。
- **旧版整合稿归档不删除**：v0.13 留下的 `source.reportId='consolidated'` 合并稿在存在新回填时归档（保留原文与 `archivedReason='superseded by per-report historical notes'`），不再参与召回；不会被删除。没有回填事项时也不会无谓归档。
- **清理旧报告**：`compact:true` 时在完成回填后，把 `timeline-reports.json` 中无有效结论的报告清掉；清理前先把完整旧 `reports / sessions / realtimeEnabled` 写到同目录 `timeline-reports.history-<UTC时间>.json`，备份失败则报错且**不删除**。清理不移动会话游标、不改实时开关；无报告可删时 `removed=0`、不产生备份，重复调用不会重复清理。`compact:false` 只回填、不清报告库。
- **返回与入口**：返回 `reportsScanned / reportsWithOutcome / reportsSkipped / reportsDeduped / sessionsScanned / consolidatedSessions / consolidatedReports / consolidatedParts / conclusionsStored / archivedLegacy / backups{used,scanned,skipped,files} / notes[]`，每条 note 含 `id / sessionId / title / project / reportId / part / scanned / conclusions / updated / deduped`；`compacted` 含 `before / kept / removed / backupFile`。工具与 `POST /api/dsh-bao/knowledge` 支持 `{action:'consolidate', compact?:false}`；`GET` 仍只读召回，写接口仍仅 loopback 并过滤伪造字段。
- **什么时候触发**：用户说「把以前的报告整合 / 回填进知识库 / 清掉旧报告里的噪声」时由 agent 调用；不自动定时清理、不改旧报告正文与历史备份，清理只动当前报告库且先备份，不碰显式记忆。

### v0.13.0 增量（2026-12-16，按会话整合方式已被 v0.14 取代）

- 该版本首次提供 `bao_knowledge action=consolidate` 与清理前备份；但「每会话只保留最近 4 条不同结论并覆盖滚动进展」会让历史报告内容大量丢失，v0.14 已改为逐份报告独立回填（见上）。报告清理的备份保护与无结论过滤继续保留。

### v0.12.0 增量（2026-12-16）：自建本地知识库（`bao_knowledge`）

> 为什么：时间线报告是「流」，只存最近 100 份，回答「以前定过什么 / 那个项目踩过什么坑」靠翻报告不可靠；聊天日志太长、含过程噪声且可能外发。知识库是「留」：只存压缩后的结论，本机落盘、按项目和关键词召回。

- **两层沉淀**：
  1. **自动进展**：时间线报告成功生成后，通过 `onReport` 旁路把 `summary / progress / nextSteps` 写入知识库；同一会话按 `sourceKey='session:<id>'` 原地滚动更新，永远只占一条最新 `progress`，不随报告 100 份轮转丢失，也不逐次膨胀。回调失败不影响报告返回。
  2. **显式结论**：agent 用 `bao_knowledge action=remember` 写入事实/决策/偏好/进度/风险/待办（`kind = fact|decision|preference|progress|risk|todo`），带 `project / title / content / tags`；结论被推翻时用 `supersedes` 指向旧条 id，旧条自动归档。不要写猜测、寒暄或凭据。
- **召回**：`action=recall` 只做本地关键词匹配（标题 8 分 / 标签 6 分 / 项目或路径 4 分 / 正文 2 分，多词按命中累加，再按更新时间倒序），可用 `project / kind / limit` 过滤；不是向量语义检索，搜不到时 agent 应换关键词再试或明说没记录。`action=archive` 软归档过时条目，默认不再返回。
- **有界与脱敏**：正文最多 2000 字、标题 120 字、标签最多 8 个；落盘前复用时间线报告的 `redactSecrets` 抹掉常见 `sk-`、GitHub token、Bearer、`password/token/secret/api_key=...` 形态（形态有限，不等于全量 DLP，凭据本就不该写进知识库）。不存聊天全文和工具输出。
- **容量与落盘**：`~/.dsh/storages/dsh-bao/knowledge.json`，原子写；默认最多 500 条（含归档，`knowledgeMaxNotes` 范围 50–2000）。超限先淘汰时间线自动进展，再淘汰最旧的显式记忆/归档。
- **工具与 HTTP**：`bao_knowledge`（`remember / recall / archive`）；`GET /api/dsh-bao/knowledge?query=&project=&kind=&limit=` 只读召回，`POST` 仅接受白名单字段（拒绝伪造来源/sourceKey/cwd），仅 loopback。写操作完成后等待落盘再返回。系统提示约定：用户说「记住这个」时写 remember；问「以前定过什么」时先 recall 再回答，查不到就直说没记录。

### v0.11.2 增量（2026-12-16）：实时报告只在里程碑触发，不再逐工具刷屏

- **里程碑触发**：实时报告只在「最终答复」（不带工具调用的助手正文）或非正常结束的回合（报错/中止/截断）生成；只有工具调用/结果、或"旁白 + 工具调用"的中间步骤算新进展但不单独触发，统一并入该回合的里程碑报告。仍由 `timelineRealtimeDebounceMs`（默认 800ms）去抖合并，生成中到达的里程碑结束后补排。手动 `generate` 与工具 `action=generate` 行为不变（仍可随时总结当前新进展）。
- **为什么**：真实工具会话的 `session/event` 绝大多数是工具事件和中间旁白，逐事件触发会把报告刷成「这段会话有 1 次工具调用」的流水账；同时 DSH 内置 Timeline 会把整段主会话原始历史作为 side request 重发，长会话容易触发 `side_request_payload_too_large`（413），本插件的报告只使用有界摘录，不受会话总长影响。

### v0.11.1 增量（2026-12-16）：会话时间线进展报告（`bao_report`）与实时跟进

> v0.11.0 首次引入会话时间线报告；v0.11.1 取消定时巡检，改为事件驱动的实时跟进。

- **解决什么**：`lib/timeline-reports.mjs` 监听宿主 `session/event`，为本进程见过的会话保留有界事件缓冲（最多 30 个会话 / 每会话 600 条），按会话游标只总结新增事件；也可在手动生成时通过 `sessions.get(id).snapshotEvents()` 读取会话日志。它只读、不建独立会话、不占任务卡、不依赖任务看板。
- **有界摘录**：规则摘录只看最近 400 个事件，最多保留 8 段助手文本（每段截到 1200 字）、工具名计数、最近工具报错与回合结束状态；不保留工具参数与完整工具输出，文本在落盘前抹掉常见凭据形态。摘录被截断或会话重建导致事件数小于游标时，游标归零避免漏报。
- **报告内容**：`最新进展 / 此前进展 / 工具活动 / 遇到问题 / 回合状态 / 下一步`，由 `buildRuleReport` 先生成确定性规则稿；标题取会话名（无则短 id），并保留工作目录。报告落盘在 `~/.dsh/storages/dsh-bao/timeline-reports.json`（原子写，最多保留 100 份），重启后可查。
- **模型摘要（可选）**：手动/工具 `generate` 在 `timelineReportMode=auto`（默认）且配置/宿主默认模型可用时，把有界摘录交给 `llm.stream` 生成更自然的 JSON 摘要；`rules` 只用本地规则稿。实时跟进默认 `timelineRealtimeMode=rules`，只出规则稿、不调用模型。模型不可用、超时（`timelineReportTimeoutSeconds`，默认 25 秒）、报错、输出不合规或缺少非空 `summary/progress` 一律回落规则稿，并在报告与面板显示原因；模型不能编造不存在的结论，输出会再次截断与去凭据。
- **增量与防重复**：同一会话没有新进展时 `generate` 返回 `created:false` 并保留上一份报告；`force:true` 会用最近窗口强制重做一份。同一会话并发生成只跑一次，后到请求返回「正在生成」。
- **实时跟进（事件驱动，无定时器巡检）**：实时跟进默认开（`timelineRealtimeEnabled=true`）。只有里程碑才触发：最终答复（不带工具调用的助手正文）或非正常结束的回合（报错/中止/截断）；回合正常边界、工具调用/结果、带工具调用的中间旁白不单独生成，统一并入本回合的里程碑报告。事件到达后等 `timelineRealtimeDebounceMs`（默认 800ms）合并同窗口的连续进展，再生成 `trigger:realtime` 报告；默认只出规则摘要，零模型调用、零等待。若生成进行中又有新里程碑，会记为排队并在本次结束后自动补排；没有新进展就不生成，不重复落盘。实时跟进关闭后不再自动生成，但保留手动总结。
- **开关与面板**：面板「会话时间线」区有显眼的开关按钮（开/关状态、正在生成或排队提示），开关值写入 `timeline-reports.json` 并在重启后恢复；面板打开且实时跟进开启时每 1.5 秒刷新状态/报告（只读本地状态，不调用模型）。报告卡片仍可看来源（模型/规则）、触发方式（实时/手动/会话请求）与完整文本。`bao_report` 工具支持 `action=generate/list/latest`，路由 `GET/POST /api/dsh-bao/timeline-reports` 同源可见（仅 loopback；POST 支持 `generate/latest/realtime`，`realtime` 需布尔 `enabled`）。
- **旧配置兼容**：`timelineReportsEnabled` 或 `timelineReportAuto` 显式设为 `false` 时，首次加载的实时跟进初始为关（用户之后在面板切换的开关值优先）；旧 `timelineReportMinutes`/`timelineMinNewEvents`/`timelineReportCheckSeconds` 不再参与任何调度，可以移除。

### v0.10.2 增量（2026-12-16）：真机会话事件通道修复

- **修复子任务永不收尾（P0）**：真实宿主的 `Session` 没有 `.events` 字段，会话日志要经 `snapshotEvents()` 同步读取（`readEvents()` 是异步版本）。`lib/subtask.mjs` 的 `getEvents` 与 `lib/index.mjs` 的 `waitReportTurn` 原先读 `session.events`，真实环境下恒为空数组——执行会话结束时状态机看不到 `turn/end`，不会回写结果、也不会触发独立审核，面板/`status` 停在 `running`。现改走 `snapshotEvents()` 并保留本进程 `session/event` 缓冲，覆盖会话从 sessions 服务移除后的收尾时间窗；`inject` 补上 `sessions`。测试替身同步改成只暴露 `snapshotEvents()`，防回归。
- **派单互斥标签对齐真实看板**：看板/orchestrator 的运行中标签只有 `intake:running` 与 `worker:running`；`dispatch:ready` 是待领取、不算运行中。移除并不存在的 `dispatch:running`（代码、测试、文档同步）。
- **面板计数补全**：「子任务」标题始终显示条数（含暂停 / 超时 / 出错等待关注记录，原先进度计数为 0 时数字消失），「此刻该管的事」标题也显示条数。
- **审核限制写明**：默认审核预设 `bao` 只读、没有 shell，不能独立复跑验收命令；审核提示要求它核对工作目录文件与会话证据，关键验收只能靠执行命令确认而证据不足时必须给 `REVIEW: CHANGES`，不得臆断通过。

### v0.10.1 增量（2026-12-15）：评审整改

- **派单互斥**：`bao_subtask` 的 `start` 在卡片已是 `in_progress` 或带运行中标签（`intake:running` / `worker:running`）时拒绝启动，提示等外部 worker 结束或先清运行标签；`rerun` 也拒绝带运行中标签的卡（暂停后的自家卡可重跑）。避免小宝与看板 orchestrator 同卡双写。（`dispatch:ready` 是待领取，不算运行中。）
- **审核结论只认最后一行**：`parseReviewVerdict` 取审核输出的最后一个非空行（容忍列表符/加粗/反引号/句末标点），严格匹配 `REVIEW: PASS` 或 `REVIEW: CHANGES`；正文引用执行者原文里的旧结论不再误判，无明确末行结论一律 `review_error`。
- **符号链接越界封堵**：`readCandidateFiles` 在 `resolve` 前缀检查后再 `realpath` 复核，候选路径通过符号链接/目录联接逃出工作区会被跳过。
- **模块拆分**：`lib/subtask.mjs` 只留状态机；纯函数/提示词/渲染移到 `lib/subtask-render.mjs`，落盘移到 `lib/subtask-store.mjs`（导出面不变）。
- **CI**：`.github/workflows/verify.yml` 在 push/PR 时跑 `node verify.mjs`。

### v0.10 增量（2026-12-15）：深化接模型（规则稿兜底）

- **模型深化**（`lib/deepen-ai.mjs`）：建卡后先用本地规则生成六段稿，再在 `deepenMode=auto`（默认）下调用宿主 `llm` 服务，让所选模型读一小段仓库上下文（最多 3 个候选文件 / 每个 6000 字 / 合计 15000 字，跳过二进制、超大文件与工作区外路径）补全目标、改动范围、验收、验证命令与风险边界；最终评论仍带 `<!-- dsh-bao:brief:v1 -->` 标记与六段结构。
- **模型选择**：显式 `deepenProvider` + `deepenModel` 优先；否则跟随宿主默认模型（`agentDefaultModel.currentSelection()`）。模型标签写进评论（`由模型深化（provider/model）`）与 `bao_intake` 返回的 `brief.model`。
- **护栏**：45 秒超时（`deepenTimeoutSeconds`，范围 5–300）、未配置模型、宿主无 `llm` 服务、模型报错、输出非 JSON 或缺少 `goal` —— 任一情况都回落规则稿并在评论/返回值里说明原因（`source:'rules'`、`fallbackReason`）；C 类高风险分级与「维护窗口」类问题始终沿用规则稿，模型不能把风险降级；模型给出的 `files` 只能落在候选集合内。
- **隐私**：`deepenMode=auto` 时会把候选文件的节选发给所选模型；用云端模型即意味着这些节选会出本机。不想外发就设 `deepenMode: rules`（完全本地规则），或把 `deepenProvider/deepenModel` 指向本地 Ollama 模型。
- **面板**：交办表单与任务详情里的深化稿会显示「由模型深化（model）/ 本地规则稿」，回落时显示 `模型深化未采纳：原因`；面板提交交办的 API 超时提升到 120 秒。

### v0.9 增量（2026-12-15）：子任务可见可管

- **面板子任务区**：`/api/dsh-bao/triage` 响应附带 `subtasks`，面板在交办区下方列出子任务（状态、卡号、尝试次数、耗时、错误 / 审核意见）；有执行中或审核中的子任务时自动加快刷新。
- **面板操作**：执行中可「暂停」「纠正」；失败 / 超时 / 要求修改 / 审核异常 / 中断后可「重跑」「纠正」「审核」；`todo` 卡片上新增「派小宝干」直接发起标准模式子任务（启动 / 重跑前有确认）。交付验收不提供面板按钮——`accept` 仍只能在会话里由用户明确授权。
- **状态变化推 IM**（`notifyOnSubtask`，默认开，需配 `imWebhook`）：通过审核、审核要求修改、审核未给出结论、失败、超时、手动审核模式下待发起审核，各推一条到群机器人；running / reviewing 等中间态不推，避免刷屏。
- **运行记录持久化**：每次状态跳变把运行快照原子写入 `~/.dsh/storages/dsh-bao/subtasks.json`（保留最近 50 条）。插件重载或 DSH 重启后，上次没结束的运行显示为 `interrupted`（带原因），可查看上次输出并「重跑」；重跑提示会带入上次输出、证据、纠正与审核意见。
- **新路由** `GET/POST /api/dsh-bao/subtask`：仅 loopback；GET 查状态 / 列表，POST 只开放白名单动作 `start / status / output / correct / pause / rerun / review`（不开放自定义 `cwd`，明确拒绝 `accept`）。

### v0.8 增量（2026-12-15）：标准模式子任务监管（`bao_subtask`）

- **按卡启动**：`lib/subtask.mjs` + `bao_subtask` 工具。`action=start` 传卡号 `task`（可选 `cwd` / `timeoutMinutes` / `mode=standard`），宿主用 `ctx.agents.create` 真开一个「标准模式（可写）」执行会话，不是小宝自己写代码。启动即把卡置为 `in_progress`，记录 `runId / attempt / sessionId / cwd / timeout`。
- **监管**：`action=status` 看状态 / 时长 / 尝试次数；`action=output` 看最近输出与工具调用；`action=correct` 追加纠正评论并实时 steer 执行中的会话；`action=pause` 取消当前回合并回写暂停评论；`action=rerun` 新建一次尝试，把上次结果 / 证据 / 纠正 / 审核意见带入重跑提示。
- **结束回写**：子任务结束（完成 / 失败 / 超时 / 取消）自动把结果与证据（汇报文本、改动文件、执行的命令与退出码、工具错误）写进卡片评论；完成时卡进 `in_review`。
- **超时**：到时限自动 cancel 会话、标 `timed_out` 并回写带证据的超时评论，卡留 `in_progress` 等 `correct` / `rerun`。
- **审核闭环**：默认完成后自动起一个独立审核会话（`reviewPreset=bao`，只读文件）读卡与证据，只认明确的 `REVIEW: PASS` / `REVIEW: CHANGES`；PASS 才把卡推进 `done`，CHANGES 退回 `in_progress` 并把审核意见喂给下一次 `rerun`。审核超时或无明确结论 → `review_error`，绝不自动通过，可手动 `action=review` 重审。
- **授权验收**：只有用户明确说「你来验收 / 授权你验收」时，才可用 `action=accept` 并传 `authorizedByUser=true` + `authorization`（用户原话）；否则拒绝。执行者与小宝都不能自己开单自己判通过。
- **配置**：`subtaskAutoReview`（默认 `true`）、`reviewPreset`（默认 `bao`）、`subtaskReviewTimeoutMinutes`（默认 `15`）。

### v0.7 增量（2026-12-15）：汇报网关 + 一键小宝模式会话

- **每日简报**（`lib/digest.mjs`）：近 24 小时完成了什么 → 今天先做哪张 → 谁在等你拍板 → 哪些卡住了；默认每天 `digestTime`（08:30）推一次到 IM，同一天不重推，休眠错过开机补推一次。纯函数、无 IO，方便单测。
- **`bao_digest` 工具**：会话里问「今天怎么样 / 给我一份日报 / 推一份简报」时调用；只有用户明确要推才 `send=true`。
- **面板「推简报」**：`POST /api/dsh-bao/digest?send=1`，即时生成并推送。
- **新完成播报**：`notifyOnDone`（默认开）——卡变 done 时推一条完成播报（最多列 5 张），首次启动只播种不刷历史。
- **面板「小宝模式汇报」一键入口**：不用手动新建会话再选 Agent。点一下 → `POST /api/dsh-bao/report-session` → 宿主用 `ctx.agents.create({ meta: { cwd, agentPreset: 'bao' }, setup: mount('bao') })` 真开一个「小宝」模式会话并发出汇报请求 → 面板跳到该会话。
  - 预设尚未注册（典型：刚升级/刚装插件还没重启 DSH）时返回 503 并提示重启，不会建半截会话。
  - `bao_selfcheck` 新增 `preset` 项：能一眼看出「小宝」模式有没有注册；没有 `agentPresets` 服务的宿主（CLI/headless）只算提示不判失败。
  - 会话 `cwd` 默认主目录，可在请求体里传 `cwd` 覆盖。

### v0.4 增量（2026-12-14）：企微长连接指令

- 新增 `lib/wecom.mjs`：出站 WebSocket 连 `wss://openws.work.weixin.qq.com`，订阅/心跳/指数退避重连；入站 `aibot_msg_callback` → `aibot_respond_msg` 被动回复，失败退化为 `aibot_send_msg`。
- 新增 `lib/command.mjs`：`看板 / 开始 <卡号> / 状态 <卡号> / 交办 项目：一句话 [验收：…] / 帮助`；`开始` 直接把卡推进 `in_progress`，交给看板 orchestrator 派 worker。
- 白名单 `wecomAllowUsers`（逗号分隔 userid），空=不限制；`bao_selfcheck` 增 `wecom` 项（未配置只 warn，不判失败）。
- 与通知的关系：**群机器人 webhook 负责「结果主动来找你」；智能机器人长连接负责「你在企微里下指令」**。两者互补，不互相替代。

### v0.3 增量（2026-12-14）：同步深化

- `bao_intake` / `POST /api/dsh-bao/intake` 建卡后立即：`scanWorkspace(项目工作区)` → `deepenRequest(...)` → `addComment` 写 `<!-- dsh-bao:brief:v1 -->` 六段稿；返回体带 `brief`（lane/goal/files/questions/briefText）。
- 确定性、纯本地、不调模型：识别技术栈与测试命令（Node/Python/Go/Rust），按中文同义词匹配候选文件（报价→quote、图纸→drawing…），页面类请求优先 web/*.html。
- A 类 = 本地即时深化；C 类（迁移/生产/权限/数据/支付等词）照样出稿，但标注走人审，并由看板需求翻译官复核。
- 面板不再轮询：交办后直接内联展示「已本地深化 / 已抄送翻译官 + 目标 + 待确认」。

### v0.2.0 增量（2026-12-14）：注意力分诊补全

- `该做` 清单：普通 todo 不再被漏报；`counts.todos`、`triage.todos` 与面板一致。
- 活动判龄：blocked 风险改用「最近活动时间」（任务 updatedAt / createdAt / 最近评论取最大），P-5 那种「活干完了但卡没更新」不再报假风险。
- 就地操作：`POST /api/dsh-bao/action` 支持 `status`（backlog/todo/in_progress/blocked/in_review/done）与 `comment`；面板按钮即时写回并刷新。
- ~~交办翻译可见：面板轮询译稿~~（v0.3 起由同步深化取代）。
- `bao_selfcheck` 工具 + 面板「自检」按钮；`POST /api/dsh-bao/notify-test` 发测试通知。
- 面板空闲时 30 秒轮询，有执行中/审核中子任务时加快到 5 秒；页面隐藏时暂停，回到前台立即刷新。

## 实测记录（2026-12-14）

- `bao_triage`：新会话可调用；真实看板返回「等你拍板 0 件 · 该做 3 件 · 在推进 0 件 · 风险 0 条」。
- `bao_selfcheck`：新会话返回通过（当时版本 0.2.0），board/freshness/counts/todos/blocked/focus 六项 pass，im 为 warn（未配置 webhook）。
- 面板：角标 3；交办表单在顶部；三张 todo 各带 开始/搁置/备注；点「开始」该卡进入「在推进（1）」并自动刷新。
- 同步深化：`bao_intake` 建卡后 0.03 秒写入六段稿（查询系统实跑：报价页请求 → `web/equip_quote.html` 等 3 个候选；图纸请求 → `api/routers/drawings.py`、`web/drawings.html`）；C 类（如「清理图纸日志」）自动标人审。
- 交办：面板建卡 `LOCAL-21`（自测样例），保留原话+验收，需求翻译官接单（lane:A）；2 分钟内无译稿，显示「需求翻译中…」。测试卡已取消归档。
- 路由：`/api/dsh-bao/*` 需要页面同源 cookie，命令行直连当时 Web 端口 55301 会 401（端口以实际 GUI 为准），属正常鉴权；非 loopback 一律 403。
- **2026-12-16 诚实补充**：上段只覆盖 v0.2 当天实测过的项。v0.8–v0.10.1 的子任务闭环（启动/收尾/独立审核/重跑/IM/持久化）只在假 `agents`/`sessions` 的单元测试里验证过；单元测试替身带了 `.events` 数组，掩盖了真实宿主没有该字段的问题（v0.10.2 修复）。v0.10.2 已修正事件通道并补回归，但截至本段写下时**尚未在真机会话里做端到端实跑**（start → 收尾评论 → 独立审核 → 卡 done）；做完并记录前，不把 v0.8+ 子任务当成真机验收通过。
