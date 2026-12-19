# Orca Chat Canvas

[![CI](https://github.com/Ryan-FanZhang/orca-chat-canvas/actions/workflows/ci.yml/badge.svg)](https://github.com/Ryan-FanZhang/orca-chat-canvas/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

一个 [Orca](https://github.com/stablyai/orca) 插件：把 **Claude Code** 和 **GitHub Copilot CLI** 的会话画成卡片地图。

- **一问一卡**：每条真实的用户提问是一张卡片，agent 的回答和工具调用次数折叠在卡片里
- **分支可见**：回退重问（rewind）、`--fork-session` 分叉、上下文压缩后续接的会话，都显示为从原卡片分出的虚线分支
- **跟着工作区走**：默认只看 Orca 当前工作区的会话，也可以切到「全部」
- **一键回到会话**：会话正在运行就切到它的终端，否则在新终端里恢复
- **自动刷新**：agent 状态变化后地图自动更新

思路来自 [dsh-synapse](https://github.com/liangmianya/dsh-synapse)，数据层和界面为 Orca 重写。

## 安装

需要 **Orca ≥ 1.4.291**（桌面版）。在终端里运行：

```sh
orca plugin install Ryan-FanZhang/orca-chat-canvas
```

插件会运行自己的代码，所以第一次运行会以退出码 3 结束，列出插件要的权限和一个指纹，并给出带 `--approve` 的完整命令。确认权限后照着运行即可：

```sh
orca plugin install Ryan-FanZhang/orca-chat-canvas --approve ap1-…
```

装好后在 Orca 右侧边栏打开「会话地图」（需要先打开任意一个工作区）。

> Windows 上如果 `orca` 不在 PATH 里，用完整路径：`%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe`。

更新与卸载：

```sh
orca plugin update ryan-fanzhang.chat-canvas
orca plugin uninstall ryan-fanzhang.chat-canvas
```

插件标识是 `<仓库所有者>.chat-canvas`，可以用 `orca plugin list` 确认。

## 权限

| 权限 | 用途 |
|---|---|
| `trusted-worker` | worker 是一个独立的 Node 进程，直接读本机的会话文件（`~/.claude/projects`、`~/.copilot/session-state`）。**它以你的账户权限运行，不是沙箱。** |
| `workspace:read` | 列出工作区，按路径把会话归到工作区，跟随当前工作区 |
| `history:read` | 读 Orca 的会话历史：会话属于哪个工作区、是否正在运行 |
| `agent:read` | 找到正在运行会话的终端；订阅 `agent.status.changed` |
| `agent:launch` | `agent.resume` 恢复会话 |
| `workspace:write` | `terminal.focus` 切到会话所在终端（这个权限范围较宽，插件只用到这一项） |
| `settings:own` | 插件自己的设置 |

面板运行在 Orca 断网的隔离 webview 里，只通过 `plugin.request` 和 worker 通信；插件不联网，不上传任何数据。

## 支持的 agent

| agent | 会话位置 | 一张卡片 | 恢复 |
|---|---|---|---|
| Claude Code | `~/.claude/projects/*/<id>.jsonl`（或 `$CLAUDE_CONFIG_DIR/projects`） | 一条真实用户消息（去掉系统注入和工具结果） | `agent.resume`，agent=`claude` |
| GitHub Copilot CLI | `~/.copilot/session-state/<id>/events.jsonl` + `workspace.yaml`（或 `$COPILOT_HOME/session-state`） | 一条 `user.message`；`assistant.message` 的文字与工具请求折叠进去 | `agent.resume`，agent=`copilot` |

Orca 设置 → 插件 → Chat Canvas 里可以分别关掉某个 agent，或改会话目录。

## 使用

- 拖动平移；滚轮上下、Shift+滚轮左右；Ctrl/⌘+滚轮或 `+` `-` 缩放，`0` 适应窗口
- ☰ 会话列表：点一个会话进入聚焦模式（它和它的分支高亮，其余变暗）
- 点卡片：底部显示完整问答，可「在 Orca 中打开会话」或复制 resume 命令

## 开发

只用 Node 内置模块，无需 `npm install`。需要 Node ≥ 22。

```sh
npm run ci        # 语法检查 + 清单检查 + 全部测试（CI 跑的就是这个）
npm run dev       # 不装 Orca 也能预览：真 worker + 模拟宿主 + 本机真实会话，打开 http://127.0.0.1:4317/
npm run validate  # 用 Orca 自己的校验（需要装了 Orca）
```

在 Orca 里边改边看：

```sh
orca plugin dev watch .
```

代码结构和数据格式见 [docs/architecture.md](docs/architecture.md)，贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 已知限制

- 只读：还不能从卡片发起分叉
- 只读本机会话；SSH、WSL 内部或远程 Orca 主机上的会话看不到
- 不包括 VS Code 里的 Copilot Chat
- Copilot CLI 分叉会话在 `workspace.yaml` 里的来源字段尚未见过真实样本；识别不到时分叉显示为独立一列
- 布局每次自动计算，不保存手动拖动的位置

## 许可

[MIT](LICENSE)
