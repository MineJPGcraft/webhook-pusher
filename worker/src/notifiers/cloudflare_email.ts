/**
 * Cloudflare Email Service 通知器
 *
 * 优先调用 Worker 原生绑定的 `env.EMAIL.send()` (send_email binding)；
 * 若未绑定 `EMAIL` 或显式指定 `CLOUDFLARE_EMAIL_MODE=rest`，则回退至 Cloudflare Email Sending REST API。
 *
 * Workers API 文档: https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 * REST API 文档:    https://developers.cloudflare.com/email-service/api/send-emails/rest-api/
 */

import { type Env, parseBool, parseNumber } from "../env.ts";
import {
  formatEmailDisplay,
  normalizeEmailSendMode,
  parseEmailRecipients,
  toCloudflareBindingRecipient,
  toCloudflareRestRecipient,
} from "../recipients.ts";
import type {
  BaseNotifier,
  CloudflareEmailAddress,
  CloudflareEmailMessageBuilder,
  EmailSendMode,
  NotificationMessage,
  NotificationResult,
  ParsedEmailRecipient,
  SendEmailBinding,
} from "../types.ts";
import { fetchWithTimeout, RequestTimeoutError } from "./http.ts";

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

export interface CloudflareEmailNotifierOptions {
  binding?: SendEmailBinding;
  sender: string;
  senderName?: string;
  mode?: "binding" | "rest";
  accountId?: string;
  apiToken?: string;
  apiBase?: string;
  timeout?: number;
  fetchFn?: typeof fetch;
}

export class CloudflareEmailNotifier implements BaseNotifier {
  readonly name = "cloudflare_email";

  private readonly binding?: SendEmailBinding;
  private readonly sender: string;
  private readonly senderName: string;
  private readonly mode: "binding" | "rest";
  private readonly accountId: string;
  private readonly apiToken: string;
  private readonly apiBase: string;
  private readonly timeout: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: CloudflareEmailNotifierOptions) {
    this.binding = options.binding;
    this.sender = (options.sender ?? "").trim();
    this.senderName = (options.senderName ?? "").trim();
    this.accountId = (options.accountId ?? "").trim();
    this.apiToken = (options.apiToken ?? "").trim();
    this.apiBase = (options.apiBase ?? CLOUDFLARE_API_BASE).replace(/\/+$/, "");
    this.timeout = options.timeout ?? 30;
    this.fetchFn = options.fetchFn ?? fetch;
    this.mode =
      options.mode ?? (this.binding ? "binding" : "rest");
  }

  static fromEnv(env: Env, fetchFn?: typeof fetch): CloudflareEmailNotifier | null {
    const hasBinding = Boolean(env.EMAIL && typeof env.EMAIL.send === "function");
    const hasRestCreds = Boolean(
      env.CLOUDFLARE_EMAIL_ACCOUNT_ID?.trim() && env.CLOUDFLARE_EMAIL_API_TOKEN?.trim(),
    );

    const rawMode = (env.CLOUDFLARE_EMAIL_MODE ?? "").trim().toLowerCase();
    const mode: "binding" | "rest" =
      rawMode === "rest" ? "rest" : hasBinding ? "binding" : "rest";

    const defaultEnabled = hasBinding && Boolean(env.CLOUDFLARE_EMAIL_SENDER?.trim());
    const enabled = parseBool(env.CLOUDFLARE_EMAIL_ENABLED, defaultEnabled);
    if (!enabled) {
      return null;
    }

    if (mode === "binding" && !hasBinding) {
      if (!hasRestCreds) {
        console.warn("Cloudflare Email 已启用但未绑定 EMAIL 且缺少 REST API 凭据，跳过注册");
        return null;
      }
    }
    if (mode === "rest" && !hasRestCreds) {
      console.warn("Cloudflare Email (REST 模式) 缺少 account_id 或 api_token，跳过注册");
      return null;
    }

    return new CloudflareEmailNotifier({
      binding: hasBinding ? env.EMAIL : undefined,
      sender: env.CLOUDFLARE_EMAIL_SENDER ?? "",
      senderName: env.CLOUDFLARE_EMAIL_SENDER_NAME ?? "Webhook Pusher",
      mode: mode === "binding" && hasBinding ? "binding" : "rest",
      accountId: env.CLOUDFLARE_EMAIL_ACCOUNT_ID ?? "",
      apiToken: env.CLOUDFLARE_EMAIL_API_TOKEN ?? "",
      apiBase: env.CLOUDFLARE_EMAIL_API_BASE ?? CLOUDFLARE_API_BASE,
      timeout: parseNumber(env.CLOUDFLARE_EMAIL_TIMEOUT, 30),
      fetchFn,
    });
  }

  private async sendViaBinding(
    recipients: ParsedEmailRecipient[],
    subject: string,
    body: string,
    sendMode: EmailSendMode,
  ): Promise<NotificationResult> {
    const displayList = recipients.map(formatEmailDisplay);
    const recipientDisplay = displayList.length === 1 ? displayList[0] : displayList.join(", ");
    const includeRecipientsList = recipients.length > 1 || sendMode === "group" || sendMode === "bcc";

    if (!this.binding) {
      return {
        success: false,
        detail: "Cloudflare Worker 未配置 EMAIL (send_email) 绑定",
        recipient: recipientDisplay,
        send_mode: sendMode,
      };
    }

    const from: string | CloudflareEmailAddress = this.senderName
      ? { email: this.sender, name: this.senderName }
      : this.sender;

    const cfTargets = recipients.map(toCloudflareBindingRecipient);
    const targetValue = cfTargets.length === 1 ? cfTargets[0] : cfTargets;
    const emailPayload: CloudflareEmailMessageBuilder = {
      from,
      subject: subject || "(无主题)",
      text: body,
      ...(sendMode === "bcc" ? { bcc: targetValue } : { to: targetValue }),
    };

    try {
      const result = await this.binding.send(emailPayload);

      const msgId =
        result && typeof result === "object"
          ? result.messageId ?? result.message_id ?? null
          : null;

      return {
        success: true,
        detail: "邮件发送成功",
        recipient: recipientDisplay,
        subject,
        send_mode: sendMode,
        message_id: msgId,
        ...(includeRecipientsList ? { recipients: displayList } : {}),
      };
    } catch (err) {
      const errorObj = err as { message?: string; code?: string | number };
      const errMsg = errorObj?.message || String(err);
      const errCode = errorObj?.code;
      return {
        success: false,
        detail: errCode !== undefined ? `邮件发送失败 [${errCode}]: ${errMsg}` : `邮件发送失败: ${errMsg}`,
        recipient: recipientDisplay,
        send_mode: sendMode,
        ...(errCode !== undefined ? { error_code: errCode } : {}),
        ...(includeRecipientsList ? { recipients: displayList } : {}),
      };
    }
  }

  private async sendViaRest(
    recipients: ParsedEmailRecipient[],
    subject: string,
    body: string,
    sendMode: EmailSendMode,
  ): Promise<NotificationResult> {
    const displayList = recipients.map(formatEmailDisplay);
    const recipientDisplay = displayList.length === 1 ? displayList[0] : displayList.join(", ");
    const includeRecipientsList = recipients.length > 1 || sendMode === "group" || sendMode === "bcc";

    if (!this.accountId || !this.apiToken) {
      return {
        success: false,
        detail: "Cloudflare Email account_id 或 api_token 未配置",
        recipient: recipientDisplay,
        send_mode: sendMode,
      };
    }

    const from = this.senderName
      ? { address: this.sender, name: this.senderName }
      : this.sender;

    const cfTargets = recipients.map(toCloudflareRestRecipient);
    const targetValue = cfTargets.length === 1 ? cfTargets[0] : cfTargets;
    const payload: Record<string, unknown> = {
      from,
      subject: subject || "(无主题)",
      text: body,
      ...(sendMode === "bcc" ? { bcc: targetValue } : { to: targetValue }),
    };

    const url = `${this.apiBase}/accounts/${this.accountId}/email/sending/send`;

    try {
      const resp = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        },
        this.timeout,
        this.fetchFn,
      );

      let data: Record<string, unknown> = {};
      const rawText = await resp.text();
      if (rawText) {
        try {
          data = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          data = {};
        }
      }

      if (resp.status >= 200 && resp.status < 300 && data.success === true) {
        const resultObj = (data.result ?? {}) as Record<string, unknown>;
        const msgId = (resultObj.message_id ?? resultObj.messageId ?? null) as string | null;
        return {
          success: true,
          detail: "邮件发送成功",
          recipient: recipientDisplay,
          subject,
          send_mode: sendMode,
          message_id: msgId,
          ...(includeRecipientsList ? { recipients: displayList } : {}),
        };
      }

      const errors = Array.isArray(data.errors) ? data.errors : [];
      let errCode: number | string = resp.status;
      let errMsg = rawText || `HTTP ${resp.status}`;
      if (errors.length > 0) {
        const first = errors[0] as Record<string, unknown> | undefined;
        if (first && typeof first === "object" && first.code !== undefined) {
          errCode = first.code as number | string;
        }
        errMsg = errors
          .map((e) =>
            e && typeof e === "object" && "message" in e
              ? String((e as { message: unknown }).message)
              : String(e),
          )
          .join("; ");
      }

      return {
        success: false,
        detail: `邮件发送失败 [${errCode}]: ${errMsg}`,
        recipient: recipientDisplay,
        send_mode: sendMode,
        error_code: errCode,
        ...(includeRecipientsList ? { recipients: displayList } : {}),
      };
    } catch (err) {
      if (err instanceof RequestTimeoutError) {
        return {
          success: false,
          detail: `Cloudflare Email API 请求超时 (${this.timeout}s)`,
          recipient: recipientDisplay,
          send_mode: sendMode,
          ...(includeRecipientsList ? { recipients: displayList } : {}),
        };
      }
      return {
        success: false,
        detail: `邮件发送失败: ${err instanceof Error ? err.message : String(err)}`,
        recipient: recipientDisplay,
        send_mode: sendMode,
        ...(includeRecipientsList ? { recipients: displayList } : {}),
      };
    }
  }

  private sendEnvelope(
    recipients: ParsedEmailRecipient[],
    subject: string,
    body: string,
    sendMode: EmailSendMode,
  ): Promise<NotificationResult> {
    if (this.mode === "binding" && this.binding) {
      return this.sendViaBinding(recipients, subject, body, sendMode);
    }
    return this.sendViaRest(recipients, subject, body, sendMode);
  }

  async send(message: NotificationMessage): Promise<NotificationResult> {
    if (!this.sender) {
      return {
        success: false,
        detail: "Cloudflare Email 发件人 sender 未配置",
      };
    }

    const recipients = parseEmailRecipients(message.recipient);
    if (recipients.length === 0) {
      return {
        success: false,
        detail: "收件人邮箱地址不能为空",
      };
    }

    let sendMode: EmailSendMode;
    try {
      sendMode = normalizeEmailSendMode(message.extra?.send_mode);
    } catch (err) {
      return {
        success: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    if (sendMode === "group" || sendMode === "bcc" || recipients.length === 1) {
      return this.sendEnvelope(recipients, message.subject, message.body, sendMode);
    }

    const subResults = await Promise.all(
      recipients.map((r) => this.sendEnvelope([r], message.subject, message.body, "separate")),
    );
    const succeeded = subResults.filter((r) => r.success).length;
    return {
      success: succeeded === subResults.length,
      detail: `邮件批量发送完成: ${succeeded}/${subResults.length} 成功`,
      send_mode: "separate",
      results: subResults,
    };
  }
}
