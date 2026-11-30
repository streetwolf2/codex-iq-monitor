# 来源说明

本程序参考并适配 Cockpit Tools 1.3.68 Codex 模块；自动登录的 OAuth 链接格式与账号导入命令接口参考 Cockpit Tools v1.5.5。原项目作者：jlcodes；项目：https://github.com/jlcodes99/cockpit-tools。

适配来源：

- `src-tauri/src/modules/secure_account_storage.rs`：账号详情 AES-256-GCM 存储格式。
- `crates/cockpit-core/src/modules/data_paths.rs`：数据目录选择优先级。
- `src-tauri/src/modules/codex_account_index.rs`、`codex_account_storage_locks.rs`：账号索引及删除状态格式。
- `src-tauri/src/modules/codex_pelican_transport.rs`：定向模型请求、完整 SSE 回复判定与错误处理。
- `src-tauri/src/modules/codex_agent_identity.rs`：现有 Agent Identity 凭据的断言签名与临时 task 格式。
- `src-tauri/src/models/codex.rs`：Codex 账号、额度及模型映射字段。
- Cockpit Tools v1.5.5 的 Codex OAuth 授权链接参数与 `add_codex_account_with_token` 命令接口：自动登录的链接格式、令牌导入行为参考其实现；本程序用 Node/Electron 重新实现登录自动化、回调服务、并发队列和退避逻辑。

检测流程仍是只读适配层；没有引入账号切换、Token 直接刷新、凭据文件回写或 Go sidecar。可选的自动登录由本程序完成无痕浏览器和 OAuth 回调，再通过 Cockpit 的 `add_codex_account_with_token` 命令写入新账号与令牌，不直接改写 Cockpit 账号文件。

原项目及本衍生程序采用 CC BY-NC-SA 4.0；保留原作者署名，适用非商业和相同方式共享条件。Electron、React、Vite 及其他第三方依赖分别遵循其自身许可证。

## Cockpit v1.4.0 评测题库

题目、评分器和严格 JSON 解析器来自 https://github.com/jlcodes99/cockpit-tools/tree/v1.4.0/src/components/codex/pelican ，适配入口与打包方式；具体题源署名及许可原文随 `backend/cockpit-benchmarks/benchmarks/benchmarkNotices.json` 分发。
