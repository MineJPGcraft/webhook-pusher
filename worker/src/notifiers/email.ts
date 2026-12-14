/**
 * SMTP 邮件通知器 — 基于 Cloudflare Workers `cloudflare:sockets` 的异步 SMTP 客户端
 * 支持隐式 TLS (SSL, 如 465 端口) 与 STARTTLS (如 587 端口)
 */

import { type Env, parseBool, parseNumber } from "../env.ts";
import {
  formatEmailDisplay,
  normalizeEmailSendMode,
  parseEmailRecipients,
} from "../recipients.ts";
import type {
  BaseNotifier,
  EmailSendMode,
  NotificationMessage,
  NotificationResult,
  ParsedEmailRecipient,
} from "../types.ts";

export interface TcpSocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
  startTls(): TcpSocketLike;
}

export type SocketConnector = (
  address: { hostname: string; port: number },
  options?: { secureTransport?: "on" | "off" | "starttls"; allowHalfOpen?: boolean },
) => TcpSocketLike;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toBase64(input: string): string {
  const bytes = textEncoder.encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function encodeMimeHeader(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) {
    return value;
  }
  return `=?UTF-8?B?${toBase64(value)}?=`;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function formatMimeAddress(email: string, name: string): string {
  const cleanEmail = sanitizeHeaderValue(email);
  const cleanName = sanitizeHeaderValue(name);
  if (!cleanName) {
    return cleanEmail;
  }
  if (!/^[\x20-\x7E]*$/.test(cleanName)) {
    return `${encodeMimeHeader(cleanName)} <${cleanEmail}>`;
  }
  if (/[()<>@,;:\\".[\]]/.test(cleanName)) {
    const escaped = cleanName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${cleanEmail}>`;
  }
  return `${cleanName} <${cleanEmail}>`;
}

function dotStuffBody(body: string): string {
  const normalized = body.replace(/\r?\n/g, "\r\n");
  return normalized.replace(/(^|\r\n)\./g, "$1..");
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}超时 (${timeoutMs / 1000}s)`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

class SmtpSession {
  private socket: TcpSocketLike;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer = "";
  private readonly timeoutMs: number;

  constructor(socket: TcpSocketLike, timeoutMs: number) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.timeoutMs = timeoutMs;
  }

  async readResponse(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    while (true) {
      let idx = this.buffer.indexOf("\r\n");
      while (idx === -1) {
        const { value, done } = await withTimeout(
          this.reader.read(),
          this.timeoutMs,
          "SMTP 读取响应",
        );
        if (done) {
          throw new Error("SMTP 连接意外关闭");
        }
        this.buffer += textDecoder.decode(value, { stream: true });
        idx = this.buffer.indexOf("\r\n");
      }

      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      lines.push(line);

      // SMTP 多行响应以 "NNN-" 开头，最后一行以 "NNN " 开头
      if (line.length >= 3 && /^\d{3}(\s|$)/.test(line)) {
        return { code: Number(line.slice(0, 3)), lines };
      }
    }
  }

  async writeRaw(data: string): Promise<void> {
    await withTimeout(
      this.writer.write(textEncoder.encode(data)),
      this.timeoutMs,
      "SMTP 发送数据",
    );
  }

  async command(cmd: string, expectedCodes: number[]): Promise<{ code: number; lines: string[] }> {
    await this.writeRaw(`${cmd}\r\n`);
    const resp = await this.readResponse();
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP 命令失败 [${resp.code}]: ${resp.lines.join(" | ")}`);
    }
    return resp;
  }

  upgradeToTls(): void {
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.socket = this.socket.startTls();
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.buffer = "";
  }

  async close(): Promise<void> {
    try {
      this.reader.releaseLock();
    } catch {
      // ignore
    }
    try {
      this.writer.releaseLock();
    } catch {
      // ignore
    }
    try {
      await this.socket.close();
    } catch {
      // ignore
    }
  }
}

export interface EmailNotifierOptions {
  smtpHost: string;
  smtpPort?: number;
  useSsl?: boolean;
  useStarttls?: boolean;
  username?: string;
  password?: string;
  sender?: string;
  senderName?: string;
  timeout?: number;
  connector?: SocketConnector;
}

export class EmailNotifier implements BaseNotifier {
  readonly name = "email";

  private readonly smtpHost: string;
  private readonly smtpPort: number;
  private readonly useSsl: boolean;
  private readonly useStarttls: boolean;
  private readonly username: string;
  private readonly password: string;
  private readonly sender: string;
  private readonly senderName: string;
  private readonly timeout: number;
  private readonly connector?: SocketConnector;

  constructor(options: EmailNotifierOptions) {
    this.smtpHost = options.smtpHost.trim();
    this.smtpPort = options.smtpPort ?? 465;
    this.useSsl = options.useSsl ?? true;
    this.useStarttls = options.useStarttls ?? false;
    this.username = options.username ?? "";
    this.password = options.password ?? "";
    this.sender = (options.sender ?? "").trim();
    this.senderName = (options.senderName ?? "Webhook Pusher").trim();
    this.timeout = options.timeout ?? 30;
    this.connector = options.connector;
  }

  static fromEnv(env: Env, connector?: SocketConnector): EmailNotifier | null {
    if (!parseBool(env.EMAIL_ENABLED, false)) {
      return null;
    }
    if (!env.EMAIL_SMTP_HOST?.trim()) {
      console.warn("SMTP 邮件已启用但 EMAIL_SMTP_HOST 为空，跳过注册");
      return null;
    }
    return new EmailNotifier({
      smtpHost: env.EMAIL_SMTP_HOST,
      smtpPort: parseNumber(env.EMAIL_SMTP_PORT, 465),
      useSsl: parseBool(env.EMAIL_USE_SSL, true),
      useStarttls: parseBool(env.EMAIL_USE_STARTTLS, false),
      username: env.EMAIL_USERNAME ?? "",
      password: env.EMAIL_PASSWORD ?? "",
      sender: env.EMAIL_SENDER ?? env.EMAIL_USERNAME ?? "",
      senderName: env.EMAIL_SENDER_NAME ?? "Webhook Pusher",
      timeout: parseNumber(env.EMAIL_TIMEOUT, 30),
      connector,
    });
  }

  private async getConnector(): Promise<SocketConnector> {
    if (this.connector) {
      return this.connector;
    }
    const mod = await import("cloudflare:sockets");
    return mod.connect as unknown as SocketConnector;
  }

  private buildRawMime(
    recipients: ParsedEmailRecipient[],
    subject: string,
    body: string,
    sendMode: EmailSendMode,
  ): string {
    const cleanSender = sanitizeHeaderValue(this.sender);
    const cleanSubject = sanitizeHeaderValue(subject || "(无主题)");

    const fromHeader = formatMimeAddress(cleanSender, this.senderName);
    const toHeader =
      sendMode === "bcc"
        ? "undisclosed-recipients:;"
        : recipients.map((r) => formatMimeAddress(r.email, r.name)).join(", ");
    const domain = cleanSender.includes("@") ? cleanSender.split("@")[1] : "webhook-pusher.local";
    const messageId = `<${crypto.randomUUID()}@${domain}>`;

    const headers = [
      `From: ${fromHeader}`,
      `To: ${toHeader}`,
      `Subject: ${encodeMimeHeader(cleanSubject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
    ];

    return `${headers.join("\r\n")}\r\n\r\n${dotStuffBody(body)}`;
  }

  private async sendEnvelope(
    recipients: ParsedEmailRecipient[],
    subject: string,
    body: string,
    sendMode: EmailSendMode,
  ): Promise<NotificationResult> {
    const displayList = recipients.map(formatEmailDisplay);
    const recipientDisplay = displayList.length === 1 ? displayList[0] : displayList.join(", ");
    const includeRecipientsList = recipients.length > 1 || sendMode === "group" || sendMode === "bcc";

    let session: SmtpSession | null = null;
    try {
      const connect = await this.getConnector();
      const secureTransport: "on" | "off" | "starttls" = this.useSsl
        ? "on"
        : this.useStarttls
          ? "starttls"
          : "off";

      const socket = connect(
        { hostname: this.smtpHost, port: this.smtpPort },
        { secureTransport },
      );
      session = new SmtpSession(socket, this.timeout * 1000);

      const greeting = await session.readResponse();
      if (greeting.code !== 220) {
        throw new Error(`SMTP 握手失败 [${greeting.code}]: ${greeting.lines.join(" | ")}`);
      }

      let ehlo = await session.command("EHLO webhook-pusher.local", [250]);

      if (!this.useSsl && this.useStarttls) {
        await session.command("STARTTLS", [220]);
        session.upgradeToTls();
        ehlo = await session.command("EHLO webhook-pusher.local", [250]);
      }

      if (this.username) {
        const capabilities = ehlo.lines.join("\n").toUpperCase();
        if (capabilities.includes("PLAIN")) {
          const authStr = toBase64(`\u0000${this.username}\u0000${this.password}`);
          await session.command(`AUTH PLAIN ${authStr}`, [235]);
        } else {
          await session.command("AUTH LOGIN", [334]);
          await session.command(toBase64(this.username), [334]);
          await session.command(toBase64(this.password), [235]);
        }
      }

      await session.command(`MAIL FROM:<${sanitizeHeaderValue(this.sender)}>`, [250]);
      for (const r of recipients) {
        await session.command(`RCPT TO:<${sanitizeHeaderValue(r.email)}>`, [250, 251]);
      }
      await session.command("DATA", [354]);

      const rawEmail = this.buildRawMime(recipients, subject, body, sendMode);
      await session.writeRaw(`${rawEmail}\r\n.\r\n`);
      const dataResp = await session.readResponse();
      if (dataResp.code !== 250) {
        throw new Error(`SMTP DATA 发送失败 [${dataResp.code}]: ${dataResp.lines.join(" | ")}`);
      }

      try {
        await session.command("QUIT", [221]);
      } catch {
        // 忽略 QUIT 阶段异常
      }

      return {
        success: true,
        detail: "邮件发送成功",
        recipient: recipientDisplay,
        subject,
        send_mode: sendMode,
        ...(includeRecipientsList ? { recipients: displayList } : {}),
      };
    } catch (err) {
      return {
        success: false,
        detail: `邮件发送失败: ${err instanceof Error ? err.message : String(err)}`,
        recipient: recipientDisplay,
        send_mode: sendMode,
        ...(includeRecipientsList ? { recipients: displayList } : {}),
      };
    } finally {
      if (session) {
        await session.close();
      }
    }
  }

  async send(message: NotificationMessage): Promise<NotificationResult> {
    if (!this.smtpHost) {
      return { success: false, detail: "SMTP 主机未配置" };
    }
    if (!this.sender) {
      return { success: false, detail: "SMTP 发件人未配置" };
    }

    const recipients = parseEmailRecipients(message.recipient);
    if (recipients.length === 0) {
      return { success: false, detail: "收件人邮箱地址不能为空" };
    }

    let sendMode: EmailSendMode;
    try {
      sendMode = normalizeEmailSendMode(message.extra?.send_mode);
    } catch (err) {
      return { success: false, detail: err instanceof Error ? err.message : String(err) };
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
