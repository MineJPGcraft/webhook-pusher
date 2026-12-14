"""
FastAPI的应用与服务路由
"""

from __future__ import annotations

from contextlib import asynccontextmanager
import logging
from typing import Any

from fastapi import Depends, FastAPI
from pydantic import BaseModel, Field, field_validator, model_validator

from core.auth import verify_token
from core.config import get_config_section, load_config
from notifiers.base import (
    BaseNotifier,
    NotificationMessage,
    normalize_email_send_mode,
)
from notifiers.cloudflare_email_notifier import CloudflareEmailNotifier
from notifiers.email_notifier import EmailNotifier
from notifiers.telegram_notifier import TelegramNotifier
from notifiers.discord_notifier import DiscordWebhookNotifier
from notifiers.discord_bot_notifier import DiscordBotNotifier

logger = logging.getLogger(__name__)

#  在这里请求/响应


class EmailRecipientModel(BaseModel):
    """命名邮件收件人对象（兼容 email 与 address 两种键名）"""

    email: str | None = Field(None, description="收件人邮箱地址")
    address: str | None = Field(None, description="收件人邮箱地址 (email 的兼容别名)")
    name: str = Field("", description="收件人显示名称 (可选)")

    @model_validator(mode="after")
    def _ensure_address(self) -> "EmailRecipientModel":
        addr = (self.email or self.address or "").strip()
        if not addr:
            raise ValueError("命名收件人对象必须提供非空的 email 或 address 字段")
        self.email = addr
        self.name = (self.name or "").strip()
        return self


EmailRecipientInput = str | EmailRecipientModel | list[str | EmailRecipientModel]


def _serialize_recipient(recipient: Any) -> Any:
    """将 Pydantic 收件人模型转为纯基础类型供通知器消费"""
    if isinstance(recipient, EmailRecipientModel):
        return {"email": recipient.email, "name": recipient.name}
    if isinstance(recipient, list):
        return [_serialize_recipient(item) for item in recipient]
    return recipient


class PushRequest(BaseModel):
    """通用推送请求"""

    channel: str = Field(
        "email",
        description="推送渠道: email / cloudflare_email / telegram / discord_webhook / discord_bot",
    )
    recipient: EmailRecipientInput = Field(
        "",
        description="收件人/目标地址，支持单个或多个字符串；邮件渠道还支持 'Name <email>'、{'email'/'address', 'name'} 对象及混合数组",
    )
    subject: str = Field("", description="标题 (邮件主题、消息标题等)")
    body: str = Field(..., description="正文内容，支持 \\n 换行")
    send_mode: str = Field(
        "separate",
        description="邮件发送模式 (仅 email / cloudflare_email 生效): separate (默认，多次分别发送) / group (群发) / bcc (密送)",
    )

    @field_validator("send_mode")
    @classmethod
    def _validate_send_mode(cls, value: str) -> str:
        return normalize_email_send_mode(value)


class EmailPushRequest(BaseModel):
    """快捷邮件推送请求 (无需指定 channel)"""

    recipient: EmailRecipientInput = Field(
        ...,
        description="收件人，支持纯邮箱、'Name <email>'、{'email'/'address', 'name'} 对象，或上述格式混合的数组/分隔字符串",
    )
    subject: str = Field("", description="邮件主题")
    body: str = Field(..., description="邮件正文，支持 \\n 换行")
    send_mode: str = Field(
        "separate",
        description="多收件人发送模式: separate (默认，多次分别发送) / group (群发) / bcc (密送)",
    )

    @field_validator("send_mode")
    @classmethod
    def _validate_send_mode(cls, value: str) -> str:
        return normalize_email_send_mode(value)


class CloudflareEmailPushRequest(EmailPushRequest):
    """快捷 Cloudflare 邮件推送请求 (无需指定 channel)"""


class TelegramPushRequest(BaseModel):
    """快捷 Telegram 推送请求 (无需指定 channel)"""

    recipient: str | list[str] = Field(
        ...,
        description="目标 chat_id (数字 ID 或 @channelusername)，支持单个或多个",
    )
    subject: str = Field("", description="消息标题 (加粗显示)")
    body: str = Field(..., description="消息正文，支持 \\n 换行")
    disable_notification: bool = Field(False, description="静默发送 (无提示音)")
    disable_web_page_preview: bool = Field(False, description="禁用链接预览")


class DiscordWebhookPushRequest(BaseModel):
    """快捷 Discord Webhook 推送请求 (无需指定 channel)"""

    recipient: str | list[str] = Field(
        "",
        description="Discord Webhook URL、配置中的别名，支持单个或多个；留空或填 default 则使用配置文件中的 webhook_urls",
    )
    subject: str = Field("", description="消息标题 (加粗显示或作为 Embed 标题)")
    body: str = Field(..., description="消息正文，支持 \\n 换行及 Discord Markdown")
    username: str = Field("", description="覆盖 Webhook 默认显示名称 (可选)")
    avatar_url: str = Field("", description="覆盖 Webhook 默认头像 URL (可选)")
    use_embed: bool | None = Field(None, description="是否以 Embed 卡片形式发送 (可选，默认遵循配置文件)")
    embed_color: int | str | None = Field(None, description="Embed 卡片颜色，如 '#5865F2' 或十进制整数 (可选)")
    tts: bool = Field(False, description="是否启用语音朗读 (TTS)")


class DiscordBotPushRequest(BaseModel):
    """快捷 Discord Bot (机器人) 推送请求 (无需指定 channel)"""

    recipient: str | list[str] = Field(
        ...,
        description="目标频道 ID (如 '123456789') 或用户 ID (如 'user:123456789'，或配合 target_type='user' 发送私信)，支持单个或多个",
    )
    target_type: str = Field(
        "channel",
        description="目标类型: 'channel' (服务器频道) 或 'user' / 'dm' (用户私信)",
    )
    subject: str = Field("", description="消息标题 (加粗显示或作为 Embed 标题)")
    body: str = Field(..., description="消息正文，支持 \\n 换行及 Discord Markdown")
    use_embed: bool | None = Field(None, description="是否以 Embed 卡片形式发送 (可选，默认遵循配置文件)")
    embed_color: int | str | None = Field(None, description="Embed 卡片颜色，如 '#5865F2' 或十进制整数 (可选)")
    tts: bool = Field(False, description="是否启用语音朗读 (TTS)")


class PushResponse(BaseModel):
    """推送响应"""

    success: bool
    channel: str
    detail: str
    results: list[dict[str, Any]] = Field(default_factory=list)


#  Notifier 注册表 — 插件式管理 以后还要扩展很多平台


class NotifierRegistry:
    """通知器注册表，管理所有已启用的推送渠道"""

    def __init__(self):
        self._notifiers: dict[str, BaseNotifier] = {}

    def register(self, notifier: BaseNotifier) -> None:
        self._notifiers[notifier.name] = notifier
        logger.info("已注册通知器: %s", notifier.name)

    def get(self, channel: str) -> BaseNotifier | None:
        return self._notifiers.get(channel)

    def list_channels(self) -> list[str]:
        return list(self._notifiers.keys())

    async def close_all(self) -> None:
        for notifier in self._notifiers.values():
            await notifier.close()


#  全局注册表初始化

registry = NotifierRegistry()


def init_notifiers() -> None:
    """根据配置文件初始化所有通知器"""
    config = load_config()

    email_notifier = EmailNotifier.from_config(config.get("email", {}))
    if email_notifier:
        registry.register(email_notifier)

    cloudflare_email_notifier = CloudflareEmailNotifier.from_config(
        config.get("cloudflare_email", {})
    )
    if cloudflare_email_notifier:
        registry.register(cloudflare_email_notifier)

    telegram_notifier = TelegramNotifier.from_config(config.get("telegram", {}))
    if telegram_notifier:
        registry.register(telegram_notifier)

    discord_webhook_cfg = config.get("discord_webhook") or config.get("discord", {})
    discord_webhook_notifier = DiscordWebhookNotifier.from_config(discord_webhook_cfg)
    if discord_webhook_notifier:
        registry.register(discord_webhook_notifier)

    discord_bot_notifier = DiscordBotNotifier.from_config(config.get("discord_bot", {}))
    if discord_bot_notifier:
        registry.register(discord_bot_notifier)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """应用生命周期管理：启动时初始化通知器，关闭时释放资源"""
    init_notifiers()
    logger.info("可用推送渠道: %s", registry.list_channels())
    try:
        yield
    finally:
        await registry.close_all()


#  声明 FastAPI 应用

app = FastAPI(
    title="Webhook Pusher",
    description="通用 Webhook 消息推送服务 — 支持邮件、Telegram、Discord 等多渠道",
    version="1.0.0",
    lifespan=lifespan,
)


#  路由


@app.get("/health")
async def health_check():
    """健康检查（无需认证）"""
    return {"status": "ok", "channels": registry.list_channels()}


@app.get("/channels")
async def list_channels(token: str = Depends(verify_token)):
    """查看当前可用的推送渠道"""
    return {"channels": registry.list_channels()}


async def _send_via_channel(
    channel: str,
    recipient: Any,
    subject: str,
    body: str,
    disabled_detail: str,
    extra: dict[str, Any] | None = None,
) -> PushResponse:
    """统一执行渠道查找、换行处理、消息发送与响应封装"""
    notifier = registry.get(channel)
    if notifier is None:
        return PushResponse(
            success=False,
            channel=channel,
            detail=disabled_detail,
        )

    message = NotificationMessage(
        recipient=_serialize_recipient(recipient),
        subject=subject,
        body=body.replace("\\n", "\n"),
        extra=extra or {},
    )
    result = await notifier.send(message)
    nested_results = result.get("results")
    results = nested_results if isinstance(nested_results, list) else [result]
    return PushResponse(
        success=result.get("success", False),
        channel=channel,
        detail=result.get("detail", ""),
        results=results,
    )


@app.post("/push", response_model=PushResponse)
async def push(req: PushRequest, token: str = Depends(verify_token)):
    """
    通用推送接口 — 根据 channel 字段路由到对应通知器。

    支持的 channel: email, cloudflare_email, telegram, discord_webhook, discord_bot
    """
    return await _send_via_channel(
        channel=req.channel,
        recipient=req.recipient,
        subject=req.subject,
        body=req.body,
        disabled_detail=f"不支持的推送渠道: {req.channel}，可用: {registry.list_channels()}",
        extra={"send_mode": req.send_mode},
    )


@app.post("/push/email", response_model=PushResponse)
async def push_email(req: EmailPushRequest, token: str = Depends(verify_token)):
    """
    快捷邮件推送接口 — 无需指定 channel，直接发送邮件。 懒人必备！

    请求体:
        {
            "recipient": "to@example.com",
            "subject": "邮件标题",
            "body": "邮件正文\\n第二行",
            "send_mode": "separate"
        }
    """
    return await _send_via_channel(
        channel="email",
        recipient=req.recipient,
        subject=req.subject,
        body=req.body,
        disabled_detail="邮件推送未启用，请在 config.yaml 中配置 email.enabled=true",
        extra={"send_mode": req.send_mode},
    )


@app.post("/push/cloudflare/email", response_model=PushResponse)
async def push_cloudflare_email(
    req: CloudflareEmailPushRequest, token: str = Depends(verify_token)
):
    """
    快捷 Cloudflare 邮件推送接口 — 无需指定 channel，通过 Cloudflare Email Service 发送邮件。

    请求体:
        {
            "recipient": "to@example.com",
            "subject": "邮件标题",
            "body": "邮件正文\\n第二行",
            "send_mode": "separate"
        }
    """
    return await _send_via_channel(
        channel="cloudflare_email",
        recipient=req.recipient,
        subject=req.subject,
        body=req.body,
        disabled_detail="Cloudflare 邮件推送未启用，请在 config.yaml 中配置 cloudflare_email.enabled=true 及凭据",
        extra={"send_mode": req.send_mode},
    )


@app.post("/push/telegram", response_model=PushResponse)
async def push_telegram(req: TelegramPushRequest, token: str = Depends(verify_token)):
    """
    快捷 Telegram 推送接口 — 无需指定 channel，直接发送 Telegram 消息。

    请求体:
        {
            "recipient": "123456789",
            "subject": "通知标题",
            "body": "消息正文\\n第二行",
            "disable_notification": false,
            "disable_web_page_preview": false
        }

    recipient 可以是:
        - 数字 chat_id (如 "123456789")
        - 频道用户名 (如 "@mychannel")
        - 多个目标 (数组或逗号分隔字符串)
    """
    return await _send_via_channel(
        channel="telegram",
        recipient=req.recipient,
        subject=req.subject,
        body=req.body,
        disabled_detail="Telegram 推送未启用，请在 config.yaml 中配置 telegram.enabled=true 及 bot_token",
        extra={
            "disable_notification": req.disable_notification,
            "disable_web_page_preview": req.disable_web_page_preview,
        },
    )


@app.post("/push/discord/webhook", response_model=PushResponse)
async def push_discord_webhook(
    req: DiscordWebhookPushRequest, token: str = Depends(verify_token)
):
    """
    快捷 Discord Webhook 推送接口 — 直接通过 Discord Webhook 发送消息。

    请求体:
        {
            "recipient": "https://discord.com/api/webhooks/xxx/yyy",
            "subject": "通知标题",
            "body": "消息正文\\n第二行",
            "username": "Webhook Pusher",
            "avatar_url": "",
            "use_embed": false,
            "embed_color": "#5865F2",
            "tts": false
        }

    recipient 可以是:
        - 完整的 Discord Webhook URL (单个或多个)
        - config.yaml 中配置的 webhooks 别名 (单个或多个)
        - 留空或 "default" (自动使用 config.yaml 中的 webhook_urls)
    """
    return await _send_via_channel(
        channel="discord_webhook",
        recipient=req.recipient,
        subject=req.subject,
        body=req.body,
        disabled_detail="Discord Webhook 推送未启用，请在 config.yaml 中配置 discord_webhook.enabled=true",
        extra={
            "username": req.username,
            "avatar_url": req.avatar_url,
            "use_embed": req.use_embed,
            "embed_color": req.embed_color,
            "tts": req.tts,
        },
    )


@app.post("/push/discord/bot", response_model=PushResponse)
async def push_discord_bot(
    req: DiscordBotPushRequest, token: str = Depends(verify_token)
):
    """
    快捷 Discord Bot (机器人) 推送接口 — 使用 Bot Token 向服务器频道或用户私信发送消息。

    请求体:
        {
            "recipient": "123456789012345678",
            "target_type": "channel",
            "subject": "通知标题",
            "body": "消息正文\\n第二行",
            "use_embed": false,
            "embed_color": "#5865F2",
            "tts": false
        }

    recipient 与 target_type 说明:
        - 发送到服务器频道: recipient 传 channel_id，target_type="channel" (默认)
        - 发送用户私信 (DM): recipient 传 "user:<user_id>" (或 "dm:<user_id>")，或设置 target_type="user"
        - 支持传入数组或逗号分隔字符串一次发送给多个频道或用户
    """
    return await _send_via_channel(
        channel="discord_bot",
        recipient=req.recipient,
        subject=req.subject,
        body=req.body,
        disabled_detail="Discord Bot 推送未启用，请在 config.yaml 中配置 discord_bot.enabled=true 及 bot_token",
        extra={
            "target_type": req.target_type,
            "use_embed": req.use_embed,
            "embed_color": req.embed_color,
            "tts": req.tts,
        },
    )


