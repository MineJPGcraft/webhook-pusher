/**
 * Bearer Token 认证模块（基于 Web Crypto 常量时间比较，防止时序攻击）
 */

import { type Env, getAuthTokens } from "./env.ts";

const textEncoder = new TextEncoder();

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export interface AuthResult {
  ok: boolean;
  response?: Response;
}

function unauthorized(detail: string): Response {
  return Response.json(
    { detail },
    {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer" },
    },
  );
}

export async function verifyBearerToken(request: Request, env: Env): Promise<AuthResult> {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader) {
    return {
      ok: false,
      response: unauthorized("缺少认证信息，请在 Authorization 头中提供 Bearer Token"),
    };
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1].trim()) {
    return {
      ok: false,
      response: unauthorized("缺少认证信息，请在 Authorization 头中提供 Bearer Token"),
    };
  }

  const validTokens = getAuthTokens(env);
  if (validTokens.length === 0) {
    return {
      ok: false,
      response: Response.json(
        { detail: "服务端未配置 AUTH_TOKENS 环境变量" },
        { status: 500 },
      ),
    };
  }

  const token = match[1].trim();
  const comparisons = await Promise.all(
    validTokens.map((valid) => constantTimeEqual(token, valid)),
  );
  if (!comparisons.some(Boolean)) {
    return {
      ok: false,
      response: unauthorized("无效的 Token"),
    };
  }

  return { ok: true };
}
