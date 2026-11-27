<p align="center"><img src="brand/icon-512.png" width="96" alt="星渡 StarFerry"></p>

<h1 align="center">星渡 StarFerry</h1>

<p align="center">一个 AI 大模型 API 中转站：一把 Key，用 OpenAI 或 Claude 格式调用 DeepSeek 和 Claude 全系列模型，按用量计费。</p>

<p align="center"><a href="https://relay-auth.pages.dev">在线体验 relay-auth.pages.dev</a></p>

---

## 功能

- **统一接口**：兼容 OpenAI 格式（`/v1/chat/completions`、`/v1/responses`）和 Claude 格式（`/v1/messages`）。CC Switch、Codex、Claude Code 和各种 OpenAI SDK 改一下地址和 Key 就能用。
- **多种模型**：DeepSeek（`relay-chat`、`relay-reasoner`），以及 Claude 的 Fable / Opus / Sonnet / Haiku 系列。
- **多种登录方式**：
  - 邮箱验证码注册；
  - Google、GitHub、Gitee（码云）、Discord、Hugging Face、Slack 第三方登录；
  - 通行密钥（指纹 / 面容）一键注册，不用密码。
- **按量计费**：按输入和输出的 token 扣余额。每次请求前先按最高可能费用冻结余额，用完按实际费用结算，不会透支。
- **控制台**：API Key 管理、用量统计（按天、按模型、按 Key）、余额与兑换码、在线对话调试、接入文档。
- **安全**：
  - 密码用 PBKDF2 加盐哈希；API Key 和验证码只存哈希；
  - 登录防暴力猜测，验证码防刷；
  - 防点击劫持，全站 HTTPS；
  - 不保存用户发给模型的内容。

## 技术栈

| 部分 | 用的什么 |
|---|---|
| 托管 | Cloudflare Pages + Pages Functions |
| 数据库 | Cloudflare D1（SQLite） |
| 前端 | 原生 HTML / CSS / JavaScript，背景用 three.js |
| 邮件 | Brevo 或 Resend |

没有构建步骤，也没有 npm 依赖，部署时用 `npx wrangler`。

## 目录结构

```
functions/
  api/[[path]].js     账号、登录、API Key、用量、余额、管理后台接口
  v1/[[path]].js      对外的 /v1/* 模型接口
lib/
  gateway.js          OpenAI 格式网关：计费、额度、转发
  messages.js         Claude 格式（/v1/messages）
  responses.js        OpenAI Responses 格式（Codex 用）
  models.js           模型列表、价格、上游配置
  oauth.js            第三方登录
  passkey.js          通行密钥（WebAuthn）验证
  senders.js          验证码邮件发送
public/               前端页面
migrations/           数据库迁移
schema.sql            完整数据库结构
.dev.vars.example     需要的设置项（值已清空）
```

## 本地运行（维护者用）

需要 Node.js 18 以上。

1. 复制设置模板，填上自己的值：
   ```bash
   cp .dev.vars.example .dev.vars
   ```
2. 初始化本地数据库：
   ```bash
   npx wrangler@3 d1 execute relay-auth-db --local --file=schema.sql
   ```
   然后在页面上自己注册一个测试账号。
3. 启动：
   ```bash
   npx wrangler@3 pages dev --port 8788
   ```
   打开 http://localhost:8788

`.dev.vars` 里是你的真实密钥，已在 `.gitignore` 里排除，**不会也不要上传**。

## 许可证

本项目**不是开源软件**，使用的是自定义许可证，详见 [LICENSE](LICENSE)。简单说：

- ✅ 可以查看和阅读代码，用于学习和安全研究；
- ❌ 未经书面许可，不能复制、修改、再发布，也不能部署或运营；
- ❌ 不能利用本代码攻击、扫描或干扰星渡及其用户；
- ❌ 不能用本代码训练 AI 模型。

## 安全问题

发现漏洞请**私下**通过网站[隐私政策](https://relay-auth.pages.dev/privacy)页上的联系邮箱告知，不要公开提 Issue，也不要利用。善意报告、没有造成损害的，我们不会追究，并会尽快修复。
