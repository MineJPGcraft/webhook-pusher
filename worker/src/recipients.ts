/**
 * 多收件人解析、命名邮件收件人解析与邮件发送模式校验工具
 */

import type {
  CloudflareEmailAddress,
  EmailRecipientInput,
  EmailRecipientInputObject,
  EmailSendMode,
  ParsedEmailRecipient,
} from "./types.ts";

const RECIPIENT_SPLIT_RE = /[,;\r\n]+/;
const NAMED_EMAIL_RE = /^(.*?)<([^<>]+)>$/;
export const VALID_EMAIL_SEND_MODES: readonly EmailSendMode[] = ["separate", "group", "bcc"];

/**
 * 将单个字符串、分隔字符串或字符串数组规范化为去重保序的收件人列表（用于 IM 等通用渠道）
 */
export function parseRecipients(recipient: EmailRecipientInput | undefined | null): string[] {
  if (recipient === undefined || recipient === null) {
    return [];
  }

  const rawItems: string[] = [];
  if (typeof recipient === "string") {
    rawItems.push(...recipient.split(RECIPIENT_SPLIT_RE));
  } else if (Array.isArray(recipient)) {
    for (const item of recipient) {
      if (typeof item === "string") {
        rawItems.push(...item.split(RECIPIENT_SPLIT_RE));
      }
    }
  }

  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const cleaned = item.trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

function splitRespectingQuotes(raw: string): string[] {
  const parts: string[] = [];
  let buf = "";
  let inQuotes = false;
  let inAngle = false;
  let escaped = false;

  for (const ch of raw) {
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      buf += ch;
      escaped = true;
      continue;
    }
    if (ch === '"' && !inAngle) {
      inQuotes = !inQuotes;
      buf += ch;
      continue;
    }
    if (ch === "<" && !inQuotes) {
      inAngle = true;
      buf += ch;
      continue;
    }
    if (ch === ">" && !inQuotes) {
      inAngle = false;
      buf += ch;
      continue;
    }
    if (!inQuotes && !inAngle && (ch === "," || ch === ";" || ch === "\r" || ch === "\n")) {
      const chunk = buf.trim();
      if (chunk) {
        parts.push(chunk);
      }
      buf = "";
      continue;
    }
    buf += ch;
  }

  const tail = buf.trim();
  if (tail) {
    parts.push(tail);
  }
  return parts;
}

function unquoteDisplayName(rawName: string): string {
  let cleaned = rawName.trim();
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return cleaned.trim();
}

function parseEmailStringItem(chunk: string): ParsedEmailRecipient | null {
  const cleaned = chunk.trim();
  if (!cleaned) {
    return null;
  }
  const match = cleaned.match(NAMED_EMAIL_RE);
  if (match) {
    const name = unquoteDisplayName(match[1]);
    const email = match[2].trim();
    return email ? { email, name } : null;
  }
  return { email: cleaned, name: "" };
}

function parseEmailObjectItem(item: EmailRecipientInputObject): ParsedEmailRecipient | null {
  const rawAddr =
    typeof item.email === "string" && item.email.trim()
      ? item.email.trim()
      : typeof item.address === "string" && item.address.trim()
        ? item.address.trim()
        : "";
  if (!rawAddr) {
    return null;
  }
  const explicitName = typeof item.name === "string" ? item.name.trim() : "";
  const parsed = parseEmailStringItem(rawAddr);
  if (!parsed) {
    return null;
  }
  return {
    email: parsed.email,
    name: explicitName || parsed.name,
  };
}

/**
 * 解析邮件收件人，支持以下格式及任意混合数组:
 *   - 纯邮箱字符串: "a@example.com"
 *   - RFC 5322 命名字符串: "Alice <a@example.com>" / '"Smith, Alice" <a@example.com>'
 *   - 分隔字符串: "Alice <a@example.com>, b@example.com"
 *   - 结构化对象: { email: "a@example.com", name: "Alice" } 或 { address: ..., name: ... }
 *   - 混合数组: ["b@example.com", "Alice <a@example.com>", { email: "c@example.com", name: "Carol" }]
 */
export function parseEmailRecipients(
  recipient: EmailRecipientInput | undefined | null,
): ParsedEmailRecipient[] {
  if (recipient === undefined || recipient === null) {
    return [];
  }

  const rawItems: ParsedEmailRecipient[] = [];

  const collect = (entry: unknown): void => {
    if (typeof entry === "string") {
      for (const chunk of splitRespectingQuotes(entry)) {
        const parsed = parseEmailStringItem(chunk);
        if (parsed) {
          rawItems.push(parsed);
        }
      }
    } else if (Array.isArray(entry)) {
      for (const sub of entry) {
        collect(sub);
      }
    } else if (entry && typeof entry === "object") {
      const parsed = parseEmailObjectItem(entry as EmailRecipientInputObject);
      if (parsed) {
        rawItems.push(parsed);
      }
    }
  };

  collect(recipient);

  const result: ParsedEmailRecipient[] = [];
  const indexByKey = new Map<string, number>();
  for (const item of rawItems) {
    const key = item.email.toLowerCase();
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, result.length);
      result.push(item);
    } else if (!result[existingIdx].name && item.name) {
      result[existingIdx] = { email: result[existingIdx].email, name: item.name };
    }
  }
  return result;
}

export function formatEmailDisplay(r: ParsedEmailRecipient): string {
  return r.name ? `${r.name} <${r.email}>` : r.email;
}

export function toCloudflareBindingRecipient(
  r: ParsedEmailRecipient,
): string | CloudflareEmailAddress {
  return r.name ? { email: r.email, name: r.name } : r.email;
}

export function toCloudflareRestRecipient(
  r: ParsedEmailRecipient,
): string | { address: string; name: string } {
  return r.name ? { address: r.email, name: r.name } : r.email;
}

/**
 * 规范化邮件发送模式:
 *   - separate (默认): 多次分别发送
 *   - group (或别名 to): 单封群发 (To 包含所有收件人)
 *   - bcc: 单封密送 (收件人互不可见)
 */
export function normalizeEmailSendMode(mode: unknown): EmailSendMode {
  if (mode === undefined || mode === null || mode === "") {
    return "separate";
  }
  if (typeof mode !== "string") {
    throw new Error("字段 send_mode 必须是字符串，可选值: separate, group, bcc");
  }
  const normalized = mode.trim().toLowerCase();
  if (normalized === "" || normalized === "separate") {
    return "separate";
  }
  if (normalized === "group" || normalized === "to") {
    return "group";
  }
  if (normalized === "bcc") {
    return "bcc";
  }
  throw new Error(`不支持的邮件发送模式: '${mode}'，可选值: ${VALID_EMAIL_SEND_MODES.join(", ")}`);
}
