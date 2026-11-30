# 贡献指南

感谢参与 Codex 智测。提交前请确认：

## 开发环境

- Node.js 24
- pnpm 10（`corepack enable` 或 `npm i -g pnpm@10`）
- Windows 10/11（打包与桌面窗口验证以 Windows 为主）

```powershell
pnpm install
pnpm test
pnpm exec tsc --noEmit
pnpm build
```

运行桌面程序：

```powershell
pnpm dev
```

## 提交要求

- 不要提交任何真实账号、密钥串、邮箱、SMTP 授权码、Cookie 或令牌。测试请使用虚构数据。
- 改动检测、调度、存储或自动登录逻辑时，补充对应的 `tests/*.test.mjs`。
- 提交前运行 `pnpm test` 和 `pnpm exec tsc --noEmit`。
- 界面文案使用中文；提交说明简洁描述行为变化。

## 许可证

本项目是 [Cockpit Tools](https://github.com/jlcodes99/cockpit-tools) 的非商业衍生项目，遵循 **CC BY-NC-SA 4.0**。提交贡献即表示同意以相同许可证发布，并保留原作者署名。不得将本项目用于商业用途；分发修改版本时需注明来源并以相同方式共享。
