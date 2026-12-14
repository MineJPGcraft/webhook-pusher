# Agent.md — Webhook Pusher 项目维护与开发指南

本文档面向后续维护者与 AI Coding Agent，汇总 **Webhook Pusher** 的整体架构、双端同步规范、关键坑点（Gotchas）、扩展清单与验证方式，帮助你快速上手并避免踩坑。

---

## 1. 项目概览与双运行时架构

本项目提供同一套 HTTP Webhook 消息推送 API，包含**两套独立运行时实现**：

1. **Python FastAPI 版（仓库根目录）**：适合本地 Python 或 Docker / GHCR 自托管部署。
2. **Cloudflare Workers 版（`worker/` 子目录）**：纯 TypeScript、**零运行时依赖**的无服务器实现，所有配置通过 Worker 运行时变量 / Secrets 注入，并优先使用 Cloudflare 原生 `send_email` 绑定发信。

> **核心维护原则**：新增渠道、修改接口参数、调整收件人解析或响应字段时，**请同步更新 Python 版、`worker/` 版、测试用例以及两份 README**，保持双端 API 行为 1:1 兼容。

---

## 2. 目录结构速览

```text
webhook-pusher/
├── main.py                              # Python 服务入口 (uvicorn + logging)
├── config.yaml                          # Python 配置文件 (支持 WEBHOOK_PUSHER_CONFIG 覆盖)
├── requirements.txt                     # Python 依赖 (fastapi, uvicorn, pydantic, pyyaml, aiosmtplib, httpx)
├── Dockerfile / .dockerignore           # Docker 构建配置 (.dockerignore 已排除 worker/)
├── .github/workflows/docker-publish.yml # GHCR 自动构建 (已配置 paths-ignore: ["worker/**"])
├── core/
│   ├── config.py                        # lru_cache 单例加载 config.yaml
│   ├── auth.py                          # Bearer Token 认证 (secrets.compare_digest)
│   └── server.py                        # FastAPI 应用 (lifespan)、Pydantic 模型、NotifierRegistry 与路由
├── notifiers/
│   ├── base.py                          # BaseNotifier、NotificationMessage、EmailRecipient、解析与校验工具
│   ├── email_notifier.py                # SMTP 邮件 (aiosmtplib, SSL / STARTTLS)
│   ├── cloudflare_email_notifier.py     # Cloudflare Email Service (REST API)
│   ├── telegram_notifier.py             # Telegram Bot API (HTML / MarkdownV2 / 纯文本)
│   ├── discord_notifier.py              # Discord Webhook (URL / 别名 / 多目标并发 / Embed / 脱敏)
│   └── discord_bot_notifier.py          # Discord Bot v10 (频道消息 / 私信 DM 缓存 / Embed)
└── worker/                              # Cloudflare Workers TypeScript 版
    ├── wrangler.jsonc                   # Worker 配置 (send_email 绑定 + keep_vars: true，无 vars 块)
    ├── .dev.vars.example                # 本地 wrangler dev 环境变量模板
    ├── package.json / tsconfig.json
    ├── src/
    │   ├── index.ts                     # Worker fetch 入口与路由校验
    │   ├── env.ts                       # Env 接口与布尔/数值/列表/JSON 环境变量解析
    │   ├── auth.ts                      # Bearer Token 认证 (Web Crypto SHA-256 常量时间比较)
    │   ├── types.ts                     # 统一消息、结果与 SendEmailBinding 类型
    │   ├── recipients.ts                # 多收件人、命名邮件收件人解析与 send_mode 校验
    │   └── notifiers/
    │       ├── index.ts                 # NotifierRegistry & createRegistry(env)
    │       ├── http.ts                  # AbortController 超时 fetch 封装
    │       ├── cloudflare_email.ts      # 原生 env.EMAIL.send 优先，缺省回退 REST API
    │       ├── email.ts                 # 基于 cloudflare:sockets 的 SMTP 客户端
    │       ├── telegram.ts              # Telegram Bot
    │       ├── discord_shared.ts        # Discord 公共颜色/Embed/长度截断/错误解析
    │       ├── discord_webhook.ts       # Discord Webhook
    │       └── discord_bot.ts           # Discord Bot (Isolate 级 DM 频道缓存)
    └── tests/
        └── worker.test.ts               # Node 内置 node:test 单元与集成测试套件
```

---

## 3. API 契约与核心行为规范

### 3.1 路由一览

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| `GET` | `/health` | ❌ | 健康检查，返回 `{"status": "ok", "channels": [...]}` |
| `GET` | `/channels` | ✅ | 返回当前已启用的渠道列表 |
| `POST` | `/push` | ✅ | 通用推送，通过 `channel` 字段路由 |
| `POST` | `/push/email` | ✅ | 快捷 SMTP 邮件推送 |
| `POST` | `/push/cloudflare/email` | ✅ | 快捷 Cloudflare Email Service 邮件推送 |
| `POST` | `/push/telegram` | ✅ | 快捷 Telegram 推送 |
| `POST` | `/push/discord/webhook` | ✅ | 快捷 Discord Webhook 推送 |
| `POST` | `/push/discord/bot` | ✅ | 快捷 Discord Bot 推送 |

### 3.2 通用约定

- **认证**：除 `/health` 外均要求 `Authorization: Bearer <token>`；缺失或无效返回 `401` 并携带 `WWW-Authenticate: Bearer`。未知路径应返回 `404`，错误 HTTP 方法返回 `405`，参数校验失败返回 `422`。
- **转义换行**：所有推送路由在构造 `NotificationMessage` 前都会将 `body` 中的字面量 `\\n` 替换为真实换行符 `\n`。
- **统一响应结构 (`PushResponse`)**：
  ```json
  {
    "success": true,
    "channel": "email",
    "detail": "邮件发送成功",
    "results": [ { "...": "..." } ]
  }
  ```
  - 单条发送（以及邮件 `group` / `bcc` 模式）返回 `results: [single_result]`。
  - 批量分别发送（邮件默认 `separate` 模式、`telegram`、`discord_bot` 多收件人）会将每条发送结果平铺在 `PushResponse.results` 中，顶层 `success` 为全部成功时才为 `true`。
  - `discord_webhook` 多目标发送保持原有返回形态（单条汇总结果内含 `webhooks_results`），确保向后兼容。

### 3.3 多收件人、命名收件人与邮件发送模式

- **所有渠道的 `recipient`** 均支持：
  - 单个字符串、数组、或逗号 `,` / 分号 `;` / 换行分隔的字符串（自动去空格与保序去重）。
- **邮件渠道（`email` / `cloudflare_email`）命名收件人**：
  - 支持纯邮箱字符串（`"a@example.com"`）、RFC 5322 命名字符串（`"Alice <a@example.com>"`、`'"Smith, Alice" <a@example.com>'`）、结构化对象（`{"email": "...", "name": "..."}` 或 `{"address": "...", "name": "..."}`）以及上述格式的**任意混合数组**。
  - 字符串分割必须遵循引号与尖括号感知（`splitRespectingQuotes` / `_split_respecting_quotes`），不可直接用正则按逗号切分，否则会破坏 `"Smith, Alice" <a@example.com>`。
  - 去重按邮箱小写进行，保留首次出现的邮箱大小写；若首次无名称、后续重复项带名称，则补全名称。
- **邮件发送模式 `send_mode`**：
  - `"separate"`（默认，兼容旧接口）：逐个并发发送独立邮件。
  - `"group"`（别名 `"to"`）：单封群发，全部收件人共同出现在 `To` 中。
  - `"bcc"`：单封密送，收件人互不可见。

---

## 4. 关键注意事项与常见坑点（Gotchas）

### ⚠️ 4.1 Cloudflare Email Service：Workers 绑定 vs REST API 字段差异

这是最容易写错的地方，**两套官方 API 的命名地址键名不同**：

| 场景 | `from` / `to` / `bcc` 命名对象格式 | 返回的消息 ID 字段 |
|---|---|---|
| **Worker 原生绑定 (`env.EMAIL.send`)** | `{ email: "a@example.com", name: "Alice" }` | `result.messageId` |
| **REST API (`POST /accounts/{id}/email/sending/send`)** | `{ address: "a@example.com", name: "Alice" }` | `data.result.message_id` |

- 我们的对外 HTTP 接口同时兼容 `email` 和 `address` 两种键名，但内部适配器必须严格输出各自对应的上游字段（参见 [worker/src/recipients.ts](/worker/src/recipients.ts) 与 [notifiers/base.py](/notifiers/base.py)）。
- Cloudflare 允许**仅传 `bcc` 而不传 `to`**（要求 `to`/`cc`/`bcc` 至少有一个，合计不超过 50 个地址）。
- Workers Free 套餐仅允许向已验证的目标邮箱发信，向未验证邮箱发送会返回错误码 `10208`。

### ⚠️ 4.2 `worker/wrangler.jsonc` 禁止随意添加 `"vars"` 占位项

- [worker/wrangler.jsonc](/worker/wrangler.jsonc) 已明确配置 `"keep_vars": true` 且**刻意移除了 `"vars"` 字段**。
- 原因：只要 `wrangler.jsonc` 的 `vars` 中存在某个键，下次 `wrangler deploy` 或 Cloudflare Git 自动部署时就会**覆盖**你在 Cloudflare Dashboard 中手动修改的同名明文变量。
- 请将示例环境变量统一写在 [worker/.dev.vars.example](/worker/.dev.vars.example) 中，不要写回 `wrangler.jsonc`。
- 本地 `wrangler dev` 下 `send_email` 绑定默认仅做本地模拟，不会真实发信；如需本地真实发信需临时加 `"remote": true`（注意不要误提交）。

### ⚠️ 4.3 SMTP 发信注意事项（Python & Worker）

- **信封地址 vs 邮件头**：
  - `RCPT TO:<...>`（Worker）与 `aiosmtplib.send(..., recipients=...)`（Python）**必须仅传入纯邮箱地址**（不含显示名称）。
  - `bcc` 模式下，邮件头使用 `To: undisclosed-recipients:;` 且**绝不写入 `Bcc` 头**，避免收件人地址泄露。
  - 非 ASCII 的主题与显示名必须按 RFC 2047 UTF-8 编码；正文必须做 RFC 5321 dot-stuffing（行首 `.` 转义为 `..`）。
- **Worker `cloudflare:sockets` 细节**：
  - [worker/src/notifiers/email.ts](/worker/src/notifiers/email.ts) 使用动态 `await import("cloudflare:sockets")`，确保 Node.js 单元测试可以直接运行而不因虚拟模块报错，同时 Wrangler 打包时会自动将其保留为运行时内置模块。
  - 执行 `STARTTLS` 时，调用 `socket.startTls()` 前必须先对旧流的 `reader` 与 `writer` 调用 `releaseLock()`，并在返回的新安全 socket 上重新获取 `reader`/`writer`。
  - Cloudflare Workers 禁止出站 25 端口，SMTP 需使用 465（SSL）或 587（STARTTLS）。

### ⚠️ 4.4 Telegram 与 Discord 渠道约束

- **Telegram**：单条消息上限 `4096` 字符，截断逻辑位于 `_build_payload` / `buildPayload` 中，修改文本拼接时请确保仍经过截断检查。
- **Discord**：
  - 长度限制：普通消息 `2000` 字符、Embed 标题 `256` 字符、Embed 描述 `4096` 字符。
  - Webhook URL 必须经过脱敏（`_mask_webhook_url` / `maskWebhookUrl`）后才能写入日志或返回给调用方；请求 URL 需附加 `wait=true` 以获取 `message_id` 与 `channel_id`。
  - Discord Bot 维护了 `user_id -> dm_channel_id` 内存缓存（Python 进程级 / Worker Isolate 级），避免重复调用 `POST /users/@me/channels`。

### ⚠️ 4.5 CI / Docker 构建隔离

- [.github/workflows/docker-publish.yml](/.github/workflows/docker-publish.yml) 在 `on.push` 下配置了 `paths-ignore: ["worker/**"]`，且 [.dockerignore](/.dockerignore) 已排除 `worker/`。
- 仅修改 `worker/` 并 push 到 `main` **不会**触发 Docker 镜像构建；但推送 `v*` 标签仍会按 GitHub Actions 规则触发发版构建。

### ⚠️ 4.6 Python FastAPI 生命周期

- [core/server.py](/core/server.py) 已迁移至 `@asynccontextmanager async def lifespan(_app: FastAPI)`，请勿退回已弃用的 `@app.on_event("startup"/"shutdown")`。

---

## 5. 扩展新渠道检查清单

接入新通知渠道时，按以下顺序逐项完成：

1. **Python 版**
   - 在 `notifiers/` 下新增通知器，继承 `BaseNotifier`，实现 `name`、`send()`、`from_config()` 及按需实现 `close()`。
   - 使用 `parse_recipients()`（IM 渠道）或 `parse_email_recipients()`（邮件渠道）支持多目标。
   - 在 [core/server.py](/core/server.py) 的 `init_notifiers()` 注册、更新 `PushRequest.channel` 说明，并按需新增 `/push/<channel>` 快捷路由（复用 `_send_via_channel()`）。
   - 在 [config.yaml](/config.yaml) 添加默认 `enabled: false` 的配置段。
2. **Cloudflare Worker 版**
   - 在 [worker/src/env.ts](/worker/src/env.ts) 声明对应环境变量，并在 [worker/.dev.vars.example](/worker/.dev.vars.example) 补充模板（**不要**写入 `wrangler.jsonc` 的 `vars`）。
   - 在 `worker/src/notifiers/` 实现通知器（HTTP 请求复用 `fetchWithTimeout`），并在 [worker/src/notifiers/index.ts](/worker/src/notifiers/index.ts) 注册。
   - 在 [worker/src/index.ts](/worker/src/index.ts) 的 `protectedRoutes` 和分支中添加路由与参数校验。
   - 在 [worker/tests/worker.test.ts](/worker/tests/worker.test.ts) 补充单元测试。
3. **文档同步**
   - 更新根目录 [README.md](/README.md) 与 [worker/README.md](/worker/README.md)。

---

## 6. 开发与验证命令

### Cloudflare Worker 版（推荐每次改动必跑）

```bash
# 运行全部单元与集成测试（零外部依赖，直接使用 Node 内置测试运行器）
node --test worker/tests/worker.test.ts

# 若已安装 worker/node_modules，执行完整 TypeScript 严格类型检查与本地调试
cd worker
npm install
npm run typecheck
npm run dev
```

### Python FastAPI 版

```bash
pip install -r requirements.txt
python main.py
```

或使用 Docker 本地构建与验证：

```bash
docker build -t webhook-pusher:latest .
docker run -d -p 8000:8000 -v $(pwd)/config.yaml:/app/config.yaml:ro webhook-pusher:latest
```
