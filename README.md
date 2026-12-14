# Webhook Pusher

轻量级通用异步消息推送服务 — 通过统一的 HTTP Webhook 接口，将消息转发到 **SMTP 邮件**、**Cloudflare Email Service**、**Telegram**、**Discord Webhook** 与 **Discord Bot**。

项目同时提供两套 API 完全兼容的运行时实现：
- **Python FastAPI 版（根目录）**：支持 Docker / GHCR 与本地 Python 自托管部署。
- **Cloudflare Workers 版（[`worker/`](./worker)）**：零运行时依赖的 TypeScript 无服务器版本，全部配置走 Worker 运行时变量，并原生支持 `send_email` 绑定发信（详见 [worker/README.md](./worker/README.md)）。

---

## 支持的推送渠道

| 渠道 (`channel`) | 快捷接口 | 说明 |
|---|---|---|
| `email` | `POST /push/email` | SMTP 异步邮件（SSL 465 / STARTTLS 587），支持多收件人、命名收件人与 `separate` / `group` / `bcc` |
| `cloudflare_email` | `POST /push/cloudflare/email` | Cloudflare Email Service（Python 版走 REST API；Worker 版优先原生 `env.EMAIL` 绑定），支持与 SMTP 相同的收件人及发送模式 |
| `telegram` | `POST /push/telegram` | Telegram Bot API，支持 HTML / MarkdownV2 / 纯文本、4096 字符自动截断、静默推送与自定义反代 |
| `discord_webhook` | `POST /push/discord/webhook` | Discord Webhook，支持 URL / 别名 / 默认多地址并发推送、Embed 卡片与日志 Token 自动脱敏 |
| `discord_bot` | `POST /push/discord/bot` | Discord Bot v10 API，支持服务器频道与用户私信（DM，自动缓存私信频道）及 Embed 卡片 |

**通用特性**：Bearer Token 常量时间认证 · 全渠道多目标批量推送 · 正文 `\n` 自动转真实换行 · 插件式 Notifier 架构。

---

## 快速部署

### 方式一：Cloudflare Workers（无服务器，推荐）

适合无需自建服务器、或直接使用 Cloudflare Email Service 原生绑定的场景：

```bash
cd worker
npm install
npx wrangler secret put AUTH_TOKENS
npm run deploy
```

所有运行时变量均可在 Cloudflare Dashboard → **Variables and Secrets** 中维护（`wrangler.jsonc` 已启用 `keep_vars: true`，后续部署不会覆盖手动变量）。完整变量表与本地调试说明见 [worker/README.md](./worker/README.md)。

### 方式二：Docker / Docker Compose（推荐自托管）

先根据 [config.yaml](./config.yaml) 准备好本地配置文件，再直接拉取 GHCR 镜像运行：

```bash
docker run -d \
  --name webhook-pusher \
  --restart unless-stopped \
  -p 8000:8000 \
  -v $(pwd)/config.yaml:/app/config.yaml:ro \
  ghcr.io/minejpgcraft/webhook-pusher:latest
```

> Windows PowerShell 挂载路径请使用：`-v ${PWD}/config.yaml:/app/config.yaml:ro`

或使用 `docker-compose.yml`：

```yaml
services:
  webhook-pusher:
    image: ghcr.io/minejpgcraft/webhook-pusher:latest
    container_name: webhook-pusher
    restart: unless-stopped
    ports:
      - "8000:8000"
    volumes:
      - ./config.yaml:/app/config.yaml:ro
```

```bash
docker compose up -d
```

### 方式三：本地 Python 运行

```bash
pip install -r requirements.txt
python main.py
```

默认监听 `http://0.0.0.0:8000`，可通过环境变量 `WEBHOOK_PUSHER_CONFIG` 指定自定义配置文件路径。

---

## 配置文件说明（Python / Docker 版）

在 `config.yaml` 中配置认证 Token 并按需开启各渠道（完整带注释模板见 [config.yaml](./config.yaml)）：

```yaml
server:
  host: "0.0.0.0"
  port: 8000

auth:
  tokens:
    - "your-secret-token-here"    # 支持配置多个 Token
```

<details>
<summary><b>各渠道配置示例（点击展开）</b></summary>

#### 1. SMTP 邮件 (`email`)

```yaml
email:
  enabled: true
  smtp_host: "smtp.gmail.com"
  smtp_port: 465                  # SSL: 465 / STARTTLS: 587
  use_ssl: true
  use_starttls: false
  username: "you@gmail.com"
  password: "your-app-password"   # Gmail / QQ 等需使用应用专用密码
  sender: "you@gmail.com"
  sender_name: "Webhook Pusher"
```

| 常见服务商 | `smtp_host` | `smtp_port` | `use_ssl` | `use_starttls` |
|---|---|---|---|---|
| Gmail (SSL) | `smtp.gmail.com` | `465` | `true` | `false` |
| Gmail (STARTTLS) | `smtp.gmail.com` | `587` | `false` | `true` |
| QQ 邮箱 | `smtp.qq.com` | `465` | `true` | `false` |
| 163 邮箱 | `smtp.163.com` | `465` | `true` | `false` |
| Outlook | `smtp-mail.outlook.com` | `587` | `false` | `true` |

#### 2. Cloudflare Email Service (`cloudflare_email`)

```yaml
cloudflare_email:
  enabled: true
  account_id: "your-cloudflare-account-id"
  api_token: "your-cloudflare-api-token"  # 需具备 Email Sending 权限
  sender: "noreply@yourdomain.com"        # 域名需已在 Cloudflare Email Service 验证
  sender_name: "Webhook Pusher"
  # api_base: "https://api.cloudflare.com/client/v4"
  # timeout: 30.0
```

#### 3. Telegram (`telegram`)

```yaml
telegram:
  enabled: true
  bot_token: "123456789:ABCdefGhIjKlMnOpQrStUvWxYz"  # 通过 @BotFather 获取
  parse_mode: "HTML"                                 # "HTML" / "MarkdownV2" / ""
  # api_base: "https://api.telegram.org"             # 可配置反代地址
  # timeout: 30.0
```

#### 4. Discord Webhook (`discord_webhook`)

```yaml
discord_webhook:
  enabled: true
  webhook_urls:                                      # 默认推送地址（recipient 留空或填 "default" 时生效）
    - "https://discord.com/api/webhooks/xxx/yyy"
  webhooks:                                          # 命名别名路由（recipient 传 "alerts" 即可）
    alerts: "https://discord.com/api/webhooks/xxx/yyy"
    general: "https://discord.com/api/webhooks/aaa/bbb"
  username: "Webhook Pusher"
  avatar_url: ""
  use_embed: false
  embed_color: "#5865F2"
  # timeout: 30.0
```

#### 5. Discord Bot (`discord_bot`)

```yaml
discord_bot:
  enabled: true
  bot_token: "MTIzNDU2Nzg5MDEyMzQ1Njc4.XXXXXX.YYYY"
  use_embed: false
  embed_color: "#5865F2"
  # api_base: "https://discord.com/api/v10"
  # timeout: 30.0
```

</details>

---

## API 文档

### 接口列表

除 `/health` 外，所有接口需携带请求头 `Authorization: Bearer <your-token>`。

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| `GET` | `/health` | ❌ | 健康检查，返回状态与已启用渠道 |
| `GET` | `/channels` | ✅ | 查看当前可用渠道 |
| `POST` | `/push` | ✅ | 通用推送，通过 `channel` 指定渠道 |
| `POST` | `/push/email` | ✅ | 快捷 SMTP 邮件推送 |
| `POST` | `/push/cloudflare/email` | ✅ | 快捷 Cloudflare 邮件推送 |
| `POST` | `/push/telegram` | ✅ | 快捷 Telegram 推送 |
| `POST` | `/push/discord/webhook` | ✅ | 快捷 Discord Webhook 推送 |
| `POST` | `/push/discord/bot` | ✅ | 快捷 Discord Bot 推送（频道 / 私信） |

### 请求参数

#### 通用字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `channel` | `string` | 仅 `/push` 必填 | `email` / `cloudflare_email` / `telegram` / `discord_webhook` / `discord_bot` |
| `recipient` | `string \| object \| array` | ✅（`discord_webhook` 有默认配置时可省） | 推送目标，支持单个或多个目标；邮件渠道支持命名收件人（详见下文） |
| `subject` | `string` | ❌ | 消息标题 / 邮件主题 |
| `body` | `string` | ✅ | 消息正文，字面量 `\n` 自动转换为真实换行 |

#### 渠道特有字段

| 适用渠道 | 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|---|
| `email` / `cloudflare_email` | `send_mode` | `string` | `"separate"` | 多收件人发送模式：`separate`（逐个分别发送）/ `group`（群发，别名 `to`）/ `bcc`（密送） |
| `telegram` | `disable_notification` | `bool` | `false` | 静默发送（无提示音） |
| `telegram` | `disable_web_page_preview` | `bool` | `false` | 禁用链接预览 |
| `discord_webhook` | `username` / `avatar_url` | `string` | 遵循配置 | 覆盖 Webhook 默认名称与头像 |
| `discord_bot` | `target_type` | `string` | `"channel"` | `"channel"`（频道）或 `"user"` / `"dm"`（私信）；也可直接传 `"user:<ID>"` |
| `discord_webhook` / `discord_bot` | `use_embed` | `bool` | 遵循配置 | 是否以 Embed 卡片形式发送 |
| `discord_webhook` / `discord_bot` | `embed_color` | `string \| int` | `"#5865F2"` | Embed 侧边栏颜色（十六进制或十进制整数） |
| `discord_webhook` / `discord_bot` | `tts` | `bool` | `false` | 是否启用语音朗读 |

### 多收件人、命名收件人与邮件发送模式

- **多目标发送（全渠道通用）**：`recipient` 支持字符串数组（如 `["123456", "@mychannel"]`）或逗号 / 分号 / 换行分隔的字符串（如 `"alerts, general"`、`"chan-1, user:999"`），自动去空格与保序去重。
- **命名收件人（仅邮件渠道）**：支持以下格式及任意混合数组：
  - 纯邮箱：`"plain@example.com"`
  - RFC 5322 字符串：`"Alice <alice@example.com>"`、`'"Smith, Bob" <bob@example.com>'`
  - 结构化对象：`{"email": "bob@example.com", "name": "Bob"}`（同时兼容 `address` 键名）
- **邮件 `send_mode`**：
  - `separate`（默认）：逐个发送独立邮件，兼容旧接口；
  - `group`（别名 `to`）：单封群发，`To` 包含全部收件人；
  - `bcc`：单封密送，收件人互不可见。

### 调用示例

```bash
# 1. 发送邮件（支持纯邮箱与命名收件人混合 + 群发/密送/分别发送）
curl -X POST http://localhost:8000/push/cloudflare/email \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": [
      "plain@example.com",
      "Alice <alice@example.com>",
      { "email": "bob@example.com", "name": "Bob" }
    ],
    "subject": "发布通知",
    "body": "服务已完成更新\\n运行状态正常",
    "send_mode": "bcc"
  }'

# 2. 发送 Telegram（支持一次推送多个 chat_id / 频道）
curl -X POST http://localhost:8000/push/telegram \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": ["123456789", "@mychannel"],
    "subject": "系统告警",
    "body": "磁盘使用率超过 85%"
  }'

# 3. 发送 Discord Webhook（别名路由 + Embed 卡片）
curl -X POST http://localhost:8000/push/discord/webhook \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": "alerts",
    "subject": "构建成功",
    "body": "镜像已发布至 GHCR",
    "use_embed": true,
    "embed_color": "#5865F2"
  }'

# 4. 发送 Discord Bot（同时推送服务器频道与用户私信）
curl -X POST http://localhost:8000/push/discord/bot \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": ["123456789012345678", "user:987654321098765432"],
    "subject": "任务提醒",
    "body": "夜间备份已完成"
  }'
```

**响应示例**：

```json
{
  "success": true,
  "channel": "cloudflare_email",
  "detail": "邮件发送成功",
  "results": [
    {
      "success": true,
      "detail": "邮件发送成功",
      "recipient": "plain@example.com, Alice <alice@example.com>, Bob <bob@example.com>",
      "recipients": ["plain@example.com", "Alice <alice@example.com>", "Bob <bob@example.com>"],
      "subject": "发布通知",
      "send_mode": "bcc",
      "message_id": "<example@yourdomain.com>"
    }
  ]
}
```

---

## 项目结构与二次开发

```text
webhook-pusher/
├── main.py                  # Python 服务入口
├── config.yaml              # Python 配置文件
├── Dockerfile               # Docker 镜像构建
├── core/                    # FastAPI 应用、配置加载、Bearer 认证
├── notifiers/               # Python 各渠道通知器实现
├── worker/                  # Cloudflare Workers (TypeScript) 完整实现与测试
├── Agent.md                 # 维护者 / AI Agent 开发规范与注意事项
└── README.md
```

- 如需扩展新渠道或参与维护，请先阅读 [Agent.md](./Agent.md) 中的架构约定、Cloudflare API 细节差异与扩展检查清单。
- 运行 Worker 单元测试：`node --test worker/tests/worker.test.ts`

## License

[MIT](./LICENSE)
