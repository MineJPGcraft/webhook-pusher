/**
 * Webhook Pusher — Cloudflare Worker 入口与 HTTP 路由
 */

import { verifyBearerToken } from "./auth.ts";
import type { Env } from "./env.ts";
import { createRegistry, type InitNotifiersDeps, type NotifierRegistry } from "./notifiers/index.ts";
import { normalizeEmailSendMode } from "./recipients.ts";
import type {
  EmailRecipientInput,
  EmailRecipientInputObject,
  EmailSendMode,
  NotificationMessage,
  PushResponse,
} from "./types.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function unescapeNewlines(text: string): string {
  return text.replaceAll("\\n", "\n");
}

async function parseJsonObject(
  request: Request,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: jsonResponse({ detail: "请求体必须是 JSON 对象" }, 422),
      };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ detail: "无效的 JSON 请求体" }, 422),
    };
  }
}

function readOptionalString(data: Record<string, unknown>, key: string, defaultValue = ""): string | null {
  const val = data[key];
  if (val === undefined || val === null) {
    return defaultValue;
  }
  return typeof val === "string" ? val : null;
}

function readRequiredString(data: Record<string, unknown>, key: string): string | null {
  const val = data[key];
  return typeof val === "string" ? val : null;
}

function isValidEmailRecipientObject(item: unknown): item is EmailRecipientInputObject {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return false;
  }
  const obj = item as Record<string, unknown>;
  const emailVal = typeof obj.email === "string" ? obj.email.trim() : "";
  const addressVal = typeof obj.address === "string" ? obj.address.trim() : "";
  if (!emailVal && !addressVal) {
    return false;
  }
  if (obj.name !== undefined && obj.name !== null && typeof obj.name !== "string") {
    return false;
  }
  return true;
}

function readEmailRecipient(
  data: Record<string, unknown>,
  required: boolean,
): EmailRecipientInput | null {
  const val = data.recipient;
  if (val === undefined || val === null) {
    return required ? null : "";
  }
  if (typeof val === "string") {
    return val;
  }
  if (isValidEmailRecipientObject(val)) {
    return val;
  }
  if (
    Array.isArray(val) &&
    val.every((item) => typeof item === "string" || isValidEmailRecipientObject(item))
  ) {
    return val as EmailRecipientInput;
  }
  return null;
}

function readRecipient(
  data: Record<string, unknown>,
  required: boolean,
): string | string[] | null {
  const val = data.recipient;
  if (val === undefined || val === null) {
    return required ? null : "";
  }
  if (typeof val === "string") {
    return val;
  }
  if (Array.isArray(val) && val.every((item) => typeof item === "string")) {
    return val;
  }
  return null;
}

function readSendMode(
  data: Record<string, unknown>,
): { ok: true; mode: EmailSendMode } | { ok: false; response: Response } {
  try {
    return { ok: true, mode: normalizeEmailSendMode(data.send_mode) };
  } catch (err) {
    return {
      ok: false,
      response: jsonResponse(
        { detail: err instanceof Error ? err.message : String(err) },
        422,
      ),
    };
  }
}

async function sendViaChannel(
  registry: NotifierRegistry,
  channel: string,
  recipient: EmailRecipientInput,
  subject: string,
  body: string,
  disabledDetail: string,
  extra?: Record<string, unknown>,
): Promise<Response> {
  const notifier = registry.get(channel);
  if (!notifier) {
    const resp: PushResponse = {
      success: false,
      channel,
      detail: disabledDetail,
      results: [],
    };
    return jsonResponse(resp);
  }

  const message: NotificationMessage = {
    recipient,
    subject,
    body: unescapeNewlines(body),
    extra: extra ?? {},
  };

  const result = await notifier.send(message);
  const results = Array.isArray(result.results) ? result.results : [result];
  const resp: PushResponse = {
    success: Boolean(result.success),
    channel,
    detail: result.detail ?? "",
    results,
  };
  return jsonResponse(resp);
}

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

export async function handleRequest(
  request: Request,
  env: Env,
  deps: InitNotifiersDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const path = normalizePath(url.pathname);
  const method = request.method.toUpperCase();
  const registry = createRegistry(env, deps);

  // 公开健康检查接口
  if (path === "/health") {
    if (method !== "GET") {
      return jsonResponse({ detail: "Method Not Allowed" }, 405);
    }
    return jsonResponse({ status: "ok", channels: registry.listChannels() });
  }

  // 检查路径是否属于受保护路由，避免对未知路径误报 401
  const protectedRoutes: Record<string, "GET" | "POST"> = {
    "/channels": "GET",
    "/push": "POST",
    "/push/email": "POST",
    "/push/cloudflare/email": "POST",
    "/push/telegram": "POST",
    "/push/discord/webhook": "POST",
    "/push/discord/bot": "POST",
  };

  const expectedMethod = protectedRoutes[path];
  if (!expectedMethod) {
    return jsonResponse({ detail: "Not Found" }, 404);
  }
  if (method !== expectedMethod) {
    return jsonResponse({ detail: "Method Not Allowed" }, 405);
  }

  // Bearer Token 认证
  const auth = await verifyBearerToken(request, env);
  if (!auth.ok && auth.response) {
    return auth.response;
  }

  if (path === "/channels") {
    return jsonResponse({ channels: registry.listChannels() });
  }

  // 以下均为 POST 推送接口，解析 JSON 请求体
  const parsed = await parseJsonObject(request);
  if (!parsed.ok) {
    return parsed.response;
  }
  const data = parsed.data;

  const body = readRequiredString(data, "body");
  if (body === null) {
    return jsonResponse({ detail: "缺少必填字段: body (string)" }, 422);
  }
  const subject = readOptionalString(data, "subject", "");
  if (subject === null) {
    return jsonResponse({ detail: "字段 subject 必须是字符串" }, 422);
  }

  if (path === "/push") {
    const channel = readOptionalString(data, "channel", "email");
    const recipient = readEmailRecipient(data, false);
    if (channel === null || recipient === null) {
      return jsonResponse(
        {
          detail:
            "字段 channel 必须是字符串，recipient 必须是字符串、命名收件人对象 ({email/address, name}) 或其数组",
        },
        422,
      );
    }
    const modeCheck = readSendMode(data);
    if (!modeCheck.ok) {
      return modeCheck.response;
    }
    return sendViaChannel(
      registry,
      channel,
      recipient,
      subject,
      body,
      `不支持的推送渠道: ${channel}，可用: [${registry.listChannels().join(", ")}]`,
      { send_mode: modeCheck.mode },
    );
  }

  if (path === "/push/email") {
    const recipient = readEmailRecipient(data, true);
    if (recipient === null) {
      return jsonResponse(
        {
          detail:
            "缺少或无效的 recipient，支持邮箱字符串、'Name <email>'、{email/address, name} 对象或其混合数组",
        },
        422,
      );
    }
    const modeCheck = readSendMode(data);
    if (!modeCheck.ok) {
      return modeCheck.response;
    }
    return sendViaChannel(
      registry,
      "email",
      recipient,
      subject,
      body,
      "邮件推送未启用，请在 Worker 环境变量中配置 EMAIL_ENABLED=true 及 SMTP 凭据",
      { send_mode: modeCheck.mode },
    );
  }

  if (path === "/push/cloudflare/email") {
    const recipient = readEmailRecipient(data, true);
    if (recipient === null) {
      return jsonResponse(
        {
          detail:
            "缺少或无效的 recipient，支持邮箱字符串、'Name <email>'、{email/address, name} 对象或其混合数组",
        },
        422,
      );
    }
    const modeCheck = readSendMode(data);
    if (!modeCheck.ok) {
      return modeCheck.response;
    }
    return sendViaChannel(
      registry,
      "cloudflare_email",
      recipient,
      subject,
      body,
      "Cloudflare 邮件推送未启用，请在 wrangler.jsonc 中配置 EMAIL (send_email) 绑定及 CLOUDFLARE_EMAIL_SENDER",
      { send_mode: modeCheck.mode },
    );
  }

  if (path === "/push/telegram") {
    const recipient = readRecipient(data, true);
    if (recipient === null) {
      return jsonResponse({ detail: "缺少必填字段: recipient (string | string[])" }, 422);
    }
    return sendViaChannel(
      registry,
      "telegram",
      recipient,
      subject,
      body,
      "Telegram 推送未启用，请在 Worker 环境变量中配置 TELEGRAM_ENABLED=true 及 TELEGRAM_BOT_TOKEN",
      {
        disable_notification: Boolean(data.disable_notification),
        disable_web_page_preview: Boolean(data.disable_web_page_preview),
      },
    );
  }

  if (path === "/push/discord/webhook") {
    const recipient = readRecipient(data, false);
    if (recipient === null) {
      return jsonResponse({ detail: "字段 recipient 必须是字符串或字符串数组" }, 422);
    }
    return sendViaChannel(
      registry,
      "discord_webhook",
      recipient,
      subject,
      body,
      "Discord Webhook 推送未启用，请在 Worker 环境变量中配置 DISCORD_WEBHOOK_ENABLED=true",
      {
        username: typeof data.username === "string" ? data.username : "",
        avatar_url: typeof data.avatar_url === "string" ? data.avatar_url : "",
        use_embed: typeof data.use_embed === "boolean" ? data.use_embed : null,
        embed_color:
          typeof data.embed_color === "string" || typeof data.embed_color === "number"
            ? data.embed_color
            : null,
        tts: Boolean(data.tts),
      },
    );
  }

  if (path === "/push/discord/bot") {
    const recipient = readRecipient(data, true);
    if (recipient === null) {
      return jsonResponse({ detail: "缺少必填字段: recipient (string | string[])" }, 422);
    }
    const targetType = readOptionalString(data, "target_type", "channel");
    if (targetType === null) {
      return jsonResponse({ detail: "字段 target_type 必须是字符串" }, 422);
    }
    return sendViaChannel(
      registry,
      "discord_bot",
      recipient,
      subject,
      body,
      "Discord Bot 推送未启用，请在 Worker 环境变量中配置 DISCORD_BOT_ENABLED=true 及 DISCORD_BOT_TOKEN",
      {
        target_type: targetType,
        use_embed: typeof data.use_embed === "boolean" ? data.use_embed : null,
        embed_color:
          typeof data.embed_color === "string" || typeof data.embed_color === "number"
            ? data.embed_color
            : null,
        tts: Boolean(data.tts),
      },
    );
  }

  return jsonResponse({ detail: "Not Found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
