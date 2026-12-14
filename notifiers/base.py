"""
Notifier 抽象基类
所有推送渠道（邮件、Telegram、Discord 等）均继承此类，
实现 send 方法即可被注册到推送调度器中。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from email.utils import formataddr
import re
from typing import Any

_RECIPIENT_SPLIT_RE = re.compile(r"[,;\r\n]+")
_NAMED_EMAIL_RE = re.compile(r"^(.*?)<([^<>]+)>$")

VALID_EMAIL_SEND_MODES = ("separate", "group", "bcc")


@dataclass(frozen=True)
class EmailRecipient:
    """标准化邮件收件人（支持纯邮箱或带显示名称的命名收件人）"""

    email: str
    name: str = ""

    def format_display(self) -> str:
        """用于日志与响应展示的友好格式"""
        return f"{self.name} <{self.email}>" if self.name else self.email

    def format_rfc5322(self) -> str:
        """用于 SMTP 邮件头（自动处理引号与非 ASCII 字符）"""
        return formataddr((self.name, self.email)) if self.name else self.email

    def to_cloudflare_rest(self) -> str | dict[str, str]:
        """转换为 Cloudflare Email Sending REST API 收件人格式"""
        return {"address": self.email, "name": self.name} if self.name else self.email


def _split_respecting_quotes(raw: str) -> list[str]:
    """按逗号、分号或换行分割，但忽略双引号或尖括号内部字符"""
    parts: list[str] = []
    buf: list[str] = []
    in_quotes = False
    in_angle = False
    escaped = False

    for ch in raw:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if ch == "\\" and in_quotes:
            buf.append(ch)
            escaped = True
            continue
        if ch == '"' and not in_angle:
            in_quotes = not in_quotes
            buf.append(ch)
            continue
        if ch == "<" and not in_quotes:
            in_angle = True
            buf.append(ch)
            continue
        if ch == ">" and not in_quotes:
            in_angle = False
            buf.append(ch)
            continue
        if not in_quotes and not in_angle and ch in (",", ";", "\r", "\n"):
            chunk = "".join(buf).strip()
            if chunk:
                parts.append(chunk)
            buf.clear()
            continue
        buf.append(ch)

    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _unquote_display_name(raw_name: str) -> str:
    cleaned = raw_name.strip()
    if len(cleaned) >= 2 and cleaned[0] == '"' and cleaned[-1] == '"':
        cleaned = cleaned[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    return cleaned.strip()


def _parse_email_string_item(chunk: str) -> EmailRecipient | None:
    cleaned = chunk.strip()
    if not cleaned:
        return None
    match = _NAMED_EMAIL_RE.match(cleaned)
    if match:
        name = _unquote_display_name(match.group(1))
        addr = match.group(2).strip()
        return EmailRecipient(email=addr, name=name) if addr else None
    return EmailRecipient(email=cleaned, name="")


def _extract_email_from_mapping(item: dict[str, Any]) -> EmailRecipient | None:
    raw_addr = item.get("email") or item.get("address") or ""
    raw_name = item.get("name") or ""
    addr = raw_addr.strip() if isinstance(raw_addr, str) else ""
    name = raw_name.strip() if isinstance(raw_name, str) else ""
    if not addr:
        return None
    # 若对象中 email 字段本身写成 "Name <addr>"，也能兼容提取
    parsed = _parse_email_string_item(addr)
    if parsed is None:
        return None
    return EmailRecipient(email=parsed.email, name=name or parsed.name)


def parse_email_recipients(recipient: Any) -> list[EmailRecipient]:
    """
    解析邮件收件人，支持以下格式及其任意混合数组:
        - 纯邮箱字符串: "a@example.com"
        - RFC 5322 命名字符串: "Alice <a@example.com>" / '"Smith, Alice" <a@example.com>'
        - 多地址分隔字符串: "Alice <a@example.com>, b@example.com"
        - 结构化对象: {"email": "a@example.com", "name": "Alice"} 或 {"address": ..., "name": ...}
        - 混合数组: ["b@example.com", "Alice <a@example.com>", {"email": "c@example.com", "name": "Carol"}]
    """
    if recipient is None:
        return []

    raw_items: list[EmailRecipient] = []

    def _collect(entry: Any) -> None:
        if isinstance(entry, EmailRecipient):
            if entry.email.strip():
                raw_items.append(EmailRecipient(email=entry.email.strip(), name=entry.name.strip()))
        elif isinstance(entry, str):
            for chunk in _split_respecting_quotes(entry):
                parsed = _parse_email_string_item(chunk)
                if parsed:
                    raw_items.append(parsed)
        elif isinstance(entry, dict):
            parsed = _extract_email_from_mapping(entry)
            if parsed:
                raw_items.append(parsed)
        elif isinstance(entry, list):
            for sub in entry:
                _collect(sub)

    _collect(recipient)

    result: list[EmailRecipient] = []
    index_by_key: dict[str, int] = {}
    for item in raw_items:
        key = item.email.lower()
        if key not in index_by_key:
            index_by_key[key] = len(result)
            result.append(item)
        elif not result[index_by_key[key]].name and item.name:
            existing = result[index_by_key[key]]
            result[index_by_key[key]] = EmailRecipient(email=existing.email, name=item.name)
    return result


def parse_recipients(recipient: str | list[str] | Any | None) -> list[str]:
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
    elif isinstance(recipient, list):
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

    recipient: Any                        # 收件人/目标 (支持单个/多个字符串，邮件渠道还支持命名收件人对象或混合列表)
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
