# Webhook Pusher

通用 Webhook 消息推送服务 — 通过 HTTP Webhook 调用发送邮件（SMTP）、Telegram 和 Discord 消息，支持插件式扩展更多渠道。

## ✨ 功能特性

- **邮件推送**：基于 SMTP 异步发送（aiosmtplib），支持 SSL / STARTTLS
- **Cloudflare 邮件推送**：基于 Cloudflare Email Service REST API 异步发送邮件
- **Cloudflare Workers 版本**：`worker/` 目录提供纯 TypeScript 重写的无服务器版本，使用 Worker 运行时变量配置并原生支持 `send_email` 绑定发信（详见 [worker/README.md](./worker/README.md)）
- **Telegram 推送**：基于 Telegram Bot API 异步发送消息，支持 HTML / MarkdownV2 格式
- **Discord Webhook 推送**：基于 Discord Webhook 异步发送消息，支持 Markdown 与 Embed 富文本卡片、多 Webhook 及别名路由
- **Discord Bot 推送**：基于 Discord Bot API 异步发送消息，支持向服务器频道（`channel_id`）或指定用户私信（`user_id`）推送
- **身份验证**：Bearer Token 认证，防止接口被滥用
- **多渠道架构**：抽象 Notifier 基类，插件式注册新渠道
- **配置驱动**：YAML 配置文件，修改无需改代码
- **转义符换行**：正文中 `\n` 自动转换为真实换行

## 📁 项目结构

```
webhook-pusher/
├── Dockerfile                  # Docker 镜像构建配置
├── .dockerignore               # Docker 构建忽略规则
├── .github/
│   └── workflows/
│       └── docker-publish.yml  # GitHub Actions 自动构建并发布 GHCR 工作流
├── main.py                     # 服务入口
├── config.yaml                 # 配置文件 (SMTP、Token、各渠道开关)
├── requirements.txt            # Python 依赖
├── core/
│   ├── __init__.py
│   ├── config.py               # 配置加载器
│   ├── auth.py                 # Bearer Token 认证中间件
│   └── server.py               # FastAPI 应用与路由
└── notifiers/
    ├── __init__.py
    ├── base.py                      # Notifier 抽象基类 + 统一消息模型
    ├── email_notifier.py            # SMTP 邮件通知器
    ├── cloudflare_email_notifier.py # Cloudflare Email Service 邮件通知器
    ├── telegram_notifier.py         # Telegram Bot 通知器
    ├── discord_notifier.py          # Discord Webhook 通知器
    └── discord_bot_notifier.py      # Discord Bot (机器人) 通知器
```

## 🚀 快速开始

### 1. 准备配置文件

参考项目中的 `config.yaml`，配置认证 Token 及各推送渠道信息：

```yaml
auth:
  tokens:
    - "your-secret-token-here"

email:
  enabled: true
  smtp_host: "smtp.gmail.com"
  smtp_port: 465
  use_ssl: true
  username: "you@gmail.com"
  password: "your-app-password"   # Gmail 需使用应用专用密码
  sender: "you@gmail.com"
  sender_name: "Webhook Pusher"
```

#### 启用 Cloudflare Email Service 推送（可选）

在 `config.yaml` 中配置 `cloudflare_email` 段：

```yaml
cloudflare_email:
  enabled: true
  account_id: "your-cloudflare-account-id"
  api_token: "your-cloudflare-api-token"  # 需具备 Email Sending 权限
  sender: "you@yourdomain.com"            # 域名需已在 Cloudflare Email Service 验证
  sender_name: "Webhook Pusher"
  # api_base: "https://api.cloudflare.com/client/v4"  # 可自定义反代地址
  # timeout: 30.0                                      # 请求超时 (秒)
```

#### 启用 Telegram 推送（可选）

在 `config.yaml` 中配置 Telegram 段：

```yaml
telegram:
  enabled: true
  bot_token: "123456789:ABCdefGhIjKlMnOpQrStUvWxYz"  # 从 @BotFather 获取
  parse_mode: "HTML"        # "HTML" / "MarkdownV2" / "" (纯文本)
  # api_base: "https://api.telegram.org"  # 可自定义反代地址
  # timeout: 30.0                          # 请求超时 (秒)
```

> **获取 Bot Token**：在 Telegram 中搜索 `@BotFather`，发送 `/newbot` 创建 Bot 后获取。
>
> **获取 chat_id**：先给你的 Bot 发一条消息，然后访问 `https://api.telegram.org/bot<token>/getUpdates`，在返回的 JSON 中找到 `chat.id`。

#### 启用 Discord Webhook 推送（可选）

在 `config.yaml` 中配置 `discord_webhook` 段：

```yaml
discord_webhook:
  enabled: true
  # 默认 Webhook URL 列表（调用时 recipient 留空或填 "default" 会自动推送到此处所有地址）
  webhook_urls:
    - "https://discord.com/api/webhooks/xxx/yyy"
  # 也可配置命名别名，调用时传入 recipient: "alerts" 即可路由到对应 Webhook
  webhooks:
    alerts: "https://discord.com/api/webhooks/xxx/yyy"
    general: "https://discord.com/api/webhooks/aaa/bbb"
  username: "Webhook Pusher"      # 覆盖 Webhook 默认显示名称（可选）
  avatar_url: ""                  # 覆盖 Webhook 默认头像 URL（可选）
  use_embed: false                # 是否默认以 Embed 卡片形式发送
  embed_color: "#5865F2"          # Embed 卡片颜色（支持十六进制如 "#5865F2" 或十进制整数）
  # timeout: 30.0                 # 请求超时 (秒)
```

> **获取 Discord Webhook URL**：进入 Discord 频道设置 → **整合 (Integrations)** → **Webhooks** → **新建 Webhook** → 点击 **复制 Webhook URL**。

#### 启用 Discord Bot 机器人推送（可选）

在 `config.yaml` 中配置 `discord_bot` 段：

```yaml
discord_bot:
  enabled: true
  bot_token: "MTIzNDU2Nzg5MDEyMzQ1Njc4.XXXXXX.YYYYYYYYYYYYYYYY"
  use_embed: false                # 是否默认以 Embed 卡片形式发送
  embed_color: "#5865F2"          # Embed 卡片颜色（支持十六进制如 "#5865F2" 或十进制整数）
  # api_base: "https://discord.com/api/v10"  # 可自定义反代地址
  # timeout: 30.0                            # 请求超时 (秒)
```

> **配置 Discord Bot**：
> 1. 前往 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用，在 **Bot** 页面获取 `Bot Token`。
> 2. 在 **OAuth2 → URL Generator** 勾选 `bot`（及 `Send Messages` 权限），生成邀请链接将机器人拉入你的服务器。
> 3. 在 Discord 客户端设置 → **高级** 中开启 **开发者模式**，右键点击频道或用户即可复制 `频道 ID` 或 `用户 ID`。

---

### 2. 启动服务

提供 **Docker 运行** 与 **本地 Python 运行** 两种方式。

#### 方式 A：Docker 容器运行（推荐）

本项目已配置 GitHub Actions 自动化工作流，每次推送到 `main` 分支或发布版本标签时，会自动构建并推送 Docker 镜像至 **GHCR (GitHub Packages)**。

直接拉取 GHCR 镜像并挂载本地 `config.yaml`：

```bash
docker run -d \
  --name webhook-pusher \
  --restart unless-stopped \
  -p 8000:8000 \
  -v $(pwd)/config.yaml:/app/config.yaml:ro \
  ghcr.io/minejpgcraft/webhook-pusher:latest
```

> **Windows PowerShell** 环境挂载路径请使用：`-v ${PWD}/config.yaml:/app/config.yaml:ro`

也可以使用 **Docker Compose** 运行，新建 `docker-compose.yml`：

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

启动命令：

```bash
docker compose up -d
```

如需本地自行构建镜像：

```bash
docker build -t webhook-pusher:latest .
docker run -d -p 8000:8000 -v $(pwd)/config.yaml:/app/config.yaml:ro webhook-pusher:latest
```

---

#### 方式 B：本地 Python 运行

1. 安装依赖：

```bash
pip install -r requirements.txt
```

2. 启动服务：

```bash
python main.py
```

服务默认运行在 `http://0.0.0.0:8000`。

---

### 3. 调用 Webhook

#### 发送邮件（快捷接口）

```bash
curl -X POST http://localhost:8000/push/email \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": "to@example.com",
    "subject": "测试邮件",
    "body": "你好！\n这是第二行内容。"
  }'
```

#### 通过 Cloudflare Email Service 发送邮件（快捷接口）

```bash
curl -X POST http://localhost:8000/push/cloudflare/email \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": "to@example.com",
    "subject": "测试邮件",
    "body": "你好！\n这是通过 Cloudflare Email Service 发送的内容。"
  }'
```

#### 发送 Telegram 消息（快捷接口）

```bash
curl -X POST http://localhost:8000/push/telegram \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": "123456789",
    "subject": "通知标题",
    "body": "消息正文\\n第二行内容"
  }'
```

> `recipient` 可以是数字 `chat_id`（如 `"123456789"`）或频道用户名（如 `"@mychannel"`）。

#### 发送 Discord Webhook 消息（快捷接口）

```bash
curl -X POST http://localhost:8000/push/discord/webhook \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": "https://discord.com/api/webhooks/xxx/yyy",
    "subject": "系统告警",
    "body": "服务运行状态异常\\n请及时检查！",
    "use_embed": true,
    "embed_color": "#5865F2"
  }'
```

> `recipient` 可以是完整的 Discord Webhook URL、`config.yaml` 中配置的 `webhooks` 别名（如 `"alerts"`），或留空 / 填 `"default"`（自动使用 `config.yaml` 中的 `webhook_urls`）。

#### 发送 Discord Bot 机器人消息（快捷接口）

向指定服务器频道发送消息（`target_type` 默认为 `"channel"`）：

```bash
curl -X POST http://localhost:8000/push/discord/bot \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": "123456789012345678",
    "subject": "频道通知",
    "body": "部署任务已完成\\n耗时 42 秒",
    "use_embed": true
  }'
```

向指定用户发送私信（DM，可通过 `user:<用户ID>` 前缀或设置 `"target_type": "user"`）：

```bash
curl -X POST http://localhost:8000/push/discord/bot \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "recipient": "user:987654321098765432",
    "subject": "私信提醒",
    "body": "你好！这是一条来自机器人的私信。"
  }'
```

#### 通用推送接口（指定渠道）

```bash
curl -X POST http://localhost:8000/push \
  -H "Authorization: Bearer your-secret-token-here" \
  -H "Content-Type: application/json" \
  -d '{
    "channel": "email",
    "recipient": "to@example.com",
    "subject": "测试邮件",
    "body": "正文内容\\n换行测试"
  }'
```

#### 查看可用渠道

```bash
curl http://localhost:8000/channels \
  -H "Authorization: Bearer your-secret-token-here"
```

#### 健康检查（无需认证）

```bash
curl http://localhost:8000/health
```

## 📡 API 接口说明

| 方法 | 路径 | 认证 | 说明 |
|------|------|------|------|
| `GET` | `/health` | ❌ | 健康检查，返回可用渠道列表 |
| `GET` | `/channels` | ✅ | 查看当前启用的推送渠道 |
| `POST` | `/push` | ✅ | 通用推送，通过 `channel` 字段指定渠道 |
| `POST` | `/push/email` | ✅ | 快捷邮件推送 |
| `POST` | `/push/cloudflare/email` | ✅ | 快捷 Cloudflare Email Service 邮件推送 |
| `POST` | `/push/telegram` | ✅ | 快捷 Telegram 推送 |
| `POST` | `/push/discord/webhook` | ✅ | 快捷 Discord Webhook 推送 |
| `POST` | `/push/discord/bot` | ✅ | 快捷 Discord Bot 机器人推送（频道消息 / 私信） |

### 请求参数

**通用字段（所有渠道）：**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `channel` | string | `/push` 必填 | 推送渠道：`email` / `cloudflare_email` / `telegram` / `discord_webhook` / `discord_bot` |
| `recipient` | string / object / array | ✅（`discord_webhook` 有默认配置时可省） | 邮箱地址 / Telegram `chat_id` / Discord Webhook URL 或别名 / Discord `channel_id` 或 `user:<user_id>`；支持多个目标（数组或逗号/分号分隔）。邮件渠道还支持命名收件人：`"Alice <a@example.com>"`、`{"email": "a@example.com", "name": "Alice"}`（兼容 `address` 键名），以及与纯邮箱混合使用 |
| `subject` | string | ❌ | 标题（邮件主题、Telegram/Discord 加粗标题或 Embed 标题） |
| `body` | string | ✅ | 正文，`\n` 会被自动转为换行 |

**邮件特有字段（`/push/email`、`/push/cloudflare/email` 及 `/push` 邮件渠道）：**

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `send_mode` | string | `"separate"` | 多收件人发送模式：`"separate"`（多次分别发送，兼容默认）、`"group"`（单封群发，`To` 包含全部收件人，别名 `"to"`）、`"bcc"`（单封密送，收件人互不可见） |

> **命名收件人示例**：
> ```json
> {
>   "recipient": [
>     "plain@example.com",
>     "Alice <alice@example.com>",
>     { "email": "bob@example.com", "name": "Bob" },
>     { "address": "carol@example.com", "name": "张三" }
>   ],
>   "subject": "项目通知",
>   "body": "支持纯邮箱与命名收件人混合使用",
>   "send_mode": "group"
> }
> ```

**Telegram 特有字段（`/push/telegram` 接口）：**

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `disable_notification` | bool | `false` | 静默发送（无提示音） |
| `disable_web_page_preview` | bool | `false` | 禁用消息中链接的预览 |

**Discord Webhook 特有字段（`/push/discord/webhook` 接口）：**

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `username` | string | 遵循配置 | 覆盖 Webhook 默认显示名称 |
| `avatar_url` | string | 遵循配置 | 覆盖 Webhook 默认头像 URL |
| `use_embed` | bool | 遵循配置 | 是否以 Embed 富文本卡片形式发送 |
| `embed_color` | string / int | `"#5865F2"` | Embed 卡片侧边栏颜色（十六进制或十进制整数） |
| `tts` | bool | `false` | 是否启用语音朗读（TTS） |

**Discord Bot 特有字段（`/push/discord/bot` 接口）：**

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `target_type` | string | `"channel"` | 目标类型：`"channel"`（频道消息）或 `"user"` / `"dm"`（用户私信）；也可直接在 `recipient` 传 `"user:<ID>"` |
| `use_embed` | bool | 遵循配置 | 是否以 Embed 富文本卡片形式发送 |
| `embed_color` | string / int | `"#5865F2"` | Embed 卡片侧边栏颜色（十六进制或十进制整数） |
| `tts` | bool | `false` | 是否启用语音朗读（TTS） |

### 认证方式

所有需认证的接口要求在请求头中携带：

```
Authorization: Bearer <your-token>
```

Token 在 `config.yaml` → `auth.tokens` 中配置，支持多个 Token。

## 🔧 扩展新渠道

1. 在 `notifiers/` 下新建文件，继承 `BaseNotifier`：

```python
from .base import BaseNotifier, NotificationMessage

class MyNotifier(BaseNotifier):
    @property
    def name(self) -> str:
        return "my_channel"

    async def send(self, message: NotificationMessage) -> dict:
        # 实现发送逻辑
        return {"success": True, "detail": "发送成功"}
```

2. 在 `config.yaml` 中添加对应配置段。

3. 在 `core/server.py` 的 `init_notifiers()` 中注册：

```python
from notifiers.my_notifier import MyNotifier
my_notifier = MyNotifier.from_config(config.get("my_channel", {}))
if my_notifier:
    registry.register(my_notifier)
```

4. 调用时指定 `channel: "my_channel"` 即可。

## 📝 常见 SMTP 配置参考

| 服务商 | smtp_host | smtp_port | use_ssl | use_starttls |
|--------|-----------|-----------|---------|-------------|
| Gmail | smtp.gmail.com | 465 | true | false |
| Gmail (STARTTLS) | smtp.gmail.com | 587 | false | true |
| QQ 邮箱 | smtp.qq.com | 465 | true | false |
| 163 邮箱 | smtp.163.com | 465 | true | false |
| Outlook | smtp-mail.outlook.com | 587 | false | true |

> **注意**：Gmail、QQ 等邮箱需使用「应用专用密码」而非登录密码。

## 📄 License

MIT
