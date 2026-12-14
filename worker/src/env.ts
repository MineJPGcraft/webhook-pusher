/**
 * Cloudflare Worker 运行时环境变量与绑定定义及解析工具
 */

import type { SendEmailBinding } from "./types.ts";

export interface Env {
  // Cloudflare Email Service 原生 send_email 绑定
  EMAIL?: SendEmailBinding;

  // 认证配置 (逗号分隔或 JSON 数组)
  AUTH_TOKENS?: string;
  AUTH_TOKEN?: string;

  // Cloudflare Email Service 配置
  CLOUDFLARE_EMAIL_ENABLED?: string;
  CLOUDFLARE_EMAIL_SENDER?: string;
  CLOUDFLARE_EMAIL_SENDER_NAME?: string;
  CLOUDFLARE_EMAIL_MODE?: string; // "binding" (默认优先) | "rest"
  CLOUDFLARE_EMAIL_ACCOUNT_ID?: string;
  CLOUDFLARE_EMAIL_API_TOKEN?: string;
  CLOUDFLARE_EMAIL_API_BASE?: string;
  CLOUDFLARE_EMAIL_TIMEOUT?: string;

  // SMTP 邮件配置
  EMAIL_ENABLED?: string;
  EMAIL_SMTP_HOST?: string;
  EMAIL_SMTP_PORT?: string;
  EMAIL_USE_SSL?: string;
  EMAIL_USE_STARTTLS?: string;
  EMAIL_USERNAME?: string;
  EMAIL_PASSWORD?: string;
  EMAIL_SENDER?: string;
  EMAIL_SENDER_NAME?: string;
  EMAIL_TIMEOUT?: string;

  // Telegram Bot 配置
  TELEGRAM_ENABLED?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_PARSE_MODE?: string;
  TELEGRAM_API_BASE?: string;
  TELEGRAM_TIMEOUT?: string;

  // Discord Webhook 配置
  DISCORD_WEBHOOK_ENABLED?: string;
  DISCORD_WEBHOOK_URLS?: string;
  DISCORD_WEBHOOKS?: string;
  DISCORD_WEBHOOK_USERNAME?: string;
  DISCORD_WEBHOOK_AVATAR_URL?: string;
  DISCORD_WEBHOOK_USE_EMBED?: string;
  DISCORD_WEBHOOK_EMBED_COLOR?: string;
  DISCORD_WEBHOOK_TIMEOUT?: string;

  // Discord Bot 配置
  DISCORD_BOT_ENABLED?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_BOT_USE_EMBED?: string;
  DISCORD_BOT_EMBED_COLOR?: string;
  DISCORD_BOT_API_BASE?: string;
  DISCORD_BOT_TIMEOUT?: string;
}

export function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  return defaultValue;
}

export function parseNumber(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

export function parseStringList(value: string | undefined): string[] {
  if (!value || value.trim() === "") {
    return [];
  }
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean);
      }
    } catch {
      // 回退到按逗号/换行分割
    }
  }
  return trimmed
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseStringRecord(value: string | undefined): Record<string, string> {
  if (!value || value.trim() === "") {
    return {};
  }
  try {
    const parsed = JSON.parse(value.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && v.trim()) {
          result[k.trim()] = v.trim();
        }
      }
      return result;
    }
  } catch (err) {
    console.warn("解析 JSON 字典环境变量失败:", err);
  }
  return {};
}

export function getAuthTokens(env: Env): string[] {
  const tokens = parseStringList(env.AUTH_TOKENS);
  if (tokens.length > 0) {
    return tokens;
  }
  if (env.AUTH_TOKEN && env.AUTH_TOKEN.trim()) {
    return [env.AUTH_TOKEN.trim()];
  }
  return [];
}
