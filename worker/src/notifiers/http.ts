/**
 * 带超时控制的 fetch 封装工具
 */

export class RequestTimeoutError extends Error {
  readonly timeoutSeconds: number;

  constructor(timeoutSeconds: number) {
    super(`请求超时 (${timeoutSeconds}s)`);
    this.name = "RequestTimeoutError";
    this.timeoutSeconds = timeoutSeconds;
  }
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutSeconds: number,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new RequestTimeoutError(timeoutSeconds);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
