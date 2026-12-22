# Changelog

本项目遵循语义化版本；日期为本地日期（Asia/Shanghai）。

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
