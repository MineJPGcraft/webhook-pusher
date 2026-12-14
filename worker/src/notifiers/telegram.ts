/**
 * Telegram 通知器 — 基于 Telegram Bot API 的异步消息推送
 *
 * API 文档: https://core.telegram.org/bots/api#sendmessage
 */

import { type Env, parseBool, parseNumber } from "../env.ts";
import { parseRecipients } from "../recipients.ts";
import type { BaseNotifier, NotificationMessage, NotificationResult } from "../types.ts";
import { fetchWithTimeout, RequestTimeoutError } from "./http.ts";

export const TELEGRAM_MSG_LIMIT = 4096;
export const TELEGRAM_API_BASE = "https://api.telegram.org";

export interface TelegramNotifierOptions {
  botToken: string;
  parseMode?: string;
  apiBase?: string;
  timeout?: number;
  fetchFn?: typeof fetch;
}

export class TelegramNotifier implements BaseNotifier {
  readonly name = "telegram";

  private readonly botToken: string;
  private readonly parseMode: string | null;
  private readonly apiBase: string;
  private readonly timeout: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: TelegramNotifierOptions) {
    this.botToken = options.botToken.trim();
    const rawMode = (options.parseMode ?? "HTML").trim();
    this.parseMode = rawMode || null;
    this.apiBase = (options.apiBase ?? TELEGRAM_API_BASE).replace(/\/+$/, "");
    this.timeout = options.timeout ?? 30;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  static fromEnv(env: Env, fetchFn?: typeof fetch): TelegramNotifier | null {
    if (!parseBool(env.TELEGRAM_ENABLED, false)) {
      return null;
    }
    if (!env.TELEGRAM_BOT_TOKEN?.trim()) {
      console.warn("Telegram 已启用但 TELEGRAM_BOT_TOKEN 为空，跳过注册");
      return null;
    }
    return new TelegramNotifier({
      botToken: env.TELEGRAM_BOT_TOKEN,
      parseMode: env.TELEGRAM_PARSE_MODE ?? "HTML",
      apiBase: env.TELEGRAM_API_BASE ?? TELEGRAM_API_BASE,
      timeout: parseNumber(env.TELEGRAM_TIMEOUT, 30),
      fetchFn,
    });
  }

  private buildText(message: NotificationMessage): string {
    if (message.subject) {
      if (this.parseMode === "HTML") {
        return `<b>${message.subject}</b>\n\n${message.body}`;
      }
      if (this.parseMode === "MarkdownV2") {
        return `*${message.subject}*\n\n${message.body}`;
      }
      return `【${message.subject}】\n${message.body}`;
    }
    return message.body;
  }

  buildPayload(chatId: string, message: NotificationMessage): Record<string, unknown> {
    let text = this.buildText(message);
    if (text.length > TELEGRAM_MSG_LIMIT) {
      console.warn(`消息长度 ${text.length} 超过 Telegram 限制 ${TELEGRAM_MSG_LIMIT}，将截断`);
      text = text.slice(0, TELEGRAM_MSG_LIMIT);
    }

    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
    };
    if (this.parseMode) {
      payload.parse_mode = this.parseMode;
    }

    const extra = message.extra ?? {};
    if (extra.disable_notification !== undefined) {
      payload.disable_notification = Boolean(extra.disable_notification);
    }
    if (extra.disable_web_page_preview !== undefined) {
      payload.disable_web_page_preview = Boolean(extra.disable_web_page_preview);
    }

    return payload;
  }

  private async sendSingle(chatId: string, message: NotificationMessage): Promise<NotificationResult> {
    const payload = this.buildPayload(chatId, message);
    const url = `${this.apiBase}/bot${this.botToken}/sendMessage`;

    try {
      const resp = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        this.timeout,
        this.fetchFn,
      );

      const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (resp.status === 200 && data.ok === true) {
        const result = (data.result ?? {}) as Record<string, unknown>;
        return {
          success: true,
          detail: "Telegram 消息发送成功",
          recipient: chatId,
          message_id: result.message_id !== undefined ? String(result.message_id) : null,
          chat_info: (result.chat ?? {}) as Record<string, unknown>,
        };
      }

      const errorDesc = String(data.description ?? "未知错误");
      const errorCode = (data.error_code ?? resp.status) as number | string;
      return {
        success: false,
        detail: `Telegram 发送失败 [${errorCode}]: ${errorDesc}`,
        recipient: chatId,
        error_code: errorCode,
      };
    } catch (err) {
      if (err instanceof RequestTimeoutError) {
        return {
          success: false,
          detail: `Telegram API 请求超时 (${this.timeout}s)`,
          recipient: chatId,
        };
      }
      return {
        success: false,
        detail: `Telegram 发送异常: ${err instanceof Error ? err.message : String(err)}`,
        recipient: chatId,
      };
    }
  }

  async send(message: NotificationMessage): Promise<NotificationResult> {
    if (!this.botToken) {
      return { success: false, detail: "Telegram bot_token 未配置" };
    }

    const recipients = parseRecipients(message.recipient);
    if (recipients.length === 0) {
      return { success: false, detail: "Telegram chat_id 不能为空" };
    }

    if (recipients.length === 1) {
      return this.sendSingle(recipients[0], message);
    }

    const subResults = await Promise.all(
      recipients.map((chatId) => this.sendSingle(chatId, message)),
    );
    const succeeded = subResults.filter((r) => r.success).length;
    return {
      success: succeeded === subResults.length,
      detail: `Telegram 批量发送完成: ${succeeded}/${subResults.length} 成功`,
      results: subResults,
    };
  }
}
