/**
 * Notifier 注册表 — 根据 Worker 运行时环境变量动态初始化各推送渠道
 */

import type { Env } from "../env.ts";
import type { BaseNotifier } from "../types.ts";
import { CloudflareEmailNotifier } from "./cloudflare_email.ts";
import { DiscordBotNotifier } from "./discord_bot.ts";
import { DiscordWebhookNotifier } from "./discord_webhook.ts";
import { EmailNotifier, type SocketConnector } from "./email.ts";
import { TelegramNotifier } from "./telegram.ts";

export class NotifierRegistry {
  private readonly notifiers = new Map<string, BaseNotifier>();

  register(notifier: BaseNotifier): void {
    this.notifiers.set(notifier.name, notifier);
  }

  get(channel: string): BaseNotifier | undefined {
    return this.notifiers.get(channel);
  }

  listChannels(): string[] {
    return Array.from(this.notifiers.keys());
  }
}

export interface InitNotifiersDeps {
  fetchFn?: typeof fetch;
  socketConnector?: SocketConnector;
}

export function createRegistry(env: Env, deps: InitNotifiersDeps = {}): NotifierRegistry {
  const registry = new NotifierRegistry();

  const candidates: Array<BaseNotifier | null> = [
    EmailNotifier.fromEnv(env, deps.socketConnector),
    CloudflareEmailNotifier.fromEnv(env, deps.fetchFn),
    TelegramNotifier.fromEnv(env, deps.fetchFn),
    DiscordWebhookNotifier.fromEnv(env, deps.fetchFn),
    DiscordBotNotifier.fromEnv(env, deps.fetchFn),
  ];

  for (const notifier of candidates) {
    if (notifier) {
      registry.register(notifier);
    }
  }

  return registry;
}
