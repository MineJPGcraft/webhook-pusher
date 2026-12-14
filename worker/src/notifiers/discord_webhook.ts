/**
 * Discord Webhook 通知器 — 支持完整 URL、别名路由、多 Webhook 批量发送与 Embed 卡片
 */

import {
  type Env,
  parseBool,
  parseNumber,
  parseStringList,
  parseStringRecord,
} from "../env.ts";
import { parseRecipients } from "../recipients.ts";
import type {
  BaseNotifier,
  EmailRecipientInput,
  NotificationMessage,
  NotificationResult,
} from "../types.ts";
import {
  buildDiscordMessagePayload,
  DEFAULT_EMBED_COLOR,
  parseDiscordColor,
  parseDiscordError,
} from "./discord_shared.ts";
import { fetchWithTimeout, RequestTimeoutError } from "./http.ts";

const WEBHOOK_TOKEN_RE = /(\/api(?:\/v\d+)?\/webhooks\/\d+\/)([^/?#]+)/;

export function maskWebhookUrl(url: string): string {
  return url.replace(WEBHOOK_TOKEN_RE, "$1***");
}

export function appendWaitParam(url: string): string {
  const parsed = new URL(url);
  if (!parsed.searchParams.has("wait")) {
    parsed.searchParams.set("wait", "true");
  }
  return parsed.toString();
}

export interface DiscordWebhookNotifierOptions {
  webhookUrls?: string[];
  webhooks?: Record<string, string>;
  username?: string;
  avatarUrl?: string;
  useEmbed?: boolean;
  embedColor?: number | string;
  timeout?: number;
  fetchFn?: typeof fetch;
}

export class DiscordWebhookNotifier implements BaseNotifier {
  readonly name = "discord_webhook";

  private readonly webhookUrls: string[];
  private readonly webhooks: Record<string, string>;
  private readonly username: string;
  private readonly avatarUrl: string;
  private readonly useEmbed: boolean;
  private readonly embedColor: number;
  private readonly timeout: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: DiscordWebhookNotifierOptions = {}) {
    this.webhookUrls = (options.webhookUrls ?? []).map((u) => u.trim()).filter(Boolean);
    this.webhooks = Object.fromEntries(
      Object.entries(options.webhooks ?? {})
        .map(([k, v]) => [k.trim(), v.trim()] as const)
        .filter(([, v]) => Boolean(v)),
    );
    this.username = (options.username ?? "").trim();
    this.avatarUrl = (options.avatarUrl ?? "").trim();
    this.useEmbed = options.useEmbed ?? false;
    this.embedColor = parseDiscordColor(options.embedColor ?? DEFAULT_EMBED_COLOR);
    this.timeout = options.timeout ?? 30;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  static fromEnv(env: Env, fetchFn?: typeof fetch): DiscordWebhookNotifier | null {
    if (!parseBool(env.DISCORD_WEBHOOK_ENABLED, false)) {
      return null;
    }
    return new DiscordWebhookNotifier({
      webhookUrls: parseStringList(env.DISCORD_WEBHOOK_URLS),
      webhooks: parseStringRecord(env.DISCORD_WEBHOOKS),
      username: env.DISCORD_WEBHOOK_USERNAME ?? "",
      avatarUrl: env.DISCORD_WEBHOOK_AVATAR_URL ?? "",
      useEmbed: parseBool(env.DISCORD_WEBHOOK_USE_EMBED, false),
      embedColor: env.DISCORD_WEBHOOK_EMBED_COLOR ?? DEFAULT_EMBED_COLOR,
      timeout: parseNumber(env.DISCORD_WEBHOOK_TIMEOUT, 30),
      fetchFn,
    });
  }

  private resolveSingleTarget(target: string): string[] {
    if (target.startsWith("http://") || target.startsWith("https://")) {
      return [target];
    }
    if (target && target in this.webhooks) {
      return [this.webhooks[target]];
    }
    if (target === "" || target === "default" || target === "all" || target === "*") {
      if (this.webhookUrls.length > 0) {
        return [...this.webhookUrls];
      }
      if ("default" in this.webhooks) {
        return [this.webhooks.default];
      }
      const values = Object.values(this.webhooks);
      if (values.length > 0) {
        return values;
      }
    }
    return [];
  }

  resolveTargets(recipient: EmailRecipientInput): string[] {
    const items = parseRecipients(recipient);
    if (items.length === 0) {
      return this.resolveSingleTarget("");
    }

    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      for (const url of this.resolveSingleTarget(item)) {
        if (!seen.has(url)) {
          seen.add(url);
          resolved.push(url);
        }
      }
    }
    return resolved;
  }

  private async sendSingle(
    url: string,
    payload: Record<string, unknown>,
  ): Promise<NotificationResult> {
    const maskedUrl = maskWebhookUrl(url);
    let requestUrl: string;
    try {
      requestUrl = appendWaitParam(url);
    } catch {
      return {
        success: false,
        detail: `无效的 Discord Webhook URL: ${maskedUrl}`,
        webhook: maskedUrl,
      };
    }

    try {
      const resp = await fetchWithTimeout(
        requestUrl,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        this.timeout,
        this.fetchFn,
      );

      if (resp.status === 200 || resp.status === 204) {
        let data: Record<string, unknown> = {};
        if (resp.status === 200) {
          const text = await resp.text();
          if (text) {
            try {
              data = JSON.parse(text) as Record<string, unknown>;
            } catch {
              data = {};
            }
          }
        }
        return {
          success: true,
          detail: "Discord 消息发送成功",
          webhook: maskedUrl,
          message_id: (data.id as string | undefined) ?? null,
          channel_id: (data.channel_id as string | undefined) ?? null,
        };
      }

      const { errCode, errMsg } = await parseDiscordError(resp);
      return {
        success: false,
        detail: `Discord 发送失败 [${errCode}]: ${errMsg}`,
        webhook: maskedUrl,
        error_code: errCode,
      };
    } catch (err) {
      if (err instanceof RequestTimeoutError) {
        return {
          success: false,
          detail: `Discord Webhook 请求超时 (${this.timeout}s)`,
          webhook: maskedUrl,
        };
      }
      return {
        success: false,
        detail: `Discord 发送异常: ${err instanceof Error ? err.message : String(err)}`,
        webhook: maskedUrl,
      };
    }
  }

  async send(message: NotificationMessage): Promise<NotificationResult> {
    const parsedRecipients = parseRecipients(message.recipient);
    const recipientDisplay = parsedRecipients.join(", ") || "default";
    const targets = this.resolveTargets(message.recipient);
    if (targets.length === 0) {
      return {
        success: false,
        detail:
          `未找到匹配的 Discord Webhook: '${recipientDisplay}'。` +
          "请传入完整的 Discord Webhook URL、已配置的别名，或配置 DISCORD_WEBHOOK_URLS 环境变量",
        recipient: recipientDisplay,
      };
    }

    const payload = buildDiscordMessagePayload(message, {
      useEmbed: this.useEmbed,
      embedColor: this.embedColor,
      includeWebhookIdentity: true,
      defaultUsername: this.username,
      defaultAvatarUrl: this.avatarUrl,
    });

    if (targets.length === 1) {
      const single = await this.sendSingle(targets[0], payload);
      return { ...single, recipient: recipientDisplay };
    }

    const subResults = await Promise.all(targets.map((url) => this.sendSingle(url, payload)));
    const succeeded = subResults.filter((r) => r.success).length;
    const total = subResults.length;

    return {
      success: succeeded === total,
      detail: `Discord 批量发送完成: ${succeeded}/${total} 成功`,
      recipient: recipientDisplay,
      webhooks_results: subResults,
    };
  }
}
