# Changelog

本项目遵循语义化版本；日期为本地日期（Asia/Shanghai）。

## [0.26.0] - 2026-12-24

### Added

- 共享已批准简报：`lib/subtask-brief.mjs` 新增 `parseBoardApprovalBody` / `findBoardBriefApproval`，只认位于最新简报评论之后、由需求翻译层 `dsh-intake`（作者名 `需求翻译官` 或 `dsh-intake`）写入的合法 `<!-- dsh-approval:v1 -->` 记录，并要求卡片当前带 `intake:approved`；`bao_subtask start/rerun` 与独立审核遇到这种人类批准直接沿用，不再重复弹宿主确认卡。无作者、作者为「小宝」、旧简报的批准、畸形记录仍不算批准，继续走审批账本或确认卡。
- `lib/backends/local.mjs` 的 `addComment` 支持可选的作者元数据（`authorName / authorId / threadId`），便于本地后端复现需求翻译层的批准记录。

### Changed

- 配套 `dsh-taskboard-orchestrator`（0.1.2）：`commitBrief` 在人类批准 C 类简报时同时写 `intake:approved` 与 `dispatch:ready` 并移到 `todo`，下一轮 dispatcher 自动起唯一 worker，不必再补打标签；打回、挂起、旧版 `decision` 路径与非人类流程不写 `dispatch:ready`，`dispatchEnabled` 总阀保留，A/B 类仍需显式 `dispatch:ready`。`MECHANISM.md` 与 `README.md` 同步。
- `package.json`、`lib/index.mjs` 的 `VERSION` 与健康接口测试同步升到 `0.26.0`。

### Verified

- 2026-12-24 Windows DSH Desktop `0.4.0-alpha.1`：Bao `node --test test/*.test.mjs` 234 通过 / 0 失败，`node scripts/check-encoding.mjs` 通过（76 文件），`node verify.mjs` 7 项通过；orchestrator `node --test test/*.test.mjs` 47 通过 / 0 失败。实机热重载成功：`plugin_manager set_bundle target=dsh-xiaobao enabled=false → true` 应用后 `bao_selfcheck` 返回 `v0.26.0 · 通过`（preset 已注册、存储 9 个组件健康、企微 online）；`@local/dsh-taskboard-orchestrator` 重载应用成功。真实人类批准卡闭环未代点，需人工实测。

## [0.25.0] - 2026-12-24

### Changed

- 适配 DSH Desktop `0.4.0-alpha.1`：`engines.dsh` 从 `>=0.3.0-rc.4 <0.4.0-0` 改为 `>=0.3.0-rc.4 <0.4.0-alpha.2`，解除本地 link 插件的 `incompatible-version` 拦截（DSH 以 `includePrerelease: true` 比较，旧上限 `<0.4.0-0` 会把 `0.4.0-alpha.1` 排除）；只声明实测版本，`0.4.0-alpha.2` 及更高版本仍被上限拦截。`package.json`、`lib/index.mjs` 的 `VERSION` 与健康接口测试同步升到 `0.25.0`。
- `verify.mjs` 增强真实运行时检测：`DSH_INSTALL_DIR/package.json` 位于 `app.asar` 内、普通 Node 读不到时，通过 `DSH_NODE_EXECUTABLE` 以 `ELECTRON_RUN_AS_NODE=1` 读取包内 `package.json`，避免被陈旧的 `runtime.json`（仍记 `0.3.0-rc.4`）误判；engines 缺失提示同步到新范围。
- 对照 0.4.0-alpha.1 源码确认所用宿主接口仍在：`agents.create`、`agentPresets.resolve/mount`、`tools.register/guard`、`session/event`、`sessions.snapshotEvents`。

### Verified

- 2026-12-24 Windows DSH Desktop `0.4.0-alpha.1`：`node verify.mjs` 7 项通过（232 单测全部通过，engines 检测到 `dsh=0.4.0-alpha.1` 满足新范围）；`plugin_manager set_bundle target=dsh-xiaobao enabled=false → true` 热重载应用成功，`bao_selfcheck` 返回 `v0.25.0 · 通过`（preset「小宝」已注册、存储 9 个组件健康、企微 online）。

## [0.24.0] - 2026-12-22

### Added

- 注意力分诊补齐：`in_review` 归入「待验收」并计入等你拍板；`backlog` 进该做清单（标「待排期」）；`blocked` 单列不进焦点；`bao_triage` 返回 `blocked`，`counts` 增加 `review / backlog / todo`。
- 小宝模式硬边界 `lib/bao-guard.mjs`（bundle 导出 `./guard`，preset 插件行 `bao-guard`）：preset 作用域内工具守卫只放行白名单（拒绝写文件/改文件/跑命令/结束进程/派生子代理等），工具参数与跨 chunk 输出哨兵命中工具调用特殊 token 时立即中止本轮；新增 6 项测试。

### Changed

- 默认轻量化：未显式配置时 `deepenMode` 不再自动深化（`bao_intake` 默认只建卡、不扫工作区、不调模型、不写评论）；`subtaskAutoReview=false`、`subtaskTimeoutAutoContinue=false`、时间线报告不自动生成/不实时跟进、`failureRecoveryEnabled=false`。都可显式配置打开。
- `preset-bao` 的 persona 与系统提示段重写为注意力助理守则：只读边界、防注入、特殊 token 中止、一次会话一个交付物、blocked 是卡住不是建议先做；`cordis.patch.yml` 根配置移除 `deepenMode: auto`。
- `subtask.test.mjs` / `subtask-observe.test.mjs` 的旧重流程用例显式打开 `subtaskAutoReview: true`，并新增默认不自动起审核的回归用例；`deepen-ai.test.mjs` 增加默认只建卡断言。

### Verified

- `node verify.mjs`：7 项通过，232 项单测全部通过；`node scripts/check-encoding.mjs` 与 `node scripts/release-check.mjs` 静态门禁通过；2026-12-22 真机热重载（`plugin_manager set_plugin enabled=false → true`）后 `bao_selfcheck` 返回 `v0.24.0 · 通过`。

## [0.23.1] - 2026-12-22

### Changed

- `engines.dsh` 更新为 `>=0.3.0-rc.4 <0.4.0-0`，解除 DSH Desktop 0.3.0-rc.4 对本地 link 插件的 `incompatible-version` 拦截；`package.json`、`lib/index.mjs` 的 VERSION 与健康接口测试同步升到 `0.23.1`。
- `verify.mjs` 读取真实运行时版本：优先 `DSH_RUNTIME_VERSION`，其次 `DSH_INSTALL_DIR/package.json` 与 DSH 会话的桌面运行时 `runtime.json`（`desktopVersion`），最后回退 `dsh --version`；建议范围同步更新。

### Fixed

- 企微连接升级重载后因 `wecomAllowUsers` 为空被 `missing-allowlist` 拦截的问题：在桌面 profile 配置允许的企微用户 ID 后恢复 `online`（本机配置，不入库）。

### Verified

- Windows 真实 DSH Desktop 0.3.0-rc.4 热重载 v0.23.1：`bao_selfcheck` 通过（存储 9 组件健康、wecom online）；`node verify.mjs` 与 `node scripts/release-check.mjs` 结果见 README「兼容性与发布」。

## [0.23.0] - 2026-12-22

### Added

- 数据控制 CLI `scripts/bao-backup.mjs`（`npm run backup -- <命令>`）：`list`、`export`、`import`、`restore`、`cleanup`，零依赖。
- `lib/storage-control.mjs`：白名单导出（不含 `secrets.json`、`wecom.log`、`triage.json`）、整包校验导入、导入前快照与中途失败回滚、仅同数据项轮转备份可恢复、恢复前现场保留、历史隔离文件 dry-run/实际清理、`storage-audit.jsonl` 操作审计。
- `/api/dsh-bao/storage`：GET 返回备份与降级状态的脱敏摘要；POST 仅允许 `export`，导入/恢复/清理必须在停用 DSH 后走 CLI。
- 面板新增「数据与备份」区：备份状态、降级/写锁告警、一键导出与 CLI 提示。
- `scripts/release-check.mjs` 发布门禁（`release:check` / `release:pack` / `release:tag`）：版本/README/CHANGELOG 一致性、tag 与干净工作区校验、包内容清单检查、从明确提交检出打包、SHA256 记录与干净解包注册冒烟。
- `CHANGELOG.md`、兼容矩阵与发布流程说明。

### Changed

- `engines.dsh` 增加上限：`>=0.1.1-rc.2 <0.1.2-0`（不含未验证的 0.1.2 预发布版）；`verify.mjs` 支持复合比较范围。
- `README.md` 安装说明更新到 `v0.23.0` 发布附件，发布包不再包含 `test/`、`verify.mjs` 与开发脚本。
- GitHub Actions 扩展为 Ubuntu + Windows、Node 22 的 verify 矩阵，并增加打包安装冒烟任务。

### Fixed

- 面板请求的 JSON 响应不再暴露本机绝对路径和备份文件名。
- 数据损坏或写失败时维持降级保护，不静默清空关键数据（v0.22.0 引入）。

## [0.22.0] - 2026-12-22

### Added

- 统一存储层 `lib/json-store.mjs`：原子写（tmp → fsync → rename → 目录同步）、轮转备份、JSON/schema 校验、损坏隔离、最近有效备份自动恢复、无备份时持久 `degraded` 只读保护、跨实例写锁。
- 关键数据全部接入统一存储：本地任务清单、静音表、IM 去重表、子任务运行记录、简报审批账本、时间线报告、知识库、失败续跑记录。
- 自审查新增 `storage` 检查；`/api/dsh-bao/health` 返回 `version / storageOk / storage` 与最近成功备份时间。

### Known limitations

- 本版未提供导出/导入、手工选择备份恢复与历史清理入口（由 v0.23.0 补齐）。

## [0.21.0] - 2026-12-22

### Added

- 真子智能体并行编排与等待态门控，父回合 yield 不再误判完成。
- 进度与证据展示子智能体实测状态；执行时限默认 20 分钟、硬上限 2 小时、超时自动续跑最多 2 次。
