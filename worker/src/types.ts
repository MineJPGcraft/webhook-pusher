/**
 * 核心消息、通知器与 API 响应类型定义
 */

export type EmailSendMode = "separate" | "group" | "bcc";

export interface EmailRecipientInputObject {
  email?: string;
  address?: string;
  name?: string;
}

export type EmailRecipientInput =
  | string
  | EmailRecipientInputObject
  | Array<string | EmailRecipientInputObject>;

export interface ParsedEmailRecipient {
  email: string;
  name: string;
}

export interface NotificationMessage {
  recipient: EmailRecipientInput;
  subject: string;
  body: string;
  extra?: Record<string, unknown>;
}

export interface NotificationResult {
  success: boolean;
  detail: string;
  recipient?: string;
  recipients?: string[];
  subject?: string;
  send_mode?: EmailSendMode;
  message_id?: string | null;
  channel_id?: string | null;
  target_type?: string;
  webhook?: string;
  chat_info?: Record<string, unknown>;
  error_code?: number | string;
  webhooks_results?: NotificationResult[];
  results?: NotificationResult[];
  [key: string]: unknown;
}

export interface BaseNotifier {
  readonly name: string;
  send(message: NotificationMessage): Promise<NotificationResult>;
}

export interface PushResponse {
  success: boolean;
  channel: string;
  detail: string;
  results: NotificationResult[];
}

/**
 * Cloudflare Email Service 原生绑定接口 (send_email)
 * 参考: https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 */
export interface CloudflareEmailAddress {
  email: string;
  name?: string;
}

export interface CloudflareEmailMessageBuilder {
  to?: string | CloudflareEmailAddress | Array<string | CloudflareEmailAddress>;
  cc?: string | CloudflareEmailAddress | Array<string | CloudflareEmailAddress>;
  bcc?: string | CloudflareEmailAddress | Array<string | CloudflareEmailAddress>;
  from: string | CloudflareEmailAddress;
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string | CloudflareEmailAddress;
  headers?: Record<string, string>;
}

export interface CloudflareEmailSendResult {
  messageId?: string;
  message_id?: string;
}

export interface SendEmailBinding {
  send(message: CloudflareEmailMessageBuilder): Promise<CloudflareEmailSendResult | void>;
}
