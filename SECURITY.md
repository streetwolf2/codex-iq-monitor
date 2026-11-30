# 安全说明

## 报告问题

- 一般问题请使用 GitHub Issues。
- 涉及凭据泄露、认证绕过、任意文件写入等敏感问题，请使用 GitHub 的 **Security → Report a vulnerability** 私密报告，不要在公开 Issue 中附带真实账号、令牌或密钥串。

## 敏感数据

- 自动登录的密钥账号串使用 Electron safeStorage（Windows DPAPI）加密保存在本机 SQLite；SMTP 授权码同样加密保存。
- 检测流程只读取 Cockpit 账号详情；自动登录由本程序完成 OAuth，并通过 Cockpit 的 `add_codex_account_with_token` 写入令牌。
- 程序不会把账号密码、2FA 密钥、邮箱、Cookie 或令牌上传到本项目或第三方服务。
- 日志、Issue、截图和测试数据中不要包含真实凭据；如需演示，请使用虚构账号。

## 支持范围

仅支持 Windows x64 的桌面程序。上游 Cockpit Tools、OpenAI 服务及第三方依赖的安全问题不在本项目支持范围内。
