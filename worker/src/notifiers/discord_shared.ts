/**
 * Discord Webhook 与 Discord Bot 共享的工具函数与消息构建逻辑
 */

import type { NotificationMessage } from "../types.ts";

export const DISCORD_CONTENT_LIMIT = 2000;
export const DISCORD_EMBED_TITLE_LIMIT = 256;
export const DISCORD_EMBED_DESC_LIMIT = 4096;
export const DEFAULT_EMBED_COLOR = 0x5865f2;

export function parseDiscordColor(color: number | string | null | undefined): number {
  if (color === null || color === undefined || color === "") {
    return DEFAULT_EMBED_COLOR;
  }
  if (typeof color === "number" && Number.isFinite(color)) {
    return Math.trunc(color);
  }
  if (typeof color === "string") {
    const trimmed = color.trim();
    const cleaned = trimmed.replace(/^#/, "").replace(/^0x/i, "");
    if (/^[0-9a-fA-F]+$/.test(cleaned)) {
      return Number.parseInt(cleaned, 16);
    }
    if (/^\d+$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
    console.warn(`无法解析 Discord embed_color '${color}'，使用默认颜色`);
  }
  return DEFAULT_EMBED_COLOR;
}

export function buildDiscordMarkdown(message: NotificationMessage): string {
  if (message.subject) {
    return `**${message.subject}**\n\n${message.body}`;
  }
  return message.body;
}

export function buildDiscordMessagePayload(
  message: NotificationMessage,
  defaults: {
    useEmbed: boolean;
    embedColor: number;
    includeWebhookIdentity?: boolean;
    defaultUsername?: string;
    defaultAvatarUrl?: string;
  },
): Record<string, unknown> {
  const extra = message.extra ?? {};
  const useEmbed =
    extra.use_embed !== undefined && extra.use_embed !== null
      ? Boolean(extra.use_embed)
      : defaults.useEmbed;
  const tts = Boolean(extra.tts);

  const payload: Record<string, unknown> = {};
  if (defaults.includeWebhookIdentity) {
    const username =
      typeof extra.username === "string" && extra.username.trim()
        ? extra.username.trim()
        : defaults.defaultUsername ?? "";
    const avatarUrl =
      typeof extra.avatar_url === "string" && extra.avatar_url.trim()
        ? extra.avatar_url.trim()
        : defaults.defaultAvatarUrl ?? "";
    if (username) {
      payload.username = username;
    }
    if (avatarUrl) {
      payload.avatar_url = avatarUrl;
    }
  }

  if (tts) {
    payload.tts = true;
  }

  if (useEmbed) {
    let description = message.body;
    if (description.length > DISCORD_EMBED_DESC_LIMIT) {
      console.warn(
        `Discord Embed 正文长度 ${description.length} 超过限制 ${DISCORD_EMBED_DESC_LIMIT}，将自动截断`,
      );
      description = description.slice(0, DISCORD_EMBED_DESC_LIMIT);
    }

    const embedColor =
      extra.embed_color !== undefined && extra.embed_color !== null
        ? parseDiscordColor(extra.embed_color as number | string)
        : defaults.embedColor;

    const embed: Record<string, unknown> = {
      description,
      color: embedColor,
    };

    if (message.subject) {
      let title = message.subject;
      if (title.length > DISCORD_EMBED_TITLE_LIMIT) {
        console.warn(
          `Discord Embed 标题长度 ${title.length} 超过限制 ${DISCORD_EMBED_TITLE_LIMIT}，将自动截断`,
        );
        title = title.slice(0, DISCORD_EMBED_TITLE_LIMIT);
      }
      embed.title = title;
    }

    payload.embeds = [embed];
  } else {
    let content = buildDiscordMarkdown(message);
    if (content.length > DISCORD_CONTENT_LIMIT) {
      console.warn(`消息长度 ${content.length} 超过 Discord 限制 ${DISCORD_CONTENT_LIMIT}，将自动截断`);
      content = content.slice(0, DISCORD_CONTENT_LIMIT);
    }
    payload.content = content;
  }

  return payload;
}

export async function parseDiscordError(
  resp: Response,
): Promise<{ errCode: number | string; errMsg: string }> {
  const rawText = await resp.text();
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      return {
        errCode: (parsed.code ?? resp.status) as number | string,
        errMsg: String(parsed.message ?? rawText),
      };
    } catch {
      return { errCode: resp.status, errMsg: rawText };
    }
  }
  return { errCode: resp.status, errMsg: `HTTP ${resp.status}` };
}
