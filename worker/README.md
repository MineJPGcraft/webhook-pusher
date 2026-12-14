# Webhook Pusher — Cloudflare Workers 版

使用 TypeScript 零运行时依赖重写的 **Webhook Pusher** 无服务器版本。所有配置均通过 Worker 运行时变量 / Secrets 管理，优先使用 Cloudflare Email Service 原生 `send_email` 绑定发信，API 与[主项目](../README.md)保持 100% 兼容。

---

## 核心特性

- **零外部运行时依赖**：仅使用 Web Standard API、Web Crypto 与 Cloudflare Workers 原生能力。
- **原生邮件绑定优先**：`cloudflare_email` 默认直接调用 `wrangler.jsonc` 中的 `env.EMAIL.send()`（无需额外 API Token）；未绑定或指定 `CLOUDFLARE_EMAIL_MODE=rest` 时自动回退至 Cloudflare REST API。
- **Dashboard 变量持久化**：[wrangler.jsonc](./wrangler.jsonc) 已配置 `"keep_vars": true` 且不包含 `"vars"` 占位项，后续通过 Wrangler 或 Git 自动部署不会覆盖你在 Cloudflare Dashboard 中手动设置的变量。
- **全渠道支持**：`cloudflare_email`、`email`（基于 `cloudflare:sockets`，支持 SSL 465 / STARTTLS 587）、`telegram`、`discord_webhook`、`discord_bot`。

---

## 快速开始

### 1. 本地调试

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars   # 按需填写本地调试变量
npm run dev
```

> 默认情况下 `wrangler dev` 对 `send_email` 绑定仅做本地模拟；如需本地真实发信，可临时在 `wrangler.jsonc` 的 `send_email` 条目中添加 `"remote": true`（注意勿误提交）。

### 2. 部署到 Cloudflare Workers

1. 如需使用原生邮件发送，先在 Cloudflare Dashboard → **Compute → Email Service → Email Sending** 中接入并验证发件域名。
2. 写入密钥与部署（也可直接在 Cloudflare Dashboard → Worker → **Settings → Variables and Secrets** 中配置所有变量与密钥）：

```bash
npx wrangler secret put AUTH_TOKENS
# 按需配置已启用渠道的密钥，例如:
# npx wrangler secret put TELEGRAM_BOT_TOKEN
# npx wrangler secret put DISCORD_BOT_TOKEN
# npx wrangler secret put EMAIL_PASSWORD

npm run deploy
```

> 仓库根路径的 GitHub Actions Docker 构建工作流已配置 `paths-ignore: ["worker/**"]`，仅修改 `worker/` 并 push 到 `main` 不会触发 Docker 镜像构建。

---

## 运行时环境变量一览

完整示例模板见 [.dev.vars.example](./.dev.vars.example)。

| 模块 / 渠道 | 变量名 | 说明 | 默认值 |
|---|---|---|---|
| **认证** | `AUTH_TOKENS` | Bearer Token 列表（逗号分隔或 JSON 数组） | 必填 |
| | `AUTH_TOKEN` | 单个 Bearer Token（`AUTH_TOKENS` 未设置时生效） | - |
| **Cloudflare 邮件** | `EMAIL` *(Binding)* | `wrangler.jsonc` 声明的 `send_email` 绑定 | 推荐 |
| | `CLOUDFLARE_EMAIL_ENABLED` | 开关（`true` / `false`） | 已绑定且有发件人时为 `true` |
| | `CLOUDFLARE_EMAIL_SENDER` | 发件人邮箱（域名须在 Cloudflare 验证） | - |
| | `CLOUDFLARE_EMAIL_SENDER_NAME` | 发件人显示名称 | `Webhook Pusher` |
| | `CLOUDFLARE_EMAIL_MODE` | `binding`（默认）或 `rest` | `binding` |
| | `CLOUDFLARE_EMAIL_ACCOUNT_ID` | REST 回退模式所需 Account ID | - |
| | `CLOUDFLARE_EMAIL_API_TOKEN` | REST 回退模式所需 API Token | - |
| | `CLOUDFLARE_EMAIL_API_BASE` | 自定义 REST API 地址 | `https://api.cloudflare.com/client/v4` |
| | `CLOUDFLARE_EMAIL_TIMEOUT` | REST 请求超时（秒） | `30` |
| **SMTP 邮件** | `EMAIL_ENABLED` | 开关（`true` / `false`） | `false` |
| | `EMAIL_SMTP_HOST` / `EMAIL_SMTP_PORT` | SMTP 主机与端口（不支持 25；请用 465 或 587） | `-` / `465` |
| | `EMAIL_USE_SSL` / `EMAIL_USE_STARTTLS` | 隐式 TLS / 显式 STARTTLS（互斥） | `true` / `false` |
| | `EMAIL_USERNAME` / `EMAIL_PASSWORD` | SMTP 认证用户名与密码 | - |
| | `EMAIL_SENDER` / `EMAIL_SENDER_NAME` | 发件人地址与名称 | 用户名 / `Webhook Pusher` |
| | `EMAIL_TIMEOUT` | 超时（秒） | `30` |
| **Telegram** | `TELEGRAM_ENABLED` | 开关（`true` / `false`） | `false` |
| | `TELEGRAM_BOT_TOKEN` | Telegram Bot Token | - |
| | `TELEGRAM_PARSE_MODE` | `HTML` / `MarkdownV2` / 空字符串 | `HTML` |
| | `TELEGRAM_API_BASE` / `TELEGRAM_TIMEOUT` | 自定义反代地址 / 超时（秒） | 官方地址 / `30` |
| **Discord Webhook** | `DISCORD_WEBHOOK_ENABLED` | 开关（`true` / `false`） | `false` |
| | `DISCORD_WEBHOOK_URLS` | 默认 Webhook URL 列表（逗号分隔或 JSON 数组） | - |
| | `DISCORD_WEBHOOKS` | 命名别名 JSON 对象（如 `{"alerts":"https://..."}`） | `{}` |
| | `DISCORD_WEBHOOK_USERNAME` / `DISCORD_WEBHOOK_AVATAR_URL` | 覆盖显示名称与头像 | - |
| | `DISCORD_WEBHOOK_USE_EMBED` / `DISCORD_WEBHOOK_EMBED_COLOR` | 默认 Embed 开关与颜色 | `false` / `#5865F2` |
| | `DISCORD_WEBHOOK_TIMEOUT` | 超时（秒） | `30` |
| **Discord Bot** | `DISCORD_BOT_ENABLED` | 开关（`true` / `false`） | `false` |
| | `DISCORD_BOT_TOKEN` | Discord Bot Token | - |
| | `DISCORD_BOT_USE_EMBED` / `DISCORD_BOT_EMBED_COLOR` | 默认 Embed 开关与颜色 | `false` / `#5865F2` |
| | `DISCORD_BOT_API_BASE` / `DISCORD_BOT_TIMEOUT` | 自定义反代地址 / 超时（秒） | 官方 v10 / `30` |

---

## API 说明

全部接口、请求参数、多收件人、命名收件人及邮件 `send_mode`（`separate` / `group` / `bcc`）与主项目完全一致，详见 [主项目 API 文档](../README.md#api-文档)：

- `GET /health`（免认证） · `GET /channels`
- `POST /push` · `POST /push/email` · `POST /push/cloudflare/email` · `POST /push/telegram` · `POST /push/discord/webhook` · `POST /push/discord/bot`

---

## 目录结构与测试

```text
worker/
├── wrangler.jsonc                # Worker 配置（send_email 绑定 + keep_vars: true）
├── .dev.vars.example             # 本地环境变量模板
├── package.json / tsconfig.json
├── src/
│   ├── index.ts                  # Worker fetch 入口与路由校验
│   ├── env.ts                    # Env 类型与环境变量解析
│   ├── auth.ts                   # Bearer Token 常量时间认证
│   ├── types.ts                  # 统一消息、结果与绑定类型
│   ├── recipients.ts             # 多收件人、命名邮件收件人与 send_mode 解析
│   └── notifiers/                # 各渠道实现（cloudflare_email / email / telegram / discord_*）
└── tests/
    └── worker.test.ts            # Node 内置 node:test 单元与集成测试
```

运行测试与类型检查：

```bash
npm test            # 使用 Node 内置测试运行器，零外部依赖
npm run typecheck   # TypeScript 严格类型检查
```

更多架构约定与开发注意事项请参阅根目录 [Agent.md](../Agent.md)。
