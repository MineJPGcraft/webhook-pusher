import assert from "node:assert/strict";
import test from "node:test";

import type { Env } from "../src/env.ts";
import { handleRequest } from "../src/index.ts";
import type { SocketConnector, TcpSocketLike } from "../src/notifiers/email.ts";
import { TELEGRAM_MSG_LIMIT } from "../src/notifiers/telegram.ts";
import type { CloudflareEmailMessageBuilder } from "../src/types.ts";

function makeRequest(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers();
  if (options.token) {
    headers.set("Authorization", `Bearer ${options.token}`);
  }
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
  };
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  return new Request(`https://worker.example.com${path}`, init);
}

test("GET /health 无需认证并返回已启用渠道，GET /channels 校验 Bearer Token", async () => {
  const env: Env = {
    AUTH_TOKENS: "secret-a, secret-b",
    CLOUDFLARE_EMAIL_SENDER: "noreply@example.com",
    EMAIL: {
      async send() {
        return { messageId: "msg-1" };
      },
    },
  };

  const healthResp = await handleRequest(makeRequest("/health"), env);
  assert.equal(healthResp.status, 200);
  const health = (await healthResp.json()) as { status: string; channels: string[] };
  assert.equal(health.status, "ok");
  assert.deepEqual(health.channels, ["cloudflare_email"]);

  const noAuthResp = await handleRequest(makeRequest("/channels"), env);
  assert.equal(noAuthResp.status, 401);
  assert.equal(noAuthResp.headers.get("WWW-Authenticate"), "Bearer");

  const badAuthResp = await handleRequest(makeRequest("/channels", { token: "wrong" }), env);
  assert.equal(badAuthResp.status, 401);

  const okResp = await handleRequest(makeRequest("/channels", { token: "secret-b" }), env);
  assert.equal(okResp.status, 200);
  assert.deepEqual(await okResp.json(), { channels: ["cloudflare_email"] });

  const notFoundResp = await handleRequest(makeRequest("/unknown"), env);
  assert.equal(notFoundResp.status, 404);
});

test("POST /push/cloudflare/email 直接调用原生 env.EMAIL.send 绑定并处理换行符", async () => {
  const sentMessages: CloudflareEmailMessageBuilder[] = [];
  const env: Env = {
    AUTH_TOKENS: '["tok-1"]',
    CLOUDFLARE_EMAIL_ENABLED: "true",
    CLOUDFLARE_EMAIL_SENDER: "bot@mydomain.com",
    CLOUDFLARE_EMAIL_SENDER_NAME: "Alert Bot",
    EMAIL: {
      async send(msg) {
        sentMessages.push(msg);
        return { messageId: "<cf-msg-123@mydomain.com>" };
      },
    },
  };

  const resp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-1",
      body: {
        recipient: "user@example.com",
        subject: "部署完成",
        body: "第一行\\n第二行",
      },
    }),
    env,
  );

  assert.equal(resp.status, 200);
  const data = (await resp.json()) as {
    success: boolean;
    channel: string;
    detail: string;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(data.success, true);
  assert.equal(data.channel, "cloudflare_email");
  assert.equal(data.results[0].message_id, "<cf-msg-123@mydomain.com>");

  assert.equal(sentMessages.length, 1);
  assert.deepEqual(sentMessages[0], {
    from: { email: "bot@mydomain.com", name: "Alert Bot" },
    to: "user@example.com",
    subject: "部署完成",
    text: "第一行\n第二行",
  });
});

test("cloudflare_email 未绑定 EMAIL 时回退至 Cloudflare REST API", async () => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return Response.json({
      success: true,
      errors: [],
      result: { message_id: "rest-msg-999" },
    });
  };

  const env: Env = {
    AUTH_TOKENS: "tok-rest",
    CLOUDFLARE_EMAIL_ENABLED: "true",
    CLOUDFLARE_EMAIL_ACCOUNT_ID: "acc-123",
    CLOUDFLARE_EMAIL_API_TOKEN: "cf-secret",
    CLOUDFLARE_EMAIL_SENDER: "noreply@mydomain.com",
    CLOUDFLARE_EMAIL_SENDER_NAME: "Notifier",
  };

  const resp = await handleRequest(
    makeRequest("/push", {
      method: "POST",
      token: "tok-rest",
      body: {
        channel: "cloudflare_email",
        recipient: "to@example.com",
        subject: "",
        body: "Hello CF",
      },
    }),
    env,
    { fetchFn: mockFetch },
  );

  const data = (await resp.json()) as { success: boolean; results: Array<Record<string, unknown>> };
  assert.equal(data.success, true);
  assert.equal(data.results[0].message_id, "rest-msg-999");
  assert.equal(capturedUrl, "https://api.cloudflare.com/client/v4/accounts/acc-123/email/sending/send");
  assert.deepEqual(capturedBody, {
    to: "to@example.com",
    from: { address: "noreply@mydomain.com", name: "Notifier" },
    subject: "(无主题)",
    text: "Hello CF",
  });
});

test("POST /push/telegram 正确格式化 HTML 并截断超长 4096 字符消息", async () => {
  let sentPayload: Record<string, unknown> = {};
  const mockFetch: typeof fetch = async (_input, init) => {
    sentPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return Response.json({
      ok: true,
      result: { message_id: 42, chat: { id: 123456 } },
    });
  };

  const env: Env = {
    AUTH_TOKENS: "tok-tg",
    TELEGRAM_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: "12345:ABC",
    TELEGRAM_PARSE_MODE: "HTML",
  };

  const resp = await handleRequest(
    makeRequest("/push/telegram", {
      method: "POST",
      token: "tok-tg",
      body: {
        recipient: "123456",
        subject: "告警",
        body: "x".repeat(5000),
        disable_notification: true,
        disable_web_page_preview: true,
      },
    }),
    env,
    { fetchFn: mockFetch },
  );

  const data = (await resp.json()) as { success: boolean; results: Array<Record<string, unknown>> };
  assert.equal(data.success, true);
  assert.equal(data.results[0].message_id, "42");
  assert.equal(String(sentPayload.text).length, TELEGRAM_MSG_LIMIT);
  assert.equal(String(sentPayload.text).startsWith("<b>告警</b>\n\n"), true);
  assert.equal(sentPayload.disable_notification, true);
  assert.equal(sentPayload.disable_web_page_preview, true);
});

test("POST /push/discord/webhook 支持别名路由、Embed 卡片与 Token 脱敏", async () => {
  const calledUrls: string[] = [];
  let sentPayload: Record<string, unknown> = {};
  const mockFetch: typeof fetch = async (input, init) => {
    calledUrls.push(String(input));
    sentPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return Response.json({ id: "dc-msg-1", channel_id: "dc-ch-1" });
  };

  const env: Env = {
    AUTH_TOKENS: "tok-dc",
    DISCORD_WEBHOOK_ENABLED: "true",
    DISCORD_WEBHOOKS: JSON.stringify({
      alerts: "https://discord.com/api/webhooks/111222/super-secret-token",
    }),
    DISCORD_WEBHOOK_USERNAME: "System",
  };

  const resp = await handleRequest(
    makeRequest("/push/discord/webhook", {
      method: "POST",
      token: "tok-dc",
      body: {
        recipient: "alerts",
        subject: "服务告警",
        body: "CPU > 90%\\n请立即处理",
        use_embed: true,
        embed_color: "#FF0000",
      },
    }),
    env,
    { fetchFn: mockFetch },
  );

  const data = (await resp.json()) as { success: boolean; results: Array<Record<string, unknown>> };
  assert.equal(data.success, true);
  assert.equal(calledUrls[0], "https://discord.com/api/webhooks/111222/super-secret-token?wait=true");
  assert.equal(data.results[0].webhook, "https://discord.com/api/webhooks/111222/***");
  assert.deepEqual(sentPayload, {
    username: "System",
    embeds: [
      {
        title: "服务告警",
        description: "CPU > 90%\n请立即处理",
        color: 0xff0000,
      },
    ],
  });
});

test("POST /push/discord/bot 支持 user:<id> 私信发送与私信频道缓存", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.endsWith("/users/@me/channels")) {
      return Response.json({ id: "dm-channel-777" });
    }
    return Response.json({ id: "bot-msg-888" }, { status: 200 });
  };

  const env: Env = {
    AUTH_TOKENS: "tok-bot",
    DISCORD_BOT_ENABLED: "true",
    DISCORD_BOT_TOKEN: "bot-secret-token",
  };

  const reqBody = {
    recipient: "user:99887766",
    subject: "私信",
    body: "你好",
  };

  const r1 = await handleRequest(
    makeRequest("/push/discord/bot", { method: "POST", token: "tok-bot", body: reqBody }),
    env,
    { fetchFn: mockFetch },
  );
  const d1 = (await r1.json()) as { success: boolean; results: Array<Record<string, unknown>> };
  assert.equal(d1.success, true);
  assert.equal(d1.results[0].channel_id, "dm-channel-777");
  assert.equal(d1.results[0].target_type, "user");

  // 第二次发送给同一用户应复用 DM 频道缓存，不再请求 /users/@me/channels
  const r2 = await handleRequest(
    makeRequest("/push/discord/bot", { method: "POST", token: "tok-bot", body: reqBody }),
    env,
    { fetchFn: mockFetch },
  );
  const d2 = (await r2.json()) as { success: boolean };
  assert.equal(d2.success, true);
  assert.equal(calls.filter((c) => c.url.endsWith("/users/@me/channels")).length, 1);
  assert.equal(calls.filter((c) => c.url.endsWith("/channels/dm-channel-777/messages")).length, 2);
});

test("POST /push/email 通过 SMTP (STARTTLS + AUTH PLAIN + dot-stuffing) 发送邮件", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const transcript: string[] = [];
  let startTlsCalled = false;

  function createMockSocket(responses: string[], onUpgrade?: () => TcpSocketLike): TcpSocketLike {
    let idx = 0;
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        if (responses[idx]) {
          controller.enqueue(encoder.encode(responses[idx++]));
        }
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        const text = decoder.decode(chunk);
        transcript.push(text);
        if (controllerRef && responses[idx]) {
          controllerRef.enqueue(encoder.encode(responses[idx++]));
        }
      },
    });
    return {
      readable,
      writable,
      async close() {},
      startTls() {
        startTlsCalled = true;
        if (!onUpgrade) {
          throw new Error("unexpected startTls");
        }
        return onUpgrade();
      },
    };
  }

  let capturedOptions: Record<string, unknown> = {};
  const mockConnector: SocketConnector = (_addr, opts) => {
    capturedOptions = (opts ?? {}) as Record<string, unknown>;
    const tlsSocket = createMockSocket([
      "250-smtp.example.com\r\n250 AUTH PLAIN LOGIN\r\n",
      "235 Authentication successful\r\n",
      "250 OK\r\n",
      "250 OK\r\n",
      "354 End data with <CR><LF>.<CR><LF>\r\n",
      "250 Queued\r\n",
      "221 Bye\r\n",
    ]);
    return createMockSocket(
      [
        "220 smtp.example.com ESMTP\r\n",
        "250-smtp.example.com\r\n250 STARTTLS\r\n",
        "220 Ready to start TLS\r\n",
      ],
      () => tlsSocket,
    );
  };

  const env: Env = {
    AUTH_TOKENS: "tok-smtp",
    EMAIL_ENABLED: "true",
    EMAIL_SMTP_HOST: "smtp.example.com",
    EMAIL_SMTP_PORT: "587",
    EMAIL_USE_SSL: "false",
    EMAIL_USE_STARTTLS: "true",
    EMAIL_USERNAME: "sender@example.com",
    EMAIL_PASSWORD: "secret",
    EMAIL_SENDER: "sender@example.com",
    EMAIL_SENDER_NAME: "Webhook Pusher",
  };

  const resp = await handleRequest(
    makeRequest("/push/email", {
      method: "POST",
      token: "tok-smtp",
      body: {
        recipient: "to@example.com",
        subject: "测试主题",
        body: ".leading dot\\nsecond line",
      },
    }),
    env,
    { socketConnector: mockConnector },
  );

  const data = (await resp.json()) as { success: boolean; channel: string };
  assert.equal(data.success, true);
  assert.equal(data.channel, "email");
  assert.equal(capturedOptions.secureTransport, "starttls");
  assert.equal(startTlsCalled, true);

  const fullTranscript = transcript.join("");
  assert.match(fullTranscript, /STARTTLS\r\n/);
  assert.match(fullTranscript, /AUTH PLAIN /);
  assert.match(fullTranscript, /MAIL FROM:<sender@example\.com>\r\n/);
  assert.match(fullTranscript, /RCPT TO:<to@example\.com>\r\n/);
  assert.match(fullTranscript, /\r\n\.\.leading dot\r\nsecond line\r\n\.\r\n/);
});

test("边界校验：405 Method Not Allowed、422 缺失字段、Discord 多地址批量发送与绑定异常捕获", async () => {
  const env: Env = {
    AUTH_TOKENS: "tok-edge",
    CLOUDFLARE_EMAIL_ENABLED: "true",
    CLOUDFLARE_EMAIL_SENDER: "noreply@example.com",
    EMAIL: {
      async send() {
        const err = new Error("Recipient not verified on Free plan") as Error & { code?: number };
        err.code = 10208;
        throw err;
      },
    },
    DISCORD_WEBHOOK_ENABLED: "true",
    DISCORD_WEBHOOK_URLS:
      "https://discord.com/api/webhooks/1/tokA,https://discord.com/api/webhooks/2/tokB",
  };

  // 405 Method Not Allowed
  const wrongMethod = await handleRequest(
    makeRequest("/push/email", { method: "GET", token: "tok-edge" }),
    env,
  );
  assert.equal(wrongMethod.status, 405);

  // 422 缺失必填字段 body
  const missingBody = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-edge",
      body: { recipient: "to@example.com" },
    }),
    env,
  );
  assert.equal(missingBody.status, 422);

  // Cloudflare 原生绑定异常应返回结构化错误而非抛 500
  const cfErrResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-edge",
      body: { recipient: "unverified@example.com", subject: "Hi", body: "Test" },
    }),
    env,
  );
  assert.equal(cfErrResp.status, 200);
  const cfErrData = (await cfErrResp.json()) as {
    success: boolean;
    detail: string;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(cfErrData.success, false);
  assert.equal(cfErrData.results[0].error_code, 10208);
  assert.match(cfErrData.detail, /10208/);

  // Discord Webhook 多地址批量推送（部分成功部分失败）
  const mockFetch: typeof fetch = async (input) => {
    if (String(input).includes("/webhooks/1/")) {
      return Response.json({ id: "ok-1", channel_id: "ch-1" });
    }
    return Response.json({ code: 10015, message: "Unknown Webhook" }, { status: 404 });
  };

  const batchResp = await handleRequest(
    makeRequest("/push/discord/webhook", {
      method: "POST",
      token: "tok-edge",
      body: { body: "广播消息" },
    }),
    env,
    { fetchFn: mockFetch },
  );
  const batchData = (await batchResp.json()) as {
    success: boolean;
    detail: string;
    results: Array<{ webhooks_results?: Array<Record<string, unknown>> }>;
  };
  assert.equal(batchData.success, false);
  assert.match(batchData.detail, /1\/2 成功/);
  assert.equal(batchData.results[0].webhooks_results?.length, 2);
});

test("Cloudflare 邮件多收件人：支持 separate (默认分别发送)、group (群发)、bcc (密送) 及非法模式校验", async () => {
  const sentMessages: CloudflareEmailMessageBuilder[] = [];
  const env: Env = {
    AUTH_TOKENS: "tok-multi",
    CLOUDFLARE_EMAIL_ENABLED: "true",
    CLOUDFLARE_EMAIL_SENDER: "bot@example.com",
    CLOUDFLARE_EMAIL_SENDER_NAME: "Bot",
    EMAIL: {
      async send(msg) {
        sentMessages.push(msg);
        return { messageId: `msg-${sentMessages.length}` };
      },
    },
  };

  // 1. 默认 separate 模式（不传 send_mode，兼容原有接口，且支持逗号分隔和去重）
  const sepResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-multi",
      body: {
        recipient: "a@example.com, b@example.com; a@example.com",
        subject: "分别发送",
        body: "Hello",
      },
    }),
    env,
  );
  const sepData = (await sepResp.json()) as {
    success: boolean;
    detail: string;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(sepData.success, true);
  assert.match(sepData.detail, /2\/2 成功/);
  assert.equal(sepData.results.length, 2);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].to, "a@example.com");
  assert.equal(sentMessages[1].to, "b@example.com");

  // 2. group 群发模式（数组传入）
  sentMessages.length = 0;
  const groupResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-multi",
      body: {
        recipient: ["a@example.com", "b@example.com"],
        subject: "群发",
        body: "Group body",
        send_mode: "group",
      },
    }),
    env,
  );
  const groupData = (await groupResp.json()) as {
    success: boolean;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(groupData.success, true);
  assert.equal(sentMessages.length, 1);
  assert.deepEqual(sentMessages[0].to, ["a@example.com", "b@example.com"]);
  assert.equal(sentMessages[0].bcc, undefined);
  assert.equal(groupData.results[0].send_mode, "group");
  assert.deepEqual(groupData.results[0].recipients, ["a@example.com", "b@example.com"]);

  // 3. bcc 密送模式（仅填充 bcc，不暴露 to）
  sentMessages.length = 0;
  const bccResp = await handleRequest(
    makeRequest("/push", {
      method: "POST",
      token: "tok-multi",
      body: {
        channel: "cloudflare_email",
        recipient: ["x@example.com", "y@example.com"],
        subject: "密送",
        body: "Secret",
        send_mode: "bcc",
      },
    }),
    env,
  );
  const bccData = (await bccResp.json()) as {
    success: boolean;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(bccData.success, true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].to, undefined);
  assert.deepEqual(sentMessages[0].bcc, ["x@example.com", "y@example.com"]);
  assert.equal(bccData.results[0].send_mode, "bcc");

  // 4. 非法 send_mode 返回 422
  const invalidResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-multi",
      body: {
        recipient: ["a@example.com"],
        body: "Hi",
        send_mode: "unknown_mode",
      },
    }),
    env,
  );
  assert.equal(invalidResp.status, 422);
});

test("SMTP 邮件多收件人：区分 separate / group / bcc 信封与头部", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function createSmtpMock(rcptCount: number) {
    const sessions: string[] = [];
    const connector: SocketConnector = () => {
      const chunks: string[] = [];
      const responses = [
        "220 smtp.example.com ESMTP\r\n",
        "250-smtp.example.com\r\n250 AUTH PLAIN\r\n",
        "235 OK\r\n",
        "250 OK\r\n",
        ...Array.from({ length: rcptCount }, () => "250 OK\r\n"),
        "354 Go ahead\r\n",
        "250 Queued\r\n",
        "221 Bye\r\n",
      ];
      let idx = 0;
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const readable = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          c.enqueue(encoder.encode(responses[idx++]));
        },
      });
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(decoder.decode(chunk));
          if (ctrl && responses[idx]) {
            ctrl.enqueue(encoder.encode(responses[idx++]));
          }
        },
      });
      return {
        readable,
        writable,
        async close() {
          sessions.push(chunks.join(""));
        },
        startTls() {
          throw new Error("not expected");
        },
      };
    };
    return { sessions, connector };
  }

  const baseEnv: Env = {
    AUTH_TOKENS: "tok-smtp",
    EMAIL_ENABLED: "true",
    EMAIL_SMTP_HOST: "smtp.example.com",
    EMAIL_SMTP_PORT: "465",
    EMAIL_USE_SSL: "true",
    EMAIL_USERNAME: "bot@example.com",
    EMAIL_PASSWORD: "pwd",
    EMAIL_SENDER: "bot@example.com",
  };

  // separate: 发起 2 次独立会话
  const sepMock = createSmtpMock(1);
  const sepResp = await handleRequest(
    makeRequest("/push/email", {
      method: "POST",
      token: "tok-smtp",
      body: { recipient: ["u1@example.com", "u2@example.com"], subject: "Sep", body: "Hi" },
    }),
    baseEnv,
    { socketConnector: sepMock.connector },
  );
  const sepData = (await sepResp.json()) as { success: boolean; results: unknown[] };
  assert.equal(sepData.success, true);
  assert.equal(sepData.results.length, 2);
  assert.equal(sepMock.sessions.length, 2);

  // group: 单次会话 + 2 个 RCPT TO + To 头部包含全部收件人
  const grpMock = createSmtpMock(2);
  const grpResp = await handleRequest(
    makeRequest("/push/email", {
      method: "POST",
      token: "tok-smtp",
      body: {
        recipient: ["u1@example.com", "u2@example.com"],
        subject: "Group",
        body: "Hi",
        send_mode: "group",
      },
    }),
    baseEnv,
    { socketConnector: grpMock.connector },
  );
  assert.equal(((await grpResp.json()) as { success: boolean }).success, true);
  assert.equal(grpMock.sessions.length, 1);
  assert.match(grpMock.sessions[0], /RCPT TO:<u1@example\.com>\r\n/);
  assert.match(grpMock.sessions[0], /RCPT TO:<u2@example\.com>\r\n/);
  assert.match(grpMock.sessions[0], /To: u1@example\.com, u2@example\.com\r\n/);

  // bcc: 单次会话 + 2 个 RCPT TO + To 头部为 undisclosed-recipients:; 且不泄露收件人
  const bccMock = createSmtpMock(2);
  const bccResp = await handleRequest(
    makeRequest("/push/email", {
      method: "POST",
      token: "tok-smtp",
      body: {
        recipient: ["u1@example.com", "u2@example.com"],
        subject: "Bcc",
        body: "Hi",
        send_mode: "bcc",
      },
    }),
    baseEnv,
    { socketConnector: bccMock.connector },
  );
  assert.equal(((await bccResp.json()) as { success: boolean }).success, true);
  assert.equal(bccMock.sessions.length, 1);
  assert.match(bccMock.sessions[0], /RCPT TO:<u1@example\.com>\r\n/);
  assert.match(bccMock.sessions[0], /RCPT TO:<u2@example\.com>\r\n/);
  assert.match(bccMock.sessions[0], /To: undisclosed-recipients:;\r\n/);
  assert.doesNotMatch(bccMock.sessions[0], /Bcc:/i);
});

test("IM 多目标发送：Telegram、Discord Bot、Discord Webhook 均支持多地址同时推送", async () => {
  const tgChats: string[] = [];
  const tgFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id: string };
    tgChats.push(body.chat_id);
    return Response.json({ ok: true, result: { message_id: tgChats.length, chat: { id: body.chat_id } } });
  };

  const env: Env = {
    AUTH_TOKENS: "tok-im",
    TELEGRAM_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: "tg-token",
    DISCORD_BOT_ENABLED: "true",
    DISCORD_BOT_TOKEN: "dc-bot-token",
    DISCORD_WEBHOOK_ENABLED: "true",
    DISCORD_WEBHOOKS: JSON.stringify({
      alerts: "https://discord.com/api/webhooks/100/aaa",
    }),
  };

  // Telegram 多 chat_id
  const tgResp = await handleRequest(
    makeRequest("/push/telegram", {
      method: "POST",
      token: "tok-im",
      body: { recipient: ["111", "@mychannel"], body: "Broadcast" },
    }),
    env,
    { fetchFn: tgFetch },
  );
  const tgData = (await tgResp.json()) as { success: boolean; results: unknown[] };
  assert.equal(tgData.success, true);
  assert.equal(tgData.results.length, 2);
  assert.deepEqual(tgChats, ["111", "@mychannel"]);

  // Discord Bot 同时发频道 + 用户私信
  const botUrls: string[] = [];
  const botFetch: typeof fetch = async (input) => {
    const url = String(input);
    botUrls.push(url);
    if (url.endsWith("/users/@me/channels")) {
      return Response.json({ id: "dm-555" });
    }
    return Response.json({ id: "m-1" });
  };
  const botResp = await handleRequest(
    makeRequest("/push/discord/bot", {
      method: "POST",
      token: "tok-im",
      body: { recipient: "chan-1, user:999", body: "Notice" },
    }),
    env,
    { fetchFn: botFetch },
  );
  const botData = (await botResp.json()) as { success: boolean; results: unknown[] };
  assert.equal(botData.success, true);
  assert.equal(botData.results.length, 2);
  assert.equal(botUrls.some((u) => u.endsWith("/channels/chan-1/messages")), true);
  assert.equal(botUrls.some((u) => u.endsWith("/channels/dm-555/messages")), true);

  // Discord Webhook 混合别名 + 完整 URL
  const webhookUrls: string[] = [];
  const whFetch: typeof fetch = async (input) => {
    webhookUrls.push(String(input));
    return Response.json({ id: "wh-msg", channel_id: "wh-ch" });
  };
  const whResp = await handleRequest(
    makeRequest("/push/discord/webhook", {
      method: "POST",
      token: "tok-im",
      body: {
        recipient: ["alerts", "https://discord.com/api/webhooks/200/bbb"],
        body: "Multi webhook",
      },
    }),
    env,
    { fetchFn: whFetch },
  );
  const whData = (await whResp.json()) as { success: boolean; detail: string };
  assert.equal(whData.success, true);
  assert.match(whData.detail, /2\/2 成功/);
  assert.equal(webhookUrls.length, 2);
});

test("命名收件人（Cloudflare 原生绑定 & REST 回退）：支持纯邮箱、RFC 5322、对象及混合数组", async () => {
  const bindingSent: CloudflareEmailMessageBuilder[] = [];
  const bindingEnv: Env = {
    AUTH_TOKENS: "tok-named",
    CLOUDFLARE_EMAIL_ENABLED: "true",
    CLOUDFLARE_EMAIL_SENDER: "bot@example.com",
    EMAIL: {
      async send(msg) {
        bindingSent.push(msg);
        return { messageId: `named-${bindingSent.length}` };
      },
    },
  };

  // 1. 混合数组（纯邮箱 + Name <email> + {email, name} + {address, name}）群发
  const mixedResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-named",
      body: {
        recipient: [
          "plain@example.com",
          "Alice <alice@example.com>",
          { email: "bob@example.com", name: "Bob" },
          { address: "carol@example.com", name: "张三" },
        ],
        subject: "混合命名群发",
        body: "Hello all",
        send_mode: "group",
      },
    }),
    bindingEnv,
  );
  const mixedData = (await mixedResp.json()) as {
    success: boolean;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(mixedData.success, true);
  assert.equal(bindingSent.length, 1);
  assert.deepEqual(bindingSent[0].to, [
    "plain@example.com",
    { email: "alice@example.com", name: "Alice" },
    { email: "bob@example.com", name: "Bob" },
    { email: "carol@example.com", name: "张三" },
  ]);
  assert.deepEqual(mixedData.results[0].recipients, [
    "plain@example.com",
    "Alice <alice@example.com>",
    "Bob <bob@example.com>",
    "张三 <carol@example.com>",
  ]);

  // 2. 带引号逗号的 RFC 5322 分隔字符串 + 大小写去重保留名称（默认 separate 模式）
  bindingSent.length = 0;
  const quotedResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-named",
      body: {
        recipient: [
          '"Smith, Alice" <alice@example.com>, bob@example.com',
          { email: "BOB@example.com", name: "Bob Builder" },
        ],
        subject: "引号与去重",
        body: "Hi",
      },
    }),
    bindingEnv,
  );
  const quotedData = (await quotedResp.json()) as { success: boolean; results: unknown[] };
  assert.equal(quotedData.success, true);
  assert.equal(quotedData.results.length, 2);
  assert.equal(bindingSent.length, 2);
  assert.deepEqual(bindingSent[0].to, { email: "alice@example.com", name: "Smith, Alice" });
  assert.deepEqual(bindingSent[1].to, { email: "bob@example.com", name: "Bob Builder" });

  // 3. 单个对象传入 + 无效对象（缺少 email/address）返回 422
  bindingSent.length = 0;
  const singleObjResp = await handleRequest(
    makeRequest("/push", {
      method: "POST",
      token: "tok-named",
      body: {
        channel: "cloudflare_email",
        recipient: { address: "solo@example.com", name: "Solo" },
        subject: "Solo",
        body: "Hi",
        send_mode: "bcc",
      },
    }),
    bindingEnv,
  );
  assert.equal(((await singleObjResp.json()) as { success: boolean }).success, true);
  assert.deepEqual(bindingSent[0].bcc, { email: "solo@example.com", name: "Solo" });

  const invalidObjResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-named",
      body: {
        recipient: { name: "Missing Email" },
        body: "Hi",
      },
    }),
    bindingEnv,
  );
  assert.equal(invalidObjResp.status, 422);

  // 4. Cloudflare REST API 回退模式使用 { address, name } 结构
  let restBody: Record<string, unknown> = {};
  const restFetch: typeof fetch = async (_url, init) => {
    restBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return Response.json({ success: true, errors: [], result: { message_id: "cf-rest-1" } });
  };
  const restEnv: Env = {
    AUTH_TOKENS: "tok-named",
    CLOUDFLARE_EMAIL_ENABLED: "true",
    CLOUDFLARE_EMAIL_ACCOUNT_ID: "acc-1",
    CLOUDFLARE_EMAIL_API_TOKEN: "cf-tok",
    CLOUDFLARE_EMAIL_SENDER: "bot@example.com",
  };
  const restResp = await handleRequest(
    makeRequest("/push/cloudflare/email", {
      method: "POST",
      token: "tok-named",
      body: {
        recipient: ["plain@example.com", { email: "alice@example.com", name: "Alice" }],
        subject: "REST Mixed",
        body: "Hi",
        send_mode: "group",
      },
    }),
    restEnv,
    { fetchFn: restFetch },
  );
  assert.equal(((await restResp.json()) as { success: boolean }).success, true);
  assert.deepEqual(restBody.to, [
    "plain@example.com",
    { address: "alice@example.com", name: "Alice" },
  ]);
});

test("命名收件人（SMTP）：RCPT TO 仅使用纯邮箱，To 头部正确编码特殊字符与中文名称", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const sessions: string[] = [];

  const connector: SocketConnector = () => {
    const chunks: string[] = [];
    const responses = [
      "220 smtp.example.com ESMTP\r\n",
      "250-smtp.example.com\r\n250 AUTH PLAIN\r\n",
      "235 OK\r\n",
      "250 OK\r\n",
      "250 OK\r\n",
      "250 OK\r\n",
      "250 OK\r\n",
      "354 Go ahead\r\n",
      "250 Queued\r\n",
      "221 Bye\r\n",
    ];
    let idx = 0;
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    return {
      readable: new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          c.enqueue(encoder.encode(responses[idx++]));
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(decoder.decode(chunk));
          if (ctrl && responses[idx]) {
            ctrl.enqueue(encoder.encode(responses[idx++]));
          }
        },
      }),
      async close() {
        sessions.push(chunks.join(""));
      },
      startTls() {
        throw new Error("not expected");
      },
    };
  };

  const smtpEnv: Env = {
    AUTH_TOKENS: "tok-smtp-named",
    EMAIL_ENABLED: "true",
    EMAIL_SMTP_HOST: "smtp.example.com",
    EMAIL_SMTP_PORT: "465",
    EMAIL_USE_SSL: "true",
    EMAIL_USERNAME: "bot@example.com",
    EMAIL_PASSWORD: "pwd",
    EMAIL_SENDER: "bot@example.com",
  };

  const resp = await handleRequest(
    makeRequest("/push/email", {
      method: "POST",
      token: "tok-smtp-named",
      body: {
        recipient: [
          "plain@example.com",
          '"Doe, Jane" <jane@example.com>',
          { email: "zhangsan@example.com", name: "张三" },
        ],
        subject: "SMTP 命名群发",
        body: "Hello",
        send_mode: "group",
      },
    }),
    smtpEnv,
    { socketConnector: connector },
  );

  const data = (await resp.json()) as { success: boolean; results: Array<Record<string, unknown>> };
  assert.equal(data.success, true);
  assert.equal(sessions.length, 1);

  const transcript = sessions[0];
  // SMTP 信封 RCPT TO 必须仅包含裸邮箱地址
  assert.match(transcript, /RCPT TO:<plain@example\.com>\r\n/);
  assert.match(transcript, /RCPT TO:<jane@example\.com>\r\n/);
  assert.match(transcript, /RCPT TO:<zhangsan@example\.com>\r\n/);
  // To 头部包含纯地址、带引号的 ASCII 名称与 RFC 2047 UTF-8 编码中文名称
  assert.match(
    transcript,
    /To: plain@example\.com, "Doe, Jane" <jane@example\.com>, =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <zhangsan@example\.com>\r\n/,
  );
});



