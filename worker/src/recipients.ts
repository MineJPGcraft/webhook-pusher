/**
 * 多收件人解析与邮件发送模式校验工具
 */

import type { EmailSendMode } from "./types.ts";

const RECIPIENT_SPLIT_RE = /[,;\r\n]+/;
export const VALID_EMAIL_SEND_MODES: readonly EmailSendMode[] = ["separate", "group", "bcc"];

/**
 * 将单个字符串、分隔字符串或字符串数组规范化为去重保序的收件人列表
 */
export function parseRecipients(recipient: string | string[] | undefined | null): string[] {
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
