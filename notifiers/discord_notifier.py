"""
Discord 通知器 — 基于 Discord Webhook 的异步消息推送

API 文档: https://discord.com/developers/docs/resources/webhook#execute-webhook
调用方式: POST https://discord.com/api/webhooks/<webhook.id>/<webhook.token>
"""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any
from urllib.parse import urlparse, urlunparse, parse_qsl, urlencode

import httpx

from .base import BaseNotifier, NotificationMessage, parse_recipients

logger = logging.getLogger(__name__)

# Discord 消息长度限制规范
DISCORD_CONTENT_LIMIT = 2000
DISCORD_EMBED_TITLE_LIMIT = 256
DISCORD_EMBED_DESC_LIMIT = 4096

# 默认 Embed 卡片颜色 (Discord Blurple: #5865F2)
DEFAULT_EMBED_COLOR = 0x5865F2

_WEBHOOK_TOKEN_RE = re.compile(r"(/api(?:/v\d+)?/webhooks/\d+/)([^/?#]+)")


def _mask_webhook_url(url: str) -> str:
    """对 Webhook URL 中的 token 进行脱敏，避免日志泄露密钥"""
    return _WEBHOOK_TOKEN_RE.sub(r"\1***", url)


def _parse_color(color: int | str | None) -> int:
    """解析颜色值为十进制整数，支持 int、'#5865F2'、'0x5865F2' 等格式"""
    if color is None or color == "":
        return DEFAULT_EMBED_COLOR
    if isinstance(color, int):
        return color
    if isinstance(color, str):
        cleaned = color.strip().lstrip("#")
        if cleaned.lower().startswith("0x"):
            cleaned = cleaned[2:]
        try:
            return int(cleaned, 16)
        except ValueError:
            try:
                return int(color.strip())
            except ValueError:
                logger.warning("无法解析 Discord embed_color '%s'，使用默认颜色", color)
                return DEFAULT_EMBED_COLOR
    return DEFAULT_EMBED_COLOR


def _append_wait_param(url: str) -> str:
    """为 Webhook URL 添加 wait=true 参数，使 Discord 返回已创建的消息对象"""
    parsed = urlparse(url)
    query = dict(parse_qsl(parsed.query))
    if "wait" not in query:
        query["wait"] = "true"
    return urlunparse(parsed._replace(query=urlencode(query)))


class DiscordWebhookNotifier(BaseNotifier):
    """Discord Webhook 推送通知器"""

    def __init__(
        self,
        webhook_urls: list[str] | None = None,
        webhooks: dict[str, str] | None = None,
        username: str = "",
        avatar_url: str = "",
        use_embed: bool = False,
        embed_color: int | str = DEFAULT_EMBED_COLOR,
        timeout: float = 30.0,
    ):
        """
        Args:
            webhook_urls: 默认的 Discord Webhook URL 列表
            webhooks:     命名 Webhook 字典 (如 {"default": "https://...", "alerts": "https://..."})
            username:     覆盖 Webhook 的默认显示名称
            avatar_url:   覆盖 Webhook 的默认头像 URL
            use_embed:    是否默认以 Embed 卡片形式发送
            embed_color:  Embed 卡片侧边栏颜色 (十进制整数或十六进制字符串如 "#5865F2")
            timeout:      HTTP 请求超时时间 (秒)
        """
        self.webhook_urls = [u for u in (webhook_urls or []) if u]
        self.webhooks = {k: v for k, v in (webhooks or {}).items() if v}
        self.username = username
        self.avatar_url = avatar_url
        self.use_embed = use_embed
        self.embed_color = _parse_color(embed_color)
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None

    @property
    def name(self) -> str:
        return "discord_webhook"

    @classmethod
    def from_config(cls, config: dict[str, Any]) -> "DiscordWebhookNotifier | None":
        """从配置字典创建实例；若 enabled=False 则返回 None"""
        if not config.get("enabled", False):
            return None

        raw_urls = config.get("webhook_urls", [])
        webhooks: dict[str, str] = {}
        webhook_urls: list[str] = []

        if isinstance(raw_urls, dict):
            webhooks.update(raw_urls)
        elif isinstance(raw_urls, list):
            webhook_urls.extend(raw_urls)
        elif isinstance(raw_urls, str) and raw_urls.strip():
            webhook_urls.append(raw_urls.strip())

        if isinstance(config.get("webhooks"), dict):
            webhooks.update(config["webhooks"])

        return cls(
            webhook_urls=webhook_urls,
            webhooks=webhooks,
            username=config.get("username", ""),
            avatar_url=config.get("avatar_url", ""),
            use_embed=config.get("use_embed", False),
            embed_color=config.get("embed_color", DEFAULT_EMBED_COLOR),
            timeout=config.get("timeout", 30.0),
        )

    # 内部方法

    def _get_client(self) -> httpx.AsyncClient:
        """懒加载 httpx 异步客户端（复用连接池）"""
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(timeout=self.timeout)
        return self._client

    def _resolve_single_target(self, target: str) -> list[str]:
        """解析单个 recipient 条目为 Webhook URL 列表"""
        if target.startswith(("http://", "https://")):
            return [target]

        if target in self.webhooks:
            return [self.webhooks[target]]

        if target in ("", "default", "all", "*"):
            if self.webhook_urls:
                return list(self.webhook_urls)
            if "default" in self.webhooks:
                return [self.webhooks["default"]]
            if self.webhooks:
                return list(self.webhooks.values())
            return []

        return []

    def _resolve_targets(self, recipient: str | list[str]) -> list[str]:
        """
        根据 recipient (单个或多个 URL / 别名) 解析去重后的目标 Webhook URL 列表：
        1. 若条目是完整 HTTP(S) URL，直接使用该 URL
        2. 若条目是配置的 webhooks 别名，使用对应 URL
        3. 若为空 / "default" / "all" / "*"，使用配置文件中的默认 webhook_urls
        """
        items = parse_recipients(recipient)
        if not items:
            return self._resolve_single_target("")

        resolved: list[str] = []
        seen: set[str] = set()
        for item in items:
            for url in self._resolve_single_target(item):
                if url not in seen:
                    seen.add(url)
                    resolved.append(url)
        return resolved

    def _build_text(self, message: NotificationMessage) -> str:
        """将 subject + body 组合为 Discord Markdown 消息文本"""
        if message.subject:
            return f"**{message.subject}**\n\n{message.body}"
        return message.body

    def _build_payload(self, message: NotificationMessage) -> dict[str, Any]:
        """构建 Discord Webhook 请求体"""
        extra = message.extra
        use_embed = (
            extra["use_embed"]
            if extra.get("use_embed") is not None
            else self.use_embed
        )
        username = extra.get("username") or self.username
        avatar_url = extra.get("avatar_url") or self.avatar_url
        tts = bool(extra.get("tts", False))

        payload: dict[str, Any] = {}
        if username:
            payload["username"] = username
        if avatar_url:
            payload["avatar_url"] = avatar_url
        if tts:
            payload["tts"] = True

        if use_embed:
            desc = message.body
            if len(desc) > DISCORD_EMBED_DESC_LIMIT:
                logger.warning(
                    "Discord Embed 正文长度 %d 超过限制 %d，将自动截断",
                    len(desc), DISCORD_EMBED_DESC_LIMIT,
                )
                desc = desc[:DISCORD_EMBED_DESC_LIMIT]

            embed: dict[str, Any] = {
                "description": desc,
                "color": _parse_color(extra.get("embed_color"))
                if extra.get("embed_color") is not None
                else self.embed_color,
            }
            if message.subject:
                title = message.subject
                if len(title) > DISCORD_EMBED_TITLE_LIMIT:
                    logger.warning(
                        "Discord Embed 标题长度 %d 超过限制 %d，将自动截断",
                        len(title), DISCORD_EMBED_TITLE_LIMIT,
                    )
                    title = title[:DISCORD_EMBED_TITLE_LIMIT]
                embed["title"] = title

            payload["embeds"] = [embed]
        else:
            text = self._build_text(message)
            if len(text) > DISCORD_CONTENT_LIMIT:
                logger.warning(
                    "消息长度 %d 超过 Discord 限制 %d，将自动截断",
                    len(text), DISCORD_CONTENT_LIMIT,
                )
                text = text[:DISCORD_CONTENT_LIMIT]
            payload["content"] = text

        return payload

    async def _send_single(
        self, url: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """向单个 Discord Webhook URL 发送消息"""
        masked_url = _mask_webhook_url(url)
        request_url = _append_wait_param(url)
        client = self._get_client()

        try:
            resp = await client.post(request_url, json=payload)

            if resp.status_code in (200, 204):
                data = resp.json() if resp.status_code == 200 and resp.content else {}
                msg_id = data.get("id")
                channel_id = data.get("channel_id")
                logger.info(
                    "Discord 消息发送成功 -> webhook=%s, message_id=%s",
                    masked_url, msg_id,
                )
                return {
                    "success": True,
                    "detail": "Discord 消息发送成功",
                    "webhook": masked_url,
                    "message_id": msg_id,
                    "channel_id": channel_id,
                }
            else:
                try:
                    err_data = resp.json()
                    err_msg = err_data.get("message", resp.text)
                    err_code = err_data.get("code", resp.status_code)
                except Exception:
                    err_msg = resp.text or f"HTTP {resp.status_code}"
                    err_code = resp.status_code

                logger.error(
                    "Discord 消息发送失败 -> webhook=%s, status=%s, code=%s, msg=%s",
                    masked_url, resp.status_code, err_code, err_msg,
                )
                return {
                    "success": False,
                    "detail": f"Discord 发送失败 [{err_code}]: {err_msg}",
                    "webhook": masked_url,
                    "error_code": err_code,
                }

        except httpx.TimeoutException:
            logger.error("Discord Webhook 请求超时 (timeout=%ss) -> %s", self.timeout, masked_url)
            return {
                "success": False,
                "detail": f"Discord Webhook 请求超时 ({self.timeout}s)",
                "webhook": masked_url,
            }
        except httpx.ConnectError as e:
            logger.error("Discord Webhook 连接失败 -> %s: %s", masked_url, e)
            return {
                "success": False,
                "detail": f"Discord Webhook 连接失败: {e}",
                "webhook": masked_url,
            }
        except Exception as e:
            logger.error("Discord 消息发送异常 -> %s: %s", masked_url, e, exc_info=True)
            return {
                "success": False,
                "detail": f"Discord 发送异常: {e}",
                "webhook": masked_url,
            }

    # 核心发送实现

    async def send(self, message: NotificationMessage) -> dict[str, Any]:
        """异步发送 Discord Webhook 消息"""
        targets = self._resolve_targets(message.recipient)
        if not targets:
            hint = (
                f"未找到匹配的 Discord Webhook: '{message.recipient}'。"
                "请传入完整的 Discord Webhook URL、已配置的别名，"
                "或在 config.yaml 中配置 discord_webhook.webhook_urls"
            )
            logger.warning(hint)
            return {
                "success": False,
                "detail": hint,
                "recipient": message.recipient,
            }

        payload = self._build_payload(message)

        recipient_display = (
            ", ".join(parse_recipients(message.recipient)) or "default"
        )

        if len(targets) == 1:
            result = await self._send_single(targets[0], payload)
            result["recipient"] = recipient_display
            return result

        # 当解析出多个目标 Webhook URL 时，并发发送并汇总结果
        sub_results = list(
            await asyncio.gather(*(self._send_single(url, payload) for url in targets))
        )

        succeeded = sum(1 for r in sub_results if r.get("success"))
        total = len(sub_results)
        all_ok = succeeded == total

        return {
            "success": all_ok,
            "detail": f"Discord 批量发送完成: {succeeded}/{total} 成功",
            "recipient": recipient_display,
            "webhooks_results": sub_results,
        }

    async def close(self) -> None:
        """关闭 httpx 客户端连接池"""
        if self._client and not self._client.is_closed:
            await self._client.aclose()
            logger.info("Discord Webhook httpx 客户端已关闭")


# 兼容别名
DiscordNotifier = DiscordWebhookNotifier

