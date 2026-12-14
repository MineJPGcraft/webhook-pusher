"""
Cloudflare Email Service 通知器 — 基于 Cloudflare Email Sending REST API 的异步邮件推送

API 文档: https://developers.cloudflare.com/email-service/api/send-emails/rest-api/
调用方式: POST https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

from .base import (
    BaseNotifier,
    EmailRecipient,
    NotificationMessage,
    normalize_email_send_mode,
    parse_email_recipients,
)

logger = logging.getLogger(__name__)

CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4"


class CloudflareEmailNotifier(BaseNotifier):
    """Cloudflare Email Service REST API 异步邮件推送"""

    def __init__(
        self,
        account_id: str = "",
        api_token: str = "",
        sender: str = "",
        sender_name: str = "",
        api_base: str = CLOUDFLARE_API_BASE,
        timeout: float = 30.0,
    ):
        """
        Args:
            account_id:  Cloudflare Account ID
            api_token:   Cloudflare API Token (需具备 Email Sending 权限)
            sender:      默认发件人地址 (域名需已在 Cloudflare Email Service 验证)
            sender_name: 发件人显示名称
            api_base:    Cloudflare API 基础 URL (可自定义反代地址)
            timeout:     HTTP 请求超时时间 (秒)
        """
        self.account_id = account_id.strip()
        self.api_token = api_token.strip()
        self.sender = sender.strip()
        self.sender_name = sender_name.strip()
        self.api_base = api_base.rstrip("/")
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None

    @property
    def name(self) -> str:
        return "cloudflare_email"

    @classmethod
    def from_config(cls, config: dict[str, Any]) -> "CloudflareEmailNotifier | None":
        """从配置字典创建实例；若 enabled=False 或缺少关键凭据则返回 None"""
        if not config.get("enabled", False):
            return None
        if not config.get("account_id") or not config.get("api_token"):
            logger.warning("Cloudflare Email 已启用但 account_id 或 api_token 为空，跳过注册")
            return None
        return cls(
            account_id=config["account_id"],
            api_token=config["api_token"],
            sender=config.get("sender", ""),
            sender_name=config.get("sender_name", "Webhook Pusher"),
            api_base=config.get("api_base", CLOUDFLARE_API_BASE),
            timeout=config.get("timeout", 30.0),
        )

    def _get_client(self) -> httpx.AsyncClient:
        """懒加载 httpx 异步客户端（复用连接池）"""
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=self.timeout,
                headers={
                    "Authorization": f"Bearer {self.api_token}",
                    "Content-Type": "application/json",
                },
            )
        return self._client

    def _endpoint_url(self) -> str:
        """构建 Cloudflare Email Sending REST API URL"""
        return f"{self.api_base}/accounts/{self.account_id}/email/sending/send"

    def _build_payload(
        self,
        recipients: list[EmailRecipient],
        subject: str,
        body: str,
        send_mode: str = "separate",
    ) -> dict[str, Any]:
        """构建 Cloudflare Email Sending 请求体"""
        sender: str | dict[str, str] = (
            {"address": self.sender, "name": self.sender_name}
            if self.sender_name
            else self.sender
        )
        cf_recipients = [r.to_cloudflare_rest() for r in recipients]
        target_value: str | dict[str, str] | list[str | dict[str, str]] = (
            cf_recipients[0] if len(cf_recipients) == 1 else cf_recipients
        )
        payload: dict[str, Any] = {
            "from": sender,
            "subject": subject or "(无主题)",
            "text": body,
        }
        if send_mode == "bcc":
            payload["bcc"] = target_value
        else:
            payload["to"] = target_value
        return payload

    async def _send_envelope(
        self,
        recipients: list[EmailRecipient],
        subject: str,
        body: str,
        send_mode: str,
    ) -> dict[str, Any]:
        """发送单封 Cloudflare 邮件（可对应单发、群发或密送）"""
        payload = self._build_payload(recipients, subject, body, send_mode=send_mode)
        client = self._get_client()
        display_list = [r.format_display() for r in recipients]
        recipient_display = display_list[0] if len(display_list) == 1 else ", ".join(display_list)
        extra_meta = (
            {"recipients": display_list}
            if (len(recipients) > 1 or send_mode in ("group", "bcc"))
            else {}
        )

        try:
            resp = await client.post(self._endpoint_url(), json=payload)

            try:
                data = resp.json() if resp.content else {}
            except Exception:
                data = {}

            if 200 <= resp.status_code < 300 and data.get("success", False):
                result = data.get("result") or {}
                msg_id = result.get("message_id") or result.get("messageId")
                logger.info(
                    "Cloudflare 邮件发送成功 [%s] -> %s, message_id=%s",
                    send_mode,
                    recipient_display,
                    msg_id,
                )
                return {
                    "success": True,
                    "detail": "邮件发送成功",
                    "recipient": recipient_display,
                    "subject": subject,
                    "send_mode": send_mode,
                    "message_id": msg_id,
                    **extra_meta,
                }

            errors = data.get("errors") or []
            if isinstance(errors, list) and errors:
                first_err = errors[0] if isinstance(errors[0], dict) else {}
                err_code = first_err.get("code", resp.status_code)
                err_msg = "; ".join(
                    e.get("message", str(e)) if isinstance(e, dict) else str(e)
                    for e in errors
                )
            else:
                err_code = resp.status_code
                err_msg = resp.text or f"HTTP {resp.status_code}"

            logger.error(
                "Cloudflare 邮件发送失败 [%s] -> %s, status=%s, code=%s, msg=%s",
                send_mode,
                recipient_display,
                resp.status_code,
                err_code,
                err_msg,
            )
            return {
                "success": False,
                "detail": f"邮件发送失败 [{err_code}]: {err_msg}",
                "recipient": recipient_display,
                "send_mode": send_mode,
                "error_code": err_code,
                **extra_meta,
            }

        except httpx.TimeoutException:
            logger.error("Cloudflare Email API 请求超时 (timeout=%ss)", self.timeout)
            return {
                "success": False,
                "detail": f"Cloudflare Email API 请求超时 ({self.timeout}s)",
                "recipient": recipient_display,
                "send_mode": send_mode,
                **extra_meta,
            }
        except httpx.ConnectError as e:
            logger.error("Cloudflare Email API 连接失败: %s", e)
            return {
                "success": False,
                "detail": f"Cloudflare Email API 连接失败: {e}",
                "recipient": recipient_display,
                "send_mode": send_mode,
                **extra_meta,
            }
        except Exception as e:
            logger.error("Cloudflare 邮件发送异常 -> %s: %s", recipient_display, e, exc_info=True)
            return {
                "success": False,
                "detail": f"邮件发送失败: {e}",
                "recipient": recipient_display,
                "send_mode": send_mode,
                **extra_meta,
            }

    async def send(self, message: NotificationMessage) -> dict[str, Any]:
        """异步发送 Cloudflare 邮件，支持多收件人、命名收件人及 separate / group / bcc 模式"""
        if not self.account_id or not self.api_token:
            return {"success": False, "detail": "Cloudflare Email account_id 或 api_token 未配置"}
        if not self.sender:
            return {"success": False, "detail": "Cloudflare Email 发件人 sender 未配置"}

        recipients = parse_email_recipients(message.recipient)
        if not recipients:
            return {
                "success": False,
                "detail": "收件人邮箱地址不能为空",
            }

        try:
            send_mode = normalize_email_send_mode(message.extra.get("send_mode"))
        except ValueError as e:
            return {"success": False, "detail": str(e)}

        if send_mode in ("group", "bcc") or len(recipients) == 1:
            return await self._send_envelope(recipients, message.subject, message.body, send_mode)

        sub_results = await asyncio.gather(
            *(
                self._send_envelope([r], message.subject, message.body, "separate")
                for r in recipients
            )
        )
        succeeded = sum(1 for r in sub_results if r.get("success"))
        total = len(sub_results)
        return {
            "success": succeeded == total,
            "detail": f"邮件批量发送完成: {succeeded}/{total} 成功",
            "send_mode": "separate",
            "results": list(sub_results),
        }

    async def close(self) -> None:
        """关闭 httpx 客户端连接池"""
        if self._client and not self._client.is_closed:
            await self._client.aclose()
            logger.info("Cloudflare Email httpx 客户端已关闭")
