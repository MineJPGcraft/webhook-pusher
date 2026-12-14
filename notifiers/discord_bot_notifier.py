"""
Discord Bot 通知器 — 基于 Discord REST API (Bot Token) 的异步消息推送

API 文档:
- 发送频道消息: https://discord.com/developers/docs/resources/message#create-message
  POST https://discord.com/api/v10/channels/{channel.id}/messages
- 创建私信频道: https://discord.com/developers/docs/resources/user#create-dm
  POST https://discord.com/api/v10/users/@me/channels
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

from .base import BaseNotifier, NotificationMessage, parse_recipients
from .discord_notifier import (
    DEFAULT_EMBED_COLOR,
    DISCORD_CONTENT_LIMIT,
    DISCORD_EMBED_DESC_LIMIT,
    DISCORD_EMBED_TITLE_LIMIT,
    _parse_color,
)

logger = logging.getLogger(__name__)

DISCORD_API_BASE = "https://discord.com/api/v10"


class DiscordBotNotifier(BaseNotifier):
    """Discord Bot (App 机器人) 推送通知器，支持服务器频道消息与用户私信 (DM)"""

    def __init__(
        self,
        bot_token: str = "",
        use_embed: bool = False,
        embed_color: int | str = DEFAULT_EMBED_COLOR,
        api_base: str = DISCORD_API_BASE,
        timeout: float = 30.0,
    ):
        """
        Args:
            bot_token:   Discord Bot Token (从 Discord Developer Portal 获取)
            use_embed:   是否默认以 Embed 卡片形式发送
            embed_color: Embed 卡片侧边栏颜色 (十进制整数或十六进制字符串如 "#5865F2")
            api_base:    Discord API 基础 URL (可自定义反代地址)
            timeout:     HTTP 请求超时时间 (秒)
        """
        self.bot_token = bot_token.strip()
        self.use_embed = use_embed
        self.embed_color = _parse_color(embed_color)
        self.api_base = api_base.rstrip("/")
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None
        # 缓存 user_id -> dm_channel_id 映射，避免重复创建私信频道
        self._dm_channel_cache: dict[str, str] = {}

    @property
    def name(self) -> str:
        return "discord_bot"

    @classmethod
    def from_config(cls, config: dict[str, Any]) -> "DiscordBotNotifier | None":
        """从配置字典创建实例；若 enabled=False 或缺少 bot_token 则返回 None"""
        if not config.get("enabled", False):
            return None
        if not config.get("bot_token"):
            logger.warning("Discord Bot 已启用但 bot_token 为空，跳过注册")
            return None
        return cls(
            bot_token=config["bot_token"],
            use_embed=config.get("use_embed", False),
            embed_color=config.get("embed_color", DEFAULT_EMBED_COLOR),
            api_base=config.get("api_base", DISCORD_API_BASE),
            timeout=config.get("timeout", 30.0),
        )

    # 内部方法

    def _get_client(self) -> httpx.AsyncClient:
        """懒加载 httpx 异步客户端（复用连接池）"""
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=self.timeout,
                headers={
                    "Authorization": f"Bot {self.bot_token}",
                    "User-Agent": "WebhookPusher (https://github.com/MineJPGcraft/webhook-pusher, 1.0)",
                },
            )
        return self._client

    @staticmethod
    def _parse_recipient(recipient: str, extra_target_type: str = "") -> tuple[str, str]:
        """
        解析 recipient 与目标类型。

        支持格式:
            - "user:123456789" / "dm:123456789" / "@123456789" -> ("user", "123456789")
            - "channel:123456789" -> ("channel", "123456789")
            - "123456789" + target_type="user"/"dm" -> ("user", "123456789")
            - "123456789" (默认) -> ("channel", "123456789")
        """
        raw = (recipient or "").strip()
        lower = raw.lower()

        if lower.startswith("user:"):
            return "user", raw[5:].strip()
        if lower.startswith("dm:"):
            return "user", raw[3:].strip()
        if raw.startswith("@"):
            return "user", raw[1:].strip()
        if lower.startswith("channel:"):
            return "channel", raw[8:].strip()

        t_type = (extra_target_type or "channel").strip().lower()
        if t_type in ("user", "dm", "private"):
            return "user", raw
        return "channel", raw

    def _build_text(self, message: NotificationMessage) -> str:
        """将 subject + body 组合为 Discord Markdown 消息文本"""
        if message.subject:
            return f"**{message.subject}**\n\n{message.body}"
        return message.body

    def _build_payload(self, message: NotificationMessage) -> dict[str, Any]:
        """构建 Discord 创建消息请求体"""
        extra = message.extra
        use_embed = (
            extra["use_embed"]
            if extra.get("use_embed") is not None
            else self.use_embed
        )
        tts = bool(extra.get("tts", False))

        payload: dict[str, Any] = {}
        if tts:
            payload["tts"] = True

        if use_embed:
            desc = message.body
            if len(desc) > DISCORD_EMBED_DESC_LIMIT:
                logger.warning(
                    "Discord Bot Embed 正文长度 %d 超过限制 %d，将自动截断",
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
                        "Discord Bot Embed 标题长度 %d 超过限制 %d，将自动截断",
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

    async def _get_or_create_dm_channel(self, user_id: str) -> tuple[str | None, str]:
        """
        通过 user_id 获取或创建私信频道 ID。
        返回: (dm_channel_id, error_detail)
        """
        if user_id in self._dm_channel_cache:
            return self._dm_channel_cache[user_id], ""

        client = self._get_client()
        url = f"{self.api_base}/users/@me/channels"
        resp = await client.post(url, json={"recipient_id": user_id})

        if resp.status_code == 200:
            data = resp.json()
            dm_channel_id = data.get("id")
            if dm_channel_id:
                self._dm_channel_cache[user_id] = dm_channel_id
                return dm_channel_id, ""
            return None, "Discord API 未返回私信频道 ID"

        try:
            err_data = resp.json()
            err_msg = err_data.get("message", resp.text)
            err_code = err_data.get("code", resp.status_code)
        except Exception:
            err_msg = resp.text or f"HTTP {resp.status_code}"
            err_code = resp.status_code

        return None, f"创建 Discord 私信频道失败 [{err_code}]: {err_msg}"

    async def _send_single(
        self,
        recipient: str,
        payload: dict[str, Any],
        extra_target_type: str,
    ) -> dict[str, Any]:
        """向单个 Discord 频道或用户发送消息"""
        target_type, target_id = self._parse_recipient(recipient, extra_target_type)
        if not target_id:
            return {
                "success": False,
                "detail": "recipient 不能为空，请传入 Discord channel_id 或 user:<user_id>",
                "recipient": recipient,
            }

        client = self._get_client()

        try:
            if target_type == "user":
                channel_id, err_detail = await self._get_or_create_dm_channel(target_id)
                if not channel_id:
                    logger.error(
                        "Discord Bot 创建私信失败 -> user_id=%s, detail=%s",
                        target_id, err_detail,
                    )
                    return {
                        "success": False,
                        "detail": err_detail,
                        "recipient": recipient,
                        "target_type": "user",
                    }
            else:
                channel_id = target_id

            url = f"{self.api_base}/channels/{channel_id}/messages"
            resp = await client.post(url, json=payload)

            if resp.status_code in (200, 201):
                data = resp.json()
                msg_id = data.get("id")
                logger.info(
                    "Discord Bot 消息发送成功 -> target_type=%s, target_id=%s, channel_id=%s, message_id=%s",
                    target_type, target_id, channel_id, msg_id,
                )
                return {
                    "success": True,
                    "detail": "Discord Bot 消息发送成功",
                    "recipient": recipient,
                    "target_type": target_type,
                    "channel_id": channel_id,
                    "message_id": msg_id,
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
                    "Discord Bot 消息发送失败 -> recipient=%s, status=%s, code=%s, msg=%s",
                    recipient, resp.status_code, err_code, err_msg,
                )
                return {
                    "success": False,
                    "detail": f"Discord Bot 发送失败 [{err_code}]: {err_msg}",
                    "recipient": recipient,
                    "target_type": target_type,
                    "error_code": err_code,
                }

        except httpx.TimeoutException:
            logger.error("Discord Bot API 请求超时 (timeout=%ss)", self.timeout)
            return {
                "success": False,
                "detail": f"Discord Bot API 请求超时 ({self.timeout}s)",
                "recipient": recipient,
            }
        except httpx.ConnectError as e:
            logger.error("Discord Bot API 连接失败: %s", e)
            return {
                "success": False,
                "detail": f"Discord Bot API 连接失败: {e}",
                "recipient": recipient,
            }
        except Exception as e:
            logger.error("Discord Bot 消息发送异常: %s", e, exc_info=True)
            return {
                "success": False,
                "detail": f"Discord Bot 发送异常: {e}",
                "recipient": recipient,
            }

    # 核心发送实现

    async def send(self, message: NotificationMessage) -> dict[str, Any]:
        """异步发送 Discord Bot 消息（支持多个频道或用户私信）"""
        if not self.bot_token:
            return {"success": False, "detail": "Discord Bot bot_token 未配置"}

        recipients = parse_recipients(message.recipient)
        if not recipients:
            return {
                "success": False,
                "detail": "recipient 不能为空，请传入 Discord channel_id 或 user:<user_id>",
                "recipient": message.recipient,
            }

        payload = self._build_payload(message)
        extra_target_type = message.extra.get("target_type", "")

        if len(recipients) == 1:
            return await self._send_single(recipients[0], payload, extra_target_type)

        sub_results = await asyncio.gather(
            *(self._send_single(target, payload, extra_target_type) for target in recipients)
        )
        succeeded = sum(1 for r in sub_results if r.get("success"))
        total = len(sub_results)
        return {
            "success": succeeded == total,
            "detail": f"Discord Bot 批量发送完成: {succeeded}/{total} 成功",
            "results": list(sub_results),
        }

    async def close(self) -> None:
        """关闭 httpx 客户端连接池"""
        if self._client and not self._client.is_closed:
            await self._client.aclose()
            logger.info("Discord Bot httpx 客户端已关闭")

