/**
 * Discord Bot 通知器 — 基于 Discord REST API v10，支持服务器频道消息与用户私信 (DM)
 */

import { type Env, parseBool, parseNumber } from "../env.ts";
import { parseRecipients } from "../recipients.ts";
import type { BaseNotifier, NotificationMessage, NotificationResult } from "../types.ts";
import {
  buildDiscordMessagePayload,
  DEFAULT_EMBED_COLOR,
  parseDiscordColor,
  parseDiscordError,
} from "./discord_shared.ts";
import { fetchWithTimeout, RequestTimeoutError } from "./http.ts";

export const DISCORD_API_BASE = "https://discord.com/api/v10";

// 在单个 Worker Isolate 生命周期内缓存 user_id -> dm_channel_id 映射
const globalDmChannelCache = new Map<string, string>();

export interface DiscordBotNotifierOptions {
  botToken: string;
  useEmbed?: boolean;
  embedColor?: number | string;
  apiBase?: string;
  timeout?: number;
  fetchFn?: typeof fetch;
  dmChannelCache?: Map<string, string>;
}

export class DiscordBotNotifier implements BaseNotifier {
  readonly name = "discord_bot";

  private readonly botToken: string;
  private readonly useEmbed: boolean;
  private readonly embedColor: number;
  private readonly apiBase: string;
  private readonly timeout: number;
  private readonly fetchFn: typeof fetch;
  private readonly dmChannelCache: Map<string, string>;

  constructor(options: DiscordBotNotifierOptions) {
    this.botToken = options.botToken.trim();
    this.useEmbed = options.useEmbed ?? false;
    this.embedColor = parseDiscordColor(options.embedColor ?? DEFAULT_EMBED_COLOR);
    this.apiBase = (options.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, "");
    this.timeout = options.timeout ?? 30;
    this.fetchFn = options.fetchFn ?? fetch;
    this.dmChannelCache = options.dmChannelCache ?? globalDmChannelCache;
  }

  static fromEnv(env: Env, fetchFn?: typeof fetch): DiscordBotNotifier | null {
    if (!parseBool(env.DISCORD_BOT_ENABLED, false)) {
      return null;
    }
    if (!env.DISCORD_BOT_TOKEN?.trim()) {
      console.warn("Discord Bot 已启用但 DISCORD_BOT_TOKEN 为空，跳过注册");
      return null;
    }
    return new DiscordBotNotifier({
      botToken: env.DISCORD_BOT_TOKEN,
      useEmbed: parseBool(env.DISCORD_BOT_USE_EMBED, false),
      embedColor: env.DISCORD_BOT_EMBED_COLOR ?? DEFAULT_EMBED_COLOR,
      apiBase: env.DISCORD_BOT_API_BASE ?? DISCORD_API_BASE,
      timeout: parseNumber(env.DISCORD_BOT_TIMEOUT, 30),
      fetchFn,
    });
  }

  static parseRecipient(recipient: string, extraTargetType = ""): { targetType: "channel" | "user"; targetId: string } {
    const raw = (recipient || "").trim();
    const lower = raw.toLowerCase();

    if (lower.startsWith("user:")) {
      return { targetType: "user", targetId: raw.slice(5).trim() };
    }
    if (lower.startsWith("dm:")) {
      return { targetType: "user", targetId: raw.slice(3).trim() };
    }
    if (raw.startsWith("@")) {
      return { targetType: "user", targetId: raw.slice(1).trim() };
    }
    if (lower.startsWith("channel:")) {
      return { targetType: "channel", targetId: raw.slice(8).trim() };
    }

    const normalizedType = (extraTargetType || "channel").trim().toLowerCase();
    if (["user", "dm", "private"].includes(normalizedType)) {
      return { targetType: "user", targetId: raw };
    }
    return { targetType: "channel", targetId: raw };
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bot ${this.botToken}`,
      "Content-Type": "application/json",
      "User-Agent": "WebhookPusher (https://github.com/MineJPGcraft/webhook-pusher, 1.0)",
    };
  }

  private async getOrCreateDmChannel(userId: string): Promise<{ channelId: string | null; errDetail: string }> {
    const cached = this.dmChannelCache.get(userId);
    if (cached) {
      return { channelId: cached, errDetail: "" };
    }

    const resp = await fetchWithTimeout(
      `${this.apiBase}/users/@me/channels`,
      {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify({ recipient_id: userId }),
      },
      this.timeout,
      this.fetchFn,
    );

    if (resp.status === 200) {
      const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      const dmChannelId = typeof data.id === "string" ? data.id : null;
      if (dmChannelId) {
        this.dmChannelCache.set(userId, dmChannelId);
        return { channelId: dmChannelId, errDetail: "" };
      }
      return { channelId: null, errDetail: "Discord API 未返回私信频道 ID" };
    }

    const { errCode, errMsg } = await parseDiscordError(resp);
    return { channelId: null, errDetail: `创建 Discord 私信频道失败 [${errCode}]: ${errMsg}` };
  }

  private async sendSingle(
    recipient: string,
    payload: Record<string, unknown>,
    extraTargetType: string,
  ): Promise<NotificationResult> {
    const { targetType, targetId } = DiscordBotNotifier.parseRecipient(recipient, extraTargetType);

    if (!targetId) {
      return {
        success: false,
        detail: "recipient 不能为空，请传入 Discord channel_id 或 user:<user_id>",
        recipient,
      };
    }

    try {
      let channelId = targetId;
      if (targetType === "user") {
        const dm = await this.getOrCreateDmChannel(targetId);
        if (!dm.channelId) {
          return {
            success: false,
            detail: dm.errDetail,
            recipient,
            target_type: "user",
          };
        }
        channelId = dm.channelId;
      }

      const resp = await fetchWithTimeout(
        `${this.apiBase}/channels/${channelId}/messages`,
        {
          method: "POST",
          headers: this.authHeaders(),
          body: JSON.stringify(payload),
        },
        this.timeout,
        this.fetchFn,
      );

      if (resp.status === 200 || resp.status === 201) {
        const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        return {
          success: true,
          detail: "Discord Bot 消息发送成功",
          recipient,
          target_type: targetType,
          channel_id: channelId,
          message_id: (data.id as string | undefined) ?? null,
        };
      }

      const { errCode, errMsg } = await parseDiscordError(resp);
      return {
        success: false,
        detail: `Discord Bot 发送失败 [${errCode}]: ${errMsg}`,
        recipient,
        target_type: targetType,
        error_code: errCode,
      };
    } catch (err) {
      if (err instanceof RequestTimeoutError) {
        return {
          success: false,
          detail: `Discord Bot API 请求超时 (${this.timeout}s)`,
          recipient,
        };
      }
      return {
        success: false,
        detail: `Discord Bot 发送异常: ${err instanceof Error ? err.message : String(err)}`,
        recipient,
      };
    }
  }

  async send(message: NotificationMessage): Promise<NotificationResult> {
    if (!this.botToken) {
      return { success: false, detail: "Discord Bot bot_token 未配置" };
    }

    const recipients = parseRecipients(message.recipient);
    if (recipients.length === 0) {
      return {
        success: false,
        detail: "recipient 不能为空，请传入 Discord channel_id 或 user:<user_id>",
      };
    }

    const payload = buildDiscordMessagePayload(message, {
      useEmbed: this.useEmbed,
      embedColor: this.embedColor,
    });
    const extraTargetType = typeof message.extra?.target_type === "string" ? message.extra.target_type : "";

    if (recipients.length === 1) {
      return this.sendSingle(recipients[0], payload, extraTargetType);
    }

    const subResults = await Promise.all(
      recipients.map((target) => this.sendSingle(target, payload, extraTargetType)),
    );
    const succeeded = subResults.filter((r) => r.success).length;
    return {
      success: succeeded === subResults.length,
      detail: `Discord Bot 批量发送完成: ${succeeded}/${subResults.length} 成功`,
      results: subResults,
    };
  }
}
