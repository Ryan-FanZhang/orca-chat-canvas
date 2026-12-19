# 架构

```
┌──────────────── Orca 桌面端 ────────────────┐
│  右侧边栏                                    │
│  ┌────────────────────────┐   plugin.request │   ┌──────────── worker（Node 进程）────────────┐
│  │ panel/  隔离 webview    │ ───────────────▶ │   │ main.mjs     处理 map.load / card.detail /  │
│  │ 画布 · 会话列表 · 详情   │ ◀─────────────── │   │              session.open，调 Orca 宿主 API │
│  └────────────────────────┘   map.changed     │   │ sources.mjs  按 agent 找文件，mtime 缓存     │
│                                              │   │ transcripts  Claude Code 解析 + 卡片图       │
│  Orca 宿主 API：workspace.list、agent.listSessions、│ copilot.mjs  Copilot CLI 解析               │
│  agents.list、agent.resume、terminal.focus … │   └──────────────┬─────────────────────────────┘
└──────────────────────────────────────────────┘                  │ node:fs
                                                    ~/.claude/projects   ~/.copilot/session-state
```

## 文件

| 路径 | 作用 |
|---|---|
| `orca-plugin.json` | 插件清单（manifest v2，`trusted-worker`） |
| `worker/main.mjs` | worker 入口：面板请求的处理器、事件订阅 |
| `worker/sources.mjs` | 各 agent 的会话来源、按修改时间缓存 |
| `worker/transcripts.mjs` | Claude Code 解析；与 agent 无关的卡片图（`buildGraph`）、面板数据（`toMapPayload`）、详情（`cardDetail`） |
| `worker/copilot.mjs` | Copilot CLI 解析（`events.jsonl` + `workspace.yaml`） |
| `panel/` | 面板：纯 HTML/CSS/JS，无构建、无外部依赖（Orca 面板断网） |
| `dev/serve.mjs` | 本地预览：真 worker + 模拟宿主 |
| `scripts/check.mjs` | 不依赖 Orca 的静态检查（CI 使用） |
| `test/` | `node --test` 测试 |

## 统一的会话模型

每个来源都产出同一种结构，`buildGraph` 不关心是哪个 agent：

```ts
type Transcript = {
  agent: 'claude' | 'copilot'
  sessionId: string
  cwd: string | null
  branch: string | null
  customTitle: string | null
  firstTs: string | null
  lastTs: string | null
  forkedFromSession: string | null // 元数据里写明的分叉来源（目前只有 Copilot 可能有）
  entries: Array<{
    uuid: string
    parent: string | null
    ts: string | null
    kind: 'prompt' | 'assistant' | 'other'
    text?: string     // prompt
    texts?: string[]  // assistant
    tools?: number    // assistant
    model?: string
  }>
}
```

### 卡片与分支

- `kind: 'prompt'` 的条目是一张卡片；其余条目沿 `parent` 链归到最近的 prompt 上（回答文字、工具次数）。
- 卡片的父卡片 = 沿 `parent` 链往上的最近一张卡片。一张卡片有多个子卡片就是分支。
- 同一个 `uuid` 出现在多个会话文件里（Claude Code 的 `--fork-session`、压缩后续接会复制历史行）时，卡片归**最早开始**的会话，后来的会话就自然挂在分叉点上。
- 只在元数据里写明来源（`forkedFromSession`）、没有共享行的会话，挂在来源会话里早于它开始的最后一张卡片上。

### Claude Code

- 文件：`<projects>/<编码后的项目路径>/<sessionId>.jsonl`，每行一条记录，`uuid` / `parentUuid` 成树；压缩边界用 `logicalParentUuid` 接到压缩前的记录。
- 卡片：`type: user`，排除 `isMeta`、`isSidechain`（子 agent）、`isCompactSummary`、工具结果；文本里的 `<system-reminder>`、`<task-notification>` 等系统注入被去掉，`<command-name>` 还原成 `/命令 参数`。
- 标题：`custom-title` > `summary` > 第一条提问。

### GitHub Copilot CLI

- 文件：`<session-state>/<sessionId>/events.jsonl`（事件流，`id` / `parentId`）和 `workspace.yaml`（`name`、`cwd`、时间）。没有 `events.jsonl` 的目录跳过。
- 卡片：`user.message` 的 `data.content`；`assistant.message` 的 `data.content` 和 `data.toolRequests` 折叠进去。
- 恢复会话时事件链会从 `parentId: null` 重新开始，解析时把它接到前一条事件，保证一个会话是一条线。
- `cwd` 里的 Windows 长路径前缀 `\\?\` 会去掉，才能和 Orca 工作区路径匹配。
- 标题：`workspace.yaml` 的 `name`（默认值 "New session" 除外）> 第一条提问。

## 面板 ↔ worker 协议

| 请求 | 输入 | 输出 |
|---|---|---|
| `map.load` | `{ scope: 'workspace' \| 'all', workspaceId?, hint?: { displayName, branch } }` | `{ scope, workspace, sessions, cards, trimmed }` |
| `card.detail` | `{ id }` | `{ id, sessionId, agent, ts, model, tools, prompt, answer, truncated }` |
| `session.open` | `{ sessionId }` | `{ ok: true, action: 'focused' \| 'resumed' }` 或 `{ ok: false, reason, command }` |

worker 推送 `map.changed`（agent 状态变化后 1.5 秒）。

注意 Orca 对这些输入做**严格 JSON 校验**：值为 `undefined` 的字段会让整个请求以 `invalid_params` 失败，所以面板在发送前统一转成纯 JSON。

### 大小限制（Orca 规定）

- 请求输入 ≤ 64 KiB，返回 ≤ 1 MiB，单个对象数 ≤ 10,000。
- `map.load` 只带预览（提问 160 字、回答 220 字）；超过约 900 KB 时去掉回答预览并标记 `trimmed`。完整内容走 `card.detail`。

## 工作区归属

`map.load` 以 `scope: 'workspace'` 调用时：

1. 用 `workspace.list` 按 id 找工作区；找不到时按名称 + 分支找（`workspace.readContext` 的 `workspaceId` 是可选的）。
2. 会话属于该工作区，当且仅当 Orca 的 `agent.listSessions` 记录它在这个工作区，或它的 `cwd` 在工作区路径下。
3. 补上这些会话分叉来源的会话，保证分支有根。
4. 找不到工作区时返回全部会话（`scope: 'all'`）。
