# 贡献指南

## 环境

- Node ≥ 22（只用内置模块，不需要 `npm install`）
- 想在真实 Orca 里看效果：Orca 桌面端 ≥ 1.4.291

## 流程

1. 从 `main` 拉分支。
2. 改代码，同时补测试：
   - 解析逻辑 → `test/transcripts.test.mjs` / `test/copilot.test.mjs`（用构造的会话记录，不要提交真实会话内容）
   - worker 行为 → `test/worker.test.mjs`（模拟宿主）
3. 本地跑 `npm run ci`，必须全绿。
4. 动了面板就用 `npm run dev` 预览，或 `orca plugin dev watch .` 在 Orca 里看。
5. 提 PR，CI 在 Linux / Windows / macOS 上跑同样的检查。

## 约定

- **加了新的宿主 API 调用**：在 `orca-plugin.json` 声明对应的 capability，并在 `scripts/check.mjs` 的 `NEEDS` 里登记，否则检查会失败。
- **面板发给 worker 的数据**必须是纯 JSON（不能有 `undefined`），统一走 `app.js` 里的 `request()`。
- **面板不能联网**：所有资源随插件打包，不用 CDN。
- **加新的 agent**：写一个解析器产出 `docs/architecture.md` 里的 `Transcript` 结构，在 `worker/sources.mjs` 的 `AGENTS` 和 `loadAll` 里登记，加上 Orca `agent.resume` 用的 agent 名称。
- 新增权限会让用户重新批准，尽量不加。

## 发布

1. 同步修改 `orca-plugin.json` 和 `package.json` 的 `version`，更新 `CHANGELOG.md`。
2. `npm run ci`，装了 Orca 的话再 `npm run validate`。
3. 提交后打 tag：`git tag vX.Y.Z && git push origin main --tags`。
