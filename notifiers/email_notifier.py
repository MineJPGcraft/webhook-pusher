"""
邮件通知器 — 基于 aiosmtplib 的异步 SMTP 发送
"""

from __future__ import annotations

import asyncio
import logging
from email.message import EmailMessage
from typing import Any

import aiosmtplib

from .base import (
    BaseNotifier,
    EmailRecipient,
    NotificationMessage,
    normalize_email_send_mode,
    parse_email_recipients,
)

logger = logging.getLogger(__name__)


class EmailNotifier(BaseNotifier):
    """SMTP 异步邮件推送"""

    def __init__(
        self,
        smtp_host: str,
        smtp_port: int = 465,
        use_ssl: bool = True,
        use_starttls: bool = False,
        username: str = "",
        password: str = "",
        sender: str = "",
        sender_name: str = "",
    ):
        self.smtp_host = smtp_host
        self.smtp_port = smtp_port
        self.use_ssl = use_ssl
        self.use_starttls = use_starttls
        self.username = username
        self.password = password
        self.sender = sender
        self.sender_name = sender_name

    @property
    def name(self) -> str:
        return "email"

    @classmethod
    def from_config(cls, config: dict[str, Any]) -> "EmailNotifier | None":
        """从配置字典创建实例；若 enabled=False 则返回 None"""
        if not config.get("enabled", False):
            return None
        return cls(
            smtp_host=config["smtp_host"],
            smtp_port=config.get("smtp_port", 465),
            use_ssl=config.get("use_ssl", True),
            use_starttls=config.get("use_starttls", False),
            username=config.get("username", ""),
            password=config.get("password", ""),
            sender=config.get("sender", ""),
            sender_name=config.get("sender_name", "Webhook Pusher"),
        )

    def _build_message(
        self,
        recipients: list[EmailRecipient],
        subject: str,
        body: str,
        send_mode: str = "separate",
    ) -> EmailMessage:
        """构建邮件消息对象"""
        email = EmailMessage()
        email["From"] = (
            EmailRecipient(email=self.sender, name=self.sender_name).format_rfc5322()
            if self.sender_name
            else self.sender
        )
        if send_mode == "bcc":
            # 密送模式不在邮件头中暴露收件人，实际投递列表通过 SMTP 信封 recipients 传递
            email["To"] = "undisclosed-recipients:;"
        else:
            email["To"] = ", ".join(r.format_rfc5322() for r in recipients)
        email["Subject"] = subject or "(无主题)"
        email.set_content(body)
        return email

    async def _send_envelope(
        self,
        recipients: list[EmailRecipient],
        subject: str,
        body: str,
        send_mode: str,
    ) -> dict[str, Any]:
        """发送单封 SMTP 邮件（可对应单个收件人、群发或密送）"""
        email_msg = self._build_message(recipients, subject, body, send_mode=send_mode)
        display_list = [r.format_display() for r in recipients]
        recipient_display = display_list[0] if len(display_list) == 1 else ", ".join(display_list)
        envelope_addresses = [r.email for r in recipients]

        try:
            await aiosmtplib.send(
                email_msg,
                recipients=envelope_addresses,
                hostname=self.smtp_host,
                port=self.smtp_port,
                username=self.username,
                password=self.password,
                use_tls=self.use_ssl,
                start_tls=self.use_starttls,
            )
            logger.info("邮件发送成功 [%s] -> %s", send_mode, recipient_display)
            result: dict[str, Any] = {
                "success": True,
                "detail": "邮件发送成功",
                "recipient": recipient_display,
                "subject": subject,
                "send_mode": send_mode,
            }
            if len(recipients) > 1 or send_mode in ("group", "bcc"):
                result["recipients"] = display_list
            return result
        except Exception as e:
            logger.error("邮件发送失败 [%s] -> %s: %s", send_mode, recipient_display, e)
            result = {
                "success": False,
                "detail": f"邮件发送失败: {e}",
                "recipient": recipient_display,
                "send_mode": send_mode,
            }
            if len(recipients) > 1 or send_mode in ("group", "bcc"):
                result["recipients"] = display_list
            return result

    async def send(self, message: NotificationMessage) -> dict[str, Any]:
        """异步发送邮件，支持多收件人、命名收件人及 separate / group / bcc 发送模式"""
        if not self.smtp_host:
            return {"success": False, "detail": "SMTP 主机未配置"}

        recipients = parse_email_recipients(message.recipient)
        if not recipients:
            return {"success": False, "detail": "收件人邮箱地址不能为空"}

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
