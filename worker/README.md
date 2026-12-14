# Webhook Pusher (Cloudflare Workers 版)

使用 TypeScript 零运行时依赖重写的 **Webhook Pusher** Cloudflare Workers 版本。所有配置均通过 Worker 运行时环境变量 / Secrets 注入，并原生支持通过 Cloudflare Email Service `send_email` 绑定（`env.EMAIL.send()`）直接发送邮件。

## ✨ 特性

- **零外部运行时依赖**：基于 Web Standard API、Web Crypto 与 Cloudflare Workers 原生能力
- **API 完全兼容**：路由、请求参数、Bearer Token 认证、`\n` 换行转换及返回结构与 Python FastAPI 版本保持一致
- **Cloudflare 邮件原生绑定**：优先调用 `wrangler.jsonc` 中的 `send_email` 绑定（`env.EMAIL.send()`），无需手动管理 Cloudflare REST API Token；未绑定时也可通过环境变量自动回退到 Cloudflare Email Sending REST API
- **全渠道支持**：
  - `cloudflare_email`：Cloudflare Email Service（原生 `EMAIL` 绑定 / REST API）
  - `email`：SMTP 邮件（基于 `cloudflare:sockets`，支持 SSL 465 与 STARTTLS 587）
  - `telegram`：Telegram Bot API（支持 HTML / MarkdownV2 / 纯文本及超长自动截断）
  - `discord_webhook`：Discord Webhook（支持 URL / 别名 / 多 Webhook 并发推送、Embed 与 Token 脱敏）
  - `discord_bot`：Discord Bot v10 API（支持频道消息与用户私信 DM，内置 Isolate 级私信频道缓存）

## 📁 目录结构

```
worker/
├── wrangler.jsonc                # Wrangler 配置（含 send_email 绑定与 keep_vars: true）
├── package.json                  # 脚本与开发依赖
├── tsconfig.json                 # TypeScript 严格类型配置
├── .dev.vars.example             # 本地开发环境变量模板
├── src/
│   ├── index.ts                  # Worker fetch 入口与 HTTP 路由
│   ├── env.ts                    # 运行时环境变量类型定义与解析
│   ├── auth.ts                   # Bearer Token 常量时间认证
│   ├── types.ts                  # 统一消息、通知器与绑定类型
│   └── notifiers/
│       ├── index.ts              # 通知器注册表
│       ├── http.ts               # 带超时的 fetch 封装
│       ├── cloudflare_email.ts   # Cloudflare Email Service（原生绑定优先）
│       ├── email.ts              # SMTP 邮件（cloudflare:sockets）
│       ├── telegram.ts           # Telegram Bot
│       ├── discord_shared.ts     # Discord 公共颜色/Embed/截断逻辑
│       ├── discord_webhook.ts    # Discord Webhook
│       └── discord_bot.ts        # Discord Bot
└── tests/
    └── worker.test.ts            # 单元测试与路由集成测试
```

## 🚀 快速开始

### 1. 安装开发依赖

```bash
cd worker
npm install
```

### 2. 配置运行时变量与绑定

1. **Cloudflare 邮件原生绑定**：[wrangler.jsonc](./wrangler.jsonc) 已默认声明：
   ```jsonc
   "send_email": [
     { "name": "EMAIL" }
   ]
   ```
   只需先在 Cloudflare Dashboard → **Compute → Email Service → Email Sending** 中接入并验证发件域名，再设置 `CLOUDFLARE_EMAIL_SENDER`（及可选 `CLOUDFLARE_EMAIL_SENDER_NAME`）即可。

2. **本地调试**：复制 `.dev.vars.example` 为 `.dev.vars` 并填写所需变量：
   ```bash
   cp .dev.vars.example .dev.vars
   npm run dev
   ```
   > 默认情况下 `wrangler dev` 会在本地模拟发信；如需本地触发真实发信，可在 `wrangler.jsonc` 的 `send_email` 条目中添加 `"remote": true`。

3. **部署到 Cloudflare Workers**：
   将敏感信息通过 Secrets 写入，然后部署：
   ```bash
   npx wrangler secret put AUTH_TOKENS
   # 按需写入已启用渠道的密钥，例如:
   # npx wrangler secret put TELEGRAM_BOT_TOKEN
   # npx wrangler secret put DISCORD_BOT_TOKEN
   # npx wrangler secret put EMAIL_PASSWORD

   npm run deploy
   ```

## ⚙️ 运行时环境变量一览

| 渠道 / 模块 | 变量名 | 说明 | 默认值 |
|---|---|---|---|
| **认证** | `AUTH_TOKENS` | Bearer Token 列表（逗号分隔或 JSON 数组） | 必填 |
| | `AUTH_TOKEN` | 单个 Bearer Token（`AUTH_TOKENS` 未配置时生效） | - |
| **Cloudflare 邮件** | `EMAIL`（Binding） | `wrangler.jsonc` 中的 `send_email` 绑定 | 推荐绑定 |
| | `CLOUDFLARE_EMAIL_ENABLED` | 开关（`true` / `false`） | 已绑定且有发件人时默认 `true` |
| | `CLOUDFLARE_EMAIL_SENDER` | 发件人邮箱（域名须在 Cloudflare 验证） | - |
| | `CLOUDFLARE_EMAIL_SENDER_NAME` | 发件人显示名称 | `Webhook Pusher` |
| | `CLOUDFLARE_EMAIL_MODE` | `binding`（默认优先）或 `rest` | `binding` |
| | `CLOUDFLARE_EMAIL_ACCOUNT_ID` | REST 回退模式所需 Account ID | - |
| | `CLOUDFLARE_EMAIL_API_TOKEN` | REST 回退模式所需 API Token | - |
| | `CLOUDFLARE_EMAIL_API_BASE` | REST API 地址 | `https://api.cloudflare.com/client/v4` |
| | `CLOUDFLARE_EMAIL_TIMEOUT` | REST 请求超时（秒） | `30` |
| **SMTP 邮件** | `EMAIL_ENABLED` | 开关（`true` / `false`） | `false` |
| | `EMAIL_SMTP_HOST` | SMTP 主机 | - |
| | `EMAIL_SMTP_PORT` | SMTP 端口（SSL: `465`, STARTTLS: `587`） | `465` |
| | `EMAIL_USE_SSL` | 隐式 TLS | `true` |
| | `EMAIL_USE_STARTTLS` | 显式 STARTTLS | `false` |
| | `EMAIL_USERNAME` / `EMAIL_PASSWORD` | SMTP 认证凭据 | - |
| | `EMAIL_SENDER` / `EMAIL_SENDER_NAME` | 发件人地址与名称 | 用户名 / `Webhook Pusher` |
| | `EMAIL_TIMEOUT` | 超时（秒） | `30` |
| **Telegram** | `TELEGRAM_ENABLED` | 开关（`true` / `false`） | `false` |
| | `TELEGRAM_BOT_TOKEN` | Telegram Bot Token | - |
| | `TELEGRAM_PARSE_MODE` | `HTML` / `MarkdownV2` / 空字符串 | `HTML` |
| | `TELEGRAM_API_BASE` | 自定义反代地址 | `https://api.telegram.org` |
| | `TELEGRAM_TIMEOUT` | 超时（秒） | `30` |
| **Discord Webhook** | `DISCORD_WEBHOOK_ENABLED` | 开关（`true` / `false`） | `false` |
| | `DISCORD_WEBHOOK_URLS` | 默认 Webhook URL 列表（逗号分隔或 JSON 数组） | - |
| | `DISCORD_WEBHOOKS` | 命名别名 JSON 对象（如 `{"alerts":"https://..."}`） | `{}` |
| | `DISCORD_WEBHOOK_USERNAME` | 覆盖显示名称 | - |
| | `DISCORD_WEBHOOK_AVATAR_URL` | 覆盖头像 URL | - |
| | `DISCORD_WEBHOOK_USE_EMBED` | 默认是否以 Embed 卡片发送 | `false` |
| | `DISCORD_WEBHOOK_EMBED_COLOR` | Embed 颜色（如 `#5865F2`） | `#5865F2` |
| | `DISCORD_WEBHOOK_TIMEOUT` | 超时（秒） | `30` |
| **Discord Bot** | `DISCORD_BOT_ENABLED` | 开关（`true` / `false`） | `false` |
| | `DISCORD_BOT_TOKEN` | Discord Bot Token | - |
| | `DISCORD_BOT_USE_EMBED` | 默认是否以 Embed 卡片发送 | `false` |
| | `DISCORD_BOT_EMBED_COLOR` | Embed 颜色 | `#5865F2` |
| | `DISCORD_BOT_API_BASE` | 自定义反代地址 | `https://discord.com/api/v10` |
| | `DISCORD_BOT_TIMEOUT` | 超时（秒） | `30` |

## 📡 API 接口

与主项目完全一致：

- `GET /health`（免认证）
- `GET /channels`
- `POST /push`
- `POST /push/email`
- `POST /push/cloudflare/email`
- `POST /push/telegram`
- `POST /push/discord/webhook`
- `POST /push/discord/bot`

### 多收件人、命名收件人与邮件发送模式

- 所有推送接口的 `recipient` 均支持传入单个字符串、逗号/分号分隔字符串或数组（如 `["a@example.com", "b@example.com"]` / `["123456", "@mychannel"]`）。
- 邮件渠道（`email` / `cloudflare_email`）支持命名收件人，并可与纯邮箱地址任意混合：
  - 纯邮箱字符串：`"plain@example.com"`
  - RFC 5322 命名字符串：`"Alice <alice@example.com>"`、`'"Smith, Bob" <bob@example.com>'`
  - 结构化对象：`{ "email": "alice@example.com", "name": "Alice" }`（同时兼容 `{ "address": ..., "name": ... }`）
  - 混合数组：`["plain@example.com", "Alice <alice@example.com>", { "email": "bob@example.com", "name": "Bob" }]`
- 邮件渠道支持可选参数 `send_mode`：
  - `"separate"`（默认，兼容旧接口）：逐个分别发送独立邮件，每个收件人结果汇总在 `results` 数组中；
  - `"group"`（别名 `"to"`）：单封群发，所有收件人共同出现在 `To` 中；
  - `"bcc"`：单封密送，收件人之间互不可见（SMTP 使用 `To: undisclosed-recipients:;` + 信封 `RCPT TO`，Cloudflare Email 使用 `bcc` 字段）。

## 🧪 运行测试与类型检查

```bash
npm test
npm run typecheck
```
