# 小宝（dsh-xiaobao）

[![GitHub Release downloads](https://img.shields.io/github/downloads/zhishang-eng/dsh-xiaobao/total?style=flat-square)](https://github.com/zhishang-eng/dsh-xiaobao/releases)

> 装在 DSH 里的注意力收敛型助理：把「多个项目 + 一堆任务」收敛成**一次只做一个决定**。

源码与发布：[zhishang-eng/dsh-xiaobao](https://github.com/zhishang-eng/dsh-xiaobao)（MIT 许可）。npm 暂未上架，请用 Release 附件或源码安装。

## 它解决什么

人同时管几个项目时，真正稀缺的不是执行力，是注意力。小宝 不重复造任务管理器，而是在本机已有的任务看板（`dsh-taskboard`）、需求翻译流程（`dsh-taskboard-orchestrator`）之上补六件事：

1. **统一入口**：侧边栏「小宝」，一个面板看全部项目；角标 = 等你拍板 + 该做。
2. **注意力分诊**：该拍板的急事 → 该做清单（所有 todo，按到期/优先级/最近活动排）→ 卡住 → 在推进；只给 3 条焦点。
3. **就地处理**：卡片上直接「开始 / 搁置 / 备注」，不用跳回看板。
4. **一句话交办 + 同步深化**：面板或会话里一句话落成任务卡，保留原话、自动选项目、同名去重；建卡后 **立刻深化**成六段稿（目标/现状/改动范围/涉及文件/验收/验证/风险）写回评论——`deepenMode=auto`（默认）让模型读少量候选文件补全，超时/报错/不合规自动回落本地规则稿；C 类高风险仍交给看板需求翻译 gate 复核。
5. **自审查 + IM 摘要**：`bao_selfcheck` 检查数据新鲜度、计数一致性、blocked 是否有解释、IM 是否配置；新出现的待拍板/卡住项可推飞书或企业微信。
6. **子任务监管**：`bao_subtask` 按卡起一个「标准模式（可写）」子任务执行并监管（暂停 / 纠正 / 重跑 / 独立审核）；交付须独立审核 PASS 或用户明确授权验收。
7. **会话时间线报告**：`bao_report` 把会话里有界摘录的最新进展压成一份落盘小结（最新进展 / 工具活动与报错 / 下一步），换会话或重启后仍能回答「刚才做到哪」；模型可选补写，不可用时自动回落规则稿。

## v0.3 增量（2026-12-14）：同步深化

- `bao_intake` / `POST /api/dsh-bao/intake` 建卡后立即：`scanWorkspace(项目工作区)` → `deepenRequest(...)` → `addComment` 写 `<!-- dsh-bao:brief:v1 -->` 六段稿；返回体带 `brief`（lane/goal/files/questions/briefText）。
- 确定性、纯本地、不调模型：识别技术栈与测试命令（Node/Python/Go/Rust），按中文同义词匹配候选文件（报价→quote、图纸→drawing…），页面类请求优先 web/*.html。
- A 类 = 本地即时深化；C 类（迁移/生产/权限/数据/支付等词）照样出稿，但标注走人审，并由看板需求翻译官复核。
- 面板不再轮询：交办后直接内联展示「已本地深化 / 已抄送翻译官 + 目标 + 待确认」。

## v0.4 增量（2026-12-14）：企微长连接指令

- 新增 `lib/wecom.mjs`：出站 WebSocket 连 `wss://openws.work.weixin.qq.com`，订阅/心跳/指数退避重连；入站 `aibot_msg_callback` → `aibot_respond_msg` 被动回复，失败退化为 `aibot_send_msg`。
- 新增 `lib/command.mjs`：`看板 / 开始 <卡号> / 状态 <卡号> / 交办 项目：一句话 [验收：…] / 帮助`；`开始` 直接把卡推进 `in_progress`，交给看板 orchestrator 派 worker。
- 白名单 `wecomAllowUsers`（逗号分隔 userid），空=不限制；`bao_selfcheck` 增 `wecom` 项（未配置只 warn，不判失败）。
- 与通知的关系：**群机器人 webhook 负责「结果主动来找你」；智能机器人长连接负责「你在企微里下指令」**。两者互补，不互相替代。

## v2 增量（2026-12-14）

- `该做` 清单：普通 todo 不再被漏报；`counts.todos`、`triage.todos` 与面板一致。
- 活动判龄：blocked 风险改用「最近活动时间」（任务 updatedAt / createdAt / 最近评论取最大），P-5 那种「活干完了但卡没更新」不再报假风险。
- 就地操作：`POST /api/dsh-bao/action` 支持 `status`（backlog/todo/in_progress/blocked/in_review/done）与 `comment`；面板按钮即时写回并刷新。
- ~~交办翻译可见：面板轮询译稿~~（v0.3 起由同步深化取代）。
- `bao_selfcheck` 工具 + 面板「自检」按钮；`POST /api/dsh-bao/notify-test` 发测试通知。
- 面板空闲时 30 秒轮询，有执行中/审核中子任务时加快到 5 秒；页面隐藏时暂停，回到前台立即刷新。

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

## 给别人的 30 秒上手

1. `plugin_manager install_bundle → <本目录或发布包>`；
2. `plugin_manager set_plugin target=include:bao enabled=true`；
3. 侧边栏点「小宝」。**没有看板也能用**：`auto` 探测不到 47825 时会落到本地清单，同样能分诊、交办、就地改状态；
4. 想接看板：装 `dsh-taskboard` 后保持 `backend: auto` 即可，无需改代码。

## 安装

本仓库已是一个 DSH bundle。先取得插件目录，二选一：

- 下载 [v0.10.2 Release 附件 dsh-xiaobao-0.10.2.tgz](https://github.com/zhishang-eng/dsh-xiaobao/releases/download/v0.10.2/dsh-xiaobao-0.10.2.tgz)，解压到任意目录（v0.11.0 尚未发布附件，尝鲜请直接 clone 仓库）；
- 或 `git clone https://github.com/zhishang-eng/dsh-xiaobao.git`。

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

## 小宝模式（v0.6）：专用 Agent preset

装好后，新会话选 Agent 时会多一个「小宝」模式（loader row `preset-bao`）。它和标准模式共用同一份看板数据，但工具面是收敛的：

| | 标准模式 | 小宝模式 |
|---|---|---|
| 分诊 / 交办 / 子任务监管工具 | `bao_triage` / `bao_intake` / `bao_selfcheck` / `bao_subtask` | 同左（宿主注册，两种模式都在） |
| 编码工具（bash / pwsh / edit / grep…） | 有 | 无 |
| 文件 | 读写 | 只读 `read` |
| 角色 | 编码 agent | 注意力助理：先给结论，再给证据；要落地实现就按卡起标准模式子任务并监管 |

用法：开会话时选「小宝」，它就只做分诊、交办、深化、汇报和监管；自己仍然不改代码，要落地实现时用 `bao_subtask` 按卡启动「标准模式（可写）」子任务并监管，或者切回标准模式把卡号丢进去。

> preset 由本 bundle 的 `cordis.patch.yml` 第二个 `- insert:` 块声明。改完执行 `plugin_manager set_plugin target=include:preset-bao enabled=false` 再 `enabled=true` 生效。

## v0.7 增量（2026-12-15）：汇报网关 + 一键小宝模式会话

- **每日简报**（`lib/digest.mjs`）：近 24 小时完成了什么 → 今天先做哪张 → 谁在等你拍板 → 哪些卡住了；默认每天 `digestTime`（08:30）推一次到 IM，同一天不重推，休眠错过开机补推一次。纯函数、无 IO，方便单测。
- **`bao_digest` 工具**：会话里问「今天怎么样 / 给我一份日报 / 推一份简报」时调用；只有用户明确要推才 `send=true`。
- **面板「推简报」**：`POST /api/dsh-bao/digest?send=1`，即时生成并推送。
- **新完成播报**：`notifyOnDone`（默认开）——卡变 done 时推一条完成播报（最多列 5 张），首次启动只播种不刷历史。
- **面板「小宝模式汇报」一键入口**：不用手动新建会话再选 Agent。点一下 → `POST /api/dsh-bao/report-session` → 宿主用 `ctx.agents.create({ meta: { cwd, agentPreset: 'bao' }, setup: mount('bao') })` 真开一个「小宝」模式会话并发出汇报请求 → 面板跳到该会话。
  - 预设尚未注册（典型：刚升级/刚装插件还没重启 DSH）时返回 503 并提示重启，不会建半截会话。
  - `bao_selfcheck` 新增 `preset` 项：能一眼看出「小宝」模式有没有注册；没有 `agentPresets` 服务的宿主（CLI/headless）只算提示不判失败。
  - 会话 `cwd` 默认主目录，可在请求体里传 `cwd` 覆盖。

## v0.8 增量（2026-12-15）：标准模式子任务监管（`bao_subtask`）

- **按卡启动**：`lib/subtask.mjs` + `bao_subtask` 工具。`action=start` 传卡号 `task`（可选 `cwd` / `timeoutMinutes` / `mode=standard`），宿主用 `ctx.agents.create` 真开一个「标准模式（可写）」执行会话，不是小宝自己写代码。启动即把卡置为 `in_progress`，记录 `runId / attempt / sessionId / cwd / timeout`。
- **监管**：`action=status` 看状态 / 时长 / 尝试次数；`action=output` 看最近输出与工具调用；`action=correct` 追加纠正评论并实时 steer 执行中的会话；`action=pause` 取消当前回合并回写暂停评论；`action=rerun` 新建一次尝试，把上次结果 / 证据 / 纠正 / 审核意见带入重跑提示。
- **结束回写**：子任务结束（完成 / 失败 / 超时 / 取消）自动把结果与证据（汇报文本、改动文件、执行的命令与退出码、工具错误）写进卡片评论；完成时卡进 `in_review`。
- **超时**：到时限自动 cancel 会话、标 `timed_out` 并回写带证据的超时评论，卡留 `in_progress` 等 `correct` / `rerun`。
- **审核闭环**：默认完成后自动起一个独立审核会话（`reviewPreset=bao`，只读文件）读卡与证据，只认明确的 `REVIEW: PASS` / `REVIEW: CHANGES`；PASS 才把卡推进 `done`，CHANGES 退回 `in_progress` 并把审核意见喂给下一次 `rerun`。审核超时或无明确结论 → `review_error`，绝不自动通过，可手动 `action=review` 重审。
- **授权验收**：只有用户明确说「你来验收 / 授权你验收」时，才可用 `action=accept` 并传 `authorizedByUser=true` + `authorization`（用户原话）；否则拒绝。执行者与小宝都不能自己开单自己判通过。
- **配置**：`subtaskAutoReview`（默认 `true`）、`reviewPreset`（默认 `bao`）、`subtaskReviewTimeoutMinutes`（默认 `15`）。

## v0.9 增量（2026-12-15）：子任务可见可管

- **面板子任务区**：`/api/dsh-bao/triage` 响应附带 `subtasks`，面板在交办区下方列出子任务（状态、卡号、尝试次数、耗时、错误 / 审核意见）；有执行中或审核中的子任务时自动加快刷新。
- **面板操作**：执行中可「暂停」「纠正」；失败 / 超时 / 要求修改 / 审核异常 / 中断后可「重跑」「纠正」「审核」；`todo` 卡片上新增「派小宝干」直接发起标准模式子任务（启动 / 重跑前有确认）。交付验收不提供面板按钮——`accept` 仍只能在会话里由用户明确授权。
- **状态变化推 IM**（`notifyOnSubtask`，默认开，需配 `imWebhook`）：通过审核、审核要求修改、审核未给出结论、失败、超时、手动审核模式下待发起审核，各推一条到群机器人；running / reviewing 等中间态不推，避免刷屏。
- **运行记录持久化**：每次状态跳变把运行快照原子写入 `~/.dsh/storages/dsh-bao/subtasks.json`（保留最近 50 条）。插件重载或 DSH 重启后，上次没结束的运行显示为 `interrupted`（带原因），可查看上次输出并「重跑」；重跑提示会带入上次输出、证据、纠正与审核意见。
- **新路由** `GET/POST /api/dsh-bao/subtask`：仅 loopback；GET 查状态 / 列表，POST 只开放白名单动作 `start / status / output / correct / pause / rerun / review`（不开放自定义 `cwd`，明确拒绝 `accept`）。

## v0.10 增量（2026-12-15）：深化接模型（规则稿兜底）

- **模型深化**（`lib/deepen-ai.mjs`）：建卡后先用本地规则生成六段稿，再在 `deepenMode=auto`（默认）下调用宿主 `llm` 服务，让所选模型读一小段仓库上下文（最多 3 个候选文件 / 每个 6000 字 / 合计 15000 字，跳过二进制、超大文件与工作区外路径）补全目标、改动范围、验收、验证命令与风险边界；最终评论仍带 `<!-- dsh-bao:brief:v1 -->` 标记与六段结构。
- **模型选择**：显式 `deepenProvider` + `deepenModel` 优先；否则跟随宿主默认模型（`agentDefaultModel.currentSelection()`）。模型标签写进评论（`由模型深化（provider/model）`）与 `bao_intake` 返回的 `brief.model`。
- **护栏**：45 秒超时（`deepenTimeoutSeconds`，范围 5–300）、未配置模型、宿主无 `llm` 服务、模型报错、输出非 JSON 或缺少 `goal` —— 任一情况都回落规则稿并在评论/返回值里说明原因（`source:'rules'`、`fallbackReason`）；C 类高风险分级与「维护窗口」类问题始终沿用规则稿，模型不能把风险降级；模型给出的 `files` 只能落在候选集合内。
- **隐私**：`deepenMode=auto` 时会把候选文件的节选发给所选模型；用云端模型即意味着这些节选会出本机。不想外发就设 `deepenMode: rules`（完全本地规则），或把 `deepenProvider/deepenModel` 指向本地 Ollama 模型。
- **面板**：交办表单与任务详情里的深化稿会显示「由模型深化（model）/ 本地规则稿」，回落时显示 `模型深化未采纳：原因`；面板提交交办的 API 超时提升到 120 秒。

## v0.10.1 增量（2026-12-15）：评审整改

- **派单互斥**：`bao_subtask` 的 `start` 在卡片已是 `in_progress` 或带运行中标签（`intake:running` / `worker:running`）时拒绝启动，提示等外部 worker 结束或先清运行标签；`rerun` 也拒绝带运行中标签的卡（暂停后的自家卡可重跑）。避免小宝与看板 orchestrator 同卡双写。（`dispatch:ready` 是待领取，不算运行中。）
- **审核结论只认最后一行**：`parseReviewVerdict` 取审核输出的最后一个非空行（容忍列表符/加粗/反引号/句末标点），严格匹配 `REVIEW: PASS` 或 `REVIEW: CHANGES`；正文引用执行者原文里的旧结论不再误判，无明确末行结论一律 `review_error`。
- **符号链接越界封堵**：`readCandidateFiles` 在 `resolve` 前缀检查后再 `realpath` 复核，候选路径通过符号链接/目录联接逃出工作区会被跳过。
- **模块拆分**：`lib/subtask.mjs` 只留状态机；纯函数/提示词/渲染移到 `lib/subtask-render.mjs`，落盘移到 `lib/subtask-store.mjs`（导出面不变）。
- **CI**：`.github/workflows/verify.yml` 在 push/PR 时跑 `node verify.mjs`。

## v0.10.2 增量（2026-12-16）：真机会话事件通道修复

- **修复子任务永不收尾（P0）**：真实宿主的 `Session` 没有 `.events` 字段，会话日志要经 `snapshotEvents()` 同步读取（`readEvents()` 是异步版本）。`lib/subtask.mjs` 的 `getEvents` 与 `lib/index.mjs` 的 `waitReportTurn` 原先读 `session.events`，真实环境下恒为空数组——执行会话结束时状态机看不到 `turn/end`，不会回写结果、也不会触发独立审核，面板/`status` 停在 `running`。现改走 `snapshotEvents()` 并保留本进程 `session/event` 缓冲，覆盖会话从 sessions 服务移除后的收尾时间窗；`inject` 补上 `sessions`。测试替身同步改成只暴露 `snapshotEvents()`，防回归。
- **派单互斥标签对齐真实看板**：看板/orchestrator 的运行中标签只有 `intake:running` 与 `worker:running`；`dispatch:ready` 是待领取、不算运行中。移除并不存在的 `dispatch:running`（代码、测试、文档同步）。
- **面板计数补全**：「子任务」标题始终显示条数（含暂停 / 超时 / 出错等待关注记录，原先进度计数为 0 时数字消失），「此刻该管的事」标题也显示条数。
- **审核限制写明**：默认审核预设 `bao` 只读、没有 shell，不能独立复跑验收命令；审核提示要求它核对工作目录文件与会话证据，关键验收只能靠执行命令确认而证据不足时必须给 `REVIEW: CHANGES`，不得臆断通过。

## v0.11.0 增量（2026-12-16）：会话时间线进展报告（`bao_report`）

- **解决什么**：`lib/timeline-reports.mjs` 监听宿主 `session/event`，为本进程见过的会话保留有界事件缓冲（最多 30 个会话 / 每会话 600 条），按会话游标只总结新增事件；也可在手动生成时通过 `sessions.get(id).snapshotEvents()` 读取会话日志。它只读、不建独立会话、不占任务卡、不依赖任务看板。
- **有界摘录**：规则摘录只看最近 400 个事件，最多保留 8 段助手文本（每段截到 1200 字）、工具名计数、最近工具报错与回合结束状态；不保留工具参数与完整工具输出，文本在落盘前抹掉常见凭据形态。摘录被截断或会话重建导致事件数小于游标时，游标归零避免漏报。
- **报告内容**：`最新进展 / 此前进展 / 工具活动 / 遇到问题 / 回合状态 / 下一步`，由 `buildRuleReport` 先生成确定性规则稿；标题取会话名（无则短 id），并保留工作目录。报告落盘在 `~/.dsh/storages/dsh-bao/timeline-reports.json`（原子写，最多保留 100 份），重启后可查。
- **模型摘要（可选）**：`timelineReportMode=auto`（默认）且配置/宿主默认模型可用时，把有界摘录交给 `llm.stream` 生成更自然的 JSON 摘要；`rules` 只用本地规则稿。模型不可用、超时（`timelineReportTimeoutSeconds`，默认 25 秒）、报错、输出不合规或缺少非空 `summary/progress` 一律回落规则稿，并在报告与面板显示原因；模型不能编造不存在的结论，输出会再次截断与去凭据。
- **增量与防重复**：同一会话没有新进展时 `generate` 返回 `created:false` 并保留上一份报告；`force:true` 会用最近窗口强制重做一份。同一会话并发生成只跑一次，后到请求返回「正在生成」。
- **自动与手动**：`timelineReportsEnabled`（默认开）启动定时巡检（默认每 60 秒查看，阈值 `timelineMinNewEvents=8` 且冷却 `timelineReportMinutes=30` 分钟）；面板新开「会话时间线」区，可看最近报告、有新进展的会话与来源（模型/规则），并手动「总结最近活跃会话 / 总结这个会话」；`bao_report` 工具支持 `action=generate/list/latest`，路由 `GET/POST /api/dsh-bao/timeline-reports` 同源可见（仅 loopback，写方法只开放 `generate/latest`）。

## 配置（`cordis.patch.yml` 的 row config）

| 键 | 默认 | 说明 |
|---|---|---|
| `backend` | `auto` | `auto` 探测看板、不可达则落本地；`local` 只用本地清单；`taskboard` 强制看板 |
| `apiBase` | `http://127.0.0.1:47825` | 任务看板 HTTP API |
| `pollMinutes` | `5` | 宿主后台刷新分诊快照的间隔（分钟）；面板空闲时最多每 30 秒拉一次，有活跃子任务时加快到每 5 秒 |
| `staleHours` | `24` | blocked 超过多久算「卡住」 |
| `wipLimit` | `2` | 每项目同时在推进的上限，超出记风险 |
| `focusLimit` | `3` | 焦点区最多展示几条 |
| `imWebhook` | `空` | 飞书/企业微信机器人 webhook；支持 `feishu` 文本消息与企微 `msgtype=text` |
| `digestEnabled` | `true` | 是否每天定时推每日简报 |
| `digestTime` | `08:30` | 每日简报推送时刻（本地时间 HH:MM） |
| `notifyOnDone` | `true` | 卡完成时是否推一条完成播报 |
| `notifyOnSubtask` | `true` | 子任务通过审核 / 需修改 / 失败 / 超时 / 待审核时是否推 IM |
| `wecomBotId` | `空` | 企微智能机器人「长连接」BotID |
| `wecomBotSecret` | `空` | 企微智能机器人「长连接」Secret（与 URL 回调的 Token/AESKey 不是同一套） |
| `wecomAllowUsers` | `空` | 允许下指令的企微 userid，逗号分隔；空=不限制 |
| `wecomUrl` | `空` | 覆盖长连接地址，默认官方地址，一般不用填 |
| `subtaskAutoReview` | `true` | 子任务完成后是否自动起独立审核会话 |
| `reviewPreset` | `bao` | 独立审核会话使用的 agent preset |
| `subtaskReviewTimeoutMinutes` | `15` | 独立审核会话的超时分钟数 |
| `deepenMode` | `auto` | `auto`=建卡后让模型深化六段稿（失败回落规则稿）；`rules`=只用本地规则，不调模型 |
| `deepenProvider` | `空` | 深化用模型提供方；空则跟随宿主默认模型 |
| `deepenModel` | `空` | 深化用模型；空则跟随宿主默认模型 |
| `deepenTimeoutSeconds` | `45` | 模型深化超时（秒），超时回落规则稿 |
| `timelineReportsEnabled` | `true` | 是否启用会话时间线报告定时巡检 |
| `timelineReportAuto` | `true` | 是否允许定时自动总结；`false` 只保留手动/工具生成 |
| `timelineReportMode` | `auto` | `auto`=模型可用时补摘要，失败回落规则稿；`rules`=只用规则稿 |
| `timelineReportProvider` | `空` | 时间线摘要用模型提供方；空则跟随宿主默认模型 |
| `timelineReportModel` | `空` | 时间线摘要用模型；空则跟随宿主默认模型 |
| `timelineReportMinutes` | `30` | 同一会话自动总结的最短间隔（分钟） |
| `timelineMinNewEvents` | `8` | 自动总结所需的最少新增事件数 |
| `timelineReportCheckSeconds` | `60` | 巡检间隔（秒，范围 5–3600） |
| `timelineReportTimeoutSeconds` | `25` | 模型摘要超时（秒，范围 3–120），超时回落规则稿 |
| `timelineMaxReports` | `100` | 最多保留的报告份数（范围 1–500） |

## 企业微信指令（v0.4）

1. 企微后台 → 工作台 → 智能机器人 → 选中机器人 → API 模式 → 连接方式选「长连接」→ 复制 **BotID + Secret**。
2. 填进 profile 的 `bao.config.wecomBotId / wecomBotSecret`，重载插件；`bao_selfcheck` 的 `wecom` 从 warn 变 pass。
3. 在企微里先给机器人发一句话（例如「看板」）——第一条必须由你发起；之后它才能主动发消息。

指令：`看板`、`开始 <卡号>`、`状态 <卡号>`、`交办 <项目>：<一句话> 验收：<标准>`、`帮助`。

## 给 agent 的工具

- **`bao_triage`**：返回全局（或单项目）分诊：`counts / focus / todos / attention / byProject / risks`。用户问「先做哪个 / 有什么等我 / 有没有卡住」时用。
- **`bao_intake`**：把一句话交办变成任务卡。参数 `request`（必填，用户原话）、`project`、`title`、`acceptance`；同项目同名未完成卡不会重复创建。
- **`bao_selfcheck`**：自审查。返回 `ok / version / checks[] / counts`，其中 `im` 为 warn 不算失败。
- **`bao_subtask`**：按卡启动并监管「标准模式（可写）」子任务。`action` 可选 `start / status / output / correct / pause / rerun / review / accept`；参数 `task`（卡号）、`runId`、`cwd`、`timeoutMinutes`、`timeoutSeconds`、`mode=standard`、`prompt`、`text`、`note`、`reason`、`autoReview`、`tail`、`authorizedByUser`、`authorization`。详见上方 v0.8 / v0.10.1 说明。
- **`bao_report`**：会话时间线报告。`action=generate`（默认，可选 `sessionId`、`force`）生成或返回最近报告；`action=list` 看最近报告与有新进展的会话（可选 `limit`）；`action=latest` 看最近一份（可按 `sessionId` 过滤）。模型失败不报错，回落规则摘要在文本中注明原因。

系统提示段（order 207）约定：交办先确认项目与验收再建卡；汇报用「卡号 + 一句话标题 + 卡了多久」；一次只抛一个待决定问题；被问「小宝还准不准」时先跑 `bao_selfcheck`。

## HTTP 接口（仅 loopback）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/dsh-bao/triage?project=<名称或 id>` | 分诊结果（含 `subtasks` 子任务列表） |
| POST | `/api/dsh-bao/intake` | `{request, project?, title?, acceptance?}` 建卡 |
| GET | `/api/dsh-bao/task?id=<卡 id 或卡号>` | 单卡 + 最近一条需求翻译稿 |
| POST | `/api/dsh-bao/action` | `{id, action:'status', status}` 或 `{id, action:'comment', text}` |
| GET | `/api/dsh-bao/selfcheck` | 自审查结果 |
| GET | `/api/dsh-bao/health` | 插件与看板连通状态 |
| POST | `/api/dsh-bao/notify-test` | 发一条测试 IM 通知 |
| GET/POST | `/api/dsh-bao/subtask` | GET 查子任务状态 / 列表；POST `{action, runId/task, ...}` 白名单动作（暂停 / 纠正 / 重跑 / 审核 / 启动），拒绝 `accept` |
| GET/POST | `/api/dsh-bao/timeline-reports` | GET `?limit&sessionId` 查报告与会话；POST `{action:'generate'|'latest', sessionId?, force?, limit?}` |

非 loopback 请求一律 403。写操作包括：建卡、改状态、加评论、发通知，以及子任务的启动/暂停/纠正/重跑/审核与运行快照落盘。

## 数据与降级

- 分诊快照落盘：`~/.dsh/storages/dsh-bao/triage.json`；IM 去重键：`~/.dsh/storages/dsh-bao/notified.json`；子任务运行快照：`~/.dsh/storages/dsh-bao/subtasks.json`（重启后未结束的运行标 `interrupted`，可重跑）；时间线报告：`~/.dsh/storages/dsh-bao/timeline-reports.json`（最多保留 100 份）。
- 看板不可用：工具与面板返回错误并保留上次快照；不会阻塞会话。
- `dispatchEnabled=false`（默认）时，交办只建卡不自动执行；看板侧执行依赖 `dispatchEnabled=true` 的 orchestrator。小宝自己的子任务走 `bao_subtask`（按卡启动标准模式会话），与看板 orchestrator 互斥：卡片已 in_progress 或带运行中标签时小宝拒绝派单。

## 边界（诚实版）

- 不做第二套任务库或翻译器；看板仍是任务状态的事实源。小宝能按卡启动标准模式子任务（`bao_subtask` / 面板「派小宝干」），但卡片已被外部 worker 占用时拒绝重复派单；交付进入 done 必须经独立审核会话判定 PASS 或用户明确授权验收。
- **深化**：`deepenMode=rules` 时仍是「本地规则稿」，候选文件靠同义词启发式；`deepenMode=auto`（默认）会由模型读最多 3 个候选文件节选补全六段稿，但上限严格——不是 agent 级仓库调研，真正的仓库调研仍由 C 类 gate 的会话完成。模型不可用/超时/输出不合规时回落规则稿，建卡不受影响。
- **独立审核不是自动化测试**：审核会话默认用只读 `bao` 预设，没有 shell，只能读工作目录文件、卡片、执行者汇报与会话提取的证据（命令、输出摘要），不能亲自复跑验收命令或确认测试现场。PASS 表示可读证据与产物足以支持验收；证据不足时审核提示要求给 `REVIEW: CHANGES`。若需要「亲自跑命令」的验收，目前仍需人来做或等后续专用只读执行预设。
- **时间线报告只覆盖本进程加载后见到的会话事件**：本进程 `session/event` 缓冲上限 30 个会话 × 600 条；重启后旧报告仍在，但历史事件需要宿主 `sessions` 服务仍能提供 `snapshotEvents()` 才能重新摘录。默认 `auto` 模型模式会把有界摘录发给所选模型（可能含助手文本与工作目录路径）；不想外发就设 `timelineReportMode: rules` 或指向本地 Ollama。报告是辅助回忆，不等于完整审计日志。
- **自动选项目按宿主进程 cwd 匹配**：DSH 宿主 cwd 不是会话工作区时（例如桌面版），`auto` 会回退到「全局」；面板下拉可显式选项目，agent 工具可显式传 `project`。
- 面板依赖 DSH 侧边栏/中间列 DOM；结构大改时入口可能暂时消失，自愈观察器会重挂，但工具与路由不受影响。
- 不做移动端；群机器人 webhook 只做单向摘要推送（待拍板/卡住/完成播报/子任务状态变化），双向指令走企微智能机器人长连接（v0.4）。
- **企微长连接只能被动回复**：用户不发消息，机器人不能主动开口（官方限制）；主动通知走群机器人 webhook，不要混用。
- 企微同一机器人只允许一条长连接，新连接会踢掉旧的；切到长连接后，原来的 URL 回调 Token/AESKey 作废。
- 企微指令 `开始` 只是把卡推进 `in_progress`，真正执行依赖看板 orchestrator（`dispatchEnabled=true`）；小宝自己的执行走 `bao_subtask`。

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

测试覆盖：等待/该做/阻塞/开工分诊与排序、活动判龄、WIP 超限与项目空转、`resolveProject`（显式/模糊/工作区回退）、标题推导、建卡描述模板、同名去重、`deepen` 关键词/候选文件/风险词/六段稿/验收降级、模型深化（选模型、限读文件/realpath、JSON 容错、C 类不降级、超时/报错回落规则稿）、子任务监管/审核/持久化/通知/派单互斥与 HTTP 路由，以及时间线报告（有界摘录/凭据抹除/模型校验与回落/游标与重启/定时冷却/HTTP 与工具接入）（共 111 例，含 `snapshotEvents()` 与 `session/event` 缓冲收尾回归）。

## 实测记录（2026-12-14）

- `bao_triage`：新会话可调用；真实看板返回「等你拍板 0 件 · 该做 3 件 · 在推进 0 件 · 风险 0 条」。
- `bao_selfcheck`：新会话返回通过（当时版本 0.2.0），board/freshness/counts/todos/blocked/focus 六项 pass，im 为 warn（未配置 webhook）。
- 面板：角标 3；交办表单在顶部；三张 todo 各带 开始/搁置/备注；点「开始」该卡进入「在推进（1）」并自动刷新。
- 同步深化：`bao_intake` 建卡后 0.03 秒写入六段稿（查询系统实跑：报价页请求 → `web/equip_quote.html` 等 3 个候选；图纸请求 → `api/routers/drawings.py`、`web/drawings.html`）；C 类（如「清理图纸日志」）自动标人审。
- 交办：面板建卡 `LOCAL-21`（自测样例），保留原话+验收，需求翻译官接单（lane:A）；2 分钟内无译稿，显示「需求翻译中…」。测试卡已取消归档。
- 路由：`/api/dsh-bao/*` 需要页面同源 cookie，命令行直连当时 Web 端口 55301 会 401（端口以实际 GUI 为准），属正常鉴权；非 loopback 一律 403。
- **2026-12-16 诚实补充**：上段只覆盖 v0.2 当天实测过的项。v0.8–v0.10.1 的子任务闭环（启动/收尾/独立审核/重跑/IM/持久化）只在假 `agents`/`sessions` 的单元测试里验证过；单元测试替身带了 `.events` 数组，掩盖了真实宿主没有该字段的问题（v0.10.2 修复）。v0.10.2 已修正事件通道并补回归，但截至本段写下时**尚未在真机会话里做端到端实跑**（start → 收尾评论 → 独立审核 → 卡 done）；做完并记录前，不把 v0.8+ 子任务当成真机验收通过。

## 编码守卫（2026-12-14）

本仓库发生过一次 UTF-8 源码被 GBK 往返写坏的事故（PowerShell 5.1 默认编码），当时测试仍全绿、文件已不可用。现在：

- `node scripts/check-encoding.mjs` 检查 BOM / U+FFFD / 私用区字符 / CRLF；
- `node --test` 里的 `test/encoding.test.mjs` 会对全仓库跑同一守卫，坏文件直接变红；
- 规则：**不要用 PowerShell 读写含中文的源码**，统一用编辑器 / write 工具，或 python `encoding="utf-8"`。

## 凭据

企微 BotID/Secret 与群机器人 webhook 不再写进 profile 配置，默认读 `~/.dsh/storages/dsh-bao/secrets.json`（ACL 仅当前用户）；配置文件只留非敏感项。
