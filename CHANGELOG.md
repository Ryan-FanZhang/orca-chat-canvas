# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。
发布时 `orca-plugin.json` 与 `package.json` 的 `version` 必须一致，并打 `vX.Y.Z` tag（`orca plugin install` 默认安装最新 tag）。

## [0.3.0] - 2026-12-19

### Changed
- 插件 id 改为 `chat-canvas`，从 GitHub 安装后的标识是 `<仓库所有者>.chat-canvas`。

### Fixed
- 面板请求中值为 `undefined` 的字段会让 Orca 以 `invalid_params` 拒绝整个请求，导致地图无法加载；现在发送前统一转成纯 JSON。
- `workspace.readContext` 不带 `workspaceId` 时，按工作区名称和分支找工作区；找不到时显示全部会话而不是空白。

### Added
- worker 集成测试（模拟宿主，严格 JSON 校验）、`scripts/check.mjs` 静态检查、GitHub Actions CI（Linux / Windows / macOS × Node 22 / 24）。

## [0.2.0] - 2026-12-19

### Added
- 支持 GitHub Copilot CLI 会话（`~/.copilot/session-state`），与 Claude Code 会话显示在同一张地图上，带 agent 标签。
- 设置：分别开关 Claude Code / Copilot，自定义两者的会话目录。

## [0.1.0] - 2026-12-19

### Added
- 首个原型：Claude Code 会话卡片地图、分叉与压缩续接识别、聚焦模式、卡片详情、在 Orca 中恢复会话。

[0.3.0]: https://github.com/Ryan-FanZhang/orca-chat-canvas/releases/tag/v0.3.0
