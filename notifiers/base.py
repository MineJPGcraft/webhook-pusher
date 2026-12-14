"""
Notifier 抽象基类
所有推送渠道（邮件、Telegram、Discord 等）均继承此类，
实现 send 方法即可被注册到推送调度器中。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
import re
from typing import Any

_RECIPIENT_SPLIT_RE = re.compile(r"[,;\r\n]+")

VALID_EMAIL_SEND_MODES = ("separate", "group", "bcc")


def parse_recipients(recipient: str | list[str] | None) -> list[str]:
    """
    将单个或多个收件人输入规范化为去重保序的列表。

    支持:
        - 单个字符串: "a@example.com"
        - 分隔字符串: "a@example.com, b@example.com" / "a@example.com;b@example.com" / 换行分隔
        - 字符串列表: ["a@example.com", "b@example.com"]
    """
    if recipient is None:
        return []

    raw_items: list[str] = []
    if isinstance(recipient, str):
        raw_items.extend(_RECIPIENT_SPLIT_RE.split(recipient))
    else:
        for item in recipient:
            if isinstance(item, str):
                raw_items.extend(_RECIPIENT_SPLIT_RE.split(item))

    result: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        cleaned = item.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return result


def normalize_email_send_mode(mode: str | None) -> str:
    """规范化邮件发送模式: separate (多次分别发送) / group (群发) / bcc (密送)"""
    normalized = (mode or "separate").strip().lower()
    if normalized == "to":
        return "group"
    if normalized not in VALID_EMAIL_SEND_MODES:
        raise ValueError(
            f"不支持的邮件发送模式: '{mode}'，可选值: {', '.join(VALID_EMAIL_SEND_MODES)}"
        )
    return normalized


@dataclass
class NotificationMessage:
    """统一的推送消息模型"""

    recipient: str | list[str]            # 收件人/目标 (支持单个或多个邮箱、chat_id、webhook URL 等)
    subject: str = ""                     # 标题 (邮件主题、消息标题等)
    body: str = ""                        # 正文内容
    extra: dict[str, Any] = field(default_factory=dict)  # 渠道特有参数


class BaseNotifier(ABC):
    """
    推送通知器抽象基类。

    子类需实现:
        - name: 渠道名称 (如 "email", "telegram", "discord")
        - send(): 异步发送方法
    """

    @property
    @abstractmethod
    def name(self) -> str:
        """渠道唯一标识，如 'email', 'telegram', 'discord'"""
        ...

    @abstractmethod
    async def send(self, message: NotificationMessage) -> dict[str, Any]:
        """
        异步发送推送消息。

        Args:
            message: 统一消息模型

        Returns:
            包含发送结果的字典，至少包含:
            {
                "success": bool,
                "detail": str,
                ...
            }
        """
        ...

    async def close(self) -> None:
        """清理资源（如关闭连接），子类按需实现"""
        pass
